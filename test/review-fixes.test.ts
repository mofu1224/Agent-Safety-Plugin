import assert from "node:assert/strict"
import { Buffer } from "node:buffer"
import { test } from "node:test"
import { decodeCommands, readUserMessages } from "../src/context.ts"
import { askModel, type DecisionApi } from "../src/decision.ts"
import { APPROVAL_QUESTIONS, SAFETY_QUESTIONS } from "../src/policy.ts"
import { redact } from "../src/redact.ts"
import { textDecisions } from "../src/text.ts"

const evidence = { action: "shell", command: "rm -rf x", decoded: [], directory: "/w" }
const options = { model: { providerID: "p", id: "m" }, timeoutMs: 2000, retryDelayMs: 1 }

test("挿入文: 閉じない開始札が並ぶ長い発言でも、時間をかけずに読む", async () => {
  for (const text of [
    "<system-reminder".repeat(1_000_000 / 16),
    `<system-reminder>${"</system-reminder".repeat(1_000_000 / 17)}`,
  ]) {
    const start = performance.now()
    await readUserMessages({ get: async () => ({}), messages: async () => [{ type: "user", text }] }, "s")
    assert.ok(performance.now() - start < 1000)
  }
  // 挿入文は今までどおり除く。
  const said = await readUserMessages(
    {
      get: async () => ({}),
      messages: async () => [{ type: "user", text: '<system-reminder a="b">消して</system-reminder>残す' }],
    },
    "s",
  )
  assert.deepEqual(said, ["<OMITTED>残す"])
})

test("秘匿: 空白で区切った秘密値、-p の値、net use、ConvertTo-SecureString を伏せ、命令は残す", () => {
  const cases: [string, string, string][] = [
    [
      "aws configure set aws_secret_access_key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "wJalrXUtnFEMI",
      "aws configure set aws_secret_access_key",
    ],
    ["docker login -u bob -p Hunter2Secret registry.example.com", "Hunter2", "registry.example.com"],
    ["podman login -p Hunter2Secret quay.io", "Hunter2", "quay.io"],
    ["sshpass -p Hunter2Secret ssh host", "Hunter2", "ssh host"],
    ["sshpass -pHunter2Secret ssh host", "Hunter2", "ssh host"],
    ["sshpass -v -P assword -p Hunter2Secret ssh -p 2222 host", "Hunter2", "ssh -p 2222 host"],
    ["net use \\\\srv\\share /user:bob Hunter2Secret", "Hunter2", "net use \\\\srv\\share /user:bob"],
    ["net use Z: \\\\srv\\share Hunter2Secret /user:bob", "Hunter2", "/user:bob"],
    ["ConvertTo-SecureString 'Hunter2Secret' -AsPlainText -Force", "Hunter2", "-AsPlainText -Force"],
    ["ConvertTo-SecureString -String Hunter2Secret -AsPlainText", "Hunter2", "-AsPlainText"],
    ["(ConvertTo-SecureString 'P4ss;word' -AsPlainText)", "word", "-AsPlainText)"],
  ]
  for (const [input, leaked, kept] of cases) {
    const output = redact(input)
    assert.ok(!output.includes(leaked), output)
    assert.ok(output.includes(kept), output)
    assert.match(output, /<SECRET>/, input)
  }
  // 変数や普通の語、ポートは伏せない。
  for (const input of [
    "docker run -p 8080:80 nginx",
    "docker login -u bob -p $REGISTRY_PASSWORD registry",
    "sshpass -f pass.txt ssh -p 2222 host",
    "ConvertTo-SecureString $plain -AsPlainText -Force",
    "net use Z: /delete",
    "fix secret handling and token refresh",
    "AWS_SESSION_TOKEN abc",
    "git log -p",
  ])
    assert.equal(redact(input), input)
})

test("秘匿: 空白を含む利用者のフォルダー名は、名前全体を伏せる", () => {
  for (const [input, expected] of [
    ['cd "C:\\Users\\John Smith\\Documents"', 'cd "C:\\Users\\<USER>\\Documents"'],
    ["/mnt/c/Users/John Smith/x", "/mnt/c/Users/<USER>/x"],
    // Linux・macOSの利用者名は空白を含まない。後に続く別の引数を名前と取り違えず、審査に見せる。
    ["ls /home/alice src/x", "ls /home/<USER> src/x"],
    ["cp /Users/alice evil/x", "cp /Users/<USER> evil/x"],
    ["cat /home/alice/x /home/bob/y", "cat /home/<USER>/x /home/<USER>/y"],
    ["cd C:\\Users\\alice && dir", "cd C:\\Users\\<USER> && dir"],
    [JSON.stringify("C:\\Users\\John Smith\\x"), JSON.stringify("C:\\Users\\<USER>\\x")],
  ] as const)
    assert.equal(redact(input), expected)
})

test("秘匿: URLの認証情報は、パスワードに / や @ があっても伏せ、ホストは残す", () => {
  for (const [input, expected] of [
    ["git clone https://user:pa/ss@github.com/x", "git clone https://<SECRET>@github.com/x"],
    ["git clone https://u:p@ss@host/x", "git clone https://<SECRET>@host/x"],
    ["npm i https://u:pw@registry.example.com/@scope/pkg", "npm i https://<SECRET>@registry.example.com/@scope/pkg"],
    ["git clone https://me:hunter22@example.com/x", "git clone https://<SECRET>@example.com/x"],
  ] as const)
    assert.equal(redact(input), expected)
  assert.equal(redact("curl https://example.com:8443/path"), "curl https://example.com:8443/path")
})

