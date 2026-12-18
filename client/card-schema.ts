/**
 * AI WITH U · 角色卡编辑器 schema（schema 2 · 粗颗粒）
 *
 * 角色卡是「9 组 18 字段」的中文键编辑视图：8 个 profile 散文块 + 3 个开场/示例 +
 * 7 个保留语义的小字段（记忆锚点 / 动态状态 / 用户身份）。这里把「怎么呈现、用什么控件」
 * 集中成一份声明式 schema，组件只负责按 schema 渲染。
 *
 * 约束：
 *  1. 中文键名原样保留（与 `src/tavern.ts` 的 `PROFILE_VIEW_TO_ENG` / `CARD_VIEW_FIELD_SPEC` 对齐）；
 *  2. 容忍缺字段：缺失时按 schema 给出空控件，用户填了才写回，没填不产生多余空键；
 *  3. 未知键不丢：保存时原样带回（见 `mergeCard`）；
 *  4. 外貌是独立大栏位；不放十几个微字段。
 */
import type { Card } from './api'

/** 单个字段的控件类型。 */
export type FieldKind = 'text' | 'long' | 'list'

export interface FieldSpec {
  /** 中文键名（在所属分组对象里的键） */
  key: string
  kind: FieldKind
  placeholder?: string
  itemPlaceholder?: string
}

export interface GroupSpec {
  id: string
  title: string
  hint?: string
  /** `object`: 卡片上的一个子对象（如 profile / dynamic_state）；`top`: 直接挂在卡片根上。 */
  target: 'object' | 'top'
  root?: string
  fields: FieldSpec[]
  /** 是否默认展开 */
  open?: boolean
  /** 是否为核心字段，UI 上突出显示 */
  soul?: boolean
  optional?: boolean
}

