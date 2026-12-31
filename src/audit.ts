import { createHash } from "node:crypto"
import { lstat, mkdir, open, rename, rm, stat, type FileHandle } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { appendJsonLine } from "./jsonl.ts"
import { redact } from "./redact.ts"
import type { Operation, Verdict } from "./types.ts"

const MAX_BYTES = 5 * 1024 * 1024
// ローテーションは短時間で終わる。異常終了したプロセスの印だけを後で回収する。
const ROTATION_STALE_MS = 60_000

const sizeOf = (path: string) => stat(path).then((info) => info.size, () => 0)

/** ハンドルを開いた時と同じ印が、今もそのパスにあるか。 */
async function ownsLock(handle: FileHandle, path: string): Promise<boolean> {
  try {
    const [held, current] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })])
    return current.isFile() && held.dev === current.dev && held.ino === current.ino
  } catch {
    return false
  }
}

async function releaseLock(handle: FileHandle, path: string): Promise<void> {
  const own = await ownsLock(handle, path)
  await handle.close().catch(() => {})
  if (own) await rm(path, { force: true }).catch(() => {})
}

async function tryRotationLock(path: string): Promise<FileHandle | undefined> {
  const handle = await open(path, "wx", 0o600).catch(() => undefined)
  if (!handle) return undefined
  try {
    await handle.writeFile(String(process.pid))
    // PID を書く前に長時間停止して回収された場合、古いハンドルでは回転しない。
    if (await ownsLock(handle, path)) return handle
  } catch {
    // 書きかけの印はその場で消さず、他の所有者の印を消さないよう回収に任せる。
  }
  await handle.close().catch(() => {})
  return undefined
}

/** 古く、所有プロセスも生存していない印だけを回収候補にする。 */
async function staleRotationLock(path: string): Promise<boolean> {
  let handle: FileHandle | undefined
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.size > 32 || Date.now() - info.mtimeMs <= ROTATION_STALE_MS) return false
    handle = await open(path, "r")
    const held = await handle.stat()
    if (!held.isFile() || held.size > 32 || Date.now() - held.mtimeMs <= ROTATION_STALE_MS) return false
    const owner = (await handle.readFile("utf8")).trim()
    if (!(await ownsLock(handle, path))) return false
    if (owner === "") return true // PID の記録前に終了した場合
    if (!/^\d+$/.test(owner)) return false
    const pid = Number(owner)
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
    try {
      process.kill(pid, 0) // シグナルは送らず、生存の確認だけを行う。
      return false
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
    }
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** 回収の最中に異常終了した印も、削除する前に次の印を取って直列化する。 */
async function recoveryLock(lock: string): Promise<{ handle: FileHandle; path: string; stale: string[] } | undefined> {
  const stale: string[] = []
  // 異常終了が何度も重なっても無制限に探索せず、回転より追記を優先する。
  for (let index = 0; index < 4; index++) {
    const path = `${lock}.recover${index === 0 ? "" : `.${index}`}`
    const handle = await tryRotationLock(path)
    if (handle) return { handle, path, stale }
    if (!(await staleRotationLock(path))) return undefined
    stale.push(path)
  }
  return undefined
}

async function rotationLock(path: string): Promise<FileHandle | undefined> {
  const handle = await tryRotationLock(path)
  if (handle || !(await staleRotationLock(path))) return handle
  // 複数プロセスが同じ古い印を見つけても、新しい所有者の印を消さないよう回収も直列化する。
  const recovery = await recoveryLock(path)
  if (!recovery) return undefined
  try {
    if (await staleRotationLock(path)) await rm(path, { force: true }).catch(() => {})
    const claimed = await tryRotationLock(path)
    // 新しい回転の印を取った後で古い回収の印を片付ける。先に消すと別の回収が始まる。
    if (claimed) {
      for (const stale of recovery.stale) {
        if (await staleRotationLock(stale)) await rm(stale, { force: true }).catch(() => {})
      }
    }
    return claimed
  } finally {
    await releaseLock(recovery.handle, recovery.path)
  }
}

/** 1つのプロセスだけがその時点のログを回転する。他のプロセスは待たずに追記する。 */
async function rotateIfLarge(path: string): Promise<void> {
  if (await sizeOf(path) <= MAX_BYTES) return
  const lock = `${path}.rotate.lock`
  const held = await rotationLock(lock)
  if (!held) return
  try {
    // 先に古い大きさを読んだプロセスでも、回転済みの新しい記録を入れ替えない。
    if (await sizeOf(path) > MAX_BYTES) await rename(path, `${path}.1`).catch(() => {})
  } finally {
    await releaseLock(held, lock)
  }
}

/** コンテナなど、ホームのない環境でも例外にしない。 */
function homeDirectory(): string {
  try {
    return homedir() || tmpdir()
  } catch {
    return tmpdir()
  }
}

export function auditPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return join(env.XDG_STATE_HOME || join(homeDirectory(), ".local", "state"), "agent-safety-plugin", "audit.jsonl")
}

export interface AuditEntry {
  readonly operation: Operation
  readonly verdict: Verdict
  readonly mode: string
  readonly model: string
  readonly original: string
  readonly elapsedMs: number
  /** OpenCode以外から使ったときの、呼び出し元のCLI。 */
  readonly host?: string
}

/** 監査記録。失敗しても審査の結果には影響させない。 */
export class Audit {
  #queue: Promise<void> = Promise.resolve()
  readonly #path: string
  readonly #includeCommand: boolean

  constructor(path: string, includeCommand: boolean) {
    this.#path = path
    this.#includeCommand = includeCommand
  }

  write(entry: AuditEntry): Promise<void> {
    const { operation, verdict, ...rest } = entry
    const line = JSON.stringify({
      time: new Date().toISOString(),
      action: operation.action,
      // 短い秘密を総当たりで確かめられないよう、伏せた後の内容から作る。
      hash: createHash("sha256").update(redact(operation.content)).digest("hex").slice(0, 16),
      ...(this.#includeCommand ? { command: redact(operation.content.slice(0, 20_000)).slice(0, 500) } : {}),
      complete: operation.complete,
      ...verdict,
      // 失敗の理由には、APIの応答（鍵を含むことがある）が入る。
      reason: redact(verdict.reason),
      ...rest,
    })
    this.#queue = this.#queue.then(() => this.#append(line)).catch(() => {})
    return this.#queue
  }

  async #append(line: string): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 })
    // 回転に失敗しても、審査の記録は追記する。
    await rotateIfLarge(this.#path).catch(() => {})
    await appendJsonLine(this.#path, line)
  }
}
