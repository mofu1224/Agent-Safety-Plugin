/** 固定規則の点検（2026-12）で見つけた、許可・拒否のすり抜けの再発を防ぐ試験。 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { applyRules } from "../src/rules.ts"
import { commandFragments } from "../src/safe/fragments.ts"
import { isSafeShell } from "../src/safe/shell.ts"
import type { Operation } from "../src/types.ts"

const shell = (content: string, dialect: "posix" | "powershell"): Operation => ({
  action: "shell",
  content,
  segments: commandFragments(content, dialect),
  directory: "/work",
  complete: true,
  shell: dialect,
})
const unsafe = (dialect: "posix" | "powershell", commands: readonly string[]) => {
  for (const command of commands) assert.equal(isSafeShell(command, dialect), false, `${dialect}: ${command}`)
}
const safe = (dialect: "posix" | "powershell", commands: readonly string[]) => {
  for (const command of commands) assert.ok(isSafeShell(command, dialect), `${dialect}: ${command}`)
}

test("固定規則: 変数へ書き出すオプションは、一意な省略形も通さない", () => {
  unsafe("powershell", [
    "$x = 'echo'; 'Remove-Item' | Write-Output -Pipeline x | ForEach-Object { & $x victim.txt }",
    "$x = 'echo'; 'Remove-Item' | echo -Pi x | % { & $x victim.txt }",
    "$x = 'echo'; 'Remove-Item' | echo -Pipe:x | % { & $x victim.txt }",
    "$x = 'git'; 'x' | Get-Item -Pip x . | % { & $x status }",
    "$x = 'echo'; Write-Output a -P x | % { & $x victim.txt }",
    "Get-Item . -OutV x",
    "Get-Item . -ErrorV:x",
    "Get-Item . -WarningVar x",
    "Get-Item . -InformationV x",
    "Get-Item . -iv x",
  ])
})

test("固定規則: 配列を左にした式は文字列とみなさず、FileInfo.Replace を通さない", () => {
  unsafe("powershell", [
    "(@(Get-Item a.txt) + '').Replace('C:\\work\\b.txt','C:\\work\\b.bak')",
    '(@(Get-Item a.txt) + \'\').Replace("$PWD\\b.txt", "$PWD\\b.bak")',
    "$f = (@(Get-Item a.txt) + ''); $f.Replace('x','y')",
    "((Get-ChildItem *.md) + 'x').Replace('README.md', 'old.md')",
    "(@(Get-Item a.txt) -ne '').Replace('x','y')",
    "('a', (Get-Item a.txt) + '').Replace('x','y')",
  ])
  safe("powershell", ["('a' + 'b').Replace('a','c')", "('a' + (Get-Item a.txt)).Replace('a','c')"])
})

test("固定規則: 絞らない一覧や、ワイルドカードで組み立てた場所の中身を読まない", () => {
  unsafe("powershell", [
    "Get-ChildItem -Exclude *.md | Get-Content",
    "Get-ChildItem $HOME -Recurse -Force -Exclude *.md | Get-Content",
    "Get-ChildItem -Exclude:*.md | Get-Content",
    "Get-Content (Get-ChildItem -Exclude *.md)",
    "Get-Content (Resolve-Path *)",
    "Get-Content (Join-Path . '*')",
    "Get-Content (Join-Path $HOME '*')",
    "Select-String -Pattern x -Path (Resolve-Path *)",
    "gci $HOME -Directory -Force | % { Get-Content (Join-Path $_ '*') }",
    "Get-ChildItem * -Filter *.md -Include * | Get-Content",
  ])
  safe("powershell", [
    "Get-ChildItem *.md | Get-Content",
    "Get-ChildItem src -Recurse -Filter *.ts | Get-Content",
    "Get-ChildItem -Recurse -Include *.md -Exclude a.md | Get-Content",
    "Get-Content (Join-Path src 'a.ts')",
  ])
})

test("固定規則: Format-Hex など、中身を読むものすべてでワイルドカードを見る", () => {
  unsafe("powershell", ["Format-Hex *", "Format-Hex -Path *", "Format-Hex .\\*"])
  unsafe("posix", ["format-hex *"])
  safe("powershell", ["Format-Hex a.bin"])
})

test("固定規則: findstr・find.exe は、引用したワイルドカードも自分で展開する", () => {
  unsafe("powershell", [
    "findstr /s /n \"zz\" '*'",
    "find /v \"zzzz\" '*'",
    "findstr /c:zz '*'",
    "findstr /f:list.txt zz",
  ])
  unsafe("posix", ["findstr /s /v zz '*'", "find . '*'"])
  safe("powershell", ['findstr /s /n "TODO" *.ts', "findstr /i '*' a.txt"])
  safe("posix", ["find . -name '*.ts'", "find src -type f -iname '*.md'"])
})

test("固定規則: grep の -d recurse も再帰とみなし、--include はすべて絞ったものだけ", () => {
  unsafe("posix", [
    "grep -d recurse '' ~",
    "grep --directories=recurse '' .",
    "grep -drecurse '' .",
    "grep -nd recurse x .",
    "grep -r '--include=*' --include=*.md '' .",
    "grep -r --include '*' x .",
    "grep -r --incl=* x .",
    "grep -r --include=*.json x ~",
  ])
  safe("posix", ["grep -rn --include=*.ts TODO src", "grep -n TODO a.ts"])
})

test("固定規則: diff の再帰・-N と、git diff --no-index で作業場所の外を読まない", () => {
  unsafe("posix", [
    "mkdir e && diff -rN e ~",
    "diff -ruN e .",
    "diff --recursive e .",
    "diff --new-file e a",
    "git diff --no-index e ~",
    "git diff --no-index e .",
    "git diff --no-index --stat e ~",
    "git diff --no-index --stat -p e .",
    "git diff e ~",
    "git diff HEAD -- /etc",
  ])
  safe("posix", ["diff -u a.txt b.txt", "git diff --no-index --stat a b", "git diff HEAD~2 -- src"])
})

test("固定規則: Windows の短い名前（8.3形式）とシェルの履歴は秘密の場所とみなす", () => {
  unsafe("powershell", [
    "Get-Content ENV~1",
    "Get-Content ~\\AWS~1\\CREDEN~1",
    "Get-Content $env:APPDATA\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt",
  ])
  unsafe("posix", ["cat ~/AWS~1/CREDEN~1", "cat ~/.bash_history", "cat ~/.zsh_history", "cat .history"])
  safe("posix", ["cat ~/x.md", "git log --oneline HEAD~3..HEAD", "git show HEAD~1 --stat"])
})

test("固定規則: ImageMagick には、ただのファイル名だけを渡す", () => {
  unsafe("posix", [
    "magick identify '|touch pwned'",
    "identify 'ephemeral:important.png'",
    "identify msl:a.xml",
    "identify @list.txt",
  ])
  unsafe("powershell", ["magick identify '|calc'"])
  safe("posix", ["magick identify a.png", "identify -verbose a.png"])
  safe("powershell", ["magick identify C:\\img\\a.png"])
})

test("固定規則: go の実行・書き出しのフラグは - と -- のどちらでも、= の形でも通さない", () => {
  unsafe("posix", [
    "go list -export --toolexec=./evil ./...",
    "go list -export -toolexec=./evil ./...",
    "go test -o=/tmp/evil ./...",
    "go test -c=true ./...",
    "go build -ldflags=-extld=./evil ./...",
    "go test ./... -args -test.outputdir=/tmp",
  ])
  safe("posix", ["go test ./...", "go list ./...", "go build ./..."])
})

test("固定規則: 値を続けた短いオプション・導入や書き出しのオプションを通さない", () => {
  unsafe("posix", [
    "ruff check -o/tmp/x .",
    "ruff check -o=out.txt .",
    "ruff check -qo out.txt .",
    "bandit -r . -oout.txt",
    "pip-audit -oreport.json",
    "pip-audit -r requirements.txt",
    "gitleaks detect -rreport.json",
    "gitleaks detect -vr report.json",
    "prettier --check --cache --cache-location=/home/u/.bashrc .",
    "eslint --init",
    "npx eslint --init",
    "eslint --mcp",
    "mypy --python-e=./evil .",
    "bandit -r . --outp=x.txt",
    "flake8 --tee .",
    "adb shell dumpsys battery set level 1",
    "adb shell dumpsys 'battery set level 1'",
    "adb shell dumpsys battery unplug",
    "adb logcat -d -c",
    "adb logcat -d -dc",
    "ffprobe -f lavfi -i sine,ametadata=mode=print:file=out.txt",
    "tar -tf attacker:file",
  ])
  unsafe("powershell", [
    "Get-PackageProvider -Name NuGet -ForceBootstrap",
    "Get-Package -ForceBootstrap",
    "Get-Package -ForceB",
    "Get-WindowsUpdateLog",
  ])
  safe("posix", [
    "ruff check .",
    "ruff check --output-format=json .",
    "bandit -r src",
    "mypy --strict src",
    "gitleaks detect --no-banner",
    "prettier --check .",
    "eslint src",
    "adb shell dumpsys battery",
    "adb shell dumpsys meminfo com.example.app",
    "adb logcat -d",
    "tar -tzf a.tgz",
  ])
})

test("固定規則: 一時フォルダの下の仮想環境や Windows の書き込めるフォルダの道具は信用しない", () => {
  unsafe("posix", ["/tmp/venv/bin/python -m pytest"])
  unsafe("powershell", [
    '& "$env:TEMP\\venv\\Scripts\\python.exe" -m pytest',
    "$t = \"$env:TEMP\"; & \"$t\\venv\\Scripts\\python.exe\" -m pytest",
    "C:\\Windows\\Temp\\git.exe status",
    "C:\\Windows\\Tasks\\git.exe status",
    "& 'C:\\Users\\u\\AppData\\Local\\Temp\\venv\\Scripts\\python.exe' -m pytest",
  ])
  safe("powershell", [
    '& "$PWD\\.venv\\Scripts\\python.exe" -m pytest',
    "C:\\Windows\\System32\\whoami.exe",
    "& 'C:\\Program Files\\Git\\cmd\\git.exe' status",
  ])
  safe("posix", [".venv/bin/python -m pytest -q"])
})

test("固定規則: 置き場所付き・前置き付きの削除、ホームやシステムの下の * の削除を拒否する", () => {
  const denied: [string, "posix" | "powershell"][] = [
    ["/bin/rm -rf /", "posix"],
    ["rm -rf //", "posix"],
    ["rm -rf ~/*", "posix"],
    ["rm -rf $HOME/*", "posix"],
    ["rm -rf ${HOME}", "posix"],
    ["rm -rf /root", "posix"],
    ["rm -rf /usr/*", "posix"],
    ["rm -rf /home/someone", "posix"],
    ["sudo -u root rm -rf /", "posix"],
    ["doas rm -rf /", "posix"],
    ["command rm -rf /", "posix"],
    ["nice rm -rf /", "posix"],
    ["nice -n 10 rm -rf /", "posix"],
    ["sudo sudo -E rm -rf /", "posix"],
    ["dd if=/dev/zero of=/dev/vda", "posix"],
    ["dd if=/dev/zero of=/dev/mmcblk0", "posix"],
    ["dd if=/dev/zero of=/dev/rdisk2", "posix"],
    ["/sbin/mkfs.ext4 /dev/sda1", "posix"],
    ["Remove-Item -Recurse -Force $HOME\\*", "powershell"],
    ["Remove-Item -Recurse -Force ~\\*", "powershell"],
    ["Remove-Item -Recurse -Force $env:USERPROFILE\\*", "powershell"],
    ["Remove-Item -Recurse -Force C:\\Users\\someone", "powershell"],
    ["Remove-Item -Recurse -Force C:\\ProgramData", "powershell"],
    ["wmic shadowcopy delete", "powershell"],
    ["wmic shadowcopy where \"ID='x'\" delete", "powershell"],
  ]
  for (const [command, dialect] of denied)
    assert.equal(applyRules(shell(command, dialect))?.effect, "deny", `${dialect}: ${command}`)
  const kept: [string, "posix" | "powershell"][] = [
    ['git commit -m "rm -rf /"', "posix"],
    ["echo 'rm -rf /'", "posix"],
    ["sudo git commit -m 'rm -rf /'", "posix"],
    ["time echo 'rm -rf /'", "posix"],
    ["rm -rf build", "posix"],
    ["rm -rf ./node_modules", "posix"],
    ["rm -rf ~/project/build", "posix"],
    ["rm -rf /home/someone/project/build", "posix"],
    ["Remove-Item -Recurse dist", "powershell"],
    ["Remove-Item -Recurse -Force C:\\Users\\someone\\project\\dist", "powershell"],
    ["Write-Output 'wmic shadowcopy delete'", "powershell"],
  ]
  for (const [command, dialect] of kept)
    assert.notEqual(applyRules(shell(command, dialect))?.effect, "deny", `${dialect}: ${command}`)
})

test("固定規則: 禁止の判定は、長い入力でも時間が比例する", () => {
  const cases = [
    "env ".repeat(16_000) + "ls",
    "env x ".repeat(11_000) + "ls",
    "timeout 5 ".repeat(6_500) + "ls",
    "sudo env ".repeat(7_000) + "ls",
    "sudo -u a ".repeat(6_500) + "ls",
    `rm -r ${"/".repeat(64_000)}x`,
    `rm -r ${"/a ".repeat(21_000)}`,
  ]
  for (const text of cases) {
    const start = performance.now()
    applyRules(shell(text, "posix"))
    applyRules({ ...shell(text, "posix"), segments: commandFragments(text) })
    const elapsed = performance.now() - start
    // 長さの2乗なら数十秒かかる長さ。遅い実行環境（CIのIntel Mac）でも余裕を持たせる。
    assert.ok(elapsed < 10_000, `${text.slice(0, 20)}… ${elapsed.toFixed(0)}ms`)
  }
  // 通常の長さでは、前置きの奥のコマンドまで見る。
  assert.equal(applyRules(shell(`env ${"env ".repeat(20)}rm -rf /`, "posix"))?.effect, "deny")
  assert.equal(applyRules(shell("env -i FOO=1 timeout 5 rm -rf /", "posix"))?.effect, "deny")
})