/** 全部分组。顺序即 UI 顺序。 */
export const GROUPS: GroupSpec[] = [
  {
    id: 'brief',
    title: '基本信息',
    hint: '用于列表与检索的身份摘要。',
    target: 'object',
    root: 'profile',
    open: true,
    fields: [
      { key: '一句话身份', kind: 'text', placeholder: '例如：Ave Mujica 键盘手，羽丘女子学园高一学生' },
    ],
  },
  {
    id: 'appearance',
    title: '外貌',
    hint: '长期稳定的外貌特征。临时换装、负伤或姿势写入「动态状态」。',
    target: 'object',
    root: 'profile',
    open: true,
    fields: [
      {
        key: '外貌',
        kind: 'long',
        placeholder: '体型与身高、发型与发色、瞳色、五官、显著标记、常服及整体气质。仅填写有依据的内容。',
      },
    ],
  },
  {
    id: 'persona',
    title: '性格与经历',
    hint: '性格、经历与所处世界。',
    target: 'object',
    root: 'profile',
    open: true,
    fields: [
      { key: '性格', kind: 'long', placeholder: '性格特征、内在动机及行为反差。' },
      { key: '身份与经历', kind: 'long', placeholder: '年龄、身份、来历、关键经历、当前状况及与用户的共同往事。' },
      { key: '世界与处境', kind: 'long', placeholder: '世界观、当前场景与环境氛围。' },
    ],
  },
  {
    id: 'speech',
    title: '说话与举止',
    hint: '语言风格与行为习惯。称谓在「关系与称呼」中填写。',
    target: 'object',
    root: 'profile',
    open: true,
    soul: true,
    fields: [
      {
        key: '说话与举止',
        kind: 'long',
        placeholder: '语速与句式、常用表达、自称、口头禅、习惯动作、回复长度与表情使用。',
      },
      { key: '禁区与雷区', kind: 'long', placeholder: '禁止使用的措辞与不可涉及的话题。' },
    ],
  },
  {
    id: 'relationship',
    title: '关系与称呼',
    hint: '关系起点与双方称谓。关系起点档由本段内容判定。',
    target: 'object',
    root: 'profile',
    fields: [
      { key: '关系与称呼', kind: 'long', placeholder: '例如：合租室友，搬入两个月。角色称用户为「你」，用户称角色为「林晚」。' },
    ],
  },
  {
    id: 'opening',
    title: '开场与示例',
    hint: '开场白、备选开场与示例对话。',
    target: 'top',
    open: true,
    fields: [
      { key: 'opening', kind: 'long', placeholder: '角色的首次发言，可包含动作描写。' },
      { key: 'openings', kind: 'list', itemPlaceholder: '备选开场白。' },
      { key: 'mes_example', kind: 'long', placeholder: '示例对话，用于示范语气与格式。可用 <START> 分段，并用 {{user}}、{{char}} 标记双方。' },
    ],
  },
  {
    id: 'memory_anchor',
    title: '记忆锚点',
    hint: '需要持续保持的具体细节（可选）。',
    target: 'object',
    root: 'memory_anchor',
    fields: [{ key: '要点', kind: 'list', itemPlaceholder: '具体、可复用的角色细节。' }],
  },
  {
    id: 'dynamic_state',
    title: '动态状态',
    hint: '对话开始时的情绪、近况与当前动作（可选）。',
    target: 'object',
    root: 'dynamic_state',
    fields: [
      { key: '当前情绪', kind: 'text', placeholder: '如：疲惫但保持镇定。' },
      { key: '近况', kind: 'long', placeholder: '近期主要事项与变化。' },
      { key: '此刻在做什么', kind: 'text', placeholder: '如：在厨房准备晚餐。' },
    ],
  },
  {
    id: 'user_persona',
    title: '用户身份',
    hint: '用户在该角色设定中的身份（可选）。',
    target: 'object',
    root: 'user_persona',
    optional: true,
    fields: [
      { key: '你是谁', kind: 'text', placeholder: '用户在此设定中的身份。' },
      { key: '与 TA 的关系', kind: 'text', placeholder: '用户与角色的关系。' },
      { key: '共同经历', kind: 'long', placeholder: '用户与角色共同经历过的事件。' },
    ],
  },
]
/** 编辑器里的一份草稿：分组 id → 该组的字段值。 */
export type Draft = Record<string, Record<string, string | string[]>>

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(v => (typeof v === 'string' ? v : String(v)))
  if (typeof value === 'string' && value.trim() !== '') return [value]
  return []
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(v => String(v)).join('、')
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 把卡片转成可编辑草稿。缺失字段填空白，不报错。 */
export function toDraft(card: Card | undefined): Draft {
  const draft: Draft = {}
  for (const group of GROUPS) {
    const bucket = group.target === 'object'
      ? ((card?.[group.root ?? group.id] ?? {}) as Record<string, unknown>)
      : (card ?? {})
    const values: Record<string, string | string[]> = {}
    for (const field of group.fields) {
      const raw = bucket[field.key]
      values[field.key] = field.kind === 'list' ? asList(raw) : asText(raw)
    }
    draft[group.id] = values
  }
  return draft
}

/** 值是否算「空」（空串、全空白项、空数组）。 */
export function isEmptyValue(value: string | string[]): boolean {
  if (Array.isArray(value)) return value.every(item => String(item).trim() === '')
  return String(value).trim() === ''
}

/**
 * 把草稿合并回完整卡片。
 *
 * 以原卡为底；字段清空写显式空值，由服务端统一清洗并删除；未知键原样保留。
 * name 与 source 不参与编辑（改名要动目录，不在本轮）。
 */
export function mergeCard(card: Card | undefined, draft: Draft): Card {
  const base: Card = { ...(card ?? {}) }

  for (const group of GROUPS) {
    const values = draft[group.id]
    if (values === undefined) continue

    if (group.target === 'top') {
      for (const field of group.fields) {
        const value = values[field.key]
        if (value === undefined) continue
        if (isEmptyValue(value)) base[field.key] = Array.isArray(value) ? [] : ''
        else base[field.key] = Array.isArray(value) ? value.filter(v => v.trim() !== '') : value
      }
      continue
    }

    const rootKey = group.root ?? group.id
    const existing = base[rootKey]
    const next: Record<string, unknown> = (
      typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    ) ? { ...(existing as Record<string, unknown>) } : {}

    for (const field of group.fields) {
      const value = values[field.key]
      if (value === undefined) continue
      const previous = next[field.key]
      if (Array.isArray(previous) && !previous.every(item => typeof item === 'string')) {
        if (Array.isArray(value) && previous.length === value.length && previous.every((item, i) => String(item) === value[i])) continue
      } else if (previous !== undefined && typeof previous !== 'string' && !Array.isArray(previous)) {
        const original = asText(previous)
        if ((Array.isArray(value) ? value.join('、') : value) === original) continue
      }
      if (isEmptyValue(value)) {
        next[field.key] = Array.isArray(value) ? [] : ''
      } else if (Array.isArray(value)) {
        const items = value.filter(v => String(v).trim() !== '')
        next[field.key] = items.length === 0 ? [] : items
      } else {
        next[field.key] = value
      }
    }

    base[rootKey] = next
  }

  if (card?.name !== undefined) base['name'] = card.name
  if (card?.['source'] !== undefined) base['source'] = card['source']

  return base
}

