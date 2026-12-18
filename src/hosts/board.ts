/**
 * Claude Code・Codex CLIの画面に出す審査の状態。フックは1回ごとに別のプロセスなので、会話ごとのファイルに
 * 1行ずつ足し、表示の側が読み直して組み立てる。並行する審査が互いの行を消さないよう、書き換えはしない。
 * 表示と、同じ操作の審査のくり返しを省くためだけに使い、審査の判断には使わない。
 */
import { createHash } from "node:crypto"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { auditPath } from "../audit.ts"
import type { Method } from "../config.ts"
import { isRecord } from "../json.ts"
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
/** Codexの PermissionRequest で、直前の PreToolUse の許可を使い回す期間。 */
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
    const line = `${JSON.stringify({ at, ...status })}\n`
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
    await appendFile(this.path, line, { mode: 0o600 })
  }
}

/** 古い会話の記録を消す。新しい会話の最初の1回だけ行う。 */
async function prune(folder: string, now: number): Promise<void> {
  for (const name of await readdir(folder)) {
    if (!/^(claude|codex)-[0-9a-f]{32}\.jsonl$/.test(name)) continue
    const path = join(folder, name)
    const info = await stat(path).catch(() => undefined)
    if (info && now - info.mtimeMs > KEEP_MS) await rm(path, { force: true }).catch(() => {})
  }
}

/** 行を読む。書きかけや形の合わない行は飛ばす。 */
function parseLines(text: string): Recorded[] {
  const items: Recorded[] = []
  for (const line of text.split("\n")) {
    if (line === "") continue
    let item: unknown
    try {
      item = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(item) || typeof item.at !== "number" || !isStatus(item)) continue
    items.push(item as unknown as Recorded)
  }
  return items
}

/** 件数をまとめた行。まとめ直した記録の先頭に置く。 */
interface Totals {
  readonly at: number
  readonly totals: Board["counts"]
}
const isTotals = (value: unknown): value is Totals =>
  isRecord(value) &&
  typeof value.at === "number" &&
  isRecord(value.totals) &&
  ["allow", "ask", "deny"].every((key) => typeof (value.totals as Record<string, unknown>)[key] === "number")

/** 長い会話でも、表示の読み直しが重くならないよう、件数の行と直近の行だけにする。 */
async function compact(path: string): Promise<void> {
  const text = await readFile(path, "utf8")
  const lines = text.split("\n").filter((line) => line !== "")
  const keep = lines.slice(-200)
  const board = build(lines.slice(0, -200).join("\n"))
  const totals: Totals = { at: Date.now(), totals: board.counts }
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(totals)}\n${keep.join("\n")}\n`, { mode: 0o600 })
  // 並行する書き込みが、入れ替えの間に足した行は失われることがある（表示だけの記録なので許す）。
  await rename(temporary, path).catch(async (error: unknown) => {
    await rm(temporary, { force: true })
    throw error
  })
}

function build(text: string): Board {
  let board = EMPTY
  for (const line of text.split("\n")) {
    if (line === "") continue
    let item: unknown
    try {
      item = JSON.parse(line)
    } catch {
      continue
    }
    if (isTotals(item)) {
      const { allow, ask, deny } = item.totals
      board = { ...board, counts: { allow: board.counts.allow + allow, ask: board.counts.ask + ask, deny: board.counts.deny + deny } }
      continue
    }
    const [status] = parseLines(line)
    // 画面を崩す制御文字を、表示の側でも取り除く。
    if (status) board = update(board, { ...status, command: oneLine(status.command), reason: oneLine(status.reason) }, status.at)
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
    const buffer = Buffer.alloc(size - start)
    await file.read(buffer, 0, buffer.length, start)
    const text = buffer.toString("utf8")
    if (start === 0) return text
    // まとめ直した記録の件数の行は先頭にあるので、末尾だけを読むときも足す。
    const head = Buffer.alloc(Math.min(4096, start))
    await file.read(head, 0, head.length, 0)
    const first = head.toString("utf8").split("\n")[0] ?? ""
    return `${first}\n${text.slice(text.indexOf("\n") + 1)}`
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
  const items = parseLines(await readTail(path))
  const hit = items.findLast((item) => item.digest === digest && item.event === "PreToolUse" && item.state !== "reviewing")
  return hit && hit.state === "allow" && hit.mode === "enforce" && now - hit.at >= 0 && now - hit.at < REUSE_MS
    ? hit.reason
    : undefined
}

/** まだ審査がないときの表示。フックが動いているとは限らないので、待機中とは書かない。 */
const NONE: View = {
  tone: "info",
  label: "・ 安全審査 まだ審査なし",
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
