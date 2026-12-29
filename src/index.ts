/**
 * dsh-ai-with-u · 角色扮演管理器
 *
 * 定位：聊天走正常 DSH 会话，插件只管「人设插拔 + 管理 + 查看」。
 *
 * 加载时序（全部经读源码核实）：
 *   1. 种子预置卡（幂等，characters/ 存在则不碰）
 *   2. 恢复上次启用态（_active.json）
 *   3. 等 systemPrompt 就绪 → 注册 L0 常驻段 + L1 可空角色段
 *   4. 等 tools 就绪 → 绑定启用/退出钩子，动态挂载 awu_* 工具
 *   5. 等 webServer 就绪 → 注册 /_dsh/ai-with-u/* 面板接口
 *   6. 挂 agent 事件钩子 → 每轮对话后把会话状态写进 session.json
 *
 * 三条服务依赖都用 ctx.inject() 声明式等待，缺哪个就少一个功能，
 * 插件本身不会因宿主裁剪服务而加载失败。
 *
 * 会话写入（本文件的关键职责，修复「session.json 只读不写」）：
 *   - `agent/pre-step`（waterfall）：每轮开始时刷新提示词缓存，让「距上次互动」
 *     用的是磁盘上最新的 last_ts；
 *   - `agent/turn-stopping`（serial）：一轮真正结束时把 turn_count / last_ts /
 *     recent 写进 session.json，再刷新缓存供下一轮组装使用。
 * 必须用 turn-stopping 而不是 pre-step 来计数：pre-step 在工具循环里每步都会触发，
 * 用它计数会把一轮对话算成好几轮。
 * @module dsh-ai-with-u
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import type { Context, Inject } from '@deepseek-ai/cordis'
import type { PromptSection } from '@deepseek-ai/dsh-system-prompt'
import { Store } from './store.js'
import { PromptController } from './prompt.js'
import { createTools, createCardSaveTool } from './tools.js'
import { DistillArm } from './distill.js'
import { buildRoutes, ROUTE_PREFIX } from './web.js'

export const name = 'ai-with-u'

/**
 * 硬依赖只有 systemPrompt —— 没有人设注入，这个插件就失去意义。
 * tools / webServer / agents 走 ctx.get / ctx.inject 可选等待。
 *
 * 类型直接来自宿主真实包（`@deepseek-ai/cordis` 的 `Inject`），所以「写成对象形式」
 * 或「把 mixin 方法当服务名」这两类历史错误现在会在 tsc 阶段直接报错，
 * 而不是等到插件 failed 却不给原因。
 */
export const inject: Inject = ['systemPrompt']

/** 复用宿主 `PromptSection` 的真实形状（name / order / text / interpolate）。 */
type SectionInput = PromptSection

interface AnyCtx {
  systemPrompt: { section: (input: SectionInput) => () => void }
  tools?: { register: (tool: unknown) => () => void }
  webServer?: {
    register: (input: {
      kind: 'exact' | 'prefix'
      path: string
      handler: (req: unknown, res: unknown) => void | Promise<void>
    }) => () => void
  }
  logger?: {
    info: (msg: string, ...args: unknown[]) => void
    warn: (msg: string, ...args: unknown[]) => void
    error: (msg: string, ...args: unknown[]) => void
  }
  /**
   * 读服务但不触发 inject 校验。Cordis 4 的 Context 是 Proxy，访问未在 inject
   * 里声明的服务会直接抛 `cannot get property "x" without inject`，所以可选服务
   * 一律走 ctx.get() 探测。
   *
   * 语义（cordis `reflect.ts` 源码核实）：`get()` 只查 isolate 映射与 store，
   * **不看 inject 声明**；未激活的服务返回 undefined。所以它能用来探测「就绪没」，
   * 但声明式 `ctx.inject([...], cb)` 仍然更稳（宿主会等依赖，不需要轮询）。
   */
  get?: (name: string, strict?: boolean) => unknown
  inject?: (deps: string[], callback: (ctx: AnyCtx) => void | (() => void)) => void
  effect?: (fn: () => (() => void) | void, label?: string) => void
  on?: (name: string, listener: (...args: never[]) => unknown, options?: unknown) => (() => void)
}

