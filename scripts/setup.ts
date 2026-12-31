/**
 * 導入済みの全AIエージェント（OpenCode・Claude Code・Codex CLI・Antigravity CLI）へ、
 * 配置・権限設定・フック・審査状況の表示をまとめて登録・更新する。
 *
 * 使い方:
 *   npm run setup [-- --package <配置先>] [--only opencode,claude,codex,agy]
 *                 [--agy-mode plugin|hooks] [--config <審査の設定ファイル>]
 *                 [--no-status] [--no-agy-status] [--no-backup]
 *                 [--clean] [--clean-backups] [--observe] [--adopt] [--skip-check] [--dry-run]
 */
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { auditPath } from "../src/audit.ts"
import { isMain } from "../src/hosts/main.ts"
import { changeAgyHooks, hasPlugin } from "./settings.ts"
import { deploymentTarget } from "./deploy.ts"

const run = promisify(execFile)

export type SetupHost = "opencode" | "claude" | "codex" | "agy"
export const ALL_SETUP_HOSTS: readonly SetupHost[] = ["opencode", "claude", "codex", "agy"]
type Env = Readonly<Record<string, string | undefined>>

// macOS も通常は大文字小文字を区別しない。区別するボリュームでも、控えを余分に残す方が安全。
const normalizeCase = (value: string, platform: NodeJS.Platform) =>
  platform === "win32" || platform === "darwin" ? value.toLowerCase() : value
const samePath = (a: string, b: string, platform: NodeJS.Platform = process.platform) =>
  normalizeCase(a, platform) === normalizeCase(b, platform)

/** 各CLIの登録スクリプトと同じ os.homedir の優先順位で解決する。 */
export const setupHome = (env: Env, platform: NodeJS.Platform = process.platform) =>
  (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir()

/** --only の指定を検証して配列にする。 */
export function parseHosts(spec: string | undefined): SetupHost[] | undefined {
  if (spec === undefined) return undefined
  const names = spec
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "")
  if (names.length === 0) throw new Error("--only に少なくとも1つの環境を指定してください")
  for (const name of names) {
    if (!ALL_SETUP_HOSTS.includes(name as SetupHost))
      throw new Error(`不明な環境です: ${name}（${ALL_SETUP_HOSTS.join("、")} のいずれか）`)
  }
  return [...new Set(names as SetupHost[])]
}

const exists = async (path: string) => Boolean(await stat(path).catch(() => undefined))

/** この端末に導入されている環境を検出する。 */
export async function detectHosts(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<SetupHost[]> {
  const home = setupHome(env, platform)
  const found: SetupHost[] = []

  const opencodeDir = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode")
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const text = await readFile(join(opencodeDir, name), "utf8").catch(() => undefined)
    if (text === undefined) continue
    try {
      if (hasPlugin(text)) {
        found.push("opencode")
        break
      }
    } catch {
      // 壊れたファイルはスキップしてもう一方を確認する。
    }
  }

  if (await exists(env.CLAUDE_CONFIG_DIR || join(home, ".claude"))) found.push("claude")
  if (await exists(env.CODEX_HOME || join(home, ".codex"))) found.push("codex")
  if (
    (await exists(env.GEMINI_CONFIG_DIR || join(home, ".gemini", "config"))) ||
    (await exists(env.AGY_CONFIG_DIR || join(home, ".gemini", "antigravity-cli")))
  ) {
    found.push("agy")
  }
  return found
}

/** 変更前に控えておく設定ファイルの一覧。 */
export function backupTargets(hosts: readonly SetupHost[], env: Env = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const home = setupHome(env, platform)
  const files: string[] = []
  if (hosts.includes("opencode")) {
    const dir = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode")
    files.push(join(dir, "opencode.json"), join(dir, "opencode.jsonc"))
  }
  if (hosts.includes("claude")) {
    const dir = env.CLAUDE_CONFIG_DIR || join(home, ".claude")
    files.push(join(dir, "settings.json"))
  }
  if (hosts.includes("codex")) {
    const dir = env.CODEX_HOME || join(home, ".codex")
    files.push(join(dir, "hooks.json"), join(dir, "config.toml"))
  }
  if (hosts.includes("agy")) {
    const cfg = env.GEMINI_CONFIG_DIR || join(home, ".gemini", "config")
    const cli = env.AGY_CONFIG_DIR || join(home, ".gemini", "antigravity-cli")
    files.push(join(cfg, "hooks.json"), join(cli, "settings.json"))
  }
  return files.map((file) => resolve(file))
}

