// test/host-approval-endpoint.test.js — v1.12.4：POST /agent-api/host-approval-rule 端点级行为测试。
//
// 为什么必须有这份文件：v1.12.3 之前该端点只有 verify.mjs 的字符串存在性断言
// （index.js 里出现了 '/agent-api/host-approval-rule' 字样就算过）。终审做过 RED-D
// 实验——把写入键从 rootSessionId 改回 sid，仓库 356 用例全绿、verify.mjs 全绿，
// 也就是「写读键必须一致」这条硬不变量在仓库内没有守卫。这里的用例全部走真实
// route.handler + 真实 approval/request 监听器（假宿主 session），断言的是
// 「写下去的键能否被判定侧读到」，改回 sid 立刻转红。
//
// 运行：node --test test/host-approval-endpoint.test.js

import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { boot, mkSession } from './agent-api-harness.js'

/** 驱动真实 approval/request 监听器：返回 {res, nextCalled}（res='allowed-once' 即自动放行） */
async function approve(b, session, { callId = null, toolName = null, reason = 'tool requires approval', commandLine, toolArgs } = {}) {
  let nextCalled = false
  const outs = b.fireEvent(
    'approval/request',
    {
      agent: { session }, callId, toolName, reason,
      // v1.12.28：ACP 适配器转发请求时带上的正文第二来源（缺省时不写，保持旧请求形状）
      ...(commandLine === undefined ? {} : { commandLine }),
      ...(toolArgs === undefined ? {} : { toolArgs }),
    },
    () => { nextCalled = true; return 'NEXT' },
  )
  const res = await outs[0]
  return { res, nextCalled }
}

/** 写规则（服务端按 callId 重取路径，客户端传的 paths 一概不信） */
const postRule = (b, body) => b.req('POST', '/agent-api/host-approval-rule', body)

/** 决策日志（dispatches.jsonl）行 */
const logRows = (home) => {
  const f = path.join(home, 'data', 'dsh-agent-dispatch', 'dispatches.jsonl')
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
}

/** 决策日志里 kind=host-approval 的行（可按 action 过滤；v1.12.14 起多个 describe 共用） */
const grantRows = (home, action) =>
  logRows(home).filter((r) => r.kind === 'host-approval' && (!action || r.action === action))
/** 共用落盘白名单（与 product-subagents 同文件）里的 rules 数组 */
const allowlistRules = (home) => {
  const f = path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).rules : []
}

const writeCall = (callId, file) => [{ callId, name: 'write', arguments: { file_path: file } }]

/**
 * 执行类调用记录：**name 与 arguments 必须自洽**。
 * v1.12.6 危险命令门要求「执行类调用解析不出命令文本 ⇒ 不自动放行」，所以
 * 「授权 bash、却拿 write 的参数体当记录」这种拼接夹具会先被那道门拦下，
 * 断言就会在错误的层上转红（测的不再是工具名档）。这里给 bash 一条真实命令文本。
 */
const bashCall = (callId, command = 'echo hi') => [{ callId, name: 'bash', arguments: { command } }]

describe('POST /agent-api/host-approval-rule：写入键 = 判定键（有 callId）', () => {
  it('子会话 + callId → 写到根会话键，同根兄弟子会话随后命中（RED-D 守卫）', async () => {
    const b = await boot()
    try {
      const c1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      const before = await approve(b, c1, { callId: 'c1', toolName: 'write' })
      assert.equal(before.nextCalled, true, '首次请求应交给交互层')

      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'write' })
      assert.equal(status, 200)
      assert.equal(json.written, true)
      assert.equal(json.rootSessionId, 'R', '服务端必须解析出根会话 id，而不是采信客户端的 child-1')

      // 同一根下的兄弟子会话，**路径在授权目录之外**（`/proj/**` 之外）：
      // 路径规则必不命中，放行只可能来自根键上的工具名授权——这条断言因此只依赖工具名档
      const c2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: writeCall('c2', '/elsewhere/b.txt') })
      const sib = await approve(b, c2, { callId: 'c2', toolName: 'write' })
      assert.equal(sib.res, 'allowed-once', '兄弟子会话没命中根键授权（写入键跑到了子会话上）')
      assert.equal(sib.nextCalled, false)

      // 发起授权的子会话自己也命中
      const again = await approve(b, c1, { callId: 'c1', toolName: 'write' })
      assert.equal(again.res, 'allowed-once')
    } finally { await b.close() }
  })

  // v1.12.4 终审补：上面那条**遮蔽**了路径档——addSessionRule 会把文件连带的直接父目录
  // 一起写入（lib/host-approval.js:455 expandPathsWithParents），所以兄弟路径
  // /proj/other/b.txt 本来就被路径规则覆盖；而 POST 又带着 toolName ⇒ 工具名短路先命中。
  // 结果：把 addSessionRule(rootSessionId,…) 改成 addSessionRule(sid,…) 时全仓 0 红。
  // 下面两条按通道拆开，各自只依赖一把键，谁写错键谁转红。
  it('路径档独立守卫：授权 read、用**未授权的 write** 命中路径规则（写读键一致）', async () => {
    const b = await boot()
    try {
      const c1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, c1, { callId: 'c1', toolName: 'read' })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'read' })
      assert.equal(status, 200)
      assert.equal(json.rootSessionId, 'R', '服务端必须解析出根会话 id，而不是采信客户端的 child-1')
      // 兄弟子会话：工具名 write **从未授权** ⇒ 工具名短路必不命中，
      // allowed-once 只能来自「路径规则写在根键上」这一条
      const c2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: writeCall('c2', '/proj/a.txt') })
      const sib = await approve(b, c2, { callId: 'c2', toolName: 'write' })
      assert.equal(sib.res, 'allowed-once', '路径规则没写在根键上（写入键=判定键 被破坏）')
      // 反向对照：路径不覆盖 + 工具名未授权 → 必须仍走人工审批
      // （证明上一条不是「写了条通配规则」造成的全局放行）
      const c3 = mkSession({ id: 'child-3', parentSession: 'R', toolCalls: writeCall('c3', '/elsewhere/z.txt') })
      const out = await approve(b, c3, { callId: 'c3', toolName: 'write' })
      assert.equal(out.res, 'NEXT', '未被覆盖的路径也必须不被放行')
      assert.equal(out.nextCalled, true)
    } finally { await b.close() }
  })

  it('工具名档独立守卫：路径不覆盖时，只可能由根键的工具名授权放行', async () => {
    const b = await boot()
    try {
      const c1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: bashCall('c1') })
      await approve(b, c1, { callId: 'c1', toolName: 'bash' })
      const { json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'bash' })
      assert.equal(json.rootSessionId, 'R')
      const c2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: bashCall('c2') })
      const sib = await approve(b, c2, { callId: 'c2', toolName: 'bash' })
      assert.equal(sib.res, 'allowed-once', '工具名授权没写在根键上（两把键互相遮蔽的反证）')
      // 对照：同一路径下换个未授权工具名 → 只能由路径档决定，路径不覆盖 ⇒ 必须弹窗
      const c3 = mkSession({ id: 'child-3', parentSession: 'R', toolCalls: writeCall('c3', '/elsewhere/x.txt') })
      const neg = await approve(b, c3, { callId: 'c3', toolName: 'other-tool' })
      assert.equal(neg.res, 'NEXT')
    } finally { await b.close() }
  })

  it('不变量：两把键各只对自己的通道负责（工具名授权与路径规则互不遮蔽）', async () => {
    const b = await boot()
    try {
      // 一次授权：根键 R 上同时写下 工具名 write + 路径 /proj/a.txt（含其父目录 /proj）
      const c1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, c1, { callId: 'c1', toolName: 'write' })
      const { json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'write' })
      assert.equal(json.rootSessionId, 'R')
      // ① 未授权工具名 + 被覆盖路径 → 只有路径档能解释这个放行
      const a = await approve(b, mkSession({ id: 's1', parentSession: 'R', toolCalls: writeCall('s1', '/proj/a.txt') }), { callId: 's1', toolName: 'never-granted' })
      assert.equal(a.res, 'allowed-once', '路径档未落在根键上')
      // ② 已授权工具名 + 未覆盖路径 → 只有工具名档能解释这个放行
      const c = await approve(b, mkSession({ id: 's2', parentSession: 'R', toolCalls: writeCall('s2', '/elsewhere/x.txt') }), { callId: 's2', toolName: 'write' })
      assert.equal(c.res, 'allowed-once', '工具名档未落在根键上')
      // ③ 两档都不满足 → 必须弹窗（证明①②不是通配放行）
      const n = await approve(b, mkSession({ id: 's3', parentSession: 'R', toolCalls: writeCall('s3', '/elsewhere/x.txt') }), { callId: 's3', toolName: 'never-granted' })
      assert.equal(n.res, 'NEXT', '两把键写错还能全局放行')
    } finally { await b.close() }
  })

  it('客户端故意传子会话 id 作 sessionId → 键仍取服务端解析的根', async () => {
    const b = await boot()
    try {
      const child = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: bashCall('c1') })
      await approve(b, child, { callId: 'c1', toolName: 'bash' }) // 让注册点登记 child→R 并暂存上下文
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'bash' })
      assert.equal(status, 200)
      assert.equal(json.rootSessionId, 'R')
      // 授权落在 R 键上 → R 自身的请求直接放行
      const root = mkSession({ id: 'R', toolCalls: bashCall('c9') })
      const r = await approve(b, root, { callId: 'c9', toolName: 'bash' })
      assert.equal(r.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('主会话自身 + callId → rootSessionId 就是它自己，写读一致', async () => {
    const b = await boot()
    try {
      const root = mkSession({ id: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, root, { callId: 'c1', toolName: 'write' })
      const { json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'write' })
      assert.equal(json.rootSessionId, 'R')
      const again = await approve(b, root, { callId: 'c1', toolName: 'write' })
      assert.equal(again.res, 'allowed-once')
    } finally { await b.close() }
  })
})

