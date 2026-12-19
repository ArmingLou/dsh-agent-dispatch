// v1.12.37：宿主审批的 cd-aware 相对路径解析。
//
// 现场 bug：`cd <工作区外目录> 2>/dev/null && sed … lib/index.js` 里的相对操作数
// 被按**会话 cwd** 解析成 `<会话 cwd>/lib/index.js`（幽灵工作区路径），判定集被
// 搅成 paths-partial，面板把工作区外文件标成「工作区内」。
// 这里覆盖：cd 后解析、无 cd 基线、cd 失败/`cd -`/子 shell/管道/后台列表等保守路径、
// 多命令列表不把 cd 错误扩散，以及 resolveApprovalContext 的端到端口径。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  commandRelativePaths,
  unextractedPathCandidates,
  resolveApprovalContext,
  planCommandCwds,
} from '../lib/host-approval.js'

const NEST = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'dsh-cd-paths-')))
const WS = path.join(NEST, 'ws')
const HOST = path.join(NEST, 'host-webserver')
const SUB = path.join(HOST, 'lib')
mkdirSync(WS, { recursive: true })
mkdirSync(SUB, { recursive: true })
writeFileSync(path.join(SUB, 'index.js'), '// fixture\n')
writeFileSync(path.join(NEST, 'package.json'), '{}\n')
writeFileSync(path.join(WS, 'package.json'), '{}\n')

const teardown = () => rmSync(NEST, { recursive: true, force: true })
process.on('exit', teardown)

const relPaths = (cmd, cwd = WS) => commandRelativePaths(cmd, cwd)
const unext = (cmd, cwd = WS) => unextractedPathCandidates(cmd, cwd)

function fakeSession(cwd, command) {
  const rec = JSON.stringify({ command })
  return {
    header: { cwd },
    seq: 1,
    eventAt(i) {
      if (i !== 0) return null
      return { type: 'tool/call', data: { callId: 'm1', name: 'bash', arguments: rec } }
    },
  }
}

test('原始现场命令：相对路径按 cd 后目录解析，不产生幽灵工作区路径', () => {
  const CMD = `cd ${HOST} 2>/dev/null && sed -n 160,200p lib/index.js; echo ---; ` +
    'grep -rn "normalizeBindAddress" -A 15 lib/index.js | head -30'
  const paths = relPaths(CMD)
  assert.ok(paths.includes(path.join(HOST, 'lib', 'index.js')), `paths 缺 cd 后真实落点: ${JSON.stringify(paths)}`)
  assert.equal(paths.includes(path.join(WS, 'lib', 'index.js')), false, '不得出现会话 cwd 下的幽灵路径')

  const hit = unext(CMD).find((c) => c.raw === 'lib/index.js')
  assert.ok(hit, `unextracted 缺少 lib/index.js: ${JSON.stringify(unext(CMD))}`)
  assert.equal(hit.resolved, path.join(HOST, 'lib', 'index.js'))
  assert.equal(hit.insideWorkspace, false, 'cd 后落点在工作区外，面板不得标成工作区内')

  const ctx = resolveApprovalContext({ session: fakeSession(WS, CMD), callId: 'm1', toolName: 'bash' })
  assert.ok(ctx.paths.includes(path.join(HOST, 'lib', 'index.js')))
  assert.equal(ctx.paths.includes(path.join(WS, 'lib', 'index.js')), false)
  assert.equal(ctx.unextracted.find((c) => c.raw === 'lib/index.js').insideWorkspace, false)
})

test('无 cd：相对路径仍按会话 cwd 解析（零回归）', () => {
  const paths = relPaths('cat ../package.json')
  assert.deepEqual(paths, [path.join(NEST, 'package.json')])
  const hit = unext('cat ../package.json').find((c) => c.raw === '../package.json')
  assert.equal(hit.resolved, path.join(NEST, 'package.json'))
  assert.equal(hit.insideWorkspace, false)
})

