import assert from "node:assert/strict"
import { test } from "node:test"
import { parse } from "jsonc-parser"
import { openCodeRules } from "../src/user-rules.ts"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { deployedAgyHooks } from "../scripts/deploy.ts"
import {
  AGY_HOOK_NAME,
  AGY_MATCHER,
  changeHooks,
  changeSettings,
  CLAUDE_MATCHER,
  CLAUDE_PERMISSION_MATCHER,
  hasPlugin,
  HOOK_LABEL,
  hookEntries,
  isVersionedNode,
  shadowedFallback,
  stableNode,
  unmanagedAsks,
} from "../scripts/settings.ts"

const actions = ["shell", "*_bash"]
const plugin = { package: "../x/agent-safety-plugin/1.0.0", options: { model: "p/m", mode: "observe" } }
const enforce = (text: string) => changeSettings(text, { mode: "enforce", actions })
const observe = (text: string) => changeSettings(text, { mode: "observe", actions })
const json = (value: unknown) => JSON.stringify(value, null, 2)
const ask = (action: string) => ({ action, resource: "*", effect: "ask" })

test("登録前からあった確認規則は備えに数えず、観察に戻しても消さない", () => {
  for (const config of [{ permissions: [ask("shell")] }, { permission: { shell: "ask" } }]) {
    const text = enforce(json({ plugins: [plugin], ...config }))
    assert.deepEqual(openCodeRules(JSON.parse(text), undefined).global, [ask("shell")])
    assert.deepEqual(openCodeRules(JSON.parse(observe(text)), undefined).global, [ask("shell")])
  }
})

const everything = { action: "*", resource: "*", effect: "allow" }

test("旧版の enforce が足した、印の無い ask を知らせ、--adopt で備えとして引き継ぐ", () => {
  const push = { action: "shell", resource: "git push *", effect: "ask" }
  const list = { plugins: [plugin], permissions: [everything, ask("shell"), ask("*_bash"), push] }
  const object = { plugins: [plugin], permission: { "*": "allow", shell: "ask", "*_bash": "ask" } }
  for (const config of [list, object]) {
    const before = json(config)
    assert.deepEqual(unmanagedAsks(enforce(before), actions), actions)
    const adopted = changeSettings(before, { mode: "enforce", actions, adopt: true })
    assert.deepEqual(unmanagedAsks(adopted, actions), [])
    assert.deepEqual(JSON.parse(adopted).plugins[0].options.managedFallback, actions)
    assert.equal(enforce(adopted), adopted)
    // 観察に戻すときも、引き継いだものと、その場で引き継ぐと示したものを外す。
    for (const text of [observe(adopted), changeSettings(before, { mode: "observe", actions, adopt: true })])
      assert.deepEqual(unmanagedAsks(text, actions), [])
  }
  // 範囲を絞った利用者の確認は、引き継いでも残す。
  const adopted = JSON.parse(changeSettings(json(list), { mode: "enforce", actions, adopt: true }))
  assert.deepEqual(openCodeRules(adopted, undefined).global, [everything, push])
})

test("備えの ask を、前後にある利用者の同じ規則と取り違えない", () => {
  const allow = { action: "shell", resource: "*", effect: "allow" }
  // 前にある、効いていない規則。
  const shadowed = enforce(json({ plugins: [plugin], permissions: [ask("shell"), everything] }))
  assert.deepEqual(openCodeRules(JSON.parse(shadowed), undefined).global, [ask("shell"), everything])
  assert.deepEqual(JSON.parse(observe(shadowed)).permissions, [ask("shell"), everything])
  // 後から足した、効いている規則。
  const added = JSON.parse(enforce(json({ plugins: [plugin], permissions: [everything] })))
  added.permissions.push(allow, ask("shell"))
  assert.deepEqual(unmanagedAsks(json(added), actions), ["shell"])
  assert.deepEqual(JSON.parse(observe(json(added))).permissions, [everything, allow, ask("shell")])
})