describe('POST /agent-api/host-approval-rule：无 callId 的真实语义是 400 且什么都不写', () => {
  it('无 callId + 有 toolName → 400，且随后同类请求仍需人工审批（未写入任何东西）', async () => {
    const b = await boot()
    try {
      const root = mkSession({ id: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, root, { callId: null, toolName: 'bash' })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', toolName: 'bash' })
      assert.equal(status, 400, '无法确认根会话 id 时必须拒写，不能悄悄写到非根键')
      assert.equal(json.ok, false)
      assert.match(json.error, /未写入任何规则/)
      // 反证「降级为路径级」的说法：路径只能由 callId 反查，无 callId ⇒ paths 恒空
      // ⇒ 既没有工具名授权也没有路径规则落进去。
      const after = await approve(b, root, { callId: 'c1', toolName: 'bash' })
      assert.equal(after.nextCalled, true, '400 分支居然写进了规则（应为什么都不写）')
    } finally { await b.close() }
  })

  it('无任何映射的孤儿会话 + 无 callId → 400', async () => {
    const b = await boot()
    try {
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'orphan-1', toolName: 'bash' })
      assert.equal(status, 400)
      assert.match(json.error, /未写入任何规则/)
    } finally { await b.close() }
  })

  it('缺 scope / 缺 sessionId → 400', async () => {
    const b = await boot()
    try {
      assert.equal((await postRule(b, { sessionId: 'R' })).status, 400)
      assert.equal((await postRule(b, { scope: 'session' })).status, 400)
      assert.equal((await postRule(b, { scope: 'bogus', sessionId: 'R' })).status, 400)
    } finally { await b.close() }
  })

  it('project 档：无 callId（解析不出路径）→ 400；有 callId → 落盘并跨会话命中', async () => {
    const b = await boot()
    try {
      assert.equal((await postRule(b, { scope: 'project', sessionId: 'R', cwd: '/home/test' })).status, 400)

      const c1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, c1, { callId: 'c1', toolName: 'write' })
      const { status, json } = await postRule(b, { scope: 'project', sessionId: 'child-1', callId: 'c1', cwd: '/home/test' })
      assert.equal(status, 200)
      assert.equal(json.written, true)
      assert.equal(existsSync(path.join(b.home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')), true, '项目档必须落盘')
      // 另一个主会话（不同根、同 cwd）走项目规则命中
      const other = mkSession({ id: 'R2', toolCalls: writeCall('c2', '/proj/b.txt') })
      const hit = await approve(b, other, { callId: 'c2', toolName: 'write' })
      assert.equal(hit.res, 'allowed-once')
    } finally { await b.close() }
  })
})

describe('POST /agent-api/host-approval-rule：fork 会话是独立主会话（v1.12.4 阻断）', () => {
  it('fork + callId → 写到 fork 自己的键，源会话不被静默放行', async () => {
    const b = await boot()
    try {
      const fork = mkSession({ id: 'fork-1', parentSession: 'R', fork: true, toolCalls: writeCall('cf', '/proj/x.txt') })
      await approve(b, fork, { callId: 'cf', toolName: 'write' })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'fork-1', callId: 'cf', toolName: 'write' })
      assert.equal(status, 200)
      assert.equal(json.rootSessionId, 'fork-1', 'fork 被解析成了源会话（旧实现只看 parentSession）')

      // 用户从未在源会话 R 点过任何东西 → R 的同类请求必须仍然弹窗
      const src = mkSession({ id: 'R', toolCalls: writeCall('cr', '/proj/y.txt') })
      const r = await approve(b, src, { callId: 'cr', toolName: 'write' })
      assert.equal(r.nextCalled, true, 'fork 里的授权写到了源会话键上 → R 被静默放行')
      assert.notEqual(r.res, 'allowed-once')

      // fork 自己后续命中
      const f2 = await approve(b, fork, { callId: 'cf', toolName: 'write' })
      assert.equal(f2.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('fork dispose 清掉自己的键；已 dispose 的 fork 不再留下无人清理的键', async () => {
    const b = await boot()
    try {
      const fork = mkSession({ id: 'fork-1', parentSession: 'R', fork: true, toolCalls: writeCall('cf', '/proj/x.txt') })
      await approve(b, fork, { callId: 'cf', toolName: 'write' })
      await postRule(b, { scope: 'session', sessionId: 'fork-1', callId: 'cf', toolName: 'write' })
      // 源会话先 dispose：不该带走 fork 的键，也不该有 fork→源 的边
      b.fireEvent('session/disposed', { id: 'R' })
      const still = await approve(b, fork, { callId: 'cf', toolName: 'write' })
      assert.equal(still.res, 'allowed-once', '源会话 dispose 不该清掉 fork 自己的授权')
      b.fireEvent('session/disposed', { id: 'fork-1' })
      const gone = await approve(b, fork, { callId: 'cf', toolName: 'write' })
      assert.equal(gone.nextCalled, true, 'fork dispose 后授权必须随之失效（不留无清理路径的键）')
    } finally { await b.close() }
  })

  it('fork 派出的子代理以 fork 为根，不链回源会话', async () => {
    const b = await boot()
    try {
      const fork = mkSession({ id: 'fork-1', parentSession: 'R', fork: true })
      await approve(b, fork, { callId: null, toolName: null }) // 让注册点见到 fork（不应登记 fork→R）
      const fc = mkSession({ id: 'fc-1', parentSession: 'fork-1', toolCalls: writeCall('cc', '/proj/x.txt') })
      await approve(b, fc, { callId: 'cc', toolName: 'write' })
      const { json } = await postRule(b, { scope: 'session', sessionId: 'fc-1', callId: 'cc', toolName: 'write' })
      assert.equal(json.rootSessionId, 'fork-1')
      const src = mkSession({ id: 'R', toolCalls: writeCall('cr', '/proj/y.txt') })
      const r = await approve(b, src, { callId: 'cr', toolName: 'write' })
      assert.equal(r.nextCalled, true, 'fork 的子代理授权链回了源会话')
    } finally { await b.close() }
  })
})

describe('沙箱越权：工具名档**适用**、路径级记忆仍生效、落盘项目档仍不适用（v1.12.7 第三次裁定）', () => {
  // 这里跑的是用户那一趟真实动作：蓝球弹出一条 bash 越权 → 点「本会话总是允许该工具」
  // → POST 的 scope==='session' 分支**同时**写下工具名授权与会话路径规则
  // （index.js 的 addToolGrant + addSessionRule）→ 后续请求重新判定。
  // 历史：1.12.4 的一刀切让这套写入白做（读取侧根本不看越权请求），同一路径反复弹窗；
  // v1.12.5 恢复路径档，但把越权从**工具名档**里逐请求排除 ⇒ 写下的工具名授权永远
  // 读不到，用户本机几乎只有越权这一类弹框 ⇒ 工具名档在实战中形同失效。
  // v1.12.7（用户第三次裁定）：越权照吃工具名档 —— 同一主会话内该工具对**任意路径**
  // （含工作区外）直接放行。唯一保留的约束是「不写落盘项目档」（见本 describe 末尾那条）。
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  const bashCall = (callId, file) => [{ callId, name: 'bash', arguments: { command: `cat ${file}` } }]

  it('点过一次后：同路径与**新路径**的越权都被工具名档放行（scope=session-tool）、非越权零漂移', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: bashCall('ce1', '/tmp/proj/a.txt') })
      // ① 第一条越权：什么都没记过 → 交给交互层
      const first = await approve(b, s1, { callId: 'ce1', toolName: 'bash', reason: ESC })
      assert.equal(first.nextCalled, true, '首条越权请求应交给交互层')

      // 用户点「本会话总是允许该工具」：FAB 的 payload 带 toolName ⇒ 两档一起写
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'ce1', toolName: 'bash' })
      assert.equal(status, 200)
      assert.equal(json.rootSessionId, 'R')

      // ② 同一路径的越权 → 放行。v1.12.7：工具名档排在路径档**之前**，所以留痕是
      // 'session-tool'（改前是 'session'——那时越权被逐请求排除出工具名档）。
      const same = await approve(b, s1, { callId: 'ce1', toolName: 'bash', reason: ESC })
      assert.equal(same.res, 'allowed-once', '越权没被已写下的授权放行（1.12.x 的实战失效复发）')
      assert.equal(same.nextCalled, false)
      const escRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(escRow.scope, 'session-tool',
        'v1.12.7 用户裁定「工具档不受越权限制」：越权必须被工具名档短路，留痕不得再是路径档')

      // ③ v1.12.7 反转点：换一条**没记过的路径**的越权 → 也放行。
      // 改前这条断言的是 `nextCalled === true`（「根键上的 bash 工具名授权不得替它放行」）。
      // 现在语义就是用户要的「同一主会话内该工具对任意路径（含工作区外）直接放行」。
      const s2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: bashCall('ce2', '/tmp/elsewhere/x.txt') })
      const fresh = await approve(b, s2, { callId: 'ce2', toolName: 'bash', reason: ESC })
      assert.equal(fresh.res, 'allowed-once', 'v1.12.7：越权必须照吃根键上的工具名授权（任意路径）')
      assert.equal(fresh.nextCalled, false)
      const freshRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(freshRow.scope, 'session-tool')

      // ④ 非越权零漂移：同一份授权、同一条新路径，只把 reason 换回非越权 → 同样放行
      const plain = await approve(b, s2, { callId: 'ce2', toolName: 'bash', reason: 'tool requires approval' })
      assert.equal(plain.res, 'allowed-once', '非越权请求的行为被这次改动带偏了')
      assert.equal(plain.nextCalled, false)
      const toolRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(toolRow.scope, 'session-tool')
    } finally { await b.close() }
  })

  it('越权 + POST 不带 toolName：服务端从工具调用记录**补出**工具名（v1.12.6 m2 改名）', async () => {
    // 用例名旧版写着「缺工具名 ⇒ 服务端只写路径规则」——**与事实不符**：
    // index.js 的 `toolName = body?.toolName || approvalCtx?.toolName` 会按 callId
    // 从工具调用记录把工具名补出来，所以这一档实际写下的仍是「工具名 + 路径」两档。
    // 真正的「只写路径规则」需要服务端也补不出工具名，见下面那一条新用例。
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'R', toolCalls: bashCall('ce1', '/tmp/proj/a.txt') })
      await approve(b, s1, { callId: 'ce1', toolName: 'bash', reason: ESC })
      // POST 不带 toolName —— 服务端仍会补
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'ce1' })
      assert.equal(status, 200)
      assert.equal(json.toolName, 'bash', 'm2：服务端从工具调用记录补出了工具名，响应必须如实回显')
      const again = await approve(b, s1, { callId: 'ce1', toolName: 'bash', reason: ESC })
      assert.equal(again.res, 'allowed-once', '只有路径规则时，越权也该被路径级记忆覆盖')
      // 补出的工具名授权**照样落库**：换一个完全不同目录的非越权 bash 由工具名档放行。
      // （这正是旧用例名会误导后人的地方——它以为这一档没写工具名。）
      const s3 = mkSession({ id: 'R', toolCalls: bashCall('ce3', '/tmp/elsewhere-y/z.txt') })
      const offDir = await approve(b, s3, { callId: 'ce3', toolName: 'bash', reason: 'tool requires approval' })
      assert.equal(offDir.res, 'allowed-once', '补出的工具名授权没生效（这一档其实两档都写）')
      const toolRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(toolRow.scope, 'session-tool')
      // v1.12.7 反转：越权**也**吃补出来的工具名授权（用户裁定「工具档不受越权限制」）。
      // 改前这条断言的是 `nextCalled === true / 越权吃了补出来的工具名授权`。
      const escOther = await approve(b, s3, { callId: 'ce3', toolName: 'bash', reason: ESC })
      assert.equal(escOther.res, 'allowed-once', 'v1.12.7：越权必须也吃补出来的工具名授权')
      assert.equal(escOther.nextCalled, false)
      const escOtherRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(escOtherRow.scope, 'session-tool')

      // ACP 孪生走的是另一条早退门：**同一个根会话键**下路径规则明明覆盖得到它，
      // 它仍然必须弹窗——早退门排在所有档位之前（v1.11.4 语义完全不变）。
      // 刻意用同一个会话 id：换成别的键，这条断言就测不出「早退门被挪到路径档之后」。
      const acp = mkSession({
        id: 'R', toolCalls: [{ callId: 'ca', name: 'product_submit', arguments: { file_path: '/tmp/proj/a.txt' } }],
      })
      const twin = await approve(b, acp, { callId: 'ca', toolName: 'product_submit', reason: '[ACP qoder] 请求权限：submit' })
      assert.equal(twin.nextCalled, true, 'ACP 孪生的早退门不再先于路径档了')
      assert.notEqual(twin.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('服务端**补不出**工具名时才是「只写路径规则」那一档（v1.12.6 m2 新增覆盖）', async () => {
    // 上面那条证明了「POST 不带 toolName」并不等于「只写路径规则」。要真的落到
    // 那一档，必须工具调用记录本身没有可用的 name（resolveApprovalContext 的
    // rec.name 为空 → resolvedToolName 保持 null）⇒ 端点写不出工具名授权，
    // 只剩路径规则。这一档的行为必须单独钉住：它**不该**有任何工具名放行。
    const noNameCall = (callId, cmd) => [{ callId, name: '', arguments: { command: cmd } }]
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'R', toolCalls: noNameCall('cn1', 'cat /tmp/dad-m2/alpha/a.txt') })
      await approve(b, s1, { callId: 'cn1', reason: ESC })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'cn1' })
      assert.equal(status, 200)
      assert.equal(json.toolName, null, '前置条件：服务端确实补不出工具名（否则本用例在测上一档）')

      const again = await approve(b, s1, { callId: 'cn1', reason: ESC })
      assert.equal(again.res, 'allowed-once', '路径规则没生效')
      const row = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(row.scope, 'session', '命中档位必须是会话路径档')

      // 反证「顺带写出了工具名授权」：换一个**完全不同目录**、同样解析不出工具名的
      // **非越权**请求 ⇒ 两档都不该命中 ⇒ 必须仍然弹窗。
      const s2 = mkSession({ id: 'R', toolCalls: noNameCall('cn2', 'cat /tmp/dad-m2-beta/b.txt') })
      const other = await approve(b, s2, { callId: 'cn2', reason: 'tool requires approval' })
      assert.equal(other.nextCalled, true, '「只写路径规则」那一档实际写出了工具名授权')
      assert.notEqual(other.res, 'allowed-once')
    } finally { await b.close() }
  })
})

