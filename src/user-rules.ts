/**
 * 利用者が各CLIの設定に書いた「確認（ask）」の規則を読む。
 *
 * 各CLIの既定値で確認になる操作はこのプラグインの審査で決めるが、利用者が自分で書いた ask の規則は残し、
 * 人に尋ねる。どれも公開の形式の一部しか読まないので、
 * 読めない設定ファイルがあれば「利用者の規則あり」とみなし、人に尋ねる側に倒す。
 */
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, parse as parsePath, resolve } from "node:path"
import { isRecord } from "./json.ts"

type Env = Readonly<Record<string, string | undefined>>

// ---- 共通 ----

/** コメントと末尾のコンマを許すJSON（JSONC）を読む。 */
export function parseJsonc(text: string): unknown {
  const source = text.replace(/^\uFEFF/, "")
  let out = ""
  let i = 0
  /** 空白とコメントを飛ばした次の位置。 */
  const skip = (from: number) => {
    let at = from
    for (;;) {
      while (at < source.length && /\s/.test(source[at] ?? "")) at++
      if (source.startsWith("//", at)) {
        const end = source.indexOf("\n", at)
        at = end < 0 ? source.length : end
      } else if (source.startsWith("/*", at)) {
        const end = source.indexOf("*/", at + 2)
        at = end < 0 ? source.length : end + 2
      } else return at
    }
  }
  while (i < source.length) {
    const c = source[i] ?? ""
    if (c === '"') {
      const start = i++
      while (i < source.length && source[i] !== '"') i += source[i] === "\\" ? 2 : 1
      out += source.slice(start, ++i)
    } else if (source.startsWith("//", i) || source.startsWith("/*", i)) {
      i = skip(i)
      out += " "
    } else if (c === "," && /[\]}]/.test(source[skip(i + 1)] ?? "")) {
      i++
    } else {
      out += c
      i++
    }
  }
  return JSON.parse(out)
}

/** 読めなかった（壊れている）ことを表す。無いファイルは空として扱う。 */
const UNREADABLE = Symbol("unreadable")

async function readText(path: string): Promise<string | undefined | typeof UNREADABLE> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return code === "ENOENT" || code === "ENOTDIR" ? undefined : UNREADABLE
  }
}

async function readJsonc(path: string): Promise<unknown> {
  const text = await readText(path)
  if (text === undefined || text === UNREADABLE) return text
  // 空（コメントだけも含む）のファイルは、規則が無いのと同じ。
  if (text.replace(/^\uFEFF/, "").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "").trim() === "") return undefined
  try {
    return parseJsonc(text)
  } catch {
    return UNREADABLE
  }
}

/** 根から dir までのフォルダ（根が先）。 */
function ancestors(dir: string): string[] {
  if (dir === "" || !isAbsolute(dir)) return []
  const list: string[] = []
  for (let at = resolve(dir); ; at = dirname(at)) {
    list.unshift(at)
    if (dirname(at) === at) return list
  }
}

const home = (env: Env) => env.HOME || env.USERPROFILE || homedir()

/** `*`（何文字でも）と `?`（1文字）の全体一致。 */
function wildcard(pattern: string, flags: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[\\s\\S]*").replaceAll("?", "[\\s\\S]")
  return new RegExp(`^${source}$`, flags)
}

// ---- OpenCode ----

export interface OpenCodeRule {
  readonly action: string
  readonly resource: string
  readonly effect: string
}

/** 管理者が配る設定の場所。 */
const OPENCODE_MANAGED: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  win32: "C:\\ProgramData\\opencode",
  darwin: "/Library/Application Support/opencode",
}

/** 以前の形の操作名。 */
const V1_ACTIONS: Readonly<Record<string, string>> = { bash: "shell", task: "subagent" }

/**
 * 登録のスクリプトが足した備え（操作全体の ask）の位置。無ければ -1。スクリプトは「すべての操作」の規則の
 * 直後に足すので、その後ろの最初のものを選び、前や後ろにある利用者の同じ規則と取り違えない。
 */
export function fallbackIndex(rules: readonly unknown[], action: string): number {
  const same = (rule: unknown) =>
    isRecord(rule) && rule.action === action && rule.resource === "*" && rule.effect === "ask"
  const start = rules.findLastIndex((rule) => isRecord(rule) && rule.action === "*" && rule.resource === "*") + 1
  const after = rules.slice(start).findIndex(same)
  return after >= 0 ? start + after : rules.findIndex(same)
}