/** 草稿是否有改动（用于「未保存就关闭」的二次确认）。 */
export function isDirty(card: Card | undefined, draft: Draft): boolean {
  const before = JSON.stringify(toDraft(card))
  const after = JSON.stringify(draft)
  return before !== after
}

/** 统计某张卡里有多少个字段「有内容」，用于详情页展示完整度（新 schema：18 项）。 */
export function filledCount(card: Card | undefined): { filled: number; total: number } {
  let filled = 0
  let total = 0
  for (const group of GROUPS) {
    const bucket = group.target === 'object'
      ? ((card?.[group.root ?? group.id] ?? {}) as Record<string, unknown>)
      : (card ?? {})
    for (const field of group.fields) {
      total += 1
      const raw = bucket[field.key]
      const value = field.kind === 'list' ? asList(raw) : asText(raw)
      if (!isEmptyValue(value)) filled += 1
    }
  }
  return { filled, total }
}

// ---------------------------------------------------------------- 字段元数据（编辑器 / 完整体检共用）

export type FieldLevel = 'required' | 'recommended' | 'optional'
export type FieldBudget = 'l1' | 'turn0' | 'never'

export type ProjectionPath =
  | 'description'
  | 'personality'
  | 'scenario'
  | 'system_prompt'
  | 'post_history_instructions'
  | 'first_mes'
  | 'alternate_greetings'
  | 'mes_example'
  | null

export interface FieldMeta {
  projectsTo: ProjectionPath
  level: FieldLevel
  budget: FieldBudget
  minChars?: number
}

/**
 * 18 个字段的元数据（键 = 组id.字段名，与 GROUPS 逐字一致）。
 * 投影关系：brief/appearance/background → description；personality → personality；
 * scenario → scenario；speech → system_prompt；boundaries → post_history_instructions；
 * opening/openings → first_mes/alternate_greetings；mes_example → mes_example；其余只进 L1。
 */
const FIELD_META: Record<string, FieldMeta> = {
  'brief.一句话身份': { projectsTo: 'description', level: 'recommended', budget: 'l1', minChars: 8 },
  'appearance.外貌': { projectsTo: 'description', level: 'recommended', budget: 'l1', minChars: 20 },
  'persona.性格': { projectsTo: 'personality', level: 'recommended', budget: 'l1', minChars: 10 },
  'persona.身份与经历': { projectsTo: 'description', level: 'required', budget: 'l1', minChars: 20 },
  'persona.世界与处境': { projectsTo: 'scenario', level: 'recommended', budget: 'l1' },
  'speech.说话与举止': { projectsTo: 'system_prompt', level: 'required', budget: 'l1', minChars: 10 },
  'speech.禁区与雷区': { projectsTo: 'post_history_instructions', level: 'recommended', budget: 'l1' },
  'relationship.关系与称呼': { projectsTo: null, level: 'recommended', budget: 'l1', minChars: 6 },

  'opening.opening': { projectsTo: 'first_mes', level: 'required', budget: 'turn0', minChars: 20 },
  'opening.openings': { projectsTo: 'alternate_greetings', level: 'optional', budget: 'turn0' },
  'opening.mes_example': { projectsTo: 'mes_example', level: 'recommended', budget: 'l1', minChars: 20 },

  'memory_anchor.要点': { projectsTo: null, level: 'optional', budget: 'l1' },
  'dynamic_state.当前情绪': { projectsTo: null, level: 'optional', budget: 'l1' },
  'dynamic_state.近况': { projectsTo: null, level: 'optional', budget: 'l1' },
  'dynamic_state.此刻在做什么': { projectsTo: null, level: 'optional', budget: 'l1' },
  'user_persona.你是谁': { projectsTo: null, level: 'optional', budget: 'l1' },
  'user_persona.与 TA 的关系': { projectsTo: null, level: 'optional', budget: 'l1' },
  'user_persona.共同经历': { projectsTo: null, level: 'optional', budget: 'l1' },
}

