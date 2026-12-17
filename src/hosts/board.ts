/**
 * Claude Code・Codex CLIの画面に出す審査の状態。フックは1回ごとに別のプロセスなので、会話ごとのファイルに
 * 1行ずつ足し、表示の側が読み直して組み立てる。並行する審査が互いの行を消さないよう、書き換えはしない。
 * 表示だけに使い、審査の判断には使わない。
 */
import { createHash } from "node:crypto"
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { auditPath } from "../audit.ts"
import { isStatus, oneLine, type Status } from "../status.ts"
import { EMPTY, render, STATE_LABELS, update, type Board, type View } from "../view.ts"
import type { Host } from "./input.ts"

type Env = Readonly<Record<string, string | undefined>>

/** 更新のない会話の記録を残す期間。 */
const KEEP_MS = 3 * 24 * 60 * 60 * 1000

/** 監査記録と同じ場所の下に置く。会話のIDはそのままファイル名にしない。 */
export function statusPath(host: Host, sessionID: string, env: Env = process.env): string {
  const name = createHash("sha256").update(sessionID).digest("hex").slice(0, 32)
  return join(dirname(auditPath(env as NodeJS.ProcessEnv)), "status", `${host}-${name}.jsonl`)
}

/** 1つの会話の状態を、知らせた順に書く。失敗しても審査には影響させない。 */
export class StatusLog {
  #queue: Promise<void> = Promise.resolve()
  readonly #path: string

  constructor(path: string) {
    this.#path = path
  }

  write(status: Status, at = Date.now()): void {
    const line = `${JSON.stringify({ at, ...status })}\n`
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {})
  }

  /** 書き終わるのを待つ。 */
  flush(): Promise<void> {
    return this.#queue
  }

  async #append(line: string): Promise<void> {
    const folder = dirname(this.#path)
    const known = await stat(this.#path).catch(() => undefined)
    if (!known) {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await prune(folder, Date.now())
    }
    await appendFile(this.#path, line, { mode: 0o600 })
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

/** 記録から、今の状態を組み立てる。書きかけや形の合わない行は飛ばす。 */
export async function readBoard(path: string): Promise<Board> {
  const text = await readFile(path, "utf8").catch(() => "")
  let board = EMPTY
  for (const line of text.split("\n")) {
    if (line === "") continue
    let item: unknown
    try {
      item = JSON.parse(line)
    } catch {
      continue
    }
    const at = (item as { at?: unknown } | null)?.at
    if (typeof at !== "number" || !isStatus(item)) continue
    // 画面を崩す制御文字を、表示の側でも取り除く。
    board = update(board, { ...item, command: oneLine(item.command), reason: oneLine(item.reason) }, at)
  }
  return board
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
