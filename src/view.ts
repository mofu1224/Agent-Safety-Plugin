import { oneLine, type Status } from "./status.ts"

/** CLIの表示の組み立て。画面の部品から切り離し、単体で試せるようにする。 */

/** 終了の知らせを受け取れなかった審査を、残り続けさせない。審査の制限時間の上限より長い。 */
export const STALE_MS = 65_000

export interface Active extends Status {
  readonly since: number
}

export interface Board {
  readonly active: readonly Active[]
  readonly last: Status | undefined
  /** last を受け取った時刻。 */
  readonly lastAt?: number
  readonly counts: { readonly allow: number; readonly ask: number; readonly deny: number }
}

export const EMPTY: Board = { active: [], last: undefined, counts: { allow: 0, ask: 0, deny: 0 } }

/** 1つの知らせを反映する。 */
export function update(board: Board, status: Status, now: number): Board {
  const active = board.active.filter((item) => item.id !== status.id && now - item.since < STALE_MS)
  if (status.state === "reviewing") {
    // 次の段へ進んでも、経過時間は最初から数える。
    const since = board.active.find((item) => item.id === status.id)?.since ?? now
    return { ...board, active: [...active, { ...status, since }] }
  }
  return { active, last: status, lastAt: now, counts: { ...board.counts, [status.state]: board.counts[status.state] + 1 } }
}

/** 長く起動したままでも増え続けないよう、覚えておく会話の数。 */
export const MAX_BOARDS = 50

/** 会話ごとの表示に1つの知らせを反映する。新しい会話が増えたら、最も古く更新された会話を忘れる。 */
export function updateBoards(
  boards: Readonly<Record<string, Board>>,
  root: string,
  status: Status,
  now: number,
): Readonly<Record<string, Board>> {
  const { [root]: board = EMPTY, ...others } = boards
  const kept = Object.entries(others).slice(-(MAX_BOARDS - 1))
  return Object.fromEntries([...kept, [root, update(board, status, now)]])
}

export type Tone = "info" | "success" | "warning" | "error"

export interface View {
  readonly tone: Tone
  /** 状態と理由。 */
  readonly label: string
  readonly command: string
  /** 会話の中での件数。 */
  readonly summary: string
}

/** 時間は長さに応じて ms・s・m で出す。1秒未満は ms、1分未満は s（小数1桁）、それ以上は m と s。 */
export function duration(ms: number): string {
  const value = Math.max(0, Number.isFinite(ms) ? ms : 0)
  // 繰り上がりで「1000ms」「60.0s」と出さないよう、丸めた値で単位を選ぶ。
  if (Math.round(value) < 1000) return `${Math.round(value)}ms`
  const tenths = Math.round(value / 100)
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`
  const total = Math.round(value / 1000)
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`
}
// 操作の名前も、制御文字で画面を崩さないよう1行にする。
const name = (status: Status) => (status.action === "shell" ? status.command : `${oneLine(status.action)} ${status.command}`)

/** 状態の記号と名前。件数の表示にも同じ名前を使う。 */
export const STATE_LABELS = {
  reviewing: { mark: "◌", name: "審査中", tone: "info" },
  allow: { mark: "✓", name: "許可", tone: "success" },
  deny: { mark: "✗", name: "拒否", tone: "error" },
  ask: { mark: "?", name: "要確認", tone: "warning" },
} as const satisfies Record<Status["state"], { mark: string; name: string; tone: Tone }>

/** どの状態も「記号 状態 理由 時間」の順に並べる。固定規則はモデルを通さないため時間を出さない。 */
function label(status: Status, elapsedMs: number, others = ""): { tone: Tone; label: string } {
  const { mark, name: state, tone } = STATE_LABELS[status.state]
  const observed = status.mode === "observe" && status.state !== "reviewing" ? "（観察のみ）" : ""
  const time = status.source === "rule" ? "" : ` ${duration(elapsedMs)}`
  return { tone, label: `${mark} ${state}${observed} ${status.reason}${others}${time}` }
}

