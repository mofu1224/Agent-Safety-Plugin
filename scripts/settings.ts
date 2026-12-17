/** 設定ファイル（JSON・JSONC）の、必要な所だけを書き換える。コメントと書式は残す。 */
import { applyEdits, modify, parse, type JSONPath, type ParseError } from "jsonc-parser"

export interface Change {
  readonly mode: "enforce" | "observe"
  /** 基本設定を ask にする操作。 */
  readonly actions: readonly string[]
  readonly package?: string | undefined
}

/** 改名前（opencode-safety-plugin）の登録も、切り替えの対象にする。 */
const PLUGIN = /(agent|opencode)-safety-plugin/i
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function read(text: string): Record<string, unknown> {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(value)) throw new Error("設定ファイルを読めません（JSON・JSONCの誤り）")
  return value
}

/** この設定ファイルに、プラグインの登録があるか。 */
export function hasPlugin(text: string): boolean {
  const { plugins } = read(text.replace(/^﻿/, ""))
  return Array.isArray(plugins) && plugins.some((entry) => isRecord(entry) && PLUGIN.test(String(entry.package)))
}

/** 切り替えたあとの本文を返す。想定外の形なら例外にして、何も書かせない。 */
export function changeSettings(original: string, change: Change): string {
  const bom = original.startsWith("﻿") ? "﻿" : ""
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
    ? plugins.flatMap((entry, index) => (isRecord(entry) && PLUGIN.test(String(entry.package)) ? [index] : []))
    : []
  if (found.length !== 1)
    throw new Error(`プラグインの登録（package と options を持つ形）が1つではありません（${found.length}個）`)
  const at = found[0] as number
  set(["plugins", at, "options", "mode"], change.mode)
  if (change.package !== undefined) set(["plugins", at, "package"], change.package)

  const { permission, permissions } = read(text)
  if (permissions === undefined && isRecord(permission)) changeObject(permission)
  else if (permissions === undefined && permission === undefined) changeList([])
  else if (Array.isArray(permissions)) changeList(permissions)
  else throw new Error("権限設定の形を判別できません。手動で変更してください")

  /** 以前の形（操作名をキーにしたもの）。 */
  function changeObject(rules: Record<string, unknown>) {
    for (const action of [...change.actions].reverse()) {
      if (change.mode === "observe") {
        if (rules[action] === "ask") set(["permission", action], undefined)
      } else if (!(action in rules))
        // 利用者の細かい規則が後に来るよう、全体の規則の直後に置く。
        set(["permission", action], "ask", { getInsertionIndex: (names: string[]) => names.indexOf("*") + 1 })
    }
  }

  /** 今の形（規則の並び。後の一致が優先）。 */
  function changeList(rules: readonly unknown[]) {
    const same = (rule: unknown, action: string) =>
      isRecord(rule) && rule.action === action && rule.resource === "*" && rule.effect === "ask"
    if (change.mode === "observe") {
      for (let index = rules.length - 1; index >= 0; index--)
        if (change.actions.some((action) => same(rules[index], action))) set(["permissions", index], undefined)
      return
    }
    if (permissions === undefined) set(["permissions"], [])
    const start = rules.findLastIndex((rule) => isRecord(rule) && rule.action === "*" && rule.resource === "*") + 1
    for (const action of [...change.actions].reverse())
      if (!rules.slice(start).some((rule) => same(rule, action)))
        set(["permissions", start], { action, resource: "*", effect: "ask" }, { isArrayInsertion: true })
  }

  read(text)
  return bom + text
}

/** Claude Code・Codex CLIのフックの登録に付ける目印。登録の入れ替えと削除に使う。 */
export const HOOK_LABEL = "安全審査（agent-safety-plugin）"

/** フックの登録。command と args は、そのCLIで起動できる形に組み立て済みのもの。 */
export interface HookEntry {
  readonly event: string
  readonly matcher: string
  readonly handler: Readonly<Record<string, unknown>>
}

/** 審査の上限（60秒）と起動の時間より長くする。 */
const HOOK_TIMEOUT_SECONDS = 90
export const CLAUDE_MATCHER = "^(Bash|PowerShell|Monitor|Edit|Write|MultiEdit|NotebookEdit)$|^mcp__"
export const CODEX_MATCHER = "^(Bash|apply_patch)$|^mcp__"

/** Codexはフックを、Windowsでは cmd.exe /C、それ以外では sh -lc で起動する。その1行を組み立てる。 */
export function commandLine(parts: readonly string[], platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return parts.map((part) => (/[\s"&|<>^%()]/.test(part) ? `"${part}"` : part)).join(" ")
  return parts.map((part) => (/^[\w./:=@%+-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`)).join(" ")
}

/** そのCLIへ登録するフック。node と審査の入口は絶対パスで指定する。 */
export function hookEntries(
  host: "claude" | "codex",
  node: string,
  script: string,
  config?: string,
  platform: NodeJS.Platform = process.platform,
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
    ]
  const handler = {
    type: "command",
    command: commandLine([node, ...args], platform),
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
  const bom = original.startsWith("﻿") ? "﻿" : ""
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
  for (const event of events) {
    const groups = current[event] ?? []
    if (!Array.isArray(groups)) throw new Error(`hooks.${event} の形を判別できません。手動で変更してください`)
    // 以前の登録を外す。ほかの登録と同じ組に入っていれば、その登録だけを外す。
    const kept = groups.flatMap((group: unknown) => {
      if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(ours)) return [group]
      const rest = group.hooks.filter((handler: unknown) => !ours(handler))
      return rest.length === 0 ? [] : [{ ...group, hooks: rest }]
    })
    const added = entries
      .filter((entry) => entry.event === event)
      .map((entry) => ({ matcher: entry.matcher, hooks: [entry.handler] }))
    const next = [...kept, ...added]
    if (JSON.stringify(next) === JSON.stringify(groups)) continue
    set(["hooks", event], next.length === 0 ? undefined : next)
  }
  const after = read(text).hooks
  if (isRecord(after) && Object.keys(after).length === 0) set(["hooks"], undefined)
  return bom + text
}
