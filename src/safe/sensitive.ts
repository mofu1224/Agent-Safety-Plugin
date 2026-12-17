// 認証情報がありそうな場所は、読み取りでも審査へ回す。
const SENSITIVE =
  /\.env\b(?!\.example)|\.ssh\b|\.aws\b|\.azure\b|\.gnupg|\.kube\b|\.docker\b|\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(rsa|ed25519|ecdsa)|\.(pem|key|pfx|p12|kdbx|jks)\b|credential|secrets?\b|api_?tokens?|\.token\b|\btokens?\.(json|txt|ya?ml|db)|passw|cookie|login data|auth\.json|\.claude\.json|opencode\.jsonc?|\/proc\/|\\sam\b|認証|(?<![\w$])(env|variable|cert|function|alias):/i
// UNCパスは参照しただけで外部へ認証情報を送ることがある。
const NETWORK_PATH = /(^|[\s"'=,(]|::)[\\/]{2}(?![\s"']|$)/
const DEVICE = /\/dev\/(?!null\b)/
/** 隠しファイルのワイルドカード。 */
export const HIDDEN_GLOB = /(^|[\\/])\.[^\\/]*[*?[]/

export function isSensitive(text: string): boolean {
  return SENSITIVE.test(text) || NETWORK_PATH.test(text) || DEVICE.test(text)
}

/** 書き換えると、無審査のコマンドや審査そのものに影響するファイル。 */
const PROTECTED =
  /(^|[\\/])\.git([\\/](config|hooks|info|modules|worktrees|HEAD|objects[\\/]info)|$)|\.gitconfig$|[\\/]git[\\/]config$|[\\/]\.ssh[\\/]|opencode\.jsonc?$|[\\/]\.opencode[\\/]|[\\/]\.config[\\/]opencode[\\/]|(agent|opencode)-safety-plugin[\\/](.+[\\/])?(src|package\.json|config\.json$)|[\\/]\.claude[\\/](settings(\.local)?\.json$|hooks[\\/]|plugins[\\/]|projects[\\/])|[\\/]\.codex[\\/](config\.toml$|hooks\.json$|requirements\.toml$|hooks[\\/]|plugins[\\/]|(archived_)?sessions[\\/])|[\\/](\.bashrc|\.bash_profile|\.profile|\.zshrc|\.zprofile|\.zshenv)$|profile\.ps1$|[\\/]powershell[\\/]modules[\\/]|[\\/]startup[\\/]|\.ripgreprc$/i

export function isProtectedPath(path: string): boolean {
  return PROTECTED.test(path.startsWith("/") || /^[A-Za-z]:/.test(path) ? path : `/${path}`)
}
