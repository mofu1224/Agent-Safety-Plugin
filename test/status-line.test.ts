import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { promisify, stripVTControlCharacters } from "node:util"
import { parse } from "smol-toml"
import { agyCommand, changeAgyStatus, changeClaudeStatus, changeCodexStatus, claudeCommand, CODEX_SERVER } from "../scripts/status-line.ts"
import { backupTargets, cleanBackups, cleanOldVersions, detectHosts, parseHosts, removeDuplicateAgyHooks, statusOf } from "../scripts/setup.ts"
import { handle } from "../src/hook.ts"
import { currentView, readBoard, recentVerdict, StatusLog, statusPath } from "../src/hosts/board.ts"
import { respond, statusTree } from "../src/status-server.ts"
import { renderStatusInput, statusLine } from "../src/statusline.ts"
import { oneLine, type Status } from "../src/status.ts"
import { textWidth } from "../src/view.ts"

const run = promisify(execFile)
const root = join(import.meta.dirname, "..")
let dir: string
let env: Record<string, string>

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "safety-status-"))
  env = { XDG_STATE_HOME: join(dir, "state") }
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const status = (extra: Partial<Status> = {}): Status => ({
  id: "1",
  sessionID: "s",
  action: "shell",
  command: "npm publish",
  state: "allow",
  mode: "enforce",
  reason: "安全と判断",
  source: "model",
  elapsedMs: 812,
  ...extra,
})

// ---- 記録 ----

test("並行する審査の状態を足し合わせ、書きかけの行は飛ばす", async () => {
  const path = statusPath("claude", "parallel", env)
  const logs = Array.from({ length: 20 }, () => new StatusLog(path))
  logs.forEach((log, index) => log.write(status({ id: String(index), state: index % 4 === 0 ? "deny" : "allow" })))
  await Promise.all(logs.map((log) => log.flush()))
  await writeFile(path, `${await readFile(path, "utf8")}{"at":1,"id":"half`)
  assert.deepEqual((await readBoard(path)).counts, { allow: 15, deny: 5, ask: 0 })
})

test("中断で壊れた行より前の許可を再利用せず、次の結果を独立して記録する", async () => {
  const path = statusPath("claude", "interrupted", env)
  const log = new StatusLog(path)
  const request = { digest: "operation", event: "PreToolUse" }
  log.write({ ...status(), ...request }, 100)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 101), "安全と判断")
  await writeFile(path, '{"at":102,"id":"half', { flag: "a" })
  assert.equal(await recentVerdict(path, request.digest, 103), undefined)
  log.write({ ...status({ state: "deny", reason: "拒否" }), ...request }, 104)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 105), undefined)
  assert.deepEqual((await readBoard(path)).counts, { allow: 1, deny: 1, ask: 0 })
  log.write({ ...status(), ...request }, 106)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 107), "安全と判断")
})

test("同じ操作の再審査中や設定読込失敗後は、以前の許可を再利用しない", async () => {
  const path = join(dir, "interrupted-review.jsonl")
  const log = new StatusLog(path)
  const request = { digest: "operation", event: "PreToolUse" }
  log.write({ ...status(), ...request }, 100)
  log.write({ ...status({ state: "reviewing" }), ...request, digest: "other" }, 101)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 102), "安全と判断")
  log.write({ ...status({ state: "reviewing" }), ...request }, 103)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 104), undefined)
  log.write({ ...status(), ...request }, 105)
  log.write(status({ state: "ask", source: "failure" }), 106)
  await log.flush()
  assert.equal(await recentVerdict(path, request.digest, 107), undefined)
})

test("壊れた集計行は件数に含めず、直前の許可も使わない", async () => {
  const path = join(dir, "broken-totals.jsonl")
  const first = { ...status(), at: 100, digest: "operation", event: "PreToolUse" }
  await writeFile(path, [
    JSON.stringify(first),
    JSON.stringify({ ...first, totals: null }),
    JSON.stringify({ at: 101, totals: { allow: -1, ask: 0, deny: 0 } }),
    "",
  ].join("\n"))
  assert.deepEqual((await readBoard(path)).counts, { allow: 1, deny: 0, ask: 0 })
  assert.equal(await recentVerdict(path, first.digest, 102), undefined)
})

test("大きな記録の先頭の許可を使い回さず、読取範囲の行頭は残す", async () => {
  const path = join(dir, "large.jsonl")
  const item = { ...status(), at: 100, event: "PreToolUse" }
  const first = JSON.stringify({ ...item, digest: "old" })
  const last = JSON.stringify({ ...item, digest: "current", state: "deny" })
  const padding = " ".repeat(2 * 1024 * 1024 - Buffer.byteLength(last) - 1)
  await writeFile(path, `${first}\n${last}${padding}\n`)
  assert.deepEqual((await readBoard(path)).counts, { allow: 0, deny: 1, ask: 0 })
  assert.equal(await recentVerdict(path, "old", 101), undefined)
})

