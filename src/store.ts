/**
 * AI WITH U · 存储层
 *
 * 磁盘格式（v0.2.0 起）：
 *   {root}/_index.json                       角色索引（path 只存相对路径）
 *   {root}/characters/<角色名>/card.json     **酒馆卡 CCv3 + schema 2**（旧 34 字段 / v1 卡读时归一，首次写盘落成 CCv3）
 *   {root}/characters/<角色名>/card.v1.bak.json  旧卡原件（首次迁移前写一次，回滚用）
 *   {root}/characters/<角色名>/diary.md      日记（按天分组：时间线 + 心情札记）
 *   {root}/characters/<角色名>/session.json  会话状态
 *   {root}/_active.json                      当前启用（插拔）状态
 *
 * 三条铁律（v0.2.0 新增，见 docs/design/2026-10-30-tavern-card.md）：
 *   1. **读时归一**：盘上是旧格式也能读（`normalizeCard` 在内存里补成 CCv3），
 *      只有真正写盘时才落成 CCv3——所以旧卡不会在"某次升级后凭空消失"。
 *   2. **保存契约 C7**：`saveCard({name, card?, ccv3?})`——`card` 是 schema 2 粗颗粒编辑视图（也兼容旧 34 字段视图入参），
 *      `ccv3` 是原始 CCv3；结构是权威、原生是投影；`extensions.aiwu` 与 `character_book` 一律原样保留。
 *   3. **写盘按角色串行**（`locked`）：`atomicWrite` 只防半个文件，防不了"读-改-写"丢更新；
 *      同一角色的写操作排队执行，跨角色并行。
 *
 * 所有写操作走原子写（临时文件 + rename），避免 DSH 崩溃时留下半个 JSON。
 * 会话状态的唯一写入口是 {@link Store.commitTurn}。
 * @module dsh-ai-with-u/store
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  type CharacterCardV3,
  type CardData,
  type CardView,
  normalizeCard,
  toCardView,
  fromCardView,
  cardName,
  cardSource,
  collectCardWarnings,
  forgetCardText,
  relationBaseline,
  removeSentences,
  stampCardTimes,
  assertCardLimits,
  RELATION_BANDS,
  type RelationBand,
} from './tavern.js'

export { relationBaseline, removeSentences, RELATION_BANDS }
export type { RelationBand }

import {
  PRESET_LIMITS,
  PRESET_VERSION,
  isValidPresetId,
  newPresetId,
  presetStats,
  validatePreset,
  type Preset,
  type PresetActive,
  type PresetIndex,
  type PresetIndexEntry,
  type PresetModule,
  type PresetSource,
} from './preset.js'
export type { Preset, PresetActive, PresetIndex, PresetIndexEntry, PresetModule, PresetSource }

export const INDEX_FILE = '_index.json'
export const ACTIVE_FILE = '_active.json'
/**
 * 「预置卡墓碑」：这些名字的卡被用户删过，`seedPresets` 重启时**不再复活**。
 *
 * 为什么必须有这个文件：`seedPresets` 的幂等判据是「目标 card.json 存不存在」，
 * 而"用户删掉预置卡"和"上次没种完"在磁盘上长得一模一样——没有墓碑就只能靠
 * 「目录在 = 种过」来猜，删掉的卡重启又回来（README:270 承诺的是"删了不会自己长回来"）。
 */
export const SEED_TOMBSTONE_FILE = '_seed_deleted.json'
/**
 * 「已种入的预置卡」登记（名字 → 种入时刻）。
 *
 * 墓碑只能记**预置卡**：用户自己建的卡被删掉时写墓碑是无意义的噪音（而且会让人以为
 * "自建卡也算预置"）。删卡时 Store 拿不到 `presets/` 目录，所以判断依据只能是
 * "这张卡当初是不是由 seedPresets 种进来的"——种入那一刻登记在这里。
 *
 * 迁移：老安装没有这个文件，下一次启动的 `seedPresets` 会把「种子里有、盘上也有」的名字
 * 补登记（那是之前种过、或用户自己放了同名卡——两种情况下"删掉不再复活"都是用户想要的结果）。
 */
export const SEED_INSTALLED_FILE = '_seed_installed.json'
/**
 * 会话绑定表（`{ [sessionId]: { character, boundAt } }`）。
 *
 * 「当前会话启用」写在这里，与全局启用（`_active.json`）互不影响；
 * 决议优先级：**会话绑定 > 全局启用 > 未启用**（见 `prompt.PromptController` 的解析方法）。
 */
export const SESSIONS_FILE = '_sessions.json'
/** 单个会话 id 的长度上限（它只是 JSON 的键，但要挡住异常长的垃圾输入）。 */
export const SESSION_ID_MAX_CHARS = 200
/**
 * 预设（提示词模块组）的落盘位置。
 *
 *   `_presets.json`        索引（列表页只读它）
 *   `presets/<id>.json`    单个预设正文
 *   `_presets_active.json` 启用态（全局 + 每会话），决议优先级：会话 > 全局 > 无
 *
 * 与 `_sessions.json` 同级：**所有预设写盘走 `#presets` 一把跨进程锁**。
 */
export const PRESETS_INDEX_FILE = '_presets.json'
export const PRESETS_DIR = 'presets'
export const PRESETS_ACTIVE_FILE = '_presets_active.json'
export const CHARACTERS_DIR = 'characters'
/** 旧格式卡的原件备份（首次迁移写一次，回滚用）。 */
export const BACKUP_FILE = 'card.v1.bak.json'
/** v0.6.0：旧 schema 1 的 CCv3 在首次写回 schema 2 之前的备份（回滚用）。 */
export const AIWU_V1_BACKUP_FILE = 'card.aiwu-v1.bak.json'
/** 损坏文件的改名前缀（不静默当成"不存在"）。 */
export const CORRUPT_PREFIX = 'card.json.corrupt-'

/** session.json 的 recent 滚动窗口上限（原 skill session_continuity §二：最近 3-5 轮）。 */
export const RECENT_WINDOW = 5
/** 单条 recent 摘要长度上限，防一条长消息吃掉整个窗口的 token 预算。 */
export const RECENT_ITEM_MAX_CHARS = 120
/** 关系档位变更日志上限：只留最近 50 条（超出丢最旧），防 session.json 无限膨胀。 */
export const RELATION_LOG_LIMIT = 50

/** 交互模式的真实取值（`session.json.mode` 与 `_active.json.mode` 共用）。 */
export type InteractionMode = 'text' | 'text+action'
export const INTERACTION_MODES: readonly InteractionMode[] = ['text', 'text+action']

/** 关系档位变更日志的一条。`from` 是变更前的档位（首次为起点档）。 */
export interface RelationLogItem {
  at: string
  from: string
  to: string
  why?: string
}

/**
 * 一条会话绑定：这个会话用哪张卡（与全局启用无关）。
 *
 * `dead: true` = **绑定的角色卡已被删除**：这条绑定要**留在磁盘上**（不要删），
 * 否则重启/重读之后就分不清「本来没绑」和「绑的卡没了」，会话会静默回落到全局角色
 * （用户以为在跟 A 聊，其实换成了 B）。`resolveTarget` 看到 dead 一律返回「未启用」。
 */
export interface SessionBinding {
  character: string
  /** 绑定时刻（本地时区 ISO，带偏移）。 */
  boundAt: string
  /** 绑定的卡已删除（保留原角色名，面板可显示「原先绑的是谁」）。 */
  dead?: boolean
}

export type SessionBindings = Record<string, SessionBinding>

/** 会话 id 规范化：只做「非空 + 长度」校验（它是 JSON 键，不落文件系统路径）。 */
export function normalizeSessionId(sessionId: string): string {
  const trimmed = String(sessionId ?? '').trim()
  if (trimmed === '') throw new Error('缺少 sessionId（会话绑定必须指名是哪个会话）')
  if ([...trimmed].length > SESSION_ID_MAX_CHARS) {
    throw new Error(`sessionId 太长（上限 ${SESSION_ID_MAX_CHARS} 字符）`)
  }
  return trimmed
}

/**
 * 交互模式的**统一解析顺序**：`session.json.mode` > `_active.json.mode` > `'text+action'`。
 *
 * 为什么 session 优先：会话文件是「这个角色在这个存档里怎么聊」的权威，
 * `_active.json` 只是全局兜底（旧版本只写过它，升级后不能丢掉用户的 text 选择）。
 * L1 渲染（prompt.ts）与 `/overview`（web.ts）都必须走这一个函数，否则两边会打架。
 */
export function resolveInteractionMode(
  session: Pick<SessionState, 'mode'> | undefined,
  active: Pick<ActiveState, 'mode'> | undefined,
): InteractionMode {
  const fromSession = session?.mode
  if (fromSession === 'text' || fromSession === 'text+action') return fromSession
  const fromActive = active?.mode
  if (fromActive === 'text' || fromActive === 'text+action') return fromActive
  return 'text+action'
}

/** 从 session.state 里读当前关系档位；脏值（手改/旧档）一律当作没写。 */
export function intimacyOf(session: Pick<SessionState, 'intimacy'> | undefined): RelationBand | undefined {
  const value = session?.intimacy
  return typeof value === 'string' && (RELATION_BANDS as readonly string[]).includes(value)
    ? value as RelationBand
    : undefined
}

/** 关系档位日志（只取结构合法的条目，最多 RELATION_LOG_LIMIT 条）。 */
export function relationLogOf(session: Pick<SessionState, 'relation_log'> | undefined): RelationLogItem[] {
  const raw = session?.relation_log
  if (!Array.isArray(raw)) return []
  return raw
    .filter(item => isRecord(item) && typeof item['at'] === 'string')
    .map(item => ({
      at: String(item['at']),
      from: String(item['from'] ?? ''),
      to: String(item['to'] ?? ''),
      ...(typeof item['why'] === 'string' && item['why'].trim() !== '' ? { why: item['why'].trim() } : {}),
    }))
    .slice(-RELATION_LOG_LIMIT)
}

/**
 * 跨进程锁参数。
 *
 * `locked()` 的 Map 只在**单个 Store 实例**内互斥；两个 DSH 实例（桌面 + web profile、
 * 或两个窗口）共用同一个数据根时仍会互相踩（实测 20 次并发只落 10 轮 + `EPERM rename`）。
 * 所以临界区里再拿一把文件锁：`<root>/.locks/<key>.lock`，独占创建，用完即删。
 */
const LOCK_DIR = '.locks'
/** 等锁上限：正常写盘是毫秒级，8 秒还没拿到基本是死锁/权限问题，宁可报错也别挂死。 */
const LOCK_WAIT_MS = 8000
/** 超过这个时间没释放的锁视为崩溃残留，直接清掉（避免一次崩溃永久锁死角色）。 */
const LOCK_STALE_MS = 15000

/** 锁文件名：可读前缀 + FNV 短哈希，避免中文/特殊字符在不同文件系统上出问题。 */
function lockKeyOf(key: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const prefix = key.replace(/[^\w.-]/gu, '_').slice(0, 24)
  return `${prefix}-${hash.toString(16)}`
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })

type Json = Record<string, unknown>

/** 当前启用状态。enabled=false 表示「已干净拔出」。 */
export interface ActiveState {
  enabled: boolean
  character?: string
  /** 启用时的 ISO 时间戳（含时区偏移），用于时间差感知。 */
  activatedAt?: string
  /** 会话交互模式：text | text+action */
  mode?: InteractionMode
  /**
   * 纪律包档位：off（不注入）/ lite（默认）/ full（lite + 语态锚点 + 日记自检）。
   * 和 mode 一样是「用户偏好」，`deactivate` 时保留，下次启用沿用。
   */
  discipline?: 'off' | 'lite' | 'full'
}

/** Windows 保留设备名（大小写不敏感，带扩展名同样保留）。 */
const WINDOWS_RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])

/** 角色名长度上限：留足余量给 `characters/<名>/card.v1.bak.json` 这类长路径。 */
export const NAME_MAX_CHARS = 64

/**
 * 角色名校验与规范化（**唯一入口**：目录名、索引键、`awu_card_save` 都走它）。
 *
 * v0.2.0 收紧（原文只拦 `/ \ . ..`）：
 *   - Windows 非法字符 `: * ? " < > |` 与控制字符；
 *   - 结尾的空格/点（NTFS 会静默裁掉，导致"名字看着一样但目录不同"）；
 *   - Windows 保留设备名（`CON` / `NUL` / `COM1` …，建目录会失败或建到意外位置）；
 *   - 超长名字（`NAME_MAX_CHARS`）。
 *
 * 只做"能不能安全当目录名"的判断，不做任何语义猜测。
 */