/**
 * 描き直しを続けるか。最後に描いた時刻で決める（今の時刻で決めると、時計の進みが遅れたときに
 * 古くなった審査を「中断」へ切り替える前に止まり、「審査中」のまま残る）。
 */
export const needsTick = (board: Board, renderedAt: number) =>
  board.active.some((item) => renderedAt - item.since < STALE_MS)

/** 表示する内容。まだ何もなければ undefined。 */
export function render(board: Board, now: number): View | undefined {
  const { allow, ask, deny } = board.counts
  const summary = [
    `${STATE_LABELS.allow.name}${allow}`,
    `${STATE_LABELS.deny.name}${deny}`,
    `${STATE_LABELS.ask.name}${ask}`,
  ].join(" ")
  const active = board.active.filter((item) => now - item.since < STALE_MS)
  const current = active.at(-1)
  if (current) {
    const others = active.length > 1 ? `（ほか${active.length - 1}件）` : ""
    return { ...label(current, now - current.since, others), command: name(current), summary }
  }
  // フックが打ち切られたなどで結果が届かなかった審査は、前の結果に戻さず、中断したと示す。
  const lost = board.active.at(-1)
  if (lost && (!board.last || lost.since >= (board.lastAt ?? 0)))
    return { tone: "warning", label: `${STATE_LABELS.ask.mark} 中断 審査の結果が届きません`, command: name(lost), summary }
  return board.last && { ...label(board.last, board.last.elapsedMs), command: name(board.last), summary }
}

interface Rgb {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly a?: number
}

const STRENGTH = 0.22
/** 灰色は、隣り合う入力欄の灰色と見分けられる濃さにする。 */
export const GRAY_STRENGTH = 0.42

/** 文字が読める薄さの背景色。状態の色を、画面の背景に少しだけ混ぜる。 */
export function tint(color: Rgb, background: Rgb, mode: "dark" | "light", strength = STRENGTH): string {
  // 背景が透明なテーマでは、明暗から推定する。
  const plain = mode === "dark" ? 0.08 : 0.97
  const base = background.a === 0 ? { r: plain, g: plain, b: plain } : background
  const mix = (from: number, to: number) =>
    Math.round(Math.min(1, Math.max(0, from + (to - from) * strength)) * 255)
      .toString(16)
      .padStart(2, "0")
  return `#${mix(base.r, color.r)}${mix(base.g, color.g)}${mix(base.b, color.b)}`
}
/** 1文字の表示幅。結合文字（アクセント、異体字セレクタ）と幅のない文字は0桁、全角と絵文字は2桁。 */
const charWidth = (char: string) =>
  /^[\p{M}\p{Cf}]$/u.test(char)
    ? 0
    : /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18aff}\u{1b000}-\u{1b2ff}\u{1f200}-\u{1f2ff}\u{20000}-\u{3fffd}]|\p{Extended_Pictographic}/u.test(char)
      ? 2
      : 1
// 結合された絵文字は、構成するコードポイントの幅の合計ではなく、1つの表示単位として扱う。
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const clusterWidth = (cluster: string): number => {
  if (/^[#*0-9]\uFE0F?\u20E3$/u.test(cluster)) return 2
  if (/^\p{Regional_Indicator}{2}$/u.test(cluster)) return 2
  if (/\p{Extended_Pictographic}/u.test(cluster) && /[\uFE0F\u200D]|\p{Emoji_Modifier}/u.test(cluster)) return 2
  return [...cluster].reduce((sum, char) => sum + charWidth(char), 0)
}

/** 表示幅。全角と連結された絵文字は2桁として数える。 */
export function textWidth(value: string): number {
  let width = 0
  for (const { segment } of graphemes.segment(value)) width += clusterWidth(segment)
  return width
}

/** 表示幅に収める。結合文字や絵文字を途中で割らない。 */
export function fit(value: string, width: number): string {
  if (textWidth(value) <= width) return value
  let used = 0
  let output = ""
  for (const { segment } of graphemes.segment(value)) {
    const size = clusterWidth(segment)
    if (used + size > width - 1) return width > 0 ? `${output}…` : ""
    used += size
    output += segment
  }
  return output
}