describe('v1.12.14（用户裁定，放开 v1.12.5 二次裁定的越权写侧守卫）：显式点项目档 ⇒ 越权也照落盘、读侧同样消费', () => {
  // 用户裁定（原话意）：「勾了路径 + 「本项目」 ⇒ 也落盘，真的写进项目 allowlist」。
  // 这**有意放开**了「越权请求不得写项目白名单」：放开条件＝用户在授权界面显式点项目档
  // （蓝球「总是允许(项目)」）；其余守卫保留：全非法声明 400 什么都不写、「仅本次放行」
  // 客户端根本不发 POST、危险命令门排在所有档位之前、落盘失败仍 400。
  // 读侧同批放开（decide 的 sessionOnly 下线）——否则「写盘了但读不到」= 用户点完重载
  // 后又弹，正是本次要修的缺口。
  // 端点侧的落盘写入点只有两个（index.js 的 appendProjectRule / appendProjectToolRule），
  // 且都只在 scope==='project' 分支到达；这里用真实临时 DSH_HOME（harness 已注入）断言
  // allowlist.json 的存在性与字节内容，不碰用户 ~/.dsh。
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  const bashCall = (callId, file) => [{ callId, name: 'bash', arguments: { command: `cat ${file}` } }]
  const allowlist = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')
  const allowlistSha = (home) => (existsSync(allowlist(home)) ? createHash('sha256').update(readFileSync(allowlist(home))).digest('hex') : '<absent>')
  const allowlistRules = (home) => (existsSync(allowlist(home)) ? JSON.parse(readFileSync(allowlist(home), 'utf8')).rules : [])

  it('越权点「总是允许(项目)」：落盘路径档、响应 scope=project、跨会话（重载后）不再弹', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: bashCall('ce1', '/tmp/proj/a.txt') })
      assert.equal((await approve(b, s1, { callId: 'ce1', toolName: 'bash', reason: ESC })).nextCalled, true)

      const { status, json } = await postRule(b, { scope: 'project', sessionId: 'child-1', callId: 'ce1', toolName: 'bash' })
      assert.equal(status, 200)
      // 事实优先：先断言文件，再断言响应字段（响应只是披露，文件才是事实）
      assert.equal(existsSync(allowlist(b.home)), true, '显式点项目档却没落盘（本次要修的缺口）')
      const rules = allowlistRules(b.home)
      assert.equal(rules.length, 1)
      assert.equal(rules[0].cwd, '/home/test')
      assert.ok(rules[0].paths.includes('/tmp/proj/a.txt'))
      assert.equal(json.scope, 'project', '响应谎报档位：写下去的其实是会话规则')
      assert.equal(json.projectSuppressed, undefined, '降级已放开，不得再回 projectSuppressed')
      assert.equal(grantRows(b.home, 'rule-downgraded').length, 0, '越权降级留痕还在（守卫没真正放开）')
      const written = grantRows(b.home, 'rule-project-written').at(-1)
      assert.ok(written, '显式点项目档的留痕丢失')
      assert.equal(written.escalation, true, '越权场景必须留痕标出')
      assert.match(written.message, /不降级/)

      // ② 换会话（另一个根）同路径 ⇒ 由**落盘**项目档放行（读侧对称放开的靶子）
      const s2 = mkSession({ id: 'child-9', parentSession: 'R2', toolCalls: bashCall('ce9', '/tmp/proj/a.txt') })
      const otherRoot = await approve(b, s2, { callId: 'ce9', toolName: 'bash', reason: ESC })
      assert.equal(otherRoot.res, 'allowed-once', '越权请求没吃到用户显式落盘的项目档')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'project')

      // ③ 未声明的目录仍要问（规则不是通配）
      const s3 = mkSession({ id: 'child-3', parentSession: 'R', toolCalls: bashCall('ce3', '/tmp/elsewhere/y.txt') })
      const off = await approve(b, s3, { callId: 'ce3', toolName: 'bash', reason: ESC })
      assert.equal(off.nextCalled, true, '落盘规则外溢到了未声明的目录')
    } finally { await b.close() }
  })

  it('只追加不覆盖：已有条目原样保留，越权的项目档 POST 追加一条', async () => {
    const b = await boot()
    try {
      const w = mkSession({ id: 'R', toolCalls: writeCall('w1', '/tmp/proj/base.txt') })
      await approve(b, w, { callId: 'w1', toolName: 'write' })
      const okPost = await postRule(b, { scope: 'project', sessionId: 'R', callId: 'w1', toolName: 'write' })
      assert.equal(okPost.status, 200)
      assert.equal(okPost.json.scope, 'project')
      const before = allowlistRules(b.home)
      assert.equal(before.length, 1, '前置：先有一条既有条目')

      const e = mkSession({ id: 'R', toolCalls: bashCall('ce1', '/tmp/proj/esc.txt') })
      await approve(b, e, { callId: 'ce1', toolName: 'bash', reason: ESC })
      const escPost = await postRule(b, { scope: 'project', sessionId: 'R', callId: 'ce1', toolName: 'bash' })
      assert.equal(escPost.status, 200)
      assert.equal(escPost.json.scope, 'project')
      const after = allowlistRules(b.home)
      assert.equal(after.length, 2, '越权的项目档没有追加条目')
      assert.deepEqual(after[0], before[0], '既有条目被改写了（必须只追加不覆盖）')
      assert.ok(after[1].paths.includes('/tmp/proj/esc.txt'))
    } finally { await b.close() }
  })

  it('非越权请求的落盘行为与 1.12.4 一致：项目档写文件、跨会话放行（对照，零回归）', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/tmp/proj/a.txt') })
      await approve(b, s1, { callId: 'c1', toolName: 'write' })
      const { status, json } = await postRule(b, { scope: 'project', sessionId: 'child-1', callId: 'c1', toolName: 'write' })
      assert.equal(status, 200)
      assert.equal(json.scope, 'project', '非越权的项目档 POST 被误抑制了（超出裁定范围）')
      assert.equal(json.projectSuppressed, undefined)
      const rules = allowlistRules(b.home)
      assert.equal(rules.length, 1)
      assert.equal(rules[0].cwd, '/home/test', '落盘条目的 cwd 不对，跨会话命中无从谈起')
      assert.ok(rules[0].paths.includes('/tmp/proj/a.txt'))

      // 跨会话：换一个根、同样 cwd、同一条路径，非越权请求必须由项目档放行
      const s2 = mkSession({ id: 'child-8', parentSession: 'R8', toolCalls: writeCall('c8', '/tmp/proj/a.txt') })
      const nextSession = await approve(b, s2, { callId: 'c8', toolName: 'write' })
      assert.equal(nextSession.res, 'allowed-once', '落盘项目档不再跨会话生效——正常路径的持久白名单被本轮改动废掉了')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'project')
    } finally { await b.close() }
  })
})

describe('B1（阻断项）：写侧落盘抑制只认沙箱越权，ACP 孪生恢复 1.12.4 的落盘行为', () => {
  // 1.12.5 把写侧判据写成了 isDisallowedAutoGrant（= 越权 **或** ACP 孪生），于是
  // ACP 孪生点「总是允许(项目)」也被降级成会话档、allowlist.json 根本不创建——
  // 用户口径只要求「越权」受限，ACP 是「完全绕过、不要动它」。
  // 本 describe 是这条写侧通道的**第一批**端点级覆盖（终审实测 1.12.5 写侧零测试覆盖）。
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  const bashCall = (callId, file) => [{ callId, name: 'bash', arguments: { command: `cat ${file}` } }]
  const allowlist = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')
  const allowlistRules = (home) => (existsSync(allowlist(home)) ? JSON.parse(readFileSync(allowlist(home), 'utf8')).rules : [])
  // grantedAt 是时间戳，比较 1.12.4 等价性时要摘掉；其余字段必须逐字相同
  const stripTime = (rules) => rules.map((r) => ({ cwd: r.cwd, paths: r.paths, note: r.note, product: r.product ?? null }))

  it('ACP 孪生 POST scope=project ⇒ allowlist.json 被创建，条目与非 ACP 请求逐字等价（1.12.4 行为）', async () => {
    // 对照组：同样一条路径，走**普通 write** 请求落盘
    const control = await boot()
    let acpRules = null
    try {
      const w = mkSession({ id: 'R', toolCalls: writeCall('w1', '/tmp/dad-b1/alpha/a.txt') })
      await approve(control, w, { callId: 'w1', toolName: 'write' })
      const cPost = await postRule(control, { scope: 'project', sessionId: 'R', callId: 'w1' })
      assert.equal(cPost.status, 200)
      assert.equal(cPost.json.scope, 'project')

      // 实验组：ACP 孪生（toolName=product_submit + reason 以 [ACP  开头）
      const b = await boot()
      try {
        const acp = mkSession({
          id: 'R',
          toolCalls: [{ callId: 'ca', name: 'product_submit', arguments: { file_path: '/tmp/dad-b1/alpha/a.txt' } }],
        })
        // 读取侧不变量②：孪生仍完全绕过（早退门排在所有档位之前）
        const first = await approve(b, acp, { callId: 'ca', toolName: 'product_submit', reason: '[ACP qoder] 请求权限：submit' })
        assert.equal(first.nextCalled, true, 'B1 修复把 ACP 孪生的读取侧早退门也动了')

        const { status, json } = await postRule(b, { scope: 'project', sessionId: 'R', callId: 'ca' })
        assert.equal(status, 200, 'ACP 孪生的项目档 POST 仍被当成越权拒了/降级了')
        // 事实优先：先断文件，再断响应披露（文件才是事实，响应只是披露）
        assert.equal(existsSync(allowlist(b.home)), true, 'ACP 孪生点「总是允许(项目)」仍然不落盘（1.12.5 的 B1 缺陷）')
        assert.equal(json.scope, 'project', '响应谎报档位：把 ACP 的项目档也报成了 session')
        assert.equal(json.projectSuppressed, undefined, '响应仍给 ACP 孪生打了 projectSuppressed')
        assert.equal(
          (logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'rule-downgraded')).length,
          0,
          'ACP 孪生被降级并留下 rule-downgraded 留痕（同源 Minor：日志会在 ACP 场景打出「越权」字样）',
        )
        acpRules = stripTime(allowlistRules(b.home))
      } finally { await b.close() }
      const controlRules = stripTime(allowlistRules(control.home))
      assert.deepEqual(acpRules, controlRules, 'ACP 孪生的落盘条目与 1.12.4（非 ACP 请求）不等价')
      assert.equal(acpRules.length, 1)
      assert.ok(acpRules[0].paths.includes('/tmp/dad-b1/alpha/a.txt'))
      // 目录级粒度（M1）：文件条目连带其直接父目录
      assert.ok(acpRules[0].paths.includes('/tmp/dad-b1/alpha'), '落盘条目没补直接父目录（M1 目录级语义）')
    } finally { await control.close() }
  })

  it('沙箱越权 POST scope=project ⇒ 照落盘 + 留痕标出 escalation（B1 的另一半，v1.12.14 已放开）', async () => {
    // 改前（v1.12.5–1.12.13）这条叫「仍然不落盘，只写会话档 + 如实披露」。
    // v1.12.14 用户裁定：显式点项目档 ⇒ 越权也照落盘（放开条件仅此一条），本用例随之翻面。
    const b = await boot()
    try {
      const w = mkSession({ id: 'R', toolCalls: writeCall('w1', '/tmp/dad-b1/base.txt') })
      await approve(b, w, { callId: 'w1', toolName: 'write' })
      await postRule(b, { scope: 'project', sessionId: 'R', callId: 'w1' })
      const rulesBefore = existsSync(allowlist(b.home)) ? JSON.parse(readFileSync(allowlist(b.home), 'utf8')).rules.length : 0

      const e = mkSession({ id: 'R', toolCalls: bashCall('ce1', '/tmp/dad-b1/alpha/a.txt') })
      await approve(b, e, { callId: 'ce1', toolName: 'bash', reason: ESC })
      const { status, json } = await postRule(b, { scope: 'project', sessionId: 'R', callId: 'ce1' })
      assert.equal(status, 200)
      const rulesAfter = JSON.parse(readFileSync(allowlist(b.home), 'utf8')).rules
      assert.equal(rulesAfter.length, rulesBefore + 1, '越权 + 项目档没有追加落盘条目（守卫没真正放开）')
      assert.equal(json.scope, 'project')
      assert.equal(json.projectSuppressed, undefined)
      assert.equal(grantRows(b.home, 'rule-downgraded').length, 0, '越权降级留痕还在')

      const rows = grantRows(b.home, 'rule-project-written')
      assert.equal(rows.length, 1, '显式点项目档没有留痕')
      // 文案与判据一致：只有真越权的场景才打 escalation 标记并写「不降级」
      assert.equal(rows[0].escalation, true, '越权场景没被标出（排障分不清是普通还是越权落盘）')
      assert.match(rows[0].message, /沙箱越权/, `留痕文案没写明判据（实际: ${rows[0].message}）`)
      assert.match(rows[0].message, /不降级/, `留痕没写「不降级」（实际: ${rows[0].message}）`)

      // 落盘即生效：同路径的越权第二次不再弹（现在来自 project 档而非会话档）
      const again = await approve(b, e, { callId: 'ce1', toolName: 'bash', reason: ESC })
      assert.equal(again.res, 'allowed-once', '落盘的项目规则没被判定侧读到')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'project')
    } finally { await b.close() }
  })
})

describe('M1：路径级记忆的粒度是**目录**（含直接父目录），不是单个文件', () => {
  // 用户明确定的统一模型：「把文件路径提取为上一级目录，指定路径往后的一切工具调用都放行」。
  // 机制：addSessionRule → expandPathsWithParents（lib/host-approval.js）补直接父目录，
  // pathAllowed 再按目录前缀匹配。终审实测过（/tmp/p7/alpha/a.txt 授权后 b.txt 直接放行），
  // 本 describe 把这条语义**钉死**，免得后来人当成漏口去"修"。
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  const bashCall = (callId, file) => [{ callId, name: 'bash', arguments: { command: `cat ${file}` } }]

  it('点一次会话档后：同目录兄弟路径不再弹；换目录仍要问（走**纯路径档**，避开工具名档）', async () => {
    // v1.12.7：越权现在照吃工具名档，所以本用例必须**只写路径档**才测得到 M1 的目录粒度。
    // 用「声明目录」形态（body.paths 给了非空数组）——契约「paths 与 tools 互斥」，
    // 服务端走 `if (useDeclared) addSessionRule(..., { expand: false })` 那条，不写工具名档。
    const DECLARED = ['/tmp/dad-m1/alpha']
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-m1/alpha/a.txt') })
      assert.equal((await approve(b, s1, { callId: 'c1', toolName: 'bash', reason: ESC })).nextCalled, true)
      assert.equal((await postRule(b, { scope: 'session', sessionId: 'R', callId: 'c1', paths: DECLARED })).status, 200)

      // ① 同目录的**另一个文件**：越权 ⇒ 目录级记忆覆盖得到 ⇒ 不再弹
      const sib = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-m1/alpha/b.txt') })
      const hit = await approve(b, sib, { callId: 'c2', toolName: 'bash', reason: ESC })
      assert.equal(hit.res, 'allowed-once', '目录级粒度被改成了文件级（M1 语义）')
      const hitRow = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(hitRow.scope, 'session',
        '兄弟路径的放行必须来自会话**路径**档（本用例刻意用声明目录形态避开工具名档；'
        + '若变成 session-tool，说明「paths 与 tools 互斥」的写入契约被破坏了）')

      // ② 子目录（目录前缀语义：/tmp/dad-m1/alpha 覆盖其下任意层级）
      const nested = mkSession({ id: 'R', toolCalls: bashCall('c3', '/tmp/dad-m1/alpha/deep/c.txt') })
      assert.equal((await approve(b, nested, { callId: 'c3', toolName: 'bash', reason: ESC })).res, 'allowed-once')

      // ③ **换目录**（兄弟目录）⇒ 仍要问：记忆不外溢到同级其他目录
      const sibDir = mkSession({ id: 'R', toolCalls: bashCall('c4', '/tmp/dad-m1/beta/x.txt') })
      const miss = await approve(b, sibDir, { callId: 'c4', toolName: 'bash', reason: ESC })
      assert.equal(miss.nextCalled, true, '目录级粒度外溢到了兄弟目录')
      assert.notEqual(miss.res, 'allowed-once')
    } finally { await b.close() }
  })
})