export function normalizeCharacterName(name: string): string {
  // 先做 NFC 归一：macOS 导出的卡常是 NFD，`é` 两种写法会变成两个视觉相同、实际不同的目录
  const trimmed = String(name ?? '').normalize('NFC').trim()
  if (trimmed === '') throw new Error('角色名不能为空')
  if (trimmed === '.' || trimmed === '..') throw new Error(`角色名不能是 ${trimmed}`)
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`角色名不能包含路径分隔符：${trimmed}`)
  }
  if (/[:*?"<>|]/u.test(trimmed)) {
    throw new Error(`角色名不能包含 Windows 非法字符 : * ? " < > |：${trimmed}`)
  }
  // 内部锁与队列以 `#` 开头的键（`#index` / `#sessions` / `#presets`）串行化。
  // 角色名如果也能以 `#` 开头，`#index` 这种名字会和内部队列撞名，保存卡时
  // `saveCard → touchIndex` 在同一个队列上自锁，后续所有写入永久挂起。
  if (trimmed.startsWith('#')) {
    throw new Error(`角色名不能以 # 开头（这是内部保留前缀）：${trimmed}`)
  }
  // eslint-disable-next-line no-control-regex -- 故意的：控制字符必须拦
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new Error(`角色名不能包含控制字符：${JSON.stringify(trimmed)}`)
  }
  if (/[. ]$/u.test(trimmed)) {
    throw new Error(`角色名结尾不能是空格或点（Windows 会静默裁掉）：${trimmed}`)
  }
  const base = trimmed.split('.')[0]?.toUpperCase() ?? ''
  if (WINDOWS_RESERVED.has(base)) {
    throw new Error(`「${trimmed}」是 Windows 保留设备名，不能用作角色名`)
  }
  if ([...trimmed].length > NAME_MAX_CHARS) {
    throw new Error(`角色名太长（上限 ${NAME_MAX_CHARS} 个字符）：${trimmed.slice(0, 20)}…`)
  }
  return trimmed
}

/** 内部别名：所有路径拼装都走同一份校验。 */
function normalizeName(name: string): string {
  return normalizeCharacterName(name)
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 原子写：先写 .tmp 再 rename，避免读到半个文件。 */
/** 拒绝把存储根指向盘符根或系统目录。 */
function assertSafeRoot(root: string): void {
  const parsed = parse(root)
  if (parsed.root === root) throw new Error(`存储根不能是磁盘根目录：${root}`)
  const lower = root.toLowerCase()
  const systemRoot = parsed.root.toLowerCase()
  const forbidden = ['\\windows', '\\program files', '\\program files (x86)', '\\programdata']
  if (forbidden.some(dir => lower === `${systemRoot}${dir}` || lower.startsWith(`${systemRoot}${dir}\\`))) {
    throw new Error(`存储根不能指向系统目录：${root}`)
  }
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(content, 'utf8')
    // 先刷盘再 rename：断电时宁可慢一点，也不要出现「文件名换了、内容还是半截」
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/**
 * 读 JSON。
 *
 * ⚠️ 这里是 `host.md` 的 P0-23：**损坏绝不能当成"不存在"**。
 * 文件不存在（首次使用）返回 undefined 且不留痕；JSON 语法错误则把文件改名成
 * `<file>.corrupt-<时间戳>` 备份、stderr 留痕、仍返回 undefined——
 * 让调用方（`ensureIndex`）能把这张卡继续留在索引里，用户不会看到"卡凭空消失"。
 */
async function readJson<T>(file: string): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    // 文件不存在是正常状态（首次使用），不需要报错；其余错误要留痕
    const code = (error as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      process.stderr.write(`[ai-with-u] 读取失败：${file}（${error instanceof Error ? error.message : String(error)}）\n`)
    }
    return undefined
  }
  try {
    // 记事本 / 某些导出工具会写 UTF-8 BOM；JSON.parse 见到 BOM 直接抛，
    // 旧行为会把整张卡当「损坏」改名隔离（用户视角=卡凭空消失）。这里统一剥掉。
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const backup = `${file}.corrupt-${Date.now()}`
    try {
      await rename(file, backup)
      process.stderr.write(`[ai-with-u] 文件损坏，已备份并跳过：${file} → ${backup}（${reason}）\n`)
    } catch (renameError) {
      process.stderr.write(`[ai-with-u] 文件损坏且备份失败：${file}（${reason}；备份失败：${renameError instanceof Error ? renameError.message : String(renameError)}）\n`)
    }
    return undefined
  }
}

/**
 * 本地时区的 ISO 8601 时间戳，**带 UTC 偏移**（如 `2026-08-08T22:30:00+08:00`）。
 * 原 skill session_continuity §三 要求 last_ts 保留偏移——`toISOString()` 给的是
 * UTC（`...Z`），跨时区读回会算错时间差，所以这里手写偏移。
 */
