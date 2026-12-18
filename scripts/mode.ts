/**
 * 本番の設定を、強制（enforce）か観察（observe）に切り替える。
 * 強制では、プラグインを読み込めないときに人への確認になるよう、シェルとシェル相当のMCPの基本設定も ask にする。
 * 使い方: npm run mode -- enforce|observe [--package <配置先>] [--config <設定ファイル>]
 */
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { FALLBACK_ACTIONS } from "../src/config.ts"
import { changeSettings, hasPlugin, shadowedFallback } from "./settings.ts"

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { package: { type: "string" }, config: { type: "string" } },
})
const mode = positionals[0]

async function findConfig(): Promise<string> {
  if (values.config !== undefined) return values.config
  const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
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
  if (!(await stat(join(path, "src", "index.ts")).catch(() => undefined)))
    throw new Error(`配置先にプラグインがありません: ${path}`)
  return path.replaceAll("\\", "/")
}

async function main() {
  if (mode !== "enforce" && mode !== "observe") throw new Error("enforce か observe を指定してください")
  // リンクで管理している設定は、リンク先を書き換える。
  const path = await realpath(await findConfig())
  const before = await readFile(path, "utf8")
  const text = changeSettings(before, { mode, actions: FALLBACK_ACTIONS, package: await packagePath() })
  if (mode === "enforce") {
    const shadowed = shadowedFallback(text, FALLBACK_ACTIONS)
    if (shadowed.length > 0)
      console.warn(
        `次の操作は、後ろの規則で allow にしているため、プラグインを読み込めないときに確認されません: ${shadowed.join("、")}`,
      )
  }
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
