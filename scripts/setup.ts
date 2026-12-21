/**
 * 導入済みの全AIエージェント（OpenCode・Claude Code・Codex CLI・Antigravity CLI）へ、
 * 配置・権限設定・フック・審査状況の表示をまとめて登録・更新する。
 *
 * 使い方:
 *   npm run setup [-- --package <配置先>] [--only opencode,claude,codex,agy]
 *                 [--agy-mode plugin|hooks] [--config <審査の設定ファイル>]
 *                 [--no-status] [--no-agy-status] [--no-backup] [--observe] [--adopt] [--skip-check]
 */
import { execFile } from "node:child_process"
import { copyFile, mkdir, readFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs, promisify } from "node:util"
import { auditPath } from "../src/audit.ts"
import { isMain } from "../src/hosts/main.ts"
import { hasPlugin } from "./settings.ts"

const run = promisify(execFile)

export type SetupHost = "opencode" | "claude" | "codex" | "agy"
export const ALL_SETUP_HOSTS: readonly SetupHost[] = ["opencode", "claude", "codex", "agy"]
type Env = Readonly<Record<string, string | undefined>>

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
export async function detectHosts(env: Env = process.env): Promise<SetupHost[]> {
  const home = env.HOME || env.USERPROFILE || homedir()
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
export function backupTargets(hosts: readonly SetupHost[], env: Env = process.env): string[] {
  const home = env.HOME || env.USERPROFILE || homedir()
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
  return files
}

async function backupConfigs(hosts: readonly SetupHost[], env: Env = process.env): Promise<string | undefined> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")
  const folder = join(dirname(auditPath(env)), `backup-${stamp}`)
  let copied = 0
  for (const file of backupTargets(hosts, env)) {
    if (!(await exists(file))) continue
    try {
      await mkdir(folder, { recursive: true })
      const label = `${basename(dirname(file))}-${basename(file)}`
      await copyFile(file, join(folder, label))
      copied++
    } catch {
      // 保護領域などで読めないファイルは控えを飛ばす。
    }
  }
  return copied > 0 ? folder : undefined
}

async function deployPackage(root: string, skipCheck: boolean): Promise<string> {
  if (!skipCheck) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm"
    await run(npm, ["run", "check"], { cwd: root, shell: process.platform === "win32" })
  }
  const { stdout } = await run(process.execPath, [join(root, "scripts", "deploy.ts")], { cwd: root })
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

async function runNode(root: string, script: string, args: readonly string[]): Promise<string> {
  const { stdout, stderr } = await run(process.execPath, [join(root, "scripts", script), ...args], {
    cwd: root,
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
      observe: { type: "boolean", default: false },
      adopt: { type: "boolean", default: false },
      "skip-check": { type: "boolean", default: false },
    },
  })
  const agyMode = values["agy-mode"]
  if (agyMode !== "plugin" && agyMode !== "hooks")
    throw new Error("--agy-mode は plugin か hooks を指定してください")

  const root = resolve(import.meta.dirname, "..")
  const selected = parseHosts(values.only) ?? (await detectHosts())
  if (selected.length === 0) {
    console.log("導入済みの対象環境が見つかりませんでした。--only で指定するか、各CLIを初期設定してください。")
    return
  }

  const target = values.package ? resolve(values.package) : await deployPackage(root, values["skip-check"])
  console.log(`配置先: ${target}`)

  if (!values["no-backup"]) {
    const backed = await backupConfigs(selected)
    if (backed) console.log(`設定の控え: ${backed}`)
  }

  const commonHookArgs = [
    "--package",
    target,
    ...(values.config ? ["--config", resolve(values.config)] : []),
    ...(values["no-status"] ? ["--no-status"] : []),
  ]

  const results: { host: SetupHost; status: string; detail: string }[] = []
  let failures = 0

  for (const host of selected) {
    try {
      if (host === "opencode") {
        const modeArgs = [values.observe ? "observe" : "enforce", "--package", target, ...(values.adopt ? ["--adopt"] : [])]
        const out = await runNode(root, "mode.ts", modeArgs)
        results.push({ host, status: "OK", detail: out || "設定完了" })
      } else if (host === "claude" || host === "codex") {
        const out = await runNode(root, "hooks.ts", [host, ...commonHookArgs])
        results.push({ host, status: "OK", detail: out || "登録完了" })
      } else {
        // Antigravity CLI（agy）
        const usePlugin = agyMode === "plugin" && (await hasAgyCli())
        if (usePlugin) {
          const { stdout } = await run(process.platform === "win32" ? "agy.exe" : "agy", ["plugin", "install", target], {
            windowsHide: true,
          })
          const notes = [stdout.trim()].filter(Boolean)
          if (!values["no-status"] && !values["no-agy-status"]) {
            try {
              const st = await runNode(root, "hooks.ts", ["agy", "--status-only", "--package", target])
              if (st) notes.push(st)
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error)
              notes.push(
                `警告: agy の statusLine は自動登録できませんでした（${reason}）。` +
                  `通常ターミナルで次を実行してください: npm run hooks -- agy --status-only --package ${target}`,
              )
            }
          }
          results.push({ host, status: "OK", detail: notes.join("\n") })
        } else {
          const agyArgs = [
            "agy",
            "--package",
            target,
            ...(values.config ? ["--config", resolve(values.config)] : []),
            ...(values["no-status"] || values["no-agy-status"] ? ["--no-status"] : []),
          ]
          const out = await runNode(root, "hooks.ts", agyArgs)
          results.push({ host, status: "OK", detail: out || "登録完了" })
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
  if (failures > 0) process.exitCode = 1
}

if (isMain(import.meta.url)) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
