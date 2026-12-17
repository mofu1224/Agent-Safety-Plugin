/**
 * Codex CLIのステータス行（[tui] status_line_provider）に、審査の状態を出すMCPサーバー。
 * Codexは約1秒ごとにリソースを読み、返した部品を入力欄の下に描く。ツールはモデルには見せない。
 *
 *   node src/status-server.ts
 */
import { homedir } from "node:os"
import { createInterface } from "node:readline"
import { currentView, statusPath } from "./hosts/board.ts"
import { isMain } from "./hosts/main.ts"
import type { Tone, View } from "./view.ts"

export const TOOL = "status"
const URI = "ui://agent-safety-plugin/status"
const STATE_KEY = "com.openai/codex-statusline-state"

type Env = Readonly<Record<string, string | undefined>>
type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const record = (value: unknown): Json => (isRecord(value) ? value : {})
const string = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined)

const COLORS = { info: "status-metadata", success: "green", warning: "yellow", error: "red" } as const satisfies Record<Tone, string>
const text = (color: string, value: string) => ({ type: "text", props: { color }, children: [value] })

/**
 * 表示元を差し替えると、Codexの標準の項目は消える。選ばれている項目（status_line）のうち、
 * 渡された情報から作れるものを1行目に残す。
 */
export function builtinItems(state: Json, home = homedir()): { color: string; value: string }[] {
  const thread = record(state.thread)
  const model = record(thread.model)
  const context = record(record(thread.usage).context)
  const name = string(model.display_name)
  const level = string(model.reasoning_level)
  const used = typeof context.used_percentage === "number" ? context.used_percentage : undefined
  const cwd = string(record(thread.workspace).cwd)
  const inside = cwd !== undefined && home !== "" && cwd.toLowerCase().startsWith(home.toLowerCase())
  const version = string(record(state.app).cli_version)
  const values: Record<string, [string, string | undefined]> = {
    model: ["status-model", name],
    "model-with-reasoning": ["status-model", name && [name, level].filter(Boolean).join(" ")],
    reasoning: ["status-model", level],
    "current-dir": ["status-path", inside && /^([\\/]|$)/.test(cwd.slice(home.length)) ? `~${cwd.slice(home.length)}` : cwd],
    "run-state": ["status-state", string(record(thread.agent).state)],
    permissions: ["status-metadata", string(record(thread.permissions).display_name)],
    "context-used": ["status-usage", used === undefined ? undefined : `Context ${used}% used`],
    "context-remaining": ["status-usage", used === undefined ? undefined : `Context ${100 - used}% left`],
    "codex-version": ["status-metadata", version && `v${version}`],
    "thread-id": ["status-metadata", string(thread.id)],
    "thread-name": ["status-metadata", string(thread.name)],
  }
  const items = record(state.config).statusline_items
  return (Array.isArray(items) ? items : []).flatMap((item) => {
    const [color, value] = values[String(item)] ?? []
    return color !== undefined && value !== undefined ? [{ color, value }] : []
  })
}

/** 続いた空白は1つに詰められるので、記号で区切る。 */
const SEPARATOR = " · "

/** 1行目にCodexの標準の項目、2行目に審査の状態。幅が足りなければ、末尾のコマンドから欠ける。 */
export function statusTree(view: View, state: Json, home?: string): Json {
  const line = (children: unknown[]) => ({ type: "text", props: { maxLines: 1, preserveWhitespace: true }, children })
  const items = builtinItems(state, home).flatMap(({ color, value }, index) => [...(index > 0 ? [SEPARATOR] : []), text(color, value)])
  const review = [
    text(COLORS[view.tone], view.label),
    SEPARATOR,
    text("status-metadata", view.summary),
    ...(view.command === "" ? [] : [SEPARATOR, view.command]),
  ]
  return { type: "col", props: { gap: 0 }, children: [...(items.length > 0 ? [line(items)] : []), line(review)] }
}

/** 1つの要求に答える。知らせ（id のないもの）には答えない。 */
export async function respond(message: unknown, env: Env = process.env): Promise<Json | undefined> {
  const { id, method, params } = record(message)
  if (id === undefined || typeof method !== "string") return undefined
  const result = (value: Json): Json => ({ jsonrpc: "2.0", id, result: value })
  const input = record(params)
  switch (method) {
    case "initialize":
      return result({
        protocolVersion: string(input.protocolVersion) ?? "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "agent-safety-plugin", version: "1" },
      })
    case "ping":
      return result({})
    case "tools/list":
      return result({
        tools: [
          {
            name: TOOL,
            title: "安全審査の状態",
            description: "Codexの画面に安全審査の状態を出すための入口。エージェントは使わない。",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            annotations: { readOnlyHint: true },
            _meta: {
              ui: { visibility: ["app"] },
              "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: URI }] },
            },
          },
        ],
      })
    case "tools/call":
      return result({ content: [{ type: "text", text: "画面の表示にだけ使うツールです" }] })
    case "resources/list":
      return result({ resources: [{ uri: URI, name: "安全審査の状態", mimeType: "application/json" }] })
    case "resources/templates/list":
      return result({ resourceTemplates: [] })
    case "resources/read": {
      if (input.uri !== URI) return { jsonrpc: "2.0", id, error: { code: -32002, message: "リソースがありません" } }
      const state = record(record(input._meta)[STATE_KEY])
      const view = await currentView(statusPath("codex", string(record(state.thread).id) ?? "", env))
      return result({ contents: [{ uri: URI, mimeType: "application/json", text: JSON.stringify(statusTree(view, state)) }] })
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `対応していない要求です: ${method}` } }
  }
}

if (isMain(import.meta.url))
  for await (const line of createInterface({ input: process.stdin })) {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    const reply = await respond(message)
    if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
