import assert from "node:assert/strict"
import { test } from "node:test"
import { parse } from "jsonc-parser"
import { changeSettings, hasPlugin } from "../scripts/settings.ts"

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