test("審査中は経過時間を、終わったら結果を出し、会話ごとに分ける", async () => {
  const path = statusPath("codex", "flow", env)
  const log = new StatusLog(path)
  log.write(status({ state: "reviewing", reason: "承認の判断", source: "" }), 1000)
  log.write(status({ state: "reviewing", reason: "安全性の判断", source: "" }), 1400)
  await log.flush()
  assert.equal((await currentView(path, 1600)).label, "◌ 審査中 安全性の判断 600ms")
  log.write(status(), 1812)
  await log.flush()
  assert.equal((await currentView(path, 9000)).label, "✓ 許可 安全と判断 812ms")
  assert.equal((await currentView(statusPath("codex", "other", env))).label, "安全審査 まだ審査なし")
  assert.notEqual(path, statusPath("claude", "flow", env))
})

test("会話のIDはファイル名に使わず、古い記録は新しい会話の最初に消す", async () => {
  const path = statusPath("claude", "../../evil", env)
  assert.match(path, /status[\\/]claude-[0-9a-f]{32}\.jsonl$/)
  const old = statusPath("claude", "old", env)
  const other = join(dirname(old), "memo.txt")
  await mkdir(dirname(old), { recursive: true })
  for (const file of [old, other]) {
    await writeFile(file, "")
    await utimes(file, 1, 1)
  }
  const log = new StatusLog(path)
  log.write(status())
  await log.flush()
  const names = await readdir(dirname(old))
  assert.ok(!names.some((name) => old.endsWith(name)))
  assert.ok(names.includes("memo.txt"))
})

test("フックは審査の経過と結果を書き、秘密は伏せる。対象外の操作は書かない", async () => {
  const config = join(dir, "config.json")
  await writeFile(config, JSON.stringify({ model: "openrouter/m", audit: false }))
  const input = (session_id: string, tool_name: string, tool_input: object) => ({
    session_id,
    transcript_path: null,
    cwd: "/work",
    hook_event_name: "PreToolUse",
    tool_name,
    tool_input,
  })
  const call = (host: "claude" | "codex", event: object, error?: Error) =>
    handle(host, event, {
      configPath: config,
      env,
      platform: "linux",
      apis: () => ({
        decisions: async ({ questions }) => {
          if (error) throw error
          return { answers: questions.map(({ name }) => ({ type: "predicate", name, probability: 0.02 })) }
        },
        text: async () => ({ text: "" }),
      }),
    })
  const token = `ghp_${"a1B2".repeat(9)}`
  await call("claude", input("hook", "Bash", { command: `make deploy TOKEN=${token}` }))
  const text = await readFile(statusPath("claude", "hook", env), "utf8")
  const records = text.trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual([records.at(0).state, records.at(-1).state], ["reviewing", "allow"])
  assert.ok(records.every(item => item.digest && item.digest === records[0].digest && item.event === "PreToolUse"))
  assert.ok(!text.includes(token))

  await call("claude", input("none", "Read", { file_path: "/a" }))
  await assert.rejects(readFile(statusPath("claude", "none", env)))

  // Codexでは確認が拒否になるので、表示も拒否にする。
  const failed = Object.assign(new Error("boom"), { status: 400 })
  await call("claude", input("fail", "Bash", { command: "make x" }), failed)
  await call("codex", input("fail", "Bash", { command: "make x" }), failed)
  assert.match((await currentView(statusPath("claude", "fail", env))).label, /^\? 要確認 審査失敗/)
  assert.match((await currentView(statusPath("codex", "fail", env))).label, /^✗ 拒否 審査失敗/)
})

test("表示の記録を書けなくても、判定は変わらない", async () => {
  const blocked = join(dir, "blocked")
  await writeFile(blocked, "")
  const config = join(dir, "blocked.json")
  await writeFile(config, JSON.stringify({ model: "openrouter/m" }))
  const event = {
    session_id: "s",
    transcript_path: null,
    cwd: "/work",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git status" },
  }
  const result = (await handle("claude", event, { configPath: config, env: { XDG_STATE_HOME: blocked } })) as any
  assert.equal(result.hookSpecificOutput.permissionDecision, "allow")
})

// ---- 表示 ----

