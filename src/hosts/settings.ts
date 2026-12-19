/**
 * Claude Code・Codex CLIで使う設定ファイル。OpenCodeのプラグイン設定（options）と同じ項目に、
 * モデルのAPIの接続先（providers）を加えたもの。
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { API_KINDS, BUILTIN_PROVIDERS, type ApiKind, type Provider } from "./api.ts"
import { isRecord } from "../json.ts"

export interface HostSettings {
  /** OpenCodeの options と同じ形。parseConfig で検証する。 */
  readonly options: Readonly<Record<string, unknown>>
  readonly providers: Readonly<Record<string, Provider>>
}

export type SettingsResult = { readonly ok: true; readonly settings: HostSettings } | { readonly ok: false; readonly error: string }

type Env = Readonly<Record<string, string | undefined>>

/** 既定は `$XDG_CONFIG_HOME/agent-safety-plugin/config.json`（未設定なら `~/.config`）。 */
export function configPath(env: Env = process.env): string {
  if (env.SAFETY_PLUGIN_CONFIG) return env.SAFETY_PLUGIN_CONFIG
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "agent-safety-plugin", "config.json")
}

const PROVIDER_KEYS = new Set(["api", "baseURL", "apiKeyEnv", "headers", "body"])

/** 設定ファイルを読む。例外は投げない（失敗は人の確認か拒否に回す）。 */
export async function loadSettings(path: string): Promise<SettingsResult> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch {
    return { ok: false, error: `設定ファイルを読めません: ${path}` }
  }
  let data: unknown
  try {
    data = JSON.parse(text.replace(/^﻿/, ""))
  } catch {
    return { ok: false, error: `設定ファイルがJSONではありません: ${path}` }
  }
  return parseSettings(data)
}

export function parseSettings(data: unknown): SettingsResult {
  const fail = (error: string): SettingsResult => ({ ok: false, error })
  if (!isRecord(data)) return fail("設定がオブジェクトではありません")
  const { providers = {}, ...options } = data
  delete options.$schema
  if (!isRecord(providers)) return fail("providers がオブジェクトではありません")
  const merged: Record<string, Provider> = { ...BUILTIN_PROVIDERS }
  for (const [id, value] of Object.entries(providers)) {
    if (!isRecord(value)) return fail(`providers.${id} がオブジェクトではありません`)
    const unknown = Object.keys(value).find((key) => !PROVIDER_KEYS.has(key))
    if (unknown !== undefined) return fail(`providers.${id} の未知の項目です: ${unknown}`)
    const base = merged[id]
    const api = value.api ?? base?.api
    const baseURL = value.baseURL ?? base?.baseURL
    const apiKeyEnv = value.apiKeyEnv === undefined ? base?.apiKeyEnv : value.apiKeyEnv
    if (typeof api !== "string" || !API_KINDS.includes(api as ApiKind))
      return fail(`providers.${id}.api は ${API_KINDS.join("、")} のいずれかです`)
    if (typeof baseURL !== "string" || !/^https?:\/\/\S+$/.test(baseURL) || !URL.canParse(baseURL))
      return fail(`providers.${id}.baseURL は http か https のURLです`)
    // URLに書いた認証情報は、エラーの文や記録に出やすい。鍵は環境変数かヘッダーで渡す。
    const url = new URL(baseURL)
    if (url.username !== "" || url.password !== "")
      return fail(`providers.${id}.baseURL に認証情報を含めないでください（apiKeyEnv か headers を使います）`)
    if (apiKeyEnv !== undefined && apiKeyEnv !== null && (typeof apiKeyEnv !== "string" || apiKeyEnv === ""))
      return fail(`providers.${id}.apiKeyEnv は環境変数の名前です`)
    const headers = value.headers ?? base?.headers
    if (headers !== undefined && (!isRecord(headers) || !Object.values(headers).every((item) => typeof item === "string")))
      return fail(`providers.${id}.headers は文字列の組です`)
    const body = value.body ?? base?.body
    if (body !== undefined && !isRecord(body)) return fail(`providers.${id}.body がオブジェクトではありません`)
    merged[id] = {
      api: api as ApiKind,
      baseURL,
      // null を書くと、鍵を使わない（手元のサーバー）。
      apiKeyEnv: apiKeyEnv ?? undefined,
      headers: headers as Record<string, string> | undefined,
      body,
    }
  }
  return { ok: true, settings: { options, providers: merged } }
}
