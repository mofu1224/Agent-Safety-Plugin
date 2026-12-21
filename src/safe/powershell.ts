import { HARMLESS_REDIRECT, isConfusing, type Token } from "./parse.ts"

/**
 * PowerShellの構文を解析し、すべての部分が安全なときだけ true を返す。
 * 許可する構文だけを並べ、知らない構文が1つでもあれば失敗させる（モデルの審査に回る）。
 */

/** 式や変数の値について分かっていること。 */
interface Info {
  /** 秘密のファイルを指さないと分かるパス、またはその一覧。 */
  readonly path: boolean
  /** ファイルではなく、ただの文字列や文字列の一覧。 */
  readonly text: boolean
  /** 1つの文字列（FileInfoなどではない）。 */
  readonly str: boolean
}
const UNKNOWN: Info = { path: false, text: false, str: false }
/** 呼び出し演算子で使う、変わらない名前。 */
const CONSTANT = "constant"
const LITERAL: Info = { path: true, text: true, str: true }
/** 空や \ で始まる文字列は、つなげるとUNCパスになりうるため、パスとして扱わない。 */
const isPathLiteral = (value: string) => /^(?:[^\\/]|\/[\w.~])/.test(value)
const literal = (value: string): Info => ({ path: isPathLiteral(value), text: true, str: true })
const TEXT: Info = { path: false, text: true, str: false }

export interface CommandContext {
  /** パイプの入力。先頭のコマンドなら undefined。 */
  readonly input: { readonly path: boolean; readonly text: boolean } | undefined
}
/** 1つのコマンドが安全かを判定し、出力の性質を返す。安全でなければ undefined。 */
export type CommandCheck = (
  tokens: readonly Token[],
  context: CommandContext,
) => { readonly path: boolean; readonly text: boolean } | undefined

class Unsupported extends Error {}
const fail = (): never => {
  throw new Unsupported()
}

/** 挙動を変える自動変数。代入を認めない。 */
const RESERVED =
  /^(PS.*|env|ExecutionContext|HOME|PWD|OutputEncoding|OFS|Maximum\w+Count|Log(Command|Engine|Provider)\w*|FormatEnumerationLimit|input|args|this|_|true|false|null|Error|Host|Profile|ConfirmPreference|WhatIf.*|Debug.*|Verbose.*|Information.*|MyInvocation|Matches|LASTEXITCODE|global|script|local|private|using|variable|function|alias)$/i
const PREFERENCE = /^(ErrorAction|Progress|Warning)Preference$|^PSNativeCommandUseErrorActionPreference$/i
const SAFE_ENV =
  /^(TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles|ProgramData|windir|SystemRoot|COMPUTERNAME|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|USERNAME|PUBLIC|HOMEDRIVE|HOMEPATH|SystemDrive|USERDOMAIN|WSL_UTF8)$/i
/** 受け手が何であっても、状態を変えないメソッド。 */
const METHODS =
  /^(ToString|Trim|TrimEnd|TrimStart|Substring|Split|Contains|StartsWith|EndsWith|ToLower|ToUpper|ToLowerInvariant|ToUpperInvariant|IndexOf|LastIndexOf|PadLeft|PadRight|ContainsKey|GetType|AddDays|AddHours|AddMinutes|AddSeconds|AddMonths|AddYears|Subtract|ToShortDateString|ToLongDateString|ToShortTimeString|GetString|GetBytes|GetLength|HasFlag|GetHashCode|ToUniversalTime|ToLocalTime|GetEnumerator|Equals|CompareTo)$/i
/** 文字列なら状態を変えないメソッド（FileInfo.Replaceなどと区別する）。 */
const STRING_METHODS = /^(Replace|Insert|Remove|ToCharArray|Normalize)$/i
const TYPES =
  /^(int|int32|int64|long|double|decimal|float|string|bool|datetime|timespan|array|pscustomobject|ordered|char|version|regex|void|object|hashtable|uint32|uint64|byte|byte\[\]|char\[\]|double\[\]|datetimeoffset|uri|int16|single|bigint|ipaddress|System\.Version|string\[\]|int\[\]|object\[\]|math|guid|System\.(String|Int32|Int64|Double|DateTime|Math))$/i
