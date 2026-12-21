/**
 * 審査の状態の表示を、Claude Code（settings.json の statusLine）・Codex（config.toml の [tui] status_line_provider）・
 * Antigravity CLI（settings.json の statusLine）に登録する。
 * ほかの表示を選んでいる人の設定は上書きしない。
 */
import { isDeepStrictEqual } from "node:util"
import { applyEdits, modify, parse as parseJson, type ParseError } from "jsonc-parser"
import { parse as parseToml } from "smol-toml"
import { TOOL } from "../src/status-server.ts"
import { isRecord, record, type Json } from "../src/json.ts"
import { portablePath, windowsShortName, type ShortName } from "./settings.ts"

export interface StatusChange {
  readonly text: string
  /** 利用者がほかの表示を選んでいたので、登録しなかった。 */
  readonly kept: boolean
}

/** 登録の入れ替えと削除に使う目印。プログラムは読まない。 */
const MARK = "agent-safety-plugin"
export const CODEX_SERVER = "agent-safety-status"

/**
 * Claude Codeの statusLine のコマンド。WindowsではGit Bash（なければPowerShell）で動くので、
 * どちらでも同じ意味になる書き方にする。Windowsでは引用符を使わず、空白などを含むフォルダは 8.3 形式の短い名前にする
 * （PATH の node に頼らない）。それ以外では、区切りは /、空白などは一重引用符で囲む。
 */
export function claudeCommand(
  node: string,
  script: string,
  platform: NodeJS.Platform = process.platform,
  shortName: ShortName = windowsShortName,
): string {
  if (platform === "win32") return `${portablePath(node, shortName)} ${portablePath(script, shortName)} ${MARK}`
  const slashed = (path: string) => path.replaceAll("\\", "/")
  const plain = (path: string) => /^[\w./:@+-]+$/.test(path)
  if (script.includes("'")) throw new Error("配置先のパスに ' があるため、表示を登録できません")
  // 引用符で囲んだ文字列は、PowerShellではコマンドにならない。囲む必要があるなら PATH の node を使う。
  const program = plain(slashed(node)) ? slashed(node) : "node"
  return `${program} ${plain(slashed(script)) ? slashed(script) : `'${slashed(script)}'`} ${MARK}`
}

