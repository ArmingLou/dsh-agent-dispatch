/**
 * v1.12.36（方案3）：插件侧「同任务至多一条线程」安全兜底。
 *
 * 现场事故：某 senior-dev 线程失败（ACP_NO_VISIBLE_RESPONSE）后父级立即用
 * agent_dispatch(childId=旧线程) 续聊，同时 onChildEnd 兜底换档又建了替补
 * ⇒ 同一任务两条资深开发并行写同一文件域。
 *
 * 契约（本文件逐条钉死）：
 *   1. `agent_children` 行新增 failoverPending / replacementChildId；
 *   2. pending failover 的旧线程禁止 followup / dispatch(childId=旧)；
 *   3. 同 idempotencyKey 在旧线程失败后重派 ⇒ 返回/等待既有替补，不新建第三条线程
 *      （覆盖：待父级决定 / 换档进行中 / 替补已完成 / 无替补时允许显式重派）；
 *   4. 换档/兜底派发后的活兄弟复核会回收刚创建的替补；
 *   5. close 后不复活，索引随 close 清理。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ID, TASK, makeCase, settleFail, settleOk } from './helpers/failover-host.js'
import { dedupKey, sessionScopedKey } from '../lib/dispatch.js'

const FAIL_SCRIPT = {
  deveco: settleFail('EMPTY_RESPONSE', 'deveco 返回空正文（无任何文本输出）'),
  opencode: settleOk('替补档产出的完整答案'),
  'deepseek-official': settleOk('不该被用到'),
}

const rowsOf = async (h) => (await h.dispatcher.listChildren(h.parentAgent)).children
const rowOf = async (h, childId) => (await rowsOf(h)).find((r) => r.childId === childId)

describe('v1.12.36 agent_children 换档态字段', () => {
  it('pending failover：行含 failoverPending=true、replacementChildId=null', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-A' })
    await h.until(() => h.wakes.length > 0)

    const row = await rowOf(h, 'child-1')
    assert.ok(row, '旧线程必须出现在 agent_children 中')
    assert.equal(row.failoverPending, true, '等待换档决定的旧线程必须标 failoverPending')
    assert.equal(row.replacementChildId, null, '尚未派替补时 replacementChildId 必须为 null')
    h.dispatcher.dispose()
  })

  it('换档完成后：旧线程行带 replacementChildId=替补 childId', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-B' })
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.drain()

    const row = await rowOf(h, 'child-1')
    assert.ok(row, '已完成的换档仍需能看到旧线程')
    assert.equal(row.failoverPending, false)
    assert.equal(row.replacementChildId, 'child-2', '必须指向真正的替补')
  })
})

describe('v1.12.36 pending failover 旧线程禁止续聊', () => {
  it('followup(旧线程) 被拒，错误里给出替补或 agent_failover 指引', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-C' })
    await h.until(() => h.wakes.length > 0)

    await assert.rejects(
      () => h.dispatcher.followup(h.parentAgent, 'child-1', '继续写文件 domain-a'),
      (err) => {
        assert.match(err.message, /等待换档决定/)
        assert.match(err.message, /agent_failover/)
        return true
      },
      'pending failover 的旧线程绝不能被 followup 驱动',
    )
    assert.equal(h.deliveries.length, 0, '被拒时不得向旧线程投递任何消息')
    h.dispatcher.dispose()
  })

  it('dispatch(childId=旧线程) 同样被拒（经 followup 通道）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-D' })
    await h.until(() => h.wakes.length > 0)

    await assert.rejects(
      () => h.dispatcher.dispatch(h.parentAgent, AGENT_ID, '继续写文件 domain-a', { childId: 'child-1' }),
      /等待换档决定/,
    )
    assert.equal(h.dispatches.length, 1, '被拒后不得新建线程')
    h.dispatcher.dispose()
  })
})

describe('v1.12.36 同幂等键在旧线程失败后重派', () => {
  it('换档仍在等父级决定 ⇒ 返回待决提示，不新建线程', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    const first = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-E' })
    await h.until(() => h.wakes.length > 0)

    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-E' })
    assert.equal(again.deduped, true, '必须去重，不得落回新建')
    assert.equal(again.childId, first.childId, '待决时返回旧线程 id，提示父级走 agent_failover')
    assert.match(again.output, /换档待决/)
    assert.match(again.output, /agent_failover/)
    assert.equal(h.dispatches.length, 1, '绝不新建第三个线程')
    h.dispatcher.dispose()
  })

  it('换档进行中 ⇒ await 同一 claim，返回替补 childId，不新建第三条线程', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify',
      notifyWaitMs: 100000,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-F' })
    await h.until(() => h.wakes.length > 0)

    const handoffP = h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.until(() => gateStarted)
    const secondP = h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-F' })
    // 让第二次 dispatch 先挂到同一条 promise 上，再放行替补创建
    await new Promise((r) => { setTimeout(r, 10) })
    releaseGate()
    const [handoff, second] = await Promise.all([handoffP, secondP])
    await h.drain()

    assert.equal(handoff.childId, 'child-2')
    assert.equal(second.deduped, true)
    assert.equal(second.childId, 'child-2', '必须返回正在派发的替补 childId')
    assert.equal(h.dispatches.length, 2, `只允许 旧档 + 替补 两条 dispatch，实际 ${JSON.stringify(h.dispatches.map((d) => d.childId))}`)
  })

  it('替补已创建后同 key 重派 ⇒ 返回替补 childId，不新建', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G' })
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.drain()

    // 替补（opencode）成功完成 ⇒ 任务确实完成，同 key 重派必须命中去重而不是再派一条。
    // 注意：不得手工删 activeChildren 来伪造"已死但算完成"（旧用例正是这样把
    // 「替补失败也被吞」的错误语义固化下来的）。
    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G' })
    assert.equal(again.deduped, true)
    assert.equal(again.childId, 'child-2', '已完成的替补必须被返回，而不是再派一条')
    assert.equal(h.dispatches.length, 2)
  })

  // v1.12.36【终审 Blocker 1】回归：整条链失败（首档失败 → 替补也失败）后，
  // failoverByKey 旧实现停在 `done`→child-2，同 key 重派被静默吞掉并返回假成功
  // "替补 child-2 正在处理同一任务"，而 child-2 早已失败结算。
  it('整条链失败后同 key 重派（显式 fresh）⇒ 必须放行并新建（不得返回死替补的假成功）', async () => {
    const BOTH_FAIL = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 空正文'),
      opencode: settleFail('EMPTY_RESPONSE', 'opencode 空正文'),
    }
    const h = makeCase(BOTH_FAIL, { failoverMode: 'auto' })
    h.registry.resolveRoutes = () => [
      { provider: 'deveco', model: 'only-1' },
      { provider: 'opencode', model: 'only-2' },
    ]
    const first = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G2' })
    await h.drain()

    assert.equal(h.dispatches.length, 2, '首档 + 替补都应已派发')
    assert.equal(h.dispatcher.activeChildren.has('child-2'), false, '替补已失败结算')
    assert.equal(h.dispatcher.failoverByKey.size, 0, '替补结算后不得残留指向它的 done 记录')

    // 显式重派用 fresh：本用例只验证"链走完后不再被换档索引吞掉"，
    // 复用池挑中哪条历史线程不在本用例范围（那条路径由既有复用用例覆盖）。
    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G2', reuse: 'fresh' })
    assert.equal(again.deduped, undefined, '链已走完时不得伪造去重结果')
    assert.notEqual(again.childId, 'child-2', '不得把已失败的替补当成仍在处理')
    assert.equal(h.dispatches.length, 3, '必须新建第三条线程（父级显式重派）')
    assert.notEqual(first.childId, again.childId)
  })

  // v1.12.36【终审 Minor 2】：生产默认是 reuse:'auto'。整链失败后同 key 重派
  // 不得被换档索引吞掉；实际可能是续聊历史线程（deliveries 增加）或新建（dispatches 增加），
  // 两者都算"确实投递"，但绝不能静默返回假去重。
  it('整条链失败后同 key 重派（默认 auto）⇒ 不被吞且确实投递', async () => {
    const BOTH_FAIL = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 空正文'),
      opencode: settleFail('EMPTY_RESPONSE', 'opencode 空正文'),
    }
    const h = makeCase(BOTH_FAIL, { failoverMode: 'auto' })
    h.registry.resolveRoutes = () => [
      { provider: 'deveco', model: 'only-1' },
      { provider: 'opencode', model: 'only-2' },
    ]
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G2b' })
    await h.drain()
    const dispatchesBefore = h.dispatches.length
    const deliveriesBefore = h.deliveries.length

    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G2b' })
    assert.equal(again.deduped, undefined, '链已走完时不得伪造去重结果')
    assert.notEqual(again.childId, 'child-2', '不得把已失败的替补当成仍在处理')
    // 默认 auto 可能续聊复活历史线程（本用例实测 child-1），也可能新建；两者都是"确实投递"。
    assert.equal(typeof again.childId, 'string')
    assert.ok(
      h.dispatches.length > dispatchesBefore || h.deliveries.length > deliveriesBefore,
      '必须真的新建或续聊投递，不得静默吞掉重派',
    )
  })

  it('陈旧 done 记录（替补已不在 activeChildren 且 key 未完成）⇒ 不吞重派', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'auto' })
    const scoped = sessionScopedKey('main-1', 'task-G3')
    // 白盒注入：历史遗留的 done 记录指向一条早已消失、且任务并未完成的替补
    h.dispatcher.idemIndex.set(scoped, { childId: 'child-dead', state: 'active', parentSessionId: 'main-1' })
    h.dispatcher.failoverByKey.set(scoped, {
      childId: 'child-failed-root', newChildId: 'child-dead', state: 'done', parentSessionId: 'main-1',
    })

    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-G3' })
    assert.equal(again.deduped, undefined, '不得凭陈旧的 done 记录返回假成功')
    assert.notEqual(again.childId, 'child-dead')
  })

  it('无替补可换（末档失败）⇒ 允许父级用同 key 显式重派一次', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    h.registry.resolveRoutes = () => [{ provider: 'deveco', model: 'only-route' }]
    const first = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-H' })
    await h.drain()
    assert.equal(h.dispatcher.hasPendingHandoff(first.childId), false, '末档失败没有可交接的换档')
    assert.equal(h.dispatches.length, 1)

    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-H', reuse: 'fresh' })
    assert.equal(again.deduped, undefined, '无替补时不得伪造去重结果')
    assert.equal(h.dispatches.length, 2, '无替补时必须允许父级显式重派（不静默吞掉）')
  })
})

describe('v1.12.36 派发后活兄弟复核', () => {
  it('新幂等键重派同任务文本 ⇒ 换档替补被回收，不产生并行线程', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'auto',
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        if (gateStarted) return undefined // 只扣住第一份替补，避免父级重派后的链路再次被扣
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-I' })
    await h.until(() => gateStarted)

    // 父级用新幂等键重派同一任务文本（= 事故里的并发重派）
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-I-retry' })
    releaseGate()
    await h.until(() => !h.dispatcher.activeChildren.has('child-2') && h.interrupts.some((i) => i.childId === 'child-2'))
    await h.drain()

    assert.equal(h.dispatcher.activeChildren.has('child-2'), false,
      `被竞态取代的换档替补 child-2 必须被回收，实际活跃：${[...h.dispatcher.activeChildren.keys()]}`)
    assert.ok(h.interrupts.some((i) => i.childId === 'child-2'), '回收替补必须 interrupt 它')
    assert.equal(h.dispatcher.activeChildren.has('child-1'), false, '失败档应已结算')
  })

  it('兜底换档（failoverInTurn=false）同样复核活兄弟并回收替补', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'auto',
      failoverInTurn: false,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-J' })
    await h.until(() => gateStarted)

    // 白盒注入"另一条同任务线程"：模拟父级在兜底 await 窗口内已受理的同文本重派
    const siblingId = 'child-sibling'
    const dk = dedupKey(AGENT_ID, TASK)
    h.dispatcher.activeChildren.set(siblingId, {
      agentId: AGENT_ID, childId: siblingId, task: TASK, taskLabel: '同任务兄弟',
      parentSessionId: 'main-1', provider: 'deveco',
    })
    h.dispatcher.activeTasks.set(dk, new Set([siblingId]))

    releaseGate()
    await h.until(() => !h.dispatcher.activeChildren.has('child-2') && h.interrupts.some((i) => i.childId === 'child-2'))
    await h.drain()

    assert.equal(h.dispatcher.activeChildren.has('child-2'), false,
      '兜底换档后检测到活兄弟 ⇒ 必须回收刚创建的替补')
    assert.ok(h.interrupts.some((i) => i.childId === 'child-2'), '回收必须 interrupt 替补')
    assert.ok(h.dispatcher.activeChildren.has(siblingId), '既有的同任务线程不受影响')
  })
})

// v1.12.36【终审 Blocker 2】回归：activeTasks 的键不含父会话作用域。
// 另一父会话跑同 Agent + 同文本任务时，本会话的替补绝不能被误判成"同任务活跃兄弟"
// 而 interrupt/回收（v1.12.35：跨会话同名任务互不影响）。
describe('v1.12.36 活兄弟复核按父会话隔离', () => {
  const injectOtherSessionSibling = (h, childId = 'other-session-child') => {
    h.dispatcher.activeChildren.set(childId, {
      agentId: AGENT_ID, childId, task: TASK, taskLabel: '另一会话的同名任务',
      parentSessionId: 'other-session-99', provider: 'deveco',
    })
    const dk = dedupKey(AGENT_ID, TASK)
    const set = h.dispatcher.activeTasks.get(dk) ?? new Set()
    set.add(childId)
    h.dispatcher.activeTasks.set(dk, set)
    return childId
  }

  it('#runHandoff：另一会话的同任务线程不得导致本会话替补被回收', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify',
      notifyWaitMs: 100000,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-M' })
    await h.until(() => h.wakes.length > 0)

    const handoffP = h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.until(() => gateStarted)
    const other = injectOtherSessionSibling(h)
    releaseGate()
    const handoff = await handoffP
    await h.drain()

    assert.equal(handoff.childId, 'child-2', '另一会话的活跃同任务线程不得取消本会话换档')
    assert.equal(h.interrupts.some((i) => i.childId === 'child-2'), false, '替补不得被误 interrupt')
    assert.equal(h.dispatcher.activeChildren.has(other), true, '另一会话的线程必须毫发无损')
    assert.equal(h.dispatches.length, 2)
  })

  it('#retryOnChildFailure：兜底换档同样只认本会话的活跃兄弟', async () => {
    let releaseGate = null
    let gateStarted = false
    let releaseTurn = null
    const holdTurn = new Promise((resolve) => { releaseTurn = resolve })
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 空正文'),
      opencode: { kind: 'ok', text: '替补在线', hold: holdTurn },
    }
    const h = makeCase(script, {
      failoverMode: 'auto',
      failoverInTurn: false,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-N' })
    await h.until(() => gateStarted)
    const other = injectOtherSessionSibling(h, 'other-session-child-2')
    releaseGate()
    await h.until(() => h.dispatcher.activeChildren.has('child-2'))

    assert.equal(h.dispatcher.activeChildren.has('child-2'), true,
      `本会话替补被另一会话的同名任务误杀（活跃：${[...h.dispatcher.activeChildren.keys()]}）`)
    assert.equal(h.interrupts.some((i) => i.childId === 'child-2'), false)
    assert.equal(h.dispatcher.activeChildren.has(other), true, '另一会话的线程必须毫发无损')

    releaseTurn()
    await h.drain()
  })
})

// v1.12.36【终审 Medium 1 · TOCTOU】回归：dispatch 在 await #resolveIdemFailover 前后
// 必须重读 idemIndex。await 期间 agent_close 把 key 改成 superseded 后，旧快照会把
// 任务报成"已有活跃子代理"（假成功）。
describe('v1.12.36 同 key 重派 await 期间 close（TOCTOU）', () => {
  it('await 期间 close ⇒ 重读索引并按作废拒绝，而不是返回假成功', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify',
      notifyWaitMs: 100000,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-O' })
    await h.until(() => h.wakes.length > 0)

    const handoffP = h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.until(() => gateStarted)
    // 第二次同 key 重派：挂在换档 claim 的 promise 上（await 窗口打开）
    const secondP = h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-O' })
    await new Promise((r) => { setTimeout(r, 10) })
    // await 期间父级 close 旧线程 ⇒ idemIndex 变 superseded
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    releaseGate()
    await handoffP.catch(() => {})
    await assert.rejects(
      () => secondP,
      /已被作废|已被父代理关闭/,
      '陈旧 active 快照掩盖了 superseded（TOCTOU）',
    )
    await h.drain()
  })
})

describe('v1.12.36 close 清理换档索引', () => {
  it('close pending 旧线程 ⇒ 索引清空，同 key 重派仍按作废拒绝', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-K' })
    await h.until(() => h.wakes.length > 0)

    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    assert.equal(h.dispatcher.failoverByKey.size, 0, 'close 后换档索引必须清空')

    await assert.rejects(
      () => h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-K' }),
      /已被作废/,
      'close 过的 key 不得因索引清理而复活',
    )
    h.dispatcher.dispose()
  })
})


// v1.12.36【终审 Major 1】start 窗口回归：替补仍挂在 startContinuable 内时，
// 失败档的 followup / 定向续聊必须被 in-flight 意图挡住（单边 post-check 覆盖不到）。
describe('v1.12.36 换档 start 窗口内的手动续聊互斥', () => {
  it('failoverInTurn:false 兜底派替补期间 followup(旧线程) 被拒，不产生第三条线程', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'auto',
      failoverInTurn: false,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-P1' })
    await h.until(() => gateStarted)
    assert.ok(h.dispatcher.replacementsInFlight.has('child-1'), '开始派替补前必须登记 in-flight 意图')

    await assert.rejects(
      () => h.dispatcher.followup(h.parentAgent, 'child-1', '继续写文件 domain-p'),
      /正在被换档接管/,
      '替补还在 start 窗口内时，旧线程绝不能被 followup 驱动',
    )
    assert.equal(h.deliveries.length, 0, '被拒时不得向旧线程投递消息')

    releaseGate()
    await h.until(() => h.dispatches.length === 2)
    await h.drain()
    assert.equal(h.dispatches.length, 2, '只允许失败档 + 替补两条线程')
    assert.equal(h.dispatcher.activeChildren.has('child-1'), false, '失败档已结算')
  })

  it('auto 模式（无幂等键）：替补已登记后手动重派同任务 ⇒ 去重并返回替补，不产生并行线程', async () => {
    let releaseHold = null
    const hold = new Promise((resolve) => { releaseHold = resolve })
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 空正文'),
      opencode: { kind: 'ok', text: '替补在线', hold },
    }
    const h = makeCase(script, { failoverMode: 'auto' })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK)
    await h.until(() => h.dispatcher.activeChildren.has('child-2'))

    const again = await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK)
    assert.equal(again.deduped, true, '同任务文本已有自动替补时必须去重，不得再建一条')
    assert.equal(again.childId, 'child-2', '必须返回已在运行的替补')
    assert.equal(h.dispatches.length, 2, `只允许 失败档 + 替补，实际 ${JSON.stringify(h.dispatches.map((d) => d.childId))}`)

    releaseHold()
    await h.drain()
  })
})

// v1.12.36【终审 Minor 1】以下四条分别钉死一处安全清理：
// 去掉对应实现，断言即转红，防止 943 全绿掩盖回归。
describe('v1.12.36 换档安全清理的可转红回归', () => {
  it('raced 分支：start 期间任务被关闭 ⇒ 回收替补并清掉 pending 换档索引', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify',
      notifyWaitMs: 100000,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-Q1' })
    await h.until(() => h.wakes.length > 0)

    const handoffP = h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.until(() => gateStarted)
    // 模拟 close 落在 start 窗口：只置物理关闭标记（不经过 #settleHandoff 的索引清理），
    // 这样 pending 索引是否被 raced 分支清掉可被单独观测。
    h.dispatcher.activeChildren.get('child-1').closedByParent = true
    // 屏蔽失败档的 onChildEnd：它也会 #settleHandoff→#forgetFailoverKey，掩盖 raced 分支
    // 自身的清理。屏蔽后，索引归零只能由 raced 分支负责（去掉那行即转红）。
    const origOnChildEnd = h.dispatcher.onChildEnd.bind(h.dispatcher)
    h.dispatcher.onChildEnd = (cid, ...rest) => {
      if (cid === 'child-1') return
      return origOnChildEnd(cid, ...rest)
    }
    releaseGate()
    await assert.rejects(() => handoffP, /换档已取消/)
    assert.equal(h.dispatcher.failoverByKey.size, 0, 'raced 分支必须清掉 pending 换档索引')
    h.dispatcher.onChildEnd = origOnChildEnd
    await h.drain()
    assert.equal(h.dispatcher.activeChildren.has('child-2'), false, '替补必须被回收')
    assert.ok(h.interrupts.some((i) => i.childId === 'child-2'), '回收替补必须 interrupt')
  })

  it('失败分支：换档未启动（无可用档位）⇒ 清掉 pending 换档索引', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-Q2' })
    await h.until(() => h.wakes.length > 0)
    assert.ok(h.dispatcher.failoverByKey.size > 0, '换档待决时应有 pending 索引')

    // 推进时间：下一档消失（模拟冷却/路由变更），#runHandoff 在派发前失败
    h.registry.resolveRoutes = () => [{ provider: 'deveco', model: 'only-route' }]
    // 屏蔽失败档的 onChildEnd（它同样会清索引），使失败分支的清理成为唯一原因。
    const origOnChildEnd = h.dispatcher.onChildEnd.bind(h.dispatcher)
    h.dispatcher.onChildEnd = (cid, ...rest) => {
      if (cid === 'child-1') return
      return origOnChildEnd(cid, ...rest)
    }
    await assert.rejects(
      () => h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent }),
      /没有可用档位/,
    )
    assert.equal(h.dispatcher.failoverByKey.size, 0, '换档未启动时不得残留 pending 索引')
    h.dispatcher.onChildEnd = origOnChildEnd
    await h.drain()
  })

  it('兜底换档成功：failoverByKey 必须写成 done + newChildId（同 key 重派据此返回替补）', async () => {
    let releaseHold = null
    const hold = new Promise((resolve) => { releaseHold = resolve })
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 空正文'),
      opencode: { kind: 'ok', text: '替补在线', hold },
    }
    const h = makeCase(script, { failoverMode: 'auto', failoverInTurn: false })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-Q3' })
    await h.until(() => h.dispatcher.activeChildren.has('child-2'))

    const fo = h.dispatcher.failoverByKey.get(sessionScopedKey('main-1', 'task-Q3'))
    assert.ok(fo, '兜底换档成功后必须留下换档索引')
    assert.equal(fo.state, 'done', '成功派出的替补必须转 done')
    assert.equal(fo.newChildId, 'child-2', 'done 记录必须指向替补')

    releaseHold()
    await h.drain()
  })

  it('#canFailover：另一父会话的同任务兄弟不得阻止本会话自动换档', async () => {
    let releaseGate = null
    let gateStarted = false
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'auto',
      failoverInTurn: false,
      startGate: (_id, provider) => {
        if (provider !== 'opencode') return undefined
        gateStarted = true
        return new Promise((resolve) => { releaseGate = resolve })
      },
    })
    // 在 child-1 失败【之前】注入另一会话的活跃同任务兄弟：
    // 若 #canFailover 不按 parentSessionId 过滤，本会话会被误判"已有兄弟"而跳过换档。
    const other = 'other-session-before-fail'
    h.dispatcher.activeChildren.set(other, {
      agentId: AGENT_ID, childId: other, task: TASK, taskLabel: '另一会话的同名任务',
      parentSessionId: 'other-session-99', provider: 'deveco',
    })
    const dk = dedupKey(AGENT_ID, TASK)
    h.dispatcher.activeTasks.set(dk, new Set([other]))

    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'task-Q4' })
    await h.until(() => gateStarted)
    assert.equal(gateStarted, true, '本会话必须换档（另一会话的兄弟不得阻止 #canFailover）')
    releaseGate()
    await h.until(() => h.dispatches.length === 2)
    assert.equal(h.dispatches.length, 2, '本会话应派出替补')
    assert.equal(h.dispatcher.activeChildren.has(other), true, '另一会话的线程必须毫发无损')
    await h.drain()
  })
})