/** agent 事件里我们真正用到的字段（宽松类型，宿主换版本也不至于崩）。 */
interface AgentLike {
  id?: string
  session?: SessionLike
}
interface SessionLike {
  id?: string
  /** DSH 0.3 的会话头：`origin: 'subagent'` 标记子代理会话。 */
  header?: { origin?: string; parentSession?: string }
  log?: Array<{ type?: string; seq?: number; data?: unknown }>
  snapshotEvents?: (from?: number, to?: number) => Array<{ type?: string; data?: unknown }>
  events?: Array<{ type?: string; data?: unknown }>
}

interface SubagentsService {
  /** 返回子代理树的根 agent；普通根 agent 返回自身。 */
  rootOf?: (agent: unknown) => unknown
}

interface TurnStoppingPayload { agent?: AgentLike; turn?: number; signal?: AbortSignal }
interface PreStepPayload { agent?: AgentLike; signal?: AbortSignal; turn?: number; step?: number }

function makeLogger(ctx: AnyCtx) {
  const l = ctx.logger
  return {
    info: (m: string, ...a: unknown[]): void => { l?.info(`[ai-with-u] ${m}`, ...a) },
    warn: (m: string, ...a: unknown[]): void => { l?.warn(`[ai-with-u] ${m}`, ...a) },
    error: (m: string, ...a: unknown[]): void => { l?.error(`[ai-with-u] ${m}`, ...a) },
  }
}

/**
 * 从 session 的事件日志里取本轮摘要素材：最后一条用户消息与最后一条模型回复。
 * 事件结构经读 dsh-session 源码核实：user 消息就是 `data` 本身，
 * assistant 消息在 `data.message`，两者的 text 块都是 `{type:'text', text}`。
 */
/** 从一条消息事件里抽纯文本（`data.content` 里所有 text 块拼接）。 */
function textOfMessage(message: unknown): string {
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return ''
      const b = block as { type?: string; text?: unknown }
      return b.type === 'text' && typeof b.text === 'string' ? b.text : ''
    })
    .filter(s => s !== '')
    .join(' ')
    .trim()
}

/** user/message 里真正由用户输入的消息（排除 DSH 注入的 runtime-context 等）。 */
function isHumanUserEvent(data: unknown): boolean {
  const source = (data as { source?: { kind?: unknown } } | null | undefined)?.source
  // 旧自检夹具不带 source：按用户消息处理，保持向后兼容。
  return source === undefined || source.kind === 'user'
}

/** 取会话日志里最近若干条 user / assistant 文本（按时间升序），给世界书做关键词素材。 */
export function extractRecentTexts(session: SessionLike | undefined, limit = 6): string[] {
  if (session === undefined) return []
  let events: Array<{ type?: string; data?: unknown }> = []
  try {
    if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session.log)) events = session.log
    else if (Array.isArray(session.events)) events = session.events
  } catch (error) {
    process.stderr.write(`[ai-with-u] 读取会话事件失败，世界书命中素材为空：${error instanceof Error ? error.message : String(error)}\n`)
    return []
  }
  const texts: string[] = []
  for (let i = events.length - 1; i >= 0 && texts.length < limit; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    let text = ''
    if (event.type === 'user/message' && isHumanUserEvent(event.data)) text = textOfMessage(event.data)
    else if (event.type === 'assistant/message') {
      text = textOfMessage((event.data as { message?: unknown } | undefined)?.message)
    }
    if (text !== '') texts.push(text)
  }
  return texts.reverse()
}

