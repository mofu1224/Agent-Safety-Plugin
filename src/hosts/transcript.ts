/**
 * Claude Code・Codex CLI・Antigravity CLIの会話記録（JSONL）から、承認の判断に使う発言を読む。
 * OpenCodeの会話と同じ形（SessionMessage）に直し、発言の選び方は context.ts にそろえる。
 * どれも公開の形式ではないため、読めない行は飛ばし、ユーザーの発言とみなさない。
 */
import { open, readdir, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { SessionMessage, SessionReader } from "../context.ts"
import type { Host } from "./input.ts"
import { stripNotices } from "../injected.ts"
import { isRecord } from "../json.ts"

/** 末尾から読む量。直近の発言（最大10件）を拾うのに足りる量。 */
const TAIL_BYTES = 4 * 1024 * 1024
/** 先頭の1行（Codexのセッション情報）を探す上限。 */
const HEAD_BYTES = 1024 * 1024
/** サブエージェントから親をたどる上限。 */
const MAX_DEPTH = 8

/** 会話記録を読む SessionReader。親子はファイルの中でたどるため、get は親を返さない。 */
export function transcriptReader(
  host: Host,
  path: string | null,
  sessionId?: string,
  rootSessionId?: string,
): SessionReader {
  return {
    get: async () => ({ parentID: undefined }),
    messages: async () => {
      // 記録の無い会話（保存しない実行や、書き出し前）は、発言なしとして扱う。承認は得られず、2段目で判断する。
      if (path === null) return []
      try {
        if (host === "claude") return claudeMessages(await readLines(path))
        if (host === "agy") return agyMessages(await readLines(agyTranscriptPath(path, sessionId, rootSessionId)))
        return await codexMessages(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
    },
  }
}

async function readLines(path: string, fromEnd = TAIL_BYTES): Promise<unknown[]> {
  const file = await open(path, "r")
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - fromEnd)
    const buffer = Buffer.alloc(size - start)
    await file.read(buffer, 0, buffer.length, start)
    const lines = buffer.toString("utf8").split("\n")
    // 途中から読んだときは、切れた最初の行を捨てる。
    if (start > 0) lines.shift()
    return parse(lines)
  } finally {
    await file.close()
  }
}

async function readFirstLine(path: string): Promise<unknown> {
  const file = await open(path, "r")
  try {
    const buffer = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await file.read(buffer, 0, HEAD_BYTES, 0)
    const text = buffer.subarray(0, bytesRead).toString("utf8")
    const end = text.indexOf("\n")
    // 先頭の行を読み切れないと、サブエージェントかどうか分からない。親の依頼文を人の発言と取り違えないよう、失敗にする。
    // 空の記録には発言も無いので、承認は得られない。
    if (bytesRead === 0) return undefined
    if (end < 0) throw new Error("会話記録の先頭を読めません")
    return parse([text.slice(0, end)])[0]
  } finally {
    await file.close()
  }
}

function parse(lines: readonly string[]): unknown[] {
  return lines.flatMap((line) => {
    if (line.trim() === "") return []
    try {
      return [JSON.parse(line) as unknown]
    } catch {
      return []
    }
  })
}

// ---- Claude Code ----

/** ユーザーが書いていない、CLIの出力やコマンドの結果。 */
const CLAUDE_OUTPUT = /<(local-command-stdout|local-command-stderr|bash-stdout|bash-stderr|local-command-caveat)\b/

/** CLIが自分で差し込んだ行か（promptSource: system、origin がユーザー以外）。 */
const claudeInjected = (entry: Record<string, unknown>) =>
  entry.promptSource === "system" ||
  (isRecord(entry.origin) && typeof entry.origin.kind === "string" && !/^(user|human|prompt)$/i.test(entry.origin.kind))

export function claudeMessages(entries: readonly unknown[]): SessionMessage[] {
  const messages: SessionMessage[] = []
  // 質問への回答として読むのは、AskUserQuestion の呼び出しへの結果だけ（ほかのツールの出力を回答と取り違えない）。
  const asked = new Set<string>()
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      messages.push({ type: "compaction" })
      continue
    }
    // 要約・挿入・サブエージェント（旧形式）の行は、ユーザーの発言ではない。
    if (entry.isMeta === true || entry.isCompactSummary === true || entry.isSidechain === true) continue
    if (entry.isVisibleInTranscriptOnly === true) continue
    if (entry.type === "user" && claudeInjected(entry)) continue
    const message = isRecord(entry.message) ? entry.message : undefined
    if (!message) continue
    if (entry.type === "user") {
      const results = Array.isArray(message.content)
        ? message.content.flatMap((part: unknown) =>
            isRecord(part) && part.type === "tool_result" && typeof part.tool_use_id === "string" ? [part.tool_use_id] : [],
          )
        : []
      const answers = results.length > 0 && results.every((id) => asked.has(id)) ? claudeAnswers(entry.toolUseResult) : undefined
      if (answers) {
        messages.push(answers)
        continue
      }
      // 許可の画面での拒否と中断は、それより前の承認を取り消した意思として残す。理由の文はツールの出力で偽れるので使わず、
      // 目印だけを積む（偽られても、承認を弱める向きにしか働かない）。
      if (claudeRejected(message.content)) {
        messages.push({ type: "user", text: CLAUDE_REJECTED })
        continue
      }
      const text = claudeUserText(message.content)
      if (text !== undefined) messages.push({ type: "user", text })
    } else if (entry.type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content)
        if (isRecord(part) && part.type === "tool_use" && part.name === "AskUserQuestion" && typeof part.id === "string")
          asked.add(part.id)
      const content = message.content.flatMap((part: unknown) =>
        isRecord(part) && part.type === "text" && typeof part.text === "string" ? [{ type: "text", text: part.text }] : [],
      )
      if (content.length > 0) messages.push({ type: "assistant", content })
    }
  }
  return messages
}

