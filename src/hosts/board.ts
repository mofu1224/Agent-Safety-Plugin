/**
 * Claude Code・Codex CLIの画面に出す審査の状態。フックは1回ごとに別のプロセスなので、会話ごとのファイルに
 * 1行ずつ足し、表示の側が読み直して組み立てる。並行する審査が互いの行を消さないよう、書き換えはしない。
 * 表示と、同じ操作の審査のくり返しを省くためだけに使い、審査の判断には使わない。
 */
import { createHash } from "node:crypto"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { auditPath } from "../audit.ts"
import type { Method } from "../config.ts"
import { isRecord } from "../json.ts"
import { appendJsonLine } from "../jsonl.ts"
import { isStatus, oneLine, type Status } from "../status.ts"
import { EMPTY, render, STATE_LABELS, update, type Board, type View } from "../view.ts"
import type { Host } from "./input.ts"

type Env = Readonly<Record<string, string | undefined>>

/** 1行の記録。表示に使う状態に、時刻と、同じ操作を見分ける値を足したもの。 */
export interface Recorded extends Status {
  readonly at: number
  /** 伏せた後の操作から作ったハッシュ。 */
  readonly digest?: string
  /** 結果を出したフックのイベント。 */
  readonly event?: string
}

/** 更新のない会話の記録を残す期間。 */
const KEEP_MS = 3 * 24 * 60 * 60 * 1000
/** 表示のために読む、記録の末尾の量。まとめ直す大きさより大きくし、ふだんは全体を読む。 */
const READ_BYTES = 2 * 1024 * 1024
/** 記録がこの大きさを超えたら、件数と直近の行だけにまとめ直す。 */
const COMPACT_BYTES = 1024 * 1024
/** PermissionRequest で、直前の PreToolUse の許可を使い回す期間。 */
const REUSE_MS = 120_000

const folderOf = (env: Env) => join(dirname(auditPath(env)), "status")

/** 監査記録と同じ場所の下に置く。会話のIDはそのままファイル名にしない。 */
export function statusPath(host: Host, sessionID: string, env: Env = process.env): string {
  const name = createHash("sha256").update(sessionID).digest("hex").slice(0, 32)
  return join(folderOf(env), `${host}-${name}.jsonl`)
}

/** 1つの会話の状態を、知らせた順に書く。失敗しても審査には影響させない。 */
export class StatusLog {
  #queue: Promise<void> = Promise.resolve()
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  write(status: Status & Partial<Pick<Recorded, "digest" | "event">>, at = Date.now()): void {
    const line = JSON.stringify({ at, ...status })
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {})
  }

  /** 書き終わるのを待つ。 */
  flush(): Promise<void> {
    return this.#queue
  }

  async #append(line: string): Promise<void> {
    const folder = dirname(this.path)
    const known = await stat(this.path).catch(() => undefined)
    if (!known) {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await prune(folder, Date.now())
    } else if (known.size > COMPACT_BYTES) await compact(this.path).catch(() => {})
    await waitUnlocked(this.path)
    await appendJsonLine(this.path, line)
  }
}

/** まとめ直しを待つ時間の上限。ふだんは数十ミリ秒で終わる。 */
const LOCK_WAIT_MS = 1000

/** 他のプロセスがまとめ直している間は、足した行が入れ替えで消えないよう待つ。止まったプロセスの印は待たない。 */
async function waitUnlocked(path: string): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS
  while (Date.now() < deadline) {
    const info = await stat(`${path}.lock`).catch(() => undefined)
    if (!info || Date.now() - info.mtimeMs > LOCK_STALE_MS) return
    await delay(5)
  }
}

/** 途中で止まったプロセスが残した、一時ファイルとまとめ直し中の印を消すまでの期間。 */
const LEFTOVER_MS = 60 * 60 * 1000

/** 古い会話の記録と、残った一時ファイルを消す。新しい会話の最初の1回だけ行う。 */
async function prune(folder: string, now: number): Promise<void> {
  for (const name of await readdir(folder)) {
    const keep = /^(claude|codex|agy)-[0-9a-f]{32}\.jsonl$/.test(name)
      ? KEEP_MS
      : /^((claude|codex|agy)-[0-9a-f]{32}\.jsonl\.(\d+\.tmp|lock)|methods\.json\.\d+\.tmp)$/.test(name)
        ? LEFTOVER_MS
        : undefined
    if (keep === undefined) continue
    const path = join(folder, name)
    const info = await stat(path).catch(() => undefined)
    if (info && now - info.mtimeMs > keep) await rm(path, { force: true }).catch(() => {})
  }
}