describe('U2（v1.12.6）：body.paths 三态——声明是用户意志，服务端只校验不改写', () => {
  // 契约（与 product-subagents 0.7.9 planGrantWrites 同口径，两侧必须对齐）：
  //   · 未给（非数组）⇒ 老客户端 ⇒ 完全沿用服务端自动分析，行为逐字不变（不变量⑦）；
  //   · 给了且校验后非空 ⇒ **只写路径档**，且用户声明的已是目录 ⇒ 不补父目录、不写工具名档；
  //   · 给了且为空（[] 或全部被校验丢弃）⇒ **只写工具名档**，一条路径都不写。
  // 「不信任客户端」在这一版的具体含义：接受声明，但① 逐条校验、② 必须挂在一次
  // 能反查到 reason 的真实审批上（否则判不出是不是越权，不能盲落盘）。
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  const bashCall = (callId, file) => [{ callId, name: 'bash', arguments: { command: `cat ${file}` } }]
  const allowlist = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')

  it('未给 paths ⇒ 走服务端自动分析：工具名档 + 路径档一起写（老客户端零漂移）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-legacy/alpha/a.txt') })
      assert.equal((await approve(b, s, { callId: 'c1', toolName: 'bash' })).nextCalled, true)
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'bash' })
      assert.equal(status, 200)
      assert.equal(json.pathsSource, undefined, '没声明 paths 时不得声称来源是 user')
      assert.deepEqual(json.paths, ['/tmp/dad-u2-legacy/alpha/a.txt'], '自动分析的路径必须原样回显')

      // 工具名档生效 ⇒ **换目录**也放行（对照下面 declared 那条：声明了目录就不该有这个待遇）
      const other = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-legacy/elsewhere/x.txt') })
      const hit = await approve(b, other, { callId: 'c2', toolName: 'bash' })
      assert.equal(hit.res, 'allowed-once')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'session-tool')
    } finally { await b.close() }
  })

  it('声明非空 ⇒ 只写路径档：换目录仍要问（既不补父目录、也不写工具名档）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-dir/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash' })
      const { status, json } = await postRule(b, {
        scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'bash', paths: ['/tmp/dad-u2-dir/alpha'],
      })
      assert.equal(status, 200)
      assert.equal(json.pathsSource, 'user', '必须披露这条规则来自用户声明')
      assert.deepEqual(json.paths, ['/tmp/dad-u2-dir/alpha'])
      assert.deepEqual(json.dropped, [])

      // ① 声明目录之下（含兄弟文件、更深子目录）⇒ 目录级覆盖 ⇒ 放行，且来自路径档
      const sib = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-dir/alpha/b.txt') })
      assert.equal((await approve(b, sib, { callId: 'c2', toolName: 'bash' })).res, 'allowed-once')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'session', '放行来自工具名档 ⇒ 声明档没被当作路径档')
      const deep = mkSession({ id: 'R', toolCalls: bashCall('c3', '/tmp/dad-u2-dir/alpha/deep/c.txt') })
      assert.equal((await approve(b, deep, { callId: 'c3', toolName: 'bash' })).res, 'allowed-once')

      // ② 兄弟目录 ⇒ 仍要问。这一条同时钉住两件事：
      //    没写工具名档（否则该工具任意路径都放行）、没补父目录（否则 /tmp/dad-u2-dir 被放大，
      //    1.12.5 现场就出过 /tmp/newproj ⇒ /tmp 的放大事故）
      const sibDir = mkSession({ id: 'R', toolCalls: bashCall('c4', '/tmp/dad-u2-dir/beta/x.txt') })
      const miss = await approve(b, sibDir, { callId: 'c4', toolName: 'bash' })
      assert.equal(miss.nextCalled, true, '用户声明的目录被服务端放大了（补了父目录或写了工具名档）')
      assert.notEqual(miss.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('声明为空数组 ⇒ 只写工具名档：一条路径都不落，同工具任意路径放行', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-empty/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash' })
      const { status, json } = await postRule(b, {
        scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'bash', paths: [],
      })
      assert.equal(status, 200)
      assert.deepEqual(json.paths, [], '空声明不得被回退成服务端自动分析的那几条路径')
      assert.equal(json.pathsSource, 'user')
      assert.equal(json.count, 1, '只写了工具名档（集合大小 1），路径规则应为 0 条')

      const far = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-empty/unrelated/x.txt') })
      assert.equal((await approve(b, far, { callId: 'c2', toolName: 'bash' })).res, 'allowed-once')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'session-tool')
      // 转红实验②「paths 为空时照样写路径」的靶子：这里额外钉一次"路径档是空的"
      assert.equal(json.count, 1)
    } finally { await b.close() }
  })

  it('空声明 + scope=project ⇒ **落盘工具档**（v1.12.14：二级选择②真的落盘）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-toolonly/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash' })
      const { status, json } = await postRule(b, {
        scope: 'project', sessionId: 'R', callId: 'c1', paths: [], cwd: '/tmp/dad-u2-toolonly',
      })
      assert.equal(status, 200)
      assert.equal(existsSync(allowlist(b.home)), true,
        '「落盘工具放行任意路径」没落盘（用户实测：只落一条 rule-tool-only、文件一字未动）')
      assert.equal(json.scope, 'project', '工具档已落盘 ⇒ 不得再谎报 session')
      assert.equal(json.toolOnly, true)
      assert.equal(json.toolPersisted, true)
      assert.equal(json.projectSuppressed, undefined, 'toolOnly 不是越权抑制，两个标记不能混用')
      const rules = allowlistRules(b.home)
      assert.equal(rules.length, 1)
      assert.deepEqual(rules[0].paths, [], '工具档条目不得写任何路径')
      assert.deepEqual(rules[0].tools, ['main:bash'], '落盘工具键必须是 product:tool 形态')
      assert.equal(grantRows(b.home, 'rule-tool-only').length, 0, '已落盘的那一支不该再留 rule-tool-only')
      assert.equal(grantRows(b.home, 'rule-tool-disk').length, 1, '落盘工具档必须留痕')
      // 落盘即跨会话：换一个根会话（内存工具档按根键存 ⇒ 只有盘上的条目能命中）
      const other = mkSession({ id: 'R9', toolCalls: bashCall('c9', '/outside/workspace/z.txt') })
      const hit = await approve(b, other, { callId: 'c9', toolName: 'bash' })
      assert.equal(hit.res, 'allowed-once', '另一个根会话没吃到落盘工具档')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'project-tool')
    } finally { await b.close() }
  })

  it('非法声明逐条丢弃并披露；**有一条合法的照旧 200**（部分非法≠全非法）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-bad/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash' })
      const { status, json } = await postRule(b, {
        scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'bash',
        paths: ['relative/dir', 42, '', '   ', '/', '/tmp//dad-u2-bad/alpha/', 'a\nb', '/tmp/dad-u2-bad/alpha', '/tmp/dad\x00u2/x'],
      })
      assert.equal(status, 200)
      assert.deepEqual(json.paths, ['/tmp/dad-u2-bad/alpha'], '只保留合法绝对目录，且归一末尾斜杠')
      const reasons = json.dropped.map((d) => d.reason)
      assert.equal(json.dropped.length, 7, `非法条目应丢弃 7 条，实际 ${json.dropped.length}`)
      for (const want of ['非字符串', '空字符串', '含 NUL', '含换行', '非绝对路径', '根目录']) {
        assert.ok(reasons.includes(want), `丢弃原因里没有「${want}」：${reasons.join('/')}`)
      }
      // 末尾斜杠归一后与已保留的那条重复 ⇒ 去重而不是写两遍
      const hit = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-bad/alpha/deep/x.txt') })
      assert.equal((await approve(b, hit, { callId: 'c2', toolName: 'bash' })).res, 'allowed-once')
    } finally { await b.close() }
  })

  // ── v1.12.6 第五轮（终审 M-B）────────────────────────────────────────
  // 改前的现场（终审端点级原始输出）：`paths: ['./x.txt']` ⇒ 200 + 「路径声明为空 ⇒
  // 只写工具名档」⇒ `toolGrant(read)` ⇒ 随后对**完全另一个文件** `/etc/passwd` 的 read
  // 直接 `allowed-once`。用户以为只授权了 `./x.txt`，实际拿到的是**整个工具**。
  // 判据：**给了路径但一条都不合法**（dropped 非空）≠ **真删空**（`paths: []`，dropped 为空）。
  // 前者 400 且**什么档都不写**；后者保持「只写工具名档」的既有语义。
  it('M-B①：paths 全非法（非绝对路径/根目录）⇒ 400 且不写任何档，尤其是不得落工具名档', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: writeCall('m1', '/tmp/dad-mb/x.txt') })
      assert.equal((await approve(b, s, { callId: 'm1', toolName: 'read' })).nextCalled, true, '前置：首次请求应交给交互层')
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'm1', toolName: 'read', paths: ['./x.txt'] })
      assert.equal(status, 400, '全非法声明被接受 ⇒ 会静默退化成工具名档（M-B 的放大路径）')
      assert.match(json.error, /绝对路径/, '400 的文案要说清原因（可读）')
      assert.ok(Array.isArray(json.dropped) && json.dropped.length === 1 && json.dropped[0].reason === '非绝对路径',
        '400 必须带上逐条丢弃原因，用户才知道该改哪一条')
      // 会话档：**一条都没有**（工具名档、路径档都没有）
      const rows = grantRows(b.home)
      assert.equal(rows.filter((r) => r.action === 'auto-grant' || r.action === 'rule-tool-only').length, 0,
        '400 却写了规则（会话档/工具名档任一条）')
      assert.equal(rows.filter((r) => r.action === 'rule-rejected-all-paths-dropped').length, 1,
        '拒写要留痕（排障要能看出「声明被整体拒绝」而不是「用户没声明」）')
      // 端到端：**另一个文件**的 read 必须仍然弹窗（改前这里是 allowed-once = 放大到整个工具）
      const other = mkSession({ id: 'R', toolCalls: [{ callId: 'm2', name: 'read', arguments: { file_path: '/etc/passwd' } }] })
      const after = await approve(b, other, { callId: 'm2', toolName: 'read' })
      assert.equal(after.nextCalled, true, '全非法声明之后，read 被工具名档放行了 ⇒ 授权被放大到整个工具（M-B 复发）')
      assert.notEqual(after.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('M-B②：真删空（paths: []，dropped 为空）⇒ 仍只写工具名档（既有语义，必须保持）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: writeCall('m1', '/tmp/dad-mb2/a.txt') })
      await approve(b, s, { callId: 'm1', toolName: 'read' })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'm1', toolName: 'read', paths: [] })
      assert.equal(status, 200, '真删空被 400 了 ⇒ 把「弹框删空 ⇒ 工具档」这条既有语义一起改掉了')
      assert.deepEqual(json.paths, [])
      assert.deepEqual(json.dropped, [], '真删空时 dropped 必须是空的（这正是与「全非法」可分的判据）')
      assert.equal(json.count, 1, '删空 ⇒ 只写工具名档（集合大小 1）')
      assert.equal(grantRows(b.home).filter((r) => r.action === 'rule-tool-only').length, 1)
      const far = mkSession({ id: 'R', toolCalls: [{ callId: 'm2', name: 'read', arguments: { file_path: '/anywhere/else.txt' } }] })
      assert.equal((await approve(b, far, { callId: 'm2', toolName: 'read' })).res, 'allowed-once')
    } finally { await b.close() }
  })

  it('M-B③：合法绝对路径照旧只写路径档（不得被 400 分支误伤）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: writeCall('m1', '/tmp/dad-mb3/alpha/a.txt') })
      await approve(b, s, { callId: 'm1', toolName: 'read' })
      const { status, json } = await postRule(b, { scope: 'session', sessionId: 'R', callId: 'm1', toolName: 'read', paths: ['/tmp/dad-mb3/alpha'] })
      assert.equal(status, 200)
      assert.deepEqual(json.paths, ['/tmp/dad-mb3/alpha'])
      assert.deepEqual(json.dropped, [])
      const sib = mkSession({ id: 'R', toolCalls: [{ callId: 'm2', name: 'read', arguments: { file_path: '/tmp/dad-mb3/alpha/b.txt' } }] })
      assert.equal((await approve(b, sib, { callId: 'm2', toolName: 'read' })).res, 'allowed-once')
      // 换目录仍要问（没写工具名档、没补父目录）
      const away = mkSession({ id: 'R', toolCalls: [{ callId: 'm3', name: 'read', arguments: { file_path: '/tmp/dad-mb3/beta/x.txt' } }] })
      const miss = await approve(b, away, { callId: 'm3', toolName: 'read' })
      assert.equal(miss.nextCalled, true, '合法声明被放大（补了父目录或写了工具名档）')
    } finally { await b.close() }
  })

  it('M-B④：混合声明（有合法也有非法）⇒ 200，只写合法那条（不因存在非法条目就整体拒）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: writeCall('m1', '/tmp/dad-mb4/alpha/a.txt') })
      await approve(b, s, { callId: 'm1', toolName: 'read' })
      const { status, json } = await postRule(b, {
        scope: 'session', sessionId: 'R', callId: 'm1', toolName: 'read',
        paths: ['./x.txt', '/tmp/dad-mb4/alpha'],
      })
      assert.equal(status, 200, '有合法条目时不得整体拒')
      assert.deepEqual(json.paths, ['/tmp/dad-mb4/alpha'])
      assert.equal(json.dropped.length, 1)
      assert.equal(json.dropped[0].reason, '非绝对路径')
    } finally { await b.close() }
  })

  it('带 paths 却反查不到审批上下文 ⇒ 400 且不落盘：判不出是不是越权就不能盲写', async () => {
    const b = await boot()
    try {
      const { status, json } = await postRule(b, {
        scope: 'project', sessionId: 'R', cwd: '/tmp/dad-u2-blind', paths: ['/tmp/dad-u2-blind'],
      })
      assert.equal(status, 400, '没有 approvalCtx 也照样接受了用户声明 ⇒ 任意目录可被写进落盘白名单')
      assert.match(json.error, /callId/)
      assert.equal(existsSync(allowlist(b.home)), false)

      // callId 有，但那一次审批没进过 approval/request（上下文未暂存）⇒ 同样拒
      const ghost = await postRule(b, { scope: 'project', sessionId: 'R', callId: 'ghost', paths: ['/tmp/dad-u2-blind'] })
      assert.equal(ghost.status, 400)
      assert.equal(existsSync(allowlist(b.home)), false)
    } finally { await b.close() }
  })

  it('越权 + 声明目录 + scope=project ⇒ **照落盘**（v1.12.14 用户裁定：显式点项目档不降级）并覆盖同目录兄弟', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-esc/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash', reason: ESC })
      const { status, json } = await postRule(b, {
        scope: 'project', sessionId: 'R', callId: 'c1', paths: ['/tmp/dad-u2-esc/alpha'], cwd: '/tmp/dad-u2-esc',
      })
      assert.equal(status, 200)
      assert.equal(existsSync(allowlist(b.home)), true, '用户显式点项目档却没落盘（v1.12.14 的靶子）')
      assert.equal(json.scope, 'project', '已放开降级，响应必须照用户点的那一档回')
      assert.equal(json.projectSuppressed, undefined, '降级已放开，不得再回 projectSuppressed')
      assert.equal(json.pathsSource, 'user')
      assert.ok(allowlistRules(b.home)[0].paths.includes('/tmp/dad-u2-esc/alpha'))

      const sib = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-esc/alpha/b.txt') })
      const hit = await approve(b, sib, { callId: 'c2', toolName: 'bash', reason: ESC })
      assert.equal(hit.res, 'allowed-once', '声明的目录没覆盖到兄弟路径')
      assert.equal(grantRows(b.home, 'auto-grant').at(-1).scope, 'project')
    } finally { await b.close() }
  })

  it('越权 + 删空声明 ⇒ 只写工具名档，且读取侧**现在会消费**它（v1.12.7 不变量①反转）', async () => {
    // 改前（v1.12.5/1.12.6）这条用例叫「只写工具名档，但读取侧仍不走那一档」，
    // 断言的是越权请求 next()。用户第三次裁定后：删空目录 = 「只要工具名」，
    // 而工具名档对越权生效 ⇒ 同一主会话内该工具对任意路径（含工作区外）直接放行。
    // 改回「读取侧不消费」即本轮裁定的原样复发（用户本机唯一的弹框类别又变回每次都弹）。
    const b = await boot()
    try {
      const s = mkSession({ id: 'R', toolCalls: bashCall('c1', '/tmp/dad-u2-esc2/alpha/a.txt') })
      await approve(b, s, { callId: 'c1', toolName: 'bash', reason: ESC })
      const { status } = await postRule(b, {
        scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'bash', paths: [],
      })
      assert.equal(status, 200, '越权请求删空后被拒（工具名档写不出去）')
      // ① 同一路径的越权 → 被工具名档放行（工具档排在路径档之前 ⇒ 留痕 session-tool）
      const again = mkSession({ id: 'R', toolCalls: bashCall('c2', '/tmp/dad-u2-esc2/alpha/a.txt') })
      const res = await approve(b, again, { callId: 'c2', toolName: 'bash', reason: ESC })
      assert.equal(res.res, 'allowed-once', 'v1.12.7：越权请求必须消费工具名档短路')
      assert.equal(res.nextCalled, false)
      const row = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'auto-grant').at(-1)
      assert.equal(row.scope, 'session-tool')
      // ② v1.12.7 的语义本体：**换一条完全不同的路径**的越权也放行（任意路径，含工作区外）
      const other = mkSession({ id: 'R', toolCalls: bashCall('c3', '/outside/workspace/z.txt') })
      const res2 = await approve(b, other, { callId: 'c3', toolName: 'bash', reason: ESC })
      assert.equal(res2.res, 'allowed-once', '工具名档的语义是「该工具任意路径」，换个目录就不放行说明语义缩水了')
      assert.equal(res2.nextCalled, false)
      // ③ 未授权的**另一个**工具仍然照常弹（工具档不是全放行）
      const otherTool = mkSession({ id: 'R', toolCalls: [{ callId: 'c4', name: 'write', arguments: { file_path: '/tmp/x.txt' } }] })
      const miss = await approve(b, otherTool, { callId: 'c4', toolName: 'write', reason: ESC })
      assert.equal(miss.nextCalled, true, '工具名档放行外溢到了未授权的工具名')
      assert.notEqual(miss.res, 'allowed-once')
    } finally { await b.close() }
  })
})