test("npm run mode: 旧版の配置先には備えの印を書かず、新しい配置先と合わせて書く", async () => {
  const dir = await mkdtemp(join(tmpdir(), "asp-mode-"))
  try {
    const place = async (name: string, source: string) => {
      const root = join(dir, "agent-safety-plugin", name)
      await mkdir(join(root, "src"), { recursive: true })
      await writeFile(join(root, "src", "config.ts"), source)
      await writeFile(join(root, "src", "index.ts"), "")
      return root
    }
    const older = await place("2.2.0", "")
    const newer = await place("2.3.0", "managedFallback")
    const file = join(dir, "opencode.json")
    const before = json({ plugins: [{ ...plugin, package: older }], permissions: [everything, ask("shell")] })
    await writeFile(file, before)
    const mode = (...args: string[]) =>
      promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "scripts", "mode.ts"), ...args, "--config", file])
    await assert.rejects(mode("enforce"), /登録中の版が古い/)
    assert.equal(await readFile(file, "utf8"), before)
    assert.match((await mode("enforce", "--package", newer)).stderr, /毎回人に確認します: shell\n.*--adopt/)
    const adopted = await mode("enforce", "--adopt")
    assert.equal(adopted.stderr, "")
    assert.ok(JSON.parse(await readFile(file, "utf8")).plugins[0].options.managedFallback.includes("shell"))
    await mode("observe")
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).permissions, [everything])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("設定の切替: 以前の形では、全体の規則の直後に置き、戻せる", () => {
  const before = json({ plugins: [plugin], permission: { "*": "allow", skill: { "*": "allow" } } })
  const text = enforce(before)
  const config = JSON.parse(text)
  assert.deepEqual(Object.keys(config.permission), ["*", "shell", "*_bash", "skill"])
  assert.equal(config.plugins[0].options.mode, "enforce")
  assert.equal(enforce(text), text)
  assert.equal(observe(text), before)
})

test("設定の切替: 今の形では、利用者の規則を優先したまま置き、戻せる", () => {
  const user = { action: "shell", resource: "git push *", effect: "deny" }
  const all = { action: "*", resource: "*", effect: "allow" }
  const text = enforce(json({ plugins: [plugin], permissions: [all, user] }))
  assert.deepEqual(JSON.parse(text).permissions, [all, ask("shell"), ask("*_bash"), user])
  assert.equal(enforce(text), text)
  assert.deepEqual(JSON.parse(observe(text)).permissions, [all, user])
})

test("設定の切替: 権限設定が無ければ作る", () => {
  const text = enforce(json({ plugins: [plugin] }))
  assert.deepEqual(JSON.parse(text).permissions, [ask("shell"), ask("*_bash")])
})

test("設定の切替: コメント・末尾のコンマ・改行・BOMを保つ", () => {
  const before = `﻿{\r\n\t// 説明\r\n\t"plugins": [\r\n\t\t{ "package": "./agent-safety-plugin", "options": { "model": "p/m" } }, // 残す\r\n\t],\r\n}\r\n`
  const text = changeSettings(before, { mode: "enforce", actions, package: "/new/agent-safety-plugin" })
  assert.ok(text.startsWith("﻿") && text.includes("// 説明") && text.includes("// 残す"))
  assert.ok(!/[^\r]\n/.test(text))
  const config = parse(text.slice(1), [], { allowTrailingComma: true })
  assert.equal(config.plugins[0].package, "/new/agent-safety-plugin")
  assert.deepEqual(config.plugins[0].options, { model: "p/m", mode: "enforce", managedFallback: actions })
  assert.equal(config.permissions.length, 2)
})

test("設定の切替: 想定外の形では何も書かない", () => {
  for (const text of [
    "{",
    "[]",
    "{}",
    json({ plugins: ["agent-safety-plugin"] }),
    json({ plugins: [plugin, plugin] }),
    json({ plugins: [plugin], permission: "allow" }),
    json({ plugins: [plugin], permissions: "allow" }),
  ])
    assert.throws(() => enforce(text), text)
  assert.ok(hasPlugin(json({ plugins: [plugin] })))
  // 改名前の配置を指す登録も見つける。
  assert.ok(hasPlugin(json({ plugins: [{ ...plugin, package: "../x/opencode-safety-plugin/2.1.1" }] })))
  assert.ok(!hasPlugin(json({ plugins: ["x"] })))
})

