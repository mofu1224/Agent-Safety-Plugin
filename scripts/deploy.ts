/**
 * 本番用の配置。開発フォルダを直接読み込むと、編集のたびに再読込されて壊れた状態が混ざるため、
 * 版と内容ごとのフォルダへ写す。設定ファイルは書き換えない。
 */
import { createHash } from "node:crypto"
import { cp, mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "..")
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string }
// 写すものすべて（src の全ファイルと設定・マニフェスト）から作る。exports やフック定義だけを変えても、別の配置になる。
const hash = createHash("sha256")
const files = (await readdir(join(root, "src"), { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name).slice(join(root, "src").length + 1).replaceAll("\\", "/"))
for (const name of files.sort()) hash.update(`src/${name}\0`).update(await readFile(join(root, "src", name)))
for (const extra of ["package.json", "hooks.json", ".antigravity-plugin/plugin.json"])
  hash.update(`${extra}\0`).update(await readFile(join(root, extra)))
const base = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "agent-safety-plugin")
const target = join(base, `${version}-${hash.digest("hex").slice(0, 8)}`)

if (await stat(target).catch(() => undefined)) console.log(`配置済みです: ${target}`)
else {
  const staging = `${target}.tmp`
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  await cp(join(root, "src"), join(staging, "src"), { recursive: true })
  await cp(join(root, ".antigravity-plugin"), join(staging, ".antigravity-plugin"), { recursive: true })
  for (const name of ["package.json", "hooks.json", "LICENSE"]) await cp(join(root, name), join(staging, name))
  await rename(staging, target)
  console.log(`配置しました: ${target}`)
}
console.log("opencode.json の package に、このパスを指定してください。")
console.log("Claude Code・Codex CLI・Antigravity CLIでは、npm run hooks -- claude|codex|agy --package <このパス> で登録します。")
console.log("Antigravity CLIは、agy plugin install <このパス> でプラグインとしても導入できます。")
