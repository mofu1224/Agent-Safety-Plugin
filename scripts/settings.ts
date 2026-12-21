/** 設定ファイル（JSON・JSONC）の、必要な所だけを書き換える。コメントと書式は残す。 */
import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { applyEdits, modify, parse, type JSONPath, type ParseError } from "jsonc-parser"
import { matchesAction } from "../src/config.ts"
import { isRecord } from "../src/json.ts"
import { fallbackIndex, openCodeAsks, openCodeRules } from "../src/user-rules.ts"

export interface Change {
  readonly mode: "enforce" | "observe"
  /** 基本設定を ask にする操作。 */
  readonly actions: readonly string[]
  readonly package?: string | undefined
  /** すでにある操作全体の ask を、備えとして扱う（印の無い旧版の登録や、手で書いた備えを引き継ぐ）。 */
  readonly adopt?: boolean | undefined
}

function read(text: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(value)) throw new Error("設定ファイルを読めません（JSON・JSONCの誤り）")
  return value
}

/** この設定ファイルに、プラグインの登録があるか。 */
export function hasPlugin(text: string): boolean {
  const { plugins } = read(text.replace(/^\uFEFF/, ""))
  return Array.isArray(plugins) && plugins.some((entry) => isRecord(entry) && isOurs(entry.package))
}

/** 備えの印（managedFallback）を書いた登録の配置先。印が無いか、GitHubの指定なら undefined。 */
export function managedPackage(text: string): string | undefined {
  const { plugins } = read(text.replace(/^\uFEFF/, ""))
  if (!Array.isArray(plugins)) return undefined
  const entry = plugins.find((item) => isRecord(item) && isOurs(item.package)) as Record<string, unknown> | undefined
  const location = entry?.package
  return isRecord(entry?.options) && entry.options.managedFallback !== undefined && typeof location === "string" && PLUGIN_PATH.test(location) && !location.startsWith("github:")
    ? location
    : undefined
}

/**
 * このプラグインの配置先か（パスの区切りの間に名前があるもの。別名のフォークなどは含めない）。
 * 改名前（opencode-safety-plugin）の登録も、切り替えの対象にする。
 */
const isOurs = (value: unknown) =>
  typeof value === "string" && (PLUGIN_PATH.test(value) || /^github:mofu1224\/(Agent|Opencode)-Safety-Plugin(#|$)/i.test(value))
const PLUGIN_PATH = /(^|[\\/])(agent|opencode)-safety-plugin([\\/]|$)/i

/** 切り替えたあとの本文を返す。想定外の形なら例外にして、何も書かせない。 */
export function changeSettings(original: string, change: Change): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  let text = original.slice(bom.length)
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  "
  const formattingOptions = {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 1 : indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  const set = (path: JSONPath, value: unknown, extra: object = {}) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions, ...extra }))
  }

  const { plugins } = read(text)
  const found = Array.isArray(plugins)
    ? plugins.flatMap((entry, index) => (isRecord(entry) && isOurs(entry.package) ? [index] : []))
    : []
  if (found.length !== 1)
    throw new Error(`プラグインの登録（package と options を持つ形）が1つではありません（${found.length}個）`)
  const at = found[0] as number
  set(["plugins", at, "options", "mode"], change.mode)
  if (change.package !== undefined) set(["plugins", at, "package"], change.package)

  const { permission, permissions } = read(text)
  const entry = (plugins as Record<string, unknown>[])[at]?.options
  const previous = isRecord(entry) ? entry.managedFallback : undefined
  const managed = new Set(change.actions.filter(action => Array.isArray(previous) && previous.includes(action)))
  if (permissions === undefined && isRecord(permission)) changeObject(permission)
  else if (permissions === undefined && permission === undefined) changeList([])
  else if (Array.isArray(permissions)) changeList(permissions)
  else throw new Error("権限設定の形を判別できません。手動で変更してください")
  if (managed.size || previous !== undefined)
    set(["plugins", at, "options", "managedFallback"], change.mode === "observe" ? undefined : change.actions.filter(a => managed.has(a)))

  /** 以前の形（操作名をキーにしたもの）。 */
  function changeObject(rules: Record<string, unknown>) {
    for (const action of [...change.actions].reverse()) {
      if (change.mode === "observe") {
        if ((managed.has(action) || change.adopt) && rules[action] === "ask") set(["permission", action], undefined)
      } else if (!(action in rules)) {
        managed.add(action)
        // 利用者の細かい規則が後に来るよう、全体の規則の直後に置く。
        set(["permission", action], "ask", { getInsertionIndex: (names: string[]) => names.indexOf("*") + 1 })
      } else if (rules[action] !== "ask") managed.delete(action)
      else if (change.adopt) managed.add(action)
    }
  }

  /** 今の形（規則の並び。後の一致が優先）。 */
  function changeList(rules: readonly unknown[]) {
    const same = (rule: unknown, action: string) =>
      isRecord(rule) && rule.action === action && rule.resource === "*" && rule.effect === "ask"
    if (change.mode === "observe") {
      const indices = (change.adopt ? change.actions : [...managed]).map((action) => fallbackIndex(rules, action))
      for (const index of indices.sort((a,b) => b-a)) if (index >= 0) set(["permissions", index], undefined)
      return
    }
    if (permissions === undefined) set(["permissions"], [])
    const start = rules.findLastIndex((rule) => isRecord(rule) && rule.action === "*" && rule.resource === "*") + 1
    for (const action of [...change.actions].reverse())
      if (!rules.slice(start).some((rule) => same(rule, action))) {
        managed.add(action)
        set(["permissions", start], { action, resource: "*", effect: "ask" }, { isArrayInsertion: true })
      } else if (change.adopt) managed.add(action)
  }

  read(text)
  return bom + text
}

