---
type: README
title: "Agent-Safety-Plugin"
description: OpenCode・Claude Code・Codex CLI・Antigravity CLIのコマンド実行を、任意のモデルで審査するプラグインの使い方。
---

# Agent-Safety-Plugin

OpenCode V2がコマンドを実行する前に、選んだモデルで安全性を審査するプラグインです。OpenCodeで使えるモデルなら、どのAPIのものでも使えます。

Claude Code・Codex CLI・Antigravity CLI（`agy`）でも、フックとして同じ審査を使えます。[Claude Code・Codex CLI・Antigravity CLIで使う](#claude-codecodex-cliantigravity-cliで使う)を参照してください。

## 仕組み

1. 設定の `deny` は、OpenCodeがそのまま拒否します。
2. 固定規則が、登録済みの安全な操作（読み取り、版や使い方の表示、URLの取得、テスト・型検査・ビルド・整形などの定型の処理、固定済みの依存の導入、`git add` や `git commit` などの戻せる操作）をモデルを通さずに許可し、システム全体の削除などを拒否します。書き方の解釈が分かれるもの、秘密情報らしいパスを含むものはモデルの審査に回します。
3. 1段目：それ以外は、ユーザーがその操作を承認しているかだけをモデルに尋ねます。承認があれば、そのまま実行します。
4. 2段目：承認がなければ、エージェントが自分で決めた操作とみなし、安全かを危険の種類ごとにモデルに尋ねます。会話は渡さず、操作だけで判断します。安全なら実行し、危険なら拒否します。

| 状況 | 判定 |
| --- | --- |
| 1段目：対象を明示したユーザーの承認がある | `allow`（危険の有無は調べない） |
| 2段目：承認はないが、危険が検出されない | `allow` |
| 2段目：承認がなく、危険がある | `deny`（`onRisk` を `ask` にすると人に確認） |
| 2段目：承認がなく、秘密情報を漏らす確率が高い | `deny`（`onRisk` によらない） |
| 時間切れ、接続不可、API障害、回答の欠落、会話を取得できない、全文を確認できない、設定の誤り | `ask` |

混雑（429）や一時的な障害は1回だけ再試行し、応答がないまま制限時間の半分が過ぎると、もう1つ要求を出して先の答えを使います。会話の取得、2つの段、再試行を含め、`timeoutMs` を超えて待つことはありません。

人に確認するのは、モデルが判断できなかったときだけです。拒否されたエージェントには、理由と、必要なら会話でユーザーの承認を得るよう伝えます。非対話の実行では、`ask` は拒否されます。

## CLIの表示

OpenCodeのCLIの入力欄の下（パス名の上）に、開いている会話の審査の状態を1行で出します。追加の設定は要りません。背景は、許可が薄い緑、拒否が薄い赤、審査中が灰色、要確認が薄い黄です。

```
◌ 審査中 承認の判断 412ms  node build.js                                        許可12 拒否1 要確認0
◌ 審査中 安全性の判断 903ms  node build.js                                      許可12 拒否1 要確認0
✓ 許可 安全と判断 1.0s  node build.js                                           許可13 拒否1 要確認0
✓ 許可 承認あり（98%） 566ms  git push origin main                              許可14 拒否1 要確認0
✓ 許可 固定規則: 登録済みの操作  git status --short                             許可15 拒否1 要確認0
✗ 拒否 元に戻せない変更（98%）・承認なし（12%） 1.2s  git push --force origin main  許可15 拒否2 要確認0
? 要確認 審査失敗: 時間切れ 8.0s  make                                          許可15 拒否2 要確認1
```

- どの行も「記号 状態 理由 時間」の順です。時間はモデルの審査にかかった時間で、1秒未満は `ms`、1分未満は `s`、それ以上は `m` と `s`（例: `1m05s`）で出します。固定規則で決まったものには付きません。
- 理由は、エージェントへ返す文（`安全審査で拒否: …`、`安全審査で要確認: …`）と同じものです。
- サブエージェントの審査も、元の会話に出します。件数はCLIを起動してからのものです。
- 入力欄の代わりに許可を求める画面が出ている間は隠れます。
- 入力欄の下端の線に重ねて出します。OpenCodeの更新で入力欄の形が変わると、位置がずれることがあります。
- コマンドは秘匿処理をしてから表示します。表示に失敗しても、審査には影響しません。

## 必要なもの

- OpenCode 2.2.0以降（2.2.0・2.3.0・2.4.0〜2.4.3・2.6.0・2.6.3・2.6.4で動作を確認。2.1以前には審査のAPIがありません。審査に使うAPIは実験的なため、更新時は動作を確認してください）
- Windows・macOS・Linuxのいずれか。シェルはPowerShell・bash・zsh・sh（ほかのシェルでは、安全な操作もモデルが審査します）
- OpenCodeで使えるモデル1つ

## モデルとAPI

`model` に、OpenCodeのモデルを `provider/model` の形式で書きます。変種は `provider/model#variant` です。鍵や接続はOpenCodeが管理し、このプラグインは扱いません。

| 種類 | 尋ね方 |
| --- | --- |
| 意思決定モデル（`type: decision`） | 質問ごとの確率を、専用のAPIで受け取る。速く、確率のぶれが小さい |
| 会話モデル（それ以外のLLM） | 確率をJSONで答えさせる。毎回変わる番号の入った回答だけを採用し、読み取れなければ1回尋ね直す |

種類は自動で見分けます。`method` で固定もできます。会話モデルでは、考える量の少ない変種（`#none`、`#low` など）を選ぶと速くなります。

```sh
opencode api get "/api/model"
opencode api get "/api/model?types=decision"
```

クラウドの主なプロバイダーは `/connect` で接続します。一覧にないAPIや手元のサーバーは、OpenCodeの `providers` に登録します。OpenAI互換、OpenAI Responses、Anthropic互換、Google、Azure、Bedrockなどの形式を `package` で選べます。

```jsonc
{
  "providers": {
    "my-api": {
      "env": ["MY_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:8080/v1" },
      "models": { "my-model": {} }
    }
  },
  "plugins": [
    { "package": "github:mofu1224/Agent-Safety-Plugin", "options": { "model": "my-api/my-model" } }
  ]
}
```

会話モデルには、1段目の判定の前に「何をするか・何を頼まれたか・依頼を超える部分」を書かせ、超える部分があれば承認とみなしません。そのため、意思決定モデルより過剰な拒否が増えることがあります。

判定の正確さはモデルで変わります。使う前に[評価](#開発)し、見逃しがあればモデルかしきい値を変えてください。

## 導入

`opencode.json` か `opencode.jsonc` の `plugins` に、上の例のように `github:mofu1224/Agent-Safety-Plugin` を書きます。`#` に続けてコミットを指定すると、版を固定できます。プラグインは実行時の依存を持ちません（CLIの表示に使う `solid-js` と `@opentui` は、OpenCodeが用意します）。

2.2.0で、Opencode-Safety-PluginからAgent-Safety-Pluginに改名しました。配置先・監査記録・設定の場所にある `opencode-safety-plugin` は、`agent-safety-plugin` に変わります。以前の監査記録は元の場所に残ります。`npm run mode` は、以前の名前の配置を指す登録も切り替えられます。

複製したリポジトリから配置するときは、次を実行します。

```sh
npm run deploy
```

検査に通った版を `~/.local/share/agent-safety-plugin/<版>-<ハッシュ>`（`XDG_DATA_HOME` があればその下）へ写します。開発フォルダを直接 `package` に指定すると、編集のたびに再読込されて読み込みに失敗し、無審査になることがあります。

配置した版は、隔離したOpenCodeで実動を確かめられます。OpenCodeを更新したときも実行してください。

```sh
npm run smoke -- --plugin <配置先>
npm run smoke -- --offline
```

`--offline` は審査を代役に替え、鍵も通信も使いません。

## 運用の開始と停止

`opencode.json` か `opencode.jsonc` に下の設定を書いたあと、次で切り替えます。コメントと書式は残ります。再起動は要りません。

```sh
npm run mode -- enforce
npm run mode -- observe
```

`enforce` は、シェルとシェル相当のMCPの基本設定も `ask` にします。プラグインを読み込めないときに、無審査ではなく人への確認になります。動いている間は、審査の結果だけで決まります。`--package <配置先>` を付けると使う版も差し替え、`--config <設定ファイル>` で対象を指定できます。

リポジトリを複製せずに使うときは、読み込めないときの備えとして、`permissions` の全体の規則（`"action": "*"`）より後ろに次を書いてください。後の一致が優先されるので、さらに後ろで同じ操作を `allow` にすると備えになりません（`npm run mode -- enforce` はこの場合に知らせます）。シェル相当のMCPを使うなら、その操作名も足します。備えとして書いた操作は、同じファイルの `options` の `managedFallback` にも並べてください。無いと自分で決めた確認とみなし、審査に通っても毎回人に確認します。

```jsonc
{
  "plugins": [
    {
      "package": "github:mofu1224/Agent-Safety-Plugin",
      "options": { "model": "openrouter/liquid/d1.3-ultra", "managedFallback": ["shell"] }
    }
  ],
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }]
}
```

`observe` に戻すと、`managedFallback` にある操作の全体の `ask` だけを外します。自分で書いた確認は残ります。

### 2.2.0以前からの更新

以前の版の `enforce` が足した `ask` には、`managedFallback` の印がありません。そのまま新しい版にすると、すべてのコマンドで人に確認します。配置先の差し替えと一緒に、`--adopt` で引き継いでください。

```sh
npm run mode -- enforce --package <新しい配置先> --adopt
```

- `--adopt` は、シェルとシェル相当のMCPの全体（`"resource": "*"`）に付いた `ask` を、すべて備えとして扱います。`git push *` のように範囲を絞った確認は、そのまま残ります。
- 複製せずに `github:` で使っている場合は、上の例のように `managedFallback` を手で足してください。
- 2.2.0以前の版は `managedFallback` を読めず、設定の誤りとしてすべて確認にします。前の版へ戻すときは、`package` と一緒に `managedFallback` も消してください。

## 設定

`opencode.json` の `plugins` に追加します。パスは設定ファイルからの相対で指定できます。

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "../../.local/share/agent-safety-plugin/<版>-<ハッシュ>",
      "options": {
        "model": "openrouter/liquid/d1.3-ultra",
        "mode": "observe"
      }
    }
  ]
}
```

OpenRouterを使う場合は、`/connect` で接続したうえで、データを保持しない経路（ZDR）をモデルごとに指定できます。

```jsonc
{
  "providers": {
    "openrouter": {
      "models": {
        "liquid/d1.3-ultra": {
          "settings": { "provider": { "zdr": true, "data_collection": "deny" } }
        }
      }
    }
  }
}
```

| 項目 | 既定値 | 内容 |
| --- | --- | --- |
| `model` | 必須 | 審査するモデル。`provider/model` か `provider/model#variant` |
| `method` | `auto` | 尋ね方。`decision`（意思決定モデル）か `text`（会話モデル）に固定できる |
| `mode` | `enforce` | `observe` は判定を記録するだけで、実行に影響しない |
| `timeoutMs` | 意思決定モデルは `8000`、会話モデルは `20000` | 審査の制限時間。500〜60000 |
| `thresholds` | `risk: 0.65`、`approval: 0.6`、`deny: 0.9` | 判定のしきい値。`approval` は1段目、`risk` は2段目、`deny` は2段目で秘密情報の漏えいを必ず拒否する確率。モデルを替えたら評価し直す |
| `onRisk` | `deny` | 危険で承認のない操作の扱い。`ask` は人に確認する |
| `actions` | シェル、シェル相当のMCP（`*_bash`・`*_execute_command` など名前で判断）、保護するファイルの編集（`edit`） | 審査する権限アクション。`*` を使える。名前から分からないMCPのツールは足す。指定すると既定の一覧を置き換える |
| `safeCommands` | `[]` | モデルを通さずに許可するコマンド。全体が一致するものだけ。末尾の ` *` は0個以上の引数を表す。ただし記号（`& | < > ^ % ! " ; $` など）・ワイルドカード（`* ? [`）を含むもの、`-` で始まるもの（オプション）、作業場所の外を指すもの（`/`・`\`・`~` で始まる、`C:` などのドライブ、パスの区切りとしての `..`）は当てはまらない。`["./tool.cmd check", "./tool.cmd search *"]` のように書く |
| `resolveAsk` | `true` | CLIが既定で確認する操作を、固定規則またはモデルで審査する |
| `managedFallback` | なし | 読み込めないときの備えとして、全体を `ask` にした操作の一覧。`npm run mode` が書く。ここにある操作の全体の `ask` は、自分で決めた確認とみなさない |
| `audit` | `true` | 監査記録を残す |
| `auditCommands` | `false` | 監査記録に、秘匿処理したコマンドを含める |

既定の確認だけを代行します。明示した確認規則に一致すれば、審査に通っても確認を残します。拒否は解除しません。既定で許可されている操作の審査範囲は変わりません。

確認規則は、OpenCodeのJSON・JSONCの `permissions`（旧 `permission` とエージェント別設定を含む）、Claude Codeの `permissions.ask`、Codexの `.rules` の静的な `prefix_rule` から読み取ります。読み込めないときの備えの `ask` は `managedFallback` で区別します（以前の版で足したものは[引き継ぎ](#220以前からの更新)が要ります）。読めない設定ファイルがあるときは、確認を残します。計画中のエージェント（`plan`）でも、シェルなど審査の対象の操作は同じように審査し、それ以外の確認は人に任せます。

CLIから規則の出所が通知されないため、Markdownのエージェント設定、動的な規則、起動引数や複雑なパターンなどは判別できない場合があります。必ずCLIの確認を残す場合は `resolveAsk: false` を指定してください。

監査記録は `$XDG_STATE_HOME/agent-safety-plugin/audit.jsonl` に書きます。未設定時は `~/.local/state` を使います。 記録が5 MiBを超えると直前の世代を `audit.jsonl.1` に移して続けます。複数のCLIが同時に書くときは回転を1つに絞り、回転できない場合も追記を続けます。異常終了で古い回転用の印が残っても、安全に回収できる場合は次の書き込みで回転を再開します。

## 外部へ送る情報

選んだモデルの提供元へ、次を送ります。2段目では、発言とそれに添える文は送りません。

- コマンド全文、またはMCPの入力
- 作業ディレクトリ
- 最上位セッションの直近のユーザー発言と、質問ツールへの回答（合わせて最大10件）
- 短い発言（200文字以下）の直前にエージェントが書いた文（末尾の2,000文字）と、回答した質問の文。「はい」などが何への返事かを判断するために使い、承認の言葉とはみなさない

トークン、パスワード、秘密鍵、メールアドレス、ユーザーフォルダ名は、形式から判別できる範囲で伏せます。すべての秘密情報を検出できるわけではありません。それ以外のエージェントの発言とツールの出力は送りません。

## Claude Code・Codex CLI・Antigravity CLIで使う

ツールを実行する前のフック（`PreToolUse`）から `src/hook.ts` を呼び、OpenCodeと同じ固定規則と2段の審査を行います。OpenCodeは使わず、審査モデルのAPIを直接呼びます。

### 必要なもの

- Node.js 24以降（`node` を起動できること）
- Claude Code 2.1.295以降（2.1.325で動作を確認）、フックに対応したCodex CLI（0.178.0で動作を確認）、または Antigravity CLI（`agy` 1.6.0で動作を確認）
- 審査モデルのAPIの鍵（環境変数に入れる）

### 設定

`~/.config/agent-safety-plugin/config.json` に書きます（`XDG_CONFIG_HOME` があればその下。環境変数 `SAFETY_PLUGIN_CONFIG` か、登録時の `--config` で場所を変えられます）。項目は[設定](#設定)と同じで、APIの接続先の `providers` を加えます。

```json
{
  "model": "openrouter/liquid/d1.3-ultra",
  "providers": {
    "openrouter": { "body": { "provider": { "zdr": true, "data_collection": "deny" } } }
  }
}
```

`openrouter`（鍵は `OPENROUTER_API_KEY`）、`openai`（`OPENAI_API_KEY`）、`anthropic`（`ANTHROPIC_API_KEY`）は書かなくても使えます。同じ名前で書くと、項目ごとに上書きします。

| 項目 | 内容 |
| --- | --- |
| `api` | `openrouter`（OpenRouterの意思決定APIと会話API）、`openai`（OpenAI互換の `/chat/completions`）、`anthropic`（Messages API） |
| `baseURL` | APIのURL。例: `http://127.0.0.1:8080/v1` |
| `apiKeyEnv` | 鍵を読む環境変数の名前。鍵の要らないサーバーでは `null` |
| `headers` | 足すヘッダー |
| `body` | 要求の本文に足す値（OpenRouterの経路の指定など） |

