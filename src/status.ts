import { redact } from "./redact.ts"
import type { Effect } from "./types.ts"

/** 画面へ知らせる、1つの審査の状態。サーバー側とCLI側で共有する。 */
export interface Status {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  /** 秘匿処理をして、1行に縮めたコマンド。 */
  readonly command: string
  readonly state: "reviewing" | Effect
  readonly mode: "enforce" | "observe"
  /** 審査中は今の段、終わったら判定の理由。 */
  readonly reason: string
  readonly source: "" | "rule" | "model" | "failure"
  readonly elapsedMs: number
}

const text = { type: "string" } as const

/** 状態の通知。実行時の依存を増やさないよう、Rpc.define は使わず値だけを書く。 */
export const STATUS_RPC = {
  id: "agent-safety-plugin",
  methods: {},
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          id: text,
          sessionID: text,
          action: text,
          command: text,
          state: { type: "string", enum: ["reviewing", "allow", "ask", "deny"] },
          mode: { type: "string", enum: ["enforce", "observe"] },
          reason: text,
          source: { type: "string", enum: ["", "rule", "model", "failure"] },
          elapsedMs: { type: "number" },
        },
        required: ["id", "sessionID", "action", "command", "state", "mode", "reason", "source", "elapsedMs"],
        additionalProperties: false,
      },
    },
  },
} as const

const STATES: readonly unknown[] = STATUS_RPC.events.changed.schema.properties.state.enum
const MODES: readonly unknown[] = STATUS_RPC.events.changed.schema.properties.mode.enum
const SOURCES: readonly unknown[] = STATUS_RPC.events.changed.schema.properties.source.enum

/** 版の違うサーバーからの知らせなど、形の合わないものを表示に入れない。 */
export function isStatus(value: unknown): value is Status {
  if (typeof value !== "object" || value === null) return false
  const item = value as Record<string, unknown>
  return (
    ["id", "sessionID", "action", "command", "reason"].every((key) => typeof item[key] === "string") &&
    STATES.includes(item.state) &&
    MODES.includes(item.mode) &&
    SOURCES.includes(item.source) &&
    typeof item.elapsedMs === "number" &&
    Number.isFinite(item.elapsedMs)
  )
}

const MAX_COMMAND = 300
/** 表示のために伏せる範囲。表示する先頭の300文字より、秘密の長さ（秘密鍵で数千字）だけ広く取る。 */
const DISPLAY_SOURCE = 20_000

/** 画面に出すコマンド。伏せてから縮める（先に切ると、途中で切れた秘密が規則に当たらず残る）。 */
export const displayCommand = (content: string) => oneLine(redact(content.slice(0, DISPLAY_SOURCE)))

/** 制御文字で画面を崩さないよう、1行の表示用の文字列にする。 */
export function oneLine(value: string): string {
  const flat = value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim()
  if (flat.length <= MAX_COMMAND) return flat
  // 絵文字などを途中で割らないよう、文字の単位で切る。
  const chars = [...flat]
  return chars.length > MAX_COMMAND ? `${chars.slice(0, MAX_COMMAND).join("")}…` : flat
}
