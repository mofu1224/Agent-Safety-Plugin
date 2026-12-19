import { ACCEPTS_DYNAMIC, CONTENT_READER, FILE_LISTER, isVariableOutput, NEEDS_PATH } from "./cmdlets.ts"
import { isSafeCommand } from "./commands.ts"
import { isNarrow, reader } from "./files.ts"
import { parsePosix, type Token } from "./parse.ts"
import { checkPowerShell, type CommandCheck } from "./powershell.ts"
import { HIDDEN_GLOB, isProtectedPath, isSensitive } from "./sensitive.ts"

export type Dialect = "powershell" | "posix"

/**
 * 秘密のファイルを含まないと分かる一覧か（ソースコードなどの拡張子で絞っているか）。
 * ワイルドカードと -Filter・-Include の値がすべて拡張子で絞ったもので、少なくとも1つあるときだけ。
 * -Exclude は除くだけなので数えない。ワイルドカードのない場所（src・$HOME）は、絞り込みと合わせてよい。
 */
const isNarrowList = (args: readonly Token[]): boolean => {
  let narrow = false
  let role = ""
  const accept = (value: string, option: string): boolean => {
    // -Exclude・-Depth・-Attributes の値は、場所でも絞り込みでもない。
    if (/^-(ex|dep|at)/i.test(option)) return true
    if (/[*?[]/.test(value)) {
      if (!isNarrow(value)) return false
      narrow = true
      return true
    }
    return !/^-(filt|inc)/i.test(option)
  }
  for (const { value, quoted, dynamic } of args) {
    if (!quoted && !dynamic && value.startsWith("-")) {
      const colon = value.indexOf(":")
      if (colon < 0) role = value
      else if (!accept(value.slice(colon + 1), value.slice(0, colon))) return false
      else role = ""
      continue
    }
    if (!accept(value, role)) return false
    role = ""
  }
  return narrow
}
/** 場所を組み立てるコマンドの引数。ワイルドカードは、拡張子で絞ったものだけ。 */
const isPlainPath = ({ value, path }: Token) => path && (!/[*?[]/.test(value) || isNarrow(value))
/** 引用符の中が検索パターンや表示文字列のもの。 */
const TAKES_PATTERN =
  /^(select-string|rg|grep|egrep|fgrep|findstr|where|where-object|echo|printf|write-output|write-host|jq|sed|git)$/i

function checkCommand(tokens: readonly Token[], allowed: ReadonlySet<string>): boolean {
  if (
    tokens.some(
      ({ value, quoted, dynamic }) =>
        !dynamic &&
        (isSensitive(value) || ((!quoted || !TAKES_PATTERN.test(tokens[0]?.value ?? "")) && HIDDEN_GLOB.test(value))),
    )
  )
    return false
  // 保護するファイルを、許可済みのコマンド（mkdir・git add等）の対象にしない。
  const name = tokens[0]?.value.toLowerCase() ?? ""
  if (/^(mkdir|new-item)$/.test(name) && tokens.slice(1).some(({ value }) => isProtectedPath(value))) return false
  if (name === "ssh" && tokens.length > 2) return isSafeSsh(tokens.slice(1))
  if (/^(pwsh|powershell)(\.exe)?$/.test(name) && tokens.length > 2) return isSafeNested(tokens.slice(1), allowed)
  if (/^cmd(\.exe)?$/.test(name)) return isSafeCmd(tokens.slice(1), allowed)
  if (tokens.every(({ dynamic }) => !dynamic) && isRegistered(tokens, allowed)) return true
  return isSafeCommand(tokens)
}

const powershellCheck =
  (allowed: ReadonlySet<string>): CommandCheck =>
  (original, { input }) => {
    // 同名の外部コマンド（serverless）と紛れないよう、パイプの中だけ Select-String とみなす。
    const tokens =
      input && original[0]?.value.toLowerCase() === "sls"
        ? [{ ...original[0], value: "select-string" }, ...original.slice(1)]
        : original
    const [head, ...args] = tokens
    const name = head?.value ?? ""
    // Windows PowerShell 5.1 では、P で始まる引数のないコマンドレットの -P は -PipelineVariable になる。
    const cmdlet = ACCEPTS_DYNAMIC.test(name)
    if (
      tokens.some(
        ({ value, quoted, dynamic }) =>
          !quoted && !dynamic && (isVariableOutput(value) || (cmdlet && /^-p(:|$)/i.test(value))),
      )
    )
      return undefined
    // Windows PowerShell 5.1 では sc は Set-Content の別名。サービスの照会は sc.exe と書いたものだけ。
    if (/^sc$/i.test(name)) return undefined
    if (!checkCommand(tokens, allowed)) return undefined
    if (CONTENT_READER.test(name)) {
      // 中身を読む対象が、秘密のファイルではないと分かるときだけ。
      if (args.some(({ dynamic, path, value }) => dynamic && !path && value !== "{block}")) return undefined
      // 広いワイルドカードは、どの読み取りでも通さない（検索のパターンを取るものは個別に見る）。
      if (!/^(select-string|sls|findstr|get-filehash)$/i.test(name) && !reader(args)) return undefined
      // 文字列の入力を読むのは、検索など入力そのものを扱うものだけ。
      // 外部コマンドには、ファイルではなく表示用の文字列が渡る。
      if (
        input &&
        !input.path &&
        !/^(head|tail|findstr)$/i.test(name) &&
        !(input.text && !/^(get-content|gc|cat|type|get-filehash|import-csv)$/i.test(name))
      )
        return undefined
      return { path: false, text: true }
    }
    if (
      NEEDS_PATH.test(name) &&
      (args.some(({ dynamic, path, value }) => dynamic && !path && !/^\$(true|false|null)$/i.test(value)) ||
        (input && !input.path))
    )
      return undefined
    // フォルダだけの一覧は、その下を一覧するのに使える（中身を読むときは拡張子の絞り込みを見る）。
    if (FILE_LISTER.test(name))
      return {
        path:
          isNarrowList(args) ||
          args.some(({ value, quoted, dynamic }) => !quoted && !dynamic && /^-Directory$/i.test(value)),
        text: false,
      }
    if (/^(join-path|resolve-path)$/i.test(name)) return { path: args.every(isPlainPath), text: false }
    if (
      /^(where-object|where|sort-object|sort)$/i.test(name) ||
      (/^(select-object|select)$/i.test(name) &&
        args.every(({ value }) => /^(-(First|Last|Skip|Unique)|\d+)$/i.test(value)))
    )
      return input ?? { path: false, text: false }
    if (/^(out-string|convertto-\w+|write-output|echo)$/i.test(name))
      return {
        path: false,
        text: !/^(write-output|echo)$/i.test(name) || (args.every(({ dynamic }) => !dynamic) && (!input || input.text)),
      }
    // 外部コマンドの出力は文字列。コマンドレットの別名はオブジェクトを返す。
    return {
      path: false,
      text: !/-/.test(name) && !/^(select|group|measure|where|sort|ft|fl|gci|gi|gps|gsv|gp|gl|gm|gcm|gu|ls|dir)$/i.test(name),
    }
  }

/** 接続先の端末でも意味が変わらない、読み取りだけを通す。 */
const REMOTE_DENIED =
  /\b(npm|npx|pnpm|yarn|bun|deno|node|python3?|pytest|ruff|black|isort|prettier|cargo|go|dotnet|uvx?|make|mvn|gradlew?|terraform|adb|sqlite3|curl|git\s+(-C\s+\S+\s+)?(add|commit|switch|checkout|fetch|init|pull)|mkdir)\b|(?:^|[;|&]\s*)\S+\.(cmd|bat|ps1|sh|py)\b/i

/** 別名ホストで、安全なコマンドだけを実行するもの。接続方法を変えるオプションは認めない。 */
function isSafeSsh(args: readonly Token[]): boolean {
  let rest = args
  while (rest[0]?.value === "-o" && /^(BatchMode=yes|ConnectTimeout=\d+)$/.test(rest[1]?.value ?? ""))
    rest = rest.slice(2)
  const [host, command] = rest
  if (!host || !command || rest.length !== 2 || rest.some(({ dynamic }) => dynamic) || !command.quoted) return false
  if (!/^[A-Za-z][\w-]*$/.test(host.value)) return false
  // 接続先の既定のシェルが不明なので、引用符と区切りが混ざるものは解釈が分かれる。
  const inner = command.value
  // 接続先が Windows の cmd.exe なら、%VAR% は環境変数に、^ はエスケープになる。
  if (/[%^]/.test(inner)) return false
  // 二重引用符の中は、どのシェルでも同じ意味になる文字だけ。
  const remote =
    /^(?:powershell|pwsh)(?:\.exe)?(?: -(?:NoProfile|NonInteractive|NoLogo))* -(?:Command|c) "([^"$`%^&<>!]+)"$/i.exec(
      inner,
    )
  if (remote)
    return (
      !/\\(?![\w .-])/.test(remote[1] as string) &&
      !REMOTE_DENIED.test(remote[1] as string) &&
      isSafeShell(remote[1] as string, "powershell")
    )
  if ((/['"]/.test(inner) && /[|&<>^%;]/.test(inner)) || REMOTE_DENIED.test(inner)) return false
  return isSafeShell(inner, "posix")
}

/** 固定の文字列で渡した、入れ子のPowerShell。 */
function isSafeNested(args: readonly Token[], allowed: ReadonlySet<string>): boolean {
  let rest = args
  for (;;) {
    if (/^-(NoProfile|NoLogo|NonInteractive)$/i.test(rest[0]?.value ?? "")) rest = rest.slice(1)
    else if (/^-ExecutionPolicy$/i.test(rest[0]?.value ?? "") && /^(Bypass|RemoteSigned)$/i.test(rest[1]?.value ?? ""))
      rest = rest.slice(2)
    else break
  }
  const [flag, script] = rest
  if (!flag || !script || rest.length !== 2 || !/^-(Command|c)$/i.test(flag.value) || !script.quoted || script.dynamic)
    return false
  // 二重引用符は、起動時の受け渡しで外れることがある。
  return !script.value.includes('"') && isSafeShell(script.value, "powershell", [...allowed])
}

/** `cmd /c` で、記号を含まない読み取り。 */
function isSafeCmd(args: readonly Token[], allowed: ReadonlySet<string>): boolean {
  const [flag, ...rest] = args
  if (!flag || !/^\/[cd]$/i.test(flag.value) || rest.length === 0 || rest.some(({ dynamic }) => dynamic)) return false
  const inner = rest.map(({ value }) => value).join(" ")
  if (!/^[\w.:\\/ -]+$/.test(inner)) return false
  const tokens: Token[] = inner
    .split(/ +/)
    .map((value) => ({ value, glob: false, quoted: false, dynamic: false, path: true }))
  if (isRegistered(tokens, allowed)) return true
  return (
    /^(dir|ver|vol|type|where|tree|chcp|fc|whoami|hostname|tasklist|ipconfig)$/i.test(tokens[0]?.value ?? "") &&
    (/^(dir|tree|fc)$/i.test(tokens[0]?.value ?? "") || isSafeCommand(tokens))
  )
}

/**
 * 末尾の ` *` に当てはめてよい引数。記号・ワイルドカードを含まず、オプション（- で始まる）でも、
 * 作業場所の外を指すパス（..・絶対パス・ドライブ・UNC・~）でもないもの。
 */
const isPlainArgument = ({ value, glob }: Token): boolean =>
  !glob &&
  !/[&|<>^%!"`;$\n*?[]/.test(value) &&
  !value.startsWith("-") &&
  !/^[\\/~]|^[A-Za-z]:|(^|[\\/])\.\.([\\/]|$)/.test(value)

/** 設定の safeCommands と一致するか。末尾の ` *` は、isPlainArgument を満たす任意の引数を表す。 */
function isRegistered(tokens: readonly Token[], allowed: ReadonlySet<string>): boolean {
  const values = tokens.map(({ value }) => value)
  // 「rm build *」と書いた登録に、展開されるワイルドカードの * そのものを一致させない。
  const last = tokens.at(-1)
  if (allowed.has(normalize(values.join(" "))) && !(last?.glob && last.value === "*")) return true
  for (let count = Math.min(values.length, 8); count > 0; count--)
    if (allowed.has(normalize(`${values.slice(0, count).join(" ")} *`)) && tokens.slice(count).every(isPlainArgument))
      return true
  return false
}

const normalize = (text: string) => text.trim().replace(/\s+/g, " ").replaceAll("/", "\\").toLowerCase()

/** モデルを通さずに許可してよい、安全なコマンドだけからなるか。 */
export function isSafeShell(text: string, dialect: Dialect, safeCommands: readonly string[] = []): boolean {
  if (text.length > 20_000 || isSensitive(text)) return false
  const allowed = new Set(safeCommands.map(normalize))
  if (dialect === "powershell") return checkPowerShell(text, powershellCheck(allowed))
  const commands = parsePosix(text)
  if (!commands) return false
  return commands.every((tokens) => !tokens[0]?.quoted && checkCommand(tokens, allowed))
}