/**
 * 備えの ask が効かない操作。後の一致が優先されるため、ask より後ろで同じ操作の全体を allow にしていると、
 * プラグインを読み込めないときに無審査で通る。
 */
export function shadowedFallback(original: string, actions: readonly string[]): string[] {
  const { permission, permissions } = read(original.replace(/^\uFEFF/, ""))
  if (Array.isArray(permissions)) {
    // 「windows-mcp_*」のような、ワイルドカードの規則も含める。
    const covers = (rule: unknown, action: string) =>
      isRecord(rule) && rule.resource === "*" && typeof rule.action === "string" && matchesAction([rule.action], action)
    return actions.filter((action) => {
      const ask = permissions.findLastIndex(
        (rule) => isRecord(rule) && rule.action === action && rule.resource === "*" && rule.effect === "ask",
      )
      return ask < 0 || permissions.slice(ask + 1).some((rule) => covers(rule, action) && isRecord(rule) && rule.effect !== "ask")
    })
  }
  if (isRecord(permission)) return actions.filter((action) => permission[action] !== "ask")
  return [...actions]
}

/**
 * 操作全体の ask のうち、備えの印が無いもの。利用者が明示した確認として扱うので、審査に通っても毎回人に尋ねる。
 * 旧版（2.2.0以前）の enforce が足したものには印が無い。
 */
export function unmanagedAsks(original: string, actions: readonly string[]): string[] {
  const { global } = openCodeRules(read(original.replace(/^\uFEFF/, "")), undefined)
  return actions.filter(
    (action) =>
      global.some((rule) => rule.action === action && rule.resource === "*" && rule.effect === "ask") &&
      openCodeAsks(global, action, ["*"]),
  )
}

/** Claude Code・Codex CLIのフックの登録に付ける目印。登録の入れ替えと削除に使う。 */
export const HOOK_LABEL = "安全審査（agent-safety-plugin）"
/** Antigravity CLIの hooks.json の最上位のフック名。 */
export const AGY_HOOK_NAME = "agent-safety-plugin"

/** フックの登録。command と args は、そのCLIで起動できる形に組み立て済みのもの。 */
export interface HookEntry {
  readonly event: string
  readonly matcher: string
  readonly handler: Readonly<Record<string, unknown>>
}