export function fieldMeta(groupId: string, key: string): FieldMeta {
  return FIELD_META[`${groupId}.${key}`] ?? { projectsTo: null, level: 'recommended', budget: 'l1' }
}

/** 旧 10 组的 id → 中文标题（给按旧 id 显示的调用方兜底；字段已换成 schema 2 的 9 组）。 */
export const LEGACY_GROUP_TITLES: Record<string, string> = {
  brief: '基本信息',
  appearance: '外貌',
  persona: '性格与经历',
  speech: '说话与举止',
  relationship: '关系与称呼',
  opening: '开场与示例',
  memory_anchor: '记忆锚点',
  dynamic_state: '动态状态',
  user_persona: '用户身份',
}

/** 与宿主 LENGTH_LIMITS.description 对齐（外貌并入 description 后 1200 → 1600）。 */
export const LENGTH_LIMITS = { descriptionChars: 1600 } as const

export type ExportIssueLevel = 'bad' | 'warn' | 'info'

export interface ExportIssue {
  code:
    | 'empty-description'
    | 'empty-first-mes'
    | 'description-too-long'
    | 'legacy-extra'
    | 'unmapped-native'
  level: ExportIssueLevel
  groupId?: string
  key?: string
  detail?: string
}

function textAt(bucket: Record<string, unknown> | undefined, key: string): string {
  const value = bucket?.[key]
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(item => String(item)).join('、').trim()
  return ''
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function chars(text: string): number {
  return [...text].length
}

/** 导出体检：这张卡导出到酒馆能不能用（只提示不阻断）。 */
export function exportIssues(card: Card | undefined, ccv3?: Card): ExportIssue[] {
  const issues: ExportIssue[] = []
  const data = asObject(ccv3?.['data'])
  const extensions = asObject(data['extensions'])
  const aiwu = asObject(extensions['aiwu'])
  const legacy = asObject(aiwu['legacy'])
  const imported = asObject(aiwu['imported'])

  const profile = asObject(card?.['profile'])
  const openingBucket = card ?? {}

  const projectedDescription = typeof data['description'] === 'string' ? data['description'].trim() : ''
  const structureDescription = [
    textAt(profile, '一句话身份'), textAt(profile, '外貌'), textAt(profile, '身份与经历'),
  ].filter(part => part !== '').join('\n\n')
  const description = projectedDescription !== '' ? projectedDescription : structureDescription
  if (description === '') {
    issues.push({ code: 'empty-description', level: 'bad', groupId: 'persona', key: '身份与经历' })
  } else if (chars(description) > LENGTH_LIMITS.descriptionChars) {
    issues.push({ code: 'description-too-long', level: 'warn', groupId: 'persona', key: '身份与经历', detail: String(chars(description)) })
  }

  const projectedFirst = typeof data['first_mes'] === 'string' ? data['first_mes'].trim() : ''
  const structureFirst = textAt(openingBucket, 'opening')
  if (projectedFirst === '' && structureFirst === '') {
    issues.push({ code: 'empty-first-mes', level: 'bad', groupId: 'opening', key: 'opening' })
  }

  if (Object.keys(asObject(legacy['extra'])).length > 0) {
    issues.push({ code: 'legacy-extra', level: 'info', detail: String(Object.keys(asObject(legacy['extra'])).length) })
  }

  const rawKeys = Object.keys(asObject(imported['raw']))
  if (rawKeys.length > 0) {
    issues.push({ code: 'unmapped-native', level: 'info', detail: String(rawKeys.length) })
  }

  return issues
}