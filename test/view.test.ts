import assert from "node:assert/strict"
import { test } from "node:test"
import { isStatus, oneLine, type Status } from "../src/status.ts"
import { duration, EMPTY, fit, MAX_BOARDS, updateBoards, render, STALE_MS, tint, update, type Board } from "../src/view.ts"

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

test("表示: 何もなければ出さない", () => assert.equal(render(EMPTY, 0), undefined))

test("表示: 審査中から結果へ切り替わる", () => {
  const reviewing = update(EMPTY, status({ reason: "承認の判断" }), 1000)
  assert.deepEqual(render(reviewing, 1400), {
    tone: "info",
    label: "◌ 審査中 承認の判断 400ms",
    command: "make",
    summary: "許可0 拒否0 要確認0",
  })
  const second = update(reviewing, status({ reason: "安全性の判断" }), 1500)
  assert.equal(render(second, 1900)?.label, "◌ 審査中 安全性の判断 900ms")
  assert.equal(second.active.length, 1)
  const result = { state: "allow", source: "model", elapsedMs: 512, reason: "承認あり（98%）" } as const
  const done = update(second, status(result), 1500)
  assert.deepEqual(render(done, 9000), {
    tone: "success",
    label: "✓ 許可 承認あり（98%） 512ms",
    command: "make",
    summary: "許可1 拒否0 要確認0",
  })
})

test("表示: 登録済み・拒否・要確認・観察・MCP", () => {
  const label = (value: Partial<Status>) => render(update(EMPTY, status(value), 0), 0)
  assert.equal(
    label({ state: "allow", source: "rule", reason: "固定規則: 登録済みの操作" })?.label,
    "✓ 許可 固定規則: 登録済みの操作",
  )
  assert.equal(
    label({ state: "deny", source: "rule", reason: "固定規則: ディスクの初期化" })?.label,
    "✗ 拒否 固定規則: ディスクの初期化",
  )
  const denied = label({ state: "deny", source: "model", reason: "元に戻せない変更（98%）", elapsedMs: 1234 })
  assert.deepEqual([denied?.label, denied?.tone], ["✗ 拒否 元に戻せない変更（98%） 1.2s", "error"])
  const asked = label({ state: "ask", source: "failure", reason: "審査失敗: 時間切れ", elapsedMs: 8000 })
  assert.deepEqual([asked?.label, asked?.tone], ["? 要確認 審査失敗: 時間切れ 8.0s", "warning"])
  assert.equal(label({ state: "deny", mode: "observe", source: "model", reason: "x" })?.label, "✗ 拒否（観察のみ） x 0ms")
  assert.equal(
    label({ state: "allow", action: "windows-mcp_PowerShell", command: "{}" })?.command,
    "windows-mcp_PowerShell {}",
  )
})

test("表示: 並行する審査を数え、終わったものだけ外す", () => {
  const reason = "承認の判断"
  let board = update(EMPTY, status({ id: "a", command: "a", reason }), 0)
  board = update(board, status({ id: "b", command: "b", reason }), 100)
  assert.match(render(board, 200)?.label ?? "", /^◌ 審査中 承認の判断（ほか1件） 100ms$/)
  board = update(board, status({ id: "b", command: "b", state: "deny", reason: "x" }), 300)
  assert.equal(render(board, 300)?.command, "a")
  board = update(board, status({ id: "a", command: "a", state: "allow", source: "model" }), 400)
  assert.equal(render(board, 400)?.summary, "許可1 拒否1 要確認0")
})

test("表示: 終了の知らせが来ない審査は、審査中のまま残さず、中断したと示す", () => {
  const board = update(EMPTY, status({}), 0)
  const lost = render(board, STALE_MS)
  assert.equal(lost?.tone, "warning")
  assert.match(lost?.label ?? "", /^\? 中断/)
  assert.equal(lost?.summary, "許可0 拒否0 要確認0")
  assert.equal(update(board, status({ id: "2" }), STALE_MS).active.length, 1)
  // 後から結果が届いた審査があれば、そちらを出す。
  const later = update(board, status({ id: "3", state: "allow", source: "model" }), 1000)
  assert.match(render(later, STALE_MS + 1)?.label ?? "", /^✓ 許可/)
})

test("表示: 時間は長さに応じて ms・s・m で出す", () => {
  assert.deepEqual(
    [0, 512, 999.4, 999.6, 1234, 59_940, 59_960, 65_000, 125_400, -5, Number.NaN].map(duration),
    ["0ms", "512ms", "999ms", "1.0s", "1.2s", "59.9s", "1m00s", "1m05s", "2m05s", "0ms", "0ms"],
  )
})

test("表示: 形の合わない知らせを受け付けない", () => {
  assert.equal(isStatus(status({})), true)
  for (const value of [
    null,
    "x",
    { ...status({}), state: "unknown" },
    { ...status({}), elapsedMs: Number.NaN },
    { ...status({}), reason: undefined },
  ])
    assert.equal(isStatus(value), false, JSON.stringify(value))
})

test("表示: 覚えておく会話の数を限り、最も古く更新された会話から忘れる", () => {
  let boards: Readonly<Record<string, Board>> = {}
  for (let index = 0; index <= MAX_BOARDS; index++) boards = updateBoards(boards, `s${index}`, status({ id: `${index}` }), 0)
  assert.equal(Object.keys(boards).length, MAX_BOARDS)
  assert.ok(!("s0" in boards) && "s1" in boards)
  // 更新した会話は新しい側へ移り、忘れられない。
  boards = updateBoards(boards, "s1", status({ id: "x" }), 0)
  boards = updateBoards(boards, "new", status({ id: "y" }), 0)
  assert.ok("s1" in boards && !("s2" in boards))
})

test("表示: 制御文字を除き、幅に収める", () => {
  assert.equal(oneLine("a\r\n\tb\u001b[31mc‮d"), "a b [31mc d")
  assert.equal(oneLine("x".repeat(400)).length, 301)
  assert.equal(fit("abc", 10), "abc")
  assert.equal(fit("あいうえお", 6), "あい…")
  assert.equal(fit("abc", 0), "")
})

test("表示: 背景色は、画面の背景に状態の色を少しだけ混ぜる", () => {
  const green = { r: 0, g: 1, b: 0 }
  assert.equal(tint(green, { r: 0, g: 0, b: 0, a: 1 }, "dark"), "#003800")
  assert.equal(tint(green, { r: 1, g: 1, b: 1, a: 1 }, "light"), "#c7ffc7")
  assert.equal(tint(green, { r: 0, g: 0, b: 0, a: 0 }, "light"), "#c1f9c1")
})
