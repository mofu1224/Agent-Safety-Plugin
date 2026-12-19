/**
 * ユーザーの発言の形で届く文から、CLIやホストが差し込んだ部分を除く。
 * 差し込まれた文の中の指示や「承認しました」を、ユーザーの承認とみなさないため。
 *
 * 開始札の中身は読まない。`command="…"` に > や引用符がそのまま入り、札の終わりを見分けられないことがある。
 */

/** コマンドの出力や別のエージェントの文を包む札。中身に同じ終了札を書かれることがあるので、最後の終了札までを除く。 */
const RESULTS = ["task-notification", "background-result", "teammate-message", "conversation-checkpoint", "shell"]
/** ホストの知らせを包む札。間にユーザーの発言が挟まることがあるので、最初の終了札までを除く。 */
const NOTICES = ["system-update", "system-reminder"]
/** 貼り付け。終了札に開始札と同じ番号が付くときは、番号の合う終了札までを除く。 */
const PASTED = ["pasted_content"]

/** `<shell>` は利用者も書くので、ホストが付ける番号のあるものだけ。 */
const open = (names: readonly string[]) =>
  new RegExp(names.map((name) => (name === "shell" ? "<(shell)(?=\\s+id=)" : `<(${name})(?=[\\s>])`)).join("|"), "gi")
const PASTED_OPEN = open([...NOTICES, ...PASTED])
const ALL_OPEN = open([...RESULTS, ...NOTICES, ...PASTED])

interface Closing {
  readonly start: number
  readonly end: number
  readonly tag: string
}

/** 終了札（`</name …>`）の並び。札の中は200文字まで。 */
const closings = (text: string, name: string): Closing[] =>
  [...text.matchAll(new RegExp(`</${name}(?=[\\s>])[^<>]{0,200}>`, "gi"))].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    tag: match[0],
  }))

/**
 * 差し込まれた部分を、左から順に置き換える。終了札が無ければ、末尾までを除く。
 * 前へ戻らないので、札が大量に並ぶ長い発言でも時間は長さに比例する。
 */
function strip(text: string, opening: RegExp, replacement: (name: string) => string): string {
  const ends = new Map<string, { readonly list: Closing[]; next: number }>()
  let out = ""
  let at = 0
  opening.lastIndex = 0
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const start = match.index
    const name = match.slice(1).find((value) => value !== undefined)?.toLowerCase() ?? ""
    const found = ends.get(name) ?? { list: closings(text, name), next: 0 }
    ends.set(name, found)
    const { list } = found
    while (found.next < list.length && (list[found.next] as Closing).start < start) found.next++
    let end = RESULTS.includes(name) ? list.at(-1) : list[found.next]
    if (PASTED.includes(name)) {
      const id = /^[^<>]{0,200}?\bid\s*=\s*["']?([\w-]+)/.exec(text.slice(start + 1, start + 300))?.[1]
      if (id !== undefined) {
        let index = found.next
        while (index < list.length && !(list[index] as Closing).tag.includes(id)) index++
        // 番号の合う終了札が無ければ、貼り付けの中に書かれた札とみなして、最後の終了札までを除く。
        end = list[index] ?? list.at(-1)
      }
    }
    out += text.slice(at, start) + replacement(name)
    at = end !== undefined && end.start > start ? end.end : text.length
    opening.lastIndex = at
  }
  return out + text.slice(at)
}

/** 知らせと貼り付けを除く。あったことは残す。 */
export const stripPasted = (text: string) => strip(text, PASTED_OPEN, () => "<OMITTED>").trim()

/** Claude Codeの記録で、発言の形で差し込まれるものをすべて除く。貼り付けだけは、あったことを残す。 */
export const stripNotices = (text: string) =>
  strip(text, ALL_OPEN, (name) => (PASTED.includes(name) ? "<OMITTED>" : "")).trim()
