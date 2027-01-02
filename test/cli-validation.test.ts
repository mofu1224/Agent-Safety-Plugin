import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { promisify } from "node:util"

const run = promisify(execFile)
const root = join(import.meta.dirname, "..")

const fixture = async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "asp-cli-validation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    ...process.env,
    HOME: dir, USERPROFILE: dir,
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), XDG_CONFIG_HOME: join(dir, "config"),
    OPENCODE_CONFIG_DIR: join(dir, "opencode"), CLAUDE_CONFIG_DIR: join(dir, "claude"),
    CODEX_HOME: join(dir, "codex"), AGY_CONFIG_DIR: join(dir, "agy"), GEMINI_CONFIG_DIR: join(dir, "gemini"),
  }
  const call = (script: string, ...args: string[]) => run(process.execPath, [join(root, "scripts", script), ...args], { env, cwd: root })
  return { dir, call }
}

test("mode: 余分な引数や空のパスを指定すると設定を変更しない", async (t) => {
  const { dir, call } = await fixture(t)
  const file = join(dir, "opencode.json")
  const before = JSON.stringify({ plugins: [{ package: "github:mofu1224/Agent-Safety-Plugin" }] })
  await writeFile(file, before)
  await assert.rejects(call("mode.ts", "observe", "enforce", "--config", file), /いずれか1つ/)
  await assert.rejects(call("mode.ts", "enforce", "--config", file, "--package", ""), /--package にパス/)
  await assert.rejects(call("mode.ts", "enforce", "--config", ""), /--config にパス/)
  assert.equal(await readFile(file, "utf8"), before)
  assert.deepEqual(await readdir(dir), ["opencode.json"])
})

test("mode: 配置先の入口がフォルダなら設定を変更しない", async (t) => {
  const { dir, call } = await fixture(t)
  const file = join(dir, "opencode.json")
  const before = JSON.stringify({ plugins: [{ package: "github:mofu1224/Agent-Safety-Plugin" }] })
  const target = join(dir, "agent-safety-plugin")
  await mkdir(join(target, "src", "index.ts"), { recursive: true })
  await writeFile(file, before)
  await assert.rejects(call("mode.ts", "enforce", "--config", file, "--package", target), /配置先にプラグインがありません/)
  assert.equal(await readFile(file, "utf8"), before)
})

test("mode: POSIXの配置先に含まれるバックスラッシュを区切りに変えない", { skip: process.platform === "win32" }, async (t) => {
  const { dir, call } = await fixture(t)
  const file = join(dir, "opencode.json")
  const target = join(dir, "a\\b", "agent-safety-plugin")
  await mkdir(join(target, "src"), { recursive: true })
  await writeFile(join(target, "src", "index.ts"), "")
  await writeFile(join(target, "src", "config.ts"), "managedFallback")
  await writeFile(file, JSON.stringify({ plugins: [{ package: "github:mofu1224/Agent-Safety-Plugin" }] }))
  await call("mode.ts", "enforce", "--config", file, "--package", target)
  const settings = JSON.parse(await readFile(file, "utf8"))
  assert.equal(settings.plugins[0].package, target)
  assert.equal(settings.plugins[0].options.mode, "enforce")
  assert.equal(await readFile(join(settings.plugins[0].package, "src", "index.ts"), "utf8"), "")
})

test("hooks: 余分なホストや空のパスは登録前に拒否する", async (t) => {
  const { dir, call } = await fixture(t)
  const file = join(dir, "hooks.json")
  const before = "{}\n"
  await writeFile(file, before)
  await assert.rejects(call("hooks.ts", "claude", "codex", "--file", file, "--no-status"), /いずれか1つ/)
  for (const name of ["package", "config", "status-file"]) {
    await assert.rejects(call("hooks.ts", "claude", "--file", file, "--no-status", `--${name}`, ""), new RegExp(`--${name} にパス`))
  }
  await assert.rejects(call("hooks.ts", "claude", "--file", "", "--no-status"), /--file にパス/)
  assert.equal(await readFile(file, "utf8"), before)
  assert.deepEqual(await readdir(dir), ["hooks.json"])
})

test("hooks: 審査・表示の入口は通常ファイルでなければ登録しない", async (t) => {
  const { dir, call } = await fixture(t)
  const file = join(dir, "settings.json")
  const target = join(dir, "agent-safety-plugin")
  const src = join(target, "src")
  await mkdir(join(src, "hook.ts"), { recursive: true })
  await writeFile(file, "{}\n")
  await assert.rejects(call("hooks.ts", "claude", "--package", target, "--file", file, "--no-status"), /プログラムがありません/)
  await rm(join(src, "hook.ts"), { recursive: true })
  await writeFile(join(src, "hook.ts"), "")
  for (const entry of ["statusline.ts", "status-server.ts"]) await mkdir(join(src, entry))
  for (const host of ["claude", "codex", "agy"]) {
    await assert.rejects(call("hooks.ts", host, "--package", target, "--file", file, "--status-file", file), /プログラムがありません/)
    await assert.rejects(call("hooks.ts", host, "--package", target, "--status-only", "--status-file", file), /プログラムがありません/)
  }
  assert.equal(await readFile(file, "utf8"), "{}\n")
})

test("setup: 空の審査設定パスは準備・配置前に拒否する", async (t) => {
  const { dir, call } = await fixture(t)
  await assert.rejects(call("setup.ts", "--only", "claude", "--config", "", "--skip-check"), /--config に設定ファイル/)
  await assert.rejects(call("setup.ts", "--only", "claude", "--config", "", "--dry-run"), /--config に設定ファイル/)
  assert.deepEqual(await readdir(dir), [])
})