test("設定の切替: 別名のフォークなど、名前を含むだけの登録は対象にしない。GitHubの指定は対象にする", () => {
  assert.ok(!hasPlugin(json({ plugins: [{ ...plugin, package: "../x/my-agent-safety-plugin-fork/1.0.0" }] })))
  assert.ok(hasPlugin(json({ plugins: [{ ...plugin, package: "github:mofu1224/Agent-Safety-Plugin#abc" }] })))
  assert.ok(hasPlugin(json({ plugins: [{ ...plugin, package: "E:/dev/Agent-Safety-Plugin" }] })))
})

test("設定の切替: 備えの ask を、後ろの allow が打ち消していれば知らせる", () => {
  const all = { action: "*", resource: "*", effect: "allow" }
  const text = enforce(json({ plugins: [plugin], permissions: [all, { action: "shell", resource: "*", effect: "allow" }] }))
  assert.deepEqual(shadowedFallback(text, actions), ["shell"])
  assert.deepEqual(shadowedFallback(enforce(json({ plugins: [plugin], permissions: [all] })), actions), [])
  assert.deepEqual(shadowedFallback(enforce(json({ plugins: [plugin], permission: { shell: "allow" } })), actions), ["shell"])
})

test("フックの登録: 利用者が足した matcher は入れ直しても残り、無いファイルを外すときは作らない", () => {
  const entries = hookEntries("claude", "/usr/bin/node", "/p/src/hook.ts")
  const first = changeHooks("", entries)
  const custom = first.replace(JSON.stringify(CLAUDE_MATCHER).slice(1, -1), `${CLAUDE_MATCHER}|^WebFetch$`)
  const again = JSON.parse(changeHooks(custom, hookEntries("claude", "/usr/bin/node", "/new/src/hook.ts")))
  assert.equal(again.hooks.PreToolUse.length, 1)
  assert.match(again.hooks.PreToolUse[0].matcher, /WebFetch/)
  assert.equal(again.hooks.PreToolUse[0].hooks[0].args[0], "/new/src/hook.ts")
  assert.equal(changeHooks("", []), "")
  // 利用者が書いた空の hooks は、外すときも残す。
  assert.deepEqual(JSON.parse(changeHooks(json({ hooks: {} }), [])), { hooks: {} })
})

test("Claude Codeのプラグインの hooks.json は、登録のスクリプトと同じイベント・matcher・時間・失敗時の扱い", async () => {
  const plugin = JSON.parse(await readFile(join(import.meta.dirname, "..", "hooks", "hooks.json"), "utf8"))
  const entries = hookEntries("claude", "node", "x")
  assert.deepEqual(Object.keys(plugin.hooks), entries.map((entry) => entry.event))
  for (const entry of entries) {
    const [group] = plugin.hooks[entry.event]
    assert.equal(group.matcher, entry.matcher)
    const { command: _command, args: _args, ...rest } = entry.handler as Record<string, unknown>
    const { command: _c, args: _a, ...theirs } = group.hooks[0]
    assert.deepEqual(theirs, rest)
    assert.equal(rest.statusMessage, HOOK_LABEL)
  }
})

test("フックの登録: 利用者が「*」にした matcher は残し、正規表現として読めない組み合わせを作らない", () => {
  const entries = hookEntries("claude", "/usr/bin/node", "/p/src/hook.ts")
  const first = changeHooks("", entries)
  const all = JSON.parse(first.replace(JSON.stringify(CLAUDE_MATCHER), '"*"'))
  assert.equal(all.hooks.PreToolUse[0].matcher, "*")
  const again = JSON.parse(changeHooks(JSON.stringify(all), entries))
  assert.equal(again.hooks.PreToolUse[0].matcher, "*")
  const broken = JSON.parse(first.replace(JSON.stringify(CLAUDE_MATCHER), '"(unclosed"'))
  const fixed = JSON.parse(changeHooks(JSON.stringify(broken), entries))
  for (const group of Object.values(fixed.hooks).flat() as { matcher: string }[]) new RegExp(group.matcher)
})

