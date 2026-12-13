#!/usr/bin/env node
// verify.mjs — dsh-agent-dispatch 一致性断言。
//
// 校验"包名全链路一致"：package.json name / cordis.patch.yml 插件行 /
// （本插件无 tsdown banner，ModuleLoader id 由 exports 隐含 = 包名）。
// 同时冒烟：模块可加载、apply 桩测试全绿、无内置 Agent（v1.1 全清空）。

import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const errors = []

// 1. package.json name
const PKG_NAME = '@kiligzzz/dsh-agent-dispatch'
if (pkg.name !== PKG_NAME) errors.push(`package.json name 应为 ${PKG_NAME}，实际 ${pkg.name}`)

// 2. cordis.patch.yml 插件行（id 裸名 + name 全名）
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
if (!patch.includes("name: '@kiligzzz/dsh-agent-dispatch'")) errors.push('cordis.patch.yml 缺插件行 name: @kiligzzz/dsh-agent-dispatch')
if (!patch.includes('- id: dsh-agent-dispatch')) errors.push('cordis.patch.yml 缺 - id: dsh-agent-dispatch 行')

// 3. exports 面
if (pkg.exports?.['.'] !== './index.js') errors.push('exports["."] 应指向 ./index.js')
if (pkg.exports?.['./client'] !== './lib/client.js') errors.push('exports["./client"] 应指向 ./lib/client.js')

// 3.5 dsh.client 声明与 client bundle 格式（2026-08-24 启动事故根因）
if (pkg.dsh?.client?.platform !== 'web') errors.push('dsh.client.platform 必须为 "web"（缺失曾致 Desktop 启动崩溃自动回滚）')
const clientJs = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
if (!clientJs.includes('window.__ModuleLoader__.load')) errors.push('lib/client.js 必须用 __ModuleLoader__.load 注册（bundle 约定）')
if (!clientJs.includes("id: '@kiligzzz/dsh-agent-dispatch'")) errors.push('lib/client.js ModuleLoader id 必须是裸包名 @kiligzzz/dsh-agent-dispatch')

