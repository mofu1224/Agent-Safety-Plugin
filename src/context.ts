import { Buffer } from "node:buffer"
import { redact } from "./redact.ts"
import type { Evidence, Operation, Reply } from "./types.ts"
import { isRecord } from "./json.ts"

export const MAX_COMMAND = 30_000
/** これより多く分けることになる操作は受け付けない。 */
export const MAX_PARTS = 8
const OVERLAP = 1_000
const MAX_MESSAGE = 4_000
const MAX_MESSAGES_TOTAL = 12_000
const MAX_MESSAGES = 10
/** これより長い発言は、それだけで意味が通るとみなし、直前の文を添えない。 */
const MAX_REPLY = 200
const MAX_REPLIED_TO = 2_000

export interface SessionMessage {
  readonly type: string
  readonly text?: unknown
  readonly content?: unknown
}

export interface SessionReader {
  get(sessionID: string): Promise<{ readonly parentID?: string | null | undefined }>
  messages(sessionID: string): Promise<readonly SessionMessage[]>
}

/**
 * PowerShellの -EncodedCommand。PowerShellは -ec と、名前の先頭からの省略（-e、-en、-enco など）を受け付け、
 * 先頭の - の代わりに / や – — ― も受け付ける。-ArgumentList '-enc','…' や "-enc" … のように、
 * 引用符やコンマを挟んで値を書く形と、-enc:… の形も読む。
 */
const ENCODED =
  /[\s"',][-/\u2013\u2014\u2015](?:ec|e(?:n(?:c(?:o(?:d(?:e(?:d(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)["']?(?:\s*,\s*|\s+|:)["']?([A-Za-z0-9+/=]{8,})/gi

function encodedParts(command: string): { readonly source: string; readonly text: string }[] {
  return [...command.matchAll(ENCODED)].map(([, source = ""]) => ({
    source,
    text: Buffer.from(source, "base64").toString("utf16le"),
  }))
}

/** PowerShellの -EncodedCommand を復号する。 */
export function decodeCommands(command: string): string[] {
  return encodedParts(command).map((part) => part.text)
}

/**
 * 直近のユーザー発言。サブエージェントのセッションでは依頼文をエージェントが書くため、
 * 最上位のセッションまでさかのぼり、人の発言と質問ツールへの回答だけを読む。
 */
export async function readUserMessages(reader: SessionReader, sessionID: string): Promise<(string | Reply)[]> {
  let current = sessionID
  for (let depth = 0; ; depth++) {
    const parent = (await reader.get(current)).parentID
    if (!parent) break
    if (depth >= 16) throw new Error("セッションの親をたどれません")
    current = parent
  }
  const turns = readTurns(await reader.messages(current))

  const selected: (string | Reply)[] = []
  let total = 0
  // 縮める前に伏せる（先に切ると、秘密鍵の始まりの行などが消えて伏せられなくなる）。使う分だけ処理する。
  for (const raw of turns.slice(-MAX_MESSAGES).reverse()) {
    const turn =
      typeof raw === "string"
        ? clip(redactNear(raw, MAX_MESSAGE), MAX_MESSAGE)
        : { inReplyTo: tailRedacted(raw.inReplyTo, MAX_REPLIED_TO), reply: clip(redactNear(raw.reply, MAX_MESSAGE), MAX_MESSAGE) }
    total += typeof turn === "string" ? turn.length : turn.inReplyTo.length + turn.reply.length
    if (total > MAX_MESSAGES_TOTAL) break
    selected.unshift(turn)
  }
  return selected
}

function readTurns(messages: readonly SessionMessage[]): (string | Reply)[] {
  const turns: (string | Reply)[] = []
  // ユーザーが返事をする前に、最後に見た文。
  let said = ""
  for (const message of messages) {
    if (message.type === "user" && typeof message.text === "string") {
      const text = stripInjected(message.text)
      if (text === "") continue
      // 挿入文だけの発言は、返事ではない。
      if (/^(<OMITTED>\s*)+$/.test(text)) {
        turns.push(text)
        continue
      }
      turns.push(said !== "" && text.length <= MAX_REPLY ? { inReplyTo: said, reply: text } : text)
      said = ""
    } else if (message.type === "compaction") said = ""
    else if (message.type === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content as readonly unknown[]) {
        if (!isRecord(part)) continue
        // 提案や承認の求めは終わりに書かれるため、長ければ末尾を残す。
        if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "")
          said = part.text.trim()
        else if (part.type === "tool" && part.name === "question") turns.push(...readAnswers(part.state))
      }
    }
  }
  return turns
}

