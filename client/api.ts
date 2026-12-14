/**
 * AI WITH U · 数据接口层
 *
 * 这里刻意把所有宿主接口收拢成「一个函数一个动作」，组件只认这些函数：
 *  - 后端新增能力（忘记某条记忆 / 改写作风 / 全新开始 / 彻底重置 / 关系进度 /
 *    换开场 / 忘记归档 …）落地时，只需在 `Api` 里补一个同名方法 + 一个路径常量，
 *    组件那边调用一行即可，不必再翻 fetch 细节；
 *  - 未实现（404 / 501）的接口统一抛 `ApiUnavailableError`，UI 可以据此优雅降级
 *    （按钮置灰或提示「宿主侧尚未提供」），而不是弹一堆红字。
 *
 * 约定：所有接口都返回 `{ ok: boolean, error?: string }`，非 ok 一律抛错。
 */

export const API_PREFIX = '/_dsh/ai-with-u'

/** 接口路径常量。新增后端能力时在这里加，和 src/web.ts 一一对应。 */
export const ROUTES = {
  overview: '/overview',
  characters: '/characters',
  character: (name: string) => `/character?name=${encodeURIComponent(name)}`,
  /** 只读：本轮注入提示词的快照（宿主 host-core 提供，未就绪时 404 → ApiUnavailableError）。 */
  preview: '/preview',

  activate: '/activate',
  deactivate: '/deactivate',
  setMode: '/mode',
  /** 纪律包三档（宿主未重启 / 版本旧时 404 → ApiUnavailableError，面板据此置灰） */
  discipline: '/discipline',

  // ---- 会话级绑定（只影响某一个会话；与「全局启用」互不覆盖）----
  bind: '/bind',
  unbind: '/unbind',

  // ---- 预设（一组「怎么说」的提示词模块，与角色卡正交）----
  presets: '/presets',
  preset: (id: string) => `/preset?id=${encodeURIComponent(id)}`,
  presetSave: '/preset/save',
  presetDelete: '/preset/delete',
  presetImport: '/preset/import',
  presetActivate: '/preset/activate',

  saveCharacter: '/character/save',
  deleteCharacter: '/character/delete',
  saveDiary: '/diary/save',
  /** 导入酒馆卡（PNG tEXt/iTXt、CHARX zip、裸 JSON）：**解析后不写盘**，确认后走 saveCharacter。 */
  importCharacter: '/character/import',

  // ---- 从作品蒸馏角色卡（v3：arm → 发指令 → AI 自己落盘）----
  distillFlow: '/distill/flow',
  distillState: '/distill/state',
  distillArm: '/distill/arm',
  distillDisarm: '/distill/disarm',

  // ---- 记忆与剧情维护（后端 task-1 新增）----
  forget: '/forget',
  diaryEdit: '/diary/edit',
  sessionReset: '/session/reset',
  relation: (name: string) => `/relation?name=${encodeURIComponent(name)}`,
  openingNext: '/opening/next',
  openingState: (name: string) => `/opening/state?name=${encodeURIComponent(name)}`,
} as const

/** 宿主侧还没提供的能力：UI 用来决定「降级展示」而不是「报错」。 */
export class ApiUnavailableError extends Error {
  constructor(public readonly path: string) {
    super(`宿主侧尚未提供该能力：${path}`)
    this.name = 'ApiUnavailableError'
  }
}

/** 单次请求超时：接口挂起时至少能让按钮从「忙」里恢复，而不是永远转圈。 */
const REQUEST_TIMEOUT_MS = 20000

/** 导入接口的超时：带立绘的 10 MB 卡要先把 base64 送进去再解 PNG，20 秒容易不够。 */
const IMPORT_TIMEOUT_MS = 90000