/** 1つの設定から、全体の規則と、指定したエージェントの規則を取り出す。 */
export function openCodeRules(config: unknown, agent: string | undefined): { global: OpenCodeRule[]; agent: OpenCodeRule[] } {
  if (!isRecord(config)) return { global: [], agent: [] }
  const agents = isRecord(config.agents) ? config.agents : isRecord(config.agent) ? config.agent : {}
  const own = agent !== undefined && isRecord(agents[agent]) ? agents[agent] : {}
  const global = rulesOf(config)
  // 同じファイルで登録時に足した備えだけを除く。後から加えた同名の規則は残す。
  if (Array.isArray(config.plugins)) for (const plugin of config.plugins) {
    if (!isRecord(plugin) || !isRecord(plugin.options) || !Array.isArray(plugin.options.managedFallback) ||
        !/agent-safety-plugin/i.test(String(plugin.package))) continue
    for (const action of new Set(plugin.options.managedFallback)) {
      const index = fallbackIndex(global, String(action))
      if (index >= 0) global.splice(index, 1)
    }
  }
  return { global, agent: rulesOf(own) }
}

function rulesOf(scope: Record<string, unknown>): OpenCodeRule[] {
  if (Array.isArray(scope.permissions))
    return scope.permissions.flatMap((rule) =>
      isRecord(rule) && typeof rule.action === "string" && typeof rule.resource === "string" && typeof rule.effect === "string"
        ? [{ action: rule.action, resource: rule.resource, effect: rule.effect }]
        : [],
    )
  // すべての操作に付ける、省いた書き方（"permission": "ask"）。
  if (typeof scope.permission === "string") return [{ action: "*", resource: "*", effect: scope.permission }]
  if (!isRecord(scope.permission)) return []
  return Object.entries(scope.permission).flatMap(([name, value]) => {
    const action = V1_ACTIONS[name] ?? name
    if (typeof value === "string") return [{ action, resource: "*", effect: value }]
    if (!isRecord(value)) return []
    return Object.entries(value).flatMap(([resource, effect]) => (typeof effect === "string" ? [{ action, resource, effect }] : []))
  })
}

/**
 * OpenCodeの設定ファイルから、利用者の規則を読む（優先度の低いものが先）。読めないファイルがあれば undefined。
 * Markdown で定義したエージェントの規則は読まない。
 */
export async function loadOpenCodeRules(directory: string, agent: string | undefined, env: Env = process.env): Promise<OpenCodeRule[] | undefined> {
  // 順番は、隔離したOpenCode 2.6.4で確かめたもの。OPENCODE_CONFIG_DIR は、全体の設定の場所を置き換える。
  const global = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home(env), ".config"), "opencode")
  const dirs = ancestors(directory)
  const files = [
    ...["opencode.json", "opencode.jsonc"].map((name) => join(global, name)),
    ...(env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : []),
    ...dirs.flatMap((dir) => ["opencode.json", "opencode.jsonc"].map((name) => join(dir, name))),
    ...dirs.flatMap((dir) => ["opencode.json", "opencode.jsonc"].map((name) => join(dir, ".opencode", name))),
    ...["opencode.json", "opencode.jsonc"].map((name) => join(OPENCODE_MANAGED[process.platform] ?? "/etc/opencode", name)),
  ]
  const configs: unknown[] = []
  for (const file of [...new Set(files)]) {
    const config = await readJsonc(file)
    if (config === UNREADABLE) return undefined
    if (config !== undefined) configs.push(config)
  }
  if (env.OPENCODE_CONFIG_CONTENT) {
    try {
      configs.push(parseJsonc(env.OPENCODE_CONFIG_CONTENT))
    } catch {
      return undefined
    }
  }
  // エージェントの規則は、全体の規則の後に並ぶ。
  const parts = configs.map((config) => openCodeRules(config, agent))
  return [...parts.flatMap((part) => part.global), ...parts.flatMap((part) => part.agent)]
}

/** パスとして読む操作。`~` と `$HOME` を展開し、区切りを `/` にそろえる。 */
const PATH_ACTIONS = new Set(["read", "edit", "external_directory"])

