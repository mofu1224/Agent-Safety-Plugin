/**
 * 編集するファイルのパスを、書き方によらず同じものとして見分ける。
 * 保護するファイルの判定と、作業場所の中かの判定の前に使う。書き方を変えて判定を逃れられないようにする
 * （「.git\\hooks」「.git\.\hooks」「x\..\」、Windowsの代替データストリーム「::$DATA」、末尾の . と空白、
 * 8.3 形式の短い名前、作業場所の中のリンクやジャンクションの先）。
 */
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { isProtectedPath, isSensitive } from "./sensitive.ts"

const windows = process.platform === "win32"

/** 末尾に続く文字を除く（正規表現の $ は、同じ文字が並ぶ長い入力で遅くなる）。 */
function trimEnd(text: string, chars: string): string {
  let end = text.length
  while (end > 0 && chars.includes(text[end - 1] as string)) end--
  return text.slice(0, end)
}

/** 書き方の揺れをならした絶対パス。ファイルシステムは見ない。 */
export function normalizePath(path: string, base = ""): string {
  let value = path
  if (windows) {
    // \\?\C:\… と \\.\C:\… は、ふつうの C:\… と同じ。
    value = value.replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, "")
    // ドライブの後のコロンは、代替データストリームの指定（file:stream、file::$DATA）。
    const drive = /^[A-Za-z]:/.test(value) ? 2 : 0
    const colon = value.indexOf(":", drive)
    if (colon >= 0) value = value.slice(0, colon)
    // Windowsは、名前の末尾の . と空白を無視する（. と .. は除く）。
    value = value
      .split(/[\\/]/)
      .map((part) => (part === "." || part === ".." ? part : trimEnd(part, ". ")))
      .join("\\")
  }
  return base === "" ? resolve(value) : resolve(base, value)
}

/** 実際の場所。リンクの先と、長い名前にする。無い部分は、ある所までをたどって後ろを足す。 */
export function realPath(path: string): string {
  const rest: string[] = []
  let current = path
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest.toReversed())
    } catch {
      const parent = dirname(current)
      if (parent === current) return path
      rest.push(basename(current))
      current = parent
    }
  }
}

/** 判定に使う、同じファイルの書き方（元の書き方、ならした形、実際の場所）。 */
export function pathForms(path: string, base = ""): string[] {
  const normal = normalizePath(path, base)
  return [...new Set([path, normal, realPath(normal)])]
}

/**
 * どの書き方でも、保護するファイルか。相対パスは base から読む。base が分からなければ、
 * プロセスの場所から読み違えないよう、元の書き方だけで見る。
 */
export const isProtectedEdit = (path: string, base = "") =>
  base === "" && !isAbsolute(path) ? isProtectedPath(path) : pathForms(path, base).some(isProtectedPath)

/**
 * 作業場所の中でも、許可の画面の前でモデルを通さずに許可しないファイル。エージェントへの指示、
 * MCPやエディターの自動実行、Gitのフック管理、CIの設定など、書き換えるとコードの実行や指示の変更につながるもの。
 */
const AUTOMATION =
  /(^|[\\/])(\.mcp\.json$|\.vscode[\\/]|\.idea[\\/]|\.husky[\\/]|\.claude[\\/]|\.codex[\\/]|\.agents?[\\/]|\.cursor[\\/]|\.gemini[\\/]|\.windsurf|\.github[\\/](workflows|actions)[\\/]|\.gitlab-ci\.ya?ml$|\.circleci[\\/]|\.devcontainer[\\/]|(CLAUDE|AGENTS|GEMINI|copilot-instructions)(\.[\w-]+)?\.md$|\.envrc$|\.?mise\.toml$|\.pre-commit-config\.ya?ml$|\.?lefthook(-local)?\.ya?ml$|\.cargo[\\/]config(\.toml)?$|\.yarnrc(\.yml)?$|\.pnpmfile\.c?js$|\.gitattributes$|\.gitmodules$)/i

/** 作業場所の中の、保護も秘密情報も自動実行もないファイルだけを変える編集か。リンクの先も含めて確かめる。 */
export function insideWorkspace(resources: readonly string[], cwd: string): boolean {
  if (cwd === "" || resources.length === 0) return false
  const root = realPath(normalizePath(cwd))
  if (isBroad(root)) return false
  const contains = (path: string) => {
    const inner = windows ? relativeWin(root, path) : relativePosix(root, path)
    return inner !== undefined && inner !== ""
  }
  return resources.every((path) => {
    const forms = pathForms(path, cwd)
    const real = forms.at(-1) ?? path
    if (!contains(real) || isSensitive(real)) return false
    // 8.3 形式の短い名前は、実際の場所（長い名前）で確かめたので、元の書き方に ~1 があるだけでは疑わない。
    return !forms.some((form) => isProtectedPath(form) || isSensitive(form.replace(/~\d/g, "")) || AUTOMATION.test(form))
  })
}

/** OSや道具の置き場所。 */
const SYSTEM_FOLDER = windows
  ? /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i
  : /^(\/private)?\/(etc|usr|bin|sbin|lib\w*|boot|System|Library)(\/|$)/

/**
 * 作業場所とみなすには広すぎるか（ドライブの直下、ホームとその上、OSの置き場所）。中に自動起動の設定や
 * 道具があり、Gitでも戻せないので、ここを開いているときの編集はモデルの審査に回す。
 */
function isBroad(root: string): boolean {
  if (dirname(root) === root || SYSTEM_FOLDER.test(root)) return true
  const home = realPath(normalizePath(homedir()))
  return (windows ? relativeWin(root, home) : relativePosix(root, home)) !== undefined
}

/** root の中なら、root からの相対パス（root そのものは ""）。外なら undefined。 */
function relativeWin(root: string, path: string): string | undefined {
  const a = trimEnd(root, "\\/").toLowerCase()
  const b = path.toLowerCase()
  if (b === a) return ""
  return b.startsWith(`${a}\\`) ? path.slice(a.length + 1) : undefined
}

function relativePosix(root: string, path: string): string | undefined {
  const a = trimEnd(root, "/")
  if (path === a) return ""
  return path.startsWith(`${a}/`) ? path.slice(a.length + 1) : undefined
}