/** 中身を読むもの。引数が秘密のファイルではないと分かるときだけ。 */
const READ_STATIC = /^(System\.)?IO\.File::(ReadAllText|ReadAllLines|ReadAllBytes|ReadLines)$/i
/** 出力や検証の挙動だけを変える環境変数。 */
const SETTABLE_ENV =
  /^(PYTHONUTF8|PYTHONIOENCODING|PYTHONDONTWRITEBYTECODE|PYTHONUNBUFFERED|NO_COLOR|FORCE_COLOR|CI|OMP_NUM_THREADS|MKL_NUM_THREADS|OPENBLAS_NUM_THREADS|CUDA_VISIBLE_DEVICES|HF_HUB_OFFLINE|TRANSFORMERS_OFFLINE|HF_HUB_DISABLE_TELEMETRY|DO_NOT_TRACK|GIT_TERMINAL_PROMPT|GIT_OPTIONAL_LOCKS|NODE_NO_WARNINGS|PIP_DISABLE_PIP_VERSION_CHECK|PIP_NO_INPUT|RUST_BACKTRACE|DOTNET_CLI_TELEMETRY_OPTOUT|QT_QPA_PLATFORM|MPLBACKEND|PYTHONPATH|NO_PAUSE|\w+_NO_PAUSE|PYTEST_DISABLE_PLUGIN_AUTOLOAD|TOKENIZERS_PARALLELISM|WSL_UTF8|LANG|LC_ALL|TERM|COLUMNS)$/i
const STATICS: readonly (readonly [RegExp, RegExp])[] = [
  [/^(System\.)?math$/i, /^\w+$/],
  [/^(System\.)?string$/i, /^(Join|IsNullOrEmpty|IsNullOrWhiteSpace|Format|Empty|Concat|Equals|Compare)$/i],
  [/^(System\.)?datetime$/i, /^(Now|UtcNow|Today|Parse|MinValue|MaxValue)$/i],
  [
    /^(System\.)?IO\.Path$/i,
    /^(GetFileName|GetFileNameWithoutExtension|GetExtension|GetDirectoryName|GetFullPath|GetRelativePath|Combine|GetTempPath|DirectorySeparatorChar)$/i,
  ],
  [/^(System\.)?IO\.(File|Directory)$/i, /^Exists$/i],
  [/^(int|int32|long|int64|double)$/i, /^(MaxValue|MinValue|Parse)$/i],
  [/^(System\.)?Environment$/i, /^(NewLine|ProcessorCount|MachineName|OSVersion|Is64BitOperatingSystem)$/i],
  [/^(System\.)?Text\.(RegularExpressions\.)?Regex$|^regex$/i, /^(Match|Matches|IsMatch|Escape|Split|Replace)$/i],
  [/^(System\.)?Text\.Encoding$/i, /^(UTF8|ASCII|Unicode)$/i],
  [/^(System\.)?timespan$/i, /^From\w+$|^Zero$|^Parse$/i],
  [/^(System\.)?Diagnostics\.Stopwatch$/i, /^(StartNew|GetTimestamp|Frequency)$/i],
  [
    /^(System\.)?Convert$/i,
    /^(ToBase64String|FromBase64String|ToHexString|FromHexString|ToInt\d+|ToUInt\d+|ToString|ToDouble|ToDecimal|ToBoolean)$/i,
  ],
  [/^(System\.)?guid$/i, /^(NewGuid|Empty|Parse)$/i],
  [/^(System\.)?datetimeoffset$/i, /^(Now|UtcNow|Parse|FromUnixTimeSeconds|FromUnixTimeMilliseconds)$/i],
  [/^(System\.)?char$/i, /^Is\w+$|^To(Upper|Lower)\w*$/i],
  [/^(System\.)?IO\.DriveInfo$/i, /^GetDrives$/i],
  [
    /^(System\.)?IO\.Path$/i,
    /^(ChangeExtension|GetPathRoot|IsPathRooted|HasExtension|PathSeparator|GetInvalidFileNameChars)$/i,
  ],
  [
    /^(System\.)?Environment$/i,
    /^(GetFolderPath|SystemDirectory|TickCount64?|Version|CurrentDirectory|Is64BitProcess)$/i,
  ],
  [/^(System\.)?Text\.Encoding$/i, /^(Default|Latin1|BigEndianUnicode|UTF32|GetEncoding)$/i],
  [/^(System\.)?Security\.Cryptography\.(SHA256|SHA1|SHA512|MD5)$/i, /^HashData$/i],
]
const PATH_PROPERTIES = /^(FullName|Path|Name|PSPath|BaseName)$/i
const BINARY =
  /^(?:-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|and|or|xor|isnot|is|as|f|join|band|bor|bxor|shl|shr)(?![\w-])|\.\.|\?\?(?!=)|[+*/%](?!=)|-(?![-=A-Za-z_]))/i