test("Claude Codeの1行は、どの幅でもはみ出さず、制御文字を残さない", async () => {
  const path = statusPath("claude", "width", env)
  const log = new StatusLog(path)
  log.write(status({ state: "deny", command: `日本語 \u001b[31m\n${"x".repeat(400)}`, reason: "元に戻せない変更（97%）・承認なし（3%）" }))
  await log.flush()
  const view = await currentView(path)
  for (const columns of [1, 5, 12, 20, 40, 60, 80, 120, 300]) {
    const line = stripVTControlCharacters(statusLine(view, columns))
    assert.ok(textWidth(line) <= Math.max(1, columns - 4), `${columns}: ${textWidth(line)}`)
    assert.ok(!/\p{Cc}/u.test(line))
  }
  const wide = stripVTControlCharacters(statusLine(view, 120))
  assert.match(wide, /^✗ 拒否 元に戻せない変更（97%）・承認なし（3%） 812ms {2}日本語.*… {2}許可0 拒否1 要確認0$/)
})

test("端末幅が不正でも既定幅に戻り、過大な幅は表示を制限する", async () => {
  const view = await currentView(statusPath("claude", "width-limit", env))
  const normal = statusLine(view, 80)
  for (const width of [NaN, Infinity, -Infinity, -1, 0, 0.5]) assert.equal(statusLine(view, width), normal)
  assert.equal(statusLine(view, 15.9), statusLine(view, 15))
  const large = statusLine(view, 4096)
  assert.equal(statusLine(view, Number.MAX_VALUE), large)
  assert.ok(textWidth(stripVTControlCharacters(large)) <= 4092)
})

test("Claude Code と Antigravity CLI の異常な端末幅を安全に処理する", async () => {
  for (const host of ["claude", "agy"] as const) {
    const input = { session_id: "width-limit" }
    const normal = await renderStatusInput(input, host, env)
    const fallback = await renderStatusInput(input, host, { ...env, COLUMNS: "40" })
    for (const width of ["Infinity", "NaN", "-5", "0", "0.5", "invalid"]) {
      assert.equal(await renderStatusInput(input, host, { ...env, COLUMNS: width }), normal)
    }
    for (const width of [Infinity, NaN, -5, 0, 0.5, "80"]) {
      assert.equal(await renderStatusInput({ ...input, terminal_width: width }, host, { ...env, COLUMNS: "40" }), fallback)
    }
    const capped = await renderStatusInput({ ...input, terminal_width: 4096 }, host, env)
    assert.equal(await renderStatusInput({ ...input, terminal_width: 1e50 }, host, env), capped)
    assert.equal(await renderStatusInput(input, host, { ...env, COLUMNS: "1e50" }), capped)
    assert.equal(await renderStatusInput({ ...input, terminal_width: 80 }, host, { ...env, COLUMNS: "40" }), normal)
  }
})

test("Codexの部品は、標準の項目を残して2行目に状態を出す", async () => {
  const view = { tone: "success", label: "✓ 許可 安全と判断", command: "npm test", summary: "許可1 拒否0 要確認0" } as const
  const state = {
    config: { statusline_items: ["model-with-reasoning", "current-dir", "thread-name", "five-hour-limit"] },
    thread: { id: "t", name: null, model: { display_name: "gpt", reasoning_level: "high" }, workspace: { cwd: "/home/u/work" } },
  }
  const flat = (node: any): string => (typeof node === "string" ? node : node.children.map(flat).join(""))
  const tree = statusTree(view, state, "/home/u") as any
  assert.deepEqual(tree.children.map(flat), ["gpt high · ~/work", "✓ 許可 安全と判断 · 許可1 拒否0 要確認0 · npm test"])
  assert.equal((statusTree(view, {}) as any).children.length, 1)
  assert.equal(flat((statusTree(view, state, "/home/use") as any).children[0]), "gpt high · /home/u/work")
})

test("MCPサーバーは、モデルに見せないツールを宣言し、会話の状態を返す", async () => {
  const log = new StatusLog(statusPath("codex", "thread-1", env))
  log.write(status())
  await log.flush()
  const child = spawn(process.execPath, [join(root, "src", "status-server.ts")], { env: { ...process.env, ...env } })
  let output = ""
  child.stdout.on("data", (chunk) => (output += chunk))
  const uri = "ui://agent-safety-plugin/status"
  const _meta = { "com.openai/codex-statusline-state": { thread: { id: "thread-1" } } }
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "resources/read", params: { uri, _meta } },
    { id: 4, method: "unknown" },
  ]
  child.stdin.end(requests.map((item) => JSON.stringify({ jsonrpc: "2.0", ...item })).join("\n"))
  await new Promise((done) => child.on("close", done))
  const replies = output.trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(replies.map((item) => item.id), [1, 2, 3, 4])
  assert.equal(replies[0].result.protocolVersion, "2025-11-25")
  assert.deepEqual(replies[1].result.tools[0]._meta, {
    ui: { visibility: ["app"] },
    "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] },
  })
  const [content] = replies[2].result.contents
  assert.equal(content.mimeType, "application/json")
  assert.match(content.text, /✓ 許可 安全と判断 812ms/)
  assert.equal(replies[3].error.code, -32601)
  assert.ok(((await respond({ id: 5, method: "resources/read", params: { uri: "ui://other" } }, env)) as any).error)
})

