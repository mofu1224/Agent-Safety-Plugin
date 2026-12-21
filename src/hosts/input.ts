/**
 * Claude Code・Codex CLI・Antigravity CLIのフックの入力を、審査対象の操作に変える。
 * 操作の名前はOpenCodeの権限アクションにそろえ（shell・edit・<サーバー>_<ツール>）、
 * actions の設定と固定規則をそのまま使えるようにする。
 */
import { isAbsolute, resolve } from "node:path"
import type { Operation } from "../types.ts"
import { isRecord } from "../json.ts"
import { commandFragments } from "../safe/fragments.ts"

export type Host = "claude" | "codex" | "agy"
export const HOSTS: readonly Host[] = ["claude", "codex", "agy"]

export interface HookInput {
  readonly session_id: string
  /** サブエージェントのときに親（最上位）の会話のID。Antigravityが送る。 */
  readonly root_session_id?: string | undefined
  readonly transcript_path: string | null
  readonly cwd: string
  readonly hook_event_name: string
  readonly tool_name: string
  readonly tool_input: unknown
  /** 今の権限のモード（default・plan・acceptEdits など）。来ないこともある。 */
  readonly permission_mode?: string | undefined
}

export interface Target {
  readonly operation: Operation
  /** 編集の対象のパス。保護するファイルかを見るのに使う。 */
  readonly resources: readonly string[]
}

/** フックの入力を検証する。足りなければ例外にする（呼び出し側で人の確認か拒否に回す）。 */
export function readHookInput(value: unknown, host: Host = "claude"): HookInput {
  if (!isRecord(value)) throw new Error("フックの入力がオブジェクトではありません")
  if (host === "agy") {
    const { conversationId, rootConversationId, transcriptPath, cwd, hookEventName, toolCall } = value
    if (
      typeof conversationId !== "string" ||
      conversationId === "" ||
      typeof hookEventName !== "string" ||
      !isRecord(toolCall) ||
      typeof toolCall.name !== "string" ||
      toolCall.name === ""
    )
      throw new Error("フックの入力に必要な項目がありません")
    return {
      session_id: conversationId,
      root_session_id: typeof rootConversationId === "string" && rootConversationId !== "" ? rootConversationId : undefined,
      transcript_path: typeof transcriptPath === "string" && transcriptPath !== "" ? transcriptPath : null,
      cwd: typeof cwd === "string" ? cwd : "",
      hook_event_name: hookEventName,
      tool_name: toolCall.name,
      tool_input: toolCall.args,
    }
  }
  const { session_id, transcript_path, cwd, hook_event_name, tool_name, tool_input, permission_mode } = value
  if (typeof session_id !== "string" || typeof hook_event_name !== "string" || typeof tool_name !== "string")
    throw new Error("フックの入力に必要な項目がありません")
  return {
    session_id,
    transcript_path: typeof transcript_path === "string" && transcript_path !== "" ? transcript_path : null,
    cwd: typeof cwd === "string" ? cwd : "",
    hook_event_name,
    tool_name,
    tool_input,
    permission_mode: typeof permission_mode === "string" ? permission_mode : undefined,
  }
}

/** Claude Codeのファイル編集のツールと、パスの入る項目。 */
const CLAUDE_EDITS: Readonly<Record<string, string>> = {
  Edit: "file_path",
  MultiEdit: "file_path",
  Write: "file_path",
  NotebookEdit: "notebook_path",
}

/** Antigravity CLIのファイル編集のツール。 */
const AGY_EDITS: ReadonlySet<string> = new Set(["write_file", "edit_file"])