/** command が undefined なら外す。 */
export function changeClaudeStatus(original: string, command: string | undefined): StatusChange {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  const text = original.slice(bom.length).trim() === "" ? "{}" : original.slice(bom.length)
  const errors: ParseError[] = []
  const settings: unknown = parseJson(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(settings)) throw new Error("設定ファイルを読めません（JSON・JSONCの誤り）")
  const current = settings.statusLine
  const ours = new RegExp(`statusline\\.ts'? ${MARK}$`).test(String(record(current).command))
  if (current !== undefined && !ours) return { text: original, kept: command !== undefined }
  if (command === undefined && current === undefined) return { text: original, kept: false }
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  "
  const formattingOptions = {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 1 : indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  // 審査の経過も見えるよう、1秒ごとに読み直す。
  const value = command === undefined ? undefined : { type: "command", command, refreshInterval: 1 }
  if (isDeepStrictEqual(current, value)) return { text: original, kept: false }
  return { text: bom + applyEdits(text, modify(text, ["statusLine"], value, { formattingOptions })), kept: false }
}

/**
 * Antigravity CLI（agy）の statusLine のコマンド。Windowsでは cmd /c、macOS・Linuxでは sh -c で動く。
 * Windowsでは引用符を使わず、空白などを含むフォルダは 8.3 形式の短い名前にする。
 */
export function agyCommand(
  node: string,
  script: string,
  platform: NodeJS.Platform = process.platform,
  shortName: ShortName = windowsShortName,
): string {
  if (platform === "win32") return `${portablePath(node, shortName)} ${portablePath(script, shortName)} agy ${MARK}`
  const slashed = (path: string) => path.replaceAll("\\", "/")
  const plain = (path: string) => /^[\w./:@+-]+$/.test(path)
  if (script.includes("'")) throw new Error("配置先のパスに ' があるため、表示を登録できません")
  const program = plain(slashed(node)) ? slashed(node) : "node"
  return `${program} ${plain(slashed(script)) ? slashed(script) : `'${slashed(script)}'`} agy ${MARK}`
}

/** Antigravity CLIの settings.json の statusLine を登録（外す）。標準の表示を残すため stack_with_default を有効にする。 */
export function changeAgyStatus(original: string, command: string | undefined): StatusChange {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  const text = original.slice(bom.length).trim() === "" ? "{}" : original.slice(bom.length)
  const errors: ParseError[] = []
  const settings: unknown = parseJson(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(settings)) throw new Error("設定ファイルを読めません（JSON・JSONCの誤り）")
  const current = settings.statusLine
  const currentCommand = typeof current === "string" ? current : record(current).command
  const ours = new RegExp(`statusline\\.ts'? agy ${MARK}$`).test(String(currentCommand))
  if (current !== undefined && !ours) return { text: original, kept: command !== undefined }
  if (command === undefined && current === undefined) return { text: original, kept: false }
  const indent = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  "
  const formattingOptions = {
    insertSpaces: !indent.startsWith("\t"),
    tabSize: indent.startsWith("\t") ? 1 : indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  }
  const value =
    command === undefined
      ? undefined
      : { type: "command", command, enabled: true, stack_with_default: true }
  if (isDeepStrictEqual(current, value)) return { text: original, kept: false }
  return { text: bom + applyEdits(text, modify(text, ["statusLine"], value, { formattingOptions })), kept: false }
}

export interface CodexServer {
  readonly node: string
  readonly script: string
  /** CodexはMCPサーバーに環境変数を渡さないので、記録の場所を変えているときだけ書く。 */
  readonly stateHome?: string | undefined
}

/** server が undefined なら外す。書式とコメントを残すため、文字列のまま書き換え、結果を解析して確かめる。 */
export function changeCodexStatus(original: string, server: CodexServer | undefined): StatusChange {
  const bom = original.startsWith("\uFEFF") ? "\uFEFF" : ""
  // 改行は行ごとに残す（CRLFとLFが混ざったファイルを一方にそろえると、複数行の文字列の値が変わり、書き換えを止めてしまう）。
  // 足す行には、多いほうの改行を使う。
  const crlf = original.match(/\r\n/g)?.length ?? 0
  const lf = (original.match(/\n/g)?.length ?? 0) - crlf
  const cr = crlf > lf ? "\r" : ""
  const read = (text: string): Json => {
    try {
      return parseToml(text) as Json
    } catch (error) {
      throw new Error(`config.toml を読めません: ${String((error as Error).message).split("\n")[0]}`)
    }
  }
  const source = original.slice(bom.length)
  const before = read(source)
  const selected = record(before.tui).status_line_provider
  if (server && selected !== undefined && record(selected).server !== CODEX_SERVER) return { text: original, kept: true }

  // 各行の末尾の \r は、その行に残したまま扱う（判定は trimEnd した行で行う）。
  let lines = source.split("\n")
  /** 足す行。 */
  const added = (line: string) => line + cr
  const header = `[mcp_servers.${CODEX_SERVER}]`
  const start = lines.findIndex((line) => line.trim() === header)
  /** 利用者が登録の表に足した項目（enabled・startup_timeout_sec など）。入れ直しても残す。 */
  let kept: string[] = []
  if (start >= 0) {
    const next = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line))
    let end = next < 0 ? lines.length : next
    // 次の表の前に書かれたコメントは、利用者のものとして残す。
    while (end > start + 1 && /^\s*(#.*)?$/.test((lines[end - 1] ?? "").trimEnd())) end--
    kept = lines.slice(start + 1, end).filter((line) => /^\s*[\w-]+\s*=/.test(line) && !/^\s*(command|args|env)\s*=/.test(line))
    while (end < lines.length && lines[end]?.trim() === "") end++
    // 登録のときに前へ入れた空行も外す。
    const from = start > 0 && lines[start - 1]?.trim() === "" ? start - 1 : start
    const tail = lines.slice(end)
    lines = [...lines.slice(0, from), ...(tail.length > 0 ? [added(""), ...tail] : [""])]
  }
  lines = lines.filter((line) => !(line.trim().startsWith("status_line_provider") && line.includes(`"${CODEX_SERVER}"`)))

  const tui = lines.findIndex((line) => /^\s*\[\s*tui\s*\]\s*(#.*)?$/.test(line.trimEnd()))
  if (!server && tui >= 0) {
    // 登録のときに足した [tui] が空になったら、見出しも外す。
    const next = lines.findIndex((line, index) => index > tui && /^\s*\[/.test(line))
    const end = next < 0 ? lines.length : next
    if (lines.slice(tui + 1, end).every((line) => line.trim() === "")) {
      const from = tui > 0 && lines[tui - 1]?.trim() === "" ? tui - 1 : tui
      lines.splice(from, end - from, ...(from === 0 ? [] : [end < lines.length ? added("") : ""]))
    }
  }

  if (server) {
    const value = (text: string) => JSON.stringify(text)
    const provider = `status_line_provider = { server = ${value(CODEX_SERVER)}, tool = ${value(TOOL)} }`
    if (tui >= 0) lines.splice(tui + 1, 0, added(provider))
    while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop()
    // 最後の行に改行が無ければ、足す前に付ける。
    const last = lines.length - 1
    if (last >= 0 && cr && !lines[last]?.endsWith("\r")) lines[last] += "\r"
    if (tui < 0) lines.push(...(lines.length > 0 ? [added("")] : []), added("[tui]"), added(provider))
    lines.push(added(""), added(header), added(`command = ${value(server.node)}`), added(`args = [${value(server.script)}]`))
    if (server.stateHome) lines.push(added(`env = { XDG_STATE_HOME = ${value(server.stateHome)} }`))
    lines.push(...kept, "")
  }

  const text = lines.join("\n")
  const after = read(text)
  if (!isDeepStrictEqual(without(after), without(before)))
    throw new Error("config.toml のほかの設定に影響する形なので、書き換えませんでした。手動で登録してください")
  // 残した項目が、元と同じ値で読めること（複数行にわたる値などは、ここで止める）。
  const extras = (config: Json) => {
    const { command: _command, args: _args, env: _env, ...rest } = record(record(config.mcp_servers)[CODEX_SERVER])
    return rest
  }
  if (server && start >= 0 && !isDeepStrictEqual(extras(after), extras(before)))
    throw new Error(`config.toml の [mcp_servers.${CODEX_SERVER}] に足した項目を残せない形です。手動で変更してください`)
  const registered = record(record(after.mcp_servers)[CODEX_SERVER]).command
  const chosen = record(record(after.tui).status_line_provider).server
  if (server ? registered !== server.node || chosen !== CODEX_SERVER : registered !== undefined || chosen === CODEX_SERVER)
    throw new Error("config.toml の形を判別できません。手動で変更してください")
  return { text: isDeepStrictEqual(after, before) ? original : bom + text, kept: false }
}

/** このプラグインの登録を除いた設定。空になった表は、無いものとして比べる。 */
function without(config: Json): Json {
  const servers = { ...record(config.mcp_servers) }
  delete servers[CODEX_SERVER]
  const tui = { ...record(config.tui) }
  if (record(tui.status_line_provider).server === CODEX_SERVER) delete tui.status_line_provider
  const { mcp_servers: _servers, tui: _tui, ...rest } = config
  return {
    ...rest,
    ...(Object.keys(servers).length > 0 ? { mcp_servers: servers } : {}),
    ...(Object.keys(tui).length > 0 ? { tui } : {}),
  }
}
