/**
 * 本番用の配置。開発フォルダを直接読み込むと、編集のたびに再読込されて壊れた状態が混ざるため、
 * 版と内容ごとのフォルダへ写す。設定ファイルは書き換えない。
 */
import { createHash } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { isMain } from "../src/hosts/main.ts"
import { AGY_HOOK_NAME, commandLine, stableNode, windowsShortName, type ShortName } from "./settings.ts"

/**
 * 配置先の hooks.json を組み立てる。macOSのGUIなど最小のPATH（/usr/bin:/bin）から
 * プラグインが起動されても node を見つけられるよう、登録時の安定した node のパスを使う。
 */
export function deployedAgyHooks(
  rawHooksJson: string,
  nodePath: string,
  platform: NodeJS.Platform = process.platform,
  shortName: ShortName = windowsShortName,
): string {
  const parsed = JSON.parse(rawHooksJson) as Record<string, { PreToolUse?: { matcher: string; hooks: { type: string; command: string; timeout?: number }[] }[] }>
  const command = commandLine([stableNode(nodePath), "./src/hook.ts", "agy"], platform, shortName)
  const group = parsed[AGY_HOOK_NAME]?.PreToolUse
  if (Array.isArray(group)) {
    for (const item of group) {
      if (Array.isArray(item.hooks)) {
        for (const hook of item.hooks) {
          if (typeof hook.command === "string" && hook.command.includes("./src/hook.ts agy")) hook.command = command
        }
      }
    }
  }
  return `${JSON.stringify(parsed, null, 2)}\n`
}

/** 配置先の計算だけを行う。ファイルは変更しない。 */
export async function deploymentTarget(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string }
  // 写すものすべて（src の全ファイルと設定・マニフェスト）から作る。exports やフック定義だけを変えても、別の配置になる。
  const hash = createHash("sha256")
  const files = (await readdir(join(root, "src"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(join(root, "src").length + 1).replaceAll("\\", "/"))
  for (const name of files.sort()) hash.update(`src/${name}\0`).update(await readFile(join(root, "src", name)))
  for (const extra of ["package.json", "hooks.json", ".antigravity-plugin/plugin.json"])
    hash.update(`${extra}\0`).update(await readFile(join(root, extra)))
  const base = resolve(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "agent-safety-plugin")
  return join(base, `${version}-${hash.digest("hex").slice(0, 8)}`)
}

/** 完成版だけを公開する。同じ内容を並行配置しても、他の処理の作業中のファイルに触れない。 */
export async function deploy(root: string, env: NodeJS.ProcessEnv = process.env): Promise<{ target: string; created: boolean }> {
  const target = await deploymentTarget(root, env)
  const exists = async () => {
    const info = await stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    })
    if (info && !info.isDirectory()) throw new Error(`配置先がフォルダではありません: ${target}`)
    return info !== undefined
  }
  if (await exists()) return { target, created: false }

  await mkdir(dirname(target), { recursive: true })
  // 共有の .tmp は、別プロセスに消されたり、途中の内容を公開されたりする。
  const staging = await mkdtemp(`${target}.tmp-`)
  try {
    await cp(join(root, "src"), join(staging, "src"), { recursive: true })
    await cp(join(root, ".antigravity-plugin"), join(staging, ".antigravity-plugin"), { recursive: true })
    for (const name of ["package.json", "LICENSE"]) await cp(join(root, name), join(staging, name))
    const rawHooks = await readFile(join(root, "hooks.json"), "utf8")
    await writeFile(join(staging, "hooks.json"), deployedAgyHooks(rawHooks, process.execPath))
    try {
      await rename(staging, target)
    } catch (error) {
      // 同じ版を先に公開したプロセスがいたら、完成版を再利用する。
      if (await exists()) return { target, created: false }
      throw error
    }
    return { target, created: true }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const { target, created } = await deploy(resolve(import.meta.dirname, ".."))
  console.log(created ? `配置しました: ${target}` : `配置済みです: ${target}`)
  console.log("opencode.json の package に、このパスを指定してください。")
  console.log("Claude Code・Codex CLI・Antigravity CLIでは、npm run hooks -- claude|codex|agy --package <このパス> で登録します。")
  console.log("Antigravity CLIは、agy plugin install <このパス> でプラグインとしても導入できます。")
}

if (isMain(import.meta.url)) await main()