// ---- 登録 ----

test("Claude Codeの表示は、ほかの設定を残して入れ、外せる。ほかの表示は上書きしない", () => {
  // Windowsでは引用符を使わず、空白を含むフォルダは短い名前にする（ファイル名は残す）。
  const short = (path: string) => ({ "C:\\Program Files\\nodejs": "C:\\PROGRA~1\\nodejs", "C:\\a b\\src": "C:\\AB~1\\src" })[path]
  const command = claudeCommand("C:\\Program Files\\nodejs\\node.exe", "C:\\a b\\src\\statusline.ts", "win32", short)
  assert.equal(command, "C:/PROGRA~1/nodejs/node.exe C:/AB~1/src/statusline.ts agent-safety-plugin")
  assert.throws(() => claudeCommand("C:\\a b\\node.exe", "C:\\x.ts", "win32", () => undefined), /短い名前/)
  assert.equal(claudeCommand("/usr/bin/node", "/o/src/statusline.ts", "linux"), "/usr/bin/node /o/src/statusline.ts agent-safety-plugin")
  assert.equal(claudeCommand("/usr/bin/node", "/a b/src/statusline.ts", "linux"), "/usr/bin/node '/a b/src/statusline.ts' agent-safety-plugin")
  const before = '{\r\n  // メモ\r\n  "model": "opus"\r\n}\r\n'
  const { text, kept } = changeClaudeStatus(before, command)
  assert.equal(kept, false)
  assert.match(text, /\/\/ メモ/)
  assert.match(text, /"refreshInterval": 1/)
  assert.equal(changeClaudeStatus(text, command).text, text)
  assert.equal(changeClaudeStatus(text, undefined).text, before)
  const other = '{"statusLine":{"type":"command","command":"mine.sh"}}'
  assert.deepEqual(changeClaudeStatus(other, command), { text: other, kept: true })
  assert.equal(changeClaudeStatus(other, undefined).text, other)
})

test("POSIXの表示は、空白・引用符・バックスラッシュを含む絶対パスをそのまま実行する", { skip: process.platform === "win32" }, async () => {
  const folder = join(dir, "a b'c\\d$e")
  await mkdir(folder)
  const node = join(folder, "my node")
  const script = join(folder, "statusline.ts")
  await symlink(process.execPath, node)
  await writeFile(script, "console.log(JSON.stringify(process.argv.slice(2)))\n")
  for (const [command, change, args] of [
    [claudeCommand(node, script), changeClaudeStatus, ["agent-safety-plugin"]],
    [agyCommand(node, script), changeAgyStatus, ["agy", "agent-safety-plugin"]],
  ] as const) {
    const registered = change("{}", command)
    const stored = JSON.parse(registered.text).statusLine.command
    // PATH に node が無くても、指定した node と入口を実際の sh から実行できる。
    const result = await run("/bin/sh", ["-c", stored], { env: { ...process.env, PATH: "" } })
    assert.deepEqual(JSON.parse(result.stdout), args)
    assert.equal(change(registered.text, command).text, registered.text)
    assert.deepEqual(JSON.parse(change(registered.text, undefined).text), {})
  }
})

