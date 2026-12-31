/**
 * Claude Code・Antigravity CLI（agy）の statusLine。標準入力の会話の情報を読み、審査の状態を1行で返す。
 *
 *   node src/statusline.ts [claude|agy] [agent-safety-plugin]
 */
import { currentView, statusPath } from "./hosts/board.ts"
import { isMain, readJsonStdin } from "./hosts/main.ts"
import { isRecord } from "./json.ts"
import { fit, textWidth, type Tone, type View } from "./view.ts"

/** 端末の配色に従うよう、基本の16色だけを使う。 */
const COLORS = { info: "90", success: "32", warning: "33", error: "31" } as const satisfies Record<Tone, string>
const paint = (code: string, text: string) => (text === "" ? "" : `\u001b[${code}m${text}\u001b[0m`)

/** CLIが左右に付ける余白。 */
const MARGIN = 4
const GAP = "  "
const DEFAULT_COLUMNS = 80
// 外から受け取る端末幅で、表示用の空白を無制限に作らない。
const MAX_COLUMNS = 4096
const terminalColumns = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.min(MAX_COLUMNS, Math.floor(value))
    : undefined

/** 左に状態と理由とコマンド、右端に件数。狭ければコマンド、件数の順に省く。 */
export function statusLine(view: View, columns: number): string {
  const width = Math.max(1, (terminalColumns(columns) ?? DEFAULT_COLUMNS) - MARGIN)
  const right = textWidth(view.summary)
  const room = width - right - GAP.length
  if (room < 12) return paint(COLORS[view.tone], fit(view.label, width))
  const limit = view.command === "" ? room : Math.min(room, Math.max(Math.floor(width * 0.55), room - textWidth(view.command) - GAP.length))
  const label = fit(view.label, limit)
  const rest = room - textWidth(label) - GAP.length
  const command = rest >= 8 && view.command !== "" ? `${GAP}${fit(view.command, rest)}` : ""
  const pad = " ".repeat(Math.max(0, room - textWidth(label) - textWidth(command)))
  return `${paint(COLORS[view.tone], label)}${command}${pad}${GAP}${paint("2", view.summary)}`
}

type StatusHost = "claude" | "agy"

export async function renderStatusInput(
  input: unknown,
  hostArg?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  now = Date.now(),
): Promise<string | undefined> {
  if (!isRecord(input)) return undefined
  const host: StatusHost =
    hostArg === "agy" || hostArg === "claude"
      ? hostArg
      : input.product === "antigravity"
        ? "agy"
        : "claude"
  const rawId =
    typeof input.conversation_id === "string" && input.conversation_id !== ""
      ? input.conversation_id
      : typeof input.session_id === "string" && input.session_id !== ""
        ? input.session_id
        : ""
  // 会話が始まる前の Antigravity CLI では conversation_id が空になる。起動直後から「まだ審査なし」を出す。
  const hasAgyPayload = host === "agy" && (input.product === "antigravity" || "conversation_id" in input || "session_id" in input)
  if (rawId === "" && !hasAgyPayload) return undefined
  const columns = terminalColumns(input.terminal_width) ?? terminalColumns(Number(env.COLUMNS)) ?? DEFAULT_COLUMNS
  const view = await currentView(statusPath(host, rawId || "__pending__", env), now)
  return statusLine(view, columns)
}

async function main(argv: readonly string[]): Promise<void> {
  const hostArg = argv[0] === "agy" || argv[0] === "claude" ? argv[0] : undefined
  const line = await renderStatusInput(await readJsonStdin(), hostArg)
  if (line !== undefined) process.stdout.write(`${line}\n`)
}

if (isMain(import.meta.url))
  await main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`[agent-safety-plugin] 審査の表示を出せません: ${String(error)}\n`)
    process.exitCode = 1
  })
