/**
 * dsh 0.2.3-alpha.3 适配回归：动态 deny 名单的**已知工具名来源**换代。
 *
 *   旧名 `ctx.tools.view(scope).knownNames`（宿主 0.2.3-alpha.3 已删除）
 *   → 新名 `ctx.tools.getAll(scope)`（`ToolDefinition[]`，取 `.name`）
 *
 * 历史事故同型：`#safeDenyList()` 的整段被 try/catch 包着，旧名缺席时**静默**返回空集合，
 * 于是 deny 名单只剩插件自有工具名（agent_*），宿主的通用委派工具（subagent / workflow /
 * ralph …）全部漏出名单——不报错、不告警，只是防护面缩水。
 *
 * 判据（可证伪）：桩只给 getAll、**不**给 view 时，`spec.request.toolFilter.deny` 必须
 * 含 getAll 报出的宿主工具名。旧实现（只读 view）下该断言恒红。
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Dispatcher } from '../lib/dispatch.js'

/** 最小假宿主：驱动真实 Dispatcher 走到 startActivation，记录 spec。 */
function makeHarness(tools) {
  const startCalls = []
  const parentAgent = { session: { id: 'parent-1' }, options: { subagentDepth: 0 } }
  const ctx = {
    // tools 形状按用例给：可能只有 getAll，也可能只有 view
    ...(tools === undefined ? {} : { tools }),
    subagents: {
      getProvider: () => undefined,
      startActivation: async (spec) => {
        startCalls.push(spec)
        return { childId: 'child-1' }
      },
      sendMessage: async () => 'msg-1',
      drainChildren: async () => {},
      interrupt: () => {},
    },
    get: () => undefined,
    emit: () => {},
  }
  const registry = {
    get: (id) => ({ id, name: '资深开发', reusePolicy: 'reuse' }),
    resolveRoutes: () => [],
  }
  const dispatcher = new Dispatcher({
    ctx,
    registry,
    dataDir: mkdtempSync(join(tmpdir(), 'dispatch-denylist-test-')),
    idleReleaseMs: 0,
  })
  return { dispatcher, startCalls, parentAgent }
}

/** 新建一个 child 并取回宿主收到的 deny 名单（dispatch 必走 startActivation）。 */
async function denyListOf(tools) {
  const { dispatcher, startCalls, parentAgent } = makeHarness(tools)
  await dispatcher.dispatch(parentAgent, 'senior-dev', '全新独立任务')
  assert.equal(startCalls.length, 1, 'dispatch 必须调到 startActivation')
  return startCalls[0]?.request?.toolFilter?.deny ?? []
}

describe('0.2.3-alpha.3：deny 名单的已知工具名来源（tools.view → tools.getAll）', () => {
  it('tools.view 已删除、只剩 getAll 时，宿主工具名仍进 deny 名单（旧实现恒红：静默空集）', async () => {
    const deny = await denyListOf({
      getAll: () => [{ name: 'subagent' }, { name: 'workflow' }, { name: 'agent_list' }],
    })
    assert.ok(deny.includes('subagent'), `宿主工具 subagent 必须在 deny 里；实际 ${JSON.stringify(deny)}`)
    assert.ok(deny.includes('workflow'), `宿主工具 workflow 必须在 deny 里；实际 ${JSON.stringify(deny)}`)
    assert.ok(deny.includes('agent_dispatch'), '插件自有工具名照旧进名单（own 层补集不受影响）')
  })

  it('老宿主仍有 view() 时优先用 view().knownNames（回退链不得反客为主）', async () => {
    const deny = await denyListOf({
      view: () => ({ knownNames: ['subagent'] }),
      getAll: () => [{ name: 'workflow' }],
    })
    assert.ok(deny.includes('subagent'), 'view() 报出的名字必须生效')
    assert.ok(
      !deny.includes('workflow'),
      'view() 可用时不应再读 getAll()（否则两代宿主的名单口径不一致）',
    )
  })

  it('getAll 抛错 / 两个方法都没有时降级为自有名单，绝不抛（执行期守卫兜底）', async () => {
    const throwing = await denyListOf({ getAll: () => { throw new Error('tool root unavailable') } })
    assert.ok(throwing.includes('agent_dispatch'), 'getAll 抛错仍要给出自有工具名单')
    const empty = await denyListOf(undefined)
    assert.ok(empty.includes('agent_dispatch'), '无 tools 服务时同样降级，不得抛')
  })
})