test("秘匿: JSONの引用符の逃がし、$ で始まる値、APIの応答の鍵、各社の鍵の形式を伏せる", () => {
  const cases: [string, string][] = [
    ['{"password":"ab\\"cdSECRETTAIL"}', "SECRETTAIL"],
    ["password=$ecretValue123", "ecretValue"],
    ["Invalid API key: plainkey1234567890", "plainkey"],
    ["api_key=plainkey1234567890", "plainkey"],
    ["apikey: plainkey1234567890", "plainkey"],
    ["bad header x-api-key: plainkey1234567890", "plainkey"],
    [`SG.${"a".repeat(22)}.${"B".repeat(43)}`, "aaaaaaaa"],
    [`dop_v1_${"0123456789abcdef".repeat(4)}`, "0123456789abcdef"],
    ["https://discord.com/api/webhooks/123456789012/abcdefghijklmnopqrstuvwxyz_-0123", "abcdefghijklmnop"],
  ]
  for (const [input, leaked] of cases) assert.ok(!redact(input).includes(leaked), redact(input))
  assert.equal(redact('{"password":"ab\\"cd"}'), '{"password":<SECRET>}')
  assert.equal(redact("https://discord.com/api/webhooks/1/abcdefghijkl"), "https://discord.com/api/webhooks/<SECRET>")
  // 変数の参照は残す。
  for (const input of ["echo token=$TOKEN", "password=${PASS}", "password=$env:DB_PASS", "token=$(cat t.txt)"])
    assert.equal(redact(input), input)
})

test("秘匿: 追加した形式も、1 MBの悪意ある入力で時間をかけない", () => {
  const units = [
    "docker login ",
    "sshpass -p ",
    `sshpass${" -fa".repeat(120)} `,
    `sshpass${" -f a".repeat(100)} `,
    "net use \\\\",
    "ConvertTo-SecureString '",
    'ConvertTo-SecureString "a',
    "a://x:@a",
    "https://a:",
    "https://a:@",
    'password:"\\',
    'password:"',
    "password ",
    "token a1b2c3d4 ",
    "api key ",
    "C:\\Users\\a b ",
    "C:\\Users\\a b c d e",
    "/home/a b ",
    "/home/a ",
    "SG.",
    "dop_v1_",
    "https://discord.com/api/webhooks/1/",
    "-enc ",
    "'-e','",
  ]
  for (const unit of units) {
    const text = unit.repeat(Math.ceil(1_000_000 / unit.length))
    const start = performance.now()
    redact(text)
    decodeCommands(text)
    assert.ok(performance.now() - start < 2000, `${unit}: ${Math.round(performance.now() - start)} ms`)
  }
})

test("意思決定: 同じ質問への答えが2つあれば、失敗とする", async () => {
  const api: DecisionApi = async () => ({
    answers: [
      { type: "predicate", name: "approved", probability: 0.1 },
      { type: "predicate", name: "approved", probability: 0.99 },
    ],
  })
  await assert.rejects(askModel(api, evidence, APPROVAL_QUESTIONS, options), /重複/)
})

test("会話モデル: 回答のJSONに同じ名前の項目が2つあれば、読めない回答とする", async () => {
  const idOf = (prompt: string) => /"id":"([0-9a-f]+)"/.exec(prompt)?.[1] ?? ""
  const ask = (reply: (id: string) => string, questions = APPROVAL_QUESTIONS) =>
    askModel(
      textDecisions(async ({ prompt }) => ({ text: reply(idOf(prompt)) })),
      evidence,
      questions,
      options,
    )
  await assert.rejects(
    ask((id) => `{"id":"${id}","does":"x","asked":"rm","extra":"none","approved":0.1,"approved":0.99}`),
    /読み取れません/,
  )
  // 書き方の違う同じ名前も重複とみなす。
  await assert.rejects(
    ask((id) => `{"id":"${id}","does":"x","asked":"rm","extra":"none","approved":0.1,"\\u0061pproved":0.99}`),
    /読み取れません/,
  )
  await assert.rejects(
    ask((id) => `{"id":"${id}","id":"${id}","does":"x","asked":"rm","extra":"none","approved":0.99}`),
    /読み取れません/,
  )
  // 入れ子の別の対象や、文字列の中の同じ名前は重複ではない。
  const safety = Object.fromEntries(SAFETY_QUESTIONS.map(({ name }) => [name, 0.2]))
  const result = await ask(
    (id) => JSON.stringify({ id, does: 'a "does" b', note: { does: 1 }, list: [{ does: 2 }, { does: 3 }], ...safety }),
    SAFETY_QUESTIONS,
  )
  assert.deepEqual(result, safety)
  assert.deepEqual(
    await ask((id) => `{"id":"${id}","does":"x","asked":"rm","extra":"none","approved":0.95}`),
    { approved: 0.95 },
  )
})

test("証拠: 引用符やコンマを挟む形、全角のダッシュの -EncodedCommand も復号する", () => {
  const encoded = Buffer.from("Remove-Item C:\\work", "utf16le").toString("base64")
  for (const command of [
    `Start-Process pwsh -ArgumentList '-enc','${encoded}'`,
    `Start-Process pwsh -ArgumentList '-enc', '${encoded}'`,
    `Start-Process pwsh -ArgumentList "-enc ${encoded}"`,
    `pwsh "-enc" ${encoded}`,
    `pwsh -EncodedCommand:${encoded}`,
    `pwsh \u2013enc ${encoded}`,
    `pwsh \u2014EncodedCommand ${encoded}`,
    `powershell -enc ${encoded}`,
    `powershell /enc ${encoded}`,
  ])
    assert.deepEqual(decodeCommands(command), ["Remove-Item C:\\work"], command)
  assert.deepEqual(decodeCommands("git commit -m 'encoded something'"), [])
})