/** 質問ツールで、ユーザーが実際に選んだか書いた回答。 */
function readAnswers(state: unknown): Reply[] {
  if (!isRecord(state) || state.status !== "completed" || !isRecord(state.input) || !isRecord(state.metadata)) return []
  const { questions } = state.input
  const { answers } = state.metadata
  // 質問と回答の対応が確かでなければ、承認の根拠にしない。
  if (!Array.isArray(questions) || !Array.isArray(answers) || questions.length !== answers.length) return []
  return questions.flatMap((question: unknown, index) => {
    const answer: unknown = answers[index]
    if (!isRecord(question) || typeof question.question !== "string" || !Array.isArray(answer)) return []
    const chosen = answer.filter((item) => typeof item === "string")
    const reply = stripInjected(chosen.join(", "))
    if (reply === "") return []
    const options: readonly unknown[] = Array.isArray(question.options) ? question.options : []
    const details = options.flatMap((option) =>
      isRecord(option) && typeof option.description === "string" && chosen.includes(option.label as string)
        ? [`${String(option.label)}: ${option.description}`]
        : [],
    )
    // 質問は始まりが要点なので、前後を残す（エージェントの文は末尾を残す）。
    const asked = [question.question, ...details].join("\n")
    return [{ inReplyTo: clip(redactNear(asked, MAX_REPLIED_TO), MAX_REPLIED_TO), reply }]
  })
}

const tail = (text: string, max: number) => (text.length > max ? `<TRUNCATED>…${text.slice(-max)}` : text)

/** 秘密の長さ（秘密鍵で数千字）より十分に広く残して伏せる。極端に長い発言で時間をかけないため。 */
const MARGIN = 16_000

/** 前後を残して縮める発言のために、残る範囲の近くだけを伏せる。 */
const redactNear = (text: string, max: number) => redact(text.length > max + 2 * MARGIN ? clip(text, max + 2 * MARGIN) : text)

/** 末尾を残す文のために、末尾の近くだけを伏せてから縮める。 */
const tailRedacted = (text: string, max: number) => tail(redact(text.slice(-(max + MARGIN))), max)

/** 承認や取り消しは末尾に書かれることも多いため、長い発言は前後を残す。 */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max / 2)}…<TRUNCATED>…${text.slice(-max / 2)}` : text

/**
 * ユーザーが書いていない挿入文と貼り付けを除く。貼り付けの中の指示を承認とみなさないため。
 * 閉じない開始札が並ぶ長い発言で時間がかからないよう、札の中の長さには上限を付ける。
 */
function stripInjected(text: string): string {
  return text
    .replace(/<(system-reminder|system-update|pasted_content)\b[^>]{0,200}>[\s\S]*?(<\/\1[^>]{0,200}>|$)/gi, "<OMITTED>")
    .trim()
}

/** 審査に渡す証拠。長い操作は重なりを持たせて分け、全体を審査する。会話は、渡されたときだけ含める。 */
export function buildEvidence(operation: Operation, userMessages?: readonly (string | Reply)[]): Evidence[] {
  const encoded = encodedParts(operation.content)
  const decoded = encoded.map((part) => redact(part.text))
  // 分割で秘密値の形が崩れないよう、先に伏せる。復号すると秘密が出てくる符号は、元の形でも送らない。
  let command = redact(operation.content)
  encoded.forEach((part, index) => {
    if (decoded[index] !== part.text) command = command.replaceAll(part.source, "<ENCODED_SECRET>")
  })
  const pieces = [command, ...decoded].flatMap(split)
  const whole =
    pieces.length === decoded.length + 1 && pieces.reduce((sum, text) => sum + text.length, 0) <= MAX_COMMAND
  // モデルの回答は項目の順序にも左右されるため、順序を変えたら評価し直す。
  const build = (command: string, texts: readonly string[], part?: string): Evidence => ({
    action: operation.action,
    command,
    decoded: texts,
    directory: redact(operation.directory),
    ...(userMessages === undefined
      ? {}
      : {
          userMessages: userMessages.map((item) =>
            typeof item === "string" ? redact(item) : { inReplyTo: redact(item.inReplyTo), reply: redact(item.reply) },
          ),
        }),
    ...(part === undefined ? {} : { part }),
  })
  if (whole) return [build(pieces[0] as string, decoded)]
  return pieces.map((command, index) => build(command, [], `${index + 1}/${pieces.length}`))
}
function split(text: string): string[] {
  if (text.length <= MAX_COMMAND) return [text]
  const result: string[] = []
  for (let at = 0; at < text.length; at += MAX_COMMAND - OVERLAP) {
    result.push(text.slice(at, at + MAX_COMMAND))
    if (at + MAX_COMMAND >= text.length) break
  }
  return result
}
