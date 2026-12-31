import { appendFile, open } from "node:fs/promises"

/** 異常終了で末尾が途切れていても、次の記録を同じ行につなげない。 */
export async function appendJsonLine(path: string, json: string): Promise<void> {
  const file = await open(path, "a+", 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error
    return undefined
  })
  // 追記だけが許可されたログでも従来どおり記録する。
  if (!file) return appendFile(path, `${json}\n`, { mode: 0o600 })
  try {
    const { size } = await file.stat()
    let separator = ""
    if (size) {
      const last = Buffer.alloc(1)
      const { bytesRead } = await file.read(last, 0, 1, size - 1)
      if (bytesRead && last[0] !== 0x0a) separator = "\n"
    }
    // 他の書き込みと混ざらないよう、区切りと本文を一度に追記する。
    await file.appendFile(`${separator}${json}\n`)
  } finally {
    await file.close()
  }
}