export function localIsoTimestamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** 本地日期分组标题：`YYYY MM DD`（原 skill diary_memory §一 的日期格式）。 */
export function localDiaryDate(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()} ${pad(date.getMonth() + 1)} ${pad(date.getDate())}`
}

export interface IndexEntry {
  path: string
  last_active?: string
  source?: string
}

export interface DiaryEntry {
  date: string
  timeline: string[]
  notes: string[]
}

export interface SessionState {
  recent?: string[]
  mood?: string
  topic?: string
  mode?: string
  last_ts?: string
  turn_count?: number
  /** 当前关系档位（五档之一，由模型按里程碑写回；缺省时以卡内起点档为准）。 */
  intimacy?: RelationBand
  /** 档位变更日志（上限 {@link RELATION_LOG_LIMIT} 条，超出丢最旧）。 */
  relation_log?: RelationLogItem[]
}

/** 一轮对话的写入素材，由宿主侧事件钩子采集后交给 {@link Store.commitTurn}。 */
export interface TurnInput {
  user?: string
  assistant?: string
  character?: string
  turnId?: string
  count?: boolean
  mode?: InteractionMode
  summary?: string
  topic?: string
  mood?: string
  now?: Date
}

/** 一轮写入的结果。written=false 时 reason 说明为什么没写。 */
export interface TurnCommitResult {
  written: boolean
  reason?: string
  character?: string
  session?: SessionState
}

/** `saveCard` 的入参（C7 三键契约）。 */
export interface SaveCardInput {
  name: string
  /** schema 2 编辑视图（也兼容旧 34 字段视图）。给了就重投影原生字段。 */
  card?: unknown
  /** 原始 CCv3。没给 card 时以它为底；给了 card 时它当底做结构覆盖。 */
  ccv3?: unknown
  /**
   * 只允许新建（重名即失败）。给模型写卡这类「可能被并发调用」的入口用，
   * 存在性检查必须和写盘在同一把角色锁内完成。
   */
  createOnly?: boolean
}

/** `createOnly` 撞上已有同名角色：调用方据此返回 name-conflict（包含已有卡摘要）。 */
export class CardExistsError extends Error {
  constructor(readonly name: string) {
    super(`已存在同名角色「${name}」`)
    this.name = 'CardExistsError'
  }
}

/**
 * `saveCard` 的返回：落盘的卡 + **软警告**（当前只有世界书超限这一类）。
 *
 * 警告是「保存成功但想让你知道」的信息，调用方可以直接丢掉（`writeCard` / 预置卡种入就不看它），
 * 面板/导入预览则应该透给用户 —— 文案与判定都在 `tavern.collectCardWarnings`（单一真源）。
 */
export interface SaveCardResult {
  name: string
  card: CharacterCardV3
  warnings: string[]
}

/** 列表项：`card` 是旧视图（面板读它），`ccv3` 是完整对象（世界书等原生字段从这走）。 */
export interface CharacterListItem {
  name: string
  card: CardView
  ccv3: CharacterCardV3
  source: string
  lastActive: string
  memoryCount: number
}

export class Store {
  readonly root: string
  /**
   * 同轮去重：按**角色**记录最近一次写入的 turnId，避免 pre-step 与 turn-stopping 双写。
   * 按角色分开是必须的——多个会话同时启用不同角色时，共用一个字段会让去重互相踩掉。
   */
  private readonly lastTurnId = new Map<string, string>()
  /** 按 key 串行化写操作（`#index` 全局一把，其余按角色名）。 */
  private readonly queues = new Map<string, Promise<void>>()

  constructor(root?: string) {
    const resolved = resolve(expandHome(
      root ?? process.env['AIWU_STORAGE_ROOT'] ?? join(homedir(), '.dsh', 'ai-with-u'),
    ))
    // 删除角色是递归的：存储根指错一次就是系统级事故（盘符根 / Windows 目录直接拒绝）
    assertSafeRoot(resolved)
    this.root = resolved
  }

  private dir(name: string): string {
    return join(this.root, CHARACTERS_DIR, normalizeName(name))
  }

  cardPath(name: string): string { return join(this.dir(name), 'card.json') }
  backupPath(name: string): string { return join(this.dir(name), BACKUP_FILE) }
  aiwuV1BackupPath(name: string): string { return join(this.dir(name), AIWU_V1_BACKUP_FILE) }
  diaryPath(name: string): string { return join(this.dir(name), 'diary.md') }
  sessionPath(name: string): string { return join(this.dir(name), 'session.json') }

  /**
   * 按 key 串行执行（解决 `host.md` P0-2：读-改-写丢更新）。
   * 前一个任务失败不阻塞后一个；队尾结算后自动清理，避免 Map 无限增长。
   *
   * 实例内队列负责「同进程不并发」，文件锁负责「跨实例/跨进程不并发」——
   * 两者缺一都会丢更新（实测量级：20 次并发丢 10 次）。
   */
  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = async (): Promise<T> => {
      const release = await this.acquireFileLock(key)
      try {
        return await fn()
      } finally {
        await release()
      }
    }
    const current = previous.then(run, run)
    const tail = current.then(() => undefined, () => undefined)
    this.queues.set(key, tail)
    try {
      return await current
    } finally {
      if (this.queues.get(key) === tail) this.queues.delete(key)
    }
  }

  /**
   * 取一把跨进程锁（独占创建 lockfile）。
   *
   * v0.5.1 修复锁协议（审查 H1）：
   *   - 拿锁时写入唯一 token（uuid + pid + 时间戳），闭包持有 token；
   *   - **释放前读回比对**：锁被 stale 抢占后原持有者放弃删除——否则会误删别人新建的
   *     合法锁，第三个进程跟进后锁级联失效，两个写者同时进临界区；
   *   - stale 判定升级为 pid 探活（见 {@link isLockStaleFile}）：mtime 单独判定会把
   *     「慢盘 / 杀软 / 大卡导致的慢临界区」误判成崩溃残留，删掉并发进入正在写的锁。
   */
  private async acquireFileLock(key: string): Promise<() => Promise<void>> {
    const dir = join(this.root, LOCK_DIR)
    await mkdir(dir, { recursive: true })
    const file = join(dir, `${lockKeyOf(key)}.lock`)
    const deadline = Date.now() + LOCK_WAIT_MS
    const token = `${randomUUID()} ${process.pid} ${Date.now()}`
    for (;;) {
      try {
        const handle = await open(file, 'wx')
        try { await handle.writeFile(token, 'utf8') } finally { await handle.close() }
        // 释放：锁文件内容还是自己的 token 才删；读不到 / 内容变了 = 已被 stale 抢占，
        // 放弃删除（当前锁是别人新建的合法锁，删掉就级联失效）。
        return async () => {
          let current: string
          try {
            current = await readFile(file, 'utf8')
          } catch {
            return // 锁已经不在了（或读不到）：无需也不应再删
          }
          if (current !== token) return // 不是自己的锁：绝不删除
          await rm(file, { force: true })
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code !== 'EEXIST') throw error
        try {
          if (await this.isLockStaleFile(file)) {
            await rm(file, { force: true })
            continue
          }
        } catch {
          // 锁文件刚被别人删掉/还没建好：直接重试
          continue
        }
        if (Date.now() > deadline) throw new Error(`等待存储锁超时（${key}），可能有另一个 DSH 实例正在写入`)
        await sleep(15)
      }
    }
  }

  /**
   * 锁文件是不是崩溃残留：优先解析锁内容里的 pid 做探活（`process.kill(pid, 0)`）；
   * pid 解析不了 / 探活结果不可靠时退回 mtime + {@link LOCK_STALE_MS}。
   *
   * 探活语义（Windows / POSIX 一致）：ESRCH = 进程不存在（崩溃残留）；
   * EPERM = 进程存在但无权限发信号（**视为存活**）；其余异常回退 mtime。
   * 旧格式锁内容是 `pid 时间戳` 两段（升级前的残留，按同样两条路径解析）。
   */
  private async isLockStaleFile(file: string): Promise<boolean> {
    let content: string
    try {
      content = await readFile(file, 'utf8')
    } catch {
      return true // 锁文件已消失（他人刚删）：让调用方直接重试抢锁
    }
    const fields = content.trim().split(/\s+/u)
    const pidIndex = fields.length >= 3 ? 1 : 0 // 新 token（uuid pid ts）→ pid 在第 2 段；旧格式（pid ts）→ 第 1 段
    const pid = Number(fields[pidIndex])
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0) // 探活：不发信号，只为确认进程存在
        return false
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (code === 'ESRCH') return true // 进程不存在：崩溃残留
        if (code === 'EPERM') return false // 权限不足但进程存在：视为存活
        // 其它异常探不了活：退回 mtime
      }
    }
    try {
      const info = await stat(file)
      return Date.now() - info.mtimeMs > LOCK_STALE_MS
    } catch {
      return true // stat 读不到：锁刚被删，可重试
    }
  }

  // ---------------------------------------------------------------- 索引

  async readIndex(): Promise<Record<string, IndexEntry>> {
    return (await readJson<Record<string, IndexEntry>>(join(this.root, INDEX_FILE))) ?? {}
  }

  /**
   * 索引自检：索引缺失 / 损坏 / 条目失效时扫描 characters/ 目录重建。
   * 刻意不静默丢卡（对齐原项目 character_card.md §3.1）：
   * **有 `.corrupt-` 备份的卡即使 card.json 已被改名，也保留索引条目**。
   */
  async ensureIndex(): Promise<{ index: Record<string, IndexEntry>; rebuilt: boolean; broken: string[] }> {
    return this.locked('#index', async () => {
    const broken: string[] = []
    let index = await this.readIndex()
    const dirRoot = join(this.root, CHARACTERS_DIR)
    let names: string[] = []
    try {
      names = (await readdir(dirRoot, { withFileTypes: true }))
        .filter(e => e.isDirectory())
        .map(e => e.name)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        process.stderr.write(`[ai-with-u] 扫描 characters/ 失败：${error instanceof Error ? error.message : String(error)}\n`)
      }
      names = []
    }

    // 损坏备份保护：这些名字即使卡文件读不出来也不从索引里消失
    const preserved: Record<string, IndexEntry> = {}
    for (const [name, entry] of Object.entries(index)) {
      const target = resolve(this.root, entry?.path ?? '')
      const dir = dirname(target)
      if (await hasCorruptBackup(dir)) preserved[name] = entry
    }

    let needsRebuild = Object.keys(index).length === 0 && names.length > 0
    for (const [name, entry] of Object.entries(index)) {
      const target = resolve(this.root, entry?.path ?? '')
      if (!existsSync(target)) needsRebuild = true
    }
    // 反向对账：目录里多出来、索引里没有的卡（手动拷入 / 删除与保存交错产生的孤儿）
    // 以前只有「索引为空 / 条目失效」才重建，于是这些卡永远看不见。
    if (!needsRebuild) {
      const known = new Set(Object.values(index).map(entry => entry?.path ?? ''))
      for (const dirName of names) {
        if (!known.has(`${CHARACTERS_DIR}/${dirName}/card.json`)) { needsRebuild = true; break }
      }
    }

    if (needsRebuild) {
      const rebuilt: Record<string, IndexEntry> = {}
      for (const dirName of names) {
        const dir = join(dirRoot, dirName)
        const raw = await readJson<Json>(join(dir, 'card.json'))
        if (raw === undefined) {
          // 卡文件缺失或损坏：目录里有备份就保留（不静默丢卡），彻底没有才记 broken
          const backup = await hasCorruptBackup(dir)
          if (backup || existsSync(join(dir, BACKUP_FILE))) {
            const session = await readJson<SessionState>(join(dir, 'session.json'))
            const keptByName = preserved[dirName]
            rebuilt[dirName] = {
              path: `${CHARACTERS_DIR}/${dirName}/card.json`,
              last_active: session?.last_ts ?? keptByName?.last_active ?? '',
              source: keptByName?.source ?? 'custom',
            }
          } else {
            broken.push(dirName)
          }
          continue
        }
        const card = normalizeCard(raw, { fallbackName: dirName })
        // 目录名是主键（saveCard 会把 data.name 对齐目录名）：旧实现用卡内名字当索引键，
        // 一旦用户手改过 card.json 的 name，面板就会「索引里有、列表里没有」。
        const session = await readJson<SessionState>(join(dir, 'session.json'))
        rebuilt[dirName] = {
          path: `${CHARACTERS_DIR}/${dirName}/card.json`,
          last_active: session?.last_ts ?? '',
          source: cardSource(card),
        }
      }
      for (const [name, entry] of Object.entries(preserved)) {
        if (rebuilt[name] === undefined) rebuilt[name] = entry
      }
      index = rebuilt
      await atomicWrite(join(this.root, INDEX_FILE), `${JSON.stringify(rebuilt, null, 2)}\n`)
    }
    return { index, rebuilt: needsRebuild, broken }
    })
  }

  private async touchIndex(name: string, source?: string, lastActive?: string): Promise<void> {
    await this.locked('#index', async () => {
      const index = await this.readIndex()
      index[name] = {
        path: `${CHARACTERS_DIR}/${normalizeName(name)}/card.json`,
        last_active: lastActive ?? localIsoTimestamp(),
        source: source ?? index[name]?.source ?? 'custom',
      }
      await atomicWrite(join(this.root, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`)
    })
  }

  // ---------------------------------------------------------------- 角色卡

  async listCharacters(): Promise<CharacterListItem[]> {
    const { index } = await this.ensureIndex()
    const out: CharacterListItem[] = []
    for (const [name, entry] of Object.entries(index)) {
      const ccv3 = await this.readCcV3(name)
      if (ccv3 === undefined) continue
      const view = toCardView(ccv3)
      const diary = await this.readDiary(name)
      const session = await this.readSession(name)
      out.push({
        name,
        card: view,
        ccv3,
        source: entry.source ?? cardSource(ccv3),
        lastActive: entry.last_active || session?.last_ts || '',
        memoryCount: diary.reduce((n, d) => n + d.timeline.length, 0),
      })
    }
    out.sort((a, b) => (b.lastActive || '').localeCompare(a.lastActive || ''))
    return out
  }

  /**
   * 读角色卡的 **schema 2 粗颗粒编辑视图**（面板 / 工具消费，9 组 18 字段）。
   * 完整 CCv3 走 {@link Store.readCcV3}。
   */
  async readCard(name: string): Promise<CardView | undefined> {
    const card = await this.readCcV3(name)
    return card === undefined ? undefined : toCardView(card)
  }

  /** `readCard` 的别名（语义更直白，给新代码用）。 */
  async readCardView(name: string): Promise<CardView | undefined> {
    return this.readCard(name)
  }

  /**
   * 读角色卡 → 规范化的 CCv3（**内存里归一**，不写盘）。
   * 旧格式卡在这一步被 `normalizeCard` 补成 CCv3，所以调用方永远只看一种形状。
   */
  async readCcV3(name: string): Promise<CharacterCardV3 | undefined> {
    const raw = await readJson<Json>(this.cardPath(name))
    if (raw === undefined) return undefined
    return normalizeCard(raw, { fallbackName: normalizeName(name) })
  }

  /**
   * 保存角色卡（**C7 三键契约**）。
   *
   * - 只给 `card`：以现有 CCv3 为底，用结构视图覆盖 → 重投影原生字段；
   *   `extensions.aiwu` 没被覆盖的键、`character_book`、别人的 `extensions.*` 原样保留。
   * - 只给 `ccv3`：`normalizeCard` 补默认值（结构从原生反推，只填空不覆盖）。
   * - 都给：以 `ccv3` 为底，再用 `card` 覆盖结构。
   *
   * 首次把旧格式卡写成 CCv3 之前，先落一份 `card.v1.bak.json`（不覆盖已有备份）；
   * 备份失败则整体失败（宁可不迁移，也不留半截）。
   *
   * 返回值带 `warnings`：五个原生位超限仍抛错（无预算直进提示词），世界书超限只警告不拦
   * （注入有预算，见 `tavern.collectCardWarnings`）。**绝不静默截断**。
   */
  async saveCard(input: SaveCardInput): Promise<SaveCardResult> {
    const safe = normalizeName(input.name)
    return this.locked(safe, async () => {
      // Windows 文件系统大小写不敏感：`Alice` 与 `alice` 会写进同一目录、互相覆盖日记。
      // 保存前挡住「仅大小写/编码不同」的重名，比事后修补便宜得多。
      await this.assertNoCaseVariant(safe)
      const existingRaw = await readJson<Json>(this.cardPath(safe))
      if (input.createOnly === true && existingRaw !== undefined) throw new CardExistsError(safe)
      const base = isRecord(input.ccv3) ? input.ccv3 : existingRaw
      const hasCard = input.card !== undefined && isRecord(input.card)
      const hasCcv3 = input.ccv3 !== undefined && isRecord(input.ccv3)
      if (!hasCard && !hasCcv3) throw new Error('保存角色卡需要 card（schema 2 编辑视图）或 ccv3（完整 CCv3）之一')

      let next: CharacterCardV3
      if (hasCard && isRecord(input.card)) {
        next = fromCardView(input.card as CardView, base as CharacterCardV3 | Json | undefined)
      } else {
        next = normalizeCard(base, { fallbackName: safe })
      }
      // 目录名是主键：卡内名字跟目录名走（改卡名不在本轮范围，见设计文档 M3）
      next.data.name = safe
      if (!Array.isArray(next.data.tags)) next.data.tags = []
      // 只有「无预算直进提示词」的五个原生位是硬拦；世界书超限走软警告（不拦、不截断）
      assertCardLimits(next)
      const warnings = collectCardWarnings(next)
      stampCardTimes(next, new Date())
      await this.writeCardUnlocked(safe, next, existingRaw)
      return { name: safe, card: next, warnings }
    })
  }

  /** 有没有「只有大小写/Unicode 归一不同」的既有目录（会落到同一个 Windows 目录）。 */
  private async assertNoCaseVariant(name: string): Promise<void> {
    const dirRoot = join(this.root, CHARACTERS_DIR)
    let entries: string[] = []
    try {
      entries = await readdir(dirRoot)
    } catch {
      return
    }
    const fold = (value: string): string => value.normalize('NFC').toLowerCase()
    const mine = fold(name)
    const clash = entries.find(entry => entry !== name && fold(entry) === mine)
    if (clash !== undefined) {
      throw new Error(`已存在仅大小写/编码不同的角色「${clash}」：Windows 上两者会写进同一目录，请换一个名字`)
    }
  }

  /**
   * 低层写卡：`ccv3` 形状直接落，旧视图则按 C7 合并。
   * （`forget` / `rotateOpening` / 预置卡种入都用它，调用方负责持锁。）
   */
  async writeCard(name: string, card: unknown): Promise<void> {
    const safe = normalizeName(name)
    if (isRecord(card) && card['spec'] === 'chara_card_v3' && isRecord(card['data'])) {
      await this.saveCard({ name: safe, ccv3: card })
      return
    }
    await this.saveCard({ name: safe, card })
  }

  /** 真正落盘的一步：备份旧卡 → 原子写 → 更新索引。调用方必须已持锁。 */
  private async writeCardUnlocked(name: string, card: CharacterCardV3, existingRaw: Json | undefined): Promise<void> {
    // 防御：forget / rotateOpening 等调用方可能没传 existingRaw。
    // 不自己读一次就会漏写 card.v1.bak.json（旧格式卡被就地升级后无原件可回滚）。
    const onDisk = existingRaw ?? await readJson<Json>(this.cardPath(name))
    const legacyOnDisk = onDisk !== undefined && onDisk['spec'] !== 'chara_card_v3'
    if (legacyOnDisk) {
      const backup = this.backupPath(name)
      if (!existsSync(backup)) {
        await atomicWrite(backup, `${JSON.stringify(onDisk, null, 2)}\n`)
      }
    } else if (isRecord(onDisk) && onDisk['spec'] === 'chara_card_v3' && isRecord(onDisk['data'])) {
      // v0.6.0：旧 schema 1 的 CCv3 在首次写回 schema 2 前留原件（已 schema 2 的不再重复备份）。
      const data = onDisk['data'] as Json
      const ext = isRecord(data['extensions']) ? data['extensions'] : {}
      const aiwu = isRecord(ext['aiwu']) ? ext['aiwu'] : undefined
      const oldSchema = aiwu !== undefined && (aiwu['schema'] !== 2
        || ['basic', 'voice', 'personality', 'relationship', 'world', 'interactionPref'].some(key => isRecord(aiwu[key])))
      if (oldSchema) {
        const backup = this.aiwuV1BackupPath(name)
        if (!existsSync(backup)) {
          await atomicWrite(backup, `${JSON.stringify(onDisk, null, 2)}\n`)
        }
      }
    }
    await atomicWrite(this.cardPath(name), `${JSON.stringify(card, null, 2)}\n`)
    await this.touchIndex(name, cardSource(card))
  }

  async deleteCharacter(name: string, withMemory = false): Promise<void> {
    const safe = normalizeName(name)
    // 删除也走按角色锁：否则它与并发的 saveCard 交错，会留下「文件在、索引没了」的孤儿目录
    await this.locked(safe, async () => {
      if (withMemory) {
        await rm(this.dir(safe), { recursive: true, force: true })
      } else {
        await rm(this.cardPath(safe), { force: true })
      }
      await this.locked('#index', async () => {
        const index = await this.readIndex()
        delete index[safe]
        await atomicWrite(join(this.root, INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`)
        // 墓碑只对**预置卡**有意义（自建卡删了不该在墓碑里留名）：先查种入登记，
        // 命中才写墓碑 —— 这样「删掉预置卡 → 重启不复活」与「自建卡照常删」同时成立。
        const seededNames = await this.readSeededNames()
        if (seededNames[safe] !== undefined) await this.markSeedDeletedUnlocked(safe)
      })
    })
  }

  // ---------------------------------------------------------------- 日记

  /**
   * 解析 diary.md：`## YYYY MM DD` 分天，`**时间线**` 与 `**心情札记**` 两段。
   * 格式判定宽松——原项目允许模型手写，容错比严格更重要。
   */
  async readDiary(name: string): Promise<DiaryEntry[]> {
    return this.parseDiaryText(await this.readDiaryText(name), name)
  }

  /** 读日记原文；不存在时返回空串。展示「原文」视图与定点改写都用它。 */
  async readDiaryText(name: string): Promise<string> {
    try {
      return await readFile(this.diaryPath(name), 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        process.stderr.write(`[ai-with-u] 读取日记失败：${this.diaryPath(name)}（${error instanceof Error ? error.message : String(error)}）\n`)
      }
      return ''
    }
  }

  parseDiaryText(text: string, name: string): DiaryEntry[] {
    const entries: DiaryEntry[] = []
    let current: DiaryEntry | undefined
    let section: 'timeline' | 'notes' | undefined
    for (const raw of text.split(/\r?\n/u)) {
      const line = raw.trimEnd()
      // 日期分隔符放宽：模型常写 `2026-10-05` / `2026/10/05`，旧解析器只认空格，
      // 写进去就再也读不回来（下一次写入还会把它整段删掉）。
      const dateMatch = /^##\s+(\d{4})\s*[-/. ]\s*(\d{1,2})\s*[-/. ]\s*(\d{1,2})\s*$/u.exec(line)
      if (dateMatch !== null) {
        const pad = (n: string): string => n.padStart(2, '0')
        current = {
          date: `${dateMatch[1]} ${pad(dateMatch[2] ?? '')} ${pad(dateMatch[3] ?? '')}`,
          timeline: [],
          notes: [],
        }
        entries.push(current)
        section = undefined
        continue
      }
      if (current === undefined) continue
      if (/^\*\*时间线\*\*/u.test(line)) { section = 'timeline'; continue }
      if (/^\*\*心情札记\*\*/u.test(line)) { section = 'notes'; continue }
      const body = line.replace(/^-\s+/u, '').trim()
      if (body === '') continue
      if (section === 'timeline') current.timeline.push(body)
      // 札记段：`>` 只是写入器的装饰，用户/模型手写时常常没有它；
      // 以前不带 `>` 的行会被静默丢弃、下一次重写就永久消失，这里一律收下。
      else if (section === 'notes') current.notes.push(body.replace(/^>\s*/u, '').trim())
      // 没有 `**时间线**` 分节的自由文本：以前整行丢掉（用户手写 / 老版本写下的日记，
      // 下一次「追加一条」触发整份重写时**永久消失**）。没有分节标记就按时间线收下——
      // 内容保住；下次写盘会补上 `**时间线**` 小标题，那是格式规范化，不是删内容。
      else current.timeline.push(body)
    }
    return entries
  }

  /** 追加式写入：同日追加到当天段落（同角色串行，防并发丢更新）。 */
  async appendDiary(name: string, date: string, timeline: string[], notes: string[]): Promise<void> {
    const safe = normalizeName(name)
    // 写入侧必须先规范化：否则 `2026-10-05` 会落成解析器永远匹配不到的块
    const canonical = normalizeDiaryDate(date)
    await this.locked(safe, async () => {
      await this.appendDiaryUnlocked(safe, canonical, timeline, notes)
    })
  }

  /**
   * 写日记 **并在同一个临界区里**更新会话的 topic / mood（`awu_diary_write` 用）。
   *
   * 为什么必须同一事务：日记与 session 是两个文件，分两次 `locked` 会与并发 `commitTurn`
   * 交错，出现「日记写成功、topic 被后写的 commitTurn 覆盖」这类静默丢更新。
   * 这里读改写全在一个锁里，等价于原有 `commitTurn` 的原子性。
   *
   * topic / mood 传空串等价于「不改」：模型没把握时不要清空已有话题。
   */
  async appendDiaryWithNote(
    name: string,
    date: string,
    timeline: string[],
    notes: string[],
    note: { topic?: string; mood?: string } = {},
  ): Promise<SessionState | undefined> {
    const safe = normalizeName(name)
    const canonical = normalizeDiaryDate(date)
    const topic = typeof note.topic === 'string' ? note.topic.trim() : ''
    const mood = typeof note.mood === 'string' ? note.mood.trim() : ''
    return this.locked(safe, async () => {
      await this.appendDiaryUnlocked(safe, canonical, timeline, notes)
      if (topic === '' && mood === '') return this.readSession(safe)
      const previous = (await this.readSession(safe)) ?? {}
      const next: SessionState = { ...previous }
      if (topic !== '') next.topic = topic
      if (mood !== '') next.mood = mood
      await this.writeSessionUnlocked(safe, next)
      return next
    })
  }

  /** 日记追加的实现（调用方必须已持该角色的锁）。 */
  private async appendDiaryUnlocked(
    name: string,
    canonicalDate: string,
    timeline: string[],
    notes: string[],
  ): Promise<void> {
    const entries = await this.readDiary(name)
    const existing = entries.find(e => e.date === canonicalDate)
    if (existing !== undefined) {
      existing.timeline.push(...timeline)
      existing.notes.push(...notes)
    } else {
      entries.push({ date: canonicalDate, timeline: [...timeline], notes: [...notes] })
    }
    await this.writeDiaryUnlocked(name, entries)
  }

  async writeDiary(name: string, entries: DiaryEntry[]): Promise<void> {
    const safe = normalizeName(name)
    // 面板整体覆盖写盘也走同一个规范化，别让一条脏日期毁掉整份日记
    const normalized = entries.map(entry => ({ ...entry, date: normalizeDiaryDate(entry.date) }))
    await this.locked(safe, async () => { await this.writeDiaryUnlocked(safe, normalized) })
  }

  private async writeDiaryUnlocked(name: string, entries: DiaryEntry[]): Promise<void> {
    // 条目内换行会破坏「一行一条」的格式：写入前拍平，避免自己写出读不回来的文件
    const flatten = (item: string): string => String(item ?? '').replace(/\s*\r?\n\s*/gu, ' ').trim()
    // 标题沿用文件里那个（用户改成「和她的日子」之后不能被每次追加覆盖回默认值）
    const blocks = [await this.diaryTitleOf(name)]
    for (const entry of entries) {
      blocks.push(`\n## ${entry.date}`)
      const timeline = entry.timeline.map(flatten).filter(s => s !== '')
      if (timeline.length > 0) {
        blocks.push('**时间线**')
        for (const item of timeline) blocks.push(`  ${item}`)
      }
      const notes = entry.notes.map(flatten).filter(s => s !== '')
      if (notes.length > 0) {
        blocks.push('\n**心情札记**')
        for (const item of notes) blocks.push(`> ${item}`)
      }
    }
    await atomicWrite(this.diaryPath(name), `${blocks.join('\n')}\n`)
  }

  /**
   * 日记正文的一级标题（`# …`）。
   *
   * 旧实现每次写盘都硬写 `# {name}的日记`：用户（或面板）把标题改成「和她的日子」之后，
   * **下一次追加日记就把它覆盖回去**——内容都在，标题丢了，而且是静默的。
   * 规则：沿用文件里第一个一级标题；没有（新文件 / 只有日期分组）才按默认值生成。
   */
  private async diaryTitleOf(name: string): Promise<string> {
    const fallback = `# ${name}的日记`
    let text: string
    try {
      text = await readFile(this.diaryPath(name), 'utf8')
    } catch {
      return fallback
    }
    for (const raw of text.split(/\r?\n/u)) {
      const line = raw.trim()
      // 只认一级标题：`## 2026 10 05` 是日期分组，不能当标题沿用
      if (/^#[^#\s]/u.test(line) || /^#\s+\S/u.test(line)) return line
      if (/^##\s/u.test(line)) break // 已经进入日期分组：上面没有标题
    }
    return fallback
  }

  // ---------------------------------------------------------------- 会话

  async readSession(name: string): Promise<SessionState | undefined> {
    return readJson<SessionState>(this.sessionPath(name))
  }

  async writeSession(name: string, session: SessionState): Promise<void> {
    const safe = normalizeName(name)
    await this.locked(safe, async () => { await this.writeSessionUnlocked(safe, session) })
  }

  /**
   * 带锁切换交互模式。
   *
   * 旧实现是「读 → 锁外写」，与并发的 `commitTurn` 撞上会丢一轮 recent；
   * 统一收进 Store 后，读改写在同一个临界区里完成。
   *
   * v0.2.0 起：没有 session.json 时**建一个最小的**（只含 mode）——
   * 「切换纯文本」是用户的明确动作，不能因为还没聊过就静默丢掉（awu_mode / POST /mode 都靠它）。
   */
  async setMode(name: string, mode: InteractionMode): Promise<SessionState> {
    const safe = normalizeName(name)
    return this.locked(safe, async () => {
      const session = (await this.readSession(safe)) ?? {}
      const next: SessionState = { ...session, mode }
      await this.writeSessionUnlocked(safe, next)
      return next
    })
  }

  private async writeSessionUnlocked(name: string, session: SessionState): Promise<void> {
    await atomicWrite(this.sessionPath(name), `${JSON.stringify(session, null, 2)}\n`)
    await this.touchIndex(name, undefined, session.last_ts)
  }

  /**
   * 把一轮对话合并进 session.json（**核心写入口**）。
   *
   * 语义（逐条对齐原 skill `extended/session_continuity.md`）：
   *   - `turn_count`：仅对话轮 +1（展示类指令传 count=false 不计数），跨会话累计；
   *   - `last_ts`：本地时区 ISO 8601，**带 UTC 偏移**；
   *   - `recent`：滚动窗口，新摘要追加到末尾，超出 {@link RECENT_WINDOW} 的从头部丢弃；
   *   - `topic` / `mood`：显式给出才覆盖；
   *   - `mode`：交互模式随写盘同步（**不再默认篡改**成 `text+action`，见 host.md P0-4）。
   *
   * 同一 turnId 重复调用只写一次（幂等）。角色未启用时不制造会话文件。
   */
  async commitTurn(input: TurnInput = {}): Promise<TurnCommitResult> {
    const name = input.character ?? await this.activeCharacter()
    if (name === undefined) return { written: false, reason: '当前没有启用角色' }
    const safe = normalizeName(name)
    if (input.turnId !== undefined && this.lastTurnId.get(safe) === input.turnId) {
      return { written: false, reason: '本轮已写入', character: safe, session: await this.readSession(safe) }
    }

    return this.locked(safe, async () => {
      if (input.turnId !== undefined && this.lastTurnId.get(safe) === input.turnId) {
        return { written: false, reason: '本轮已写入', character: safe, session: await this.readSession(safe) }
      }
      const previous = (await this.readSession(safe)) ?? {}
      const summary = normalizeSummary(input)
      const recent = [...(previous.recent ?? [])]
      if (summary !== undefined) {
        if (recent[recent.length - 1] !== summary) recent.push(summary)
        while (recent.length > RECENT_WINDOW) recent.shift()
      }

      const next: SessionState = {
        ...previous,
        recent,
        turn_count: Math.max(0, Number(previous.turn_count ?? 0) || 0) + (input.count === false ? 0 : 1),
        last_ts: localIsoTimestamp(input.now ?? new Date()),
      }
      if (input.topic !== undefined) next.topic = input.topic
      if (input.mood !== undefined) next.mood = input.mood
      if (input.mode !== undefined) next.mode = input.mode

      await this.writeSessionUnlocked(safe, next)
      if (input.turnId !== undefined) this.lastTurnId.set(safe, input.turnId)
      return { written: true, character: safe, session: next }
    })
  }

  /** 当前启用角色（读 _active.json）。 */
  async activeCharacter(): Promise<string | undefined> {
    const active = await this.readActive()
    return active.enabled ? active.character : undefined
  }

  // ---------------------------------------------------------------- 指令：忘记

  /**
   * 「忘记{事情}」：三处同步定点清理。
   *
   *   ① diary.md：命中的时间线条目整条删除；心情札记按条删除；
   *   ② session.json：`recent` 中相关摘要删除，`topic` 命中则清空；
   *   ③ card.json：**全卡按句手术**（`forgetCardText`）——遍历 `extensions.aiwu` 整棵树 +
   *      世界书条目 + 外部原文 + 开场白，删完重投影原生字段。
   *
   * ⚠️ v0.1 只认 `memory_anchor` / `dynamic_state` 两个旧键，迁到 CCv3 后会**静默失效**
   * （界面提示成功、卡里一个字没少）。现在返回 `card.scanned`，扫过 0 处会带 warning。
   */
  async forget(name: string, keyword: string): Promise<ForgetResult> {
    const safe = normalizeName(name)
    const keywords = splitKeywords(keyword)
    if (keywords.length === 0) throw new Error('请给出要忘记的内容')
    const hit = (text: string): boolean => keywords.some(k => text.includes(k))

    return this.locked(safe, async () => {
      // ① 日记
      const entries = await this.readDiary(safe)
      const removedTimeline: string[] = []
      const removedNotes: string[] = []
      const kept: DiaryEntry[] = []
      for (const entry of entries) {
        const timeline = entry.timeline.filter((item) => {
          if (!hit(item)) return true
          removedTimeline.push(`${entry.date}｜${item}`)
          return false
        })
        const notes = entry.notes.filter((item) => {
          if (!hit(item)) return true
          removedNotes.push(`${entry.date}｜${item}`)
          return false
        })
        kept.push({ date: entry.date, timeline, notes })
      }
      const diaryChanged = removedTimeline.length + removedNotes.length > 0
      if (diaryChanged) await this.writeDiaryUnlocked(safe, kept)

      // ② 会话摘要
      const session = await this.readSession(safe)
      let sessionChanged = false
      let nextSession: SessionState | undefined
      if (session !== undefined) {
        nextSession = { ...session }
        if (Array.isArray(session.recent)) {
          const recent = session.recent.filter(item => !hit(item))
          if (recent.length !== session.recent.length) { nextSession.recent = recent; sessionChanged = true }
        }
        if (typeof session.topic === 'string' && hit(session.topic)) { nextSession.topic = ''; sessionChanged = true }
        if (sessionChanged) await this.writeSessionUnlocked(safe, nextSession)
      }

      // ③ 角色卡（全卡按句手术）
      const card = await this.readCcV3(safe)
      let removedCard: string[] = []
      let scanned = { fields: 0, entries: 0, rawFields: 0 }
      let cardWarnings: string[] = []
      if (card !== undefined) {
        const result = forgetCardText(card, keywords)
        removedCard = result.removed
        scanned = result.scanned
        cardWarnings = result.warnings
        if (removedCard.length > 0) {
          stampCardTimes(result.card, new Date())
          await this.writeCardUnlocked(safe, result.card, undefined)
        }
      }

      return {
        character: safe,
        keyword: keywords.join('|'),
        diary: { removedTimeline, removedNotes, removedDiaryFile: removedTimeline.length + removedNotes.length },
        session: { removedRecent: (session?.recent ?? []).filter(item => hit(item)), topicCleared: sessionChanged && hit(session?.topic ?? '') },
        card: { removed: removedCard, scanned, warnings: cardWarnings },
        changed: diaryChanged || sessionChanged || removedCard.length > 0,
      }
    })
  }

  // ---------------------------------------------------------------- 指令：改日记

  /** 「改日记{内容}」：就地改写 diary 中对应条目（多条命中按最新一条改写）。 */
  async editDiary(name: string, patch: DiaryEditInput): Promise<DiaryEditResult> {
    const safe = normalizeName(name)
    return this.locked(safe, async () => {
      const entries = await this.readDiary(safe)
      const candidates: Array<{ date: string; section: 'timeline' | 'notes'; index: number; text: string }> = []
      for (const entry of entries) {
        entry.timeline.forEach((text, index) => candidates.push({ date: entry.date, section: 'timeline', index, text }))
        entry.notes.forEach((text, index) => candidates.push({ date: entry.date, section: 'notes', index, text }))
      }
      if (candidates.length === 0) throw new Error('日记还是空的，没有可改的条目')

      let pool = candidates
      if (patch.date !== undefined && patch.date.trim() !== '') {
        const date = normalizeDiaryDate(patch.date)
        pool = pool.filter(c => c.date === date)
        if (pool.length === 0) throw new Error(`日记里没有 ${date} 的条目`)
      }
      const match = typeof patch.match === 'string' ? patch.match.trim() : ''
      if (match !== '') {
        const keywords = splitKeywords(match)
        pool = pool.filter(c => keywords.some(k => c.text.includes(k)))
        if (pool.length === 0) throw new Error(`没有匹配「${match}」的日记条目`)
      }
      if (patch.section === 'timeline' || patch.section === 'notes') {
        const narrowed = pool.filter(c => c.section === patch.section)
        if (narrowed.length > 0) pool = narrowed
      }

      const target = pickTarget(entries, pool, patch.index)
      const entry = entries.find(e => e.date === target.date)
      /* v8 ignore next -- pickTarget 只会返回来自 entries 的候选 */
      if (entry === undefined) throw new Error(`找不到日期分组：${target.date}`)

      const text = typeof patch.text === 'string' ? patch.text.trim() : ''
      if (text === '') throw new Error('请给出改写后的内容 text')

      const before = target.section === 'timeline' ? entry.timeline[target.index] : entry.notes[target.index]
      if (target.section === 'timeline') entry.timeline[target.index] = text
      else entry.notes[target.index] = text
      await this.writeDiaryUnlocked(safe, entries)

      // 同步：该事若也出现在 session.recent 摘要里，一并更新（口径与 commitTurn 一致：
      // 拍平换行 + 裁到 RECENT_ITEM_MAX_CHARS=120——以前整段改写文本原样塞进去，一条就能吃掉窗口）
      const session = await this.readSession(safe)
      let sessionUpdated = false
      if (session !== undefined && Array.isArray(session.recent) && before !== undefined) {
        const revised = normalizeSummary({ summary: text }) ?? text
        const recent = session.recent.map(item => (item === before ? revised : item))
        if (recent.some((item, i) => item !== session.recent?.[i])) {
          await this.writeSessionUnlocked(safe, { ...session, recent })
          sessionUpdated = true
        }
      }

      return {
        character: safe,
        entry: { date: target.date, section: target.section, index: target.index },
        before: before ?? '',
        after: text,
        candidates: pool.length,
        sessionUpdated,
      }
    })
  }

  // ---------------------------------------------------------------- 指令：重置

  /**
   * 「全新开始」：会话状态归零，日记保留。
   *
   * 亲密度与变更日志**保留**：那是「角色记得用户这个人」的一部分（关系里程碑不是聊天记录），
   * 和日记同一档语义。「彻底重置」才连它们一起清掉。
   */
  async resetSession(name: string, now: Date = new Date()): Promise<ResetResult> {
    const safe = normalizeName(name)
    return this.locked(safe, async () => {
      const previous = (await this.readSession(safe)) ?? {}
      const next: SessionState = {
        recent: [],
        turn_count: 0,
        last_ts: localIsoTimestamp(now),
        mode: previous.mode ?? await this.activeMode(),
        ...(previous.intimacy === undefined ? {} : { intimacy: previous.intimacy }),
        ...(previous.relation_log === undefined ? {} : { relation_log: previous.relation_log }),
      }
      await this.writeSessionUnlocked(safe, next)
      const diary = await this.readDiary(safe)
      return {
        character: safe,
        scope: 'session',
        session: next,
        diaryKept: diary.reduce((n, d) => n + d.timeline.length + d.notes.length, 0),
      }
    })
  }

  /** 「彻底重置」：会话状态 + diary.md 全部清空（含亲密度与日志），角色卡不动。 */
  async resetStory(name: string, now: Date = new Date()): Promise<ResetResult> {
    const safe = normalizeName(name)
    return this.locked(safe, async () => {
      const previous = (await this.readSession(safe)) ?? {}
      const diary = await this.readDiary(safe)
      const removedDiary = diary.reduce((n, d) => n + d.timeline.length + d.notes.length, 0)
      // 删日记前先留一份可回滚的备份：这是不可逆操作，宁可多一个文件也不让记忆直接蒸发。
      // 备份失败必须中止重置（错误抛给调用方，rm(diaryPath) 不执行）——
      // 以前备份失败被静默吞掉后照样删日记 = 记忆不可逆丢失。
      const diaryBackup = await this.backupDiary(safe)
      await rm(this.diaryPath(safe), { force: true })
      const next: SessionState = {
        recent: [],
        turn_count: 0,
        last_ts: localIsoTimestamp(now),
        mode: previous.mode ?? await this.activeMode(),
      }
      await this.writeSessionUnlocked(safe, next)
      return {
        character: safe,
        scope: 'all',
        session: next,
        diaryRemoved: removedDiary,
        ...(diaryBackup === undefined ? {} : { diaryBackup }),
      }
    })
  }

  /**
   * 把 diary.md 复制成 `diary.md.bak-<时间戳>`（时间戳精确到毫秒，消除同秒覆盖）。
   * 没有日记（文件不存在）返回 undefined；**读/写失败一律抛错**——
   * v0.5.1 修：「彻底重置」必须先拿到备份再删日记，备份做不出来就不许删。
   */
  private async backupDiary(name: string): Promise<string | undefined> {
    const path = this.diaryPath(name)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return undefined // 没有日记：无需备份
      throw new Error(`读取日记失败，无法备份，重置中止（diary.md 原样保留）：${error instanceof Error ? error.message : String(error)}`)
    }
    if (text.trim() === '') return undefined
    const now = new Date()
    const stamp = `${localIsoTimestamp(now).replace(/[^\d]/gu, '')}${String(now.getMilliseconds()).padStart(3, '0')}`
    const backup = `${path}.bak-${stamp}`
    try {
      await atomicWrite(backup, text)
    } catch (error) {
      throw new Error(`写日记备份文件失败，重置中止（diary.md 原样保留）：${error instanceof Error ? error.message : String(error)}`)
    }
    return backup
  }

  private async activeMode(): Promise<string | undefined> {
    return (await this.readActive()).mode
  }

  // ---------------------------------------------------------------- 指令：关系

  /**
   * 「关系」：当前档位 + 起点锚定 + 客观依据。
   *
   * v0.2.0 起档位**落盘**（`session.intimacy`）：面板显示起点档、对话里模型现算，两边会打架，
   * 所以统一成「session 里的当前档位优先，没有才用卡内起点档」。`baseline` 仍保持原语义
   * （关系定位文本推出的起点），`current` 是实际当前档位，`log` 是里程碑变更历史。
   */
  async relationState(name: string): Promise<RelationState> {
    const safe = normalizeName(name)
    const card = await this.readCcV3(safe)
    const view = card === undefined ? undefined : toCardView(card)
    const session = await this.readSession(safe)
    const diary = await this.readDiary(safe)
    const relText = view?.profile?.['关系与称呼']
    const startText = typeof relText === 'string' ? relText : ''
    const baseline = relationBaseline(startText)
    const turns = Number(session?.turn_count ?? 0) || 0
    const diaryCount = diary.reduce((n, d) => n + d.timeline.length + d.notes.length, 0)
    return {
      character: safe,
      baseline,
      current: intimacyOf(session) ?? baseline,
      turns,
      diaryCount,
      bands: RELATION_BANDS,
      log: relationLogOf(session),
      startText,
      // 兼容旧字段：client/api.ts 的 RelationState 仍在读这三个
      turnCount: turns,
      lastActive: session?.last_ts ?? '',
      diaryEntries: diaryCount,
      note: '档位由模型判定、按里程碑写回 session.json；此处给当前档位、起点锚定与变更日志',
    }
  }

  /**
   * 写回当前关系档位（`awu_relation set` / `POST /relation/set`）。
   *
   * 校验档位 → 在同一个临界区里读改写 session（`intimacy` + 追加 `relation_log`，超上限丢最旧）→
   * 返回**写完之后**的 relationState。`from` 取变更前档位（没有就用起点档），
   * 这样日志能自解释「从哪一档到哪一档」。
   *
   * 日志追加条件：**同档且没写 why = 纯噪音，不追加**；同档但 why 非空照记
   * （表白这类「没进档的里程碑」值得留痕）。档位本身无论如何都写回。
   */
  async setIntimacy(name: string, value: RelationBand, why?: string): Promise<RelationState> {
    const safe = normalizeName(name)
    if (!(RELATION_BANDS as readonly string[]).includes(value)) {
      throw new Error(`关系档位只能是 ${RELATION_BANDS.join(' / ')}：${String(value)}`)
    }
    const trimmedWhy = typeof why === 'string' ? why.trim() : ''
    await this.locked(safe, async () => {
      const previous = (await this.readSession(safe)) ?? {}
      const baseline = await this.startBand(safe)
      const from = intimacyOf(previous) ?? baseline
      const log = [...relationLogOf(previous)]
      // 同档且没写原因不追加（否则日志被「没变化」刷满）
      if (!(from === value && trimmedWhy === '')) {
        log.push({
          at: localIsoTimestamp(),
          from,
          to: value,
          ...(trimmedWhy === '' ? {} : { why: trimmedWhy }),
        })
      }
      const next: SessionState = {
        ...previous,
        intimacy: value,
        // 只留最近 RELATION_LOG_LIMIT 条：超出丢最旧（slice 保留尾部 = 最新）
        relation_log: log.slice(-RELATION_LOG_LIMIT),
      }
      await this.writeSessionUnlocked(safe, next)
    })
    return this.relationState(safe)
  }

  /** 卡内「关系定位」推出的起点档（读不到卡时按「认识」）。 */
  private async startBand(name: string): Promise<RelationBand> {
    const card = await this.readCcV3(name)
    if (card === undefined) return '认识'
    return relationBaseline(toCardView(card).profile?.['关系与称呼'] ?? '')
  }

  // ---------------------------------------------------------------- 指令：换一句开场

  /**
   * 「换一句开场」：从 `data.alternate_greetings` 轮换下一句（游标靠顺序持久化）。
   * 无历史档案 → 取下一句并移到末尾；有历史 → 不动；缺失 → needGenerate。
   */
  async rotateOpening(name: string, options: { save?: boolean; candidates?: string[] } = {}): Promise<OpeningResult> {
    const safe = normalizeName(name)
    return this.locked(safe, async () => {
      const card = await this.readCcV3(safe)
      if (card === undefined) throw new Error(`找不到角色卡：${safe}`)
      const session = await this.readSession(safe)
      const diary = await this.readDiary(safe)
      const hasHistory = (session?.recent?.length ?? 0) > 0
        || (typeof session?.topic === 'string' && session.topic.trim() !== '')
        || diary.some(d => d.timeline.length > 0 || d.notes.length > 0)

      const openings = Array.isArray(card.data.alternate_greetings)
        ? card.data.alternate_greetings.map(String).filter(s => s.trim() !== '')
        : []
      const saveCandidates = (options.candidates ?? []).map(String).filter(s => s.trim() !== '')

      if (saveCandidates.length > 0) {
        const merged = [...openings, ...saveCandidates.filter(c => !openings.includes(c))]
        const chosen = merged.find(c => !openings.includes(c)) ?? merged[0] ?? ''
        const rest = merged.filter(s => s !== chosen)
        const next: CharacterCardV3 = { ...card, data: { ...card.data, alternate_greetings: [...rest, chosen] } }
        stampCardTimes(next, new Date())
        await this.writeCardUnlocked(safe, next, undefined)
        return { character: safe, opening: chosen, openings: [...rest, chosen], history: hasHistory, generated: saveCandidates.length }
      }

      const fallback = typeof card.data.first_mes === 'string' ? card.data.first_mes : ''
      if (openings.length === 0) {
        return { character: safe, opening: fallback, openings: [], history: hasHistory, needGenerate: true }
      }
      if (hasHistory) {
        return { character: safe, opening: openings[0] ?? '', openings, history: true }
      }

      const [nextOpening, ...rest] = openings
      const rotated = [...rest, nextOpening ?? '']
      const next: CharacterCardV3 = { ...card, data: { ...card.data, alternate_greetings: rotated } }
      stampCardTimes(next, new Date())
      await this.writeCardUnlocked(safe, next, undefined)
      return { character: safe, opening: nextOpening ?? '', openings: rotated, history: false }
    })
  }

  /** 按三态判定开局方式（无历史档案 / 全新开始之后 / 有历史档案）。 */
  async openingState(name: string): Promise<{ state: 'none' | 'fresh-reset' | 'history'; opening: string; openings: string[] }> {
    const safe = normalizeName(name)
    const card = await this.readCcV3(safe)
    const session = await this.readSession(safe)
    const diary = await this.readDiary(safe)
    const hasDiary = diary.some(d => d.timeline.length > 0 || d.notes.length > 0)
    const hasSession = (session?.recent?.length ?? 0) > 0
      || (typeof session?.topic === 'string' && session.topic.trim() !== '')
    const openings = Array.isArray(card?.data.alternate_greetings) ? card.data.alternate_greetings.map(String) : []
    const opening = typeof card?.data.first_mes === 'string' ? card.data.first_mes : ''
    if (hasSession) return { state: 'history', opening, openings }
    if (hasDiary) return { state: 'fresh-reset', opening, openings }
    return { state: 'none', opening, openings }
  }

  // ---------------------------------------------------------------- 会话绑定

  /** 读绑定表；文件不存在 / 损坏都当空表（损坏会被 `readJson` 改名留痕，不会静默吞掉卡）。 */
  async readBindings(): Promise<SessionBindings> {
    const raw = await readJson<SessionBindings>(join(this.root, SESSIONS_FILE))
    if (!isRecord(raw)) return {}
    const out: SessionBindings = {}
    for (const [sessionId, value] of Object.entries(raw)) {
      if (!isRecord(value)) continue
      const character = typeof value['character'] === 'string' ? value['character'].trim() : ''
      if (character === '') continue
      const boundAt = typeof value['boundAt'] === 'string' ? value['boundAt'].trim() : ''
      const binding: SessionBinding = { character, boundAt: boundAt === '' ? localIsoTimestamp() : boundAt }
      // `dead` 是**持久标记**：绑定的卡没了就留痕，不删除条目（重启后保证仍能判定"未启用"）
      if (value['dead'] === true) binding.dead = true
      out[sessionId] = binding
    }
    return out
  }

  /** 写绑定表（**调用方必须已持 `#sessions` 锁**）。 */
  private async writeBindingsUnlocked(bindings: SessionBindings): Promise<void> {
    await atomicWrite(join(this.root, SESSIONS_FILE), `${JSON.stringify(bindings, null, 2)}\n`)
  }

  /**
   * 绑定一个会话到某张卡（「当前会话启用」）。
   *
   * 卡不存在直接拒（绑到不存在的卡 = 那个会话之后会静默未启用，用户看不懂）；
   * 覆盖既有条目时**清掉 dead 标记**（重新绑另一张卡 = 这个会话恢复正常）。
   * 写盘走 `#sessions` 键的跨进程锁——桌面 + web profile 共用数据根时，
   * 绑定表与 `_index.json` 同级对待，不共用锁就会互相丢更新。
   */
  async bindSession(sessionId: string, character: string): Promise<SessionBinding> {
    const sid = normalizeSessionId(sessionId)
    const name = normalizeName(character)
    if ((await this.readCcV3(name)) === undefined) throw new Error(`找不到角色卡：${name}`)
    return this.locked('#sessions', async () => {
      const bindings = await this.readBindings()
      const binding: SessionBinding = { character: name, boundAt: localIsoTimestamp() }
      bindings[sid] = binding
      await this.writeBindingsUnlocked(bindings)
      return binding
    })
  }

  /** 解除一个会话的绑定（**真正删条**：这是用户显式动作）；返回原先绑的是谁。 */
  async unbindSession(sessionId: string): Promise<SessionBinding | undefined> {
    const sid = normalizeSessionId(sessionId)
    return this.locked('#sessions', async () => {
      const bindings = await this.readBindings()
      const previous = bindings[sid]
      if (previous === undefined) return undefined
      delete bindings[sid]
      await this.writeBindingsUnlocked(bindings)
      return previous
    })
  }

  /**
   * 把「绑在这张卡上」的会话条目标成 **dead**（**不删除**），返回受影响的 sessionId。
   *
   * 这是「删卡」的安全路径：条目留着、`character` 留着（面板能说"原先绑的是谁"），
   * 但 `resolveTarget` 见到 dead 就返回**未启用**——绝不静默回落到全局角色。
   */
  async markBindingsDead(character: string): Promise<string[]> {
    const name = normalizeName(character)
    return this.locked('#sessions', async () => {
      const bindings = await this.readBindings()
      const affected: string[] = []
      for (const [sessionId, binding] of Object.entries(bindings)) {
        if (binding.character !== name) continue
        affected.push(sessionId)
        bindings[sessionId] = { character: binding.character, boundAt: binding.boundAt, dead: true }
      }
      if (affected.length > 0) await this.writeBindingsUnlocked(bindings)
      return affected
    })
  }

  /**
   * 启动自检：把绑定指向「已不存在的角色卡」的条目标成 dead（**不删除**），返回受影响的 sessionId。
   *
   * 为什么不删：删了之后重启就分不清「本来没绑」和「绑的卡没了」，
   * 会话会静默回落到全局角色——那正是 2026-11-01 真机复测抓到的 bug。
   */
  async pruneBindings(): Promise<string[]> {
    return this.locked('#sessions', async () => {
      const bindings = await this.readBindings()
      const dead: string[] = []
      for (const [sessionId, binding] of Object.entries(bindings)) {
        if (binding.dead === true) continue
        let alive = false
        try {
          alive = (await this.readCcV3(binding.character)) !== undefined
        } catch {
          // 卡名本身就是脏的（手改过 `_sessions.json`）：按"卡不在"处理
          alive = false
        }
        if (alive) continue
        dead.push(sessionId)
        bindings[sessionId] = { character: binding.character, boundAt: binding.boundAt, dead: true }
      }
      if (dead.length > 0) await this.writeBindingsUnlocked(bindings)
      return dead
    })
  }

  /**
   * @deprecated 用 {@link markBindingsDead}：删卡时**标记 dead 而不是删条**。
   * 保留这个方法只为兼容旧调用方；新代码不要用（会把"未启用"保证弄丢）。
   */
  async pruneBindingsOf(character: string): Promise<string[]> {
    return this.markBindingsDead(character)
  }

  // ---------------------------------------------------------------- 预设（提示词模块组）

  /** `presets/<id>.json` 的绝对路径。 */
  presetPath(id: string): string {
    return join(this.root, PRESETS_DIR, `${id}.json`)
  }

  /** `_presets.json` 索引（读时逐项校验，脏条目直接跳过；不静默造数据）。 */
  async readPresetIndex(): Promise<PresetIndex> {
    const raw = await readJson<Record<string, unknown>>(join(this.root, PRESETS_INDEX_FILE))
    const list = isRecord(raw) && Array.isArray(raw['presets']) ? raw['presets'] : []
    const presets: PresetIndexEntry[] = []
    for (const item of list as unknown[]) {
      if (!isRecord(item)) continue
      const id = typeof item['id'] === 'string' ? item['id'].trim() : ''
      const name = typeof item['name'] === 'string' ? item['name'].trim() : ''
      if (!isValidPresetId(id) || name === '') continue
      presets.push({
        id,
        name,
        source: item['source'] === 'st' ? 'st' : 'custom',
        moduleCount: Number(item['moduleCount'] ?? 0) || 0,
        enabledCount: Number(item['enabledCount'] ?? 0) || 0,
        // 旧索引没有 chars：按 0 处理（读到正文时会重算，不会一直错下去）
        chars: Number(item['chars'] ?? 0) || 0,
        updatedAt: typeof item['updatedAt'] === 'string' ? item['updatedAt'] : '',
      })
    }
    return { version: PRESET_VERSION, presets }
  }

  /** 索引项列表（列表页只读它，不必打开每个预设文件）。 */
  async listPresetEntries(): Promise<PresetIndexEntry[]> {
    return (await this.readPresetIndex()).presets
  }

  /** 读单个预设正文；不存在 / id 非法 / 文件损坏都返回 undefined。 */
  async readPreset(id: string): Promise<Preset | undefined> {
    if (!isValidPresetId(id)) return undefined
    const raw = await readJson<Record<string, unknown>>(this.presetPath(id))
    if (!isRecord(raw)) return undefined
    const modules: PresetModule[] = []
    for (const item of (Array.isArray(raw['modules']) ? raw['modules'] : []) as unknown[]) {
      if (!isRecord(item)) continue
      const name = typeof item['name'] === 'string' ? item['name'].trim() : ''
      if (name === '') continue
      modules.push({
        name,
        content: typeof item['content'] === 'string' ? item['content'] : '',
        enabled: item['enabled'] !== false,
      })
    }
    const name = typeof raw['name'] === 'string' && raw['name'].trim() !== '' ? raw['name'].trim() : id
    // chars / 计数一律**按正文重算**，不信任文件里的旧值（模块被手改过也不会显示错数）
    const stats = presetStats(modules)
    return {
      version: PRESET_VERSION,
      id,
      name,
      source: raw['source'] === 'st' ? 'st' : 'custom',
      createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : localIsoTimestamp(),
      updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : localIsoTimestamp(),
      modules,
      chars: stats.chars,
      moduleCount: stats.moduleCount,
      enabledCount: stats.enabledCount,
    }
  }

  /** `_presets_active.json`（启用态）。 */
  async readPresetActive(): Promise<PresetActive> {
    const raw = await readJson<Record<string, unknown>>(join(this.root, PRESETS_ACTIVE_FILE))
    const active: PresetActive = { version: PRESET_VERSION }
    if (!isRecord(raw)) return active
    const global = typeof raw['global'] === 'string' ? raw['global'].trim() : ''
    if (isValidPresetId(global)) active.global = global
    const sessions = raw['sessions']
    if (isRecord(sessions)) {
      const out: Record<string, string> = {}
      for (const [sessionId, value] of Object.entries(sessions)) {
        if (typeof value === 'string' && isValidPresetId(value)) out[sessionId] = value
      }
      if (Object.keys(out).length > 0) active.sessions = out
    }
    // dead 标记（预设被删过的会话）：持久化，重启后仍然是「无预设」而不是回落全局
    const deadSessions = raw['deadSessions']
    if (isRecord(deadSessions)) {
      const out: Record<string, { id: string; at: string }> = {}
      for (const [sessionId, value] of Object.entries(deadSessions)) {
        if (!isRecord(value)) continue
        const id = typeof value['id'] === 'string' ? value['id'].trim() : ''
        if (!isValidPresetId(id)) continue
        out[sessionId] = { id, at: typeof value['at'] === 'string' ? value['at'] : '' }
      }
      if (Object.keys(out).length > 0) active.deadSessions = out
    }
    return active
  }

  private async writePresetActiveUnlocked(active: PresetActive): Promise<void> {
    const payload: PresetActive = { version: PRESET_VERSION }
    if (active.global !== undefined) payload.global = active.global
    if (active.sessions !== undefined && Object.keys(active.sessions).length > 0) payload.sessions = active.sessions
    if (active.deadSessions !== undefined && Object.keys(active.deadSessions).length > 0) payload.deadSessions = active.deadSessions
    await atomicWrite(join(this.root, PRESETS_ACTIVE_FILE), `${JSON.stringify(payload, null, 2)}\n`)
  }

  /**
   * 保存（新建 / 覆盖）一份预设。
   *
   * 校验顺序（全部过一遍再写盘，**任何一条不过都整体拒绝**）：
   *   1. 名字非空、模块非空、单模块 ≤ 40000 字、模块数 ≤ 200（`validatePreset`）；
   *   2. 新建时检查库总数 ≤ 200；
   *   3. 带 `id` 时必须是已存在的预设（改现有的，不是偷偷新建）。
   *
   * 索引与正文在**同一个临界区**里写，避免出现「索引有、文件没」或反之。
   */
  async savePreset(input: { id?: string; name: string; modules: unknown; source?: PresetSource }): Promise<Preset> {
    const valid = validatePreset(input.name, input.modules)
    if (!valid.ok) throw new Error(valid.error)
    const requestedId = typeof input.id === 'string' ? input.id.trim() : ''
    return this.locked('#presets', async () => {
      const index = await this.readPresetIndex()
      const previous = requestedId === '' ? undefined : await this.readPreset(requestedId)
      if (requestedId !== '' && previous === undefined) throw new Error(`找不到预设：${requestedId}`)
      if (requestedId === '' && index.presets.length >= PRESET_LIMITS.presets) {
        throw new Error(`预设太多（已有 ${index.presets.length} 个，上限 ${PRESET_LIMITS.presets} 个）：请先删掉不用的`)
      }
      const id = requestedId !== '' ? requestedId : newPresetId(index.presets.map(item => item.id))
      const now = localIsoTimestamp()
      const stats = presetStats(valid.modules)
      const preset: Preset = {
        version: PRESET_VERSION,
        id,
        name: valid.name,
        source: input.source ?? previous?.source ?? 'custom',
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        modules: valid.modules,
        // 重量随正文一起落盘：列表页/面板不必打开文件就能显示「这个预设有多重」
        chars: stats.chars,
        moduleCount: stats.moduleCount,
        enabledCount: stats.enabledCount,
      }
      const entry: PresetIndexEntry = {
        id,
        name: preset.name,
        source: preset.source,
        moduleCount: stats.moduleCount,
        enabledCount: stats.enabledCount,
        chars: stats.chars,
        updatedAt: now,
      }
      await atomicWrite(this.presetPath(id), `${JSON.stringify(preset, null, 2)}\n`)
      const presets = index.presets.filter(item => item.id !== id)
      presets.push(entry)
      presets.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      await atomicWrite(join(this.root, PRESETS_INDEX_FILE), `${JSON.stringify({ version: PRESET_VERSION, presets }, null, 2)}\n`)
      return preset
    })
  }

  /**
   * 删除一份预设：**正文 + 索引清掉**；启用态里指向它的会话条目**改成 dead 标记**（不直接删）。
   *
   * 为什么不直接删会话条目：删了之后重启就分不清「本来没启用」和「启用的那份刚被删」，
   * 那个会话会静默回落到全局预设（与角色绑定同一个坑）。
   * 返回被标记的会话 id，让面板能提示「有 N 个会话原本用它」。
   */
  async deletePreset(id: string): Promise<{ prunedSessions: string[]; wasGlobal: boolean }> {
    const presetId = String(id ?? '').trim()
    if (!isValidPresetId(presetId)) throw new Error(`预设 id 不合法：${presetId}`)
    return this.locked('#presets', async () => {
      await rm(this.presetPath(presetId), { force: true })
      const index = await this.readPresetIndex()
      const presets = index.presets.filter(item => item.id !== presetId)
      await atomicWrite(join(this.root, PRESETS_INDEX_FILE), `${JSON.stringify({ version: PRESET_VERSION, presets }, null, 2)}\n`)
      const active = await this.readPresetActive()
      const prunedSessions: string[] = []
      const at = localIsoTimestamp()
      if (active.sessions !== undefined) {
        for (const [sessionId, value] of Object.entries(active.sessions)) {
          if (value !== presetId) continue
          delete active.sessions[sessionId]
          prunedSessions.push(sessionId)
          // 留痕：这个会话**曾经**用的是这份预设，现在没了 → 未启用（不回落全局）
          active.deadSessions = { ...(active.deadSessions ?? {}), [sessionId]: { id: presetId, at } }
        }
      }
      const wasGlobal = active.global === presetId
      if (wasGlobal) delete active.global
      if (wasGlobal || prunedSessions.length > 0) await this.writePresetActiveUnlocked(active)
      return { prunedSessions, wasGlobal }
    })
  }

  /**
   * 启用 / 取消启用：`scope='global'` 改全局，`scope='session'` 改指定会话。
   *
   * `id` 缺省 = **取消启用**（会话回落到全局；全局则回到"无预设"）——
   * 这是用户显式动作，所以连 dead 标记一起清掉。
   */
  async setPresetActive(input: { id?: string; scope: 'global' | 'session'; sessionId?: string }): Promise<PresetActive> {
    const scope = input.scope === 'session' ? 'session' : 'global'
    const sessionId = scope === 'session' ? normalizeSessionId(input.sessionId ?? '') : undefined
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (id !== '' && !isValidPresetId(id)) throw new Error(`预设 id 不合法：${id}`)
    if (id !== '' && (await this.readPreset(id)) === undefined) throw new Error(`找不到预设：${id}`)
    return this.locked('#presets', async () => {
      const active = await this.readPresetActive()
      if (scope === 'global') {
        if (id === '') delete active.global
        else active.global = id
      } else {
        const sessions = { ...(active.sessions ?? {}) }
        const deadSessions = { ...(active.deadSessions ?? {}) }
        if (id === '') {
          delete sessions[sessionId as string]
          delete deadSessions[sessionId as string]
        } else {
          sessions[sessionId as string] = id
          // 重新启用 = 从"未启用"恢复正常
          delete deadSessions[sessionId as string]
        }
        if (Object.keys(sessions).length > 0) active.sessions = sessions
        else delete active.sessions
        if (Object.keys(deadSessions).length > 0) active.deadSessions = deadSessions
        else delete active.deadSessions
      }
      await this.writePresetActiveUnlocked(active)
      return active
    })
  }

  /**
   * 清理悬空引用：索引里文件已不存在的、启用态里指向不存在预设的。
   *
   * 启动时跑一次（用户手删文件 / 别的插件实例删过）；返回被处理的东西供日志留痕。
   * **会话条目改成 dead 标记，不直接删**——理由同 `deletePreset`。
   */
  async prunePresets(): Promise<{ presets: string[]; sessions: string[]; globalCleared: boolean }> {
    return this.locked('#presets', async () => {
      const index = await this.readPresetIndex()
      const alive: PresetIndexEntry[] = []
      const prunedPresets: string[] = []
      for (const entry of index.presets) {
        if (existsSync(this.presetPath(entry.id))) alive.push(entry)
        else prunedPresets.push(entry.id)
      }
      if (prunedPresets.length > 0) {
        await atomicWrite(join(this.root, PRESETS_INDEX_FILE), `${JSON.stringify({ version: PRESET_VERSION, presets: alive }, null, 2)}\n`)
      }
      const aliveIds = new Set(alive.map(entry => entry.id))
      const active = await this.readPresetActive()
      const prunedSessions: string[] = []
      const at = localIsoTimestamp()
      if (active.sessions !== undefined) {
        for (const [sessionId, value] of Object.entries(active.sessions)) {
          if (aliveIds.has(value)) continue
          delete active.sessions[sessionId]
          prunedSessions.push(sessionId)
          // 留痕（不直接删）：这个会话曾经用那份预设，现在文件没了 → 未启用，不回落全局
          active.deadSessions = { ...(active.deadSessions ?? {}), [sessionId]: { id: value, at } }
        }
      }
      const globalCleared = active.global !== undefined && !aliveIds.has(active.global)
      if (globalCleared) delete active.global
      if (prunedSessions.length > 0 || globalCleared) await this.writePresetActiveUnlocked(active)
      return { presets: prunedPresets, sessions: prunedSessions, globalCleared }
    })
  }

  // ---------------------------------------------------------------- 插拔状态

  async readActive(): Promise<ActiveState> {
    return (await readJson<ActiveState>(join(this.root, ACTIVE_FILE))) ?? { enabled: false }
  }

  async writeActive(state: ActiveState): Promise<void> {
    await this.locked('#active', async () => {
      await atomicWrite(join(this.root, ACTIVE_FILE), `${JSON.stringify(state, null, 2)}\n`)
    })
  }

  // ---------------------------------------------------------------- 预置卡墓碑

  /**
   * 读「已删除的预置卡」墓碑（名字 → 删除时刻）。文件不存在 = 从来没有墓碑。
   *
   * 解析刻意宽松：坏文件当成"没有墓碑"（宁可让卡再种一次，也不能因为一个辅助文件坏了
   * 就永久卡住种入）；损坏本身由 `readJson` 统一改名成 `.corrupt-*` 留痕。
   */
  private async readSeedTombstones(): Promise<Record<string, string>> {
    const raw = await readJson<Json>(join(this.root, SEED_TOMBSTONE_FILE))
    const deleted = isRecord(raw?.['deleted']) ? raw['deleted'] : {}
    const out: Record<string, string> = {}
    for (const [name, at] of Object.entries(deleted)) {
      const key = name.trim()
      if (key === '') continue
      out[key] = typeof at === 'string' ? at : ''
    }
    return out
  }

  /**
   * 写墓碑（**调用方必须已持有 `#index` 锁**）。
   *
   * 与索引回写共用同一把锁：两个实例同时删两张不同的卡时，各自「读墓碑 → 加自己那条 → 写回」
   * 在锁外会互相覆盖，被盖掉的那张卡下次启动就会复活。
   */
  private async markSeedDeletedUnlocked(name: string): Promise<void> {
    const tombstones = await this.readSeedTombstones()
    tombstones[name] = localIsoTimestamp()
    await atomicWrite(
      join(this.root, SEED_TOMBSTONE_FILE),
      `${JSON.stringify({ version: 1, deleted: tombstones }, null, 2)}\n`,
    )
  }

  /** 读「已种入的预置卡」登记（坏文件 / 缺失按空处理，理由同 {@link readSeedTombstones}）。 */
  private async readSeededNames(): Promise<Record<string, string>> {
    const raw = await readJson<Json>(join(this.root, SEED_INSTALLED_FILE))
    const installed = isRecord(raw?.['installed']) ? raw['installed'] : {}
    const out: Record<string, string> = {}
    for (const [name, at] of Object.entries(installed)) {
      const key = name.trim()
      if (key === '') continue
      out[key] = typeof at === 'string' ? at : ''
    }
    return out
  }

  /** 登记「这些名字是预置卡」（**调用方必须已持有 `#index` 锁**；幂等合并，不覆盖已有时间）。 */
  private async recordSeededUnlocked(names: readonly string[]): Promise<void> {
    if (names.length === 0) return
    const installed = await this.readSeededNames()
    const at = localIsoTimestamp()
    let changed = false
    for (const name of names) {
      if (installed[name] !== undefined) continue
      installed[name] = at
      changed = true
    }
    if (!changed) return
    await atomicWrite(
      join(this.root, SEED_INSTALLED_FILE),
      `${JSON.stringify({ version: 1, installed }, null, 2)}\n`,
    )
  }

  /**
   * 首次使用时幂等种入预置卡：**逐张按目标 card.json 是否存在 + 有没有墓碑**判幂等。
   *
   * v0.5.1 修两处（审查中危项）：
   *   - 不再「characters/ 目录存在即整体跳过」——上次启动 mkdir 后、种子写完前被杀，
   *     预置卡会永远缺失；逐张判存在即可自愈补齐；
   *   - 种入改走 {@link atomicWrite}：与全项目写盘铁律对齐，断电不落半个 JSON。
   *
   * 2026-11-02 补第三处（README:270 的承诺是「删掉的预置卡不会自己长回来」）：
   * 只判 `card.json` 存在时，"用户删了"和"上次没种完"在磁盘上**长得一模一样**，
   * 于是删掉的卡每次重启都复活。现在删除路径会写 {@link SEED_TOMBSTONE_FILE} 墓碑，
   * 这里先读墓碑、命中就跳过（墓碑只记名字与时间，不含任何卡内容）；
   * 同时把「盘上确实有这张预置卡」登记进 {@link SEED_INSTALLED_FILE}，
   * 删除侧据此判断该不该写墓碑（用户自建卡被删不该在墓碑里留名）。
   *
   * 预置卡现在本身就是 CCv3（2026-10-30 换过）；旧格式卡的迁移回归由
   * `scripts/fixtures/legacy-cards` 承担，不再依赖预置卡。
   */
  async seedPresets(presetRoot: string): Promise<number> {
    const dirRoot = join(this.root, CHARACTERS_DIR)
    let seeded = 0
    /** 这次确认"盘上确实有"的预置卡名（新种的 + 早就种过的）：随后登记，供删卡时判墓碑。 */
    const confirmed: string[] = []
    try {
      await mkdir(dirRoot, { recursive: true })
      const tombstones = await this.readSeedTombstones()
      const entries = await readdir(presetRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const src = join(presetRoot, entry.name, 'card.json')
        try {
          const raw = JSON.parse(await readFile(src, 'utf8')) as Json
          const name = normalizeName(cardName(raw) !== '' ? cardName(raw) : entry.name)
          // 用户删过这张预置卡：跳过（不给"删完重启又回来"的后门）
          if (tombstones[name] !== undefined) continue
          const dst = this.cardPath(name)
          if (existsSync(dst)) {
            // 早就种过（或用户自己放了同名卡）：登记下来 —— 老安装没有登记文件，
            // 这一步就是迁移，让"删掉不再复活"对已存在的预置卡也生效。
            confirmed.push(name)
            continue
          }
          await mkdir(dirname(dst), { recursive: true })
          // 旧格式原样写（迁移在读取时发生，第二次写盘才落成 CCv3）
          await atomicWrite(dst, `${JSON.stringify(raw, null, 2)}\n`)
          await this.touchIndex(name, cardSource(raw))
          confirmed.push(name)
          seeded += 1
        } catch (error) {
          process.stderr.write(`[ai-with-u] 预置卡 ${entry.name} 种入失败：${error instanceof Error ? error.message : String(error)}\n`)
        }
      }
      // 登记与索引回写共用 #index 锁（两个实例同时启动时不能互相盖掉对方的名字）
      if (confirmed.length > 0) {
        await this.locked('#index', async () => { await this.recordSeededUnlocked(confirmed) })
      }
    } catch (error) {
      process.stderr.write(`[ai-with-u] 预置卡种入失败：${error instanceof Error ? error.message : String(error)}\n`)
      return seeded
    }
    return seeded
  }
}