export function toTarget(host: Host, input: HookInput, platform: NodeJS.Platform = process.platform): Target {
  const tool = input.tool_name
  const args = isRecord(input.tool_input) ? input.tool_input : {}
  const directory = typeof args.workdir === "string" && args.workdir !== "" ? args.workdir : input.cwd
  const base = { segments: [] as string[], directory, complete: true, shell: undefined }

  if (host === "agy") {
    if (tool === "run_command") {
      const content = typeof args.CommandLine === "string" ? args.CommandLine : ""
      return {
        operation: {
          ...base,
          action: "shell",
          content,
          segments: split(content),
          shell: platform === "win32" ? "powershell" : "posix",
          complete: typeof args.CommandLine === "string" && content.trim() !== "",
        },
        resources: [],
      }
    }
    if (AGY_EDITS.has(tool)) {
      const paths = typeof args.Path === "string" && args.Path !== "" ? [args.Path] : []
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
    if (tool === "call_mcp_tool") {
      const server = typeof args.ServerName === "string" ? args.ServerName.trim() : ""
      const name = typeof args.ToolName === "string" ? args.ToolName.trim() : ""
      if (server !== "" && name !== "") {
        return {
          operation: {
            ...base,
            action: `${server}_${name}`,
            content: JSON.stringify(args.Arguments ?? {}),
          },
          resources: [],
        }
      }
      return {
        operation: { ...base, action: tool, content: JSON.stringify(input.tool_input ?? {}), complete: false },
        resources: [],
      }
    }
    const eagerDouble = /^mcp__(.+?)__(.+)$/.exec(tool)
    const eager = eagerDouble ? `${eagerDouble[1]}_${eagerDouble[2]}` : /^mcp_(.+)$/.exec(tool)?.[1]
    return {
      operation: { ...base, action: eager ?? tool, content: JSON.stringify(input.tool_input ?? {}) },
      resources: [],
    }
  }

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

/** シェルの標準のインストール先。作業場所などに置いた同じ名前の別物は、シェルとして扱わない。 */
const SYSTEM_PROGRAM =
  /^(?:[A-Za-z]:\/(?:Program Files(?: \(x86\))?\/(?:PowerShell\/\d+(?:-preview)?|Git\/(?:usr\/)?bin)|Windows\/(?:System32|SysWOW64)\/WindowsPowerShell\/v1\.0)\/[^/]+|\/(?:usr\/(?:local\/)?)?bin\/[^/]+|\/opt\/homebrew\/bin\/[^/]+)$/i

/**
 * コマンドを取り出す。文字列ならそのまま（シェルは呼び出し側で決める）、
 * 引数の配列ならシェルの起動を外して中身を取り出す。
 */
function readCommand(value: unknown): { script: string; shell: Operation["shell"] | null } | undefined {
  if (typeof value === "string") return { script: value, shell: null }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string") || value.length === 0) return undefined
  const [program = "", ...rest] = value as string[]
  const name = /([^\\/]+?)(\.exe)?$/i.exec(program)?.[1]?.toLowerCase() ?? ""
  // シェルの起動を外すのは、決まった形だけ。プログラムが標準の場所のもので、コマンドの前の引数が
  // 決まった指定（-l、-NoProfile など）だけのとき。スクリプトファイルや起動ファイルの指定があれば外さない。
  const flag = rest.length - 2
  const before = rest.slice(0, Math.max(0, flag))
  const trusted = !/[\\/]/.test(program) || SYSTEM_PROGRAM.test(program.replaceAll("\\", "/"))
  if (flag >= 0 && trusted) {
    const script = rest[flag + 1] ?? ""
    if (/^(pwsh|powershell)$/.test(name) && /^-command$/i.test(rest[flag] ?? "") && before.every((arg) => /^-(noprofile|nologo|noninteractive)$/i.test(arg)))
      return { script, shell: "powershell" }
    if (/^(bash|zsh|sh)$/.test(name) && /^-l?c$/.test(rest[flag] ?? "") && before.every((arg) => /^(-l|--login|--noprofile|--norc)$/.test(arg)))
      return { script, shell: "posix" }
  }
  // シェルを通さない起動。構文の分からないものは、固定規則で許可しない。
  return { script: value.map((arg) => (/[\s"'`$;&|<>]/.test(arg) ? JSON.stringify(arg) : arg)).join(" "), shell: undefined }
}

/**
 * 固定規則の禁止の判定に使う、コマンドごとの区切り。構文として読めるときは解析したコマンドだけにし、
 * 引用の中の文字列（コミットのメッセージなど）をコマンドと取り違えない。読めなければ記号だけで区切る。
 */
function split(command: string): string[] {
  return commandFragments(command)
}

/**
 * apply_patch の本文から、変更するファイルを取り出す。Codexは行の前後の空白を除いてから見出しを読むので、
 * 字下げした見出しも数える。知らない「***」の行があれば、読めないものとして空を返す（審査に回す）。
 */
export function patchPaths(patch: string): string[] {
  const paths: string[] = []
  for (const raw of patch.split("\n")) {
    const line = raw.trim()
    if (!line.startsWith("***")) continue
    const header = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line)
    if (header) paths.push(header[1] ?? "")
    else if (!/^\*\*\* (?:Begin Patch|End Patch|End of File)$/.test(line)) return []
  }
  return [...new Set(paths.filter((path) => path !== ""))]
}