/** 許可の画面で拒否された、または中断されたことを表す目印。 */
export const CLAUDE_REJECTED = "（ユーザーが直前の操作を拒否または中断した）"

function claudeRejected(content: unknown): boolean {
  const texts = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap((part: unknown) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
        : []
  if (typeof content === "string") return /^\[Request interrupted by user/.test(content.trim())
  if (!Array.isArray(content)) return false
  return content.some(
    (part: unknown) =>
      isRecord(part) &&
      ((part.type === "text" && typeof part.text === "string" && /^\[Request interrupted by user/.test(part.text.trim())) ||
        (part.type === "tool_result" &&
          part.is_error === true &&
          texts(part.content).some((text) => /^The user doesn't want to (?:proceed with this tool use|take this action)/.test(text.trim())))),
  )
}

function claudeUserText(content: unknown): string | undefined {
  // ツールの結果は、ユーザーの発言ではない。
  if (Array.isArray(content) && content.some((part) => isRecord(part) && part.type === "tool_result")) return undefined
  let text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part: unknown) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
            .join("\n")
        : ""
  // CLIやホストが差し込む知らせ（バックグラウンドの作業の結果など）は、isMeta が付かないので中身で除く。
  text = stripNotices(text)
  if (text === "" || CLAUDE_OUTPUT.test(text) || /^\[Request interrupted by user/.test(text.trim())) return undefined
  // スラッシュコマンドは、名前と引数だけを残す。
  const own = text
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<\/?(command-name|command-args|bash-input)>/g, " ")
    .trim()
  return own === "" ? undefined : own
}

/** AskUserQuestion への回答を、OpenCodeの質問ツールと同じ形にする。 */
function claudeAnswers(result: unknown): SessionMessage | undefined {
  if (!isRecord(result) || !Array.isArray(result.questions) || !isRecord(result.answers)) return undefined
  const answers = result.answers
  const questions = result.questions.filter((item): item is Record<string, unknown> => isRecord(item))
  const chosen = questions.map((question) => {
    const answer = typeof question.question === "string" ? answers[question.question] : undefined
    if (typeof answer !== "string") return []
    const labels = Array.isArray(question.options)
      ? question.options.flatMap((option: unknown) => (isRecord(option) && typeof option.label === "string" ? [option.label] : []))
      : []
    // 複数選択は「, 」でつながる。すべて選択肢の名前のときだけ分ける。
    const parts = answer.split(", ")
    return parts.length > 1 && parts.every((part) => labels.includes(part)) ? parts : [answer]
  })
  return {
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "question",
        state: { status: "completed", input: { questions }, metadata: { answers: chosen } },
      },
    ],
  }
}

// ---- Codex CLI ----

async function codexMessages(path: string): Promise<SessionMessage[]> {
  let current = path
  for (let depth = 0; ; depth++) {
    const parent = codexParent(await readFirstLine(current))
    if (parent === undefined) break
    // サブエージェントへの依頼文はエージェントが書くため、親の会話を読む。
    if (depth >= MAX_DEPTH) throw new Error("会話の親をたどれません")
    const found = await findCodexSession(current, parent)
    if (!found) throw new Error("親の会話記録が見つかりません")
    current = found
  }
  return codexEntries(await readLines(current))
}

/** サブエージェントの会話なら、親の会話のIDを返す。 */
export function codexParent(first: unknown): string | undefined {
  if (!isRecord(first) || first.type !== "session_meta" || !isRecord(first.payload)) return undefined
  const { source, parent_thread_id: parent } = first.payload
  const subagent = isRecord(source) && "subagent" in source
  if (!subagent) return undefined
  if (typeof parent !== "string" || parent === "") throw new Error("親の会話が分かりません")
  return parent
}

/** sessions/YYYY/MM/DD/rollout-…-<id>.jsonl の並びから、親の記録を探す。 */
async function findCodexSession(from: string, id: string): Promise<string | undefined> {
  // 日付のフォルダの3つ上が sessions。
  const root = dirname(dirname(dirname(dirname(from))))
  if (basename(root) !== "sessions") return undefined
  const suffix = `${id}.jsonl`
  const walk = async (dir: string, depth: number): Promise<string | undefined> => {
    const names = (await readdir(dir).catch(() => [])).sort().reverse()
    for (const name of names) {
      const full = join(dir, name)
      if (depth === 3) {
        if (name.endsWith(suffix)) return full
        continue
      }
      if ((await stat(full).catch(() => undefined))?.isDirectory()) {
        const hit = await walk(full, depth + 1)
        if (hit) return hit
      }
    }
    return undefined
  }
  return walk(root, 0)
}

export function codexEntries(entries: readonly unknown[]): SessionMessage[] {
  const messages: SessionMessage[] = []
  let last: string | undefined
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (entry.type === "compacted") {
      messages.push({ type: "compaction" })
      continue
    }
    if (entry.type !== "event_msg" || !isRecord(entry.payload)) continue
    const payload = entry.payload
    if (payload.type === "context_compacted") {
      messages.push({ type: "compaction" })
      continue
    }
    const item = payload.type === "item_completed" && isRecord(payload.item) ? payload.item : undefined
    // 旧形式は user_message・agent_message、新形式は item_completed の UserMessage・AgentMessage。
    const user =
      payload.type === "user_message" && typeof payload.message === "string"
        ? payload.message
        : item?.type === "UserMessage"
          ? codexText(item.content)
          : undefined
    if (user !== undefined) {
      // 同じ発言が2つの形式で記録されても、1つと数える。
      if (user.trim() !== "" && user !== last) messages.push({ type: "user", text: user })
      last = user
      continue
    }
    const agent =
      payload.type === "agent_message" && typeof payload.message === "string"
        ? payload.message
        : item?.type === "AgentMessage"
          ? codexText(item.content)
          : undefined
    if (agent !== undefined && agent.trim() !== "") messages.push({ type: "assistant", content: [{ type: "text", text: agent }] })
  }
  return messages
}

function codexText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part: unknown) =>
      isRecord(part) && /^(text|input_text|output_text)$/i.test(String(part.type)) && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n")
}

