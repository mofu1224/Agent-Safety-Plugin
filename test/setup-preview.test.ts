import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { deploymentTarget } from "../scripts/deploy.ts"
import { backupConfigs, backupTargets, cleanBackups, cleanOldVersions, detectHosts, setupHome, statusOf } from "../scripts/setup.ts"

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
  assert.match(stdout, /\[(OK|WARN)\] claude/)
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


test("setup: 表示用ファイルがない複数ホストの配置先は、途中で変更せず事前に拒否する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const target = join(dir, "partial")
  await mkdir(join(target, "src"), { recursive: true })
  await writeFile(join(target, "src", "index.ts"), "")
  await writeFile(join(target, "src", "hook.ts"), "")
  const before = (await readdir(dir, { recursive: true })).sort()
  for (const [host, entry] of [["claude", "statusline.ts"], ["codex", "status-server.ts"], ["agy", "statusline.ts"]] as const) {
    const args = [setup, "--only", `opencode,${host}`, "--package", target, "--agy-mode", "hooks"]
    for (const mode of [[], ["--dry-run"]]) {
      await assert.rejects(run(process.execPath, [...args, ...mode], { env }),
        (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && String(error.stderr).includes(entry))
      assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
      for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
    }
    const { stdout } = await run(process.execPath, [...args, "--no-status", "--dry-run"], { env })
    assert.ok(stdout.includes(`[PLAN] ${host}`))
  }
  // プラグイン導入時の表示は任意だが、条件付きのフック登録で足りないファイルは知らせる。
  const { stdout, stderr } = await run(process.execPath, [setup, "--only", "agy", "--package", target, "--dry-run"], { env })
  assert.match(stdout, /agy CLI が使えない場合/)
  assert.match(stderr, /statusline\.ts/)
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
})

test("setup: 自動配置先に不完全なキャッシュがあれば、設定変更前に中止する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const target = await deploymentTarget(root, env)
  await mkdir(join(target, "src"), { recursive: true })
  await writeFile(join(target, "src", "hook.ts"), "")
  const before = (await readdir(dir, { recursive: true })).sort()
  for (const mode of [[], ["--dry-run"]]) {
    await assert.rejects(run(process.execPath, [setup, "--only", "claude", "--skip-check", ...mode], { env }),
      (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && String(error.stderr).includes("statusline.ts"))
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
    for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
  }
})

test("自動配置: 同時に起動しても他の一時フォルダを壊さず同じ配置先を使える", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-parallel-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const target = await deploymentTarget(root, env)
  const other = `${target}.tmp`
  await mkdir(other)
  await writeFile(join(other, "keep"), "in use")
  const results = await Promise.allSettled(Array.from({ length: 5 }, () =>
    run(process.execPath, [join(root, "scripts/deploy.ts")], { env, windowsHide: true })))
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
    assert.ok(result.value.stdout.includes(target))
  }
  assert.equal(await readFile(join(other, "keep"), "utf8"), "in use")
  assert.deepEqual((await readdir(dirname(target))).sort(), ["1.0.0-12345678", basename(target), basename(other)].sort())
  for (const name of ["src/review.ts", "src/hook.ts", "package.json"])
    assert.deepEqual(await readFile(join(target, name)), await readFile(join(root, name)))
})

test("自動配置: POSIXのバックスラッシュを含む名前と階層のある名前を区別する", { skip: process.platform === "win32" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-backslash-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const source = join(dir, "source")
  await mkdir(join(source, "src", "a"), { recursive: true })
  await mkdir(join(source, ".antigravity-plugin"), { recursive: true })
  await writeFile(join(source, "package.json"), JSON.stringify({ version: "1.0.0" }))
  await writeFile(join(source, "LICENSE"), "")
  await writeFile(join(source, "hooks.json"), "{}")
  const literal = join("src", "a\\b.ts")
  const nested = join("src", "a", "b.ts")
  await writeFile(join(source, literal), "literal")
  await writeFile(join(source, nested), "nested")

  const target = await deploymentTarget(source, env)
  const deploy = pathToFileURL(join(root, "scripts", "deploy.ts")).href
  const code = `import { deploy } from ${JSON.stringify(deploy)}; console.log(JSON.stringify(await deploy(process.argv[1])))`
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", code, source], { env })
  assert.deepEqual(JSON.parse(stdout), { target, created: true })
  assert.equal(await readFile(join(target, literal), "utf8"), "literal")
  assert.equal(await readFile(join(target, nested), "utf8"), "nested")
  assert.equal(await deploymentTarget(source, env), target)
  await writeFile(join(source, literal), "changed")
  assert.notEqual(await deploymentTarget(source, env), target)
})