意思決定モデルを使えるのは `api: "openrouter"` だけで、ほかは会話モデルとして尋ねます。`method: "auto"` で見分けた結果は、モデルごとに状態の場所（`$XDG_STATE_HOME/agent-safety-plugin/status/methods.json`）に覚え、次の呼び出しからは試し直しません。変種（`#low` など）は、`openai` では `reasoning_effort`、`openrouter` では `reasoning.effort` として送ります。`anthropic` では変種を使いません。`baseURL` に認証情報（`https://user:pass@…`）は書けません。鍵は `apiKeyEnv` か `headers` で渡します。

鍵の環境変数は、Claude CodeやCodexを起動する前に設定してください。鍵が無いと審査に失敗し、人の確認（Codexでは拒否）になります。

### 登録

導入済みの全環境（OpenCode・Claude Code・Codex CLI・Antigravity CLI）をまとめて配置・設定する場合は、次を実行します。変更前に自動で設定の控えを取り、各環境のフック・権限設定・審査状況の表示を一括で更新します。

```sh
npm run setup
```

- `npm run setup -- --dry-run` で変更前に配置先・対象環境・登録予定・設定ファイル候補・削除の有無を確認できます。`--only` などと併用できます。検査、配置、登録、控え作成、削除は実行しません。配置先と対象環境の入口ファイル（表示用も含む）を確認します。まだ自動配置していなければ元のファイルを確認しますが、設定内容や実行の成否までは検査しません。agy のプラグイン導入とフック登録は、CLI の利用可否に応じた両方の予定を表示します。
- `--only opencode,claude,codex,agy` で対象を絞れます。
- `--agy-mode hooks` を付けると、Antigravity CLI で `agy plugin install` の代わりに `~/.gemini/config/hooks.json` へ登録します。
- `--no-status` で表示登録を省き、`--no-backup` で控えを省けます。控えは実行ごとに別のフォルダに保存し、設定ファイルの読込や控えの作成に失敗した場合は登録前に中止します。
- `--clean` で旧版の配置先ディレクトリを削除し、`--clean-backups` で古い設定の控えを削除できます（全環境の更新が成功したときのみ実行します）。どれかの環境の設定がまだ指している旧版は、消さずに知らせます。参照先の確認に必要な設定を読めない場合は旧版の削除を中止します。
- 一部の登録（審査の状態の表示など）ができなかった環境は、結果に `[WARN]` と出ます。

