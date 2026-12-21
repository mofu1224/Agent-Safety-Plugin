/**
 * 登録済みの安全な外部コマンド（OS・ネットワーク・開発ツール・CLI）。
 * 読み取り、版や使い方の表示、定型の検証だけを並べる。迷うものは載せず、モデルの審査に任せる。
 */
import { all, any, either, exact, except, none, options, sub, texts, version, words, type Check } from "./checks.ts"
import { curl, localHost, webRequest } from "./network.ts"
import type { Token } from "./parse.ts"
import { gradle } from "./scripts.ts"

/** 決まった語で始まり、残りは記号を含まない引数。 */
const starts =
  (...lines: string[]): Check =>
  (args) => {
    const joined = texts(args)
    return lines.some((line) => {
      const head = line.split(" ")
      return (
        head.every((word, index) => joined[index] === word) &&
        joined.slice(head.length).every((value) => /^[\w.:/\\=,@%+~ -]*$/.test(value))
      )
    })
  }

/**
 * 接続先・認証情報・設定ファイルを差し替えるオプション（kubectl・helm）。
 * 固定の接続先への読み取りでも、別の相手に認証情報を送ったり、書き出したりできる。
 */
const noKubeOverride = except(
  /^(-s|--server|--kubeconfig|--token|--kube-|--context|--cluster|--user|--username|--password|--as(=|$|-)|--certificate-authority|--client-|--insecure-skip-tls-verify|--tls-server-name|--profile|--cache-dir|--registry-config|--repository-config|--repository-cache|--burst-limit|--qps|--plugins?)/i,
)

/** 使い方の表示。 */
const help: Check = (args) =>
  args.length >= 1 &&
  args.length <= 4 &&
  /^(--help|-h|help)$/.test(args.at(-1)?.value ?? "") &&
  args
    .slice(0, -1)
    .every(
      ({ value }) =>
        /^[a-z][\w-]*$/.test(value) &&
        !/^(run|exec|x|dlx|tool|start|do|env|with|activate|ssh|init|create|shell|alias|extension|eval|call)$/.test(
          value,
        ),
    )

/**
 * 端末のシェルへ渡す語。adb は引数を空白でつないで端末のシェルに渡すので、引用の中の空白でも区切る。
 * 書き換える操作（dumpsys battery set・logcat -c など）は通さない。
 */
const deviceWords = (args: readonly Token[]) =>
  texts(args)
    .join(" ")
    .split(/\s+/)
    .filter((word) => word !== "")
const dumpsys: Check = (args) => {
  const words = deviceWords(args)
  return (
    args.every(({ value }) => /^[\w.:/\\=,@%+~ -]*$/.test(value)) &&
    words.filter((word) => !word.startsWith("-")).length <= 2 &&
    words.every(
      (word) =>
        /^-(a|l|c|h|-checkin|-proto)$/.test(word) ||
        (!word.startsWith("-") &&
          !/^(set|reset|unplug|enable|disable|put|clear|delete|remove|kill|stop|start|step|unforce|force|whitelist)(-[\w-]*)?$/i.test(
            word,
          )),
    )
  )
}
const logcat: Check = (args) =>
  args.every(({ value }) => /^[\w.:/\\=,@%+~ -]*$/.test(value)) &&
  deviceWords(args).every((word) => !/^(-[a-zA-Z]*[cfGPrnL]|--(clear|file|buffer-size|prune|rotate|wrap))/.test(word))

const adb: Check = (args) => {
  const rest = args[0]?.value === "-s" ? args.slice(2) : args
  return either(
    version,
    exact(
      "devices",
      "devices -l",
      "emu avd name",
      "version",
      "get-state",
      "get-serialno",
      "shell wm size",
      "shell wm density",
      "shell uptime",
      "shell df",
      "shell id",
    ),
    starts("shell getprop", "shell pm list", "shell pm path", "shell ls", "shell ps"),
    (tail) => tail[0]?.value === "shell" && tail[1]?.value === "dumpsys" && dumpsys(tail.slice(2)),
    (tail) => tail[0]?.value === "logcat" && tail[1]?.value === "-d" && logcat(tail.slice(2)),
  )(rest)
}

