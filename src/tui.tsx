/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import type { BoxRenderable } from "@opentui/core"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { isStatus, STATUS_RPC } from "./status.ts"
import { EMPTY, fit, GRAY_STRENGTH, render, STALE_MS, tint, updateBoards, type Board, type Tone, type View } from "./view.ts"

const TICK_MS = 100

/** CLIの入力欄の下、パス名の上に、審査の状態を1行で出す。 */
const plugin: Plugin.Definition = {
  id: "agent-safety-plugin.tui",
  setup(context) {
    const [boards, setBoards] = createSignal<Readonly<Record<string, Board>>>({})
    const rootOf = (sessionID: string) => {
      try {
        return context.data.session.root(sessionID)
      } catch {
        return sessionID
      }
    }

    // 通知を受けられない版でも、CLIは止めない（表示が出ないだけ）。
    let stop: (() => void) | undefined
    try {
      stop = context.client.rpc(STATUS_RPC).events.on("changed", (event) => {
        const status: unknown = event.data
        if (!isStatus(status)) return
        // サブエージェントの審査も、元の会話に出す。
        setBoards((all) => updateBoards(all, rootOf(status.sessionID), status, Date.now()))
      })
    } catch (error) {
      console.error(`[agent-safety-plugin] 審査の表示を使えません: ${String(error)}`)
    }

    // 表示の失敗でCLIを止めない。色を読めないテーマや版では、色を付けずに出す。
    const safely = <T,>(read: () => T): T | undefined => {
      try {
        return read()
      } catch {
        return undefined
      }
    }
    const toneColor = (tone: Tone) =>
      safely(() => (tone === "info" ? context.theme.text.base : context.theme.text.feedback[tone].base))
    const background = (tone: Tone) =>
      safely(() =>
        tint(
          tone === "info" ? context.theme.text.muted : context.theme.text.feedback[tone].base,
          context.theme.background.base,
          context.themeMode,
          tone === "info" ? GRAY_STRENGTH : undefined,
        ),
      )
    const paint = <K extends string, V>(name: K, value: V | undefined) =>
      (value === undefined ? {} : { [name]: value }) as { [key in K]?: V }

    /** 入力欄の縦線の色。エージェントで変わるため、すぐ上の枠から読む。読めなければ線を描かない。 */
    const edgeColor = (line: BoxRenderable | undefined) => {
      try {
        const row = line?.parent
        const siblings = row?.parent?.getChildren() ?? []
        const frame = row && (siblings[siblings.indexOf(row) - 1] as BoxRenderable | undefined)
        return frame?.borderColor
      } catch {
        return undefined
      }
    }

    /** 入力欄の下端の線に重ね、入力欄との間に空白を作らない。縦線は下まで伸ばす。 */
    const Line = (props: { view: View }) => {
      const [width, setWidth] = createSignal(0)
      const [edge, setEdge] = createSignal<BoxRenderable["borderColor"]>()
      let line: BoxRenderable | undefined
      onMount(() => {
        const sample = () => setEdge(edgeColor(line))
        queueMicrotask(sample)
        const timer = setInterval(sample, TICK_MS)
        onCleanup(() => clearInterval(timer))
      })
      return (
        <box
          ref={(box: BoxRenderable) => {
            line = box
          }}
          position="absolute"
          top={-1}
          left={0}
          right={0}
          height={1}
          flexDirection="row"
        >
          <box width={1} height={1} flexShrink={0}>
            <Show when={edge()}>{(color) => <text fg={color()}>┃</text>}</Show>
          </box>
          <box
            onSizeChange={function (this: BoxRenderable) {
              setWidth(this.width)
            }}
            flexGrow={1}
            flexShrink={1}
            flexBasis={0}
            minWidth={0}
            overflow="hidden"
            height={1}
            flexDirection="row"
            gap={2}
            paddingLeft={1}
            paddingRight={2}
            {...paint("backgroundColor", background(props.view.tone))}
          >
            <text {...paint("fg", toneColor(props.view.tone))} wrapMode="none" flexShrink={0}>
              {fit(props.view.label, Math.floor(width() * 0.55))}
            </text>
            <text
              {...paint("fg", toneColor("info"))}
              wrapMode="none"
              truncate
              flexGrow={1}
              flexShrink={1}
              flexBasis={0}
              minWidth={0}
            >
              {props.view.command}
            </text>
            <text
              {...paint(
                "fg",
                safely(() => context.theme.text.muted),
              )}
              wrapMode="none"
              flexShrink={0}
            >
              {props.view.summary}
            </text>
          </box>
        </box>
      )
    }

    let remove: (() => void) | undefined
    try {
      remove = context.ui.slot({
        before: "prompt.footer",
        render: (input) => {
          const [now, setNow] = createSignal(Date.now())
          const board = () => (input.sessionID ? (boards()[rootOf(input.sessionID)] ?? EMPTY) : EMPTY)
          onMount(() => {
            // 終了の知らせが来ずに古くなった審査のために、描き直し続けない。
            const timer = setInterval(() => {
              const at = Date.now()
              if (board().active.some((item) => at - item.since < STALE_MS + TICK_MS)) setNow(at)
            }, TICK_MS)
            onCleanup(() => clearInterval(timer))
          })
          const view = () => {
            const current = board()
            return render(current, Math.max(now(), current.active.at(-1)?.since ?? 0))
          }
          return <Show when={view()}>{(item) => <Line view={item()} />}</Show>
        },
      })
    } catch (error) {
      console.error(`[agent-safety-plugin] 審査の表示を使えません: ${String(error)}`)
    }

    return () => {
      for (const dispose of [stop, remove])
        try {
          dispose?.()
        } catch {
          // 終了時の後片付けだけの失敗。
        }
    }
  },
}

export default plugin
