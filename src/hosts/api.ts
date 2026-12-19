/**
 * OpenCodeの外（Claude Code・Codex CLI）で、審査モデルのAPIを直接呼ぶ。
 * OpenCodeの生成APIと同じ形（DecisionApi・TextApi）にそろえ、審査の本体は変えない。
 */
import type { DecisionApi, ModelRef } from "../decision.ts"
import type { TextApi } from "../text.ts"
import { isRecord } from "../json.ts"

/**
 * APIの形式。
 * - openrouter: OpenRouterの意思決定API（/systemone）と、OpenAI互換の会話API
 * - openai: OpenAI互換の会話API（/chat/completions）。手元のサーバーも含む
 * - anthropic: AnthropicのMessages API
 */
export type ApiKind = "openrouter" | "openai" | "anthropic"
export const API_KINDS: readonly ApiKind[] = ["openrouter", "openai", "anthropic"]

export interface Provider {
  readonly api: ApiKind
  readonly baseURL: string
  /** 鍵を読む環境変数。鍵の要らない手元のサーバーでは省く。 */
  readonly apiKeyEnv?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  /** 要求の本文に足す値（OpenRouterの経路の指定など）。 */
  readonly body?: Readonly<Record<string, unknown>> | undefined
}

/** 設定を書かなくても使える提供元。同じ名前で設定すると、項目ごとに上書きする。 */
export const BUILTIN_PROVIDERS: Readonly<Record<string, Provider>> = {
  openrouter: { api: "openrouter", baseURL: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" },
  openai: { api: "openai", baseURL: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
  anthropic: { api: "anthropic", baseURL: "https://api.anthropic.com/v1", apiKeyEnv: "ANTHROPIC_API_KEY" },
}

/** 会話モデルの回答の上限。JSON 1つと短い説明に足りる量。 */
const MAX_OUTPUT_TOKENS = 1024

/** APIの失敗。再試行と方式の切替の判断に使う項目を持つ。 */
export class ApiError extends Error {
  readonly status: number | undefined
  readonly retryAfterMs: number | undefined
  readonly _tag: string | undefined
  constructor(message: string, status?: number, retryAfterMs?: number, tag?: string) {
    super(message)
    this.name = tag ?? "ApiError"
    this.status = status
    this.retryAfterMs = retryAfterMs
    this._tag = tag
  }
}

const unsupported = (message: string) => new ApiError(message, undefined, undefined, "UnsupportedModelError")

type Fetch = typeof fetch
type Env = Readonly<Record<string, string | undefined>>

export interface DirectApis {
  readonly decisions: DecisionApi
  readonly text: TextApi
}

/** 提供元の設定から、意思決定と文章生成のAPIを作る。 */
export function directApis(
  providers: Readonly<Record<string, Provider>>,
  env: Env = process.env,
  fetcher: Fetch = fetch,
): DirectApis {
  const find = (model: ModelRef) => {
    const provider = providers[model.providerID]
    if (!provider) throw new Error(`提供元 ${model.providerID} の設定がありません`)
    return provider
  }
  const call = async (provider: Provider, path: string, body: unknown, signal: AbortSignal) => {
    // ヘッダーの名前は大文字と小文字を区別しない。設定に書いたものを優先し、同じ名前を2つ送らない。
    // 不正な値のエラーの文には値（鍵）がそのまま入るので、決まった文にする。
    let headers: Headers
    try {
      headers = new Headers({ "content-type": "application/json", ...provider.headers })
      if (provider.apiKeyEnv) {
        const key = env[provider.apiKeyEnv]
        if (!key) throw new Error(`環境変数 ${provider.apiKeyEnv} に鍵がありません`)
        const [name, value] = provider.api === "anthropic" ? ["x-api-key", key] : ["authorization", `Bearer ${key}`]
        if (!headers.has(name)) headers.set(name, value)
      }
    } catch (error) {
      if (error instanceof TypeError) throw new Error("鍵またはヘッダーの値が不正です（改行や使えない文字を含む）")
      throw error
    }
    if (provider.api === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
    const url = `${provider.baseURL.replace(/\/+$/, "")}${path}`
    const response = await fetcher(url, { method: "POST", headers, body: JSON.stringify(body), signal })
    const text = await response.text()
    if (!response.ok) throw failure(response.status, response.headers.get("retry-after"), text)
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new ApiError("APIの応答を読み取れません", response.status)
    }
  }

  const decisions: DecisionApi = async ({ model, input, questions }, { signal }) => {
    const provider = find(model)
    // 意思決定APIはOpenRouterの形式だけ。ほかは会話モデルとして尋ねる。
    if (provider.api !== "openrouter") throw unsupported(`${provider.api} では意思決定APIを使えません`)
    const data = await call(
      provider,
      "/systemone",
      {
        ...provider.body,
        model: model.id,
        state: input.length === 1 ? input[0]?.value : input.map((item) => item.value),
        questions: Object.fromEntries(
          questions.map(({ name, instructions, criteria }) => [name, { type: "noul", instructions, criteria }]),
        ),
      },
      signal,
    )
    const answers = isRecord(data) && isRecord(data.answers) ? data.answers : {}
    return {
      answers: questions.flatMap(({ name }) => {
        const answer = answers[name]
        // 拒否や欠けた回答は、審査の側で欠落として扱う。
        return isRecord(answer) && answer.type === "noul" && typeof answer.noul === "number"
          ? [{ type: "predicate", name, probability: answer.noul }]
          : []
      }),
    }
  }

  const text: TextApi = async ({ model, prompt }, { signal }) => {
    const provider = find(model)
    if (provider.api === "anthropic") {
      const data = await call(
        provider,
        "/messages",
        { ...provider.body, model: model.id, max_tokens: MAX_OUTPUT_TOKENS, messages: [{ role: "user", content: prompt }] },
        signal,
      )
      const content = isRecord(data) && Array.isArray(data.content) ? data.content : []
      return { text: content.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "")).join("") }
    }
    const effort =
      model.variant === undefined
        ? {}
        : provider.api === "openrouter"
          ? { reasoning: { effort: model.variant } }
          : { reasoning_effort: model.variant }
    const data = await call(
      provider,
      "/chat/completions",
      { ...provider.body, ...effort, model: model.id, messages: [{ role: "user", content: prompt }] },
      signal,
    )
    const choice = isRecord(data) && Array.isArray(data.choices) ? data.choices[0] : undefined
    const content = isRecord(choice) && isRecord(choice.message) ? choice.message.content : undefined
    return {
      text:
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : "")).join("")
            : "",
    }
  }

  return { decisions, text }
}

/** 失敗の応答を、再試行と方式の切替に使える形にする。本文は先頭だけを使う。 */
function failure(status: number, retryAfter: string | null, body: string): ApiError {
  let message = body.slice(0, 300)
  try {
    const data = JSON.parse(body) as unknown
    const error = isRecord(data) ? data.error : undefined
    const detail = isRecord(error) ? error.message : typeof error === "string" ? error : undefined
    if (typeof detail === "string") message = detail.slice(0, 300)
  } catch {
    // 本文がJSONでなければ、そのまま使う。
  }
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter)
  const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : undefined
  // 会話モデルに意思決定を頼んだときの断り。
  const tag =
    status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 429 && /decision|systemone|system one/i.test(message)
      ? "UnsupportedModelError"
      : undefined
  return new ApiError(`APIの呼び出しに失敗しました（${status}: ${message || "本文なし"}）`, status, retryAfterMs, tag)
}

