import { words, type Check } from "./checks.ts"

/** 取得だけの通信。 */
/** 手元や社内の相手だけ。100.x は Tailscale などの共有アドレス（100.64.0.0/10）に限る。 */
const LOCAL_HOST = String.raw`(?:localhost|127(?:\.\d+){3}|10(?:\.\d+){3}|192\.168(?:\.\d+){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d+){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}|[A-Za-z][\w-]*)`
export const localHost = words(
  `${LOCAL_HOST}|-[nc46aw]|-c|\\d+|-(?:ComputerName|TargetName|Port|Count|Quiet|InformationLevel|TimeoutSeconds|ErrorAction|WarningAction|Name|Type)`,
)

/** 取得だけのURL。Webの取得と同じ範囲で、手元のサービスは停止などを除く。 */
const isReadUrl = (value: string): boolean =>
  /^https:\/\/[A-Za-z0-9][\w.-]*(:\d+)?([/?#][^\s'"`<>|^\\@]*)?$/.test(value) ||
  (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#][^\s'"`<>|^\\@]*)?$/.test(value) &&
    !/(shutdown|stop|delete|remove|kill|reset|restart|exit|quit|start|clear|logout|update|write|set|exec|run|eval)\b/i.test(
      value,
    ))

export const curl: Check = (args) => {
  let urls = 0
  for (let i = 0; i < args.length; i++) {
    const value = args[i]?.value ?? ""
    const next = args[i + 1]?.value ?? ""
    if (args[i]?.glob) return false
    if (
      /^-[sSLfIiv46]+$/.test(value) ||
      /^--(silent|show-error|location|fail|fail-with-body|head|include|compressed|ipv4|ipv6|no-progress-meter|http1\.1|http2)$/.test(
        value,
      )
    )
      continue
    if (/^(-m|--max-time|--connect-timeout|--retry|--retry-delay|--max-redirs)$/.test(value) && /^[\d.]+$/.test(next))
      i++
    else if (/^(-o|--output|-sSo|-so|-fsSo|-fso)$/.test(value) && /^(\/dev\/null|NUL|\$null)$/i.test(next)) i++
    else if (
      /^(-w|--write-out|-sw)$/.test(value) &&
      /^[%{}\w\s\\:./,=-]*$/.test(next) &&
      !/output|header_json|file/i.test(next)
    )
      i++
    else if (/^(-H|--header)$/.test(value) && /^(Accept|Accept-Language|User-Agent): [\w./*;,=+() -]+$/i.test(next)) i++
    else if (/^(-A|--user-agent)$/.test(value) && /^[\w./;,=+() -]+$/.test(next)) i++
    else if (value === "--noproxy" && /^[*\w.,-]+$/.test(next)) i++
    else if (isReadUrl(value)) urls++
    else return false
  }
  return urls > 0
}

/** Invoke-WebRequest・Invoke-RestMethod の取得だけ。 */
export const webRequest: Check = (args) => {
  let urls = 0
  for (let i = 0; i < args.length; i++) {
    const { value = "", dynamic = false } = args[i] ?? {}
    if (dynamic) return false
    const next = args[i + 1]?.value ?? ""
    if (/^-(UseBasicParsing|SkipHttpErrorCheck|NoProxy)$/i.test(value) || /^-Uri$/i.test(value)) continue
    if (/^-(TimeoutSec|MaximumRedirection|RetryIntervalSec|MaximumRetryCount)$/i.test(value) && /^\d+$/.test(next)) i++
    else if (/^-Method$/i.test(value) && /^(Get|Head)$/i.test(next)) i++
    else if (/^-(ErrorAction|EA)$/i.test(value) && /^\w+$/.test(next)) i++
    else if (isReadUrl(value)) urls++
    else return false
  }
  return urls === 1
}