/** 目录里有没有 `.corrupt-` 备份（有就说明卡是坏过而不是没了）。 */
async function hasCorruptBackup(dir: string): Promise<boolean> {
  try {
    const names = await readdir(dir)
    return names.some(name => name.startsWith(CORRUPT_PREFIX))
  } catch {
    return false
  }
}

// -------------------------------------------------------------------- 指令辅助

export interface RelationState {
  character: string
  /** 起点档（由卡内「关系定位」推出，语义未变）。 */
  baseline: RelationBand
  /** 当前档位（session.intimacy，缺省退回 baseline）。 */
  current: RelationBand
  /** 累计对话轮数。 */
  turns: number
  /** 日记条目总数（时间线 + 札记）。 */
  diaryCount: number
  bands: readonly RelationBand[]
  /** 里程碑变更日志（最多 {@link RELATION_LOG_LIMIT} 条）。 */
  log: RelationLogItem[]
  startText: string
  /** @deprecated 与 `turns` 同值，保留给既有面板（client/api.ts）。 */
  turnCount: number
  lastActive: string
  /** @deprecated 与 `diaryCount` 同值，保留给既有面板。 */
  diaryEntries: number
  note: string
}

export interface ForgetResult {
  character: string
  keyword: string
  diary: { removedTimeline: string[]; removedNotes: string[]; removedDiaryFile: number }
  session: { removedRecent: string[]; topicCleared: boolean }
  card: {
    removed: string[]
    /** 扫过的字段数 / 世界书条目数 / 外部原文字段数——`fields===0` 说明格式没被识别。 */
    scanned: { fields: number; entries: number; rawFields: number }
    warnings: string[]
  }
  changed: boolean
}

