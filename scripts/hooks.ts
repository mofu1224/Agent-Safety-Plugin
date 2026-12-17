/**
 * Claude Code・Codex CLIに、審査のフックを登録する（外す）。ほかのフックと書式は残す。
 * 使い方: npm run hooks -- claude|codex [--package <配置先>] [--config <審査の設定ファイル>] [--file <CLIの設定ファイル>] [--remove]
 */
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { configPath } from "../src/hosts/settings.ts"
import { changeHooks, HOOK_LABEL, type HookEntry } from "./settings.ts"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    package: { type: "string" },
    config: { type: "string" },
    file: { type: "string" },
    remove: { type: "boolean", default: false },
  },
})
const host = positionals[0]

/** 審査の上限（60秒）と起動の時間より長くする。 */
const TIMEOUT_SECONDS = 90
const CLAUDE_MATCHER = "^(Bash|PowerShell|Monitor|Edit|Write|MultiEdit|NotebookEdit)$|^mcp__"
const CODEX_MATCHER = "^(Bash|apply_patch)$|^mcp__"

/** Codexはフックを、Windowsでは cmd.exe /C、それ以外では sh -lc で起動する。 */
function commandLine(parts: readonly string[]): string {
  if (process.platform === "win32") return parts.map((part) => (/[\s"&|<>^%]/.test(part) ? `"${part}"` : part)).join(" ")
  return parts.map((part) => (/^[\w./:=@%+-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`)).join(" ")
}

function entries(script: string, config: string | undefined): HookEntry[] {
  const args = [script, host as string, ...(config === undefined ? [] : ["--config", config])]
  if (host === "claude")
    return [
      {
        event: "PreToolUse",
        matcher: CLAUDE_MATCHER,
        handler: {
          type: "command",
          command: process.execPath,
          args,
          timeout: TIMEOUT_SECONDS,
          // 起動できない、時間切れなどのときは実行させない。
          onFailure: "block",
          statusMessage: HOOK_LABEL,
        },
      },
    ]
  const handler = {
    type: "command",
    command: commandLine([process.execPath, ...args]),
    timeout: TIMEOUT_SECONDS,
    statusMessage: HOOK_LABEL,
  }
  return [
    { event: "PreToolUse", matcher: CODEX_MATCHER, handler },
    { event: "PermissionRequest", matcher: CODEX_MATCHER, handler },
  ]
}

function settingsFile(): string {
  if (values.file !== undefined) return values.file
  if (host === "claude") return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json")
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "hooks.json")
}

async function main() {
  if (host !== "claude" && host !== "codex") throw new Error("claude か codex を指定してください")
  const root = resolve(values.package ?? join(import.meta.dirname, ".."))
  const script = join(root, "src", "hook.ts")
  if (!values.remove && !(await stat(script).catch(() => undefined)))
    throw new Error(`審査の入口がありません: ${script}`)
  const config = values.config === undefined ? undefined : resolve(values.config)
  const file = settingsFile()
  // リンクで管理している設定は、リンク先を書き換える。
  const path = await realpath(file).catch(() => file)
  const before = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return ""
    throw error
  })
  const text = changeHooks(before, values.remove ? [] : entries(script, config))
  if (text === before) return console.log("変更はありません")
  const temporary = `${path}.${process.pid}.tmp`
  try {
    const mode = (await stat(path).catch(() => undefined))?.mode
    await writeFile(temporary, text.endsWith("\n") ? text : `${text}\n`, mode === undefined ? {} : { mode })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  if (values.remove) return console.log(`外しました: ${path}`)
  console.log(`登録しました: ${path}`)
  console.log(`審査の設定: ${config ?? configPath()}`)
  if (host === "codex") console.log("Codexでは /hooks を開き、登録したフックを信頼してください。信頼するまで動きません。")
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
