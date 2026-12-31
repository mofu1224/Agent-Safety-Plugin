/**
 * Claude Code・Codex CLI・Antigravity CLIに、審査のフックと、審査の状態の表示を登録する（外す）。ほかの設定と書式は残す。
 * 使い方: npm run hooks -- claude|codex|agy [--package <配置先>] [--config <審査の設定ファイル>] [--no-status] [--status-only] [--remove]
 *         [--file <フックの登録先>] [--status-file <表示の登録先>]
 */
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { configPath } from "../src/hosts/settings.ts"
import { changeAgyHooks, changeHooks, hookEntries, isVersionedNode, stableNode } from "./settings.ts"
import { agyCommand, changeAgyStatus, changeClaudeStatus, changeCodexStatus, claudeCommand } from "./status-line.ts"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    package: { type: "string" },
    config: { type: "string" },
    file: { type: "string" },
    "status-file": { type: "string" },
    "no-status": { type: "boolean", default: false },
    "status-only": { type: "boolean", default: false },
    remove: { type: "boolean", default: false },
  },
})
const host = positionals[0]
const node = stableNode(process.execPath)

const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex")
const agyConfigDir = () => process.env.GEMINI_CONFIG_DIR || join(homedir(), ".gemini", "config")
const agyCliDir = () => process.env.AGY_CONFIG_DIR || join(homedir(), ".gemini", "antigravity-cli")

function hooksFile(): string {
  if (values.file !== undefined) return resolve(values.file)
  if (host === "claude") return resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json")
  if (host === "agy") return resolve(agyConfigDir(), "hooks.json")
  return resolve(codexHome(), "hooks.json")
}

/** 同じファイルか。リンクを解いた後で比べ、Windowsでは大文字と小文字を区別しない。 */
const samePath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b

/** 表示の登録先。--file で試すときに、本番の設定を触らないようにする。 */
function statusFile(): string | undefined {
  if (values["status-file"] !== undefined) return resolve(values["status-file"])
  if (host === "claude") return hooksFile()
  if (host === "agy") return values.file === undefined || values["status-only"] ? resolve(agyCliDir(), "settings.json") : undefined
  return values.file === undefined || values["status-only"] ? join(codexHome(), "config.toml") : undefined
}

interface Source {
  readonly path: string
  readonly text: string
}

async function read(file: string): Promise<Source> {
  // リンクで管理している設定は、リンク先を書き換える。
  const path = await realpath(file).catch(() => file)
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  return { path, text }
}

async function write({ path, text: before }: Source, changed: string): Promise<boolean> {
  if (changed === before) return false
  const text = changed === "" || changed.endsWith("\n") ? changed : `${changed}\n`
  const temporary = `${path}.${process.pid}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    const mode = (await stat(path).catch(() => undefined))?.mode
    await writeFile(temporary, text, mode === undefined ? {} : { mode })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  return true
}

async function main() {
  if (positionals.length !== 1 || (host !== "claude" && host !== "codex" && host !== "agy"))
    throw new Error("claude、codex、agy のいずれか1つを指定してください")
  for (const name of ["package", "config", "file", "status-file"] as const) {
    if (values[name] === "") throw new Error(`--${name} にパスを指定してください`)
  }
  if (values["no-status"] && values["status-only"])
    throw new Error("--no-status と --status-only は同時に指定できません")
  const root = resolve(values.package ?? join(import.meta.dirname, ".."))
  const script = join(root, "src", "hook.ts")
  const display = join(root, "src", host === "codex" ? "status-server.ts" : "statusline.ts")
  const { remove } = values
  const statusOnly = values["status-only"]
  if (!remove) {
    const required = statusOnly ? [display] : values["no-status"] ? [script] : [script, display]
    for (const path of required)
      if (!(await stat(path).catch(() => undefined))?.isFile()) throw new Error(`プログラムがありません: ${path}`)
  }
  const config = values.config === undefined ? undefined : resolve(values.config)

  // 片方だけ書いて止まらないよう、両方の変更を組み立ててから書く。
  const hooks = statusOnly ? undefined : await read(hooksFile())
  const entries = remove ? [] : hookEntries(host, node, script, config)
  const hooksText = hooks === undefined ? undefined : host === "agy" ? changeAgyHooks(hooks.text, entries) : changeHooks(hooks.text, entries)
  const statusPath = values["no-status"] ? undefined : statusFile()
  let statusSource: Source | undefined
  if (statusPath !== undefined) {
    try {
      statusSource = await read(statusPath)
    } catch (error) {
      if (statusOnly) throw error
      console.warn(`審査の表示は登録できませんでした（フックは登録します）: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  // 同じファイルなら、フックを足した後の内容に表示を足す（別々に書くと、後の書き込みがフックを消す）。
  const same = hooks !== undefined && hooksText !== undefined && statusSource !== undefined && samePath(statusSource.path, hooks.path)
  const status = same ? { path: hooks.path, text: hooksText } : statusSource
  // 表示を登録できなくても、審査のフックは登録する（表示は無くても審査は動く）。
  let change: ReturnType<typeof changeClaudeStatus> | undefined
  try {
    change =
      status
        ? host === "claude"
          ? changeClaudeStatus(status.text, remove ? undefined : claudeCommand(node, display))
          : host === "agy"
            ? changeAgyStatus(status.text, remove ? undefined : agyCommand(node, display))
            : changeCodexStatus(
                status.text,
                remove
                  ? undefined
                  : {
                      node,
                      script: display,
                      stateHome: process.env.XDG_STATE_HOME ? resolve(process.env.XDG_STATE_HOME) : undefined,
                    },
              )
        : undefined
  } catch (error) {
    if (statusOnly) throw error
    console.warn(`審査の表示は登録できませんでした（フックは登録します）: ${error instanceof Error ? error.message : String(error)}`)
    change = undefined
  }

  const verb = remove ? "外しました" : "登録しました"
  const wroteHooks = hooks !== undefined && hooksText !== undefined ? await write(hooks, same && change ? change.text : hooksText) : false
  if (wroteHooks && hooks !== undefined) console.log(`${verb}: ${hooks.path}`)
  let wroteStatus = false
  if (!same && status && change) {
    try {
      wroteStatus = await write(status, change.text)
    } catch (error) {
      if (statusOnly) throw error
      console.warn(`審査の表示は登録できませんでした（フックは登録済みです）: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (wroteStatus && status !== undefined) console.log(`${verb}（審査の表示）: ${status.path}`)
  if (!wroteHooks && !wroteStatus) console.log("変更はありません")
  if (change?.kept && status !== undefined)
    console.log(`ほかのステータス行が設定されているので、審査の表示は登録しませんでした: ${status.path}`)
  if (!remove && !values["no-status"] && !statusOnly && statusPath === undefined)
    console.log("--file だけを指定したので、審査の表示は登録していません。登録先は --status-file で指定します")
  if (remove) return
  if (isVersionedNode(node))
    console.warn(`登録した node は、更新すると消える場所にあります: ${node}。node を更新したら、登録し直してください`)
  if (!statusOnly) console.log(`審査の設定: ${config ?? configPath()}`)
  if (!statusOnly && host === "codex")
    console.log("Codexでは /hooks を開き、登録したフックを信頼してください。信頼するまで動きません。")
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
