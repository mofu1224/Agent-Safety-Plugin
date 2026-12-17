/**
 * Claude Code・Codex CLIに、審査のフックを登録する（外す）。ほかのフックと書式は残す。
 * 使い方: npm run hooks -- claude|codex [--package <配置先>] [--config <審査の設定ファイル>] [--file <CLIの設定ファイル>] [--remove]
 */
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { configPath } from "../src/hosts/settings.ts"
import { changeHooks, hookEntries } from "./settings.ts"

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

function settingsFile(): string {
  if (values.file !== undefined) return resolve(values.file)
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
  const text = changeHooks(before, values.remove ? [] : hookEntries(host, process.execPath, script, config))
  if (text === before) return console.log("変更はありません")
  const temporary = `${path}.${process.pid}.tmp`
  await mkdir(dirname(path), { recursive: true })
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
