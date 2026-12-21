import { all, any, either, exact, except, isOption, none, options, sub, version, type Check } from "./checks.ts"
import { ACCEPTS_DYNAMIC, cmdletOptions, forEach, isReadCmdlet, newItem } from "./cmdlets.ts"
import { find, findstr, grep, jq, reader, rg, sed, selectString } from "./files.ts"
import { gh, git } from "./git.ts"
import {
  cargo,
  dotnet,
  eslint,
  go,
  node,
  npm,
  npx,
  pip,
  prettier,
  pytest,
  python,
  ruff,
  tsc,
  uv,
  uvx,
} from "./languages.ts"
import type { Token } from "./parse.ts"
import { isLocalScript } from "./scripts.ts"
import { TOOLS } from "./tools.ts"

const table: readonly (readonly [string, Check])[] = [
  ["pwd true false whoami hostname uptime arch sw_vers tty tasklist systeminfo ver", none],
  ["uname id", all(/^-[a-zA-Z]+$/)],
  ["cd", (args) => args.length <= 1],
  [
    "echo printf ls dir wc tr stat du df basename dirname realpath readlink which where.exe sha256sum md5sum shasum cmp sleep test lsof pgrep netstat",
    any,
  ],
  ["ss", except(/^-[a-zA-Z]*K|^--kill/)],
  ["cat type head tail cut nl od", reader],
  ["grep egrep fgrep", grep],
  ["findstr", findstr],
  ["file", options("bikLh")],
  // フォルダの再帰（-r）や、片方にしかないファイルの中身（-N）は、ホームの下の秘密まで出せる。
  ["diff", options("abBcdiqsuwyU", ["brief", "unified", "ignore-all-space"])],
  [
    "sort",
    (args) =>
      options("bdfghnrRuVkt", ["numeric-sort", "reverse", "unique", "key"])(args) ||
      args.every(
        ({ value, glob, dynamic }) =>
          dynamic || (!glob && (!isOption(value) || /^-(Property|Desc\w*|Unique|Top|Bottom|Stable|\d+)$/i.test(value))),
      ),
  ],
  ["uniq", options("cdiu", ["count"], { positional: 0 })],
  ["tree", options("adfihLIDs", ["du", "dirsfirst", "noreport"])],
  // PowerShellの mkdir は New-Item なので、HKCU: などのドライブ（レジストリ）は通さない。
  ["mkdir", all(/^(-p|(?![A-Za-z]\w+:)[^-].*)$/)],
  ["rg", rg],
  ["jq", jq],
  ["find", find],
  ["sed", sed],
  ["clear-host", none],
  ["import-csv", (args) => reader(args) && cmdletOptions(args)],
  ["gps gsv gp gl gm gcm gu", cmdletOptions],
  ["get-winevent new-timespan new-guid get-random join-string wait-process", cmdletOptions],
  ["date", all(/^(-u|\+.*|-I\w*)$/)],
  [
    "ps",
    (args) =>
      args.length === 0 ||
      (args.length === 1 && /^(aux|-ef|-e|-A)$/.test(args[0]?.value ?? "")) ||
      (args.length === 2 && args[0]?.value === "-p" && /^\d+$/.test(args[1]?.value ?? "")),
  ],
  ["nvidia-smi", all(/^(-L|-q|-i|--(query-gpu|query-compute-apps|format|id)=.*|[\w.]+)$/)],
  ["ipconfig", all(/^\/all$/i)],
  [
    "schtasks",
    (args) =>
      /^\/query$/i.test(args[0]?.value ?? "") && all(/^(\/query|\/fo|\/tn|\/v|\/nh|list|table|csv|[^/].*)$/i)(args),
  ],
  ["sc", sub({ query: any, queryex: any, qc: any })],
  ["reg", sub({ query: any })],
  ["brew", sub({ list: any, info: any, outdated: any, "--version": none, "--prefix": any })],
  ["defaults", sub({ read: any })],
  ["wsl", all(/^(-l|-v|--list|--verbose|--status|--version|-q|--quiet|--online|-o)$/)],
  [
    "opencode",
    either(
      version,
      exact("agent list", "session list", "plugin list", "stats", "mcp ls"),
      sub({
        models: any,
        service: sub({ status: none }),
        mcp: sub({ list: none }),
        auth: sub({ list: none }),
        api: ([method, path, ...rest]) =>
          method?.value === "get" &&
          path !== undefined &&
          rest.length === 0 &&
          /^\/api\/(info|plugin|model|integration|agent|provider|session|project|mcp|command|skill|location|permission)([/?][\w=&?/%.:\\[\]-]*)?$|^\/openapi\.json$/.test(
            path.value,
          ),
      }),
    ),
  ],
  ["npm pnpm", npm],
  ["npx", npx],
  ["node", node],
  ["python python3 py", python],
  ["pytest", pytest],
  ["ruff", ruff],
  ["tsc", tsc],
  ["eslint", eslint],
  ["prettier", prettier],
  ["pip pip3", pip],
  ["uv", uv],
  ["uvx", uvx],
  ["cargo", cargo],
  ["go", go],
  ["dotnet", dotnet],
  ["gh", gh],
  ["git", git],
  ["command", (args) => args.length === 2 && /^-[vV]$/.test(args[0]?.value ?? "")],
  ["get-content gc convertfrom-markdown test-json format-hex", (args) => reader(args) && cmdletOptions(args)],
  ["select-string", (args) => selectString(args) && cmdletOptions(args)],
  ["foreach-object", forEach],
  ["new-item", newItem],
  [
    "select group measure ft fl gci sl out-string out-null out-host out-default write-output write-host start-sleep set-location push-location pop-location join-path split-path resolve-path where where-object sort-object",
    cmdletOptions,
  ],
  ["write-warning write-error write-verbose write-progress", cmdletOptions],
  ["measure-command", (args) => args.length === 1 && args[0]?.value === "{block}"],
]
const COMMANDS = new Map(table.flatMap(([names, check]) => names.split(" ").map((name) => [name, check] as const)))