test('cd 目标不存在 / cd - / 变量：生效目录未知 ⇒ 不猜（不进行定集，展示 resolved=null）', () => {
  for (const cmd of [
    `cd ${path.join(NEST, 'missing')} && cat lib/index.js`,
    'cd - && cat lib/index.js',
    'cd $HOME && cat lib/index.js',
    'cd && cat lib/index.js',
  ]) {
    const paths = relPaths(cmd)
    assert.equal(paths.some((p) => p.endsWith(path.join('lib', 'index.js'))), false,
      `未知生效目录不得产出相对路径: ${cmd} => ${JSON.stringify(paths)}`)
    const hit = unext(cmd).find((c) => c.raw === 'lib/index.js')
    assert.ok(hit, `展示集仍应保留原文: ${cmd}`)
    assert.equal(hit.resolved, null, `未知生效目录的 resolved 必须是 null: ${cmd}`)
    assert.equal(hit.insideWorkspace, false)
  }
})

test('cd a b（多余操作数）必然失败：cwd 保持会话 cwd', () => {
  const paths = relPaths(`cd ${HOST} ${HOST} && cat sub/a.txt`)
  assert.deepEqual(paths, [path.join(WS, 'sub', 'a.txt')])
})

test('管道 / 后台列表里的 cd 不扩散到主 shell', () => {
  // 管道左侧 cd 跑在子 shell，右侧仍按主 shell cwd
  assert.deepEqual(relPaths(`cd ${HOST} | cat ../package.json`), [path.join(NEST, 'package.json')])
  // AND-OR 列表整体后台化，其 cd 不影响后续主 shell 命令
  assert.deepEqual(relPaths(`cd ${HOST} && echo a & cat ../package.json`), [path.join(NEST, 'package.json')])
})

test('分组内的 cd 只在组内生效，且不外泄到主 shell', () => {
  const inGroup = relPaths(`( cd ${HOST}; cat lib/index.js )`)
  assert.deepEqual(inGroup, [path.join(HOST, 'lib', 'index.js')])
  const afterGroup = relPaths(`( cd ${HOST}; true ) && cat ../package.json`)
  assert.deepEqual(afterGroup, [path.join(NEST, 'package.json')], '组内 cd 不得写回主 shell')
})

test('多命令列表：cd 在 && / ; 链上延续；`cd --`/`cd -P` 合法', () => {
  assert.deepEqual(relPaths(`cd ${HOST} && cat a/b; cat c/d`), [
    path.join(HOST, 'a', 'b'),
    path.join(HOST, 'c', 'd'),
  ])
  assert.deepEqual(relPaths(`cd -- ${HOST} && cat lib/index.js`), [path.join(HOST, 'lib', 'index.js')])
  assert.deepEqual(relPaths(`cd -P ${HOST} && cat lib/index.js`), [path.join(HOST, 'lib', 'index.js')])
  assert.deepEqual(relPaths(`cd ${HOST} && cd lib && cat ./index.js`), [path.join(HOST, 'lib', 'index.js')])
})

test('cd 目标本身按其执行前目录解析（含 ../），展示集 resolved 同步', () => {
  const paths = relPaths(`cd ${path.join(HOST, 'lib', '..', '..')} && cat ws/package.json`)
  assert.ok(paths.includes(path.join(NEST, 'ws', 'package.json')), JSON.stringify(paths))
  assert.ok(relPaths('cd ../x && true').includes(path.join(NEST, 'x')))
})

test('planCommandCwds：逐段 base/cwd 与未知态直观可读', () => {
  const plans = planCommandCwds(`cd ${HOST} && cat lib/index.js; cd missing && cat a/b`, WS)
  assert.equal(plans.length, 4)
  assert.equal(plans[0].baseCwd, WS)
  assert.equal(plans[0].cwd, HOST)
  assert.equal(plans[1].baseCwd, HOST)
  assert.equal(plans[1].cwd, HOST)
  assert.equal(plans[2].baseCwd, HOST)
  assert.equal(plans[2].cwd, null, 'cd 到不存在目录 ⇒ 生效目录未知')
  assert.equal(plans[3].baseCwd, null, '未知生效目录沿列表保守延续')
})
