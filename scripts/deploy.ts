/**
 * 本番用の配置。開発フォルダを直接読み込むと、編集のたびに再読込されて壊れた状態が混ざるため、
 * 版と内容ごとのフォルダへ写す。設定ファイルは書き換えない。
 */
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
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

/** ハッシュを計算した時点の内容を、そのまま配置と照合に使う。 */
async function prepare(root: string, env: NodeJS.ProcessEnv) {
  const names = ["package.json", "LICENSE"]
  for (const folder of ["src", ".antigravity-plugin"]) {
    const entries = await readdir(join(root, folder), { recursive: true, withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile()) names.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    }
  }
  const files = new Map<string, Buffer>()
  const rawHooks = await readFile(join(root, "hooks.json"), "utf8")
  // node が移動したときは以前の実行パスを登録したフックを使い回さない。
  const hash = createHash("sha256").update(stableNode(process.execPath)).update("\0").update(rawHooks)
  for (const name of names.sort()) {
    const content = await readFile(join(root, name))
    hash.update(`\0${name}\0${content.length}\0`).update(content)
    files.set(name, content)
  }
  const { version } = JSON.parse(files.get("package.json")!.toString("utf8")) as { version: string }
  const base = resolve(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "agent-safety-plugin")
  const target = join(base, `${version}-${hash.digest("hex").slice(0, 8)}`)
  return { target, files, rawHooks }
}

/** 既存の配置が途中までしかない場合は上書きも登録もしない。 */
async function verify(target: string, files: ReadonlyMap<string, Buffer>): Promise<boolean> {
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw new Error(`配置先を確認できません: ${target} (${error.code ?? error.message})`)
  })
  if (!info) return false
  if (!info.isDirectory()) throw new Error(`配置先がディレクトリではありません: ${target}`)
  const damaged: string[] = []
  for (const [name, content] of files) {
    const path = join(target, name)
    const entry = await lstat(path).catch(() => undefined)
    if (!entry?.isFile() || entry.size !== content.length || !(await readFile(path)).equals(content)) damaged.push(name)
  }
  if (damaged.length) throw new Error(`配置済みのファイルが不足または不一致です: ${target} (${damaged.join("、")})`)
  return true
}

/** dry-run 中は外部コマンドを起動せず、生成前のファイルだけを照合する。 */
export async function deploymentTarget(root: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { target, files } = await prepare(root, env)
  await verify(target, files)
  return target
}

export async function deploy(root: string) {
  const { target, files, rawHooks } = await prepare(root, process.env)
  files.set("hooks.json", Buffer.from(deployedAgyHooks(rawHooks, process.execPath)))
  if (await verify(target, files)) return { target, created: false }
  await mkdir(dirname(target), { recursive: true })
  const staging = await mkdtemp(`${target}.tmp-`)
  try {
    for (const [name, content] of files) {
      const path = join(staging, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, { flag: "wx" })
    }
    try {
      await rename(staging, target)
    } catch (error) {
      // 他のプロセスが先に配置した場合だけ、その完成品を使う。
      if (!(await verify(target, files))) throw error
      return { target, created: false }
    }
    return { target, created: true }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const { target, created } = await deploy(resolve(import.meta.dirname, ".."))
  console.log(`${created ? "配置しました" : "配置済みです"}: ${target}`)
  console.log("opencode.json の package に、このパスを指定してください。")
  console.log("Claude Code・Codex CLI・Antigravity CLIでは、npm run hooks -- claude|codex|agy --package <このパス> で登録します。")
  console.log("Antigravity CLIは、agy plugin install <このパス> でプラグインとしても導入できます。")
}

if (isMain(import.meta.url)) await main()
