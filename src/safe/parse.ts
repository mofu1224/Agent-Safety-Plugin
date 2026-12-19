/** コマンドの引数。 */
export interface Token {
  /** 引用符を外した値。動的な値では元の文字列。 */
  readonly value: string
  /** 引用符の外に、先頭のワイルドカードがある（ファイル名がオプションに化けうる）。 */
  readonly glob: boolean
  readonly quoted: boolean
  /** 実行時に決まる値（PowerShellの変数・式・ブロック）。 */
  readonly dynamic: boolean
  /** 動的でも、秘密のファイルを指さないと分かるパス。 */
  readonly path: boolean
  /** PowerShellで、引用符や変数を含む元の書き方。禁止の判定に使う。 */
  readonly raw?: string
}

export type Command = readonly Token[]

// PowerShellが引用符・ダッシュ・空白とみなす文字と、制御文字。
const CONFUSING_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x08],
  [0x0b, 0x1f],
  [0x7f, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200f],
  [0x2012, 0x2015],
  [0x2018, 0x201f],
  [0x2028, 0x202f],
  [0x205f, 0x2060],
  [0xfeff, 0xfeff],
]
export const isConfusing = (text: string): boolean =>
  [...text].some((char) => {
    const code = char.codePointAt(0) as number
    return CONFUSING_RANGES.some(([from, to]) => code >= from && code <= to)
  })

/** 出力を捨てるか、標準エラーを合流させるだけのリダイレクト。 */
export const HARMLESS_REDIRECT = /^(?:[2*]>&1|[12*]?>\s*(?:\/dev\/null|\$null)(?=$|[\s;|)}]))/
const SAFE_VARIABLE = /^\$(?:\{(?:HOME|PWD)\}|(?:HOME|PWD)(?!\w)|\?)/

/**
 * bash・zsh・shのコマンドを、意味を確実に決められる範囲だけ解析する。
 * 少しでも解釈が分かれる書き方は undefined を返し、モデルの審査に回す。
 */
export function parsePosix(text: string): Command[] | undefined {
  if (isConfusing(text) || text.includes("　")) return undefined
  const commands: Token[][] = []
  let tokens: Token[] = []
  let needsCommand = false
  let value = ""
  let active = false
  let quoted = false
  let glob = false
  let i = 0

  const endToken = () => {
    if (active) tokens.push({ value, glob, quoted, dynamic: false, path: true })
    value = ""
    active = quoted = glob = false
  }
  const endCommand = (): boolean => {
    endToken()
    if (tokens.length === 0) return false
    commands.push(tokens)
    tokens = []
    needsCommand = false
    return true
  }

  while (i < text.length) {
    const char = text[i] as string
    const rest = text.slice(i)
    if (char === " " || char === "\t") {
      endToken()
      i++
    } else if (char === "\n" || char === ";") {
      if (!endCommand() && (needsCommand || (char === ";" && commands.length === 0))) return undefined
      i++
    } else if (char === "|" || rest.startsWith("&&")) {
      if (!endCommand()) return undefined
      needsCommand = true
      i += rest.startsWith("||") || rest.startsWith("&&") ? 2 : 1
      if (text[i] === "&") return undefined
    } else if (char === "'") {
      const end = text.indexOf("'", i + 1)
      if (end < 0) return undefined
      value += text.slice(i + 1, end)
      active = quoted = true
      i = end + 1
    } else if (char === '"') {
      const end = text.indexOf('"', i + 1)
      if (end < 0) return undefined
      const inner = text.slice(i + 1, end)
      if (/[`\\!]/.test(inner.replace(/\\(?=[A-Za-z0-9_.| -])/g, ""))) return undefined
      for (let at = inner.indexOf("$"); at >= 0; at = inner.indexOf("$", at + 1))
        if (!SAFE_VARIABLE.test(inner.slice(at)) && at !== inner.length - 1) return undefined
      value += inner
      active = quoted = true
      i = end + 1
    } else if (char === "\\") {
      // 引用符の外の \ は、bashと同じく外して次の1文字をそのまま使う（`.e\nv` は `.env`）。
      // 引用と同じく、ワイルドカードにもコマンド名の別名にもならない。
      if (!/^\\[A-Za-z0-9_.*-]/.test(rest)) return undefined
      value += rest[1] as string
      active = quoted = true
      i += 2
    } else if (char === "$") {
      const match = SAFE_VARIABLE.exec(rest)
      if (!match) return undefined
      value += match[0]
      active = true
      i += match[0].length
    } else if (char === ">" || (!active && /[12]/.test(char) && rest[1] === ">")) {
      const match = HARMLESS_REDIRECT.exec(rest)
      if (!match || active) return undefined
      i += match[0].length
      // 「2>&1x」のような続きは別の意味になる。
      if (i < text.length && !/[\s;|]/.test(text[i] as string)) return undefined
    } else if (/[&<`(){}@^!%]/.test(char) && !(active && /[@%^]/.test(char))) {
      return undefined
    } else if (char === "#" && !active) {
      return undefined
    } else {
      if (!active && /[*?[]/.test(char)) glob = true
      value += char
      active = true
      i++
    }
  }
  if (!endCommand() && needsCommand) return undefined
  return commands.length > 0 ? commands : undefined
}