describe('U2（v1.12.6）契约透传：/agent-api/permission-decision 的 paths 三态', () => {
  const decision = (b, body) => b.req('POST', '/agent-api/permission-decision', body)

  it('未给 paths ⇒ 转发的载荷里根本没有该键（产品侧走自己的自动分析）', async () => {
    const b = await boot()
    try {
      const { status } = await decision(b, { childId: 'child-1', permId: 'p1', answer: 'allow-session' })
      assert.equal(status, 200)
      const payload = b.emitted.filter((e) => e.name === 'product-subagents/permission-decision').at(-1).payload
      assert.equal('paths' in payload, false, '键存在但值为 undefined ⇒ 产品侧会把它当成"给了空数组"')
      assert.equal(payload.pathsCount, undefined)
    } finally { await b.close() }
  })

  it('给了非空 / 空数组 ⇒ 原样转发并回显 pathsCount（本插件不校验不改写）', async () => {
    const b = await boot()
    try {
      const withPaths = await decision(b, {
        childId: 'child-1', permId: 'p1', answer: 'allow-always', paths: ['/tmp/a', '/tmp/b'],
      })
      assert.equal(withPaths.status, 200)
      assert.equal(withPaths.json.pathsCount, 2)
      assert.deepEqual(b.emitted.filter((e) => e.name === 'product-subagents/permission-decision').at(-1).payload.paths, ['/tmp/a', '/tmp/b'])

      const empty = await decision(b, { childId: 'child-2', permId: 'p2', answer: 'allow-session', paths: [] })
      assert.equal(empty.json.pathsCount, 0, '空数组是"只要工具名"的显式声明，必须照发')
      const sent = b.emitted.filter((e) => e.name === 'product-subagents/permission-decision').at(-1).payload
      assert.deepEqual(sent.paths, [])
      assert.equal(sent.permId, 'p2')

      // 非法 answer 仍被拒（新增载荷不能绕过入参门）
      assert.equal((await decision(b, { childId: 'child-3', answer: 'allow-everything', paths: ['/'] })).status, 400)
    } finally { await b.close() }
  })

  it('事件总线故障 ⇒ 409，且不会因为 paths 把错误吞掉', async () => {
    const b = await boot()
    try {
      b.setEmitThrows(true)
      const { status, json } = await decision(b, { childId: 'child-1', answer: 'allow-session', paths: ['/tmp/a'] })
      assert.equal(status, 409)
      assert.match(json.error, /事件总线/)
    } finally { await b.close() }
  })
})

describe('审批留痕落盘（v1.12.4：console 之外进决策日志）', () => {
  it('自动放行写 kind:host-approval 观测行，且不进历史页', async () => {
    const b = await boot()
    try {
      const root = mkSession({ id: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, root, { callId: 'c1', toolName: 'write' })
      await postRule(b, { scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'write' })
      await approve(b, root, { callId: 'c1', toolName: 'write' })
      const rows = logRows(b.home).filter((r) => r.kind === 'host-approval')
      assert.ok(rows.length >= 1, '自动放行未留痕')
      assert.equal(rows.at(-1).action, 'auto-grant')
      assert.equal(rows.at(-1).scope, 'session-tool')
      assert.equal(rows.at(-1).rootSessionId, 'R')
      const { json } = await b.req('GET', '/agent-api/dispatches')
      assert.ok(!json.dispatches.some((r) => r.kind === 'host-approval'), '观测行不是一次委派，不该出现在历史页')
    } finally { await b.close() }
  })

  it('路径规则命中的留痕：scope=session，且**不写完整 paths 数组**（v1.12.4 用户裁决）', async () => {
    const b = await boot()
    try {
      const root = mkSession({ id: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, root, { callId: 'c1', toolName: 'write' })
      await postRule(b, { scope: 'session', sessionId: 'R', callId: 'c1', toolName: 'write' })
      // 换一个未授权的工具名 → 工具名短路不命中，落到「本会话路径规则」档
      const r = await approve(b, root, { callId: 'c1', toolName: 'other-tool' })
      assert.equal(r.res, 'allowed-once')
      const hit = logRows(b.home)
        .filter((x) => x.kind === 'host-approval' && x.action === 'auto-grant').at(-1)
      assert.ok(hit, '路径规则命中未留痕')
      assert.equal(hit.scope, 'session')
      assert.equal(hit.tool, 'other-tool')
      assert.equal(hit.rootSessionId, 'R')
      assert.equal(hit.sessionId, 'R')
      assert.equal(hit.pathCount, 1)
      assert.equal('paths' in hit, false, '留痕行不得带完整 paths 数组')
    } finally { await b.close() }
  })

  it('会话 dispose 清理到东西时留痕 purge 行（含 isRoot / childMappings）', async () => {
    const b = await boot()
    try {
      const child = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, child, { callId: 'c1', toolName: 'write' })
      await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'write' })
      b.fireEvent('session/disposed', { id: 'R' }) // 根会话 dispose：清工具名授权 + 子会话映射
      const purges = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'purge')
      assert.equal(purges.length, 1, '根会话 dispose 应留且只留一条 purge 行')
      assert.equal(purges[0].isRoot, true)
      assert.equal(purges[0].hadGrants, true)
      assert.equal(purges[0].childMappings, 1)
    } finally { await b.close() }
  })
})