export interface DiaryEditInput {
  date?: string
  match?: string
  section?: 'timeline' | 'notes'
  index?: number
  text: string
}

export interface DiaryEditResult {
  character: string
  entry: { date: string; section: 'timeline' | 'notes'; index: number }
  before: string
  after: string
  candidates: number
  sessionUpdated: boolean
}

export interface ResetResult {
  character: string
  scope: 'session' | 'all'
  session: SessionState
  diaryKept?: number
  diaryRemoved?: number
  /** 「彻底重置」删日记前的备份文件（存在即有值，可据此提示用户去哪找回）。 */
  diaryBackup?: string
}

export interface OpeningResult {
  character: string
  opening: string
  openings: string[]
  history: boolean
  needGenerate?: boolean
  generated?: number
}

/** 关键词切分：`|` / `｜` / 逗号 / 顿号都算分隔符；空项丢弃。 */
export function splitKeywords(input: string): string[] {
  return String(input ?? '')
    .split(/[|｜,，、]/u)
    .map(s => s.trim())
    .filter(s => s !== '')
}

/** 拼装轮次摘要：`TA: …／角色: …`，单项截断到 RECENT_ITEM_MAX_CHARS。 */
function normalizeSummary(input: TurnInput): string | undefined {
  const clip = (text: string): string => {
    const flat = text.replace(/\s+/gu, ' ').trim()
    return flat.length <= RECENT_ITEM_MAX_CHARS ? flat : `${flat.slice(0, RECENT_ITEM_MAX_CHARS - 1)}…`
  }
  if (typeof input.summary === 'string' && input.summary.trim() !== '') return clip(input.summary)
  const parts: string[] = []
  if (typeof input.user === 'string' && input.user.trim() !== '') parts.push(`TA：${clip(input.user)}`)
  if (typeof input.assistant === 'string' && input.assistant.trim() !== '') parts.push(`角色：${clip(input.assistant)}`)
  return parts.length > 0 ? parts.join('／') : undefined
}

