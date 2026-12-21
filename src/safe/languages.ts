import { all, any, either, exact, except, isOption, none, sub, version, type Check } from "./checks.ts"
import type { Token } from "./parse.ts"
import { isVerifyPython } from "./scripts.ts"
import { TOOLS } from "./tools.ts"

// プロジェクトの検証コマンド。実行する内容はモデルにも見えないため、定型のものはモデルを通さない。
const SCRIPTS =
  /^((test|lint|build|check|typecheck|type-check|types|tsc|validate|verify|compile|coverage|format|fmt)(:(?!.*(deploy|publish|release|push|clean|reset|prod))[\w:-]+)?|format:check|format-check)$/
const RELATIVE_DIR = /^(?:\.[\\/])?[A-Za-z][\w-]*(?:[\\/][A-Za-z][\w-]*)*$/
const npmRead = except(
  /^(--(registry|userconfig|globalconfig|prefix|node-options|script-shell|call|cache|logs-dir)|-c$)/,
)
const pipRead = all(/^([^-].*|--(outdated|not-required|user|local|format=\w+|format|files|verbose)|-[voul])$/)
export const npm: Check = either(
  version,
  sub({
    audit: (args) =>
      all(/^(--prefix|[A-Za-z][\w\\/-]*|--json|--production|--omit=dev|--audit-level=\w+)$/)(args) &&
      args[0]?.value !== "fix" &&
      args.every(({ value }) => value !== "fix" && value !== "signatures"),
    doctor: none,
    ping: none,
    fund: none,
    search: npmRead,
    query: npmRead,
    pkg: (args) => args[0]?.value === "get" && npmRead(args),
    pack: (args) => args.some(({ value }) => value === "--dry-run") && all(/^(--dry-run|--json|--silent)$/)(args),
    // 固定済みの依存の導入だけ（新しいパッケージの指定は審査する）。
    ci: all(/^(--ignore-scripts|--no-audit|--no-fund|--silent|--legacy-peer-deps|--prefer-offline|--offline)$/),
    install: all(
      /^(--ignore-scripts|--no-audit|--no-fund|--silent|--legacy-peer-deps|--prefer-offline|--offline|--frozen-lockfile)$/,
    ),
    ls: npmRead,
    list: npmRead,
    view: npmRead,
    info: npmRead,
    outdated: npmRead,
    explain: npmRead,
    root: none,
    prefix: none,
    why: npmRead,
    test: all(/^(-s|--silent)$/),
    t: none,
    run: (args) => {
      const at = args.findIndex(({ value }) => value === "--prefix")
      if (at >= 0 && !RELATIVE_DIR.test(args[at + 1]?.value ?? "")) return false
      const rest = at < 0 ? args : args.filter((_, index) => index !== at && index !== at + 1)
      if (rest.length === 0) return at < 0
      const names = rest.filter(({ value }) => !isOption(value))
      return names.length === 1 && SCRIPTS.test(names[0]?.value ?? "") && all(/^(-s|--silent|[^-].*)$/)(rest)
    },
  }),
)
/**
 * 設定・プラグインを読み込むもの、ファイルやフォルダへ書き出すもの。
 * 長いオプションは名前で、短いオプションは決まった形だけを通す（`-cx` は `-c x` と同じ意味になる）。
 */
const pytestArgs = except(
  /^(--basetemp(?!=(\.[\\/])?\.cache[\\/][\w-]+$)|--rootdir|--confcutdir|--override|--pastebin|--junit|--html|--report-log|--result-log|--pdb|--debug|--log-file|--config-file|--inifile|--cov-config|--cov-report=.*:|--[\w-]*(file|dir|output|path|xml|json|save|storage|plugin)|-(?!-|[qvxslh]+$|[kmnWr]$|r[a-zA-Z]+$|n(\d+|auto)$|\d+$))/,
)
/** `-p no:…` はプラグインを外すだけ。 */
export const pytest: Check = (args) =>
  pytestArgs(
    args.filter(
      ({ value }, index) =>
        !(value === "-p" && /^no:\w+$/.test(args[index + 1]?.value ?? "")) &&
        !(args[index - 1]?.value === "-p" && /^no:\w+$/.test(value)),
    ),
  ) &&
  // 「--cov-report xml:場所」のような、別の引数での書き出し先。
  args.every(({ value }, index) => !(args[index - 1]?.value === "--cov-report" && value.includes(":")))
export const tsc: Check = either(
  version,
  (args) =>
    args.some(({ value }) => /^--noEmit$/i.test(value)) &&
    all(/^(--noEmit|-p|--project|--pretty|false|true|--skipLibCheck|--strict|[\w./\\-]+\.(json|ts|tsx))$/i)(args),
)
/** ESLintに組み込みの整形。名前やパスで外部のモジュールを読み込ませない。 */
const ESLINT_FORMATS =
  /^(stylish|json|json-with-metadata|html|compact|unix|tap|junit|checkstyle|visualstudio|jslint-xml)$/
