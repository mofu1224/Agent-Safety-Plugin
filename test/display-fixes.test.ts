import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { readBoard, statusPath, StatusLog } from "../src/hosts/board.ts"
import type { Status } from "../src/status.ts"
import { EMPTY, fit, needsTick, render, STALE_MS, textWidth, update } from "../src/view.ts"

const status = (value: Partial<Status>): Status => ({
  id: "1",
  sessionID: "s",
  action: "shell",
  command: "make",
  state: "reviewing",
  mode: "enforce",
  reason: "",
  source: "",
  elapsedMs: 0,
  ...value,
})

const temporaryRoot = () => mkdtemp(join(process.env.TEMP ?? tmpdir(), "asp-display-"))

test("表示の描き直し: 時計が飛んでも、中断を描いてから止める", () => {
  const board = update(EMPTY, status({ reason: "承認の判断" }), 1000)
  // 最後に描いたのが審査中のときは、時計が大きく飛んだ後でも描き直す。
  assert.equal(needsTick(board, 1000 + STALE_MS - 1), true)
  assert.equal(render(board, 1000 + STALE_MS - 1)?.label.startsWith("◌ 審査中"), true)
  // 飛んだ後の時刻で描けば中断になり、それ以降は描き直さない。
  const late = 1000 + STALE_MS + 10_000
  assert.equal(render(board, late)?.label, "? 中断 審査の結果が届きません")
  assert.equal(needsTick(board, late), false)
})

test("表示の描き直し: 最後に描いた時刻より後に始まった審査も描き直す", () => {
  const board = update(EMPTY, status({}), 5000)
  assert.equal(needsTick(board, 1000), true)
  assert.equal(needsTick(EMPTY, 1000), false)
})

test("表示: 操作の名前の制御文字を取り除く", () => {
  const board = update(EMPTY, status({ action: "edit\x1b]0;pwned\x07\x1b[2J", command: "a.txt" }), 0)
  const command = render(board, 10)?.command ?? ""
  assert.doesNotMatch(command, /[\x00-\x1f\x7f]/)
  assert.equal(command, "edit ]0;pwned [2J a.txt")
})

test("表示幅: 西夏文字・かなの補助・囲み漢字の補助は2桁", () => {
  for (const char of ["\u{17000}", "\u{18800}", "\u{16FE0}", "\u{1B001}", "\u{1B150}", "🈐", "🈀"]) assert.equal(textWidth(char), 2, char)
  assert.equal(fit("🈐🈐🈐", 4), "🈐…")
  assert.equal(fit("\u{1B001}\u{1B001}", 4), "\u{1B001}\u{1B001}")
})

test("記録: 残った一時ファイルとまとめ直し中の印を消す", async () => {
  const root = await temporaryRoot()
  try {
    const env = { XDG_STATE_HOME: root }
    const path = statusPath("claude", "new", env)
    const folder = dirname(path)
    await mkdir(folder, { recursive: true })
    const hash = "0".repeat(32)
    const old = [`claude-${hash}.jsonl.1234.tmp`, `codex-${hash}.jsonl.lock`, "methods.json.99.tmp"]
    const fresh = [`claude-${hash}.jsonl.5678.tmp`, `claude-${hash}.jsonl`, "methods.json", "other.tmp"]
    const hourAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    for (const name of [...old, ...fresh]) await writeFile(join(folder, name), "")
    for (const name of [...old, "other.tmp", `claude-${hash}.jsonl`, "methods.json"]) await utimes(join(folder, name), hourAgo, hourAgo)
    const log = new StatusLog(path)
    log.write(status({}))
    await log.flush()
    const left = await readdir(folder)
    for (const name of old) assert.equal(left.includes(name), false, name)
    for (const name of fresh) assert.equal(left.includes(name), true, name)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const WORKER = `
const { StatusLog } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/hosts/board.ts")).href)})
const log = new StatusLog(process.argv[1])
for (let i = 0; i < 20; i++)
  log.write({ id: "p" + process.pid + "-" + i, sessionID: "s", action: "shell", command: "z".repeat(250), state: "ask", mode: "enforce", reason: "r", source: "rule", elapsedMs: 1 })
await log.flush()
`

const runWorker = (path: string) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", WORKER, path], { stdio: ["ignore", "ignore", "pipe"] })
    let error = ""
    child.stderr.on("data", (chunk) => (error += chunk))
    child.on("error", reject)
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(error))))
  })

test("記録: 並行するプロセスがまとめ直しても行を失わない", async () => {
  const root = await temporaryRoot()
  try {
    const path = statusPath("claude", "concurrent", { XDG_STATE_HOME: root })
    await mkdir(dirname(path), { recursive: true })
    const lines: string[] = []
    let size = 0
    for (let i = 0; size <= 1024 * 1024 + 4096; i++) {
      const line = JSON.stringify({ ...status({ id: `a${i}`, state: "allow", source: "rule", command: "y".repeat(300) }), at: i })
      lines.push(line)
      size += Buffer.byteLength(line) + 1
    }
    await writeFile(path, `${lines.join("\n")}\n`)
    await Promise.all(Array.from({ length: 12 }, () => runWorker(path)))
    // まとめ直しが実際に行われたうえで、件数が合う。
    assert.ok((await stat(path)).size < 1024 * 1024)
    const { counts } = await readBoard(path)
    assert.deepEqual(counts, { allow: lines.length, ask: 240, deny: 0 })
    const left = await readdir(dirname(path))
    assert.deepEqual(left.filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("表示: 絵文字の書記素を分割せず、修飾子とキーキャップを2桁に数える", () => {
  for (const item of ["👍🏽", "1️⃣", "🇯🇵", "👩‍💻"]) {
    assert.equal(textWidth(item), 2, item)
    assert.equal(fit(item + "abc", 3), item + "…", item)
    assert.equal(fit("x" + item + "yz", 3), "x…", item)
  }
  assert.equal(textWidth("e\u0301"), 1)
  assert.equal(fit("e\u0301abc", 2), "e\u0301…")
  assert.equal(textWidth("あ𠮷"), 4)
})