const UNARY = /^(?:-(?:not|join|split|bnot)(?![\w-])|!|[+-](?=[\d$(]))/i
const KEYWORDS =
  /^(if|foreach|try|while|switch|for|do|until|function|filter|class|enum|param|dynamicparam|begin|process|end|clean|trap|data|using|workflow|parallel|sequence|inlinescript|configuration|return|exit|break|continue|throw|else|elseif|catch|finally|in|hidden|static|define|var)(?![-\w.\\/])/i
const ENCODING =
  /^(?:(?:\$OutputEncoding|\[(?:System\.)?Console\]::(?:Output|Input)Encoding)\s*=\s*)+(?:\[(?:System\.)?Text\.UTF8Encoding\]::new\((?:\$false)?\)|\[(?:System\.)?Text\.Encoding\]::UTF8|\(?New-Object (?:System\.)?Text\.UTF8Encoding(?:[ (]\$false\)?)?\)?|\[(?:System\.)?Console\]::OutputEncoding)(?=\s*(?:;|\n|$|\}))/i

type Flags = { path: Set<string>; text: Set<string>; str: Set<string>; constant: Set<string> }
const flags = (): Flags => ({ path: new Set(), text: new Set(), str: new Set(), constant: new Set() })

class Parser {
  readonly #text: string
  readonly #check: CommandCheck
  readonly #denied: Flags
  readonly variables = new Map<string, Info>()
  /** 一度でも条件を満たさない代入があった変数。ループの2周目を考え、全体で1つに決める。 */
  readonly violations: Flags = flags()
  /** 一度だけ、固定の文字列を代入した変数。 */
  readonly #constants = new Map<string, string>()
  readonly #functions = new Set<string>()
  #i = 0
  #depth = 0
  commands = 0

  constructor(text: string, check: CommandCheck, denied: Flags) {
    this.#text = text
    this.#check = check
    this.#denied = denied
  }

