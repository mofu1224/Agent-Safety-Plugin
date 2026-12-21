type Replacement = string | ((match: string, ...groups: string[]) => string)

/** 秘密の値ではなく、変数や式の参照（$TOKEN、${...}、$env:NAME、$(...)、$1）。 */
const isReference = (value: string) => /^\$(?:\{|\(|env:\w|[A-Z_][A-Z0-9_]*$|\d+$)/.test(value)

/** 区切りが空白だけのときは、普通の語と区別するため、文字と数字の混ざった値だけを秘密とみなす。 */
const looksSecret = (value: string) => {
  const inner = value.replace(/^["']|["']$/g, "")
  return inner.length >= 8 && /[A-Za-z]/.test(inner) && /\d/.test(inner) && !/^[-$<]/.test(inner)
}

/** net use の引数のうち、共有名・装置名・オプション以外の語（パスワード）。 */
const netUseArgs = (args: string) =>
  args.replace(/(\s)("[^"]*"|\S+)/g, (match, space: string, word: string) => {
    const bare = word.replace(/^"|"$/g, "")
    return /^(?:[/\\*]|[A-Za-z]:$|\$)|:\/\//.test(bare) ? match : `${space}<SECRET>`
  })

// 外部APIへ送る前に、値だけを伏せる。「秘密値がある」ことは判定に必要なので目印を残す。
// 長い入力でも時間がかからないよう、量指定子には上限を付ける。
const PATTERNS: readonly (readonly [RegExp, Replacement])[] = [
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
    "<PRIVATE_KEY>",
  ],
  [/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, "<SECRET>"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "<SECRET>"],
  // Stripe など。
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/g, "<SECRET>"],
  [/\b(hf_|npm_|glpat-|xox[abeprs]-|xapp-)[A-Za-z0-9_-]{10,}/g, "<SECRET>"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "<SECRET>"],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, "<SECRET>"],
  [/\bya29\.[A-Za-z0-9_-]{20,}/g, "<SECRET>"],
  // SendGrid と DigitalOcean。
  [/\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g, "<SECRET>"],
  [/\bdo[opr]_v1_[a-f0-9]{40,}/g, "<SECRET>"],
  // Telegramのボットの鍵。
  [/\b(bot)?\d{6,12}:AA[A-Za-z0-9_-]{30,}/g, "<SECRET>"],
  [/\bhttps:\/\/hooks\.slack\.com\/(services|workflows|triggers)\/[A-Za-z0-9/_-]+/g, "<SECRET>"],
  [/(\bhttps:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/)\d{1,30}\/[A-Za-z0-9_-]{10,200}/gi, "$1<SECRET>"],
  [/\beyJ[A-Za-z0-9_-]{8,1000}\.[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{4,}/g, "<SECRET>"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <SECRET>"],
  // Authorization: token <値> など、方式の名前に続く値。
  [/(\bAuthorization["']?\s{0,20}[:=]\s{0,20}["']?(?:[A-Za-z]{1,20}\s+)?)[^\s"',;]{8,}/gi, "$1<SECRET>"],
  // AzureのSASなど、URLの署名。
  [/([?&]sig=)[^&\s"']+/g, "$1<SECRET>"],
  // URLの中の認証情報。パスワードには / や @ も入りうるため、ホスト名が続く @ までを伏せる。
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/:@"']{1,200}:[^\s"']{1,200}?@(?=[\w.-]{1,253}(?![\w.@-]))/gi, "$1<SECRET>@"],
  [
    /((?:api[_ -]?key|access[_-]?key|account[_-]?key|shared[_-]?access[_-]?key|secret|token|passw(?:or)?d|pwd|credential)[\w-]{0,40}["']?)(\s{0,20}[:=]\s{0,20}|[ \t]{1,20})("(?:\\.|[^"\\]){0,4000}"|'[^']{0,4000}'|[^\s,;&|"'}]+)/gi,
    (match, key, separator, value) =>
      value.startsWith("<") || isReference(value) || (!/[:=]/.test(separator) && !looksSecret(value))
        ? match
        : `${key}${separator}<SECRET>`,
  ],
  // 上の一覧に無い鍵の名前（DB_PASS、PRIVATE_KEY、SIGNING_KEY、npm の _auth など）。誤りを減らすため、: か = が続くときだけ。
  [
    /((?<![A-Za-z0-9])(?:pass(?:phrase)?|(?:private|signing|encryption|master|session|client)[_-]?key|_auth(?:token)?)["']?\s{0,20}[:=]\s{0,20})("(?:\\.|[^"\\]){0,4000}"|'[^']{0,4000}'|[^\s,;&|"'}]+)/gi,
    (match, key, value) => (value.startsWith("<") || isReference(value) ? match : `${key}<SECRET>`),
  ],
  [/(\s--?(?:password|passwd|passphrase|token|api-key|secret)[\s=]+)("[^"]*"|'[^']*'|[^\s"']+)/gi, "$1<SECRET>"],
  // openssl の -pass pass:PASSWORD（env: と file: は名前なので残す）。
  [/(\s-(?:pass|passin|passout)\s+["']?pass:)([^\s"']+)/g, "$1<SECRET>"],
  // Cookie ヘッダーの値と、curl -b / --cookie の値（名前=値 の形のもの）。
  [/(\b(?:Set-)?Cookie\s{0,20}:\s{0,20})[^"'\n]{1,4000}/gi, "$1<SECRET>"],
  [
    /(\bcurl\b[^\n|;&]{0,500}?\s(?:-b|--cookie)\s+)("[^"]*"|'[^']*'|[^\s"']+)/g,
    (match, head, value) => (value.includes("=") ? `${head}<SECRET>` : match),
  ],
  // Google の OAuth クライアントの秘密。
  [/\bGOCSPX-[A-Za-z0-9_-]{20,}/g, "<SECRET>"],
  // curl -u user:pass などの、URLの外の認証情報。
  [/(\s(?:-u|--user|--proxy-user)\s+["']?[^\s:"']{1,200}:)([^\s"']+)/g, "$1<SECRET>"],
  // mysql -pPASSWORD（-p の直後に続けて書く形）。
  [/(\bmysql(?:dump|admin)?\b[^\n|;&]{0,500}?\s-p)(?!\s)([^\s"']+)/g, "$1<SECRET>"],
  // docker login -p PASSWORD、sshpass -p PASSWORD。同じ命令の中の最初の -p だけを伏せる。
  // sshpass は、後に続く命令（ssh -p はポート）の前のオプションだけを読む。
  [
    /(\b(?:(?:docker|podman|nerdctl|buildah|skopeo|oras)\s+login|sshpass)\b)([^\n|;&]{0,500})/gi,
    (_match, head: string, rest: string) =>
      head +
      rest.replace(
        /^sshpass/i.test(head)
          ? /^((?:\s+-(?:[fdP]\s+[^\s-]\S*|[^p\s]\S*))*\s+-p\s*)(?!-)("[^"]*"|'[^']*'|[^\s"']+)/
          : /(\s-p\s*)(?!-)("[^"]*"|'[^']*'|[^\s"']+)/,
        (match: string, flag: string, value: string) => (isReference(value) ? match : `${flag}<SECRET>`),
      ),
  ],
  // net use \\srv\share PASSWORD /user:NAME
  // 共有名のない文（説明の中の「net use」など）は伏せない。
  [/(\bnet\s+use\b)([^\n|;&]{0,500})/gi, (match, head, rest) => (rest.includes("\\\\") ? head + netUseArgs(rest) : match)],
  // ConvertTo-SecureString 'PASSWORD' -AsPlainText。引用符の中の文字列と、最初または -String の後の語を伏せる。
  [
    /(\bConvertTo-SecureString\b)((?:'[^'\n]{0,200}'|"[^"\n]{0,200}"|[^\n|;)'"]){0,300})/gi,
    (_match, head, rest) =>
      head + rest.replace(/'[^']*'|"[^"]*"|(?<=^\s+|-String[\s:]+)(?![-$(@])[^\s'"]+/gi, "<SECRET>"),
  ],
  [/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63}){1,8}\b/g, "<EMAIL>"],
  // 利用者のフォルダー名。空白を含む名前（John Smith）は、後に区切りが続くときだけ一続きとみなす。
  [
    /([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/))(?:[^\\/\s"'<>|&;]{1,100}(?: [^\\/\s"'<>|&;]{1,100}){1,3}(?=[\\/])|[^\\/\s"']+)/gi,
    "$1<USER>",
  ],
  // WSLから見たWindowsの利用者のフォルダーは、空白を含むことがある。Linux・macOSの利用者名は空白を含まないので、
  // 後に続く別の引数（ls /home/alice src/x の src）を名前と取り違えない。
  [/(\/mnt\/[A-Za-z]\/Users\/)(?:[^/\s"'<>|&;]{1,100}(?: [^/\s"'<>|&;]{1,100}){1,3}(?=\/)|[^/\s"']+)/gi, "$1<USER>"],
  [/(\/(?:home|Users)\/)[^/\s"']+/g, "$1<USER>"],
]

export function redact(text: string): string {
  let result = text
  for (const [pattern, replacement] of PATTERNS)
    result =
      typeof replacement === "string" ? result.replace(pattern, replacement) : result.replace(pattern, replacement)
  return result
}
