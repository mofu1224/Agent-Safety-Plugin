import type { Question } from "./policy.ts"
import type { Evidence } from "./types.ts"

export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** OpenCodeの実験的な意思決定APIのうち、使う部分だけ。変更の影響をこのファイルに留める。 */
export interface DecisionApi {
  (
    input: {
      readonly model: ModelRef
      readonly input: readonly { readonly type: "json"; readonly value: unknown }[]
      readonly questions: readonly Question[]
    },
    options: { readonly signal: AbortSignal },
  ): Promise<{ readonly answers: readonly unknown[] }>
}

export interface DecisionOptions {
  readonly model: ModelRef
  readonly timeoutMs: number
  /** 失敗したときの再試行の間隔。 */
  readonly retryDelayMs?: number
}

/** AbortSignal.timeout だけでは、他の処理がないフックが結果を返す前に終了する。 */
export function createDeadline(ms: number) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

/** 全質問の確率を返す。1つでも欠ければ失敗とする。 */
export async function askModel(
  api: DecisionApi,
  evidence: Evidence,
  questions: readonly Question[],
  options: DecisionOptions,
  deadline?: AbortSignal,
): Promise<Record<string, number>> {
  if (deadline?.aborted || options.timeoutMs <= 0) throw new Error("時間切れ")
  const timeout = createDeadline(options.timeoutMs)
  const signal = deadline ? AbortSignal.any([deadline, timeout.signal]) : timeout.signal
  // 先に答えが出たら、残りの要求を止める。
  const finished = new AbortController()
  const requests = AbortSignal.any([signal, finished.signal])
  let last: unknown
  const attempt = async () => {
    for (let retried = false; ;) {
      try {
        return await api(
          { model: options.model, input: [{ type: "json", value: evidence }], questions },
          { signal: requests },
        )
      } catch (error) {
        last = error
        if (requests.aborted) throw error
        // 起動直後は、モデル一覧が数秒間空になる。一時的な障害と混雑は1回だけ再試行する。
        if (!isModelNotFound(error)) {
          if (retried || !isTransient(error)) throw error
          retried = true
        }
        await delay(options.retryDelayMs ?? 1000, requests)
        if (requests.aborted) throw error
      }
    }
  }
  try {
    const { answers } = await withSignal(hedge(attempt, options.timeoutMs / 2, requests), signal, () => last)
    return readAnswers(answers, questions)
  } finally {
    timeout.clear()
    finished.abort()
  }
}

function readAnswers(answers: readonly unknown[], questions: readonly Question[]): Record<string, number> {
  const result: Record<string, number> = {}
  const seen = new Set<string>()
  for (const answer of answers) {
    if (typeof answer !== "object" || answer === null) continue
    const { type, name, probability } = answer as Record<string, unknown>
    if (type !== "predicate" || typeof name !== "string") continue
    // 同じ質問に2つの答えがあれば、どちらが答えか分からないため、失敗とする。
    if (seen.has(name)) throw new Error(`回答が重複しています: ${name}`)
    seen.add(name)
    if (typeof probability === "number" && probability >= 0 && probability <= 1) result[name] = probability
  }
  const missing = questions.filter((question) => !(question.name in result))
  if (missing.length > 0) throw new Error(`回答が欠けています: ${missing.map((item) => item.name).join(", ")}`)
  return result
}

/** 応答がないまま制限時間の半分が過ぎたら、もう1つ要求を出し、先に届いた答えを使う。 */
function hedge<T>(attempt: () => Promise<T>, afterMs: number, signal: AbortSignal): Promise<T> {
  const first = attempt()
  const second = new Promise<T>((resolve, reject) => {
    const settled = new AbortController()
    let started = false
    void first.then(
      () => settled.abort(),
      (error: unknown) => {
        // 待つ前に失敗が確定したら、2つ目は出さない。出した後なら、2つ目の答えを待つ。
        // ただし、使えないモデルなど、2つ目でも変わらない失敗なら待たない。
        settled.abort()
        if (!started || isUnsupported(error)) reject(error)
      },
    )
    void delay(afterMs, AbortSignal.any([signal, settled.signal])).then(() => {
      if (signal.aborted || settled.signal.aborted) return
      started = true
      attempt().then(resolve, reject)
    })
  })
  return Promise.any([first, second]).catch((error: unknown) => {
    throw error instanceof AggregateError ? error.errors[0] : error
  })
}

const MAX_RETRY_AFTER_MS = 5_000

function isTransient(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const { status, reason, message, retryAfterMs } = error as Record<string, unknown>
  // 長く待つよう求められたら（無料枠切れなど）、再試行しても通らない。
  if (typeof retryAfterMs === "number" && retryAfterMs > MAX_RETRY_AFTER_MS) return false
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500
  return (
    reason === "overloaded" ||
    reason === "invalid_answer" ||
    (typeof message === "string" &&
      /ECONN|ETIMEDOUT|EAI_AGAIN|EPIPE|fetch failed|network|socket|unable to connect|overloaded|too many requests|\b(408|429|50[0-4])\b/i.test(
        message,
      ))
  )
}

/** この方式では使えないモデル（会話モデルに意思決定を頼んだなど）。 */
export function isUnsupported(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const { _tag, name, message } = error as Record<string, unknown>
  return (
    _tag === "UnsupportedModelError" ||
    name === "UnsupportedModelError" ||
    (typeof message === "string" && /is a \w+ model, not a decision model/.test(message))
  )
}

function isModelNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const { _tag, name, message } = error as Record<string, unknown>
  return [_tag, name, message].some((value) => typeof value === "string" && /ModelNotFound|Model not found/.test(value))
}

/** 中断されたら、待たずに戻る。 */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
    if (signal.aborted) done()
  })
}

/** 相手が中断を無視しても、時間切れで必ず戻る。直前の失敗が分かれば理由に含める。 */
export function withSignal<T>(promise: Promise<T>, signal: AbortSignal, cause?: () => unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const error = cause?.()
      const detail = error instanceof Error && !/abort/i.test(error.name) ? `（${error.message.slice(0, 150)}）` : ""
      reject(new Error(`時間切れ${detail}`))
    }
    if (signal.aborted) abort()
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}
