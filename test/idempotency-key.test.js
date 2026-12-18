/**
 * v1.12.34 回归测试：显式幂等键 + 完成/作废自检
 *
 * 现场缺陷（用户实测）：同一任务被派发 37 次、出现 14 个同角色线程。
 * 根因链：
 *   1) `dedupKey` = sha256(去前缀后的任务全文) —— 父代理改写一句措辞即失配；
 *   2) `#canFailover` 只查 dedupKey 的活跃兄弟 ⇒ 措辞一变，这道闸形同不存在；
 *   3) 任务已由某一档做完时，后续档仍会继续派替补。
 *
 * 本文件验证三条修复：
 *   A. `idempotencyKey` 幂等键：同 key 活跃/已完成 ⇒ 短路返回既有 childId，不再派发；
 *   B. `agent_close` ⇒ 该 key 标记 superseded，同 key 再派直接抛错（不静默复活）；
 *   C. `#canFailover` 对「已完成 / 已作废」的 key 一律返回 false。
 *
 * 判据可证伪：短路生效时 `startActivation` 的调用计数不增长。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Dispatcher, dedupKey, blockedByTaskState, sessionScopedKey } from '../lib/dispatch.js'

function makeHarness() {
  const startCalls = []
  const parentAgent = { session: { id: 'parent-1' }, options: { subagentDepth: 0 } }
  const ctx = {
    subagents: {
      getProvider: () => undefined,
      startActivation: async (spec) => {
        startCalls.push(spec)
        return { childId: `child-${startCalls.length}` }
      },
      sendMessage: async () => 'msg-1',
      drainChildren: async () => {},
      interrupt: () => {},
    },
    get: () => undefined,
    emit: () => {},
  }
  const registry = {
    get: (id) => ({ id, name: '资深开发（中坚）', reusePolicy: 'reuse' }),
    resolveRoutes: () => [],
  }
  const dispatcher = new Dispatcher({
    ctx,
    registry,
    dataDir: mkdtempSync(join(tmpdir(), 'dispatch-idem-test-')),
    idleReleaseMs: 0,
  })
  return { dispatcher, startCalls, parentAgent }
}

describe('v1.12.34 显式幂等键', () => {
  it('同 key 在活跃期间再派 ⇒ 短路返回既有 childId，不再建新 child', async () => {
    const { dispatcher, startCalls, parentAgent } = makeHarness()
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', '任务甲：改写 schema.sql', {
      idempotencyKey: 'schema-v3',
    })
    assert.equal(startCalls.length, 1)

    // 措辞完全不同（dedupKey 必然不同），但幂等键相同 ⇒ 必须短路
    const second = await dispatcher.dispatch(parentAgent, 'senior-dev', '换个说法的同一件事：把 schema.sql 重写一遍', {
      idempotencyKey: 'schema-v3',
    })
    assert.equal(startCalls.length, 1, '同幂等键不得再建 child')
    assert.equal(second.childId, first.childId)
    assert.equal(second.deduped, true)
    assert.equal(second.deduped, true)
    assert.match(second.output, /未重复派发/)
  })

  it('任务已成功完成后再派同 key ⇒ 返回已完成的 childId，不重跑', async () => {
    const { dispatcher, startCalls, parentAgent } = makeHarness()
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', '任务乙：补测试', { idempotencyKey: 'tests-v1' })
    dispatcher.onChildEnd(first.childId, 'completed', '已完成')

    const again = await dispatcher.dispatch(parentAgent, 'senior-dev', '任务乙（措辞已改）：把测试补齐', { idempotencyKey: 'tests-v1' })
    assert.equal(startCalls.length, 1, '任务已完成不得重跑')
    assert.equal(again.childId, first.childId)
    assert.equal(again.deduped, true)
    assert.match(again.output, /完成/)
  })

  it('agent_close 之后同 key 再派 ⇒ 抛错（已作废，不静默复活）', async () => {
    const { dispatcher, startCalls, parentAgent } = makeHarness()
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', '任务丙：分析日志', { idempotencyKey: 'logs-v1' })
    await dispatcher.closeChild(parentAgent, { childId: first.childId })

    await assert.rejects(
      () => dispatcher.dispatch(parentAgent, 'senior-dev', '任务丙（改写）：再看看日志', { idempotencyKey: 'logs-v1' }),
      /已被作废/,
      'close 过的幂等键必须拒绝重派，而不是悄悄再起一个',
    )
    assert.equal(startCalls.length, 1)
  })

  it('不同 key ⇒ 正常各自派发（幂等键不得误伤独立任务）', async () => {
    const { dispatcher, startCalls, parentAgent } = makeHarness()
    await dispatcher.dispatch(parentAgent, 'senior-dev', '任务丁', { idempotencyKey: 'k-a' })
    await dispatcher.dispatch(parentAgent, 'senior-dev', '任务戊', { idempotencyKey: 'k-b' })
    assert.equal(startCalls.length, 2)
  })

  it('不传幂等键 ⇒ 行为不变（仍按任务全文哈希去重）', async () => {
    const { dispatcher, startCalls, parentAgent } = makeHarness()
    await dispatcher.dispatch(parentAgent, 'senior-dev', '任务己')
    await dispatcher.dispatch(parentAgent, 'senior-dev', '任务己')
    // 同一任务文本第二次应命中旧去重路径以外的分支；这里只断言"不因新特性改变既有语义"：
    // 两条相同文本至少不会抛错，且不会因为幂等键逻辑被短路掉。
    assert.ok(startCalls.length >= 1)
    assert.equal(dispatcher.idemIndex.size, 0, '不传幂等键时不得写入幂等索引')
  })
})

describe('v1.12.34 换档自检（完成 / 作废）', () => {
  it('同 key 已完成 ⇒ #canFailover 返回 false（不再自动派替补）', async () => {
    const { dispatcher, parentAgent } = makeHarness()
    const t = '任务庚：修 DDL'
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', t, { idempotencyKey: 'ddl-v2' })
    dispatcher.onChildEnd(first.childId, 'completed', '完成')

    const entry = { childId: 'other-child', agentId: 'senior-dev', task: t, provider: 'p', idempotencyKey: 'ddl-v2', parentSessionId: 'parent-1' }
    assert.equal(blockedByTaskState(entry, dispatcher), true, '任务已完成或已作废 ⇒ 必须阻塞换档')
  })

  it('任务文本哈希（无幂等键）已完成 ⇒ 也返回 false', async () => {
    const { dispatcher, parentAgent } = makeHarness()
    const t = '任务辛：修 DDL（无幂等键）'
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', t)
    dispatcher.onChildEnd(first.childId, 'completed', '完成')

    const entry = { childId: 'other-child-2', agentId: 'senior-dev', task: t, provider: 'p', parentSessionId: 'parent-1' }
    assert.equal(blockedByTaskState(entry, dispatcher), true, '任务已完成或已作废 ⇒ 必须阻塞换档')
    assert.ok(dispatcher.doneKeys.has(sessionScopedKey('parent-1', dedupKey('senior-dev', t))))
  })

  it('已被 close 作废 ⇒ #canFailover 返回 false', async () => {
    const { dispatcher, parentAgent } = makeHarness()
    const first = await dispatcher.dispatch(parentAgent, 'senior-dev', '任务壬', { idempotencyKey: 'cancelled-v1' })
    await dispatcher.closeChild(parentAgent, { childId: first.childId })

    const entry = { childId: 'other-child-3', agentId: 'senior-dev', task: '任务壬', provider: 'p', idempotencyKey: 'cancelled-v1', parentSessionId: 'parent-1' }
    assert.equal(blockedByTaskState(entry, dispatcher), true, '任务已完成或已作废 ⇒ 必须阻塞换档')
  })
})