export function extractTurnTexts(session: SessionLike | undefined): { user: string; assistant: string } {
  const empty = { user: '', assistant: '' }
  if (session === undefined) return empty
  let events: Array<{ type?: string; data?: unknown }> = []
  try {
    if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session.log)) events = session.log
    else if (Array.isArray(session.events)) events = session.events
  } catch (error) {
    // 会话日志读不出来时本轮摘要为空是安全的，但原因必须留痕
    process.stderr.write(`[ai-with-u] 读取会话事件失败，本轮摘要留空：${error instanceof Error ? error.message : String(error)}\n`)
    return empty
  }
  // 只取最近一轮（最后一个 turn/start 之后）：工具调用的 assistant 消息可能没有
  // 文本块，不能因此向前翻到上一轮的助手文本；没有 turn/start（旧夹具）时看全部。
  let start = 0
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/start') { start = i + 1; break }
  }
  const textOf = textOfMessage
  let user = ''
  let assistant = ''
  for (let i = events.length - 1; i >= start; i -= 1) {
    const event = events[i]
    if (event === undefined) continue
    if (user === '' && event.type === 'user/message' && isHumanUserEvent(event.data)) user = textOf(event.data)
    else if (assistant === '' && event.type === 'assistant/message') {
      const message = (event.data as { message?: unknown } | undefined)?.message
      assistant = textOf(message)
    }
    if (user !== '' && assistant !== '') break
  }
  return { user, assistant }
}

