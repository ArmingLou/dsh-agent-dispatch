/**
 * dsh 0.3.x 回归测试：preset 挂载时 allow 名单里的工具尚未注册（加载顺序竞态）。
 *
 * 现场（dsh 0.3.0-rc.2 启动日志）：
 *   `agent preset acp-relay: relay-allowlist (@kiligzzz/dsh-agent-dispatch/relay-allowlist):
 *    tools.restrict() names unknown inherited tool "product_submit"; known inherited tools: ...`
 * 起因：0.3.x 的 preset generation 与 profile 插件并行挂载，profile 级插件
 * （product-subagents → product_submit）可能在 preset 挂载之后才注册，`restrict()` 的
 * allow 校验因此 loud throw，整个 preset 挂载失败（record.broken）。
 *
 * 断言：
 *   A. allow 名字暂未注册时 apply 不抛错，且监听 tools/change，待工具出现后补上 restrict；
 *   B. restrict 自身触发 tools/change 时不重入（只 restrict 一次）；
 *   C. 非「allow 未注册」类错误仍立刻抛出（不静默吞错）；
 *   D. allow+deny 都为空仍抛出（保持原有 fail-closed）。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/relay-allowlist.js'

function makeCtx(restrictImpl) {
  const listeners = []
  const cleanups = []
  return {
    listeners,
    cleanups,
    ctx: {
      tools: { restrict: restrictImpl },
      effect(fn) {
        const release = fn()
        return () => { if (typeof release === 'function') release() }
      },
      on(name, fn) {
        assert.equal(name, 'tools/change')
        listeners.push(fn)
        return () => {
          const i = listeners.indexOf(fn)
          if (i >= 0) listeners.splice(i, 1)
        }
      },
    },
  }
}

describe('relay-allowlist: 0.3.x preset 乱序挂载', () => {
  it('allow 工具暂未注册 → 延后到 tools/change 再 restrict（不重入、不留监听）', () => {
    const applied = []
    let attempts = 0
    const { ctx, listeners } = makeCtx((filter) => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('tools.restrict() names unknown inherited tool "product_submit"; known inherited tools: x')
      }
      applied.push(filter)
      // restrict 成功本身会触发 tools/change（层变更通知）→ 不得重入。
      for (const fn of [...listeners]) fn()
      return () => {}
    })
    apply(ctx, { allow: ['product_submit'] })
    assert.equal(attempts, 1)
    assert.equal(listeners.length, 1)
    for (const fn of [...listeners]) fn()
    assert.equal(attempts, 2)
    assert.equal(listeners.length, 0)
    assert.deepEqual(applied, [{ allow: ['product_submit'] }])
  })

  it('deny 名单不依赖 allow 校验，立即生效', () => {
    const applied = []
    const { ctx } = makeCtx((filter) => { applied.push(filter); return () => {} })
    apply(ctx, { deny: ['bash'] })
    assert.deepEqual(applied, [{ deny: ['bash'] }])
  })

  it('其它 restrict 错误（如无 scope / 空 filter）仍立刻抛出', () => {
    const { ctx } = makeCtx(() => { throw new Error('tools.restrict() requires a scoped context (agent.ctx)') })
    assert.throws(() => apply(ctx, { allow: ['product_submit'] }), /requires a scoped context/)
  })

  it('allow 与 deny 都为空仍 loud throw（fail-closed）', () => {
    const { ctx } = makeCtx(() => () => {})
    assert.throws(() => apply(ctx, {}), /缺少 allow 名单/)
  })
})