/**
 * 作業場所の中の、道具の決まった置き場所（仮想環境・node_modules/.bin）。
 * それ以外の相対パスは、同名の別のプログラムを置けるので信用しない。
 */
const VENV_DIR = String.raw`(?:[^*?[\]\\/]+[\\/])*?[\w.-]*venv[\w.-]*[\\/](?:Scripts|bin)[\\/]`
const PROJECT_DIR = String.raw`(?:(?:[A-Za-z]:|~|\.{1,2})?[\\/])?(?:${VENV_DIR}|(?:[^*?[\]\\/]+[\\/])*?node_modules[\\/]\.bin[\\/])`
/** 誰でも書き込める一時フォルダの下は、決まった置き場所の形でも信用しない。 */
const NOT_TEMP = String.raw`(?![\s\S]*(?:^|[\\/])te?mp[\\/])`
/** 仮想環境、またはシステムに入れたPython。 */
const LOCAL_PYTHON = new RegExp(
  String.raw`^${NOT_TEMP}(?:(?:(?:[A-Za-z]:|~|\.{1,2})?[\\/])?${VENV_DIR}|\/(?:usr\/(?:local\/)?|opt\/homebrew\/)bin\/|[A-Za-z]:[\\/](?:Program Files[\\/])?Python\d*[\\/]|[A-Za-z]:[\\/]Users[\\/][^\\/*?[\]]+[\\/]AppData[\\/]Local[\\/]Programs[\\/]Python[\\/]Python\d*[\\/])(python|pytest|ruff)3?(?:\.exe)?$`,
  "i",
)

const TOOL_NAMES =
  "git|gh|uv|uvx|tsc|eslint|prettier|vitest|gitleaks|tailscale|ffmpeg|ffprobe|adb|nvidia-smi|rg|jq|pyright|mypy|black|isort|opencode|curl|where|whoami|hostname|tasklist|systeminfo|netstat|ipconfig|reg|sc|schtasks|findstr|wsl|powercfg|ls|cat|grep|find|sed|head|tail|wc|stat|file|ps|uname|sw_vers|sysctl|system_profiler|diskutil|launchctl|lsof|du|df|brew|node|cargo|go|dotnet|codesign|plutil|defaults"
