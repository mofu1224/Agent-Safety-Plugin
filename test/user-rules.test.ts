/** 各CLIの設定から、利用者が明示した確認の規則を読み、操作と照合する試験。 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  loadClaudeAskRules,
  loadCodexPromptRules,
  loadOpenCodeRules,
  matchesClaudeRule,
  matchesCodexRule,
  openCodeAsks,
  parseCodexPromptRules,
  parseJsonc,
} from "../src/user-rules.ts"

const temporary = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "asp-rules-"))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("JSONC: コメント・末尾のコンマ・BOMを許し、文字列の中は変えない", () => {
  assert.deepEqual(parseJsonc('\uFEFF{ // a\n "x": "//, ]", /* b */ "y": [1, 2, /* c */ ], }'), { x: "//, ]", y: [1, 2] })
  assert.throws(() => parseJsonc("{"))
})

test("OpenCode: 後の規則と、エージェントの規則を優先して確認かを決める", async () => {
  await temporary(async (root) => {
    const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config") }
    const work = join(root, "work")
    await mkdir(join(root, "config", "opencode"), { recursive: true })
    await mkdir(join(work, ".opencode"), { recursive: true })
    assert.deepEqual(await loadOpenCodeRules(work, undefined, env), [])
    await writeFile(
      join(root, "config", "opencode", "opencode.json"),
      JSON.stringify({ permission: { bash: { "*": "allow", "git push *": "ask" } }, agent: { ops: { permission: { bash: "allow" } } } }),
    )
    const rules = (await loadOpenCodeRules(work, undefined, env)) ?? []
    assert.ok(openCodeAsks(rules, "shell", ["git push origin main"]))
    assert.ok(openCodeAsks(rules, "shell", ["git push"]))
    assert.ok(!openCodeAsks(rules, "shell", ["git status"]))
    assert.ok(!openCodeAsks((await loadOpenCodeRules(work, "ops", env)) ?? [], "shell", ["git push"]))
    // 作業場所の設定は、利用者の設定より後に効く。読めなければ undefined（人に尋ねる側）。
    const project = join(work, ".opencode", "opencode.jsonc")
    await writeFile(project, '{ "permissions": [{ "action": "shell", "resource": "git push *", "effect": "allow" }], }')
    assert.ok(!openCodeAsks((await loadOpenCodeRules(work, undefined, env)) ?? [], "shell", ["git push"]))
    await writeFile(project, "{")
    assert.equal(await loadOpenCodeRules(work, undefined, env), undefined)
  })
})

test("空やコメントだけの設定は、規則が無いものとして扱い、毎回の確認にしない", async () => {
  await temporary(async (root) => {
    const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config") }
    await mkdir(join(root, ".claude"), { recursive: true })
    for (const text of ["", " \n", "\uFEFF", "// 説明\n", "/* 説明 */"]) {
      await writeFile(join(root, ".claude", "settings.json"), text)
      await writeFile(join(root, "opencode.json"), text)
      assert.deepEqual(await loadClaudeAskRules(root, env, "linux"), [], JSON.stringify(text))
      assert.deepEqual(await loadOpenCodeRules(root, undefined, env), [], JSON.stringify(text))
    }
  })
})

test("OpenCode: すべての操作に付ける省いた書き方を読み、OPENCODE_CONFIG_DIR は全体の設定を置き換える", async () => {
  await temporary(async (root) => {
    const env = { HOME: root, XDG_CONFIG_HOME: join(root, "config") }
    const extra = join(root, "extra")
    const work = join(root, "work")
    for (const dir of [work, extra, join(root, "config", "opencode")]) await mkdir(dir, { recursive: true })
    const asks = async (values: Record<string, string>, agent?: string) =>
      openCodeAsks((await loadOpenCodeRules(work, agent, values)) ?? [], "shell", ["ls"])
    await writeFile(join(root, "config", "opencode", "opencode.json"), '{"permission":"ask"}')
    assert.equal(await asks(env), true)
    assert.equal(await asks({ ...env, OPENCODE_CONFIG_DIR: extra }), false)
    // 作業場所の設定は、全体の設定より後に効く。
    await writeFile(join(work, "opencode.json"), '{"permission":"allow","agent":{"ops":{"permission":"ask"}}}')
    assert.equal(await asks(env), false)
    assert.equal(await asks(env, "ops"), true)
  })
})

