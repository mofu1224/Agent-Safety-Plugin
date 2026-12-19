/** JSONの値を、形を確かめながら読むための小さな道具。 */

export type Json = Record<string, unknown>

/** 配列でないオブジェクトか。 */
export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** オブジェクトでなければ空のオブジェクトとして読む。 */
export const record = (value: unknown): Json => (isRecord(value) ? value : {})