// ---- Antigravity CLI ----

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** サブエージェントのときは、最上位の会話（rootConversationId）の記録をたどる。 */
export function agyTranscriptPath(path: string, sessionId?: string, rootSessionId?: string): string {
  if (!rootSessionId || !sessionId || rootSessionId === sessionId) return path
  const pattern = new RegExp(`([\\\\/])brain([\\\\/])${escapeRegex(sessionId)}(?=[\\\\/])`)
  if (!pattern.test(path)) throw new Error("親の会話記録が見つかりません")
  return path.replace(pattern, `$1brain$2${rootSessionId}`)
}

const AGY_META = /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b[\s\S]*?<\/\1>/gi

function agyUserText(content: string): string | undefined {
  const trimmed = content.trim()
  let text = trimmed
  const open = /^<USER_REQUEST(?:\s[^>]*)?>/i.exec(trimmed)
  if (open) {
    const body = trimmed.slice(open[0].length)
    // メタデータ札の直前、または末尾にある閉じ札までを人の発言とみなす。
    const closeBeforeMeta = /<\/USER_REQUEST>(?=\s*(?:<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b|$))/i.exec(body)
    const closeAt = closeBeforeMeta ? closeBeforeMeta.index : body.search(/<\/USER_REQUEST>/i)
    text = closeAt >= 0 ? body.slice(0, closeAt) : body
  } else {
    text = trimmed.replace(AGY_META, "")
  }
  const cleaned = stripNotices(text)
  return cleaned === "" ? undefined : cleaned
}

export function agyMessages(entries: readonly unknown[]): SessionMessage[] {
  const messages: SessionMessage[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (typeof entry.type === "string" && /COMPACT/i.test(entry.type)) {
      messages.push({ type: "compaction" })
      continue
    }
    if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT" && typeof entry.content === "string") {
      const text = agyUserText(entry.content)
      if (text !== undefined) messages.push({ type: "user", text })
      continue
    }
    // thinking は内部の思考なので使わない。ユーザーに見えた返答（content）だけを読む。
    if (entry.source === "MODEL" && entry.type === "PLANNER_RESPONSE" && typeof entry.content === "string" && entry.content.trim() !== "") {
      messages.push({ type: "assistant", content: [{ type: "text", text: entry.content }] })
    }
  }
  return messages
}
