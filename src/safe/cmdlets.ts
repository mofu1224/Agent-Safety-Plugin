import { isOption, type Check } from "./checks.ts"

/**
 * 変数へ書き出すオプション。固定とみなした変数を差し替えられる。
 * PowerShellは一意な省略形（-Pi・-Pipe・-OutV など）も受け付けるので、2文字以上の前方一致で見る。
 */
const VARIABLE_PARAMETERS = [
  "outvariable",
  "pipelinevariable",
  "errorvariable",
  "warningvariable",
  "informationvariable",
  "sessionvariable",
]
export const isVariableOutput = (value: string): boolean => {
  const name = /^-([A-Za-z]\w*)(:|$)/.exec(value)?.[1]?.toLowerCase()
  if (!name) return false
  if (/^(ov|pv|ev|wv|iv|sv)$/.test(name)) return true
  return name.length >= 2 && VARIABLE_PARAMETERS.some((full) => full.startsWith(name))
}
/** 接続先や認証情報を指定するパラメーター。PowerShellは一意な省略形（-C・-Co・-Cr など）も受け付ける。 */
const REMOTE_PARAMETERS = [
  "computername",
  "cn",
  "cimsession",
  "credential",
  "connectionuri",
  "session",
  "pssession",
  "server",
  "sshconnection",
]
const isRemoteParameter = (value: string): boolean => {
  const name = value.slice(1).replace(/:.*$/, "").toLowerCase()
  return name !== "" && !/^\d/.test(name) && REMOTE_PARAMETERS.some((full) => full.startsWith(name))
}
export const cmdletOptions: Check = (args) =>
  args.every(
    ({ value, quoted, dynamic }) =>
      dynamic ||
      quoted ||
      !isOption(value) ||
      (/^-[A-Za-z]\w*:?(\$(true|false))?$|^-\d+$/.test(value) &&
        !isRemoteParameter(value) &&
        !isVariableOutput(value) &&
        // Get-Package・Get-PackageProvider の -ForceBootstrap（-ForceB… も同じ）は、プロバイダーを取得して導入する。
        !/^-forceb/i.test(value)),
  )
const SAFE_MEMBERS =
  /^(Name|FullName|Length|LastWriteTime|Extension|BaseName|Directory|DirectoryName|Count|Id|ProcessName|Path|Line|LineNumber|Value|Status|Trim|ToString|ToLower|ToUpper|CommandLine|Message|Source|Version)$/i
export const forEach: Check = (args) => {
  if (args.length === 1 && SAFE_MEMBERS.test(args[0]?.value ?? "")) return true
  return args.length > 0 && args.every(({ value }) => value === "{block}" || /^-(Begin|Process|End)$/i.test(value))
}
/** ディレクトリの作成。 */
export const newItem: Check = (args) =>
  args.some(({ value }, index) => /^-ItemType$/i.test(value) && /^Directory$/i.test(args[index + 1]?.value ?? "")) &&
  args.filter(({ value }) => /^-(ItemType|Type)$/i.test(value)).length === 1 &&
  args.every(
    ({ value, dynamic, path }) =>
      (!dynamic || (path && !/hooks/i.test(value))) &&
      (!isOption(value) || /^-(ItemType|Force|Path|Name)$/i.test(value)) &&
      // ドライブは1文字のものだけ（HKCU: などのレジストリにキーを作らせない）。
      !/^[A-Za-z][\w]+:/.test(value),
  )

/** 名前だけで読み取りと分かるコマンドレット。接続先に問い合わせるもの、秘密を出すものは除く。 */
const READ_CMDLET =
  /^((get|test|select|compare|measure|convertto|convertfrom|group)-[a-z]+|format-(table|list|wide|custom|hex))$/
const NOT_READ =
  /(credential|secret|clipboard|securestring|variable|password|passwd|key|connectionstring|keyvault|test-connection|test-netconnection|pssession|cimsession|webrequest|history|event$|eventsubscriber|job$|gpresult|token|certificate|bitlocker|securechannel|machinepassword|sastoken|apikey)|^(get-uptime-server|test-wsman|get-content|select-string|select-xml|get-help|measure-command|test-json-remote|get-pfxcertificate|get-cmsmessage|test-modulemanifest|group-policy|get-windowsupdatelog|get-clusterlog|get-storagediagnosticinfo)$/

export const isReadCmdlet = (name: string): boolean => READ_CMDLET.test(name) && !NOT_READ.test(name)

/** 変数や式を渡してよいもの（コマンドレットと、その別名）。 */
export const ACCEPTS_DYNAMIC =
  /^(\w+-\w+|sls|gps|gsv|gp|gl|gm|gcm|select|group|measure|ft|fl|where|echo|ls|dir|gci|cat|type|gc|sort|cd|sl)$/i
export const CONTENT_READER =
  /^(get-content|gc|cat|type|select-string|sls|convertfrom-stringdata|get-filehash|head|tail|findstr|format-hex|import-csv|convertfrom-markdown|test-json)$/i
/** 場所を受け取るもの。式で組み立てた場所は通さない。 */
export const NEEDS_PATH =
  /^(get-childitem|gci|ls|dir|get-item|get-itemproperty|get-itempropertyvalue|get-acl|test-path|resolve-path|set-location|push-location|cd|sl|get-filehash|get-itemstate)$/i
export const FILE_LISTER = /^(get-childitem|gci|ls|dir|get-item)$/i
