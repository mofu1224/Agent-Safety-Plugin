import { realpathSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

/**
 * 直接起動されたか。Nodeは起動したスクリプトをリンク先の実パスで読み込むので、実パス同士で比べる
 * （macOSの /var → /private/var など、リンクを経由した配置で何もせずに終わらないように）。
 */
export function isMain(moduleUrl: string, entry: string | undefined = process.argv[1]): boolean {
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return moduleUrl === pathToFileURL(entry).href
  }
}