/** 件数をまとめた行。まとめ直した記録の先頭に置く。 */
interface Totals {
  readonly at: number
  readonly totals: Board["counts"]
}
const isTotals = (value: unknown): value is Totals =>
  isRecord(value) &&
  Number.isFinite(value.at) &&
  isRecord(value.totals) &&
  ["allow", "ask", "deny"].every((key) => {
    const count = (value.totals as Record<string, unknown>)[key]
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
  })

function parseLine(line: string): Recorded | Totals | undefined {
  try {
    const item: unknown = JSON.parse(line)
    if (!isRecord(item)) return undefined
    if ("totals" in item) return isTotals(item) ? item : undefined
    if (Number.isFinite(item.at) && isStatus(item)) return item as unknown as Recorded
  } catch {
    // 書きかけの行は表示や許可の再利用に使わない。
  }
  return undefined
}

/** start から末尾までの、書き終わった行。読み終えた位置も返す。 */
async function readComplete(file: FileHandle, start: number): Promise<{ text: string; end: number }> {
  const { size } = await file.stat()
  const buffer = Buffer.alloc(Math.max(0, size - start))
  const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
  // 書きかけの行は、次に読むときまで残す。
  const complete = buffer.subarray(0, bytesRead === 0 ? 0 : buffer.lastIndexOf(0x0a, bytesRead - 1) + 1)
  return { text: complete.toString("utf8"), end: start + complete.length }
}

/** まとめ直し中の印がこれより古ければ、止まったプロセスの残りとみなす。 */
const LOCK_STALE_MS = 30_000

/** 長い会話でも、表示の読み直しが重くならないよう、件数の行と直近の行だけにする。 */
async function compact(path: string): Promise<void> {
  // 並行してまとめ直すと、古く読んだ内容で互いの行を消すので、1つのプロセスだけが行う。
  const lock = `${path}.lock`
  const held = await open(lock, "wx", 0o600).catch(() => undefined)
  if (!held) {
    const info = await stat(lock).catch(() => undefined)
    if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) await rm(lock, { force: true }).catch(() => {})
    return
  }
  const temporary = `${path}.${process.pid}.tmp`
  let source: FileHandle | undefined
  try {
    await held.close()
    // 入れ替えた後も、元の記録へ書かれた行を読めるよう、開いたままにする。
    source = await open(path, "r")
    const first = await readComplete(source, 0)
    // 他のプロセスがまとめ直した後なら、何もしない。
    if (first.end <= COMPACT_BYTES) return
    const lines = first.text.split("\n").filter((line) => line !== "")
    const keep = lines.slice(-200)
    const board = build(lines.slice(0, -200).join("\n"))
    const totals: Totals = { at: Date.now(), totals: board.counts }
    await writeFile(temporary, `${JSON.stringify(totals)}\n${keep.join("\n")}\n`, { mode: 0o600 })
    // まとめ直す間に足された行も、入れ替える前に写す。書き込みが続くあいだは入れ替えない。
    let end = first.end
    for (let round = 0; ; round++) {
      const more = await readComplete(source, end)
      if (more.end === end) break
      if (round >= 20) return
      await appendFile(temporary, more.text)
      end = more.end
    }
    // Windows では、開いている記録を入れ替えられないので閉じる。読み書き中のプロセスがあれば
    // 入れ替えに失敗するので行は失われず、次の書き込みでやり直す。
    if (process.platform === "win32") {
      await source.close()
      source = undefined
    }
    await rename(temporary, path)
    // 入れ替えの直前に元の記録へ足された行を、新しい記録へ足す。
    const late = source && (await readComplete(source, end))
    if (late && late.text !== "") await appendFile(path, late.text)
  } finally {
    await source?.close().catch(() => {})
    await rm(temporary, { force: true }).catch(() => {})
    await rm(lock, { force: true }).catch(() => {})
  }
}