// ── v1.12.7 终审 M1：`paths: null`（＝仅本次放行）与「未给 paths 键」必须严格区分 ──
//
// 现场（终审真实端点探针）：
//   POST {scope:'session',sessionId:'S2',callId:'n1',toolName:'read',paths:null}
//   ⇒ 200 {ok:true,written:true,scope:'session',paths:['/etc/passwd'],toolName:'read',count:1}
//   随后同工具任意路径请求被 allowed-once 放行。
// 根因：`validateDeclaredPaths` 的 `given = Array.isArray(raw)` 把 `null` 判成 given=false
// ⇒ 落进 legacy 分支（**同时写工具名档与路径档**），语义与「仅本次」正好相反。
// 现网不可触发（客户端「仅本次」根本不发 POST，见 test/grant-dialog.test.js），属纵深防御。
describe('v1.12.7 终审 M1：paths:null ⇒ 不写任何档（与「未给 paths 键」严格区分）', () => {
  const allowlist = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')

  it('① paths:null ⇒ 不写规则、allowlist.json 不被创建、后续同工具任意路径仍弹', async () => {
    const b = await boot()
    try {
      // 先制造一次真实审批（服务端要能按 callId 反查到上下文，否则 400 会遮蔽本用例的靶子）
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('n1', '/etc/passwd') })
      assert.equal((await approve(b, s1, { callId: 'n1', toolName: 'read' })).nextCalled, true)

      // 键在且值为 null（客户端「仅本次放行」的显式声明）
      const nullPost = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'n1', toolName: 'read', paths: null })
      assert.equal(nullPost.status, 200, 'null 是「什么都不写」的合法表达，不该按错误处理')
      assert.equal(nullPost.json.written, false, 'paths:null 竟然写了规则（落进 legacy 分支＝授权放大）')
      assert.equal(nullPost.json.paths, null, '响应不得回带服务端自动分析的路径（那是 legacy 分支的痕迹）')
      // 留痕：这一条是排「用户点了仅本次为什么还是任意路径免弹」的唯一现场证据
      const rows = logRows(b.home).filter((r) => r.kind === 'host-approval' && r.action === 'rule-none-declared-null')
      assert.equal(rows.length, 1, 'paths:null 未留痕')
      assert.equal(rows[0].tool, 'read')

      // 事实优先：同一根下换任意路径的同工具请求**仍然要弹**（没有任何工具名档被写下）
      const s2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: writeCall('n2', '/etc/hosts') })
      const after = await approve(b, s2, { callId: 'n2', toolName: 'read' })
      assert.equal(after.nextCalled, true, 'paths:null 之后同工具任意路径被静默放行——工具名档被写下了')
      assert.notEqual(after.res, 'allowed-once')

      // 项目档同形：paths:null 也**不得**落盘（allowlist.json 连文件都不该建）
      const p = await postRule(b, { scope: 'project', sessionId: 'child-1', callId: 'n1', toolName: 'read', paths: null })
      assert.equal(p.status, 200)
      assert.equal(p.json.written, false)
      assert.equal(existsSync(allowlist(b.home)), false, 'paths:null 的项目档 POST 建了落盘白名单')
    } finally { await b.close() }
  })

  it('② 无 paths 键 ⇒ legacy 行为逐字不变（仍写工具名档）', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: writeCall('c1', '/proj/a.txt') })
      await approve(b, s1, { callId: 'c1', toolName: 'write' })
      // **不带** paths 键（老客户端形态）
      const legacy = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'c1', toolName: 'write' })
      assert.equal(legacy.status, 200)
      assert.equal(legacy.json.written, true, '无 paths 键必须仍按自动分析写规则（不得被上一条改动波及）')
      assert.equal(legacy.json.toolName, 'write')
      assert.equal('paths' in legacy.json, true, 'legacy 分支仍如实回带自动分析的路径')

      // 同根兄弟子会话的**路径外**请求被工具名档放行 ⇒ 工具名档确实写下了
      const s2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: writeCall('c2', '/elsewhere/b.txt') })
      const sib = await approve(b, s2, { callId: 'c2', toolName: 'write' })
      assert.equal(sib.res, 'allowed-once', 'legacy 工具名档没写出去（兼容被破坏）')
      assert.equal(sib.nextCalled, false)
    } finally { await b.close() }
  })
})

describe('H1（v1.12.21）：ACP 孪生请求的**会话档**写下去没有任何判定侧会读到 ⇒ 拒收', () => {
  // 现场：用户在小面板点「本会话内记住」，下次同类请求照样弹。
  // 读侧事实（同仓）：approval/request 监听器对 ACP 孪生在
  // `if (isAcpTwinApproval(...)) return next()`（index.js:395）处早退，永远到不了
  // hostApproval.decide() ⇒ #sessionRules / #toolGrants / 落盘工具档都不参与 ACP 判定；
  // ACP 的判定在 product-subagents 内部（它自己的会话档 + 共用 allowlist.json）。
  // 两份 store 只在**落盘**那一档重合（所以 scope=project 仍然有效，见上一个 describe）。
  // 本组用例钉死：孪生 + scope=session ⇒ 不写、如实回 written:false、留痕可查。
  const allowlist = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')
  const ACP_REASON = '[ACP qoder] 请求权限：执行 ls'

  it('孪生 + scope=session ⇒ written:false、不落盘、留痕 rule-session-skipped-twin', async () => {
    const b = await boot()
    try {
      const acp = mkSession({
        id: 'child-acp',
        parentSession: 'R',
        toolCalls: [{ callId: 'ca', name: 'product_submit', arguments: { task: '列一下目录' } }],
      })
      const first = await approve(b, acp, { callId: 'ca', toolName: 'product_submit', reason: ACP_REASON })
      assert.equal(first.nextCalled, true, '读取侧不变量：孪生必须交回宿主（本插件一档都不判）')
      assert.equal(first.res, 'NEXT')

      // 客户端要靠上下文里的 acpTwin 决定不渲染「记住类」按钮 ⇒ 这个字段必须有
      const ctxRes = await b.req('GET', '/agent-api/host-approval-context?callId=ca&sessionId=child-acp')
      assert.equal(ctxRes.status, 200)
      assert.equal(ctxRes.json.acpTwin, true, '暂存上下文没标出 acpTwin（客户端仍会给出写不下去的会话档按钮）')

      const { status, json } = await postRule(b, {
        scope: 'session', sessionId: 'child-acp', callId: 'ca', toolName: 'product_submit', paths: [],
      })
      assert.equal(status, 200, '孪生的会话档不该以 400 报错（客户端会弹红字）')
      assert.equal(json.written, false, '孪生会话档被写下了（判定侧读不到 ⇒ 死规则）')
      assert.equal(json.scope, 'session')
      assert.match(String(json.reason || ''), /ACP/, '响应没说清为什么没写（用户会以为记住了）')
      assert.equal(existsSync(allowlist(b.home)), false, '会话档却落盘了（档位被静默升级成项目档）')
      assert.equal(grantRows(b.home, 'rule-session-skipped-twin').length, 1, '拒收没留痕（现场排不出"为什么没记住"）')
    } finally { await b.close() }
  })

  it('对照：非孪生的会话档仍照写并**被判定侧读到**（不许被这条改动波及）', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', toolCalls: [{ callId: 'n1', name: 'write', arguments: { file_path: '/proj/a.txt' } }] })
      await approve(b, s1, { callId: 'n1', toolName: 'write' })
      const post = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'n1', toolName: 'write' })
      assert.equal(post.status, 200)
      assert.equal(post.json.written, true, '普通请求的会话档被误判成孪生拒收了')

      const s2 = mkSession({ id: 'child-2', parentSession: 'R', toolCalls: [{ callId: 'n2', name: 'write', arguments: { file_path: '/elsewhere/b.txt' } }] })
      const sib = await approve(b, s2, { callId: 'n2', toolName: 'write' })
      assert.equal(sib.res, 'allowed-once', '普通请求的会话档写下去却没被读到（写读键不一致）')
      assert.equal(grantRows(b.home, 'rule-session-skipped-twin').length, 0, '普通请求被误留了孪生拒收痕迹')
    } finally { await b.close() }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v1.12.25（用户裁定「面板显示命令原文 + 拦截原因」）
//
// 现场问题：授权面板只渲染「工具：Bash」+ 目录列表 —— 用户看不到要执行什么，也看不到
// 为什么被拦，点「允许」等于盲批。本组钉住**数据侧**：暂存上下文（= GET
// /agent-api/host-approval-context 的返回值，也是客户端只读区的唯一数据源）在每一条
// 落到人工审批的分支上都带 `askReason`，并且带 `commandText`。
//
// 归因必须**因分支而异**（下面逐条对照）：全写同一个值等于没归因。
// ────────────────────────────────────────────────────────────────────────────
describe('v1.12.25 面板只读区：pending 上下文带 commandText + askReason（逐分支）', () => {
  const WS = '/tmp/dsh-ask-reason-ws'
  const ctxOf = async (b, callId, sessionId) => {
    const { status, json } = await b.req('GET', '/agent-api/host-approval-context?callId=' + callId + '&sessionId=' + sessionId)
    assert.equal(status, 200)
    return json
  }

  it('工作区档被形状闸门拦下 ⇒ askReason=shape:<id> + shapeRule + commandText', async () => {
    const b = await boot()
    try {
      const cmd = `cd ${WS} && node --test ${WS}/test/a.test.js`
      const s = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('s1', cmd) })
      const r = await approve(b, s, { callId: 's1', toolName: 'bash' })
      assert.equal(r.nextCalled, true, '前置：这条必须落到人工审批')
      const ctx = await ctxOf(b, 's1', 'child-1')
      assert.equal(ctx.askReason, 'shape:multi-command', '面板要说得出「多命令拼接」才不是盲批')
      assert.equal(ctx.shapeRule, 'multi-command', '命中的形状规则 id 也要一并下发')
      assert.equal(ctx.commandText, cmd, '面板必须拿到命令原文')
    } finally { await b.close() }
  })

  it('危险命令门 ⇒ askReason=danger + dangerRule（命令正文仍在）', async () => {
    const b = await boot()
    try {
      const cmd = `rm -rf ${WS}/scratch`
      const s = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('d1', cmd) })
      await approve(b, s, { callId: 'd1', toolName: 'bash' })
      const ctx = await ctxOf(b, 'd1', 'child-1')
      assert.equal(ctx.askReason, 'danger')
      assert.equal(ctx.dangerRule, 'rm -rf', '危险门名要能在面板上点名')
      assert.equal(ctx.commandText, cmd)
    } finally { await b.close() }
  })

  it('路径全在工作区外 ⇒ askReason=no-workspace-cover；半覆盖 ⇒ paths-partial', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('o1', 'cat /etc/hosts') })
      await approve(b, s1, { callId: 'o1', toolName: 'bash' })
      assert.equal((await ctxOf(b, 'o1', 'child-1')).askReason, 'no-workspace-cover')

      const s2 = mkSession({ id: 'child-2', parentSession: 'R2', cwd: WS, toolCalls: bashCall('o2', `cat ${WS}/a.txt /etc/hosts`) })
      await approve(b, s2, { callId: 'o2', toolName: 'bash' })
      const half = await ctxOf(b, 'o2', 'child-2')
      assert.equal(half.askReason, 'paths-partial',
        '一半在工作区内、一半在外必须区别于「全在外」——半覆盖绝不放行，但原因不同')
      // v1.12.26：半覆盖这条也要**逐字**带命令原文（面板只读区的正文来源），
      // 不能只有归因没有正文 —— 现场缺的正是这一块。
      assert.equal(half.commandText, `cat ${WS}/a.txt /etc/hosts`, '半覆盖请求必须带命令原文')
    } finally { await b.close() }
  })

  it('一个路径都没解析出来 ⇒ askReason=no-paths（面板不能只给一张空表）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('p1', 'npm test') })
      await approve(b, s, { callId: 'p1', toolName: 'bash' })
      const ctx = await ctxOf(b, 'p1', 'child-1')
      assert.equal(ctx.askReason, 'no-paths')
      assert.equal(ctx.commandText, 'npm test')
    } finally { await b.close() }
  })

  // ── v1.12.26（第二条现场）：`node -e "console.log(1)"` ──
  // 内联代码执行**本来就不碰文件** ⇒ paths 必空 ⇒ 过去一律归因 `no-paths`
  // （「未能解析出任何路径」）。真机上这条的面板是最糟形态：两个目录区全空 +
  // 「要不要给整个工具放行任意路径」，用户完全不知道要执行什么。
  // 归因取值：`shape:inline-code`（复用既有 `shape:<id>` 枚举与客户端标签
  // 「命令形状无法静态判定：内联代码执行」）。理由：真正让它不可判的是**形状**
  // （代码正文在参数里），不是"没解析出路径"——后者只是前者的后果。
  it('内联代码执行（无路径）⇒ commandText 原文 + askReason=shape:inline-code，候选不为噪声', async () => {
    const b = await boot()
    try {
      const cmd = 'node -e "console.log(1)"'
      const s = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('e1', cmd) })
      const r = await approve(b, s, { callId: 'e1', toolName: 'bash' })
      assert.equal(r.nextCalled, true, '前置：内联代码执行必须落到人工审批')
      const ctx = await ctxOf(b, 'e1', 'child-1')
      assert.deepEqual(ctx.paths, [], '前置：这条命令本就解析不出路径（面板两区都空是合理的）')
      assert.equal(ctx.commandText, cmd, '唯一能让用户判断的信息就是命令原文，必须逐字下发')
      assert.equal(ctx.askReason, 'shape:inline-code', '归因必须是内联代码执行，不能只说「未能解析出任何路径」')
      assert.equal(ctx.shapeRule, 'inline-code')
      assert.deepEqual(ctx.unextracted, [],
        '代码正文不是路径清单：`console.log` 之类不得被当成"未解析的路径"塞进面板候选')
    } finally { await b.close() }
  })

  it('内联代码执行的反向边界：脚本文件 / 选项在文件名之后 / shell -c 都不算', async () => {
    const b = await boot()
    try {
      // `node --test <file>`：普通脚本执行（有路径），不得被 inline-code 误伤
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('n1', `node --test ${WS}/test/a.test.js`) })
      assert.equal((await approve(b, s1, { callId: 'n1', toolName: 'bash' })).nextCalled, false,
        '`node --test <file>` 被 inline-code 误判成内联代码（日常形态不该变永久转人工）')

      // `node app.js -e`：`-e` 在脚本文件名之后，是脚本自己的参数
      const s2 = mkSession({ id: 'child-2', parentSession: 'R', cwd: WS, toolCalls: bashCall('n2', `node ${WS}/app.js -e`) })
      assert.equal((await approve(b, s2, { callId: 'n2', toolName: 'bash' })).nextCalled, false,
        '脚本文件名之后的 -e 不归解释器解释')

      // `bash -c 'git status'`：shell 的 -c 是剥壳，正文可判（刻意不纳入 inline-code）
      const s3 = mkSession({ id: 'child-3', parentSession: 'R', cwd: WS, toolCalls: bashCall('n3', `bash -c 'git status'`) })
      const r3 = await approve(b, s3, { callId: 'n3', toolName: 'bash' })
      const ctx3 = await ctxOf(b, 'n3', 'child-3')
      assert.notEqual(ctx3.askReason, 'shape:inline-code', 'shell -c 不是内联代码执行（会把日常形态变成永久转人工）')
      assert.ok(r3, '反向对照只需要归因结论，不锁定是否放行')
    } finally { await b.close() }
  })

  it('无暂存上下文的兜底响应：三个新字段形状稳定（null / 空串，不是 undefined）', async () => {
    const b = await boot()
    try {
      const ctx = await ctxOf(b, 'nope', 'nope')
      assert.equal(ctx.askReason, null)
      assert.equal(ctx.shapeRule, null)
      assert.equal(ctx.commandText, '')
      assert.equal(ctx.argsText, '')
    } finally { await b.close() }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v1.12.28：命令正文的**第二来源**（`commandLine` / `toolArgs`）
//
// 现场（用户真机）：`dsh-acp-adapter` 把 ACP 权限请求转入宿主审批后，蓝球面板显示
// 「拦截原因：无法解析命令正文」——命令原文其实**已经随请求传来了**，只是宿主过去只从
// **本会话的 tool/call 记录**取正文，而 ACP 请求根本没有这条记录
// （适配器侧注释：“ACP has no native tool-call record for an answerer to resolve”）。
//
// 本组钉住两件事，缺一不可：
//   ① 展示字段 `commandText` 拿到原文（面板只读区据此显示命令）；
//   ② 判定字段（`paths` / `argsText`）**同一口径**也拿到 —— 只填展示字段等于判定侧还是瞎的，
//      所以「toolArgs 里的 rm -rf 必须被危险门拦下」这条用例是核心，不是陪衬。
// 反向用例守住不回归：既无记录、也无第二来源 ⇒ 仍是 `no-command-text`。
// ────────────────────────────────────────────────────────────────────────────
describe('v1.12.28 命令正文第二来源：commandLine / toolArgs（ACP 适配器转发的审批）', () => {
  const WS = '/tmp/dsh-acp-cmdline-ws'
  const ctxOf = async (b, callId, sessionId) => {
    const { status, json } = await b.req('GET', '/agent-api/host-approval-context?callId=' + callId + '&sessionId=' + sessionId)
    assert.equal(status, 200)
    return json
  }

  it('无 tool/call 记录 + commandLine ⇒ commandText 逐字下发，归因落在实际的门（不再是 no-command-text）', async () => {
    const b = await boot()
    try {
      // 无 toolCalls ⇒ findToolCallRecord 反查不到 ⇒ callFound=false（现场同形）
      const s = mkSession({ id: 'acp-1', cwd: WS })
      const r = await approve(b, s, {
        callId: 'a1', toolName: 'execute', commandLine: 'cat /etc/hosts', reason: 'ACP 会话的权限请求',
      })
      assert.equal(r.nextCalled, true, '前置：这条仍在人工审批（正文来源变了，判定链没变）')
      const ctx = await ctxOf(b, 'a1', 'acp-1')
      assert.equal(ctx.callFound, false, '前置：本会话确实没有这次调用的记录')
      assert.equal(ctx.commandText, 'cat /etc/hosts', '面板必须显示命令原文，而不是空串')
      assert.notEqual(ctx.askReason, 'no-command-text', '拿到正文后不得再报「无法解析命令正文」')
      assert.equal(ctx.askReason, 'no-workspace-cover',
        '归因应由实际门给出（/etc/hosts 在工作区外）——证明正文真的进了判定，不只是展示')
      assert.ok(ctx.paths.includes('/etc/hosts'), '路径提取与正文同源：/etc/hosts 必须进判定集')
    } finally { await b.close() }
  })

  it('无记录 + 只带 toolArgs ⇒ 正文正确，且**危险门真的命中**（新来源参与判定）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'acp-2', cwd: WS })
      await approve(b, s, {
        callId: 'a2', toolName: 'execute', toolArgs: { command: 'rm -rf /tmp/x' },
      })
      const ctx = await ctxOf(b, 'a2', 'acp-2')
      assert.equal(ctx.commandText, 'rm -rf /tmp/x', 'toolArgs 的 command 键要能被取成正文')
      assert.equal(ctx.askReason, 'danger', '新来源必须进危险命令门——只填展示字段就是安全漏洞')
      assert.equal(ctx.dangerRule, 'rm -rf')
      assert.ok(ctx.argsText.includes('rm -rf /tmp/x'), 'argsText 与正文同源（自定义执行工具那一格）')
    } finally { await b.close() }
  })

  it('反向：既无记录也无第二来源 ⇒ 仍是 no-command-text（不回归）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'acp-3', cwd: WS })
      const r = await approve(b, s, { callId: 'a3', toolName: 'execute' })
      assert.equal(r.nextCalled, true)
      const ctx = await ctxOf(b, 'a3', 'acp-3')
      assert.equal(ctx.commandText, '')
      assert.equal(ctx.askReason, 'no-command-text', '保守策略：判不出正文就不放行，归因保持不变')
    } finally { await b.close() }
  })

  it('新来源也走完整判定链：工作区内命令 ⇒ 工作区档照常放行（不是「拿到正文就一律转人工」）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'acp-4', cwd: WS })
      const r = await approve(b, s, {
        callId: 'a4', toolName: 'execute', commandLine: `cat ${WS}/a.txt`,
      })
      assert.equal(r.res, 'allowed-once', '门序未变：危险门在前、工作区档在后，正文可判即可判')
    } finally { await b.close() }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v1.12.25（追加 A）：pending 上下文要带「`PATH_RE` 提取不到的路径候选」