async function request<T>(path: string, init?: RequestInit, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<T> {
  let res: Response
  // `RequestInit.signal` 的类型是 AbortSignal | null | undefined：先归一成 undefined，
  // 后面就不用每次写 null 分支（TS 也窄不掉 `!== undefined` 里的 null）。
  const callerSignal = init?.signal ?? undefined
  const timeout = new AbortController()
  // 组合监听：fetch 只能挂**一个** signal，所以内部超时自己当 signal，
  // 调用方带了自己的 signal 时用监听把它「并入」进来 —— 两个都能各自取消请求。
  // 以前 `init?.signal ?? timeout.signal` 只发一个：调用方有 signal 时 20s 超时整个失效。
  let abortedByCaller = false
  const onCallerAbort = (): void => {
    abortedByCaller = true
    timeout.abort()
  }
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) onCallerAbort()
    else callerSignal.addEventListener('abort', onCallerAbort)
  }
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  try {
    res = await fetch(`${API_PREFIX}${path}`, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      ...init,
      signal: timeout.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    if (callerSignal !== undefined) callerSignal.removeEventListener('abort', onCallerAbort)
    // 调用方自己取消的：把原始的 abort 错误原样交还（语义归调用方，别冒充超时）
    if (abortedByCaller) throw error
    if (timeout.signal.aborted) {
      throw new Error(`请求超时（${timeoutMs / 1000} 秒）：${path}`)
    }
    throw new Error(`连不上宿主接口（${path}）：${error instanceof Error ? error.message : String(error)}`)
  }

  // 404 / 501 有两种截然不同的来源，必须分开：
  //   a) 路由压根没注册（宿主版本旧 / 插件没挂上）→ 宿主落到通用 404，拿不到 JSON 信封；
  //   b) 宿主自己的业务 404（`web.ts` 的「找不到角色：X」）→ 有 `{ ok:false, error }` 信封。
  // 以前一律按 (a) 处理，于是「角色刚被删掉」会被提示成「宿主侧尚未提供该能力」，
  // 而且 ErrorBar 的「重试」永远重试同一个地址。这里改成「先看响应体能不能解析」。
  const missingStatus = res.status === 404 || res.status === 501
  const asUnavailable = (): never => { throw new ApiUnavailableError(path) }

  let text: string
  try {
    text = await res.text()
  } catch (error) {
    if (abortedByCaller) throw error
    if (timeout.signal.aborted) throw new Error(`请求超时（${timeoutMs / 1000} 秒）：${path}`)
    throw new Error(`读取宿主响应失败（${path}）：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    // 计时器与取消监听必须覆盖到响应体读完：只覆盖 fetch(resolve 到响应头) 的话，
    // 宿主先回头再卡体时按钮会永远 busy。
    clearTimeout(timer)
    if (callerSignal !== undefined) callerSignal.removeEventListener('abort', onCallerAbort)
  }

  if (text.trim() === '') {
    if (missingStatus) asUnavailable()
    throw new Error(`宿主返回了空响应（HTTP ${res.status}）`)
  }

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    if (missingStatus) asUnavailable()
    throw new Error(`宿主返回了非 JSON 响应（HTTP ${res.status}）`)
  }

  if (typeof body !== 'object' || body === null) {
    if (missingStatus) asUnavailable()
    throw new Error(`宿主返回了无法解析的数据（${path}）`)
  }
  const envelope = body as { ok?: unknown; error?: unknown }
  if (envelope.ok !== true) {
    const message = typeof envelope.error === 'string' && envelope.error !== ''
      ? envelope.error
      : `请求失败（HTTP ${res.status}）`
    throw new Error(message)
  }
  return body as T
}

function post<T>(path: string, payload: unknown = {}): Promise<T> {
  return request<T>(path, { method: 'POST', body: JSON.stringify(payload) })
}

// ---------------------------------------------------------------- 数据类型

/** 角色卡：七字段 schema 的宽松表示，字段值可能是字符串 / 数组 / 嵌套对象。 */
export type CardValue = string | string[] | Record<string, unknown> | number

/**
 * 角色卡。
 *
 * 用索引签名而不是逐字段声明：卡片是自由 JSON，后端允许任意附加字段
 * （`opening` / `openings` / `world` …），逐字段写死会让新字段过不了类型检查。
 * 已知字段用下面的访问器取，取不到就当没有。
 */
export interface Card {
  [key: string]: unknown
}

export interface CharacterSummary {
  name: string
  card: Card
  source: string
  /** ISO 时间戳；空串表示从未互动 */
  lastActive: string
  memoryCount: number
}

export interface ActiveState {
  enabled: boolean
  character?: string
  mode?: 'text' | 'text+action'
  activatedAt?: string
}

/**
 * `/overview.bindings` 的形状 —— **与宿主对齐（`src/web.ts:255-272`）**。
 *
 * 宿主给的是包装对象（count / current / effective / items），**items 的角色键叫
 * `character` 不叫 `name`**。以前客户端声明成 `Record<string, string>`，
 * 三种形态全认不出，「会话绑定」整条功能在前端实际不可用（审查 H5）。
 */
export interface OverviewBindingItem {
  sessionId: string
  character: string
  /** ISO 时间戳；宿主 store 里可能还带 dead 标记 */
  boundAt?: string
  /** 绑定的角色已被删除：该会话按未启用处理，不能回落全局。 */
  dead?: boolean
}

export interface OverviewBindings {
  /** 绑定总数 */
  count?: number
  /** 当前会话（按请求里带的 `?sessionId=`）的绑定；没绑定 / 没带 sessionId 时为 null */
  current?: OverviewBindingItem | null
  /** 当前会话最终用哪个角色（会话绑定 > 全局启用 > 未启用） */
  effective?: { character: string; source: string }
  /** 全部绑定条目（摘要） */
  items?: OverviewBindingItem[]
}

export interface Overview {
  ok: true
  root: string
  active: ActiveState
  /**
   * 纪律包档位（`off` / `lite` / `full`）。
   *
   * 宿主把它当**全局偏好**（`_active.json`，换角色不重置），`GET /overview` 直接回显
   * （`src/web.ts:250`）。老宿主没有这个字段 → 面板回落 `lite`（与宿主缺省一致）。
   */
  discipline?: string
  /**
   * 面板所在的**当前会话 id**（请求带 `?sessionId=` 时宿主原样回显；没带就是空串）。
   *
   * 拿不到就只能做「全局启用」——绝不在客户端拼一个假 id 写进绑定表。
   */
  sessionId?: string
  /**
   * 会话绑定摘要。只影响列出的那些会话，没列出的会话继续用 `active`（全局）。
   * 形状见 `OverviewBindings`（老宿主给不出这个形状时由 `readBindings` 容错到底）。
   */
  bindings?: OverviewBindings
  stats: {
    characters: number
    memoryEntries: number
    turns: number
    bySource: Record<string, number>
  }
  recent: Array<{ name: string; lastActive: string; memoryCount: number }>
  /** 当前生效的预设（宿主新字段；老宿主没有 → 面板自行请求 /presets 判断） */
  preset?: OverviewPreset
}

// ---------------------------------------------------------------- 会话级绑定

/**
 * 把角色绑定到指定会话（只影响这一个会话）。
 *
 * 与全局启用的分工：绑定优先于全局，其它会话不受影响；取消绑定后该会话回到全局。
 * 这里**必须**带宿主给的真实 `sessionId` —— 拿不到时上层会禁用按钮，不下发请求。
 */
export function bindCharacter(name: string, sessionId: string): Promise<{ name: string }> {
  return post<{ name: string }>(ROUTES.bind, { name, sessionId })
}

/** 解除某个会话的绑定（该会话回到全局角色）。 */
export function unbindCharacter(sessionId: string): Promise<unknown> {
  return post(ROUTES.unbind, { sessionId })
}

// ---------------------------------------------------------------- 预设（「怎么说」的提示词模块）
//
// 定义（面板文案也必须这么讲）：预设 = 一组**可复用的提示词模块**（文风 / 语气 / 越狱 / 回复规则），
// **只描述"怎么说"，不写角色事实**；与角色卡**正交** —— 同一套预设可换任意角色，同一角色可切不同预设。
// 注入位置是独立段 `aiwu:preset`（order 5080，纪律包之后、角色之前），不进 L1、不进世界书。

/** 一条预设模块。`modules` 的**数组顺序就是注入顺序**（不引入 order 字段）。 */
export interface PresetModule {
  name: string
  content: string
  /** 缺省视为启用（与 ST 的 prompt_order.enabled 语义对齐） */
  enabled: boolean
}

/** 列表里的一条（不含正文，避免一屏几十万字）。 */
export interface PresetSummary {
  id: string
  name: string
  /** `st` = 从 SillyTavern 导入；`custom` = 面板自建 */
  source: string
  moduleCount: number
  enabledCount: number
  /**
   * 启用后的注入体积（字符/轮，只算 enabled 模块）。
   *
   * 宿主新字段（N1 加）。缺省 = 宿主还没升级 → 面板**不显示体积**，也不做重量提示，
   * 绝不自己拿模块数瞎估。
   */
  chars?: number
  updatedAt?: string
}

/** 完整预设（含模块正文）。 */
export interface PresetDetail {
  id: string
  name: string
  source: string
  modules: PresetModule[]
  /** 启用后的注入体积（字符/轮）；宿主没给时面板按 enabled 口径本地算（见 preset-view） */
  chars?: number
}

/** 启用态：`global` + 每个会话各自的绑定（会话 > 全局 > 无）。 */
export interface PresetActiveState {
  global?: string
  sessions?: Record<string, string>
}

/** `GET /presets` 的返回。 */
export interface PresetListResult {
  ok: true
  presets: PresetSummary[]
  active: PresetActiveState
}

/** `GET /preset?id=` 的返回。 */
export interface PresetDetailResult {
  ok: true
  preset: PresetDetail
  active: PresetActiveState
}

/** `POST /preset/import` 的返回：落库后的预设 + 宿主侧的告警与被丢弃条目。 */
export interface PresetImportResult {
  ok: true
  preset: PresetDetail
  warnings?: string[]
  /** 被丢弃的条目（结构占位 / 废稿 / SPreset 块…），带原因 */
  dropped?: Array<{ name?: string; reason?: string }>
  /**
   * 无法展开的 ST 变量（`{{persona}}` / `{{original}}`…）→ 出现次数。
   *
   * 这些会**以原文进提示词**（宿主只展开 `{{char}}` / `{{user}}` / random / roll / 注释）。
   * 宿主新字段（N1 加）；缺省时面板用本地扫描结果兜底展示。
   */
  unsupportedMacros?: Record<string, number>
}

/** `overview.preset`：当前会话实际生效的预设。 */
export interface OverviewPreset {
  active?: PresetActiveState
  /** 当前会话生效的预设（没有就是 null） */
  current?: { id: string; name: string } | null
  /** 决议来源：会话 > 全局 > 无 */
  source?: 'session' | 'global' | 'none'
}

/** 预设列表（含启用态）。 */
export function fetchPresets(): Promise<PresetListResult> {
  return request<PresetListResult>(ROUTES.presets)
}

/** 读一份预设的全文（编辑用）。 */
export function fetchPreset(id: string): Promise<PresetDetailResult> {
  return request<PresetDetailResult>(ROUTES.preset(id))
}

/** 保存（新建 / 覆盖）。`id` 缺省时由宿主生成。 */
export interface PresetSaveResult {
  ok: true
  preset: PresetDetail
  /** 启用后的注入体积（字符/轮）；老宿主没有 */
  chars?: number
  /** 宿主的软提示（例如「所有模块都关着，启用后不会注入」），面板原样展示 */
  warnings?: string[]
}

export function savePreset(input: { id?: string; name: string; modules: PresetModule[] }): Promise<PresetSaveResult> {
  return post<PresetSaveResult>(ROUTES.presetSave, input)
}

/** 删除预设；`prunedSessions` = 顺带清掉的会话启用数（宿主会把悬空引用一起剪掉）。 */
export function deletePreset(id: string): Promise<{ ok: true; prunedSessions?: number }> {
  return post<{ ok: true; prunedSessions?: number }>(ROUTES.presetDelete, { id })
}

/**
 * 导入（把 ST 预设 JSON 原样交给宿主解析落库）。
 *
 * 面板的**预览**是客户端自己先解析的（不写盘）；确认后才调这里。
 * 解析失败时宿主回中文原文，UI 直接透出，不压成「导入失败」。
 */
export function importPreset(json: unknown): Promise<PresetImportResult> {
  return post<PresetImportResult>(ROUTES.presetImport, { json })
}

/**
 * 启用 / 关闭预设。
 *
 * - `scope: 'session'`：只影响 `sessionId` 这一个会话（没给 sessionId 时宿主会拒，面板也先拦）；
 * - `scope: 'global'`：所有未绑定预设的会话都用它；
 * - 不带 `id`：清掉该作用域上的预设（=「不使用」）。
 */
export interface PresetActivateResult {
  ok: true
  active: PresetActiveState
  /** 启用后的注入体积（字符/轮）；老宿主没有 */
  chars?: number
  /**
   * 宿主的重量提示（单一真源）：`chars` 超阈值时宿主会在这里给一句带数字的话。
   * 面板负责原样展示，不自己拼数字。
   */
  warnings?: string[]
}

export function activatePreset(input: {
  id?: string
  scope: 'session' | 'global'
  sessionId?: string
}): Promise<PresetActivateResult> {
  return post<PresetActivateResult>(ROUTES.presetActivate, input)
}

export interface DiaryEntry {
  date: string
  timeline: string[]
  notes: string[]
}

/**
 * `GET /character` 顺手带回的会话绑定信息 —— **宿主本体形状（`src/web.ts:524-533`）**。
 *
 * 面板优先用 `/overview.bindings` 自己判断；这里只在绑定刚被别处改过、overview
 * 还没刷新时当兜底读一遍。
 */
export interface CharacterBinding {
  /** 当前会话（请求带 `?sessionId=` 时）是否绑在这张卡上 */
  boundHere?: boolean
  /** 这张卡被哪些会话绑定（sessionId 列表） */
  sessions?: string[]
  /** 这张卡是否是全局启用角色 */
  global?: boolean
  /** 当前会话最终用哪个角色（会话绑定 > 全局启用 > 未启用） */
  effective?: { character: string; source: string }
}

export interface CharacterDetail {
  ok: true
  name: string
  card: Card
  /**
   * 完整 CCv3 对象（{spec, spec_version, data}）。过渡期后端可能给，也可能只给旧视图。
   * 世界书 / 导出预览 / 未知键都从这里读，结构编辑仍走 card（旧 34 字段视图）。
   */
  ccv3?: Card
  /** 结构视图（与 card 同义；后端若单独给字段就用它）。 */
  fields?: Card
  diary: DiaryEntry[]
  session: { turn_count?: number; last_ts?: string; [key: string]: unknown }
  /**
   * `GET /character` 顺手带回的**这张卡自己的**关系快照（老版本可能没有）。
   *
   * 比 `RelationState` 窄：只有面板要显示的那几个字段，没有 `startText` / `note` 这些详情。
   * `current` 是落盘的当前档（宿主新加），缺失时只能退回 `tag` / `baseline`（起点锚定）。
   */
  relation?: DetailRelation
  /** 世界书预算诊断（宿主新加；老宿主没有 → 面板整块不显示） */
  diag?: LoreDiagPayload
  /** 本卡与本会话的绑定信息（宿主本体形状，见 `CharacterBinding`）。 */
  binding?: CharacterBinding
  /**
   * 旧扁平容错字段（自定义宿主 / 断更版本才有）：嵌套 `binding` 不在时才读，
   * 形状尚未定稿，一律可选，缺失就当「不知道」，不要据此禁用/启用任何按钮。
   */
  boundHere?: boolean
  boundSessionId?: string
  sessionBinding?: { sessionId?: string; name?: string } | boolean
  openingState?: OpeningState
}

/** 单卡详情里的关系快照：够面板显示「谁 · 当前档」，不含模型侧的解释文本。 */
export interface DetailRelation {
  /** 展示标签，形如「虞照（亲近）」 */
  tag?: string
  bands?: readonly string[]
  /** 起点锚定档（卡片文字推断） */
  baseline?: string
  /** 当前档（会话落盘值）；老后端没有这个字段 */
  current?: string
  /** 档位变更留痕（可选） */
  log?: Array<{ at?: string; from?: string; to?: string; why?: string }>
}

/**
 * 世界书预算诊断（宿主新加，老宿主没有）。
 *
 * 字段刻意写成 `unknown[]`：宿主给的是 `{id,name,chars}`，也可能临时退化成字符串数组；
 * 真正的解析在 `client/lore-diag.ts` 里做容错，这里只锁「大概长什么样」。
 */
export interface LoreDiagPayload {
  /** 常驻条目里超出预算、本轮没注入的 */
  constantDropped?: unknown[]
  /** 关键词命中但超出预算、本轮没注入的 */
  keywordDropped?: unknown[]
  /** 老字段：只给名字 / id，没分类也没字数 */
  droppedByBudget?: unknown[]
  /**
   * 这份诊断的**覆盖范围**（宿主新加）。
   *
   *  - `'full'`：这张卡就是当前生效角色，与 `/preview` 的 `lore` 同源（含关键词部分）；
   *  - `'constant-only'`：只算了常驻条目 —— 关键词命中依赖当轮对话，非生效卡算不出来。
   *
   * 面板只在 `'constant-only'` 时于诊断块上方加一行中性说明，**不猜**别的取值：
   * 没给或给了不认识的值就当没有。
   */
  scope?: string
  /** 为什么只有常驻：`not-active`（不是生效角色）/ `no-cache`（生效了但缓存还没热）。可选。 */
  reason?: string
  maxEntries?: number
  budgetChars?: number
  usedChars?: number
}

/** 关系：`baseline` 只是卡片文字推断出的「起点锚定」，实际档位由模型现算、不落盘。 */
export interface RelationState {
  character: string
  bands: readonly string[]
  baseline: string
  startText: string
  turnCount: number
  lastActive: string
  diaryEntries: number
  /** 后端给的展示标签，形如「虞照（亲近）」 */
  tag?: string
  note: string
}

/** 开局三态：none = 卡里没有开场；fresh-reset = 刚重置；history = 有历史档案。 */
export interface OpeningState {
  state: 'none' | 'fresh-reset' | 'history'
  opening: string
  openings: string[]
}

/** 「忘记」一次关键词清理的结果。 */
export interface ForgetResult {
  character: string
  keyword: string
  diary: { removedTimeline: string[]; removedNotes: string[]; removedDiaryFile: number }
  session: { removedRecent: string[]; topicCleared: boolean }
  card: { removed: string[] }
  changed: boolean
}

export interface DiaryEditInput {
  /** 改写后的新内容 */
  text: string
  /** 用哪段原文去定位（缺省时按 date/index 定位） */
  match?: string
  date?: string
  section?: 'timeline' | 'notes'
  index?: number
}

export interface DiaryEditResult {
  character: string
  entry: { date: string; section: 'timeline' | 'notes'; index: number }
  before: string
  after: string
  /** 命中的候选条数；>1 说明定位不唯一，后端取了第一条 */
  candidates: number
  sessionUpdated: boolean
}

export interface ResetResult {
  character: string
  scope: 'session' | 'all'
  session: Record<string, unknown>
  /** scope='session'：保留的日记条目数 */
  diaryKept?: number
  /** scope='all'：删除的日记条目数 */
  diaryRemoved?: number
}

export interface OpeningResult {
  character: string
  opening: string
  openings: string[]
  /** true = 有历史档案，本次没动 openings（对话中不重发开场） */
  history: boolean
  /** true = 卡里没有 openings，需要模型生成候选后再带 candidates 调一次 */
  needGenerate?: boolean
  generated?: number
}

// ---------------------------------------------------------------- 动作函数

/**
 * 总览：启用态 + 全局统计。
 *
 * `sessionId`（可选）是面板自己在的会话（DockSink 转交的会话 id）：宿主只从
 * query 上读 sessionId（`src/web.ts:222-223`），不带的话绑定 / 预设 / 预览全
 * 回「全局视角」，面板永远「当前会话不可识别」（审查 H4）。空串按不带参处理。
 */
export function fetchOverview(sessionId?: string): Promise<Overview> {
  const path = sessionId === undefined || sessionId === '' || sessionId.trim() === ''
    ? ROUTES.overview
    : `${ROUTES.overview}?sessionId=${encodeURIComponent(sessionId)}`
  return request<Overview>(path)
}

// ---------------------------------------------------------------- 注入预览（只读）

/**
 * 一段注入内容。
 *
 * 段 id 约定（宿主侧给的，至少这几段）：
 * `aiwu:baseline`（L0 底线）/ `aiwu:discipline`（纪律包）/ `aiwu:active-character`（L1 角色设定）/
 * `aiwu:lore`（世界书命中）/ `aiwu:clock`（时间差）。`order` 是拼进提示词的位置。
 */
export interface PreviewSegment {
  id: string
  /** 拼装顺序（升序） */
  order: number
  /** 给面板看的中文标签；宿主没给时界面回退用 id */
  label: string
  /** 该段字符数 */
  chars: number
  /** 正文；未启用角色时为空串 */
  text: string
}

/** `GET /preview` 的返回：当前会话下一次请求会注入什么。 */
export interface PreviewData {
  ok: true
  active: { enabled: boolean; character?: string }
  segments: PreviewSegment[]
  /** 全部段合计字符数 */
  total: number
  /** 交互模式（text / text+action），老宿主可能没有 */
  mode?: string
  /** 纪律包档位（off / lite / full），老宿主可能没有 */
  discipline?: string
  /**
   * 世界书命中快照。`dropped*` 是宿主新加的「被预算裁掉」明细；
   * 老宿主只给计数（count / hitCount / usedChars / budgetChars），此时面板不显示被裁条目。
   */
  lore?: LoreDiagPayload & { count?: number; constantCount?: number; hitCount?: number }
}

/**
 * 读本轮注入快照（只读，不改任何状态）。
 *
 * `sessionId`（可选）按宿主 `?sessionId=` 语义给：给了就看「那个会话实际会注入什么」
 * （会话绑定 > 全局启用），不给 = 全局视角。宿主接口未就绪时抛 `ApiUnavailableError`：
 * 面板据此显示「接口还没好」而不是一片红字。
 */
export function fetchPreview(sessionId?: string): Promise<PreviewData> {
  const path = sessionId === undefined || sessionId.trim() === ''
    ? ROUTES.preview
    : `${ROUTES.preview}?sessionId=${encodeURIComponent(sessionId)}`
  return request<PreviewData>(path)
}

/** 角色簿：全部角色及其卡片、记忆条数。 */
export async function fetchCharacters(): Promise<CharacterSummary[]> {
  const body = await request<{ characters?: CharacterSummary[] }>(ROUTES.characters)
  return Array.isArray(body.characters) ? body.characters : []
}

/**
 * 单角色详情：完整角色卡 + 日记 + 会话。
 *
 * `sessionId`（可选）：宿主的 `/character` 也从 query 上读 `?sessionId=` 来算
 * `binding.boundHere` / `binding.effective`（`src/web.ts:498`），不带时这两格退回
 * 全局视角，绑定兜底就没有意义。空串按不带参处理。
 */
export function fetchCharacter(name: string, sessionId?: string): Promise<CharacterDetail> {
  const path = sessionId === undefined || sessionId === '' || sessionId.trim() === ''
    ? ROUTES.character(name)
    : `${ROUTES.character(name)}&sessionId=${encodeURIComponent(sessionId)}`
  return request<CharacterDetail>(path)
}

/** 启用角色（插入人设）。 */
export function activateCharacter(name: string): Promise<{ active: ActiveState }> {
  return post<{ active: ActiveState }>(ROUTES.activate, { name })
}

/** 退出角色（干净拔出）。 */
export function deactivateCharacter(): Promise<{ active: ActiveState }> {
  return post<{ active: ActiveState }>(ROUTES.deactivate)
}

/** 交互模式。 */
export type InteractionMode = 'text' | 'text+action'

/**
 * `POST /mode` 的返回。
 *
 * `scope` 是宿主告诉我们「这次写到哪了」：
 *  - `session`：写进了某个角色的会话状态（有启用角色或显式给了 name）；
 *  - `global`：既没启用角色也没给 name，只写了全局兜底，等启用角色后再生效。
 *
 * 老宿主没有这个字段，调用方按 `session` 兜底（见 `mode.scope` 的用法）。
 */
export interface SetModeResult {
  active: ActiveState
  scope?: 'session' | 'global'
}

/**
 * 切换交互模式：text = 纯文本，text+action = 文本+动作。
 *
 * `name` 用于「还没启用角色、但用户在角色簿里选了一张卡」的情况：带上它就写进那张卡的会话，
 * 不带且没有启用角色时宿主会退化成全局兜底（`scope: 'global'`），面板据此换提示文案。
 */
export function setInteractionMode(mode: InteractionMode, name?: string, sessionId?: string): Promise<SetModeResult> {
  const body: Record<string, unknown> = { mode }
  if (name !== undefined && name !== '') body['name'] = name
  if (sessionId !== undefined && sessionId.trim() !== '') body['sessionId'] = sessionId.trim()
  return post<SetModeResult>(ROUTES.setMode, body)
}

/**
 * 纪律包档位（宿主 `DISCIPLINE_LEVELS`，顺序即强弱）：
 *  - `off`  —— 该段不注入（`renderDisciplineText` 返回空串）；
 *  - `lite` —— 基础纪律：禁止词库 / 消息形态 / 动作 / 输入识别 / 边界 / 指令确认；
 *  - `full` —— lite + 语态锚点 + 日记自检（≈1400 字符上限）。
 */
export type DisciplineLevel = 'off' | 'lite' | 'full'

/** `POST /discipline` 的返回（宿主回显写入的档位 + 最新 ActiveState）。 */
export interface SetDisciplineResult {
  /** 宿主回显的档位；拿不准时调用方按请求值兜底 */
  discipline?: string
  active?: ActiveState
}

/**
 * 切换纪律包档位。
 *
 * 语义上它是**全局写作偏好**（写 `_active.json`，换角色、退出全局都不重置），
 * 不是按卡的设置 —— 面板文案必须这么讲，别让用户以为只影响当前这张卡。
 *
 * 宿主未重启 / 版本旧时该路由不存在：`request` 会抛 `ApiUnavailableError`，
 * 调用方据此把胶囊置灰并提示一次，**不要**当操作失败弹红条（能力缺失，不是操作错误）。
 */
export function setDiscipline(level: DisciplineLevel): Promise<SetDisciplineResult> {
  return post<SetDisciplineResult>(ROUTES.discipline, { level })
}

/** 保存角色卡的结果。warnings 是后端软提示（世界书超限等）：**不拦截保存**，只是要展示给用户。 */
export interface SaveCharacterResult {
  name: string
  /** 软警告（世界书条目/总字数超预算之类）。老后端没有这个字段，调用方按空数组兜底。 */
  warnings?: string[]
}

/**
 * 保存角色卡。
 *
 * 三键并存（架构稿 C7）：card 是结构视图（编辑面），ccv3 是完整对象（世界书 / 未知键）。
 * 只发 card 时后端走纯结构合并（fromLegacyView）；带 ccv3 时以它为底再合并。
 * 不传 ccv3 就不塞这个键，避免用空对象覆盖掉后端的完整数据。
 */
export function saveCharacter(name: string, card: Card, ccv3?: Card): Promise<SaveCharacterResult> {
  return post<SaveCharacterResult>(ROUTES.saveCharacter, ccv3 === undefined ? { name, card } : { name, card, ccv3 })
}

/**
 * **只发完整 CCv3** 的保存（世界书改动 / 导入落地专用）。
 *
 * 为什么要单独一个函数，而不是给 `saveCharacter` 少传一个参数就完事：
 * C7 把 `character_book` 的权威通路交给 `ccv3`，而 `card` 那条分支是「结构重投影」。
 * 两个键一起发时，`character_book` 到底取哪一份取决于 store 内部的底稿选择顺序 ——
 * 那是别人代码里的实现细节，不该让「世界书有没有存进去」押在它上面。
 * 只发 `ccv3` 就把歧义消掉了：整卡回传、只改 `data.character_book`，ccv3 是唯一权威。
 *
 * 结构字段的保存仍走 `saveCharacter(name, card)`（不带 ccv3），两条链路互不越界。
 */
export function saveCharacterCcv3(name: string, ccv3: Card): Promise<SaveCharacterResult> {
  return post<SaveCharacterResult>(ROUTES.saveCharacter, { name, ccv3 })
}

// ---------------------------------------------------------------- 导入酒馆卡

/** 后端认得的三种卡格式（`src/import-card.ts` 的 `CardFormat`）。 */
export type ImportCardFormat = 'png' | 'charx' | 'json'

/**
 * 导入上限（与 `src/web.ts` 的 `IMPORT_BODY_LIMIT` 对齐）。
 *
 * 宿主只对 `/character/import` 放宽到 16 MB，而 base64 会膨胀 4/3 ——
 * 直接把「16 MB 的文件」放过去，请求体就 21 MB 了，后端会先一步拒掉并回
 * 「请求体过大（上限 16 MB）」。所以前端按换算后的**原始文件**上限先拦一道，
 * 文案里也说清是 base64 换算后的结果（免得用户以为面板比后端更小气）。
 */
export const IMPORT_LIMITS = {
  /** 宿主请求体上限（16 MB，仅此路由） */
  bodyBytes: 16 * 1024 * 1024,
  /** 前端允许的最大原始文件：16 MB × 3/4，再留一点 JSON 信封余量 */
  fileBytes: 11 * 1024 * 1024,
} as const

export interface ImportCharacterInput {
  /** 原始文件名（后端在卡内没名字时用它推 fallbackName，也用于报错文案） */
  fileName: string
  /** 文件内容的 base64（**不带** `data:...;base64,` 前缀） */
  dataBase64: string
}

/** `POST /character/import` 的返回：解析结果 + 同名冲突提示，**不写盘**。 */
export interface ImportCharacterResult {
  ok: true
  format: ImportCardFormat
  /** 解析器的提示（V2 卡被包成 V3、忽略 assets、PNG 不完整…），逐条展示给用户 */
  warnings: string[]
  /** 规范化后的完整 CCv3，确认后原样回传给 `/character/save` */
  ccv3: Card
  /** 卡内 `data.name`，空时后端已用文件名推过 */
  name: string
  /** 磁盘上已有同名角色时出现；确认覆盖由用户二次确认 */
  conflict?: { name: string }
}

/**
 * 解析一张卡（**不写盘**）。
 *
 * 解析错误由后端原样给出（「PNG 里没有找到 chara 数据」「ZIP 包不是有效的 CHARX」这类），
 * 这里不做任何归一化，UI 直接把 `error` 原文透出去 —— 压成「导入失败」等于把排查线索扔掉。
 */
export function importCharacter(input: ImportCharacterInput): Promise<ImportCharacterResult> {
  return request<ImportCharacterResult>(
    ROUTES.importCharacter,
    { method: 'POST', body: JSON.stringify({ fileName: input.fileName, dataBase64: input.dataBase64 }) },
    IMPORT_TIMEOUT_MS,
  )
}

/** 删除角色。withMemory=true 时连同日记一并删除。 */
export function deleteCharacter(name: string, withMemory = false): Promise<unknown> {
  return post(ROUTES.deleteCharacter, { name, withMemory })
}

// ---------------------------------------------------------------- 蒸馏（v2）

/**
 * 蒸馏流程文件信息（随包发布的 `distill/flow.md`）。
 *
 * `instruction` 就是「发进当前会话的那段话」：它只包含流程文件的绝对路径与一句要求，
 * 正文（阶段、字段契约、输出格式）由模型自己去读文件 —— 所以契约永远不进 system prompt，
 * 也不进这段指令（L2 原则的 v2 落地方式）。
 */
export interface DistillFlowInfo {
  ok: true
  /** flow.md 的绝对路径（模型按它去读文件） */
  path: string
  /** 要发进会话的指令全文 */
  instruction: string
  /** instruction 的字符数（面板用来判断会不会太长） */
  chars: number
  /** flow.md 自身的字符数（用于确认文件存在且非空） */
  flowChars: number
}

/** 读蒸馏流程文件与要发送的指令。 */
export function fetchDistillFlow(): Promise<DistillFlowInfo> {
  return request<DistillFlowInfo>(ROUTES.distillFlow)
}

// ---------------------------------------------------------------- 蒸馏（v3：全自动落盘）
//
// 主人要求「AI 直接完成到底直到卡落地保存，没必要让用户自己粘贴回来」。所以流程变成：
//   arm（拿指令 + 开启这次蒸馏窗口）→ 把指令发进会话 → AI 自己跑完并调用 awu_card_save 落盘。
// 面板不再接收/校验卡片，只负责「开始」与「看到新卡」（后者由面板轮询 /characters）。

/**
 * 一次「让 AI 干活」的窗口类型。
 *
 * - `distill`：从作品蒸馏一张**新卡**（宿主发 flow.md 手册）；
 * - `create`：给一张**已存在的骨架卡**补全人设（宿主发 flow-create.md 手册）。
 *
 * 两条流程共用 `/distill/arm`、`awu_card_save` 与同一套发送通道，只靠这个 kind 分流手册。
 */
export type DistillKind = 'distill' | 'create'

/** `GET /distill/state`：这次蒸馏窗口的状态。 */
export interface DistillState {
  ok: true
  /** 是否已经 arm 过（AI 的保存工具只在窗口内可用） */
  armed: boolean
  /** 窗口到期时间（ISO）；没有窗口时为 undefined */
  expiresAt?: string
  /** 当前窗口是哪种流程（老宿主可能没有这个字段）。 */
  kind?: DistillKind
  /** 最近一次由 AI 保存成功的卡（用于「刚才存了一张：xxx」） */
  lastSaved?: { name: string; at: string }
}

/** `POST /distill/arm`：开一次蒸馏窗口，并拿到要发进会话的指令。 */
export interface DistillArmResult {
  ok: true
  /** 要发进当前会话的那段话（含 flow.md 绝对路径 + 要求） */
  instruction: string
  /** flow.md 的绝对路径（调试/展示用，可能缺） */
  path?: string
  /** 窗口到期时间（ISO） */
  expiresAt?: string
  /** 这次窗口的流程类型；老宿主不回这个字段，调用方按请求时的 kind 兜底。 */
  kind?: DistillKind
}

/** 读这次蒸馏窗口的状态（打不开也不该影响主流程，调用方自己吞错）。 */
export function fetchDistillState(): Promise<DistillState> {
  return request<DistillState>(ROUTES.distillState)
}

/**
 * 开一次蒸馏窗口（`kind` 决定宿主发哪份手册）。
 *
 * `name` 只对 `create` 有意义：宿主用它把「要补全哪张骨架卡」钉进指令里
 * （补全完成后 AI 会按这个名字 + overwrite 覆盖同一张卡）。
 *
 * 宿主侧会给这次会话盖一个带过期的「允许 AI 落盘」标记——AI 的 `awu_card_save` 只在窗口内可用，
 * 过期自动失效，所以这个函数**总是先调**，再发送指令。
 */
export function armDistill(kind: DistillKind = 'distill', name?: string, sessionId?: string): Promise<DistillArmResult> {
  const body: Record<string, unknown> = { kind }
  if (name !== undefined && name.trim() !== '') body['name'] = name.trim()
  if (sessionId !== undefined && sessionId.trim() !== '') body['sessionId'] = sessionId.trim()
  return post<DistillArmResult>(ROUTES.distillArm, body)
}

/** 收掉窗口（用户取消 / 关弹层但没发出去时调用）。幂等。 */
export function disarmDistill(): Promise<unknown> {
  return post(ROUTES.distillDisarm)
}

/** 覆写角色日记。 */
export function saveDiary(name: string, entries: DiaryEntry[]): Promise<unknown> {
  return post(ROUTES.saveDiary, { name, entries })
}

/**
 * 忘记某个关键词：从日记、会话最近记录、角色卡里一起清掉。
 * `name` 省略时用当前启用角色。
 */
export function forgetKeyword(keyword: string, name?: string): Promise<ForgetResult> {
  return post<ForgetResult>(ROUTES.forget, { keyword, ...(name === undefined ? {} : { name }) })
}

/** 改写一条日记。`match` 优先；否则按 date/section/index 定位。 */
export function editDiary(name: string, patch: DiaryEditInput): Promise<DiaryEditResult> {
  return post<DiaryEditResult>(ROUTES.diaryEdit, { name, ...patch })
}

/**
 * 全新开始 / 彻底重置。
 *
 * - `scope: 'session'` —— 清空最近记录、心情、话题、轮数，**保留日记**；
 * - `scope: 'all'` —— 连日记一起清空。宿主侧强制要求 `confirmAll: true`，
 *   缺少时返回 400，所以这里一并发出。
 */
export function resetSession(
  scope: 'session' | 'all',
  name?: string,
): Promise<ResetResult> {
  const body: Record<string, unknown> = { scope }
  if (name !== undefined) body['name'] = name
  if (scope === 'all') body['confirmAll'] = true
  return post<ResetResult>(ROUTES.sessionReset, body)
}

/** 关系状态：标签、五档、起点锚定。 */
export function fetchRelation(name: string): Promise<RelationState & { ok: true }> {
  return request<RelationState & { ok: true }>(ROUTES.relation(name))
}

/**
 * 换一句开场。
 *
 * `history: true` 时后端不会改 openings（对话中不重发开场）；
 * `needGenerate: true` 表示卡里没有开场，需要模型生成候选后再带 `candidates` 调一次。
 */
export function nextOpening(name: string, candidates?: string[]): Promise<OpeningResult> {
  const body: Record<string, unknown> = { name }
  if (candidates !== undefined && candidates.length > 0) body['candidates'] = candidates
  return post<OpeningResult>(ROUTES.openingNext, body)
}

/** 开场三态，用来决定「换开场」按钮该显示什么。 */
export function fetchOpeningState(name: string): Promise<OpeningState & { ok: true }> {
  return request<OpeningState & { ok: true }>(ROUTES.openingState(name))
}

/**
 * 组装一张最小可用的角色卡（新建角色用）。
 *
 * 对齐 `src/store.ts` 的 REQUIRED_FIELDS：name / basic / personality / relationship / source。
 * 其余字段留空，交给用户后续在角色卡里补全——最少的信息也要能立刻启用。
 */
export function draftCard(name: string, role: string, blurb: string): Card {
  const basic: Record<string, unknown> = { 姓名: name }
  if (role !== '') basic['身份'] = role
  if (blurb !== '') basic['一句话背景'] = blurb
  return {
    name,
    basic,
    personality: {},
    relationship: {},
    voice: {},
    source: 'custom',
  }
}

/**
 * 这张卡里带了几条**酒馆正则脚本**（`regex_scripts`）。
 *
 * 本插件不执行正则脚本（DSH 没有对应的显示/提示词扩展点），但**字段一律保留**（卡是用户资产，
 * 删了不可逆）。所以面板要做的是「让用户看见它被屏蔽了」，而不是偷偷抹掉数据：
 *  - `data.regex_scripts`（ST 规范位置）
 *  - `data.extensions.regex_scripts` / 顶层 `extensions.regex_scripts`（野生卡常见）
 *  - `data.extensions.aiwu.imported.raw.regex_scripts`（导入时原样收进来的副本）
 *
 * 容错：数组按长度算，单值按 1 条算，取不到就是 0（面板据此**整条不显示**，不报错）。
 */
export function countRegexScripts(ccv3: Card | undefined): number {
  if (typeof ccv3 !== 'object' || ccv3 === null) return 0
  const asObject = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined
  const count = (value: unknown): number => {
    if (value === undefined || value === null) return 0
    return Array.isArray(value) ? value.length : 1
  }

  const data = asObject(ccv3['data']) ?? {}
  const dataExtensions = asObject(data['extensions']) ?? {}
  const ccv3Extensions = asObject(ccv3['extensions']) ?? {}
  const aiwu = asObject(dataExtensions['aiwu']) ?? {}
  const imported = asObject(aiwu['imported']) ?? {}
  const raw = asObject(imported['raw']) ?? {}

  return count(data['regex_scripts'])
    + count(dataExtensions['regex_scripts'])
    + count(ccv3Extensions['regex_scripts'])
    + count(raw['regex_scripts'])
}

/** 判断一个错误是不是「宿主还没提供这个接口」。 */
export function isUnavailable(error: unknown): error is ApiUnavailableError {
  return error instanceof ApiUnavailableError
}

/** 把任意抛出物转成一句人话。 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