test("設定の切替: ワイルドカードの allow が備えの ask を打ち消すことも知らせる", () => {
  const all = { action: "*", resource: "*", effect: "allow" }
  const mcp = ["shell", "windows-mcp_PowerShell"]
  const before = json({ plugins: [plugin], permissions: [all, { action: "windows-mcp_*", resource: "*", effect: "allow" }] })
  const text = changeSettings(before, { mode: "enforce", actions: mcp })
  assert.deepEqual(shadowedFallback(text, mcp), ["windows-mcp_PowerShell"])
})

test("フックの登録: Homebrewの node は、更新しても消えないリンクで登録する", () => {
  const links = (...found: string[]) => (link: string) => found.includes(link)
  const cellar = "/opt/homebrew/Cellar/node/26.13.1_4/bin/node"
  assert.equal(stableNode(cellar, links("/opt/homebrew/opt/node/bin/node", "/opt/homebrew/bin/node")), "/opt/homebrew/opt/node/bin/node")
  assert.equal(stableNode(cellar, links("/opt/homebrew/bin/node")), "/opt/homebrew/bin/node")
  const keg = "/usr/local/Cellar/node@24/24.1.0/bin/node"
  assert.equal(stableNode(keg, links("/usr/local/opt/node@24/bin/node")), "/usr/local/opt/node@24/bin/node")
  // 同じ node を指すリンクが無ければ、そのまま使って知らせる。
  assert.equal(stableNode(cellar, links()), cellar)
  assert.ok(isVersionedNode(cellar))
  assert.ok(isVersionedNode("/home/u/.nvm/versions/node/v24.1.0/bin/node"))
  for (const path of ["/opt/homebrew/opt/node/bin/node", "/usr/bin/node", "C:\\Program Files\\nodejs\\node.exe"]) {
    assert.equal(stableNode(path, links()), path)
    assert.ok(!isVersionedNode(path), path)
  }
})

test("Antigravity CLIのプラグインの hooks.json は、登録のスクリプトと同じフック名・matcher・時間", async () => {
  const plugin = JSON.parse(await readFile(join(import.meta.dirname, "..", "hooks.json"), "utf8"))
  const entries = hookEntries("agy", "node", "x")
  assert.ok(plugin[AGY_HOOK_NAME])
  const [group] = plugin[AGY_HOOK_NAME].PreToolUse
  assert.equal(group.matcher, AGY_MATCHER)
  assert.equal(group.hooks[0].type, "command")
  assert.equal(group.hooks[0].command, "node ./src/hook.ts agy")
  assert.equal(group.hooks[0].timeout, (entries[0]?.handler as { timeout: number }).timeout)
})

test("Antigravity CLIの配置用 hooks.json は、最小のPATHでも動くよう node の実パスへ書き換える", async () => {
  const raw = await readFile(join(import.meta.dirname, "..", "hooks.json"), "utf8")
  const mac = JSON.parse(deployedAgyHooks(raw, "/opt/homebrew/opt/node/bin/node", "darwin"))
  assert.equal(mac[AGY_HOOK_NAME].PreToolUse[0].matcher, AGY_MATCHER)
  assert.equal(mac[AGY_HOOK_NAME].PreToolUse[0].hooks[0].command, "/opt/homebrew/opt/node/bin/node ./src/hook.ts agy")

  const short = (path: string) => ({ "C:\\Program Files\\nodejs": "C:\\PROGRA~1\\nodejs" })[path]
  const win = JSON.parse(deployedAgyHooks(raw, "C:\\Program Files\\nodejs\\node.exe", "win32", short))
  assert.equal(win[AGY_HOOK_NAME].PreToolUse[0].hooks[0].command, "C:/PROGRA~1/nodejs/node.exe ./src/hook.ts agy")
})

test("Claude Codeの許可の画面の前の matcher は、人とのやりとりの道具だけを除く", () => {
  const matcher = new RegExp(CLAUDE_PERMISSION_MATCHER)
  for (const tool of ["Bash", "Edit", "WebFetch", "mcp__x__y", "AskUserQuestions"]) assert.ok(matcher.test(tool), tool)
  for (const tool of ["AskUserQuestion", "ExitPlanMode"]) assert.ok(!matcher.test(tool), tool)
})