test("Codexの表示は、書式とほかの設定を残して入れ、外せる", () => {
  const server = { node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\a b\\status-server.ts" }
  const sources = [
    "",
    'model = "x" # メモ\r\n\r\n[tui]\r\nscreen_reader_detection_done = true\r\n\r\n[tui.nux]\r\n"a" = 2\r\n\r\n[mcp_servers.other]\r\ncommand = \'C:\\x.exe\'\r\n',
    '[tui.nux]\na = 1\n\n[[items]]\nd = 2026-12-17T00:00:00Z\n',
  ]
  for (const source of sources) {
    const added = changeCodexStatus(source, server)
    const config = JSON.parse(JSON.stringify(parse(added.text)))
    assert.deepEqual(config.tui.status_line_provider, { server: CODEX_SERVER, tool: "status" })
    assert.deepEqual(config.mcp_servers[CODEX_SERVER], { command: server.node, args: [server.script] })
    for (const line of source.split(/\r?\n/)) assert.ok(added.text.includes(line), line)
    assert.equal(changeCodexStatus(added.text, server).text, added.text)
    // 配置先を替えて入れ直しても、登録は1つ。
    const moved = changeCodexStatus(added.text, { ...server, script: "/new.ts", stateHome: "/state" }).text
    assert.equal(moved.split(`[mcp_servers.${CODEX_SERVER}]`).length, 2)
    assert.equal((parse(moved) as any).mcp_servers[CODEX_SERVER].env.XDG_STATE_HOME, "/state")
    const removed = parse(changeCodexStatus(moved, undefined).text) as any
    assert.equal(removed.mcp_servers?.[CODEX_SERVER], undefined)
    assert.equal(removed.tui?.status_line_provider, undefined)
  }
})

test("Codexの表示は、CRLFとLFが混ざった config.toml でも、各行の改行を残して入れ替えられる", () => {
  const server = { node: "node", script: "/old/status-server.ts" }
  const base = changeCodexStatus('model = "x"\ndesc = """\n複数行\n"""\n[tui]\n# メモ\ntheme = "dark"\n', server).text
  // 末尾に CRLF の行が1つだけある（実機の PC で、これが原因で更新が止まった）。
  const mixed = `${base}[mcp_servers.figma]\r\nurl = "https://example.invalid/mcp"\n`
  const moved = changeCodexStatus(mixed, { ...server, script: "/new/status-server.ts" }).text
  const config = parse(moved) as any
  assert.deepEqual(config.mcp_servers[CODEX_SERVER].args, ["/new/status-server.ts"])
  assert.equal(config.desc, "複数行\n")
  assert.equal(config.mcp_servers.figma.url, "https://example.invalid/mcp")
  assert.equal(moved.match(/\r\n/g)?.length, 1)
  const removed = changeCodexStatus(moved, undefined).text
  assert.equal((parse(removed) as any).mcp_servers[CODEX_SERVER], undefined)
  assert.equal(removed.match(/\r\n/g)?.length, 1)
  // CRLFが多いファイルでは、足す行もCRLFにする。
  const crlf = changeCodexStatus('a = 1\r\nb = 2\r\n', server).text
  assert.ok(!/[^\r]\n/.test(crlf), JSON.stringify(crlf))
})

test("Codexの表示を外しても入れ直しても、利用者のコメントは残り、足した [tui] は片付く", () => {
  const server = { node: "node", script: "s.ts" }
  const plain = 'model = "x"\n'
  const added = changeCodexStatus(plain, server).text
  assert.equal(changeCodexStatus(added, undefined).text, plain)

  const memo = `${added}# 大事なメモ\n[mcp_servers.other]\ncommand = "o"\n`
  for (const text of [changeCodexStatus(memo, undefined).text, changeCodexStatus(memo, { ...server, script: "n.ts" }).text]) {
    assert.match(text, /# 大事なメモ\n\[mcp_servers\.other\]/)
    assert.equal((parse(text) as any).mcp_servers.other.command, "o")
  }
  // もとからある [tui] の中身は残す。
  const own = '[tui]\ntheme = "dark"\n'
  assert.equal(changeCodexStatus(changeCodexStatus(own, server).text, undefined).text, own)
})

test("Codexの表示を入れ直しても、利用者が登録の表に足した項目は残す", () => {
  const server = { node: "node", script: "s.ts" }
  const added = changeCodexStatus('model = "x"\n', server).text
  const edited = added.replace(`args = ["s.ts"]`, `args = ["s.ts"]\nenabled = false\nstartup_timeout_sec = 30`)
  const again = parse(changeCodexStatus(edited, { ...server, script: "n.ts" }).text) as any
  assert.deepEqual({ ...again.mcp_servers[CODEX_SERVER] }, { command: "node", args: ["n.ts"], enabled: false, startup_timeout_sec: 30 })
  // 複数行の値のように残せない形なら、書き換えずに止める。
  const multi = added.replace(`args = ["s.ts"]`, `args = ["s.ts"]\ntools = [\n  "a",\n]`)
  assert.throws(() => changeCodexStatus(multi, { ...server, script: "n.ts" }), /手動|読めません/)
})

test("Codexでほかの表示を選んでいるときと、書き換えられない形のときは、触らない", () => {
  const server = { node: "node", script: "s.ts" }
  for (const source of ['[tui]\nstatus_line_provider = "default"\n', '[tui]\nstatus_line_provider = { server = "a", tool = "b" }\n']) {
    assert.deepEqual(changeCodexStatus(source, server), { text: source, kept: true })
    assert.equal(changeCodexStatus(source, undefined).text, source)
  }
  assert.throws(() => changeCodexStatus("tui = { theme = \"a\" }\n", server), /config\.toml/)
  assert.throws(() => changeCodexStatus("a = \n", server), /読めません/)
})

test("登録のスクリプトは、フックと表示を入れて外し、--file だけなら本番のconfig.tomlに触らない", async () => {
  const script = join(root, "scripts", "hooks.ts")
  const home = join(dir, "home")
  await mkdir(home, { recursive: true })
  const options = { env: { ...process.env, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home } }
  await run(process.execPath, [script, "claude"], options)
  await run(process.execPath, [script, "codex"], options)
  const claude = JSON.parse(await readFile(join(home, "settings.json"), "utf8"))
  assert.ok(claude.hooks.PreToolUse && claude.statusLine)
  assert.ok((parse(await readFile(join(home, "config.toml"), "utf8")) as any).tui.status_line_provider)
  await run(process.execPath, [script, "claude", "--remove"], options)
  await run(process.execPath, [script, "codex", "--remove"], options)
  assert.deepEqual(JSON.parse(await readFile(join(home, "settings.json"), "utf8")), {})

  await rm(join(home, "config.toml"))
  await run(process.execPath, [script, "codex", "--file", join(home, "x.json")], options)
  await assert.rejects(readFile(join(home, "config.toml")))
  await run(process.execPath, [script, "claude", "--no-status"], options)
  assert.equal(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).statusLine, undefined)
})

test("登録のスクリプトは、同じファイルを別の書き方で指しても、フックと表示の両方を残す", async () => {
  const script = join(root, "scripts", "hooks.ts")
  const work = join(dir, "same")
  await mkdir(join(work, "rel"), { recursive: true })
  // 相対パスの CLAUDE_CONFIG_DIR。
  await run(process.execPath, [script, "claude"], { cwd: work, env: { ...process.env, CLAUDE_CONFIG_DIR: "rel" } })
  const settings = JSON.parse(await readFile(join(work, "rel", "settings.json"), "utf8"))
  assert.ok(settings.hooks?.PreToolUse && settings.statusLine)
  // --file と --status-file が同じファイル（Windowsでは大文字と小文字の違いも同じとみなす）。
  const file = join(work, "s.json")
  const other = process.platform === "win32" ? join(work, "S.JSON") : file
  await run(process.execPath, [script, "claude", "--file", file, "--status-file", other], { cwd: work })
  const both = JSON.parse(await readFile(file, "utf8"))
  assert.ok(both.hooks?.PreToolUse && both.statusLine)
})

test("Claude Codeの表示の入口は、読めない入力では何も出さずに正常に終わる", async () => {
  const entry = join(root, "src", "statusline.ts")
  for (const input of ["", "{", "null", "[]", '{"session_id":1}']) {
    const child = spawn(process.execPath, [entry], { env: { ...process.env, ...env } })
    let output = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    child.stderr.on("data", (chunk) => (output += chunk))
    child.stdin.end(input)
    const code = await new Promise((done) => child.on("close", done))
    assert.deepEqual([code, output], [0, ""], input)
  }
})

test("表示用のコマンドは、秘匿処理をしてから縮め、文字を途中で割らない", async () => {
  const config = join(dir, "cut.json")
  await writeFile(config, JSON.stringify({ model: "openrouter/m", audit: false }))
  const token = `ghp_${"a1B2".repeat(9)}`
  await handle(
    "claude",
    {
      session_id: "cut",
      transcript_path: null,
      cwd: "/work",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: `echo${" ".repeat(1990)}${token}` },
    },
    { configPath: config, env, platform: "linux", apis: () => ({ decisions: async () => ({ answers: [] }), text: async () => ({ text: "" }) }) },
  )
  const text = await readFile(statusPath("claude", "cut", env), "utf8")
  assert.ok(!text.includes("ghp_"), text)
  const emoji = oneLine("😀".repeat(400))
  assert.ok(emoji.isWellFormed())
  assert.equal([...emoji].length, 301)
})