export function apply(context: Context): () => void {
  // 内部仍用宽松 duck type：服务是可选的、宿主版本会漂移；
  // 入口签名用真实 Context 已经能挡住「apply 形状不对」这类契约错误。
  const ctx = context as unknown as AnyCtx
  const log = makeLogger(ctx)
  const store = new Store()
  const presetRoot = join(dirname(fileURLToPath(import.meta.url)), '..', 'presets')
  const disposers: Array<() => void> = []
  let prompt: PromptController | undefined
  // 卸载标志（⚠️ 2026-11-01 修 H2 竞态）：`apply` 同步返回卸载函数时初始化还没完成，
  // ready 闭包 / 注入回调若在卸载之后才执行，会留下装不回去的半挂载态（段/工具/路由/钩子泄漏，
  // 热重载后出现双份人设）。所有注册路径在动手前都检查它。
  let closed = false

  const getService = <T>(name: string): T | undefined => {
    try { return ctx.get?.(name) as T | undefined } catch { return undefined }
  }

  /** 从 agent 上取会话 id（`agent.session.id` 优先，退 `agent.id`）——会话绑定的唯一键。 */
  const sessionIdOfAgent = (agent: AgentLike | undefined): string | undefined => {
    const fromSession = agent?.session?.id
    if (typeof fromSession === 'string' && fromSession.trim() !== '') return fromSession.trim()
    const fromAgent = agent?.id
    return typeof fromAgent === 'string' && fromAgent.trim() !== '' ? fromAgent.trim() : undefined
  }

  /**
   * 子代理 / 任务看板 / 定时会话都是独立 agent；它们的一轮对话不该写进
   * 用户角色的 session.json（否则 L1 的「上次聊到哪」会被无关内容污染）。
   *
   * DSH 0.4.0-rc.1 的真实判据（0.3 同样适用）：
   *   - `session.header.origin === 'subagent' / 'side'`（持久、无服务依赖）；
   *   - 或 `ctx.subagents.rootOf(agent) !== agent`（运行时所有权，覆盖派生 agent）。
   * 绝不调用 DSH 不存在的 `agents.roots()`——那会让守卫恒 fail-open。
   */
  const isSubAgent = (agent: AgentLike | undefined): boolean => {
    if (agent === undefined) return false
    const origin = agent.session?.header?.origin
    if (origin === 'subagent' || origin === 'side') return true
    const subagents = getService<SubagentsService>('subagents')
    if (typeof subagents?.rootOf === 'function') {
      try {
        const root = subagents.rootOf(agent)
        if (root !== undefined && root !== null && root !== agent) return true
      } catch {
        // rootOf 对已销毁/非存活 agent 会抛错；退回 session.header 判据，不猜子代理。
      }
    }
    return false
  }

  /**
   * DSH 0.4 起 `AssembleContext` 把 `session` 作为第一等字段（`agent` 是可选扩展字段）。
   * 只有 session 时沿用同一套子代理判据：先看持久化的 `header.origin`，
   * 再按会话 id 从活 agent 注册表取回 agent、用 `subagents.rootOf` 校验。
   */
  const isSubAgentSession = (session: SessionLike | undefined): boolean => {
    if (session === undefined) return false
    const origin = session.header?.origin
    if (origin === 'subagent' || origin === 'side') return true
    const id = session.id
    if (typeof id !== 'string' || id.trim() === '') return false
    const agents = getService<{ get?: (id: string) => AgentLike | undefined }>('agents')
    const live = agents?.get?.(id.trim())
    return live === undefined ? false : isSubAgent(live)
  }

  /**
   * 注入侧 / 工具侧共用的子代理判定：
   *   - 带 agent 对象时直接用 {@link isSubAgent}；
   *   - 只有 session 对象（0.4 的 assembly 上下文）时用 {@link isSubAgentSession}；
   *   - 只有 sessionId 时用活 agent 注册表按 id 找到它再判；
   *   - 找不到活 agent、且没有 agent 对象时（诊断等无会话组装）按主会话处理。
   */
  const isSubAgentAssembly = (sessionId: string | undefined, assembly: unknown): boolean => {
    const obj = (assembly ?? null) as { agent?: unknown; session?: unknown } | null
    if (typeof obj === 'object' && obj !== null) {
      const agent = obj.agent as AgentLike | undefined
      if (typeof agent === 'object' && agent !== null) return isSubAgent(agent)
      const session = obj.session as SessionLike | undefined
      if (typeof session === 'object' && session !== null && isSubAgentSession(session)) return true
    }
    if (sessionId === undefined || sessionId === '') return false
    const agents = getService<{ get?: (id: string) => AgentLike | undefined }>('agents')
    const live = agents?.get?.(sessionId)
    return live === undefined ? false : isSubAgent(live)
  }

  /** 工具写卡武装的作用域：子代理保存时回到它所属的根会话校验。 */
  const rootSessionIdOfAgent = (agent: unknown): string | undefined => {
    const caller = agent as AgentLike | undefined
    if (caller === undefined || caller === null) return undefined
    const subagents = getService<SubagentsService>('subagents')
    if (typeof subagents?.rootOf === 'function') {
      try {
        const root = subagents.rootOf(caller) as AgentLike | undefined
        const id = sessionIdOfAgent(root)
        if (id !== undefined) return id
      } catch { /* 退回 caller 自己的会话 id */ }
    }
    return sessionIdOfAgent(caller)
  }

  /** 当前轮刚被 inbox.claim 认领的用户消息（写入 user/message 之前拿到原文）。 */
  const pendingUserTexts = new Map<string, { turn: number | undefined; texts: string[] }>()

  // ---------------------------------------------------------------- 0. 蒸馏武装（内存态）
  /**
   * 「时间窗武装」：`awu_card_save` 常驻挂载，`armed` 只控制它是否可用。
   *
   * 三条设计约束（主人拍板）：
   *   1. **不落盘**：重启即失效——避免模型在任何会话里突然获得写卡能力；
   *   2. **与角色启用无关**：蒸馏不需要先启用角色，所以这条挂载路径不经过 `createTools`；
   *   3. **工具服务未就绪就武装失败**：不能"面板说武装了、模型却没有工具"。
   *
   * 与早期版本的差别只有一处：注册时机从「HTTP 请求里动态挂载」改成「插件 apply 时注册一次」。
   * 门控（`not-armed`）没有变，模型在未武装期依然拿不到写卡能力。
   */
  let toolsService: AnyCtx['tools'] | undefined
  let cardSaveDisposer: (() => void) | undefined
  /**
   * ⚠️ 2026-10-31 修：`awu_card_save` 改为**插件作用域内一次性注册**，不再由
   * `POST /distill/arm` 动态挂载。
   *
   * 原因：HTTP 处理器里调 `tools.register()` 会在**请求作用域**里建 effect，请求结束
   * 该作用域销毁，工具被连带移除（会话里的表现就是「已添加工具 → 很快又已移除」）；
   * 再次武装时还会撞上 `cannot create effect on inactive context`（400）。
   *
   * 现在的门控在工具内部：`arm.armed` 为 false 时 `awu_card_save` 一律返回 `not-armed`，
   * 与「工具不存在」对模型的效果一致，但注册发生在活跃的插件 fiber 里，不可能失效。
   */
  const distillArm = new DistillArm({
    mount: (): boolean => {
      if (toolsService === undefined) {
        log.warn('蒸馏武装失败：工具服务未就绪')
        return false
      }
      return true
    },
    unmount: (): void => {
      log.info('蒸馏武装：时间窗已关闭（awu_card_save 保留，调用会返回 not-armed）')
    },
  })

  // ---------------------------------------------------------------- 1+2. 初始化
  /** 初始化完成后回调解锁，避免轮询。 */
  const ready = new Promise<PromptController>((resolve, reject) => {
    void (async () => {
      const seeded = await store.seedPresets(presetRoot)
      if (seeded > 0) log.info(`已种入 ${seeded} 张预置角色卡`)
      const pc = new PromptController(store, { sys: ctx.systemPrompt, logger: log })
      await pc.restore()
      // 已卸载（H2 竞态）：不再 install，也不登记 prompt，避免留下永不拆除的段
      if (closed) { resolve(pc); return }
      pc.install()
      prompt = pc
      const active = pc.snapshot()
      log.info(active.enabled
        ? `已恢复启用角色：${active.character ?? ''}`
        : '当前未启用角色（干净状态）')
      resolve(pc)
    })().catch((error: unknown) => {
      log.error('初始化失败：%s', error instanceof Error ? error.message : String(error))
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })

  // ---------------------------------------------------------------- 3. 工具（可选）
  const pendingSync: Array<() => void> = []
  const registerTools = (toolCtx: AnyCtx, pc: PromptController): void => {
    if (closed) return // 已卸载：不再挂任何工具（H2）
    const tools = toolCtx.get?.('tools') as AnyCtx['tools']
    if (tools === undefined) return
    toolsService = tools
    // 写卡工具在插件作用域内注册一次即可（见上面对 INACTIVE_EFFECT 的说明）
    if (cardSaveDisposer === undefined) {
      cardSaveDisposer = tools.register(createCardSaveTool(store, distillArm, rootSessionIdOfAgent))
      log.info('已挂载 awu_card_save（常驻，仅蒸馏武装期可用）')
    }
    // 破坏性记忆操作走宿主审批，不能信任模型自己传的 confirm 标志。
    // `tools/pre-execute` 返回 ask 时由 DSH 的 approval 服务弹给用户；没有审批能力则拒绝。
    const destructiveTools = new Set(['awu_forget', 'awu_session_reset', 'awu_diary_edit'])
    const disposeApproval = toolCtx.on?.('tools/pre-execute', ((exec: { name?: string; arguments?: unknown }, next: () => Promise<unknown>) => {
      const overwrite = (exec?.arguments as { overwrite?: unknown } | undefined)?.overwrite === true
      const needsApproval = (exec?.name !== undefined && destructiveTools.has(exec.name))
        || (exec?.name === 'awu_card_save' && overwrite)
      if (needsApproval) {
        const overwriting = exec?.name === 'awu_card_save'
        return Promise.resolve({
          kind: 'ask',
          reason: `ai-with-u ${exec.name} rewrites or deletes character memory`,
          displayReason: {
            zh: overwriting ? 'AI 请求覆盖一个已有角色卡，需要你确认。' : '该操作会改写或删除角色记忆，需要你确认。',
            en: overwriting ? 'The AI wants to overwrite an existing character card. Please confirm.' : 'This operation modifies or deletes character memory. Please confirm.',
          },
        })
      }
      return next()
    }) as never)
    if (typeof disposeApproval === 'function') disposers.push(disposeApproval)
    let toolDisposers: Array<() => void> = []
    const sync = (): void => {
      // 工具该不该挂：**全局启用** 或 **至少有一个会话绑定**（会话绑定下也要能记日记/查关系）
      const should = pc.characterName !== undefined
        || Object.values(pc.bindingSnapshot()).some(binding => binding.dead !== true)
      if (should && toolDisposers.length === 0) {
        toolDisposers = createTools(store, pc).map(t => tools.register(t))
        log.info(`已挂载 ${toolDisposers.length} 个 awu_* 工具`)
      } else if (!should && toolDisposers.length > 0) {
        for (const d of toolDisposers.reverse()) d()
        toolDisposers = []
        log.info('已卸下 awu_* 工具')
      }
    }
    pendingSync.push(() => { sync() })
    sync()
    disposers.push(() => {
      // 先关时间窗，再卸常驻工具，最后把服务引用清掉（避免卸载后还能 mount）
      distillArm.disarm()
      if (cardSaveDisposer !== undefined) {
        cardSaveDisposer()
        cardSaveDisposer = undefined
      }
      toolsService = undefined
      for (const d of toolDisposers.reverse()) d()
    })
  }

  const waitTools = (pc: PromptController): void => {
    if (ctx.get?.('tools') !== undefined) { registerTools(ctx, pc); return }
    ctx.inject?.(['tools'], (sub) => { registerTools(sub, pc) })
  }

  // ---------------------------------------------------------------- 4. Web 路由（可选）
  const registerRoutes = (webCtx: AnyCtx, pc: PromptController): void => {
    if (closed) return // 已卸载：不再注册路由（H2）
    const web = webCtx.get?.('webServer') as AnyCtx['webServer']
    if (web === undefined) return
    for (const route of buildRoutes(store, pc, distillArm)) {
      disposers.push(web.register({
        kind: 'exact',
        path: route.path,
        handler: (req, res) => route.handler(req as never, res as never),
      }))
    }
    log.info(`已注册面板接口：${ROUTE_PREFIX}/*`)
  }

  const waitWeb = (pc: PromptController): void => {
    if (ctx.get?.('webServer') !== undefined) { registerRoutes(ctx, pc); return }
    ctx.inject?.(['webServer'], (sub) => { registerRoutes(sub, pc) })
  }

  // ---------------------------------------------------------------- 5. 会话写入钩子
  /**
   * 本轮 turn 标识（`agentId:turn`，pre-step 去重键与 turn-stopping 去重键同一口径）。
   * ⚠️ turn 缺失时用毫秒时间戳兜底：以前用 `?`，所有缺 turn 的事件拿到同一个 `agent:?`，
   * 被 store.lastTurnId 的去重判「本轮已写入」，session.json 从此停更。
   */
  const turnKeyOf = (agent: AgentLike | undefined, turn: number | undefined): string =>
    `${String(agent?.id ?? agent?.session?.id ?? 'agent')}:${String(turn ?? Date.now())}`

  /**
   * 一轮对话结束 → 写 session.json。
   *
   * 按**该会话的决议角色**写（会话绑定 > 全局启用 > 未启用）：会话绑了 A、全局启用 B 时，
   * 这个会话的轮次必须落在 A 的 session.json 上，否则两个角色的记忆会互相串。
   * 写失败**只记日志不抛**（原 skill run_config §三），turnId 用 `agentId:turn` 去重。
   */
  const commitTurnFromAgent = async (agent: AgentLike | undefined, turn: number | undefined): Promise<void> => {
    const pc = prompt
    if (pc === undefined) return
    const sessionId = sessionIdOfAgent(agent)
    if (sessionId !== undefined) pendingUserTexts.delete(sessionId)
    const character = pc.characterForSession(sessionId)
    if (character === undefined) return
    const session = agent?.session
    const texts = extractTurnTexts(session)
    const turnId = turnKeyOf(agent, turn)
    try {
      const result = await store.commitTurn({
        character,
        user: texts.user,
        assistant: texts.assistant,
        turnId,
        // 统一口径：session.mode 优先于 _active.mode（见 store.resolveInteractionMode）。
        // 直接写 snapshot().mode 会用全局兜底值覆盖用户在会话里切过的模式。
        mode: await pc.resolvedMode(sessionId),
        // topic / mood 由 awu_diary_write 在同一次写盘事务里维护（不在这里编造）
      })
      if (result.written) {
        log.info(`会话已写盘：${character}（会话 ${sessionId ?? '全局'}）第 ${String(result.session?.turn_count ?? 0)} 轮`)
        await pc.refresh(log, sessionId === undefined ? undefined : { sessionId })
      }
    } catch (error) {
      log.error('写 session.json 失败（本轮降级为纯上下文，下轮重试）：%s',
        error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 每轮开始时刷新缓存（**只刷这个会话的槽位**）：既保证时间差读到磁盘上最新的 last_ts，
   * 也把「最近几条对话原文」交给世界书做关键词匹配（`session.recent` 摘要会被截断，原文更准）。
   */
  const refreshBeforeStep = async (agent: AgentLike | undefined, turn: number | undefined): Promise<void> => {
    const pc = prompt
    if (pc === undefined) return
    try {
      const sessionId = sessionIdOfAgent(agent)
      if (pc.characterForSession(sessionId) === undefined) return
      const session = agent?.session
      const recentTexts = extractRecentTexts(session)
      const turnKey = turnKeyOf(agent, turn)
      await pc.refresh(log, { recentTexts, turnKey, ...(sessionId === undefined ? {} : { sessionId }) })
    } catch (error) {
      log.error('轮前刷新提示词缓存失败：%s', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * 组装前刷新（在 systemPrompt.assemble 的 waterfall 里调用）：
   * DSH 先组装 system prompt、再派发 agent/pre-step，pre-step 里再刷新已经晚了。
   * 这里还合并本轮刚被 inbox.claim 认领的用户原文（user/message 尚未写进 session 日志）。
   *
   * DSH 0.4 起上下文以 `session` 为稳定字段（`agent` 仍由 agent-loop 作为可选扩展字段提供），
   * 所以这里只依赖 session 本体与 sessionId —— 不再要求上下文里必须有 agent。
   */
  const refreshBeforeAssemble = async (
    session: SessionLike | undefined,
    sessionId: string | undefined,
    turn: number | undefined,
  ): Promise<void> => {
    const pc = prompt
    if (pc === undefined || session === undefined) return
    try {
      if (pc.characterForSession(sessionId) === undefined) return
      const pending = sessionId === undefined ? undefined : pendingUserTexts.get(sessionId)
      const recentTexts = [
        ...extractRecentTexts(session),
        ...(pending === undefined ? [] : pending.texts),
      ]
      const turnKey = turnKeyOf({ id: sessionId, session }, turn ?? pending?.turn)
      await pc.refresh(log, { recentTexts, turnKey, ...(sessionId === undefined ? {} : { sessionId }) })
    } catch (error) {
      log.error('组装前刷新提示词缓存失败：%s', error instanceof Error ? error.message : String(error))
    }
  }

  const registerAgentHooks = (): void => {
    if (closed) return // 已卸载：不再挂事件钩子（H2）
    // ctx.on 返回 Cordis effect disposer（源码核实：register → fiber.effect）。
    // 通过 ctx.get 探测一次，避免 Proxy 直接读属性抛 `without inject`。
    const events = ctx.get?.('events') as { on?: AnyCtx['on'] } | undefined
    const on: AnyCtx['on'] | undefined = typeof events?.on === 'function'
      ? events.on.bind(events)
      : ctx.on
    if (typeof on !== 'function') {
      log.warn('宿主没有 ctx.on，会话状态不会自动写盘（面板手动接口仍可用）')
      return
    }
    const safe = (label: string, fn: () => Promise<void>): void => {
      // 事件回调里绝不抛出：Cordis 的 hooks 是同步派发的，抛错会被宿主吞成一条 warn，
      // 这里自己兜住并把原因打全，便于排查。
      void fn().catch((error: unknown) => {
        log.error('%s 处理失败：%s', label, error instanceof Error ? error.message : String(error))
      })
    }

    // 新用户消息在 inbox.claim 时、写入 session 日志之前就拿到原文：
    // 给组装前刷新做世界书关键词素材（user/message 事件此时还没 append）。
    const disposeClaim = on('agent/inbox/claimed', ((payload: { agent?: AgentLike; message?: unknown; turn?: number }) => {
      const agent = payload?.agent
      if (agent === undefined || isSubAgent(agent)) return
      const sessionId = sessionIdOfAgent(agent)
      if (sessionId === undefined) return
      const message = payload?.message as { source?: { kind?: string } } | undefined
      if (message?.source?.kind !== 'user') return
      const text = textOfMessage(message)
      if (text === '') return
      const current = pendingUserTexts.get(sessionId)
      if (current !== undefined && current.turn === payload?.turn) current.texts.push(text)
      else pendingUserTexts.set(sessionId, { turn: payload?.turn, texts: [text] })
    }) as never)
    if (typeof disposeClaim === 'function') disposers.push(disposeClaim)

    // DSH 的 systemPrompt.assemble 早于 agent/pre-step：在这里 await 刷新并重写我们的六段，
    // 本轮用户消息里的世界书关键词和时间差才能进入本轮提示词。
    const disposeAssemble = on('system-prompt/assemble', (async (
      _assembly: unknown,
      context: { agent?: AgentLike; session?: SessionLike } | undefined,
      next: () => Promise<unknown>,
    ) => {
      // 0.4 的 AssembleContext 以 session 为第一等字段；agent 仍由 agent-loop 作为可选扩展字段传入。
      // 两个来源都认，优先用 agent 的完整判据，缺失时用 session 走同一套子代理判据。
      const agent = context?.agent
      const session = context?.session ?? agent?.session
      const sessionId = sessionIdOfAgent(agent) ?? session?.id
      const subAgent = agent !== undefined ? isSubAgent(agent) : isSubAgentSession(session)
      if (!subAgent && session !== undefined) {
        await refreshBeforeAssemble(session, sessionId, undefined)
      }
      const result = await next()
      if (!subAgent && session !== undefined && prompt !== undefined) {
        const snap = prompt.preview(sessionId)
        const texts = new Map(snap.segments.map(seg => [seg.id, seg.text]))
        const sections = (result as { sections?: Array<{ name?: string; text?: string }> } | undefined)?.sections
        if (Array.isArray(sections)) {
          for (const section of sections) {
            const text = section.name === undefined ? undefined : texts.get(section.name)
            if (text !== undefined) section.text = text
          }
        }
      }
      return result
    }) as never, { prepend: true })
    if (typeof disposeAssemble === 'function') disposers.push(disposeAssemble)

    // pre-step 是 waterfall：必须调用 next() 把控制权交下去，否则这一轮就进不去了。
    // 刷新只是「尽力而为」，不 await 它的结果也能保证 next() 被调用。
    const disposePre = on('agent/pre-step', ((payload: PreStepPayload, next: () => unknown) => {
      if (!isSubAgent(payload?.agent)) {
        safe('agent/pre-step', () => refreshBeforeStep(payload?.agent, payload?.turn))
      }
      return next()
    }) as never)
    if (typeof disposePre === 'function') disposers.push(disposePre)

    // turn-stopping 是 serial：一轮真正收尾时触发，只在这里计数（pre-step 每步都会触发）
    const disposeStop = on('agent/turn-stopping', ((payload: TurnStoppingPayload) => {
      if (isSubAgent(payload?.agent)) return
      safe('agent/turn-stopping', () => commitTurnFromAgent(payload?.agent, payload?.turn))
    }) as never)
    if (typeof disposeStop === 'function') disposers.push(disposeStop)

    log.info('已挂载会话钩子：system-prompt/assemble（组装前刷新）+ agent/pre-step + agent/turn-stopping，仅根 agent 生效')
  }

  // 等服务就绪后再挂：初始化是异步的，必须等 prompt 构造好
  void ready.then((pc) => {
    if (closed) return // 初始化完成前卸载（H2）：不再挂任何东西
    // 注入侧与写路径共用 roots() 判据：子代理会话不注入人设（连全局都不回落）
    pc.setSubAgentPredicate(isSubAgentAssembly)
    pc.onStateChange(() => { for (const fn of pendingSync) fn() })
    waitTools(pc)
    waitWeb(pc)
    registerAgentHooks()
  }).catch((error: unknown) => {
    // 初始化失败的日志已在上面打过，这里只补一句上下文，不静默吞掉
    log.error('插件未完成初始化，工具与面板接口不会挂载：%s',
      error instanceof Error ? error.message : String(error))
  })

  // ---------------------------------------------------------------- 卸载
  return () => {
    closed = true // 从此刻起 ready 闭包 / 注入回调里的所有挂载路径都会短路（H2）
    distillArm.disarm()
    prompt?.uninstall()
    for (const d of disposers.reverse()) {
      try { d() } catch (error) {
        log.warn('释放注册项失败：%s', error instanceof Error ? error.message : String(error))
      }
    }
    disposers.length = 0
    log.info('已卸载')
  }
}
