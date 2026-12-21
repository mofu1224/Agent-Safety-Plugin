// 認証情報がありそうな場所は、読み取りでも審査へ回す。
const SENSITIVE = new RegExp(
  [
    String.raw`\.env(?:rc|[-_][\w.-]*)?\b(?!\.example)`,
    String.raw`\.ssh\b|\.aws\b|\.azure\b|\.gnupg|\.kube\b|\.docker\b|[._]netrc|\.npmrc|\.pypirc|\.yarnrc|\.pgpass|\.my\.cnf|\.s3cfg|\.boto\b|\.git-credentials`,
    String.raw`id_(rsa|ed25519|ecdsa)|\.(pem|key|pfx|p12|kdbx|jks|keystore|tfvars)\b|terraform\.tfstate|\.terraformrc|terraform\.rc\b|rclone\.conf`,
    String.raw`\bgh[\\/]hosts\.ya?ml|\.m2[\\/]settings\.xml|[\\/]gcloud[\\/]`,
    String.raw`credential|secrets?\b|api_?tokens?|[.-]token\b|\btokens?\.(json|txt|ya?ml|db)|(?:^|[\\/~])token(?![\w.-])`,
    String.raw`passw|cookie|login data|auth\.json|\.claude\.json|opencode\.jsonc?|\/proc\/|\\sam\b|認証`,
    // シェルの履歴（PSReadLine の ConsoleHost_history.txt・.bash_history など）。
    String.raw`ConsoleHost_history|\.\w+_history\b|(?<![\w.-])\.history(?![\w-])`,
    // PowerShellのドライブとプロバイダーの指定（Env:・Environment::・Microsoft.PowerShell.Core\Environment:: など）。
    String.raw`(?<![\w$])(env|environment|variable|cert|certificate|function|alias|wsman):`,
    String.raw`\w\\\w+::`,
  ].join("|"),
  "i",
)
// UNCパスは参照しただけで外部へ認証情報を送ることがある。
// 「-Path://host/share」のように、パラメーターの : に続くものも含める（URLの :// は除く）。
const NETWORK_PATH =
  /(^|[\s"'=,(]|::|(?<!(?:^|[^\w+.-])(?:https?|wss?|ssh|git|git\+ssh|git\+https|svn|ftp|sftp|s3|gs)):)[\\/]{2}(?![\s"']|$)/i
const DEVICE = /\/dev\/(?!null\b)/
/** 隠しファイルのワイルドカード。 */
export const HIDDEN_GLOB = /(^|[\\/])\.[^\\/]*[*?[]/

/** git の HEAD~1・@~2 など。Windows の短い名前とは見ない。 */
const REVISION = /(?<![\w.-])(?:(?:FETCH_|ORIG_|MERGE_)?HEAD|@)(?:[~^]\d*)+/g

export function isSensitive(text: string): boolean {
  return (
    SENSITIVE.test(text) ||
    NETWORK_PATH.test(text) ||
    DEVICE.test(text) ||
    // Windows の短い名前（ENV~1・CREDEN~1 など）は、秘密の名前の判定をすり抜ける。
    /~\d/.test(text.replace(REVISION, ""))
  )
}

/** 書き換えると、無審査のコマンドや審査そのものに影響するファイル。 */
const PROTECTED =
  /(^|[\\/])\.git([\\/](config|hooks|info|modules|worktrees|HEAD|objects[\\/]info)|$)|\.gitconfig$|[\\/]git[\\/]config$|[\\/]\.ssh[\\/]|opencode\.jsonc?$|[\\/]\.opencode[\\/]|[\\/]\.config[\\/]opencode[\\/]|(agent|opencode)-safety-plugin[\\/](.+[\\/])?(src|hooks([\\/]|$)|hooks\.json$|package\.json|config\.json$|\.(antigravity|claude)-plugin[\\/])|[\\/]\.claude[\\/](settings(\.local)?\.json$|hooks[\\/]|plugins[\\/]|projects[\\/])|[\\/]\.codex[\\/](config\.toml$|hooks\.json$|requirements\.toml$|hooks[\\/]|plugins[\\/]|(archived_)?sessions[\\/])|[\\/]\.gemini[\\/](config[\\/]|antigravity(-cli|-ide)?[\\/](settings\.json$|brain[\\/][^\\/]+[\\/](\.system_generated[\\/]|transcript[^\\/]*\.jsonl$)))|[\\/][._]agents?[\\/](hooks\.json$|plugins([\\/]|$)|plugins\.json$)|[\\/]\.antigravity-plugin[\\/]|[\\/](\.bashrc|\.bash_profile|\.bash_login|\.bash_aliases|\.profile|\.zshrc|\.zprofile|\.zshenv|\.zlogin|config\.fish)$|profile\.ps1$|[\\/]powershell[\\/]modules[\\/]|[\\/]programs[\\/]startup[\\/]|[\\/]Launch(Agents|Daemons)[\\/]|[\\/]\.config[\\/](autostart|systemd)[\\/]|\.ripgreprc$/i

export function isProtectedPath(path: string): boolean {
  return PROTECTED.test(path.startsWith("/") || /^[A-Za-z]:/.test(path) ? path : `/${path}`)
}