/** 審査の上限（60秒）と起動の時間より長くする。 */
const HOOK_TIMEOUT_SECONDS = 90
export const CLAUDE_MATCHER = "^(Bash|PowerShell|Monitor|Edit|Write|MultiEdit|NotebookEdit)$|^mcp__"
/**
 * Claude Codeの許可の画面の前。人に尋ねる代わりに審査するため、人とのやりとりそのものの道具を除く全部。
 * Codexの許可の画面は、CODEX_MATCHER の道具でしか出ない。
 */
export const CLAUDE_PERMISSION_MATCHER = "^(?!(AskUserQuestion|ExitPlanMode)$)"
export const CODEX_MATCHER = "^(Bash|apply_patch)$|^mcp__"
export const AGY_MATCHER = "^(run_command|write_file|edit_file|call_mcp_tool|list_resources|read_resource|read_url)$|^mcp_|^browser_"

/**
 * 引用符なしで、cmd.exe・PowerShell・bash のどれに渡しても同じ1語になる形か。
 * Codexは、Windowsでは会話のシェル（多くはPowerShellの -Command、無ければ cmd.exe /C）でフックを起動する。
 * PowerShellでは、引用符で囲んだ先頭の語はコマンドにならないので、引用符は使えない。
 */
// 文字（日本語を含む）・数字と、どのシェルでも特別な意味を持たない記号だけ。空白、引用符（‘’ も含む）、
// PowerShellが引数の頭とみなすダッシュ（– — も含む）、$ % ! ^ & ( ) などは含めない。
const PORTABLE = /^(?:[A-Za-z]:)?[\p{L}\p{N}_./-][\p{L}\p{N}\p{M}_./~+-]*$/u

