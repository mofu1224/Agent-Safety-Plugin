import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { deploymentTarget } from "../scripts/deploy.ts"

const run = promisify(execFile)
const root = join(import.meta.dirname, "..")
const setup = join(root, "scripts", "setup.ts")

async function fixture(dir: string) {
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    OPENCODE_CONFIG_DIR: join(dir, "opencode"),
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    CODEX_HOME: join(dir, "codex"),
    GEMINI_CONFIG_DIR: join(dir, "gemini"),
    AGY_CONFIG_DIR: join(dir, "agy"),
  }
  const configs = new Map([
    [join(env.OPENCODE_CONFIG_DIR, "opencode.json"), JSON.stringify({ plugins: [{ package: "github:mofu1224/Agent-Safety-Plugin" }] })],
    [join(env.CLAUDE_CONFIG_DIR, "settings.json"), "{}\n"],
    [join(env.CODEX_HOME, "config.toml"), "# user settings\n"],
    [join(env.GEMINI_CONFIG_DIR, "hooks.json"), "{}\n"],
    [join(env.AGY_CONFIG_DIR, "settings.json"), "{}\n"],
  ])
  for (const [file, text] of configs) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  const old = join(env.XDG_DATA_HOME, "agent-safety-plugin", "1.0.0-12345678", "keep.txt")
  const backup = join(env.XDG_STATE_HOME, "agent-safety-plugin", "backup-20250101-000000", "keep.txt")
  for (const file of [old, backup]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, "keep\n")
    configs.set(file, "keep\n")
  }
  return { env, configs }
}

test("setup --dry-run: 自動検出・配置先・登録予定を表示し、控えや旧版を変更しない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const before = (await readdir(dir, { recursive: true })).sort()
  const target = await deploymentTarget(root, env)
  const { stdout } = await run(process.execPath, [setup, "--dry-run", "--clean", "--clean-backups"], { env })
  assert.ok(stdout.includes(`配置先: ${target}`))
  for (const host of ["opencode", "claude", "codex", "agy"]) assert.ok(stdout.includes(`[PLAN] ${host}`))
  assert.ok(stdout.includes(JSON.stringify(["enforce", "--package", target])))
  assert.ok(stdout.includes(JSON.stringify(["plugin", "install", target])))
  assert.ok(stdout.includes(JSON.stringify(["agy", "--status-only", "--package", target])))
  assert.ok(stdout.includes(JSON.stringify(["agy", "--package", target])))
  assert.match(stdout, /旧版の削除: 全環境の更新後/)
  assert.match(stdout, /古い控えの削除: 全環境の更新後/)
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
  for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
})

test("setup --dry-run: 指定された環境、配置先、表示・設定・控えのオプションを反映する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const target = join(dir, "with spaces", "plugin")
  await mkdir(join(target, "src"), { recursive: true })
  await writeFile(join(target, "src", "index.ts"), "")
  await writeFile(join(target, "src", "hook.ts"), "")
  const before = (await readdir(dir, { recursive: true })).sort()
  const config = join(dir, "review.json")
  const { stdout } = await run(process.execPath, [setup, "--dry-run", "--only", "opencode,agy", "--package", target,
    "--config", config, "--observe", "--adopt", "--agy-mode", "hooks", "--no-agy-status", "--no-backup"], { env })
  assert.ok(stdout.includes(`配置先: ${target}`))
  assert.ok(stdout.includes(JSON.stringify(["observe", "--package", target, "--adopt"])))
  assert.ok(stdout.includes(JSON.stringify(["agy", "--package", target, "--config", config, "--no-status"])))
  assert.doesNotMatch(stdout, /\[PLAN\] (claude|codex)|plugin.*install|--status-only/)
  assert.match(stdout, /設定の控え: 作成しない/)
  assert.match(stdout, /旧版の削除: 行わない/)
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
  for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
})

test("setup --dry-run: --no-status は全ホストの表示登録を省き、agy の条件付き予定だけを出す", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const before = (await readdir(dir, { recursive: true })).sort()
  const target = await deploymentTarget(root, env)
  const config = join(dir, "review.json")
  const { stdout } = await run(process.execPath, [setup, "--dry-run", "--no-status", "--skip-check", "--config", config], { env })
  for (const host of ["claude", "codex", "agy"]) {
    assert.ok(stdout.includes(JSON.stringify([host, "--package", target, "--config", config, "--no-status"])))
  }
  assert.match(stdout, /事前検査: 省略/)
  assert.match(stdout, /agy CLI が使える場合/)
  assert.match(stdout, /agy CLI が使えない場合/)
  assert.match(stdout, /--config はフック登録の場合のみ使用/)
  assert.doesNotMatch(stdout, /--status-only/)
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
})

test("setup: dry-run を外すと従来通り、指定したホストにだけ登録できる", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const claudeSettings = join(env.CLAUDE_CONFIG_DIR, "settings.json")
  const codexHooks = join(env.CODEX_HOME, "hooks.json")
  const original = JSON.stringify({ env: { TEST_SETTING: "keep" } })
  await writeFile(claudeSettings, original)
  const args = [setup, "--only", "claude", "--package", root, "--no-status", "--no-backup"]
  await run(process.execPath, [...args, "--dry-run"], { env })
  assert.equal(await readFile(claudeSettings, "utf8"), original)
  const { stdout } = await run(process.execPath, args, { env })
  assert.match(stdout, /\[OK\] claude/)
  const registered = JSON.parse(await readFile(claudeSettings, "utf8"))
  assert.equal(registered.env.TEST_SETTING, "keep")
  assert.ok(registered.hooks.PreToolUse.length > 0)
  assert.equal(registered.statusLine, undefined)
  await assert.rejects(readFile(codexHooks, "utf8"), { code: "ENOENT" })
})


test("setup: 存在しない・不完全な配置先は dry-run と本番の両方で、設定に触れる前に止める", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const missing = join(dir, "missing")
  const incomplete = join(dir, "incomplete")
  const regularFile = join(dir, "file.txt")
  await mkdir(join(incomplete, "src"), { recursive: true })
  await writeFile(join(incomplete, "src", "index.ts"), "")
  await writeFile(regularFile, "not a directory")
  const before = (await readdir(dir, { recursive: true })).sort()
  for (const mode of [[], ["--dry-run"]]) {
    for (const target of [missing, incomplete, regularFile, ""]) {
      await assert.rejects(
        run(process.execPath, [setup, "--only", "opencode,claude", "--package", target, "--clean", "--clean-backups", ...mode], { env }),
        (error: unknown) => typeof error === "object" && error !== null && "stderr" in error &&
          /配置先が見つからない|配置先にプログラムがありません|--package に配置先を指定/.test(String(error.stderr)),
      )
      assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
      for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
    }
  }
})
