import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

/**
 * 直接起動されたか。Nodeは起動したスクリプトをリンク先の実パスで読み込むので、実パス同士で比べる
 * （macOSの /var → /private/var など、リンクを経由した配置で何もせずに終わらないように）。
 */
/** 標準入力をJSONとして読む。空や形の誤りは undefined。 */
export async function readJsonStdin(): Promise<unknown> {
  let text = ""
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) text += chunk
  try {
    // UTF-8 の BOM を付けて渡すシェルがある。
    return JSON.parse(text.replace(/^\uFEFF/, ""))
  } catch {
    return undefined
  }
}

export function isMain(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return moduleUrl === pathToFileURL(entry).href
  }
}
