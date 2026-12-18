/**
 * v1.12.35 回归：`agent_close` 之后，处于 notify 等待期的 pending 换档不得复活同一任务。
 *
 * 现场缺陷（本仓库真实发生）：
 *   主代理收到 `child failed before it finished` → `agent_close(旧 childId)` → `agent_children`
 *   确认无 running 替补 → 手动 `agent_dispatch` 新线程。约 90s 后又冒出第二个同任务线程：
 *   `handleSubmitFailoverNotify` 的 `notifyWaitMs` 定时器（默认 90000ms）照常调
 *   `handoff()` → `#runHandoff()`，把已被 close 作废的任务复活成替补。
 *
 * 根因三处：
 *   1. `closeChild()` 只 `#markKeySuperseded()`，不清理 `this.handoffs` 里的 pending 记录，
 *      也就不会 clearTimeout / 兑现 rendezvous；旧档还会永远挂在阻塞的 `product_submit` 上。
 *   2. `#runHandoff()` / `handoff()` 入口只在失败当下查过一次 `#canFailover`，时间推进后
 *      状态变化（close/完成）无人复核。
 *   3. 换档 dispatch 传 `failoverFrom` 时跳过 `idemKey` 的 superseded 短路，作废 key 仍能复活。
 *
 * 假宿主语义见 test/helpers/failover-host.js 顶部注释。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_ID, TASK, makeCase, settleFail, settleOk } from './helpers/failover-host.js'
import { dedupKey, sessionScopedKey } from '../lib/dispatch.js'
import { AGENT_CLOSE_OUTPUT_SCHEMA, AGENT_FAILOVER_OUTPUT_SCHEMA } from '../index.js'

const FAIL_SCRIPT = {
  deveco: settleFail('EMPTY_RESPONSE', 'deveco 返回空正文（无任何文本输出）'),
  opencode: settleOk('替补档产出的完整答案'),
  'deepseek-official': settleOk('不该被用到'),
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

describe('v1.12.35：close 后 pending 换档不得复活任务', () => {
  it('① notify-then-auto 等待期内 close → 超过 notifyWaitMs 也不派替补，rendezvous 已结算', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify-then-auto', notifyWaitMs: 50, failoverWaitMs: 900000 })
    // 捕获 handleSubmitFailoverNotify 的返回值，验证 promise 被兑现而不是悬挂
    let outcome = null
    const orig = h.dispatcher.handleSubmitFailoverNotify.bind(h.dispatcher)
    h.dispatcher.handleSubmitFailoverNotify = async (req) => {
      const r = await orig(req)
      outcome = r
      return r
    }

    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), true, 'close 前必须存在 pending 换档')

    // 主代理的现场动作：显式关闭旧 child（此后手动另派新线程）
    const closed = await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    assert.deepEqual(closed.closed.map((c) => c.childId), ['child-1'])
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), false, 'close 必须当场清理 pending 换档')

    // 推进时间越过 notifyWaitMs（默认现场是 90s，这里 50ms 量级等价）
    await h.drain()
    await sleep(150)

    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1'],
      `close 后超时定时器必须是 no-op，实际派了 ${JSON.stringify(h.dispatches.map((d) => d.childId))}`)
    assert.equal(h.interrupts.length, 0, 'close 后不得再 interrupt 旧档（换档流程根本没开始）')
    assert.ok(outcome, 'rendezvous 必须已结算（不得悬挂）')
    assert.equal(outcome.handedOff, false, '不得声称已交接')
    assert.equal(outcome.cancelled, true, '必须带 cancelled 标记')
    assert.match(outcome.message, /关闭|取消/, `message 必须自解释，实际：${outcome.message}`)
    h.dispatcher.dispose()
  })

  it('② notify 等待期内 close → 不自动换档、旧档正常收尾（一条通知，不悬挂）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 50 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)

    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    await h.drain()
    await sleep(120)

    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1'], 'close 后不得派替补')
    assert.equal(h.notices.length, 1, '旧档必须只结算一次')
    assert.equal(h.notices[0].stopReason, 'completed', '被取消的换档按失败收尾，不是"被停止"')
    assert.match(h.notices[0].text, /已关闭/, `结算文案必须说明是父级关闭导致的取消，实际：${h.notices[0].text}`)
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), false)
    h.dispatcher.dispose()
  })

  it('③ close 后手动 agent_failover 被拒（且不派替补）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })

    await assert.rejects(
      () => h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent }),
      /已被父代理关闭|已作废/,
      'close 后的手动换档必须被拒，且原因自解释',
    )
    await sleep(50)
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1'])
    h.dispatcher.dispose()
  })

  it('④ 作废 key 的换档 dispatch 被物理闸拦截（failoverFrom 也遵守 supersededKeys）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'job-close-1' })
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })

    await assert.rejects(
      () => h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {
        failoverFrom: 'deveco',
        failoverCount: 1,
        idempotencyKey: 'job-close-1',
      }),
      /已被父代理关闭/,
      '换档替补不得复活已作废的任务（幂等键短路对 failoverFrom 是跳过的，必须有独立闸门）',
    )
    h.dispatcher.dispose()
  })

  it('⑤ 对照：未 close 时超时自动换档仍正常派一个同级替补', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify-then-auto', notifyWaitMs: 40 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.drain()

    assert.deepEqual(h.dispatches.map((d) => [d.childId, d.parentId]), [
      ['child-1', 'main-1'], ['child-2', 'main-1'],
    ], '正常换档流程不得被本次修复误伤')
    assert.deepEqual(h.notices.map((n) => n.stopReason), ['aborted', 'completed'])
    h.dispatcher.dispose()
  })
})

describe('v1.12.35 终审修复：start 竞态 / 工具出参 / 闲置语义 / 代际恢复', () => {
  it('⑥ start 进行中 close → 已创建的替补被回收（interrupt + 移出账本），不再留下第二线程', async () => {
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify-then-auto',
      notifyWaitMs: 30,
      startGate: (id) => {
        if (id !== 'child-2') return null
        entered = true
        return gate // 挂住 startContinuable，模拟宿主受理很慢
      },
    })
    let outcome = null
    const orig = h.dispatcher.handleSubmitFailoverNotify.bind(h.dispatcher)
    h.dispatcher.handleSubmitFailoverNotify = async (req) => {
      const r = await orig(req)
      outcome = r
      return r
    }

    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    assert.equal(entered, true, '超时自动换档必须已经进入 startContinuable（否则竞态没被构造出来）')

    // start 挂起期间 close 旧档
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    release()
    await h.drain()
    await new Promise((r) => { setTimeout(r, 80) })

    assert.ok(h.interrupts.some((i) => i.childId === 'child-2'), `已创建的替补必须被 interrupt：${JSON.stringify(h.interrupts)}`)
    assert.equal(h.dispatcher.activeChildren.has('child-2'), false, '替补必须从活跃账本中移除（否则它仍是同任务第二线程）')
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1', 'child-2'], '不得再派第三个 child')
    assert.ok(outcome && outcome.cancelled === true, `rendezvous 必须结算为 cancelled：${JSON.stringify(outcome)}`)
    // v1.12.35（终审 Minor 11）：被回收的替补绝不能向主代理产出"结果"通知。
    // 宿主仍可能发一条 aborted 通知（插件无法抑制），但它不得包含成功正文。
    const child2Notices = h.notices.filter((n) => n.childId === 'child-2')
    assert.equal(child2Notices.some((n) => n.stopReason === 'completed'), false,
      `被回收替补不得产出 completed 结果：${JSON.stringify(child2Notices)}`)
    assert.equal(child2Notices.some((n) => /替补档产出的完整答案/.test(n.text)), false,
      `被回收替补不得向主代理投递成功正文：${JSON.stringify(child2Notices)}`)
    h.dispatcher.dispose()
  })

  it('⑦ agent_close({agentId}) 只关闲置：运行中且有 pending 换档的 child 不受影响', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    // 手工塞一个闲置池条目（模拟该 Agent 的已完成线程）
    h.dispatcher.childPool.set('idle::child-idle', {
      key: 'idle::child-idle', childId: 'child-idle', agentId: AGENT_ID, parentSessionId: 'main-1',
      provider: 'deveco', acpMode: false, lastUsedAt: Date.now(), releaseTimer: null, lastTasks: [], task: TASK,
    })

    const closed = await h.dispatcher.closeChild(h.parentAgent, { agentId: AGENT_ID })
    assert.deepEqual(closed.closed.map((c) => c.childId), ['child-idle'], 'agentId 模式只关闲置条目')
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), true, '运行中的 pending 换档不得被 agentId 模式取消')
    assert.equal(h.dispatcher.activeChildren.has('child-1'), true, '运行中的 child 不得被关闭')
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1'], '不得误派替补')

    // v1.12.35（终审 Minor 11）：childId 模式仍可精确关闭运行中的线程，并取消其 pending 换档
    const one = await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    assert.deepEqual(one.closed.map((c) => c.childId), ['child-1'], 'childId 模式应能精确关闭运行中线程')
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), false, 'childId 模式关闭必须取消 pending 换档')
    h.dispatcher.dispose()
  })

  it('⑧ agent_failover 出参契约：成功结果严格符合真实 schema（取消路径见 ⑨）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    const result = await h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    // 直接按 index.js 导出的真实 schema 校验（不再手抄字段列表）
    const schema = AGENT_FAILOVER_OUTPUT_SCHEMA
    for (const key of schema.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(result, key), `成功结果缺必填字段 ${key}`)
    }
    assert.equal(typeof result.failoverCount, 'number')
    const allowed = new Set(Object.keys(schema.properties))
    assert.deepEqual(Object.keys(result).filter((k) => !allowed.has(k)), [],
      '成功结果不得带 schema 之外的字段（additionalProperties:false）')
    await h.drain()

    h.dispatcher.dispose()
  })

  it('⑨ 取消路径：close 后调用 handoff 必须 throw（工具层不会拿到非法出参）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    await assert.rejects(
      () => h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent }),
      /已被父代理关闭|换档已取消/,
      '取消必须 throw —— 返回 {handedOff:false,...} 会触发宿主 INVALID_TOOL_OUTPUT',
    )
    h.dispatcher.dispose()
  })

  it('⑩ close 后重派同一任务（无幂等键）→ 恢复换档能力（不会被旧代际标记永久锁死）', async () => {
    // 两档都失败：确保重派后的新 child 也会走到"需要换档"的分支
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 返回空正文（无任何文本输出）'),
      opencode: settleFail('EMPTY_RESPONSE', 'opencode 返回空正文'),
      'deepseek-official': settleOk('不该被用到'),
    }
    const h = makeCase(script, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    await h.drain()
    assert.equal(h.dispatcher.supersededKeys.has(sessionScopedKey('main-1', dedupKey(AGENT_ID, TASK))), true, 'close 当下必须标记作废')

    // 父代理显式重派同一任务（新代际）
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    assert.equal(h.dispatcher.supersededKeys.has(sessionScopedKey('main-1', dedupKey(AGENT_ID, TASK))), false,
      '被接受的手动重派必须清掉旧代际的作废标记（否则新线程永远不能换档）')
    // 新 child 再次失败 → 必须重新拥有 pending 换档（说明 #canFailover 不再被旧标记挡住）
    await h.until(() => h.wakes.length >= 2, { tries: 600, stepMs: 2 })
    assert.equal(h.wakes.length, 2, `重派后的失败必须再次发出换档信号，实际 wakes=${h.wakes.length}`)
    assert.equal(h.dispatcher.hasPendingHandoff('child-2'), true, '重派后的 child 必须拥有换档能力')
    h.dispatcher.dispose()
  })

  it('⑪ close 清理 handoffsDone 备忘；purgeParent 清理本会话的作废/完成 key', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    await h.drain()
    assert.equal(h.dispatcher.handoffsDone.has('child-1'), true, '成功换档应写入备忘')
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    assert.equal(h.dispatcher.handoffsDone.has('child-1'), false, 'close 必须清理该 child 的换档备忘')

    // purgeParent：close 真实产生的作废 key 必须按父会话归属并清理
    const key = dedupKey(AGENT_ID, TASK)
    const scoped = sessionScopedKey('main-1', key)
    assert.equal(h.dispatcher.supersededKeys.has(scoped), true, 'close 必须作废该任务 key')
    assert.equal(h.dispatcher.keyParents.get(scoped), 'main-1', '作废 key 必须记录所属父会话')
    // 另一个会话的 key 不得被误清
    const otherKey = dedupKey(AGENT_ID, '别的会话的任务')
    const otherScoped = sessionScopedKey('other-session', otherKey)
    h.dispatcher.supersededKeys.add(otherScoped)
    h.dispatcher.keyParents.set(otherScoped, 'other-session')
    h.dispatcher.purgeParent('main-1')
    assert.equal(h.dispatcher.supersededKeys.has(scoped), false, 'purgeParent 必须清理本会话的作废 key')
    assert.equal(h.dispatcher.keyParents.has(scoped), false, 'purgeParent 必须清理 keyParents')
    assert.equal(h.dispatcher.supersededKeys.has(otherScoped), true, '不得误清其它会话的 key')
    h.dispatcher.dispose()
  })

  it('⑫ agent_close 出参契约：closed[] 字段必须全部在 schema 中声明（含 handoffCancelled）', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    const closed = await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })

    const itemSchema = AGENT_CLOSE_OUTPUT_SCHEMA.properties.closed.items
    const allowed = new Set(Object.keys(itemSchema.properties))
    for (const c of closed.closed) {
      for (const k of Object.keys(c)) {
        assert.ok(allowed.has(k), `closed[] 含 schema 未声明字段 ${k}：${JSON.stringify(c)}`)
      }
      for (const k of itemSchema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(c, k), `closed[] 缺必填字段 ${k}`)
      }
      if ('handoffCancelled' in c) assert.equal(typeof c.handoffCancelled, 'boolean')
    }
    assert.equal(closed.closed[0].handoffCancelled, true, '取消 pending 换档时必须标记 handoffCancelled')
    h.dispatcher.dispose()
  })

  it('⑬ start 竞态 + 幂等键：被回收替补的 key 必须恢复为 superseded（同 key 重派抛错）', async () => {
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify-then-auto',
      notifyWaitMs: 30,
      startGate: (id) => {
        if (id !== 'child-2') return null
        entered = true
        return gate
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'job-race-1' })
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    release()
    await h.drain()
    await new Promise((r) => { setTimeout(r, 80) })

    assert.equal(h.dispatcher.activeChildren.has('child-2'), false, '替补必须被回收')
    const idx = h.dispatcher.idemIndex.get(sessionScopedKey('main-1', 'job-race-1'))
    assert.equal(idx?.state, 'superseded', `被回收替补的幂等键必须恢复为 superseded，实际 ${JSON.stringify(idx)}`)
    await assert.rejects(
      () => h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'job-race-1' }),
      /已被作废/,
      '同 key 重派必须抛 SUPERSEDED，不得静默接受',
    )
    h.dispatcher.dispose()
  })

  it('⑭ 关闭替补后，对旧失败档的 agent_failover 不得返回旧成功备忘', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    const r = await h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent })
    assert.equal(r.childId, 'child-2')
    await h.drain()
    assert.equal(h.dispatcher.handoffsDone.get('child-1')?.result?.childId, 'child-2', '备忘应指向替补')

    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-2' })
    assert.equal(h.dispatcher.handoffsDone.has('child-1'), false,
      '关闭替补必须清掉以旧失败档为键、指向该替补的备忘')
    await assert.rejects(
      () => h.dispatcher.handoff('child-1', { parentAgent: h.parentAgent }),
      /不在本插件的活跃映射中|已被父代理关闭|换档已取消/,
      '关闭替补后对旧档 agent_failover 必须明确报错，而不是返回旧成功结果',
    )
    h.dispatcher.dispose()
  })
})

describe('v1.12.35 第三轮终审：跨会话隔离 / 回合外自检 / 索引恢复', () => {
  it('⑮ 跨会话同名任务：B 会话重派不得取消 A 会话的 pending 换档', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    const aRecord = h.dispatcher.handoffs.get('child-1')
    assert.ok(aRecord && aRecord.redeemed === false, 'A 会话应持有 pending 换档')

    // B 会话（同 agent、同任务文本）手动派发 —— 必须与 A 完全隔离
    const otherParent = {
      session: { id: 'main-2' }, options: { subagentDepth: 0 }, status: 'idle',
      followup() {}, steer() {}, inject() {},
    }
    await h.dispatcher.dispatch(otherParent, AGENT_ID, TASK, {})
    await new Promise((r) => { setTimeout(r, 40) })

    assert.equal(h.dispatcher.handoffs.get('child-1'), aRecord, 'A 的 handoff 记录不得被移除')
    assert.equal(aRecord.redeemed, false, 'A 的 rendezvous 不得被 B 会话兑现')
    assert.equal(h.dispatcher.activeChildren.has('child-1'), true, 'A 的 child 必须仍活跃')
    h.dispatcher.dispose()
  })

  it('⑯ 回合外兜底换档的 start 竞态：close 后回收替补，并把 byAgent 还回存活兄弟', async () => {
    const never = new Promise(() => {}) // 让 child-1/child-2 的回合永不完结
    const script = {
      deveco: { kind: 'ok', text: 'x', hold: never },
      opencode: { kind: 'ok', text: 'x', hold: never },
      'deepseek-official': { kind: 'ok', text: 'x', hold: never },
    }
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(script, {
      failoverMode: 'notify',
      notifyWaitMs: 100000,
      startGate: (id) => {
        if (id !== 'child-3') return null
        entered = true
        return gate
      },
    })
    // child-1：待失败的 fresh 线程（结算后进 completedFresh，带 task 快照）
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { reuse: 'fresh' })
    // child-2：同 Agent 的存活兄弟（用于验证 byAgent 恢复）
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, '另一个独立任务', { reuse: 'fresh' })

    // 手工触发回合外失败结算 → #retryOnChildFailure 派 child-3（被 startGate 挂住）
    h.dispatcher.markChildSubmitFailed({ childId: 'child-1', product: 'deveco', code: 'EMPTY_RESPONSE', message: '空正文' })
    h.dispatcher.onChildEnd('child-1', 'completed', '失败')
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    assert.equal(entered, true, '回合外兜底必须已进入 startContinuable')

    // start 挂起期间关闭旧档 → 任务作废
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    release()
    // 先等宿主受理（dispatches 记录 child-3），再等插件完成回收（interrupt 已发出）
    await h.until(() => h.dispatches.some((d) => d.childId === 'child-3'), { tries: 3000, stepMs: 2 })
    await h.until(() => h.interrupts.some((i) => i.childId === 'child-3'), { tries: 3000, stepMs: 2 })

    assert.equal(h.dispatcher.activeChildren.has('child-3'), false, '被取消换档的替补必须回收')
    assert.ok(h.interrupts.some((i) => i.childId === 'child-3'), `替补必须被 interrupt：${JSON.stringify(h.interrupts)}`)
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1', 'child-2', 'child-3'], '不得再派生 child-4')
    assert.equal(h.dispatcher.byAgent.get(AGENT_ID), 'child-2', 'byAgent 必须还回存活的兄弟线程')
    h.dispatcher.dispose()
  })

  it('⑰ 被回收替补的幂等键：任务已完成时应恢复为 done（而非 superseded）', async () => {
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify-then-auto',
      notifyWaitMs: 40,
      startGate: (id) => {
        if (id !== 'child-2') return null
        entered = true
        return gate
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'job-done-1' })
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    // start 挂起期间：同任务被标记为已完成（doneKeys），换档必须取消
    h.dispatcher.doneKeys.set(sessionScopedKey('main-1', dedupKey(AGENT_ID, TASK)), 'sibling-child')
    release()
    await h.until(() => h.dispatches.some((d) => d.childId === 'child-2'), { tries: 3000, stepMs: 2 })
    await h.until(() => h.interrupts.some((i) => i.childId === 'child-2'), { tries: 3000, stepMs: 2 })

    assert.equal(h.dispatcher.activeChildren.has('child-2'), false, '替补必须被回收')
    const idx = h.dispatcher.idemIndex.get(sessionScopedKey('main-1', 'job-done-1'))
    assert.equal(idx?.state, 'done', `已完成任务的替补回收后幂等键应为 done，实际 ${JSON.stringify(idx)}`)
    h.dispatcher.dispose()
  })
})

describe('v1.12.35 第四轮终审：关闭代际 / 会话作用域 / 索引恢复', () => {
  const otherParent = () => ({
    session: { id: 'main-2' }, options: { subagentDepth: 0 }, status: 'idle',
    followup() {}, steer() {}, inject() {},
  })

  it('⑱ 同会话重派同任务（未 close）：上一代 pending 换档当场结算为 cancelled', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    let firstOutcome = null
    const orig = h.dispatcher.handleSubmitFailoverNotify.bind(h.dispatcher)
    h.dispatcher.handleSubmitFailoverNotify = async (req) => {
      const r = await orig(req)
      if (req.childId === 'child-1') firstOutcome = r
      return r
    }
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), true)

    // 同会话、同文本、新的手动派发 = 新一代任务，旧 pending 必须作废
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    assert.equal(h.dispatcher.hasPendingHandoff('child-1'), false, '上一代 pending 换档必须被取消')
    await h.until(() => firstOutcome !== null, { tries: 200, stepMs: 2 })
    assert.ok(firstOutcome && firstOutcome.cancelled === true,
      `上一代 rendezvous 必须结算为 cancelled：${JSON.stringify(firstOutcome)}`)
    h.dispatcher.dispose()
  })

  it('⑲ 同一幂等键跨会话互不串：B 不拿 A 的 child，A 的 close 不挡 B', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    const b = otherParent()
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'shared-1' })
    await h.dispatcher.dispatch(b, AGENT_ID, TASK, { idempotencyKey: 'shared-1' })
    assert.equal(h.dispatches.length, 2, 'B 会话同 key 不得短路到 A 的 child')

    const aRec = h.dispatcher.idemIndex.get(sessionScopedKey('main-1', 'shared-1'))
    const bRec = h.dispatcher.idemIndex.get(sessionScopedKey('main-2', 'shared-1'))
    assert.equal(aRec?.childId, 'child-1')
    assert.equal(bRec?.childId, 'child-2')

    // A 关闭后，B 的同 key 仍应命中自己的活跃 child（不抛 superseded）
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    await h.dispatcher.dispatch(b, AGENT_ID, TASK, { idempotencyKey: 'shared-1' })
    assert.equal(h.dispatches.length, 2, 'B 的活跃同 key 应被自身去重，而不是被 A 的作废态挡住')
    h.dispatcher.dispose()
  })

  it('⑳ A 会话 close 同文本任务，不得挡住 B 会话的换档', async () => {
    const h = makeCase(FAIL_SCRIPT, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    await h.drain()

    // 清掉 A 会话失败留下的 provider 冷却，使本用例只验证"任务 key 的会话隔离"
    h.dispatcher.health.state.clear()
    const b = otherParent()
    await h.dispatcher.dispatch(b, AGENT_ID, TASK, {})
    // B 的父 Agent 未在假宿主 agents 表登记 ⇒ 唤醒投递不可达；直接断言换档 rendezvous
    // 已建立（= #canFailover 未被 A 会话的作废 key 挡住）。
    const gotHandoff = await h.until(() => h.dispatcher.hasPendingHandoff('child-2'), { tries: 600, stepMs: 2 })
    assert.equal(gotHandoff, true, 'B 会话同文本任务必须仍能进入换档等待（未被 A 的 close 误挡）')
    assert.equal(h.dispatches.length, 2)
    h.dispatcher.dispose()
  })

  it('㉑ 关闭运行中的旧 child 后同会话重派：旧 child 稍后失败不得再派 L3', async () => {
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 返回空正文（无任何文本输出）'),
      opencode: settleOk('替补档产出的完整答案'),
      'deepseek-official': settleOk('不该被用到'),
    }
    const h = makeCase(script, { failoverMode: 'notify', notifyWaitMs: 100000 })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => h.wakes.length > 0)
    assert.equal(h.dispatcher.activeChildren.has('child-1'), true, '旧 child 仍在运行（阻塞在 product_submit）')

    // 关闭运行中的旧 child：不删 activeChildren，必须留下 per-entry 关闭标记
    await h.dispatcher.closeChild(h.parentAgent, { childId: 'child-1' })
    assert.equal(h.dispatcher.activeChildren.get('child-1')?.closedByParent, true,
      '运行中被关闭的旧 entry 必须带 closedByParent（与新代际 key 清理无关的第一道闸）')

    // 同会话重派：新代际成功（deveco 改为成功），不得清掉旧代际仍可运行 entry 的任务 key
    script.deveco = settleOk('新代际成功')
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'gen2' })
    assert.equal(h.dispatcher.supersededKeys.has(sessionScopedKey('main-1', dedupKey(AGENT_ID, TASK))), true,
      '旧代际仍有可运行 entry 时，任务 key 不得被新一代清掉')

    // 旧 child 结算（close 已兑现其 rendezvous）→ 绝不能因失败再派第三条线程
    await h.drain()
    await sleep(80)
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1', 'child-2'],
      `旧 child 稍后失败不得再派 L3，实际 ${JSON.stringify(h.dispatches.map((d) => d.childId))}`)
    const gen2 = h.dispatcher.idemIndex.get(sessionScopedKey('main-1', 'gen2'))
    assert.equal(gen2?.state, 'done', '新代际应登记为 done（不被旧代际作废态污染）')
    h.dispatcher.dispose()
  })

  it('㉒ 替补被回收时：任务既未完成也未作废 ⇒ 幂等绑定不得被误标 done', async () => {
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(FAIL_SCRIPT, {
      failoverMode: 'notify-then-auto',
      notifyWaitMs: 30,
      startGate: (id) => {
        if (id !== 'child-2') return null
        entered = true
        return gate
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { idempotencyKey: 'job-nobind-1' })
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    // 父会话结束：结算 rendezvous 并清理本会话 key（不产生 done/superseded）
    h.dispatcher.purgeParent('main-1')
    release()
    await h.until(() => h.dispatches.some((d) => d.childId === 'child-2'), { tries: 3000, stepMs: 2 })
    await h.until(() => h.interrupts.some((i) => i.childId === 'child-2'), { tries: 3000, stepMs: 2 })

    const idx = h.dispatcher.idemIndex.get(sessionScopedKey('main-1', 'job-nobind-1'))
    assert.notEqual(idx?.state, 'done', '未完成未作废的替补回收后不得把幂等键标成 done（会静默吞掉后续重派）')
    h.dispatcher.dispose()
  })

  it('㉓ 换档 start 进行中父代理重派同任务 → 旧代际替补按代际 token 回收（不并行两条线程）', async () => {
    const never = new Promise(() => {})
    // opencode（替补档）永不结束：若旧代际替补未被回收，它会一直留在 activeChildren
    const script = {
      deveco: settleFail('EMPTY_RESPONSE', 'deveco 返回空正文（无任何文本输出）'),
      opencode: { kind: 'ok', text: '替补档（保持运行）', hold: never },
      'deepseek-official': settleOk('不该被用到'),
    }
    let entered = false
    let release = null
    const gate = new Promise((resolve) => { release = resolve })
    const h = makeCase(script, {
      failoverMode: 'notify-then-auto',
      notifyWaitMs: 30,
      startGate: (id) => {
        if (id !== 'child-2') return null
        entered = true
        return gate
      },
    })
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, {})
    await h.until(() => entered, { tries: 3000, stepMs: 2 })
    assert.equal(entered, true, '超时自动换档必须已进入 startContinuable')

    // start 挂起期间：父代理显式重派同一任务（新代际）
    script.deveco = settleOk('新代际成功')
    await h.dispatcher.dispatch(h.parentAgent, AGENT_ID, TASK, { reuse: 'fresh' })
    const child3 = h.dispatches.find((d) => d.childId === 'child-3')?.childId
    assert.equal(child3, 'child-3', `重派应创建新代际线程，实际 ${JSON.stringify(h.dispatches.map((d) => d.childId))}`)

    release()
    await h.until(() => h.dispatches.some((d) => d.childId === 'child-2'), { tries: 3000, stepMs: 2 })
    const reclaimed = await h.until(() => !h.dispatcher.activeChildren.has('child-2'), { tries: 600, stepMs: 2 })
    assert.equal(reclaimed, true,
      '旧代际替补必须按 generation 复核被回收（否则与 child-3 并行跑同一任务）')
    assert.ok(h.interrupts.some((i) => i.childId === 'child-2'), `替补必须被 interrupt：${JSON.stringify(h.interrupts)}`)
    assert.deepEqual(h.dispatches.map((d) => d.childId), ['child-1', 'child-3', 'child-2'],
      '重派后不得再产生额外线程（只允许被回收的 child-2 已创建）')
    h.dispatcher.dispose()
  })
})
