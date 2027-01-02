/**
 * 本番の設定を、強制（enforce）か観察（observe）に切り替える。
 * 強制では、プラグインを読み込めないときに人への確認になるよう、シェルとシェル相当のMCPの基本設定も ask にする。
 * 使い方: npm run mode -- enforce|observe [--package <配置先>] [--config <設定ファイル>] [--adopt]
 */
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { FALLBACK_ACTIONS } from "../src/config.ts"
import { changeSettings, hasPlugin, managedPackage, shadowedFallback, unmanagedAsks } from "./settings.ts"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { package: { type: "string" }, config: { type: "string" }, adopt: { type: "boolean", default: false } },
})
const mode = positionals[0]

async function findConfig(): Promise<string> {
  if (values.config !== undefined) return values.config
  const directory =
    process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  const found: string[] = []
  const broken: string[] = []
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const path = join(directory, name)
    const text = await readFile(path, "utf8").catch(() => undefined)
    if (text === undefined) continue
    try {
      if (hasPlugin(text)) found.push(path)
    } catch {
      // 壊れたファイルがあっても、もう一方に登録があればそちらを使う。
      broken.push(path)
    }
  }
  if (found.length !== 1)
    throw new Error(
      found.length === 0
        ? broken.length > 0
          ? `設定ファイルを読めません（JSON・JSONCの誤り）: ${broken.join("、")}`
          : `${directory} の設定に、プラグインの登録がありません。READMEの「設定」を参照してください`
        : "プラグインが複数の設定ファイルに登録されています。--config で指定してください",
    )
  if (broken.length > 0) console.warn(`読めない設定ファイルを飛ばしました: ${broken.join("、")}`)
  return found[0] as string
}

/** 配置先は絶対パスにする（OpenCodeは相対パスを、実行した場所ではなく設定ファイルから読む）。 */
async function packagePath(): Promise<string | undefined> {
  if (values.package === undefined) return undefined
  const path = resolve(values.package)
  if (!(await stat(join(path, "src", "index.ts")).catch(() => undefined))?.isFile())
    throw new Error(`配置先にプラグインがありません: ${path}`)
  // POSIX ではバックスラッシュも名前の一部になる。Windows の区切りだけを変える。
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path
}

/** 備えの印（managedFallback）を知らない旧版に書くと、設定の誤りになってすべて確認になる。書く前に止める。 */
async function checkVersion(config: string, text: string) {
  const location = managedPackage(text)
  if (location === undefined) return
  const source = await readFile(join(resolve(dirname(config), location), "src", "config.ts"), "utf8").catch(() => undefined)
  if (source !== undefined && !source.includes("managedFallback"))
    throw new Error(`登録中の版が古いため、この設定を読めません: ${location}。--package で新しい配置先も指定してください`)
}

async function main() {
  if (positionals.length !== 1 || (mode !== "enforce" && mode !== "observe"))
    throw new Error("enforce か observe のいずれか1つを指定してください")
  for (const name of ["package", "config"] as const) {
    if (values[name] === "") throw new Error(`--${name} にパスを指定してください`)
  }
  // リンクで管理している設定は、リンク先を書き換える。
  const path = await realpath(await findConfig())
  const before = await readFile(path, "utf8")
  const text = changeSettings(before, { mode, actions: FALLBACK_ACTIONS, package: await packagePath(), adopt: values.adopt })
  await checkVersion(path, text)
  if (mode === "enforce") {
    const shadowed = shadowedFallback(text, FALLBACK_ACTIONS)
    if (shadowed.length > 0)
      console.warn(
        `次の操作は、後ろの規則で allow にしているため、プラグインを読み込めないときに確認されません: ${shadowed.join("、")}`,
      )
  }
  const unmanaged = unmanagedAsks(text, FALLBACK_ACTIONS)
  if (unmanaged.length > 0)
    console.warn(
      `次の操作の ask は、自分で書いた確認として扱うため、審査に通っても毎回人に確認します: ${unmanaged.join("、")}\n` +
        "以前の版の enforce が足したものや、備えとして書いたものなら、--adopt を付けて実行し直してください",
    )
  if (text === before) return console.log("変更はありません")
  const temporary = `${path}.${process.pid}.tmp`
  try {
    await writeFile(temporary, text, { mode: (await stat(path)).mode })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
  console.log(`切り替えました: ${mode}`)
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