test("版の表記は、package.json・プラグイン・表示のサーバーで揃う", async () => {
  const read = async (path: string) => JSON.parse(await readFile(join(root, path), "utf8")).version
  const version = await read("package.json")
  assert.equal(await read(".claude-plugin/plugin.json"), version)
  assert.equal(await read(".antigravity-plugin/plugin.json"), version)
  assert.equal(((await respond({ id: 1, method: "initialize", params: {} })) as any).result.serverInfo.version, version)
})

test("Antigravity CLIの表示は、stack_with_default を付けて登録・入れ替え・削除でき、他設定を壊さない", () => {
  const short = (path: string) => ({ "C:\\Program Files\\nodejs": "C:\\PROGRA~1\\nodejs" })[path]
  const cmd = agyCommand("C:\\Program Files\\nodejs\\node.exe", "C:\\p\\src\\statusline.ts", "win32", short)
  assert.equal(cmd, "C:/PROGRA~1/nodejs/node.exe C:/p/src/statusline.ts agy agent-safety-plugin")
  const first = changeAgyStatus('{\n  "model": "Gemini 4 Neon (High)"\n}\n', cmd)
  assert.equal(first.kept, false)
  const parsed = JSON.parse(first.text)
  assert.equal(parsed.model, "Gemini 4 Neon (High)")
  assert.deepEqual(parsed.statusLine, { type: "command", command: cmd, enabled: true, stack_with_default: true })
  assert.equal(changeAgyStatus(first.text, cmd).text, first.text)
  const updated = changeAgyStatus(first.text, "node /new/src/statusline.ts agy agent-safety-plugin")
  assert.equal(JSON.parse(updated.text).statusLine.command, "node /new/src/statusline.ts agy agent-safety-plugin")
  const removed = changeAgyStatus(updated.text, undefined)
  assert.equal(JSON.parse(removed.text).statusLine, undefined)
  // 文字列形式の自プラグイン statusLine も認識して置き換え・削除できる。
  const strOurs = JSON.stringify({ statusLine: "node /old/src/statusline.ts agy agent-safety-plugin" })
  const replaced = changeAgyStatus(strOurs, cmd)
  assert.equal(replaced.kept, false)
  assert.deepEqual(JSON.parse(replaced.text).statusLine, { type: "command", command: cmd, enabled: true, stack_with_default: true })
  assert.equal(JSON.parse(changeAgyStatus(strOurs, undefined).text).statusLine, undefined)

  // ほかのステータス行は上書きしない（オブジェクト形式・文字列形式とも）。
  for (const custom of [
    JSON.stringify({ statusLine: { type: "command", command: "~/.gemini/custom.sh" } }),
    JSON.stringify({ statusLine: "~/.gemini/custom.sh" }),
  ]) {
    const kept = changeAgyStatus(custom, cmd)
    assert.equal(kept.kept, true)
    assert.equal(kept.text, custom)
  }
})

