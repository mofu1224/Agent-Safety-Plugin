import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { Audit, auditPath } from "./audit.ts"
import { ShellCalls } from "./calls.ts"
import { DEFAULT_ACTIONS, matchesAction, parseConfig } from "./config.ts"
import type { DecisionApi } from "./decision.ts"
import { redact } from "./redact.ts"
import { combine, describe, explain, failure, message, review, STAGE_LABELS, type ReviewDeps } from "./review.ts"
import { insideWorkspace, isProtectedEdit } from "./safe/paths.ts"
import { loadOpenCodeRules, openCodeAsks } from "./user-rules.ts"
import { displayCommand, oneLine, STATUS_RPC, type Status } from "./status.ts"
import { textDecisions } from "./text.ts"

/** 終了時に、実行中の審査と記録を待つ上限。 */
const CLEANUP_MS = 10_000
const KEPT_ASK = "権限設定で確認が必要な操作（resolveAsk が false）"

/**
 * 無くても審査を続けられる機能を登録する。OpenCodeの版の違いで使えなくても、読込は失敗させない
 * （読込に失敗すると無審査になるため）。
 */
async function optional<T>(name: string, register: () => Promise<T>): Promise<T | undefined> {
  try {
    return await register()
  } catch (error) {
    console.error(`[agent-safety-plugin] ${name} を使えません: ${describe(error)}`)
    return undefined
  }
}

