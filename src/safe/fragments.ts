import { parsePosix, type Command } from "./parse.ts"
import { powerShellCommands } from "./powershell.ts"

/** 中のコマンドを文字列で受け取るシェル。その中身も禁止の判定に含める。 */
const POSIX_SHELL = /^(?:ba|z|da|k)?sh$/
const POWERSHELL = /^(?:pwsh|powershell)$/
/** 後ろのコマンドをそのまま実行するだけの前置き。 */
const PREFIX = /^(?:sudo|doas|nohup|time|exec|command|nice)$/
const MAX_DEPTH = 3
/** 前置きのオプションとして飛ばす数（sudo -u root -E …）。 */
const MAX_PREFIX_OPTIONS = 4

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

/** 前置きを除いた位置。長い「sudo sudo …」でも、配列を作り直さずに進める。 */
const skipPrefixes = (command: Command): number => {
  let at = 0
  while (at < command.length - 1 && PREFIX.test(baseName(command[at]?.value ?? ""))) at++
  return at
}

/**
 * 前置き（sudo -u root・nice -n 10・doas など）の後ろで、実際に実行されるコマンドの候補。
 * オプションが値を取るかは道具ごとに違うので、値を飛ばした位置と飛ばさない位置の両方を試す。
 */
function unwrapped(command: Command): Command[] {
  const at = skipPrefixes(command)
  if (at === 0) return []
  const starts = new Set([at])
  let index = at
  for (let count = 0; count < MAX_PREFIX_OPTIONS && /^-/.test(command[index]?.value ?? ""); count++) {
    starts.add(index + 1)
    if (/^-\w$/.test(command[index]?.value ?? "") && !/^-/.test(command[index + 1]?.value ?? "-")) {
      starts.add(index + 2)
      index++
    }
    index++
  }
  return [...starts]
    .filter((start) => start < command.length && !/^-/.test(command[start]?.value ?? "-"))
    .map((start) => command.slice(start))
}

/** 中身を文字列で受け取るシェル・接続先で実行されるコマンドを取り出す。 */
function innerScripts(command: Command): { text: string; dialect: "posix" | "powershell" | undefined }[] {
  const tokens = command.slice(skipPrefixes(command))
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
    // 引数の文字列の中身も試す。「env env …」のように続く起動の道具は、まとめて飛ばす。
    let first = 0
    while (first < args.length - 1 && LAUNCHER.test(baseName(args[first] as string)) && !/\s/.test(args[first] as string))
      first++
    const rest = args.slice(first)
    const starts = rest.slice(0, 6).map((_, index) => rest.slice(index).join(" "))
    return [...new Set([...starts, ...rest.filter((value) => /\s/.test(value))])].map((text) => ({
      text,
      dialect: undefined,
    }))
  }
  return []
}

/** 別のコマンドを起動する道具（env・timeout・xargs、PowerShellの Start-Process など）。 */
const LAUNCHER =
  /^(?:env|timeout|xargs|watch|setsid|stdbuf|nohup|start-process|saps|start|invoke-command|icm|start-job|sajb|start-threadjob|runas|wsl)$/

/** 解析の状態。同じ文字列を読み直さず、読む文字数の合計に上限を設ける（長い入力でも時間を比例させる）。 */
interface State {
  readonly out: string[]
  readonly seen: Set<string>
  budget: number
}

function collect(text: string, dialect: "posix" | "powershell" | undefined, depth: number, state: State): void {
  const key = `${dialect ?? ""}\u0000${text}`
  if (state.seen.has(key)) return
  state.seen.add(key)
  const dialects = dialect ? [dialect] : (["posix", "powershell"] as const)
  // 上限を超えたら、記号だけの区切りにする（拒否の側に倒す）。
  const cost = text.length * dialects.length
  if (depth >= MAX_DEPTH || (depth > 0 && cost > state.budget)) {
    state.out.push(...coarseSplit(text))
    return
  }
  state.budget -= cost
  const parsed: Command[][] = []
  let failed = false
  for (const each of dialects) {
    const commands = each === "posix" ? parsePosix(text) : powerShellCommands(text)
    if (commands) parsed.push(commands)
    else failed = true
  }
  // 1つでも読めない読み方があれば、記号だけの区切りも加える（拒否の側に倒す）。
  if (failed) state.out.push(...coarseSplit(text))
  for (const commands of parsed) for (const command of commands) visit(command, depth, state)
}

function visit(command: Command, depth: number, state: State): void {
  state.out.push(render(command).trim())
  for (const inner of innerScripts(command)) collect(inner.text, inner.dialect, depth + 1, state)
  if (depth + 1 >= MAX_DEPTH) return
  for (const each of unwrapped(command)) visit(each, depth + 1, state)
}

/**
 * 固定規則の禁止の判定に使う、コマンドごとの文字列。
 * 構文として読めるときは解析したコマンドだけを返し、引用の中の文字列をコマンドと取り違えない。
 * シェルを指定しないときは、bashとPowerShellの両方で読む。
 */
export function commandFragments(text: string, dialect?: "posix" | "powershell"): string[] {
  const state: State = { out: [], seen: new Set(), budget: Math.max(text.length * 8, 100_000) }
  collect(text, dialect, 0, state)
  return [...new Set(state.out.filter((part) => part !== ""))]
}