個別に配置・登録する場合は、次を実行します。登録先の設定ファイルのほかの内容と書式は残ります。

```sh
npm run deploy
npm run hooks -- claude --package <配置先>
npm run hooks -- codex --package <配置先>
npm run hooks -- agy --package <配置先>
```

- Claude Codeは `~/.claude/settings.json`（`CLAUDE_CONFIG_DIR` があればその下）の `PreToolUse` と `PermissionRequest` に登録します。
- Codexは `~/.codex/hooks.json`（`CODEX_HOME` があればその下）の `PreToolUse` と `PermissionRequest` に登録します。登録後、Codexで `/hooks` を開いて信頼してください。信頼するまで動きません。
- Antigravity CLIは `~/.gemini/config/hooks.json`（`GEMINI_CONFIG_DIR` があればその下）の `agent-safety-plugin` の `PreToolUse` と、`~/.gemini/antigravity-cli/settings.json` の `statusLine` に登録します。`agy plugin install <配置先>` でプラグインとして入れた場合は、`npm run hooks -- agy --status-only --package <配置先>` で表示だけを登録できます（`hooks.json` とプラグインの両方を入れると、同じ操作を2回審査します）。
- 同時に、[審査の状態の表示](#審査の状態の表示)も登録します。要らないときは `--no-status` を付けます。表示だけを登録・削除するときは `--status-only` を付けます。
- `--config <設定ファイル>` で審査の設定の場所を、`--file <設定ファイル>` でフックの登録先を、`--status-file <設定ファイル>` で表示の登録先を変えられます。`--remove` で外します。`--file` だけを指定したCodexでは、表示は登録しません。
- 登録し直しても、登録したフックの `matcher` に自分で足したツールは残ります（新しい版で増えたツールは足されます）。`*` や空にしたときは、そのまま残します。
- Windowsでは、フックの起動の1行に引用符を使いません。Codexはフックを利用者のシェル（PowerShellなど）で起動し、引用符で始まる1行はコマンドとして動かず、審査されないまま実行されるためです。空白や記号を含むフォルダは 8.3 形式の短い名前に直し、短い名前が無効なドライブでは登録を止めます。そのときは空白や記号の無いパスに配置してください。
- フックと表示は、登録したときの `node` で動かします。Homebrewの `node` は、更新しても変わらない場所（`/opt/homebrew/opt/node/bin/node` など）で登録します。nvmなど、版ごとの場所にある `node` を使っているときは知らせるので、`node` を更新したら登録し直してください。古い場所が消えると、Claude Codeの操作は止まり、Codexは審査せずに実行します。
- `--remove` や `observe` への切替で外した項目の中に書いたコメントは、項目と一緒に消えます。
- 表示を登録できないとき（`config.toml` を書き換えられない形など）は、理由を出して、フックだけを登録します。Codexの `[mcp_servers.agent-safety-status]` に自分で足した項目（`enabled` など）は、入れ直しても残ります。

登録した形のまま、各CLIと同じ起動の仕方でフックと表示の入口を動かして確かめられます。CLIを更新したときや、配置した版を使い始める前に実行してください。審査は接続済みのOpenCodeが中継し（`OPENCODE_BIN` は[開発](#開発)を参照）、`--offline` では代役が答えます。`--model` は `openrouter/<モデル>` だけを受け付け、本物の鍵（`*_API_KEY`・`*_TOKEN`）はフックへ渡しません。

```sh
npm run smoke:hooks -- --plugin <配置先>
npm run smoke:hooks -- --offline
```

Claude Codeは、プラグインとしても入れられます。登録のスクリプトと両方を使うと、同じ操作を2回審査します。

```text
/plugin marketplace add mofu1224/Agent-Safety-Plugin
/plugin install agent-safety-plugin@agent-safety-plugin
```

### 審査の状態の表示

入力欄の下に、開いている会話の審査の状態を常に出します。内容はOpenCodeの表示と同じで、状態・理由・時間、コマンド、会話の中での件数です。

```text
✓ 許可 安全と判断 812ms  npm publish --dry-run                許可12 拒否1 要確認0
```

| | Claude Code | Codex CLI | Antigravity CLI (`agy`) |
| --- | --- | --- | --- |
| しくみ | `~/.claude/settings.json` の `statusLine` | `~/.codex/config.toml` の `[tui] status_line_provider` と、表示用のMCPサーバー `agent-safety-status`（0.178.0で動作を確認） | `~/.gemini/antigravity-cli/settings.json` の `statusLine`（`stack_with_default: true`） |
| 更新 | 約1秒ごとと、会話が進んだとき | 約1秒ごと | 状態が変わったとき（最大300ms間隔） |
| 標準の表示 | 残る（一部の操作のヒントは消える） | 置き換わるため、1行目に選んである項目を出し直す | 残る（標準のステータス行の下に1行追加） |

- すでにほかの `statusLine` や `status_line_provider` を設定していると、上書きせず、フックだけを登録します。
- 更新が約1秒ごとなので、短い審査では「審査中」が出ないまま結果になることがあります。審査している間は、各CLIもフックの実行中の表示を出します。
- 「まだ審査なし」は、この会話で審査の記録がないことだけを表します。Codexでフックを信頼していないときも、この表示のままです。
- Codexで出し直せる項目は、`model`・`model-with-reasoning`・`reasoning`・`current-dir`・`run-state`・`permissions`・`context-used`・`context-remaining`・`codex-version`・`thread-id`・`thread-name` です。ほかの項目は出ません。
- 許可の画面が出る操作では、どちらのCLIも実行の前と許可の画面の前の2回フックを呼びます。直前（2分以内）に同じ会話で同じ操作を許可していれば、2回目は審査し直さず、件数も1つと数えます。
- フックが打ち切られるなどで結果が届かない審査は、約65秒後に「? 中断 審査の結果が届きません」と出します。
- Claude Codeでも、許可を求める画面などが出ている間は、表示が隠れます。
- 表示のために、秘匿処理をしたコマンド（先頭の300文字）と結果を、監査記録と同じ場所の `status` フォルダ（`$XDG_STATE_HOME/agent-safety-plugin/status`、未設定時は `~/.local/state` の下）に書きます。`auditCommands` が `false` でも書きます。3日間更新のない記録は消します。
- Claude Codeの表示は、登録した `node` で動かします。Windowsでは、フックと同じく引用符を使わない形（`C:/PROGRA~1/nodejs/node.exe` など）で登録します。
- Claude Codeをプラグインとして入れたときは、表示は登録されません。`statusLine` に `{ "type": "command", "command": "node <配置先>/src/statusline.ts agent-safety-plugin", "refreshInterval": 1 }` を書いてください。パスの区切りは `/` で、空白を含むパスは `'…'` で囲みます。末尾の `agent-safety-plugin` は目印で、これがあると `npm run hooks` で入れ替えと削除ができます。

### OpenCodeとの違い

| 状況 | Claude Code | Codex CLI | Antigravity CLI (`agy`) |
| --- | --- | --- | --- |
| 許可 | 明示した確認規則があれば通常の流れに任せ、既定の確認は省く | 実行前は通常の流れに任せ、既定の確認は `PermissionRequest` で許可する | `auto_approve` を返し、明示した `Deny`・`Ask` 規則を保ったまま既定の確認を省く（`resolveAsk: false` では `allow` を返して通常の確認に任せる） |
| 拒否 | 拒否 | 拒否 | 拒否（`deny`） |
| 要確認 | 人に確認（`-p` などの非対話では拒否） | 拒否（`PreToolUse` は確認を返せない）。承認の画面の前なら、人に確認 | 人に確認（`ask`） |
| フックを起動できない、時間切れ | 実行させない（`onFailure: "block"`）。許可の画面の前では、そのまま画面を出す | Codexの仕様で、そのまま実行される | `agy` の仕様で、そのまま実行される（`src/hook.ts` 内の失敗は終了コード0で `ask` を返す） |

- 実行の前に審査するのは、Claude Codeでは `Bash`・`PowerShell`・`Monitor`、保護するファイルの `Edit`・`Write`・`MultiEdit`・`NotebookEdit`、`actions` に当たるMCPのツール（`mcp__<サーバー>__<ツール>` を `<サーバー>_<ツール>` として照合）です。Codexでは `Bash`・`apply_patch`・MCPのツールです。Antigravity CLIでは `run_command`・`write_file`・`edit_file`・`call_mcp_tool`（`<ServerName>_<ToolName>` にそろえる）・`mcp_*`・`list_resources`・`read_resource`・`read_url`・`browser_*` です（作業場所の中の通常の編集はモデルを通さずに自動承認し、保護するファイルや作業場所の外の編集・既定で確認になるMCPやWeb操作はモデルで審査します）。ほかのツールを実行の前にも審査するときは、`actions` と、登録した `PreToolUse` のフックの `matcher` の両方に足してください（許可の画面の前は、[次の節](#人に尋ねる場面を減らす)のとおり全部を審査します）。
- 承認として読むのは、会話記録（`transcript_path` / `transcriptPath`）にあるユーザーの発言です。Claude Codeでは `AskUserQuestion` への回答も読みます。サブエージェントの操作では、Claude Codeは元の会話の記録を、Codexは親の会話の記録を、Antigravity CLIは `rootConversationId` の会話記録を読みます。Codexの `request_user_input` やAntigravity CLIの `ask_question` への回答は読みません。CLIが発言の形で差し込む知らせ（バックグラウンドの作業の結果の `<task-notification>` など）は、ユーザーの発言として読みません。どの記録も公開の形式ではなく、CLIの更新で読めなくなると、承認なしとして2段目で判断します。会話の圧縮の前の発言も、記録に残っていれば読みます。
- 会話記録（`~/.claude/projects`、`~/.codex/sessions`、`~/.gemini/antigravity-cli/brain/*/.system_generated`）は、偽の承認を書き込めないよう保護するファイルとして扱い、編集を審査します。シェルからの書き込みは、ほかのコマンドと同じくモデルが審査します。`CLAUDE_CONFIG_DIR`・`CODEX_HOME`・`GEMINI_CONFIG_DIR` で場所を変えた記録と設定、`--config` で別の場所に置いた審査の設定は、保護の対象になりません。
- フック1回にかかる時間は、固定規則で決まるものが約0.15秒、モデルの審査が要るものが約1秒です（Windows、`liquid/d1.3-ultra` での実測）。
- `observe` でも、審査が終わるまでツールの実行を待たせます。
- 監査記録には、呼び出し元を `host` として残します。

### 人に尋ねる場面を減らす

許可の画面が出る直前（`PermissionRequest`）には、既定の確認なら通常の審査対象外の操作も審査します。明示した確認規則があるときや、審査で決められなかったときは人に尋ねます。

| 許可の画面が出る操作 | 扱い |
| --- | --- |
| 審査の対象の操作（シェル、保護するファイルの編集、`actions` に当たるMCP） | 実行の前と同じ審査。直前に許可していれば、審査し直さずに許可 |
| 作業場所（フックの `cwd`）の中のファイルの編集で、保護するファイルでも、秘密情報らしいパスでも、自動で動く設定（`.mcp.json`、`.vscode/`、`.husky/`、`.pre-commit-config.yaml`、`.claude/`、`.codex/`、`.github/workflows/`、`AGENTS.md`・`CLAUDE.md` など）でもないもの。リンクの先が作業場所の外なら、外の編集として扱う | モデルを通さずに許可（`固定規則: 作業場所の中の編集`） |
| それ以外（作業場所の外の編集、`WebFetch`、承認の要るほかのツールなど） | モデルで審査し、許可か拒否を返す |
| `AskUserQuestion`・`ExitPlanMode`、計画モード（`plan`）の間の編集と、審査の対象外の操作 | 許可を返さず、各CLIの通常の画面に任せる（計画モードでも、シェルなどは上と同じ審査） |

- `resolveAsk: false` では許可を返さず、`observe` では何も返しません。どちらも、これまでどおり人に尋ねます。
- 実行の前（`PreToolUse`）に対象外の操作を審査しないのは変わりません。許可の画面が出ない操作（各CLIの設定で許可済みのものなど）は、審査しません。
- ドライブの直下、ホームとその上のフォルダ、OSの置き場所（`/etc`、`C:\Windows` など）を開いているときは、作業場所とみなさず、編集をモデルで審査します。
- 作業場所の中の編集を許可するのは、各CLIが許可の画面を出すときだけです。編集の中身は見ません（Gitなどで戻せる前提です）。

## 限界

- サンドボックスではありません。許可した後の動作は制限できません。
- 実行されるスクリプトファイルの中身は読みません。`npm test`、`./check.ps1`、`python tools/verify_x.py` のような、名前から検証と分かるものはモデルを通さないため、書き換えられたスクリプトもそのまま実行されます。
- ファイル編集は、Gitの設定やフック、SSH、シェルの設定、ログイン時の自動起動、OpenCode・Claude Code・Codex CLIとこのプラグインの設定だけを審査します（Claude Code・Codex CLIで許可の画面が出るときは、作業場所の外の編集も審査します）。`webfetch`、Code Modeの `fetch`、画面操作のMCPは既定では審査しません。
- 固定規則で許可する `git status` などは、展開済みの信頼できないリポジトリの `.git/config` の影響を受けることがあります。
- 作業場所の中に置いた道具（`./tools/git.exe` など）は、同じ名前の別物を置けるため、仮想環境（`.venv/Scripts`・`venv/bin` など）と `node_modules/.bin` のものだけを固定規則で許可します。`python -m` は決まったモジュールだけで、場所を指定した Python は仮想環境か標準のインストール先のものだけです。ほかはモデルの審査に回します。
- 禁止の判定（システム全体の削除など）は、コマンドを構文として読んで行い、引用の中の文字列（コミットのメッセージなど）では拒否しません。`bash -c`・`pwsh -c`・`cmd /c`・`ssh`・`eval`・`Invoke-Expression` の中身と、`env`・`timeout`・`xargs`・`Start-Process` などが起動するコマンドも判定に含めます。
- プロジェクト側の設定で無効化や上書きをされる可能性があります。信頼できないリポジトリは開かないでください。
- 自動化は登録時に1回だけ審査され、以後の実行では審査されません。
- 承認として読むのは、最上位の会話に書かれたユーザーの発言と、質問ツールへの回答だけです。OpenCodeでは、会話が圧縮されると、圧縮前の承認は読めません（Claude Code・Codex CLIは、記録に残っていれば読みます）。
- 1段目で承認と判定された操作は、危険でもそのまま実行します。承認の判定の誤りを、2段目で止めることはできません。
- 2段目は会話を見ないため、「しないで」と言われた操作でも、安全と判断すれば実行します。
- 短い返事は、直前の文に操作と対象が書かれていなければ、承認とみなされません。
- モデルの判定は誤ることがあります。会話モデルは、審査するコマンドの中の文に影響されることがあります。

## 開発

Node.js 24以降を使います。

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run check
```

通知や全文の控えなどに使う機能が無い版のOpenCodeでも読み込み、審査できない操作は人の確認に回します。

評価は、コマンドを実行せずに実際のモデルで判定だけを行います。評価用の文はモデルの提供元へ送られます。

```sh
npm run eval -- openrouter/liquid/d1.3-ultra --risk 0.65
npm run eval -- my-api/my-model
```

見逃しか審査の失敗があると、終了コードが1になります。

Windowsで `opencode` を起動できないときは、`OPENCODE_BIN` に実行ファイルのパスを指定してください。

## ライセンス

[MIT](LICENSE)