function openCodeResourceMatches(rule: OpenCodeRule, action: string, resource: string, env: Env, platform: NodeJS.Platform): boolean {
  const flags = platform === "win32" ? "i" : ""
  let pattern = rule.resource
  let value = resource
  if (PATH_ACTIONS.has(action)) {
    const prefix = /^(~|\$HOME)(?=\/|\\|$)/.exec(pattern)
    if (prefix) pattern = home(env) + pattern.slice(prefix[0].length)
    pattern = pattern.replaceAll("\\", "/")
    value = value.replaceAll("\\", "/")
  }
  if (wildcard(pattern, flags).test(value)) return true
  // 「git status *」は、引数の無い「git status」にも当たる。
  return action === "shell" && pattern.endsWith(" *") && wildcard(pattern.slice(0, -2), flags).test(value)
}

/**
 * 利用者の規則で ask になる操作か。どれかの対象で、最後に当たる利用者の規則が ask ならそうとみなす。
 * `ignore` に当たる規則（このプラグインが書いた備えの ask）は数えない。
 */
export function openCodeAsks(
  rules: readonly OpenCodeRule[],
  action: string,
  resources: readonly string[],
  ignore: (rule: OpenCodeRule) => boolean = () => false,
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const own = rules.filter((rule) => !ignore(rule))
  return (resources.length === 0 ? ["*"] : resources).some((resource) => {
    const last = own.findLast(
      (rule) => wildcard(rule.action, "i").test(action) && openCodeResourceMatches(rule, action, resource, env, platform),
    )
    return last?.effect === "ask"
  })
}

// ---- Claude Code ----

/** 管理者が配る設定の場所。 */
const MANAGED: Readonly<Partial<Record<NodeJS.Platform, readonly string[]>>> = {
  win32: ["C:\\Program Files\\ClaudeCode\\managed-settings.json", "C:\\ProgramData\\ClaudeCode\\managed-settings.json"],
  darwin: ["/Library/Application Support/ClaudeCode/managed-settings.json"],
  linux: ["/etc/claude-code/managed-settings.json"],
}

/** 管理者の設定と、分けて置いた設定（managed-settings.d の *.json）。 */
async function managedFiles(platform: NodeJS.Platform): Promise<string[]> {
  const files: string[] = []
  for (const path of MANAGED[platform] ?? []) {
    const folder = path.replace(/\.json$/, ".d")
    const names = await readdir(folder).catch(() => [])
    files.push(path, ...names.filter((name) => name.endsWith(".json")).sort().map((name) => join(folder, name)))
  }
  return files
}

export interface ClaudeRule {
  readonly rule: string
  /** `/path` の基準（設定のある場所）。 */
  readonly root: string
}

/** Claude Codeの設定から、`permissions.ask` の規則を読む。読めない設定があれば undefined。 */
export async function loadClaudeAskRules(cwd: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): Promise<ClaudeRule[] | undefined> {
  const user = env.CLAUDE_CONFIG_DIR || join(home(env), ".claude")
  const files: { path: string; root: string }[] = [
    ...(await managedFiles(platform)).map((path) => ({ path, root: cwd })),
    { path: join(user, "settings.json"), root: home(env) },
    ...ancestors(cwd).flatMap((dir) =>
      ["settings.json", "settings.local.json"].map((name) => ({ path: join(dir, ".claude", name), root: dir })),
    ),
  ]
  const rules: ClaudeRule[] = []
  const seen = new Set<string>()
  for (const { path, root } of files) {
    const key = platform === "win32" ? resolve(path).toLowerCase() : resolve(path)
    if (seen.has(key)) continue
    seen.add(key)
    const settings = await readJsonc(path)
    if (settings === UNREADABLE) return undefined
    const ask = isRecord(settings) && isRecord(settings.permissions) ? settings.permissions.ask : undefined
    if (Array.isArray(ask)) for (const rule of ask) if (typeof rule === "string") rules.push({ rule, root })
  }
  return rules
}

const CLAUDE_EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"])
const CLAUDE_READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS"])