const sqlite: Check = (args) => {
  const values = texts(args)
  const sql = values.at(-1) ?? ""
  // 形は「-readonly 出力形式… DB SQL」だけ。-init（起動時に読むファイル、.shell を実行できる）や -A などを通さない。
  const database = values.at(-2) ?? ""
  return (
    values.length >= 3 &&
    values[0] === "-readonly" &&
    values.slice(1, -2).every((value) => /^-(header|noheader|csv|json|column|line|box|table)$/.test(value)) &&
    database !== "" &&
    !database.startsWith("-") &&
    /^\s*(select|pragma table_info|explain)\b/i.test(sql) &&
    !/;\s*\S|load_extension|writefile|readfile|edit\s*\(|fts3_tokenizer|\n\s*\./i.test(sql)
  )
}

/**
 * ImageMagick に渡す、ただのファイル名。「|コマンド」は実行され、「形式:名前」は読み方を変える
 * （ephemeral: は読んだ後に消す）。「@一覧」は別のファイルから名前を読む。ドライブ（C:\）は除く。
 */
const imageFiles: Check = (args) =>
  args.every(({ value }) => !value.includes("|") && !value.startsWith("@") && !/^(?![A-Za-z]:[\\/])[\w-]+:/.test(value))

/** argparse・optparse は長いオプションの一意な省略形（--python-e・--outp）も受け付けるので、両方向の前方一致で見る。 */
const exceptLong =
  (names: readonly string[], pattern: RegExp): Check =>
  (args) =>
    except(pattern)(args) &&
    args.every(({ value }) => {
      const name = /^--([\w-]+)/.exec(value)?.[1]
      return !name || !names.some((full) => full.startsWith(name) || name.startsWith(full))
    })

/** 版の表示だけを許可する道具。 */
const VERSION_ONLY =
  "bun deno rustc rustup java javac kotlin kotlinc ruby perl php lua luajit swift swiftc zig gcc g++ clang clang++ cmake ninja make gradle mvn ant ghc dart flutter pwsh powershell conda mamba poetry pipx hatch tox nox pre-commit hf ollama blender exiftool ffmpeg ffplay magick openssl ssh tar gzip 7z zstd psql mysql redis-server mongod kubectl helm terraform tofu aws az gcloud code cursor vim nvim nano tmux screen zsh bash fish claude codex agy yarn corepack volta fnm mise asdf pyenv rbenv nvcc cl msbuild devenv unity godot obs audacity vlc mpv yt-dlp aria2c wget rclone rsync syncthing gitleaks trivy syft grype cosign act hadolint shellcheck shfmt stylua taplo typos just task biome dprint oxlint swc esbuild vite webpack rollup parcel turbo nx lerna wrangler vercel netlify firebase supabase heroku fly flyctl railway tailwindcss sass lessc postcss pandoc typst latexmk xelatex pdflatex qpdf pdftotext gs inkscape gimp convert"
const HELP_ONLY =
  "gh codex claude agy opencode docker cargo uv winget brew ollama tailscale ffmpeg ffprobe rg jq ruff pytest tsc eslint prettier hf dotnet go npm pnpm poetry pipx conda kubectl helm terraform gitleaks yt-dlp pandoc code just biome mypy pyright black isort node python python3 pwsh sqlite3"

const rows: readonly (readonly [string, Check])[] = [
  // Windows
  ["chcp", words("65001|932|437")],
  [
    "cls clear driverquery getmac quser ver vol hostnamectl timedatectl w who groups nproc lscpu lsmod vm_stat sw_vers locale free",
    none,
  ],
  ["sw_vers", words("-?-(?:productName|productVersion|buildVersion)")],
  ["free", words("-[hmgb]+")],
  ["lsblk lspci lsusb", words("-[a-zA-Z]+")],
  ["query", exact("user", "session")],
  ["arp", words("-a|-n")],
  ["route", exact("print", "-n")],
  ["powercfg", words("/l|/list|-list|/getactivescheme|/a|/availablesleepstates|/q|/query")],
  ["wevtutil", starts("el", "gl", "gli")],
  [
    "netsh",
    (args) =>
      /^(interface|int|advfirewall|http|winhttp)$/i.test(args[0]?.value ?? "") &&
      args.some(({ value }) => /^show$/i.test(value)) &&
      all(/^(?!(set|add|delete|reset|import|export|dump|exec)$)[\w=.:-]+$/i)(args),
  ],
  [
    "winget",
    either(
      exact("upgrade", "source list"),
      sub({ list: any, search: any, show: any, "--version": none, "--info": none }),
    ),
  ],
  ["scoop choco", sub({ list: any, search: any, info: any, status: none, "--version": none })],
  ["ping tracert traceroute nslookup dig host test-connection test-netconnection tnc resolve-dnsname", localHost],
  [
    "tailscale",
    either(
      exact("version", "netcheck", "serve status", "serve status --json", "funnel status", "dns status"),
      sub({
        status: words("[\\w.-]+"),
        ip: words("-[146]|[\\w.-]+"),
        ping: words("-{1,2}[ct]\\w*|\\d+s?|--timeout|[\\w.-]+"),
      }),
    ),
  ],
  ["adb", adb],
  // macOS・Linux
  ["system_profiler", words("SP\\w+|-json|-xml|-detailLevel|mini|basic|full")],
  ["sysctl", words("-[an]|[a-z][\\w.]*")],
  ["diskutil", sub({ list: any, info: any, apfs: sub({ list: any }) })],
  // -g の後に設定（-a sleep 0 など）を続けさせない。
  ["pmset", (args) => args[0]?.value === "-g" && args.length <= 2 && /^([a-z]+)?$/.test(args[1]?.value ?? "")],
  ["launchctl", sub({ list: any })],
  ["mdfind mdls otool nm lipo strings", except(/^-(thin|extract|create|remove|replace|output|o$)|[*?[]/)],
  ["xcode-select", exact("-p", "--print-path", "--version")],
  ["xcodebuild", exact("-version", "-list", "-showsdks")],
  ["xcrun", either(version, starts("--find", "--show-sdk-path", "simctl list"))],
  [
    "codesign",
    (args) =>
      /^(-dv+|-d|--display|--verify|-v+)$/.test(args[0]?.value ?? "") &&
      // 短いオプションは束ねられる（-fs）。
      except(/^(-[a-zA-Z]*[sf][a-zA-Z]*$|--sign|--force|--remove)/)(args.slice(1)),
  ],
  [
    "spctl",
    (args) =>
      /^(--assess|-a|--status)$/.test(args[0]?.value ?? "") &&
      except(/^--?(disable|enable|add|remove|master|global|reset|label)/)(args),
  ],
  ["plutil", (args) => /^(-p|-lint)$/.test(args[0]?.value ?? "") && except(/^-(convert|insert|replace|remove|extract|o$|e$|r$)/)(args)],
  ["scutil", exact("--get ComputerName", "--get HostName", "--get LocalHostName", "--dns", "--proxy", "--nwi")],
  ["networksetup", (args) => /^-(list|get)\w+$/.test(args[0]?.value ?? "") && all(/^[\w -]+$/)(args)],
  ["ifconfig", words("-a|[a-z]+\\d+")],
  ["csrutil fdesetup", exact("status")],
  ["softwareupdate", exact("--list", "-l", "--history")],
  ["crontab", exact("-l")],
  ["top", (args) => /^(-l\s?1|-bn1|-b -n 1|-l 1 -n \d+)$/.test(texts(args).join(" "))],
  ["journalctl", except(/^--(rotate|vacuum|flush|sync|relinquish|update-catalog|setup-keys|cursor-file)/)],
  [
    "systemctl",
    (args) =>
      /^(status|list-\w[\w-]*|is-\w+|show|cat)$/.test(texts(args).filter((value) => !value.startsWith("-"))[0] ?? "") &&
      all(/^(-l|--no-pager|--all|--user|--full|-n|--(type|state|property|lines|output)=[\w,.-]+|[\w][\w.@:*-]*)$/)(
        args,
      ),
  ],
  ["apt apt-cache", sub({ list: any, show: any, search: any, policy: any, depends: any, rdepends: any })],
  ["dpkg", (args) => /^-[lLsS]$/.test(args[0]?.value ?? "")],
  ["pacman", (args) => /^-(Q\w*|Ss|Si)$/.test(args[0]?.value ?? "")],
  ["snap flatpak", sub({ list: any, info: any, "--version": none })],
  [
    "ip",
    (args) =>
      /^(-br |-4 |-6 |-c )*(a|addr|address|l|link|r|route|neigh)( show( [\w.]+)?)?$/.test(texts(args).join(" ")),
  ],
  [
    "seq expr cal rev tac paste comm fold fmt expand unexpand cksum sha1sum sha224sum sha384sum sha512sum b2sum zcat hexdump column join",
    except(/^--?(o$|output)|[*?[]/),
  ],
  // 2つ目のファイル名は出力先（上書きする）。値を取るオプションの直後の語だけを、値として数えない。
  [
    "xxd",
    (args) => {
      if (!options("bceglpsu")(args)) return false
      let files = 0
      for (let index = 0; index < args.length; index++) {
        const value = args[index]?.value ?? ""
        if (/^-[sclg]$/.test(value)) index++
        else if (!value.startsWith("-")) files++
      }
      return files <= 1
    },
  ],
  [
    "tar",
    // 「ホスト:ファイル」は、接続先のアーカイブとして rsh・ssh を起動する。
    (args) =>
      /^-?t[zjJv]*f$/.test(args[0]?.value ?? "") &&
      args.slice(1).every(({ value }) => !value.startsWith("-") && !/^(?![A-Za-z]:[\\/])[^\\/]*:/.test(value)),
  ],
  [
    "unzip",
    (args) => /^-(l|v|t|Z1?)$/.test(args[0]?.value ?? "") && args.slice(1).every(({ value }) => !value.startsWith("-")),
  ],
  ["zipinfo", except(/^--?o/)],
  ["7z 7za", (args) => /^[lt]$/.test(args[0]?.value ?? "") && except(/^-(o|w|p)/)(args)],
  ["gzip", starts("-l", "-t")],
  // 取得
  ["curl", curl],
  ["invoke-webrequest invoke-restmethod iwr irm", webRequest],
  // 開発の道具
  [
    "docker podman",
    either(
      version,
      exact(
        "context ls",
        "volume ls",
        "network ls",
        "container ls",
        "container ls -a",
        "image ls",
        "system df",
        "compose ps",
        "compose ls",
        "compose version",
        "buildx ls",
        "stats --no-stream",
      ),
      sub({ ps: any, images: any, version: none, info: none, logs: any, top: any, history: any, port: any }),
    ),
  ],
  [
    "kubectl",
    (args) =>
      noKubeOverride(args) &&
      either(
        exact("version --client", "config current-context", "cluster-info"),
        sub({
          get: except(/^(-o|--output|--template|--raw)|secret/i),
          describe: except(/secret/i),
          logs: any,
          "api-resources": any,
          explain: any,
          top: any,
        }),
      )(args),
  ],
  [
    "helm",
    (args) =>
      noKubeOverride(args) && sub({ list: any, status: any, history: any, search: any, version: any, lint: any })(args),
  ],
  [
    "terraform tofu",
    sub({
      version: none,
      validate: all(/^(-json|-no-color)$/),
      fmt: (args) =>
        args.some(({ value }) => value === "-check") && all(/^(-check|-diff|-recursive|-no-color|[\w./\\-]+)$/)(args),
      providers: none,
    }),
  ],
  [
    "gitleaks",
    sub({
      version: none,
      // 短いオプションは束ねたり値を続けたりできる（-rreport.json・-vr x）。
      // --log-opts は git log へそのまま渡る（--output=ファイル で書き出せる）。
      detect: except(/^(-[a-zA-Z]*r|--report|-b$|--baseline|-f$|--log-opts)/),
      git: except(/^(-[a-zA-Z]*r|--report|-b$|--baseline|-f$|--log-opts)/),
      dir: except(/^(-[a-zA-Z]*r|--report|-b$|--baseline|-f$|--log-opts)/),
    }),
  ],
  // -f lavfi の入力は、フィルター（ametadata=…:file=）でファイルへ書き出せる。
  ["ffprobe", except(/^-(o$|f$|report|print_filename|dump)|^(?!https?:|[A-Za-z]:)\w+:/i)],
  [
    "ffmpeg",
    words(
      "-hide_banner|-encoders|-decoders|-codecs|-formats|-filters|-hwaccels|-devices|-protocols|-pix_fmts|-sample_fmts|-layouts|-buildconf|-version",
    ),
  ],
  // +write も書き出す。.msl は ImageMagick のスクリプトとして読まれ、ファイルを書ける。
  [
    "magick",
    (args) => args[0]?.value === "identify" && imageFiles(args) && except(/^[-+](write|set|define)|\.msl$/i)(args),
  ],
  ["identify", (args) => imageFiles(args) && except(/^(--?|\+)(write|log|output|set|define)|\.msl$/i)(args)],
  ["mediainfo", except(/^--?(write|log|output)/i)],
  ["sqlite3", sqlite],
  [
    "make",
    (args) =>
      args.some(({ value }) => !value.startsWith("-")) &&
      words("test|tests|check|lint|typecheck|build|-s|-q|--silent")(args),
  ],
  ["gradle", gradle],
  [
    "mvn",
    either(version, words("test|verify|compile|package|validate|dependency:tree|-q|-B|-o|--batch-mode|--offline")),
  ],
  [
    "yarn bun",
    sub({
      test: none,
      run: words("test|lint|build|check|typecheck"),
      list: any,
      why: any,
      outdated: none,
      pm: exact("ls"),
    }),
  ],
  [
    "deno",
    sub({
      lint: all(/^[\w./\\-]*$/),
      check: all(/^[\w./\\-]+$/),
      fmt: (args) => args[0]?.value === "--check" && all(/^(--check|[\w./\\-]+)$/)(args),
      info: none,
    }),
  ],
  [
    "pyright",
    (args) =>
      except(/^(-w$|--watch|--createstub|--venv|--writebaseline)/)(args) &&
      args.every(
        ({ value }, index) =>
          !/^--pythonpath/.test(value) ||
          (value === "--pythonpath" &&
            /^(\.[\\/])?[\w.]*venv[\\/](Scripts|bin)[\\/]python3?(\.exe)?$/.test(args[index + 1]?.value ?? "")),
      ),
  ],
  [
    "mypy flake8 pylint bandit vulture pyflakes pycodestyle pydocstyle",
    exceptLong(
      [
        "config",
        "append-config",
        "python-executable",
        "install-types",
        "cache-dir",
        "output",
        "tee",
        "rcfile",
        "load-plugins",
        "init-hook",
        "pythonpath",
        "project",
        "junit-xml",
        "html-report",
        "xml-report",
        "txt-report",
        "linecount-report",
        "linecoverage-report",
        "lineprecision-report",
        "cobertura-xml-report",
        "any-exprs-report",
      ],
      // -o は値を続けた形（-oout.txt）や束ねた形でも書き出す。
      /^(--config|--python-exec|--install-types|--cache-dir|--[\w-]+-report|-[a-zA-Z]*o|--output|--rcfile|--load-plugins|--init-hook|--pythonpath|-p$|--project|--exit-zero-o)/,
    ),
  ],
  ["black isort", except(/^(--config|--settings|--stdin|-c$|--code|--src)/)],
  [
    "pip-audit pip_audit",
    // -r は要件のファイルから仮の環境へ導入する（setup.py を実行しうる）。
    exceptLong(["fix", "output", "require"], /^(--fix|-[a-zA-Z]*[or]|--output|--cache-dir=[A-Za-z]:|--require)/),
  ],
  [
    "shellcheck hadolint markdownlint stylelint cspell knip depcheck actionlint yamllint typos oxlint",
    // actionlint の -shellcheck=・-pyflakes= は、起動するプログラムを指定する。
    except(/^(--fix|--write|-w$|--config|-c$|--custom|--plugin|-[a-zA-Z]*o|--output|--rcfile|--external|-{1,2}(shellcheck|pyflakes))/),
  ],
  [
    "biome",
    sub({
      check: except(/^--(write|apply|fix|unsafe|config)/),
      lint: except(/^--(write|apply|fix|unsafe|config)/),
      ci: except(/^--config/),
    }),
  ],
  ["poetry", sub({ show: any, check: none, env: exact("info", "list"), version: none })],
  [
    "pipx rustup nvm fnm volta mise pyenv conda",
    either(
      exact(
        "list",
        "ls",
        "show",
        "toolchain list",
        "target list",
        "component list",
        "current",
        "versions",
        "version",
        "info",
        "env list",
      ),
    ),
  ],
  [
    "hf",
    either(
      exact("env", "version", "cache ls", "cache scan", "auth whoami"),
      sub({
        models: (args) => args[0]?.value === "list" || args[0]?.value === "info",
        datasets: (args) => args[0]?.value === "list" || args[0]?.value === "info",
      }),
    ),
  ],
  ["opencode", exact("debug skill", "debug skill --pure", "debug paths", "debug agent")],
  ["claude codex", exact("auth status", "auth status --text")],
  ["code", exact("--list-extensions", "--list-extensions --show-versions", "--status")],
  [
    "codex",
    exact(
      "mcp list",
      "mcp list --json",
      "plugin list",
      "doctor --summary --ascii --no-color",
      "login status",
      "features list",
      "exec --help",
      "app-server daemon version",
    ),
  ],
  ["claude", exact("mcp list", "plugin list", "plugin marketplace list")],
  ["agy", exact("mcp list", "plugin list", "models", "version")],
  [
    "obsidian",
    (args) => {
      const rest = /^vault=/.test(args[0]?.value ?? "") ? args.slice(1) : args
      return (
        /^(help|vaults|vault|version|read|search|search:context|files|folders|file|folder|tags|tag|links|backlinks|outline|properties|property:read|tasks|recents|aliases|orphans|deadends|unresolved|wordcount|bases|templates|plugins|themes|snippets|hotkeys|commands)$/.test(
          rest[0]?.value ?? "",
        ) && all(/^[^&|<>^%!"`]*$/)(rest)
      )
    },
  ],
  ["ollama", sub({ list: none, ls: none, ps: none, show: any, "--version": none })],
  ["yt-dlp", exact("--version", "--list-extractors")],
  ["syncthing", exact("--version", "version")],
]

const merged = new Map<string, Check>()
const add = (names: string, check: Check) => {
  for (const name of names.split(" ")) {
    const known = merged.get(name)
    merged.set(name, known ? either(known, check) : check)
  }
}
for (const [names, check] of rows) add(names, check)
add(VERSION_ONLY, version)
add(HELP_ONLY, help)
export const TOOLS: ReadonlyMap<string, Check> = merged