const sameFile = (a: string, b: string): boolean => {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/**
 * 登録に書く node の場所。Homebrewの実体は版ごとのフォルダ（Cellar/node/26.1.0）にあり、更新すると消える。
 * 消えるとClaude Codeの操作はすべて止まり、Codexは審査せずに実行するので、更新しても変わらないリンクを使う。
 */
export function stableNode(path: string, same: (a: string, b: string) => boolean = sameFile): string {
  const [, prefix, formula] = /^(.+)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(path) ?? []
  if (prefix === undefined) return path
  return [`${prefix}/opt/${formula}/bin/node`, `${prefix}/bin/node`].find((link) => same(link, path)) ?? path
}

/** node の更新で消える場所か（nvm・fnm・mise などの、版の番号が付いたフォルダ）。 */
export const isVersionedNode = (path: string) => /[\\/]v?\d+\.\d+\.\d+[^\\/]*[\\/]/.test(path)

/** 長い名前を 8.3 形式の短い名前にする（無効なボリュームや、無いファイルでは undefined）。 */
export type ShortName = (path: string) => string | undefined

export function windowsShortName(path: string): string | undefined {
  // cmd.exe の展開を受ける文字を含むものは扱わない。
  if (/["%!\r\n]/.test(path) || !existsSync(path)) return undefined
  // 短い名前にも日本語が残ることがあるので、出力を UTF-16（/u）で受け取る（パイプへの出力は chcp の影響を受けない）。
  const result = spawnSync(process.env.COMSPEC || "cmd.exe", ["/d", "/u", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: "utf16le",
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 10_000,
  })
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined
  const short = result.stdout.split(/\r?\n/)[0]?.trim() ?? ""
  return short !== "" && existsSync(short) ? short : undefined
}

/** Windowsで、どのシェルでも同じ1語になるパス。区切りは /。作れなければ例外にする（登録しない）。 */
export function portablePath(path: string, shortName: ShortName = windowsShortName): string {
  const slashed = path.replaceAll("\\", "/")
  if (PORTABLE.test(slashed)) return slashed
  // ファイル名がそのまま書けるなら、フォルダだけを短い名前にする（登録の目印にファイル名を使うため）。
  const cut = slashed.lastIndexOf("/")
  const name = slashed.slice(cut + 1)
  if (cut > 0 && /^[\w.+-]+$/.test(name)) {
    const folder = shortName(path.slice(0, cut))?.replaceAll("\\", "/")
    if (folder !== undefined && PORTABLE.test(`${folder}/${name}`)) return `${folder}/${name}`
  }
  const short = shortName(path)?.replaceAll("\\", "/")
  if (short !== undefined && PORTABLE.test(short)) return short
  throw new Error(
    `空白や記号を含むパスを、どのシェルでも同じ意味になる形にできません: ${path}（このドライブでは 8.3 形式の短い名前が無効です）。空白や記号の無いパスに配置してください`,
  )
}

/** Codexのフックの1行を組み立てる。Windowsでは引用符を使わず、それ以外では sh の引用にする。 */
export function commandLine(
  parts: readonly string[],
  platform: NodeJS.Platform = process.platform,
  shortName: ShortName = windowsShortName,
): string {
  if (platform === "win32")
    return parts.map((part) => (PORTABLE.test(part) ? part : portablePath(part, shortName))).join(" ")
  return parts.map((part) => (/^[\w./:=@%+-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`)).join(" ")
}

/** そのCLIへ登録するフック。node と審査の入口は絶対パスで指定する。 */
export function hookEntries(
  host: "claude" | "codex" | "agy",
  node: string,
  script: string,
  config?: string,
  platform: NodeJS.Platform = process.platform,
  shortName: ShortName = windowsShortName,
): HookEntry[] {
  const args = [script, host, ...(config === undefined ? [] : ["--config", config])]
  if (host === "claude")
    return [
      {
        event: "PreToolUse",
        matcher: CLAUDE_MATCHER,
        handler: {
          type: "command",
          command: node,
          args,
          timeout: HOOK_TIMEOUT_SECONDS,
          // 起動できない、時間切れなどのときは実行させない。
          onFailure: "block",
          statusMessage: HOOK_LABEL,
        },
      },
      {
        event: "PermissionRequest",
        matcher: CLAUDE_PERMISSION_MATCHER,
        // 失敗したときは、判断しなかったことになり、許可の画面がそのまま出る。
        handler: { type: "command", command: node, args, timeout: HOOK_TIMEOUT_SECONDS, statusMessage: HOOK_LABEL },
      },
    ]
  if (host === "agy") {
    return [
      {
        event: "PreToolUse",
        matcher: AGY_MATCHER,
        handler: {
          type: "command",
          command: commandLine([node, ...args], platform, shortName),
          timeout: HOOK_TIMEOUT_SECONDS,
        },
      },
    ]
  }
  const handler = {
    type: "command",
    command: commandLine([node, ...args], platform, shortName),
    timeout: HOOK_TIMEOUT_SECONDS,
    statusMessage: HOOK_LABEL,
  }
  return [
    { event: "PreToolUse", matcher: CODEX_MATCHER, handler },
    { event: "PermissionRequest", matcher: CODEX_MATCHER, handler },
  ]
}

/**
 * フックの設定（Claude Codeの settings.json、Codexの hooks.json）に、このプラグインの登録を入れる。
 * 以前の登録は外してから入れ直す。entries が空なら、外すだけ。ほかの登録には触れない。
 */
export function changeHooks(original: string, entries: readonly HookEntry[]): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  // 外すだけなら、無いファイルを作らない。
  if (original.slice(bom.length).trim() === "" && entries.length === 0) return original
  let text = original.slice(bom.length).trim() === "" ? "{}" : original.slice(bom.length)
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  "
  const formattingOptions = {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 1 : indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  const set = (path: JSONPath, value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions }))
  }
  const ours = (handler: unknown) => isRecord(handler) && handler.statusMessage === HOOK_LABEL

  const { hooks } = read(text)
  if (hooks !== undefined && !isRecord(hooks)) throw new Error("hooks の形を判別できません。手動で変更してください")
  const current = (hooks ?? {}) as Record<string, unknown>
  const events = new Set([...Object.keys(current), ...entries.map((entry) => entry.event)])
  let touched = false
  for (const event of events) {
    const groups = current[event] ?? []
    if (!Array.isArray(groups)) throw new Error(`hooks.${event} の形を判別できません。手動で変更してください`)
    // 利用者が審査するツールを足した matcher は、入れ直しても残す（新しい版で増えた分は足す）。
    // 自分の登録だけの組に限る。ほかの登録と同じ組の matcher は、その登録のもの。
    const previous = groups.find(
      (group: unknown) =>
        isRecord(group) &&
        Array.isArray(group.hooks) &&
        group.hooks.length > 0 &&
        group.hooks.every(ours) &&
        typeof group.matcher === "string",
    ) as { matcher: string } | undefined
    const matcherOf = (matcher: string) => {
      if (previous === undefined) return matcher
      // 「*」と空は、すべてに一致する（正規表現ではない）。そのまま残す。
      if (previous.matcher === "*" || previous.matcher.trim() === "" || previous.matcher.includes(matcher)) return previous.matcher
      const merged = `(?:${previous.matcher})|(?:${matcher})`
      try {
        new RegExp(merged)
        return merged
      } catch {
        // 正規表現として読めない形（各CLIの完全一致の書き方など）なら、新しい版の matcher にする。
        return matcher
      }
    }
    // 以前の登録を外す。ほかの登録と同じ組に入っていれば、その登録だけを外す。
    const kept = groups.flatMap((group: unknown) => {
      if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(ours)) return [group]
      const rest = group.hooks.filter((handler: unknown) => !ours(handler))
      return rest.length === 0 ? [] : [{ ...group, hooks: rest }]
    })
    const added = entries
      .filter((entry) => entry.event === event)
      .map((entry) => ({ matcher: matcherOf(entry.matcher), hooks: [entry.handler] }))
    const next = [...kept, ...added]
    if (JSON.stringify(next) === JSON.stringify(groups)) continue
    touched = true
    set(["hooks", event], next.length === 0 ? undefined : next)
  }
  // 自分の登録を外して空になったときだけ、hooks も外す（利用者が書いた空の hooks は残す）。
  const after = read(text).hooks
  if (touched && isRecord(after) && Object.keys(after).length === 0) set(["hooks"], undefined)
  return bom + text
}

/**
 * Antigravity CLIの hooks.json に、このプラグインの登録（最上位の "agent-safety-plugin"）を入れる。
 * entries が空なら外すだけ。ほかのフックには触れない。利用者が足した matcher は残す。
 */
export function changeAgyHooks(original: string, entries: readonly HookEntry[]): string {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  if (original.slice(bom.length).trim() === "" && entries.length === 0) return original
  let text = original.slice(bom.length).trim() === "" ? "{}" : original.slice(bom.length)
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  "
  const formattingOptions = {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 1 : indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  const set = (path: JSONPath, value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions }))
  }
  const root = read(text)
  const existing = root[AGY_HOOK_NAME]
  if (existing !== undefined && !isRecord(existing))
    throw new Error(`${AGY_HOOK_NAME} の形を判別できません。手動で変更してください`)
  if (entries.length === 0) {
    if (existing !== undefined) set([AGY_HOOK_NAME], undefined)
    return bom + text
  }
  const next: Record<string, unknown> = {}
  for (const event of new Set(entries.map((entry) => entry.event))) {
    const prevGroups = isRecord(existing) ? existing[event] : undefined
    const prevMatcher =
      Array.isArray(prevGroups) && prevGroups.length === 1 && isRecord(prevGroups[0]) && typeof prevGroups[0].matcher === "string"
        ? prevGroups[0].matcher
        : undefined
    const matcherOf = (matcher: string) => {
      if (prevMatcher === undefined) return matcher
      if (prevMatcher === "*" || prevMatcher.trim() === "" || prevMatcher.includes(matcher)) return prevMatcher
      const merged = `(?:${prevMatcher})|(?:${matcher})`
      try {
        new RegExp(merged)
        return merged
      } catch {
        return matcher
      }
    }
    next[event] = entries
      .filter((entry) => entry.event === event)
      .map((entry) => ({ matcher: matcherOf(entry.matcher), hooks: [entry.handler] }))
  }
  if (JSON.stringify(existing) === JSON.stringify(next)) return bom + text
  set([AGY_HOOK_NAME], next)
  return bom + text
}