test("Antigravity CLIの statusLine は、conversation_id・terminal_width・サブエージェントの親ID・起動直後を扱う", async () => {
  // 起動直後（conversation_id が空）でも「まだ審査なし」を出す。
  const empty = await renderStatusInput({ product: "antigravity", conversation_id: "", terminal_width: 120 }, "agy", env)
  assert.ok(empty && /まだ審査なし/.test(stripVTControlCharacters(empty)))

  // サブエージェントの審査も、rootConversationId の表示に反映される。
  const config = join(dir, "agy-sub-config.json")
  await writeFile(config, JSON.stringify({ model: "openrouter/liquid/d1.3-ultra" }))
  await handle(
    "agy",
    {
      conversationId: "sub-1",
      rootConversationId: "root-conv",
      transcriptPath: "",
      cwd: dir,
      hookEventName: "PreToolUse",
      toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git status --short" } },
    },
    { configPath: config, env, platform: "linux" },
  )
  const shown = await renderStatusInput({ product: "antigravity", conversation_id: "root-conv", terminal_width: 120 }, undefined, env)
  assert.ok(shown)
  const plain = stripVTControlCharacters(shown)
  assert.match(plain, /固定規則: 登録済みの操作/)
  assert.match(plain, /許可1 拒否0 要確認0/)
})

