/**
 * dsh-agent-dispatch —— Agent 派遣核心模块
 *
 * 本模块封装 DSH 宿主的 ctx.subagents 服务，负责把任务委派给"预置 Agent"
 * 可续聊子 agent，并处理模型路由互备与决策日志：
 *
 *   - dispatch()：取Agent 定义 → 构造任务文本 → 按 routes 优先级依次尝试
 *     ctx.subagents.startContinuable（provider 固定 'spawn'，maxDepth 按深度记账）；
 *     某 route 抛错时自动换下一个 route 重试（互备），全部失败抛出最后一个
 *     错误并附已尝试的 provider/model 列表。
 *   - 同角色子代理复用（v1.5.0）：Agent 的 reusePolicy 为 'reuse'（默认）时，
 *     同一父会话内同 Agent 复用同一个可续聊子代理——直接 sendMessage 续聊
 *     （驻留时 steer、已释放时冷恢复），不重复新建；'fresh'（探索型角色）
 *     每次都新建专属子代理。小队步骤 dedicatedChild=true 强制新建（并发安全）。
 *   - 空闲回收（v1.5.0）：子代理完成一轮（subagent/end）后进入空闲复用池，
 *     idleReleaseMs（默认 10 分钟）内未被复用则调用 ctx.subagents.drainChildren
 *     释放驻留 Activation（子代理降为 ready，持久会话保留，后续 sendMessage
 *     冷恢复续聊）——解决"子代理长时间不回收"。ACP 子代理的进程回收由
 *     dsh-plugin-product-subagents 的 idleTimeoutMs 负责，本模块不重复处理。
 *   - followup()：对已存在的Agent child 追问（v1.5.0 走 sendMessage——
 *     旧 ctx.subagents.followup 已从宿主删除，signal 为硬性字段）。
 *   - 递归护栏（v1.5.0）：宿主删除 registerContinuableSetup 后，护栏改为
 *     index.js 注册的全局 tools.guard（按 exec.agent.options.subagentDepth
 *     拒绝委派工具执行）+ 本模块 dispatch() 入口的硬检查（callerDepth>=1
 *     直接抛错）+ startContinuable toolFilter.deny（动态求交集——新宿主
 *     tools.restrict 对未知工具名 loud throw）三保险。
 *   - 决策日志：每次尝试追加一行到 dataDir/dispatches.jsonl，写盘失败仅
 *     console.error，不向上抛。
 *
 * 依赖：
 *   - ctx.subagents：宿主原生服务（startContinuable / sendMessage /
 *     drainChildren / interrupt / getProvider），无外部依赖；
 *   - ctx.tools：view(undefined).knownNames 用于动态 deny 名单求交集；
 *   - ctx.agents：drainChildren 需要"确切在线"的父 agent 引用；
 *   - registry：AgentRegistry 实例（lib/agents.js），提供 get(id) /
 *     resolveRoutes(id)。
 *
 * 纯 JavaScript ESM 模块，仅使用 node:fs / node:path，无外部依赖。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { ProviderHealth } from './health.js'
import { isUnspecifiedSetting } from './agents.js'
// v1.12.18：ACP 中继子代理登记表——供 index.js 的全局 tools.guard 在执行期
// 只放行 product_submit（机制结论与局限见 lib/relay-guard.js 模块头注释）。
import { relayChildren, markRelayChild } from './relay-guard.js'

/** 决策日志文件名（追加写，每行一条 JSON） */
const LOG_FILE = 'dispatches.jsonl'

/**
 * 构造任务文本：把原始任务包装成"任务 + 输出要求"两段式。
 * Agent的 systemPrompt 完整注入 persona，这里只放任务本体。
 */
function buildTaskText(task) {
  return `【任务】\n${task}\n\n【输出要求】\n完成后输出结构化结论；如需用户提供更多信息，明确列出问题清单。`
}

/**
 * 从任务原文提取短标签（首个非空行，压缩空白并截断），
 * 用于 startContinuable 的 label 与决策日志 taskLabel。
 */
function summarizeTask(task, max = 40) {
  const raw = String(task ?? '')
  const line = raw
    .split('\n')
    .map((s) => s.trim())
    .find((s) => s.length > 0)
  if (!line) return ''
  const compact = line.replace(/\s+/g, ' ')
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}

/**
 * 子代理禁止调用的委派/树管理工具候选名单（v1.5.0）。
 * 与旧版静态 deny 的区别：
 *   - 保留 send_message（子代理→父级回传结果，替代旧 report，宿主服务本身
 *     强制相邻关系，子代理只能发给直接父级）与 product_submit（ACP 中继）。
 *   - 名单在运行时与"子代理实际可见的工具"求交集（#safeDenyList），
 *     新宿主 tools.restrict() 对未知工具名 loud throw，静态名单会炸掉子代理创建。
 */
const DENY_CANDIDATES = [
  // 本插件委派工具（子代理再派下级会成本泄漏）
  'agent_dispatch', 'agent_followup', 'agent_list', 'agent_squad', 'agent_squad_continue',
  'agent_squad_upsert', 'agent_upsert', 'agent_import_skill', 'agent_close', 'agent_children',
  // 宿主通用子代理/编排工具
  'subagent', 'subagent_fork', 'subagent_progress', 'list_agents', 'interrupt_agent',
  'workflow', 'ralph', 'create_goal', 'get_goal', 'update_goal',
  // product-subagents 委派面（ACP 中继的 product_submit 除外）
  'product_delegate', 'product_wait', 'product_roles', 'product_agents',
]

/** 本插件自己注册的工具名（dispatch 前必然可见，属"own 层"补集） */
const OWN_TOOL_NAMES = [
  'agent_dispatch', 'agent_followup', 'agent_list', 'agent_squad', 'agent_squad_continue',
  'agent_squad_upsert', 'agent_upsert', 'agent_import_skill', 'agent_close', 'agent_children',
  'agent_failover', // v1.11.24：主代理显式换档入口（进本名单 → 子代理既看不到也会被 restrict 拒）
]

/** 空闲回收默认时长：子代理完成一轮后多久释放驻留 Activation（ms） */
const DEFAULT_IDLE_RELEASE_MS = 600000 // 10 分钟，与 product-subagents idleTimeoutMs 对齐
/** v1.11.22：回合内 fallback 链的单链等待上限（15 分钟），超时按链走完仍失败处理。 */
const DEFAULT_FAILOVER_WAIT_MS = 900000
/**
 * v1.11.24：换档交接的三种模式。**三种模式一律使用同级（主代理直接子级）替补档**，
 * 差别只在"谁来决定、什么时候决定"，不再有"孙代"这一形态：
 *   notify-then-auto ——【默认】失败档发唤醒型信号 + 暴露幂等工具 agent_failover，
 *                      等 notifyWaitMs：主代理响应则由主代理显式换档；超时则由插件
 *                      执行同一套流程自动派同级替补。
 *   notify          —— 只发信号等主代理；超时按失败收尾，绝不自动换档。
 *   auto            —— 不发信号、不等待，立即由插件派同级替补（保持 v1.11.23 的
 *                      "全自动"手感，但替补改为同级、结果直接回主代理）。
 */
export const FAILOVER_MODES = new Set(['auto', 'notify', 'notify-then-auto'])
/** v1.11.24：默认"先给主代理机会、超时自动兜底"。 */
const DEFAULT_FAILOVER_MODE = 'notify-then-auto'
/** v1.11.24：notify 模式下等主代理决定的上限（90 秒），超时按模式收尾。 */
const DEFAULT_NOTIFY_WAIT_MS = 90000
/** v1.11.24：已完成换档的备忘条数（供模型自愈重试时返回同一 childId）。 */
const HANDOFF_MEMO_CAP = 32

/**
 * v1.5.1：每 (父会话, Agent) 复用池保留的子代理上限（多线程 LRU）。
 * 超过上限按最近使用时间淘汰最旧 child（淘汰即失去复用资格；驻留资源由宿主
 * settled 自动回收，不再额外 drain）。
 */
const POOL_CAP = 3

/** v1.5.4：非复用池（fresh 策略/小队专属）已完成线程的历史记录上限（全局） */
const COMPLETED_FRESH_CAP = 50

/** 每个 child 在池中保留的最近任务文本数（延续性启发式的比对语料） */
const LAST_TASKS_CAP = 2
/** 存入池的任务文本截断长度（防内存膨胀） */
const LAST_TASK_MAX_LEN = 500

/**
 * v1.5.1：续写标记词——新任务命中任一标记即视为"上一任务的延续"（强制复用）。
 * 中文优先精确短语，避免单字误伤；英文全小写匹配。
 */
const CONTINUATION_MARKERS = [
  '继续', '接着', '追加', '补充', '在此基础上', '接下来', '下一步', '上一步',
  '上次', '刚才', '之前', '前面', '上述', '上面', '同上', '按之前', '继续刚才',
  '之前说的', '刚才的', '上一步的', '再查', '再分析', '再检查', '再优化', '再完善',
  '继续做', '继续写', '继续改', '继续修', '继续审查', '继续排查', '接着做', '接着写',
  '接着改', '接着修', '还有', '另外', '再', '然后', '同样', '照旧', '如前',
  '同上次', '和上次一样', '和之前一样',
  'continue', 'continuing', 'follow-up', 'followup', 'further', 'as before',
  'same as', 'keep going', 'one more', 'revise', 'refine', 'on top of',
  'iterate', 'extend', 'again', 'likewise', 'similarly',
]

/** ASCII 停用词（不参与词汇重叠判定） */
const ASCII_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'then', 'next', 'also',
  'but', 'not', 'you', 'your', 'please', 'help', 'need', 'want', 'would',
  'should', 'could', 'have', 'has', 'had', 'will', 'was', 'were', 'are', 'is',
  'it', 'its', 'we', 'our', 'they', 'them', 'their', 'there', 'here', 'when',
  'what', 'which', 'who', 'how', 'why', 'into', 'onto', 'about', 'after',
  'before', 'during', 'while', 'each', 'every', 'some', 'any', 'all', 'one',
  'two', 'new', 'old', 'get', 'set', 'make', 'use', 'using', 'used', 'like',
  'just', 'can', 'could', 'will', 'would', 'should', 'must', 'may', 'might',
  'does', 'did', 'done', 'doing', 'do', 'be', 'been', 'being', 'am',
])

/**
 * v1.5.1：提取文本的"显著词汇"集合——文件路径/文件名、ASCII 标识符（≥3 字符，
 * 去停用词）、CJK 双字词（相邻两字滑动窗口）。用于延续性重叠判定。
 */
function significantTokens(text) {
  const set = new Set()
  const t = String(text || '')
  // 路径 / 文件名（含扩展名）
  for (const m of t.matchAll(/[A-Za-z0-9_\-./\\]{2,}\.[A-Za-z]{1,6}\b/g)) {
    const p = m[0].toLowerCase()
    set.add(p)
    const base = p.split(/[\\/]/).pop()
    if (base && base.length >= 3) set.add(base)
  }
  // ASCII 标识符
  for (const m of t.matchAll(/[A-Za-z][A-Za-z0-9_\-]{2,}/g)) {
    const w = m[0].toLowerCase()
    if (ASCII_STOP.has(w) || /^[\d\-]+$/.test(w)) continue
    set.add(w)
  }
  // CJK 双字词（滑动窗口）
  const cjk = t.match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const seg of cjk) {
    for (let i = 0; i + 1 < seg.length; i++) set.add(seg.slice(i, i + 2))
  }
  return set
}

/**
 * v1.5.1：延续性打分——0 = 独立新任务（应新开子代理）；分值 = 续写标记词（+1）+
 * 词汇重叠（+2，文件路径/标识符/CJK 双字词命中即得）。
 * 组合语义：3 = 标记词+重叠（强延续）；2 = 仅重叠；1 = 仅标记词（"继续"无具体指向
 * 时按最近使用兜底）；0 = 独立新任务。比对对象是池中该 child 的最近任务文本（lastTasks）。
 * 注意：比对用【原始任务】而非 buildTaskText 包装文本——任务/输出要求样板会污染词法判定。
 */
function continuationScore(newText, prevTexts) {
  const text = String(newText || '')
  let score = CONTINUATION_MARKERS.some((m) => text.toLowerCase().includes(m)) ? 1 : 0
  const a = significantTokens(text)
  if (a.size > 0) {
    for (const prev of prevTexts || []) {
      const b = significantTokens(prev)
      if (b.size === 0) continue
      let shared = 0
      for (const tok of a) if (b.has(tok)) shared++
      const ratio = shared / Math.max(a.size, b.size)
      if (shared >= 3 || (shared >= 2 && ratio >= 0.3)) {
        score += 2
        break
      }
    }
  }
  return score
}

/**
 * v1.11.0：规范化任务文本用于去重键计算。
 * 自动重试会往任务文本加「【前情提示】…」「【全新会话执行指令】…」等前缀块，
 * 重试文本 = 前缀 + 原文；hash 前必须剥离这些前缀块（识别到行尾/空行），
 * 否则原任务与重试任务 hash 不一致、去重失效。
 *
 * 规则：
 *   1. 以「【…】」起首的行（整个 block 标记）到下一个空行或非前缀行，均视为前缀；
 *   2. 前缀后的空行也一并跳过（前缀与正文间的分隔）；
 *   3. 剩余文本 = 去重用原文。
 */
const PREFIX_BLOCK_RE = /^【[^】]*】/
export function normalizeTaskForDedup(task) {
  const raw = String(task ?? '')
  const lines = raw.split('\n')
  let i = 0
  while (i < lines.length) {
    if (PREFIX_BLOCK_RE.test(lines[i].trim())) {
      i++
      while (i < lines.length && lines[i].trim() === '') i++
      continue
    }
    if (lines[i].trim() === '') { i++; continue }
    break
  }
  return lines.slice(i).join('\n').trim()
}

export function dedupKey(agentId, task) {
  const normalized = normalizeTaskForDedup(task)
  const hash = createHash('sha256').update(normalized).digest('hex')
  return `${agentId}::${hash}`
}

/**
 * v1.12.35（终审第四轮 Major 2）：会话作用域。
 *
 * `dedupKey` / `taskKeyOf` 只对任务文本（或幂等键）取哈希，不含父会话。于是
 * A 会话 close 掉的同文本任务会挡住 B 会话的换档，B 的幂等键也可能取到 A 的 child。
 * 所有"阻塞 / 完成 / 幂等"状态一律以 `sessionScopedKey(会话, key)` 存储。
 *
 * `parentSessionId == null` 归一为独立作用域（不跨到任何具名会话）；Minor 4：
 * 旧实现在 null 时两道隔离闸整体失效，这里统一走同一套 scope 比较。
 */
export function sessionScope(parentSessionId) {
  return parentSessionId == null ? '\u0000no-session' : String(parentSessionId)
}

export function sessionScopedKey(parentSessionId, key) {
  return `${sessionScope(parentSessionId)}::${key}`
}

/**
 * v1.12.34：任务 key —— 显式幂等键优先，否则退回任务全文哈希。
 * 换档链沿用同一 key（failover 复用同一任务文本），因此两种来源都成立。
 */
export function taskKeyOf(agentId, task, idempotencyKey) {
  const k = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : ''
  if (k) return `idem::${k}`
  return task ? dedupKey(agentId, task) : ''
}

/**
 * v1.12.34：换档前自检 —— 任务已成功完成、或父代理已显式放弃，都不得再换档重跑。
 *
 * 现场缺陷：`#canFailover` 旧实现只查 dedupKey 的活跃兄弟。父代理改写一句措辞，
 * dedupKey 就变了，这道闸形同不存在；任务已由某一档做完时，后续档仍会继续派替补
 * （用户实测：同一任务两小时被派 37 次、14 个同角色线程）。
 *
 * @param {{agentId: string, task?: string, idempotencyKey?: string|null}} entry
 * @param {{doneKeys: Map<string,string>, supersededKeys: Set<string>}} state
 * @returns {boolean} true = 阻塞换档
 */
export function blockedByTaskState(entry, state) {
  if (!entry) return false
  const keys = [taskKeyOf(entry.agentId, entry.task, null)]
  if (entry.idempotencyKey) keys.push(taskKeyOf(entry.agentId, entry.task, entry.idempotencyKey))
  for (const k of keys) {
    if (!k) continue
    const sk = sessionScopedKey(entry.parentSessionId ?? null, k)
    if (state.supersededKeys?.has(sk)) return true
    if (state.doneKeys?.has(sk)) return true
  }
  return false
}

/**
 * v1.11.10：构造"自动换档重试"的任务前缀。
 *
 * 缺陷根因（用户现场实证）：旧实现在前缀里硬编码「${failoverFrom}（ACP 产品）」，
 * 于是当 fallback 链走到【末档】时——末档通常是宿主侧 spawn 路由（deepseek-official
 * 等 LLM 路由，没有 ACP 产品会话）——spawn child 读到"ACP 产品"语境后仍去调用
 * product_submit，必然报 `no remote product session is bound to this agent
 * (recovery failed)`，白烧一轮。
 * 修复：文案按【来源档】与【目标档】各自的真实形态生成；目标档非 ACP 时追加明确的
 * 执行模式说明，物理上劝止中继工具。
 *
 * @param {string} taskText 已包装的任务文本（buildTaskText 输出）
 * @param {object} p
 * @param {string} p.failoverFrom     上一档 provider 名（缺省则不生成前缀）
 * @param {string} [p.failoverError]  上一档失败原因
 * @param {boolean} p.fromAcp         来源档是否为 ACP 产品
 * @param {boolean} p.targetAcp       目标档（即将新建的 child）是否为 ACP 产品
 * @returns {string}
 */
export function buildFailoverTaskText(taskText, { failoverFrom, failoverError, fromAcp, targetAcp }) {
  if (!failoverFrom) return taskText
  const prev = failoverError ? String(failoverError).replace(/\s+/g, ' ').slice(0, 500) : '执行失败'
  const fromDesc = fromAcp ? `${failoverFrom}（ACP 产品）` : `${failoverFrom}（模型路由）`
  const modeHint = targetAcp
    ? ''
    : '\n\n【执行模式】你是宿主侧普通子代理，本任务没有绑定任何 ACP 产品会话：不要调用 product_submit 或任何产品中继工具，直接用你自己的工具完成任务并回报结果。'
  return `【前情提示】此任务此前尝试由 ${fromDesc} 执行，${prev}。请以全新会话执行本任务（注意：此前的中间产物可能不存在或不可靠，请自行校验后重新完成）。${modeHint}\n\n${taskText}`
}

/**
 * v1.11.12：ACP 路由「填了可能没生效」的派发期预检（纯函数，便于单测）。
 *
 * 背景：agents.json 可手工编辑，provider 对但 model/effort 写错（拼错大小写、
 * 用了已下线的模型等）。产品侧对非法取值的语义是【回退自己的默认值继续执行】，
 * 而不是报错——所以派发链路本身不会失败，用户看到的是"配了没生效"。本函数在
 * 【派发前】做一次目录预检，把这种静默降级变成日志里可见的一行注记（只记请求值与
 * "是否在目录中"，不记任务内容）；产品侧真正拒绝时的实际生效值由
 * logConfigOptionError 走 `config-option-error` 事件补记，两者互为前后验证。
 *
 * 判据刻意保守：目录缺失 / 该 provider 无条目 / 取值列表为空（探测失败或宿主
 * 未上报）一律返回 null——信息不足时不做判断，避免把合法值误标为可疑。
 * 「不指定」（isUnspecifiedSetting：缺失 / 空串 / 'default'）不参与合法性判断。
 *
 * @param {object|null} route      当前档路由（{provider, model, effort}）
 * @param {object|null|undefined} catalog provider → {models, efforts, modelEfforts, error}
 * @returns {string|null} 注记文本；无可疑项或信息不足时 null
 */
export function acpConfigNote(route, catalog) {
  if (!route || !catalog || typeof catalog !== 'object') return null
  const entry = catalog[route.provider]
  if (!entry || typeof entry !== 'object') return null
  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim() !== '') : [])
  const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
  const model = clean(route.model)
  const effort = clean(route.effort)
  const notes = []
  if (!isUnspecifiedSetting(model)) {
    const models = strList(entry.models)
    if (models.length > 0 && !models.includes(model)) {
      notes.push(`model=${model} 不在 ${route.provider} 模型目录中，产品侧可能回退默认模型`)
    }
  }
  if (!isUnspecifiedSetting(effort)) {
    const byModel = !isUnspecifiedSetting(model) && entry.modelEfforts && typeof entry.modelEfforts === 'object'
      ? strList(entry.modelEfforts[model])
      : []
    const efforts = byModel.length > 0 ? byModel : strList(entry.efforts)
    if (efforts.length > 0 && !efforts.includes(effort)) {
      notes.push(`effort=${effort} 不在 ${route.provider} 档位目录中，产品侧可能回退默认档位`)
    }
  }
  return notes.length > 0 ? notes.join('；') : null
}

/** 产品自报配置项的 id 约定（与 product-subagents 的 MODEL/EFFORT_CONFIG_IDS 对齐）。 */
const CONFIG_EFFORT_IDS = ['effort', 'reasoning_effort', 'thought_level']
/**
 * v1.11.17：人为中断/取消的错误码（与 product-subagents 的 product-submit.js
 * `interrupted` 判定严格同构）——SUBMIT_ABORTED = 面板取消/interrupt_agent
 * 触发 abort 信号；WATCHDOG_CLOSED = agent_close 已关闭该 child。
 * v1.11.24：追加 FAILOVER_HANDED_OFF —— notify 换档交接完成后 product-subjects
 * 抛出的收尾错误码，语义同为"人为停止本档"（主代理已决定换到下一档），
 * **绝不可**被当成产品故障重新触发换档链（否则交接后又会自动起一条链）。
 * v1.12.x：移除 WATCHDOG_FREEZE —— product-subagents 的看门狗冻结一律在桥内
 * catch 成 kill→reconnect，从不外抛；重连预算耗尽时抛的是 PRODUCT_CRASH
 * （已在本表下方的 LOCAL_FAILOVER_CODES 里，属可换档）。把它留在 interrupted
 * 会让"进程反复冻结"被误判成人为中断而**不换档**，与真实行为相反。
 * 这些码都不是产品故障，不得进入 fallback 换档链。
 */
const INTERRUPT_CODES = new Set(['SUBMIT_ABORTED', 'WATCHDOG_CLOSED', 'FAILOVER_HANDED_OFF'])

/**
 * v1.11.22：提交失败分级（failover / fatal / interrupted）——与 product-subagents
 * `lib/submit-failure.js` 同构的**本地兜底**实现。
 *
 * 分级的权威来源是 product-subagents：它随 `product-subagents/submit-failed` 事件
 * 下发 `info.grade`（0.7.3+），编排层优先采信。本函数只在对接旧版本 product-subagents
 * （事件载荷无 grade 字段）或宿主直接报 `stopReason==='error'`（无产品错误码）时兜底，
 * 两仓不得分叉语义，故此处逐条镜像同样的正则与顺序。
 */
export const FAILOVER_GRADE = 'failover'
export const FATAL_GRADE = 'fatal'
export const INTERRUPTED_GRADE = 'interrupted'

const LOCAL_FAILOVER_CODES = new Set([
  'EMPTY_RESPONSE',
  // ACP 语义性拒绝（stopReason=refusal → product-subagents 的 ACP_REFUSAL）。
  // 换一档可能就不再拒绝，故与 product-subagents 的 FAILOVER_CODES 保持同构。
  'ACP_REFUSAL',
  'SUBMIT_TIMEOUT', 'RATE_LIMITED', 'RATE_LIMIT_EXHAUSTED',
  'TRANSPORT_DEAD', 'PRODUCT_CRASH', 'BRIDGE_DISPOSED', 'PROVIDER_UNAVAILABLE', 'USAGE_LIMIT',
])
const LOCAL_FATAL_CODES = new Set([
  'FAILOVER_EXHAUSTED', 'AUTH', 'UNAUTHORIZED', 'FORBIDDEN', 'INVALID_API_KEY', 'AUTH_FAILED',
  'CONFIG_OPTION_ERROR', 'PERMISSION_DENIED', 'PERMISSION_REJECTED', 'INVALID_ARGUMENT',
  'INVALID_REQUEST', 'INVALID_PARAMS', 'SYNTAX_ERROR', 'UNSUPPORTED_CAPABILITY', 'MODEL_NOT_FOUND',
  'NO_PROVIDER', 'RECONNECT_BLOCKED', 'CHILD_CLOSED',
])
const LOCAL_FAILOVER_TEXT =
  /rate\s*limit|too\s*many\s*requests|throttl|\b429\b|quota|insufficient_quota|余额不足|欠费|overload|server_error|internal_error|service_unavailable|temporarily\s+unavailable|try\s+again\s+later|timeout|timed\s+out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|socket\s*hang\s*up|stream\s*closed|connection\s*(closed|reset|refused)|broken\s*pipe|transport|empty\s*(response|body|reply|output)|空正文|无响应|无任何文本输出|无文本输出|进程退出|已退出/
const LOCAL_FATAL_TEXT =
  /\b401\b|\b403\b|unauthor|forbidden|invalid[\s_-]*api[\s_-]*key|api[\s_-]*key[\s_-]*(invalid|missing|not\s*found)|authentication|认证失败|鉴权失败|未授权|invalid[\s_-]*(argument|request|param|parameter)|schema[\s_-]*(validation|error)|语法错误|参数非法|参数错误|bad\s*request|unprocessable|not[\s_-]*supported|unsupported|model[\s_-]*not[\s_-]*found|no\s+such\s+model|unknown\s+model|permission[\s_-]*denied|permission[\s_-]*rejected|已被拒绝|用户拒绝|操作被拒绝/

/**
 * 把一次提交失败划入 `failover`（静默换下一档）/ `fatal`（不换档）/ `interrupted`
 * （人为中断）。判定顺序与 product-subagents `lib/submit-failure.js` 逐条一致：
 * 覆盖配置 → 精确错误码 → 文本正则（先 failover 后 fatal）→ 兜底 failover。
 *
 * @param {string|null|undefined} code
 * @param {string|null|undefined} message
 * @param {Record<string,string>|null|undefined} overrides 配置覆盖 code → grade
 * @returns {'failover'|'fatal'|'interrupted'}
 */
export function gradeSubmitFailure(code, message, overrides) {
  const raw = typeof code === 'string' ? code.trim() : ''
  const key = raw.toUpperCase()
  if (overrides && typeof overrides === 'object') {
    const picked = overrides[raw] ?? overrides[key]
    if (picked === FAILOVER_GRADE || picked === FATAL_GRADE || picked === INTERRUPTED_GRADE) return picked
  }
  if (INTERRUPT_CODES.has(key) || key === '_ABORT' || key === '_CLOSED') return INTERRUPTED_GRADE
  if (LOCAL_FAILOVER_CODES.has(key)) return FAILOVER_GRADE
  if (LOCAL_FATAL_CODES.has(key)) return FATAL_GRADE
  const text = typeof message === 'string' ? message : message == null ? '' : String(message)
  if (!text) return FAILOVER_GRADE
  if (LOCAL_FAILOVER_TEXT.test(text)) return FAILOVER_GRADE
  if (LOCAL_FATAL_TEXT.test(text)) return FATAL_GRADE
  return FAILOVER_GRADE
}
/**
 * v1.11.12：从 P 侧 `config-option-error` 事件带的 configOptions 快照里取"产品实际
 * 生效值"（`currentValue`）。定位规则与 P 同构：**id 精确匹配优先 → category 兜底，
 * 且排除已被另一类认领的 id**（qoder 的 reasoning_effort 与 model 共享 category=model，
 * 只按 category 找会把 effort 当成 model）。找不到返回 null（不猜）。
 *
 * @param {Array<{id?:string,category?:string,currentValue?:string}>|null|undefined} configOptions
 * @param {'model'|'effort'} kind
 * @returns {string|null}
 */
export function effectiveConfigValue(configOptions, kind) {
  const list = Array.isArray(configOptions) ? configOptions.filter((o) => o && typeof o === 'object') : []
  if (!list.length) return null
  const effort = kind === 'effort'
  const ids = effort ? CONFIG_EFFORT_IDS : ['model']
  const exclude = effort ? ['model'] : CONFIG_EFFORT_IDS
  let hit = list.find((o) => ids.includes(o.id))
  if (!hit) hit = list.find((o) => o.category === (effort ? 'thought_level' : 'model') && !exclude.includes(o.id))
  const cur = hit && hit.currentValue
  return typeof cur === 'string' && cur.trim() ? cur.trim() : null
}

/**
 * v1.12.6：待授权载荷里的字符串数组清洗（保序去重，非字符串/空串丢弃）。
 * suggestedDirs / inferredDirs 是「可编辑路径」弹框两组的预填值，来自产品侧
 * 同名的 suggestedDirs() / inferredDirs()（结构化路径取父目录 / 正文文本推测，
 * 后者已排除与前者重复的项）；这里只做防御性清洗，不重新推导——推导口径只有
 * 一个产地（产品侧），两侧各推一次必然漂移。
 */
function strList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const x of value) {
    if (typeof x !== 'string') continue
    const s = x.trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * v1.12.15（用户裁定）：高危归因字段的**原样**透传判据。
 * 与上面 `strList` 的区别是刻意的：归因片段与命令正文必须**逐字**交给弹框（连续空白、
 * 大小写都是用户判断的依据），这里只做"是不是非空字符串"的形态检查，绝不 trim、
 * 绝不清洗内容。
 * @returns {string|null}
 */
function dangerText(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * v1.12.25（用户裁定「面板显示命令原文 + 拦截原因」）：`askReason` 的**白名单**。
 *
 * 过去这里只放行 `'danger'`（v1.12.15 的专用高危弹框），其它一律序列化成 null ⇒
 * 面板想说"为什么弹"也拿不到值。本轮把归因扩到全部询问，枚举与产品侧
 * `product-subagents/permission-pending` 的 `askReason` 同构（改动需两边同步）：
 *   `danger` / `shape:<id>` / `no-command-text` / `no-workspace-cover` /
 *   `no-paths` / `paths-partial` / `tier-miss`
 * 只做渲染，不参与任何判定。
 *
 * 白名单而非透传：这是**从产品侧事件来的字符串**，会进 DOM（客户端用 textContent，
 * 但面板仍不该显示任意内容），同时限制长度防止脏载荷把弹框撑爆。
 * @param {unknown} value
 * @returns {string|null}
 */
const ASK_REASON_IDS = new Set([
  'danger', 'no-command-text', 'no-workspace-cover', 'no-paths', 'paths-partial', 'tier-miss',
])

/**
 * v1.12.26：待授权记录里**命令正文**的记账上限（与下面 `serializePermissionPending`
 * 出参同一个数）。记账层与出参层用同一个上限，才不会出现「面板看到 8KB、诊断看到另一份」
 * 的两套口径。琥珀通道的 pending 会常驻内存直到决议，因此不存全文（`dangerCommand`
 * 的历史行为不在本轮改动范围）。
 */
export const MAX_PENDING_COMMAND_TEXT_CHARS = 8192

function askReasonOf(value) {
  if (typeof value !== 'string') return null
  const s = value.trim().slice(0, 64)
  if (ASK_REASON_IDS.has(s)) return s
  if (s.startsWith('shape:') && s.length > 'shape:'.length) return s
  return null
}

/**
 * v1.12.25（追加 A）：`unextracted`（未能自动解析的路径候选）的序列化清洗。
 *
 * 行形状 `{raw, resolved, kind, insideWorkspace}`；只做**形态**校验与长度上限
 * （raw 512 / resolved 1024 / 最多 24 条），不改写内容 —— 面板要原样对照命令原文。
 * 纯展示字段：不参与判定、不进 `paths`。产品侧（ACP 通道）当前不发 ⇒ 空数组。
 * @param {unknown} value
 * @returns {{raw: string, resolved: string|null, kind: string|null, insideWorkspace: boolean}[]}
 */
function unextractedList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const c of value.slice(0, 24)) {
    if (!c || typeof c !== 'object') continue
    const raw = typeof c.raw === 'string' ? c.raw.slice(0, 512) : ''
    if (!raw) continue
    out.push({
      raw,
      resolved: typeof c.resolved === 'string' && c.resolved ? c.resolved.slice(0, 1024) : null,
      kind: typeof c.kind === 'string' ? c.kind.slice(0, 32) : null,
      insideWorkspace: c.insideWorkspace === true,
    })
  }
  return out
}

/**
 * v1.11.14(A)：待授权标记的 REST 序列化。
 * entry.permissionPending 现在是「每请求一条」的数组；旧客户端只读
 * `permissionPending`（单对象），故保留该字段 = 最早未决那条，新增
 * `permissionPendingList` = 全量。传入旧形态（单对象/null）也能出正确结果，
 * 便于滚动升级与测试。
 * v1.12.6（U1「面板说实话」）：补透传 toolName / toolNameSource / suggestedDirs。
 * 前端过去只能拿 `category`（title 的 slug）硬凑「本会话将记住…」，那是假的；
 * 真实记忆键是 product+toolName，路径级记忆的粒度是目录。
 * v1.12.6（U4「两组预填」）：再补 `inferredDirs`——正文/命令**文本**里扫出的目录，
 * 弹框只展示、默认不勾选。它和 suggestedDirs 一样**不参与任何自动判定**，
 * 本层也绝不把两者并成一个数组（并了就等于把正文假路径当实际触达项默认授权）。
 * v1.12.7（`~` 展开）：每行补 `home`（`os.homedir()`，调用方传入）。琥珀球（ACP 通道）
 * 的弹框没有别的通道能拿到它——产品侧 pending 事件不透传 cwd/home，而浏览器半既不能
 * `require('os')` 也拿不到 `process.env.HOME`。它只是预填基准，不参与任何自动判定；
 * 拿不到（老宿主/异常）时客户端保持旧行为：原样保留 + 不勾选 + 就地警示。
 * v1.12.15（用户裁定）：再透传高危**归因**四件套 `askReason` / `dangerRule` /
 * `dangerSegment` / `dangerCommand`（+ `dangerCommandOmitted`）——产品侧 0.7.16 起
 * 只在"危险命令门命中的 ASK"上带它们。琥珀球据此渲染专用弹框（只留「允许一次」
 * 「拒绝」，并把命令内容原样摊开）。这四个字段**不参与任何判定**，只做渲染；
 * 老产品侧不发 ⇒ 序列化成 null/0，客户端按"无归因"渲染原有普通卡（该降级由
 * test/danger-permission-dialog.test.js 钉住：A 侧判据只要收到任一归因信号就不再
 * 给出"可记忆"的承诺文案）。
 * @param {Array<object>|object|null} value
 * @param {string|null} [home] `~` 展开基准（os.homedir()），缺省 null
 * @returns {{permissionPending: object|null, permissionPendingList: object[]}}
 */
export function serializePermissionPending(value, home = null) {
  const rows = Array.isArray(value) ? value : (value && typeof value === 'object' ? [value] : [])
  const homePath = typeof home === 'string' && home ? home : null
  const list = rows.map((r) => ({
    permId: r.permId ?? null,
    product: r.product ?? null,
    description: r.description ?? '未知操作',
    category: r.category ?? null,
    paths: Array.isArray(r.paths) ? r.paths : [],
    // v1.12.6：授权卡「说实话」与 U2 弹框预填的唯一数据源
    toolName: typeof r.toolName === 'string' && r.toolName ? r.toolName : null,
    toolNameSource: typeof r.toolNameSource === 'string' && r.toolNameSource ? r.toolNameSource : null,
    suggestedDirs: strList(r.suggestedDirs),
    inferredDirs: strList(r.inferredDirs),
    // v1.12.15：高危归因（产品侧只在危险门命中的 ASK 上带；内容逐字透传，不参与判定）
    // v1.12.25：`askReason` 从「只认 danger」放开成白名单枚举（面板要说清为什么弹）；
    // `commandText` / `shapeRule` 是同一个用途的加法字段（命令原文 + 命中的形状规则 id），
    // 都只用 textContent 渲染。`dangerCommand`（危险专用）与 `commandText`（通用）不合并：
    // 前者在老产品侧可能与后者不同源（dangerCommand 是危险门看到的那段正文）。
    askReason: askReasonOf(r.askReason),
    dangerRule: dangerText(r.dangerRule),
    dangerSegment: dangerText(r.dangerSegment),
    dangerCommand: dangerText(r.dangerCommand),
    dangerCommandOmitted: Number.isFinite(r.dangerCommandOmitted) && r.dangerCommandOmitted > 0 ? r.dangerCommandOmitted : 0,
    // v1.12.25：面板只读区（命令原文 + 原因标签）的数据源。
    // 长度上限 8KB：面板只需展示，不需要整条几 MB 的命令（超长时截断并告知）。
    // v1.12.26：上限提成常量 `MAX_PENDING_COMMAND_TEXT_CHARS`，记账层同名同值 —— 两侧
    // 各写一个 8192 迟早漂移（本轮的 bug 就是"两处白名单各写一份"的同类事故）。
    commandText: dangerText(typeof r.commandText === 'string' ? r.commandText.slice(0, MAX_PENDING_COMMAND_TEXT_CHARS) : null),
    shapeRule: dangerText(r.shapeRule),
    // v1.12.25（追加 A）：未能自动解析的路径候选（只做展示；进弹框的"合并组"）
    unextracted: unextractedList(r.unextracted),
    // v1.12.7：`~` 展开基准（宿主常量，逐行同一值；老客户端忽略未知字段）
    home: homePath,
    at: r.at ?? Date.now(),
  }))
  return { permissionPending: list[0] ?? null, permissionPendingList: list }
}