/** 実行時の依存を無くすため、Plugin.define（値をそのまま返すだけ）は使わない。 */
const plugin: Plugin.Plugin = {
  id: "agent-safety-plugin",
  async setup(ctx) {
    const parsed = parseConfig(ctx.options)
    const actions = parsed.ok ? parsed.config.actions : DEFAULT_ACTIONS
    const isTarget = (event: { action: string; resources?: readonly string[] }) =>
      matchesAction(actions, event.action) &&
      // 通常の編集は審査しない。保護するファイルかは、書き方を変えたものやリンクの先も含めて見る。
      // 相対パスは、プロセスの場所ではなく、プロジェクトの場所から読む。
      (event.action !== "edit" || (event.resources ?? []).some((path) => isProtectedEdit(path, ctx.location?.directory ?? "")))

    if (!parsed.ok) {
      // 読込を失敗させると無審査になるため、対象の操作をすべて人の確認へ回す。
      console.error(`[agent-safety-plugin] ${parsed.error}`)
      await ctx.permission.hook("evaluate", (event) => {
        if (event.effect === "deny" || !isTarget(event)) return
        event.effect = "ask"
        event.message = message("ask", failure(`設定の誤り（${parsed.error}）`).reason)
      })
      return
    }

    const { config } = parsed
    const model = String(ctx.options.model)
    const calls = new ShellCalls()
    const pending = new Set<Promise<unknown>>()
    const track = (promise: Promise<unknown>) => {
      const settled = promise.catch(() => {}).finally(() => pending.delete(settled))
      pending.add(settled)
    }
    const audit = config.audit ? new Audit(auditPath(), config.auditCommands) : undefined
    const deps: ReviewDeps = {
      config,
      detected: {},
      decisions: (async (input, options) => {
        const generate = ctx.experimental.generate
        // 意思決定APIの無い版では、会話モデルとして尋ねる。
        if (typeof generate.decisions !== "function")
          throw Object.assign(new Error("意思決定APIがありません"), { _tag: "UnsupportedModelError" })
        return generate.decisions(input as Parameters<typeof generate.decisions>[0], options)
      }) as DecisionApi,
      text: textDecisions(async (input, options) => {
        const generate = (ctx.experimental as Partial<typeof ctx.experimental> | undefined)?.generate ?? ctx.generate
        return generate.text(input as Parameters<typeof generate.text>[0], options)
      }),
      sessions: {
        get: async (sessionID) => ctx.session.get({ sessionID }),
        messages: async (sessionID) => ctx.session.context({ sessionID }),
      },
    }

    // 画面への通知。使えない版や失敗でも、審査には影響させない。
    let channel: Awaited<ReturnType<typeof openChannel>> | undefined
    const openChannel = async () => ctx.rpc.register(STATUS_RPC, {})
    const notify = (status: Status) => {
      if (!channel) return
      try {
        void Promise.resolve(channel.events.emit("changed", { ...status })).catch(() => {})
      } catch {
        // 表示だけの失敗。
      }
    }

    const evaluate = async (event: Parameters<Parameters<typeof ctx.permission.hook<"evaluate">>[1]>[0], keepAsk: boolean) => {
      const original = event.effect
      const directory = ctx.location?.directory ?? ""
      const resolved = calls.resolve(event, directory)
      const operation = !isTarget(event) && ["read", "webfetch", "websearch"].includes(event.action) &&
        event.resources.length > 0 && event.resources.every(r => r.trim() && r !== "*")
        ? { ...resolved, complete: true, content: event.resources.join("\n") }
        : resolved
      const workspaceEdit = original === "ask" && operation.action === "edit" && insideWorkspace(event.resources, directory)
      const run = async () => {
        const start = performance.now()
        const base = {
          id: randomUUID(),
          sessionID: event.sessionID,
          action: operation.action,
          command: channel ? displayCommand(operation.content) : "",
          mode: config.mode,
        }
        const verdict = workspaceEdit
          ? { effect: "allow", source: "rule", reason: "固定規則: 作業場所の中の編集" } as const
          : await review(deps, event.sessionID, operation, (stage) =>
          notify({
            ...base,
            state: "reviewing",
            reason: STAGE_LABELS[stage],
            source: "",
            elapsedMs: Math.round(performance.now() - start),
          }),
        )
        const elapsedMs = Math.round(performance.now() - start)
        const effect = config.mode === "observe" ? verdict.effect : combine(original, verdict, config.resolveAsk && !keepAsk)
        // 審査では許可でも、権限設定の ask が残るときは、その旨を理由にする。
        const reason = effect !== "allow" && verdict.effect === "allow"
          ? keepAsk ? "権限設定で確認が必要な操作" : KEPT_ASK
          : explain(verdict)
        notify({ ...base, state: effect, reason: oneLine(redact(reason)), source: verdict.source, elapsedMs })
        if (audit)
          track(
            Promise.resolve().then(() =>
              audit.write({ operation, verdict, mode: config.mode, model, original, elapsedMs }),
            ),
          )
        return { effect, reason }
      }
      if (config.mode === "observe") {
        track(run())
        return
      }
      const { effect, reason } = await run()
      event.effect = effect
      if (effect !== "allow") event.message = message(effect, reason)
    }

    // 審査の入口を最初に登録する。これだけは、使えなければ読込を失敗させる。
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.effect === "deny") return
      const target = isTarget(event)
      const prompt = event.effect === "ask" && config.resolveAsk && config.mode === "enforce"
      if (!target && !prompt) return
      try {
        let keepAsk = false
        if (prompt) {
          const rules = await loadOpenCodeRules(ctx.location?.directory ?? "", event.agent)
          // 計画中（plan）のシェルなどの確認は、OpenCodeの既定ではなく備えの ask で出るので、審査で決める。
          // 審査の対象外の確認だけを、計画中は人に任せる。
          keepAsk = (event.agent === "plan" && !target) || event.action === "question" || !rules ||
            openCodeAsks(rules, event.action, event.resources)
          if (keepAsk && !target) return
        }
        await evaluate(event, keepAsk)
      } catch (error) {
        // 想定外の失敗でも、無審査で通さない。
        if (config.mode === "observe") return
        event.effect = "ask"
        event.message = message("ask", failure(describe(error)).reason)
      }
    })
    // 全文の控え。使えなければ全文不明として、人の確認に回る。
    await optional("tool.execute.before", () =>
      ctx.tool.hook("execute.before", (event) => {
        if (event.tool === "shell") calls.start(event.sessionID, event.id, event.input)
      }),
    )
    await optional("tool.execute.after", () =>
      ctx.tool.hook("execute.after", (event) => {
        if (event.tool === "shell") calls.finish(event.sessionID, event.id)
      }),
    )
    await optional("shell.create.before", () => ctx.shell.hook("create.before", (event) => calls.useShell(event.shell)))
    channel = await optional("rpc", openChannel)

    // 終了前に、実行中の審査（観察モード）と記録の書き込みを待つ。
    return async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<"limit">((resolve) => {
        timer = setTimeout(() => resolve("limit"), CLEANUP_MS)
      })
      while (pending.size > 0) if ((await Promise.race([Promise.all([...pending]), limit])) === "limit") break
      clearTimeout(timer)
    }
  },
}

export default plugin