const eslintArgs = except(
  /^(--config|--rulesdir|--resolve-plugins|--plugin|--parser|--output|--format|--cache-l|--ext-config|--stdin|--inspect-config|--flag|--init|--mcp|-(?!-|[hv]$))/,
)
export const eslint: Check = (args) =>
  eslintArgs(
    args.filter(
      ({ value }, index) =>
        !(/^(-f|--format)$/.test(value) && ESLINT_FORMATS.test(args[index + 1]?.value ?? "")) &&
        !(/^(-f|--format)$/.test(args[index - 1]?.value ?? "") && ESLINT_FORMATS.test(value)) &&
        !(value.startsWith("--format=") && ESLINT_FORMATS.test(value.slice("--format=".length))),
    ),
  )
// 整形は、内容の意味を変えない。
export const ruff = either(
  version,
  sub({
    // -o は値を続けた形（-o/tmp/x・-o=x）や束ねた形でも書き出す。
    check: except(/^(--config|-[a-zA-Z]*o|--output-file|--cache-dir|--watch|--unsafe|--add-noqa)/),
    format: except(/^--(config|cache-dir|stdin)/),
    version: none,
    rule: any,
    linter: none,
  }),
)
export const prettier: Check = either(
  version,
  (args) =>
    args.some(({ value }) => /^(--check|-c|--list-different|-l|--write|-w)$/.test(value)) &&
    except(/^(--config|--plugin|--ignore-path|--cache-l)/)(args),
)
export const npx: Check = ([first, ...rest]) => {
  if (first && /^(--yes|-y)$/.test(first.value)) {
    const [name, ...tail] = rest
    // 公式の名前だけ。取得するだけのものと静的検査。
    if (/^pyright(@[\w.-]+)?$/.test(name?.value ?? "")) return (TOOLS.get("pyright") as Check)(tail)
    if (/^defuddle(@[\w.-]+)?$/.test(name?.value ?? ""))
      return (
        tail[0]?.value === "parse" &&
        /^https:\/\/[\w.-]+(\/[\w./%~+-]*)?$/.test(tail[1]?.value ?? "") &&
        all(/^(--md|-m|--markdown|--json|-j|-p|--property|title|description|domain)$/)(tail.slice(2))
      )
    return false
  }
  const start = first && /^--(no-install|no)$/.test(first.value) ? rest : first ? [first, ...rest] : []
  const tool = TOOLS.get(start[0]?.value ?? "")
  if (tool && /^(pyright|biome|stylelint|markdownlint|knip|depcheck|cspell|oxlint)$/.test(start[0]?.value ?? ""))
    return tool(start.slice(1))
  return sub({
    tsc,
    eslint,
    prettier,
    vitest: (args) => args[0]?.value === "run" && except(/^(-c$|--config|--outputFile|--root|-r$|--dir)/)(args),
    playwright: either(
      version,
      (args) =>
        args[0]?.value === "test" && except(/^(-c$|--config|--output|-o$|--update|-u$|--ui|--headed|--debug)/)(args),
    ),
    "@playwright/cli": version,
  })(start)
}
export const python: Check = either(version, (args) => {
  let rest = [...args]
  while (
    /^-(B|u|I|s|E|P|Xutf8)$/.test(rest[0]?.value ?? "") ||
    (/^-X$/.test(rest[0]?.value ?? "") && /^(utf8|dev|importtime)$/.test(rest[1]?.value ?? ""))
  )
    rest = rest.slice(rest[0]?.value === "-X" ? 2 : 1)
  if (isVerifyPython(rest)) return true
  if (rest[0]?.value !== "-m") return false
  const tool = TOOLS.get(rest[1]?.value ?? "")
  if (
    tool &&
    /^(flake8|pylint|bandit|vulture|pyflakes|pycodestyle|pydocstyle|black|isort|pip_audit|mypy|pyright)$/.test(
      rest[1]?.value ?? "",
    )
  )
    return tool(rest.slice(2))
  // `-m` は作業場所の同名のモジュールを先に読むため、名前の分からないモジュールは
  // `--help` だけでも任意のコードを実行しうる。決まったモジュールだけを通す。
  return sub({
    pytest,
    ruff,
    py_compile: all(/^[^-]/),
    compileall: all(/^(-q|[^-].*)$/),
    unittest: all(/^(discover|-[vsqptkbf]|[\w./\\*-]+)$/),
    "json.tool": (tail) => tail.length <= 1 && all(/^[^-]/)(tail),
    pip: sub({
      list: pipRead,
      show: pipRead,
      freeze: pipRead,
      check: none,
      "--version": none,
      index: all(/^(versions|[\w.-]+)$/),
      debug: none,
      inspect: none,
    }),
    site: none,
    platform: none,
    sysconfig: none,
    tabnanny: all(/^[^-]/),
    dis: all(/^[^-]/),
    coverage: sub({ report: all(/^(-m|--skip-covered|--sort=\w+)$/) }),
  })(rest.slice(1))
})
/** `node --test` に渡すテストのファイル。オプションやURL（data: など）は含めない。 */
const TEST_FILE =
  /^(?!-)(?:[A-Za-z]:(?=[\\/]))?(?!.*:)(?:(.*[\\/])?tests?[\\/].*|(.*[\\/])?test[_-][\w.*-]+\.[cm]?[jt]s|.*\.(test|spec)\.\w+)$/