test("Claude Code: ask の規則を、ツール・コマンド・パス・ドメインと照合する", () => {
  const matches = (rule: string, tool: string, input: object, commands: string[] = []) =>
    matchesClaudeRule({ rule, root: "/work" }, { tool, input, cwd: "/work", commands }, { HOME: "/home/u" }, "linux")
  for (const [rule, tool, input, commands] of [
    ["Bash", "Bash", {}, ["ls"]],
    ["Bash(git push:*)", "Bash", {}, ["cd x && git push -f", "cd x", "git push -f"]],
    ["Bash(git push *)", "Bash", {}, ["git push"]],
    ["mcp__github", "mcp__github__create_issue", {}, []],
    ["mcp__github__*", "mcp__github__create_issue", {}, []],
    ["WebFetch(domain:example.com)", "WebFetch", { url: "https://docs.example.com/a" }, []],
    // 読み方の分からない指定は、当たるとみなす。
    ["Task(x)", "Task", {}, []],
  ] as const)
    assert.ok(matches(rule, tool, input, [...commands]), rule)
  for (const [rule, tool, input, commands] of [
    ["Bash(git push:*)", "Bash", {}, ["git status"]],
    ["Bash", "PowerShell", {}, ["ls"]],
    ["mcp__git", "mcp__github__create_issue", {}, []],
    ["WebFetch(domain:example.com)", "WebFetch", { url: "https://example.com.evil.test/" }, []],
  ] as const)
    assert.ok(!matches(rule, tool, input, [...commands]), rule)
})

test("Claude Code: 編集のパスの規則は、場所の基準とワイルドカードを読む", () => {
  const drive = process.platform === "win32" ? "C:" : ""
  const matches = (rule: string, path: string) =>
    matchesClaudeRule(
      { rule, root: `${drive}/work` },
      { tool: "Write", input: { file_path: `${drive}${path}` }, cwd: `${drive}/work`, commands: [] },
      { HOME: `${drive}/home/u` },
    )
  for (const [rule, path] of [
    ["Edit(/src/**)", "/work/src/a/b.ts"],
    ["Edit(~/notes/*)", "/home/u/notes/a.md"],
    [process.platform === "win32" ? "Edit(//c/etc/**)" : "Edit(//etc/**)", "/etc/hosts"],
    ["Edit(*.env)", "/work/a/b.env"],
  ] as const)
    assert.ok(matches(rule, path), rule)
  assert.ok(!matches("Edit(/src/**)", "/work/test/a.ts"))
  assert.ok(!matches("Edit(*.env)", "/work/a.ts"))
})

test("Claude Code: 設定の ask を集め、壊れた設定があれば undefined にする", async () => {
  await temporary(async (root) => {
    const env = { HOME: root }
    const work = join(root, "work")
    await mkdir(join(root, ".claude"), { recursive: true })
    await mkdir(join(work, ".claude"), { recursive: true })
    await writeFile(join(root, ".claude", "settings.json"), '{"permissions":{"ask":["WebFetch"]}}')
    await writeFile(join(work, ".claude", "settings.local.json"), '{"permissions":{"ask":["Bash(rm *)"],"allow":["Bash(ls)"]}}')
    assert.deepEqual((await loadClaudeAskRules(work, env, "linux"))?.map(({ rule }) => rule).sort(), ["Bash(rm *)", "WebFetch"])
    await writeFile(join(work, ".claude", "settings.json"), "{")
    assert.equal(await loadClaudeAskRules(work, env, "linux"), undefined)
  })
})

test("Codex: 確認にする prefix_rule だけを読み、コマンドの先頭と照合する", async () => {
  const text = `
# prefix_rule(pattern = ["ls"], decision = "prompt")
prefix_rule(pattern = ["git", "pull"], decision = "allow")
prefix_rule(pattern = ["cargo"])
prefix_rule(
    pattern = ["git", ["push", "fetch"]],  # 送る
    decision = "prompt",
    match = ["git push origin"],
)
`
  const rules = parseCodexPromptRules(text)
  // 既定は allow なので、decision を省いた規則とコメントの規則は数えない。
  assert.deepEqual(rules, [[["git"], ["push", "fetch"]]])
  const [rule = []] = rules
  assert.ok(matchesCodexRule(rule, ["git push origin main"]))
  assert.ok(matchesCodexRule(rule, ["/usr/bin/git fetch"]))
  assert.ok(matchesCodexRule(rule, ['"git" "push"']))
  assert.ok(!matchesCodexRule(rule, ["git pull", "echo git push"]))
  // 読めない規則は、すべてに当たるとみなす。
  for (const unreadable of ['prefix_rule(pattern = NAMES, decision = "prompt")', "prefix_rule(pattern = [NAME], decision = MODE)"])
    assert.ok(parseCodexPromptRules(unreadable).some((each) => matchesCodexRule(each, ["ls"])), unreadable)
  await temporary(async (root) => {
    const env = { HOME: root, CODEX_HOME: join(root, "codex") }
    assert.deepEqual(await loadCodexPromptRules(join(root, "work"), env), [])
    await mkdir(join(root, "codex", "rules"), { recursive: true })
    await writeFile(join(root, "codex", "rules", "default.rules"), text)
    await writeFile(join(root, "codex", "rules", "memo.txt"), 'prefix_rule(pattern=["x"], decision="prompt")')
    assert.deepEqual(await loadCodexPromptRules(join(root, "work"), env), rules)
  })
})
