/**
 * Claude Code・Codex CLI・Antigravity CLIのフックの入口。標準入力のJSONを審査し、判定を標準出力へ返す。
 *
 *   node src/hook.ts claude [--config <設定ファイル>]
 *   node src/hook.ts codex  [--config <設定ファイル>]
 *   node src/hook.ts agy    [--config <設定ファイル>]
 *
 * 審査の中身（固定規則と2段の審査）はOpenCodeのプラグインと同じ。モデルのAPIは直接呼ぶ。
 * どの失敗でも、無審査で通す答えは返さない。
 */
import { createHash, randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"
import { Audit, auditPath } from "./audit.ts"
import { DEFAULT_ACTIONS, matchesAction, parseConfig } from "./config.ts"
import { redact } from "./redact.ts"
import { describe, explain, failure, message, review, STAGE_LABELS, TOO_LONG, type ReviewDeps } from "./review.ts"
import { insideWorkspace, isProtectedEdit } from "./safe/paths.ts"
import { displayCommand, oneLine, type Status } from "./status.ts"
import { textDecisions } from "./text.ts"
import type { Effect, Verdict } from "./types.ts"
import { directApis, type DirectApis } from "./hosts/api.ts"
import { methodsPath, readMethod, recentVerdict, saveMethod, StatusLog, statusPath, type Recorded } from "./hosts/board.ts"
import { isRecord } from "./json.ts"
import { HOSTS, readHookInput, toTarget, type Host, type HookInput, type Target } from "./hosts/input.ts"
import { isMain, readJsonStdin } from "./hosts/main.ts"
import { configPath, loadSettings } from "./hosts/settings.ts"
import { transcriptReader } from "./hosts/transcript.ts"
import { loadClaudeAskRules, loadCodexPromptRules, matchesClaudeRule, matchesCodexRule } from "./user-rules.ts"

export interface HookOptions {
  readonly configPath?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  /** 試験で、APIの代わりに使う。 */
  readonly apis?: (providers: Parameters<typeof directApis>[0]) => DirectApis
}

/** フックへ返すJSON。undefined は「判断しない」（各CLIの通常の権限の流れに任せる）。 */
export type HookOutput = Record<string, unknown> | undefined

const isTarget = (actions: readonly string[], target: Target) =>
  matchesAction(actions, target.operation.action) &&
  // 通常の編集は審査しない。変更するファイルを読み取れない編集（形の変わった apply_patch など）は審査する。
  // 保護するファイルかは、書き方を変えたもの（.git\.\hooks、::$DATA、短い名前、リンクの先）も含めて見る。
  (target.operation.action !== "edit" ||
    target.resources.length === 0 ||
    target.resources.some((path) => isProtectedEdit(path, target.operation.directory)))

/** 人とのやりとりそのものの道具。許可の画面の前でも、人の代わりに答えない。 */
const INTERACTIVE: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode", "ask_question", "update_steps"])

/**
 * 審査の対象外の操作も審査して、人に尋ねずに決めるか。
 * Claude Code・Codexは PermissionRequest（計画中を除く）、Antigravity CLIは PreToolUse だけで審査する。
 */
const answersPrompt = (host: Host, input: HookInput) =>
  host === "agy"
    ? input.hook_event_name === "PreToolUse" && !INTERACTIVE.has(input.tool_name)
    : input.hook_event_name === "PermissionRequest" && !INTERACTIVE.has(input.tool_name) && input.permission_mode !== "plan"

const WORKSPACE_EDIT: Verdict = { effect: "allow", reason: "固定規則: 作業場所の中の編集", source: "rule" }

/** 画面に出す状態。Codexの PreToolUse は確認を返せず拒否になるので、実際の結果に合わせる。 */
const shown = (host: Host, event: string, effect: Effect): Effect =>
  host === "codex" && event === "PreToolUse" && effect === "ask" ? "deny" : effect

/** 通常の権限の流れに任せるときの応答。Antigravity CLIは空でなく allow を明示して委譲する。 */
const passthrough = (host: Host, event: string): HookOutput =>
  host === "agy" ? (event === "PreToolUse" ? { decision: "allow" } : {}) : undefined

/** 1回のフックの呼び出しを処理する。例外は投げない。 */
export async function handle(host: Host, raw: unknown, options: HookOptions = {}): Promise<HookOutput> {
  const env = options.env ?? process.env
  let input: HookInput
  try {
    input = readHookInput(raw, host)
  } catch (error) {
    // 読めた範囲でイベントを合わせる（違う名前で返すと、CLIに無視されることがある）。
    const named =
      host === "agy"
        ? "PreToolUse"
        : isRecord(raw) && raw.hook_event_name === "PermissionRequest"
          ? "PermissionRequest"
          : "PreToolUse"
    return respond(host, named, "ask", failure(describe(error)).reason)
  }
  const event = input.hook_event_name
  const start = performance.now()
  // Antigravity CLIのサブエージェントの審査も、元の会話の表示に出す。
  const displaySession = host === "agy" ? (input.root_session_id ?? input.session_id) : input.session_id
  const log = new StatusLog(statusPath(host, displaySession, env))
  let base: Pick<Status, "id" | "sessionID" | "action" | "command" | "mode"> | undefined
  const notify = (state: Status["state"], reason: string, source: Status["source"], extra: Partial<Recorded> = {}) => {
    if (base)
      log.write({
        ...base,
        state,
        reason: oneLine(redact(reason)),
        source,
        elapsedMs: Math.round(performance.now() - start),
        ...extra,
      })
  }
  /** 審査できなかったとき。 */
  const fail = (reason: string) => {
    const verdict = failure(reason)
    notify(shown(host, event, "ask"), verdict.reason, verdict.source)
    return respond(host, event, "ask", verdict.reason)
  }
  try {
    const target = toTarget(host, input, options.platform)
    const { operation } = target
    base = {
      id: randomUUID(),
      sessionID: input.session_id,
      action: operation.action,
      command: displayCommand(operation.content),
      mode: "enforce",
    }
    const loaded = await loadSettings(options.configPath ?? configPath(env))
    const parsed = loaded.ok ? parseConfig(loaded.settings.options) : ({ ok: false, error: loaded.error } as const)
    if (!parsed.ok) {
      // 設定の誤りでも、対象の操作は無審査で通さない（対象外なら通常の権限の流れに任せる）。
      if (!isTarget(DEFAULT_ACTIONS, target)) return passthrough(host, event)
      return fail(`設定の誤り（${parsed.error}）`)
    }
    const { config } = parsed
    // parsed.ok なら loaded.ok でもある（型を絞るためだけの確かめ。ここで通すことはない）。
    if (!loaded.ok) return fail("設定を読めません")
    // 審査の対象外の操作は、実行の前には各CLIの通常の流れに任せる。ただし許可の画面を代行できるときは、
    // 人に尋ねる代わりに審査して決める（人に尋ねるのは、審査で決められなかったときだけにする）。
    const targeted = isTarget(config.actions, target)
    if (!targeted && (!answersPrompt(host, input) || (host === "agy" && config.mode === "observe")))
      return passthrough(host, event)
    base = { ...base, mode: config.mode }
    const commands = [operation.content, ...operation.segments]
    async function keepPrompt() {
      if (!config.resolveAsk) return true
      // Antigravity CLIの auto_approve は、利用者が明示した Deny・Ask の規則をCLI自身が尊重する。
      if (host === "agy") return false
      // 計画中（plan）でも、シェルなどは審査で決める。編集と対象外の操作は、計画中の制限を越えないようCLIに任せる。
      if (input.permission_mode === "plan" && (!targeted || operation.action === "edit")) return true
      if (host === "claude") {
        const rules = await loadClaudeAskRules(input.cwd, env, options.platform)
        return !rules || rules.some(rule => matchesClaudeRule(rule, {
          tool: input.tool_name, input: input.tool_input, cwd: input.cwd, commands,
        }, env, options.platform))
      }
      if (operation.action !== "shell") return false
      const rules = await loadCodexPromptRules(input.cwd, env)
      return !rules || rules.some(rule => matchesCodexRule(rule, commands))
    }
    if (!targeted && config.mode === "enforce" && await keepPrompt()) return passthrough(host, event)
    const digest = digestOf(input.tool_name, operation)
    // 許可の画面が出る操作では、実行の前（PreToolUse）と画面の前（PermissionRequest）の2回呼ばれる。
    // 直前に同じ操作を許可していれば、審査も件数もくり返さない。
    if (event === "PermissionRequest" && config.mode === "enforce") {
      const earlier = await recentVerdict(log.path, digest, Date.now())
      if (earlier) return await keepPrompt() ? undefined : respond(host, event, "allow", earlier)
    }

    const apis = (options.apis ?? ((providers) => directApis(providers, env)))(loaded.settings.providers)
    // フックは呼ばれるたびに別のプロセスなので、auto で分かった方式をファイルに覚えておく。
    const methods = methodsPath(env)
    const model = modelName(config.model)
    const known = config.method === "auto" ? await readMethod(methods, model) : undefined
    const deps: ReviewDeps = {
      config,
      detected: known === undefined ? {} : { method: known },
      decisions: apis.decisions,
      text: textDecisions(apis.text),
      sessions: transcriptReader(host, input.transcript_path, input.session_id, input.root_session_id),
    }
    const reviewed =
      !targeted && operation.action === "edit" && insideWorkspace(target.resources, input.cwd)
        ? WORKSPACE_EDIT
        : await review(deps, input.session_id, operation, (stage) => notify("reviewing", STAGE_LABELS[stage], "", { digest, event }))
    // 長すぎて審査できないものは、対象外の操作なら拒否せず、これまでどおり人に尋ねる。
    const verdict = !targeted && reviewed === TOO_LONG ? failure("長すぎて審査できない操作") : reviewed
    if (deps.detected.method !== undefined && deps.detected.method !== known) await saveMethod(methods, model, deps.detected.method)
    const elapsedMs = Math.round(performance.now() - start)
    notify(config.mode === "observe" ? verdict.effect : shown(host, event, verdict.effect), explain(verdict), verdict.source, {
      digest,
      event,
    })
    if (config.audit)
      await new Audit(auditPath(env), config.auditCommands)
        .write({
          operation,
          verdict,
          mode: config.mode,
          model: modelName(config.model),
          original: event,
          elapsedMs,
          host,
        })
        .catch(() => {})
    if (config.mode === "observe") return passthrough(host, event)
    // 権限設定の ask を残すなら、許可は返さず、各CLIの通常の確認に任せる。
    if (verdict.effect === "allow" && await keepPrompt()) return passthrough(host, event)
    return respond(host, event, verdict.effect, explain(verdict))
  } catch (error) {
    return fail(describe(error))
  } finally {
    await log.flush()
  }
}

/** 同じ操作かを見分ける値。短い秘密を総当たりで確かめられないよう、伏せた後の内容から作る。 */
// 同じ文字列でも、ツールやシェルが違えば別の操作として扱う（Bash の許可を PowerShell に使い回さない）。
const digestOf = (tool: string, operation: { action: string; content: string; directory: string; shell?: string | undefined }) =>
  createHash("sha256")
    .update(`${tool}\n${operation.shell ?? ""}\n${operation.action}\n${operation.directory}\n${redact(operation.content)}`)
    .digest("hex")
    .slice(0, 32)

const modelName = (model: { providerID: string; id: string; variant?: string }) =>
  `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`

/** 判定を、各CLIのフックの出力の形にする。 */
export function respond(host: Host, event: string, effect: Effect, reason: string): HookOutput {
  if (host === "agy") {
    if (event !== "PreToolUse") return {}
    if (effect === "allow") return { decision: "auto_approve", reason }
    if (effect === "deny") return { decision: "deny", reason: message("deny", reason) }
    return { decision: "ask", reason: message("ask", reason) }
  }
  if (event === "PermissionRequest") {
    // 許可の画面を出す前の判断（どちらのCLIも同じ形）。要確認なら、そのまま人に尋ねる。
    if (effect === "ask") return undefined
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: effect === "allow" ? { behavior: "allow" } : { behavior: "deny", message: message("deny", reason) },
      },
    }
  }
  if (event !== "PreToolUse") return undefined
  if (host === "claude")
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: effect,
        permissionDecisionReason: effect === "allow" ? reason : message(effect, reason),
      },
    }
  // Codexの PreToolUse は許可と確認を返せない。許可は通常の流れに任せ、確認は拒否にする
  // （確認を返すとフックの失敗とみなされ、そのまま実行されるため）。
  if (effect === "allow") return undefined
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        effect === "deny"
          ? message("deny", reason)
          : `${message("ask", reason)}。Codexでは確認の画面を出せないため、実行を止めました。必要な操作なら、対象と影響を示して会話でユーザーの承認を得てから、もう一度実行してください。`,
    },
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const host = argv[0] as Host
  const at = argv.indexOf("--config")
  const config = at >= 0 ? argv[at + 1] : undefined
  // --config の値が無いときに、黙って既定の設定を使わない（Antigravity CLIは非0終了で通すため、0で ask を返す）。
  if (!HOSTS.includes(host) || (at >= 0 && (config === undefined || config === "" || config.startsWith("--")))) {
    if (host === "agy") {
      process.stdout.write(`${JSON.stringify(respond("agy", "PreToolUse", "ask", failure("フックの引数が不正です").reason))}\n`)
      return
    }
    process.stderr.write(`使い方: node src/hook.ts <${HOSTS.join("|")}> [--config <設定ファイル>]\n`)
    process.exitCode = 2
    return
  }
  const output = await handle(host, await readJsonStdin(), { configPath: config })
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`)
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error: unknown) => {
    // ここまで来ることはないはずだが、来ても無審査では通さない。
    if (process.argv[2] === "agy") {
      process.stdout.write(`${JSON.stringify(respond("agy", "PreToolUse", "ask", failure(describe(error)).reason))}\n`)
      return
    }
    process.stderr.write(`[agent-safety-plugin] ${redact(describe(error))}\n`)
    process.exitCode = 2
  })
}