/** 存在しない設定だけを除く。ディレクトリや特殊ファイルを読んで止まることも避ける。 */
async function readExistingConfig(file: string): Promise<Buffer | undefined> {
  try {
    if (!(await stat(file)).isFile()) throw new Error("通常のファイルではありません")
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

export async function backupConfigs(hosts: readonly SetupHost[], env: Env = process.env): Promise<string | undefined> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")
  const parent = resolve(dirname(auditPath(env)))
  let folder: string | undefined
  const labels = new Set<string>()
  for (const file of backupTargets(hosts, env)) {
    const content = await readExistingConfig(file).catch((error: NodeJS.ErrnoException) => {
      throw new Error(`設定の控えを作成できないため、登録を中止します: ${file} (${error.code ?? error.message})`)
    })
    if (content === undefined) continue
    if (folder === undefined) {
      await mkdir(parent, { recursive: true, mode: 0o700 })
      folder = await mkdtemp(join(parent, `backup-${stamp}-`))
    }
    const original = `${basename(dirname(file))}-${basename(file)}`
    let label = original
    // 同じ名前の設定ディレクトリが複数ある場合も控えを上書きしない。
    for (let index = 2; labels.has(normalizeCase(label, process.platform)); index++) label = `${index}-${original}`
    labels.add(normalizeCase(label, process.platform))
    await writeFile(join(folder, label), content, { mode: 0o600, flag: "wx" })
  }
  return folder
}

/** プラグイン導入時に重複しやすい ~/.gemini/config/hooks.json の登録を外す。読めない・書けない環境では黙って抜ける。 */
export async function removeDuplicateAgyHooks(env: Env = process.env): Promise<boolean> {
  const home = setupHome(env)
  const file = resolve(env.GEMINI_CONFIG_DIR || join(home, ".gemini", "config"), "hooks.json")
  const path = await realpath(file).catch(() => file)
  const text = await readFile(path, "utf8").catch(() => undefined)
  if (text === undefined) return false
  let next: string
  try {
    next = changeAgyHooks(text, [])
  } catch {
    return false
  }
  if (next === text) return false
  const out = next === "" || next.endsWith("\n") ? next : `${next}\n`
  const temporary = `${path}.${process.pid}.tmp`
  try {
    const mode = (await stat(path).catch(() => undefined))?.mode
    await writeFile(temporary, out, mode === undefined ? {} : { mode })
    await rename(temporary, path)
    return true
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined)
    return false
  }
}

/** 設定が存在しない場合だけ除く。読めない設定があれば旧版の削除を中止する。 */
export async function configTexts(env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<string[]> {
  const texts: string[] = []
  for (const file of backupTargets(ALL_SETUP_HOSTS, env, platform)) {
    const content = await readExistingConfig(file).catch((error: NodeJS.ErrnoException) => {
      throw new Error(`設定を確認できないため、旧版の削除を中止します: ${file} (${error.code ?? error.message})`)
    })
    if (content !== undefined) texts.push(content.toString("utf8"))
  }
  return texts
}

export interface CleanResult {
  readonly removed: string[]
  /** 設定がまだ指しているため残したもの。 */
  readonly inUse: string[]
}

/**
 * 現在の配置先（keepTarget）以外の旧版ディレクトリ（<版>-<ハッシュ>）を削除する。
 * どれかの環境の設定がまだ指している版は消さない（表示の登録だけが更新できなかったときなど、消すと動かなくなる）。
 */
export async function cleanOldVersions(
  keepTarget: string,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  texts?: readonly string[],
): Promise<CleanResult> {
  const home = setupHome(env, platform)
  const base = resolve(env.XDG_DATA_HOME || join(home, ".local", "share"), "agent-safety-plugin")
  const keep = resolve(keepTarget)
  const entries = await readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const configs = (texts ?? (await configTexts(env, platform))).map((text) => normalizeCase(text, platform))
  const removed: string[] = []
  const inUse: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+\.\d+\.\d+-[0-9a-f]{8,}$/i.test(entry.name)) continue
    const full = join(base, entry.name)
    if (samePath(full, keep, platform)) continue
    if (configs.some((text) => text.includes(normalizeCase(entry.name, platform)))) {
      inUse.push(full)
      continue
    }
    await rm(full, { recursive: true, force: true })
    removed.push(full)
  }
  return { removed, inUse }
}