export class Dispatcher {
  /**
   * @param {object} opts
   * @param {object} opts.ctx        Cordis 上下文（必须含 ctx.subagents）
   * @param {object} opts.registry   AgentRegistry 实例（get / resolveRoutes）
   * @param {string} opts.dataDir    数据目录，决策日志写于此
   * @param {number} [opts.idleReleaseMs] 空闲回收时长（默认 10 分钟；0 关闭自动释放）
   * @param {() => object} [opts.productCatalog] v1.11.12：ACP provider 目录读取器（index.js 注入
   *        只读缓存），仅用于派发日志的「填了可能没生效」预检；缺省时该预检静默跳过。
   * @param {boolean} [opts.failoverInTurn=true] v1.11.22：失败档【在自己的回合内】把
   *        fallback 链走完（换档 child 挂成孙代，主代理全程看不见中间态信号）。
   *        置 false 退回 v1.11.21 行为：等失败档结算通知发出后再换档——主代理会先看到
   *        一条「已结束」通知，链未走完的失败信号因此泄漏给主代理。
   * @param {number} [opts.failoverWaitMs=900000] v1.11.22：回合内换档的最长等待（15 分钟）；
   *        超时按「链走完仍失败」处理，绝不无限挂起。
   * @param {Record<string,string>} [opts.failoverGrades] v1.11.22：提交失败分级覆盖
   *        { "<错误码>": "failover"|"fatal"|"interrupted" }，与 product-subagents
   *        config.submitFailureGrades 同名同义（两侧一致才不歧义）。
   */
  constructor({ ctx, registry, dataDir, idleReleaseMs = DEFAULT_IDLE_RELEASE_MS, productCatalog = null, failoverInTurn = true, failoverWaitMs = DEFAULT_FAILOVER_WAIT_MS, failoverGrades = null, failoverMode = DEFAULT_FAILOVER_MODE, notifyWaitMs = DEFAULT_NOTIFY_WAIT_MS }) {
    this.ctx = ctx
    this.registry = registry
    this.dataDir = dataDir
    this.productCatalog = typeof productCatalog === 'function' ? productCatalog : null
    this.idleReleaseMs = Number.isFinite(idleReleaseMs) && idleReleaseMs > 0 ? idleReleaseMs : 0
    /**
     * v1.11.22：回合内换档总开关 / 单链等待上限 / 分级覆盖。
     * 「链走完前不向主代理释放失败信号」是硬语义，故默认开启；关掉它等于自愿恢复
     * 中间态通知泄漏，仅供排障对照。
     */
    this.failoverInTurn = failoverInTurn !== false
    this.failoverWaitMs = Number.isFinite(failoverWaitMs) && failoverWaitMs > 0 ? failoverWaitMs : DEFAULT_FAILOVER_WAIT_MS
    this.failoverGrades = failoverGrades && typeof failoverGrades === 'object' ? failoverGrades : null
    /**
     * v1.11.24：换档交接模式 / notify 模式的等待上限。
     * 默认 `notify`（纯手动）：失败档把决定权交给主代理，主代理调 agent_failover
     * 才换档；不响应即失败。`auto` 保留 v1.11.23 的自动孙代链（向后兼容）。
     */
    this.failoverMode = FAILOVER_MODES.has(failoverMode) ? failoverMode : DEFAULT_FAILOVER_MODE
    // 构造器接受 0（= 立刻超时），用于把"超时与手动调用撞车"这一临界点做成可测的；
    // 配置面（index.js）只接受 > 0，所以线上永远不会是 0。
    this.notifyWaitMs = Number.isFinite(notifyWaitMs) && notifyWaitMs >= 0 ? notifyWaitMs : DEFAULT_NOTIFY_WAIT_MS
    /**
     * v1.11.24：主代理显式换档的 rendezvous 表 childId → record。
     * record 承载「等待主代理决定」的那条未决 promise 与它需要的全部上下文
     * （agentId / 任务原文 / 逐档错误轨迹 / chainRootId），使 agent_failover 只需
     * 一个 childId 就能完成交接——任务原文、失败档 provider、下一档 route、已试列表
     * 全部由编排层自查，主代理传不进来也传不错。
     * record.run 是幂等闸：首次调用即建，重复调用返回同一 promise ⇒ 同一 newChildId、
     * 只产生一条新 dispatch。
     */
    this.handoffs = new Map()
    /**
     * v1.11.24：已完成的换档备忘 childId → `#runHandoff` 的返回值。
     * 存在的理由：主代理模型极易在同一回合里重复调用 `agent_failover`（自愈重试），
     * 而此时 rendezvous 早已兑现、`handoffs` 已删除 —— 没有备忘就会抛"没有待交接的
     * 换档请求"，把一次**已经成功**的换档报成失败，让模型误以为要再换一次。
     * 备忘按插入序保留最近 HANDOFF_MEMO_CAP 条，`purgeParent` / `dispose` 清空。
     */
    this.handoffsDone = new Map()
    /**
     * v1.11.22：fallback 链的终局裁决通道 chainRootId → resolve。
     * 链上每个 child（首档 + 各换档档）都记 `chainRootId`，链只在【最后一档】
     * 结算时兑现一次 `{ok, text, ...}` 给首档的回合内等待者——这是"主代理只看到
     * 一次最终结果"的实现支点：链未走完时无人被兑现，也就没有任何失败信号外泄。
     */
    this.chainOutcomes = new Map()
    /**
     * v1.11.22：child 已开跑但 activeChildren 条目尚未登记时的 submit-failed 缓冲。
     * 宿主 startContinuable 在「收件箱受理」即 resolve，而 Activation 的回合启动是
     * 异步的——正常顺序下条目先落地。但若某宿主版本同步起跑，submit-failed 会先到，
     * 那时 entry 查不到，失败标记会被静默丢弃（换档链永远不触发）。
     * 故此处缓冲，dispatch() 登记条目后立刻回放。
     */
    this.pendingSubmitFailures = new Map()
    /**
     * v1.11.22：换档链的拓扑索引，供【换档期间的追加消息】改投。
     *   chainRootOf:     childId → 该 child 所属链的首档 childId（它自己就是首档时为自身）
     *   chainLiveChild:  chainRootId → 链上【当前最深、仍活跃】的那一档 childId
     * 追加消息（agent_followup / dispatch --child）若落在链上已失败的档上，改投到
     * chainLiveChild：那条档才是真正在跑任务的档，投给它既不浪费一次换档，也不会
     * 让消息回到已经挂掉的产品会话上。
     */
    this.chainRootOf = new Map()
    this.chainLiveChild = new Map()
    /**
     * v0.9.40：活跃子 agent 映射——childId → entry（entry.agentId 记录Agent）。
     * 旧版用 agentId 做 key：同Agent多步并发（如 dev-pipeline 的 S2/S6 都是 code-reviewer）
     * 互相覆盖，先派步骤的 entry 丢失 → onChildEnd 找不到匹配 → waiter 永不兑现 →
     * agent_squad 的 Promise.all 永挂（用户现场：6 步只出 3 卡、主代理卡死）。
     * 改 childId key 后多个子代理可并存；Agent复用续聊走 byAgent 二级索引（仅直接委派用）。
     */
    this.activeChildren = new Map()
    /** v0.9.40：agentId → childId 二级索引（同一Agent最新活跃 child，供 /agent-api/cancel 兜底） */
    this.byAgent = new Map()
    /**
     * P1/P2：provider 健康状态机（运行期失败冷却 + 向上回归决策）。
     * 由本模块持有，registry 传入以读 agent.routing 配置。
     */
    this.health = new ProviderHealth({ registry })
    /**
     * v1.11.21：「产品目录里有、宿主却未注册」的 provider 告警去重集合——
     * 同一次进程生命周期内每个 provider 只吼一次，避免每轮派发刷屏。
     */
    this.acpMissingWarned = new Set()
    /**
     * v1.5.0：同角色子代理复用池；v1.5.1 升级为多线程 LRU。
     * Map<entryKey, entry>，entryKey = `${parentSessionId}::${agentId}::${childId}`；
     * entry = { key, childId, agentId, parentSessionId, lastUsedAt, releaseTimer,
     *           lastTasks: string[] }（lastTasks = 该 child 最近任务文本，延续性判定语料）。
     * 与旧 byAgent 复用（仅活跃期）的区别：child 完成一轮后仍留在池中，
     * 下次 dispatch 按延续性启发式决定复用哪个 child（sendMessage：驻留 steer /
     * 已释放冷恢复，上下文延续）或新开（独立新任务）；空闲 idleReleaseMs 后
     * drainContinuableChildren 释放驻留（child 降为 ready）。同 (父会话,Agent) 最多
     * 保留 POOL_CAP 个 child，不同任务线程的续聊各自命中正确的子代理。
     */
    this.childPool = new Map()
    /** v1.5.4：非复用池已完成线程的历史记录——fresh 策略/小队专属 child 完成后
     * 不进 childPool（不可自动复用），但 agent_children 仍需展示（status: ready，
     * 可冷恢复续聊）。Map<childId, {childId, agentId, taskLabels: string[],
     * parentSessionId, completedAt}>。与 childPool 互斥：同一 childId 不同时出现在两处。 */
    this.completedFresh = new Map()
    /** 正在被 dispatch 占用的池 key（同 key 并发 dispatch 串行化，防重复 sendMessage） */
    this.poolBusy = new Set()
    /**
     * v0.9.36：等待结果注册表 childId → { resolve, timer, agentId }
     * dispatch(waitResult:true) 挂起的 Promise 由 subagent/end 事件（onChildEnd）或超时兜底兑现。
     */
    this.waiters = new Map()
    /**
     * v1.9.3：外部子代理 ACP 权限挂起表 childId → 挂起请求数组。
     * v1.11.14(A)：值由「单条记录」改为「每请求一条的数组」——旧结构在同一
     * child 并发 2 条权限请求时后到者覆盖前者，用户点一次只消掉一条，剩下
     * 那条会从宿主弹窗通道（授权球蓝球）再次冒出来。
     * product-subagents 对所有 ACP 子代理（含非本插件派遣的宿主 product 子
     * 代理——product_delegate 等）都会发 'product-subagents/permission-pending'；
     * activeChildren 只覆盖本插件派遣的 agent 子代理，其余一律在此登记，供
     * /agent-api/active 合成条目透出 → 主窗口授权球可显示并决策（决策端点按
     * childId + permId 转发，无归属限制）。
     * 清理：permission-resolved 事件（摘对应那条）或 subagent/end（onChildEnd 整组删）。
     */
    this.externalPending = new Map()
    /**
     * v1.11.0：同任务去重注册表 dedupKey → Set<childId>。
     * 自动重试（failover）时检查同 key 是否有活跃兄弟，有则跳过重试。
     * 注册：dispatch 成功注册 activeChildren 时登记；
     * 注销：onChildEnd / closeChild 中清理。
     */
    this.activeTasks = new Map()
    /**
     * v1.12.34：显式幂等键索引 idempotencyKey → { childId, state }。
     * 存在原因：`dedupKey` 对「任务全文」做哈希——父代理只要改写一句措辞，
     * 同任务就会被当成新任务，去重与换档闸双双失效（现场实测：同一任务被派发 37 次）。
     * 由父代理显式提供稳定 key，才不会因措辞变化而失配。
     * state: 'active' | 'done' | 'superseded'
     */
    this.idemIndex = new Map()
    /** v1.12.34：已完成任务的 key（idem key 或 dedupKey）→ childId。换档前查它，已成功的不再换档。 */
    this.doneKeys = new Map()
    /** v1.12.34：已被父代理显式作废的 key（close 之后不再换档、不再自动复活） */
    this.supersededKeys = new Set()
    /**
     * v1.12.35：key → 所属父会话。purgeParent 据此清理 supersededKeys / doneKeys，
     * 避免长会话累积与跨会话继承（同一任务文本在别的会话里不该被本会话的 close 影响）。
     */
    this.keyParents = new Map()
    /**
     * v1.12.35（第四轮 Blocker）：任务 key（会话作用域）→ 代际序号。
     * 被接受的手动派发 +1；换档链沿用当前代际。用于 in-flight 复核：
     * handoff 的 `await dispatch()` 期间若父代理重派了同任务，旧代际的替补必须被回收。
     */
    this.taskGenerations = new Map()
    /**
     * v1.12.36（方案3）：幂等键 → 最近一次换档态。
     * Map<scopedIdemKey, { childId, newChildId, state: 'pending'|'done', parentSessionId }>
     * 存在原因：旧线程失败后 `idemIndex` 仍指向它（active），而 `dispatch` 的幂等
     * 短路只认「该 child 仍活跃」——旧线程一结束就落回新建，把兜底换档已经派出的
     * 替补绕开，产生同任务第二/第三条线程（现场事故）。本索引让同 key 重派能定位
     * 「正在换档」或「已换档完成」的替补 childId。
     * 维护点（缺一不可）：#createHandoffRecord（pending）/ #runHandoff 成功（done）/
     * #settleHandoff 未交接（清除）/ #abortReplacement / closeChild / followup 新代际 /
     * #clearStaleTaskState / purgeParent / dispose。
     */
    this.failoverByKey = new Map()
    /**
     * v1.12.36（终审 Major 1）：失败档 childId → 正在派替补的 in-flight 意图。
     * Map<failedChildId, {failedChildId, parentSessionId, agentId, task, idempotencyKey,
     *     replacementChildId, settled, failed, promise, resolve}>
     *
     * 必须存在的原因：`#runHandoff` / `#retryOnChildFailure` 的活兄弟复核是
     * `await dispatch()` **返回后**的单边检查。替补还挂在 `startContinuable` 内时
     * 尚未登记 `activeChildren` / `activeTasks`（`#findLiveSibling` 看不到、`#liveHopFor`
     * 也没有 hop），父级此刻 `agent_followup(旧 childId)` / 定向重派就会再起一条同任务
     * 线程。本意图表在 `await dispatch()` **之前**同步登记，`followup()`、定向续聊、
     * `#resolveIdemFailover()` 与手动新派发入口统一查询它，把 start 窗口也纳入互斥。
     */
    this.replacementsInFlight = new Map()
  }