test("hooks.ts: agy --status-only は hooks.json に触れず statusLine だけを登録・削除できる", async () => {
  const script = join(root, "scripts", "hooks.ts")
  const settings = join(dir, "agy-only", "settings.json")
  await mkdir(dirname(settings), { recursive: true })
  await writeFile(settings, JSON.stringify({ colorScheme: "dark" }, null, 2))
  await run(process.execPath, [script, "agy", "--status-only", "--status-file", settings])
  const after = JSON.parse(await readFile(settings, "utf8"))
  assert.equal(after.colorScheme, "dark")
  assert.equal(after.statusLine.stack_with_default, true)
  assert.match(after.statusLine.command, /statusline\.ts'? agy agent-safety-plugin$/)
  await run(process.execPath, [script, "agy", "--status-only", "--status-file", settings, "--remove"])
  assert.equal(JSON.parse(await readFile(settings, "utf8")).statusLine, undefined)
})

test("setup.ts: 導入済み環境の検出・--only の検証・控え対象の一覧が正しく動く", async () => {
  assert.deepEqual(parseHosts("opencode, agy, claude, agy"), ["opencode", "agy", "claude"])
  assert.throws(() => parseHosts("unknown"), /不明な環境/)
  assert.throws(() => parseHosts(""), /少なくとも1つ/)

  const fakeHome = join(dir, "setup-home")
  await mkdir(join(fakeHome, ".config", "opencode"), { recursive: true })
  await mkdir(join(fakeHome, ".claude"), { recursive: true })
  await mkdir(join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true })
  await writeFile(
    join(fakeHome, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugins: [{ package: "../agent-safety-plugin/2.5.0", options: { model: "p/m" } }] }),
  )
  const fakeEnv = { HOME: fakeHome, USERPROFILE: fakeHome }
  assert.deepEqual(await detectHosts(fakeEnv), ["opencode", "claude", "agy"])
  const targets = backupTargets(["opencode", "claude", "codex", "agy"], fakeEnv)
  assert.ok(targets.some((p) => p.endsWith("opencode.json")))
  assert.ok(targets.some((p) => p.includes(".claude") && p.endsWith("settings.json")))
  assert.ok(targets.some((p) => p.includes(".codex") && p.endsWith("config.toml")))
  assert.ok(targets.some((p) => p.includes("antigravity-cli") && p.endsWith("settings.json")))

  // 重複 hooks.json の除去・旧版削除・バックアップ削除。
  const geminiCfg = join(fakeHome, ".gemini", "config")
  await mkdir(geminiCfg, { recursive: true })
  await writeFile(
    join(geminiCfg, "hooks.json"),
    JSON.stringify({
      "agent-safety-plugin": { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "node x" }] }] },
      "other-hook": { Stop: [{ type: "command", command: "echo hi" }] },
    }),
  )
  assert.equal(await removeDuplicateAgyHooks(fakeEnv), true)
  assert.equal(await removeDuplicateAgyHooks(fakeEnv), false)
  const hooksAfter = JSON.parse(await readFile(join(geminiCfg, "hooks.json"), "utf8"))
  assert.equal(hooksAfter["agent-safety-plugin"], undefined)
  assert.ok(hooksAfter["other-hook"])

  const shareBase = join(dir, "clean-share", "agent-safety-plugin")
  const keepDir = join(shareBase, "2.5.1-a1b2c3d4")
  const oldDir = join(shareBase, "2.5.0-14e10c7b")
  const unrelatedDir = join(shareBase, "custom-notes")
  for (const folder of [keepDir, oldDir, unrelatedDir]) await mkdir(folder, { recursive: true })
  // 設定がまだ指している旧版は残す（PCで、表示の登録が更新できないまま旧版が消され、表示が壊れた）。
  const usedDir = join(shareBase, "2.4.0-e2b3c8ec")
  await mkdir(usedDir, { recursive: true })
  const codexHome = join(fakeHome, ".codex")
  await mkdir(codexHome, { recursive: true })
  await writeFile(join(codexHome, "config.toml"), `args = ["${usedDir.replaceAll("\\", "\\\\")}\\\\src\\\\status-server.ts"]\n`)
  const cleanedVersions = await cleanOldVersions(keepDir, { ...fakeEnv, XDG_DATA_HOME: join(dir, "clean-share") })
  assert.deepEqual(cleanedVersions, { removed: [oldDir], inUse: [usedDir] })
  assert.deepEqual((await readdir(shareBase)).sort(), ["2.4.0-e2b3c8ec", "2.5.1-a1b2c3d4", "custom-notes"])
  assert.equal(statusOf("登録しました: x"), "OK")
  assert.equal(statusOf("登録しました: x\n審査の表示は登録できませんでした（フックは登録します）: y"), "WARN")

  const stateBase = join(dir, "clean-state", "agent-safety-plugin")
  const oldBackup = join(stateBase, "backup-20261219-2.3.2")
  const newBackup = join(stateBase, "backup-20261221-150000")
  const statusDir = join(stateBase, "status")
  for (const folder of [oldBackup, newBackup, statusDir]) await mkdir(folder, { recursive: true })
  const cleanedBackups = await cleanBackups({ ...fakeEnv, XDG_STATE_HOME: join(dir, "clean-state") }, newBackup)
  assert.deepEqual(cleanedBackups, [oldBackup])
  assert.deepEqual((await readdir(stateBase)).sort(), ["backup-20261221-150000", "status"])
  const cleanedAll = await cleanBackups({ ...fakeEnv, XDG_STATE_HOME: join(dir, "clean-state") })
  assert.deepEqual(cleanedAll, [newBackup])
  assert.deepEqual(await readdir(stateBase), ["status"])
})