export const node: Check = either(
  version,
  (args) => args[0]?.value === "--check" && args.length === 2 && !isOption(args[1]?.value ?? "-"),
  (args) =>
    args[0]?.value === "--test" &&
    args.every(({ value }, index) =>
      args[index - 1]?.value === "--test-name-pattern"
        ? !isOption(value)
        : /^(--test|--test-reporter=(spec|dot|tap)|--test-name-pattern(=.*)?|--test-timeout=\d+|--test-concurrency=\d+)$/.test(
            value,
          ) || TEST_FILE.test(value),
    ),
)
export const cargo = either(
  version,
  sub({
    test: except(/^(--config|--target-dir|--manifest|-Z|--out-dir)/),
    build: except(/^(--config|--target-dir|--out-dir|-Z|--artifact)/),
    check: except(/^(--config|--target-dir|-Z)/),
    clippy: except(/^(--config|--target-dir|-Z|--fix)/),
    fmt: except(/^--(config|manifest)|^--$/),
    fetch: none,
    doc: all(/^--no-deps$/),
    search: any,
    audit: none,
    tree: except(/^--(config|manifest)/),
    metadata: except(/^--(config|manifest)/),
  }),
)
export const go = either(
  version,
  sub({
    version: none,
    // go のフラグは - と -- のどちらでもよい。-ldflags の -extld はリンカーとして実行される。
    // -gcflags・-asmflags（-cpuprofile=… などで書き出す）と -pkgdir（書き出す場所）も通さない。
    list: except(/^-{1,2}(exec|toolexec|overlay|mod|ldflags|gcflags|asmflags|pkgdir)/),
    test: except(
      /^-{1,2}(test\.)?(exec|toolexec|o$|o=|overlay|modfile|c$|c=|.*profile|trace|outputdir|ldflags|gccgoflags|gcflags|asmflags|pkgdir)/,
    ),
    build: (args) => except(/^-{1,2}(exec|toolexec|o$|o=|overlay|modfile|ldflags|gccgoflags|gcflags|asmflags|pkgdir)/)(args),
    vet: except(/^-{1,2}(vettool|toolexec|overlay|ldflags)/),
    env: all(/^[A-Z]+$/),
    fmt: all(/^[\w./]+$/),
    doc: any,
    mod: sub({ download: none, verify: none, graph: none, why: any }),
  }),
)
export const dotnet = either(
  version,
  sub({
    restore: all(/^(--nologo|-v|[mq]|minimal|quiet|[\w./\\-]+\.(sln|slnx|csproj))$/i),
    list: except(/^--(config|source)/),
    nuget: exact("list source"),
    "--info": none,
    "--list-sdks": none,
    "--list-runtimes": none,
    build: all(
      /^(-c|--configuration|Debug|Release|--nologo|--no-restore|-v|[mq]|minimal|quiet|[\w./\\-]+\.(sln|slnx|csproj))$/i,
    ),
    test: all(
      /^(-c|--configuration|Debug|Release|--nologo|--no-restore|--no-build|-v|[mq]|minimal|quiet|[\w./\\-]+\.(sln|slnx|csproj))$/i,
    ),
  }),
)
export const pip: Check = either(version, sub({ list: pipRead, show: pipRead, freeze: pipRead, check: none }))
export const uv: Check = either(
  version,
  exact("sync", "sync --frozen", "sync --locked", "lock --check", "cache dir", "cache size", "tool list", "pip check"),
  sub({
    tree: pipRead,
    version: none,
    pip: sub({ list: pipRead, show: pipRead, freeze: pipRead, check: none, tree: pipRead }),
    python: sub({ list: pipRead, find: pipRead }),
    tool: ([first, ...rest]) => first?.value === "run" && sub({ ruff })(rest),
    run: (list) => {
      let items = [...list]
      while (
        /^--(frozen|offline|no-sync|locked|no-cache|quiet)$/.test(items[0]?.value ?? "") ||
        (/^--(python|project)$/.test(items[0]?.value ?? "") && /^([\d.]+|[A-Za-z][\w-]*)$/.test(items[1]?.value ?? ""))
      )
        items = items.slice(/^--(python|project)$/.test(items[0]?.value ?? "") ? 2 : 1)
      const [tool, ...rest] = items
      return sub({
        pytest,
        ruff,
        mypy: except(/^(--config|--python-exec|--install-types)/),
        pyright: TOOLS.get("pyright") as Check,
        python,
      })([tool as Token, ...rest].filter(Boolean))
    },
  }),
)
export const uvx: Check = sub({
  ruff,
  "py-spy": either(version, (args) => args[0]?.value === "dump" && all(/^(dump|--pid|\d+|--locals)$/)(args)),
})