/** 状態ディレクトリのバックアップ（backup-YYYYMMDD*）を削除する。exclude があればそれは残す。 */
export async function cleanBackups(
  env: Env = process.env,
  exclude?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const stateDir = resolve(dirname(auditPath(env)))
  const keep = exclude ? resolve(exclude) : undefined
  const entries = await readdir(stateDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const removed: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^backup-\d{8}(?:-[\w.-]+)?$/i.test(entry.name)) continue
    const full = join(stateDir, entry.name)
    if (keep && samePath(full, keep, platform)) continue
    await rm(full, { recursive: true, force: true })
    removed.push(full)
  }
  return removed
}

/** 未配置なら true。親が通常ファイルなどで配置できない場合は、未配置と区別する。 */
async function missingDeployment(target: string): Promise<boolean> {
  let path = target
  while (true) {
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw new Error(`配置先を確認できません: ${target} (${error.code ?? error.message})`)
    })
    if (info) {
      if (path === target) return false
      if (!info.isDirectory()) throw new Error(`配置先を確認できません: ${path} はディレクトリではありません`)
      return true
    }
    const parent = dirname(path)
    if (parent === path) throw new Error(`配置先を確認できません: ${target}`)
    path = parent
  }
}

/** 指定された配置先を、設定や控えに触れる前に確認する。 */
async function validatePackage(
  target: string,
  hosts: readonly SetupHost[],
  registerStatus: boolean,
  registerAgyStatus: boolean,
  agyPlugin: boolean | undefined,
): Promise<void> {
  const directory = await stat(target).catch(() => undefined)
  if (!directory?.isDirectory()) throw new Error(`配置先が見つからないか、ディレクトリではありません: ${target}`)
  const required = new Set<string>()
  if (hosts.includes("opencode")) required.add("src/index.ts")
  if (hosts.some((host) => host !== "opencode")) required.add("src/hook.ts")
  if (registerStatus && hosts.includes("claude")) required.add("src/statusline.ts")
  if (registerStatus && hosts.includes("codex")) required.add("src/status-server.ts")
  if (hosts.includes("agy")) {
    if (agyPlugin === false && registerAgyStatus) required.add("src/statusline.ts")
    if (agyPlugin === true) {
      required.add(".antigravity-plugin/plugin.json")
      required.add("hooks.json")
    }
    // dry-run では agy の実行ファイルを起動しないため、どちらの登録方法が選ばれるかは未確定。
    if (agyPlugin === undefined) {
      for (const file of [".antigravity-plugin/plugin.json", "hooks.json"]) {
        if (!(await stat(join(target, file)).catch(() => undefined))?.isFile())
          console.warn(`警告: プラグイン導入を選ぶ場合に必要なファイルがありません: ${join(target, file)}`)
      }
      if (registerAgyStatus && !(await stat(join(target, "src/statusline.ts")).catch(() => undefined))?.isFile())
        console.warn(`警告: agy のフック登録/表示に必要なファイルがありません: ${join(target, "src/statusline.ts")}`)
    }
  }
  for (const file of required) {
    const path = join(target, file)
    if (!(await stat(path).catch(() => undefined))?.isFile()) throw new Error(`配置先にプログラムがありません: ${path}`)
  }
}

async function deployPackage(root: string, skipCheck: boolean): Promise<string> {
  if (!skipCheck) {
    await run(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "--noEmit"], {
      cwd: root,
      windowsHide: true,
    })
    await run(process.execPath, ["--test", "test/**/*.test.ts"], { cwd: root, windowsHide: true })
  }
  const { stdout } = await run(process.execPath, [join(root, "scripts", "deploy.ts")], { windowsHide: true })
  const match = /^配置(?:済みです|しました):\s*(.+)$/m.exec(stdout)
  if (!match?.[1]) throw new Error("配置先のパスを deploy.ts の出力から取得できませんでした")
  return match[1].trim()
}