test("自動配置: キャッシュ内のモジュールが壊れていたら登録前に止め、既存の設定を保つ", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-damaged-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const target = await deploymentTarget(root, env)
  await run(process.execPath, [join(root, "scripts/deploy.ts")], { env })
  const damaged = join(target, "src", "review.ts")
  await writeFile(damaged, "")
  const before = (await readdir(dir, { recursive: true })).sort()
  for (const flags of [["--dry-run"], []]) {
    await assert.rejects(run(process.execPath, [setup, "--only", "claude", "--skip-check", "--clean", ...flags], { env }),
      (error: unknown) => error instanceof Error && error.message.includes("review.ts"))
    assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
    for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
    assert.equal(await readFile(damaged, "utf8"), "")
  }
})

test("setup --dry-run: 自動配置先の親が通常ファイルなら未配置と誤認しない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-preview-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  env.XDG_DATA_HOME = join(dir, "not-a-dir")
  await writeFile(env.XDG_DATA_HOME, "keep")
  const before = (await readdir(dir, { recursive: true })).sort()
  await assert.rejects(run(process.execPath, [setup, "--only", "claude", "--dry-run"], { env }),
    (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && String(error.stderr).includes("配置先を確認できません"))
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
  for (const [path, text] of configs) assert.equal(await readFile(path, "utf8"), text)
})

test("setup: Windows と POSIX のホームの優先順位を各CLIと揃える", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-home-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { HOME: join(dir, "posix"), USERPROFILE: join(dir, "windows") }
  await mkdir(join(env.HOME, ".claude"), { recursive: true })
  await mkdir(join(env.USERPROFILE, ".codex"), { recursive: true })
  assert.equal(setupHome(env, "linux"), env.HOME)
  assert.equal(setupHome(env, "win32"), env.USERPROFILE)
  assert.deepEqual(await detectHosts(env, "linux"), ["claude"])
  assert.deepEqual(await detectHosts(env, "win32"), ["codex"])
  assert.deepEqual(backupTargets(["claude"], env, "linux"), [join(env.HOME, ".claude", "settings.json")])
  assert.deepEqual(backupTargets(["codex"], env, "win32"), [join(env.USERPROFILE, ".codex", "hooks.json"), join(env.USERPROFILE, ".codex", "config.toml")])
})

test("setup: 相対指定した設定ディレクトリは呼び出し元を基準に表示・登録する", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "safety-setup-relative-")))
  const relative = `${basename(dir)}-claude`
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  env.CLAUDE_CONFIG_DIR = relative
  const settings = join(dir, relative, "settings.json")
  await mkdir(dirname(settings), { recursive: true })
  await writeFile(settings, '{"env":{"TEST_SETTING":"keep"}}')
  const args = [setup, "--only", "claude", "--package", root, "--no-status", "--no-backup"]
  const preview = await run(process.execPath, [...args, "--dry-run"], { cwd: dir, env })
  assert.ok(preview.stdout.includes(settings))
  const actual = await run(process.execPath, args, { cwd: dir, env })
  assert.match(actual.stdout, /\[(OK|WARN)\] claude/)
  const registered = JSON.parse(await readFile(settings, "utf8"))
  assert.equal(registered.env.TEST_SETTING, "keep")
  assert.ok(registered.hooks.PreToolUse.length > 0)
})

