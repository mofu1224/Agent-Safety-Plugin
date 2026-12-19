/**
 * Claude Code・Codex CLIの会話記録（JSONL）から、承認の判断に使う発言を読む。
 * OpenCodeの会話と同じ形（SessionMessage）に直し、発言の選び方は context.ts にそろえる。
 * どちらの記録も公開の形式ではないため、読めない行は飛ばし、ユーザーの発言とみなさない。
 */
import { open, readdir, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { SessionMessage, SessionReader } from "../context.ts"
import type { Host } from "./input.ts"
import { isRecord } from "../json.ts"

/** 末尾から読む量。直近の発言（最大10件）を拾うのに足りる量。 */
const TAIL_BYTES = 4 * 1024 * 1024
/** 先頭の1行（Codexのセッション情報）を探す上限。 */
const HEAD_BYTES = 1024 * 1024
/** サブエージェントから親をたどる上限。 */
const MAX_DEPTH = 8

/** 会話記録を読む SessionReader。親子はファイルの中でたどるため、get は親を返さない。 */
export function transcriptReader(host: Host, path: string | null): SessionReader {
  return {
    get: async () => ({ parentID: undefined }),
    messages: async () => {
      // 記録の無い会話（保存しない実行や、書き出し前）は、発言なしとして扱う。承認は得られず、2段目で判断する。
      if (path === null) return []
      try {
        return host === "claude" ? claudeMessages(await readLines(path)) : await codexMessages(path)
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
/**
 * CLIやホストが、ユーザーの発言の形で差し込む知らせ（バックグラウンドの作業の結果、別のエージェントからの伝言など）。
 * isMeta が付かないので、中身で除く。
 */
const CLAUDE_INJECTED =
  /<(task-notification|background-result|teammate-message|conversation-checkpoint|system-update|system-reminder)\b[^>]{0,200}>[\s\S]*?(<\/\1\s*>|$)/gi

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

function claudeUserText(content: unknown): string | undefined {
  // ツールの結果は、ユーザーの発言ではない。
  if (Array.isArray(content) && content.some((part) => isRecord(part) && part.type === "tool_result")) return undefined
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part: unknown) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
            .join("\n")
        : ""
  if (text.trim() === "" || CLAUDE_OUTPUT.test(text) || /^\[Request interrupted by user/.test(text.trim())) return undefined
  // スラッシュコマンドは、名前と引数だけを残す。差し込まれた知らせは除く（それだけなら発言なし）。
  const own = text
    .replace(CLAUDE_INJECTED, "")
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