/** `YYYY MM DD` / `YYYY-MM-DD` / `YYYY/MM/DD` / `YYYY.MM.DD` 统一成日记分组标题格式。 */
function normalizeDiaryDate(input: string): string {
  const m = /^(\d{4})[\s\-/.](\d{1,2})[\s\-/.](\d{1,2})$/u.exec(input.trim())
  if (m === null) throw new Error(`日期格式应为 YYYY MM DD（也接受 - / . 分隔）：${input}`)
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Error(`日期不合法：${input}`)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${m[1]} ${pad(month)} ${pad(day)}`
}

/**
 * 从候选里选一条改写目标：显式 index 优先；否则取**最新一条**
 * （日期大的优先，同日取末尾）。
 */
function pickTarget(
  entries: DiaryEntry[],
  pool: Array<{ date: string; section: 'timeline' | 'notes'; index: number; text: string }>,
  index: number | undefined,
): { date: string; section: 'timeline' | 'notes'; index: number; text: string } {
  if (typeof index === 'number' && Number.isInteger(index) && index >= 0) {
    const picked = pool[index]
    if (picked !== undefined) return picked
    throw new Error(`index 越界：命中 ${pool.length} 条，index=${index}`)
  }
  const order = new Map(entries.map((e, i) => [e.date, i]))
  const sorted = [...pool].sort((a, b) => {
    const byDate = a.date.localeCompare(b.date)
    if (byDate !== 0) return byDate
    const byEntry = (order.get(a.date) ?? 0) - (order.get(b.date) ?? 0)
    if (byEntry !== 0) return byEntry
    return a.index - b.index
  })
  const last = sorted[sorted.length - 1]
  /* v8 ignore next -- pool 非空由调用方保证 */
  if (last === undefined) throw new Error('没有可改的条目')
  return last
}

/** 展开 ~ 前缀（Windows 上也走同一套规则）。 */
export function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/** 重新导出，方便其它模块不需要再 import tavern。 */
export type { CharacterCardV3, CardData, CardView }