  script(): void {
    this.#statements()
    if (this.#i < this.#text.length) fail()
  }

  get #rest(): string {
    return this.#text.slice(this.#i)
  }
  get #char(): string {
    return this.#text[this.#i] ?? ""
  }

  #take(pattern: RegExp): RegExpExecArray | undefined {
    const match = pattern.exec(this.#rest)
    if (!match || match.index !== 0) return undefined
    this.#i += match[0].length
    return match
  }
  #expect(char: string): void {
    if (this.#char !== char) fail()
    this.#i++
  }
  #space(lines = false): void {
    for (;;) {
      if (/[ \t]/.test(this.#char) || (lines && this.#char === "\n")) this.#i++
      else if (this.#rest.startsWith("`\n")) this.#i += 2
      else if (this.#char === "#" && (this.#i === 0 || /[\s;({|]/.test(this.#text[this.#i - 1] as string))) {
        const end = this.#text.indexOf("\n", this.#i)
        this.#i = end < 0 ? this.#text.length : end
      } else return
    }
  }

  #nested<T>(parse: () => T): T {
    if (++this.#depth > 40) fail()
    const result = parse()
    this.#depth--
    return result
  }

  #statements(): Info {
    let last = UNKNOWN
    let count = 0
    for (;;) {
      this.#space(true)
      while (this.#char === ";") {
        this.#i++
        this.#space(true)
      }
      if (this.#char === "" || this.#char === "}" || this.#char === ")") return count === 1 ? last : UNKNOWN
      last = this.#statement()
      count++
      this.#space()
      if (!/^([;\n)}]|$)/.test(this.#char)) fail()
    }
  }

  #block(): Info {
    this.#expect("{")
    const info = this.#nested(() => this.#statements())
    this.#expect("}")
    return info
  }

  #condition(): void {
    this.#space()
    this.#expect("(")
    this.#nested(() => this.#statements())
    this.#expect(")")
    this.#space(true)
  }

  #statement(): Info {
    this.#space()
    if (this.#take(ENCODING)) return UNKNOWN
    const keyword = this.#take(KEYWORDS)?.[1]?.toLowerCase()
    switch (keyword) {
      case undefined:
        break
      case "if":
        this.#condition()
        this.#block()
        for (;;) {
          const save = this.#i
          this.#space(true)
          if (this.#take(/^elseif(?![\w-])/i)) {
            this.#condition()
            this.#block()
          } else if (this.#take(/^else(?![\w-])/i)) {
            this.#space(true)
            this.#block()
            return UNKNOWN
          } else {
            this.#i = save
            return UNKNOWN
          }
        }
      case "foreach": {
        this.#space()
        this.#expect("(")
        this.#space()
        const name = this.#take(/^\$([A-Za-z_]\w*)/)?.[1] ?? fail()
        this.#space()
        if (!this.#take(/^in(?!\w)/i)) fail()
        const info = this.#nested(() => this.#statements())
        this.#expect(")")
        this.#assign(name, info)
        this.#space(true)
        this.#block()
        return UNKNOWN
      }
      case "for": {
        this.#space()
        this.#expect("(")
        this.#nested(() => {
          for (const end of [";", ";", ")"]) {
            this.#space(true)
            if (this.#char !== end) this.#statement()
            this.#space(true)
            this.#expect(end)
          }
        })
        this.#space(true)
        this.#block()
        return UNKNOWN
      }
      case "while":
        this.#condition()
        this.#block()
        return UNKNOWN
      case "do":
        this.#space(true)
        this.#block()
        this.#space(true)
        if (!this.#take(/^(while|until)(?![\w-])/i)) fail()
        this.#condition()
        return UNKNOWN
      case "function": {
        this.#space()
        // 既存のコマンドと紛らわしい名前は認めない。
        const name = this.#take(/^[A-Za-z][A-Za-z0-9_]*(?![\w:-])/)?.[0] ?? fail()
        if (this.#check([staticToken(name)], { input: undefined }) || BUILTIN.test(name)) fail()
        const previous = new Map(this.variables)
        this.#space(true)
        if (this.#char === "(") {
          this.#i++
          this.#nested(() => this.#parameters())
          this.#expect(")")
          this.#space(true)
        }
        this.#block()
        for (const key of this.variables.keys()) if (!previous.has(key)) this.variables.delete(key)
        this.#functions.add(name.toLowerCase())
        return UNKNOWN
      }
      case "try": {
        this.#space(true)
        this.#block()
        let handlers = 0
        for (;;) {
          const save = this.#i
          this.#space(true)
          if (this.#take(/^(catch|finally)(?![\w-])/i)) {
            this.#space(true)
            this.#block()
            handlers++
          } else {
            this.#i = save
            return handlers > 0 ? UNKNOWN : fail()
          }
        }
      }
      case "break":
      case "continue":
        return UNKNOWN
      case "return":
      case "exit":
      case "throw":
        this.#space()
        return /^([;\n)}]|$)/.test(this.#char) ? UNKNOWN : this.#pipeline()
      default:
        return fail()
    }
    // 作業場所の中の、捨ててよいキャッシュの置き場所。
    if (
      this.#take(
        /^\$env:(?:UV_CACHE_DIR|PIP_CACHE_DIR|PYTHONPYCACHEPREFIX|RUFF_CACHE_DIR|MYPY_CACHE_DIR|npm_config_cache|YOLO_CONFIG_DIR|MPLCONFIGDIR|NUMBA_CACHE_DIR)\s*=\s*(?:'\.?[\w-][\w\\/.-]*'|"\$PWD[\\/][\w\\/.-]+")(?=\s*(?:;|\n|$|\}))/i,
      )
    )
      return UNKNOWN
    const env = this.#take(/^\$env:(\w+)\s*=\s*(?:'[\w.-]*'|"(?:\$PWD[\\/])?[\w.-]*"|\d+)(?=\s*(?:;|\n|$|\}))/i)
    if (env) return SETTABLE_ENV.test(env[1] as string) ? UNKNOWN : fail()
    const step = this.#take(/^\$([A-Za-z_]\w*)(?:\+\+|--)/)
    if (step) {
      this.#assign(step[1] as string, UNKNOWN)
      return UNKNOWN
    }
    const assignment = this.#take(/^\$([A-Za-z_]\w*)[ \t]*(=(?!=)|[-+*/%]=)/)
    if (assignment) {
      const name = assignment[1] as string
      const start = this.#i
      // 「$a=$a=…」の連鎖も、入れ子の深さに数える。
      const info = this.#nested(() => this.#statement())
      const fixed = this.#fixed(this.#text.slice(start, this.#i).trim())
      if (PREFERENCE.test(name)) {
        if (!/^\s*('\w+'|"\w+"|\$true|\$false)\s*$/i.test(this.#text.slice(start, this.#i))) fail()
      } else this.#assign(name, assignment[2] === "=" ? info : UNKNOWN, assignment[2] === "=" ? fixed : undefined)
      return UNKNOWN
    }
    return this.#pipeline()
  }

  /** 固定の文字列なら、その値。場所の分かる変数は仮の名前に置き換える。 */
  #fixed(source: string): string | undefined {
    const single = /^'([^']*)'$/.exec(source)
    if (single) return single[1]
    const double =
      /^"((?:\$(?:PWD|HOME|PSScriptRoot|env:(?:USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles))(?=[\\/]))?[^"$`]*)"$/i.exec(
        source,
      )
    if (double) return double[1]?.replace(/^\$[\w:]+/, "v")
    const joined = /^"\$([A-Za-z_]\w*)([\\/][^"$`]*)"$/.exec(source)
    return joined && this.#variable(joined[1] as string).path ? `v${joined[2]}` : undefined
  }

  #parameters(): void {
    for (;;) {
      this.#space(true)
      if (this.#char === ")") return
      this.#take(/^\[[A-Za-z][\w.]*(?:\[\])?\]\s*/)
      const name = this.#take(/^\$([A-Za-z_]\w*)/)?.[1] ?? fail()
      this.#space()
      if (this.#char === "=") {
        this.#i++
        this.#space()
        this.#operand()
        this.#space(true)
      }
      this.#assign(name, UNKNOWN)
      if (this.#char !== ",") return
      this.#i++
    }
  }

  #assign(name: string, info: Info, fixed?: string): void {
    if (RESERVED.test(name)) fail()
    const key = name.toLowerCase()
    const known = this.#constants.get(key)
    if (fixed === undefined || (known !== undefined && known !== fixed)) this.violations.constant.add(key)
    else this.#constants.set(key, fixed)
    for (const flag of ["path", "text", "str"] as const) if (!info[flag]) this.violations[flag].add(key)
    this.variables.set(key, info)
  }

  #variable(name: string): Info {
    const key = name.toLowerCase()
    const info = this.variables.get(key)
    if (!info) return UNKNOWN
    if (key === "_") return info
    return {
      path: info.path && !this.#denied.path.has(key),
      text: info.text && !this.#denied.text.has(key),
      str: info.str && !this.#denied.str.has(key),
    }
  }

  #pipeline(): Info {
    let info = this.#element(undefined)
    // 「a && b && …」は再帰せずに続けて読む（長い連鎖でスタックをあふれさせない）。
    let chained = false
    for (;;) {
      this.#space()
      if (/^(\|\||&&)/.test(this.#rest)) {
        this.#i += 2
        this.#space(true)
        info = this.#element(undefined)
        chained = true
        continue
      }
      if (this.#char !== "|") return chained ? UNKNOWN : info
      this.#i++
      this.#space(true)
      info = this.#element(info)
    }
  }

  #element(input: Info | undefined): Info {
    this.#space()
    if (this.#char === "&") {
      // 呼び出し演算子は、固定の名前だけ。
      this.#i++
      this.#space()
      return this.#command(input, true)
    }
    const expression =
      /^['"$(@[!]/.test(this.#rest) ||
      /^\d+(\.\d+)?(?![\w.\-\\/:])/.test(this.#rest) ||
      UNARY.test(this.#rest) ||
      this.#rest.startsWith(",")
    if (!expression) return this.#command(input)
    if (input !== undefined) fail()
    return this.#expression()
  }

  #expression(): Info {
    const operands: Info[] = []
    let onlyComma = true
    /** 最初の演算子がコンマ（左が配列になる）。 */
    let commaFirst = false
    for (;;) {
      this.#space()
      let unary = false
      while (this.#take(UNARY) || this.#take(/^,/)) {
        unary = true
        this.#space()
      }
      const operand = this.#operand()
      operands.push(unary ? UNKNOWN : operand)
      this.#space()
      if (this.#char === ",") {
        if (operands.length === 1) commaFirst = true
        this.#i++
        this.#space(true)
        continue
      }
      if (!this.#take(BINARY)) break
      onlyComma = false
      this.#space(true)
    }
    if (operands.length === 1) return operands[0] as Info
    const texts = operands.every((item) => item.text)
    if (onlyComma) return { path: operands.every((item) => item.path), text: texts, str: false }
    // 左が1つの文字列なら、結果は文字列（か真偽値）になる。左が配列なら、FileInfoなどの要素が残る
    // （「@(Get-Item a) + ''」の .Replace はファイルを上書きする）。
    const text = texts || (operands[0]?.str === true && !commaFirst)
    return { path: false, text, str: text && operands.every((item) => item.str) }
  }

  #operand(): Info {
    const char = this.#char
    if (char === "'") return this.#postfix(literal(this.#single()))
    if (char === '"') return this.#postfix(this.#double().info)
    if (char === "$") return this.#postfix(this.#dollar())
    if (char === "(") {
      this.#i++
      const info = this.#nested(() => this.#statements())
      this.#expect(")")
      return this.#postfix(info)
    }
    if (this.#rest.startsWith("@(")) {
      this.#i += 2
      const info = this.#nested(() => this.#statements())
      this.#expect(")")
      return this.#postfix({ ...info, str: false })
    }
    if (this.#rest.startsWith("@{")) {
      this.#hash()
      return this.#postfix(UNKNOWN)
    }
    if (char === "{") {
      this.#scoped(UNKNOWN, () => this.#block())
      return UNKNOWN
    }
    if (char === "[") return this.#type()
    if (this.#take(/^\d+(\.\d+)?([kmgt]b)?(?![\w.](?!\.))/i)) return TEXT
    return fail()
  }

  #single(): string {
    let value = ""
    this.#expect("'")
    for (;;) {
      const end = this.#text.indexOf("'", this.#i)
      if (end < 0) return fail()
      value += this.#text.slice(this.#i, end)
      this.#i = end + 1
      if (this.#char !== "'") return value
      value += "'"
      this.#i++
    }
  }

  #double(): { readonly value: string; readonly dynamic: boolean; readonly info: Info } {
    this.#expect('"')
    let value = ""
    let dynamic = false
    let path = true
    for (;;) {
      const char = this.#char
      if (char === "") return fail()
      if (char === '"') {
        this.#i++
        if (this.#char !== '"') break
        value += '"'
        this.#i++
      } else if (char === "`") {
        // エスケープで名前を隠せるので、パスとは扱わない。
        this.#i += 2
        value += " "
        dynamic = true
        path = false
      } else if (char === "$" && this.#rest.startsWith("$(")) {
        this.#i += 2
        this.#nested(() => this.#statements())
        this.#expect(")")
        dynamic = true
        path = false
      } else if (char === "$" && /^\$([A-Za-z_{?]|\d)/.test(this.#rest)) {
        const constant = /^\$(null|true|false)(?!\w)/i.test(this.#rest)
        const info = this.#name()
        dynamic = true
        // 変数に文字をつなげて、秘密のファイル名を組み立てられないようにする。
        if (
          constant ||
          !info.path ||
          !(value === "" || /[\w).~\u0001][\\/]$/.test(value)) ||
          !/^["\\/]/.test(this.#rest)
        )
          path = false
        value += "\u0001"
      } else {
        value += char
        this.#i++
      }
    }
    return { value, dynamic, info: { path: path && isPathLiteral(value), text: true, str: true } }
  }

  /** 変数名だけ（メンバーを含まない）。 */
  #name(): Info {
    if (this.#take(/^\$\?/)) return UNKNOWN
    const braced = this.#take(/^\$\{([A-Za-z_]\w*)\}/)
    if (braced) return this.#variable(braced[1] as string)
    const env = this.#take(/^\$env:(\w+)/i)
    if (env) return SAFE_ENV.test(env[1] as string) ? LITERAL : fail()
    const name = this.#take(/^\$([A-Za-z_]\w*|_)/)?.[1] ?? fail()
    // 「$x:y」はドライブやスコープの参照になる。
    if (this.#char === ":") fail()
    if (/^(HOME|PWD|PSScriptRoot|PSHOME)$/i.test(name)) return LITERAL
    return this.#variable(name)
  }

  #dollar(): Info {
    if (this.#rest.startsWith("$(")) {
      this.#i += 2
      const info = this.#nested(() => this.#statements())
      this.#expect(")")
      return info
    }
    return this.#name()
  }

  #hash(): void {
    this.#i += 2
    for (;;) {
      this.#space(true)
      while (this.#char === ";") {
        this.#i++
        this.#space(true)
      }
      if (this.#char === "}") {
        this.#i++
        return
      }
      if (this.#char === "'") this.#single()
      else if (this.#char === '"') {
        if (this.#double().dynamic) fail()
      } else if (!this.#take(/^[A-Za-z_]\w*/)) fail()
      this.#space()
      this.#expect("=")
      this.#space(true)
      if (this.#char === "{") this.#scoped(UNKNOWN, () => this.#block())
      else this.#nested(() => this.#statement())
      this.#space()
      if (!/^[;\n}]/.test(this.#rest)) fail()
    }
  }

  /** `$_` を決めてブロックを解析する。 */
  #scoped(info: Info, parse: () => unknown): void {
    const previous = this.variables.get("_")
    this.variables.set("_", info)
    this.#nested(parse)
    if (previous) this.variables.set("_", previous)
    else this.variables.delete("_")
  }

  #type(): Info {
    const name = this.#take(/^\[([A-Za-z][\w.]*(?:\[\])?)\]/)?.[1] ?? fail()
    if (this.#take(/^::/)) {
      const member = this.#take(/^[A-Za-z]\w*/)?.[0] ?? fail()
      // 場所を受け取るもの（Exists も UNC の場所なら外へつなぐ）は、場所と分かる値だけ。
      if (READ_STATIC.test(`${name}::${member}`) || /^(System\.)?IO\.(File|Directory)::Exists$/i.test(`${name}::${member}`)) {
        if (/::Exists$/i.test(`${name}::${member}`)) {
          if (this.#char !== "(" || !this.#arguments().every((item) => item.path)) fail()
          return this.#postfix(TEXT)
        }
        if (this.#char !== "(" || !this.#arguments().every((item) => item.path)) fail()
        return this.#postfix(/Text$/i.test(member) ? { path: false, text: true, str: true } : TEXT)
      }
      const allowed = STATICS.some(([type, members]) => type.test(name) && members.test(member))
      if (!allowed) fail()
      if (this.#char === "(") this.#arguments()
      return this.#postfix(TEXT)
    }
    if (!TYPES.test(name)) fail()
    this.#space()
    if (!/^['"$(@[\d-]/.test(this.#rest) || /^-[a-z]/i.test(this.#rest)) return UNKNOWN
    while (this.#take(/^-(?=\d)/));
    // 「[int][int]…」の連鎖も、入れ子の深さに数える。
    const info = this.#nested(() => this.#operand())
    return /^(System\.)?string$/i.test(name)
      ? { path: false, text: true, str: true }
      : { ...info, path: false, str: false }
  }

  /** メソッドの引数。コンマ区切りは1つの式として扱う。 */
  #arguments(): Info[] {
    const infos: Info[] = []
    this.#expect("(")
    this.#nested(() => {
      this.#space(true)
      while (this.#char !== ")") {
        infos.push(this.#expression())
        this.#space(true)
        if (this.#char === ")") break
        fail()
      }
    })
    this.#expect(")")
    return infos
  }

  #postfix(initial: Info): Info {
    let info = initial
    for (;;) {
      const member = this.#take(/^\.([A-Za-z_]\w*)/)
      if (member) {
        const name = member[1] as string
        if (this.#char === "(") {
          if (!METHODS.test(name) && !((info.str || info.text) && STRING_METHODS.test(name))) fail()
          this.#arguments()
          info = /^GetEnumerator$/i.test(name) ? UNKNOWN : { path: false, text: true, str: !/^Split$/i.test(name) }
        } else
          // プロパティは何でも入れられるので（ハッシュなど）、文字列とは決めつけない。
          info = { path: info.path && PATH_PROPERTIES.test(name), text: false, str: false }
      } else if (this.#char === "[") {
        this.#i++
        this.#nested(() => this.#expression())
        this.#expect2("]")
      } else return info
    }
  }
  #expect2(char: string): void {
    this.#space()
    this.#expect(char)
  }

  /** 呼び出し演算子に渡した、固定の名前。 */
  #called(): Token {
    const name = this.#take(/^\$([A-Za-z_]\w*)(?=\s)/)?.[1]?.toLowerCase()
    if (name !== undefined) {
      const value = this.#constants.get(name)
      if (value === undefined || this.#denied.constant.has(name)) return fail()
      return { ...staticToken(value), quoted: true }
    }
    if (this.#char === '"') {
      const start = this.#i
      const { value, dynamic, info } = this.#double()
      // 場所は作業場所の変数でも、道具の名前は固定のもの（$env:TEMP などの下の仮想環境は信用しない）。
      if (
        dynamic &&
        (!info.path ||
          !/^\u0001[\\/][^\u0001]*[\\/][\w-]+(\.exe)?$/.test(value) ||
          !/^"\$(PWD|PSScriptRoot)[\\/]/i.test(this.#text.slice(start, this.#i)))
      )
        return fail()
      return { ...staticToken(value.replaceAll("\u0001", "v")), quoted: true }
    }
    return this.#argument()
  }

  #command(input: Info | undefined, called = false): Info {
    const tokens: Token[] = []
    const alias = this.#take(/^[%?](?=[\s{])/)?.[0]
    if (alias) tokens.push(staticToken(alias === "%" ? "foreach-object" : "where-object"))
    else {
      const head = called ? this.#called() : this.#argument()
      if (head.dynamic) fail()
      tokens.push(head)
    }
    const iterates = /^(foreach-object|where-object|where)$/i.test(tokens[0]?.value ?? "")
    for (;;) {
      this.#space()
      if (/^([\n;|)}]|$)/.test(this.#char) || this.#rest.startsWith("&&")) break
      if (this.#take(HARMLESS_REDIRECT)) {
        if (!/^([\s;|)}]|$)/.test(this.#char)) fail()
        continue
      }
      if (this.#char === "{") {
        this.#scoped(iterates && input ? { ...input, str: false } : UNKNOWN, () => this.#block())
        tokens.push({ value: "{block}", glob: false, quoted: true, dynamic: true, path: false })
      } else tokens.push(this.#argument())
      for (;;) {
        this.#space()
        if (this.#char !== ",") break
        this.#i++
        this.#space(true)
        tokens.push(this.#argument())
      }
    }
    this.commands++
    // 中身がすべて安全と分かっている、この中で定義した関数。
    if (this.#functions.has(tokens[0]?.value.toLowerCase() ?? "") && !tokens[0]?.quoted) return UNKNOWN
    const output = this.#check(tokens, { input: input && { path: input.path, text: input.text } }) ?? fail()
    return { ...output, str: false }
  }

  /** 引数モードの1つの引数。 */
  #argument(): Token {
    const char = this.#char
    const begin = this.#i
    let token: Token
    if (char === "'") {
      const value = this.#single()
      token = { ...staticToken(value), quoted: true, path: isPathLiteral(value) }
    } else if (char === '"') {
      const { value, dynamic, info } = this.#double()
      token = { value: value.replaceAll("\u0001", "$v"), glob: false, quoted: true, dynamic, path: info.path }
    } else if (char === "$" || char === "(" || /^@[({]/.test(this.#rest)) {
      const start = this.#i
      const info = this.#operand()
      let path = info.path
      const suffix = this.#take(/^[\\/][\w.\\/*-]*/)
      if (suffix && (char !== "$" || /^[\\/]{2}/.test(suffix[0]))) path = false
      token = { value: this.#text.slice(start, this.#i), glob: false, quoted: false, dynamic: true, path }
    } else {
      const match = this.#take(/^[^\s'"`;|&(){}<>@#$,][^\s'"`;|&(){}<>$,]*/)?.[0] ?? fail()
      if (/@/.test(match) && !/^[\w./~^-]+@[\w./~^-]+$/.test(match) && !match.startsWith("@")) fail()
      let value = match
      if (match === "--%") fail()
      // 「--format='…'」のような、長いオプションに続く引用符。
      if (/^--[\w-]+=$/.test(match)) {
        if (this.#char === "'") value += this.#single()
        else if (this.#char === '"') {
          const part = this.#double()
          if (part.dynamic) fail()
          value += part.value
        }
      }
      token = { ...staticToken(value), glob: /^[*?[]/.test(match) }
    }
    if (!/^([\s;|),}]|$)/.test(this.#char)) fail()
    return { ...token, raw: this.#text.slice(begin, this.#i) }
  }
}

/** 関数名に使わせない、よく使うコマンド。 */
const BUILTIN =
  /^(rm|ri|del|rd|rmdir|erase|cp|copy|mv|move|ren|sc|ac|ni|sp|si|kill|spps|saps|start|iex|icm|curl|wget|git|npm|npx|node|python|py|pwsh|powershell|cmd|bash|sh|ssh|scp|reg|format|diskpart|sls|tee|set|clc|clp|sudo|chmod|chown|dd|ln|touch|docker|gh|uv|pip|opencode|ac|asnp|cat|cd|chdir|clear|clhy|cli|clv|cls|cnsn|compare|copy|cpi|cpp|cvpa|dbp|diff|dir|dnsn|ebp|echo|epal|epcsv|etsn|exsn|fc|fhx|fimo|fl|foreach|ft|fw|gal|gbp|gc|gcb|gci|gcm|gcs|gdr|gerr|ghy|gi|gin|gjb|gl|gm|gmo|gp|gps|gpv|group|gsn|gsv|gtz|gu|gv|h|history|ihy|ii|ipal|ipcsv|ipmo|irm|iwr|kill|ls|man|md|measure|mi|mount|mp|nal|ndr|nmo|nsn|nv|ogv|oh|popd|ps|pushd|pwd|r|rbp|rcjb|rcsn|rdr|rjb|rmo|rni|rnp|rp|rsn|rv|rvpa|sajb|sal|sasv|sbp|select|set|shcm|sl|sleep|sort|spjb|spsv|stz|sv|tnc|type|where|write|wjb|icim|gcim|scb|clc)$/i

const staticToken = (value: string): Token => ({ value, glob: false, quoted: false, dynamic: false, path: true })

export function checkPowerShell(text: string, check: CommandCheck): boolean {
  const source = text.replaceAll("\r\n", "\n")
  if (isConfusing(source) || /#requires\b/i.test(source)) return false
  let denied: Flags = flags()
  for (let round = 0; round < 4; round++) {
    const parser = new Parser(source, check, denied)
    try {
      parser.script()
    } catch (error) {
      // 深すぎる入れ子でスタックがあふれたときも、解析できないものとして扱う。
      if (error instanceof Unsupported || error instanceof RangeError) return false
      throw error
    }
    if (parser.commands === 0 && source.trim().replace(/;/g, "") === "") return false
    const { violations } = parser
    const settled = (["path", "text", "str", CONSTANT] as const).every((flag) =>
      [...violations[flag]].every((name) => denied[flag].has(name)),
    )
    if (settled) return true
    denied = violations
  }
  return false
}

/**
 * 構文として読めるときだけ、含まれるコマンドをすべて返す（ブロックや $() の中も含む）。
 * 安全かどうかは見ない。禁止の判定で、引用の中の文字列をコマンドと取り違えないために使う。
 */
export function powerShellCommands(text: string): Token[][] | undefined {
  const commands: Token[][] = []
  const parsed = checkPowerShell(text, (tokens) => {
    commands.push([...tokens])
    return { path: true, text: true }
  })
  return parsed ? commands : undefined
}
