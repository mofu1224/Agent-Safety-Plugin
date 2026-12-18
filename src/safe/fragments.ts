import { parsePosix, type Command } from "./parse.ts"
import { powerShellCommands } from "./powershell.ts"

/** 中のコマンドを文字列で受け取るシェル。その中身も禁止の判定に含める。 */
const POSIX_SHELL = /^(?:ba|z|da|k)?sh$/
const POWERSHELL = /^(?:pwsh|powershell)$/
/** 後ろのコマンドをそのまま実行するだけの前置き。 */
const PREFIX = /^(?:sudo|doas|nohup|time|exec|command|nice)$/
const MAX_DEPTH = 3

/**
 * 区切り記号だけで分ける、おおまかな区切り。引用の中も区切るが、拒否の側にしか働かない。
 * cmd.exe の区切りと PowerShell の呼び出し演算子を考え、1つの & でも区切る。
 */
export const coarseSplit = (text: string): string[] =>
  text
    .split(/\r?\n|;|&&?|\|\|?/)
    .map((part) => part.trim())
    .filter((part) => part !== "")

const baseName = (value: string) => /([^\\/]+?)(?:\.exe)?$/i.exec(value)?.[1]?.toLowerCase() ?? ""

/** 禁止の判定に使う、1つのコマンドの文字列。PowerShellの引数は、変数を残した元の書き方にする。 */
const render = ([head, ...args]: Command): string =>
  [head?.value ?? "", ...args.map(({ raw, value }) => raw ?? value)].join(" ")

/** 中身を文字列で受け取るシェル・接続先で実行されるコマンドを取り出す。 */
function innerScripts(command: Command): { text: string; dialect: "posix" | "powershell" | undefined }[] {
  let tokens = command
  while (tokens.length > 1 && PREFIX.test(baseName(tokens[0]?.value ?? ""))) tokens = tokens.slice(1)
  const name = baseName(tokens[0]?.value ?? "")
  const args = tokens.slice(1).map(({ value }) => value)
  if (POSIX_SHELL.test(name)) {
    const flag = args.findIndex((value) => /^-[a-z]*c[a-z]*$/.test(value))
    return flag >= 0 && args[flag + 1] !== undefined ? [{ text: args[flag + 1] as string, dialect: "posix" }] : []
  }
  if (POWERSHELL.test(name)) {
    const flag = args.findIndex((value) => /^[-/]c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(value))
    return flag >= 0 ? [{ text: args.slice(flag + 1).join(" "), dialect: "powershell" }] : []
  }
  if (name === "cmd") {
    const flag = args.findIndex((value) => /^\/[ck]$/i.test(value))
    return flag >= 0 ? [{ text: args.slice(flag + 1).join(" "), dialect: undefined }] : []
  }
  // 接続先の既定のシェルは分からないので、両方の読み方を試す。
  if (name === "ssh" && args.length > 1) return [{ text: args.at(-1) as string, dialect: undefined }]
  // 文字列をコマンドとして実行するもの。
  if (name === "eval") return [{ text: args.join(" "), dialect: "posix" }]
  if (name === "iex" || name === "invoke-expression") return [{ text: args.join(" "), dialect: "powershell" }]
  // 別のコマンドを起動するもの。引数の書き方は道具ごとに違うので、両方の読み方で、オプションを除いた残りを試す。
  if (LAUNCHER.test(name)) {
    // 起動するコマンドの前に、道具のオプションや時間などの値が付く。先頭の数か所から始めた残りを試し、
    // 引数の文字列の中身も試す。
    const starts = args.slice(0, 6).map((_, index) => args.slice(index).join(" "))
    return [...new Set([...starts, ...args.filter((value) => /\s/.test(value))])].map((text) => ({ text, dialect: undefined }))
  }
  return []
}

/** 別のコマンドを起動する道具（env・timeout・xargs、PowerShellの Start-Process など）。 */
const LAUNCHER =
  /^(?:env|timeout|xargs|watch|setsid|stdbuf|nohup|start-process|saps|start|invoke-command|icm|start-job|sajb|start-threadjob|runas|wsl)$/

function collect(text: string, dialect: "posix" | "powershell" | undefined, depth: number, out: string[]): void {
  const parsed: Command[][] = []
  let failed = false
  for (const each of dialect ? [dialect] : (["posix", "powershell"] as const)) {
    const commands = each === "posix" ? parsePosix(text) : powerShellCommands(text)
    if (commands) parsed.push(commands)
    else failed = true
  }
  // 1つでも読めない読み方があれば、記号だけの区切りも加える（拒否の側に倒す）。
  if (failed || depth >= MAX_DEPTH) out.push(...coarseSplit(text))
  if (depth >= MAX_DEPTH) return
  for (const commands of parsed)
    for (const command of commands) {
      out.push(render(command).trim())
      for (const inner of innerScripts(command)) collect(inner.text, inner.dialect, depth + 1, out)
    }
}

/**
 * 固定規則の禁止の判定に使う、コマンドごとの文字列。
 * 構文として読めるときは解析したコマンドだけを返し、引用の中の文字列をコマンドと取り違えない。
 * シェルを指定しないときは、bashとPowerShellの両方で読む。
 */
export function commandFragments(text: string, dialect?: "posix" | "powershell"): string[] {
  const out: string[] = []
  collect(text, dialect, 0, out)
  return [...new Set(out.filter((part) => part !== ""))]
}
