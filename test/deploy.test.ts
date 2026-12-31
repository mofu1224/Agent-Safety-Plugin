import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { test } from "node:test"
import { promisify } from "node:util"
import { deploy, deploymentTarget, deployedAgyHooks } from "../scripts/deploy.ts"

const run = promisify(execFile)
const root = join(import.meta.dirname, "..")
const script = join(root, "scripts", "deploy.ts")

test("配置: 並行する配置は1つの完成版を共有し、一時ファイルを残さない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { ...process.env, XDG_DATA_HOME: dir }
  const target = await deploymentTarget(root, env)
  // 同一プロセスでは全ての呼び出しが作業中になる。CLIでも同じ配置先を共有できる。
  const results = await Promise.all(Array.from({ length: 6 }, () => deploy(root, env)))
  assert.equal(results.filter((r) => r.created).length, 1)
  assert.ok(results.every((r) => r.target === target))
  assert.deepEqual(await readdir(dirname(target)), [basename(target)])
  for (const item of await readdir(join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (!item.isFile()) continue
    // parentPathはNodeが返すため、サブディレクトリもファイルの相対位置を保持する。
    const source = join(item.parentPath, item.name)
    const relative = source.slice(join(root, "src").length + 1)
    assert.deepEqual(await readFile(join(target, "src", relative)), await readFile(source))
  }
  for (const file of ["package.json", "LICENSE", ".antigravity-plugin/plugin.json"]) {
    assert.deepEqual(await readFile(join(target, file)), await readFile(join(root, file)))
  }
  assert.equal(await readFile(join(target, "hooks.json"), "utf8"), deployedAgyHooks(await readFile(join(root, "hooks.json"), "utf8"), process.execPath))
  const { stdout } = await run(process.execPath, [script], { env })
  assert.match(stdout, /配置済みです:/)
  assert.deepEqual(await readdir(dirname(target)), [basename(target)])
})

test("配置: 別プロセスも同じ配置先に並行して成功する", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-process-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { ...process.env, XDG_DATA_HOME: dir }
  const target = await deploymentTarget(root, env)
  const results = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, [script], { env })))
  assert.equal(results.filter(({ stdout }) => stdout.includes("配置しました:")).length, 1)
  assert.ok(results.every(({ stdout }) => stdout.includes(target)))
  assert.deepEqual(await readdir(dirname(target)), [basename(target)])
  assert.deepEqual(await readFile(join(target, "src", "hook.ts")), await readFile(join(root, "src", "hook.ts")))
})

test("配置: 途中のエラーは自分の一時フォルダだけを片付け、再実行できる", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-failed-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, "source")
  const env = { ...process.env, XDG_DATA_HOME: join(dir, "data") }
  await mkdir(source)
  for (const file of ["src", ".antigravity-plugin", "hooks.json", "package.json"]) {
    await cp(join(root, file), join(source, file), { recursive: true })
  }
  const target = await deploymentTarget(source, env)
  // 別の処理が所有する一時フォルダは削除しない。
  const other = `${target}.tmp-other`
  await mkdir(other, { recursive: true })
  await writeFile(join(other, "keep.txt"), "keep")
  await assert.rejects(deploy(source, env), { code: "ENOENT" })
  assert.deepEqual(await readdir(dirname(target)), [basename(other)])
  assert.equal(await readFile(join(other, "keep.txt"), "utf8"), "keep")
  await cp(join(root, "LICENSE"), join(source, "LICENSE"))
  assert.deepEqual(await deploy(source, env), { target, created: true })
  assert.deepEqual((await readdir(dirname(target))).sort(), [basename(target), basename(other)].sort())
})

test("配置: 配置先と同名の通常ファイルは上書きせずエラーにする", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "safety-deploy-file-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { ...process.env, XDG_DATA_HOME: dir }
  const target = await deploymentTarget(root, env)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, "keep")
  await assert.rejects(deploy(root, env), /配置先がフォルダではありません/)
  assert.equal(await readFile(target, "utf8"), "keep")
  assert.deepEqual(await readdir(dirname(target)), [basename(target)])
})
