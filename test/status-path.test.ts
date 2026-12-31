import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { builtinItems, handleLine } from "../src/status-server.ts"

const directory = (home: string, cwd: string) =>
  builtinItems({ config: { statusline_items: ["current-dir"] }, thread: { workspace: { cwd } } }, home)[0]?.value

test("Codex表示: POSIXのホーム、ルート、末尾区切りと境界を扱う", () => {
  assert.equal(directory("/", "/"), "~")
  assert.equal(directory("/", "/work"), "~/work")
  assert.equal(directory("/home/u/", "/home/u"), "~")
  assert.equal(directory("/home/u/", "/home/u/work"), "~/work")
  assert.equal(directory("/home/u", "/home/user/work"), "/home/user/work")
  assert.equal(directory("/home/u", "/home/u\\other"), "/home/u\\other")
  assert.equal(directory("/home/u", "/home/u/../outside"), "/home/u/../outside")
  assert.equal(directory("/home/u", "relative"), "relative")
})

test("Codex表示: Windowsの大小文字、区切り、ドライブ、UNCの境界を扱う", () => {
  const home = "C:\\Users\\mofu\\"
  assert.equal(directory(home, "c:/users/mofu"), "~")
  assert.equal(directory(home, "c:/users/mofu/work"), "~/work")
  assert.equal(directory(home, "C:\\Users\\mofu\\work"), "~\\work")
  assert.equal(directory("C:\\", "C:\\work"), "~\\work")
  assert.equal(directory(home, "C:\\Users\\mofu2"), "C:\\Users\\mofu2")
  assert.equal(directory(home, "D:\\Users\\mofu"), "D:\\Users\\mofu")
  assert.equal(directory(home, "\\Users\\mofu"), "\\Users\\mofu")
  assert.equal(directory("\\\\server\\share\\", "\\\\SERVER\\share\\work"), "~\\work")
  assert.equal(directory("\\\\server\\share", "\\\\server\\other\\work"), "\\\\server\\other\\work")
})

test("Codex表示: 不正な項目は読み飛ばして、有効な項目と審査の状態を返す", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "asp-status-path-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = {
    config: { statusline_items: ["model", null, ["current-dir"], { toString: null }, 1, "unknown", "run-state"] },
    thread: { model: { display_name: "model" }, workspace: { cwd: "/work" }, agent: { state: "idle" } },
  }
  assert.deepEqual(builtinItems(state), [{ color: "status-model", value: "model" }, { color: "status-state", value: "idle" }])
  const replies = await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: {
    uri: "ui://agent-safety-plugin/status", _meta: { "com.openai/codex-statusline-state": state },
  } }), { XDG_STATE_HOME: dir })
  assert.equal(replies?.error, undefined)
  assert.match(JSON.stringify(replies), /まだ審査なし/)
})
