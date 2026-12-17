/**
 * Claude Code・Codex CLIのフックの入力を、審査対象の操作に変える。
 * 操作の名前はOpenCodeの権限アクションにそろえ（shell・edit・<サーバー>_<ツール>）、
 * actions の設定と固定規則をそのまま使えるようにする。
 */
import { isAbsolute, resolve } from "node:path"
import type { Operation } from "../types.ts"

export type Host = "claude" | "codex"
export const HOSTS: readonly Host[] = ["claude", "codex"]

export interface HookInput {
  readonly session_id: string
  readonly transcript_path: string | null
  readonly cwd: string
  readonly hook_event_name: string
  readonly tool_name: string
  readonly tool_input: unknown
}

export interface Target {
  readonly operation: Operation
  /** 編集の対象のパス。保護するファイルかを見るのに使う。 */
  readonly resources: readonly string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** フックの入力を検証する。足りなければ例外にする（呼び出し側で人の確認か拒否に回す）。 */
export function readHookInput(value: unknown): HookInput {
  if (!isRecord(value)) throw new Error("フックの入力がオブジェクトではありません")
  const { session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input } = value
  if (typeof session_id !== "string" || typeof hook_event_name !== "string" || typeof tool_name !== "string")
    throw new Error("フックの入力に必要な項目がありません")
  return {
    session_id,
    transcript_path: typeof transcript_path === "string" && transcript_path !== "" ? transcript_path : null,
    cwd: typeof cwd === "string" ? cwd : "",
    hook_event_name,
    tool_name,
    tool_input,
  }
}

/** Claude Codeのファイル編集のツールと、パスの入る項目。 */
const CLAUDE_EDITS: Readonly<Record<string, string>> = {
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
}

export function toTarget(host: Host, input: HookInput, platform: NodeJS.Platform = process.platform): Target {
  const tool = input.tool_name
  const args = isRecord(input.tool_input) ? input.tool_input : {}
  const directory = typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : input.cwd
  const base = { segments: [] as string[], directory, complete: true, shell: undefined }

  // シェル。Claude CodeのBashは、WindowsでもGit Bashで動く。
  if (tool === "Bash" || tool === "PowerShell" || tool === "Monitor") {
    const parsed = readCommand(args.command)
    const fallback =
      tool === "PowerShell" ? "powershell" : host === "codex" && platform === "win32" ? "powershell" : "posix"
    const content = parsed?.script ?? ""
    return {
      operation: {
        ...base,
        action: "shell",
        content,
        segments: split(content),
        shell: parsed ? (parsed.shell === null ? fallback : parsed.shell) : undefined,
        complete: parsed !== undefined && content.trim() !== "",
      },
      resources: [],
    }
  }

  const editKey = host === "claude" ? CLAUDE_EDITS[tool] : undefined
  if (editKey !== undefined || (host === "codex" && tool === "apply_patch")) {
    const paths =
      editKey !== undefined
        ? typeof args[editKey] === "string"
          ? [args[editKey]]
          : []
        : typeof args.command === "string"
          ? patchPaths(args.command)
          : []
    const resources = paths.map((path) => (isAbsolute(path) || directory === "" ? path : resolve(directory, path)))
    return {
      operation: {
        ...base,
        action: "edit",
        content: `Edit files: ${resources.join(", ")}`,
        segments: resources,
        complete: resources.length > 0,
      },
      resources,
    }
  }

  // MCPのツールは mcp__<サーバー>__<ツール>。OpenCodeの <サーバー>_<ツール> にそろえる。
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  const action = mcp ? `${mcp[1]}_${mcp[2]}` : tool
  return {
    operation: { ...base, action, content: JSON.stringify(input.tool_input ?? {}) },
    resources: [],
  }
}

/**
 * コマンドを取り出す。文字列ならそのまま（シェルは呼び出し側で決める）、
 * 引数の配列ならシェルの起動を外して中身を取り出す。
 */
function readCommand(value: unknown): { script: string; shell: Operation["shell"] | null } | undefined {
  if (typeof value === "string") return { script: value, shell: null }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string") || value.length === 0) return undefined
  const [program = "", ...rest] = value as string[]
  const name = /([^\\/]+?)(\.exe)?$/i.exec(program)?.[1]?.toLowerCase() ?? ""
  const flag = rest.findIndex((arg) => /^-(command|c)$/i.test(arg) || /^-l?c$/.test(arg))
  if (flag >= 0 && flag === rest.length - 2) {
    const script = rest[flag + 1] ?? ""
    if (/^(pwsh|powershell)$/.test(name)) return { script, shell: "powershell" }
    if (/^(bash|zsh|sh)$/.test(name)) return { script, shell: "posix" }
  }
  // シェルを通さない起動。構文の分からないものは、固定規則で許可しない。
  return { script: value.map((arg) => (/[\s"'`$;&|<>]/.test(arg) ? JSON.stringify(arg) : arg)).join(" "), shell: undefined }
}

/** 固定規則の禁止の判定に使う、おおまかな区切り。引用の中も区切るが、拒否の側にしか働かない。 */
function split(command: string): string[] {
  return command
    .split(/\r?\n|;|&&|\|\||\|/)
    .map((part) => part.trim())
    .filter((part) => part !== "")
}

/** apply_patch の本文から、変更するファイルを取り出す。 */
export function patchPaths(patch: string): string[] {
  const paths = [...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm)].map(
    (match) => match[1] ?? "",
  )
  return [...new Set(paths.filter((path) => path !== ""))]
}
