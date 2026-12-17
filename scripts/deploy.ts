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
const hash = createHash("sha256")
const files = (await readdir(join(root, "src"), { recursive: true }))
  .map((name) => name.replaceAll("\\", "/"))
  .filter((name) => /\.tsx?$/.test(name))
for (const name of files.sort()) hash.update(name).update(await readFile(join(root, "src", name)))
const base = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode-safety-plugin")
const target = join(base, `${version}-${hash.digest("hex").slice(0, 8)}`)

if (await stat(target).catch(() => undefined)) console.log(`配置済みです: ${target}`)
else {
  const staging = `${target}.tmp`
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  await cp(join(root, "src"), join(staging, "src"), { recursive: true })
  for (const name of ["package.json", "LICENSE"]) await cp(join(root, name), join(staging, name))
  await rename(staging, target)
  console.log(`配置しました: ${target}`)
}
console.log("opencode.json の package に、このパスを指定してください。")
console.log("Claude Code・Codex CLIでは、npm run hooks -- claude|codex --package <このパス> で登録します。")