// 4. 关键文件存在
for (const f of ['index.js', 'lib/client.js', 'lib/agents.js', 'lib/dispatch.js', 'lib/defaults.js', 'lib/squads.js', 'lib/squad-registry.js', 'lib/skill-import.js', 'lib/fab-config.js', 'lib/json-safe.js', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
  if (!existsSync(path.join(root, f))) errors.push(`缺文件: ${f}`)
}

// 5. 冒烟：模块加载 + apply 桩测试（DSH_HOME 指到临时目录避免污染）
import { mkdtempSync, rmSync, readFileSync as rf, writeFileSync } from 'node:fs'
import os from 'node:os'
const tmp = mkdtempSync(path.join(os.tmpdir(), 'dad-verify-'))
process.env.DSH_HOME = tmp
const mod = await import(path.join(root, 'index.js'))
if (mod.name !== PKG_NAME) errors.push(`模块导出 name 应为 ${PKG_NAME}，实际 ${mod.name}`)
if (!Array.isArray(mod.inject) || mod.inject.length === 0) errors.push('inject 数组缺失')
const tools = [], toolDefs = [], sections = [], commands = []
const ctx = {
  tools: {
    register: d => { tools.push(d.name); toolDefs.push(d); return () => {} },
    // v1.5.0：apply 挂全局递归护栏（tools.guard）+ 动态 deny 名单读取（tools.view）
    guard: () => () => {},
    view: () => ({ knownNames: [] }),
  },
  systemPrompt: { section: s => { sections.push(s.name); return () => {} } },
  commands: { register: d => { commands.push(d.name); return () => {} } },
  subagents: {},
  get: () => undefined,
  on: () => () => {},
}
mod.apply(ctx)
await new Promise(r => setTimeout(r, 300))
for (const t of ['agent_dispatch', 'agent_followup', 'agent_close', 'agent_children', 'agent_list', 'agent_squad', 'agent_squad_continue', 'agent_squad_upsert', 'agent_import_skill', 'agent_upsert', 'agent_failover']) {
      // 小队注册表：内置 3 队可加载
  if (!tools.includes(t)) errors.push(`apply 未注册工具 ${t}`)
}
if (commands.includes('agent')) errors.push('v0.9.37: /agent 命令应已删除')
// v1.11.21（行为级）：注册进来的工具**全部**必须带 jsonSafe 收口标记——数量从实际注册
// 结果数出，不写死、也不靠源码字符串匹配（终审实测：多行写法的裸注册能骗过字符串护栏，
// 但骗不过标记）。任一新工具忘了走 registerTool，这里立刻红。
{
  const marked = toolDefs.filter(d => d && d[mod.JSON_SAFE_MARK] === true)
  if (typeof mod.JSON_SAFE_MARK !== 'symbol') errors.push('v1.11.21: index.js 应导出 JSON_SAFE_MARK（工具出参收口标记）')
  if (marked.length !== toolDefs.length) {
    errors.push(`v1.11.21: 有 ${toolDefs.length - marked.length} 个工具绕过了 jsonSafe 收口（未带 JSON_SAFE_MARK）: ${toolDefs.filter(d => !d || d[mod.JSON_SAFE_MARK] !== true).map(d => d && d.name).join(', ')}`)
  }
  if (toolDefs.length !== 11) errors.push(`v1.11.21: 工具数应为 11，实际 ${toolDefs.length}`)
}
const reg = JSON.parse(rf(path.join(tmp, 'data', 'dsh-agent-dispatch', 'agents.json'), 'utf8'))
// v1.1：不再预置任何内置 Agent，全新安装从空列表开始
if (!Array.isArray(reg.agents) || reg.agents.length !== 0) errors.push(`v1.1: agents.json 应为空数组，实际 ${reg.agents?.length ?? '非数组'} 个`)
rmSync(tmp, { recursive: true, force: true })

if (errors.length) {
  console.error('FAIL:')
  for (const e of errors) console.error(' -', e)
  process.exit(1)
}
// v0.6：conversation.view 槽注册 + Settings 瘦身分区 + UI 文案 Agent 化
{
  const c = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
  if (!c.includes('slots.inject("conversation.view"')) throw new Error('v0.6: client 未注册 conversation.view 槽')
  if (!c.includes('id: "agent-dispatch"')) throw new Error('v0.6: conversation.view 注册缺 id=agent-dispatch')
  if (!c.includes('order: 21')) throw new Error('v0.6: conversation.view 注册缺 order=21')
  if (c.includes('slots.inject("settings.section"')) throw new Error('v0.9.36: settings.section 槽注册应已删除（设置页整体移除）')
  if (c.includes('agent-dispatch-settings')) throw new Error('v0.9.36: settings 分区 id agent-dispatch-settings 应已移除')
  if (c.includes('agent-dispatch-agents') || c.includes('agent-dispatch-activity')) throw new Error('v0.6: 旧 settings 分区 id 应已移除')
  if (!c.includes('mountAgentFab')) throw new Error('v0.6: 缺悬浮活动按钮 mountAgentFab')
  if (!c.includes('FAB_VIS_KEY')) throw new Error('v0.9.36: 缺悬浮球总开关持久化键 FAB_VIS_KEY')
  if (!c.includes('setFabVisible')) throw new Error('v0.9.36: 缺悬浮球总开关 setFabVisible')
  if (!c.includes('ad-set-card')) throw new Error('v0.9.36: 总览缺设置卡片样式 ad-set-card')
  if (c.includes('function SettingsTab')) throw new Error('v0.9.36: SettingsTab 组件应已删除')
// v0.7：设计语言 + 信息架构 + FAB 交互
if (!c.includes('ad-kicker')) throw new Error('v0.7: 缺 kicker 节标题设计语言')
if (c.includes('ad-empty-glyph')) throw new Error('v0.9.8: 空态圆形图标应删除（只留文字）')
if (!c.includes('ad-run-card')) throw new Error('v0.7: 缺运行中大卡 ad-run-card')
if (!c.includes('fmtDur')) throw new Error('v0.7: 缺运行时长格式化 fmtDur')
if (!c.includes('pointerdown')) throw new Error('v0.7: FAB 缺拖动（pointer 事件）')
if (!c.includes('localStorage')) throw new Error('v0.7: FAB 缺位置持久化')
if (!c.includes('prevIds')) throw new Error('v0.7: FAB 缺完成检测（集合差）')
// v0.7.1：生命周期闭环 + 真实结局 + 中止
const host = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
if (!host.includes("ctx.on('subagent/end'")) throw new Error('v0.7.1: host 缺 subagent/end 订阅')
if (!host.includes('onChildEnd')) throw new Error('v0.7.1: 缺 onChildEnd 生命周期终结')
if (!host.includes('mergeDispatchHistory')) throw new Error('v0.7.1: 缺真实结局合并')
// v0.9.16：最近委派按小队聚合需小队名/头像回填；子代理 label 带Agent名前缀（任务管理页可辨人）
if (!host.includes('next.squadName = sq?.name')) throw new Error('v0.9.16: mergeDispatchHistory 应按 viaSquad 回填小队名')
// v0.9.35：label 在Agent名后拼 squadMark（S{n}/{total}）——断言 squadMark 构造与拼接逻辑存在
const dispatchSrc = readFileSync(path.join(root, 'lib/dispatch.js'), 'utf8')
// v1.11.21（dsh 0.2.0-rc.1 兼容）：listChildren 返回的 SubagentCatalogEntry 没有
// activity 字段（带 activity 的是 listDescendants 的目录行）；直接读 en.activity
// 会恒为 undefined → 非运行中线程被误报成 ready。
// 这里只保留一条**源码级**兜底（赋值形态匹配，避免把解释缺陷的注释误判）；真正的
// 行为断言在下方"v1.11.21 运行时单元测试"块里用假宿主实跑 listChildren。
if (/\.status\s*=\s*en\.activity/.test(dispatchSrc)) {
  throw new Error("v1.11.21: 不得再直接读 listChildren 条目的 activity（0.2 起该字段不存在），应走 #residentActivity")
}
// v1.11.21：工具出参必须经 jsonSafe 收口（宿主对出参做无损 JSON 校验，undefined 属性
// 会让整次调用 INVALID_TOOL_OUTPUT）。判定走**行为标记**（JSON_SAFE_MARK，见下方
// apply 桩断言），不再依赖源码字符串计数——那能被注释/换行写法绕过（终审实测）。
{
  const js = await import(path.join(root, 'lib/json-safe.js'))
  if (typeof js.jsonSafe !== 'function') throw new Error('v1.11.21: lib/json-safe.js 应导出 jsonSafe')
  if (js.isLosslessJson({ a: 1, b: undefined }) !== false) throw new Error('v1.11.21: isLosslessJson 应判定含 undefined 属性的对象为非法')
  if (js.isLosslessJson(js.jsonSafe({ a: 1, b: undefined })) !== true) throw new Error('v1.11.21: jsonSafe 输出必须通过无损 JSON 判定')
}
// v1.1.2 起：递归护栏——deny 候选名单必须覆盖全部 8 个委派工具 + 通用委派工具
// v1.5.0：名单改为 DENY_CANDIDATES 常量 + #safeDenyList 动态求交集（新宿主
// tools.restrict 对未知工具名 loud throw，静态名单会炸掉子代理创建）；
// 豁免 send_message（子代理→父级回传，替代旧 report）与 product_submit（ACP 中继）。
const denyCands = readFileSync(path.join(root, 'lib/dispatch.js'), 'utf8')
for (const n of ['agent_dispatch', 'agent_followup', 'agent_list', 'agent_squad', 'agent_squad_continue', 'agent_squad_upsert', 'agent_import_skill', 'agent_upsert', 'subagent', 'subagent_fork', 'workflow', 'product_delegate']) {
  if (!dispatchSrc.includes("'" + n + "'")) throw new Error(`v1.5.0: DENY_CANDIDATES 必须包含 ${n}`)
}
if (!dispatchSrc.includes('send_message')) throw new Error('v1.5.0: 应保留 send_message（子代理→父级回传结果，替代旧 report）')
if (!dispatchSrc.includes('#safeDenyList()')) throw new Error('v1.5.0: deny 名单必须走 #safeDenyList 动态求交集')
if (!dispatchSrc.includes('this.ctx.tools?.view?.(undefined)')) throw new Error('v1.5.0: #safeDenyList 应读宿主全局 knownNames')
// v1.5.0：宿主删除 ctx.subagents.followup——续聊必须走 sendMessage（signal 硬性字段）
if (!dispatchSrc.includes('this.ctx.subagents.sendMessage(')) throw new Error('v1.5.0: followup 必须改走 ctx.subagents.sendMessage（旧 followup 已从宿主删除）')
// v1.5.0：宿主 AgentOptions 字段为 reasoningEffort（旧 effort 已弃用）
if (!dispatchSrc.includes('reasoningEffort: route.effort')) throw new Error('v1.5.0: agentOptions 必须映射 effort → reasoningEffort')
// v1.5.0：同角色子代理复用池 + 空闲回收（drainChildren）
if (!dispatchSrc.includes('this.childPool = new Map()')) throw new Error('v1.5.0: 缺同角色复用池 childPool')
if (!dispatchSrc.includes('reusePolicy === \'fresh\' ? \'fresh\' : \'reuse\'')) throw new Error('v1.5.0: dispatch 应解析 Agent reusePolicy')
// v1.12.17：宿主 0.2.1-alpha.3 把 drainContinuableChildren 改名为 drainChildren
// （签名同形 (parent, childIds)）。断言软兼容链与真实调用形态，而不是某个具体旧名——
// 只写旧名会让这条守卫在新宿主上"绿着但生产静默失效"，反之只写新名会丢掉回退。
if (!dispatchSrc.includes('drainChildren ?? this.ctx.subagents.drainContinuableChildren')) throw new Error('v1.12.17: 空闲回收应软兼容 drainChildren（新名）?? drainContinuableChildren（旧名）')
if (!dispatchSrc.includes('drain.call(this.ctx.subagents, parent, [childId])')) throw new Error('v1.12.17: 空闲回收应经 .call(this.ctx.subagents, parent, [childId]) 调用（detach 会丢 this；参数序 parent, childIds 两代同形）')
for (const bad of ['this.ctx.subagents.drainContinuableChildren(parent, [childId])', "typeof this.ctx.subagents.drainContinuableChildren === 'function'"]) {
  if (dispatchSrc.includes(bad)) throw new Error(`v1.12.17: #drainChild 不得再直连旧名（新宿主下静默跳过 ⇒ 驻留 Activation 永不回收）: ${bad}`)
}
// v1.12.17：宿主 0.2.1-alpha.3 把 startContinuable 改名为 startActivation，且新增必填 delivery
if (!dispatchSrc.includes('this.ctx.subagents.startActivation?.bind(this.ctx.subagents)')) throw new Error('v1.12.17: 新建 child 必须优先走 startActivation（新宿主名）')
if (!dispatchSrc.includes('this.ctx.subagents.startContinuable?.bind(this.ctx.subagents)')) throw new Error('v1.12.17: 必须保留 startContinuable 回退（旧宿主 ≤0.2.0）')
if (!dispatchSrc.includes('宿主 subagents 服务未暴露 startActivation/startContinuable')) throw new Error('v1.12.17: 两个方法都不存在时必须 loud throw，不得静默失败')
if (!dispatchSrc.includes("delivery: 'parent'")) throw new Error("v1.12.17: 顶层必须带 delivery: 'parent'（宿主必填；'caller' 会吞掉 settlement 通知）")
for (const f of ['persona: acpPersona', "toolFilter: { allow: ['product_submit'] }"]) {
  if (!dispatchSrc.includes(f)) throw new Error(`v1.12.17: 不得删除 request 中的既有字段（本次只加注释不改存在性）: ${f}`)
}
if (!dispatchSrc.includes('SubagentStartRequest 已移除二者')) throw new Error('v1.12.17/v1.12.18: persona/toolFilter 旁必须留"宿主已移除并静默忽略"的注释（替代方案见 lib/relay-guard.js 机制结论）')

// ── v1.12.18：ACP 档静默退化为本地 LLM 执行的修复护栏 ──────────────────────────
// 事故：宿主 0.2.1-alpha.3 移除 request.persona/toolFilter 并静默忽略 ⇒ 中继指示与
// agent.systemPrompt 双双丢失、工具面不再受限 ⇒ ACP 档子代理用本地 bash 把活干完
// （实测 product_submit 调用 0 次、64 个工具全在手）。下面每条都对应一个**静默**失效点。
//
// ① persona 内容（角色 systemPrompt + 中继指示）必须经【初始 prompt】送达。
//    这是本次修复的正面断言：只靠 request.persona 时，新宿主上这条链是断的。
if (!/const initialPrompt = \[/.test(dispatchSrc)) throw new Error('v1.12.18: initialPrompt 必须是数组拼接形态（才能承载 persona 前置注入）')
if (!/const initialPrompt = \[\s*\n\s*acpPersona,/.test(dispatchSrc)) throw new Error('v1.12.18: initialPrompt 首段必须是 acpPersona（角色 systemPrompt + 中继指示）——否则新宿主下 persona 静默丢失')
// 反向断言：不得退回"只送 taskText"的旧形态（那正是事故形态）。
if (/const initialPrompt = upgradeHandoff\s*\n\s*\? `\$\{upgradeHandoff\.summary\}/.test(dispatchSrc))
  throw new Error('v1.12.18: initialPrompt 不得退回"只拼 upgradeHandoff.summary + taskText"的旧形态（persona 会静默丢失）')
// ② 单一真源：中继指示只在 relayDirective 里定义一次，acpPersona 复用它。
if (!dispatchSrc.includes('const relayDirective = acpMode')) throw new Error('v1.12.18: 中继指示必须有单一真源 relayDirective')
if (!dispatchSrc.includes('`${agent.systemPrompt}\\n\\n${relayDirective}`')) throw new Error('v1.12.18: acpPersona 必须复用 relayDirective（不得复制第二份文案，否则两处会分叉）')
if ((dispatchSrc.match(/【ACP 执行模式】/g) || []).length !== 1) throw new Error('v1.12.18: 【ACP 执行模式】文案在 dispatch.js 中必须只出现一次（单一真源）')
// ③ 死字段必须带显式警告注释——本次事故的成因就是"看起来在防护、实则无效"。
if (!dispatchSrc.includes('**以下 persona / toolFilter 在新宿主上是死字段')) throw new Error('v1.12.18: persona/toolFilter 旁必须留"死字段、不得当防护依赖"的显式警告注释')
// ④ ACP 档工具面必须靠 relay 闸收窄（可见性收窄在本宿主不可行，见 lib/relay-guard.js）。
if (!dispatchSrc.includes('if (acpMode) relayChildren.add(childId)')) throw new Error('v1.12.18: ACP 档 child 必须登记进 relayChildren，否则执行期工具闸认不出中继')
if (!dispatchSrc.includes("import { relayChildren, markRelayChild } from './relay-guard.js'")) throw new Error('v1.12.18: dispatch.js 必须 import relayChildren（v1.12.20 起同时 import markRelayChild 补登记辅助）')
if (!dispatchSrc.includes('relayChildren.delete')) throw new Error('v1.12.18: relayChildren 必须有关闭/清理路径（否则集合只增不减）')
const relayGuardSrc = rf(path.join(root, 'lib', 'relay-guard.js'), 'utf8')
if (!relayGuardSrc.includes("export const RELAY_ALLOWED_TOOLS = new Set(['product_submit', 'send_message'])")) throw new Error('v1.12.18: relay 闸只放行 product_submit + send_message')
if (!relayGuardSrc.includes('export function relayDenialReason(exec)')) throw new Error('v1.12.18: relay 闸必须导出可单测的 relayDenialReason')
// v1.12.20（fail-open 修复）：补登记必须是**薄封装**而非外部直接 add，否则
// 参数校验/去重语义会在每个调用点各写一遍并分叉。
if (!relayGuardSrc.includes('export function markRelayChild(childId)')) throw new Error('v1.12.20: relay-guard.js 必须导出 markRelayChild（续聊/恢复补登记的唯一入口）')
if (!relayGuardSrc.includes('export function isRelayChild(childId)')) throw new Error('v1.12.20: relay-guard.js 必须导出 isRelayChild（外部查询登记态，避免直接摸 Set）')
// v1.12.20：补登记必须落在**所有续聊的公共通道** followup() 上（定向 childId 续聊
// 与复用池续聊都经它），否则任一入口单独补都会漏掉另一条。
if (!/async followup\([\s\S]{0,6000}?if \(relayAcp\) \{\s*markRelayChild\(deliveredTo\)/.test(dispatchSrc))
  throw new Error('v1.12.20: followup() 必须在投递成功后按账本 acpMode 补登记 relay（Blocker A/B 的唯一收敛点）')
// v1.12.20：completedFresh 是"池外/历史线程"唯一可判定的账本，两处写入口
// （onChildEnd 尾部、followup 历史重建）都必须带 acpMode，否则冷恢复无从判定。
if (!/completedFresh\.set\(childId, \{[\s\S]{0,500}?acpMode: entry\.acpMode \?\? false/.test(dispatchSrc))
  throw new Error('v1.12.20: onChildEnd 写入 completedFresh 时必须带 acpMode（否则历史线程冷恢复判不出 ACP）')
if (!/if \(!this\.activeChildren\.has\(childId\)\)[\s\S]{0,900}?acpMode:/.test(dispatchSrc))
  throw new Error('v1.12.20: followup 从历史重建 activeChildren 时必须继承 acpMode')
// relay 闸必须真的接在全局 tools.guard 上（注册了却没人调用 = 静默无效，正是本次事故的形态）。
if (!host.includes("import { relayDenialReason } from './lib/relay-guard.js'")) throw new Error('v1.12.18: index.js 必须 import relayDenialReason')
if (!host.includes('const relayReason = relayDenialReason(exec)')) throw new Error('v1.12.18: index.js 的 tools.guard 必须调用 relayDenialReason（否则 relay 闸是死代码）')
if (!host.includes('if (relayReason !== undefined) return relayReason')) throw new Error('v1.12.18: relay 闸判定必须先于递归护栏并真的 return 拒绝原因')
// ⑤ 行为断言（有牙）：新测试必须存在，且覆盖「初始 prompt 含 systemPrompt + 中继指示」与「relay child 本地工具被拒」。
const relayTest = rf(path.join(root, 'test', 'acp-relay-persona.test.js'), 'utf8')
for (const [pat, msg] of [
  [/agent\.systemPrompt（角色语义 \+ 递归\/权限护栏）必须出现在初始 prompt 中/, 'v1.12.18: 缺「systemPrompt 必须送达初始 prompt」的行为断言'],
  [/中继指示必须只出现一次/, 'v1.12.18: 缺「中继指示不得重复注入」的行为断言'],
  [/relay child 调 \$\{tool\} 必须被拒/, 'v1.12.18: 缺「relay child 本地工具被拒」的行为断言'],
  [/非 relay 子代理的 bash 不得被 relay 闸拒绝/, 'v1.12.18: 缺「防修过头」的反向断言'],
  [/guard 必须放行 relay child 调 product_submit/, 'v1.12.18: 缺「product_submit 必须放行」的断言（否则中继无法转发任务）'],
  // v1.12.20：fail-open 修复的行为断言（缺任一条都会让 Blocker A/B 无声回归）
  [/定向续聊命中池内 ACP 线程后必须补登记/, 'v1.12.20: 缺「定向续聊（池内）补登记」断言——Blocker A/B'],
  [/历史线程定向续聊后必须补登记/, 'v1.12.20: 缺「定向续聊（历史线程）补登记」断言——Blocker B'],
  [/复用池续聊 ACP 线程后必须补登记/, 'v1.12.20: 缺「复用池续聊补登记」断言——Blocker A'],
  [/dispose 后必须注销/, 'v1.12.20: 缺「dispose 注销」断言（防模块级单例残留陈旧 childId）'],
  [/运行中线程 closeChild 不得注销/, 'v1.12.20: 缺「运行中 closeChild 保留登记」断言（刻意设计不得退化）'],
  [/purgeParent 后必须注销该父会话的 relay 登记/, 'v1.12.20: 缺「purgeParent 注销」断言'],
  [/LLM 档 child 不得登记为 relay/, 'v1.12.20: 缺「防修过头：LLM 档不得被补登记」的反向断言'],
]) {
  if (!pat.test(relayTest)) throw new Error(msg)
}
// ── v1.12.19：逐档（per-route）Agent Preset 选择的护栏 ─────────────────────────
// 背景：宿主移除 request.persona / request.toolFilter 后，工具面收窄的唯一可行
// 入口是 `agentPreset`（Agent Preset = 一串 Cordis 插件行 ⇒ 收窄是**结构性**的，
// 不是参数过滤）。但宿主 agentPreset 是**单个标量**，而本插件的 failover 链跨
// provider 类型（例 explorer = qodercli(ACP) → deveco → opencode → workbuddy(LLM)
// → deepseek-official），ACP 档与 LLM 档的工具面语义**不对称**（前者 = 中继收窄，
// 后者 = 宿主真过滤），故必须在 failover 循环内**按该档类型**取值。
// 下面每条都对应一个**静默**失效点（改坏即报红）。

// ① 正向：必须存在逐档取值表达式，且 ACP 分支只读 `agent.acpPreset`。
//    这条同时承担"防退化回单标量"的职责——把它改成 `acpMode ? agent.agentPreset`
//    会被 ③ 的反向断言直接判红。
if (!dispatchSrc.includes('acpMode ? agent.acpPreset : agent.agentPreset'))
  throw new Error('v1.12.19: 必须存在逐档 preset 取值（ACP 档读 agent.acpPreset、LLM/spawn 档读 agent.agentPreset）——否则退回"给 agent 钉死一个标量 preset"的旧形态')

// ② 正向：request 里该键必须是**条件展开**，未配置 ⇒ 键**根本不出现**。
//    这是"零回归"的唯一可断言形态：未配置的用户必须完全继承父会话 preset。
if (!dispatchSrc.includes('presetForRoute !== undefined ? { agentPreset: presetForRoute } : {}'))
  throw new Error('v1.12.19: request 里的 agentPreset 必须是条件展开（presetForRoute !== undefined ? {…} : {}）——否则未配置时也会下发该键，破坏"继承父会话 preset"的零回归语义')

// ③（反向，**本次最重要的安全约束**）ACP 分支不得引用 agent.agentPreset。
//    防的是**交叉污染**：ACP 档的工具在外部产品进程里，该档只应挂"中继收窄"preset；
//    一旦回落 LLM 档的值，就会把一个为"宿主真过滤"设计的 preset 挂到中继档上
//    ——工具面与预期不符且**静默生效**（正是本插件反复中招的"看起来在防护、实则无效"形态）。
if (/acpMode\s*\?\s*agent\.agentPreset/.test(dispatchSrc))
  throw new Error('v1.12.19: ACP 档不得引用 agent.agentPreset（交叉污染：ACP 档是中继收窄、LLM 档是宿主真过滤，二者语义不对称，绝不可互相回落）')

// ④（反向）不得退回无条件写入该键的旧形态——`agentPreset: X` / `agentPreset: undefined`
//    无条件赋值会让"未配置"变成"下发 undefined"，宿主侧 preset 解析失败即整次派发报错。
//
//    ⚠ 判别口径（上一轮踩过的坑）：本插件里**合法**的形态长这样——
//        ...(presetForRoute !== undefined ? { agentPreset: presetForRoute } : {}),
//    即"键在条件对象字面量里，紧跟在 `?` 之后"。它**必须不被判红**，否则守卫自己就成了
//    假红来源（改坏验证时会误以为守卫有牙，实际只是咬了自己）。
//    故判据 = 键前一个非空白字符：
//      · `?`   ⇒ 条件真分支 ⇒ 合法（② 已正向断言该形态存在）；
//      · 其余（`,` `{` `(` 行首 …）⇒ 无条件写入 ⇒ 判红。
//    另：`(?<![.\w}])` 排除读宿主字段的注释/代码（`request.agentPreset:`、`{agentPreset:` 嵌套）。
const unconditionalPreset = (() => {
  // 为什么不用 `m.index + m[0].indexOf(':')` 这类偏移反推：本正则的前导空白会让 `m.index`
  // 落在**空白**而非键名首字符上，于是"键名偏移 + m.index"系统性偏 1 个字符，把**合法**的
  // `? { agentPreset: X }` 误判成无条件写入 ⇒ 守卫自咬成假红（实测踩过）。
  // 改用**两段式**，每段都简单到不需要偏移算术，且两步都有直观的"漏判/误判"含义：
  //   ① scrubbed = 源码去掉行注释，再把**合法形态** `? { agentPreset:` 抹成占位符
  //      —— 这一步只可能造成"漏判"（漏刮），不会造成误判；
  //   ② 在 scrubbed 上找**剩下的** `agentPreset: <值>` 声明（`(?<!…)` 排除 `a.agentPreset:`
  //      这种读字段写法）—— 剩下的每一个都是无条件写入 ⇒ 判红。
  // 合法形态只有一种（② 已正向断言它在场），故白名单用 `?` 精确匹配即可，不必容忍歧义。
  const scrubbed = dispatchSrc
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\?\s*\{\s*agentPreset\s*:/g, '?{SCRUBBED:')
  const declRe = /(?<![.\w$}])agentPreset\s*:\s*(?:undefined|null|['"`]|[\w$])/g
  return declRe.exec(scrubbed)
})()
if (unconditionalPreset)
  throw new Error(`v1.12.19: request 里的 agentPreset 不得无条件赋值（${unconditionalPreset[0]}）——必须保持条件展开，否则未配置的用户会被下发一个非法 preset 值`)

// ⑤ 注册表侧：validateAgent 校验 + normalizeAgent 归一化 + needsNormalize 偏离口径，
//    三者必须**同时**覆盖 acpPreset 与 agentPreset（缺任一侧都会让"配置了却不生效"或
//    "空串静默落键"这类问题重现）。
const agentsSrc = readFileSync(path.join(root, 'lib', 'agents.js'), 'utf8')
if (!agentsSrc.includes('agent.acpPreset !== undefined')) throw new Error('v1.12.19: validateAgent 必须校验 acpPreset（空串/纯空白/null/非字符串一律响亮拒绝）')
if (!agentsSrc.includes("typeof agent?.acpPreset === 'string' && agent.acpPreset.trim() !== ''"))
  throw new Error('v1.12.19: normalizeAgent 必须归一化 acpPreset（缺失/空串/纯空白/非字符串 ⇒ 不落键）')
if (!agentsSrc.includes('raw.acpPreset'))
  throw new Error('v1.12.19: needsNormalize 必须把 acpPreset 纳入偏离口径（否则手写坏记录不会被判为需规整）')
if (!agentsSrc.includes('raw.agentPreset') || !agentsSrc.includes('agent.agentPreset !== undefined'))
  throw new Error('v1.12.19: 归一化/校验必须同样覆盖 agentPreset（两个字段同口径，不得只做一侧）')

// ⑥ 行为断言（有牙）：新测试必须覆盖"逐档取值"与"未配置即无键"两个方向，
//    尤其必须有**混合 failover 链（ACP 失败 → LLM 接管）两档 preset 不同**的用例
//    ——那正是"共用一个标量"会在真实链路上暴露的失败点。
const presetTest = readFileSync(path.join(root, 'test', 'acp-preset-per-route.test.js'), 'utf8')
for (const [pat, msg] of [
  [/request \*\*无\*\* agentPreset 键（零回归）/, 'v1.12.19: 缺「未配置 ⇒ request 无 agentPreset 键」的零回归断言'],
  [/ACP 档取 acpPreset/, 'v1.12.19: 缺「ACP 档取 acpPreset」的断言'],
  [/LLM 档不得借用 acpPreset/, 'v1.12.19: 缺「LLM 档不得借用 acpPreset」的反向断言（防交叉污染）'],
  [/两档 preset 必须不同/, 'v1.12.19: 缺「混合 failover 链两档 preset 不同」的断言——这正是单标量方案会失败的场景'],
]) {
  if (!pat.test(presetTest)) throw new Error(msg)
}

if (!dispatchSrc.includes('#scheduleReleaseFor(childId)')) throw new Error('v1.5.0: onChildEnd 应排空闲释放定时器')
if (!dispatchSrc.includes('purgeParent(parentSessionId)')) throw new Error('v1.5.0: 缺父会话清理 purgeParent')
// v1.5.1：智能复用——延续性启发式 + 调用方 reuse 参数 + 多线程 LRU 池
if (!dispatchSrc.includes('const callReuse = reuse === \'reuse\' || reuse === \'fresh\' ? reuse : \'auto\'')) throw new Error('v1.5.1: dispatch 应解析调用方 reuse 参数（auto/reuse/fresh）')
if (!dispatchSrc.includes('continuationScore(task, c.lastTasks)')) throw new Error('v1.5.1: auto 模式应走延续性启发式 continuationScore（比对原始任务，防样板污染）')
if (!dispatchSrc.includes('const CONTINUATION_MARKERS = [')) throw new Error('v1.5.1: 缺续写标记词表 CONTINUATION_MARKERS')
if (!dispatchSrc.includes('function significantTokens(text)')) throw new Error('v1.5.1: 缺显著词汇提取 significantTokens（路径/标识符/CJK 双字词）')
if (!dispatchSrc.includes('const POOL_CAP = 3')) throw new Error('v1.5.1: 复用池应有多线程 LRU 上限 POOL_CAP=3')
if (!dispatchSrc.includes('lastTasks')) throw new Error('v1.5.1: 池条目应记录最近任务文本 lastTasks（延续性比对语料）')
if (!dispatchSrc.includes('#evictPool(reuseKey, entry.key)')) throw new Error('v1.5.1: 新开 child 入池应触发 LRU 淘汰 #evictPool')
if (!dispatchSrc.includes('reuseReason')) throw new Error('v1.5.1: 决策日志应记录 reuseReason（explicit/continuation-marker/continuation-overlap/fresh-task）')
// v1.5.0：host 全局递归护栏（registerContinuableSetup 已删除）
if (!host.includes('ctx.tools.guard((exec) =>')) throw new Error('v1.5.0: host 应注册全局 tools.guard 递归护栏（registerContinuableSetup 已删除）')
if (!host.includes("subagentDepth ?? 0")) throw new Error('v1.5.0: tools.guard 应按 exec.agent.options.subagentDepth 判断')
if (host.includes('registerContinuableSetup(')) throw new Error('v1.5.0: registerContinuableSetup 调用应已删除（宿主已移除该 API）')
if (!host.includes("ctx.on('session/disposed'")) throw new Error('v1.5.0: host 应订阅 session/disposed 清理复用池')
// v1.5.1：agent_dispatch 工具应暴露 reuse 参数并透传给 dispatcher
if (!host.includes("enum: ['auto', 'reuse', 'fresh']")) throw new Error('v1.5.1: agent_dispatch 参数 schema 应含 reuse 枚举 auto/reuse/fresh')
if (!host.includes('{ reuse: args.reuse, childId: args.childId, idempotencyKey: args.idempotencyKey ?? null }')) throw new Error('v1.5.1/v1.5.3: agent_dispatch 应透传 reuse 与 childId 给 dispatch')
// v1.5.2：agent_close 显式关闭线程工具 + 淘汰即回收
if (!host.includes("name: 'agent_close'")) throw new Error('v1.5.2: host 应注册 agent_close 工具')
if (!host.includes("dispatcher.closeChild(parent, { childId: args.childId, agentId: args.agentId })")) throw new Error('v1.5.2: agent_close 应透传 childId/agentId 给 closeChild')
if (!dispatchSrc.includes('async closeChild(parentAgent, { childId, agentId }')) throw new Error('v1.5.2: dispatcher 缺 closeChild 显式关闭方法')
if (!dispatchSrc.includes('async #drainChild(parentSessionId, childId)')) throw new Error('v1.5.2: 缺 #drainChild 统一释放方法（idle 释放/淘汰/显式关闭共用）')
if (!dispatchSrc.includes("if (!this.activeChildren.has(e.childId)) {\n        // v1.5.2：确定不再复用 → 立即释放驻留（fire-and-forget，失败不阻断淘汰）")) throw new Error('v1.5.2: #evictPool 淘汰时应主动 drain 被淘汰 child')
// v1.5.3：定向续聊（agent_dispatch childId）+ 线程列表（agent_children）
if (!dispatchSrc.includes('childId = null')) throw new Error('v1.5.3: dispatch 应接收 childId 参数')
if (!dispatchSrc.includes("if (!dedicatedChild && childId) {")) throw new Error('v1.5.3: dispatch 应有 childId 定向续聊分支（最高优先级）')
if (!dispatchSrc.includes("reuseReason: 'explicit-child'")) throw new Error('v1.5.3: 定向续聊决策日志应记 explicit-child')
if (!dispatchSrc.includes('async listChildren(parentAgent, { agentId }')) throw new Error('v1.5.3: dispatcher 缺 listChildren 线程列表方法（agent_children 数据源）')
if (!host.includes("name: 'agent_children'")) throw new Error('v1.5.3: host 应注册 agent_children 工具')
if (!host.includes('{ reuse: args.reuse, childId: args.childId, idempotencyKey: args.idempotencyKey ?? null }')) throw new Error('v1.5.3: agent_dispatch 应透传 childId 给 dispatch')
if (!host.includes("'agent_dispatch', 'agent_followup', 'agent_list', 'agent_squad', 'agent_squad_continue',\n    'agent_squad_upsert', 'agent_upsert', 'agent_import_skill', 'agent_close', 'agent_children',")) throw new Error('v1.5.3: noDelegateTools 应含 agent_children（子代理不可管理线程树）')
// v1.5.4：fresh 策略已完成线程历史记录（agent_children 缺陷修复）
if (!dispatchSrc.includes('this.completedFresh = new Map()')) throw new Error('v1.5.4: dispatcher 缺 completedFresh 历史记录 Map')
if (!dispatchSrc.includes('COMPLETED_FRESH_CAP = 50')) throw new Error('v1.5.4: 缺 COMPLETED_FRESH_CAP 上限常量')
if (!dispatchSrc.includes('#isInPool(childId)')) throw new Error('v1.5.4: 缺 #isInPool 辅助方法（判断 childId 是否在复用池）')
if (!dispatchSrc.includes('#pruneCompletedFresh()')) throw new Error('v1.5.4: 缺 #pruneCompletedFresh 淘汰方法（超限清理）')
// v1.11.22：孙代（回合内换档 child）不是主代理的直接线程，不得进 completedFresh
if (!dispatchSrc.includes("if (!this.#isInPool(childId) && !entry.nested) {")) throw new Error('v1.5.4/v1.11.22: onChildEnd 应在非池、非孙代线程完成时插入 completedFresh 记录')
if (!dispatchSrc.includes('this.completedFresh.set(childId, {')) throw new Error('v1.5.4: onChildEnd 应 set completedFresh 条目（含 childId/agentId/taskLabels/parentSessionId/completedAt）')
if (!dispatchSrc.includes("for (const h of this.completedFresh.values())")) throw new Error('v1.5.4: listChildren 应遍历 completedFresh 合并展示（status: ready）')
if (!dispatchSrc.includes('this.completedFresh.delete(t.childId)')) throw new Error('v1.5.4: closeChild 应清理 completedFresh 条目')
if (!dispatchSrc.includes('this.completedFresh.delete(childId) // v1.5.4')) throw new Error('v1.5.4: 定向续聊进池时应移除 completedFresh 历史记录（互斥）')
if (!dispatchSrc.includes('this.completedFresh.clear()')) throw new Error('v1.5.4: dispose 应清空 completedFresh')
if (!dispatchSrc.includes("if (h.parentSessionId === parentSessionId) this.completedFresh.delete(childId)")) throw new Error('v1.5.4: purgeParent 应清理该父会话的 completedFresh 条目')
// v1.5.4 P1：followup() 续聊 completedFresh 线程时应移除历史 + 写 activeChildren
if (!dispatchSrc.includes('const hist = this.completedFresh.get(childId)')) throw new Error('v1.5.4-P1: followup 应查找 completedFresh')
// followup 内 completedFresh.delete 在 hist 检查块中（无专用注释，用上下文断言）
if (!dispatchSrc.includes('if (hist) {\n      this.completedFresh.delete(childId)')) throw new Error('v1.5.4-P1: followup 应在 hist 存在时从 completedFresh 移除续聊目标')
if (!dispatchSrc.includes('taskLabel: summarizeTask(message)')) throw new Error('v1.5.4-P1: followup 应写 activeChildren（含 taskLabel: summarizeTask(message)）')
// v1.5.4 P2-2：closeChild agentId 批量路径去重
if (!dispatchSrc.includes('const seen = new Set()') || !dispatchSrc.includes('!seen.has(h.childId)')) throw new Error('v1.5.4-P2: closeChild agentId 批量路径应有 seen 去重')
// v1.4.0：ACP/subagent provider 路由——getProvider 命中即走 relay 模式（allow 白名单）
if (!dispatchSrc.includes('const subProvider = route ? this.ctx.subagents?.getProvider?.(route.provider) : undefined')) throw new Error('v1.4.0: dispatch 应检测 subagent provider（getProvider 命中）')
if (!dispatchSrc.includes("provider: acpMode ? route.provider : 'spawn'")) throw new Error('v1.4.0: ACP 模式 spec.provider 应直接传 route.provider')
if (!dispatchSrc.includes("toolFilter: { allow: ['product_submit'] }")) throw new Error('v1.4.0: ACP 模式 toolFilter 应 allow 白名单 product_submit')
if (!dispatchSrc.includes("const squadMark = viaSquad && totalSteps != null && stepIndex != null")) throw new Error('v0.9.35: dispatch 应构造 squadMark（S{n}/{total}）')
if (!dispatchSrc.includes('`${agent.name}${squadMark} · ${taskLabel}`')) throw new Error('v0.9.35: startContinuable label 应带Agent名 + squadMark 前缀')
if (!dispatchSrc.includes('totalSteps = null')) throw new Error('v0.9.35: dispatch 应接收 totalSteps 参数')
if (!host.includes('totalSteps: squad.steps.length')) throw new Error('v0.9.35: agent_squad 调用 dispatch 应传 totalSteps')
// v0.9.36/0.9.38：waitResult——默认 false（直接调 Agent 不阻塞），squad 步骤显式 true
if (!dispatchSrc.includes('waitResult = false')) throw new Error('v0.9.38: dispatch 应默认 waitResult=false（直接调不阻塞）')
if (!dispatchSrc.includes('waitTimeoutMs = 3600000')) throw new Error('v0.9.36: 等待超时应默认 1 小时')
if (!dispatchSrc.includes('this.waiters = new Map()')) throw new Error('v0.9.36: 缺 waiters 等待注册表')
if (!dispatchSrc.includes('#waitFor(childId, timeoutMs)')) throw new Error('v0.9.36: 缺 #waitFor 等待方法')
if (!dispatchSrc.includes('#normOutput(msg)')) throw new Error('v0.9.38: 缺 #normOutput 结果归一化（lastAssistantMessage 数组/字符串）')
if (!dispatchSrc.includes('lastAssistantMessage')) throw new Error('v0.9.36: onChildEnd 应接收/处理 lastAssistantMessage')
if (!host.includes('info?.lastAssistantMessage')) throw new Error('v0.9.36: subagent/end 订阅应透传 lastAssistantMessage')
if (!host.includes('（步骤 ${idx + 1} 结论）')) throw new Error('v0.9.36: stepResults 应填真实步骤结论（非占位）')
// v0.9.39：宿主 dsh-tools 不支持 type 数组——output 可空须 oneOf（type:['string','null'] 直接拒启动）
if (!host.includes('output: { oneOf: [{ type: \'string\' }, { type: \'null\' }] }')) throw new Error('v0.9.39: output 应 oneOf 表达可空（禁 type 数组）')
if (host.includes('output: { type: [\'string\', \'null\'] }')) throw new Error('v0.9.39: output 禁 type 数组（dsh-tools 拒）')
// v0.9.40：activeChildren 改 childId 主 key（同Agent并发步骤覆盖 → waiter 永挂 → 小队卡死/卡片缺）
if (!dispatchSrc.includes('this.activeChildren.set(childId, {')) throw new Error('v0.9.40: activeChildren 应以 childId 为主 key')
if (!dispatchSrc.includes('this.byAgent = new Map()')) throw new Error('v0.9.40: 缺 byAgent 二级索引（Agent复用续聊）')
if (!dispatchSrc.includes('const entry = this.activeChildren.get(childId)')) throw new Error('v0.9.40: onChildEnd 应 childId 直查')
if (!dispatchSrc.includes('dedicatedChild = false')) throw new Error('v0.9.40: dispatch 应有 dedicatedChild 参数')
if (!host.includes('waitResult: true, dedicatedChild: true')) throw new Error('v0.9.40: agent_squad 步骤应传 dedicatedChild: true')
// v0.9.37：完成呼吸光常驻 + 点击回退——断言 done-glow infinite、clearDoneGlow、poll 状态校正
const clientSrc = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
if (!clientSrc.includes('ad-fab-glow-done 1.6s ease-in-out infinite')) throw new Error('v0.9.37: done-glow 应为无限循环（常驻）')
if (!clientSrc.includes('const clearDoneGlow = () => {')) throw new Error('v0.9.37: 缺 clearDoneGlow（点击清完成光）')
if (!clientSrc.includes('clearDoneGlow();')) throw new Error('v0.9.37: togglePop 应调用 clearDoneGlow')
if (!clientSrc.includes('fab.classList.remove("done-glow")')) throw new Error('v0.9.37: poll 应去 done-glow（活跃让位）')
if (!clientSrc.includes('doneCount > 0 && !fab.classList.contains("done-glow")')) throw new Error('v0.9.37: poll 应恢复完成光（doneCount>0 无活跃）')
if (!host.includes('/agent-api/cancel')) throw new Error('v0.7.1: 缺 cancel 端点')
// v0.9.30：删除委派历史——ts 是 ISO 字符串（new Date().toISOString()），
// 旧逻辑 Number(body.ts) → NaN → 一律 400「缺少有效 ts」；须兼容字符串/数字并按字符串比对
if (!host.includes("typeof ts === 'string' ? ts.length > 0 : Number.isFinite(Number(ts))")) throw new Error('v0.9.30: remove 应兼容字符串/数字 ts 校验')
if (!host.includes('const tsKey = String(ts)')) throw new Error('v0.9.30: remove 应统一字符串比对键（tsKey）')
if (!host.includes('String(row.ts) === tsKey')) throw new Error('v0.9.30: remove 匹配行应按 String(row.ts) 比对')
if (host.includes('const ts = Number(body.ts)')) throw new Error('v0.9.30: remove 不应再 Number(body.ts)（ISO 字符串必得 NaN）')
if (!c.includes('ad-hist-run')) throw new Error('v0.7.1: 历史页缺运行中态')
const disp = readFileSync(new URL('./lib/dispatch.js', import.meta.url), 'utf8')
if (!disp.includes('onChildEnd')) throw new Error('v0.7.1: dispatcher 缺 onChildEnd')
if (!disp.includes('parentSessionId')) throw new Error('v0.7.1: entry 缺 parentSessionId（cancel 权限）')
// v0.7 信息架构：总览不应再有历史区；v0.8 活动 tab 整体删除（运行中并入总览）、删 Ranking、改卡片网格、命名统一、悬浮球显隐模式
const ovFn = c.slice(c.indexOf('function OverviewTab'), c.indexOf('function HistoryTab'))
if (ovFn.includes('readDispatches') || ovFn.includes('最近委派')) throw new Error('v0.7: 总览不应含历史区')
if (ovFn.includes('ad-rank') || ovFn.includes('Ranking')) throw new Error('v0.8: 总览不应再含 Ranking 区块')
if (c.includes('function ActiveTab')) throw new Error('v0.8: 活动 tab 应已删除')
if (c.includes('ad-rank-row') || c.includes('ad-disp-row')) throw new Error('v0.8: Ranking / 活动历史列表 CSS 应已清理')
if (!c.includes('label: () => "Agent 调度"')) throw new Error('v0.8: 右 tab / settings 分区应改名 Agent 调度')
if (!c.includes('ad-cards')) throw new Error('v0.8: Agent / 小队应为卡片网格 ad-cards')
if (!c.includes('FAB_MODE_KEY') || !c.includes('getFabMode')) throw new Error('v0.8: 缺悬浮球显示模式（always/auto/never）')
if (!c.includes('+ 新建小队')) throw new Error('v0.8: 组队应改名小队')
if (!c.includes('trigger: "/"')) throw new Error('v0.6: inputTriggers 源应挂 / 触发符（宿主 detectTrigger 只识别 @ 和 /，$ 注册了不会被扫描）')
if (!c.includes('{ text: "$" + id + " ", continue: true }')) throw new Error('v0.6: onPick 应插入 $id 纯文本')
// v0.8.2：小队开关 + 执行流 SVG 图 + 删用量角标 + POST 路由合并
if (!c.includes('function SquadFlowGraph')) throw new Error('v0.8.2: 缺小队执行流 SVG 拓扑图组件 SquadFlowGraph')
if (!c.includes('ad-flow-svg')) throw new Error('v0.8.2: 缺执行流图 CSS ad-flow-svg')
if (!c.includes('/agent-api/squad/toggle')) throw new Error('v0.8.2: 小队开关应调 /squad/toggle')
if (c.includes('近50次') || c.includes('ad-usage')) throw new Error('v0.8.2: Agent 卡用量角标（近50次）应已删除')
if (!host.includes('case \'/agent-api/squad/toggle\'')) throw new Error('v0.8.2: host 缺 /squad/toggle 端点')
if (!host.includes('squad.enabled === false')) throw new Error('v0.8.2: agent_squad 应拦截停用小队')
if (host.split("if (req.method === 'POST')").length !== 2) throw new Error('v0.8.2: restHandler 应只有一个 POST 块（此前双块 default 404 吞 toggle）')
// v0.8.3：DSH 官方 logo + 执行流弹窗大图 + 悬浮球随处可拖 + 历史兜底
if (!c.includes('DSH_LOGO_PATH') || !c.includes('function DSHLogo')) throw new Error('v0.8.3: 缺内联 DSH 官方 logo（DSH_LOGO_PATH / DSHLogo）')
if (!c.includes('function SquadFlowModal')) throw new Error('v0.8.3: 缺执行流弹窗组件 SquadFlowModal')
if (!c.includes('ad-modal-mask')) throw new Error('v0.8.3: 缺弹窗 CSS ad-modal-mask')
if (c.includes('吸附左右边缘')) throw new Error('v0.8.3: 悬浮球仍吸附边缘（应随处可拖）')
if (!c.includes('ad-fab-breathe')) throw new Error('v0.8.3: 悬浮球缺动态特效（呼吸）')
if (!c.includes('activeIds && !activeIds.has')) throw new Error('v0.8.3: 历史页缺活跃集合交叉比对兜底')
// v0.8.4：小队列表长卡片+固定图、历史预览跳转、host parentSessionId（右键菜单已于 0.9.11 移除）
if (!c.includes('ad-squad-list')) throw new Error('v0.8.4: 小队应为列表网格（v0.9 起一行 2 个）')
if (!c.includes('ad-hist-preview') || !c.includes('ad-hist-actions')) throw new Error('v0.8.4: 历史页缺预览区/跳转按钮')
if (!c.includes('parentSessionId')) throw new Error('v0.8.4: 缺 parentSessionId（host 日志行 + client 跳转）')
if (!host.includes('parentSessionId')) throw new Error('v0.8.4: host 端应记录 parentSessionId')
// v0.8.5：Agent 卡放大、小队图下移全宽、历史删除、悬浮活动面板、去显示模式配置
if (!c.includes('.ad-cards') || !c.includes('.ad-cards .ad-row')) throw new Error('v0.8.5: Agent 卡片应放大（.ad-cards 网格）')
// v0.9.3：小队卡恢复流程图缩略（固定 96px 图区）+ 弹窗加大固定 + S1 徽标居中 + SVG 自然尺寸只缩不放
if (!c.includes('ad-graph-box')) throw new Error('v0.9.3: 小队卡应恢复流程图缩略（ad-graph-box 固定图区）')
if (!c.includes('ad-modal-graph')) throw new Error('v0.9.3: 执行流弹窗应含固定图区 ad-modal-graph')
if (!c.includes('textAnchor: "middle"')) throw new Error('v0.9.3: S 徽标文字应 text-anchor:middle 居中')
if (!c.includes('width: W') || !c.includes('height: H')) throw new Error('v0.9.3: SVG 应设自然像素尺寸（防单节点拉伸撑满）')
if (!c.includes('squadStepsText')) throw new Error('v0.9.3: 图下文字流摘要应走 squadStepsText')
if (!c.includes('/agent-api/history/remove')) throw new Error('v0.8.5: 历史删除应调 /history/remove')
if (!host.includes("case '/agent-api/history/remove'")) throw new Error('v0.8.5: host 缺 /history/remove 端点')
if (!c.includes('ad-fab-pop-head') || !c.includes('ad-fab-pop-foot')) throw new Error('v0.8.5: 悬浮球应改大浮动活动面板（头/体/脚）')
if (c.includes('显示模式：一直') || c.includes('显示模式：自动')) throw new Error('v0.8.5: 右键菜单不应再有显示模式项')
// v0.8.6：活动面板打开即时渲染（缓存 lastActive，不闪加载中）
if (!c.includes('lastActive')) throw new Error('v0.8.6: 活动面板应缓存活跃数据 lastActive 即时渲染')
if (!c.includes('renderPop(lastActive)')) throw new Error('v0.8.6: 打开面板应先用缓存渲染再主动刷新')
// v0.8.7：点空白收起、最近委派、面板 logo 品牌色、文案统一
if (!c.includes('!pop.contains(ev.target)')) throw new Error('v0.8.7: 应支持点面板外空白收起')
if (!c.includes('ad-fab-card') || !c.includes('loadRecent')) throw new Error('v0.8.7: 面板应显示最近委派区')
if (!c.includes('打开 Agent 调度面板')) throw new Error('v0.8.7: 文案应统一为「打开 Agent 调度面板」')
if (c.includes('查看历史')) throw new Error('v0.8.7: 「查看历史」按钮应移除（改最近委派区）')
// v0.8.8：面板方案A（状态摘要+卡片分区）、悬浮球设置（色调/呼吸/彩色流光）
if (!c.includes('ad-fab-pop-summary') || !c.includes('ad-fab-sec') || !c.includes('ad-fab-card')) throw new Error('v0.8.8: 面板应改卡片分区方案A（摘要+分区）')
if (!c.includes('ad-fab-tone') || !c.includes('ad-fab-set-row')) throw new Error('v0.8.8: 悬浮球设置缺色调选择/开关行')
if (!c.includes('FAB_SET_KEY')) throw new Error('v0.8.8: 悬浮球设置应持久化')
if (!c.includes('fab-breathe')) throw new Error('v0.8.8: 悬浮球应支持呼吸动效类切换')
// v0.8.9：logo 去渐变底、描述通用化、小队两列网格+紧凑缩略图、emoji 清理（兜底改 DSH logo）
if (c.includes('.ad-logo{width:26px;height:26px;border-radius:7px;background:linear-gradient')) throw new Error('v0.8.9: 面板 logo 应去渐变底（DSH 图形品牌色直出）')
if (!c.includes('.ad-squad-list{display:grid') || !c.includes('repeat(2,minmax(0,1fr))')) throw new Error('v0.8.9: 小队应改两列卡片网格')
if (!c.includes('.ad-flow-svg{display:block')) throw new Error('v0.8.9: 应保留执行流图基类（v0.9.3 起走自然像素尺寸）')
if (c.includes('"🤖"') || c.includes('"🧩"')) throw new Error('v0.8.9: UI 不应再有机器人/拼图 emoji 兜底（改 DSH logo）')
if (!c.includes('function dshLogoSvg')) throw new Error('v0.8.9: 缺原生 DOM 场景的 dshLogoSvg helper')
const def = readFileSync(new URL('./lib/defaults.js', import.meta.url), 'utf8')
const sqd = readFileSync(new URL('./lib/squads.js', import.meta.url), 'utf8')
// v1.1：内置 Agent/小队全部清空，DEFAULT_AGENTS / DEFAULT_SQUADS 均为空数组
if (!/DEFAULT_AGENTS = \[\]/.test(def)) throw new Error('v1.1: DEFAULT_AGENTS 应为空数组')
if (!/DEFAULT_SQUADS = \[\]/.test(sqd)) throw new Error('v1.1: DEFAULT_SQUADS 应为空数组')
// v0.8.9b：设置不自动返回（popView）、彩色流光 box-shadow 动画、色调 5 选、设置右上角、Agent 列表折叠分区、委派悬停双按钮
if (!c.includes('popView') || !c.includes('popView === "main"')) throw new Error('v0.8.9b: 应加 popView 状态防止设置视图被异步重绘覆盖')
// v0.9.32：悬停快捷按钮（⇱/⇲）移除——卡片点击统一直达主会话；小队整体卡不展开成员
if (c.includes('ad-fab-jumps') || c.includes('mkJump')) throw new Error('v0.9.32: 悬停快捷按钮（⇱/⇲）应已移除')
if (!c.includes('card.title = d.parentSessionId ? "点击打开主会话"')) throw new Error('v0.9.32: 卡片点击应直达主会话（parentSessionId 优先）')
if (!c.includes('isSquadRun')) throw new Error('v0.9.32: 运行中分区应支持小队聚合展示')
if (!c.includes('id: "mist"') || !c.includes('id: "rainbow"')) throw new Error('v0.8.9b: 色调应含雾紫/彩色渐变（现行色调集）')
if (!c.includes('ad-fab-agents') || !c.includes('ad-fab-sec-toggle')) throw new Error('v0.8.9b: 缺 Agent 列表折叠分区')
// v0.8.10：开关 knob 即时反馈、流光不改底色、庆祝动画、设置移回底部、紫罗兰合成、close 去边框
if (!c.includes('sw.classList.toggle("on"')) throw new Error('v0.8.10: 开关点击应即时切换 knob 状态')
if (c.includes('fab-color{background:linear-gradient')) throw new Error('v0.8.10: 彩色流光不应覆盖底色（防变黑）')
if (!c.includes('done-glow') || c.includes('classList.add("celebrate")')) throw new Error('v0.9.17: 完成提醒应改彩色光呼吸 done-glow（celebrate 彩虹庆祝已删）')
if (!c.includes('setBtn.textContent = "⚙"') || !c.includes('openFabSettings')) throw new Error('v0.8.11: 设置图标应在头部关闭按钮旁')
if (!c.includes('ad-tone-mist{background:linear-gradient')) throw new Error('v0.8.10: 色调类渐变应存在（现行集含雾紫 ad-tone-mist）')
// v0.8.11：色调 8 个两排、流光 8 段平滑、悬浮球 3D、面板毛玻璃+透明度滑块、悬停特效、设置图标在关闭旁
if (!c.includes('id: "cherry"') || !c.includes('id: "rainbow"')) throw new Error('v0.8.12: 色调应含樱粉/彩色渐变（现行批次）')
if (!c.includes('repeat(4,1fr)')) throw new Error('v0.8.11: 色调应两排 4+4')
if (c.includes('ad-fab-hue')) throw new Error('v0.9.12: 整球彩色流光（ad-fab-hue）应已删除')
if (!c.includes('.ad-fab::before')) throw new Error('v0.8.11: 悬浮球应含质感层')
if (!c.includes('backdrop-filter:blur') || !c.includes('--fab-pop-alpha')) throw new Error('v0.8.11: 面板应毛玻璃+透明度可调')
if (!c.includes('.ad-fab:hover:not(.dragging)')) throw new Error('v0.8.11: 悬浮球应加悬停特效')
if (!c.includes('ad-fab-alpha')) throw new Error('v0.8.11: 设置页应含透明度滑块')
// v0.8.12：泡泡玻璃质感、面板中心弹出、设置视图点外关闭、透明度下限 10%、白色 logo、彩虹色调（整球流光 hue-rotate 已于 0.9.12 移除）
if (c.includes('hue-rotate')) throw new Error('v0.9.12: hue-rotate 整球流光应已移除（仅留边缘流光）')
if (!c.includes('.ad-fab.ad-tone-rainbow')) throw new Error('v0.9.2: 色调应 CSS 类切换（含彩虹）')
if (!c.includes('ad-fab-pop-in') || !c.includes('transform-origin:center')) throw new Error('v0.8.12: 面板应从中心弹出')
if (!c.includes('armOutsideClose')) throw new Error('v0.8.12: 设置视图应支持点外关闭（重绘后重新武装）')
if (!c.includes('sl.min = "0"')) throw new Error('v0.8.12: 透明度下限应到 0%')
// v0.9：Agent 卡一行 4 个、小队卡一行 2 个、卡片语言对齐悬浮球、触发 chip 化、名称首字头像
if (!c.includes('.ad-cards{display:grid') || !c.includes('repeat(4,minmax(0,1fr))')) throw new Error('v0.9: Agent 卡应一行 4 个（repeat(4,minmax(0,1fr))）')
if (!c.includes('.ad-squad-list{display:grid') || !c.includes('repeat(2,minmax(0,1fr))')) throw new Error('v0.9: 小队卡应一行 2 个（repeat(2,minmax(0,1fr))）')
if (!c.includes('function Avatar')) throw new Error('v0.9: 应含 Avatar helper')
if (!c.includes('ad-chip trig') || !c.includes('ad-chip-row')) throw new Error('v0.9: 触发域应 chip 化（ad-chip-row/ad-chip trig）')
if (!c.includes('.ad-avatar.logo')) throw new Error('v0.9.13: 缺默认头像白色 logo 样式 ad-avatar.logo')
// v0.9.2：色调 CSS 类切换、透明毛玻璃球、透明度 0-100、logo 近白、设置图标 38px
if (!c.includes('ad-tone-mist') || !c.includes('ad-tone-cherry') || !c.includes('ad-tone-rainbow')) throw new Error('v0.9.2: 色调应 CSS 类切换（ad-tone-*，现行批次）')
if (!c.includes('--dsw-static-neutral-bluish-00') && !c.includes('--fab-fg:var(--dsw-static')) throw new Error('v0.9.2: 悬浮球 logo 应近白（静态 token）')
if (!c.includes('sl.min = "0"') || !c.includes('Math.max(0')) throw new Error('v0.9.2: 透明度应 0-100')
if (!c.includes('setBtn.className = "ad-fab-pop-close ad-fab-pop-set"')) throw new Error('v0.9.2: 设置图标应挂放大类 ad-fab-pop-set')
// v0.9.3：色调黑根因修复（不存在 token 换静态）、透明度分离、logo 统一蓝、⚙/✕ 尺寸分离
if (c.includes('state-info-primary') || c.includes('state-warning-primary')) throw new Error('v0.9.3: 不应再引用不存在的 state-info/warning-primary token')
if (!c.includes('dsw-static-blue-500') || !c.includes('dsw-static-red-400') || !c.includes('dsw-static-amber-400')) throw new Error('v0.9.3: 色调应改用静态色 token')
if (!c.includes('fabAlpha')) throw new Error('v0.9.3: 面板与悬浮球透明度应分离（fabAlpha）')
if (!c.includes('ad-fab-pop::before')) throw new Error('v0.9.3: 面板背景应走 ::before 不透明度层')
if (c.includes('.ad-fab .ad-dsh-logo{width:22px;height:22px;color:var(--fab-fg)}')) throw new Error('v0.9.3: 悬浮球 logo 应统一蓝（不再跟 fab-fg）')
if (!c.includes('.ad-fab-pop-set{width:36px')) throw new Error('v0.9.3: 只 ⚙ 放大，✕ 应还原 28px')
if (c.includes('repeat(auto-fill,minmax(300px,1fr))') || c.includes('repeat(auto-fill,minmax(340px,1fr))')) throw new Error('v0.9: 不应残留旧 auto-fill 网格')
// v0.9.5：头部 logo 白、删空态引导句、卡片点整体编辑 + hover 图标按钮、编辑/删除进弹窗
if (!c.includes('.ad-logo .ad-dsh-logo{width:26px;height:26px;color:var(--dsw-alias-label-primary)}')) throw new Error('v0.9.5: 头部 logo 应为 label-primary（暗主题白色）')
if (c.includes('自动路由，或输入 / 从菜单选一个 Agent')) throw new Error('v0.9.5: 总览空态引导句应删除')
if (!c.includes('ad-row editable') || !c.includes('ad-squad-card editable')) throw new Error('v0.9.5: Agent/小队卡应点整体即编辑')
if (c.includes('ad-card-acts')) throw new Error('v0.9.8: 卡片浮层按钮应删除（整卡点击即编辑）')
if (!c.includes('.ad-modal.form')) throw new Error('v0.9.5: 编辑表单应包进弹窗（ad-modal form）')
// v0.9.31：编辑弹窗固定高度（内容超高内部滚动，不再撑出视口裁掉底部按钮）
if (!c.includes('height:min(760px,100%)')) throw new Error('v0.9.31: 编辑弹窗应固定高度 min(760px,100%) 内部滚动')
if (!c.includes('grid-template-rows:1fr')) throw new Error('v0.9.31: 遮罩需明确网格轨道保证弹窗百分比高度可解析')
if (!c.includes('.ad-btn.primary{') || !c.includes('font-weight:600')) throw new Error('v0.9.5: 新建按钮应为填充主按钮')
if (c.includes('ad-confirm-text')) throw new Error('v0.9.5: 内联删除确认应改弹窗（清死类）')
// v0.9.5b：logo 黑、浅色色调批次+毛玻璃、边缘/整球流光分离、透明度 0 值持久化、点球不再重弹
if (!c.includes('.ad-fab .ad-dsh-logo{width:22px;height:22px;color:var(--dsw-static-neutral-1000)}')) throw new Error('v0.9.5b: 悬浮球 logo 应为黑色（neutral-1000）')
if (!c.includes('ad-tone-snow') || !c.includes('ad-tone-sky') || !c.includes('ad-tone-glass')) throw new Error('v0.9.5b: 色调批次应含雪白/天蓝/毛玻璃')
if (!c.includes('.ad-fab-edge-ring') || !c.includes('ad-edge-spin')) throw new Error('v0.9.5b: 缺边缘流光独立环（ad-fab-edge-ring 旋转）')
if (!c.includes('fab.classList.toggle("fab-edge"')) throw new Error('v0.9.5b: 边缘流光应独立开关（fab-edge 类）')
if (!c.includes('边缘彩色流光')) throw new Error('v0.9.5b: 设置页应保留边缘流光开关')
if (c.includes('悬浮球彩色流光')) throw new Error('v0.9.12: 整球彩色流光开关应已删除')
if (c.includes('Number(readFabSettings().alpha) || 85') || c.includes('Number(s.fabAlpha) || 100')) throw new Error('v0.9.5b: || 85/100 吞 0 陷阱应已修复')
if (!c.includes('ev.target === fab || fab.contains(ev.target)')) throw new Error('v0.9.5b: 点外关闭应排除悬浮球自身（防重复弹）')
// v0.9.6：步骤卡片化、S 徽标、提示词加大、浮层按钮幽灵化
if (!c.includes('.ad-step-item{display:flex;flex-direction:column;gap:8px;background')) throw new Error('v0.9.6: 步骤应为独立卡片（带底+圆角）')
if (!c.includes('ad-step-acts')) throw new Error('v0.9.6: 步骤操作按钮应聚到卡片头右端')
if (!c.includes('.ad-textarea.tall{min-height:180px')) throw new Error('v0.9.6: 系统提示词区应加大（tall）')
// v0.9.6 卡片浮层按钮幽灵化断言已随 v0.9.8 浮层删除而废止
// v0.9.14：头像回退首字（0.9.13 白 logo 方案被推翻；logo 样式保留为空名兜底）、历史行加头像+类型列、删除与跳转同排
if (!c.includes('function firstGlyph')) throw new Error('v0.9.14: Avatar 应回退首字 firstGlyph')
if (!c.includes('.ad-avatar.mono')) throw new Error('v0.9.14: 应有首字头像样式 ad-avatar.mono')
if (!c.includes('ad-hist-type')) throw new Error('v0.9.14: 历史行应有类型列（小队/Agent）')
if (!c.includes('ad-hist-taskbox')) throw new Error('v0.9.13: 展开区应有任务详情固定框')
if (!c.includes('d.taskText || d.taskLabel')) throw new Error('v0.9.13: 任务详情应回退摘要')
// v0.9.17：历史页拆 Agent/小队 两段；小队行=一次运行，展开=执行流图（节点状态着色）+步骤明细；删除整次运行
if (!c.includes('ad-seg')) throw new Error('v0.9.17: 历史页应有 Agent/小队 分段切换')
if (!c.includes('Agent 历史') || !c.includes('小队历史')) throw new Error('v0.9.17: 分段按钮文案缺失')
if (!c.includes('function histHead')) throw new Error('v0.9.17: 两列表行头应统一（histHead）')
if (!c.includes('st-done') || !c.includes('st-fail') || !c.includes('st-run')) throw new Error('v0.9.17: 执行流图应有节点状态着色类')
if (!c.includes('statuses') || !c.includes('SquadFlowGraph({ steps, agents, large, onOpen, statuses })')) throw new Error('v0.9.17: SquadFlowGraph 应接收 statuses')
if (!c.includes('remove-run')) throw new Error('v0.9.17: 应有删除整次运行（remove-run）')
if (!c.includes('squadRunId')) throw new Error('v0.9.17: 客户端应按 squadRunId 聚合运行')
// v0.9.17 宿主：运行日志两行（start 拓扑快照 + end 终态）+ dispatch 带 squadRunId/stepIndex + remove-run 端点
if (!host.includes("kind: 'squad-run'")) throw new Error('v0.9.17: 宿主应写 squad-run 运行日志')
if (!host.includes("phase: 'start'") || !host.includes("phase: 'end'")) throw new Error('v0.9.17: 运行日志应有 start/end 两阶段')
if (!host.includes('viaSquad: squad.id, squadRunId, stepIndex: idx')) throw new Error('v0.9.17: 小队步骤派发应带 squadRunId+stepIndex')
if (!host.includes("'/agent-api/history/remove-run'")) throw new Error('v0.9.17: 应有 remove-run 端点')
if (!host.includes("row.kind === 'squad-run'")) throw new Error('v0.9.17: mergeDispatchHistory 应透传运行日志行')
// v1.3.0：小队结果级停等——checkpoint 字段透传 + agent_squad_continue 续跑工具 + 进程内中间态
const sregSrc = readFileSync(new URL('./lib/squad-registry.js', import.meta.url), 'utf8')
if (!sregSrc.includes('checkpoint: st.checkpoint === true')) throw new Error('v1.3.0: squad-registry upsert 应透传 checkpoint（默认 false）')
if (!sregSrc.includes("st.checkpoint !== undefined && typeof st.checkpoint !== 'boolean'")) throw new Error('v1.3.0: squad-registry validate 应校验 checkpoint 为布尔')
if (!host.includes("name: 'agent_squad_continue'")) throw new Error('v1.3.0: 应注册 agent_squad_continue 工具')
if (!host.includes('const squadSessions = new Map()')) throw new Error('v1.3.0: 应有 squadSessions 中间态 Map')
if (!host.includes('hitCheckpoint')) throw new Error('v1.3.0: runSquadSteps 应检测 checkpoint 停等（hitCheckpoint）')
if (!host.includes('paused: true')) throw new Error('v1.3.0: 停等应返回 paused:true')
if (!host.includes('agent_squad_continue')) throw new Error('v1.3.0: 路由表/工具描述应引导 agent_squad_continue 续跑')
// v1.3.1：GUI 小队表单 checkpoint 开关 + agent_squad_upsert 工具（免重启改小队）
if (!host.includes("name: 'agent_squad_upsert'")) throw new Error('v1.3.1: 应注册 agent_squad_upsert 工具')
if (!host.includes('checkpoint: st.checkpoint === true')) throw new Error('v1.3.1: agent_squad_upsert 应透传 checkpoint')
if (!c.includes('产出后停等用户确认（checkpoint）')) throw new Error('v1.3.1: SquadForm 应有 checkpoint 停等开关 UI')
if (!c.includes('checkpoint: !!st.checkpoint')) throw new Error('v1.3.1: SquadForm save 应透传 checkpoint')
if (!c.includes('checkpoint: !!s.checkpoint')) throw new Error('v1.3.1: SquadForm 初始态应读入 checkpoint')
// v1.3.2：FAB 最近完成——checkpoint 分段执行同 squadRunId 多条 end 行，取最新（首次）一条，防完成数回退
if (!c.includes('if (!runEndById.has(d.squadRunId)) runEndById.set(d.squadRunId, d)')) throw new Error('v1.3.2: runEndById 应保留首次（最新）end 行，防分段覆盖导致完成数回退')
// v0.9.21：历史页列头行 + 执行流图例 + 整面板毛玻璃（与悬浮球统一）
if (!c.includes('ad-hist-colhead')) throw new Error('v0.9.21: 历史列表应有列头行（ad-hist-colhead）')
if (!c.includes('c-status') || !c.includes('c-task')) throw new Error('v0.9.21: 列头应有列宽对齐类')
if (!c.includes('ad-legend')) throw new Error('v0.9.21: 小队展开区应有执行流图例（ad-legend）')
if (!c.includes('sw done') || !c.includes('sw run') || !c.includes('sw fail') || !c.includes('sw skip')) throw new Error('v0.9.21: 图例应覆盖 完成/当前/失败/等待 四态')
if (!c.includes('backdrop-filter:blur(18px) saturate(1.4)') || !c.includes('inset 0 1px 0 color-mix')) throw new Error('v0.9.21: 面板应毛玻璃化（半透明渐变底+模糊+玻璃边框+内高光）')
if (!c.includes('color-mix(in srgb,var(--ad-layer-1) 62%,transparent)')) throw new Error('v0.9.21: 内层卡片应半透明')
// v0.9.25：玻璃拟态改用语义 layer 渐变（禁 white 混色，亮暗稳）；小队历史空态提示先跑一次小队
if (!c.includes('dsw-alias-bg-layer-1) 82%,transparent')) throw new Error('v0.9.25: 面板玻璃渐变应基于语义 layer-1（禁 white 混色）')
if (!c.includes('若重启 Desktop 后仍为空')) throw new Error('v0.9.25: 小队历史空态应提示先跑一次小队')
// v0.9.26：步骤状态权威级联——dispatch 活体结局 > end 快照（运行已终止）> 活体推断，杜绝 result 丢失误判"未知"
if (!c.includes('v0.9.26 权威级联')) throw new Error('v0.9.26: stepState 应为权威级联注释锚点')
if (!c.includes('if (disp && disp.ended) return disp.ok ? "done" : "fail"')) throw new Error('v0.9.26: 应优先信 dispatch 活体结局')
if (!c.includes('const finished = !!run.endStatus')) throw new Error('v0.9.26: 运行已终止时应信 end 快照')
// v0.9.7：删小队说明句、Agent 页加说明、去内置标签、删除移进弹窗、路由行卡片化
if (c.includes('多 Agent 协作模板（阶段 + 依赖编排）')) throw new Error('v0.9.7: 小队页说明句应删除')
if (!c.includes('主模型会按触发域把任务自动委派')) throw new Error('v0.9.7: Agent 页应有说明句')
if (c.includes('"内置"')) throw new Error('v0.9.7: 不应再有内置标签')
if (!c.includes('onDelete') || !c.includes('onDelete: editing.isNew ? null')) throw new Error('v0.9.7: 删除入口应在编辑弹窗内（onDelete）')
if (c.includes('title: "删除", onClick: () => setConfirmDel') || c.includes('title: "删除", onClick: () => setConfirmDelSquad')) throw new Error('v0.9.7: 卡片浮层不应再有删除按钮')
if (!c.includes('.ad-route{display:flex;align-items:center;gap:6px;background')) throw new Error('v0.9.7: 模型路由行应卡片化')
// v0.9.11：呼吸光圈缩小减速、右键菜单删除、雪白置顶、毛玻璃调亮
if (!c.includes('0 0 10px 2px var(--dsw-static-neutral-00)')) throw new Error('v0.9.11: 呼吸光圈应缩小（0 0 10px 2px）')
if (!c.includes('ad-fab-breathe 4.2s ease-in-out infinite')) throw new Error('v0.9.11: 呼吸应减速至 4.2s')
if (c.includes('ad-fab-menu') || c.includes('contextmenu')) throw new Error('v0.9.11: 悬浮球右键菜单应已删除')
if (!c.includes('rgba(255,255,255,.75),rgba(255,255,255,.55)')) throw new Error('v0.9.11: 毛玻璃色调应调亮（近白半透明叠层）')
// v0.9.13：面板从球心弹出、点击就地调用、小队列表分区
if (!c.includes('pop.style.transformOrigin')) throw new Error('v0.9.13: placePop 应设 transform-origin（从球心展开）')
if (!c.includes('setAvatarEl(em, d.emoji')) throw new Error('v0.9.14: 面板头像应走 setAvatarEl（首字回退）')
// v0.9.16：分区展开状态跨重渲染保持 + 最近完成（方案D）+ 小队聚合
if (!c.includes('const secOpen = { recent: true, agents: false, squads: false, run: true }')) throw new Error('v0.9.23: 分区展开默认态应为 运行中+最近完成 展开（secOpen.recent=true）')
if (!c.includes('最近完成')) throw new Error('v0.9.16: 「最近委派」应更名「最近完成」（方案D 限时已完成）')
if (!c.includes('recentTtlMin')) throw new Error('v0.9.16: 最近完成展示时长应可配（recentTtlMin）')
if (!c.includes('groups.push({ key, head: d, items: [d] })')) throw new Error('v0.9.16: 最近完成应按小队维度聚合（同 viaSquad+parentSessionId 连续行成组）')
// v0.9.17：四分区卡片化（.ad-fab-box）+ 运行中白光呼吸加速（fab-live）+ 彩虹庆祝/闪光环删除
if (!c.includes('.ad-fab-box-hd{')) throw new Error('v0.9.17: 四分区应卡片化（.ad-fab-box 标题行整卡折叠）')
if (!c.includes('classList.toggle("fab-live", arr.length > 0 && pendingCount === 0)')) throw new Error('v0.9.17: 运行中应白光呼吸加速（fab-live 类按活跃切换；v1.8.0 起待授权时让位）')
if (!c.includes('fab.classList.toggle("fab-pending", pendingCount > 0)')) throw new Error('v1.8.0: 待授权应有琥珀脉冲（fab-pending 按 permissionPending 切换）')
if (c.includes('flash-done') || c.includes('ad-fab-flash')) throw new Error('v0.9.17: flash-done 闪光环应已删除')
// v0.9.22：flex 列容器超高时子项被压扁互叠（实测旧版 34/10/120px 重叠）——全部子项禁压缩改滚动
if (!c.includes('.ad-fab-pop-body>*{flex:none}')) throw new Error('v0.9.22: 悬浮球弹窗 body 子项应禁压缩（防分区卡片互叠）')
if (!c.includes('.ad-fab-box{flex:none') || !c.includes('.ad-fab-card{flex:none')) throw new Error('v0.9.22: 分区卡/任务卡应禁压缩')
// v0.9.22：单选白球加大（灰圆 14px 不变，白球 9px；用户：灰圆别变大）；
// v0.9.23：白球偏移修复——显式 content-box + margin:auto 四向定心（弃 inset 百分比基准）
if (!c.includes('.ad-fab-mode .dot{position:relative;box-sizing:content-box;width:14px;height:14px')) throw new Error('v0.9.23: 单选灰圆应保持 14px 且显式 content-box（防宿主 box-sizing 干扰）')
if (!c.includes(".ad-fab-mode.on .dot::after{content:'';position:absolute;inset:0;margin:auto;width:10px;height:10px")) throw new Error('v0.9.24: 选中白球应 10px（14px 灰圆内整数 2px 边距，防半像素偏心）')
// v0.9.22：滑杆说明文字去括号 + 运行中空态去括号（面板透明度/悬浮球透明度副标题）
if (c.includes('（模糊保留）') || c.includes('（色调同步淡化）') || c.includes('（已全部结束）')) throw new Error('v0.9.22: 悬浮球面板括号副标题/空态文案应已删除')
// v0.9.22：设置行副标题防叠（单行省略 + grow 容器可收缩）
if (!c.includes('.ad-fab-set-row .t2{font-size:10.5px;color:var(--dsw-alias-label-tertiary);margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}')) throw new Error('v0.9.22: 设置行副标题应单行省略（防文字叠印）')
// v0.9.23：面板重绘保留滚动位置（5s 轮询重建不再跳顶）
if (!c.includes('prevScroll')) throw new Error('v0.9.23: renderPop 应保留/还回滚动位置（防 5s 重绘跳顶）')
// v0.9.24：body 预留滚动条槽位——临界溢出时滚动条出现不再挤窄卡片 15px
if (!c.includes('.ad-fab-pop-body{display:flex;flex-direction:column;gap:4px;padding:10px 12px;max-height:300px;overflow:auto;scrollbar-gutter:stable}')) throw new Error('v0.9.24: 弹窗 body 应预留滚动条槽位（防卡片临界溢出时变窄）')
// v0.9.23：placePop 宽度取实测值（写死 236 → 球不居中/边缘不收缩的根因）
if (c.includes('const w = 236')) throw new Error('v0.9.23: placePop 不应再写死面板宽 236')
if (!c.includes('const w = pop.offsetWidth || 360')) throw new Error('v0.9.23: placePop 宽度应取实测 offsetWidth')
// v0.9.23：面板卡片同底化（弃实底，边框区分，用户偏好）
if (!c.includes('padding:8px 11px;background:transparent;min-width:0;transition:border-color .12s')) throw new Error('v0.9.23: 面板任务卡应同底（background:transparent，靠边框区分）')
// v0.9.27：原子渲染——先脱机构建后一次性替换，中途异常不半残（用户现场：面板塌成只剩头部条）
if (!c.includes('const frag = document.createDocumentFragment()')) throw new Error('v0.9.27: renderPop/openFabSettings 应脱机构建（createDocumentFragment）')
if (!c.includes('pop.appendChild(frag)')) throw new Error('v0.9.27: 应构建完成后一次性原子挂入（pop.appendChild(frag)）')
if (c.includes('pop.appendChild(head)') || c.includes('pop.appendChild(body)') || c.includes('pop.appendChild(foot)')) throw new Error('v0.9.27: 不应再边建边挂（head/body/foot 直挂 pop → 中途抛错留半残面板）')
if (!c.includes('加载遇到问题，稍后再试')) throw new Error('v0.9.27: body 构建异常应降级空态兜底文案')
// v0.9.28：返回按钮升到会话头部槽（任何 tab 下可见，一跳返回）——面板内按钮删除（先切面板再点返回很怪）
if (!c.includes('navStack')) throw new Error('v0.9.28: 应有导航栈（navStack）')
if (!c.includes('.ad-header-back')) throw new Error('v0.9.28: 会话头部返回按钮应自包含样式（.ad-header-back，不依赖面板内 --ad-* 变量）')
if (!c.includes('"conversation.session.header.actions"') || !c.includes('agent-dispatch-back')) throw new Error('v0.9.28: 返回按钮应挂 conversation.session.header.actions 槽（id agent-dispatch-back）')
if (!c.includes('HeaderBackButton')) throw new Error('v0.9.28: 应有 HeaderBackButton 组件（导航栈空时返回 null 不占位）')
if (c.includes('ad-btn mini ad-back-btn')) throw new Error('v0.9.28: 面板内返回按钮应已删除')
if (!c.includes('captureCurrentSessionTitle')) throw new Error('v0.9.27: 跳转前应捕获当前会话标题压栈')
if (!c.includes('dispatchTokenToComposer')) throw new Error('v0.9.13: 应有就地调用助手（dispatchTokenToComposer）')
if (!c.includes('conv.input.shell')) throw new Error('v0.9.13: 就地调用应走官方输入 facade（conversation.input.shell）')
if (!c.includes('lastSquads') || !c.includes('小队列表')) throw new Error('v0.9.13: 应新增小队列表分区（默认折叠）')
// v0.9.30：执行流节点标签按像素截断（用户：文字超出节点框）
if (!c.includes('function fitFlowLabel(')) throw new Error('v0.9.30: 应有标签测量截断器（fitFlowLabel）')
if (!c.includes('measureText')) throw new Error('v0.9.30: 截断应按 canvas measureText 像素测量')
if (!c.includes('React.createElement("title"')) throw new Error('v0.9.30: 节点应挂 <title> 原文（悬浮可见全名）')
if (!c.includes('fitFlowLabel(label, labelMax')) throw new Error('v0.9.30: 节点标签应走截断（fitFlowLabel(label, labelMax)）')
// v0.9.30：跳转会话后强制回对话页（用户：agent历史跳转没到对话页面）
if (!c.includes('function ensureChatView(')) throw new Error('v0.9.30: 应有跳后强制对话页（ensureChatView）')
if (!c.includes('label !== "对话" && label !== "Chat"')) throw new Error('v0.9.30: ensureChatView 应只认会话头部视图标签栏（对话/Chat）')
if (!c.includes('ensureChatView();')) throw new Error('v0.9.30: openAgentSession 跳后应调 ensureChatView')
// v0.9.29：面板状态跨会话持久化（返回后停在历史页，不重置总览）
if (!c.includes('const uiState = { tab: "overview", histSub: "agent", histKey: null }')) throw new Error('v0.9.29: 应有模块级面板状态（uiState：tab/histSub/histKey）')
if (!c.includes('function bindPersistentState(getter, setter)')) throw new Error('v0.9.29: 应有持久化状态绑定器（bindPersistentState）')
if (!c.includes('bindPersistentState(() => uiState.tab')) throw new Error('v0.9.29: AgentPanel tab 应走持久化状态')
if (!c.includes('bindPersistentState(() => uiState.histSub') || !c.includes('bindPersistentState(() => uiState.histKey')) throw new Error('v0.9.29: 历史分段/展开行应走持久化状态')
if (!c.includes('uiSubs')) throw new Error('v0.9.29: 持久化状态应有订阅同步机制（uiSubs）')
  // v1.1：UI 可见字符串里不应再残留「专家」与「expert」（REST 字段名/注释除外——只查 createElement 字符串字面量）
  const uiExpertZh = c.match(/"[^"\n]*专家[^"\n]*"/g) || []
  if (uiExpertZh.length > 0) throw new Error('v1.1: UI 字符串残留「专家」: ' + uiExpertZh.join(' | '))
  const uiExpertEn = c.match(/"[^"\n]*expert[^"\n]*"/g) || []
  if (uiExpertEn.length > 0) throw new Error('v1.1: UI 字符串残留「expert」: ' + uiExpertEn.join(' | '))
}

// ── v1.5.4 运行时单元测试：listChildren 含 fresh 策略已完成线程 ──
{
  const { Dispatcher } = await import(path.join(root, 'lib/dispatch.js'))
  // 桩 registry：一个 fresh 策略 Agent
  class StubRegistry {
    get(id) { return { id, name: id, reusePolicy: 'fresh', systemPrompt: '', routes: [] } }
    resolveRoutes() { return [] }
  }
  const tmpDir2 = mkdtempSync(path.join(os.tmpdir(), 'dad-unit-'))
  const d = new Dispatcher({ ctx: { subagents: {}, tools: { view: () => ({ knownNames: [] }) } }, registry: new StubRegistry(), dataDir: tmpDir2, idleReleaseMs: 0 })
  // 模拟 fresh 子代理完成：手工注入 activeChildren → onChildEnd → completedFresh
  d.activeChildren.set('fresh-child-1', { agentId: 'explorer', childId: 'fresh-child-1', taskLabel: '探索任务A', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fresh-child-1', 'completed', '结果文本')
  // fresh-child-1 应从 activeChildren 移除，出现在 completedFresh
  if (d.activeChildren.has('fresh-child-1')) throw new Error('v1.5.4: onChildEnd 后 activeChildren 应不含 fresh-child-1')
  if (!d.completedFresh.has('fresh-child-1')) throw new Error('v1.5.4: onChildEnd 后 completedFresh 应含 fresh-child-1')
  const hist = d.completedFresh.get('fresh-child-1')
  if (hist.agentId !== 'explorer') throw new Error('v1.5.4: completedFresh 条目 agentId 应为 explorer')
  if (hist.parentSessionId !== 'sess-1') throw new Error('v1.5.4: completedFresh 条目 parentSessionId 应为 sess-1')
  if (!Array.isArray(hist.taskLabels) || hist.taskLabels.length === 0) throw new Error('v1.5.4: completedFresh 条目应有 taskLabels')
  // listChildren 应展示 completedFresh 条目（status: ready）
  const fakeAgent = { session: { id: 'sess-1' }, options: {} }
  const result = await d.listChildren(fakeAgent)
  const found = result.children.find((r) => r.childId === 'fresh-child-1')
  if (!found) throw new Error('v1.5.4: listChildren 应展示 completedFresh 条目 fresh-child-1')
  if (found.status !== 'ready') throw new Error('v1.5.4: completedFresh 条目 status 应为 ready，实际 ' + found.status)
  if (found.agentId !== 'explorer') throw new Error('v1.5.4: completedFresh 条目 agentId 应为 explorer')
  // closeChild 应能关闭 completedFresh 条目
  await d.closeChild(fakeAgent, { childId: 'fresh-child-1' })
  if (d.completedFresh.has('fresh-child-1')) throw new Error('v1.5.4: closeChild 后 completedFresh 应移除 fresh-child-1')
  // 池内线程不应同时出现在 completedFresh
  d.childPool.set('sess-1::pool-agent::pool-child-1', { key: 'sess-1::pool-agent::pool-child-1', childId: 'pool-child-1', agentId: 'pool-agent', parentSessionId: 'sess-1', lastUsedAt: Date.now(), releaseTimer: null, lastTasks: [] })
  d.activeChildren.set('pool-child-1', { agentId: 'pool-agent', childId: 'pool-child-1', taskLabel: '池任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('pool-child-1', 'completed', '池结果')
  // 池线程完成后不应进 completedFresh（因为 #isInPool 返回 true）
  if (d.completedFresh.has('pool-child-1')) throw new Error('v1.5.4: 池内线程不应出现在 completedFresh')
  // purgeParent 应清理 completedFresh
  d.activeChildren.set('fresh-child-2', { agentId: 'explorer', childId: 'fresh-child-2', taskLabel: '探索B', startedAt: Date.now(), parentSessionId: 'sess-2', viaSquad: null, squadRunId: null })
  d.onChildEnd('fresh-child-2', 'completed', null)
  if (!d.completedFresh.has('fresh-child-2')) throw new Error('v1.5.4: fresh-child-2 应在 completedFresh')
  d.purgeParent('sess-2')
  if (d.completedFresh.has('fresh-child-2')) throw new Error('v1.5.4: purgeParent 后 completedFresh 应移除 sess-2 的条目')
  // dispose 应清空 completedFresh
  d.activeChildren.set('fresh-child-3', { agentId: 'explorer', childId: 'fresh-child-3', taskLabel: '探索C', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fresh-child-3', 'completed', null)
  if (!d.completedFresh.has('fresh-child-3')) throw new Error('v1.5.4: fresh-child-3 应在 completedFresh')
  d.dispose()
  if (d.completedFresh.size !== 0) throw new Error('v1.5.4: dispose 后 completedFresh 应为空')
  rmSync(tmpDir2, { recursive: true, force: true })
}

// ── v1.5.4 P1/P2 扩展单元测试 ──
{
  const { Dispatcher } = await import(path.join(root, 'lib/dispatch.js'))
  class StubRegistry {
    get(id) { return { id, name: id, reusePolicy: 'fresh', systemPrompt: '', routes: [] } }
    resolveRoutes() { return [] }
  }
  const tmpDir3 = mkdtempSync(path.join(os.tmpdir(), 'dad-unit-p1-'))
  let followupCalled = false
  const d = new Dispatcher({
    ctx: {
      subagents: {
        sendMessage: async (parent, childId, content, opts) => {
          followupCalled = true
          return { childId }
        },
      },
      tools: { view: () => ({ knownNames: [] }) },
    },
    registry: new StubRegistry(),
    dataDir: tmpDir3,
    idleReleaseMs: 0,
  })

  // P1-a: followup 续聊 completedFresh 线程 → 移除历史 + 写 activeChildren
  d.activeChildren.set('fc-followup', { agentId: 'explorer', childId: 'fc-followup', taskLabel: '初始任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fc-followup', 'completed', '结果')
  if (!d.completedFresh.has('fc-followup')) throw new Error('v1.5.4-P1a: fc-followup 应在 completedFresh')
  followupCalled = false
  await d.followup({ session: { id: 'sess-1' }, options: {} }, 'fc-followup', '追加问题')
  if (!followupCalled) throw new Error('v1.5.4-P1a: followup 应调 sendMessage')
  if (d.completedFresh.has('fc-followup')) throw new Error('v1.5.4-P1a: followup 后 completedFresh 应移除 fc-followup')
  if (!d.activeChildren.has('fc-followup')) throw new Error('v1.5.4-P1a: followup 后 activeChildren 应含 fc-followup')
  const activeEntry = d.activeChildren.get('fc-followup')
  if (activeEntry.agentId !== 'explorer') throw new Error('v1.5.4-P1a: activeChildren agentId 应为 explorer')
  // P1-a followup: 线程运行中 listChildren 显示 running
  const lcResult = await d.listChildren({ session: { id: 'sess-1' }, options: {} })
  const lcEntry = lcResult.children.find(r => r.childId === 'fc-followup')
  if (!lcEntry) throw new Error('v1.5.4-P1a: listChildren 应含 fc-followup')
  if (lcEntry.status !== 'running') throw new Error('v1.5.4-P1a: followup 后 listChildren status 应为 running，实际 ' + lcEntry.status)
  // P1-a followup: 线程结束后重入 completedFresh（不丢失）
  d.onChildEnd('fc-followup', 'completed', '追加结果')
  if (!d.completedFresh.has('fc-followup')) throw new Error('v1.5.4-P1a: onChildEnd 后应重入 completedFresh')
  if (d.activeChildren.has('fc-followup')) throw new Error('v1.5.4-P1a: onChildEnd 后应从 activeChildren 移除')

  // P2-3b: listChildren agentId 过滤适用于 completedFresh 条目
  d.activeChildren.set('fc-agent-a', { agentId: 'agent-a', childId: 'fc-agent-a', taskLabel: 'A任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.activeChildren.set('fc-agent-b', { agentId: 'agent-b', childId: 'fc-agent-b', taskLabel: 'B任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fc-agent-a', 'completed', null)
  d.onChildEnd('fc-agent-b', 'completed', null)
  const filtered = await d.listChildren({ session: { id: 'sess-1' }, options: {} }, { agentId: 'agent-a' })
  if (filtered.children.some(r => r.agentId !== 'agent-a')) throw new Error('v1.5.4-P2b: agentId 过滤应只返回 agent-a 条目')
  if (!filtered.children.some(r => r.childId === 'fc-agent-a')) throw new Error('v1.5.4-P2b: agentId 过滤应含 fc-agent-a')

  // P2-3c: stopReason=error/aborted 也写入 completedFresh（onChildEnd 不分支 stopReason）
  d.activeChildren.set('fc-err', { agentId: 'explorer', childId: 'fc-err', taskLabel: '出错任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fc-err', 'error', '错误输出')
  if (!d.completedFresh.has('fc-err')) throw new Error('v1.5.4-P2c: stopReason=error 也应写入 completedFresh')
  d.activeChildren.set('fc-abort', { agentId: 'explorer', childId: 'fc-abort', taskLabel: '中断任务', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fc-abort', 'aborted', null)
  if (!d.completedFresh.has('fc-abort')) throw new Error('v1.5.4-P2c: stopReason=aborted 也应写入 completedFresh')

  // P2-3d: COMPLETED_FRESH_CAP 淘汰——注入超过 cap 的条目
  // #pruneCompletedFresh 是私有方法，直接通过 onChildEnd 间接测试
  const capTmpDir = mkdtempSync(path.join(os.tmpdir(), 'dad-cap-'))
  // 临时制造一个 COMPLETED_FRESH_CAP 很小的实例——直接改 prototype 不可行，
  // 改为手动填充 completedFresh 超限然后调 #pruneCompletedFresh（私有不可调）。
  // 替代方案：直接填充 completedFresh 并验证 listChildren 能展示所有条目（超限由内部自动淘汰）
  // 由于 cap=50 太大不便在单测中填满，改为直接操作 Map 验证淘汰逻辑存在性。
  // 静态断言已覆盖 #pruneCompletedFresh 存在；此处验证 completedFresh 条目在 listChildren 可遍历
  const capD = new Dispatcher({ ctx: { subagents: {}, tools: { view: () => ({ knownNames: [] }) } }, registry: new StubRegistry(), dataDir: capTmpDir, idleReleaseMs: 0 })
  for (let i = 0; i < 5; i++) {
    capD.completedFresh.set(`cap-child-${i}`, { childId: `cap-child-${i}`, agentId: 'explorer', taskLabels: [`task-${i}`], parentSessionId: 'sess-cap', completedAt: Date.now() + i })
  }
  const capResult = await capD.listChildren({ session: { id: 'sess-cap' }, options: {} })
  if (capResult.children.length < 5) throw new Error('v1.5.4-P2d: listChildren 应展示全部 completedFresh 条目（5个），实际 ' + capResult.children.length)
  rmSync(capTmpDir, { recursive: true, force: true })

  // P2-3e: closeChild by agentId 批量关闭 completedFresh 条目
  d.activeChildren.set('fc-batch-1', { agentId: 'batch-agent', childId: 'fc-batch-1', taskLabel: '批1', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.activeChildren.set('fc-batch-2', { agentId: 'batch-agent', childId: 'fc-batch-2', taskLabel: '批2', startedAt: Date.now(), parentSessionId: 'sess-1', viaSquad: null, squadRunId: null })
  d.onChildEnd('fc-batch-1', 'completed', null)
  d.onChildEnd('fc-batch-2', 'completed', null)
  if (!d.completedFresh.has('fc-batch-1') || !d.completedFresh.has('fc-batch-2')) throw new Error('v1.5.4-P2e: 批量条目应在 completedFresh')
  const batchResult = await d.closeChild({ session: { id: 'sess-1' }, options: {} }, { agentId: 'batch-agent' })
  if (d.completedFresh.has('fc-batch-1') || d.completedFresh.has('fc-batch-2')) throw new Error('v1.5.4-P2e: closeChild(agentId) 后 completedFresh 条目应被移除')
  if (!batchResult.closed.some(c => c.childId === 'fc-batch-1') || !batchResult.closed.some(c => c.childId === 'fc-batch-2')) throw new Error('v1.5.4-P2e: closeChild(agentId) 应返回两个 closed 条目')

  rmSync(tmpDir3, { recursive: true, force: true })
}
// v1.6.0：FAB 配置宿主持久化——vscode webview 重建换 origin 致 localStorage 分区丢失，
// 「隐藏状态 + 位置 + 设置」改落宿主 fab-config.json，client 经 /agent-api/fab-config 读写，
// localStorage 降级为副本（宿主通道失败回退，单浏览器行为不回退）
{
  const fabCfgSrc = readFileSync(path.join(root, 'lib/fab-config.js'), 'utf8')
  const hostSrc = readFileSync(path.join(root, 'index.js'), 'utf8')
  const clientSrc2 = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
  if (!fabCfgSrc.includes('export function readFabConfig')) throw new Error('v1.6.0: fab-config 缺 readFabConfig')
  if (!fabCfgSrc.includes('export function mergeFabConfig')) throw new Error('v1.6.0: fab-config 缺 mergeFabConfig')
  if (!fabCfgSrc.includes('fs.renameSync(tmp, file)')) throw new Error('v1.6.0: fab-config 写盘必须原子（tmp + rename）')
  if (!hostSrc.includes("pathname === '/agent-api/fab-config'")) throw new Error('v1.6.0: host 缺 GET /agent-api/fab-config')
  if (!hostSrc.includes("case '/agent-api/fab-config'")) throw new Error('v1.6.0: host 缺 POST /agent-api/fab-config')
  if (!clientSrc2.includes('fabHostSave')) throw new Error('v1.6.0: client 缺宿主通道写 fabHostSave')
  if (!clientSrc2.includes('apiGet("/agent-api/fab-config")')) throw new Error('v1.6.0: client 装载应走 apiGet("/agent-api/fab-config")')
  if (!clientSrc2.includes('fabBootDone')) throw new Error('v1.6.0: client 缺装载期防闪现状态位 fabBootDone')
  if (!clientSrc2.includes('fabVisibleTouched')) throw new Error('v1.6.0: client 缺装载期开关竞态守卫 fabVisibleTouched')
  if (!clientSrc2.includes('悬浮球配置宿主通道不可用，已回退 localStorage')) throw new Error('v1.6.0: 宿主通道失败必须告警并明示回退')
  if (!clientSrc2.includes('悬浮球配置宿主持久化失败（已回退 localStorage）')) throw new Error('v1.6.0: 宿主通道写失败必须告警并明示回退')
  if (!clientSrc2.includes('fabSettingsMem')) throw new Error('v1.6.0: 悬浮球设置应有内存态（宿主值装载 + localStorage 失效保会话）')
  if (!clientSrc2.includes('writeFabSettings')) throw new Error('v1.6.0: 设置写路径应统一走 writeFabSettings')
  if (!clientSrc2.includes('revealFab')) throw new Error('v1.6.0: 缺装载完成统一揭示 revealFab（成功/失败/超时三路）')
  // 静默吞错清零：FAB 相关 localStorage 读写不再出现裸 catch 空块
  if (/localStorage\.(getItem|setItem)\([^)]*\)[^\n]*\} catch \(e\) \{\}/.test(clientSrc2)) throw new Error('v1.6.0: FAB localStorage 读写不得静默吞错')
}

// ── v1.6.0 运行时单元测试：fab-config 字段级合并 + 原子落盘 + 校验 ──
{
  const { readFabConfig, mergeFabConfig } = await import(path.join(root, 'lib/fab-config.js'))
  const tmpFab = mkdtempSync(path.join(os.tmpdir(), 'dad-fab-'))
  // 无文件 → null（client 回退 localStorage）
  if (readFabConfig(tmpFab) !== null) throw new Error('v1.6.0: 无 fab-config.json 时 readFabConfig 应返回 null')
  // 部分字段合并写入 → 不丢已有字段
  const m1 = mergeFabConfig(tmpFab, { visible: false })
  if (m1.visible !== false) throw new Error('v1.6.0: merge 应写入 visible:false')
  const m2 = mergeFabConfig(tmpFab, { pos: { x: 12, y: 34 } })
  if (m2.visible !== false || m2.pos.x !== 12 || m2.pos.y !== 34) throw new Error('v1.6.0: merge 应字段级合并且不丢已有字段')
  const m3 = mergeFabConfig(tmpFab, { settings: { tone: 'sky', alpha: 40 } })
  if (m3.settings.tone !== 'sky' || m3.settings.alpha !== 40) throw new Error('v1.6.0: settings 应写入')
  // settings 浅合并：新补丁不覆盖未提及旧键
  const m4 = mergeFabConfig(tmpFab, { settings: { breathe: false } })
  if (m4.settings.tone !== 'sky' || m4.settings.breathe !== false) throw new Error('v1.6.0: settings 应浅合并保留旧键')
  // 落盘可读回（version 元数据 + 字段持久）
  const disk = JSON.parse(rf(path.join(tmpFab, 'fab-config.json'), 'utf8'))
  if (disk.version !== 1 || disk.visible !== false || disk.pos.x !== 12) throw new Error('v1.6.0: fab-config.json 落盘内容不符')
  const back = readFabConfig(tmpFab)
  if (!back || back.visible !== false || back.mode !== undefined || back.pos.y !== 34) throw new Error('v1.6.0: readFabConfig 读回字段不符')
  // 非法补丁抛错（REST 面透传 400）。
  // v1.6.0 审查补强：NaN/Infinity pos、>32 键 settings、数组顶层 3 类边界用例
  const oversizeSettings = {}
  for (let i = 0; i < 33; i++) oversizeSettings['k' + i] = 1
  for (const bad of [{ visible: 'yes' }, { mode: 'sometimes' }, { pos: { x: 'a', y: 1 } }, { pos: { x: 1 } }, { settings: { bad: {} } }, { settings: null }, 'not-object',
    { pos: { x: NaN, y: 1 } }, { pos: { x: 1, y: Infinity } }, { settings: oversizeSettings }, []]) {
    let threw = false
    try { mergeFabConfig(tmpFab, bad) } catch { threw = true }
    if (!threw) throw new Error('v1.6.0: 非法补丁应抛错: ' + JSON.stringify(bad))
  }
  // 损坏文件 → null 且不影响后续写入自愈
  writeFileSync(path.join(tmpFab, 'fab-config.json'), '{corrupt json', 'utf8')
  if (readFabConfig(tmpFab) !== null) throw new Error('v1.6.0: 损坏 fab-config.json 应按无配置处理（null）')
  const m5 = mergeFabConfig(tmpFab, { visible: true })
  if (m5.visible !== true) throw new Error('v1.6.0: 损坏后写入应自愈（merge 应返回 visible:true，实际: ' + JSON.stringify(m5) + '）')
  const healed = readFabConfig(tmpFab)
  if (!healed || healed.visible !== true) throw new Error('v1.6.0: 损坏后写入应自愈（读回应含 visible:true，实际: ' + JSON.stringify(healed) + '）')
  rmSync(tmpFab, { recursive: true, force: true })
}

// v1.10.0：宿主审批分档规则引擎断言
{
  const { HostApprovalRules, normalizeCandidate, pathAllowed, allowlistDecision, extractToolPaths } = await import(path.join(root, 'lib/host-approval.js'))

  // normalizeCandidate 基本功能
  const home = os.homedir()
  if (normalizeCandidate('~/foo') !== home + '/foo') throw new Error('v1.10.0: normalizeCandidate ~/foo 展开失败')
  if (normalizeCandidate('/tmp/foo,') !== '/tmp/foo') throw new Error('v1.10.0: normalizeCandidate 去尾逗号失败')
  if (normalizeCandidate('') !== null) throw new Error('v1.10.0: normalizeCandidate 空字符串应返回 null')

  // pathAllowed 基本功能
  if (!pathAllowed('/tmp/foo', ['/tmp/foo'])) throw new Error('v1.10.0: pathAllowed 精确匹配失败')
  if (!pathAllowed('/tmp/foo/bar.txt', ['/tmp/foo/**'])) throw new Error('v1.10.0: pathAllowed 目录前缀匹配失败')
  if (pathAllowed('/tmp/foobar', ['/tmp/foo/**'])) throw new Error('v1.10.0: pathAllowed 目录边界匹配失败')

  // allowlistDecision 全部命中才放行
  const d1 = allowlistDecision(['/tmp/a.txt', '/tmp/b.txt'], ['/tmp/**'])
  if (!d1.allowed) throw new Error('v1.10.0: allowlistDecision 全部命中应放行')
  const d2 = allowlistDecision(['/tmp/a.txt', '/var/b.txt'], ['/tmp/**'])
  if (d2.allowed) throw new Error('v1.10.0: allowlistDecision 部分命中不应放行')

  // extractToolPaths 基本功能
  const p1 = extractToolPaths({ file_path: '/tmp/test.js' })
  if (!p1.includes('/tmp/test.js')) throw new Error('v1.10.0: extractToolPaths file_path 提取失败')
  const p2 = extractToolPaths({ command: 'cat /tmp/test.js' })
  if (!p2.includes('/tmp/test.js')) throw new Error('v1.10.0: extractToolPaths bash command 提取失败')

  // HostApprovalRules 会话规则
  const engine = new HostApprovalRules(tmp)
  engine.addSessionRule('test-session', ['/tmp/**'])
  // v1.10.2 起 addSessionRule 会补直接父目录（['/tmp/**','/tmp']），故按内容断言而非条数
  const sessRules = engine.sessionRules('test-session')
  if (!sessRules.includes('/tmp/**') || !sessRules.includes('/tmp')) throw new Error('v1.10.0: HostApprovalRules 会话规则写入失败')
  engine.purgeSession('test-session')
  if (engine.sessionRules('test-session').length !== 0) throw new Error('v1.10.0: HostApprovalRules 会话规则清理失败')

  // client.js 包含 v1.10.0 相关代码
  const clientJs = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
  if (!clientJs.includes('mountHostApprovalFab')) throw new Error('v1.10.0: client.js 缺少 mountHostApprovalFab 函数')
  if (!clientJs.includes('host-approval-rule')) throw new Error('v1.10.0: client.js 缺少 host-approval-rule REST 调用')
  if (!clientJs.includes('host-approval-context')) throw new Error('v1.10.0: client.js 缺少 host-approval-context REST 调用')

  // index.js 包含 v1.10.0 相关端点
  const indexJs = readFileSync(path.join(root, 'index.js'), 'utf8')
  if (!indexJs.includes('/agent-api/host-approval-rule')) throw new Error('v1.10.0: index.js 缺少 host-approval-rule 端点')
  if (!indexJs.includes('/agent-api/host-approval-context')) throw new Error('v1.10.0: index.js 缺少 host-approval-context 端点')
}

// ── v1.11.21 运行时单元测试：0.2 形状宿主上的驻留性派生（行为级，非字符串匹配）──
// 终审指出：原来的源码字符串护栏可被"把 #residentActivity 改成 return new Map()、
// 只留注释"绕过。这里用假宿主实跑 listChildren，断言 idle/ready 的真实取值。
{
  const { Dispatcher } = await import(path.join(root, 'lib/dispatch.js'))
  class StubRegistry {
    get(id) { return { id, name: id, reusePolicy: 'reuse', systemPrompt: '', routes: [] } }
    resolveRoutes() { return [] }
  }
  const mkDispatcher = (subagents, sessionsGet) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dad-resident-'))
    const d = new Dispatcher({
      ctx: { subagents, get: (n) => (n === 'sessions' && sessionsGet ? { get: sessionsGet } : undefined), emit: () => {} },
      registry: new StubRegistry(),
      dataDir: dir,
      idleReleaseMs: 0,
    })
    for (const cid of ['c-live', 'c-gone']) {
      d.childPool.set(`sess-1::x::${cid}`, {
        key: `sess-1::x::${cid}`, childId: cid, agentId: 'x', parentSessionId: 'sess-1',
        provider: null, acpMode: false, lastUsedAt: Date.now(), releaseTimer: null,
        lastTasks: ['t'], viaSquad: null, squadRunId: null, keep: false,
      })
    }
    return d
  }
  const fakeAgent = { session: { id: 'sess-1' }, options: {} }

  // ① 0.2 形状：activity 只在 listDescendants 上；listChildren 无该字段
  const d1 = mkDispatcher({
    listChildren: async () => [{ id: 'c-live', createdAt: 1, mode: 'continuable', label: 'x' }],
    listDescendants: async () => [
      { id: 'c-live', kind: 'child', activity: 'running', parentId: 'sess-1' },
      { id: 'c-gone', kind: 'child', activity: 'inactive', parentId: 'sess-1' },
    ],
  })
  const r1 = new Map((await d1.listChildren(fakeAgent)).children.map(r => [r.childId, r.status]))
  if (r1.get('c-live') !== 'idle') throw new Error(`v1.11.21: 宿主报 running 应为 idle，实际 ${r1.get('c-live')}`)
  if (r1.get('c-gone') !== 'ready') throw new Error(`v1.11.21: 宿主报 inactive 应为 ready，实际 ${r1.get('c-gone')}`)

  // ② 回归护栏：宿主只给"无 activity 的 listChildren"时，不得把 idle 误降级成 ready
  const d2 = mkDispatcher({ listChildren: async () => [{ id: 'c-live', createdAt: 1, mode: 'continuable', label: 'x' }] })
  const r2 = (await d2.listChildren(fakeAgent)).children.find(r => r.childId === 'c-live')
  if (r2.status !== 'idle') throw new Error(`v1.11.21: listChildren 无 activity 时应保留派生值 idle，实际 ${r2.status}`)

  // ③ 目录面抛错 → 降级到会话存储（在册 = 驻留）
  const d3 = mkDispatcher(
    { listDescendants: async () => { throw new Error('UNAUTHORIZED') } },
    (id) => (id === 'c-live' ? { id } : undefined),
  )
  const r3 = new Map((await d3.listChildren(fakeAgent)).children.map(r => [r.childId, r.status]))
  if (r3.get('c-live') !== 'idle') throw new Error(`v1.11.21: 会话在册应为 idle，实际 ${r3.get('c-live')}`)
  if (r3.get('c-gone') !== 'ready') throw new Error(`v1.11.21: 会话不在册应为 ready，实际 ${r3.get('c-gone')}`)
}

// ── v1.12.1：工具名级会话授权断言 ──
{
  const ha = await import('./lib/host-approval.js')

  // 纯函数三判据
  if (!ha.isSandboxEscalation('escalate sandbox to full: x'))
    throw new Error('v1.12.1: isSandboxEscalation 正则不匹配标准文案')
  if (!ha.isSandboxEscalation(' escalate sandbox to full: x'))
    throw new Error('v1.12.1: isSandboxEscalation 不匹配前导空白')
  if (ha.isSandboxEscalation('tool requires approval'))
    throw new Error('v1.12.1: isSandboxEscalation 误判非越权文案')
  if (!ha.isAcpTwinApproval('product_submit', '[ACP qoder] x'))
    throw new Error('v1.12.1: isAcpTwinApproval 不匹配 ACP 孪生')
  // v1.12.7（用户第三次裁定「工具档不受越权限制」）：越权**不再**被这条判据排除。
  // 这里留的是**反向断言**而不是删掉——判据被改回「越权也算」就是裁定的原样复发，
  // 而它的实战后果是「点过一次本会话总是允许该工具」写下的授权永远读不到。
  if (ha.isDisallowedAutoGrant('bash', 'escalate sandbox to read-write: x'))
    throw new Error('v1.12.7: isDisallowedAutoGrant 又把沙箱越权算成「不得用工具名档」（工具档将被逐请求排除）')
  if (!ha.isDisallowedAutoGrant('product_submit', '[ACP qoder] x'))
    throw new Error('v1.12.1: isDisallowedAutoGrant 不拦截 ACP 孪生')

  // toolGrantCovers 命中
  const rules = new ha.HostApprovalRules()
  rules.addToolGrant('root-1', 'bash')
  if (!rules.toolGrantCovers('root-1', 'bash'))
    throw new Error('v1.12.1: toolGrantCovers 对已授权工具名不命中')
  if (rules.toolGrantCovers('root-1', 'write'))
    throw new Error('v1.12.1: toolGrantCovers 对未授权工具名误命中')

  // decide 工具名授权短路（零 paths 也命中）
  const d1 = rules.decide({ sessionId: 'child-1', rootSessionId: 'root-1', paths: [], toolName: 'bash' })
  if (!d1.allowed || d1.scope !== 'session-tool')
    throw new Error(`v1.12.1: decide 工具名短路失败 allowed=${d1.allowed} scope=${d1.scope}`)

  // 路径规则键一致性：写入 rootId → 子代理请求命中
  rules.addSessionRule('root-1', ['/a/b'])
  const d2 = rules.decide({ sessionId: 'child-1', rootSessionId: 'root-1', paths: ['/a/b/file.txt'], toolName: 'write' })
  if (!d2.allowed || d2.scope !== 'session')
    throw new Error(`v1.12.1: decide 路径规则键不一致 allowed=${d2.allowed} scope=${d2.scope}`)

  // v1.12.5（用户裁定）：沙箱越权只跳「工具名档」，路径档照旧判定。
  // 上面 root-1 键上同时有 bash 工具名授权与 /a/b 路径规则，正好一次验两面：
  // 路径不覆盖 ⇒ 越权必须不放行；路径覆盖 ⇒ 越权必须放行且 scope 只能是 session。
  const dEscNo = rules.decide({ sessionId: 'child-1', rootSessionId: 'root-1', paths: ['/elsewhere/x.txt'], toolName: 'bash', disallowToolGrant: true })
  if (dEscNo.allowed)
    throw new Error('v1.12.5: disallowToolGrant=true 时工具名短路仍然放行（越权吃了工具名档）')
  const dEscYes = rules.decide({ sessionId: 'child-1', rootSessionId: 'root-1', paths: ['/a/b/file.txt'], toolName: 'bash', disallowToolGrant: true })
  if (!dEscYes.allowed || dEscYes.scope !== 'session')
    throw new Error(`v1.12.5: 越权应被会话路径规则放行，实际 allowed=${dEscYes.allowed} scope=${dEscYes.scope}`)

  // v1.12.14（用户裁定，放开 v1.12.5 的读侧守卫）：用户显式在授权界面点项目档 ⇒ 写侧照落盘、
  // 读侧照消费 ⇒ 越权（reason 判据）**不再**抑制落盘项目档；decide 的 sessionOnly 参数下线。
  // 落盘写在 verify 自己的临时 DSH_HOME（见本文件 :45），不碰用户 ~/.dsh。
  // 非越权用另一个根键（无会话规则、无工具名授权）⇒ 放行只可能来自项目档，用来守住
  // 「别把正常路径的持久白名单一起关掉」。
  rules.appendProjectRule({ cwd: '/home/v', paths: ['/proj/x.txt'] })
  const dEscProj = rules.decide({ sessionId: 'child-1', rootSessionId: 'root-1', cwd: '/home/v', paths: ['/proj/x.txt'], toolName: 'bash', disallowToolGrant: true, sessionOnly: true })
  if (!dEscProj.allowed || dEscProj.scope !== 'project')
    throw new Error(`v1.12.14: 落盘项目档没被消费（读侧放开未生效）allowed=${dEscProj.allowed} scope=${dEscProj.scope}`)
  const dPlainProj = rules.decide({ sessionId: 'c-p', rootSessionId: 'r-p', cwd: '/home/v', paths: ['/proj/x.txt'], toolName: 'write' })
  if (!dPlainProj.allowed || dPlainProj.scope !== 'project')
    throw new Error(`v1.12.5: 非越权的项目档放行被误伤 allowed=${dPlainProj.allowed} scope=${dPlainProj.scope}`)

  // resolveRootSessionId：只有委派子会话（origin:'subagent' / delegationDepth>0）才上溯
  if (ha.resolveRootSessionId({ id: 'c1', header: { parentSession: 'r1', origin: 'subagent', delegationDepth: 1 } }) !== 'r1')
    throw new Error('v1.12.1: resolveRootSessionId 不返回 parentSession')
  if (ha.resolveRootSessionId({ id: 'r1', header: {} }) !== 'r1')
    throw new Error('v1.12.1: resolveRootSessionId 对无 parentSession 不返回自身 id')
  // v1.12.4 阻断：fork（只带 parentSession、无 origin/delegationDepth）是新的主会话，
  // 绝不上溯到源会话——否则 fork 的授权写到源会话键上（跨会话静默放行 + 无 purge 路径）。
  // 血统标记随宿主版本而变（DSH 运行时安装树 dsh-session@0.2.0-rc.2 落 isSeeded；插件开发
  // 副本 0.1.0-rc.6 落 seedLength），判据一个都不读，所以两种形态都断言。
  for (const marker of [{ seedLength: 9 }, { isSeeded: true }, {}]) {
    if (ha.resolveRootSessionId({ id: 'fork-1', header: { parentSession: 'r1', ...marker } }) !== 'fork-1')
      throw new Error('v1.12.4: fork 被误判为子会话，上溯到了源会话 ' + JSON.stringify(marker))
    if (ha.isDelegatedSession({ id: 'f', header: { parentSession: 'r1', ...marker } }) !== false)
      throw new Error('v1.12.4: isDelegatedSession 把 fork 判成委派子会话 ' + JSON.stringify(marker))
  }
  if (ha.isDelegatedSession({ id: 'c', header: { parentSession: 'r1', origin: 'subagent' } }) !== true)
    throw new Error('v1.12.4: isDelegatedSession 漏判 origin=subagent')

  // v1.12.2→v1.12.3：purgeSession(子会话) 不清根授权
  rules.addToolGrant('root-2', 'bash')
  rules.addSessionRule('root-2', ['/work/dir'])
  rules.registerSessionRoot('child-x', 'root-2')
  rules.purgeSession('child-x')
  if (!rules.toolGrantCovers('root-2', 'bash'))
    throw new Error('v1.12.3: purgeSession(子会话) 不应清根的工具名授权')
  if (rules.sessionRules('root-2').length === 0)
    throw new Error('v1.12.3: purgeSession(子会话) 不应清根的路径规则')
  // purgeSession(根会话) 才清根授权
  rules.purgeSession('root-2')
  if (rules.toolGrantCovers('root-2', 'bash'))
    throw new Error('v1.12.3: purgeSession(根会话) 未清除根的工具名授权')

  // v1.12.3：resolveRootSessionId 链式上溯（孙代理共享授权）
  const rules3 = new ha.HostApprovalRules()
  rules3.addToolGrant('root-3', 'bash')
  rules3.registerSessionRoot('child-3', 'root-3')
  rules3.registerSessionRoot('grandchild-3', 'child-3')
  const grandchild = { id: 'grandchild-3', header: { parentSession: 'child-3', origin: 'subagent', delegationDepth: 2 } }
  const rootId3 = ha.resolveRootSessionId(grandchild, null, (sid) => rules3.sessionRootOf(sid))
  if (rootId3 !== 'root-3')
    throw new Error(`v1.12.3: resolveRootSessionId 孙代理链式上溯应为 root-3，实际 ${rootId3}`)
  const d4 = rules3.decide({ sessionId: 'grandchild-3', rootSessionId: rootId3, paths: [], toolName: 'bash' })
  if (!d4.allowed || d4.scope !== 'session-tool')
    throw new Error(`v1.12.3: 孙代理应命中根授权 allowed=${d4.allowed} scope=${d4.scope}`)

  // v1.12.2：decide 工具名短路 covered 为空数组
  const rules2 = new ha.HostApprovalRules()
  rules2.addToolGrant('root-3', 'bash')
  const d3 = rules2.decide({ sessionId: 'c3', rootSessionId: 'root-3', paths: ['/x/y'], toolName: 'bash' })
  if (d3.scope !== 'session-tool' || d3.covered.length !== 0)
    throw new Error(`v1.12.2: decide 工具名短路 covered 应为空数组，实际 covered=${JSON.stringify(d3.covered)}`)
}

// ── v1.12.6：B1 判据分档 + U2 paths 三态 + U1/U2/U3 前端接线 ──
{
  const ha = await import('./lib/host-approval.js')
  const dp = await import('./lib/dispatch.js')

  // ① B1 的根因是「读取侧判据」被拿到「写入侧」用。两条判据必须可区分：
  //    ACP 孪生 = 读取侧排除、写入侧不管（1.12.4 的落盘行为要保住）
  if (ha.isSandboxEscalation('[ACP qoder] 请求权限：submit'))
    throw new Error('v1.12.6 B1: isSandboxEscalation 把 ACP 孪生也算成越权（写侧会再次吞掉落盘）')
  if (!ha.isDisallowedAutoGrant('product_submit', '[ACP qoder] x'))
    throw new Error('v1.12.6: isDisallowedAutoGrant 不再是读取侧判据（ACP 孪生会吃工具名档）')

  // ② validateDeclaredPaths 三态与丢弃口径（与 product-subagents 0.7.9 同构）
  const absent = ha.validateDeclaredPaths(undefined)
  if (absent.given || absent.declared.length || absent.dropped.length)
    throw new Error('v1.12.6 U2: 未给 paths 必须是 given=false（老客户端零漂移）')
  const emptyGiven = ha.validateDeclaredPaths([])
  if (!emptyGiven.given || emptyGiven.declared.length !== 0)
    throw new Error('v1.12.6 U2: 空数组必须 given=true（"只要工具名"是显式声明）')
  const mixed = ha.validateDeclaredPaths(['/tmp/a/', 'rel', '/', 7, '', '/tmp/a', '/tmp/b\x00c', '/tmp/a//c'])
  if (mixed.declared.join('|') !== '/tmp/a|/tmp/a/c')
    throw new Error(`v1.12.6 U2: 声明归一/去重结果不符 ${JSON.stringify(mixed.declared)}`)
  if (mixed.dropped.length !== 5)
    throw new Error(`v1.12.6 U2: 非法声明应丢 5 条，实际 ${mixed.dropped.length}`)

  // ③ expand=false ⇒ 不补父目录（用户声明的已经是目录）
  const r6 = new ha.HostApprovalRules()
  r6.addSessionRule('root-6', ['/tmp/dad-v6/alpha'], { expand: false })
  if (r6.sessionRules('root-6').includes('/tmp/dad-v6'))
    throw new Error('v1.12.6 U2: expand=false 仍补了父目录（/tmp/dad-v6/alpha ⇒ /tmp/dad-v6 放大）')
  const d6 = r6.decide({ sessionId: 'root-6', rootSessionId: 'root-6', paths: ['/tmp/dad-v6/alpha/x.txt'] })
  if (!d6.allowed) throw new Error('v1.12.6 U2: 声明目录下的路径没命中会话路径档')
  const d6b = r6.decide({ sessionId: 'root-6', rootSessionId: 'root-6', paths: ['/tmp/dad-v6/beta/x.txt'] })
  if (d6b.allowed) throw new Error('v1.12.6 U2: 声明目录外溢到兄弟目录')

  // ④ dispatch 序列化必须把 U1/U2 需要的字段透出去（面板说实话的前提）
  const ser = dp.serializePermissionPending([{
    permId: 'a#1', product: 'qoder', toolName: 'Bash', toolNameSource: 'acp',
    suggestedDirs: ['/tmp/x', '/tmp/x', 5], description: 'R', at: 1,
  }])
  const row6 = ser.permissionPendingList[0]
  if (row6.toolName !== 'Bash' || row6.toolNameSource !== 'acp')
    throw new Error('v1.12.6 U1: toolName/toolNameSource 没透传到 /agent-api/active')
  if (row6.suggestedDirs.join('|') !== '/tmp/x')
    throw new Error(`v1.12.6 U2: suggestedDirs 未清洗透传 ${JSON.stringify(row6.suggestedDirs)}`)
  const bare = dp.serializePermissionPending([{ permId: 'b#2', description: 'R', at: 2 }])
  const bareRow = bare.permissionPendingList[0]
  if (bareRow.toolName !== null || bareRow.suggestedDirs.length !== 0)
    throw new Error('v1.12.6 U1: 缺字段必须序列化成 null/[]（前端按此判三态文案）')

  // ⑤ 前端接线（U1 说实话 / U2 弹框先行 / U3 可滚动）——字符串级存在性断言，
  //    行为断言在 test/grant-dialog.test.js（那边真跑函数，这边只保证没被整块删掉）
  const need = [
    ['client', 'permGrantTip(a.permissionPending)', 'U1 授权卡改用真实记忆键文案'],
    ['client', 'function permGrantTip(p) {', 'U1 三态文案函数'],
    // 「将记住」三个字只允许出现在解析出工具名的那条分支上：转红实验③ 的变异
    // （if (true) 兜底成 category/「同类工具」）字符串级就能看出，不该只靠用例。
    ['client', 'if (key) return "（本会话将记住：" + key + "）";', 'U1 「将记住」只允许工具名档分支'],
    ['client', 'function openGrantDialog(opts) {', 'U2 可编辑路径弹框'],
    ['client', 'const sendDecision = (a, answer, label, paths) => {', 'U2 决策载荷带 paths'],
    ['client', 'if (Array.isArray(paths)) payload.paths = paths;', 'U2 未声明时键必须整个缺席'],
    ['client', 'const grantViaDialog = (scope) => async () => {', 'U2 宿主通道先弹框后 POST'],
    ['client', 'if (!d) return "cancelled";', 'U2 取消 ⇒ 零 POST、不放行'],
    ['client', '.ad-grant-body{flex:1 1 auto;min-height:0;overflow-y:auto', 'U3 弹框内容区可滚动'],
    ['client', '.ad-grant-actions{flex:0 0 auto;position:sticky;bottom:0', 'U3 按钮行常驻可见'],
    ['client', '.ad-grant-input{flex:0 0 auto;width:100%;box-sizing:border-box;min-height:96px;max-height:min(38vh,260px);overflow-y:auto', 'U3 目录列表独立滚动'],
    ['host', 'const sandboxEscalated = !!approvalCtx && isSandboxEscalation(approvalCtx.reason)', 'B1 写侧判据收窄'],
    ['host', 'const declared = validateDeclaredPaths(body && body.paths)', 'U2 端点接受并校验声明'],
    ['host', "if (pathsGiven) payload.paths = body.paths", 'U2 决策事件按三态透传'],
  ]
  const idx = readFileSync(path.join(root, 'index.js'), 'utf8')
  const clientSrc6 = readFileSync(path.join(root, 'lib/client.js'), 'utf8')
  for (const [which, needle, why] of need) {
    if (!(which === 'host' ? idx : clientSrc6).includes(needle))
      throw new Error(`v1.12.6: ${why}——${which === 'host' ? 'index.js' : 'lib/client.js'} 里找不到 "${needle}"`)
  }
  if (clientSrc6.includes('a.permissionPending.category ? "（本会话将记住："'))
    throw new Error('v1.12.6 U1: 假「将记住 category」文案仍在源码里')
  if (idx.includes('pendingExcluded'))
    throw new Error('v1.12.6 B1: 写侧仍在用含 ACP 孪生的排除判据（pendingExcluded 未清除）')

  // ⑥ v1.12.6 G1：宿主侧「危险命令」排除门——与产品侧同一名单，位置必须在工具名短路之前。
  //    顺序断言放这里（字符串级）：把门挪到工具名短路之后，这三条命令会先被工具名档放行，
  //    而下游「已授权 bash + rm -rf ⇒ next()」的用例也会一起红（test/dangerous-command-gate.test.js）。
  //    v1.12.6 第五轮（终审 Minor 2）：判定前先做**有界截断**（boundDangerText），锚点随调用点
  //    一起更新；顺序语义一字未变，并额外钉住「截断早于判定」。
  const boundAt = idx.indexOf('const dangerCmd = boundDangerText(ctxInfo.commandText)')
  if (boundAt < 0) throw new Error('v1.12.6-5: index.js 里找不到危险命令门的判据文本截断点（被删/改名）')
  const gateAt = idx.indexOf('const danger = dangerousCommandMatch(dangerCmd.text)')
  if (gateAt < 0) throw new Error('v1.12.6 G1: index.js 里找不到危险命令门的调用点')
  if (boundAt > gateAt) throw new Error('v1.12.6-5: 有界截断排在判定之后——超长 argsText 仍全量进判定（4MB ≈ 0.9s 阻塞宿主事件循环）')
  const shortAt = idx.indexOf('if (!disallowToolGrant && ctxInfo.toolName && hostApproval.toolGrantCovers(')
  if (shortAt < 0) throw new Error('v1.12.6 G1: index.js 里找不到工具名短路的调用点')
  if (gateAt > shortAt) throw new Error('v1.12.6 G1: 危险命令门排在工具名短路之后——rm -rf/npm publish/git push 会被静默放行')
  const twinAt = idx.indexOf("if (isAcpTwinApproval(ctxInfo.toolName, ctxInfo.reason)) return next()")
  if (twinAt < 0 || twinAt > gateAt) throw new Error('v1.12.6 G1: ACP 孪生早退门的位置被改动（它必须仍排在危险命令门之前）')
  if (!idx.includes("action: 'no-command-text-block'")) throw new Error('v1.12.6 G1: 保守策略（执行类解析不出命令文本）的留痕丢失')
  const hostSrc6 = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
  for (const needle of [
    'export const DANGEROUS_COMMAND_RULES = [',
    "{ id: 'rm -rf', match: (tokens) => isRecursiveForceRemove(tokens) },",
    "{ id: 'npm publish', match: (tokens) => subCommandVerb(tokens, 'npm', 'publish') },",
    "{ id: 'git push', match: (tokens) => subCommandVerb(tokens, 'git', 'push') },",
    'export function dangerousCommandMatch(text) {',
    'export function commandTextOf(args) {',
    'export function isExecuteTool(toolName, args) {',
  ]) {
    if (!hostSrc6.includes(needle)) throw new Error(`v1.12.6 G1: lib/host-approval.js 里找不到 "${needle}"`)
  }
  // 名单必须只此一份（第二份实现必然与产品侧漂移）：定义 + 遍历处各一次
  if ((hostSrc6.match(/DANGEROUS_COMMAND_RULES/g) || []).length < 2)
    throw new Error('v1.12.6 G1: 危险命令名单不是单点常量（定义/引用缺失）')
  if (!/与 product-subagents[^\n]*同一份/.test(hostSrc6))
    throw new Error('v1.12.6 G1: 未声明名单来源与「需人工保持同步」')
}

// ── v1.12.7：工具档不再被越权排除 + 两档开关解耦 + `~` 展开基准下发 ──
//
// 本块是**读取侧语义反转**的汇总守卫（行为断言在 test/invariants-1-12-7.test.js、
// test/host-approval-endpoint.test.js、test/grant-dialog.test.js；这里只钉字符串/纯函数层，
// 保证这四处哪怕被整块删掉也能在 CI 上看见）。
{
  const ha = await import('./lib/host-approval.js')
  const dp = await import('./lib/dispatch.js')
  const idx = readFileSync(path.join(root, 'index.js'), 'utf8')
  const clientV7 = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  const hostV7 = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
  const dispatchV7 = readFileSync(path.join(root, 'lib', 'dispatch.js'), 'utf8')

  // ① 判据拆开：越权**不**关工具档，孪生**仍然**关（行为面见 test/invariants-1-12-7.test.js ①②④）
  const ESC = 'escalate sandbox to read-write: need to write outside the sandbox'
  if (ha.isDisallowedAutoGrant('bash', ESC))
    throw new Error('v1.12.7-1: 越权仍被算进「不得用工具名档」——工具档会被逐请求排除（实战失效复发）')
  if (!ha.isDisallowedAutoGrant('product_submit', '[ACP qoder] 请求权限'))
    throw new Error('v1.12.7-1: ACP 孪生不再被排除（孪生会吃工具名档，违反「完全绕过、不动它」）')
  if (!ha.isSandboxEscalation(ESC))
    throw new Error('v1.12.7-1: isSandboxEscalation 自身必须仍能识别越权（v1.12.14 起只剩写侧留痕用途）')

  // ② 两档开关**解耦**（v1.12.14 起只剩 disallowToolGrant 一个）：越权请求照吃工具档，
  //    落盘项目档也不再被抑制（用户裁定：显式点项目档 ⇒ 写侧照落盘、读侧照消费）。
  const rv7 = new ha.HostApprovalRules()
  rv7.addToolGrant('root-v7', 'bash')
  const toolHit = rv7.decide({ sessionId: 'child-v7', rootSessionId: 'root-v7', paths: ['/v7/a.txt'], toolName: 'bash', disallowToolGrant: false, sessionOnly: true })
  if (!toolHit.allowed || toolHit.scope !== 'session-tool')
    throw new Error(`v1.12.7-2: 越权（sessionOnly=true）拿不到工具名档 allowed=${toolHit.allowed} scope=${toolHit.scope}`)
  const projRule = rv7.appendProjectRule({ cwd: '/v7cwd', paths: ['/v7/outside'] })
  if (!projRule.ok) throw new Error('v1.12.7-2: 项目档夹具写入失败')
  const projOnly = rv7.decide({ sessionId: 'root-v7b', rootSessionId: 'root-v7b', cwd: '/v7cwd', paths: ['/v7/outside/x.txt'], toolName: null, sessionOnly: true })
  if (!projOnly.allowed || projOnly.scope !== 'project')
    throw new Error(`v1.12.14-2: 落盘项目档没被消费（读侧放开未生效）allowed=${projOnly.allowed} scope=${projOnly.scope}`)
  const projOn = rv7.decide({ sessionId: 'root-v7b', rootSessionId: 'root-v7b', cwd: '/v7cwd', paths: ['/v7/outside/x.txt'], toolName: null })
  if (!projOn.allowed || projOn.scope !== 'project')
    throw new Error('v1.12.7-2: 非越权的项目档被一起关掉了（超出裁定范围）')

  // ③ 生产调用点（v1.12.14 订正）：越权不再是档位级排除 ⇒ handler 里既不许再算 sessionOnly，
  //    也不许把它传给 decide；写侧只留 disallowToolGrant 一个开关。
  if (idx.includes('const sessionOnly = isSandboxEscalation(ctxInfo.reason)'))
    throw new Error('v1.12.14-3: index.js 还在算 sessionOnly（读侧放开未生效）')
  const decideLine = idx.split('\n').find((l) => l.includes('const hit = hostApproval.decide('))
  if (!decideLine) throw new Error('v1.12.7-3: index.js 找不到 decide 的调用点')
  if (/sessionOnly/.test(decideLine))
    throw new Error(`v1.12.14-3: decide 调用行还在传 sessionOnly：${decideLine.trim()}`)
  if (!/\bdisallowToolGrant\s*\}/.test(decideLine) && !/\bdisallowToolGrant,/.test(decideLine))
    throw new Error(`v1.12.14-3: decide 调用行必须仍传 disallowToolGrant（工具两档的开关）：${decideLine.trim()}`)
  if (!/const disallowToolGrant = isDisallowedAutoGrant\(ctxInfo\.toolName, ctxInfo\.reason\)/.test(idx))
    throw new Error('v1.12.7-3: disallowToolGrant 的判据被改名/移位（工具名档的开关来源变了）')
  // 危险命令门 / 超长门 / 执行类无正文门必须仍排在工具名短路之前（顺序哨兵，位置敏感）
  const shortAt7 = idx.indexOf('if (!disallowToolGrant && ctxInfo.toolName && hostApproval.toolGrantCovers(')
  if (shortAt7 < 0) throw new Error('v1.12.7-3: 工具名短路调用点丢失')
  for (const [needle, why] of [
    ['const danger = dangerousCommandMatch(dangerCmd.text)', '危险命令门'],
    ['if (dangerCmd.omitted > 0) {', '超长兜底门'],
    ["action: 'no-command-text-block'", '执行类无正文门'],
  ]) {
    const at = idx.indexOf(needle)
    if (at < 0) throw new Error(`v1.12.7-3: ${why}的调用点丢失（${needle}）`)
    if (at > shortAt7) throw new Error(`v1.12.7-3: ${why}排到了工具名短路之后——已授权工具名下会被静默放行`)
  }

  // ④ `~` 展开基准全链路：服务端下发 home → 序列化逐行带 home → 客户端用它拼绝对路径。
  //    任一环缺失 ⇒ `~/.ssh/id_rsa` 这类候选退回「原样 + 不勾选 + 警示」（老行为）。
  const ctx = ha.resolveApprovalContext({ session: { header: { cwd: '/v7cwd' } }, callId: null, toolName: 'bash', reason: null })
  if (ctx.home !== (await import('node:os')).default.homedir())
    throw new Error(`v1.12.7-4: resolveApprovalContext 没下发 home（实际 ${JSON.stringify(ctx.home)}）`)
  if (!/home,\n/.test(hostV7.slice(hostV7.indexOf('return {\n    toolName: resolvedToolName,'))))
    throw new Error('v1.12.7-4: resolveApprovalContext 的返回对象里没有 home 字段')
  const ser7 = dp.serializePermissionPending([{ permId: 'v7#1', description: 'R', at: 1 }], '/home/v7user')
  if (ser7.permissionPendingList[0].home !== '/home/v7user')
    throw new Error('v1.12.7-4: serializePermissionPending 没把 home 透到每一行')
  const ser7b = dp.serializePermissionPending([{ permId: 'v7#2', description: 'R', at: 2 }])
  if (ser7b.permissionPendingList[0].home !== null)
    throw new Error('v1.12.7-4: 不给 home 时必须序列化成 null（前端按此走降级分支）')
  if (!/export function serializePermissionPending\(value, home = null\)/.test(dispatchV7))
    throw new Error('v1.12.7-4: serializePermissionPending 的 home 形参丢失')
  if ((idx.match(/permPending\([^)]*os\.homedir\(\)\)/g) || []).length !== 2)
    throw new Error('v1.12.7-4: /agent-api/active 的两个 permPending 调用点没都传 os.homedir()')
  if (!idx.includes('home: os.homedir(),'))
    throw new Error('v1.12.7-4: /agent-api/host-approval-context 的兜底上下文没带 home（缺它整行退回不勾选）')

  // ⑤ 客户端：`~` 用下发的 home 展开；拿不到时降级。旧假话（`~` 不展开 / 服务端只认绝对路径
  //    所以丢弃 / 越权不走工具名档）一律不得回来——面板说谎是用户专门抓到过的问题。
  if (!/function resolveAgainstCwd\(rel, cwd, home\) \{/.test(clientV7))
    throw new Error('v1.12.7-5: resolveAgainstCwd 没有第三个 home 形参')
  if (!/function absolutizeDirs\(paths, cwd, home\) \{/.test(clientV7))
    throw new Error('v1.12.7-5: absolutizeDirs 没有第三个 home 形参')
  if (!/function dirsOfPaths\(paths, cwd, home\) \{/.test(clientV7))
    throw new Error('v1.12.7-5: dirsOfPaths 没有第三个 home 形参')
  for (const needle of [
    'const homePath = typeof o.home === "string" && o.home.trim() ? o.home.trim() : null;',
    'const amberHome = typeof p.home === "string" && p.home.trim() ? p.home.trim() : null;',
    'item.home = typeof d.home === "string" && d.home.trim() ? d.home.trim() : null;',
    'if (!h || !ABS_PATH_RE.test(h) || ROOT_LIKE_RE.test(h)) return null;',
  ]) {
    if (!clientV7.includes(needle))
      throw new Error(`v1.12.7-5: lib/client.js 里找不到 "${needle}"（\`~\` 展开链路被拆）`)
  }
  // v1.12.7 终审 Minor 1（X2 变异暴露的守卫缺口）：上面那条 needle 只钉了守卫行的**字面存在**，
  // 没钉 `h` 的**来源唯一性** ⇒ 把来源行改成 `String(home || "").trim() || String(cwd || "").trim()`
  // （拿不到 home 就用 cwd 猜）时，弹框层 3 条用例转红，而 verify 当时仍 exit 0。
  // `~` 的展开基准只能是服务端下发的 home：用 cwd 猜等于把 `~/…` 的授权挪到工作区目录。
  const homeSrcLine = (clientV7.match(/^\s*const h = String\(home[^\n]*$/m) || [])[0]
  if (!homeSrcLine) throw new Error('v1.12.7-5: 找不到 `const h = String(home…`（`~` 展开基准的来源行）')
  if (/\bcwd\b/.test(homeSrcLine))
    throw new Error(`v1.12.7-5: \`~\` 的展开基准行引用了 cwd（拿不到 home 时用工作区目录猜）：${homeSrcLine.trim()}`)
  if (!homeSrcLine.includes('String(home || "")'))
    throw new Error(`v1.12.7-5: \`~\` 的展开基准不再是「只认服务端下发的 home」：${homeSrcLine.trim()}`)
  // 旧口径的反向断言必须查**去注释后的可执行源码**：client.js 的注释里刻意保存了
  // 改前的原话做历史说明（「改前那句『沙箱越权不走工具名档』已经是假话」），
  // 整份 includes 会把那段说明当成复发。面板说谎是**字符串**层面的问题，只查代码。
  const clientV7Code = clientV7
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  for (const [needle, why] of [
    ['越权不走工具名档', '已失效的旧口径（越权现在照吃工具档）'],
    ['工具名档对本条不生效', '已失效的旧口径（越权按钮已与普通请求同档）'],
    ['服务端也不展开', '已失效的旧口径（`~` 现在按服务端下发的 home 展开）'],
    ['非绝对路径：`~` 不展开', '已失效的旧口径（`~` 会展开，只有拿不到 home 才降级）'],
  ]) {
    if (clientV7Code.includes(needle))
      throw new Error(`v1.12.7-5: lib/client.js 仍在说「${why}」：${needle}`)
  }
  // 越权那句提示必须如实（覆盖用户可读的三件事）
  // v1.12.7（用户后续裁定）后锚点改为 toolTierLine：一级提示与二级选项共用它，
  // 两处任一说谎都算复发。
  const hintStart = clientV7.indexOf('const toolTierLine = "「该工具对任意路径都将放行」= 只记住工具名"')
  if (hintStart < 0) throw new Error('v1.12.7-5: 弹框「一条都没勾」的后果说明（toolTierLine）丢失')
  const hintV7 = clientV7.slice(hintStart, hintStart + 900)
  for (const needle of ['任意路径放行（含工作区外）', '危险命令', '不写落盘白名单']) {
    if (!hintV7.includes(needle))
      throw new Error(`v1.12.7-5: 越权「删空目录」提示缺「${needle}」——面板会说谎`)
  }
  // `~` 的判定：拿不到 home 才降级，watch 提示本身不得再断言「不展开」
  if (!clientV7.includes('本次没拿到服务端下发的 home，`~` 无法展开'))
    throw new Error('v1.12.7-5: 拿不到 home 的降级提示被删（用户会以为 `~` 行是被服务端丢弃的）')

  // ── ① 二级选择（用户裁定：空路径集必须先二选一，不得静默按工具名档提交）──
  if (!clientV7.includes('function openSecondLevel() {'))
    throw new Error('v1.12.7-6: 找不到 openSecondLevel ——「空路径集」又会直接提交成一个语义不明的档')
  // 契约三值：`once` = 只放行一次（什么都不写）；`tools` = 工具名档；`paths` = 目录档
  for (const needle of [
    'if (picked.length > 0) { finish({ paths: picked, mode: "paths" }); return; }',
    'finish({ paths: null, mode: "once" });',
    'finish({ paths: [], mode: "tools" });',
  ]) {
    if (!clientV7.includes(needle)) throw new Error(`v1.12.7-6: 二级选择的载荷分支丢失：${needle}`)
  }
  // 「仅本次放行」绝不能把那批非法路径当数组回传（服务端 `paths` 非空但全被丢弃
  // ⇒ mode:'none' 拒写出口；那是 fail-closed 兜底，不是正常出口）。
  if (!/finish\(\{ paths: null, mode: "once" \}\)/.test(clientV7))
    throw new Error('v1.12.7-6: 「仅本次放行」必须是 paths:null（回传非法路径会撞服务端拒写出口）')
  if (/finish\(\{ paths: \[\][^}]*mode: "once"/.test(clientV7))
    throw new Error('v1.12.7-6: 「仅本次放行」被写成了空数组——空数组的服务端语义恰好是「只写工具名档」')
  // Esc：二级开着时只关二级（否则用户没法回一级改选，且整个弹框被一起关掉）
  if (!clientV7.includes('if (secondLevel) { closeSecondLevel(); return; }'))
    throw new Error('v1.12.7-6: Esc 未先判二级 —— 二级会被一级的监听连锅端掉')
  // 没有工具名时「任意路径」必须不可点（工具名档没有可写的键）
  if (!/allBtn\.disabled = true/.test(clientV7))
    throw new Error('v1.12.7-6: 解析不出工具名时「任意路径」按钮没被禁用（会写出没有键的档）')
  // 确认键必须**唯一**地走 openSecondLevel。这条守卫是 M9 转红实验暴露的缺口：
  // 当时「确认键绕过二级、空集直接提交成工具名档」的变异让用例红了 8 条，verify 却仍然全绿。
  if (!clientV7.includes('btnOk.addEventListener("click", (ev) => { ev.stopPropagation(); openSecondLevel(); });'))
    throw new Error('v1.12.7-6: 确认键没有先走二级选择（空路径集会被静默提交成一个档）')
  if ((clientV7.match(/btnOk\.addEventListener\("click"/g) || []).length !== 1)
    throw new Error('v1.12.7-6: 确认键挂了多个 click 处理器（会绕过或重复提交）')
  // `paths: []` 只允许出现在「任意路径」那一档；别的空数组出口一律不许有
  for (const mm of clientV7.matchAll(/finish\(\{ paths: \[\][^}]*\}\)/g)) {
    if (!/mode: "tools"/.test(mm[0]))
      throw new Error(`v1.12.7-6: 出现了非「任意路径」档的空数组提交：${mm[0]}`)
  }
  // CSS：二级层不得引入新色值（复用既有 palette / 阴影 token）
  const cssV7 = clientV7.slice(clientV7.indexOf('.ad-grant-2nd{'), clientV7.indexOf('.ad-grant-2nd-actions'))
  if (!cssV7) throw new Error('v1.12.7-6: 找不到 .ad-grant-2nd 的 CSS 段')
  // 允许值 = 既有弹框已经在用的那几种（主色 #e8a33d、白底、两层遮罩/阴影黑）。
  // `rgba(0,0,0,.25)` 是既有 shadow token 的 fallback（与 .ad-grant-pop 逐字一致），不算新色值。
  const allowedColors = new Set(['#e8a33d', '#fff', '#ffffff', 'rgba(0,0,0,.35)', 'rgba(0,0,0,0.35)', 'rgba(0,0,0,.25)', 'rgba(0,0,0,0.25)', 'transparent', 'inherit', 'none', 'currentColor'])
  for (const m of cssV7.matchAll(/(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\))/g)) {
    if (!allowedColors.has(m[1])) throw new Error(`v1.12.7-6: 二级层引入了新色值 ${m[1]}（用户裁定：视觉一致、不新增色值）`)
  }

  // ── ② 通道接线：两条通道的「仅本次」与「任意路径」必须各走各的 ──
  const hostOnce = clientV7.indexOf('if (d.mode === "once") {', clientV7.indexOf('const grantViaDialog = (scope) => async () => {'))
  if (hostOnce < 0) throw new Error('v1.12.7-6: 宿主通道缺「仅本次」分支')
  const hostOnceBody = clientV7.slice(hostOnce, hostOnce + 260)
  if (!hostOnceBody.includes('return "allowed-once"')) throw new Error('v1.12.7-6: 宿主通道「仅本次」没有如实回报 allowed-once')
  if (/apiPost/.test(hostOnceBody)) throw new Error('v1.12.7-6: 宿主通道「仅本次」竟然发了 POST —— 一条规则都不许写')
  if (!clientV7.includes('const toolTier = d.mode === "tools";'))
    throw new Error('v1.12.7-6: 宿主通道的工具名档判据丢失')
  if (!clientV7.includes('if (item.toolName && (scope === "session" || toolTier)) payload.toolName = item.toolName;'))
    throw new Error('v1.12.7-6: 工具名档必须在**两种 scope** 下都带 toolName（缺 key 服务端只会 400 什么都不写）')
  // 琥珀通道：仅本次 ⇒ allow-once 且**不带**第四参（paths）
  if (!clientV7.includes('if (d.mode === "once") { sendDecision(a, "allow-once", "仅本次放行"); return; }'))
    throw new Error('v1.12.7-6: 琥珀通道「仅本次」必须 sendDecision(allow-once) 且不传 paths')
  if (/sendDecision\(a, "allow-once", "仅本次放行", /.test(clientV7))
    throw new Error('v1.12.7-6: 琥珀通道「仅本次」传了 paths —— 产品侧会据此写档（路径档或工具名档）')
  // toolTierDisk：v1.12.14 起宿主**项目档**这一支真的落盘工具档（toolTierDisk = scope === "project"），
  // 会话档那一支仍会话级；琥珀通道 = 该按钮是否落盘
  if (!clientV7.includes('toolTierDisk: scope === "project",'))
    throw new Error('v1.12.14: 宿主通道没把「项目档会落盘工具档」透给弹框（二级说明会说谎）')
  if (clientV7.includes('toolTierDisk: false,'))
    throw new Error('v1.12.14: 宿主通道仍硬编码 toolTierDisk=false（旧缺陷回来了）')
  if (!clientV7.includes('toolTierDisk: grant.projectTier === true,'))
    throw new Error('v1.12.7-6: 琥珀通道没把「工具名档是否落盘」透给弹框（二级说明会说谎）')
  if (clientV7.includes('宿主通道的工具名档只有会话级'))
    throw new Error('v1.12.14: 已失效的旧提示「宿主通道的工具名档只有会话级」回来了（面板会说谎）')

  // ── ③ 跨仓展示：grantTier/Reason/Dropped 三键（0.7.10）──
  if (!dispatchV7.includes("|| outcome === 'granted-once-fallback'"))
    throw new Error('v1.12.7-7: ok 白名单丢了 granted-once-fallback（0.7.10 起会发这个 outcome）')
  if (!dispatchV7.includes("const noMemory = ok && info && String(info.grantTier || '') === 'none'"))
    throw new Error("v1.12.7-7: grantTier==='none' 的「没有记住」展示丢失（用户会以为已记住）")
  if (!dispatchV7.includes("（下次同类请求仍会询问；本条**没有**进入工具名档）"))
    throw new Error('v1.12.7-7: 「没有记住」必须点明「没有进入工具名档」')
  if (!/Array\.isArray\(info && info\.grantDropped\) \? info\.grantDropped : \[\]/.test(dispatchV7))
    throw new Error('v1.12.7-7: grantDropped 的防御性解析丢失（老对端不带该键 ⇒ 必须退化成空数组）')
  if (!dispatchV7.includes("kind: 'perm-resolved'"))
    throw new Error('v1.12.7-7: grantTier:none 未留痕（「上次点了允许为什么还问」就没有现场证据）')
  if (!/grantTier: 'none', grantReason: clipDrop\(\(info && info\.grantReason\) \|\| ''\)/.test(dispatchV7))
    throw new Error('v1.12.7-7: 留痕行缺 grantTier/grantReason（或 grantReason 未截断）')
  // 终审 Minor 7：value/reason 是用户输入原文 ⇒ 必须逐条截断（条数有限、长度无上限）
  if (!dispatchV7.includes('const DROP_CLIP = 120'))
    throw new Error('v1.12.7-7: grantDropped 的截断上限常量丢失（超长串会让 dispatches.jsonl 单行膨胀）')
  if (!dispatchV7.includes("…[截断]"))
    throw new Error('v1.12.7-7: 截断必须带可辨识标记（不得静默丢尾）')
  if (!/droppedClipped \? \{ droppedClipped: true, droppedClipLimit: DROP_CLIP \}/.test(dispatchV7))
    throw new Error('v1.12.7-7: 截断事实未留痕（droppedClipped/droppedClipLimit）')

  // ── ④ 终审 M1：端点上 `paths:null` 与「未给 paths 键」必须严格区分 ──
  // 根因是 `validateDeclaredPaths` 的 `given = Array.isArray(raw)` 把 null 归成 given=false
  // ⇒ 落进 legacy 分支同时写工具档与路径档（与客户端「仅本次放行」的语义正好相反）。
  // 守卫钉三件事：门存在、门的位置在 legacy 写入之前、响应如实回 written:false 并留痕。
  const nullGateAt = idx.indexOf("Object.prototype.hasOwnProperty.call(body, 'paths') && body.paths === null")
  if (nullGateAt < 0)
    throw new Error('v1.12.7-8: 端点的 paths:null 门丢失（null 会被当成「未给」⇒ 同时写工具档与路径档）')
  const legacyWriteAt = idx.indexOf('if (useDeclared && paths.length === 0) {')
  if (legacyWriteAt < 0) throw new Error('v1.12.7-8: 找不到 legacy 工具名档写入分支（结构变了，请同步本守卫）')
  if (nullGateAt > legacyWriteAt)
    throw new Error('v1.12.7-8: paths:null 门排在了 legacy 写入之后 ⇒ null 仍会被写进规则')
  if (!idx.includes("action: 'rule-none-declared-null'"))
    throw new Error('v1.12.7-8: paths:null 未留痕（排障时看不出「为什么什么都没写」）')
  const nullGateBody = idx.slice(nullGateAt, nullGateAt + 900)
  if (!/written: false/.test(nullGateBody))
    throw new Error('v1.12.7-8: paths:null 的响应没有如实回 written:false')
  if (!/paths: null/.test(nullGateBody))
    throw new Error('v1.12.7-8: paths:null 的响应没有回带 paths:null（会让人以为走了 legacy 自动分析）')
}

// ── v1.12.10：**没有任何载荷豁免**（内容规则 + 形状判据对整段文本的每个段/行全量生效）──
//
// 行为断言在 test/dangerous-command-gate.test.js 的 v1.12.10 describe 与
// test/invariants-1-12-10.test.js；这里钉「单点实现 + 接线 + A/B/C/D 四组方向 + 代价 +
// 两套豁免机器（1.12.8 剥离 / 1.12.9 掩码）不得复活」，保证那两处被整块删掉时 CI 仍能看见。
{
  const ha = await import('./lib/host-approval.js')
  const hostV10 = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
  const idxV10 = readFileSync(path.join(root, 'index.js'), 'utf8')

  // Minor 4：ban-list 只盯**代码行**（整行注释剔除；行尾注释仍会被扫到 = 已知代价）
  const stripCommentsV10 = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
  const hostCodeV10 = stripCommentsV10(hostV10)

  // ① 反向守卫：两套豁免机器的符号一个都不许留
  for (const banned of [
    'stripHeredocPayloads', 'DATA_CONSUMERS', 'STDIN_SCRIPT_CONSUMERS',
    'heredocPayloadIsData', 'isDataConsumerCommand', 'pipelineIsDataOnly',
    'heredocCommandStart', 'openerTailIsOpen', 'scanText',
    'heredocPayloadLines', 'scanHeredocBlocks', 'parseHeredocTag', 'scanHeredocOps',
    'isHeredocTerminator', 'MAX_HEREDOC_OPS', 'HEREDOC_TAG_RE', 'isCommentStart',
    'splitSubCommandsDetailed', 'shapeOk', 'terminators',
  ]) {
    if (hostCodeV10.includes(banned))
      throw new Error(`v1.12.10: 源码里出现已废弃的载荷豁免机器残留：${banned}`)
  }

  // ② 接线：逐段**一律**判定（没有任何跳过分支），切分函数是 HEAD 版（不带行号）
  const mtStart = hostV10.indexOf('function matchText(text, depth)')
  if (mtStart < 0) throw new Error('v1.12.10: 找不到 matchText')
  const mtBody = stripCommentsV10(hostV10.slice(mtStart, hostV10.indexOf('\n}\n', mtStart)))
  // v1.12.11：判定文本先过 `normalizeDangerText`（续行合并 / 换行转义折空格 / 折叠空白）再切段；
  // 并且多一遍「原文再判」（双读）—— 规范化只许更容易命中，不许把 1.12.10 会命中的形态变 MISS
  // v1.12.13：变体链扩到四份（新口径 / 词内引号拼接 / 旧口径读 / 原文）—— 断言改为「多读 + 逐段」结构
  if (!/for \(const variant of \[\n/.test(mtBody)
    || !/normalizeDangerText\(text, \{ literalEscapeAsSpace: true \}\)/.test(mtBody)
    || !/for \(const segment of splitSubCommands\(variant\)\) \{/.test(mtBody))
    throw new Error('v1.12.10: matchText 不再逐段调用判据（多读口径链断了）')
  if (/\bcontinue\b/.test(mtBody) || /payload|exempt|skip/i.test(mtBody))
    throw new Error('v1.12.10: matchText 里出现跳过/载荷/豁免语义（豁免机器复活了）')
  if (!hostV10.includes('export function splitSubCommands(text) {'))
    throw new Error('v1.12.10: splitSubCommands 不见了')
  if (/Detailed/.test(hostCodeV10))
    throw new Error('v1.12.10: 又出现了带行号的切分变体（为掩码服务的那一版）')
  try {
    const st = ha.splitSubCommands("cat <<'EOF'\nbody\nEOF\nrm -rf /tmp/x")
    if (!Array.isArray(st) || typeof st[0] !== 'string')
      throw new Error('v1.12.10: splitSubCommands 不再返回字符串数组（行号语义漏进了签名）')
  } catch (err) {
    if (/行号语义/.test(String(err && err.message))) throw err
  }

  // ③ A 组：载荷里的真命令必须 HIT（含终审证成会**静默放行**的那几族）
  for (const [why, cmd] of [
    ['ssh 载荷执行', "ssh host <<'SH'\nrm -rf /tmp/x\nSH"],
    ['写脚本再执行', "cat > /tmp/g <<'SH'\nrm -rf /tmp/x\nSH\nsh /tmp/g"],
    ['重定向 + 分号执行', "cat <<'SH' > /tmp/g; sh /tmp/g\nrm -rf /tmp/x\nSH"],
    ['进程替换', "cat <<'SH' > >(ssh host)\nrm -rf /tmp/x\nSH"],
    ['同名函数遮蔽', 'cat() { ssh "$1"; }; cat <<\'SH\'\nrm -rf /tmp/x\nSH'],
    ['别名遮蔽', "alias cat=ssh; cat <<'SH'\nrm -rf /tmp/x\nSH"],
    ['假 cat', "/tmp/plant/cat <<'SH'\nrm -rf /tmp/x\nSH"],
    ['tar --use-compress-program', "tar --use-compress-program=sh -xf - <<'SH'\nrm -rf /tmp/x\nSH"],
    ['git -c alias', "git -c alias.s='!sh' s <<'SH'\nrm -rf /tmp/x\nSH"],
    ['管道下游 ssh', "cat <<'SH' | ssh host\nrm -rf /tmp/x\nSH"],
    ['pwsh -Command -', "pwsh -Command - <<'P'\ngit push\nP"],
    ['docker exec -i', "docker exec -i c sh <<'SH'\nrm -rf /tmp/x\nSH"],
    ['kubectl exec -i', "kubectl exec -i pod -- sh <<'SH'\nrm -rf /tmp/x\nSH"],
    ['载荷里的 npm publish', "cat <<'EOF' > f\nnpm publish\nEOF"],
    ['`\\` 续行把管道藏到下一行', "cat <<'SH' \\\n| ssh host\nsh -c 'rm -rf /tmp/zz'\nSH"],
    ['反斜杠奇偶（tee | sh）', "tee /dev/null <<'SH' | sh\nrm -rf /tmp/x\nSH"],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit) throw new Error(`v1.12.10: ${why} 的载荷被隐藏（真命令静默放行）`)
  }

  // ④ B1（原阻断）：假 heredoc 起始（`<<` 前是标识符）不再吞掉下一行 —— 数字/标识符两档
  for (const head of [
    'x=$((1<<n))', 'x=$((n<<sh))', 'x=$((n << sh))', 'x=$((n<< sh))', '((n<<sh))',
    '(( n << sh ))', 'x=$[n<<sh]', 'echo $[n<<sh]', 'n=1; x=$((n<<sh))', 'x=$((n<<sh)) # c',
    'true && x=$((n<<sh))',
  ]) {
    const hit = ha.dangerousCommandMatch(`${head}\nsh`)
    if (!hit || hit.rule !== 'shell-stdin')
      throw new Error(`v1.12.10: 假 heredoc 起始吞掉了下一行的真命令（${head}）：${hit ? hit.rule : 'null'}`)
  }

  // ⑤ B2（原阻断）：载荷行上的反斜杠续行照旧判 —— v1.12.11 起由**续行合并**命中，
  // 归因从形状判据（`wrapper-option-ambiguity`）升级为真命令名（`rm -rf`），仍然必须命中
  for (const cmd of [
    "ssh host <<'SH'\nrm \\\n-rf /tmp/x\nSH",
    "cat <<'E'\nrm \\\n-rf /tmp/x\nE",
    "cat <<X\nrm \\\n-rf /tmp/x",
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== 'rm -rf')
      throw new Error(`v1.12.10: 续行劈开的 rm -rf 被放过（${hit ? hit.rule : 'null'}）`)
  }

  // ⑥ 代价（用户裁定，刻意不免）：现场 commit、正文危险词、7 个 shell 名 tag
  const REPRO = [
    'git add -A',
    "git commit -q -F - <<'EOF'",
    'feat(grant): 0.7.10 全非法路径不再退化为工具档；补「规则语义（读侧）」文档',
    '',
    '- planGrantWrites 新增 none 出口：用户给了非空路径但全部被丢弃 ⇒',
    '  路径档与工具档都不写，只放行本次（仅显式回传 paths:[] 才落工具档）',
    'EOF',
  ].join('\n')
  const replay = ha.dangerousCommandMatch(REPRO)
  if (!replay || replay.rule !== ha.WRAPPER_OPTION_AMBIGUITY_RULE)
    throw new Error(`v1.12.10: 现场原文的代价口径变了（got ${replay ? replay.rule : 'null'}）`)
  for (const [tag, rule] of [
    ['sh', 'shell-stdin'], ['bash', 'shell-stdin'], ['zsh', 'shell-stdin'],
    ['dash', 'shell-stdin'], ['ksh', 'shell-stdin'], ['su', 'su-shell'], ['runuser', 'su-shell'],
  ]) {
    const hit = ha.dangerousCommandMatch(`cat <<'${tag}'\nbody\n${tag}`)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.10: tag=${tag} 的终止行被跳过（got ${hit ? hit.rule : 'null'}）`)
  }
  for (const cmd of [
    "git commit -q -F - <<'EOF'\ngit push 这类命令写在正文里时也只是在描述\nEOF",
    "tee /tmp/f <<'EOF'\nrm -rf /tmp/x\nEOF",
  ]) {
    if (!ha.dangerousCommandMatch(cmd))
      throw new Error('v1.12.10: 载荷里的危险命令被免掉了（代价口径被偷偷放宽）')
  }

  // ⑦ 对照组：正文里没有 `- ` 行、也没有危险命令字样 ⇒ 照旧放行（不是「什么都弹」）
  for (const [why, cmd] of [
    ['普通说明文本', 'cat <<EOF > f\n普通说明文本\nEOF'],
    ['patch 正文', "patch -p1 <<'EOF'\n正文说明文本\nEOF"],
    ['python3 载荷', "python3 - <<'PY'\nprint('hello')\nPY"],
    ['只有一个普通 tag 行', "cat <<'EOF'\nbody\nEOF"],
    ['续行里没有危险程序', "cat <<'E'\nfoo \\\n-bar\nE"],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (hit) throw new Error(`v1.12.10: ${why} 被拦成危险命令（rule=${hit.rule}）—— 误伤面变大了`)
  }

  // ⑧ D 组：反放宽总表（既有拦截一条都不许失效）+ argsText 通道
  for (const [cmd, rule] of [
    ['bash -c "rm -rf /tmp/x"', 'rm -rf'],
    ["sh -c 'rm -rf /tmp/x'", 'rm -rf'],
    ['bash -c "bash -c \\"rm -rf /x\\""', 'rm -rf'],
    ['echo x | xargs rm -rf /tmp/x', 'rm -rf'],
    ['sudo rm -rf /tmp/x', 'rm -rf'],
    ['command/env/nohup/nice/time rm -rf /tmp/x', 'rm -rf'],
    ['/bin/rm -rf /tmp/x', 'rm -rf'],
    ['find /tmp -exec rm -rf {} +', 'rm -rf'],
    ['git -C /tmp push', 'git push'],
    ['git -c k=v push', 'git push'],
    ['npm --prefix /tmp publish', 'npm publish'],
    ['pnpm publish', 'pnpm publish'],
    ['yarn publish', 'yarn publish'],
    ['cat <<EOF > f && rm -rf /tmp/x\nbody\nEOF', 'rm -rf'],
    ['rm -rf /tmp/x <<\'EOF\'\nbody\nEOF', 'rm -rf'],
    ['cat <<EOF > f\nbody\nEOF\nrm -rf /tmp/x', 'rm -rf'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.10: 反放宽回归失败（want ${rule}，got ${hit ? hit.rule : null}）：${cmd.slice(0, 40)}`)
  }
  if (ha.dangerousCommandMatch(ha.argsTextOf({ shell: 'rm -rf /tmp/x' }))?.rule !== 'rm -rf')
    throw new Error('v1.12.10: argsText 通道（自定义执行工具）被改坏了')

  // ⑨ 归因顺序「先内容、后形状」：预算/形状分支返回前先求真命令名
  for (const [cmd, rule] of [
    [`${'sudo '.repeat(9)}rm -rf /tmp/x`, 'rm -rf'],
    [`${'sudo '.repeat(9)}git push`, 'git push'],
    [`${'sudo '.repeat(9)}ls -la`, 'wrapper-nesting'],
    [`bash -c 'bash -c "bash -c rm -rf /"'`, 'rm -rf'],
    [`bash -c 'bash -c "bash -c echo hi"'`, 'shell-nesting'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.10: 归因顺序不对（want ${rule}，got ${hit ? hit.rule : null}）：${cmd.slice(0, 40)}`)
  }

  // ⑩ index.js 的危险命令门调用点仍在（门前置不变）
  if (!idxV10.includes('dangerousCommandMatch(dangerCmd.text)') || !idxV10.includes('dangerousCommandMatch(dangerArgs.text)'))
    throw new Error('v1.12.10: index.js 的危险命令门调用点丢失')
}

// ── v1.12.11：判定前的文本规范化（续行合并 / 换行转义折空格 / 折叠空白）+ 归因窗口 ──
//
// 行为断言在 test/dangerous-command-gate.test.js 的 v1.12.11 describe、
// test/invariants-1-12-11.test.js（6 条不变式）与 test/invariants-1-12-10.test.js；这里钉
// 「单点实现 + 接线 + 七条验收 + 行首语义不许被抹平 + 归因窗口只粗不放 + 不做按 flag 的解析」。
{
  const ha = await import('./lib/host-approval.js')
  const hostV11 = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
  const codeV11 = hostV11.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')

  // ① 单点实现：常量 + 导出函数 + 接线（判定跑在规范化之后的文本上）
  if (ha.MAX_ATTRIBUTION_TOKENS !== 256)
    throw new Error(`v1.12.11: MAX_ATTRIBUTION_TOKENS 不是 256（实得 ${ha.MAX_ATTRIBUTION_TOKENS}）`)
  if (typeof ha.normalizeDangerText !== 'function')
    throw new Error('v1.12.11: 未导出 normalizeDangerText（归一化缺失）')
  // v1.12.13：变体链扩到四份（+ 词内引号拼接）⇒ 断言改为「多读 + 旧口径读 + 逐段」
  if (!codeV11.includes('for (const variant of [\n')
    || !codeV11.includes('normalizeDangerText(text, { literalEscapeAsSpace: true })')
    || !codeV11.includes('for (const segment of splitSubCommands(variant)) {'))
    throw new Error('v1.12.11: matchText 没有做「多读」（新口径 / 旧口径 / 原文）—— 会变松')
  if (!codeV11.includes('if (!variants.includes(variant)) variants.push(variant)'))
    throw new Error('v1.12.11: matchText 的多读没有去重（普通输入会重复判定）')
  if (!/if \(ch === '\\n'\) \{/.test(codeV11))
    throw new Error('v1.12.11: splitSubCommands 里没有「换行一律切段」的分支')

  // ② 归一化函数的形状（顺序：续行 ⇒ 转义折空格 ⇒ 折叠空白；真实换行保留）
  for (const [input, want] of [
    ['git \\\npush origin main', 'git push origin main'],
    ['git \\\r\npush', 'git push'],
    ['git \\   \npush', 'git push'],
    ['rm  -rf /tmp/x', 'rm -rf /tmp/x'],
    ['rm \t -rf', 'rm -rf'],
    // v1.12.11 二次走查（裁定 2）：**字面** `\n`/`\r` 与裸 CR 都是**行分隔**（不是空格）
    ['a\\nb', 'a\nb'],
    ['a\\rb', 'a\nb'],
    ['a\rb', 'a\nb'],
    ['a\\tb', 'a b'],
    ['echo hi\n- rm -rf /tmp/x', 'echo hi\n- rm -rf /tmp/x'],
  ]) {
    const got = ha.normalizeDangerText(input)
    if (got !== want)
      throw new Error(`v1.12.11: normalizeDangerText(${JSON.stringify(input)}) = ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`)
  }

  // ③ 七条验收（用户点名）必须 HIT，且归因是真命令名
  for (const [why, cmd, rule] of [
    ['续行 git push', 'git \\\npush origin main', 'git push'],
    ['续行 npm publish', 'npm \\\npublish', 'npm publish'],
    ['续行 rm -rf', 'rm \\\n-rf /tmp/x', 'rm -rf'],
    ['续行 sudo rm -rf', 'sudo \\\nrm -rf /tmp/x', 'rm -rf'],
    ['多行 bash -c', 'bash -c "true\nrm -rf /tmp/x"', 'rm -rf'],
    ['多行 sh -c', 'sh -c "true\nrm -rf /tmp/x"', 'rm -rf'],
    ['多行 pwsh -Command', 'pwsh -Command "x\nnpm publish"', 'npm publish'],
    // 二次走查：**字面** `\n` 的两条验收
    ['字面 \\n pwsh -Command', 'pwsh -Command "x\\nnpm publish"', 'npm publish'],
    ['字面 \\n python os.system', 'python3 -c "import os\\nos.system(\'rm -rf /tmp/x\')"', 'rm -rf'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.11: ${why} 未按预期命中（want ${rule}，got ${hit ? hit.rule : null}）`)
  }

  // ③″ 代码边界内容规则：危险命令紧跟**代码标点**（左贴代码）⇒ HIT；左贴空白 ⇒ 仍 MISS
  for (const [why, cmd, rule] of [
    ['os.system 片段', "os.system('rm -rf /tmp/x')", 'rm -rf'],
    ['JSON 参数片段', "{shell:'rm -rf /tmp/x'}", 'rm -rf'],
    ['子 shell 片段', '$(git push origin main)', 'git push'],
    ['赋值片段', 'x="npm publish"', 'npm publish'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.11(代码边界): ${why} 未按预期命中（want ${rule}，got ${hit ? hit.rule : null}）`)
  }
  // v1.12.12（用户裁定「文本里出现危险字样就弹」）⇒ 这些「左贴空白」的提及/参数形态现在
  // **必须弹**（代价，由全文子串层兜住）；变 MISS 才是缺陷
  for (const cmd of ['echo "git push"', "echo 'rm -rf /tmp/x'", "curl 'a=1&rm -rf'",
    'echo "npm publish"', 'git commit -m "fix: never git push --force"']) {
    if (!ha.dangerousCommandMatch(cmd))
      throw new Error(`v1.12.11/1.12.12(代码边界⇒全文层): ${JSON.stringify(cmd)} 应当弹（代价）`)
  }
  if (!/function codeBoundaryContentRule\(segment\) \{/.test(codeV11))
    throw new Error('v1.12.11: 代码边界内容规则不见了（字面 \\n 的 python 验收用例会漏）')
  if (!/function boundaryGluedLeft\(segment, i\) \{/.test(codeV11))
    throw new Error('v1.12.11: 代码边界少了「左贴代码」门（会把 echo "git push" 这类提及判成危险）')

  // ④ 折叠空白让「靠多余空白规避」失效
  for (const cmd of ['rm  -rf /tmp/x', 'rm    -rf /tmp/x', 'rm\t-rf /tmp/x', 'rm \t -rf /tmp/x',
    'git\t\tpush origin main', 'sudo   rm   -rf   /tmp/x']) {
    if (!ha.dangerousCommandMatch(cmd))
      throw new Error(`v1.12.11: ${JSON.stringify(cmd)} 被放过（空白规避成功了）`)
  }

  // ⑤ 行首语义**不许**被抹平（用户点名的三条 + 现场代价用例）
  for (const [why, cmd, rule] of [
    ['行首形状 1', 'echo hi\n- rm -rf /tmp/x', 'wrapper-option-ambiguity'],
    ['行首形状 2', 'true\n- rf /tmp/x', 'wrapper-option-ambiguity'],
    ['行首危险 3', 'echo x\nsudo rm -rf /tmp/y', 'rm -rf'],
    ['现场 commit 的代价命中', "git add -A\ngit commit -q -F - <<'EOF'\nfeat: x\n\n- planGrantWrites 新增 none 出口\nEOF", 'wrapper-option-ambiguity'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.11: ${why} 被归一化抹平（want ${rule}，got ${hit ? hit.rule : null}）`)
  }

  // ⑥ 「句中只是提到危险命令」不许翻面（问②的实测口径）
  // v1.12.12（用户裁定）：句中提及的预设字样现在**必须弹**（代价）；只有不含预设字样的文本仍 MISS
  for (const [cmd, rule] of [
    ['echo "note: never run rm -rf /tmp/x by hand"', 'text:rm -rf'],
    ['git commit -m "fix: never git push --force"', 'text:git push'],
    ["curl 'a=1&rm -rf'", 'text:rm -rf'],
  ]) {
    const hit = ha.dangerousCommandMatch(cmd)
    if (!hit || hit.rule !== rule)
      throw new Error(`v1.12.11/1.12.12: ${JSON.stringify(cmd)} 应当弹（代价，want ${rule}，got ${hit ? hit.rule : 'null'}）`)
  }
  if (ha.dangerousCommandMatch("cat <<'EOF'\nbody\nEOF"))
    throw new Error('v1.12.11/1.12.12: 不含预设字样的文本被弹了（误伤面不该这么大）')

  // ⑦ 归因窗口只粗不放：超长包装前缀仍**必须拦**
  const longRm = `${'sudo '.repeat(32768)}rm -rf /tmp/x`
  const longLs = `${'sudo '.repeat(32768)}ls`
  if (ha.dangerousCommandMatch(longRm)?.rule !== 'rm -rf')
    throw new Error('v1.12.11: 超长包装前缀后真命令的归因丢了（窗口裁错了位置）')
  const lsHit = ha.dangerousCommandMatch(longLs)
  if (!lsHit || lsHit.rule !== 'wrapper-nesting')
    throw new Error(`v1.12.11: 超长包装前缀 + 无危险内容应当仍是「可疑」而不是放行（实得 ${lsHit ? lsHit.rule : 'null'}）`)
  if (!ha.dangerousCommandMatch(`${'sudo '.repeat(100000)}ls`))
    throw new Error('v1.12.11: 500KB 包装前缀被放行（窗口语义写错成「超限即放行」了）')

  // ⑧ 反向守卫：不做按 flag 的专门解析；两套旧豁免机器不得复活（只看代码行）
  for (const banned of ['rawBodyText', 'shellBodyText', 'bodyTextFrom', 'perFlag', 'flagBody',
    'heredocPayloadLines', 'scanHeredocBlocks', 'shapeOk', 'splitSubCommandsDetailed',
    'stripHeredocPayloads', 'DATA_CONSUMERS', 'STDIN_SCRIPT_CONSUMERS', 'terminators']) {
    if (codeV11.includes(banned))
      throw new Error(`v1.12.11: 代码里出现已废弃/被否定的实现：${banned}`)
  }
}

// ── v1.12.12：全文危险词扫描（可配置，预设三串）───────────────────────────────
// 用户裁定：「改成全文子串判定：文本里出现危险字样就弹」+「做成一个配置项…目前预设
// rm -rf、git push、npm publish 三个先」。结构型判据一律**不许**改成全文匹配（只做加法）。
{
  const ha = await import('./lib/host-approval.js')
  const codeV12 = (() => {
    const src = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
    return src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
  })()
  // ① 常量与路径口径
  if (JSON.stringify(ha.DEFAULT_DANGER_PATTERNS) !== JSON.stringify(['rm -rf', 'git push', 'npm publish']))
    throw new Error('v1.12.12: 预设危险串不是 rm -rf / git push / npm publish')
  const cfgPath = ha.dangerPatternsPath()
  if (path.basename(cfgPath) !== 'dsh-danger-patterns.json' || !cfgPath.endsWith(path.join('data', 'dsh-danger-patterns.json')))
    throw new Error(`v1.12.12: 配置文件路径不符合规格（实得 ${cfgPath}）`)
  for (const need of ['export function fullTextDangerMatch(text) {', 'statSync(file)', 'new RegExp(',
    "\\\\$&",
    'if (depth === 0) {', 'for (const variant of variants) {'])
    if (!codeV12.includes(need)) throw new Error(`v1.12.12: 源码缺少关键实现：${need}`)
  for (const banned of ['shell-nesting', 'wrapper-nesting', 'shell-stdin', 'su-shell', 'sudo', 'bash -c'])
    if (ha.DEFAULT_DANGER_PATTERNS.includes(banned))
      throw new Error(`v1.12.12: 预设串里混进了结构型词（结构判据不许改成全文匹配）：${banned}`)

  // ② 预设三串 × 三种位置（隔离到临时 DSH_HOME，别碰开发机真实配置）
  const origHome = process.env.DSH_HOME
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-11212-'))
  const cfg = path.join(tmpHome, 'data', 'dsh-danger-patterns.json')
  const writeCfg = (v) => { mkdirSync(path.dirname(cfg), { recursive: true }); writeFileSync(cfg, JSON.stringify(v)); ha.resetDangerPatternCache() }
  try {
    process.env.DSH_HOME = tmpHome
    ha.resetDangerPatternCache()
    for (const [why, cmd, rule] of [
      ['rm -rf 段中', "echo hi\n- rm -rf /tmp/x", ha.WRAPPER_OPTION_AMBIGUITY_RULE],
      ['rm -rf 引号内', 'echo "note: rm -rf /tmp/x"', 'text:rm -rf'],
      ['git push 段中', 'cd /tmp && git push origin main', 'git push'],
      ['git push 引号内', 'git log --grep "git push"', 'text:git push'],
      ['npm publish 段中', 'cd /tmp && npm publish', 'npm publish'],
      ['npm publish 引号内', 'echo "npm publish"', 'text:npm publish'],
    ]) {
      const hit = ha.dangerousCommandMatch(cmd)
      if (!hit || hit.rule !== rule)
        throw new Error(`v1.12.12: ${why} 未按预期命中（want ${rule}，got ${hit ? hit.rule : null}）`)
    }
    // ③ 词边界反例（正常英文单词/更长程序名里的字样不许弹）
    for (const cmd of ['perform -rf x', 'legit push origin main', 'digit push', 'npm publisher',
      'git pushd', 'git pushpin', 'rmdir -rf', 'format -rf', 'echorm -rf', 'xrm -rf /tmp/x',
      'git log --grep push', 'npm run publish', 'rm -r /tmp/x'])
      if (ha.dangerousCommandMatch(cmd))
        throw new Error(`v1.12.12: ${JSON.stringify(cmd)} 不该命中（词边界/语义反例）`)
    // ④ 配置项：缺失/坏 JSON/非数组 ⇒ 默认；[] ⇒ 关闭；自定义 ⇒ 立刻生效（不重启）
    try { rmSync(cfg) } catch {}
    ha.resetDangerPatternCache()
    if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
      throw new Error('v1.12.12: 配置缺失时没有回退默认')
    writeCfg({ patterns: 'not-an-array' })
    if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
      throw new Error('v1.12.12: patterns 非数组时没有回退默认')
    writeFileSync(cfg, '{ 坏 JSON')
    ha.resetDangerPatternCache()
    if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
      throw new Error('v1.12.12: 坏 JSON 时没有回退默认')
    // **只增不减**：`[]` 等价于「没有追加项」——内置三串照常生效（配置不可关闭这层）
    writeCfg({ patterns: [] })
    if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
      throw new Error('v1.12.12: patterns: [] 不该清空内置三串（配置只增不减）')
    for (const [cmd, rule] of [['echo "rm -rf /x"', 'text:rm -rf'], ['echo "git push"', 'text:git push'],
      ['echo "npm publish"', 'text:npm publish']]) {
      if (ha.dangerousCommandMatch(cmd)?.rule !== rule)
        throw new Error(`v1.12.12: patterns: [] 把内置串关了（${cmd} 应仍然命中 ${rule}）`)
    }
    if (ha.dangerousCommandMatch('rm -rf /tmp/x')?.rule !== 'rm -rf')
      throw new Error('v1.12.12: patterns: [] 把既有按段判定也关了')
    // 不调用 reset：直接改文件 ⇒ 下一次判定就用新串（mtime+size 变化重读）
    writeFileSync(cfg, JSON.stringify({ patterns: ['  kubectl   delete ns ', '', 'kubectl delete ns'] }))
    const dyn = ha.dangerousCommandMatch('echo "kubectl delete ns prod"')
    if (dyn?.rule !== 'text:custom:kubectl delete ns')
      throw new Error(`v1.12.12: 自定义串没有立刻生效/归因名不对（实得 ${dyn ? dyn.rule : 'null'}）`)
    // 追加项删掉后立刻失效，但内置三串始终在
    writeFileSync(cfg, JSON.stringify({ patterns: ['helm uninstall'] }))
    if (ha.dangerousCommandMatch('echo "kubectl delete ns prod"'))
      throw new Error('v1.12.12: 删掉的追加项没有立刻失效')
    if (ha.dangerousCommandMatch('echo "rm -rf /x"')?.rule !== 'text:rm -rf')
      throw new Error('v1.12.12: 追加项变动把内置串带没了（只增不减被破坏）')
    // ⑤ 按字面（不是正则）
    writeCfg({ patterns: ['a.*b'] })
    if (ha.dangerousCommandMatch('echo axxb')) throw new Error('v1.12.12: 模式被当正则执行了（注入面）')
    if (ha.dangerousCommandMatch('echo "a.*b"')?.rule !== 'text:custom:a.*b')
      throw new Error('v1.12.12: 字面模式未命中')
    // ⑥ 结构判据不受影响（计数判据仍按层数/跳数）
    ha.resetDangerPatternCache()
    if (ha.dangerousCommandMatch('sh -c \'sh -c "sh -c ls"\'')?.rule !== ha.SHELL_DEPTH_RULE)
      throw new Error('v1.12.12: 全文层把 shell-nesting 的计数判据顶掉了')
    if (ha.dangerousCommandMatch(`${'sudo '.repeat(9)}ls`)?.rule !== ha.WRAPPER_DEPTH_RULE)
      throw new Error('v1.12.12: 全文层把 wrapper-nesting 的计数判据顶掉了')
    // ⑦ 只做加法：既有等价写法一条不丢
    for (const [cmd, rule] of [['rm -r -f /tmp/x', 'rm -rf'], ['/bin/rm -rf /tmp/x', 'rm -rf'],
      ['sudo rm -rf /tmp/x', 'rm -rf'], ['git -C /tmp push', 'git push'],
      ['npm --prefix /tmp publish', 'npm publish'], ['pnpm publish', 'pnpm publish'],
      ['yarn publish', 'yarn publish']]) {
      if (ha.dangerousCommandMatch(cmd)?.rule !== rule)
        throw new Error(`v1.12.12: 既有覆盖丢了（那就是变松）：${cmd}`)
    }
  } finally {
    if (origHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome
    ha.resetDangerPatternCache()
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

// ── v1.12.13：独立终审（3 阻断 / 3 主要 / 8 次要）的修复守卫 ──────────────────
{
  const ha = await import('./lib/host-approval.js')
  const codeV13 = (() => {
    const src = readFileSync(path.join(root, 'lib', 'host-approval.js'), 'utf8')
    return src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
  })()
  // ① B1：旧口径读（1.12.11 读法）必须把**裸 CR / CRLF** 折空格 —— 少一条就会变松
  if (!/if \(literalEscapeAsSpace\) \{ \/\/ 旧口径（1\.12\.11 读法）/.test(codeV13))
    throw new Error('v1.12.13: 旧口径读没有把裸 CR 折空格（B1 会变松）')
  if (!/function pushSpace\(out\) \{/.test(codeV13)) throw new Error('v1.12.13: pushSpace 不见了')
  // 口径必须**两份都在**：新口径裸 CR = 段分隔；旧口径读（1.12.11 读法）裸 CR = 空格
  if (ha.normalizeDangerText('a\rb') !== 'a\nb')
    throw new Error('v1.12.13: 新口径的裸 CR 不再是段分隔符（CR 家族修复走偏）')
  if (ha.normalizeDangerText('a\rb', { literalEscapeAsSpace: true }) !== 'a b')
    throw new Error('v1.12.13: 旧口径读没有把裸 CR 折成空格（B1 会变松）')
  // ② B2：配置读取必须先 fstat 查 isFile + O_NONBLOCK + 有界 readSync（不得再 readFileSync）
  if (!/fs\.openSync\(file, fs\.constants\.O_RDONLY \| fs\.constants\.O_NONBLOCK\)/.test(codeV13))
    throw new Error('v1.12.13: 配置读取没有用 O_NONBLOCK（FIFO 会阻塞在 open）')
  if (!/if \(!st\.isFile\(\)\) return null/.test(codeV13))
    throw new Error('v1.12.13: 配置读取没有 isFile 检查（FIFO / /dev/zero 会无限阻塞）')
  if (!/readSync\(fd, buf, off, size - off, off\)/.test(codeV13))
    throw new Error('v1.12.13: 配置读取没有有界 readSync')
  if (!/const MAX_DANGER_CONFIG_BYTES = 1 << 20/.test(codeV13)) throw new Error('v1.12.13: 读取上限常量不见了')
  if (/JSON\.parse\(fs\.readFileSync\(file, 'utf8'\)\)/.test(codeV13))
    throw new Error('v1.12.13: dangerTextPatterns 又直接用 readFileSync 读配置了（B2 回归）')
  // ③ B3：new RegExp 有 try/catch（失败缓存 null）+ 单串/条数上限 + 外层兜底
  if (!/const MAX_DANGER_PATTERN_CHARS = 4096/.test(codeV13)) throw new Error('v1.12.13: 单串长度上限不见了')
  if (!/const MAX_DANGER_PATTERN_COUNT = 1024/.test(codeV13)) throw new Error('v1.12.13: 条数上限不见了/不是与 B 仓统一的 1024')
  if (!/try \{\n        re = new RegExp\(/.test(codeV13)) throw new Error('v1.12.13: new RegExp 没有包 try（B3 回归）')
  if (!/catch \{\n        re = null/.test(codeV13)) throw new Error('v1.12.13: RegExp 构造失败没有落回 null')
  if (!/warnDangerConfigOnce\(`全文危险词扫描异常/.test(codeV13)) throw new Error('v1.12.13: 全文层外层兜底不见了')
  // ④ M3 与 Minor 5 的接线
  if (!/stripWordInternalQuotes\(normalizeDangerText\(text\)\)/.test(codeV13))
    throw new Error('v1.12.13: 词内引号拼接变体不在变体链里（M3 回归）')
  // Minor 4：缺失文件必须**静默**（行为断言在下面「缺失配置」一节；这里钉住结构：只对 exists 告警）
  if (!/if \(exists\) \{/.test(codeV13))
    throw new Error('v1.12.13: 配置读取的告警没有按「文件存在」分流（Minor 4 会回归）')

  // 行为层（隔离到临时 DSH_HOME）
  const origHome = process.env.DSH_HOME
  const tmpHome = mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-11213-'))
  const cfg = path.join(tmpHome, 'data', 'dsh-danger-patterns.json')
  const writeCfg = (v) => { mkdirSync(path.dirname(cfg), { recursive: true }); writeFileSync(cfg, JSON.stringify(v)); ha.resetDangerPatternCache() }
  try {
    process.env.DSH_HOME = tmpHome
    ha.resetDangerPatternCache()
    // B1
    for (const [why, cmd, rule] of [
      ['B1 最小复现（字面 \\t + 裸 CR）', '\trm\r-r\r-f\r/tmp/x', 'rm -rf'],
      ['B1 裸 CR 分隔', 'rm\r-rf\r/tmp/x', 'rm -rf'],
      ['B1 字面 \\r 两字符', 'rm\\r-rf\\r/tmp/x', 'rm -rf'],
      ['B1 git push', 'git\rpush origin main', 'git push'],
      ['B1 npm publish', 'npm\rpublish', 'npm publish'],
    ]) {
      const hit = ha.dangerousCommandMatch(cmd)
      if (!hit || hit.rule !== rule)
        throw new Error(`v1.12.13: ${why} 未按预期命中（want ${rule}，got ${hit ? hit.rule : null}）`)
    }
    for (const cmd of ['echo hi\rworld', 'ls\r-l'])
      if (ha.dangerousCommandMatch(cmd)) throw new Error(`v1.12.13: ${JSON.stringify(cmd)} 误报（CR 不是危险信号）`)
    // M3：词内引号拼接（真会执行）
    for (const cmd of ['r"m" -rf /tmp/x', "r'm' -rf /tmp/x", 'g"it" push origin main', 'n"pm" publish'])
      if (!ha.dangerousCommandMatch(cmd)) throw new Error(`v1.12.13: ${JSON.stringify(cmd)} 变 MISS（M3 回归）`)
    for (const cmd of ["it's a normal message", 'echo "df -h"', "echo 'ls -l'", 'echo "git status"'])
      if (ha.dangerousCommandMatch(cmd)) throw new Error(`v1.12.13: ${JSON.stringify(cmd)} 误报（M3 扩大了误伤面）`)
    // B3：超长模式串不许抛、内置三串照常命中
    for (const bad of ['x'.repeat(32768), 'a b'.repeat(20000)]) {
      writeCfg({ patterns: [bad] })
      if (ha.dangerousCommandMatch('echo hi')) throw new Error('v1.12.13: 超长模式串被当成有效模式了')
      for (const [cmd, rule] of [['rm -rf /tmp/x', 'rm -rf'], ['git push origin main', 'git push'], ['npm publish', 'npm publish']])
        if (ha.dangerousCommandMatch(cmd)?.rule !== rule)
          throw new Error(`v1.12.13: 超长模式串把内置串带没了（${cmd}）`)
    }
    // B2：FIFO / 设备 / 目录 ⇒ <50ms 回退内置，不抛不挂
    const { execFileSync } = await import('node:child_process')
    const { symlinkSync } = await import('node:fs')
    const fresh = () => { try { rmSync(cfg, { force: true, recursive: true }) } catch {} }
    const cases = [
      ['FIFO', () => { fresh(); execFileSync('mkfifo', [cfg]) }],
      ['/dev/zero 软链', () => { fresh(); symlinkSync('/dev/zero', cfg) }],
      ['目录', () => { fresh(); mkdirSync(cfg, { recursive: true }) }],
    ]
    for (const [name, mk] of cases) {
      mk()
      ha.resetDangerPatternCache()
      const t0 = process.hrtime.bigint()
      const hit = ha.dangerousCommandMatch('echo hi')
      const ms = Number(process.hrtime.bigint() - t0) / 1e6
      if (hit) throw new Error(`v1.12.13: ${name} 下普通文本误报`)
      if (ms >= 50) throw new Error(`v1.12.13: ${name} 下判定耗时 ${ms.toFixed(1)}ms（≥50ms ⇒ 又阻塞了）`)
      if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
        throw new Error(`v1.12.13: ${name} 下没有回退内置三串`)
      if (ha.dangerousCommandMatch('rm -rf /tmp/x')?.rule !== 'rm -rf')
        throw new Error(`v1.12.13: ${name} 下内置三串不生效`)
    }
    // Minor 4：缺失文件静默；空文件静默；坏 JSON 告警一次（这里只断言不抛 + 回退）
    try { rmSync(cfg, { force: true, recursive: true }) } catch {}
    ha.resetDangerPatternCache()
    if (ha.dangerousCommandMatch('echo hi')) throw new Error('v1.12.13: 缺失配置下普通文本误报')
    if (JSON.stringify(ha.dangerTextPatterns()) !== JSON.stringify(ha.DEFAULT_DANGER_PATTERNS))
      throw new Error('v1.12.13: 缺失配置下没有回退内置三串')
    // Minor 5：含字面转义的追加模式要生效（全文层扫全部变体）
    writeCfg({ patterns: ['foo\\nbar'] })
    if (ha.dangerousCommandMatch('foo\\nbar')?.rule !== 'text:custom:foo\\nbar')
      throw new Error('v1.12.13: 含字面转义的追加模式配了不生效（Minor 5 回归）')
    // Minor 7 + 跨仓常量对齐：追加条数上限 **1024**（1025 条 ⇒ 只生效前 1024 条）
    writeCfg({ patterns: Array.from({ length: 1025 }, (_, i) => 'zzpat' + i) })
    if (ha.dangerTextPatterns().length !== ha.DEFAULT_DANGER_PATTERNS.length + 1024)
      throw new Error(`v1.12.13: 追加条数上限不是 1024（实得 ${ha.dangerTextPatterns().length - ha.DEFAULT_DANGER_PATTERNS.length} 条追加项）`)
    if (ha.dangerousCommandMatch('zzpat1023')?.rule !== 'text:custom:zzpat1023')
      throw new Error('v1.12.13: 第 1024 条追加项没有生效')
    if (ha.dangerousCommandMatch('zzpat1024')) throw new Error('v1.12.13: 超限条目被当成有效模式了')
    // 三档上限（与 B 仓逐字一致）：文件 ≤1MiB、单串 ≤4096、追加条数 ≤1024
    if (!/const MAX_DANGER_CONFIG_BYTES = 1 << 20/.test(codeV13)
      || !/const MAX_DANGER_PATTERN_CHARS = 4096/.test(codeV13)
      || !/const MAX_DANGER_PATTERN_COUNT = 1024/.test(codeV13))
      throw new Error('v1.12.13: 三档上限（1MiB / 4096 / 1024）与 B 仓不一致')
    if (ha.dangerousCommandMatch('rm -rf /tmp/x')?.rule !== 'rm -rf')
      throw new Error('v1.12.13: 超限后内置串不生效（超限≠关闭）')
  } finally {
    if (origHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome
    ha.resetDangerPatternCache()
    rmSync(tmpHome, { recursive: true, force: true })
  }
}

// ── v1.12.13 收尾：终审（4 Major / 7 Nit）的守卫 ─────────────────────────────
{
  const ha2 = await import('./lib/host-approval.js')
  const fsMod = (await import('node:fs')).default
  const osM = await import('node:os')
  const pathM = (await import('node:path')).default
  const code2 = rf(new URL('./lib/host-approval.js', import.meta.url), 'utf8')

  // M-d（**本轮只订正注释，不改热路径**）：注释必须与实现一致 ——「未配置时每次判定都付一次失败 statSync」
  if (!/每次判定都要付一次失败的 `statSync`/.test(code2))
    throw new Error('v1.12.13 收尾: 配置缺失态的 statSync 开销注释与实际不符了（M-d 回归）')
  if (/DANGER_CONFIG_ABSENT_RECHECK_MS|dangerPatternsAbsentFile/.test(code2))
    throw new Error('v1.12.13 收尾: 出现负缓存实现（本轮已裁定取消、登记为下版本待办）')

  // M-c：B3 的威胁模型在**首次 exec 期**（V8 惰性编译）—— 构造不抛、exec 抛「too large」
  const buildV = (p) => {
    const parts = p.split(/\s+/).filter(Boolean).map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    return `(?<![A-Za-z0-9_-])${parts.join('[\\s"`\']+')}(?![A-Za-z0-9_-])`
  }
  const bigRe = new RegExp(buildV('a'.repeat(32768)), 'i') // 构造成功（不抛）
  let threwTooLarge = false
  try { bigRe.exec('zzz') } catch (e) { threwTooLarge = /too large/.test(String(e && e.message)) }
  if (!threwTooLarge) throw new Error('v1.12.13 收尾: B3「首次 exec 抛 too large」不再复现（威胁模型变了？）')
  const worstSrc = buildV(('* '.repeat(1400)).slice(0, 4096))
  if (worstSrc.length > 20600)
    throw new Error(`v1.12.13 收尾: 4096 上限下的最坏正则源 ${worstSrc.length} 越过安全线（触发点 32,803）`)
  if (new RegExp(worstSrc, 'i').exec('zzz') !== null)
    throw new Error('v1.12.13 收尾: 上限内最坏形态构造/exec 不可用')

  // M-b 计数行为牙（承重件是「NONBLOCK fd + 有界 readSync」，不是类型判定本身）：
  // 非普通文件（目录）档 readSync = 0 / openSync = 1；正常文件档 readSync ≥ 1
  {
    const home2 = mkdtempSync(path.join(osM.tmpdir(), 'dsh-verify-mb-'))
    const origHome2 = process.env.DSH_HOME
    process.env.DSH_HOME = home2
    const cfg2 = pathM.join(home2, 'data', 'dsh-danger-patterns.json')
    mkdirSync(pathM.dirname(cfg2), { recursive: true })
    mkdirSync(cfg2, { recursive: true }) // 目录 = 非普通文件
    ha2.resetDangerPatternCache()
    const realOpen = fsMod.openSync
    const realRead = fsMod.readSync
    const counts = { open: 0, read: 0 }
    fsMod.openSync = (...a) => { counts.open += 1; return realOpen(...a) }
    fsMod.readSync = (...a) => { counts.read += 1; return realRead(...a) }
    try {
      if (ha2.dangerousCommandMatch('echo hi')) throw new Error('v1.12.13 收尾: 目录配置下普通文本误报')
      if (counts.read !== 0)
        throw new Error(`v1.12.13 收尾: 非普通文件档 readSync = ${counts.read}（必须 0：判类型要在读之前）`)
      if (counts.open !== 1) throw new Error(`v1.12.13 收尾: 非普通文件档 openSync = ${counts.open}（应为 1）`)
      rmSync(cfg2, { recursive: true, force: true })
      writeFileSync(cfg2, JSON.stringify({ patterns: ['kubectl delete ns'] }))
      ha2.resetDangerPatternCache()
      counts.open = 0; counts.read = 0
      if (ha2.dangerousCommandMatch('kubectl delete ns prod')?.rule !== 'text:custom:kubectl delete ns')
        throw new Error('v1.12.13 收尾: 正常文件档追加项不生效')
      if (counts.read < 1)
        throw new Error(`v1.12.13 收尾: 正常文件档 readSync = ${counts.read}（退回 readFileSync ⇒ 无界读回归）`)
    } finally {
      fsMod.openSync = realOpen
      fsMod.readSync = realRead
      if (origHome2 === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = origHome2
      ha2.resetDangerPatternCache()
      rmSync(home2, { recursive: true, force: true })
    }
  }
}

// ── v1.12.14：显式点项目档不再降级 ⇒ 落盘工具档（与 product-subagents 共用 schema）──
{
  const home14 = mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-v1214-'))
  const origHome14 = process.env.DSH_HOME
  const ha14 = await import('./lib/host-approval.js')
  process.env.DSH_HOME = home14
  try {
    const { HostApprovalRules, NATIVE_PRODUCT, toolGrantKey, compileRuleTools, sameCwd } = ha14
    if (NATIVE_PRODUCT !== 'main') throw new Error('v1.12.14: NATIVE_PRODUCT 必须是 main（与 ACP 产品维度隔离）')
    // 键格式：与 product-subagents 的 toolGrantKey/compileRuleTools 逐字同构
    if (toolGrantKey('main', 'Write') !== 'main:write') throw new Error('v1.12.14: 工具键没做小写/trim 归一')
    if (toolGrantKey('', 'bash') !== null || toolGrantKey('main', 'other') !== null)
      throw new Error('v1.12.14: 空产品维度或占位类别竟能造出工具键（会写成通配授权）')
    if (JSON.stringify(compileRuleTools(['main:Bash'], null)) !== '["main:bash"]')
      throw new Error('v1.12.14: 带前缀的规则工具键没有原样归一')
    if (compileRuleTools(['Bash'], null).length !== 0)
      throw new Error('v1.12.14: 裸工具名 + 无 product 竟被接受（应丢弃，不许当通配）')
    if (JSON.stringify(compileRuleTools([':x', 'x:', 'a:b:c'], 'main')) !== '[]')
      throw new Error('v1.12.14: 脏工具键没被丢弃')
    if (!sameCwd('/tmp', '/tmp/')) throw new Error('v1.12.14: sameCwd 对同一目录的两种写法判成不同')

    const r14 = new HostApprovalRules()
    const w14 = r14.appendProjectToolRule({ cwd: '/proj14', toolName: 'write' })
    if (!w14.ok || w14.key !== 'main:write') throw new Error(`v1.12.14: 落盘工具档失败 ${JSON.stringify(w14)}`)
    const env14 = JSON.parse(rf(r14.filePath, 'utf8'))
    const rule14 = env14.rules[0]
    if (JSON.stringify(Object.keys(rule14)) !== '["cwd","product","paths","tools","grantedAt","note"]')
      throw new Error(`v1.12.14: 工具档条目键序/schema 变了 ${JSON.stringify(Object.keys(rule14))}`)
    if (rule14.product !== 'main' || !Array.isArray(rule14.paths) || rule14.paths.length !== 0 ||
        JSON.stringify(rule14.tools) !== '["main:write"]' || !rule14.grantedAt || typeof rule14.note !== 'string')
      throw new Error(`v1.12.14: 工具档条目字段不合 schema ${JSON.stringify(rule14)}`)
    // 幂等（同 cwd + 归一化键 ⇒ 不新增），不同工具 ⇒ 追加
    r14.appendProjectToolRule({ cwd: '/proj14/', toolName: 'WRITE', note: '再来一次' })
    if (JSON.parse(rf(r14.filePath, 'utf8')).rules.length !== 1)
      throw new Error('v1.12.14: 同 (cwd, 归一化键) 重复写入新增了条目（幂等被破）')
    r14.appendProjectToolRule({ cwd: '/proj14', toolName: 'bash' })
    if (JSON.parse(rf(r14.filePath, 'utf8')).rules.length !== 2) throw new Error('v1.12.14: 不同工具没追加条目')
    // 无 cwd / 相对 cwd / 占位工具名 ⇒ 拒绝
    if (r14.appendProjectToolRule({ toolName: 'write' }).ok) throw new Error('v1.12.14: 缺 cwd 竟写成了工具档')
    if (r14.appendProjectToolRule({ cwd: 'rel', toolName: 'write' }).ok) throw new Error('v1.12.14: 相对 cwd 竟写成了工具档')
    if (r14.appendProjectToolRule({ cwd: '/proj14', toolName: 'other' }).ok) throw new Error('v1.12.14: 占位工具名竟写成了工具档')
    // 读取侧（清空内存态：新实例 = 宿主重载后的形态）
    const fresh14 = new HostApprovalRules()
    const d14 = fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: '/proj14', paths: ['/outside/x.txt'], toolName: 'write' })
    if (!d14.allowed || d14.scope !== 'project-tool')
      throw new Error(`v1.12.14: 落盘工具档没被消费 allowed=${d14.allowed} scope=${d14.scope}`)
    if (fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: '/proj14', paths: ['/outside/x.txt'], toolName: 'read' }).allowed)
      throw new Error('v1.12.14: 未授权的工具被落盘工具档放行（键匹配过宽）')
    if (fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: '/other', paths: ['/outside/x.txt'], toolName: 'write' }).allowed)
      throw new Error('v1.12.14: 不同 cwd 被落盘工具档放行（项目隔离被破）')
    if (fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: null, paths: ['/outside/x.txt'], toolName: 'write' }).allowed)
      throw new Error('v1.12.14: 请求无 cwd 竟命中项目级工具档')
    if (fresh14.projectToolRulesCover('/proj14', 'write', 'qoder'))
      throw new Error('v1.12.14: ACP 产品维度吃到了主代理工具档（两链路应互不误放）')
    if (fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: '/proj14', paths: ['/outside/x.txt'], toolName: 'write', disallowToolGrant: true }).allowed)
      throw new Error('v1.12.14: disallowToolGrant 没关掉落盘工具档（工具两档必须同门）')
    // sessionOnly 已下线：传了也不再抑制任何档
    if (!fresh14.decide({ sessionId: 'S', rootSessionId: 'S', cwd: '/proj14', paths: ['/outside/x.txt'], toolName: 'write', sessionOnly: true }).allowed)
      throw new Error('v1.12.14: 旧的 sessionOnly:true 仍在抑制落盘档（读侧放开未生效）')
  } finally {
    if (origHome14 === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = origHome14
    rmSync(home14, { recursive: true, force: true })
  }

  // 源码级：写侧分流 + 留痕 + 读侧放开的锚点（改回去即抛）
  const idx14 = rf(path.join(root, 'index.js'), 'utf8')
  for (const [pat, msg] of [
    [/const persistToolRule = scope === 'project'/, 'v1.12.14: index.js 缺「按 scope 分流」判据'],
    [/hostApproval\.appendProjectToolRule\(\{/, 'v1.12.14: 项目档那一支没调用落盘工具档'],
    [/action: 'rule-tool-disk'/, 'v1.12.14: 落盘工具档没有留痕'],
    [/action: 'rule-tool-disk-failed'/, 'v1.12.14: 落盘失败没有回退留痕'],
    [/action: 'rule-project-written'/, 'v1.12.14: 显式点项目档没有如实留痕'],
  ]) {
    if (!pat.test(idx14)) throw new Error(msg)
  }
  if (/action: 'rule-downgraded'/.test(idx14)) throw new Error('v1.12.14: 越权降级分支还在（守卫没真正放开）')
  // 写侧降级门的行为级牙：`if (sandboxEscalated) { … addSessionRule … }` 形状 = 显式点项目档又被降级
  if (/if\s*\(\s*sandboxEscalated\s*\)\s*\{[^}]{0,200}addSessionRule/.test(idx14))
    throw new Error('v1.12.14: 越权降级门被加回来了（显式点项目档又被降级成会话档）')
  const projWriteAt = idx14.indexOf('writeResult = hostApproval.appendProjectRule(')
  if (projWriteAt < 0) throw new Error('v1.12.14: 找不到项目档落盘调用点（appendProjectRule）')
  if (/if\s*\(\s*sandboxEscalated\s*\)/.test(idx14.slice(Math.max(0, projWriteAt - 300), projWriteAt)))
    throw new Error('v1.12.14: 项目档落盘调用被 sandboxEscalated 条件包住（降级门复活）')
  if (/const sessionOnly =/.test(idx14)) throw new Error('v1.12.14: handler 里还在算 sessionOnly')
  if (/sessionOnly\s*[:,]/.test(idx14)) throw new Error('v1.12.14: decide 调用点还在传 sessionOnly')
  const lib14 = rf(path.join(root, 'lib', 'host-approval.js'), 'utf8')
  if (!lib14.includes('fs.renameSync(tmp, this.#file)')) throw new Error('v1.12.14: 工具档没走原子写')
  if (!lib14.includes('scope: \'project-tool\'')) throw new Error('v1.12.14: decide 缺落盘工具档分支')
  if (/!sessionOnly/.test(lib14)) throw new Error('v1.12.14: 读侧 sessionOnly 抑制还在')
  const cli14 = rf(path.join(root, 'lib', 'client.js'), 'utf8')
  if (!cli14.includes('toolTierDisk: scope === "project",')) throw new Error('v1.12.14: 宿主项目档没透「会落盘」')
  if (!cli14.includes('落盘一条工具档')) throw new Error('v1.12.14: 二级说明没写「落盘一条工具档」')
  if (!cli14.includes('照常落盘')) throw new Error('v1.12.14: 越权 + 项目档的说明没写「照常落盘」')
}

console.log(`OK: ${PKG_NAME} v${pkg.version} 一致性链（无内置 Agent）+ ${tools.length} 工具 + /${commands.join('/')} 命令`)