/**
 * 置き場所の分かっている道具。作業場所の中では .cmd・.bat・.ps1 を信用しない。
 * Windows の下は、利用者が書き込めるフォルダ（Temp・Tasks など）があるので System32・SysWOW64 の直下だけ。
 */
const TRUSTED_TOOL = new RegExp(
  String.raw`^${NOT_TEMP}(?:(?:[A-Za-z]:[\\/](?:Program Files(?: \(x86\))?[\\/](?:[\w .()-]+[\\/])*|Windows[\\/](?:System32|SysWOW64)[\\/])|\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?s?bin\/)(${TOOL_NAMES})(?:\.exe|\.cmd)?|${PROJECT_DIR}(${TOOL_NAMES})(?:\.exe)?)$`,
  "i",
)

/** 式の値を受け取っても、場所として開かないコマンド（出力・整形・選択・変換・比較）。 */
const DYNAMIC_VALUES =
  /^(write-output|write-host|echo|write|out-string|out-null|out-host|select-object|select|where-object|where|foreach-object|sort-object|sort|measure-object|measure|group-object|group|format-table|ft|format-list|fl|format-wide|fw|format-custom|convertto-json|convertfrom-json|convertto-csv|convertfrom-csv|convertto-html|convertto-xml|convertfrom-stringdata|compare-object|compare|get-date|get-random|get-member|gm|get-unique|join-string|get-process|gps|get-service|gsv)$/i

export function isSafeCommand(tokens: readonly Token[]): boolean {
  const [head, ...args] = tokens
  if (!head || head.dynamic) return false
  // bashでは \ が消えてオプションに化けるため、\ を含むオプションは通さない。
  if (args.some(({ value, dynamic }) => !dynamic && value.includes("\\") && value.replaceAll("\\", "").startsWith("-")))
    return false
  if (isLocalScript(head.value, args)) return args.every(({ dynamic }) => !dynamic)
  const venv = LOCAL_PYTHON.exec(head.value)
  const name = (venv?.[1] ?? head.value).toLowerCase()
  if (venv) {
    if (args.some(({ dynamic }) => dynamic)) return false
    return name === "python" ? python(args) : name === "pytest" ? pytest(args) : name === "ruff" ? ruff(args) : false
  }
  const tool = TRUSTED_TOOL.exec(head.value)
  if (tool) {
    if (args.some(({ dynamic }) => dynamic)) return false
    return isSafeCommand([{ ...head, value: (tool[1] ?? (tool[2] as string)).toLowerCase() }, ...args])
  }
  if (!/^(?:[a-z][\w.-]*|7z)$/.test(name)) return false
  // 時間を測る・区切るだけの包み。
  if (name === "time" || (name === "timeout" && /^\d+[smh]?$/.test(args[0]?.value ?? ""))) {
    const inner = name === "time" ? args : args.slice(1)
    return inner.length > 0 && !inner[0]?.quoted && isSafeCommand(inner)
  }
  // 「git -C 場所」の場所だけは、変数でもよい。
  if (name === "git" && args[0]?.value === "-C" && args[1]?.dynamic && args[1].path)
    return isSafeCommand([head, ...args.slice(2)])
  if (args.some(({ dynamic }) => dynamic) && !ACCEPTS_DYNAMIC.test(name)) return false
  // 場所と分からない式の値（'\' + '\host\x' のように組み立てたUNCなど）は、値をそのまま扱うだけのコマンドにしか渡さない。
  // 固定の値だけのハッシュ（@{LogName='System'}）は通す。式・\・場所や接続先のキーを含むものは通さない。
  const plainHash = (value: string) => /^@\{/.test(value) && !/[$()`\\]|path|computer|credential|session|uri/i.test(value)
  if (
    args.some(({ dynamic, path, value }) => dynamic && !path && value !== "{block}" && !plainHash(value)) &&
    !DYNAMIC_VALUES.test(name)
  )
    return false
  const check = COMMANDS.get(name) ?? COMMANDS.get(name.replace(/\.exe$/, ""))
  const extra = TOOLS.get(name) ?? TOOLS.get(name.replace(/\.exe$/, ""))
  if (check || extra) return (check?.(args) ?? false) || (extra?.(args) ?? false)
  return isReadCmdlet(name) && cmdletOptions(args)
}