//
// 面板不仅要显示命令原文，还要把**提取不到的路径片段**摊开，并允许用户手动改成
// 要授权的目录（`../../package.json` → `…/develop`）。数据来自
// `unextractedPathCandidates`：`raw` 原文、`resolved` 按生效目录归一化、
// `insideWorkspace` 与放行判定**同源**（同一个 `workspaceCovers`）。
// ────────────────────────────────────────────────────────────────────────────
describe('v1.12.25 追加 A：pending 上下文带 unextracted（raw/resolved/insideWorkspace）', () => {
  const WS = '/tmp/dsh-unextracted-ws'

  it('`cat package.json ../../package.json` ⇒ 越界操作数落点在工作区外且 insideWorkspace=false', async () => {
    const b = await boot()
    try {
      const cmd = 'cat package.json ../../package.json'
      const s = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('u1', cmd) })
      await approve(b, s, { callId: 'u1', toolName: 'bash' })
      const { status, json } = await b.req('GET', '/agent-api/host-approval-context?callId=u1&sessionId=child-1')
      assert.equal(status, 200)
      assert.ok(Array.isArray(json.unextracted), 'unextracted 必须是数组（面板据此渲染合并组）')
      const hit = json.unextracted.find((c) => c.raw === '../../package.json')
      assert.ok(hit, `候选里没有 ../../package.json（实际 ${JSON.stringify(json.unextracted)}）`)
      assert.equal(hit.resolved, path.resolve(WS, '../../package.json'), '归一化落点不对（按生效目录 resolve）')
      assert.equal(hit.insideWorkspace, false, '越界操作数必须标成工作区外（与 workspaceCovers 同源）')
      assert.equal(hit.kind, 'relative-traversal')
      // 对照：工作区内的相对操作数也在候选里，但 insideWorkspace=true
      const inside = json.unextracted.find((c) => c.raw === 'package.json')
      assert.equal(inside && inside.insideWorkspace, true, '工作区内的候选要标成工作区内')
    } finally { await b.close() }
  })

  it('已能被 PATH_RE 命中的绝对路径不重复列；变量类 resolved=null', async () => {
    const b = await boot()
    try {
      const cmd = 'cat /etc/hosts ${HOME}/.ssh/id_rsa'
      const s = mkSession({ id: 'child-2', parentSession: 'R2', cwd: WS, toolCalls: bashCall('u2', cmd) })
      await approve(b, s, { callId: 'u2', toolName: 'bash' })
      const { json } = await b.req('GET', '/agent-api/host-approval-context?callId=u2&sessionId=child-2')
      assert.equal(json.unextracted.some((c) => c.raw === '/etc/hosts'), false,
        '/etc/hosts 已进 paths（PATH_RE 命中），不得重复列')
      const v = json.unextracted.find((c) => c.kind === 'variable')
      assert.ok(v, '变量类候选必须列出来（用户才知道它无法自动解析）')
      assert.equal(v.raw, '${HOME}/.ssh/id_rsa')
      assert.equal(v.resolved, null, '变量无法静态求值 ⇒ resolved 必须是 null')
      assert.equal(v.insideWorkspace, false)
    } finally { await b.close() }
  })

  it('候选只做展示：不进 paths、不改变「该不该弹」的结论', async () => {
    const b = await boot()
    try {
      const cmd = 'cat package.json ../../package.json'
      const s = mkSession({ id: 'child-3', parentSession: 'R3', cwd: WS, toolCalls: bashCall('u3', cmd) })
      const r = await approve(b, s, { callId: 'u3', toolName: 'bash' })
      assert.equal(r.nextCalled, true, '仍必须交人工（候选不参与判定）')
      const { json } = await b.req('GET', '/agent-api/host-approval-context?callId=u3&sessionId=child-3')
      assert.ok(Array.isArray(json.paths), 'paths 仍是提取层的结果')
      for (const c of json.unextracted) {
        assert.equal(json.paths.includes(c.raw), false, `候选 ${c.raw} 不得混进 paths`)
      }
    } finally { await b.close() }
  })
})

