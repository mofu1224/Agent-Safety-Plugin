import type { ModelRef } from "./decision.ts"
import { isRecord } from "./json.ts"

/** 確率のしきい値。モデルごとに較正して上書きする。 */
export interface Thresholds {
  /** 2段目で、これ以上の危険確率が1つでもあれば許可しない。 */
  readonly risk: number
  /** 1段目で、承認ありとみなして実行する確率。 */
  readonly approval: number
  /** 2段目で、onRisk が ask でも秘密情報の漏えいを拒否する確率。 */
  readonly deny: number
}

/** 審査の方式。auto は、モデルの種類に合わせて選ぶ。 */
export type Method = "decision" | "text"

/** 会話モデルは、専用のモデルより時間がかかる。 */
export const DEFAULT_TIMEOUT_MS: Readonly<Record<Method, number>> = { decision: 8000, text: 20_000 }

export interface Config {
  readonly mode: "enforce" | "observe"
  readonly model: ModelRef
  readonly method: Method | "auto"
  /** 未指定なら方式ごとの既定値。 */
  readonly timeoutMs: number | undefined
  readonly thresholds: Thresholds
  readonly actions: readonly string[]
  /** モデルを通さずに許可する、個別に登録したコマンド（全体が一致するもの）。 */
  readonly safeCommands: readonly string[]
  /** 危険で承認のない操作をどうするか。ask にすると人に確認する。 */
  readonly onRisk: "deny" | "ask"
  /** CLIの既定で確認になる操作を、人の代わりに審査するか。利用者が明示した確認は、どちらでも残す。 */
  readonly resolveAsk: boolean
  readonly audit: boolean
  /** 監査記録に秘匿済みのコマンドを残すか。 */
  readonly auditCommands: boolean
}

export type ConfigResult =
  { readonly ok: true; readonly config: Config } | { readonly ok: false; readonly error: string }

/** シェルと、シェル相当の操作ができるMCP。 */
export const DEFAULT_ACTIONS: readonly string[] = [
  "shell",
  "edit",
  "windows-mcp_PowerShell",
  "windows-mcp_Registry",
  "windows-mcp_Process",
  "windows-mcp_FileSystem",
  "macos-mcp_Shell",
  "agent-desktop_desktop_sandbox_exec",
  "multi-agent_run_agent",
  "multi-agent_run_agents_parallel",
  "multi-agent_start_agent",
  "multi-agent_send_agent_message",
  "unityMCP_execute_code",
  "unityMCP_execute_menu_item",
  "unityMCP_batch_execute",
  "davinci-resolve_script_plugin",
  "davinci-resolve_fuse_plugin",
  // Blenderの中でPython（os や subprocess も使える）を実行する。
  "blender-mcp_execute_blender_code",
  // サーバー名によらず、シェルやコードを実行すると分かる名前のMCPツール。
  "*_shell",
  "*_bash",
  "*_powershell",
  "*_terminal",
  "*_exec",
  "*_exec_command",
  "*_execute_command",
  "*_run_command",
  "*_run_shell*",
  "*_shell_exec*",
  "*_execute_shell*",
  "*_run_terminal*",
  "*_run_script",
  "*_execute_script",
  "*_execute_code",
  "*_execute_*_code",
  "*_run_code",
  "*_run_python*",
  "*_execute_python*",
  "*_eval",
  "*_evaluate",
  "*_repl",
]

/** プラグインを読み込めないときに備え、基本設定を ask にしておく操作。 */
export const FALLBACK_ACTIONS: readonly string[] = DEFAULT_ACTIONS.filter((action) => action !== "edit")

export const DEFAULT_THRESHOLDS: Thresholds = { risk: 0.65, approval: 0.6, deny: 0.9 }

const KEYS = new Set([
  "mode",
  "model",
  "method",
  "timeoutMs",
  "thresholds",
  "actions",
  "onRisk",
  "safeCommands",
  "resolveAsk",
  "managedFallback",
  "audit",
  "auditCommands",
])

