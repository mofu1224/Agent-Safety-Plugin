import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendFile, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Audit, type AuditEntry } from "../src/audit.ts"

const oversized = JSON.stringify({ marker: "old", data: "x".repeat(5 * 1024 * 1024) }) + "\n"
const entry = (index: number): AuditEntry => ({
  operation: { action: "shell", content: `echo ${index}`, segments: [], directory: "/tmp", complete: true, shell: "posix" },
  verdict: { effect: "allow", reason: "test", source: "rule" },
  mode: "enforce",
  model: "p/m",
  original: "allow",
  elapsedMs: index,
})

async function verifyEntries(path: string, count: number) {
  const archive = await readFile(`${path}.1`, "utf8")
  const current = await readFile(path, "utf8")
  assert.ok(archive.startsWith(oversized), "直前の世代の監査記録が失われた")
  const lines = (archive.slice(oversized.length) + current).trim().split("\n").filter(Boolean)
  const ids = lines.map((line) => JSON.parse(line).elapsedMs).sort((a, b) => a - b)
  assert.deepEqual(ids, Array.from({ length: count }, (_, id) => id))
}

test("監査: 書きかけの末尾を残したまま次の行から追記する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-recovery-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  const partial = '{"action":"shell","reason":"中断'
  await writeFile(path, partial)
  const audit = new Audit(path, false)
  await audit.write(entry(1))
  await audit.write(entry(2))
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n")
  assert.equal(lines.shift(), partial)
  assert.deepEqual(lines.map(line => JSON.parse(line).elapsedMs), [1, 2])
})

test("監査: 複数インスタンスが同時に回転しても直前の世代と新しい記録を保つ", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  await writeFile(path, oversized)
  const count = 128
  await Promise.all(Array.from({ length: count }, (_, id) => new Audit(path, false).write(entry(id))))
  await verifyEntries(path, count)
})


test("監査: 別プロセスのフックが同時に記録しても、回転した世代を保つ", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  await writeFile(path, oversized)
  const code = `import { Audit } from ${JSON.stringify(new URL("../src/audit.ts", import.meta.url).href)};
const [path, id] = process.argv.slice(1);
process.stdout.write("ready\\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
await new Audit(path, false).write({ ...${JSON.stringify(entry(0))}, elapsedMs: Number(id) });
process.stdin.pause();`
  const count = 8
  const children = Array.from({ length: count }, (_, id) => spawn(process.execPath,
    ["--input-type=module", "--eval", code, path, String(id)], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }))
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill() })
  const errors: string[] = Array.from({ length: count }, () => "")
  children.forEach((child, index) => child.stderr.on("data", (chunk: Buffer) => { errors[index] += chunk.toString() }))
  const completions = children.map((child, id) => once(child, "close").then(([code]) => assert.equal(code, 0, errors[id])))
  const ready = children.map((child) => Promise.race([
    once(child.stdout, "data").then(([chunk]) => assert.match(String(chunk), /ready/)),
    once(child, "close").then(() => { throw new Error("子プロセスが準備前に終了しました") }),
  ]))
  // 最初の書き込みを、別々のフックプロセスで同じ時期に始める。
  await Promise.all(ready)
  for (const child of children) child.stdin.end("go")
  await Promise.all(completions)
  await verifyEntries(path, count)
  assert.deepEqual((await readdir(dir)).sort(), ["audit.jsonl", "audit.jsonl.1"])
})

test("監査: 回転中や回転の印が取れない場合も、待たずに追記する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  const lock = `${path}.rotate.lock`
  await writeFile(path, oversized)
  await writeFile(lock, String(process.pid))
  // 古い印でも現に生きているプロセスのものなら消してはならない。
  await utimes(lock, 1, 1)
  await new Audit(path, false).write(entry(0))
  assert.ok((await readFile(path, "utf8")).startsWith(oversized))
  assert.equal(await readFile(lock, "utf8"), String(process.pid))
  await assert.rejects(readFile(`${path}.1`, "utf8"), { code: "ENOENT" })
  await rm(lock)
  await new Audit(path, false).write(entry(1))
  await verifyEntries(path, 2)
})

test("監査: 異常終了で残った古い空の回転ロックを回収する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  const lock = `${path}.rotate.lock`
  await writeFile(path, oversized)
  await writeFile(lock, "")
  await utimes(lock, 1, 1)
  await Promise.all(Array.from({ length: 24 }, (_, id) => new Audit(path, false).write(entry(id))))
  await verifyEntries(path, 24)
  assert.deepEqual((await readdir(dir)).sort(), ["audit.jsonl", "audit.jsonl.1"])
})

test("監査: 次の回転では .1 を直前の世代に置き換える", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  await writeFile(path, oversized)
  const audit = new Audit(path, false)
  await audit.write(entry(0))
  assert.equal(await readFile(`${path}.1`, "utf8"), oversized)
  await appendFile(path, oversized.replace('"old"', '"new"'))
  const previous = await readFile(path, "utf8")
  await audit.write(entry(1))
  assert.equal(await readFile(`${path}.1`, "utf8"), previous)
  assert.equal(JSON.parse((await readFile(path, "utf8")).trim()).elapsedMs, 1)
})


test("監査: 回収中の異常終了で古い印が残っていても、競合せずに回転を再開する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-audit-rotation-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "audit.jsonl")
  const lock = `${path}.rotate.lock`
  await writeFile(path, oversized)
  for (const marker of [lock, `${lock}.recover`]) {
    await writeFile(marker, "")
    await utimes(marker, 1, 1)
  }
  await Promise.all(Array.from({ length: 24 }, (_, id) => new Audit(path, false).write(entry(id))))
  await verifyEntries(path, 24)
  assert.deepEqual((await readdir(dir)).sort(), ["audit.jsonl", "audit.jsonl.1"])
})