async function hasAgyCli(): Promise<boolean> {
  try {
    await run(process.platform === "win32" ? "agy.exe" : "agy", ["plugin", "help"], { windowsHide: true })
    return true
  } catch {
    return false
  }
}

/** 登録の出力に、一部を登録できなかった知らせ（警告）があれば WARN にする。 */
export const statusOf = (output: string): "OK" | "WARN" =>
  /登録できませんでした|自動登録できませんでした|登録した node は|^警告:/m.test(output) ? "WARN" : "OK"

async function runNode(root: string, script: string, args: readonly string[]): Promise<string> {
  const { stdout, stderr } = await run(process.execPath, [join(root, "scripts", script), ...args], {
    windowsHide: true,
  })
  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n")
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      package: { type: "string" },
      only: { type: "string" },
      "agy-mode": { type: "string", default: "plugin" },
      config: { type: "string" },
      "no-status": { type: "boolean", default: false },
      "no-agy-status": { type: "boolean", default: false },
      "no-backup": { type: "boolean", default: false },
      clean: { type: "boolean", default: false },
      "clean-backups": { type: "boolean", default: false },
      observe: { type: "boolean", default: false },
      adopt: { type: "boolean", default: false },
      "skip-check": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  })
  const agyMode = values["agy-mode"]
  if (agyMode !== "plugin" && agyMode !== "hooks")
    throw new Error("--agy-mode は plugin か hooks を指定してください")

  if (values.package === "") throw new Error("--package に配置先を指定してください")

  const root = resolve(import.meta.dirname, "..")
  const selected = parseHosts(values.only) ?? (await detectHosts())
  if (selected.length === 0) {
    console.log("導入済みの対象環境が見つかりませんでした。--only で指定するか、各CLIを初期設定してください。")
    return
  }

  // 確認だけの場合も実際の配置と同じ計算をする。検査・配置・登録のプロセスは起動しない。
  const target = values.package
    ? resolve(values.package)
    : values["dry-run"]
      ? await deploymentTarget(root)
      : await deployPackage(root, values["skip-check"])
  const registerAgyStatus = !values["no-status"] && !values["no-agy-status"]
  // 実際の登録方法は変更前に一度だけ判別する。dry-run は条件付きの予定を出すだけ。
  const useAgyPlugin = !selected.includes("agy") || agyMode === "hooks"
    ? false
    : values["dry-run"] ? undefined : await hasAgyCli()
  // 自動配置の予定では、まだ存在しない配置先だけを元のファイルで確認する。
  // 読取不能や親がディレクトリでない場合を「未配置」と誤認しない。
  const notDeployed = values["dry-run"] && values.package === undefined && await missingDeployment(target)
  const checkTarget = notDeployed ? root : target
  await validatePackage(checkTarget, selected, !values["no-status"], registerAgyStatus, useAgyPlugin)
  console.log(`配置先: ${target}`)

  const commonHookArgs = [
    "--package",
    target,
    ...(values.config ? ["--config", resolve(values.config)] : []),
    ...(values["no-status"] ? ["--no-status"] : []),
  ]

  const modeArgs = [values.observe ? "observe" : "enforce", "--package", target, ...(values.adopt ? ["--adopt"] : [])]
  const agyArgs = [
    "agy",
    "--package",
    target,
    ...(values.config ? ["--config", resolve(values.config)] : []),
    ...(values["no-status"] || values["no-agy-status"] ? ["--no-status"] : []),
  ]
  const agyStatusArgs = ["agy", "--status-only", "--package", target]

  if (values["dry-run"]) {
    console.log("--- セットアップ予定（--dry-run: 変更は行いません） ---")
    console.log(values.package ? "既存の配置先を使用" : `自動配置（事前検査: ${values["skip-check"] ? "省略" : "実行"}）`)
    const show = (script: string, args: readonly string[]) => console.log(`  ${script} ${JSON.stringify(args)}`)
    for (const host of selected) {
      console.log(`[PLAN] ${host}`)
      if (host === "opencode") show("mode.ts", modeArgs)
      else if (host === "claude" || host === "codex") show("hooks.ts", [host, ...commonHookArgs])
      else if (agyMode === "hooks") show("hooks.ts", agyArgs)
      else {
        console.log("  agy CLI が使える場合:")
        show("agy", ["plugin", "install", target])
        if (values.config) console.log("  --config はフック登録の場合のみ使用されます（プラグイン導入には引き渡されません）")
        console.log("  重複した hooks.json の登録を外す")
        if (registerAgyStatus) show("hooks.ts", agyStatusArgs)
        console.log("  agy CLI が使えない場合:")
        show("hooks.ts", agyArgs)
      }
      console.log("  設定ファイル候補:")
      for (const file of backupTargets([host])) console.log(`    ${file}`)
    }
    console.log(`設定の控え: ${values["no-backup"] ? "作成しない" : "作成する（存在する設定のみ）"}`)
    console.log(`旧版の削除: ${values.clean ? "全環境の更新後に実施（使用中の版は残す）" : "行わない"}`)
    console.log(`古い控えの削除: ${values["clean-backups"] ? "全環境の更新後に実施" : "行わない"}`)
    return
  }

  const backed = values["no-backup"] ? undefined : await backupConfigs(selected)
  if (backed) console.log(`設定の控え: ${backed}`)

  const results: { host: SetupHost; status: string; detail: string }[] = []
  let failures = 0

  for (const host of selected) {
    try {
      if (host === "opencode") {
        const out = await runNode(root, "mode.ts", modeArgs)
        results.push({ host, status: statusOf(out || "設定完了"), detail: out || "設定完了" })
      } else if (host === "claude" || host === "codex") {
        const out = await runNode(root, "hooks.ts", [host, ...commonHookArgs])
        results.push({ host, status: statusOf(out || "登録完了"), detail: out || "登録完了" })
      } else {
        // Antigravity CLI（agy）
        if (useAgyPlugin) {
          const { stdout } = await run(process.platform === "win32" ? "agy.exe" : "agy", ["plugin", "install", target], {
            windowsHide: true,
          })
          const notes = [stdout.trim()].filter(Boolean)
          if (await removeDuplicateAgyHooks()) notes.push("重複していた hooks.json の登録を外しました")
          if (registerAgyStatus) {
            try {
              const st = await runNode(root, "hooks.ts", agyStatusArgs)
              if (st) notes.push(st)
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              notes.push(
                `警告: agy の statusLine は自動登録できませんでした（${reason}）。` +
                  `通常ターミナルで次を実行してください: npm run hooks -- agy --status-only --package ${target}`,
              )
            }
          }
          results.push({ host, status: statusOf(notes.join("\n")), detail: notes.join("\n") })
        } else {
          const out = await runNode(root, "hooks.ts", agyArgs)
          results.push({ host, status: statusOf(out || "登録完了"), detail: out || "登録完了" })
        }
      }
    } catch (error) {
      failures++
      results.push({ host, status: "FAIL", detail: error instanceof Error ? error.message : String(error) })
    }
  }

  console.log("\n--- セットアップ結果 ---")
  for (const item of results) {
    console.log(`[${item.status}] ${item.host}`)
    for (const line of item.detail.split("\n")) if (line.trim() !== "") console.log(`  ${line}`)
  }
  if (failures > 0) {
    process.exitCode = 1
    return
  }
  if (values.clean) {
    const { removed, inUse } = await cleanOldVersions(target)
    console.log(removed.length > 0 ? `旧版を削除しました: ${removed.length}件` : "削除対象の旧版はありませんでした")
    for (const path of inUse) console.warn(`設定がまだ使っているため、旧版を残しました: ${path}`)
  }
  if (values["clean-backups"]) {
    const removed = await cleanBackups(process.env, backed)
    console.log(removed.length > 0 ? `控えを削除しました: ${removed.length}件` : "削除対象の控えはありませんでした")
  }
}

if (isMain(import.meta.url)) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