test("setup: 控えの名前が衝突しても、別々の設定と過去の控えを上書きしない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-backup-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  env.CLAUDE_CONFIG_DIR = join(dir, "a", "same")
  env.AGY_CONFIG_DIR = join(dir, "b", "same")
  for (const [path, content] of [[env.CLAUDE_CONFIG_DIR, "one"], [env.AGY_CONFIG_DIR, "two"]] as const) {
    await mkdir(path, { recursive: true })
    await writeFile(join(path, "settings.json"), content)
  }
  const first = await backupConfigs(["claude", "agy"], env)
  assert.ok(first)
  const second = await backupConfigs(["claude", "agy"], env)
  assert.ok(second)
  assert.notEqual(first, second)
  for (const folder of [first, second]) {
    const contents = await Promise.all((await readdir(folder)).map((file) => readFile(join(folder, file), "utf8")))
    assert.deepEqual(contents.sort(), ["one", "two", "{}\n"].sort())
  }
})

test("setup: 控えを作れない場合は、指定した他の環境の設定も書き換えない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-backup-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const opencode = join(env.OPENCODE_CONFIG_DIR, "opencode.json")
  const original = await readFile(opencode, "utf8")
  const unreadable = join(env.CLAUDE_CONFIG_DIR, "settings.json")
  await rm(unreadable)
  await mkdir(unreadable)
  await assert.rejects(run(process.execPath, [setup, "--only", "opencode,claude", "--package", root, "--no-status"], { env }),
    (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && /設定の控えを作成できない/.test(String(error.stderr)))
  assert.equal(await readFile(opencode, "utf8"), original)
})

test("setup: Windows・macOS の大文字小文字が異なる旧版参照を保持する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-clean-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const base = join(env.XDG_DATA_HOME, "agent-safety-plugin")
  const keep = join(base, "2.0.0-12345678")
  const old = join(base, "1.0.0-abcdef12")
  await mkdir(keep)
  await mkdir(old)
  await writeFile(join(old, "keep.txt"), "in use")
  await writeFile(join(env.CODEX_HOME, "config.toml"), 'args = ["1.0.0-ABCDEF12/src/status-server.ts"]')
  for (const platform of ["win32", "darwin"] as const) {
    const result = await cleanOldVersions(keep, env, platform)
    assert.deepEqual(result.inUse, [old])
    assert.equal(await readFile(join(old, "keep.txt"), "utf8"), "in use")
  }
})

test("setup: いずれかの設定が読めない場合は旧版削除を一切行わない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-setup-clean-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env, configs } = await fixture(dir)
  const broken = join(env.AGY_CONFIG_DIR, "settings.json")
  await rm(broken)
  await mkdir(broken)
  const before = (await readdir(dir, { recursive: true })).sort()
  await assert.rejects(cleanOldVersions(join(env.XDG_DATA_HOME, "agent-safety-plugin", "2.0.0-12345678"), env), /旧版の削除を中止/)
  assert.deepEqual((await readdir(dir, { recursive: true })).sort(), before)
  for (const [path, text] of configs) if (path !== broken) assert.equal(await readFile(path, "utf8"), text)
})

test("setup: 版ごとの node パスへの警告を WARN として表示する", () => {
  assert.equal(statusOf("登録しました: x\n登録した node は、更新すると消える場所にあります: x"), "WARN")
})


test("setup: 相対 XDG_STATE_HOME でも今回作った控えは削除しない", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "safety-setup-clean-backup-")))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { env } = await fixture(dir)
  const old = join(env.XDG_STATE_HOME, "agent-safety-plugin", "backup-20250101-000000")
  env.XDG_STATE_HOME = relative(process.cwd(), env.XDG_STATE_HOME)
  const current = await backupConfigs(["claude"], env)
  assert.ok(current)
  const files = await readdir(current)
  assert.equal(files.length, 1)
  assert.deepEqual(await cleanBackups(env, current), [old])
  assert.deepEqual(await readdir(current), files)
})