// ────────────────────────────────────────────────────────────────────────────
// v1.12.25（追加 B·宿主侧）：**手动登记的目录要能覆盖相对路径目标**
//
// 用户场景（同一件事在宿主通道上）：面板里把 `../../package.json` 改成目录
// `…/develop` 并「记住会话内允许」；之后同样的命令应当命中该规则、不再弹。
// 前提是越界操作数**能进 `paths`**（`commandRelativePaths`），否则 `decide` 连
// `paths.length > 0` 都不成立，规则永远匹配不到。
// ────────────────────────────────────────────────────────────────────────────
describe('v1.12.25 追加 B（宿主侧）：登记的目录覆盖相对越界操作数', () => {
  const NEST = mkdtempSync(path.join(os.tmpdir(), 'dsh-manual-'))
  const WS = path.join(NEST, 'mid', 'proj')
  mkdirSync(WS, { recursive: true })
  writeFileSync(path.join(NEST, 'package.json'), '{}\n')
  writeFileSync(path.join(WS, 'package.json'), '{}\n')
  const teardown = () => rmSync(NEST, { recursive: true, force: true })
  const CMD = 'cat package.json ../../package.json'

  it('登记上级目录 ⇒ allowed-once（不再弹）', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-1', parentSession: 'R', cwd: WS, toolCalls: bashCall('m1', CMD) })
      assert.equal((await approve(b, s1, { callId: 'm1', toolName: 'bash' })).nextCalled, true, '前置：首次必须问')
      const post = await postRule(b, { scope: 'session', sessionId: 'child-1', callId: 'm1', toolName: 'bash', paths: [NEST] })
      assert.equal(post.status, 200)
      assert.equal(post.json.written, true, '用户的目录声明必须写下去（否则这条用例测不到判定侧）')

      const s2 = mkSession({ id: 'child-2', parentSession: 'R', cwd: WS, toolCalls: bashCall('m2', CMD) })
      const r = await approve(b, s2, { callId: 'm2', toolName: 'bash' })
      assert.equal(r.nextCalled, false, '登记的目录没有覆盖相对越界目标（越界操作数没进 paths？）')
      assert.equal(r.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('对照：没登记 ⇒ 仍然弹；只登记工作区内目录 ⇒ 仍然弹（半覆盖不放行）', async () => {
    const b = await boot()
    try {
      const s1 = mkSession({ id: 'child-3', parentSession: 'R3', cwd: WS, toolCalls: bashCall('m3', CMD) })
      assert.equal((await approve(b, s1, { callId: 'm3', toolName: 'bash' })).nextCalled, true)
      await postRule(b, { scope: 'session', sessionId: 'child-3', callId: 'm3', toolName: 'bash', paths: [WS] })
      const s2 = mkSession({ id: 'child-4', parentSession: 'R3', cwd: WS, toolCalls: bashCall('m4', CMD) })
      assert.equal((await approve(b, s2, { callId: 'm4', toolName: 'bash' })).nextCalled, true,
        '只登记工作区内目录不得放行越界操作数')
    } finally { await b.close() }
  })

  it('相对 token 只进判定集，不进弹框预填（结构化路径）', async () => {
    const b = await boot()
    try {
      const s = mkSession({ id: 'child-5', parentSession: 'R5', cwd: WS, toolCalls: bashCall('m5', CMD) })
      await approve(b, s, { callId: 'm5', toolName: 'bash' })
      const { json } = await b.req('GET', '/agent-api/host-approval-context?callId=m5&sessionId=child-5')
      assert.ok(json.paths.includes(path.join(NEST, 'package.json')), '判定集里必须有越界落点')
      assert.equal(json.structuredPaths.includes(path.join(NEST, 'package.json')), false,
        '越界落点不得进 structuredPaths（那是默认勾选的预填）')
    } finally { await b.close() }
  })

  after(teardown)
})

// ─────────────────────────────────────────────────────────────────
describe('v1.12.30 落盘规则 tools 支持尾部 `*` 前缀匹配', () => {
  // 动机（实测）：宿主把执行类工具名报成 `execute (cat)` / `execute (ls)`（带参数后缀），
  // 规则里写裸 `main:execute` 命中不了任何一个（精确比较），用户只能逐个工具名授权。
  // 本轮只给**显式尾部通配**开口：`main:execute*` ⇒ 前缀 `main:execute`；
  // `*` 只认末尾这一处，中间/开头带 `*` 一律丢弃（脏数据不许放宽成「匹配所有」）。
  const allowlistFile = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')

  /** 直接铺一条落盘规则（等价于 product-subagents 侧写入的条目形状） */
  const seedToolRule = (home, tools, { cwd = '/home/test', product = 'main', paths = [] } = {}) => {
    mkdirSync(path.dirname(allowlistFile(home)), { recursive: true })
    const rule = { cwd, paths, tools, grantedAt: new Date().toISOString(), note: 'v1.12.30 fixture' }
    if (product) rule.product = product
    writeFileSync(allowlistFile(home), JSON.stringify({ version: 3, rules: [rule] }, null, 2), 'utf8')
  }

  // 工具名与调用记录自洽：`execute` 在 EXECUTE_TOOL_SLUGS 里，参数带 command 正文。
  // 路径**必须在工作区之外**（`/home/test` 之外）：工作区默认档排在工具档之前，
  // 路径在区内时任何用例都会被那一档放行，测的就不是落盘规则了。
  const execCall = (callId, command = 'cat /tmp/dad-prefix/a.txt') => [{ callId, name: 'execute', arguments: { command } }]

  it('语法：`main:execute*` ⇒ 前缀键；`main:*` ⇒ `main:`；中间/开头 * 与非末尾 * 一律丢弃', async () => {
    const ha = await import('../lib/host-approval.js')
    assert.equal(typeof ha.compileRuleToolMatchers, 'function', '缺少 compileRuleToolMatchers')
    assert.deepEqual(ha.compileRuleToolMatchers(['main:execute*'], null), { exact: [], prefixes: ['main:execute'] })
    assert.deepEqual(ha.compileRuleToolMatchers(['main:*'], null), { exact: [], prefixes: ['main:'] })
    assert.deepEqual(ha.compileRuleToolMatchers(['execute*'], 'main'), { exact: [], prefixes: ['main:execute'] },
      '裸名 + 规则 product 的前缀项仍要补产品前缀')
    // 脏数据：* 不在末尾 / 剥掉尾部 * 后仍含 * / 裸 *（无产品维度）⇒ 丢弃，且不得退化成「匹配所有」
    assert.deepEqual(ha.compileRuleToolMatchers(['*exec', 'ma*in:x', 'main:a*b', 'a*b*', '*'], 'main'), { exact: [], prefixes: [] })
    // 向后兼容：精确写法的返回结构一字不变；前缀项不进 exact
    assert.deepEqual(ha.compileRuleTools(['main:Bash'], null), ['main:bash'])
    assert.deepEqual(ha.compileRuleTools(['Bash'], null), [], '裸名 + 无 product ⇒ 丢弃')
    assert.deepEqual(ha.compileRuleTools([':x', 'x:', 'a:b:c', '', 42, 'main:execute*'], 'main'), [],
      'compileRuleTools 只给精确键（前缀项不在其中，也不该被当成精确键）')
  })

  it('`main:execute*` 命中 `execute (cat)` / `execute (ls)`（端点级：真 decide 链路）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute*'])
      for (const [sid, tool, cmd] of [['c1', 'execute (cat)', 'cat /tmp/dad-prefix/a.txt'], ['c2', 'execute (ls)', 'ls /tmp/dad-prefix']]) {
        const s = mkSession({ id: sid, parentSession: 'R', toolCalls: execCall(sid, cmd) })
        const out = await approve(b, s, { callId: sid, toolName: tool })
        assert.equal(out.res, 'allowed-once', `${tool} 没吃到 main:execute* 前缀规则`)
        assert.equal(out.nextCalled, false)
      }
    } finally { await b.close() }
  })

  it('`main:execute*` 不跨产品命中（codebuddy:execute (cat) 不中）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute*'])
      const { HostApprovalRules } = await import('../lib/host-approval.js')
      const rules = new HostApprovalRules()
      assert.equal(rules.projectToolRulesCover('/home/test', 'execute (cat)'), true)
      assert.equal(rules.projectToolRulesCover('/home/test', 'execute (cat)', 'codebuddy'), false,
        '前缀规则跨产品命中了（产品隔离被破）')
      assert.equal(rules.projectToolRulesCover('/home/test', 'write', 'main'), false,
        '前缀规则放行了同产品的**别的**工具名（前缀被当成了通配）')
      // 端点侧：主代理链路的工具键恒为 main ⇒ 仍命中；ACP 侧键为 <provider>:… ⇒ 不可能相等
      const s = mkSession({ id: 'c1', parentSession: 'R', toolCalls: execCall('c1') })
      assert.equal((await approve(b, s, { callId: 'c1', toolName: 'execute (cat)' })).res, 'allowed-once')
    } finally { await b.close() }
  })

  it('`main:execute (cat)` 仍只命中 cat（旧精确写法零回归）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute (cat)'])
      const cat = mkSession({ id: 'c1', parentSession: 'R', toolCalls: execCall('c1') })
      assert.equal((await approve(b, cat, { callId: 'c1', toolName: 'execute (cat)' })).res, 'allowed-once')
      const ls = mkSession({ id: 'c2', parentSession: 'R2', toolCalls: execCall('c2', 'ls /tmp/dad-prefix') })
      const out = await approve(b, ls, { callId: 'c2', toolName: 'execute (ls)' })
      assert.equal(out.nextCalled, true, '精确规则把 execute (ls) 也放行了（精确写法被放宽）')
      assert.notEqual(out.res, 'allowed-once')
    } finally { await b.close() }
  })

  it('脏数据规则项不放宽：`*exec` / `ma*in:x` / `main:a*b` 铺进文件也不命中', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['*exec', 'ma*in:x', 'main:a*b'])
      const s = mkSession({ id: 'c1', parentSession: 'R', toolCalls: execCall('c1') })
      const out = await approve(b, s, { callId: 'c1', toolName: 'execute (cat)' })
      assert.equal(out.nextCalled, true, '含中间/开头 * 的脏项被当成了通配')
      assert.notEqual(out.res, 'allowed-once')
      // `main:*` 是唯一的「该产品全部工具」写法，且只覆盖 main
      const { HostApprovalRules } = await import('../lib/host-approval.js')
      seedToolRule(b.home, ['main:*'])
      const rules = new HostApprovalRules()
      assert.equal(rules.projectToolRulesCover('/home/test', 'execute (cat)'), true)
      assert.equal(rules.projectToolRulesCover('/home/test', 'anything at all'), true)
      assert.equal(rules.projectToolRulesCover('/home/test', 'execute (cat)', 'qoder'), false)
    } finally { await b.close() }
  })
})

// ─────────────────────────────────────────────────────────────────
describe('v1.12.35 空 paths = 任意路径：落盘工具档必须放行**无路径请求**（pwd）', () => {
  // 动机（实测）：宿主工具 execute 跑 `pwd`（无路径实参）时，旧链路在
  // 「paths 为空 ⇒ markAsk(no-paths) ⇒ 早退」处直接转交互，永远读不到用户在
  // 共用落盘 allowlist 里铺的 `paths: []` + `tools: ["main:execute (pwd)"]` 规则。
  // 用户裁定语义：**paths 为空数组 = 不限定路径** —— 该规则 tools 列出的工具，
  // 对该 cwd 下任意请求（含无路径请求）都应自动放行。
  const allowlistFile = (home) => path.join(home, 'data', 'dsh-plugin-product-subagents', 'allowlist.json')

  const seedToolRule = (home, tools, { cwd = '/home/test', product = 'main', paths = [] } = {}) => {
    mkdirSync(path.dirname(allowlistFile(home)), { recursive: true })
    const rule = { cwd, paths, tools, grantedAt: new Date().toISOString(), note: 'v1.12.35 fixture' }
    if (product) rule.product = product
    writeFileSync(allowlistFile(home), JSON.stringify({ version: 3, rules: [rule] }, null, 2), 'utf8')
  }

  /** 无路径执行夹具：`pwd` 解析不出任何路径（paths=[]），命令文本真实自洽 */
  const pwdCall = (callId) => [{ callId, name: 'execute', arguments: { command: 'pwd' } }]
  /** 有路径执行夹具：路径在工作区之外，避免工作区默认档抢先放行 */
  const catCall = (callId) => [{ callId, name: 'execute', arguments: { command: 'cat /tmp/dad-prefix/a.txt' } }]

  it('空 paths 规则命中无路径请求：`main:execute (pwd)` + pwd ⇒ allowed-once（不再弹「未能解析出任何路径」）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute (pwd)'])
      const s = mkSession({ id: 'c1', parentSession: 'R', toolCalls: pwdCall('c1') })
      const out = await approve(b, s, { callId: 'c1', toolName: 'execute (pwd)' })
      assert.equal(out.res, 'allowed-once', '无路径请求没吃到 paths:[] 的落盘工具规则')
      assert.equal(out.nextCalled, false)
      // 决策日志：auto-grant 且 scope=project-tool（与 decide() 命中时的日志口径一致）
      const rows = grantRows(b.home, 'auto-grant').filter((r) => r.scope === 'project-tool')
      assert.equal(rows.length, 1, '落盘工具档放行应恰好记一条 project-tool 的 auto-grant')
    } finally { await b.close() }
  })

  it('前缀键同样覆盖无路径请求：`main:execute*` + pwd ⇒ allowed-once', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute*'])
      const s = mkSession({ id: 'c1', parentSession: 'R', toolCalls: pwdCall('c1') })
      const out = await approve(b, s, { callId: 'c1', toolName: 'execute (pwd)' })
      assert.equal(out.res, 'allowed-once', '前缀键规则对无路径请求失效')
      assert.equal(out.nextCalled, false)
    } finally { await b.close() }
  })

  it('空 paths 未命中仍 ask：规则只授权 `execute (ls)`，pwd 请求必须转交互（新分支不得放宽成通配）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute (ls)'])
      const s = mkSession({ id: 'c1', parentSession: 'R', toolCalls: pwdCall('c1') })
      const out = await approve(b, s, { callId: 'c1', toolName: 'execute (pwd)' })
      assert.equal(out.nextCalled, true, '工具键不匹配的规则把 pwd 也放行了（匹配被放宽成通配）')
      assert.equal(out.res, 'NEXT')
      assert.equal(grantRows(b.home, 'auto-grant').filter((r) => r.scope === 'project-tool').length, 0,
        '未命中时不应记录 project-tool 的 auto-grant')
    } finally { await b.close() }
  })

  it('cwd 不匹配不放行：规则铺在 /home/test，会话 cwd 为 /home/other ⇒ 转交互', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute (pwd)'])
      const s = mkSession({ id: 'c1', parentSession: 'R', cwd: '/home/other', toolCalls: pwdCall('c1') })
      const out = await approve(b, s, { callId: 'c1', toolName: 'execute (pwd)' })
      assert.equal(out.nextCalled, true, '别的 cwd 下的会话也吃到了本 cwd 的规则（cwd 隔离被破）')
      assert.equal(out.res, 'NEXT')
    } finally { await b.close() }
  })

  it('有路径请求不回归：`main:execute (pwd)` 规则不覆盖 `execute (cat)`（新分支只看键，decide() 路径零改动）', async () => {
    const b = await boot()
    try {
      seedToolRule(b.home, ['main:execute (pwd)'])
      // 有路径请求 + 工具键不匹配 ⇒ 仍走原 decide() 链路转交互
      const cat = mkSession({ id: 'c1', parentSession: 'R', toolCalls: catCall('c1') })
      const miss = await approve(b, cat, { callId: 'c1', toolName: 'execute (cat)' })
      assert.equal(miss.nextCalled, true, 'pwd 规则把有路径的 cat 请求也放行了')
      assert.equal(miss.res, 'NEXT')
      // 有路径请求 + 键匹配 ⇒ 走 decide() 的落盘工具档（既有行为，v1.12.30 已守卫，此处为交叉确认）
      seedToolRule(b.home, ['main:execute (cat)'])
      const hit = await approve(b, cat, { callId: 'c1', toolName: 'execute (cat)' })
      assert.equal(hit.res, 'allowed-once', 'decide() 路径上的落盘工具档判定被本轮改动破坏')
      assert.equal(hit.nextCalled, false)
    } finally { await b.close() }
  })
})