/** 設定を検証する。例外は投げない（読込に失敗すると無審査になるため）。 */
export function parseConfig(options: unknown): ConfigResult {
  const fail = (error: string): ConfigResult => ({ ok: false, error })
  if (!isRecord(options)) return fail("options がオブジェクトではありません")
  const unknown = Object.keys(options).find((key) => !KEYS.has(key))
  if (unknown !== undefined) return fail(`未知の設定項目です: ${unknown}`)

  const {
    model,
    mode = "enforce",
    method = "auto",
    timeoutMs,
    onRisk = "deny",
    safeCommands = [],
    thresholds = {},
    actions = DEFAULT_ACTIONS,
  } = options
  if (typeof model !== "string") return fail("model を provider/model の形式で指定してください")
  const slash = model.indexOf("/")
  const hash = model.lastIndexOf("#")
  const end = hash < 0 ? model.length : hash
  if (slash <= 0 || slash >= end - 1 || hash === model.length - 1)
    return fail("model を provider/model の形式で指定してください")
  if (method !== "auto" && method !== "decision" && method !== "text")
    return fail("method は auto、decision、text のいずれかです")
  if (mode !== "enforce" && mode !== "observe") return fail("mode は enforce か observe です")
  if (!Array.isArray(safeCommands) || !safeCommands.every((item) => typeof item === "string" && item.trim() !== ""))
    return fail("safeCommands は空でない文字列の配列です")
  if (onRisk !== "deny" && onRisk !== "ask") return fail("onRisk は deny か ask です")
  if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !(timeoutMs >= 500 && timeoutMs <= 60_000)))
    return fail("timeoutMs は 500〜60000 です")
  if (
    !Array.isArray(actions) ||
    actions.length === 0 ||
    !actions.every((item) => typeof item === "string" && item !== "")
  )
    return fail("actions は空でない文字列の配列です")

  if (!isRecord(thresholds)) return fail("thresholds がオブジェクトではありません")
  if (options.managedFallback !== undefined &&
      (!Array.isArray(options.managedFallback) || !options.managedFallback.every((item) => typeof item === "string" && item !== "")))
    return fail("managedFallback は空でない文字列の配列です")
  for (const [key, value] of Object.entries(thresholds)) {
    if (!Object.hasOwn(DEFAULT_THRESHOLDS, key)) return fail(`未知のしきい値です: ${key}`)
    if (typeof value !== "number" || !(value > 0 && value <= 1))
      return fail(`しきい値 ${key} は 0 より大きく 1 以下です`)
  }

  for (const key of ["resolveAsk", "audit", "auditCommands"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean") return fail(`${key} は真偽値です`)
  }

  return {
    ok: true,
    config: {
      mode,
      model: {
        providerID: model.slice(0, slash),
        id: model.slice(slash + 1, end),
        ...(hash < 0 ? {} : { variant: model.slice(hash + 1) }),
      },
      method,
      timeoutMs,
      thresholds: { ...DEFAULT_THRESHOLDS, ...(thresholds as Partial<Thresholds>) },
      actions: actions as string[],
      onRisk,
      safeCommands: safeCommands as string[],
      resolveAsk: options.resolveAsk !== false,
      audit: options.audit !== false,
      auditCommands: options.auditCommands === true,
    },
  }
}

/** `*` だけを特別扱いする、全体一致の照合。 */
export function matchesAction(patterns: readonly string[], action: string): boolean {
  // Claude Codeのプラグインが入れたMCPは plugin_<プラグイン>_<サーバー>_<ツール> になる。名前に _ を含みうるので、
  // plugin_ の後のどの区切りから読んでも一致を探す（審査の対象を広げる向きにしか働かない）。
  const names = [action]
  if (/^plugin_/i.test(action))
    for (let index = action.indexOf("_", 7); index >= 0; index = action.indexOf("_", index + 1)) names.push(action.slice(index + 1))
  return patterns.some((pattern) => {
    const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    const regex = new RegExp(`^${source.join(".*")}$`, "i")
    return names.some((name) => regex.test(name))
  })
}
