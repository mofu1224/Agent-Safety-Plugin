/**
 * Claude Codeの statusLine。標準入力の会話の情報を読み、審査の状態を1行で返す。
 *
 *   node src/statusline.ts
 */
import { currentView, statusPath } from "./hosts/board.ts"
import { isMain, readJsonStdin } from "./hosts/main.ts"
import { fit, textWidth, type Tone, type View } from "./view.ts"

/** 端末の配色に従うよう、基本の16色だけを使う。 */
const COLORS = { info: "90", success: "32", warning: "33", error: "31" } as const satisfies Record<Tone, string>
const paint = (code: string, text: string) => (text === "" ? "" : `\u001b[${code}m${text}\u001b[0m`)

/** Claude Codeが左右に付ける余白。 */
const MARGIN = 4
const GAP = "  "

/** 左に状態と理由とコマンド、右端に件数。狭ければコマンド、件数の順に省く。 */
export function statusLine(view: View, columns: number): string {
  const width = Math.max(10, columns - MARGIN)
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

async function main(): Promise<void> {
  const input = await readJsonStdin()
  // 会話が分からなければ何も出さない（エラーにすると、Claude Codeの表示が乱れる）。
  const session_id = typeof input === "object" && input !== null ? (input as { session_id?: unknown }).session_id : undefined
  if (typeof session_id !== "string" || session_id === "") return
  const columns = Number(process.env.COLUMNS)
  const view = await currentView(statusPath("claude", session_id))
  process.stdout.write(`${statusLine(view, columns > 0 ? columns : 80)}\n`)
}

if (isMain(import.meta.url))
  await main().catch((error: unknown) => {
    process.stderr.write(`[agent-safety-plugin] 審査の表示を出せません: ${String(error)}\n`)
    process.exitCode = 1
  })
