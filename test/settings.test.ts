import assert from "node:assert/strict"
import { test } from "node:test"
import { parse } from "jsonc-parser"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { changeHooks, changeSettings, CLAUDE_MATCHER, hasPlugin, HOOK_LABEL, hookEntries, shadowedFallback } from "../scripts/settings.ts"

const actions = ["shell", "*_bash"]
const plugin = { package: "../x/agent-safety-plugin/1.0.0", options: { model: "p/m", mode: "observe" } }
const enforce = (text: string) => changeSettings(text, { mode: "enforce", actions })
const observe = (text: string) => changeSettings(text, { mode: "observe", actions })
const json = (value: unknown) => JSON.stringify(value, null, 2)
const ask = (action: string) => ({ action, resource: "*", effect: "ask" })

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
  assert.deepEqual(config.plugins[0].options, { model: "p/m", mode: "enforce" })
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

test("Claude Codeのプラグインの hooks.json は、登録のスクリプトと同じ matcher・時間・失敗時の扱い", async () => {
  const plugin = JSON.parse(await readFile(join(import.meta.dirname, "..", "hooks", "hooks.json"), "utf8"))
  const [group] = plugin.hooks.PreToolUse
  const [entry] = hookEntries("claude", "node", "x")
  assert.equal(group.matcher, entry?.matcher)
  const { command: _command, args: _args, ...rest } = entry?.handler as Record<string, unknown>
  const { command: _c, args: _a, ...theirs } = group.hooks[0]
  assert.deepEqual(theirs, rest)
  assert.equal(rest.statusMessage, HOOK_LABEL)
})