function build(text: string): Board {
  let board = EMPTY
  for (const line of text.split("\n")) {
    if (line === "") continue
    const item = parseLine(line)
    if (!item) continue
    if ("totals" in item) {
      const { allow, ask, deny } = item.totals
      board = { ...board, counts: { allow: board.counts.allow + allow, ask: board.counts.ask + ask, deny: board.counts.deny + deny } }
      continue
    }
    // 画面を崩す制御文字を、表示の側でも取り除く。
    board = update(board, { ...item, command: oneLine(item.command), reason: oneLine(item.reason) }, item.at)
  }
  return board
}

/** 記録の末尾を読む。途中から読んだときは、切れた最初の行を捨てる。 */
async function readTail(path: string): Promise<string> {
  const file = await open(path, "r").catch(() => undefined)
  if (!file) return ""
  try {
    const { size } = await file.stat()
    const start = Math.max(0, size - READ_BYTES)
    // 読み始めがちょうど行頭かを判別するため、直前の1バイトも含める。
    const offset = Math.max(0, start - 1)
    const buffer = Buffer.alloc(size - offset)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
    if (bytesRead !== buffer.length) return ""
    const text = buffer.toString("utf8", 0, bytesRead)
    if (start === 0) return text
    // まとめ直した記録の件数の行は先頭にあるので、末尾だけを読むときも足す。
    const head = Buffer.alloc(Math.min(4096, start))
    await file.read(head, 0, head.length, 0)
    const first = head.toString("utf8").split("\n")[0] ?? ""
    const boundary = text.indexOf("\n")
    const headItem = parseLine(first)
    const prefix = headItem && "totals" in headItem ? `${first}\n` : ""
    return boundary < 0 ? prefix : prefix + text.slice(boundary + 1)
  } finally {
    await file.close()
  }
}

/** 記録から、今の状態を組み立てる。 */
export async function readBoard(path: string): Promise<Board> {
  return build(await readTail(path))
}

/** 同じ操作を、直前の PreToolUse で許可していれば、その理由を返す。 */
export async function recentVerdict(path: string, digest: string, now: number): Promise<string | undefined> {
  const text = await readTail(path)
  if (!text.endsWith("\n")) return undefined
  for (let end = text.length - 1; end > 0;) {
    const previous = text.lastIndexOf("\n", end - 1)
    const line = text.slice(previous + 1, end)
    end = previous
    if (!line) continue
    const item = parseLine(line)
    // 読めない行が新しい拒否結果かもしれないので、それ以前の許可は使わない。
    if (!item || "totals" in item || typeof item.digest !== "string" || !item.event) return undefined
    if (item.digest !== digest) continue
    if (item.event !== "PreToolUse" || item.state !== "allow" || item.mode !== "enforce") return undefined
    return now - item.at >= 0 && now - item.at < REUSE_MS ? item.reason : undefined
  }
  return undefined
}

/** まだ審査がないときの表示。フックが動いているとは限らないので、待機中とは書かない。 */
const NONE: View = {
  tone: "info",
  label: "安全審査 まだ審査なし",
  command: "",
  summary: `${STATE_LABELS.allow.name}0 ${STATE_LABELS.deny.name}0 ${STATE_LABELS.ask.name}0`,
}

/** 常に何かを出す表示。 */
export async function currentView(path: string, now = Date.now()): Promise<View> {
  return render(await readBoard(path), now) ?? NONE
}

// ---- auto で分かった方式 ----

export const methodsPath = (env: Env = process.env) => join(folderOf(env), "methods.json")

/** 前に分かった方式。読めなければ undefined（最初から見分け直す）。 */
export async function readMethod(path: string, model: string): Promise<Method | undefined> {
  try {
    const data: unknown = JSON.parse(await readFile(path, "utf8"))
    const value = isRecord(data) && Object.hasOwn(data, model) ? data[model] : undefined
    return value === "decision" || value === "text" ? value : undefined
  } catch {
    return undefined
  }
}

/** 分かった方式を覚える。失敗しても審査には影響させない。 */
export async function saveMethod(path: string, model: string, method: Method): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    let data: Record<string, unknown> = {}
    try {
      const read: unknown = JSON.parse(await readFile(path, "utf8"))
      if (isRecord(read)) data = read
    } catch {
      // 初めてか、壊れている。
    }
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify({ ...data, [model]: method }), { mode: 0o600 })
    await rename(temporary, path)
  } catch {
    // 覚えられなくても、次回また見分けるだけ。
  }
}