/** gitignore 風のパスの型（`**` は区切りをまたぐ、`*` はまたがない）。 */
function pathGlob(pattern: string, flags: string): RegExp {
  let source = ""
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? ""
    if (c === "*" && pattern[i + 1] === "*") {
      source += "[\\s\\S]*"
      i++
      if (pattern[i + 1] === "/") i++
    } else if (c === "*") source += "[^/]*"
    else if (c === "?") source += "[^/]"
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${source}(/[\\s\\S]*)?$`, flags)
}

/**
 * Claude Codeの1つの規則（`Tool` か `Tool(指定)`）が、この呼び出しに当たるか。
 * 読み方の分からない指定は、当たるとみなす（人に尋ねる側に倒す）。
 */
export function matchesClaudeRule(
  { rule, root }: ClaudeRule,
  call: { tool: string; input: unknown; cwd: string; commands: readonly string[] },
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const parsed = /^\s*([^()\s]+)\s*(?:\(([\s\S]*)\))?\s*$/.exec(rule)
  if (!parsed) return false
  const name = parsed[1] ?? ""
  const spec = parsed[2]?.trim()
  const { tool } = call
  const named =
    name === tool ||
    (name.startsWith("mcp__") && (tool.startsWith(`${name}__`) || (name.includes("*") && wildcard(name, "").test(tool)))) ||
    (name === "Edit" && CLAUDE_EDIT_TOOLS.has(tool)) ||
    (name === "Read" && CLAUDE_READ_TOOLS.has(tool))
  if (!named) return false
  if (spec === undefined || spec === "" || spec === "*") return true
  const args = isRecord(call.input) ? call.input : {}

  if (tool === "Bash" || tool === "PowerShell" || tool === "Monitor") {
    if (spec.endsWith(":*")) {
      const prefix = spec.slice(0, -2)
      return call.commands.some((command) => command.trim().startsWith(prefix))
    }
    const pattern = wildcard(spec, "")
    const bare = spec.endsWith(" *") ? wildcard(spec.slice(0, -2), "") : undefined
    return call.commands.some((command) => pattern.test(command.trim()) || bare?.test(command.trim()) === true)
  }

  if (name === "Edit" || name === "Read" || name === "Write") {
    const raw = [args.file_path, args.notebook_path, args.path].find((value) => typeof value === "string")
    const target = (typeof raw === "string" ? resolve(call.cwd, raw) : call.cwd).replaceAll("\\", "/")
    const flags = platform === "win32" ? "i" : ""
    const bases: string[] = spec.startsWith("//")
      ? [spec.slice(1)]
      : spec.startsWith("~/")
        ? [join(home(env), spec.slice(2))]
        : spec.startsWith("/")
          ? // 設定のある場所からか、絶対パスか（どちらでも当たるとみなす）。
            [join(root, spec.slice(1)), spec]
          : spec.includes("/")
            ? [resolve(call.cwd, spec)]
            : // 区切りの無い型（*.env など）は、どの階層の名前にも当たる。
              [resolve(call.cwd, spec), `**/${spec}`]
    return bases.some((base) => {
      const pattern = base.replaceAll("\\", "/")
      // Windows の //c/Users の形。
      const drive = /^\/([a-z])\//i.exec(pattern)
      const normalized = platform === "win32" && drive ? `${drive[1]}:/${pattern.slice(3)}` : pattern
      return pathGlob(normalized, flags).test(target) || (normalized.startsWith("**/") && pathGlob(normalized.slice(3), flags).test(basename(target)))
    })
  }

  if (tool === "WebFetch" && spec.startsWith("domain:")) {
    try {
      const host = new URL(String(args.url)).hostname.toLowerCase()
      const domain = spec.slice("domain:".length).toLowerCase()
      return wildcard(domain, "i").test(host) || host.endsWith(`.${domain}`)
    } catch {
      return true
    }
  }
  return true
}

// ---- Codex ----

/** Codexの規則ファイル（Starlark）の prefix_rule のうち、decision が "prompt" のものの pattern。 */
export function parseCodexPromptRules(text: string): string[][][] {
  const rules: string[][][] = []
  const source = text.replace(/^\uFEFF/, "")
  let at = 0
  for (;;) {
    const start = source.indexOf("prefix_rule", at)
    if (start < 0) return rules
    // コメントにした規則は数えない。
    if (/^\s*#/.test(source.slice(source.lastIndexOf("\n", start) + 1, start))) {
      const next = source.indexOf("\n", start)
      if (next < 0) return rules
      at = next
      continue
    }
    const open = source.indexOf("(", start)
    if (open < 0) return rules
    const end = closing(source, open)
    const body = source.slice(open + 1, end)
    at = end + 1
    const plain = stripComments(body)
    const decision = /\bdecision\s*=\s*(["'])(\w+)\1/.exec(plain)?.[2]
    // decision を省いた規則は、Codexの既定で allow になる。読めない値なら、確認とみなす。
    if (decision === "allow" || !/\bdecision\s*=/.test(plain)) continue
    const pattern = /\bpattern\s*=\s*\[/.exec(body)
    if (!pattern) {
      // 読めない規則は、すべてに当たるとみなす。
      rules.push([])
      continue
    }
    const list = readList(body, pattern.index + pattern[0].length - 1)
    rules.push(list ?? [])
  }
}

const stripComments = (text: string) => text.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|#[^\n]*/g, (_match, string: string | undefined) => string ?? "")

/** 括弧の対応する閉じ括弧の位置（文字列とコメントは飛ばす）。見つからなければ末尾。 */
function closing(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++
    } else if (c === "#") {
      while (i < text.length && text[i] !== "\n") i++
    } else if (c === "(" || c === "[") depth++
    else if (c === ")" || c === "]") {
      depth--
      if (depth === 0) return i
    }
  }
  return text.length
}

/** `[ "git", ["push", "pull"] ]` の形を読む。各要素は候補の並び。読めなければ undefined。 */
function readList(text: string, open: number): string[][] | undefined {
  const items: string[][] = []
  let i = open + 1
  const string = (): string | undefined => {
    const quote = text[i]
    if (quote !== '"' && quote !== "'") return undefined
    let value = ""
    for (i++; i < text.length && text[i] !== quote; i++) value += text[i] === "\\" ? (text[++i] ?? "") : text[i]
    i++
    return value
  }
  const space = () => {
    while (i < text.length && /[\s,]/.test(text[i] ?? "")) i++
    if (text[i] === "#") {
      while (i < text.length && text[i] !== "\n") i++
      space()
    }
  }
  for (;;) {
    space()
    const c = text[i]
    if (c === "]") return items
    if (c === "[") {
      i++
      const options: string[] = []
      for (;;) {
        space()
        if (text[i] === "]") {
          i++
          break
        }
        const value = string()
        if (value === undefined) return undefined
        options.push(value)
      }
      items.push(options)
      continue
    }
    const value = string()
    if (value === undefined) return undefined
    items.push([value])
  }
}

/** Codexの規則を読む（CODEX_HOME と、作業場所から上の .codex の rules）。読めないファイルがあれば undefined。 */
export async function loadCodexPromptRules(cwd: string, env: Env = process.env): Promise<string[][][] | undefined> {
  const folders = [join(env.CODEX_HOME || join(home(env), ".codex"), "rules"), ...ancestors(cwd).map((dir) => join(dir, ".codex", "rules"))]
  const rules: string[][][] = []
  for (const folder of [...new Set(folders)]) {
    let names: string[]
    try {
      names = (await readdir(folder)).filter((name) => name.endsWith(".rules"))
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === "ENOENT" || code === "ENOTDIR") continue
      return undefined
    }
    for (const name of names) {
      const text = await readText(join(folder, name))
      if (text === UNREADABLE) return undefined
      if (text !== undefined) rules.push(...parseCodexPromptRules(text))
    }
  }
  return rules
}

/** コマンドを語に分ける（引用符を外す）。 */
const words = (command: string) =>
  [...command.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? "")

/** Codexの規則の pattern が、どれかのコマンドの先頭に当たるか。空の pattern は、すべてに当たる。 */
export function matchesCodexRule(pattern: readonly (readonly string[])[], commands: readonly string[]): boolean {
  if (pattern.length === 0) return true
  return commands.some((command) => {
    const argv = words(command.trim())
    // 置き場所付きのプログラム（/usr/bin/git）も、名前で照合する。
    const program = argv[0] ?? ""
    const bare = parsePath(program).name === "" ? program : program.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "")
    return pattern.length <= argv.length && pattern.every((options, index) =>
      options.includes(argv[index] ?? "") || (index === 0 && options.includes(bare)))
  })
}