  /**
   * 委派任务给Agent子 agent。
   *
   * 流程：
   *   1. 取Agent 定义，不存在抛 Error（中文）；
   *   2. 递归护栏硬检查：调用方 subagentDepth>=1 直接拒绝（三保险之一）；
   *   3. 同角色复用（reusePolicy='reuse' 且非 dedicatedChild）：复用池命中 →
   *      sendMessage 续聊（驻留 steer / 已释放冷恢复）；失败视为 child 失效，
   *      丢弃池条目后走新建流程；
   *   4. 新建：解析 routes——有 routes[0] 则 agentOptions 用其 provider/model
   *      连同 effort 透传（映射为宿主新字段 reasoningEffort，xhigh/max 底层钳到
   *      high，空=模型默认）；无 routes 则不传 agentOptions（继承父会话）；
   *   5. startContinuable 抛错时若有下一个 route 则换下一个重试（互备），
   *      全部失败抛出最后一个错误（附已尝试的 provider/model 列表）；
   *   6. 每次尝试（成功与失败）各记一行决策日志。
   *
   * @param {object} parentAgent           调用方 agent（工具调用时的 exec.agent）
   * @param {string} agentId              Agent id（kebab-case）
   * @param {string} task                  任务全文
   * @param {object} [opts]
   * @param {boolean} [opts.runInBackground=true] v1 无实际差异：
   *        startContinuable 本身就立即返回 childId、不阻塞执行，后台语义天然成立
   * @param {boolean} [opts.waitResult=false] v0.9.36/0.9.38：默认**不等待**（直接调 Agent 立即返回，
   *        主代理不阻塞）；仅 agent_squad 小队步骤显式传 true 等结果（结果级串行）。
   *        置 true 时等子 agent 真正结束取回结果文本（subagent/end lastAssistantMessage），
   *        超时（waitTimeoutMs）兜底。
   * @param {boolean} [opts.dedicatedChild=false] v0.9.40：强制新建专属子代理，跳过同Agent复用续聊。
   *        小队并发步骤必传——复用同一Agent会撞同一 child（followup 抢任务 + 孤儿等待器永久挂起，
   *        用户现场：6 步只出 3 卡、主代理卡死）。
   * @param {'auto'|'reuse'|'fresh'} [opts.reuse='auto'] v1.5.1：子代理复用模式——
   *        'auto'（默认）智能判断：新任务是上一任务的延续（续写标记词 / 词汇重叠）→ 复用对应
   *        child；独立新任务 → 新开。'reuse' 强制复用最近同角色 child；'fresh' 强制新开。
   *        Agent 级 reusePolicy 是 auto 的兜底（fresh 策略的 Agent 在 auto 下永远新开）。
   * @param {string} [opts.childId] v1.5.3：定向续聊——显式指定子代理 session id，
   *        最高优先级（覆盖 reuse）。直接 sendMessage 续聊该子代理（服务端校验本会话
   *        相邻关系；冷恢复自动，进程是否新启动无关）。典型场景：要复用的不是最近
   *        一个子代理，而是隔开的旧线程。id 来源：agent_dispatch 返回的 childId /
   *        agent_children / 宿主 list_agents。失败抛错不静默降级。
   * @param {number} [opts.waitTimeoutMs=3600000] 等待结果超时（默认 1 小时，用户：10 分钟太短）
   * @param {boolean} [opts.nestedFailover=false] v1.11.22【内部】回合内换档专用：本次 child
   *        挂在【失败档自己】之下（孙代），其结算通知因此只回到失败档、由失败档一次性
   *        转达给主代理——主代理全程只看到一次最终结果。仅由 handleSubmitFailover /
   *        #retryOnChildFailure 传入，绕过 callerDepth 硬闸与 byAgent/去重登记
   *        （孙代不是主代理的直接子代理，不该出现在 agent_children 的直系列表里）。
   * @param {Array<{provider:string|null,code:string|null,message:string}>} [opts.failoverErrors]
   *        v1.11.22：本次换档链上【此前各档的最后错误】，逐档累积，供最终失败汇总自解释。
   * @param {string} [opts.chainRootId] v1.11.22【内部】：本链首档 childId，
   *        终局裁决（chainOutcomes）的键；缺省即自身 childId。
   * @returns {Promise<{agentId: string, agentName: string, childId: string, taskLabel: string, output: string|null, ok: boolean}>}
   */
  async dispatch(parentAgent, agentId, task, { runInBackground = true, viaSquad = null, squadRunId = null, stepIndex = null, totalSteps = null, waitResult = false, dedicatedChild = false, reuse = 'auto', childId = null, waitTimeoutMs = 3600000, failoverFrom = null, failoverCount = 0, failoverError = null, failoverTried = null, failoverErrors = null, chainRootId = null, nestedFailover = false, idempotencyKey = null } = {}) {
    void runInBackground // v1 语义见 JSDoc：startContinuable 天然后台，参数保留供工具层传递

    const agent = this.registry.get(agentId)
    if (!agent) {
      throw new Error(`Agent不存在: ${agentId}`)
    }

    // v1.4.1 递归护栏（硬）：子代理（subagentDepth>=1）不得再向下委派，必须自己完成。
    // v1.5.0：宿主删除 registerContinuableSetup 后此入口检查仍是最后一道物理闸
    //（tools.guard 与 toolFilter.deny 之外），防止低成本子代理把任务再派回付费模型。
    const callerDepth = parentAgent?.options?.subagentDepth ?? 0
    if (callerDepth >= 1 && !nestedFailover) {
      throw new Error(
        `子代理深度 ${callerDepth} 禁止再向下委派：你必须自己完成被指派的任务；超出能力时明确说明卡在哪、需要什么，向上（父级）汇报，绝不调用 agent_dispatch/agent_squad/subagent/workflow 等再起新代理。`,
      )
    }

    const taskLabel = summarizeTask(task)
    let taskText = buildTaskText(task)
    const parentSessionId = parentAgent?.session?.id ?? null

    // v1.12.34：显式幂等键短路——同 key 已有活跃/已完成的 child 时绝不再派发。
    // 存在原因：dedupKey 基于任务全文哈希，父代理改写措辞即失配（现场实证：
    // 同一任务两小时被派发 37 次，14 个同角色线程各自跑同一件事）。
    // 仅在父代理发起的派发上生效；换档链（failoverFrom / nestedFailover）跳过，
    // 换档侧由 #canFailover 的完成/作废自检负责。
    const idemKey = typeof idempotencyKey === 'string' && idempotencyKey.trim() ? idempotencyKey.trim() : null
    // v1.12.35：换档替补也不得复活父代理已显式放弃（agent_close）的任务。
    // 幂等键短路（下方）对换档链是刻意跳过的（换档侧由 #canFailover / #handoffCancelled
    // 自检），但那几道闸只覆盖"计划阶段"；这里是派发前的最后一道物理闸，任何漏网的
    // 自动换档路径（例如 #retryOnChildFailure）都无法绕过。
    if (failoverFrom) {
      const key = taskKeyOf(agentId, task, idemKey)
      if (key && this.supersededKeys.has(sessionScopedKey(parentSessionId, key))) {
        throw new Error(
          `任务已被父代理关闭（${key} 已作废），换档替补不得复活该任务；如确需重跑，请由主代理重新 agent_dispatch（新的幂等键或新代际）。`,
        )
      }
    }
    if (idemKey && !nestedFailover && !failoverFrom) {
      const idemScoped = sessionScopedKey(parentSessionId, idemKey)
      let rec = this.idemIndex.get(idemScoped)
      if (rec) {
        // v1.12.36（方案3）：旧线程失败/结束后同 key 重派，优先返回/等待既有换档替补，
        // 绝不覆盖绑定新建第三个线程。pending（等父级决定）时只给提示，不代父级决策。
        // 仅在 state==='active' 时解析：superseded（父级已 close）必须保持原抛错语义。
        if (rec.state === 'active') {
          const failoverHit = await this.#resolveIdemFailover(agent, idemKey, parentSessionId, taskLabel)
          if (failoverHit) return failoverHit
          // v1.12.36【终审 Medium 1 · TOCTOU】：await 期间可能发生 agent_close（→
          // superseded）或新代际（→ done/换绑）。上面读到的 rec 是**陈旧快照**，
          // 继续用它会把已作废的任务报成"已有活跃子代理"。必须重读；若索引已被删除
          // （关闭时既未作废也未完成），按"无记录"照常派发。
          rec = this.idemIndex.get(idemScoped) ?? null
        }
        if (rec && rec.state === 'active' && this.activeChildren.has(rec.childId)) {
          return {
            agentId,
            agentName: agent.name,
            childId: rec.childId,
            taskLabel: `[已去重·活跃] ${taskLabel}`,
            output: `幂等键「${idemKey}」已有活跃子代理 ${rec.childId}，本次未重复派发。`,
            ok: true,
            deduped: true,
          }
        }
        if (rec && rec.state === 'done') {
          return {
            agentId,
            agentName: agent.name,
            childId: rec.childId,
            taskLabel: `[已去重·已完成] ${taskLabel}`,
            output: `幂等键「${idemKey}」的任务已由 child ${rec.childId} 完成，本次未重复派发；如需继续请用 send_message 续聊。`,
            ok: true,
            deduped: true,
          }
        }
        if (rec && rec.state === 'superseded') {
          throw new Error(
            `幂等键「${idemKey}」已被作废（父级已关闭该任务的子代理，child ${rec.childId}）。如确需重跑该任务，请换一个新的 idempotencyKey。`,
          )
        }
      }
    }

    // P2：routes 提前解析一次，供复用分支的"向上回归"决策与下方新建路径共用。
    // 原始顺序 = 优先级（routes[0] 最优先）；健康状态机只做"冷却过滤 + 最高可用档查询"。
    const rawRoutes = this.registry.resolveRoutes(agentId)
    // P1：新建时跳过冷却中的 provider。全部冷却时保留原序硬试（宁试不空等，
    // 冷却指数加深 + resumeHold 会自然保护后续轮次）。skipped 仅作日志。
    const { available: healthyRoutes, skipped: cooledRoutes } = this.health.availableRoutes(agentId, rawRoutes)
    const preferredRoutes = healthyRoutes.length > 0 ? healthyRoutes : rawRoutes
    // v1.11.10：换档链去重——本次 failover 链上【已尝试过】的 provider 不再作为新档候选。
    // 必需原因：health 只对 ACP relay 失败做 hard 立即冷却；非 ACP 档（宿主 spawn / LLM 路由）
    // 失败按 failThreshold 累计、不进冷却，于是换档重派会从 routes[0] 重新选回【刚刚失败的那一档】，
    // 白烧换档次数却永远走不到下一档。去掉 acpMode 前置条件（本次同版修复）后必须同时补这一条。
    const triedProviders = failoverCount > 0
      ? [...new Set([...(failoverTried ?? []), ...(failoverFrom ? [failoverFrom] : [])])]
      : []
    const triedSet = new Set(triedProviders)
    const remainedRoutes = triedSet.size > 0 ? preferredRoutes.filter((r) => r && !triedSet.has(r.provider)) : preferredRoutes
    const routes = remainedRoutes.length > 0 ? remainedRoutes : preferredRoutes

    // P2 换档文案（v1.11.10 修复）：来自 #retryOnChildFailure 的重试——在任务文本里
    // 带上换档说明，让新档 child 与主代理都明白这是链内重试（relay child 只会如实
    // 转发任务文本；主代理看到的仍是同一任务的继续）。
    // 必须在 routes 解析之后拼装：文案要按【目标档】的真实形态生成——旧实现硬编码
    // "（ACP 产品）"，末档 spawn child 会因此误以为自己是中继而调用 product_submit，
    // 必然报 "no remote product session is bound to this agent (recovery failed)"。
    if (failoverFrom && failoverCount > 0) {
      const targetProvider = routes[0]?.provider ?? null
      taskText = buildFailoverTaskText(taskText, {
        failoverFrom,
        failoverError,
        fromAcp: !!this.ctx.subagents?.getProvider?.(failoverFrom),
        targetAcp: !!this.ctx.subagents?.getProvider?.(targetProvider),
      })
    }
    if (cooledRoutes.length > 0 && healthyRoutes.length > 0) {
      this.#log({
        kind: 'dispatch',
        agentId,
        agentName: agent.name,
        childId: null,
        taskLabel,
        parentSessionId,
        ok: false,
        error: `冷却中跳过 provider: ${cooledRoutes.map((r) => r.provider).join(', ')}（P1 失败冷却）`,
      })
    }
    /** P2：upgrade fall-through 新建时注入的前情摘要（源：旧低档 child 的池条目） */
    let upgradeHandoff = null

    // v1.11.11 修复（TDZ 回归）：reuseKey 必须在【使用它的两个分支】之前声明。
    // 旧实现把 `const reuseKey` 写在下方 v1.5.0 复用段（函数体后部），而 v1.5.3 的
    // 定向续聊分支会在【池外线程】路径上用它拼池键 →
    //   ReferenceError: Cannot access 'reuseKey' before initialization
    // 更糟的是此时 sendMessage 其实已经投递成功，却被当成"续聊失败"上报，主代理
    // 只好新开子代理（现场表现：追加任务不再续聊，凭空多出一个子代理、任务重复执行）。
    const reuseKey = `${parentSessionId}::${agentId}`

    // ── v1.5.3 定向续聊：显式指定子代理 session id ──
    // 最高优先级：调用方给出 childId 时，不经过 auto 启发式/最近复用，
    // 直接 sendMessage 续聊该子代理（服务端校验相邻关系——必须是本会话的直接
    // 子代理；冷恢复自动：驻留/ready/进程已回收都能续，上下文按持久会话延续）。
    // 典型场景：要复用的不是最近一个子代理，而是隔开的旧线程。
    if (!dedicatedChild && childId) {
      let pooled = null
      let delivered = false
      for (const e of this.childPool.values()) {
        if (e.childId === childId) { pooled = e; break }
      }
      try {
        await this.followup(parentAgent, childId, taskText)
        delivered = true
        // P1/P2：定向续聊也应记录/复用该 child 的 provider（从池条目取；
        // 若原池条目有 provider 则继续带，未知则标 null 并尝试从活跃记录继承）
        const knownProvider = pooled?.provider ?? this.activeChildren.get(childId)?.provider ?? null
        const knownAcp = pooled?.acpMode ?? this.activeChildren.get(childId)?.acpMode ?? false
        if (pooled) {
          // 池内线程：续聊即复活（更新任务语料/时间、取消释放定时器）
          if (pooled.releaseTimer) { clearTimeout(pooled.releaseTimer); pooled.releaseTimer = null }
          pooled.lastUsedAt = Date.now()
          pooled.lastTasks = [...(pooled.lastTasks || []), task.slice(0, LAST_TASK_MAX_LEN)].slice(-LAST_TASKS_CAP)
          pooled.keep = false // P2：定向续聊命中保底档 → 解除 LRU 豁免
          // v1.12.35（终审 Minor 7）：显式续聊也要刷新任务快照，close-after-settle
          // 与换档重放都必须看到【当前】任务，而不是上一次的。
          pooled.task = task
          if (idemKey) pooled.idempotencyKey = idemKey
        } else {
          // 池外线程（如 list_agents 里看到的、或已被淘汰的、或 completedFresh 历史记录）
          // → 补记一条池条目，使后续 auto 复用也能命中它
          this.completedFresh.delete(childId) // v1.5.4：池条目与历史记录互斥，进池即移除历史
          const entry = {
            key: `${reuseKey}::${childId}`,
            childId,
            agentId,
            parentSessionId,
            provider: knownProvider,
            acpMode: knownAcp,
            lastUsedAt: Date.now(),
            releaseTimer: null,
            lastTasks: [task.slice(0, LAST_TASK_MAX_LEN)],
            // v1.12.35：任务快照——close-after-settle 只能拿到池条目，closeChild 需要
            // task/idempotencyKey 才能把任务 key 正确标记作废。
            task,
            idempotencyKey: idemKey ?? null,
            viaSquad: viaSquad ?? null,
            squadRunId: squadRunId ?? null,
            keep: false,
          }
          this.childPool.set(entry.key, entry)
          this.#evictPool(reuseKey, entry.key)
        }
        this.activeChildren.set(childId, {
          agentId,
          childId,
          taskLabel,
          task: task,
          taskText,
          provider: knownProvider,
          acpMode: knownAcp,
          startedAt: Date.now(),
          parentSessionId,
          viaSquad: viaSquad ?? null,
          squadRunId: squadRunId ?? null,
        })
        this.byAgent.set(agentId, childId)
        // v1.11.0：同任务去重注册
        this.#registerActiveTask(childId, agentId, task)
        // v1.12.34：幂等键绑定（供后续短路 / 换档自检定位本 child）
        this.#bindIdemKey(childId, idemKey)
        // v1.12.35：手动派发开启任务新代际（见 #clearStaleTaskState）
        if (!failoverFrom && !nestedFailover) {
          this.#clearStaleTaskState(agentId, task, idemKey, parentSessionId)
          // 终审 Minor 10：旧一代的"已换档"备忘必须失效，否则本线程再失败时
          // agent_failover 会返回上一代（可能已关闭）的成功结果。
          this.handoffsDone.delete(childId)
        }
        {
          const gen = (!failoverFrom && !nestedFailover)
            ? this.#bumpTaskGeneration(agentId, task, idemKey, parentSessionId)
            : this.#currentTaskGeneration(agentId, task, idemKey, parentSessionId)
          const ae = this.activeChildren.get(childId)
          if (ae) ae.generation = gen
        }
        this.#log({
          kind: 'dispatch',
          agentId,
          agentName: agent.name,
          childId,
          provider: null,
          model: null,
          reused: true,
          reuseReason: 'explicit-child', // v1.5.3：调用方指定 session id 定向续聊
          taskLabel,
          parentSessionId,
          ok: true,
        })
        const output = waitResult
          ? await this.#waitFor(childId, waitTimeoutMs)
          : null
        return { agentId, agentName: agent.name, childId, taskLabel, output, ok: true }
      } catch (err) {
        // v1.11.11：投递【已成功】时，后置记账出错不得把成功报成失败——否则主代理
        // 会误判"续聊不可用"而新开子代理，同一任务在两个线程里重复执行。
        if (delivered) {
          console.error('[dsh-agent-dispatch] 定向续聊已投递成功，后置记账失败（按成功处理）:', err?.message ?? err)
          return { agentId, agentName: agent.name, childId, taskLabel, output: null, ok: true }
        }
        throw new Error(
          `续聊指定子代理 ${childId} 失败：${err?.message ?? err}。该子代理必须属于当前会话（跨会话不可续，宿主强制相邻关系）；可用 agent_children 查看本会话可用线程，或去掉 childId 参数让 auto 智能决策。`,
        )
      }
    }

    // v1.12.36【终审 Major 1 · 第二向】：单边 post-check 的时序盲区——替补的
    // `await dispatch()` 已返回并登记进 activeChildren（或仍在 start 窗口）时，
    // 父级若再手动派发同一任务文本，会得到第二条同任务线程。这里在**手动新派发入口**
    // 统一查询：同会话 + 同 Agent + 同任务文本已有一条"自动换档替补"或"正在派发的
    // 替补"在跑 ⇒ 视为同一任务去重，返回它而不是新建。仅针对非换档派发（换档链
    // `failoverFrom` 走自己的闸门），也不影响小队步骤（viaSquad）。
    if (!dedicatedChild && !nestedFailover && !failoverFrom && !viaSquad) {
      const liveReplacement = this.#findLiveReplacement(agentId, task, parentSessionId, childId ? [childId] : [])
      if (liveReplacement) {
        return {
          agentId,
          agentName: agent.name,
          childId: liveReplacement,
          taskLabel: `[已去重·换档替补] ${taskLabel}`,
          output: `同一任务（Agent ${agentId} + 相同任务文本）已有自动换档替补 ${liveReplacement} 在处理，本次未重复派发。`
            + '如需追问请用 send_message 与替补对话，或用 agent_children 查看状态。',
          ok: true,
          deduped: true,
        }
      }
    }

    // ── v1.5.0 同角色复用（v1.5.1 智能决策）──
    // 决策链（非 dedicatedChild 时）：
    //   1. 调用方 reuse 参数：'reuse' 强制复用最近同角色 child；'fresh' 强制新开；
    //      'auto'（默认）进入智能判断。
    //   2. auto 下 Agent 级 reusePolicy='fresh'（探索型角色）→ 视为 fresh。
    //   3. auto 下延续性启发式（continuationScore）：新任务与某 child 的最近任务
    //      有延续关系（续写标记词 / 词汇重叠：文件路径、标识符、CJK 双字词）→
    //      复用匹配度最高的该 child；否则视为独立新任务 → 新开子代理。
    // 池为多线程 LRU：(父会话, Agent) 下保留最近 POOL_CAP 个 child，不同任务线程
    // 的续聊各自命中正确的子代理，不互串。
    const callReuse = reuse === 'reuse' || reuse === 'fresh' ? reuse : 'auto'
    const reusePolicy = agent.reusePolicy === 'fresh' ? 'fresh' : 'reuse'
    // v1.11.22：回合内换档的孙代 child 一律 fresh——它必须是【新 provider 的新会话】，
    // 续聊旧线程等于把失败档的坏状态带进新档。
    const reuseMode = (nestedFailover || (callReuse === 'auto' && reusePolicy === 'fresh')) ? 'fresh' : callReuse
    if (!dedicatedChild && reuseMode !== 'fresh') {
      // 候选：同 (父会话, Agent) 的池条目（非繁忙），按最近使用降序
      const candidates = [...this.childPool.values()]
        .filter((e) => e.parentSessionId === parentSessionId && e.agentId === agentId && !this.poolBusy.has(reuseKey))
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      let pooled = null
      let reuseReason = null
      if (reuseMode === 'reuse') {
        // 显式强制复用：取最近使用的 child（模型明确知道是续聊）
        pooled = candidates[0] ?? null
        reuseReason = pooled ? 'explicit' : null
      } else {
        // auto：延续性启发式 —— 选匹配度最高的候选；无匹配（score 0）→ 新开（独立新任务）
        let best = 0
        for (const c of candidates) {
          const score = continuationScore(task, c.lastTasks)
          if (score > best) { best = score; pooled = c }
        }
        if (pooled) {
          // 3 = 标记词+重叠；2 = 仅重叠；1 = 仅标记词（无具体指向，按最近使用兜底）
          reuseReason = best >= 3 ? 'continuation' : best === 2 ? 'continuation-overlap' : 'continuation-marker'
        }
      }
      if (pooled) {
        // ── P2：向上回归决策（v1.7.0）──
        // 复用命中的 child 绑定的 provider 可能不是当前最高可用档——例如上次
        // deveco 失败后任务降级到 opencode 执行，这轮 deveco 冷却已过：应尽量
        // 回到 routes 优先顺序里最优先的可用档（"每轮尽量回归最优先配置"）。
        // 规则：
        //   a. 高档有 ready child（池中同 agent 同档位）→ 改道定向续聊它
        //      （零成本、历史完整，无需摘要）；
        //   b. 高档无现成 child → 放弃续聊语义 fall-through 新建（routes[0]=高档），
        //      旧低档 child 留池保底（keep 标记防 LRU 淘汰），新 child 注入【前情摘要】；
        //   c. 当前档已是最高可用档 / 无 routes / 显式定向（childId 分支已先行返回）/
        //      squad dedicatedChild（不进本分支）→ 维持现状。
        const hi = this.health.highestReadyProvider(agentId, rawRoutes)
        const curProvider = pooled.provider ?? null
        const canUpgrade = hi && curProvider && hi !== curProvider && !dedicatedChild && reuseMode !== 'fresh'
        if (canUpgrade) {
          // a. 高档 ready child 优先（零成本完整回归）
          const hiChild = [...this.childPool.values()].find(
            (e) => e.agentId === agentId && e.parentSessionId === parentSessionId && e.provider === hi && !this.activeChildren.has(e.childId),
          )
          if (hiChild) {
            pooled = hiChild
            reuseReason = 'upgrade-existing' // 改道续聊高档 ready child
            this.#log({
              kind: 'dispatch',
              agentId,
              agentName: agent.name,
              childId: hiChild.childId,
              taskLabel,
              parentSessionId,
              ok: true,
              error: null,
              note: `P2 回归：续聊目标从 ${curProvider} 升档到 ${hi}（复用高档 ready child）`,
            })
          } else {
            // b. 高档无现成 child：fall-through 新建；低档 child 留池保底防淘汰
            upgradeHandoff = {
              fromProvider: curProvider,
              toProvider: hi,
              summary: this.#buildHandoffSummary(pooled),
            }
            if (pooled.releaseTimer) { clearTimeout(pooled.releaseTimer); pooled.releaseTimer = null }
            pooled.keep = true // 保底档：LRU 淘汰时豁免（见 #evictPool）
            pooled = null // 放弃复用 → 下方新建路径从 routes[0]=高档 开始
            this.#log({
              kind: 'dispatch',
              agentId,
              agentName: agent.name,
              childId: null,
              taskLabel,
              parentSessionId,
              ok: true,
              error: null,
              note: `P2 回归：从 ${upgradeHandoff.fromProvider} 升档新建 ${upgradeHandoff.toProvider}（带前情摘要，低档 child 留池保底）`,
            })
          }
        }
      }
      if (pooled) {
        this.poolBusy.add(reuseKey)
        try {
          // sendMessage：驻留子代理 steer 到最近 step；已释放（ready）子代理
          // 自动冷恢复（持久会话保留全部上下文）。
          const resumeText = upgradeHandoff
            ? `${upgradeHandoff.summary}\n\n${taskText}`
            : taskText
          await this.followup(parentAgent, pooled.childId, resumeText)
          // 续聊成功：取消空闲释放定时器、回写活跃映射（面板"运行中"）
          if (pooled.releaseTimer) {
            clearTimeout(pooled.releaseTimer)
            pooled.releaseTimer = null
          }
          pooled.lastUsedAt = Date.now()
          pooled.lastTasks = [...(pooled.lastTasks || []), task.slice(0, LAST_TASK_MAX_LEN)].slice(-LAST_TASKS_CAP)
          pooled.keep = false // P2：复用续聊命中保底档 → 解除 LRU 豁免
          this.activeChildren.set(pooled.childId, {
            agentId,
            childId: pooled.childId,
            taskLabel,
            task: task,
            taskText,
            provider: pooled.provider ?? null,
            acpMode: pooled.acpMode ?? false,
            startedAt: Date.now(),
            parentSessionId: pooled.parentSessionId ?? parentSessionId,
            viaSquad: pooled.viaSquad ?? viaSquad ?? null,
            squadRunId: pooled.squadRunId ?? squadRunId ?? null,
          })
          this.byAgent.set(agentId, pooled.childId)
          // v1.11.0：同任务去重注册
          this.#registerActiveTask(pooled.childId, agentId, task)
          // v1.12.34：复用同样绑定幂等键，避免同 key 再派一次
          this.#bindIdemKey(pooled.childId, idemKey)
          // v1.12.35：池条目同步最新任务快照（close-after-settle 时只有池条目可查）
          pooled.task = task
          if (idemKey) pooled.idempotencyKey = idemKey
          if (!failoverFrom && !nestedFailover) {
            this.#clearStaleTaskState(agentId, task, idemKey, parentSessionId)
            this.handoffsDone.delete(pooled.childId) // 终审 Minor 10：新代际使旧备忘失效
          }
          {
            const gen = (!failoverFrom && !nestedFailover)
              ? this.#bumpTaskGeneration(agentId, task, idemKey, parentSessionId)
              : this.#currentTaskGeneration(agentId, task, idemKey, parentSessionId)
            const ae = this.activeChildren.get(pooled.childId)
            if (ae) ae.generation = gen
          }
          // v1.12.20：relay 补登记（fail-open 修复）——followup 是公共通道，
          // 池内续聊也已在那里按 pooled.acpMode 登记；这里再兜一次，
          // 使"followup 判据缺位但池条目明确是 ACP"的场景仍不漏登记。
          if (pooled.acpMode) markRelayChild(pooled.childId)
          this.#log({
            kind: 'dispatch',
            agentId,
            agentName: agent.name,
            childId: pooled.childId,
            provider: null,
            model: null,
            reused: true, // v1.5.0：历史页可区分"复用续聊"与"新建"
            reuseReason, // v1.5.1：explicit / continuation-marker / continuation-overlap
            taskLabel,
            parentSessionId: pooled.parentSessionId ?? parentSessionId,
            ok: true,
          })
          const output = waitResult
            ? await this.#waitFor(pooled.childId, waitTimeoutMs)
            : null
          return { agentId, agentName: agent.name, childId: pooled.childId, taskLabel, output, ok: true }
        } catch (err) {
          // 复用失败（child 已不可恢复/父级身份失效）→ 丢弃该池条目，按新建流程重来
          this.#dropPool(pooled.key, err)
        } finally {
          this.poolBusy.delete(reuseKey)
        }
      }
    }

    // 互备路由：无 routes 时尝试一次（不传 agentOptions，继承父会话）。
    // routes 已在方法顶部经 health.availableRoutes 冷却过滤（P1）——此处直接使用。
    // v1.11.21：**刻意不重排候选顺序**。曾试过把「产品目录里有、宿主未注册」的档位沉到
    // 末尾，但那样会破坏换档路径依赖的不变式「首个候选 == routes[0]」——换档文案
    // （下方 targetProvider）、#retryOnChildFailure 的日志与池条目记账都按原始顺序取
    // 「第一个目标档」，重排后它们会与实际创建的 provider 不一致（终审在真实代码路径上
    // 复现：任务文本写成「不要调用 product_submit」而实际建的是 ACP relay child）。
    // 省下的一秒不值得动这条链，改为**只做显式告警 + 日志留痕**（见 #acpProviderMissing）。
    const candidates = routes.length > 0 ? routes : [null]
    const attempts = [] // 已尝试的 provider/model 列表，供最终报错展示
    let lastError = null

    for (const route of candidates) {
      // v1.4.0：ACP/subagent provider 路由——若 route.provider 是宿主已注册的
      // subagent provider（如 product-subagents 插件注册的 deveco ACP 服务，
      // 或 claude-code / codex 桥），走 ACP relay 模式（spec.provider 直接传
      // route.provider + product_submit 转发），而不是把它当 LLM 模型路由塞进
      // agentOptions——LLM 路由表里不存在该 provider，激活会报 NO_ADAPTER。
      // 判断依据：ctx.subagents.getProvider(name) 命中即 subagent provider。
      const subProvider = route ? this.ctx.subagents?.getProvider?.(route.provider) : undefined
      const acpMode = !!subProvider
      // v1.5.0：宿主 AgentOptions 字段为 reasoningEffort（旧 effort 字段已弃用）
      const agentOptions = route && !acpMode
        ? {
            provider: route.provider,
            model: route.model,
            ...(isUnspecifiedSetting(route.effort) ? {} : { reasoningEffort: route.effort }),
          }
        : undefined
      if (route) attempts.push({ provider: route.provider, model: route.model })
      // v1.11.21：ACP provider 未注册时不再静默降级——见 #acpProviderMissing / 告警说明。
      // 只观测、不改变尝试顺序：重排候选会破坏换档路径依赖的「首个候选 == routes[0]」不变式。
      const acpProviderMissing = !acpMode && this.#acpProviderMissing(route)
      if (acpProviderMissing) this.#warnAcpProviderMissing(route.provider)
      // v1.6.2：ACP relay 模式支持按 agent 路由指定产品模型与推理强度——route.model /
      // route.effort 经 request.productSettings 交给 product-subagents 的
      // prepareContinuable 写入 binding settings，由 ACP 桥在每次 prompt 前发
      // session/set_config_option（model / effort）生效（best-effort：产品不支持或
      // 取值非法时回退产品自己的默认并告警）。
      // v1.11.12 增量 3：「不指定」= isUnspecifiedSetting（缺失 / 空串 / 'default'），
      // 命中就**完全不进 settings**——产品侧因此一个 set_config_option 都不会发，
      // 用自身默认值，而不是收到一个字面叫 default 的模型。
      // v1.11.12：与 configNote/configError 一起提到 try 外——失败分支的日志行要读它们
      // （此前 productSettings 声明在 try 内、catch 里引用会 ReferenceError，把"换档重试"
      // 打成整轮异常）。
      const productSettings = (() => {
        if (!acpMode || !route) return undefined
        const s = {}
        if (!isUnspecifiedSetting(route.model)) s.model = route.model
        if (!isUnspecifiedSetting(route.effort)) s.reasoningEffort = route.effort
        return Object.keys(s).length > 0 ? s : undefined
      })()
      let configError = null // 设置事件下发失败（不阻断任务）
      const configNote = acpMode ? this.#acpConfigNote(route) : null // 可疑 model/effort 注记

      try {
        // spec.signal 是宿主 startContinuable 的硬性字段（continuation.js spec.signal.throwIfAborted()），
        // 缺失会抛 "Cannot read properties of undefined (reading 'throwIfAborted')"。
        const ac = new AbortController()
        // v0.9.16：宿主子代理会话标题带Agent 名前缀——better-sidebar「任务管理」/ 会话列表
        // 只能看到宿主 label，加上Agent 名才能认出是哪个 agent 在执行；日志 taskLabel 保持纯任务摘要不变
        // v0.9.35：小队步骤子代理 label 再拼「S{n}/{total}」——任务管理面板一眼看出这是小队第几步/共几步
        const squadMark = viaSquad && totalSteps != null && stepIndex != null
          ? ` [S${stepIndex + 1}/${totalSteps}]`
          : ''
        const childLabel = agent.name
          ? `${agent.name}${squadMark} · ${taskLabel}`
          : taskLabel
        // v1.12.18：ACP 中继指示的**唯一真源**。它同时供给两条通道：
        //   ① 初始 prompt 前置注入（权威送达路径，见下方 initialPrompt）；
        //   ② 旧宿主的 request.persona（兼容路径，新宿主已失效）。
        const relayDirective = acpMode
          ? `【ACP 执行模式】\n你是到 ${route.provider}（ACP CLI 代理）的中继。对每个收到的任务，调用 product_submit 把任务原样转发给 ${route.provider} 执行；${route.provider} 返回后，把它的回答如实转达给发起方。不要自己用本地工具完成任务，也不要调用其他工具。\n\n【失败语义（P2）】若 product_submit 报错（如 ${route.provider} 限流/超时/无响应/空回复），这属于产品侧暂时性故障：dsh-agent-dispatch 会按该 Agent 的 routes fallback 链自动换档（如 deveco → opencode）并重试本任务，发起方无需重新派发。请把错误信息转达上来并说明"将自动换档重试"，不要尝试自己用其他手段完成任务。`
          : ''
        // v1.4.0：ACP relay 模式构造——persona 拼接 agent.systemPrompt + 转发指示。
        // ⚠ v1.12.18 起必须知道：宿主 0.2.1-alpha.3 已把 `persona` 从
        // SubagentStartRequest 移除（宿主侧 `request.persona` 0 命中，静默忽略），
        // **它不再是送达路径**——只保留给旧宿主（≤0.2.0）兼容。
        // 因此本值同时充当**初始 prompt 的首段**（见下方 initialPrompt）：旧宿主走
        // persona、新宿主走 prompt，**同一份文本**，不复制第二份（防两处文案分叉）。
        // 它承载的不只是角色描述，还有 agent.systemPrompt 里的两条硬护栏——
        // 「严禁再向下委派」与「权限不足必须上报、绝不自行扩大权限」：丢了它们，
        // 子代理会越权（本次事故的另一半危害）。
        const acpPersona = acpMode
          ? `${agent.systemPrompt}\n\n${relayDirective}`
          : agent.systemPrompt
        // v1.5.0：非 ACP 模式的 deny 名单动态求交集（#safeDenyList）——
        // 新宿主 tools.restrict() 对未知工具名 loud throw（旧宿主无此校验，
        // 静态名单可用；新宿主下静态名单会把 product_delegate 等未加载工具
        // 名塞进 restrict → 子代理创建直接失败）。
        const deny = acpMode ? null : this.#safeDenyList()
        // v1.12.19：**逐档（per-route）选择 Agent Preset**。
        //
        // 为什么必须逐档：宿主 `agentPreset` 是**单个标量**，而本插件的 failover 链会
        // **跨 provider 类型**（例 explorer = qodercli(ACP) → deveco(ACP) → opencode(ACP)
        // → workbuddy(LLM) → deepseek-official(LLM)）。本段在 failover 循环内逐档执行，
        // 故每次都用**该档**的语义取值，而不是给一个 agent 钉死一个 preset。
        //
        // 语义不对称（故不能共用一个字段，也不该"一个角色配两套预设"）：
        //   · ACP 档 = **中继收窄**：工具在外部产品进程里，DSH 侧只需 product_submit 通讯
        //     ⇒ 用 `agent.acpPreset`（如 'acp-relay'）；
        //   · LLM/spawn 档 = **宿主真过滤**：工具由宿主工具插件提供，该角色需要什么给什么
        //     ⇒ 用 `agent.agentPreset`。
        //
        // ⚠ 默认 OFF（`acpPreset` 缺省不设）是**刻意的**：若这里硬编码兜底 'acp-relay'，
        //   而用户 profile 里并未挂载该 preset，宿主会因 preset 解析失败让**整次 ACP 派发
        //   直接报错**（dsh-agent-preset-registry/lib/index.js:636 `Unknown agent preset: X`）
        //   ——那会把"配置没生效"升级成"ACP 完全不可用"，比不设更糟。故未配置 ⇒ **不设该键**，
        //   宿主照旧走 composeFrom 继承父会话 preset（零回归）。
        //
        // 未配置 / 空串 / 非字符串 ⇒ undefined ⇒ 该键**根本不出现**在 request 里
        //（而不是出现为 undefined 值），以保住"零回归"的可断言性。
        const presetForRoute = (() => {
          const configured = acpMode ? agent.acpPreset : agent.agentPreset
          return typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : undefined
        })()
        // v1.12.18（本次事故的正面修复）：persona 内容必须经【初始 prompt】送达。
        // 现场：宿主 0.2.1-alpha.3 下派发 explorer（首档 qodercli/ACP），子代理成功
        // 返回，但解压其会话（~/.dsh/sessions/**/session.v4.jsonl.zstd）得到——
        //   · product_submit 工具调用次数 = 0（中继协议要求必须调用它转发任务）；
        //   · 系统提示词含「中继」/「ACP 执行模式」/「调用 product_submit」均为 false
        //     （而 :1107 构造的 acpPersona 明明含这些文本）；
        //   · 实际驱动模型 workbuddy/deepseek-v4.1-flash，它直接调用本地 grep/read/bash，
        //     手里有 64 个工具（与父会话相同，含 write/edit/bash）。
        // ⇒ 根因：中继指示只经 request.persona 传递，而该字段已被宿主移除并静默忽略；
        //    toolFilter:{allow:['product_submit']} 同因失效 ⇒ 子代理不知道要 product_submit
        //    转发，自作主张用本地工具把活干完——ACP 档静默退化为"挂着 ACP 名头的本地 LLM 档"。
        // ⚠ 同一个失效通道还**静默丢掉了 agent.systemPrompt 本身**（角色语义 +
        //   「严禁再向下委派」+「权限不足必须上报」两条硬护栏）——ACP 与 LLM 两档都中招，
        //   因为两条路径的 persona 都只走 request.persona。故本处一并修掉。
        // 修法：初始 prompt 是宿主必然投递给子代理的通道（startLocal → materialize →
        // submitMaterialized 投递 request.prompt），不依赖任何已被移除的 request 字段，
        // 故作为**权威送达路径**。
        // 顺序（角色先立身份 → 中继再立规矩 → 前情 → 任务本体）：
        //   acpPersona（= systemPrompt[ + relayDirective]，单一真源，故 relayDirective
        //   只出现一次，不会与下面任何一段重复）→ upgradeHandoff.summary → taskText。
        const initialPrompt = [
          acpPersona,
          upgradeHandoff ? upgradeHandoff.summary : '', // P2 upgrade fall-through：旧线程前情摘要
          taskText,
        ].filter((s) => typeof s === 'string' && s.length > 0).join('\n\n')
        // v1.12.17：宿主 0.2.1-alpha.3 把 SubagentRuntime.startContinuable 改名为
        // startActivation（旧名在宿主侧已 0 命中，调用会抛 "startContinuable is not a
        // function" 并导致全路由失败）。这里做软兼容：优先新名，回退旧名——回退旧宿主
        // （≤0.2.0）时二进制不必同步升级。两者皆无 ⇒ 宿主接口再次换代，loud throw。
        const start = this.ctx.subagents.startActivation?.bind(this.ctx.subagents)
          ?? this.ctx.subagents.startContinuable?.bind(this.ctx.subagents)
        if (!start) throw new Error('dsh-agent-dispatch: 宿主 subagents 服务未暴露 startActivation/startContinuable')
        const spec = {
          provider: acpMode ? route.provider : 'spawn',
          label: childLabel,
          signal: ac.signal,
          // v1.12.17：0.2.1-alpha.3 起 `delivery` 为必填（无默认值），语义见宿主 d.ts
          // ".../dsh-subagent/lib/types/types.d.ts:36-37"：'parent' = 结算结果作为
          // settlement 通知投递给父代理/模型（宿主 index.js:2049 notifySettlement
          // 第一行 `if (!activation.announced || activation.delivery === 'caller') return`
          // —— 'caller' 直接吞掉通知，只留 activation.result 给调用方 await）。
          // 本插件是"用户发起的后台子代理"语义：结果要回传给父代理/模型，故必须 'parent'。
          // 附带效应（同一判定点）：'caller' 时宿主用可选的 sessionPersistence
          // （index.js:1395），'parent' 走 requirePersistence() —— 冷恢复所依赖的持久化，
          // 与本插件的复用池/续聊语义一致。
          delivery: 'parent',
          request: {
            label: childLabel,
            prompt: [{ type: 'text', text: initialPrompt }],
            parent: parentAgent,
            // ⚠⚠ v1.12.18：**以下 persona / toolFilter 在新宿主上是死字段，不得再当作防护依赖**。
            // 宿主 0.2.1-alpha.3 的 SubagentStartRequest 已移除二者（宿主侧 `request.persona`
            // / `request.toolFilter` 均 0 命中，被静默忽略）：
            //   · startLocal 构造的 composition 只有 `{ agentPreset: request.agentPreset }`
            //     （宿主 dsh-subagent/lib/index.js:1452）；
            //   · 唯一生效点 applyChildOverrides 读的是 `composition.persona` /
            //     `composition.toolFilter`（同文件 :384-396），而该 composition 在
            //     startLocal 里**从不**写入这两个字段 ⇒ 从 request 传进去必然到不了。
            //   · 唯一能写入它们的入口是 resume 路径读历史 descriptor（:2177-2181），
            //     而 descriptor 由 snapshotSubagentDescriptor 生成、也不含这两字段（:1404-1412）
            //     ⇒ 新建 child 无法利用。
            // 保留仅为旧宿主（≤0.2.0，仍读这两字段）兼容。**中继指示的权威送达路径是
            // 上面的 initialPrompt 前置注入；工具面收窄靠 index.js 的 tools.guard。**
            // 切勿再"以为 persona/toolFilter 在防护"——那正是本次静默退化的成因。
            // ⚠ 更正（勿再据本节推断"preset 路走不通"）：上面「工具面收窄靠 tools.guard」
            // 说的是**当前即刻生效**的那一道，不是唯一那道——`agentPreset` 能力位已由
            // `false` 翻为 `true`（dsh-plugin-product-subagents/lib/host-compat.js:127），
            // 结构性收窄（`agentPreset` + `acp-relay` preset，见 lib/relay-allowlist.js
            // 与 lib/relay-guard.js 模块头「机制结论」）这条路对 ACP provider 现已开放。
            // ⚠⚠ 限定：以上「已翻为 true」说的是**代码已改**，不等于**已安装生效**——
            // 该状态成立的前提是 B 仓（dsh-plugin-product-subagents）与 A 仓（本仓）
            // **都已把对应版本装进 profile**。
            // 已实测解除（dsh 0.2.1-rc.1 + 本仓 1.12.20 + product-subagents 0.7.21）：
            //   · B 仓工作树 `package.json:3` = 0.7.21，`lib/host-compat.js:127` =
            //     `agentPreset: true`；
            //   · `lib/index.js:878` = `inheritsParentContext: false`；
            //   · 宿主门禁 `dsh-subagent/lib/index.js:3311` 的 assertCapabilities 两个
            //     否决条件（`!capabilities.agentPreset` / `inheritsParentContext`）
            //     都不成立 ⇒ 带 `agentPreset` 的请求放行；
            //   · 本仓 `package.json` 的 `exports` 已有 `"./relay-allowlist"`，
            //     profile 侧是 `link:` 到本工作区（见 presets/acp-relay.patch.yml 头）。
            // ⚠ 但别反过来读：**不等于「ACP 档一定能选 preset」**——能力位是运行时读的，
            //   换一台机器 / 换一个 profile / B 仓回退到 <0.7.20（`agentPreset: false`）
            //   时，宿主会抛 `UNSUPPORTED_CAPABILITY`。以实机两个包的版本为准。
            // guard 保留为纵深防御的第二道：零配置、不依赖 profile 改动。
            persona: acpPersona,
            // v1.12.19：**新增**键，不替换任何既有分支——`provider` / `toolFilter` /
            // `persona` 的语义与取值全部不变（见下两行与 :1192 的 toolFilter 分支）。
            // 取值规则：ACP 档取 agent.acpPreset、LLM/spawn 档取 agent.agentPreset；
            // 未配置 ⇒ 不展开该键（零回归）。宿主能力位门禁见下「能力位」注释。
            ...(presetForRoute !== undefined ? { agentPreset: presetForRoute } : {}),
            ...(agentOptions ? { agentOptions } : {}), // 无 routes：缺省继承父会话
            ...(productSettings ? { productSettings } : {}), // v1.6.1：ACP relay 按 agent 路由指定产品模型
            ...(acpMode
              ? { toolFilter: { allow: ['product_submit'] } }
              : deny.length > 0
                ? { toolFilter: { deny } }
                : {}), // v1.1.2 递归护栏：子代理看不到委派工具，物理阻断再派下级；v1.2.0 加 agent_upsert 防子代理改注册表；v1.3.0 加 agent_squad_continue 防子代理续跑小队；v1.3.1 加 agent_squad_upsert 防子代理改小队注册表；v1.4.0 ACP 模式改用 allow 白名单；v1.4.1 扩展通用工具 deny 名单；v1.5.0 名单动态求交集 + send_message/product_submit 豁免
            maxDepth: Math.max(2, callerDepth + 1), // 委派深度记账；递归由 toolFilter.deny + tools.guard + dispatch 入口硬检查阻断
          },
        }
        // v1.12.32：dsh 0.2.2-rc.2 把 SubagentActivationSpec **扁平化**——
        //   0.2.1-rc.4 / 0.2.2-rc.1：{ provider, label, request: Omit<SubagentStartRequest,…>, signal, delivery }
        //   0.2.2-rc.2+         ：{ provider, label, name?, childId?, signal, delivery, prompt, parent, … }
        // 新宿主 startActivation 直接读 spec.parent / spec.prompt；仍传嵌套 request 时
        // 宿主不做未知键校验，但 request 内的字段**一个都不会生效**（spec.parent 为
        // undefined ⇒ assert `get(spec.parent.id)` 抛 TypeError），整条派发路由失败。
        // 两种形状同时给：平铺字段喂新宿主，嵌套 request 喂旧宿主；互不干扰。
        const { childId } = await start({ ...spec, ...spec.request })
        // v1.12.18：ACP relay child 登记（必须在 start 解析后**立刻**做，见下）。
        // 宿主 startLocal 在 `startActivation` 返回**之前**就已把初始 prompt 投递给
        // 子代理（materialize → observer.start → submitMaterialized 投递 + wake），
        // 因此登记点越早越好；实际安全裕度是「模型完成一次 LLM 往返才可能发出工具调用」
        // （≥数百 ms），而这里只隔一个微任务边界。
        // 登记后 guard 才认得出"这个 child 是 relay"，见 index.js 的 tools.guard。
        if (acpMode) relayChildren.add(childId)
        // v1.6.3：宿主 startContinuable 只把 {sessionId,parent,signal} 传给 provider 的
        // prepareContinuable（白名单），request.productSettings 无法到达 product-subagents；
        // 且 cordis ctx 属性受 inject 门禁，跨插件共享改走事件总线：product-subagents 在
        // 'product-subagents/apply-child-settings' 事件里写入 binding settings（与
        // product_delegate 的 bindings.set 同序同效）。binding 在宿主 resolve 前已由
        // prepareContinuable 建立，因此事件触发时必然已存在。
        if (acpMode && productSettings) {
          try {
            this.ctx.emit('product-subagents/apply-child-settings', { childId, settings: productSettings })
          } catch (error) {
            // v1.11.12：设置未送达 ≠ 任务失败。子代理仍在产品默认模型/档位下正常执行，
            // 因此不再记 ok:false（旧行为会让一次设置降级看起来像整轮失败，并触发
            // 不必要的自动换档判断），改记到本轮成功行的 configError。
            configError = `apply-child-settings failed: ${error && error.message ? error.message : error}`
          }
        }
        // v0.9.40：childId 为主 key（多子代理并存）；byAgent 二级索引供 /agent-api/cancel 兜底
        // P1/P2：记录该 child 绑定的 provider 与 acpMode（onChildEnd 健康记录与自动换档用）
        this.activeChildren.set(childId, {
          agentId,
          childId,
          taskLabel,
          task: task, // P2：完整任务原文（自动换档重试时重放；轻量引用，非拷贝）
          taskText, // P2：包装后的任务文本（同上）
          provider: route?.provider ?? null,
          acpMode,
          failoverCount, // P2：本任务已换档次数（首建 0；#retryOnChildFailure 递增）
          failoverTried: triedProviders, // v1.11.10：换档链上已尝试过的 provider（下一跳去重用）
          // v1.11.22：换档链的逐档错误轨迹 + 终局裁决键 + 孙代标记。
          // v1.11.24：`nestedFailover` 已**废弃**——孙代形态彻底移除，换档一律派主代理的
          // 直接子级（见 #runHandoff）。字段保留仅为兼容既有 entry 读取点
          // （#canFailover / #failoverBlockReason / completedFresh），实际恒为 false。
          failoverErrors: Array.isArray(failoverErrors) ? failoverErrors : [],
          chainRootId: chainRootId || childId,
          nested: nestedFailover,
          // v1.11.23：初始一律 false；#createHandoffRecord 真正接管本 entry 的换档时置 true。
          // v1.11.24：这是换档的**唯一持久闸门**——#onChildEnd 的 willFailover 与
          // #retryOnChildFailure 都以它判定"回合内已处理过 → 回合外不再重试"。
          inTurnChain: false,
          startedAt: Date.now(),
          parentSessionId, // cancel 时构造 user-authority 用
          viaSquad: viaSquad ?? null, // v0.9.32：小队发起存小队 id（悬浮球运行中聚合展示）
          squadRunId: squadRunId ?? null,
        })
        // v1.11.22：孙代 child 不是主代理的直接子代理（send_message 定向续聊按相邻关系
        // 校验也到不了它），登记进 byAgent 只会挤掉真正可定向的那条线程 → 跳过。
        if (!dedicatedChild && !nestedFailover) this.byAgent.set(agentId, childId)
        // v1.11.0：同任务去重注册。v1.11.22：孙代不登记——它与首档共享同一 dedupKey，
        // 登记后 #canFailover 会把「首档仍活跃」误判成同任务兄弟而掐断换档链。
        if (!nestedFailover) this.#registerActiveTask(childId, agentId, task)
        // v1.12.34：幂等键绑定 —— 换档链的子代沿用父代理给的同一 idempotencyKey
        this.#bindIdemKey(childId, idemKey)
        // v1.12.35：手动派发开启任务新代际（换档链不得清除）
        if (!failoverFrom && !nestedFailover) {
          this.#clearStaleTaskState(agentId, task, idemKey, parentSessionId)
          this.handoffsDone.delete(childId) // 终审 Minor 10：新代际使旧备忘失效
        }
        {
          const gen = (!failoverFrom && !nestedFailover)
            ? this.#bumpTaskGeneration(agentId, task, idemKey, parentSessionId)
            : this.#currentTaskGeneration(agentId, task, idemKey, parentSessionId)
          const ae = this.activeChildren.get(childId)
          if (ae) ae.generation = gen
        }
        // v1.11.22：回放缓冲的 submit-failed（若有）——条目此刻才可查，早到的产品故障
        // 标记必须补上，否则失败档会被当成成功，换档链不触发。
        this.#flushSubmitFailures(childId)
        // v1.11.22：链拓扑索引——本 child 是链上【当前最深】的一档
        this.chainRootOf.set(childId, chainRootId || childId)
        this.chainLiveChild.set(chainRootId || childId, childId)
        // v1.5.0：非专属且非 fresh 的 child 登记进复用池；v1.5.1 改为多线程 LRU——
        // entryKey 含 childId，同 (父会话,Agent) 可并存多个线程的 child；超 POOL_CAP
        // 淘汰最旧（清除其释放定时器；驻留资源由宿主 settled 自动回收）。
        if (!dedicatedChild && reuseMode !== 'fresh') {
          const entry = {
            key: `${reuseKey}::${childId}`,
            childId,
            agentId,
            parentSessionId,
            provider: route?.provider ?? null,
            acpMode,
            lastUsedAt: Date.now(),
            releaseTimer: null,
            lastTasks: [task.slice(0, LAST_TASK_MAX_LEN)],
            // v1.12.35：任务快照——close-after-settle 只能拿到池条目，closeChild 需要
            // task/idempotencyKey 才能把任务 key 正确标记作废。
            task,
            idempotencyKey: idemKey ?? null,
            viaSquad: viaSquad ?? null,
            squadRunId: squadRunId ?? null,
            keep: false, // P2：保底档豁免 LRU 淘汰（upgrade fall-through 时置 true）
          }
          this.childPool.set(entry.key, entry)
          this.#evictPool(reuseKey, entry.key)
        }
        this.#log({
          kind: 'dispatch',
          agentId,
          agentName: agent.name,
          childId,
          provider: acpMode ? route.provider : (agentOptions?.provider ?? null), // v1.4.0：ACP 模式记录 route.provider
          model: acpMode ? (productSettings?.model ?? null) : (agentOptions?.model ?? null), // v1.6.1：ACP 记录 route 指定的产品模型
          effort: acpMode ? (productSettings?.reasoningEffort ?? null) : (agentOptions?.reasoningEffort ?? null), // v1.11.12：补齐请求档位（null = 未指定，用默认）
          ...(configNote ? { configNote } : {}), // v1.11.12：可疑 model/effort 注记
          ...(acpProviderMissing ? { acpProviderMissing: true } : {}), // v1.11.21：ACP provider 未注册（本档必然失败）
          ...(configError ? { configError } : {}), // v1.11.12：设置下发失败（不阻断任务）
          reused: false,
          reuseReason: dedicatedChild ? 'dedicated' : (reuseMode === 'fresh' ? (reusePolicy === 'fresh' ? 'policy-fresh' : 'fresh') : 'fresh-task'), // v1.5.1：新开原因
          taskLabel,
          taskText: taskText.slice(0, 4000), // v0.9.13：历史页任务详情（截断防膨胀）
          viaSquad, // v0.9.14：小队触发的委派带小队 id（历史页「类型」列）
          squadRunId, stepIndex, // v0.9.17：小队运行 id + 步骤序号（历史页执行流图）
          parentSessionId, // v0.8.4：历史页跳转主会话
          ok: true,
        })
        // v0.9.36：默认等子 agent 真正结束取回结果（subagent/end lastAssistantMessage）
        const output = waitResult
          ? await this.#waitFor(childId, waitTimeoutMs)
          : null
        return { agentId, agentName: agent.name, childId, taskLabel, output, ok: true }
      } catch (err) {
        lastError = err
        // P1：创建期失败（startContinuable reject）也记健康失败——ACP CLI 起不来/
        // 握手失败说明该 provider 当前不可用，冷却后后续派发会跳过它（硬失败：立即冷却）
        if (route?.provider) {
          try {
            this.health.recordFailure(agentId, route.provider, { hard: true })
          } catch { /* 健康记录失败不影响主流程 */ }
        }
        this.#log({
          kind: 'dispatch',
          agentId,
          agentName: agent.name,
          childId: null,
          provider: acpMode ? route.provider : (agentOptions?.provider ?? null), // v1.4.0：ACP 模式记录 route.provider
          model: acpMode ? (productSettings?.model ?? null) : (agentOptions?.model ?? null), // v1.6.1：ACP 记录 route 指定的产品模型
          effort: acpMode ? (productSettings?.reasoningEffort ?? null) : (agentOptions?.reasoningEffort ?? null), // v1.11.12
          ...(configNote ? { configNote } : {}), // v1.11.12：失败档若同时是可疑值，日志一眼可辨
          ...(acpProviderMissing ? { acpProviderMissing: true } : {}), // v1.11.21：ACP provider 未注册
          reused: false,
          taskLabel,
          taskText: taskText.slice(0, 4000), // v0.9.13：历史页任务详情（截断防膨胀）
          viaSquad, // v0.9.14：小队触发的委派带小队 id（历史页「类型」列）
          squadRunId, stepIndex, // v0.9.17：小队运行 id + 步骤序号（历史页执行流图）
          parentSessionId, // v0.8.4：历史页跳转主会话
          ok: false,
          error: err.message,
        })
        // 还有下一个 route 则继续循环重试；循环结束自然落入全部失败分支
      }
    }

    // 全部尝试失败：抛出最后一个错误，附已尝试的 provider/model 列表
    // v1.11.12：ACP 路由允许 model 为空（= 产品默认模型），此处不拼出 "provider/undefined"
    const tried =
      attempts.length > 0
        ? attempts.map((a) => [a.provider, a.model].filter(Boolean).join('/')).join(', ')
        : '（无 routes，继承父会话）'
    throw new Error(
      `Agent ${agent.name}(${agentId}) 所有路由均失败，已尝试: ${tried}；最后一个错误: ${lastError?.message ?? '未知'}`,
    )
  }

  /**
   * 对已存在的Agent child 追问（续聊，上下文延续）。
   *
   * v1.5.0：宿主已删除 ctx.subagents.followup，改为 sendMessage——
   *   sendMessage(sender, targetId, content, { signal })：sender 为确切在线的
   *   调用方 agent（exec.agent），targetId 为直接子代理；驻留目标 steer 到最近
   *   step，空闲/冷状态目标自动冷恢复（持久会话）。signal 为硬性字段。
   * v1.5.4：续聊完成后更新插件侧状态——若目标在 completedFresh 历史记录中，
   *   移除历史条目（互斥）并写 activeChildren（使 listChildren 展示 running
   *   而非 ready）；若目标在复用池中，取消释放定时器（与 dispatch childId
   *   分支逻辑一致）。续聊失败时不修改状态（宿主已拒绝，线程不可用）。
   *
   * v1.12.20：本方法是**所有续聊的公共通道**（定向 childId 续聊、复用池续聊、
   * `agent_followup` 工具都经它），因此 relay 登记的"补登记"也收敛在这里：
   * 投递成功后按插件账本（复用池条目 / activeChildren / completedFresh 历史）
   * 判定目标 child 是不是 ACP relay，是则补登记。
   * **为什么必须补**：登记原来只有首建一条路径（`if (acpMode) relayChildren.add`），
   * 而续聊有三条独立入口且都不补登记 ⇒ 闸 fail-open（v1.12.19 的 Blocker A/B：
   * 续聊后的 relay child 重新拿回全部本地工具 bash/write/edit…）。
   * 账本判据用 `?? false` 兜底：判不出 ACP 语义时**不**登记。
   * @param {object} parentAgent 调用方 agent（exec.agent）
   * @param {string} childId     目标 child（来自 startContinuable 或复用池）
   * @param {string} message     追问消息全文
   * @returns {Promise<{childId: string}>}
   */
  async followup(parentAgent, childId, message) {
    const content = [{ type: 'text', text: message }]
    // v1.11.22：换档期间的追加消息改投到链上【当前活跃的那一档】。
    // 为什么需要：方案 A 让失败档的 relay child 在 product_submit 内阻塞等整条链，期间
    // 宿主仍会把它收到的消息排进该 child 的 Inbox（`inbox.hasPending` 使宿主不结算它，
    // 所以**不会丢**），但那条档绑的是已经失败的产品——消息会绕回坏档再触发一次换档。
    // 改投到当前档即可避免这一轮空转。相邻关系由宿主要求 sender 必须是目标直接父级，
    // 故这里用该档的父 Agent 作 sender。
    const hop = this.#liveHopFor(childId)
    // v1.12.36（方案3）：禁止继续驱动【正在等待换档决定】的旧线程。
    // 现场事故：旧线程失败（ACP_NO_VISIBLE_RESPONSE）后父级立即续聊旧 childId，
    // 同时 onChildEnd 兜底换档又建了替补 ⇒ 两条资深开发并行写同一文件域。
    // 放行条件：本次调用本来就会被改投到链上活跃档（hop 存在）——那才是真正在跑任务的档。
    if (!hop && this.hasPendingHandoff(childId)) {
      const record = this.handoffs.get(childId)
      const replacement = record?.newChildId
        ?? this.handoffsDone.get(childId)?.result?.childId
        ?? this.#findReplacementByFailedChild(childId)
        ?? null
      throw new Error(
        `子代理 ${childId} 正在等待换档决定（pending failover），不能继续向它追加消息。`
        + (replacement
          ? `换档替补 ${replacement} 已在处理同一任务，请改用 send_message 与替补对话。`
          : `请先调用 agent_failover({ childId: "${childId}" }) 完成换档，或用 agent_children 查看 failoverPending / replacementChildId。`),
      )
    }
    // v1.12.36【终审 Major 1】：兜底/回合内换档的 `await dispatch()` 窗口内，替补尚未
    // 登记进 activeChildren/activeTasks，`#liveHopFor` 也没有 hop（本表就是为此存在）。
    // 此时绝不能向失败档追加消息或定向续聊——那会冷恢复出第三条同任务线程。
    if (!hop && this.replacementsInFlight.has(childId)) {
      const intent = this.replacementsInFlight.get(childId)
      const replacement = intent?.replacementChildId ?? null
      throw new Error(
        `子代理 ${childId} 的失败正在被换档接管（替补 ${replacement ? replacement : '派发中'}），不能继续向它追加消息。`
        + (replacement
          ? `请改用 send_message 与替补 ${replacement} 对话，或用 agent_children 查看状态。`
          : '请稍后用 agent_children 查看 failoverPending / replacementChildId，再与替补对话。'),
      )
    }
    let deliveredTo = childId
    if (hop) {
      const hopAc = new AbortController()
      try {
        await this.ctx.subagents.sendMessage(hop.parentAgent, hop.childId, content, { signal: hopAc.signal })
        deliveredTo = hop.childId
        this.#log({
          kind: 'dispatch',
          agentId: hop.entry.agentId,
          agentName: this.registry.get(hop.entry.agentId)?.name ?? hop.entry.agentId,
          childId: hop.childId,
          taskLabel: summarizeTask(message),
          parentSessionId: hop.entry.parentSessionId ?? null,
          ok: true,
          reroutedFrom: childId,
          note: `v1.11.22 换档期间追加消息改投：${childId}（失败档）→ ${hop.childId}（当前档 ${hop.entry.provider ?? '继承父会话'}）`,
        })
      } catch (err) {
        // 改投失败绝不吞掉消息：回落到原目标（宿主会排进它的 Inbox / 冷恢复），
        // 回落也失败才上抛——「不静默丢弃」在这里兑现。
        this.#log({
          kind: 'dispatch',
          agentId: hop.entry.agentId,
          agentName: this.registry.get(hop.entry.agentId)?.name ?? hop.entry.agentId,
          childId: hop.childId,
          taskLabel: summarizeTask(message),
          parentSessionId: hop.entry.parentSessionId ?? null,
          ok: false,
          note: `v1.11.22 改投当前档失败，回落原目标 ${childId}: ${err?.message ?? err}`,
        })
      }
    }
    if (deliveredTo === childId) {
      const ac = new AbortController()
      await this.ctx.subagents.sendMessage(parentAgent, childId, content, { signal: ac.signal })
    }
    // v1.12.35（终审 Minor 10 / 第三轮 Minor 2）：投递【成功后】才让上一代换档备忘失效
    // （定向续聊 = 该线程的新一代任务）。放在 sendMessage 之前会在投递失败时丢备忘。
    this.handoffsDone.delete(childId)
    // v1.12.36（方案3）：定向续聊 = 该线程的新一代任务，上一代换档索引同样失效。
    this.#forgetFailoverKey(childId)
    // v1.12.20：relay 补登记（fail-open 修复）。投递已成功，此刻才补登记——
    // 与首建路径"投递后登记"同一时序（失败时宿主已拒绝，线程不可用，不该登记）。
    // 判据取插件账本里一切可得的 ACP 语义；三者都判不出 ⇒ false（不登记）。
    const relayAcp =
      this.childPool.get(childId)?.acpMode ??
      this.activeChildren.get(childId)?.acpMode ??
      this.completedFresh.get(childId)?.acpMode ??
      false
    if (relayAcp) {
      markRelayChild(deliveredTo)
      // 换档改投场景：deliveredTo 才是真正收到消息、真正会执行工具的 child，
      // 原目标若也是 relay 语义（链上失败档）必须同样保持登记，否则它会在
      // product_submit 的阻塞期间重新获得本地工具。
      if (deliveredTo !== childId) markRelayChild(childId)
    }
    // v1.5.4：续聊成功后更新插件侧状态
    // 池内线程：取消释放定时器（与 dispatch childId 分支一致）
    for (const e of this.childPool.values()) {
      if (e.childId === childId) {
        if (e.releaseTimer) { clearTimeout(e.releaseTimer); e.releaseTimer = null }
        break
      }
    }
    // completedFresh 历史记录中的线程：移除（互斥）+ 写 activeChildren
    const hist = this.completedFresh.get(childId)
    if (hist) {
      this.completedFresh.delete(childId)
      if (!this.activeChildren.has(childId)) {
        this.activeChildren.set(childId, {
          agentId: hist.agentId,
          childId,
          taskLabel: summarizeTask(message),
          startedAt: Date.now(),
          parentSessionId: hist.parentSessionId,
          // v1.12.20：从历史条目继承 ACP 语义（onChildEnd 已把它写进 completedFresh），
          // 使"池外/历史线程冷恢复续聊"也能被后续补登记与 listChildren 判定。
          provider: hist.provider ?? null,
          acpMode: hist.acpMode ?? false,
          viaSquad: null,
          squadRunId: null,
          // v1.12.35（终审 Minor 7）：冷恢复的 active entry 必须带任务快照与幂等键，
          // 否则后续失败时 #canFailover 无 task 可重放、close 无法作废 key。
          task: message,
          idempotencyKey: hist.idempotencyKey ?? null,
        })
        if (!this.byAgent.has(hist.agentId)) this.byAgent.set(hist.agentId, childId)
      }
    }
    return { childId }
  }

  /**
   * v0.9.36：等待子 agent 结束并取回结果文本。
   * 挂起 Promise 存 waiters（childId → { resolve, timer }），由 onChildEnd 兑现；
   * 超时（默认 1 小时）兜底返回占位文本，不让调用方无限挂起。
   * @param {string} childId
   * @param {number} timeoutMs
   * @returns {Promise<string|null>} 结果文本；超时返回「（等待结果超时）」；child 未产出消息返回 null
   */
  #waitFor(childId, timeoutMs) {
    if (!childId) return Promise.resolve(null)
    // 已在等待（同一 child 并发 dispatch）→ 复用同一 Promise，避免悬挂
    const existing = this.waiters.get(childId)
    if (existing) return existing.promise
    const waiter = {}
    waiter.promise = new Promise((resolve) => {
      waiter.resolve = resolve
      waiter.timer = setTimeout(() => {
        this.waiters.delete(childId)
        resolve('（等待结果超时）')
      }, timeoutMs)
    })
    this.waiters.set(childId, waiter)
    return waiter.promise
  }

  /**
   * P2（v1.7.1）：product-subagents 事件总线通知——product_submit 工具抛错
   * （EMPTY_RESPONSE / SUBMIT_TIMEOUT / 限流耗尽等产品侧故障）。relay child 是
   * LLM agent：工具报错后它会把错误"转达"并以 completed 正常结束回合，编排层
   * 无法从 stopReason 感知产品故障；必须靠本结构性标记，onChildEnd 时按失败处理
   * （记健康失败 + 触发自动换档）。
   *
   * v1.11.17：同一事件也承载【人为中断】（info.interrupted / code ∈
   * INTERRUPT_CODES）。中断不是产品故障，走独立分支记 `_submitInterrupted`，
   * 不写 `_submitFailed`——否则 onChildEnd 会以"产品故障"为由换档重跑已取消的任务。
   * @param {{childId: string, product?: string, code?: string|null, message?: string,
   *          interrupted?: boolean}} info
   */
  markChildSubmitFailed(info) {
    if (!info || !info.childId) return
    const entry = this.activeChildren.get(info.childId)
    // v1.11.22：条目尚未登记 → 缓冲，等 dispatch() 登记后回放（见 #flushSubmitFailures）
    if (!entry) {
      const buffered = this.pendingSubmitFailures.get(info.childId)
      if (buffered) buffered.push(info)
      else this.pendingSubmitFailures.set(info.childId, [info])
      return
    }
    const code = info.code ?? null
    // v1.11.17：中断与产品故障分流。上游 product-submit.js 在抛错处已给
    // interrupted 布尔（由 code ∈ {SUBMIT_ABORTED, WATCHDOG_CLOSED} 派生），
    // 这里两个信号都认，兼容只带 code 的上游版本。
    // 中断【不得】写成 _submitFailed：否则 onChildEnd 的 productFailed 会旁路
    // 「aborted 是用户/主代理主动取消，尊重意图不重跑」，让 #retryOnChildFailure
    // 用原始任务文本在下一档复活同一任务。
    if (info.interrupted === true || (code && INTERRUPT_CODES.has(code))) {
      entry._submitInterrupted = {
        product: info.product ?? null,
        code,
        message: info.message ?? '',
        at: Date.now(),
      }
      // 后到的人为中断覆盖此前的产品故障——取消是人的决定，不得再换档重跑。
      entry._submitFailed = null
      if (info.remoteSessionId) entry.remoteSessionId = info.remoteSessionId
      return
    }
    entry._submitFailed = {
      product: info.product ?? null,
      code,
      message: info.message ?? '',
      // v1.11.22：分级随事件下发（product-subagents ≥0.7.3 是权威来源）；缺失时本地兜底。
      // fatal 类在 onChildEnd 里不再换档（认证/参数/语法类错误重试无改善）。
      grade: info.grade ?? gradeSubmitFailure(code, info.message, this.failoverGrades),
      at: Date.now(),
    }
    if (info.remoteSessionId) entry.remoteSessionId = info.remoteSessionId
  }

  /**
   * v1.11.22：解析【换档期间】某个目标 child 的活跃改投目标。
   *
   * 返回 null 表示「不需要改投」：目标不在任何换档链上、或它本身就是链上当前活跃档、
   * 或该档的父 Agent 已不在线（此时改投会撞宿主的 UNAUTHORIZED）。
   *
   * @param {string} targetChildId 追加消息原本要投的 child
   * @returns {{childId:string, parentAgent:object, entry:object}|null}
   */
  #liveHopFor(targetChildId) {
    const rootId = this.chainRootOf.get(targetChildId)
    if (!rootId) return null
    const liveChildId = this.chainLiveChild.get(rootId)
    if (!liveChildId || liveChildId === targetChildId) return null
    const entry = this.activeChildren.get(liveChildId)
    if (!entry || entry.chainRootId !== rootId) return null
    const parentAgent = this.ctx.get?.('agents')?.get?.(entry.parentSessionId)
    if (!parentAgent) return null
    return { childId: liveChildId, parentAgent, entry }
  }

  /**
   * v1.11.22：回放某 childId 上缓冲的 submit-failed 事件（条目登记后调用）。
   * 幂等：回放走 markChildSubmitFailed 本体，缓冲随即删除，不会重复计故障。
   * @param {string} childId
   */
  #flushSubmitFailures(childId) {
    const buffered = this.pendingSubmitFailures.get(childId)
    if (!buffered) return
    this.pendingSubmitFailures.delete(childId)
    for (const info of buffered) this.markChildSubmitFailed(info)
  }

  /**
   * P2（v1.7.1）：清除失败标记——relay child 一次失败后若在同一回合内再次调用
   * product_submit 成功（模型自愈重试），不应再按失败处理。
   * v1.11.17：中断标记一并清除——本回合已出现成功提交，说明此前的中断不成立
   * （陈旧标记会把一次正常 completed 误判成失败）。
   */
  markChildSubmitOk(info) {
    if (!info || !info.childId) return
    const entry = this.activeChildren.get(info.childId)
    if (!entry) return
    if (info.remoteSessionId) entry.remoteSessionId = info.remoteSessionId
    entry._submitFailed = null
    entry._submitInterrupted = null
  }

  /**
   * v1.11.12：product-subagents 的 `config-option-error` 落地——route 里写的
   * model/effort 被产品拒绝时，把「请求值 → 实际生效值」记一行观测日志。
   *
   * 纯只读观测：不改档、不重试、不标记失败（产品已按自己的默认值继续跑，任务本身
   * 是好的）。行 kind='config'，历史页聚合时被过滤（它不是一次委派），仅供排障 grep。
   * 只记标量：childId / provider / kind / requested / effective / error（截断），
   * 不落 configOptions 全量快照，也不碰任务正文。
   *
   * @param {{childId?:string|null, product?:string|null, kind?:string, requested?:any,
   *          error?:any, configOptions?:Array}} info
   */
  logConfigOptionError(info) {
    if (!info || typeof info !== 'object') return
    const kind = info.kind === 'model' || info.kind === 'effort' ? info.kind : null
    if (!kind) return // 未知 kind：不猜语义，直接丢弃（宁缺勿错）
    const childId = typeof info.childId === 'string' && info.childId ? info.childId : null
    const entry = childId ? this.activeChildren.get(childId) : null
    const scalar = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, 300) : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null)
    const requested = scalar(info.requested)
    const effective = effectiveConfigValue(info.configOptions, kind)
    this.#log({
      kind: 'config',
      phase: 'option-error',
      childId,
      agentId: entry?.agentId ?? null,
      provider: entry?.provider ?? (typeof info.product === 'string' ? info.product : null),
      parentSessionId: entry?.parentSessionId ?? null,
      viaSquad: entry?.viaSquad ?? null,
      squadRunId: entry?.squadRunId ?? null,
      configKind: kind,
      requested,
      effective,
      unchanged: !!(requested && effective && requested === effective),
      error: scalar(info.error),
      ok: true,
    })
  }

  /**
   * v1.11.14(A)：取某 child 的挂起权限请求数组（就地维护，保证返回引用可修改）。
   * @returns {Array<{permId: string, product: string|null, description: string, at: number}>}
   */
  #permissionSlot(entry) {
    if (!Array.isArray(entry.permissionPending)) entry.permissionPending = []
    return entry.permissionPending
  }

  /**
   * v1.11.14(A)：老 payload 无 permId 时的降级键——仍然每请求一条，绝不折叠。
   * 决议侧（`#hitPermId`）在 **permId 缺省**时按 FIFO 摘最早一条，与本处自增登记
   * 顺序天然对齐；permId 给了却没命中则忽略该决策（不顶替别的请求）。
   */
  #permIdOf(info) {
    if (typeof info.permId === 'string' && info.permId.trim()) return info.permId.trim()
    this._permSeq = (this._permSeq || 0) + 1
    return `legacy-${this._permSeq}`
  }

  /**
   * v1.8.0（方案 A：主窗口感知待授权）：product-subagents 在 ACP 权限审批
   * 挂起/决议时发跨插件事件。编排层在 activeChildren entry 上标记
   * permissionPending——REST /agent-api/active 透出后，主窗口 FAB/面板可显示
   * 「⏳ 待授权」徽标（审批弹窗按宿主 scope 设计落在子代理会话 UI，用户需切
   * 过去点允许；本标记让主代理环境先知道"有子代理在等授权"）。
   * v1.11.14(A)：改为**每请求一条**（数组 + permId），并发授权不再互相覆盖。
   * v1.12.6（U1/U2 契约）：产品侧 0.7.9 起在 pending 事件里带
   * `toolName` / `toolNameSource` / `suggestedDirs` / `inferredDirs`，本层必须原样记账——
   * 授权卡要说实话（真实记忆键）与弹框要预填目录，数据只能来自这些字段。
   * `inferredDirs`（U4）是正文/命令**文本**里推测出的目录，产品侧已排除 suggestedDirs
   * 里的项；它只进弹框第二组、默认不勾选，本层不并表、不参与判定。
   * v1.12.26：产品侧 0.7.28 起 pending 事件还带 `commandText` / `shapeRule` /
   * `unextracted` 与**全量** `askReason`（不再只有 danger），本层必须原样记账 ——
   * 出参侧（`serializePermissionPending`）早就有这三个字段的白名单，记账侧漏了
   * 就等于面板永远拿不到（v1.12.25 现场：只读区整块不渲染）。
   * @param {{childId: string, permId?: string, product?: string, description?: string,
   *          paths?: string[], category?: string|null, toolName?: string|null,
   *          toolNameSource?: string|null, suggestedDirs?: string[], inferredDirs?: string[],
   *          askReason?: string|null, commandText?: string|null, shapeRule?: string|null,
   *          unextracted?: object[], at?: number}} info
   */
  markPermissionPending(info) {
    if (!info || !info.childId) return
    const permId = this.#permIdOf(info)
    const record = {
      childId: info.childId,
      permId,
      product: info.product ?? null,
      description: info.description ?? '未知操作',
      paths: Array.isArray(info.paths) ? info.paths : [],
      category: typeof info.category === 'string' && info.category ? info.category : null,
      toolName: typeof info.toolName === 'string' && info.toolName ? info.toolName : null,
      toolNameSource: typeof info.toolNameSource === 'string' && info.toolNameSource ? info.toolNameSource : null,
      suggestedDirs: strList(info.suggestedDirs),
      inferredDirs: strList(info.inferredDirs),
      // v1.12.15：高危归因四件套，逐字存原样（判定无关，只给渲染半用）
      // v1.12.26（bug 修复）：`askReason` 过去硬写 `=== 'danger' ? 'danger' : null` ——
      // v1.12.25 只放开了出参侧（`askReasonOf`），**记账侧漏改** ⇒ 琥珀通道的
      // `paths-partial` / `no-workspace-cover` / `shape:<id>` / `tier-miss` 等在这里
      // 全被洗成 null，面板的「拦截原因」无条件为空。两处白名单从此同源（同一个函数）。
      askReason: askReasonOf(info.askReason),
      dangerRule: dangerText(info.dangerRule),
      dangerSegment: dangerText(info.dangerSegment),
      dangerCommand: dangerText(info.dangerCommand),
      dangerCommandOmitted: Number.isFinite(info.dangerCommandOmitted) && info.dangerCommandOmitted > 0 ? info.dangerCommandOmitted : 0,
      // v1.12.26（同一 bug 的另一半）：面板只读区（命令原文 + 形状规则 + 未解析候选）
      // 的三个字段过去**根本没记账** ⇒ 出参侧 `r.commandText` 恒为 undefined ⇒
      // 客户端拿到的永远是空串，`openGrantDialog` 因「无原因且无正文」整块不渲染。
      // 三者都只做展示，不参与任何判定（与宿主通道的暂存上下文同口径）。
      commandText: dangerText(
        typeof info.commandText === 'string' ? info.commandText.slice(0, MAX_PENDING_COMMAND_TEXT_CHARS) : null,
      ),
      shapeRule: dangerText(info.shapeRule),
      // 形态校验/上限交给出参侧的 unextractedList（与宿主通道共用同一份清洗）
      unextracted: Array.isArray(info.unextracted) ? info.unextracted : [],
      cwd: info.cwd ?? null,
      parentSessionId: info.parentSessionId ?? null,
      remoteSessionId: info.remoteSessionId ?? null,
      at: info.at ?? Date.now(),
    }
    const entry = this.activeChildren.get(info.childId)
    if (!entry) {
      // v1.9.3：外部子代理（product_delegate 等宿主 product 子代理）——审批挂起
      // 仍须进授权球：登记 externalPending（不 inject 主代理消息，宿主 approval
      // 通道已有提示），由 /agent-api/active 合成条目透出。
      const list = this.externalPending.get(info.childId)
      const next = Array.isArray(list) ? list : []
      // 同 permId 重发（产品侧重试同一 toolCall）→ 就地更新，不堆重复行
      const dupAt = next.findIndex((r) => r.permId === permId)
      if (dupAt >= 0) next[dupAt] = { ...next[dupAt], ...record }
      else next.push(record)
      this.externalPending.set(info.childId, next)
      return
    }
    if (info.remoteSessionId) entry.remoteSessionId = info.remoteSessionId
    const slot = this.#permissionSlot(entry)
    const dupAt = slot.findIndex((r) => r.permId === permId)
    if (dupAt >= 0) slot[dupAt] = { ...slot[dupAt], ...record }
    else slot.push(record)
    const agent = this.registry.get(entry.agentId)
    this.#notifyParent(entry, `⏳ 子代理「${agent?.name ?? entry.agentId}」正在请求 ACP 权限：${record.product ? `[${record.product}] ` : ''}${record.description}。审批弹窗在该子代理的会话界面（运行中列表可见），请提醒用户前往点击允许/拒绝；未决前任务保持暂停。`)
  }

  /**
   * v1.11.14(M3)：决议命中判定——与插件侧 `pendingRegistry.take`（product-subagents
   * lib/permission-state.js）**同一套语义**，两处不得有第二种规则：
   *   · permId 给了却没命中 → null（忽略这条决策，绝不顶替别的请求）；
   *   · permId 缺省（老插件不发）→ 摘最早一条（FIFO，与登记顺序天然对齐）。
   */
  #hitPermId(rows, permId) {
    const wanted = typeof permId === 'string' && permId.trim() ? permId.trim() : ''
    if (!wanted) return rows[0] ? rows[0].permId ?? null : null
    return rows.some((r) => r && r.permId === wanted) ? wanted : null
  }

  /** 摘除 activeChildren entry 上对应的一条，返回被摘掉的记录（无则 null） */
  #dropEntryPending(entry, permId) {
    const slot = this.#permissionSlot(entry)
    if (slot.length === 0) {
      entry.permissionPending = null // #permissionSlot 可能刚把 null 规范化成 []，还原
      return null
    }
    const hitId = this.#hitPermId(slot, permId)
    if (hitId === null) return null
    const was = slot.find((r) => r.permId === hitId) || null
    const rest = slot.filter((r) => r.permId !== hitId)
    entry.permissionPending = rest.length === 0 ? null : rest // 全部决议才清标记
    return was
  }

  /** 摘除 externalPending（非本插件派遣的子代理）上对应的一条 */
  #dropExternalPending(childId, permId) {
    const stored = this.externalPending.get(childId)
    if (!stored) return null
    const rows = Array.isArray(stored) ? stored : [stored] // 兼容旧结构（单对象）
    if (rows.length === 0) {
      this.externalPending.delete(childId)
      return null
    }
    const hitId = this.#hitPermId(rows, permId)
    if (hitId === null) return null
    const was = rows.find((r) => r.permId === hitId) || null
    const rest = rows.filter((r) => r.permId !== hitId)
    if (rest.length === 0) this.externalPending.delete(childId)
    else this.externalPending.set(childId, rest)
    return was
  }

  /** 清除待授权标记（审批已决议，无论允许/拒绝） */
  markPermissionResolved(info) {
    if (!info || !info.childId) return
    const entry = this.activeChildren.get(info.childId)
    // v1.11.14(M4)：两张表**都**要清。登记挂起时是按"当时有没有 entry"分流的
    //（无 entry → externalPending），而 onChildEnd 会先删 entry 再等决议落定；
    // 于是晚到的 resolved 会走错分支，把另一张表里的记录永久留下——授权球上一
    // 行永不消失（该 childId 已不在 active 列表，前端也无从再清它）。
    const external = this.#dropExternalPending(info.childId, info.permId)
    const local = entry ? this.#dropEntryPending(entry, info.permId) : null
    const was = local || external
    if (!was) {
      if (info.permId && (entry || this.externalPending.has(info.childId))) {
        console.warn(`[dsh-agent-dispatch] permission-resolved permId=${info.permId} 未命中该 child 的挂起请求，忽略（child=${String(info.childId).slice(0, 8)}）`)
      }
      return
    }
    if (entry) {
      const agent = this.registry.get(entry.agentId)
      // v1.9.0：成功结局含 granted-session（本会话总是允许）/ granted-always（项目落盘）/
      // granted-once-fallback（落盘失败但本次放行）/ allowed-once（弹窗允许一次）。
      // v1.12.7：**取值集合是白名单**——product-subagents 0.7.10 起还会发
      // `grantTier:'none'`（用户声明的路径一条都没通过校验 ⇒ 路径档与工具档**都不写**，
      // 只放行本次）。`outcome` 本身仍是上面四个之一（它由用户点了哪个按钮决定），
      // 所以白名单不用扩；但**用户必须看得到「没记住」**，否则就是「点了允许却不知道
      // 为什么下次还问」。这里把 grantReason / grantDropped 一并如实转述。
      const outcome = info && info.outcome ? String(info.outcome) : 'unknown'
      const ok = outcome === 'allowed-once' || outcome === 'granted-session' || outcome === 'granted-always' || outcome === 'granted-once-fallback'
      // v1.12.7：老对端（0.7.9 及以前）不带这三个键 ⇒ 这条恒空、行为逐字不变（兼容）。
      const dropped = Array.isArray(info && info.grantDropped) ? info.grantDropped : []
      // v1.12.7 终审 Minor 7：`value` 是**用户输入原文**（`lib/host-approval.js` 对字符串条目
      // 直接保留原文作 label）⇒ 条数有限（8/20）但单条长度无上限，粘贴一个超长串就能让
      // dispatches.jsonl 单行膨胀。这里对 value/reason 各截 120 字符，并保留可辨识的截断标记。
      const DROP_CLIP = 120
      let droppedClipped = false
      const clipDrop = (s) => {
        const t = String(s)
        if (t.length <= DROP_CLIP) return t
        droppedClipped = true
        return t.slice(0, DROP_CLIP) + '…[截断]'
      }
      const droppedTxt = dropped.length > 0
        ? '（' + dropped.slice(0, 8).map((d) => {
          const v = d && d.value != null ? clipDrop(d.value) : '?'
          const r = d && d.reason != null ? clipDrop(d.reason) : '未通过校验'
          return `${r}: ${v}`
        }).join('；') + (dropped.length > 8 ? `；…共 ${dropped.length} 条` : '') + '）'
        : ''
      const noMemory = ok && info && String(info.grantTier || '') === 'none'
        ? '，**没有记住**：' + (info.grantReason ? String(info.grantReason) : '声明的路径均未通过校验 ⇒ 路径档与工具档一律未写')
          + droppedTxt + '（下次同类请求仍会询问；本条**没有**进入工具名档）'
        : ''
      const label = outcome === 'granted-session' ? '已获批准（本会话总是允许）' : outcome === 'granted-always' ? '已获批准（总是允许，已落盘项目白名单）' : outcome === 'granted-once-fallback' ? '已放行本次（落盘失败未记忆）' : outcome === 'allowed-once' ? '已获批准' : `已结束(${outcome})`
      // v1.12.7：`grantTier:'none'` 也必须**留痕**——用户下次又看到同一个弹框时，
      // 这一行是唯一能回答「上次点了允许为什么还问」的现场证据（不得静默）。
      if (noMemory) {
        this.#log({
          kind: 'perm-resolved', agentId: entry.agentId, childId: entry.childId, outcome,
          grantTier: 'none', grantReason: clipDrop((info && info.grantReason) || ''),
          // v1.12.7 终审 Minor 7：落盘行同样逐条截断（条数限 20 + 每条 120 字符）
          grantDropped: dropped.slice(0, 20).map((d) => ({
            reason: d && d.reason != null ? clipDrop(d.reason) : '未通过校验',
            value: d && d.value != null ? clipDrop(d.value) : '?',
          })),
          droppedCount: dropped.length,
          ...(droppedClipped ? { droppedClipped: true, droppedClipLimit: DROP_CLIP } : {}),
        })
      }
      // v1.11.5：人为拒绝（rejected/deny）→ 标记本轮任务被用户否决——后续即使产品侧
      // 出现空正文/错误结束，也【不得自动换档重试】（换档等于绕过人的拒绝再问一次）。
      if (outcome === 'rejected' || outcome === 'deny') {
        entry._userRejectedAt = Date.now()
        // v1.11.6：拒绝后自动续聊引导——告知子代理该权限被拒、勿重试该路径，
        // 请改按其他方式继续推进任务（确无替代则如实上报终止）。
        // 优先解析父级 agent（agents 服务按 session id 索引，与产品侧用法一致）。
        try {
          const parentAgent = this.ctx.get?.('agents')?.get?.(entry.parentSessionId) ?? null
          if (parentAgent) {
            // v1.11.9：强指令——下一条 product_submit 的 task 只允许是纯指引原文本身，
            // 禁止附加标题/解释/重述/格式包装（产品会话保留完整上下文，续聊只需增量）。
            const pureGuide =
              `⛔ 用户拒绝了一项 ACP 权限请求：${was.description}。` +
              `该拒绝仅本次任务轮内有效——新一轮任务/重新派发后可重新请求该权限。` +
              `本任务轮内请勿重试该路径/操作（会被自动拦截）。` +
              `若任务本身已定义替代/降级方案，优先按任务定义推进；` +
              `否则可自行调整方案继续；仅当确无任何替代方案时，结束任务并如实上报"因权限被拒绝无法完成"。`
            const guide =
              `【强指令】下一条 product_submit 的 task 只允许是以下内容本身，` +
              `禁止附加任何标题、解释、重述或格式包装（产品会话保留完整上下文，这是续聊增量）：\n` +
              pureGuide
            this.followup(parentAgent, entry.childId, guide).catch((err) => {
              console.warn(`[dsh-agent-dispatch] 拒绝后引导续聊失败: ${err?.message ?? err}`)
            })
          }
        } catch (guideErr) {
          console.warn(`[dsh-agent-dispatch] 拒绝后引导续聊异常: ${guideErr?.message ?? guideErr}`)
        }
      }
      this.#notifyParent(
        entry,
        `${ok ? '✅' : '⛔'} 子代理「${agent?.name ?? entry.agentId}」的 ACP 权限请求${label}：${was.description}` +
        noMemory +
        (ok ? '，任务继续执行。'
          : outcome === 'rejected' || outcome === 'deny'
            ? '，任务已被拒绝（本轮不会自动换档重试；如需重试请重新派发）。'
            : '，任务将按产品失败处理（自动换档或上报）。'),
      )
    }
  }

  /**
   * v1.11.1：订阅 product-subagents 的 'permission-unknown-session' 事件——
   * ACP 权限请求找不到 binding（binding/sessionId 失配，如产品守护进程重启窗口）
   * 时，产品侧已做富诊断 console.error + 事件广播；本层补：
   *   1) 本层富日志（带 deny 风暴 escalated 标记）；
   *   2) 尽力归属：匹配活跃子代理中 provider === product 的条目，向其父级会话
   *      注入可见提示（60s 去重；escalated 时每次风暴都提示）。
   * 未知会话无 childId 可路由 UI，故只能按 product 尽力归属；匹配不到仅落日志。
   */
  markUnknownPermission(info) {
    if (!info || typeof info !== 'object') return
    const { product, sessionId, description, paths, escalated, denyCount } = info
    const sessTail = typeof sessionId === 'string' ? sessionId.slice(-8) : String(sessionId ?? '?')
    const desc = description || '未知操作'
    const pathTxt = Array.isArray(paths) && paths.length ? paths.slice(0, 3).join(', ') : ''
    console.error(
      `[dsh-agent-dispatch] ACP 未知会话权限异常 product=${product} session=…${sessTail}` +
      (escalated ? `（deny 风暴 ${denyCount ?? '?'} 次）` : '') +
      ` ${desc}${pathTxt ? ' | ' + pathTxt : ''}`,
    )
    const now = Date.now()
    const dedup = this._unknownNotifyAt ?? (this._unknownNotifyAt = new Map())
    const targets = new Map() // parentSessionId → entry（同父只取一条）
    for (const [, entry] of this.activeChildren.entries()) {
      if (entry && entry.provider === product && entry.parentSessionId && !targets.has(entry.parentSessionId)) {
        targets.set(entry.parentSessionId, entry)
      }
    }
    // 自动关闭（v1.11.2）：deny 风暴（escalated）且该 product 的活跃候选**唯一**时，
    // 失配会话几乎可以确定属于该子代理——直接关闭它（emit child-closed →
    // product-subagents 立即 dispose 远程、删 binding、不再复活），并先通知父级。
    if (escalated && targets.size === 1) {
      const [pid, entry] = [...targets.entries()][0]
      const childId = entry.childId
      const agent = this.registry.get(entry.agentId)
      this.#notifyParent(
        entry,
        `⚠️ ACP 权限异常（deny 风暴 ${denyCount ?? '?'} 次）：${product} 会话 …${sessTail} 的权限请求找不到绑定` +
        `——已自动关闭子代理「${agent?.name ?? entry.agentId}」（${String(childId).slice(0, 8)}…）。如需重试请重新派发。`,
      )
      try { this.#unregisterActiveTask(childId, entry.agentId, entry.task) } catch { /* ignore */ }
      entry.closedByParent = true
      // v1.12.35（终审 Minor 5）：与 closeChild 清理面一致——池条目/释放定时器/
      // pendingSubmitFailures/驻留回收，不留下可被复用或再次换档的残留。
      for (const [poolKey, pooled] of [...this.childPool.entries()]) {
        if (pooled.childId !== childId) continue
        if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
        this.childPool.delete(poolKey)
      }
      this.activeChildren.delete(childId)
      // v1.12.35（终审 Minor 3）：自动关闭与 agent_close 的清理面保持一致——
      // 作废任务 key、取消 pending 换档、清备忘/缓冲/拓扑，否则关闭后仍有自动换档复活路径。
      try {
        this.#markKeySuperseded({ childId, agentId: entry.agentId, task: entry.task, idempotencyKey: entry.idempotencyKey, parentSessionId: pid })
      } catch { /* ignore */ }
      try {
        const pending = this.handoffs.get(childId)
        if (pending && !pending.redeemed) {
          this.#settleHandoff(childId, {
            handedOff: false,
            exhausted: true,
            cancelled: true,
            nextProvider: null,
            message: `子代理 ${childId} 因 ACP 权限异常被自动关闭，换档请求作废`,
          }, pending)
        }
      } catch { /* ignore */ }
      this.handoffsDone.delete(childId)
      for (const [memoKey, memo] of [...this.handoffsDone]) {
        if (memo?.result?.childId === childId) this.handoffsDone.delete(memoKey)
      }
      // v1.12.36（方案3）：自动关闭同样清掉换档索引（含指向本 child 的替补）。
      this.#forgetFailoverKey(childId)
      this.pendingSubmitFailures.delete(childId)
      this.completedFresh.delete(childId)
      relayChildren.delete(childId)
      this.chainRootOf.delete(childId)
      this.#dropChainTopology(entry.chainRootId || childId, childId)
      if (this.byAgent.get(entry.agentId) === childId) {
        let sibling = null
        for (const e of this.activeChildren.values()) {
          if (e.agentId === entry.agentId && e.childId !== childId) { sibling = e.childId; break }
        }
        if (sibling) this.byAgent.set(entry.agentId, sibling)
        else this.byAgent.delete(entry.agentId)
      }
      try { this.ctx.emit('product-subagents/child-closed', { childId, immediate: true }) } catch { /* ignore */ }
      this.#drainChild(pid, childId).catch(() => {})
      this.#log({
        kind: 'close',
        agentId: entry.agentId,
        childId,
        parentSessionId: pid,
        closing: 'running',
        auto: 'unknown-session',
        reason: 'deny-storm',
        ok: true,
      })
      console.warn(`[dsh-agent-dispatch] 已自动关闭未知会话失配的子代理 ${String(childId).slice(0, 8)}…（${product} deny 风暴 ${denyCount ?? '?'} 次）`)
      return
    }
    // 未升级（首次/偶发，可能只是重连瞬态）：仅提示不关闭；升级但多候选无法判定归属：
    // 也只提示不关闭（60s 去重防刷屏）。
    const candidateTxt = [...targets.values()]
      .map((e) => `${e.agentId ?? '?'}(${String(e.childId).slice(0, 8)}…${e.remoteSessionId ? ' 远程…' + String(e.remoteSessionId).slice(-8) : ''})`)
      .join('、')
    for (const [parentSessionId, entry] of targets.entries()) {
      const key = `${product}|${sessTail}|${parentSessionId}`
      const lastAt = dedup.get(key) ?? 0
      if (now - lastAt < 60000) continue
      dedup.set(key, now)
      this.#notifyParent(
        entry,
        `⚠️ ACP 权限异常：${product} 会话 …${sessTail} 的权限请求找不到绑定` +
        (escalated ? `（deny 风暴 ${denyCount ?? '?'} 次，同 product 有多个活跃子代理无法判定归属，未自动关闭）` : '（疑似 binding 失配或重连瞬态，暂不自动关闭）') +
        `：${desc}${pathTxt ? ' | ' + pathTxt : ''}。` +
        (escalated ? `同 product 活跃子代理：${candidateTxt}——请对照远程会话尾号关闭失配的那个（会话 …${sessTail} 不在其 binding 中）后重新派发。` : `若对应子代理持续卡住（无授权球/无响应），请手动关闭后重新派发。`),
      )
    }
  }

  /**
   * v1.8.0：向父级（主代理）会话注入一条不唤醒的用户消息——主代理对话内
   * 提示。宿主 Agent.inject 无 wakeup 参数（区别于 send/steer）：只入会话，
   * 不触发回合；主代理空闲时不会被打断烧模型，下次自然唤醒（用户发言/子代理
   * 结算通知）时可见。消息结构仿 user-approval 的 createUserMessage（role=user
   * + content + source）。
   *
   * v1.11.13：宿主 session log 升到 **format v4** 后，`source.kind === 'plugin'`
   * 这种 V3 插件包装被 v4 硬拒（`@deepseek-ai/dsh-session-format-v3-to-v4` 的
   * `assertV4SourceRowAdmission` → "format v4 message requires a producer-owned
   * source kind"）。**inject 是同步 void、当场不报错**：坏 source 要等到下一轮把
   * inbox 消息 splice 进会话、按行落盘校验时才炸，于是表现为「ACP 子代理请求授权
   * 之后，主代理继续聊天本轮必失败」——通知是装饰性的，却打死了整轮。v4 给第三方
   * 生产者的标识是 `plugin:<包名>`（与 v3→v4 迁移改写
   * `{kind:'plugin',plugin:'<包名>'}` 的结果逐字一致），故改为下面这一行。宿主
   * 同形态的先例见 `dsh-subagent` 的 createSettlementMessage（`kind:'subagent-settled'`）。
   *
   * v1.11.24：`delivery:'wake'` —— inject 是 **non-waking**（宿主
   * `@deepseek-ai/dsh-agent` 的 Agent.inject 文档：「不唤醒驱动；空闲的驱动把注入
   * 挂到下一次 follow-up 或 steering 唤醒时」），主代理空闲时根本读不到这条消息。
   * 换档信号必须叫醒主代理，否则「主代理显式换档」在主代理空闲时就是死路。规则照抄
   * 宿主自己的结算通知（`continuation-activation.js` 的 `sendWaking`：
   * `parent.status === 'idle' ? 'queue' : 'steer'`，queue→followup / steer→steer）：
   *   - 主代理 idle    → followup（起一个新回合，消息作为本回合的输入）
   *   - 主代理 running → steer（最近一个 step 边界插入，不打断当前工具）
   * @param {object} entry
   * @param {string} text
   * @param {{delivery?: 'inject'|'wake', maxChars?: number}} [opts]
   */
  #notifyParent(entry, text, { delivery = 'inject', maxChars = 500 } = {}) {
    try {
      if (!entry || !entry.parentSessionId) return
      const agents = this.ctx.get?.('agents')
      const parent = agents?.get?.(entry.parentSessionId)
      if (!parent) return
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: String(text).slice(0, maxChars) }],
        source: { kind: 'plugin:dsh-agent-dispatch' },
      }
      if (delivery === 'wake') {
        if (parent.status === 'idle' && typeof parent.followup === 'function') {
          parent.followup(message)
          return
        }
        if (typeof parent.steer === 'function') {
          parent.steer(message)
          return
        }
      }
      if (typeof parent.inject !== 'function') return
      parent.inject(message)
    } catch (err) {
      console.warn(`[dsh-agent-dispatch] 父级通知失败（不影响审批）: ${err?.message ?? err}`)
    }
  }

  /**
   * v0.7.1：子 agent 生命周期终结回调（由 index.js 订阅宿主 'subagent/end' 事件调用）。
   * 修复根因：activeChildren 此前只在派遣时 set，正常完成的 child 永远留在映射，
   * 导致活动面板永远"运行中"、FAB 完成检测（集合差）永远不触发。
   * v0.9.36：顺带兑现 waiters——dispatch(waitResult:true) 挂起的 Promise 在这里拿到
   * lastAssistantMessage（子代理最后一条非空 assistant 消息）与 stopReason。
   * v1.5.0：child 完成一轮后若仍在复用池 → 排空闲释放定时器（idleReleaseMs 后
   * drainChildren 释放驻留 Activation，child 降为 ready 仍可冷恢复复用）。
   * @param {string} childId      终结的 child session id
   * @param {string} stopReason   completed / aborted / error（宿主 dsh-subagent 契约）
   * @param {string|null} lastAssistantMessage 子代理最后输出文本（subagent/end 事件字段）
   */
  onChildEnd(childId, stopReason, lastAssistantMessage) {
    if (!childId) return
    // v1.11.24：安全网——若本档带着一条未决的 rendezvous 就结算了（failoverInTurn 被关、
    // 或 rendezvous 的持有方已消失），必须兑现它，否则旧档的 product_submit 会一直
    // 阻塞在工具调用里（宿主调度器等 in-flight 工具 → 既不结算也不释放）。
    // 注意：正常路径下旧档【不可能】在 rendezvous 未决时结算（它正阻塞在被阻塞的
    // product_submit 上，宿主 whenIdle() 不返回，见 handleSubmitFailoverNotify 注释）。
    this.#settleHandoff(childId, { handedOff: false, exhausted: true, cancelled: true, message: '失败档已结算，换档请求作废' })
    // v1.9.3：外部子代理终结 → 清其 ACP 挂起登记（未决议即结束，不得残留授权球）
    this.externalPending.delete(childId)
    // v0.9.40：childId 直查（旧版遍历 agentId key，同Agent并发覆盖时先派步骤找不到 → 卡死）
    const entry = this.activeChildren.get(childId)
    if (!entry) return // 不是本插件派遣的（或其他来源的 subagent），忽略
    this.activeChildren.delete(childId)
    // v1.11.24：拓扑索引按"链上活跃档是否就是本档"退役——根档被中止先于同级替补结算时
    // 必须保留改投入口（追加消息要能从死掉的根档改投给替补），见 #dropChainTopology。
    this.#dropChainTopology(entry.chainRootId || childId, childId)
    if (this.byAgent.get(entry.agentId) === childId) this.byAgent.delete(entry.agentId)
    // v1.11.0：同任务去重注销
    this.#unregisterActiveTask(childId, entry.agentId, entry.task)
    const agent = this.registry.get(entry.agentId)
    const norm = this.#normOutput(lastAssistantMessage)
    const reason = stopReason ?? 'completed'
    // P2（v1.7.1）：产品侧故障的结构性信号优先于回合 stopReason——relay child 是
    // LLM agent，product_submit 工具报错（空正文/超时/限流耗尽）后它会"转达错误"
    // 并以 completed 正常结束回合，宿主 stopReason 无从感知产品故障。markChildSubmitFailed
    // 已把 _submitFailed 标记在 entry 上：凡带此标记，即使回合 completed 也按失败处理。
    const productFailed = !!entry._submitFailed
    // v1.11.17：人为中断（取消/关闭）是第三种终态，既不是产品故障也不是成功——
    // 用独立标记参与 ok 判定，使 completed+中断 不被误记为 completed 成功；
    // 但它【不进入】下面 willFailover 的 (reason === 'error' || productFailed)
    // 条件，因此中断不再触发换档重跑，而真失败（EMPTY_RESPONSE/SUBMIT_TIMEOUT 等）
    // 仍照旧沿 fallback 链换档。
    const interrupted = !!entry._submitInterrupted
    const ok = reason === 'completed' && !productFailed && !interrupted
    // v1.12.34：成功完成 → 登记完成态。换档前 #canFailover 查它，
    // 任务已由某一档做完时不再派替补（旧实现会让多条链各跑一遍同一任务）。
    if (ok) {
      try { this.#rememberDone(entry.agentId, entry.task, entry.idempotencyKey, childId, entry.parentSessionId) } catch { /* 不影响结算 */ }
    }
    // P1/P2：健康记录——completed → 该 provider 记成功（清零冷却）；
    // error/aborted 或产品故障标记 → 记失败。ACP relay 模式（acpMode）子代理的
    // error/空响应只来自 product_submit 抛错（产品侧 429/超时/空响应），视为
    // hard failure 立即冷却；spawn LLM 模式的 error 可能是任务本身难，按配置
    // failThreshold 累计。
    // v1.11.18：中断/取消是第三种终态，两个计数都不参与——否则用户点一次"停止"就给
    // 该档记一笔失败（acpMode 下 hard 一次即开冷却），下一轮被迫莫名换档。
    // 真失败不受影响：interrupted 为 false 时 `else if` 与原 `else` 完全等价。
    const routedProvider = entry.provider && this.health.isRoutedProvider(entry.agentId, entry.provider)
      ? entry.provider
      : null
    if (routedProvider) {
      if (ok) this.health.recordSuccess(entry.agentId, routedProvider)
      else if (!interrupted) this.health.recordFailure(entry.agentId, routedProvider, { hard: !!entry.acpMode })
    }
    // 补记真实执行结果行（kind:'result'，与派遣行 kind:'dispatch' 区分）
    this.#log({
      kind: 'result',
      agentId: entry.agentId,
      agentName: agent?.name ?? entry.agentId,
      emoji: agent?.emoji ?? '',
      childId,
      taskLabel: entry.taskLabel ?? '',
      parentSessionId: entry.parentSessionId ?? null, // v0.8.4：历史页跳转主会话
      stopReason: reason,
      ok,
      provider: routedProvider, // P1：结果行也带 provider（失败冷却依据）
      productFailed: productFailed ? (entry._submitFailed.code ?? entry._submitFailed.message ?? true) : undefined, // v1.7.1
      interrupted: interrupted ? (entry._submitInterrupted.code ?? entry._submitInterrupted.message ?? true) : undefined, // v1.11.17：中断留痕（可 grep，不影响任何分支）
      output: norm ? norm.slice(0, 4000) : null, // v0.9.36：结果文本入日志（v0.9.38 归一化）
    })
    // v0.9.36：兑现等待者（若有）——completed 返回结果文本；非 completed 返回失败占位。
    // P2：失败时若将自动换档（#canFailover），等待者【不兑现】——它被迁移到换档后
    // 的新 child 上（见 #retryOnChildFailure），链全部走完仍失败才收到失败占位。
    // 这是"fallback 链走完前不让上层（主代理/squad）误判失败"的硬保证。
    const w = this.waiters.get(childId)
    // P2：自动换档条件——回合 error 或产品故障标记（真实故障信号）；
    // aborted 是用户/主代理主动取消，尊重意图不重跑。
    // v1.11.17：上一条承诺此前会被 productFailed 旁路——中断经 submit-failed 事件
    // 写成 _submitFailed，completed+中断 也算产品故障，于是换档复活被取消的任务。
    // v1.11.18：硬闸也显式排除中断。上一版只修了 productFailed 那一支，(reason === 'error')
    // 这一支仍会漏——宿主哪天把取消报成 stopReason='error'，换档就从这里复活。
    // 真失败照旧换档：EMPTY_RESPONSE / SUBMIT_TIMEOUT / 限流耗尽 等非中断失败，
    // _submitInterrupted 为空 → !interrupted 恒真，条件与改动前逐字等价。
    // v1.11.5：人为拒绝（_userRejectedAt）的任务即使以产品故障结束也【不自动换档】——
    // 拒绝是人的决定，换档重试等于绕过拒绝；只有真正的系统/产品错误才走 fallback 链。
    // v1.11.10：去掉 entry.acpMode 前置条件——非 ACP 档（宿主 spawn / LLM 路由）失败同样
    // 应沿 routes 链换档。旧实现只允许 ACP relay 档换档，导致 routes 首档是模型路由的
    // Agent 完全拿不到 fallback；且末档失败后链已走完，行为由 #canFailover 的档位/次数
    // 判定天然兜底（不会原地自旋，见 1282/1284）。
    // v1.11.22：失败【等级】——product-subagents 随 submit-failed 下发 info.grade 是权威，
    // 这里落成 entry._submitFailed.grade（markChildSubmitFailed 写入）。fatal 类
    // （认证失败 / 参数非法 / 语法错误 / 模型不存在 / 人为拒绝 / 链已耗尽）不再换档：
    // 重试不会改善，换档只是白烧一次请求并把"链走完了"误报成"换档已停止"。
    const grade = productFailed ? (entry._submitFailed.grade ?? gradeSubmitFailure(entry._submitFailed.code, entry._submitFailed.message, this.failoverGrades)) : null
    const fatal = grade === FATAL_GRADE
    // v1.11.5：人为拒绝（_userRejectedAt）的任务即使以产品故障结束也【不自动换档】——
    // 拒绝是人的决定，换档重试等于绕过拒绝；只有真正的系统/产品错误才走 fallback 链。
    // v1.11.10：去掉 entry.acpMode 前置条件——非 ACP 档（宿主 spawn / LLM 路由）失败同样
    // 应沿 routes 链换档。旧实现只允许 ACP relay 档换档，导致 routes 首档是模型路由的
    // Agent 完全拿不到 fallback；且末档失败后链已走完，行为由 #canFailover 的档位/次数
    // 判定天然兜底（不会原地自旋，见 1282/1284）。
    // v1.11.23：回合内链接管过的换档，【回合外】不得再起第二次重试。
    // 实测可达（见 test/failover-settlement.test.js ⑪）：回合内链已成功产出答案
    // （submit-ok 清掉 _submitFailed），随后 relay 回合本身以 stopReason='error' 结束
    // → productFailed 为假 → grade 取 null → fatal 为假；根档 failoverTried 又恒为 []
    // （triedProviders 只在 failoverCount>0 时记账，见 dispatch():625），#nextRoute 仍
    // 指向链内刚用过的档位 → 用【同一任务文本】再派一个顶层兄弟 child，与链内替补并发
    // 干同一件事——正是原事故"两个同角色子代理并发覆盖同一批文件"的同形风险。
    // v1.11.24：`&& !entry.nested` 已删除——孙代形态彻底移除（换档一律派主代理的
    // 直接子级），activeChildren 里不再有 nested 条目，这个例外分支永不再触发。
    // `inTurnChain` 现在是换档的**唯一持久闸门**（#createHandoffRecord 在发信号/派替补
    // 之前置位），它必须覆盖"主代理显式换档"与"超时自动换档"两条路径的全部时间窗口。
    const inTurnHandled = !!entry.inTurnChain
    // 第二道闸门（transient）：此刻仍有未决 rendezvous ⇒ 有人正在（或即将）换档，
    // 绝不能在此刻再自动派一个。正常路径下 inTurnChain 已先行置位故二者一致；
    // 保留它是为了在闸门被误删时仍能挡住"双份换档"，代价只是一行。
    const claimed = this.#hasLiveClaim(childId)
    const willFailover = !ok && !interrupted && !fatal && !entry._userRejectedAt && !inTurnHandled && !claimed && (reason === 'error' || productFailed) && !!entry.provider && entry.task && this.#canFailover(entry)
    // v1.11.22：本次失败并入换档链的逐档错误轨迹（供最终失败汇总自解释）。
    const trail = (productFailed || reason === 'error')
      ? [
        ...(Array.isArray(entry.failoverErrors) ? entry.failoverErrors : []),
        {
          provider: entry.provider ?? null,
          code: productFailed ? (entry._submitFailed?.code ?? null) : null,
          message: productFailed ? String(entry._submitFailed?.message ?? '') : String(norm ?? '').slice(0, 300),
        },
      ]
      : (Array.isArray(entry.failoverErrors) ? entry.failoverErrors : [])
    const blockHint = !ok && !interrupted && !entry._userRejectedAt && (reason === 'error' || productFailed)
      ? this.#failoverBlockReason(entry)
      : ''
    // v1.11.17：中断单独说明原因——否则 completed+中断 会是一句无解释的"步骤失败: completed"
    const failNote = productFailed
      ? `; 产品故障: ${entry._submitFailed?.code ?? ''} ${entry._submitFailed?.message ?? ''}`.trim()
      : interrupted
        ? `; 已被取消/中断: ${entry._submitInterrupted?.code ?? ''} ${entry._submitInterrupted?.message ?? ''}`.trim()
        : ''
    // v1.11.22：最终失败必须【自解释】——除停止原因外，还要列出链上每一档与它自己的
    // 最后错误，否则上层只看到"步骤失败: completed"，无从判断该换模型、换 key 还是改配置。
    // 终局文本只在此处（链走完的那一档）构造一次，中途档位一律不构造、不外泄。
    const chainSummary = (!ok && !willFailover && trail.length > 0) ? this.#chainFailureSummary(trail) : ''
    const terminalText = ok ? norm : `（步骤失败: ${reason}${failNote}${blockHint}${chainSummary}）`
    // v1.11.22：链终局只兑现【一次】，且只在链真的走完（不换档）时发生。
    // 中途档位走下面的 willFailover 分支（waiter 迁移到下一档），此处不会被触达——
    // 这就是"fallback 链走完之前不向主代理释放任何失败/完成信号"的兑现点。
    if (!willFailover) {
      this.#settleChain(entry, { ok, text: terminalText, stopReason: reason, grade, trail })
    }
    if (w && !willFailover) {
      clearTimeout(w.timer)
      this.waiters.delete(childId)
      w.resolve(terminalText)
    }
    // P2：自动换档重试（核心：fallback 链走完前不让主代理看到"最终失败"）——
    // 规则：产品故障/error 结束、任务文本仍在、分级允许换档、换档次数未耗尽、
    // 且 routes 中本档之后存在未冷却的 provider → 从下一可用档重新派发同一任务
    // （fire-and-forget）。deveco 故障会先在 deveco → opencode → deepseek 链内自动
    // 消化；整条链都失败，上层才会收到一次带"所有路由均失败"语义的最终错误。
    if (willFailover) {
      const failDetail = productFailed
        ? `${entry._submitFailed?.code ?? 'PRODUCT_FAILED'}: ${entry._submitFailed?.message ?? ''}`.trim()
        : `${reason}${norm ? `: ${norm.slice(0, 200)}` : ''}`
      this.#retryOnChildFailure(childId, entry, failDetail, norm, trail).catch((err) => {
        console.error(`[dsh-agent-dispatch] 自动换档重试失败: ${err?.message ?? err}`)
        // 兜底：换档本身失败时，等待者不能再挂着——兑现失败占位
        const waiter = this.waiters.get(childId)
        if (waiter) {
          clearTimeout(waiter.timer)
          this.waiters.delete(childId)
          waiter.resolve(`（步骤失败: ${reason}；自动换档未启动: ${err?.message ?? err}）`)
        }
        // v1.11.22：换档没起来 = 链到此为止，裁决者必须被释放（否则首档回合永久挂起）
        this.#settleChain(entry, {
          ok: false,
          text: `（步骤失败: ${reason}；自动换档未启动: ${err?.message ?? err}）`,
          stopReason: reason,
          grade,
          trail,
        })
      })
    }
    // v1.5.0：空闲回收——child 完成一轮且仍在复用池 → 排释放定时器
    this.#scheduleReleaseFor(childId)
    // v1.5.4：非复用池线程（fresh 策略/小队专属）完成后保留历史记录——
    // agent_children 仍需展示（status: ready，可冷恢复续聊）。
    // 与 childPool 互斥：池内线程由池条目驱动显示，不重复记录。
    if (!this.#isInPool(childId) && !entry.nested) {
      this.completedFresh.set(childId, {
        childId,
        agentId: entry.agentId,
        taskLabels: [entry.taskLabel || ''].filter(Boolean),
        parentSessionId: entry.parentSessionId ?? null,
        // v1.12.20：保留 ACP 语义，使后续冷恢复续聊（followup 从历史重建
        // activeChildren 时）仍能判定并补登记 relay。
        provider: entry.provider ?? null,
        acpMode: entry.acpMode ?? false,
        // v1.12.35（终审 Minor 5）：fresh 线程结算后只剩这条历史记录；close-after-settle
        // 需要 task/idempotencyKey 才能把任务 key 正确作废（否则 #markKeySuperseded no-op）。
        task: entry.task ?? null,
        idempotencyKey: entry.idempotencyKey ?? null,
        completedAt: Date.now(),
      })
      this.#pruneCompletedFresh()
    }
  }

  /**
   * v1.11.24：兑现（或作废）某 child 的 rendezvous。幂等：已兑现的直接返回。
   * @param {string} childId
   * @param {{handedOff?:boolean, timedOut?:boolean, exhausted?:boolean, cancelled?:boolean, message?:string, nextProvider?:string|null}} outcome
   * @param {object} [record] 兜底记录：表中已被删除时仍能兑现该 promise（v1.12.35）
   */
  #settleHandoff(childId, outcome, record = undefined) {
    const inMap = this.handoffs.get(childId)
    // v1.12.35（终审 Minor 4）：传入 record 时要求它就是表里那一条——若表里已被
    // 新一代 record 替换，绝不能拿旧 record 的结算去误删/误兑现新 record。
    if (record && inMap && inMap !== record) return
    const rec = record ?? inMap
    if (!rec) {
      // v1.12.36【终审 Blocker 1】：没有 rendezvous 的结算也必须清理换档索引 ——
      // 典型形态就是【换档替补自己失败/完成】：它自己没发起过换档，onChildEnd 走
      // 本方法时表里没有它的 record，旧实现的早退让 `failoverByKey` 永远停在
      // `state:'done'` 指向这条死线程，同 key 重派被静默吞掉并返回假成功。
      if (!(outcome && outcome.handedOff)) this.#forgetFailoverKey(childId)
      return
    }
    if (rec.redeemed) return
    rec.redeemed = true
    if (inMap === rec) this.handoffs.delete(childId)
    rec.resolve(outcome)
    // v1.12.36（方案3）：未交接成功（取消/超时/作废）⇒ 该 key 不能再指向这条换档。
    if (!(outcome && outcome.handedOff)) this.#forgetFailoverKey(childId)
  }

  /**
   * v1.12.35：换档【二次自检】——失败档已被显式关闭 / 已结算 / 任务 key 已作废时，
   * 任何自动或手动换档路径都不得再派替补。
   *
   * 根因（现场实证）：`agent_close(childId)` 之后约 90s，`handleSubmitFailoverNotify`
   * 的 `notifyWaitMs` 定时器仍会调 `handoff()` → `#runHandoff()`，把已关闭的任务
   * 复活成第二个同任务线程。`#createHandoffRecord` 只在失败当下查过一次
   * `#canFailover`，时间推进后状态变化无人复核。
   *
   * @param {object} record handoffs 中的换档记录
   * @returns {string|null} null = 可继续；否则为取消原因（自解释）
   */
  #handoffCancelled(record) {
    if (!record) return '换档记录不存在'
    const entry = this.activeChildren.get(record.childId)
    if (!entry) return `子代理 ${record.childId} 已不在活跃映射中（已关闭或已结算）`
    // v1.12.35（终审第四轮 Blocker）：close 运行中 child 时不删 activeChildren，
    // 只给它打 closedByParent —— 这条 per-entry 标记比任务 key 更可靠：新代际
    // 清理 supersededKeys 之后，旧 entry 仍必须被永久挡住。
    if (entry.closedByParent) return `子代理 ${record.childId} 已被父代理关闭`
    if (this.#supersededByNewGeneration(entry)) {
      return `任务已被父代理重新派发（新代际），上一代换档作废（child ${record.childId}）`
    }
    if (blockedByTaskState(entry, this)) return `任务已被父代理关闭或已完成（child ${record.childId}）`
    return null
  }

  /**
   * v1.12.35：`agent_failover` 的工具层出参保护。
   * `handoff()` 是工具 execute 的返回值，而工具 output schema 是
   * `additionalProperties:false` + 必填换档字段——取消形态绝不能作为返回值出现
   * （否则宿主抛 INVALID_TOOL_OUTPUT）。取消一律转成带原因的 throw。
   *
   * @param {Promise<object>} run
   * @returns {Promise<object>} 合法换档结果
   */
  async #awaitHandoffRun(run) {
    const result = await run
    if (result && typeof result === 'object' && result.cancelled === true) {
      throw new Error(result.message ? String(result.message) : '换档已取消')
    }
    return result
  }

  /**
   * v1.12.35：回收一次「已取消但替补已创建」的替补（close 恰好落在 start 期间）。
   *
   * close 与 `await this.dispatch(...)` 竞态：dispatch 的 start 已受理并登记 child，
   * 此时才检测到任务已被作废。必须把刚创建的线程停掉并从账本里摘除，否则它会成为
   * 第二个同任务线程（本次修复要消灭的正是这个形态）。
   *
   * @param {string} childId 刚创建的替补
   * @param {string|null} parentSessionId
   * @param {{previousChildId?: string|null}} [opts] previousChildId = 失败档 childId，
   *        用于把 byAgent 索引还回仍在运行的旧档（或它的存活兄弟）
   */
  async #abortReplacement(childId, parentSessionId, { previousChildId = null } = {}) {
    if (!childId) return
    // v1.12.36（方案3）：被回收的替补不得继续出现在幂等键换档索引里。
    this.#forgetFailoverKey(childId)
    // v1.12.35（终审 Minor 8）：interrupt 失败要留痕（不要静默吞）。局限也如实记录：
    //  - 宿主在 start 受理时可能已投递初始 prompt，interrupt 只能阻止后续回合；
    //  - 0.3 宿主没有可逐个回收的 drain 接口（#drainChild 为 no-op），驻留由宿主回收；
    //  - 宿主仍可能向主代理投递该替补的结算通知（插件无法抑制），但它已不在我们的
    //    账本/换档链里，不会成为"同任务第二线程"。
    try {
      if (typeof this.ctx.subagents?.interrupt === 'function') {
        this.ctx.subagents.interrupt(childId, { kind: 'user', parentSessionId })
      }
    } catch (err) {
      console.error(`[dsh-agent-dispatch] interrupt 替补 ${childId} 失败（继续账本回收）: ${err?.message ?? err}`)
    }
    const entry = this.activeChildren.get(childId)
    try {
      if (entry) this.#unregisterActiveTask(childId, entry.agentId, entry.task)
    } catch { /* 去重表已清：忽略 */ }
    this.activeChildren.delete(childId)
    for (const [key, pooled] of [...this.childPool.entries()]) {
      if (pooled.childId !== childId) continue
      if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
      this.childPool.delete(key)
    }
    // v1.12.35（终审 Minor 9）：byAgent 若指向被回收的替补，必须还回仍在运行的旧档，
    // 否则旧档结算前 /agent-api/cancel（按 agentId 直查）会找不到目标。
    if (entry && this.byAgent.get(entry.agentId) === childId) {
      const previous = previousChildId ? this.activeChildren.get(previousChildId) : null
      if (previous) {
        this.byAgent.set(previous.agentId, previousChildId)
      } else {
        // v1.12.35（终审 Minor 8）：旧档已不在 activeChildren（例如结算中）时，若同 Agent
        // 还有其它存活线程，把索引还给它，避免按 agentId 取消时丢目标。
        let sibling = null
        for (const e of this.activeChildren.values()) {
          if (e.agentId === entry.agentId && e.childId !== childId) { sibling = e.childId; break }
        }
        if (sibling) this.byAgent.set(entry.agentId, sibling)
        else this.byAgent.delete(entry.agentId)
      }
    }
    this.completedFresh.delete(childId)
    // v1.12.35（终审 Minor 6）：迟到的 submit-failed 不得缓冲到 dispose
    this.pendingSubmitFailures.delete(childId)
    relayChildren.delete(childId)
    const rootId = this.chainRootOf.get(childId) ?? entry?.chainRootId
    this.chainRootOf.delete(childId)
    // v1.12.35（终审 Minor 7）：统一走拓扑退役（同时清掉旧档指向 root 的陈旧 entry）
    this.#dropChainTopology(rootId, childId)
    // v1.12.35（终审 Major 2）：替补 dispatch 已把幂等键绑成 active；回收后必须恢复为
    // superseded（任务已被作废代际）或 done，否则 dispatch 的幂等短路会静默接受同 key
    // 重派，违反"被 close 的 key 必须抛 SUPERSEDED"。
    const idem = entry?.idempotencyKey ?? null
    if (idem) {
      const scopeId = entry?.parentSessionId ?? parentSessionId ?? null
      const idemKey = sessionScopedKey(scopeId, idem)
      const rec = this.idemIndex.get(idemKey)
      if (rec && rec.childId === childId) {
        const taskKeys = [taskKeyOf(entry.agentId, entry.task, null)]
        if (idem) taskKeys.push(taskKeyOf(entry.agentId, entry.task, idem))
        const superseded = taskKeys.some((k) => k && this.supersededKeys.has(sessionScopedKey(scopeId, k)))
        const doneKey = taskKeys.find((k) => k && this.doneKeys.has(sessionScopedKey(scopeId, k)))
        if (superseded) {
          this.idemIndex.set(idemKey, { childId: previousChildId ?? null, state: 'superseded', parentSessionId: scopeId })
        } else if (doneKey) {
          const doneChild = this.doneKeys.get(sessionScopedKey(scopeId, doneKey))
          this.idemIndex.set(idemKey, { childId: doneChild ?? previousChildId ?? null, state: 'done', parentSessionId: scopeId })
        } else if (previousChildId && this.activeChildren.has(previousChildId)) {
          // 上一档仍在运行 ⇒ 恢复它的活跃绑定，不能凭空标 done（否则同 key 重派被静默去重）
          this.idemIndex.set(idemKey, { childId: previousChildId, state: 'active', parentSessionId: scopeId })
        } else {
          // 既未作废也未完成 ⇒ 删除绑定；下一次派发重新判定
          this.idemIndex.delete(idemKey)
        }
      }
    }
    try {
      this.ctx.emit('product-subagents/child-closed', { childId, immediate: true })
    } catch { /* 事件失败不影响回收 */ }
    await this.#drainChild(parentSessionId, childId)
  }

  /**
   * v1.11.22：fallback 链的【终局裁决】——链走完（不换档）的那一档调用一次。
   * 无人登记（普通顶层 child）时是无副作用的 no-op。
   *
   * 这是"主代理只看到一次最终结果"的兑现点：链上任何【中途】档位都不调用本方法，
   * 因此回合内阻塞等待换档结果的 product_submit 在链走完之前拿不到任何东西，
   * 也就不会把中间态的失败/完成信号提前释放给父代理。
   *
   * @param {object} entry 结算档的 activeChildren 条目（带 chainRootId）
   * @param {{ok: boolean, text: string|null, stopReason: string, grade: string|null, trail: Array}} outcome
   */
  #settleChain(entry, outcome) {
    const rootId = entry && entry.chainRootId
    if (!rootId) return
    // v1.11.24：只有当结算的就是链上【当前活跃档】时才摘掉拓扑索引。同级替补模型下
    // "根档先于替补结算"是常态（释放顺序：interrupt 根档 → 派替补 → 兑现 rendezvous），
    // 此时替补仍活着，必须保留 chainLiveChild / chainRootOf 供追加消息从死掉的根档
    // 改投给替补（见 #dropChainTopology）。
    this.#dropChainTopology(rootId, entry.childId)
    const channel = this.chainOutcomes.get(rootId)
    if (!channel) return
    this.chainOutcomes.delete(rootId)
    channel.resolve(outcome)
  }

  /**
   * v1.11.24：链拓扑的退役——只有"当前活跃档自己结算了"才真正摘掉。
   * 结算的不是活跃档时（根档被中止先于替补结算）一律保留，直到替补也结算。
   *
   * @param {string} rootId    链的 chainRootId
   * @param {string} settledId 刚结算的 childId
   */
  #dropChainTopology(rootId, settledId) {
    if (!rootId) return
    if (this.chainLiveChild.get(rootId) !== settledId) return
    this.chainLiveChild.delete(rootId)
    // 活跃档也没了 ⇒ 这条链彻底结束，顺手清掉所有指向它的改投入口（避免表无限增长）
    for (const [cid, r] of [...this.chainRootOf]) {
      if (r === rootId && !this.activeChildren.has(cid)) this.chainRootOf.delete(cid)
    }
  }

  /**
   * v1.11.22：把逐档错误轨迹渲染成【自解释】的失败摘要。
   * 例：`已尝试 3 档: deveco → EMPTY_RESPONSE 返回空正文；opencode → RATE_LIMITED 429；deepseek-official → EMPTY_RESPONSE 无响应`
   *
   * @param {Array<{provider?:string|null, code?:string|null, message?:string}>} trail
   * @returns {string} '' 表示无轨迹
   */
  #chainFailureSummary(trail) {
    if (!Array.isArray(trail) || trail.length === 0) return ''
    const rows = trail.map((item) => {
      const provider = item && item.provider ? String(item.provider) : '（继承父会话）'
      const detail = [item && item.code ? String(item.code) : '', item && item.message ? String(item.message).replace(/\s+/g, ' ').slice(0, 200) : '']
        .filter(Boolean).join(' ').trim()
      return detail ? `${provider} → ${detail}` : provider
    })
    return `；已尝试 ${trail.length} 档: ${rows.join('；')}`
  }

  /**
   * v1.11.24：换档【唯一 claim 点】——`has → set → run` 是一个**同步原子块**。
   *
   * 三条换档路径（`agent_failover` 工具 / `notify-then-auto` 超时自动 / `auto` 立即）
   * 全部经过本方法，任何时刻同一个失败档至多有一条 `run`：
   *   - 命中已有 claim → 返回既有记录（`isNew:false`），调用方只拿 `record.run`，
   *     **绝不**再派一个替补；
   *   - 未命中 → 建记录 → 立刻挂上 `record.run` → 返回（`isNew:true`）。
   *
   * 同步性是全部正确性的来源：Node 单线程 + 本方法内无 `await` ⇒ 「查到空」与
   * 「写入表」之间不可能插入另一段换档逻辑。手动换档与超时自动换档在临界点撞车时，
   * 后到者必然命中已有 claim 并复用同一条 `run`（⇒ 同一 `newChildId`、同一条
   * dispatch）。**这就是"不可能出现两个子代理处理同一任务"的机械保证**，不依赖任何
   * 时序假设或最佳努力。
   *
   * `record.run === undefined` 的分支（既有 claim 还没挂上 run）正常情况下不可达
   * （建表与挂 run 之间没有 await）；保留它是为了让"同步性被破坏"这一变异能显形
   * 为「两条 dispatch」而不是静默死锁——见 test/failover-claim-race.test.js。
   *
   * @param {string} childId 失败的旧档
   * @param {object|null} record #createHandoffRecord 产出的候选记录（已有 claim 时忽略）
   * @param {string} trigger 'agent_failover' | 'auto-timeout' | 'auto-immediate'
   * @param {{start?: boolean}} [opts] start:false = 只**占位**不执行（notify 路径：
   *        先发信号、等主代理决定或超时，才由 handoff()/定时器启动执行体）
   * @returns {{record: object, isNew: boolean}}
   */
  #claimHandoff(childId, record, trigger, { start = true } = {}) {
    const existing = this.handoffs.get(childId)
    if (existing) {
      if (start && !existing.run) existing.run = this.#runHandoff(existing, existing.trigger ?? trigger)
      return { record: existing, isNew: false }
    }
    if (!record) return { record: null, isNew: false }
    this.handoffs.set(childId, record)
    // 与上面的 has 处在同一个同步块内：此处之后任何并发调用都只能命中已有 claim
    if (start) record.run = this.#runHandoff(record, trigger)
    return { record, isNew: true }
  }

  /**
   * v1.11.24：为一个失败档构造换档记录（**不**入表，只读 + 置闸门）。
   *
   * 【闸门 1：inTurnChain】必须在返回前置位——它是 `#onChildEnd` 的 `willFailover`
   * 计算里唯一的持久闸门（`inTurnHandled = !!entry.inTurnChain`）。失败档的
   * `product_submit` 抛错时 `_submitFailed` 已写入，若这条闸门不生效，
   * `#retryOnChildFailure` 会**再自动派一个替补**，与本路径派的替补并发干同一件事。
   *
   * 【为什么同级替补就够，不再需要孙代】v1.11.22 引入孙代的唯一目的是"钉住失败档，
   * 让主代理只收到一次结算通知"。这条目的现在由两件事独立达成：
   *   1) 失败档的 `product_submit` 阻塞在 rendezvous 上，而宿主
   *      `watchSettlement` 在算 `settlementState()` 之前先 `await whenIdle()`
   *      （continuation-activation.js:541），工具调度器即使 abort 也等 in-flight
   *      工具 settle（dsh-agent-loop/lib/index.js:631-641）⇒ 它根本不会结算；
   *   2) 主代理先读到的是一条**唤醒型**"请你决定"信号，替补档此刻还不存在。
   * 换来的是主代理对替补档的**完全可及性**：替补是它的直接子级，双向
   * `send_message` / `agent_children` 可见 / `interrupt_agent` 全部生效。
   *
   * @param {string} childId
   * @param {{childId:string, code?:string|null, message?:string, grade?:string}} req
   * @returns {object|null} 记录；null 表示不接管（无档可换 / 分级致命 / 非本插件 child）
   */
  #createHandoffRecord(childId, req) {
    const entry = this.activeChildren.get(childId)
    if (!entry) return null
    const grade = req?.grade ?? gradeSubmitFailure(req?.code, req?.message, this.failoverGrades)
    // 只接管"可换档"等级：fatal（认证/参数/语法/链耗尽）与 interrupted 交回工具层
    if (grade !== FAILOVER_GRADE) return null
    // 下一档由编排层决定（#nextRoute 是唯一决策点）；没有下一档就不必打扰主代理
    if (!this.#canFailover(entry)) return null
    const chainRootId = entry.chainRootId || childId
    const attempts = [
      ...(Array.isArray(entry.failoverErrors) ? entry.failoverErrors : []),
      { provider: entry.provider ?? null, code: req?.code ?? null, message: String(req?.message ?? '').slice(0, 200) },
    ]
    let resolveDecision = null
    const decision = new Promise((resolve) => { resolveDecision = resolve })
    const nextRoute = this.#nextRoute(entry)
    // ★ 闸门 1：发信号/派替补之前必须置位（见方法注释）
    entry.inTurnChain = true
    const record = {
      childId,
      chainRootId,
      agentId: entry.agentId,
      task: entry.task,
      parentSessionId: entry.parentSessionId,
      failedProvider: entry.provider ?? null,
      grade,
      code: req?.code ?? null,
      message: String(req?.message ?? '').slice(0, 500),
      attempts,
      // v1.12.35：换档链继承同一任务 key（显式幂等键优先），供关闭后二次自检
      idempotencyKey: entry.idempotencyKey ?? null,
      // v1.12.35（第四轮 Blocker）：代际 token —— await dispatch() 期间若父代理重派
      // 同任务，旧代际的替补必须在派发后复核中被回收。
      generation: entry.generation ?? null,
      nextProvider: nextRoute?.provider ?? null,
      resolve: resolveDecision,
      promise: decision,
      redeemed: false,
      newChildId: null,
      trigger: null,
      run: null,
    }
    // v1.12.36（方案3）：显式幂等键 → pending 换档态，供同 key 重派解析替补。
    this.#trackFailoverKey(record, { state: 'pending', newChildId: null })
    return record
  }

  /**
   * v1.11.24：`failoverMode: auto` 的换档处理器——**立即**派同级替补，不等主代理。
   *
   * ⚠️ 与 v1.11.22/1.11.23 的**行为变更**（不是内部重构）：旧实现把替补挂成失败档的
   * **孙代**（`nestedFailover: true`）并在失败档自己的回合里等链走完，最终把替补的答案
   * 当作本次 `product_submit` 的返回值（主代理只看到一次结果）。现在替补是主代理的
   * **直接子级**，其结算通知**直接回到主代理**，失败档则按"被停止"收尾。
   *
   * 孙代路径已彻底删除：`handleSubmitFailover` / `#runHandoff` / `#retryOnChildFailure`
   * 三处都不再传 `nestedFailover: true`，故 activeChildren 里不再存在"挂在失败档之下"
   * 的 child（test/failover-notify.test.js 有专门断言钉死这一点）。
   *
   * @param {{childId:string, product?:string, code?:string|null, message?:string, grade?:string}} req
   * @returns {Promise<{handedOff?:boolean, timedOut?:boolean, summary?:string}|null>}
   */
  async handleSubmitFailover(req) {
    if (!req || !req.childId) return null
    if (!this.failoverInTurn) return null
    const record = this.#createHandoffRecord(req.childId, req)
    if (!record) return null
    const claimed = this.#claimHandoff(req.childId, record, 'auto-immediate')
    if (!claimed.record) return null
    // 幂等：同一回合内 product_submit 被重复调用（模型自愈重试）时只跑一条链
    return claimed.record.promise
  }

  /**
   * v1.11.24：换档【唯一执行体】——手动（`agent_failover`）、`notify-then-auto` 超时自动、
   * `auto` 立即三条路径全部经过这里，因此它们的**结果与通知序列必然一致**（只有
   * `trigger` 日志字段不同）。
   *
   * 顺序（写死，不可调换）：
   *   1. **interrupt 旧档** —— 先让旧档停摆，杜绝"释放瞬间旧档又提交一次"。
   *   2. **派同级替补** —— 宿主 `startContinuable` 只看显式传入的 `request.parent`，
   *      与"谁在调用"无关；这里显式传**主代理的 Agent**，替补因此是 depth-1 直接子级
   *      （`nestedFailover:false` + `reuse:'fresh'`：fresh 是必需的，否则复用池可能把
   *      "下一档"的任务投回刚失败的旧线程）。
   *   3. **迁移 waiter** —— 交接未完成前不向主代理释放失败信号。
   *   4. **兑现 rendezvous** —— 旧档的 `product_submit` 在此解除阻塞。放在最后是
   *      刻意的：interrupt 本身**解不开**被阻塞的工具（调度器等 in-flight settle），
   *      唯一有效的释放手段就是本方法显式兑现那条 promise；而把它放在替补就位之后，
   *      保证了"旧档释放"永远晚于"替补存在"，主代理读到的顺序恒为
   *      ① 显式信号 → ② 旧档 `was stopped…` → ③ 替补结果。
   *
   * 任何一步抛错都必须在第 4 步兑现 rendezvous，否则旧档会一直挂在被阻塞的工具调用里
   * （既不结算也不释放——最坏的挂起形态）。
   *
   * v1.12.35：第 2 步 `await dispatch()` 返回后还要**复核一次**（close/重派可能恰好落在
   * start 窗口内，且 record 可能已被其它路径结算）。命中即 `#abortReplacement()` 回收刚
   * 创建的替补并返回 cancelled，绝不把替补留在账本里。
   *
   * @param {object} record #createHandoffRecord 产出且已 claim 的记录
   * @param {'agent_failover'|'auto-timeout'|'auto-immediate'} trigger
   */
  async #runHandoff(record, trigger) {
    const { childId } = record
    record.trigger = record.trigger ?? trigger
    // v1.12.35：执行体入口二次自检——claim 建立到真正执行之间可能已经过去 90s
    // （notify 等待期），期间父代理可能已 agent_close。已关闭/已作废的任务绝不派替补，
    // 但必须兑现 rendezvous，否则旧档永远挂在被阻塞的 product_submit 上。
    // 注（终审第四轮 Minor 9）：正常入口（handoff/超时回调）会先做同一判定并把
    // record 从表里删除，所以此分支在现有调用点上是**防御性的**（可能不可达）；
    // 保留它是因为任何未来新增入口（例如直接 claim 后调用 #runHandoff）都必须安全。
    const cancelled = this.#handoffCancelled(record)
    if (cancelled) {
      const outcome = {
        handedOff: false,
        // v1.12.35：用 exhausted 而不是 timedOut —— 后者会让 product-submit 拼出
        // "如需换档请调用 agent_failover" 的误导文案（已关闭的任务不该再被换档）。
        exhausted: true,
        cancelled: true,
        nextProvider: record.nextProvider ?? null,
        message: `换档已取消: ${cancelled}`,
      }
      this.#log({
        kind: 'failover',
        agentId: record.agentId,
        agentName: this.registry.get(record.agentId)?.name ?? record.agentId,
        childId,
        taskLabel: this.activeChildren.get(childId)?.taskLabel ?? '',
        parentSessionId: record.parentSessionId ?? null,
        ok: false,
        note: `换档取消（${record.trigger}）: ${cancelled}`,
      })
      this.#settleHandoff(childId, outcome, record)
      return outcome
    }
    let interrupted = 'accepted'
    try {
      if (typeof this.ctx.subagents?.interrupt !== 'function') {
        interrupted = 'host-unsupported'
      } else {
        // 已结算的 child 上 interrupt 是静默 no-op 但仍返回 {accepted:true}，
        // 故这里不依赖它的返回值判断成败——真正的释放是第 4 步。
        this.ctx.subagents.interrupt(childId, { kind: 'user', parentSessionId: record.parentSessionId })
      }
    } catch (err) {
      interrupted = `rejected: ${err?.message ?? err}`
    }
    let newChildId = null
    let toProvider = null
    let failure = null
    // v1.12.36【终审 Major 1】：start 窗口的 in-flight 意图（在 await dispatch 之前登记）
    let replacementIntent = null
    try {
      const entry = this.activeChildren.get(childId)
      if (!entry) throw new Error(`失败档 ${childId} 的条目已消失，无法取其任务原文与 routes`)
      const next = this.#nextRoute(entry)
      if (!next) {
        throw new Error(
          `失败档 ${childId}（${record.failedProvider}）之后没有可用档位：`
          + 'routes 剩余档位全部处于冷却中、已试过，或本档已是末档',
        )
      }
      toProvider = next.provider
      // 替补必须挂在【主代理】之下：agents.get(parentSessionId) 取到的就是主代理
      // 自己的 Agent 对象，与调用方是谁无关（startContinuable 只看 request.parent）。
      const parent = this.ctx.get?.('agents')?.get?.(record.parentSessionId)
      if (!parent) throw new Error(`失败档 ${childId} 的父会话 ${record.parentSessionId} 已不在线，无法派下一档`)
      // v1.12.36【终审 Major 1】：await 之前同步登记——start 窗口内的 followup /
      // 定向续聊 / 同 key 重派 / 手动新派发都据此互斥，不再依赖 dispatch 返回后的单边复核。
      replacementIntent = this.#beginReplacementIntent(childId, {
        parentSessionId: record.parentSessionId ?? null,
        agentId: record.agentId,
        task: record.task,
        idempotencyKey: record.idempotencyKey ?? entry.idempotencyKey ?? null,
      })
      const dispatched = await this.dispatch(parent, record.agentId, record.task, {
        reuse: 'fresh', // ★ 必须 fresh：复用池可能把"下一档"投回刚失败的旧线程
        dedicatedChild: false,
        // ★ 必须 false：替补是主代理的【直接子级】（depth-1），不是失败档的孙代。
        //   只有这样主代理才能与它双向 send_message（宿主强制相邻关系）。
        nestedFailover: false,
        chainRootId: record.chainRootId,
        failoverErrors: record.attempts,
        viaSquad: entry.viaSquad ?? null,
        squadRunId: entry.squadRunId ?? null,
        stepIndex: entry.stepIndex ?? null,
        totalSteps: entry.totalSteps ?? null,
        waitResult: false, // 结果走子代理通知或下方迁移过来的 waiter
        failoverFrom: entry.provider,
        failoverCount: (entry.failoverCount ?? 0) + 1,
        failoverError: record.message,
        failoverTried: entry.failoverTried ?? null,
        // v1.12.35：沿用同一任务 key，使 dispatch 的作废自检对换档链同样生效
        idempotencyKey: record.idempotencyKey ?? entry.idempotencyKey ?? null,
      })
      newChildId = dispatched.childId
      this.#settleReplacementIntent(replacementIntent, newChildId)
      // v1.12.35：close 可能恰好落在 start 期间（await 之前还没有 childId 可查）。
      // dispatch 返回后必须复核一次：命中则回收刚创建的替补并结算 cancelled，
      // 否则 close 之后仍会留下一个同任务线程（本次修复要消灭的形态）。
      // v1.12.35（终审 Minor 4）：record.redeemed 同样视为"已被其它路径结算"——
      // 否则会出现"rendezvous 已 cancelled、替补仍存活、备忘却记成功"的不一致。
      const raced = record.redeemed ? '换档请求已被其它路径结算' : this.#handoffCancelled(record)
      if (raced) {
        try {
          await this.#abortReplacement(newChildId, record.parentSessionId, { previousChildId: childId })
        } catch (err) {
          console.error(`[dsh-agent-dispatch] 回收被取消换档的替补 ${newChildId} 失败: ${err?.message ?? err}`)
        }
        const outcome = {
          handedOff: false,
          exhausted: true,
          cancelled: true,
          nextProvider: null,
          message: `换档已取消: ${raced}`,
        }
        if (this.handoffs.get(childId) === record) this.handoffs.delete(childId)
        record.redeemed = true
        record.resolve(outcome)
        // v1.12.36【终审 Medium 2】：raced 分支也必须清换档索引（pending 记录在
        // #createHandoffRecord 时已写入），否则索引停在一个永远不会兑现的 claim 上。
        this.#forgetFailoverKey(childId)
        this.#log({
          kind: 'failover',
          agentId: record.agentId,
          agentName: this.registry.get(record.agentId)?.name ?? record.agentId,
          childId: newChildId,
          taskLabel: entry.taskLabel ?? '',
          parentSessionId: record.parentSessionId ?? null,
          ok: false,
          note: `换档取消（${record.trigger}，替补 ${newChildId} 已回收）: ${raced}`,
        })
        return outcome
      }
      // v1.12.36（方案3）：派发后活兄弟复核——await 期间父代理可能已用【新幂等键/
      // 新代际】重派了同任务文本；此时替补若继续存活，又是两条同任务线程。
      // 命中即回收刚创建的替补并结算 cancelled，绝不留下并行线程。
      const siblingId = this.#findLiveSibling(record.agentId, record.task, record.parentSessionId ?? null, [childId, newChildId])
      if (siblingId) {
        try {
          await this.#abortReplacement(newChildId, record.parentSessionId, { previousChildId: childId })
        } catch (err) {
          console.error(`[dsh-agent-dispatch] 回收换档替补 ${newChildId} 失败: ${err?.message ?? err}`)
        }
        const outcome = {
          handedOff: false,
          exhausted: true,
          cancelled: true,
          nextProvider: null,
          message: `换档已取消: 同任务已有活跃兄弟 ${siblingId} 在处理，替补 ${newChildId} 已回收`,
        }
        if (this.handoffs.get(childId) === record) this.handoffs.delete(childId)
        record.redeemed = true
        record.resolve(outcome)
        this.#forgetFailoverKey(childId)
        this.#log({
          kind: 'failover',
          agentId: record.agentId,
          agentName: this.registry.get(record.agentId)?.name ?? record.agentId,
          childId: newChildId,
          taskLabel: entry.taskLabel ?? '',
          parentSessionId: record.parentSessionId ?? null,
          ok: false,
          note: `换档撤回（${record.trigger}）：同任务已有活跃兄弟 ${siblingId}，替补 ${newChildId} 已回收`,
        })
        return outcome
      }
      record.newChildId = newChildId
      // v1.12.36【终审 Minor 3】：先迁移 waiter，再写 done 索引。反过来若 migrate 抛错，
      // done 已被清掉而替补仍存活，同 key 重派会落到新建。
      this.#migrateWaiter(childId, newChildId)
      // v1.12.36（方案3）：替补已就位 ⇒ 幂等键换档态转 done，同 key 重派直接返回替补。
      this.#trackFailoverKey(record, { state: 'done', newChildId })
    } catch (err) {
      this.#settleReplacementIntent(replacementIntent, null, { failed: true })
      failure = err
    }
    if (this.handoffs.get(childId) === record) this.handoffs.delete(childId)
    record.redeemed = true
    record.resolve(failure
      ? { handedOff: false, message: `换档未启动: ${failure?.message ?? failure}`, nextProvider: toProvider }
      : { handedOff: true, nextProvider: toProvider, newChildId, trigger: record.trigger })
    // v1.12.36【终审 Medium 2】：换档未启动（无可用档位 / 父会话离线 / dispatch 抛错）
    // 时必须清索引——pending 记录留着会让同 key 重派命中一个已死的 claim。
    if (failure) {
      this.#forgetFailoverKey(childId)
      throw failure
    }
    const agentName = this.registry.get(record.agentId)?.name ?? record.agentId
    const entry = this.activeChildren.get(childId)
    const result = {
      childId: newChildId,
      agentId: record.agentId,
      fromProvider: record.failedProvider,
      toProvider,
      interrupted,
      failoverCount: (entry?.failoverCount ?? 0) + 1,
      trigger: record.trigger,
    }
    // 备忘这次成功：模型重复调用 agent_failover 时返回同一结果，而不是报"没有待交接"
    this.handoffsDone.delete(childId)
    this.handoffsDone.set(childId, { parentSessionId: record.parentSessionId, result })
    while (this.handoffsDone.size > HANDOFF_MEMO_CAP) {
      this.handoffsDone.delete(this.handoffsDone.keys().next().value)
    }
    this.#log({
      kind: 'dispatch',
      agentId: record.agentId,
      agentName,
      childId: newChildId,
      taskLabel: entry?.taskLabel ?? '',
      parentSessionId: record.parentSessionId ?? null,
      viaSquad: entry?.viaSquad ?? null,
      squadRunId: entry?.squadRunId ?? null,
      ok: true,
      note: `换档（${record.trigger}）: ${record.failedProvider} 失败(${record.code ?? 'PRODUCT_FAILED'}) → ${toProvider}（第 ${(entry?.failoverCount ?? 0) + 1} 次换档，替补档为主代理直接子级）`,
    })
    return result
  }

  /**
   * v1.11.24：主代理显式换档（`failoverMode: notify` / `notify-then-auto` 的 rendezvous
   * 处理器）——失败时发**唤醒型**信号并把决定权交给主代理，然后阻塞等待。
   *
   * 主代理在 `notifyWaitMs` 内调 `agent_failover({childId})` ⇒ 走 `#runHandoff`；
   * 超时 ⇒ `notify-then-auto` 由插件自动派同级替补（同一执行体），
   * `notify` 则作废 rendezvous、按失败收尾（并给出自解释信息）。
   *
   * 返回约定（product-submit.js 消费）：
   *   - `{ handedOff: true, nextProvider, newChildId }` → 已交接，本档到此为止
   *     （工具层抛 FAILOVER_HANDED_OFF 收尾；**不得**再 emit 一次 submit-failed，
   *      否则未知 code 的兜底分级是 failover，会重复登记 onFailover 并再跑一条链）；
   *   - `{ timedOut: true, summary }`                  → 主代理没决定（仅 notify）；
   *   - `{ exhausted: true, cancelled: true, message }` → 换档被取消（close/作废/完成）。
   *     用 exhausted 而非 timedOut：product-submit 不会拼出"请调用 agent_failover"；
   *   - `null`                                         → 不接管，工具层照原样抛错。
   *
   * @param {{childId:string, product?:string, code?:string|null, message?:string, grade?:string}} req
   */
  async handleSubmitFailoverNotify(req) {
    if (!req || !req.childId) return null
    if (!this.failoverInTurn) return null
    const record = this.#createHandoffRecord(req.childId, req)
    if (!record) return null
    // 幂等：同一 child 重复 submit-failed（模型自愈重试）复用同一条 rendezvous；
    // 已交接完成的立刻回"已交接"，绝不二次登记 / 二次发信号。
    const existing = this.handoffs.get(req.childId)
    if (existing) {
      if (existing.redeemed) return existing.promise
      // 只**占位**（start:false）：已经有人在等决定了，绝不因此提前开始换档
      this.#claimHandoff(req.childId, null, 'agent_failover', { start: false })
      return this.handoffs.get(req.childId).promise
    }
    // ★ 只占位不执行：notify / notify-then-auto 要先发信号、等主代理（或超时）才启动执行体
    const claimed = this.#claimHandoff(req.childId, record, 'agent_failover', { start: false })
    if (!claimed.record) return null
    const held = claimed.record

    // 唤醒型信号：主代理 idle→followup / running→steer（inject 是 non-waking，
    // 主代理空闲时读不到，换档请求就永远不会被处理）。
    const entry = this.activeChildren.get(req.childId)
    const agentName = this.registry.get(record.agentId)?.name ?? record.agentId
    const nextRoute = record.nextProvider
      ? this.registry.resolveRoutes(record.agentId)?.find((r) => r?.provider === record.nextProvider)
      : null
    const nextTxt = nextRoute
      ? `${nextRoute.provider}${nextRoute.model ? `（${nextRoute.model}）` : ''}`
      : '（无）'
    const triedTxt = record.attempts.map((a) => a?.provider ?? '（继承父会话）').join(' → ')
    const willAuto = this.failoverMode === 'notify-then-auto'
    this.#notifyParent(entry,
      `🔁 换档待决（failoverMode=${this.failoverMode}）：子代理「${agentName}」的 ${record.failedProvider} 档提交失败`
      + `（${record.code ?? 'PRODUCT_FAILED'}: ${String(record.message).replace(/\s+/g, ' ').slice(0, 200)}）。\n`
      + `该档已暂停并等待你的决定；${Math.round(this.notifyWaitMs / 1000)}s 内不决定，`
      + (willAuto ? '插件会自动派一个同级替补档。' : '本次任务即按失败收尾（不会自动换档）。') + '\n'
      + `已试档: ${triedTxt}；下一档候选: ${nextTxt}。\n`
      + `要现在换档请调用 agent_failover({ childId: "${req.childId}" })——替补档将是你的直接子级，`
      + '可与它双向对话。',
      { delivery: 'wake', maxChars: 1200 })

    this.#log({
      kind: 'failover',
      agentId: record.agentId,
      agentName,
      childId: req.childId,
      taskLabel: entry?.taskLabel ?? '',
      parentSessionId: record.parentSessionId ?? null,
      ok: true,
      note: `notify 换档待决: ${record.failedProvider} 失败(${record.code ?? 'PRODUCT_FAILED'}) → 等待 agent_failover（${this.notifyWaitMs}ms${willAuto ? '，超时自动同级换档' : '，超时按失败收尾'}）`,
    })

    // 兜底：notifyWaitMs 内没人决定 ⇒ 裁决者必须被释放（否则旧档挂在被阻塞的
    // product_submit 上，既不结算也不释放，是最坏的挂起形态）。
    const timer = setTimeout(() => {
      const live = this.handoffs.get(req.childId)
      if (live !== held || held.redeemed) return // 已被 agent_failover / close 兑现（幂等）
      // v1.12.35：超时回调同样二次自检——等待期内父代理可能已关闭该 child/作废该任务。
      // 此时绝不能自动派替补（否则 close 后约 90s 会冒出第二个同任务线程）。
      const cancelled = this.#handoffCancelled(held)
      if (cancelled) {
        // v1.12.35：exhausted 语义（不是 timedOut）——任务已被关闭，不得引导主代理再调
        // agent_failover。日志留痕便于排障。
        this.#log({
          kind: 'failover',
          agentId: held.agentId,
          agentName: this.registry.get(held.agentId)?.name ?? held.agentId,
          childId: req.childId,
          taskLabel: this.activeChildren.get(req.childId)?.taskLabel ?? '',
          parentSessionId: held.parentSessionId ?? null,
          ok: false,
          note: `超时自动换档已取消: ${cancelled}`,
        })
        this.#settleHandoff(req.childId, {
          handedOff: false,
          exhausted: true,
          cancelled: true,
          message: `换档已取消: ${cancelled}`,
        }, held)
        return
      }
      if (willAuto) {
        // 与手动路径【同一个执行体】：抢同一个 claim，抢不到就是别人已经接了。
        this.handoff(req.childId, { trigger: 'auto-timeout' }).catch((err) => {
          const msg = String(err?.message ?? err)
          // v1.12.35：取消是预期结果（close 恰好落在 start 期间），已由 #runHandoff 记日志
          if (msg.includes('换档已取消')) return
          console.error(`[dsh-agent-dispatch] 超时自动换档失败: ${msg}`)
        })
        return
      }
      // notify：作废 rendezvous（释放旧档的工具阻塞）并给出自解释的失败信息
      this.#settleHandoff(req.childId, {
        handedOff: false,
        timedOut: true,
        summary: this.#chainFailureSummary(held.attempts).replace(/^；/, ''),
        message: `主代理在 ${this.notifyWaitMs}ms 内未调用 agent_failover，failoverMode=notify 不自动换档`,
      })
    }, this.notifyWaitMs)
    timer.unref?.()

    return held.promise.finally(() => { clearTimeout(timer) })
  }

  /**
   * v1.11.24：主代理显式换档入口（`agent_failover` 工具调用它）。
   *
   * 【只接一个 childId】：原任务原文、agentId、失败档 provider、下一档 route、已试列表、
   * 错误轨迹全部由编排层从 `activeChildren` / `handoffs` 自查——主代理传不进来，
   * 也就传不错（避免模型编错 provider/model 导致换到不该换的档）。
   *
   * 【幂等 / 原子性】不写自己的换档逻辑，只**加入**既有的 claim：三条路径（手动 /
   * 超时自动 / auto 立即）全部经过 `#claimHandoff` 的同步 `has → set → run` 块。
   * 重复调用返回同一条 `record.run` ⇒ 同一 `newChildId`、只产生一条新 dispatch。
   *
   * 【三件事一次做完】interrupt 旧档 → 派同级替补 → 兑现 rendezvous（详见
   * `#runHandoff`）。调用方**不需要**再单独调 `interrupt_agent`：宿主调度器即使
   * abort 也会等 in-flight 工具 settle，`interrupt_agent` 解不开被阻塞的
   * `product_submit`；真正的释放是本插件显式兑现那条 promise。
   *
   * @param {string} childId 收到换档信号、且仍暂停等待的那个失败档
   * @param {{parentAgent?: object, trigger?: string}} [opts]
   */
  async handoff(childId, { parentAgent = null, trigger = 'agent_failover' } = {}) {
    if (!childId) throw new Error('agent_failover 需要 childId（收到换档信号的那条子代理 id）')
    // 同步 claim 闸门：本行之前不得有任何 await
    const existing = this.handoffs.get(childId)
    if (existing) {
      if (parentAgent && parentAgent?.session?.id !== existing.parentSessionId) {
        throw new Error(`子代理 ${childId} 不属于当前会话，无法交接换档`)
      }
      // v1.12.35：公共入口二次自检——已关闭/已作废的任务不得因一次迟到的手动调用复活。
      // 必须 throw（与下方 #handoffRefusalReason 拒绝路径一致）：agent_failover 的
      // output schema 是 additionalProperties:false + 必填换档字段，返回 cancelled 对象
      // 会触发宿主 ToolOutputError INVALID_TOOL_OUTPUT。
      const cancelled = this.#handoffCancelled(existing)
      if (cancelled) {
        this.#settleHandoff(childId, {
          handedOff: false,
          exhausted: true,
          cancelled: true,
          message: `换档已取消: ${cancelled}`,
        }, existing)
        throw new Error(`换档已取消: ${cancelled}`)
      }
      const claimed = this.#claimHandoff(childId, null, trigger)
      return this.#awaitHandoffRun(claimed.record.run)
    }
    // 已完成过的换档：返回同一条结果（模型自愈重试），绝不再派第二个替补
    const done = this.handoffsDone.get(childId)
    if (done) {
      if (parentAgent && parentAgent?.session?.id !== done.parentSessionId) {
        throw new Error(`子代理 ${childId} 不属于当前会话，无法交接换档`)
      }
      return done.result
    }
    throw new Error(this.#handoffRefusalReason(childId, parentAgent))
  }

  /**
   * v1.11.24：`agent_failover` 被拒时的**自解释**原因（主代理需要据此决定下一步）。
   * @param {string} childId
   * @param {object|null} parentAgent
   * @returns {string}
   */
  #handoffRefusalReason(childId, parentAgent) {
    const entry = this.activeChildren.get(childId)
    if (!entry) {
      return `子代理 ${childId} 不在本插件的活跃映射中（已结算或已关闭），无法换档。`
    }
    if (parentAgent && parentAgent?.session?.id !== entry.parentSessionId) {
      return `子代理 ${childId} 不属于当前会话，无法交接换档。`
    }
    // v1.12.35：已关闭/已完成的任务不再换档，给出比"没有待交接请求"更准确的原因
    if (blockedByTaskState(entry, this)) {
      return `子代理 ${childId} 已被父代理关闭（任务已作废）或任务已完成，不会再有换档。`
    }
    if (this.failoverMode === 'auto') {
      return `failoverMode=auto（全自动换档）：失败档不会停下来等主代理决定，无需调用 agent_failover。`
    }
    if (!this.#nextRoute(entry)) {
      return `失败档 ${childId}（${entry.provider}）之后没有可用档位：routes 剩余档位全部处于冷却中、已试过，或本档已是末档。`
    }
    return `子代理 ${childId} 当前没有待交接的换档请求：只有收到换档信号、且仍暂停等待的失败档才可交接`
      + `（failoverMode=${this.failoverMode}，该档可能已结算或未被编排层接管）。`
  }

  /**
   * v1.11.24：某 child 当前是否有待交接的换档请求（供工具出参/排障用）。
   * @param {string} childId
   * @returns {boolean}
   */
  hasPendingHandoff(childId) {
    const record = this.handoffs.get(childId)
    return !!record && !record.redeemed
  }

  /**
   * P2：判断某失败 child 是否满足"自动换档重试"条件——
   *   1) 有 provider（routes 内）；
   *   2) routes 中该 provider 之后存在【未冷却、且本链未试过】的档位；
   *   3) 已换档次数未超过 routes 总档数（防无限循环）。
   * 注意：换档目标是"之后的档位"，不回头（deveco 失败 → 试 opencode/deepseek；
   * 冷却期内的档位跳过，全冷却则不再自动换档，等上层决策）。
   * v1.11.10：不再要求 entry.acpMode——非 ACP 档（宿主 spawn / LLM 路由）同样参与换档；
   * 末档与次数上限由下方 idx/failoverCount 判定兜底。
   * @param {object} entry activeChildren 条目（含 provider/acpMode/failoverCount/task）
   */
  #canFailover(entry) {
    if (!entry || !entry.provider || !entry.task) return false
    // v1.12.35（终审第四轮 Blocker）：父代理显式 close 过的 entry 永不再换档。
    // 不依赖任务 key —— 同会话重派新代际会清理 supersededKeys，但旧 entry 的
    // closedByParent 是物理事实，旧 child 稍后失败时不能再派第三条线程。
    if (entry.closedByParent) return false
    // 第四轮：父代理已重派同任务（新代际）⇒ 旧代际一律不再换档
    if (this.#supersededByNewGeneration(entry)) return false
    // v1.11.24：同任务去重——有活跃兄弟在跑则跳过自动重试。
    // 换档替补是主代理的直接子级，会正常 byAgent.set + #registerActiveTask，
    // 所以"替补已就位"天然构成这道闸（双保险之一）。
    // v1.12.34：完成/作废自检——任务已成功、或父级已显式放弃，绝不换档重跑。
    // 根因（现场实证）：旧实现只查 dedupKey 的活跃兄弟；父代理一旦改写措辞，
    // 同任务就算成新任务，去重与换档闸同时失效（同一任务两小时被派 37 次）。
    if (blockedByTaskState(entry, this)) return false
    const dedupK = dedupKey(entry.agentId, entry.task)
    const key = dedupK
    const siblings = this.activeTasks.get(key)
    if (siblings && siblings.size > 0) {
      // 排除自身（onChildEnd 尚未注销）。
      // v1.12.36【终审 Blocker 2】：`activeTasks` 键不含父会话作用域——只把**同一父会话**
      // 的线程算作"同任务活跃兄弟"。另一会话跑同 Agent + 同文本任务时，旧实现会
      // 误判本任务"已有兄弟"而无故跳过换档（跨会话隔离见 v1.12.35）。
      const wantScope = sessionScope(entry.parentSessionId ?? null)
      const others = [...siblings].filter((cid) => {
        if (cid === entry.childId) return false
        const other = this.activeChildren.get(cid)
        return !!other && sessionScope(other.parentSessionId ?? null) === wantScope
      })
      if (others.length > 0) return false
    }
    return this.#nextRoute(entry) !== null
  }

  /**
   * v1.11.24：某 child 是否持有**未决**的换档 rendezvous（claim 未被兑现）。
   * @param {string} childId
   * @returns {boolean}
   */
  #hasLiveClaim(childId) {
    const record = this.handoffs.get(childId)
    return !!record && !record.redeemed
  }

  /**
   * v1.11.22：换档链的下一档（唯一决策点，#canFailover / #retryOnChildFailure 共用）。
   * 规则：本档之后、未冷却、且本链尚未试过；末档/次数上限/全冷却一律 null（= 链走完）。
   *
   * @param {object} entry
   * @returns {object|null} route 对象，或 null
   */
  #nextRoute(entry) {
    const routes = this.registry.resolveRoutes(entry.agentId)
    if (!routes || routes.length < 2) return null
    const idx = routes.findIndex((r) => r && r.provider === entry.provider)
    if (idx < 0 || idx >= routes.length - 1) return null // 已是最末档，无后续可换
    const tries = entry.failoverCount ?? 0
    if (tries >= routes.length - 1) return null // 换档次数上限（链长度-1）
    const tried = new Set(Array.isArray(entry.failoverTried) ? entry.failoverTried : [])
    return routes.slice(idx + 1)
      .find((r) => r && !tried.has(r.provider) && !this.health.isCooling(entry.agentId, r.provider)) ?? null
  }

  /**
   * v1.11.10：失败后【未自动换档】的原因诊断——只用于失败信息回传，不改变换档决策
   * （决策仍由 #canFailover 独家负责；本方法不得被用作 gate）。
   * @param {object} entry activeChildren 条目
   * @returns {string} '' 表示无需说明；否则返回以"；自动换档已停止: "开头的说明
   */
  #failoverBlockReason(entry) {
    if (!entry || !entry.provider) return ''
    if (entry.nested) return '' // v1.11.24 保留：孙代形态已移除，此分支实际不可达（占位语义）
    // v1.12.35：任务已被父代理关闭（作废）或已完成 ⇒ 原因必须准确，
    // 不能误报成"同任务已有活跃兄弟线程"（旧实现在这里给出的是错误的去重原因）。
    if (blockedByTaskState(entry, this)) return '；自动换档已停止: 任务已被父代理关闭（作废）或已完成，不再换档'
    // v1.11.23：回合内链已接管过 → 说明这次失败【已经】被一条链处理过（成功或链走完），
    // 回合外不得原样重来一遍。给出明确原因，别让上层误以为"路由链还没试完"。
    if (entry.inTurnChain) return '；自动换档已停止: 本回合内已由换档链路处理过（显式或超时自动），不重复重试'
    const routes = this.registry.resolveRoutes(entry.agentId)
    if (!routes || routes.length < 2) return '' // 单档/无档：本就没有 fallback 链，无需提示
    const idx = routes.findIndex((r) => r && r.provider === entry.provider)
    if (idx < 0) return ''
    if (idx >= routes.length - 1) return '；自动换档已停止: 当前已是最末档，无后续路由'
    if ((entry.failoverCount ?? 0) >= routes.length - 1) return '；自动换档已停止: 本次任务换档次数已达上限'
    const nextReady = routes.slice(idx + 1).some((r) => r && !this.health.isCooling(entry.agentId, r.provider))
    if (!nextReady) return '；自动换档已停止: 后续档位全部处于冷却中（60s×3ⁿ，上限 600s），需等待冷却或人工改派'
    return '；自动换档已停止: 同任务已有活跃兄弟线程（去重跳过）'
  }

  #registerActiveTask(childId, agentId, task) {
    const key = dedupKey(agentId, task)
    let set = this.activeTasks.get(key)
    if (!set) { set = new Set(); this.activeTasks.set(key, set) }
    set.add(childId)
  }

  #unregisterActiveTask(childId, agentId, task) {
    if (!task) return
    const key = dedupKey(agentId, task)
    const set = this.activeTasks.get(key)
    if (!set) return
    set.delete(childId)
    if (set.size === 0) this.activeTasks.delete(key)
  }

  /**
   * v1.12.34：任务 key —— 优先用父代理显式给的幂等键，否则退回任务全文哈希。
   * 换档链沿用同一 key（failover 复用同一任务文本），因此两种来源都成立。
   */
  #taskKeyOf(agentId, task, idempotencyKey) {
    return taskKeyOf(agentId, task, idempotencyKey)
  }

  /** v1.12.35：手动派发开启新代际，返回该任务 key 的新序号。 */
  #bumpTaskGeneration(agentId, task, idempotencyKey, parentSessionId = null) {
    const keys = [this.#taskKeyOf(agentId, task, null)]
    if (idempotencyKey) keys.push(this.#taskKeyOf(agentId, task, idempotencyKey))
    let gen = 0
    for (const k of keys) {
      if (!k) continue
      const sk = sessionScopedKey(parentSessionId, k)
      const next = (this.taskGenerations.get(sk) ?? 0) + 1
      this.taskGenerations.set(sk, next)
      if (next > gen) gen = next
    }
    return gen
  }

  /** v1.12.35：当前代际（换档替补沿用，不自增）。 */
  #currentTaskGeneration(agentId, task, idempotencyKey, parentSessionId = null) {
    const keys = [this.#taskKeyOf(agentId, task, null)]
    if (idempotencyKey) keys.push(this.#taskKeyOf(agentId, task, idempotencyKey))
    let gen = 0
    for (const k of keys) {
      if (!k) continue
      const cur = this.taskGenerations.get(sessionScopedKey(parentSessionId, k)) ?? 0
      if (cur > gen) gen = cur
    }
    return gen
  }

  /** v1.12.35：该 entry 是否已被同任务的新代际取代。 */
  #supersededByNewGeneration(entry) {
    if (!entry || entry.generation == null) return false
    return this.#currentTaskGeneration(entry.agentId, entry.task, entry.idempotencyKey ?? null, entry.parentSessionId ?? null) > entry.generation
  }

  /**
   * v1.12.36（方案3）：记录/更新幂等键的换档态。
   * @param {object} record #createHandoffRecord / #runHandoff 的换档记录
   * @param {{state?: 'pending'|'done', newChildId?: string|null}} patch
   */
  #trackFailoverKey(record, patch = {}) {
    const idemKey = record?.idempotencyKey
    if (!idemKey) return
    const scoped = sessionScopedKey(record.parentSessionId ?? null, idemKey)
    this.failoverByKey.set(scoped, {
      childId: record.childId,
      newChildId: patch.newChildId ?? record.newChildId ?? null,
      state: patch.state ?? 'pending',
      parentSessionId: record.parentSessionId ?? null,
    })
  }

  /**
   * v1.12.36【终审 Major 1】：在 `await dispatch()` **之前**同步登记"正在为失败档派替补"。
   * 之后 followup / 定向续聊 / 同 key 重派 / 手动新派发都能在 start 窗口内看到它。
   *
   * @param {string} failedChildId
   * @param {{parentSessionId?: string|null, agentId?: string|null, task?: string|null,
   *          idempotencyKey?: string|null}} meta
   * @returns {{failedChildId: string, promise: Promise<object>, resolve: Function}}
   */
  #beginReplacementIntent(failedChildId, { parentSessionId = null, agentId = null, task = null, idempotencyKey = null } = {}) {
    let resolve = null
    const promise = new Promise((r) => { resolve = r })
    const intent = {
      failedChildId,
      parentSessionId: parentSessionId ?? null,
      agentId: agentId ?? null,
      task: task ?? null,
      idempotencyKey: idempotencyKey ?? null,
      replacementChildId: null,
      settled: false,
      failed: false,
      promise,
      resolve,
    }
    this.replacementsInFlight.set(failedChildId, intent)
    // 同步转 pending：同 key 重派在 start 窗口内也只能等待这条意图，不得新建。
    if (intent.idempotencyKey) {
      this.#trackFailoverKey(
        { childId: failedChildId, idempotencyKey: intent.idempotencyKey, parentSessionId: intent.parentSessionId },
        { state: 'pending', newChildId: null },
      )
    }
    return intent
  }

  /**
   * v1.12.36【终审 Major 1】：派发结束（成功拿到替补 id / 明确失败）后结算意图。
   * 意图只覆盖 start 窗口；替补一旦登记进 activeChildren，后续由 `#liveHopFor` /
   * `#findLiveSibling` / 换档索引接管。
   *
   * @param {object|null} intent
   * @param {string|null} replacementChildId
   * @param {{failed?: boolean}} [opts]
   */
  #settleReplacementIntent(intent, replacementChildId = null, { failed = false } = {}) {
    if (!intent) return
    intent.settled = true
    intent.replacementChildId = replacementChildId ?? null
    intent.failed = !!failed
    if (this.replacementsInFlight.get(intent.failedChildId) === intent) {
      this.replacementsInFlight.delete(intent.failedChildId)
    }
    intent.resolve(intent)
  }

  /** v1.12.36：清除任何指向该 child（失败档或替补）的换档密钥记录。 */
  #forgetFailoverKey(childId) {
    if (!childId) return
    for (const [key, fo] of [...this.failoverByKey]) {
      if (fo?.childId === childId || fo?.newChildId === childId) this.failoverByKey.delete(key)
    }
  }

  /**
   * v1.12.36（方案3）：同幂等键重派时的换档命中解析。
   *
   * 三种形态：
   *   - `done`：替补已创建 ⇒ 直接返回替补 childId（不新建）；
   *   - `pending` 且执行体已启动 ⇒ await 同一条 claim 的 promise，再返回新 childId；
   *   - `pending` 但仍在等父级决定（notify / start:false）⇒ 只返回提示
   *     （让父级走 `agent_failover` / `agent_children`），既不新建第三个线程，
   *     也不替父级做换档决定。
   *
   * @returns {Promise<object|null>} 命中返回与 dispatch 同形的去重结果；null = 照常派发
   */
  async #resolveIdemFailover(agent, idemKey, parentSessionId, taskLabel) {
    if (!idemKey) return null
    const scoped = sessionScopedKey(parentSessionId, idemKey)
    const fo = this.failoverByKey.get(scoped)
    if (!fo) return null
    if (fo.state === 'done' && fo.newChildId) {
      // v1.12.36【终审 Blocker 1】：`done` 只是"替补曾成功创建"，不代表它现在还有效。
      // 替补随后失败/完成时 onChildEnd 会清索引（#settleHandoff），但索引清理与结算
      // 之间、或历史遗留记录仍可能指向一条**已死且未完成**的线程。只有下面两种情形
      // 才允许短路，否则必须让同 key 重派正常新建（README：末档失败后允许显式重派）：
      //   · 替补仍在 activeChildren（活着，能处理同一任务）；
      //   · 该幂等键在 idemIndex 里已是 done（任务确实成功完成）。
      // 旧实现只看 `state==='done' && newChildId` ⇒ 整条链失败后同 key 重派被吞并
      // 返回 "替补 child-N 正在处理同一任务" 的假成功。
      const alive = this.activeChildren.has(fo.newChildId)
      const keyDone = this.idemIndex.get(sessionScopedKey(parentSessionId, idemKey))?.state === 'done'
      if (alive || keyDone) {
        return this.#dedupedFailoverResult(agent, idemKey, taskLabel, fo.newChildId, fo.childId, '已完成换档')
      }
      this.#forgetFailoverKey(fo.childId || fo.newChildId)
      return null
    }
    if (fo.state !== 'pending') return null
    // v1.12.36【终审 Major 1】：兜底换档（#retryOnChildFailure）没有 handoffs claim，
    // 只有 in-flight 意图。必须 await 同一条意图，绝不能落回新建第三条线程。
    const intent = this.replacementsInFlight.get(fo.childId)
    if (intent && !intent.settled) {
      try { await intent.promise } catch { /* 防御性：resolve-only */ }
      const replacement = intent.replacementChildId
      if (replacement && this.activeChildren.has(replacement)) {
        return this.#dedupedFailoverResult(agent, idemKey, taskLabel, replacement, fo.childId, '已完成换档')
      }
      // 替补派发失败/被取消/已回收 ⇒ 交回正常派发（父级显式重派仍可工作）
      if (intent.failed) {
        this.#forgetFailoverKey(fo.childId)
        return null
      }
    }
    const record = this.handoffs.get(fo.childId)
    // 索引指向的 claim 已消失且没有转成 done（例如遗留失败）⇒ 让它失效，走正常派发。
    if (!record || record.redeemed) {
      this.#forgetFailoverKey(fo.childId)
      return null
    }
    if (!record.run) {
      // notify：还在等父级决定。绝不能顺手派新线程（那正是事故里的第三条线程）。
      return {
        agentId: agent.id,
        agentName: agent.name,
        childId: record.childId,
        taskLabel: `[已去重·换档待决] ${taskLabel}`,
        output: `幂等键「${idemKey}」的旧线程 ${record.childId} 已失败，换档待决：换档请求正在等待父级决定（尚未派替补）。`
          + `本次未新建线程；请调用 agent_failover({ childId: "${record.childId}" }) 完成换档，或用 agent_children 查看状态。`,
        ok: true,
        deduped: true,
      }
    }
    // 执行体已启动：等同一条 claim 兑现（绝不会产生第二份替补）
    try { await record.promise } catch { /* promise 只 resolve；防御性吞掉 */ }
    const after = this.failoverByKey.get(scoped)
    if (after?.state === 'done' && after.newChildId) {
      return this.#dedupedFailoverResult(agent, idemKey, taskLabel, after.newChildId, after.childId, '已完成换档')
    }
    // 换档失败/取消且没有替补 ⇒ 交回正常派发（父级显式重派仍可工作）
    return null
  }

  /** v1.12.36：换档命中的统一去重出参。 */
  #dedupedFailoverResult(agent, idemKey, taskLabel, newChildId, failedChildId, stateLabel) {
    return {
      agentId: agent.id,
      agentName: agent.name,
      childId: newChildId,
      taskLabel: `[已去重·换档替补] ${taskLabel}`,
      output: `幂等键「${idemKey}」的旧线程 ${failedChildId} 已失败，${stateLabel}：替补 ${newChildId} 正在处理同一任务。`
        + '本次未重复派发；如需追问请用 send_message 与替补对话，或用 agent_children 查看状态。',
      ok: true,
      deduped: true,
    }
  }

  /** v1.12.36：按失败档 childId 查其替补（换档索引兜底）。 */
  #findReplacementByFailedChild(childId) {
    if (!childId) return null
    for (const fo of this.failoverByKey.values()) {
      if (fo?.childId === childId && fo.newChildId) return fo.newChildId
    }
    return null
  }

  /**
   * v1.12.36【终审 Major 1】：同一任务是否已有**已登记**的自动换档替补。
   *
   * 时序窗口：替补的 `await dispatch()` 已返回并进入 `activeChildren`，但父级手里
   * 还握着旧 childId 又手动重派同任务文本。此时自动路径的单边 post-check 已经跑完了，
   * `#findLiveSibling` 看不到"未来"的新线程，只能由**手动新派发入口**反向查询：
   * 靠 `chainRootId !== childId && failoverCount > 0` 识别自动替补（手动新派发的
   * `chainRootId` 恒为自身）。
   *
   * 注意：**不能**在这里 await in-flight 意图。替补还在 `startContinuable` 内时，
   * 手动派发应当照常受理，再由替补返回后的活兄弟复核回收它自己（两向复核的另一半）；
   * 在这里阻塞会和慢 start 互相等待。
   *
   * 只处理同父会话（跨会话同任务互不影响，见 v1.12.35）与非换档派发入口。
   *
   * @param {string} agentId
   * @param {string} task
   * @param {string|null} parentSessionId
   * @param {string[]} [exclude]
   * @returns {string|null} 命中的替补 childId；null = 照常派发
   */
  #findLiveReplacement(agentId, task, parentSessionId, exclude = []) {
    if (!task) return null
    const wantScope = sessionScope(parentSessionId ?? null)
    const excluded = new Set(exclude.filter(Boolean))
    const set = this.activeTasks.get(dedupKey(agentId, task))
    if (!set || set.size === 0) return null
    for (const cid of set) {
      if (excluded.has(cid)) continue
      const entry = this.activeChildren.get(cid)
      if (!entry) continue
      if (sessionScope(entry.parentSessionId ?? null) !== wantScope) continue
      if (!entry.chainRootId || entry.chainRootId === entry.childId) continue
      if (!(entry.failoverCount > 0)) continue
      return cid
    }
    return null
  }

  /**
   * v1.12.36（方案3）：同任务文本下除给定 child 外的活跃兄弟（用于兜底派发后复核）。
   *
   * v1.12.36【终审 Blocker 2】：`activeTasks` 的键只有 `dedupKey(agentId, task)`，
   * **不含父会话作用域** —— 两个父会话同时跑同 Agent + 同文本任务时，另一会话的线程
   * 会被误当成"本会话的活跃兄弟"，导致本会话主动 interrupt 并回收自己的合法替补
   * （破坏 v1.12.35「跨会话同名任务互不影响」）。命中前必须校验 parentSessionId。
   *
   * @param {string} agentId
   * @param {string} task
   * @param {string|null} parentSessionId 本次换档/兜底派发所属的父会话
   * @param {string[]} [exclude]
   * @returns {string|null}
   */
  #findLiveSibling(agentId, task, parentSessionId, exclude = []) {
    if (!task) return null
    const set = this.activeTasks.get(dedupKey(agentId, task))
    if (!set || set.size === 0) return null
    const excluded = new Set(exclude.filter(Boolean))
    const wantScope = sessionScope(parentSessionId ?? null)
    for (const cid of set) {
      if (excluded.has(cid)) continue
      const entry = this.activeChildren.get(cid)
      if (!entry) continue
      if (sessionScope(entry.parentSessionId ?? null) !== wantScope) continue
      return cid
    }
    return null
  }

  /** v1.12.34：登记幂等键 → 当前 child。已有不同 child 时以最新者为代表。 */
  #rememberIdem(idempotencyKey, childId, state, parentSessionId = null) {
    if (!idempotencyKey) return
    this.idemIndex.set(sessionScopedKey(parentSessionId, idempotencyKey), { childId, state, parentSessionId: parentSessionId ?? null })
  }

  /** v1.12.34：把幂等键绑定到具体 child（创建/复用成功后调用），使后续短路能定位到它。 */
  #bindIdemKey(childId, idempotencyKey) {
    if (!childId || !idempotencyKey) return
    const entry = this.activeChildren.get(childId)
    if (entry) entry.idempotencyKey = idempotencyKey
    this.#rememberIdem(idempotencyKey, childId, 'active', entry?.parentSessionId ?? null)
  }

  /** v1.12.34：记录"该 key 已成功完成"，供换档前自检。 */
  #rememberDone(agentId, task, idempotencyKey, childId, parentSessionId = null) {
    const key = this.#taskKeyOf(agentId, task, idempotencyKey)
    if (!key) return
    const pid = parentSessionId ?? this.activeChildren.get(childId)?.parentSessionId ?? null
    const sk = sessionScopedKey(pid, key)
    this.doneKeys.set(sk, childId)
    this.keyParents.set(sk, pid)
    if (idempotencyKey) this.idemIndex.set(sessionScopedKey(pid, idempotencyKey), { childId, state: 'done', parentSessionId: pid })
  }

  /** v1.12.34：父代理显式放弃该任务 → 标记作废，换档链与后续派发都不再复活它。 */
  #markKeySuperseded(entry) {
    if (!entry) return
    // v1.12.35：同时标记文本哈希与幂等键——任一 key 命中都必须阻塞换档
    // （blockedByTaskState 会同时检查两者，这里漏标会造成"换个 key 的换档漏网"）。
    const keys = [this.#taskKeyOf(entry.agentId, entry.task, null)]
    if (entry.idempotencyKey) keys.push(this.#taskKeyOf(entry.agentId, entry.task, entry.idempotencyKey))
    for (const k of keys) {
      if (!k) continue
      const sk = sessionScopedKey(entry.parentSessionId ?? null, k)
      this.supersededKeys.add(sk)
      this.keyParents.set(sk, entry.parentSessionId ?? null)
    }
    if (entry.idempotencyKey) {
      const idemKey = sessionScopedKey(entry.parentSessionId ?? null, entry.idempotencyKey)
      const rec = this.idemIndex.get(idemKey)
      if (!rec || rec.state === 'active') {
        this.idemIndex.set(idemKey, { childId: entry.childId, state: 'superseded', parentSessionId: entry.parentSessionId ?? null })
      }
    }
  }

  /**
   * v1.12.35：一次【被接受的手动派发】开启该任务的新一代 —— 清掉上一代遗留的
   * 作废/完成标记，使新线程在失败时重新拥有换档能力。
   *
   * 背景：`agent_close` 会把任务 key 写进 `supersededKeys`；父代理随后显式重派同一
   * 任务（未带幂等键）时，文本哈希仍留在集合里 ⇒ #canFailover 永远返回 false，
   * 且 #failoverBlockReason 误报"同任务已有活跃兄弟线程"。
   * 语义边界：只在新派发【已被宿主受理】后清理，且只清当前代际的 key；
   * "close 后不得被【自动换档】复活"仍由 dispatch 的 failoverFrom 物理闸保证——
   * 自动路径根本没有机会执行到这里。
   *
   * @param {string} agentId
   * @param {string} task
   * @param {string|null} idempotencyKey
   * @param {string|null} parentSessionId 本次派发的父会话——跨会话同名任务互不影响
   */
  #clearStaleTaskState(agentId, task, idempotencyKey, parentSessionId = null) {
    // v1.12.36（方案3）：被接受的手动派发开启新代际 ⇒ 该幂等键上一代的换档索引作废。
    // （若上一代换档仍在进行，dispatch 的幂等短路根本不会走到这里，所以删除是安全的。）
    if (idempotencyKey) this.failoverByKey.delete(sessionScopedKey(parentSessionId, idempotencyKey))
    const keys = [this.#taskKeyOf(agentId, task, null)]
    if (idempotencyKey) keys.push(this.#taskKeyOf(agentId, task, idempotencyKey))
    const keySet = new Set(keys.filter(Boolean))
    if (keySet.size === 0) return
    const scope = sessionScope(parentSessionId)
    // v1.12.35（终审 Minor 5 / 第三轮 Major）：清 key 的同时作废【同一会话、同一代际】
    // 仍挂着的 pending 换档。跨会话同名任务必须互不影响——A 会话 waiting 时 B 会话
    // 派同名任务，绝不能把 A 的 rendezvous 兑现成 exhausted。
    for (const [cid, rec] of [...this.handoffs.entries()]) {
      if (!rec || rec.redeemed) continue
      // Minor 4：null 会话也按独立作用域比较，绝不因为 parentSessionId==null 就放开全量扫描
      if (sessionScope(rec.parentSessionId ?? null) !== scope) continue
      // 终审 Minor 4：已经开始执行的 handoff 不在这里砍——它由 #runHandoff 的
      // 派发后复核负责回收替补，强行 settle 会造成"结算已 cancelled 但替补存活"。
      if (rec.run) continue
      const e = this.activeChildren.get(cid)
      if (!e) continue
      const ek = new Set([this.#taskKeyOf(e.agentId, e.task, null)])
      if (e.idempotencyKey) ek.add(this.#taskKeyOf(e.agentId, e.task, e.idempotencyKey))
      if (![...ek].some((k) => keySet.has(k))) continue
      this.#settleHandoff(cid, {
        handedOff: false,
        exhausted: true,
        cancelled: true,
        nextProvider: null,
        message: '主代理已重新派发该任务，上一代换档请求作废',
      }, rec)
    }
    // v1.12.35（终审第四轮 Blocker）：旧代际仍有【可运行 entry】的同任务 key 不得清除。
    // 现场链：close 运行中的旧 child（不 interrupt、不删 activeChildren）→ 同会话重派
    // 同任务 → 此处清掉 supersededKeys/doneKeys → 旧 child 稍后失败，key + active 兄弟
    // 双闸都失效 → 又派第三条线程。保留 key 是保守且安全的：旧 entry 活着期间，
    // 自动化换档一律被 blockedByTaskState 挡住（entry.closedByParent 是第二道闸）。
    const keep = new Set()
    for (const e of this.activeChildren.values()) {
      if (!e || !e.closedByParent) continue
      if (sessionScope(e.parentSessionId ?? null) !== scope) continue
      const ek = [this.#taskKeyOf(e.agentId, e.task, null)]
      if (e.idempotencyKey) ek.push(this.#taskKeyOf(e.agentId, e.task, e.idempotencyKey))
      for (const k of ek) if (k && keySet.has(k)) keep.add(k)
    }
    for (const k of keySet) {
      if (keep.has(k)) continue
      const sk = sessionScopedKey(parentSessionId, k)
      // 只清属于本会话（或历史遗留无归属）的 key
      const owner = this.keyParents.get(sk)
      if (owner != null && sessionScope(owner) !== scope) continue
      this.supersededKeys.delete(sk)
      this.doneKeys.delete(sk)
      this.keyParents.delete(sk)
    }
  }

  /**
   * P2：结算后同任务自动换档重试（fire-and-forget，由 onChildEnd 调用）。
   * 取 routes 中失败档之后的第一个未冷却档，用【同一任务文本】重新 dispatch
   * （reuse:'fresh' 强制新建，不撞复用池）；把原 waiters（若有，squad waitResult）
   * 迁移到新 child，使上层在交接完成前不会收到失败。失败档已由 onChildEnd 记入
   * health 冷却，重试新建时 pickRoutes 会自然跳过它。
   *
   * v1.11.24：这是**兜底**路径（无回合内处理器时，例如对接旧版 product-subagents 或
   * failoverInTurn:false）。它与 `#runHandoff` 不共享 claim（此时根本没人发过信号），
   * 因此**必须**自己守住 `inTurnChain` / 未决 rendezvous 两道闸门，否则会在
   * 主代理显式换档之后再自动派第二个替补——两个子代理处理同一任务。
   * `nestedFailover` 由 `!!entry.nested` 改为常量 false：孙代形态已彻底移除。
   */
  async #retryOnChildFailure(childId, entry, reason, norm, trail) {
    // 闸门：换档已被回合内链路（显式或超时自动）接管 ⇒ 这里绝不能再派一个替补
    if (entry.inTurnChain) return
    if (this.#hasLiveClaim(childId)) return
    // v1.12.35：父代理已显式关闭（任务 key 作废）或任务已完成 ⇒ 回合外兜底也不得复活。
    // 用 throw 而不是 return：调用方的 .catch 会兑现 waiter / 裁决通道，避免首档回合
    // 永久挂起；同时让"被关闭"在日志/失败文案里可见。
    // 注（终审第三轮 Minor 7）：正常调用点 onChildEnd 之前已经过 #canFailover 的同一
    // 判定，所以这里是**纯防御**（不可达）；保留是为了未来新增调用点绕过 #canFailover
    // 时仍然安全。start 窗口内的真正自检在下方 await dispatch() 之后。
    if (entry.closedByParent || this.#supersededByNewGeneration(entry) || blockedByTaskState(entry, this)) {
      throw new Error('任务已被父代理关闭（作废）或已完成，自动换档已取消')
    }
    const next = this.#nextRoute(entry)
    if (!next) return
    // 父 agent 必须仍在线上（宿主强制相邻关系；父下线则无法再建 child）
    const agents = this.ctx.get?.('agents')
    const parent = agents?.get?.(entry.parentSessionId)
    if (!parent) return
    const prevErr = norm || reason || ''
    const tries = (entry.failoverCount ?? 0) + 1
    // 同一任务文本（带 failover 前缀说明在 dispatch 内拼装）
    // v1.12.36【终审 Major 1】：在 await 之前同步登记 in-flight 意图——start 窗口内
    // 父级的 followup/定向续聊/同 key 重派/手动新派发都必须看到"本任务正在派替补"。
    const intent = this.#beginReplacementIntent(childId, {
      parentSessionId: entry.parentSessionId ?? null,
      agentId: entry.agentId,
      task: entry.task,
      idempotencyKey: entry.idempotencyKey ?? null,
    })
    let nextChildId = null
    try {
      ({ childId: nextChildId } = await this.dispatch(parent, entry.agentId, entry.task, {
        reuse: 'fresh', // 强制新建：换档必须新 child（新 provider），绝不续聊旧线程
        dedicatedChild: false,
        // v1.11.24：孙代形态已彻底移除——替补一律是主代理的直接子级（depth-1）。
        // 原 `nestedFailover: !!entry.nested`（v1.11.22 的"链内续档继承孙代身份"）改为常量
        // false：activeChildren 里不再存在 nested 条目，替补因此可被主代理双向
        // send_message / agent_children 可见 / interrupt_agent 生效。
        nestedFailover: false,
        chainRootId: entry.chainRootId || childId,
        failoverErrors: Array.isArray(trail) ? trail : entry.failoverErrors,
        viaSquad: entry.viaSquad ?? null,
        squadRunId: entry.squadRunId ?? null,
        stepIndex: entry.stepIndex ?? null,
        totalSteps: entry.totalSteps ?? null,
        waitResult: false, // 不在此处等待——结果走子代理 notice 或原 waiter 迁移
        failoverFrom: entry.provider,
        failoverCount: tries,
        failoverError: prevErr.slice(0, 500),
        failoverTried: entry.failoverTried ?? null, // v1.11.10：换档链去重（防重选已失败档位）
        // v1.12.35：沿用同一任务 key（含显式幂等键），关闭后 dispatch 物理闸可拦截
        idempotencyKey: entry.idempotencyKey ?? null,
      }))
    } catch (err) {
      this.#settleReplacementIntent(intent, null, { failed: true })
      this.#forgetFailoverKey(childId)
      throw err
    }
    // 替补已登记进 activeChildren：意图使命完成，后续交给活兄弟/liveHop/换档索引。
    this.#settleReplacementIntent(intent, nextChildId)
    // v1.12.35（终审 Minor 6）：回合外兜底也要做 M1 类二次自检——start 期间父代理
    // 可能已 close/重派，此刻绝不能留下刚创建的替补。
    if (entry.closedByParent || this.#supersededByNewGeneration(entry) || blockedByTaskState(entry, this)) {
      this.#forgetFailoverKey(childId)
      await this.#abortReplacement(nextChildId, entry.parentSessionId, { previousChildId: childId })
      throw new Error('任务已被父代理关闭（作废）或已完成，自动换档已取消（替补已回收）')
    }
    // v1.12.36（方案3）：兜底派发后活兄弟复核——await 期间父代理可能已用新幂等键
    // 重派同任务文本；命中即回收刚建的替补，不产生并行线程（现场事故的同形复发）。
    const siblingId = this.#findLiveSibling(entry.agentId, entry.task, entry.parentSessionId ?? null, [childId, nextChildId])
    if (siblingId) {
      try {
        await this.#abortReplacement(nextChildId, entry.parentSessionId, { previousChildId: childId })
      } catch (err) {
        console.error(`[dsh-agent-dispatch] 回收兜底换档替补 ${nextChildId} 失败: ${err?.message ?? err}`)
      }
      this.#log({
        kind: 'dispatch',
        agentId: entry.agentId,
        agentName: this.registry.get(entry.agentId)?.name ?? entry.agentId,
        childId: nextChildId,
        taskLabel: entry.taskLabel ?? '',
        parentSessionId: entry.parentSessionId ?? null,
        viaSquad: entry.viaSquad ?? null,
        squadRunId: entry.squadRunId ?? null,
        ok: false,
        note: `兜底换档撤回：同任务已有活跃兄弟 ${siblingId}，替补 ${nextChildId} 已回收`,
      })
      // v1.12.36【终审 Major 1】：意图登记的 pending 换档索引同样要清，否则同 key
      // 重派会命中一个已撤回的 claim。
      this.#forgetFailoverKey(childId)
      throw new Error(`同任务已有活跃兄弟 ${siblingId} 在处理，已回收刚创建的替补 ${nextChildId}，不产生并行线程`)
    }
    // v1.12.36【终审 Medium 3】：兜底路径（#retryOnChildFailure）同样要写换档索引。
    // 旧实现只有 #runHandoff 写 done，混合路径（回合内成功换档后另一档再走兜底）会让
    // failoverByKey 指向**上一跳的死替补**；同 key 重派命中陈旧 done 记录。
    this.#trackFailoverKey(
      { childId, idempotencyKey: entry.idempotencyKey ?? null, parentSessionId: entry.parentSessionId ?? null },
      { state: 'done', newChildId: nextChildId },
    )
    this.#log({
      kind: 'dispatch',
      agentId: entry.agentId,
      agentName: this.registry.get(entry.agentId)?.name ?? entry.agentId,
      childId: nextChildId,
      taskLabel: entry.taskLabel ?? '',
      parentSessionId: entry.parentSessionId ?? null,
      viaSquad: entry.viaSquad ?? null,
      squadRunId: entry.squadRunId ?? null,
      ok: true,
      note: `P2 结算后兜底换档（主代理的直接子级）：${entry.provider} 失败(${reason}) → ${next.provider}（第 ${tries} 次换档）`,
    })
    // P2：failover 新 child 继承池位——原 child 属于复用策略线程（在池中）时，
    // 换档成功的新线程也应入池，使后续延续任务能续聊"成功线程"；原低档线程
    // 留池打保底（keep），供降级/定向续回。
    if (!entry.viaSquad && this.#isInPool(childId)) {
      const reuseKey2 = `${entry.parentSessionId}::${entry.agentId}`
      const nextAcp = !!this.ctx.subagents?.getProvider?.(next.provider)
      const pooledEntry = {
        key: `${reuseKey2}::${nextChildId}`,
        childId: nextChildId,
        agentId: entry.agentId,
        parentSessionId: entry.parentSessionId,
        provider: next.provider,
        acpMode: nextAcp,
        lastUsedAt: Date.now(),
        releaseTimer: null,
        lastTasks: [String(entry.task ?? entry.taskLabel ?? '').slice(0, LAST_TASK_MAX_LEN)],
        // v1.12.35（终审 Minor 6）：池条目快照——close-after-settle 只有池条目可查，
        // 缺 task/idempotencyKey 会让作废标记静默失效。
        task: entry.task ?? null,
        idempotencyKey: entry.idempotencyKey ?? null,
        viaSquad: entry.viaSquad ?? null,
        squadRunId: entry.squadRunId ?? null,
        keep: false,
      }
      this.childPool.set(pooledEntry.key, pooledEntry)
      // 原低档条目保底：标记 keep 防 LRU 立即挤出
      for (const e of this.childPool.values()) {
        if (e.childId === childId) e.keep = true
      }
      this.#evictPool(reuseKey2, pooledEntry.key)
    }
    // 迁移等待者：原 child 的 waiter（若有）挂到新 child 上，链未走完不兑现
    this.#migrateWaiter(childId, nextChildId)
  }

  /**
   * v1.11.24：把 `waiters` 里挂着的旧 child 等待者迁移到换档后的新 child。
   * 由 #retryOnChildFailure（自动链）与 #handoff（主代理显式换档）共用——
   * 两者的语义要求完全一致：链/交接未走完之前，不向主代理释放任何失败信号。
   *
   * @param {string} fromChildId 失败的旧 child
   * @param {string} toChildId   换档后的新 child
   */
  #migrateWaiter(fromChildId, toChildId) {
    const w = this.waiters.get(fromChildId)
    if (!w) return
    this.waiters.delete(fromChildId)
    clearTimeout(w.timer)
    // 重新起计时（沿用 waitTimeoutMs 语义：以换档后的新 child 为起点）
    const waiter = this.waiters.get(toChildId)
    if (waiter) {
      // 新 child 已被并发 dispatch 挂过 waiter（罕见）→ 直接兑现旧的，避免悬挂
      clearTimeout(waiter.timer)
      this.waiters.delete(toChildId)
      w.resolve('（换档重试中，结果由新子代理回传）')
    } else {
      const timer = setTimeout(() => {
        this.waiters.delete(toChildId)
        w.resolve('（等待结果超时）')
      }, 3600000) // 同 #waitFor 默认 1h
      timer.unref?.()
      this.waiters.set(toChildId, { resolve: w.resolve, timer })
    }
  }

  /**
   * P2：从旧低档 child 的池条目构造"前情摘要"（upgrade fall-through 新建时注入）。
   * 池条目无完整对话历史，这里拼最近任务标签与换档说明，让新档 relay child 理解
   * 线程目的。低档 child 仍留池保底，可随时定向续回（历史零丢失）。
   */
  #buildHandoffSummary(pooled) {
    const prevTasks = (pooled?.lastTasks || []).filter(Boolean)
    const taskTail = prevTasks.length > 0 ? prevTasks[prevTasks.length - 1].slice(0, 300) : ''
    const parts = []
    if (taskTail) parts.push(`线程最近任务：${taskTail}`)
    parts.push(`此前该线程由 ${pooled?.provider ?? '原 provider'} 执行（档位低于当前目标）`)
    return `【前情摘要（自动换档续接）】${parts.join('；')}。请基于线程目的继续完成本任务；如与上下文相关，可自行校验后继续。`
  }

  /**
   * v1.5.0：为指定 childId 排空闲释放定时器（若该 child 在复用池中）。
   * 定时器触发时调用宿主 ctx.subagents.drainChildren 释放驻留 Activation——
   * 子代理降为 ready（持久会话保留），下次 sendMessage 冷恢复续聊，上下文不丢。
   * 复用（followup 成功）会取消定时器。idleReleaseMs=0 时关闭自动释放。
   */
  #scheduleReleaseFor(childId) {
    if (this.idleReleaseMs <= 0) return
    for (const pooled of this.childPool.values()) {
      if (pooled.childId !== childId) continue
      if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
      pooled.releaseTimer = setTimeout(() => {
        pooled.releaseTimer = null
        this.#releasePooled(pooled)
      }, this.idleReleaseMs)
      pooled.releaseTimer.unref?.()
      return
    }
  }

  /**
   * v1.5.0：释放一个复用池条目的【驻留 Activation】——drainChildren 把驻留的
   * 子代理 Agent 交给宿主回收（内存/注册表槽位释放），子代理降为 ready。
   * 注意：池条目【保留】——ready 子代理的持久会话还在，后续 sendMessage 会
   * 自动冷恢复（上下文不丢），这正是"复用 + 回收"共存的关键。
   * 父 agent 已不在线（会话已结束）时不再调用 drainChildren：宿主在父级
   * teardown 时已递归回收整个 lineage，这里只清插件侧状态。
   */
  async #releasePooled(pooled) {
    if (this.childPool.get(pooled.key) !== pooled) return
    if (pooled.releaseTimer) { clearTimeout(pooled.releaseTimer); pooled.releaseTimer = null }
    if (this.byAgent.get(pooled.agentId) === pooled.childId) this.byAgent.delete(pooled.agentId)
    if (this.activeChildren.has(pooled.childId)) return // 释放瞬间又被复用/运行中，让位
    await this.#drainChild(pooled.parentSessionId, pooled.childId)
    // 幂等 drain：无论驻留是否仍在，都算完成一次回收（ready 态为 no-op）
    console.log(`[dsh-agent-dispatch] 已释放空闲子代理 ${pooled.childId}（${pooled.agentId}）的驻留资源，会话保留可冷恢复复用`)
  }

  /**
   * v1.5.1：多线程 LRU 淘汰——同 (父会话, Agent) 的池条目超过 POOL_CAP 时，
   * 淘汰最近使用时间最旧的条目（清除其释放定时器）。被淘汰 child 失去复用资格；
   * v1.5.2：淘汰即回收——不在运行中的被淘汰 child 立即 drain 驻留资源
   *（in-process 中继 agent 即刻释放；ACP 后台进程仍由 product-subagents 的
   * idleTimeoutMs 收尾；宿主 settled 也会自动回收驻留）。
   * @param {string} reuseKey ${parentSessionId}::${agentId}
   * @param {string} keepKey  本次新登记的 entryKey（不参与淘汰）
   */
  #evictPool(reuseKey, keepKey) {
    const sameKey = [...this.childPool.values()].filter((e) => {
      const k = e.key
      return k && k.startsWith(reuseKey + '::') && k !== keepKey
    })
    if (sameKey.length < POOL_CAP) return
    // P2：LRU 淘汰豁免 keep 保底档（upgrade fall-through 时低档 child 打 keep，
    // 防止升级新建瞬间被同 key 淘汰挤出——它是保底，随时可定向续回）
    const droppable = sameKey.filter((e) => !e.keep)
    const pool = droppable.length >= POOL_CAP - 1 ? droppable : sameKey
    pool.sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    const evicted = pool.slice(0, pool.length - POOL_CAP + 1)
    for (const e of evicted) {
      if (e.releaseTimer) clearTimeout(e.releaseTimer)
      this.childPool.delete(e.key)
      if (this.byAgent.get(e.agentId) === e.childId) this.byAgent.delete(e.agentId)
      if (!this.activeChildren.has(e.childId)) {
        // v1.5.2：确定不再复用 → 立即释放驻留（fire-and-forget，失败不阻断淘汰）
        this.#drainChild(e.parentSessionId, e.childId).catch(() => {})
      }
    }
  }

  /**
   * v1.5.2：释放指定子代理的驻留 Activation（drainContinuableChildren）。
   * 幂等：目标已 ready / 父级已下线 / 无公开 API 时安全降级（宿主 settled 自动回收兜底）。
   * ACP 后台进程的回收由 product-subagents 的 idleTimeoutMs 定时器负责，本方法不涉及。
   * @param {string} parentSessionId 委派方（父）会话 id
   * @param {string} childId         子代理会话 id
   */
  async #drainChild(parentSessionId, childId) {
    try {
      const agents = this.ctx.get?.('agents')
      const parent = agents?.get?.(parentSessionId)
      // v1.12.32：宿主 0.2.2-rc.2 **移除**了 drainChildren，改为
      // drainDescendants(parents: readonly Agent[])——但语义换了：它关闭该 root 的
      // admission 并停掉整棵树（closingRoots 只在 root 被 dispose 时清除），是父级
      // teardown 用的，**不能**拿来逐个回收空闲子代理（调用后该父会话再也起不了新 child）。
      // 0.2.2 的宿主改为**结算即回收**：watchLocalSettlement 在该 child 空闲且没有
      // parked input 时直接 close() → handle.dispose() + 释放容量槽（只有仍有排队输入的
      // child 才继续驻留）。因此这一代不需要插件侧回收：能拿到 drainChildren（旧宿主）
      // 就调，拿不到就交给宿主，`ready` 子代理仍可 sendMessage 冷恢复。
      const drain = this.ctx.subagents.drainChildren ?? this.ctx.subagents.drainContinuableChildren
      if (parent && typeof drain === 'function') {
        await drain.call(this.ctx.subagents, parent, [childId])
      }
    } catch (err) {
      // 子代理已消失/父级身份失效：harness 自行处理，忽略
      if (String(err?.message || err).includes('UNAUTHORIZED')) return
      console.error(`[dsh-agent-dispatch] 释放子代理 ${childId} 失败:`, err?.message ?? err)
    }
  }

  /**
   * v1.12.36（方案3）：供 agent_children 行展示的换档态（additive 字段）。
   * @param {string} childId
   * @returns {{failoverPending: boolean, replacementChildId: string|null}}
   */
  #handoffRowState(childId) {
    const record = this.handoffs.get(childId)
    let replacementChildId = record?.newChildId ?? null
    if (!replacementChildId) replacementChildId = this.handoffsDone.get(childId)?.result?.childId ?? null
    if (!replacementChildId) replacementChildId = this.#findReplacementByFailedChild(childId)
    return {
      failoverPending: !!record && !record.redeemed,
      replacementChildId: replacementChildId ?? null,
    }
  }

  /**
   * v1.5.3→v1.5.4：列出当前会话的子代理线程（agent_children 工具）——复用池条目 +
   * 活跃但不在池的 child（fresh 策略/小队专属）+ 已完成但不在池的历史线程
   * （v1.5.4 completedFresh），附最近任务标签与状态。
   * 供主模型挑选定向续聊的 childId（agent_dispatch(childId=...)）。
   * 状态：running = 正在执行任务；idle = 驻留空闲；ready = 仅持久会话
   * （驻留已释放，可冷恢复续聊）。宿主 listChildren 不可用时按活跃映射派生。
   * @param {object} parentAgent 调用方 agent（exec.agent）
   * @param {{agentId?: string}} [opts] 可选按 Agent 过滤
   * @returns {Promise<{children: Array<{childId: string, agentId: string, taskLabels: string[], status: string, failoverPending: boolean, replacementChildId: string|null}>}>}
   */
  async listChildren(parentAgent, { agentId } = {}) {
    const parentSessionId = parentAgent?.session?.id ?? null
    const rows = []
    const seen = new Set()
    // 池条目（含空闲/驻留/已释放的线程视图）
    for (const e of this.childPool.values()) {
      if (e.parentSessionId !== parentSessionId) continue
      if (agentId && e.agentId !== agentId) continue
      seen.add(e.childId)
      rows.push({
        childId: e.childId,
        agentId: e.agentId,
        taskLabels: [...(e.lastTasks || [])].map((t) => summarizeTask(t, 40)),
        status: this.activeChildren.has(e.childId) ? 'running' : 'idle',
        ...this.#handoffRowState(e.childId),
      })
    }
    // 活跃但不在池（fresh 策略 / 小队专属 / 定向续聊补录前）
    for (const a of this.activeChildren.values()) {
      if (a.parentSessionId !== parentSessionId) continue
      if (agentId && a.agentId !== agentId) continue
      if (seen.has(a.childId)) continue
      seen.add(a.childId)
      rows.push({
        childId: a.childId,
        agentId: a.agentId,
        taskLabels: [a.taskLabel || ''],
        status: 'running',
        ...this.#handoffRowState(a.childId),
      })
    }
    // v1.5.4：非复用池已完成线程（fresh 策略/小队专属完成后历史记录）
    for (const h of this.completedFresh.values()) {
      if (h.parentSessionId !== parentSessionId) continue
      if (agentId && h.agentId !== agentId) continue
      if (seen.has(h.childId)) continue
      seen.add(h.childId)
      rows.push({
        childId: h.childId,
        agentId: h.agentId,
        taskLabels: h.taskLabels || [],
        status: 'ready',
        ...this.#handoffRowState(h.childId),
      })
    }
    // 状态细化：宿主驻留性（resident vs persisted-only）
    try {
      const parentSessionId = parentAgent?.session?.id
      if (parentSessionId && rows.length > 0) { // 无行时不必问宿主（省两次目录/会话查询）
        const activity = await this.#residentActivity(parentSessionId, rows.map((r) => r.childId))
        for (const r of rows) {
          if (r.status === 'running') continue // 正在执行：不覆盖
          const a = activity.get(r.childId)
          if (a === undefined) continue // 宿主没报这一条 → 保留派生状态（不得误降级成 ready）
          r.status = a === 'running' ? 'idle' : 'ready'
        }
      }
    } catch { /* 宿主无目录面时保留派生状态 */ }
    rows.sort((a, b) => (a.agentId === b.agentId ? (a.taskLabels[0] || '').localeCompare(b.taskLabels[0] || '') : a.agentId.localeCompare(b.agentId)))
    return { children: rows }
  }

  /**
   * v1.11.21：子代理驻留性（resident vs persisted-only）派生——跨宿主版本取数。
   *
   * 为什么不能只看 listChildren：dsh 0.2.0-rc.1 把「带 activity 的目录行」与
   * 「listChildren 返回的条目」拆成了两个类型——
   *   · `listChildren()` → `SubagentCatalogEntry = { id, createdAt } & { mode, label? }`
   *     ——**没有 activity**；
   *   · 带 `activity: 'running' | 'inactive'` 的是 `SubagentCatalogRow`，只出现在
   *     `listDescendants()` 的 `SubagentListEntry` / `SubagentDescendantListEntry` 上
   *     （`kind === 'child'` 的那一支）。
   * 于是 0.1.x 的 `en.activity === 'running'` 在 0.2 上恒为 `undefined` → 非运行中的
   * 线程被一律报成 `ready`（正确值是 `idle`），静默失真（不报错、不失败）。
   *
   * 三级取数（命中即用，互不覆盖，全部失败则返回空表由调用方保留派生状态）：
   *   ① `listDescendants(rootSessionId)`：条目自带 activity（0.2 的正解）；
   *   ② `listChildren(rootSessionId)` 条目上的 activity（0.1.x 的旧形态，向后兼容）；
   *   ③ `ctx.sessions.get(childId)` 是否存在——与宿主 `listDescendants` 自身推导
   *      activity 的规则同构（`sessions.get(id) === undefined ? 'inactive' : 'running'`）。
   *
   * @param {string} parentSessionId 父会话 id（root 会话）
   * @param {string[]} childIds 需要判定的 child（只对这些做 ③ 级兜底，避免全表扫描）
   * @returns {Promise<Map<string, 'running'|'inactive'>>} 缺项的 child 不在表中
   */
  async #residentActivity(parentSessionId, childIds) {
    const out = new Map()
    const note = (id, activity) => {
      if (typeof id !== 'string' || id === '') return
      if (activity !== 'running' && activity !== 'inactive') return
      if (!out.has(id)) out.set(id, activity)
    }
    const sub = this.ctx.subagents
    // ① 0.2：listDescendants 的目录行带 activity（只认直接子级，本插件的池条目都是直接子代理）
    try {
      if (sub && typeof sub.listDescendants === 'function') {
        const entries = await sub.listDescendants(parentSessionId)
        for (const en of entries || []) {
          if (!en || en.kind !== 'child') continue
          if (en.parentId !== undefined && en.parentId !== parentSessionId) continue
          note(en.id, en.activity)
        }
      }
    } catch { /* 宿主无 listDescendants / 调用失败：走下一级 */ }
    // ② 0.1.x：listChildren 条目上的 activity（0.2 上该字段不存在，note() 自然忽略）
    try {
      if (sub && typeof sub.listChildren === 'function') {
        const entries = await sub.listChildren(parentSessionId)
        for (const en of entries || []) note(en && en.id, en && en.activity)
      }
    } catch { /* 同上 */ }
    // ③ 兜底：会话存储里在册即视为驻留（与宿主 listDescendants 同规则）
    const missing = (childIds || []).filter((id) => typeof id === 'string' && id && !out.has(id))
    if (missing.length > 0) {
      try {
        const sessions = this.ctx.get?.('sessions')
        if (sessions && typeof sessions.get === 'function') {
          for (const id of missing) {
            let live = false
            try { live = sessions.get(id) !== undefined } catch { live = false }
            out.set(id, live ? 'running' : 'inactive')
          }
        }
      } catch { /* 无 sessions 服务：保持缺项，调用方保留派生状态 */ }
    }
    return out
  }

  /**
   * v1.5.2→v1.5.4：显式关闭子代理线程（agent_close 工具）——主模型在确认某条线程
   * "不再继续"时调用：立即停止复用（移除池条目、清释放定时器/历史记录）并释放驻留资源。
   * 参数二选一：
   *   - childId：关闭指定子代理（必须在复用池、活跃映射或历史记录中且属于当前会话）；
   *   - agentId：关闭该 Agent 在当前会话的全部闲置子代理（复用池条目 + 历史记录）。
   * 运行中的子代理不打断当前任务：只移除复用资格，任务结束后由宿主 settled /
   * product-subagents idleTimeoutMs 自然回收。
   * ACP 后台进程：本方法释放 in-process 中继 agent；ACP 进程本身仍由
   * product-subagents 的 idleTimeoutMs 定时器收尾（最后一轮 subagent/end 时已启动倒计时）。
   * @param {object} parentAgent 调用方 agent（exec.agent）
   * @param {{childId?: string, agentId?: string}} sel 关闭目标
   * @returns {Promise<{closed: Array<{childId: string, agentId: string, closing: 'drained'|'running', handoffCancelled?: boolean}>}>}
   */
  async closeChild(parentAgent, { childId, agentId } = {}) {
    const parentSessionId = parentAgent?.session?.id ?? null
    const targets = []
    if (childId) {
      const entry = [...this.childPool.values()].find((e) => e.childId === childId)
      if (entry) {
        if (entry.parentSessionId !== parentSessionId) {
          throw new Error(`子代理 ${childId} 不属于当前会话，无法关闭`)
        }
        targets.push(entry)
      } else {
        const active = this.activeChildren.get(childId)
        if (active) {
          if (active.parentSessionId !== parentSessionId) {
            throw new Error(`子代理 ${childId} 不属于当前会话，无法关闭`)
          }
          // v1.12.35（终审 Minor 5）：带上任务快照，close-after-settle 才能正确作废 key
          targets.push({
            key: null, childId, agentId: active.agentId, parentSessionId, releaseTimer: null,
            task: active.task, idempotencyKey: active.idempotencyKey ?? null,
          })
        } else {
          // v1.5.4：也查找 completedFresh 历史记录
          const hist = this.completedFresh.get(childId)
          if (hist) {
            if (hist.parentSessionId !== parentSessionId) {
              throw new Error(`子代理 ${childId} 不属于当前会话，无法关闭`)
            }
            // 展开 hist：task/idempotencyKey/provider/acpMode 都要带过来
            targets.push({ ...hist, key: null, releaseTimer: null, fromHistory: true })
          } else {
            throw new Error(`未找到子代理 ${childId}（不在复用池/活跃映射/历史记录中）`)
          }
        }
      }
    } else if (agentId) {
      const seen = new Set()
      // v1.12.35：按文档语义只关闭【闲置】线程——池里可能同时有运行中的 child
      // （它们在 start 解析时就入池），误关会取消其 pending 换档、改变正在执行的
      // 任务行为。运行中的线程要关请用 childId 精确指定（那是有意的显式动作）。
      for (const e of this.childPool.values()) {
        if (e.agentId !== agentId || e.parentSessionId !== parentSessionId) continue
        if (this.activeChildren.has(e.childId)) continue // 运行中 = 非闲置
        seen.add(e.childId)
        targets.push(e)
      }
      // v1.5.4：也关闭该 Agent 在历史记录中的条目（去重：同一 childId 可能同时在池和活跃映射中）
      for (const h of this.completedFresh.values()) {
        if (h.agentId === agentId && h.parentSessionId === parentSessionId && !seen.has(h.childId)) {
          seen.add(h.childId)
          targets.push({ ...h, key: null, releaseTimer: null, fromHistory: true })
        }
      }
      if (targets.length === 0) {
        throw new Error(`Agent ${agentId} 当前没有可关闭的闲置子代理（运行中的线程请用 childId 精确关闭）`)
      }
    } else {
      throw new Error('agent_close 需要 childId 或 agentId 之一')
    }
    const closed = []
    for (const t of targets) {
      // v1.12.35（终审第四轮 Blocker）：先给仍在运行的 entry 打 per-entry 关闭标记。
      // close 运行中 child 不删 activeChildren（它还在执行），此后它再失败时
      // #canFailover / #retryOnChildFailure / #handoffCancelled 都以它为第一道闸，
      // 与任务 key 是否被新一代清理无关。
      const liveEntry = this.activeChildren.get(t.childId)
      if (liveEntry) liveEntry.closedByParent = true
      // v1.12.34：父代理显式放弃该任务 → 标记作废，换档链与后续同 key 派发都不再复活它。
      // v1.12.35：池条目也带 task/idempotencyKey 快照（close-after-settle 时 activeChildren
      // 已删除，只有池条目可查），否则作废标记会因取不到 key 而静默失效。
      try {
        const snap = liveEntry ?? t
        this.#markKeySuperseded({ childId: t.childId, agentId: snap.agentId ?? t.agentId, task: snap.task, idempotencyKey: snap.idempotencyKey, parentSessionId: snap.parentSessionId ?? t.parentSessionId })
      } catch { /* 标记失败不影响关闭 */ }
      // v1.12.35：显式关闭 = 该任务到此为止——取消其 pending 换档，并兑现 rendezvous。
      // 必须在这里 settle：notify-then-auto 的 90s 定时器依赖 promise 兑现来 clearTimeout
      // （handleSubmitFailoverNotify 的 finally），若只是从表里删记录，旧档会挂在阻塞的
      // product_submit 上；而若连表都不动，定时器到点就会 handoff() 复活已关闭的任务。
      let handoffCancelled = false
      try {
        const pendingHandoff = this.handoffs.get(t.childId)
        if (pendingHandoff && !pendingHandoff.redeemed) {
          handoffCancelled = true
          this.#settleHandoff(t.childId, {
            handedOff: false,
            exhausted: true,
            cancelled: true,
            message: `父代理已关闭子代理 ${t.childId}，换档请求作废`,
          }, pendingHandoff)
        }
      } catch { /* 取消换档失败不影响关闭 */ }
      // v1.12.35：同一 child 的换档备忘随线程关闭一起清理，避免长会话无界累积，
      // 也避免"已关闭线程重复调用 agent_failover 返回旧成功结果"。
      this.handoffsDone.delete(t.childId)
      // v1.12.35（终审 Major 3）：备忘以【失败档】childId 为键，指向替补 childId。
      // 关闭替补后，旧失败档的备忘仍会返回一个已关闭的替补成功结果 —— 必须一并清掉。
      for (const [memoKey, memo] of [...this.handoffsDone]) {
        if (memo?.result?.childId === t.childId) this.handoffsDone.delete(memoKey)
      }
      // v1.12.36（方案3）：关闭线程同时清掉其换档索引（含它作为替补的 done 记录）。
      this.#forgetFailoverKey(t.childId)
      // v1.12.35（终审 Minor 6）：迟到的 submit-failed 不得留在缓冲里等到下一次派发
      this.pendingSubmitFailures.delete(t.childId)
      if (t.key && this.childPool.get(t.key) === t) {
        if (t.releaseTimer) clearTimeout(t.releaseTimer)
        this.childPool.delete(t.key)
        if (this.byAgent.get(t.agentId) === t.childId) {
          // Minor 6：byAgent 还回同 Agent 的存活兄弟；运行中的被关闭线程自己仍是
          // cancel 目标，无兄弟时保留它，只有已回收的才删除索引。
          let sibling = null
          for (const e of this.activeChildren.values()) {
            if (e.agentId === t.agentId && e.childId !== t.childId) { sibling = e.childId; break }
          }
          if (sibling) this.byAgent.set(t.agentId, sibling)
          else if (!this.activeChildren.has(t.childId)) this.byAgent.delete(t.agentId)
        }
      }
      // v1.5.4：也清理 completedFresh 历史记录
      this.completedFresh.delete(t.childId)
      // v1.11.0：同任务去重注销
      const activeEntry = this.activeChildren.get(t.childId)
      if (activeEntry) this.#unregisterActiveTask(t.childId, t.agentId, activeEntry.task)
      const running = this.activeChildren.has(t.childId)
      if (!running) await this.#drainChild(t.parentSessionId, t.childId)
      // v1.11.0(A)：close → emit product-subagents/child-closed 通知远程立即 dispose
      try {
        this.ctx.emit('product-subagents/child-closed', { childId: t.childId, immediate: true })
      } catch { /* 事件发射失败不影响 close 主流程 */ }
      closed.push({ childId: t.childId, agentId: t.agentId, closing: running ? 'running' : 'drained', ...(handoffCancelled ? { handoffCancelled: true } : {}) })
      // v1.12.18：只有真正被回收（非运行中）的 child 才注销 relay 登记——
      // 运行中的 child 只是"不再可复用"，它仍在执行、仍必须是 relay 语义，
      // 此时删登记会当场卸掉它的工具闸（= 本次事故复活）。
      if (!running) relayChildren.delete(t.childId)
      this.#log({
        kind: 'close',
        agentId: t.agentId,
        childId: t.childId,
        parentSessionId,
        closing: running ? 'running' : 'drained',
        ok: true,
        ...(handoffCancelled ? { note: '已取消 pending 换档' } : {}),
      })
    }
    return { closed }
  }

  /**
   * v1.5.0：丢弃一个复用池条目（复用失败/父会话结束/插件卸载）。
   * 注意：丢弃不等于释放驻留——驻留回收仍由 idle 定时器或宿主 lineage 回收负责。
   */
  #dropPool(entryKey, err) {
    const pooled = this.childPool.get(entryKey)
    if (!pooled) return
    if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
    this.childPool.delete(entryKey)
    if (this.byAgent.get(pooled.agentId) === pooled.childId) this.byAgent.delete(pooled.agentId)
    if (err) {
      console.error(`[dsh-agent-dispatch] 复用子代理 ${pooled.childId} 失败，将新建:`, err?.message ?? err)
    }
  }

  /**
   * v1.5.0：父会话结束时清理其全部复用池条目（session/disposed 事件触发）。
   * 宿主在会话/agent teardown 时已递归回收该 lineage 的子代理，这里只清插件侧状态。
   * @param {string} parentSessionId
   */
  purgeParent(parentSessionId) {
    if (!parentSessionId) return
    for (const [key, pooled] of [...this.childPool.entries()]) {
      if (pooled.parentSessionId !== parentSessionId) continue
      if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
      this.childPool.delete(key)
      if (this.byAgent.get(pooled.agentId) === pooled.childId) this.byAgent.delete(pooled.agentId)
    }
    // v1.5.4：也清理该父会话的 completedFresh 历史记录
    for (const [childId, h] of [...this.completedFresh.entries()]) {
      if (h.parentSessionId === parentSessionId) this.completedFresh.delete(childId)
    }
    // v1.11.0：清理该父会话的 activeTasks 去重条目
    for (const [key, set] of [...this.activeTasks.entries()]) {
      for (const cid of [...set]) {
        const entry = this.activeChildren.get(cid)
        if (entry && entry.parentSessionId === parentSessionId) {
          set.delete(cid)
        }
      }
      if (set.size === 0) this.activeTasks.delete(key)
    }
    // v1.11.22：释放该父会话下换档链的裁决通道——父会话没了，首档的 product_submit
    // 不该继续等一条永远不会到来的裁决（宿主 teardown 已把整棵 lineage 拆掉）。
    for (const [childId, entry] of [...this.activeChildren.entries()]) {
      if (entry.parentSessionId !== parentSessionId) continue
      const channel = this.chainOutcomes.get(entry.chainRootId || childId)
      if (channel) {
        this.chainOutcomes.delete(entry.chainRootId || childId)
        channel.resolve({ ok: false, text: '（步骤失败: 父会话已结束，fallback 链中止）', stopReason: 'parent-gone', grade: null, trail: entry.failoverErrors ?? [] })
      }
      // v1.11.24：同理作废该父会话下未决的换档 rendezvous（主代理没了，不会再有决定）
      // v1.12.35：exhausted 语义——父会话已结束，不该再引导调用 agent_failover
      this.#settleHandoff(childId, { handedOff: false, exhausted: true, cancelled: true, message: '父会话已结束，换档请求作废' })
    }
    for (const [childId, memo] of [...this.handoffsDone]) {
      if (memo.parentSessionId === parentSessionId) this.handoffsDone.delete(childId)
    }
    // v1.12.36（方案3）：换档索引同样按会话清理（否则同 key 会拿到已结束会话的替补）。
    for (const [key, fo] of [...this.failoverByKey]) {
      if (fo?.parentSessionId === parentSessionId) this.failoverByKey.delete(key)
    }
    // v1.12.36【终审 Major 1】：in-flight 意图按会话清理（父会话已结束，替补不会再被查询）。
    for (const [failedId, intent] of [...this.replacementsInFlight]) {
      if (intent?.parentSessionId === parentSessionId) this.replacementsInFlight.delete(failedId)
    }
    // v1.12.35（终审第四轮 Major 2）：幂等索引同样按会话清理，否则同 key 会拿到
    // 已结束会话的 child，或误判 done/superseded。
    for (const [idemKey, rec] of [...this.idemIndex.entries()]) {
      if (rec?.parentSessionId === parentSessionId) this.idemIndex.delete(idemKey)
    }
    for (const sk of [...this.taskGenerations.keys()]) {
      if (sk.startsWith(`${sessionScope(parentSessionId)}::`)) this.taskGenerations.delete(sk)
    }
    // v1.12.35：清理该父会话的作废/完成 key 记录（长会话累积；且同一任务文本在
    // 别的会话里不该继承本会话的 close 语义）。
    for (const [key, pid] of [...this.keyParents.entries()]) {
      if (pid !== parentSessionId) continue
      this.supersededKeys.delete(key)
      this.doneKeys.delete(key)
      this.keyParents.delete(key)
    }
    // v1.12.18：注销该父会话下全部 ACP relay child 的登记（否则 relayChildren 只增不减，
    // 而 childId 是 UUID，不会误伤新 child；但长期驻留会持续占用内存并让
    // "父会话已结束"的陈旧 childId 仍被 guard 判为 relay）。
    // 覆盖两处登记来源：复用池条目与活跃映射条目（二者都带 acpMode/parentSessionId）。
    for (const pooled of this.childPool.values()) {
      if (pooled.parentSessionId === parentSessionId && pooled.acpMode) relayChildren.delete(pooled.childId)
    }
    for (const entry of this.activeChildren.values()) {
      if (entry.parentSessionId === parentSessionId && entry.acpMode) relayChildren.delete(entry.childId)
    }
  }

  /**
   * v1.5.0：插件卸载清理——清空全部复用池定时器与映射。
   * 驻留子代理的回收由宿主在插件 scope teardown 时统一处理（continuation drain）。
   */
  dispose() {
    for (const pooled of this.childPool.values()) {
      if (pooled.releaseTimer) clearTimeout(pooled.releaseTimer)
    }
    this.childPool.clear()
    this.completedFresh.clear() // v1.5.4
    this.poolBusy.clear()
    this.activeTasks.clear() // v1.11.0
    this.activeChildren.clear() // v1.11.22：孙代 child 也登记在此，不清会残留引用
    this.chainOutcomes.clear() // v1.11.22：换档链裁决通道
    this.pendingSubmitFailures.clear() // v1.11.22：早到的 submit-failed 缓冲
    this.chainRootOf.clear() // v1.11.22：换档链拓扑索引
    this.chainLiveChild.clear()
    // v1.11.24：作废全部未决 rendezvous——插件卸载后没人再兑现它们，
    // 挂着会让被中断的 product_submit 永远等下去。
    for (const childId of [...this.handoffs.keys()]) {
      this.#settleHandoff(childId, { handedOff: false, exhausted: true, cancelled: true, message: '编排层已卸载，换档请求作废' })
    }
    this.handoffsDone.clear() // v1.11.24：已完成换档备忘
    this.failoverByKey.clear() // v1.12.36（方案3）：幂等键换档索引
    this.replacementsInFlight.clear() // v1.12.36【终审 Major 1】：start 窗口意图表
    this.supersededKeys.clear() // v1.12.35：跨重载不继承作废/完成标记
    this.doneKeys.clear()
    this.keyParents.clear()
    this.taskGenerations.clear()
    // v1.12.18：清空 relay 登记（插件卸载后 guard 也随 scope 一起失效，
    // 但集合是模块级单例，跨重载会残留陈旧 childId，故显式清）
    // v1.12.20：注意这与"补登记"是两个方向、缺一不可——卸载清空防陈旧残留，
    // followup 补登记防"重载/重启后存量 relay child 被续聊时闸消失"（Blocker A/B）。
    // 语义：dispose 后 child 全部作废（宿主的 lineage 已拆）；新建 Dispatcher
    // 实例对**同一个 childId** 续聊时，若账本能判定它是 ACP（池条目/活跃映射/
    // completedFresh 历史上的 acpMode），followup 会重新登记，闸重新生效。
    relayChildren.clear()
  }

  /**
   * v1.5.0：动态 deny 名单——候选名单 ∩（宿主全局已知工具 ∪ 本插件自有工具）。
   * 新宿主 tools.restrict() 在子代理创建窗口内校验名单：未知工具名 loud throw，
   * 静态名单会把"未加载的插件工具名"（如 product_delegate）塞进 restrict 导致
   * 子代理创建直接失败。求交集后剩余名单必然可 restrict；跨插件工具（如
   * product_delegate）即便不在 deny 名单，也会被 index.js 的全局 tools.guard
   * （subagentDepth>=1）执行期拒绝——可见性 + 执行期双保险。
   * @returns {string[]}
   */
  #safeDenyList() {
    const known = new Set()
    try {
      const view = this.ctx.tools?.view?.(undefined)
      if (view?.knownNames) {
        for (const n of view.knownNames) known.add(n)
      } else {
        // v1.12.33：dsh 0.2.3-alpha.3 的 ToolsService **移除了 view(scope)**——
        //   旧名 tools.view(scope).knownNames  →  新名 tools.getAll(scope)（ToolDefinition[]）
        //   中间那层私有 names() 不可用。旧名缺席时这里曾静默退化为空名单，
        //   于是 deny 只剩插件自有工具名，宿主通用委派工具（subagent / workflow / ralph…）
        //   全部漏出名单。本插件是"名单求交集"用法——把宿主未加载的插件工具名塞进
        //   restrict() 会 loud throw 让子代理创建直接失败——所以必须拿到真实注册名。
        // getAll 抛错（root 未选中 / 老宿主无此方法）时仍退化为空名单，执行期守卫兜底。
        const all = this.ctx.tools?.getAll?.(undefined)
        if (Array.isArray(all)) {
          for (const t of all) if (typeof t?.name === 'string') known.add(t.name)
        }
      }
    } catch { /* 老宿主无 view()/getAll()：退化为空名单（执行期守卫兜底） */ }
    for (const n of OWN_TOOL_NAMES) known.add(n)
    return DENY_CANDIDATES.filter((n) => known.has(n))
  }

  /**
   * v1.11.12：ACP provider 目录预检（见 acpConfigNote）。目录读取失败一律降级为
   * 无注记——可观测性是加分项，绝不能反过来影响派发。
   */
  #acpConfigNote(route) {
    if (!this.productCatalog || !route) return null
    try {
      return acpConfigNote(route, this.productCatalog())
    } catch {
      return null
    }
  }

  /**
   * v1.11.21：该档是不是「本该是 ACP 产品代理、但宿主没注册它」。
   *
   * 判据刻意保守（只有两条同时成立才认定）：
   *   ① `ctx.subagents.getProvider(provider)` 未命中 —— 它不可能按 ACP relay 跑；
   *   ② 该 provider 出现在 product-subagents 落盘的 provider-catalog.json 里 ——
   *      说明它**本该**是产品代理，而不是用户随手填的 LLM provider 名。
   * 只满足 ① 不判定：普通 LLM provider（deepseek-official 等）本来就不该在 subagent
   * provider 表里，硬判会把正常档位误沉底。
   *
   * @param {object|null} route
   * @returns {boolean}
   */
  #acpProviderMissing(route) {
    if (!route || typeof route.provider !== 'string' || route.provider === '') return false
    try {
      if (this.ctx.subagents?.getProvider?.(route.provider)) return false
    } catch {
      return false // provider 表查询异常：不做判断（信息不足时不改变策略）
    }
    if (!this.productCatalog) return false
    try {
      const catalog = this.productCatalog()
      return !!(catalog && typeof catalog === 'object' && catalog[route.provider])
    } catch {
      return false
    }
  }

  /**
   * v1.11.21：首次发现某 provider「在 ACP 产品目录里、却未被注册」时吼一声（按 provider 去重）。
   * 这类静默降级过去只有一个间接症状——一次派发连换好几档；把它显式说出来，
   * 用户/排障者能立刻定位到"product-subagents 没装/没适配当前 dsh 版本"。
   *
   * 只告警、**不改变尝试顺序**：曾试过把这类档位沉到末尾，但那样会让换档路径依赖的
   * 「首个候选 == routes[0]」不变式失效（终审在真实代码路径上复现），代价大于收益。
   * @param {string} provider
   */
  #warnAcpProviderMissing(provider) {
    if (!provider || this.acpMissingWarned.has(provider)) return
    this.acpMissingWarned.add(provider)
    console.error(
      `[dsh-agent-dispatch] provider "${provider}" 出现在 ACP 产品目录中，但宿主 ctx.subagents.getProvider() 未注册它：` +
      'dsh-plugin-product-subagents 可能未安装、被 dsh-app-boot 跳过（peerDependencies 不适配当前 dsh 版本）或已卸载。' +
      '本档会被当作 LLM 路由尝试（通常必然失败），该次派发可能因此白烧若干档位；' +
      '请安装/升级该插件后重启 dsh。',
    )
  }

  /**
   * v0.9.38：把 subagent/end 的 lastAssistantMessage 归一化为纯文本。
   * 宿主该字段形态不稳定：字符串 / 消息块数组（[{type:'text',text:'..'},...]）/
   * null。数组若原样透传，下游 .trim() 抛 TypeError（用户现场：agent_dispatch
   * 报 'value.output' is not a declared property、小队步骤卡死）。
   */
  #normOutput(msg) {
    if (msg == null) return null
    if (typeof msg === 'string') return msg
    if (Array.isArray(msg)) {
      const parts = []
      for (const m of msg) {
        if (m == null) continue
        if (typeof m === 'string') { parts.push(m); continue }
        if (typeof m === 'object') {
          const t = m.text ?? m.content ?? m.value
          if (typeof t === 'string') parts.push(t)
        }
      }
      return parts.join('\n') || null
    }
    return String(msg)
  }

  /**
   * v1.5.4：检查 childId 是否在复用池中（用于 onChildEnd 判断是否需要插入
   * completedFresh 历史记录——池内线程由池条目驱动显示，不重复记录）。
   */
  #isInPool(childId) {
    for (const e of this.childPool.values()) {
      if (e.childId === childId) return true
    }
    return false
  }

  /**
   * v1.5.4：淘汰 completedFresh 超限条目（全局 COMPLETED_FRESH_CAP=50），
   * 按 completedAt 降序保留最新的，最旧的被移除。
   */
  #pruneCompletedFresh() {
    if (this.completedFresh.size <= COMPLETED_FRESH_CAP) return
    const entries = [...this.completedFresh.values()].sort((a, b) => a.completedAt - b.completedAt)
    const remove = entries.slice(0, entries.length - COMPLETED_FRESH_CAP)
    for (const e of remove) this.completedFresh.delete(e.childId)
  }

  /**
   * 追加一行决策日志到 dataDir/dispatches.jsonl。
   * 写盘失败不抛：catch 后 console.error，不影响主流程。
   */
  #log(row) {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n'
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.appendFileSync(path.join(this.dataDir, LOG_FILE), line, 'utf8')
    } catch (err) {
      console.error('[dsh-agent-dispatch] 决策日志写盘失败:', err.message)
    }
  }

  /**
   * v0.9.17：写一行小队运行日志（kind:'squad-run'）。
   * start：拓扑快照（步骤+依赖+名称），供历史页重绘执行流图。
   * end：各步终态（status: done/failed/skipped/running/waiting）。
   */
  logSquadRun(row) {
    this.#log(row)
  }

  /**
   * v1.11.23：写一行【集成层诊断】到 dataDir/dispatches.jsonl（行格式与 #log 一致）。
   *
   * 为什么需要：DSH 的 stdout 是 VS Code 终端的 unix socket，不是文件——index.js 里那些
   * `console.error('[dsh-agent-dispatch] …订阅失败…')` 在界面上只看得到一闪而过的终端输出，
   * 进程重启后不留任何痕迹。降级路径（事件总线订阅失败、换档处理器登记失败）恰恰是最需要
   * 事后回溯的，丢进决策日志才能在 dispatches.jsonl 里 grep 出来。
   *
   * @param {object} row 至少含 kind（如 'plugin-warn'）与 message
   */
  logDiagnostic(row) {
    this.#log(row)
  }
}
