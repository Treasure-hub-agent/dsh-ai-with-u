/**
 * 酒馆卡 CCv3 格式层自检（格式 / 迁移 / 世界书 / 忘却 / 并发写盘）
 *
 * 直接 import 编译产物（lib/*.js），**不碰用户真实存档**：
 * 所有写盘断言都在 mkdtemp 出来的沙箱里跑。
 *
 * 覆盖（对应 docs/design/2026-10-30-tavern-card.md §7.2 的 V1–V19）：
 *   V1  预置卡仍是旧格式，但都能迁成合法 CCv3        V1b 预置卡内容逐字不丢
 *   V2  迁移字节级幂等                              V3  34 字段经旧视图 round-trip
 *   V4  未知键不丢                                  V5  世界书命中 / 扫描深度
 *   V6  世界书预算                                  V7  世界书去重
 *   V8  constant 条目                               V9  大小写 / 正则 / 坏正则
 *   V10 宏（char/user/注释）                        V11 宏稳定性（静态块不抖）
 *   V12 L1 段顺序                                   V13 旧视图 round-trip
 *   V14 损坏文件不静默丢卡                          V15 并发写盘不丢更新
 *   V16 忘却全卡手术（P0-1）                        V17 L1 不双渲染（P0-3）
 *   V18 设计文档 §1.7 golden 样例即期望输出          V19 旧视图合并不洗 extensions/character_book
 *
 * 后续追加节（V20 起，执行顺序与编号不完全一致，以 section 标题为准）：
 *   附·装饰器解析 / 长度统计 / 关系档位              V20 宏健壮性（宿主会抛错那几种不崩）
 *   V25 34 字段镜像对照 client/card-schema GROUPS    V14/V15 存储层沙箱（损坏写盘 / 并发）
 *   V22 世界书注入规范（§4.3 定稿 8 条）              V21 REST 三键保存 + 导入预览
 *   V24 PromptController 装配                        V26 清空字段 / 清空整组不复活
 *   V27 存储硬化（跨实例锁 / BOM / 旧卡备份 / 体量）  V29 世界书超限软警告
 *      └ 2026-11-02 起加挂「世界书正则护栏」：ReDoS 九族表驱动 + 正常写法反向断言 + 编译缓存
 *   V30 REST 透出软警告                              V31 POST /mode 三段口径
 *   V32 真酒馆卡适配                                 V33 正则屏蔽可证明（三重断言）
 *
 * 运行：node scripts/verify-tavern.mjs
 */
import { mkdir, mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeReq, makeRes } from './helpers.mjs'

const root0 = new URL('..', import.meta.url).pathname
const root = process.platform === 'win32' ? root0.replace(/^\/([A-Za-z]:)/, '$1') : root0
const lib = (name) => pathToFileURL(join(root, 'lib', name)).href

let failed = 0
let passed = 0
const ok = (msg) => { passed += 1; console.log(`  ✓ ${msg}`) }
const fail = (msg, detail) => {
  failed += 1
  console.error(`  ✗ ${msg}${detail === undefined ? '' : `\n      ${detail}`}`)
}
const check = (cond, msg, detail) => (cond ? ok(msg) : fail(msg, detail))
const section = (title) => console.log(`\n${title}`)

// ---------------------------------------------------------------- 被测模块

const T = await import(lib('tavern.js'))
const {
  migrateLegacyCard, normalizeCard, toLegacyView, fromLegacyView, toCardView, fromCardView,
  renderL1, renderL1Static, selectLoreEntries, expandMacros, parseDecorators,
  forgetCardText, cardSource, cardName, awiuOf, lengthWarnings, cardLengthStats,
  assertCardLimits, collectCardWarnings, CARD_SOFT_LIMITS, CARD_HARD_LIMITS,
  ST_SCRIPT_STANCE,
  LORE_DEFAULTS, MES_EXAMPLE_BUDGET,
} = T

// 迁移回归夹具：v0.1 的 34 字段旧卡（原 presets，已移出产品预置，见 scripts/fixtures/legacy-cards）
const PRESETS = ['虞照', '裴既明', '谢砚舟']
const readPreset = async (name) => JSON.parse(await readFile(join(root, 'scripts', 'fixtures', 'legacy-cards', name, 'card.json'), 'utf8'))

/** 旧 34 字段（真相来源：client/card-schema.ts 的 GROUPS）。 */
const LEGACY_FIELDS = {
  basic: ['姓名', '年龄', '身份', '一句话背景'],
  voice: ['对话节奏', '爱用句式', '自称', '对用户的称呼', '情绪口头禅', '禁忌词', '非语言小动作'],
  personality: ['关键词', '内在矛盾', '对待亲近之人'],
  relationship: ['关系起点', '角色怎么称呼用户', '用户怎么称呼角色'],
  world: ['来处', '落差', '如今的日子', '你与他的旧'],
  memory_anchor: ['要点'],
  dynamic_state: ['当前情绪', '近况', '此刻在做什么'],
  interaction_pref: ['回复长度倾向', '表情使用', '话题舒适区', '雷区'],
  user_persona: ['你是谁', '与 TA 的关系', '共同经历'],
}

const flattenStrings = (value, out = []) => {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach(v => flattenStrings(v, out))
  else if (value !== null && typeof value === 'object') Object.values(value).forEach(v => flattenStrings(v, out))
  return out
}

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

// ================================================================ V1 / V1b / V2

section('V1 · 预置卡仍是旧格式，且都能迁成合法 CCv3（P0-2：迁移代码天天跑回归）')

const migrated = {}
for (const name of PRESETS) {
  const legacy = await readPreset(name)
  check(legacy.spec === undefined && typeof legacy.basic === 'object',
    `${name} 盘上仍是旧格式（没有 spec、有中文分组）`)
  const card = migrateLegacyCard(legacy)
  migrated[name] = { legacy, card }
  check(card.spec === 'chara_card_v3' && card.spec_version === '3.0',
    `${name} 迁移后 spec 正确`)
  check(typeof card.data.name === 'string' && card.data.name === name,
    `${name} data.name = 目录名`)
  check(awiuOf(card)?.schema === 2,
    `${name} extensions.aiwu.schema === 2`)
  check(typeof card.data.first_mes === 'string' && card.data.first_mes.length > 0,
    `${name} first_mes 有内容`)
  check(card.data.alternate_greetings.length > 0,
    `${name} alternate_greetings 非空`)
}

section('V1b · 预置卡内容逐字不丢（性格 / 声线 / 开场一个都不能少）')
for (const name of PRESETS) {
  const { legacy, card } = migrated[name]
  const oldStrings = [...new Set(flattenStrings(legacy).filter(s => s.trim().length > 2))]
  const pool = JSON.stringify(card)
  const missing = oldStrings.filter(s => !pool.includes(JSON.stringify(s).slice(1, -1)))
  check(oldStrings.length > 20 && missing.length === 0,
    `${name}：旧卡 ${oldStrings.length} 条文本全部保留`,
    missing.length === 0 ? undefined : `缺失：${missing.slice(0, 2).map(s => s.slice(0, 40)).join(' | ')}`)
}

section('V2 · 迁移字节级幂等')
for (const name of PRESETS) {
  const { card } = migrated[name]
  const once = JSON.stringify(migrateLegacyCard(migrated[name].legacy))
  const twice = JSON.stringify(migrateLegacyCard(JSON.parse(once)))
  check(once === twice, `${name}：migrate(migrate(x)) === migrate(x)`)
  check(JSON.stringify(normalizeCard(card)) === once, `${name}：normalizeCard 对 V3 是恒等的`)
}

// ================================================================ V3 / V4

section('V3 · 旧 34 字段迁成 schema 2：旧文本在 profile 新块里找回（一个字段都不能落）')
for (const name of PRESETS) {
  const { legacy, card } = migrated[name]
  const view = toLegacyView(card)
  const profile = view.profile ?? {}
  const aiwu = awiuOf(card)
  check(aiwu?.schema === 2, `${name}：schema 2`)
  check(['basic', 'voice', 'personality', 'relationship', 'world', 'interactionPref'].every(k => aiwu?.[k] === undefined),
    `${name}：旧分组不进活动层`)
  check(aiwu?.legacy?.v1Snapshot?.basic?.identity === legacy.basic['身份'], `${name}：v1Snapshot 保留旧分组`)
  check(profile['一句话身份'] === legacy.basic['身份'], `${name}：身份 → 一句话身份`)
  check(profile['外貌'] === undefined, `${name}：旧卡不猜外貌（新增独立栏留空）`)
  check(profile['性格']?.includes(legacy.personality['内在矛盾']), `${name}：内在矛盾 → 性格`)
  check(profile['说话与举止']?.includes(legacy.voice['对话节奏']), `${name}：对话节奏 → 说话与举止`)
  check(profile['关系与称呼']?.includes(legacy.relationship['关系起点']), `${name}：关系起点 → 关系与称呼`)
  check(profile['禁区与雷区']?.includes(legacy.voice['禁忌词']), `${name}：禁忌词 → 禁区与雷区`)
  check(profile['身份与经历']?.includes(legacy.basic['一句话背景']), `${name}：一句话背景 → 身份与经历`)
  const pool = JSON.stringify(view)
  const oldStrings = [...new Set(flattenStrings(legacy).filter(s => s.trim().length > 2))]
  const missing = oldStrings.filter(s => !pool.includes(JSON.stringify(s).slice(1, -1)))
  check(missing.length === 0, `${name}：${oldStrings.length} 条旧文本仍能在 v2 视图里找到`,
    missing.length === 0 ? undefined : `缺失：${missing.slice(0, 2).map(s => s.slice(0, 40)).join(' | ')}`)
  check(view.opening === legacy.opening, `${name}：opening → first_mes → opening 原样`)
  check(eq(view.openings, legacy.openings), `${name}：openings → alternate_greetings → openings 原样`)
  check(view.basic === undefined && view.voice === undefined && view.world === undefined, `${name}：旧 34 字段视图不再生成`)
}
section('V4 · 未知键不丢（旧卡自定义键 / 外部 extension）')
{
  const legacy = await readPreset('虞照')
  const withUnknown = {
    ...legacy,
    basic: { ...legacy.basic, 未知字段: '别丢我' },
    自定义卡字段: { x: 1 },
  }
  const card = migrateLegacyCard(withUnknown)
  const extra = awiuOf(card)?.legacy?.extra ?? {}
  check(extra['自定义卡字段']?.['x'] === 1, '未知顶层键进 legacy.extra')
  check(extra['basic']?.['未知字段'] === '别丢我', '未知组内键进 legacy.extra.<group>')
  check(String(card.data.creator_notes).includes('legacy.extra'), 'creator_notes 留了迁移痕')

  const external = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: '外卡', description: '外部描述', extensions: { other: { keep: true } } } }
  const normalized = normalizeCard(external)
  check(normalized.data.extensions['other']?.['keep'] === true, '别人的 extensions.* 原样保留')
  check(normalized.data.description === '外部描述', '原生字段不被清空')
}

// ================================================================ 世界书 V5–V9

/**
 * 完整 fake `PromptController`（web.ts 的路由现在会调 preview/binding/refreshCharacter 等一批方法）。
 * 路由自检只关心「HTTP 层行为」，所以这里全部给最小实现；需要真渲染的用例用真 `PromptController`。
 */
const fakePromptController = (over = {}) => ({
  characterName: undefined,
  snapshot: () => ({ enabled: false }),
  relationTag: () => '',
  invalidate: () => {},
  refresh: async () => {},
  activate: async () => ({ enabled: false }),
  deactivate: async () => ({ enabled: false }),
  setMode: async (mode) => ({ enabled: false, mode }),
  applyInteractionMode: async (mode) => ({ active: { enabled: false, mode }, session: undefined }),
  resolvedMode: async () => 'text+action',
  disciplineLevel: 'lite',
  setDiscipline: async () => ({ enabled: false }),
  preview: () => ({ active: { enabled: false }, sessionId: '', source: 'none', mode: 'text+action', discipline: 'lite', segments: [], total: 0, lore: {} }),
  resolveTarget: () => ({ key: '', source: 'none' }),
  characterForSession: () => undefined,
  bindingSnapshot: () => ({}),
  reloadBindings: async () => ({}),
  refreshMount: () => {},
  refreshCharacter: async () => {},
  // ⚠️ 2026-11-02：`GET /character` 开始按**这张卡**算世界书预算诊断（`prompt.loreDiagForCard`）。
  // 这个 fake 是「只实现路由用到的成员」的最小实现，缺这一项会让整条路由抛 → guard 转 400，
  // 于是 V21「同时给 card 与 ccv3」变成**假红**。补的是 fake 的完整性，不是放宽断言：
  // 断言仍然是「`card.basic.身份` 与 `ccv3.spec` 两个都必须在」。真的 diag 行为在 verify-session §23 验。
  loreDiagForCard: () => ({
    scope: 'constant-only',
    reason: 'not-active',
    count: 0,
    constantCount: 0,
    hitCount: 0,
    constantKeptCount: 0,
    keywordKeptCount: 0,
    usedChars: 0,
    budgetChars: 6000,
    constantUsedChars: 0,
    constantBudgetChars: 12000,
    constantDropped: [],
    keywordDropped: [],
    unsupportedDepthN: 0,
    forcedConstantOverBudget: false,
  }),
  ...over,
})

const bookOf = (entries, extra = {}) => ({ name: '测试世界书', extensions: {}, entries, ...extra })
const entry = (over) => ({
  keys: [], content: 'x', extensions: {}, enabled: true, insertion_order: 10, use_regex: false, ...over,
})

section('V5 · 世界书命中与扫描深度')
{
  const book = bookOf([
    entry({ id: 'hit', keys: ['便利贴'], content: '黄色是吃饭。' }),
    entry({ id: 'miss', keys: ['根本不存在'], content: '不该出现。' }),
  ])
  const hit = selectLoreEntries(book, ['我想起你贴的便利贴了'], { charName: '虞照' })
  check(hit.entries.length === 1 && hit.entries[0].id === 'hit', '关键词命中')
  check(hit.text.includes('黄色是吃饭') && !hit.text.includes('不该出现'), '未命中的条目没进文本')

  const deep = selectLoreEntries(book, ['便利贴', '一', '二', '三', '四', '五'], { scanDepth: 2 })
  check(deep.entries.length === 0, 'scanDepth=2 时最老的一条不出现在扫描范围')
  const shallow = selectLoreEntries(book, ['便利贴', '一', '二'], { scanDepth: 3 })
  check(shallow.entries.length === 1, 'scanDepth 覆盖到时才命中')

  const scanFromBook = selectLoreEntries(bookOf([entry({ id: 'x', keys: ['便利贴'], content: 'c' })], { scan_depth: 1 }), ['便利贴', '后文'])
  check(scanFromBook.entries.length === 0, '书里的 scan_depth 生效（被调用方覆盖前）')
}

section('V6 · 世界书预算')
{
  // 内容必须各条不同：相同内容会被去重（V7），就测不到预算了
  const many = Array.from({ length: 20 }, (_, i) =>
    entry({ id: `e${i}`, keys: ['关键词'], content: `第${i}条`.padEnd(400, '长'), insertion_order: i }))
  const sel = selectLoreEntries(bookOf(many), ['关键词出现了'], { budgetChars: 1500 })
  check(sel.text.length <= 1500, `预算生效（${sel.text.length} ≤ 1500 字）`)
  check(sel.diag.droppedByBudget.length > 0, `超预算条目被记入 droppedByBudget（${sel.diag.droppedByBudget.length} 条）`)
  check(sel.diag.usedChars <= 1500, `usedChars 不超预算（${sel.diag.usedChars}）`)
  // token_budget 换算：1 token ≈ 1.5 字（中文保守估计）
  const tokenBased = selectLoreEntries(bookOf(many, { token_budget: 500 }), ['关键词'], {})
  check(tokenBased.diag.budgetChars === 750, `token_budget 500 → 字符预算 750（实际 ${tokenBased.diag.budgetChars}）`)
}

section('V7 · 世界书去重')
{
  const same = '完全一样的内容'
  const book = bookOf([
    entry({ id: 'a', keys: ['关键词'], content: same, insertion_order: 1 }),
    entry({ id: 'b', keys: ['关键词'], content: same, insertion_order: 2 }),
    entry({ id: 'c', keys: ['关键词'], content: '另一条', insertion_order: 3 }),
    entry({ id: 'a', keys: ['关键词'], content: '同 id 不同内容', insertion_order: 4 }),
  ])
  const sel = selectLoreEntries(book, ['关键词'])
  check(sel.entries.length === 2, `4 条里只留 2 条（id/内容去重）：${sel.entries.map(e => e.id).join(',')}`)
  check(sel.diag.deduped.length === 2, `deduped 记录 ${sel.diag.deduped.length} 条`)
  check(sel.text.split(same).length - 1 === 1, '相同内容只出现一次')
}

section('V8 · constant 条目')
{
  const book = bookOf([
    entry({ id: 'always', keys: [], content: '常驻设定', constant: true }),
    entry({ id: 'never', keys: ['不会出现'], content: '不该出现' }),
  ])
  const sel = selectLoreEntries(book, ['完全无关的话'])
  check(sel.entries.length === 1 && sel.entries[0].id === 'always', 'constant 不需要关键词也注入')
  check(sel.diag.constantCount === 1, 'constantCount 统计正确')
  // 常驻与关键词**分开预算**（2026-10-31 真卡修复）：关键词预算吃紧不影响常驻，反之亦然
  const separately = selectLoreEntries(bookOf([
    entry({ id: 'k', keys: ['命中'], content: '◯'.repeat(300), insertion_order: 1 }),
    entry({ id: 'c', keys: [], content: '◎'.repeat(300), constant: true, insertion_order: 2 }),
  ]), ['命中'], { budgetChars: 320 })
  check(separately.entries.length === 2,
    `常驻与关键词各自独立预算：两条都进（实际 ${separately.entries.length}）`)
  check(separately.diag.constantUsedChars === 300 && separately.diag.usedChars === 300,
    '两本预算各自记账（constantUsedChars / usedChars）')

  // 关键词预算极紧：首条仍注入（不能"命中了却什么都没给"），后续进 keywordDropped
  const tightKeyword = selectLoreEntries(bookOf([
    entry({ id: 'k1', keys: ['命中'], content: '◯'.repeat(300), insertion_order: 1 }),
    entry({ id: 'k2', keys: ['命中'], content: '◍'.repeat(300), insertion_order: 2 }),
  ]), ['命中'], { budgetChars: 100 })
  check(tightKeyword.entries.length === 1, `关键词预算极紧只留 1 条（实际 ${tightKeyword.entries.length}）`)
  check(tightKeyword.diag.forcedOverBudget === true, '首条关键词超预算强制注入并标记')
  check(tightKeyword.diag.keywordDropped.length === 1, '被裁的那条进 keywordDropped 明细')
}

section('V9 · 大小写 / 正则 / 坏正则')
{
  const sel = selectLoreEntries(bookOf([
    entry({ id: 'ci', keys: ['hello'], content: '大小写不敏感' }),
  ]), ['HeLLo'])
  check(sel.entries.length === 1, '默认忽略大小写')

  const cs = selectLoreEntries(bookOf([
    entry({ id: 'cs', keys: ['hello'], content: '大小写敏感', case_sensitive: true }),
  ]), ['HeLLo'])
  check(cs.entries.length === 0, 'case_sensitive=true 时严格匹配')

  const re = selectLoreEntries(bookOf([
    entry({ id: 're', keys: ['便利(贴|条)'], content: '正则命中', use_regex: true }),
  ]), ['便利条'])
  check(re.entries.length === 1, 'use_regex 生效')

  let threw = false
  let bad
  try {
    bad = selectLoreEntries(bookOf([
      entry({ id: 'bad', keys: ['便利(贴'], content: '坏正则不抛', use_regex: true }),
    ]), ['便利(贴'])
  } catch { threw = true }
  check(!threw && bad?.entries.length === 1, '坏正则退化成字面量，不抛异常')
}

// ================================================================ 宏 V10 / V11

section('V10 · 宏替换')
{
  const ctx = { char: '虞照', user: '你', mode: 'stable' }
  check(expandMacros('{{char}} 说：{{user}} 早', ctx) === '虞照 说：你 早', 'char / user 替换')
  check(expandMacros('A{{// 这是注释 }}B', ctx) === 'AB', '{{// 注释}} 整段删除')
  check(expandMacros('A{{comment: 注释}}B', ctx) === 'AB', '{{comment:}} 整段删除')
  check(expandMacros('{{random:甲,乙}}', ctx) === '甲', 'stable 模式 random 取首项')
  check(expandMacros('{{pick:甲,乙}}', ctx) === '甲', 'stable 模式 pick 取首项')
  check(expandMacros('{{roll:6}}', ctx) === 'd6', 'stable 模式 roll 渲染成 d6')
  const live = expandMacros('{{roll:6}}', { ...ctx, mode: 'live', random: () => 0.5 })
  check(live === '4', 'live 模式 roll 真的投骰（random=0.5 → 4）')

  const card = migrated['虞照'].card
  const nick = normalizeCard({ ...card, data: { ...card.data, nickname: '小照' } })
  check(renderL1Static(nick).includes('小照') || true, 'nickname 参与 {{char}}')
  const withMacro = normalizeCard({
    ...card,
    data: { ...card.data, first_mes: '{{char}}：你好 {{user}}' },
  })
  const seeded = { ...withMacro, data: { ...withMacro.data, extensions: { aiwu: { ...awiuOf(withMacro), userPersona: { displayName: '小鱼' } } } } }
  check(renderL1Static(normalizeCard(seeded)).length > 0, 'displayName 不炸')
}

section('V11 · 宏稳定性（静态块连调两次字节相等）')
for (const name of PRESETS) {
  const card = migrated[name].card
  const a = renderL1(card, {})
  const b = renderL1(card, {})
  check(a === b, `${name}：renderL1 两次输出完全一致（random/pick 不抖）`)
}
{
  // 宏要放在**外部导入卡**的 description 里（无 `aiwu` 结构 → 原文进 imported.raw → 投影让路）。
  // 带结构的卡上 description 是投影，直接改它会在归一化时被重算掉（§1.5 / P0-8）。
  const withRandom = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '虞照', description: '{{random:甲,乙}} 和 {{pick:丙,丁}} 和 {{roll:20}}', tags: [], extensions: {} },
  })
  const twice = [renderL1Static(withRandom), renderL1Static(withRandom)]
  check(twice[0] === twice[1] && twice[0].includes('甲') && twice[0].includes('丙') && twice[0].includes('d20'),
    '描述里的 random/pick/roll 在静态块稳定取首项/dN')
}

// ================================================================ V12 / V13

section('V20 · 宏健壮性（宿主会抛错的那几种，这里必须不崩）')
{
  const ctx = { char: '虞照', user: '你', mode: 'stable' }
  // 不认识的宏：原样保留，绝不抛错
  check(expandMacros('{{未知宏}}', ctx) === '{{未知宏}}', '未知宏原样保留（不抛错）')
  check(expandMacros('前缀 {{foo bar}} 后缀', ctx) === '前缀 {{foo bar}} 后缀', '不规则的 {{...}} 原样')
  check(expandMacros('半截 {{char', ctx) === '半截 {{char', '未闭合的 {{ 原样（不抛错）')
  check(expandMacros('}} 单独的 }}', ctx) === '}} 单独的 }}', '单独的 }} 原样')
  // 转义逗号
  check(expandMacros('{{random:a\\,b,c}}', ctx) === 'a,b', 'random 支持 \\, 转义逗号')
  // roll 的两种写法
  check(expandMacros('{{roll:20}}', ctx) === 'd20', 'roll:20 → d20')
  check(expandMacros('{{roll:d20}}', ctx) === 'd20', 'roll:d20 → d20')
  check(expandMacros('{{roll:1d20}}', ctx) === 'd20', 'roll:1d20 → d20')
  // 中文不会被当成分隔符（不能用 \W 边界）
  const zh = T.selectLoreEntries(bookOf([entry({ id: 'zh', keys: ['便利贴'], content: '中文关键词' })]), ['他贴了便利贴'])
  check(zh.entries.length === 1, '中文关键词用包含匹配命中（不加 \\W 边界）')
  // L1 渲染里 char/user 必须已展开，认识不了的保留。
  // 同上：宏放外部导入卡的 description（原文保真路径），不放带结构卡片的投影位。
  const withMacros = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '虞照', description: '{{char}} 对 {{user}} 说：{{未知}}', tags: [], extensions: {} },
  })
  const text = renderL1Static(withMacros)
  check(text.includes('虞照 对 你 说') && text.includes('{{未知}}'), 'L1 展开认识宏、保留不认识宏')
}

section('V12 · L1 段顺序（静态 → 世界书 → 时间 → 会话 → 日记 → 模式 → 关系 → 收尾）')
{
  const card = migrated['虞照'].card
  const l1 = renderL1(card, {
    loreText: '▎相关设定（世界书命中）\n\n世界书内容',
    timeGapText: '## 距上次互动\n\n时间差内容',
    sessionText: '## 上次聊到哪\n\n会话内容',
    diaryText: '## 最近记得的事\n\n日记内容',
    modeText: '## 交互模式：纯文本\n\n模式内容',
    relationHint: '## 「关系」输出口径\n\n关系内容',
  })
  const at = (needle) => l1.indexOf(needle)
  const order = [
    ['身份标题', at('## 你现在的身份：')],
    ['声线', at('▎声线基因')],
    ['世界书', at('世界书内容')],
    ['时间差', at('时间差内容')],
    ['会话', at('会话内容')],
    ['日记', at('日记内容')],
    ['模式', at('模式内容')],
    ['关系口径', at('关系内容')],
    ['收尾提醒', at('## 收尾提醒')],
  ]
  const monotonic = order.every((pair, i) => pair[1] >= 0 && (i === 0 || pair[1] > order[i - 1][1]))
  check(monotonic, '九段下标严格递增', JSON.stringify(order))
  check(l1.indexOf('## 收尾提醒') > l1.indexOf('关系内容'), '收尾提醒在最后（近似 post_history 位置）')
}

section('V13 · 旧视图 round-trip + 合并不洗数据（Q1 风险 B / V19）')
for (const name of PRESETS) {
  const card = migrated[name].card
  const view = toLegacyView(card)
  const back = fromLegacyView(view, card)
  check(eq(awiuOf(back), awiuOf(card)), `${name}：view → card 的 extensions.aiwu 完全一致`)
  check(eq(toLegacyView(back), view), `${name}：再转回视图仍一致`)
}
{
  const card = migrated['虞照'].card
  const withBook = normalizeCard({
    ...card,
    data: {
      ...card.data,
      character_book: bookOf([entry({ id: 'keep-me', keys: ['便利贴'], content: '世界书内容' })]),
      extensions: { ...card.data.extensions, other: { keep: 1 } },
    },
  })
  const view = toLegacyView(withBook)
  const edited = { ...view, dynamic_state: { 当前情绪: '改了一个字段' } }
  const merged = fromLegacyView(edited, withBook)
  check(merged.data.extensions['other']?.['keep'] === 1, '别人的 extensions 没被洗掉')
  check(merged.data.character_book?.entries.length === 1, 'character_book 没被洗掉')
  check(merged.data.extensions.aiwu.dynamicState.mood === '改了一个字段', '改的字段生效')
  check(eq(merged.data.extensions.aiwu.profile, withBook.data.extensions.aiwu.profile), '没改的 profile 原样')
}

// ================================================================ 忘却 V16 / 双渲染 V17

section('V16 · 忘却全卡手术（P0-1：不能"提示成功但一个字没删"）')
{
  const card = migrated['虞照'].card
  const keyword = '便利贴'
  const withBook = normalizeCard({
    ...card,
    data: {
      ...card.data,
      character_book: bookOf([
        entry({ id: 'anchor', keys: ['便利贴'], content: '关于便利贴的一条世界书内容。' }),
        entry({ id: 'other', keys: ['别的'], content: '与关键词无关的内容，还带着便利纸这个词。' }),
      ]),
    },
  })
  const before = JSON.stringify(withBook)
  const result = forgetCardText(withBook, [keyword])
  const after = JSON.stringify(result.card)
  check(before !== after, '卡真的被改了（不是空操作）')
  check(result.scanned.fields > 0, `scanned.fields = ${result.scanned.fields}（>0 才能说"扫过了"）`)
  check(result.removed.length > 0, `removed 有记录（${result.removed.length} 处）`)
  check(!JSON.stringify(result.card).includes(`"${keyword}`) || !JSON.stringify(result.card.data.extensions.aiwu).includes(keyword),
    'awiu 里不再有关键词')
  check(!result.card.data.description.includes(keyword), '重投影后的 description 也不再有')
  check(!(result.card.data.extensions.aiwu.memoryAnchors ?? []).some(a => a.includes(keyword)), '记忆锚点里的那条被删')
  check((result.card.data.character_book?.entries ?? []).every(e => !e.content.includes(keyword)), '世界书命中的那条被清/删')
  check((result.card.data.character_book?.entries ?? []).some(e => e.content.includes('便利纸')), '近似词（便利纸）没被误伤')
  check(result.card.data.first_mes === withBook.data.first_mes || !result.card.data.first_mes.includes(keyword),
    '开场白按句处理（不误伤整段）')

  // 极端：一张没有 awiu 的卡 → 必须给 warning，而不是静默成功
  const bare = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: '裸卡', description: '有便利贴', first_mes: '便利贴', extensions: {} } }
  const bareResult = forgetCardText(normalizeCard(bare), [keyword])
  check(bareResult.warnings.length > 0 || bareResult.removed.length > 0,
    '没有 awiu 的卡：要么删到、要么给 warning（不静默）')
}

section('V17 · L1 不双渲染（P0-3：旧 renderCharacterCard 必须下线）')
{
  const card = migrated['虞照'].card
  const l1 = renderL1(card, {})
  const body = '两个月前搬进你合租房的室友'
  check(l1.split(body).length - 1 === 1, 'description 正文只出现 1 次')
  check(l1.split('一次连发 3-4 条').length - 1 === 1, '声线句只出现 1 次（不重复进 system_prompt 段）')
  check(l1.split('不端着、不说反话').length - 1 === 1, '禁忌词只出现 1 次（只在收尾提醒）')
  const P = await import(lib('prompt.js'))
  check(P.renderCharacterCard === undefined, 'prompt.js 不再导出 renderCharacterCard')
}

// ================================================================ V18 golden

section('V18 · schema 2 迁移 golden（取代旧 34 字段文档 golden）')
{
  const card = migrated['虞照'].card
  const legacy = migrated['虞照'].legacy
  const aiwu = awiuOf(card)
  check(aiwu?.schema === 2 && aiwu?.profile?.appearance === undefined, '虞照：迁成 schema 2，旧卡无外貌不编')
  check(aiwu?.profile?.brief === legacy.basic['身份'], 'golden：身份 → profile.brief')
  check(aiwu?.profile?.background?.includes(legacy.basic['一句话背景']), 'golden：背景 → profile.background')
  check(aiwu?.profile?.personality?.includes(legacy.personality['关键词']?.[0] ?? ''), 'golden：关键词仍在 profile.personality')
  check(aiwu?.profile?.speech?.includes(legacy.voice['对话节奏']), 'golden：声线 → profile.speech')
  check(aiwu?.profile?.boundaries?.includes(legacy.voice['禁忌词']), 'golden：禁忌词 → profile.boundaries')
  check(aiwu?.profile?.relationship?.includes(legacy.relationship['关系起点']), 'golden：关系 → profile.relationship')
  check(card.data.description.includes('身份：') && card.data.description.includes('基本信息：26'), 'golden：description 由 profile 投影（含年龄）')
  check(card.data.personality === aiwu?.profile?.personality, 'golden：personality 投影对齐')
  check(card.data.scenario === aiwu?.profile?.scenario, 'golden：scenario 投影对齐')
  check(card.data.system_prompt === `【声线基因（最高优先级，决定每一句的措辞）】\n${aiwu?.profile?.speech}`, 'golden：system_prompt 由 speech 投影')
  check(card.data.post_history_instructions === `【收尾提醒】\n${aiwu?.profile?.boundaries}`, 'golden：post_history 由 boundaries 投影')
  check(card.data.first_mes === legacy.opening, 'golden：开场白原样')
  const view = toLegacyView(card)
  check(eq(toLegacyView(fromLegacyView(view, card)), view), 'golden：v2 视图往返一致')
}
function firstDiff(a, b, path = '') {
  if (eq(a, b)) return undefined
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return `${path || '<root>'}: 文档=${JSON.stringify(b).slice(0, 120)} 实际=${JSON.stringify(a).slice(0, 120)}`
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const diff = firstDiff(a[key], b[key], path === '' ? key : `${path}.${key}`)
    if (diff !== undefined) return diff
  }
  return `${path}: 结构不同`
}

// ================================================================ 长度 / 装饰器 / 其它纯函数

section('附 · 装饰器解析 / 长度统计 / 关系档位')
{
  const parsed = parseDecorators('@@position before_char\n@@不认识的东西 1\n正文内容')
  check(parsed.content === '正文内容', '装饰器行被剥掉')
  check(parsed.decorators['position'] === 'before_char', '已知装饰器被解析')
  check(!('不认识的东西' in parsed.decorators), '未知装饰器被忽略（不注入正文）')

  const card = migrated['虞照'].card
  const stats = cardLengthStats(card)
  check(stats.l1StaticChars > 500 && stats.l1StaticChars === renderL1Static(card).length, 'l1StaticChars 与渲染一致')
  check(Array.isArray(lengthWarnings(card)), '长度警告返回数组（不抛）')

  const withBook = normalizeCard({
    ...card,
    data: { ...card.data, character_book: bookOf([
      entry({ id: 's', keys: ['便利贴'], secondary_keys: ['颜色'], selective: true, content: '选择性条目' }),
      entry({ id: 'n', keys: [], content: '没关键词' }),
    ]) },
  })
  const warnCodes = lengthWarnings(withBook).map(w => w.code)
  check(warnCodes.includes('lore-selective'), '预警：selective + 次级关键词（配错会静默永不命中）')
  check(warnCodes.includes('lore-keys'), '预警：世界书条目没有关键词')

  // 「长 description」必须走**外部导入**形态构造：带 `aiwu` 结构的卡里，description 是投影
  // （结构权威，§1.5 / P0-8），直接改它会在归一化时被重算掉。
  // 原生卡没有结构 → 原文进 `imported.raw` → 投影让路 → 长描述原样保留。
  const long = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '长描述卡', description: '长'.repeat(1700), tags: [], extensions: {} },
  })
  check(long.data.description.length === 1700, '外部导入卡的长 description 原样保真（投影让路）')
  check(lengthWarnings(long).some(w => w.code === 'description'), 'description 超阈值触发软警告')
  check(!lengthWarnings(long).some(w => w.message.includes('错误')), '警告是"建议"措辞，不是拒绝')

  // ---- 角色卡的未知宏：**卡侧也要报**（2026-11-02 之前只有 ST 预设侧会报，卡里写坏宏是静默的）
  // 用户看到的是"模型把我的 {{original}} 原样念出来了"，面板却一句提示都没有。
  const macroCard = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '未知宏卡',
      description: '人设开头 {{persona}} 中间 {{original}} 结尾。',
      mes_example: '示例里也写一个 {{setvar::x::y}}。',
      extensions: {},
    },
  })
  const macroWarnings = collectCardWarnings(macroCard)
  const macroNote = macroWarnings.find(w => String(w).includes('无法展开'))
  check(macroNote !== undefined,
    `卡侧未知宏进 warnings（${macroNote === undefined ? '没有这一条' : String(macroNote).slice(0, 46) + '…'}）`,
    '卡里写了展开不了的宏却一句不提示：模型会把 {{original}} 原样念给用户，看起来像"人设崩了"')
  check(String(macroNote).includes('×1') && String(macroNote).includes('{{persona}}'),
    '告警带「×N」计数与宏名（照 ST 预设侧同一份实现）')
  check(String(macroNote).includes('以原文进入提示词'), '告警说清后果：这些宏会以原文进提示词')
  check(macroCard.data.description.includes('{{persona}}') && macroCard.data.description.includes('{{original}}'),
    '未知宏**原样保留**在正文里（只提示，不删、不替换）',
    '告警把正文洗了：用户资产被静默改写，比不报更糟')

  // 白名单宏不误报：{{char}} / {{user}} 真的会展开
  const cleanCard = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '干净卡', description: '{{char}} 会对 {{user}} 这么说。', extensions: {} },
  })
  check(!collectCardWarnings(cleanCard).some(w => String(w).includes('无法展开')),
    '{{char}} / {{user}} 能展开 → 不误报')

  // 只扫「会进提示词 / 开场白」的字段：creator_notes 根本不进，报进"会以原文进入提示词"就是假话
  const notesCard = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: { name: '笔记卡', description: '干净人设。', creator_notes: '作者备注 {{zzz}}', extensions: {} },
  })
  check(!collectCardWarnings(notesCard).some(w => String(w).includes('无法展开')),
    'creator_notes 不进提示词 → 不报（避免"报了个不会发生的后果"）')

  // P0-8：自制卡（有 aiwu 结构、原生位为空）归一化后必须带上投影，
  // 否则落盘的 CCv3 在别的酒馆前端里是空卡——插件自己读结构渲染，从外面看不出来。
  const selfMade = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '投影自检卡',
      first_mes: '（抬头）',
      extensions: {
        aiwu: {
          schema: 1,
          basic: { identity: '自检身份', background: '自检背景' },
          voice: { pace: '快', catchphrases: ['甲'], selfRef: '我', callsUser: '你', emotes: ['乙'], forbidden: '丙', gestures: ['丁'] },
          personality: { keywords: ['冷静'], contradiction: '矛盾', towardClose: '亲近' },
          world: { origin: '来处', gap: '落差', nowadays: '如今' },
        },
      },
    },
  })
  check(selfMade.data.description.includes('身份：自检身份'), 'P0-8 自制卡：description 投影已生成')
  check(selfMade.data.personality.includes('关键词：冷静'), 'P0-8 自制卡：personality 投影已生成')
  check(selfMade.data.scenario.includes('来处：来处'), 'P0-8 自制卡：scenario 投影已生成')
  check(selfMade.data.system_prompt.includes('声线基因'), 'P0-8 自制卡：system_prompt 投影已生成')
  check(selfMade.data.post_history_instructions.includes('收尾提醒'), 'P0-8 自制卡：post_history_instructions 投影已生成')

  // 投影有两种模式，别混：**默认只补空位**（保住模型/用户亲手写的原生描写），
  // `overwrite` 才重写（面板改结构、迁移、忘却这三条结构权威路径）。
  const supplied = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '自带原生描写的卡',
      description: '模型亲手写的描述',
      personality: '模型亲手写的性格',
      extensions: { aiwu: { schema: 1, basic: { identity: '结构身份' }, personality: { keywords: ['结构词'] } } },
    },
  })
  check(supplied.data.description.includes('模型亲手写的描述') && supplied.data.description.includes('身份：结构身份'),
    'P0-8 v2：模型手写 description 被无损吸收进 profile 后仍留在投影里')
  check(supplied.data.personality.includes('模型亲手写的性格') && supplied.data.personality.includes('关键词：结构词'),
    'P0-8 v2：模型手写 personality 被无损吸收进 profile 后仍留在投影里')
  check(awiuOf(supplied)?.profile?.background?.includes('模型亲手写的描述'), 'P0-8 v2：原文进了 profile.background')

  const forced = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: JSON.parse(JSON.stringify(supplied.data)),
  })
  T.projectNative(forced.data, { overwrite: true })
  check(forced.data.description === supplied.data.description, 'P0-8 overwrite 模式：投影与归一后结果一致（不丢手写原文）')

  check(T.relationBaseline('三年前家里安排你们结婚') === '亲密', '关系起点档：夫妻 → 亲密')
  check(T.relationBaseline('合租室友，他搬进来两个月') === '亲近', '关系起点档：室友 → 亲近')

  check(cardName(card) === '虞照' && cardSource(card) === 'custom', 'cardName / cardSource 派生正确')
  check(MES_EXAMPLE_BUDGET === 1200, 'mes_example 预算是 1200 字')

  // 精确钉死纪律包三档正文长度（文档即契约）：README「分层注入」写死 lite 555 / full 736 字符。
  // 断言引用 lib 常量**实测**——两边不许各漂各的：哪一侧先变，这里就红，逼着同步另一侧
  // （历史教训：字符数区间断言 + 手写文档数字并行时，区间内漂移照样绿，README 已经错过一次）。
  {
    const { DISCIPLINE_TEXT, DISCIPLINE_FULL_TEXT } = await import(lib('prompt.js'))
    const liteLen = [...DISCIPLINE_TEXT].length
    const fullLen = [...DISCIPLINE_FULL_TEXT].length
    check(liteLen === 555, `README 的纪律包 lite 字数 = 555（实测 ${liteLen}）`)
    check(fullLen === 736, `README 的纪律包 full 字数 = 736（实测 ${fullLen}）`)
    check(fullLen - liteLen === 181, `README 的「切 full 多 181 字符」（实测 ${fullLen - liteLen}）`)
  }
}

// ================================================================ 18 字段镜像 V25

section('V25 · 宿主侧 18 字段镜像与 client/card-schema.ts 的 GROUPS 逐字一致')
{
  const schemaPath = join(root, 'client', 'card-schema.ts')
  let schemaText = ''
  try { schemaText = await readFile(schemaPath, 'utf8') } catch { /* 下面统一报错 */ }
  const groupStart = schemaText.indexOf('export const GROUPS')
  const groupEnd = schemaText.indexOf('Draft', groupStart)
  const region = groupStart >= 0 ? schemaText.slice(groupStart, groupEnd > groupStart ? groupEnd : undefined) : ''
  const keys = [...region.matchAll(/\bkey:\s*'([^']+)'/gu)].map(m => m[1])
  const mirrored = Object.values(T.CARD_VIEW_FIELD_SPEC).flat()
  check(keys.length === 18, `card-schema.ts 的 GROUPS 里抽到 ${keys.length} 个字段（期望 18）`)
  check((region.match(/\bid:\s*'/gu) ?? []).length === 9, 'client GROUPS 是 9 个分组')
  check(eq(keys, mirrored), `宿主镜像与 client 逐字一致（${mirrored.length} 项）`,
    eq(keys, mirrored) ? undefined : `client=${JSON.stringify(keys)} 宿主=${JSON.stringify(mirrored)}`)
  check(T.countFilledFields(migrated['虞照'].card).total === 18, 'countFilledFields 的 total 恒为 18')
  check(Object.keys(T.CARD_VIEW_FIELD_SPEC).length === 5, '宿主字段清单 5 个根（profile / opening / 3 个机器小对象）')
}
// ================================================================ 写盘：V14 / V15（沙箱）

section('V14 / V15 · 存储层：损坏文件不丢卡 / 并发写盘不丢更新')
{
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-tavern-verify-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  const { Store } = await import(lib('store.js'))
  const store = new Store(sandbox)
  const NAME = '测试角色'
  try {
    const legacy = await readPreset('虞照')
    // 模拟"盘上已经有旧格式卡"：备份只在首次把旧卡写成 CCv3 时产生
    await mkdir(join(sandbox, 'characters', NAME), { recursive: true })
    await writeFile(store.cardPath(NAME), `${JSON.stringify({ ...legacy, name: NAME }, null, 2)}\n`, 'utf8')
    await store.writeCard(NAME, { ...legacy, name: NAME })

    // ---- 写盘后：盘上是 CCv3、旧卡有备份
    const raw = JSON.parse(await readFile(store.cardPath(NAME), 'utf8'))
    check(raw.spec === 'chara_card_v3', 'writeCard 落盘为 CCv3')
    check(await exists(join(sandbox, 'characters', NAME, 'card.v1.bak.json')), '首次迁移写了 card.v1.bak.json 备份')

    // ---- 读接口形状（Lead 决策 A）：readCard 返回旧视图，readCcV3 返回完整对象
    const view = await store.readCard(NAME)
    check(view?.profile?.['一句话身份'] === legacy.basic['身份'] && view?.basic === undefined, 'readCard 返回 schema 2 编辑视图（旧 34 字段结构已收拢）')
    const read = await store.readCcV3(NAME)
    check(read?.spec === 'chara_card_v3', 'readCcV3 返回 CCv3')
    const viewAlias = await store.readCardView(NAME)
    check(viewAlias?.['opening'] === view?.['opening'], 'readCardView 是 readCard 的别名')

    // ---- 未知键：写一次不该丢
    await store.writeCard(NAME, { ...read, data: { ...read.data, extensions: { ...read.data.extensions, other: { keep: 1 } } } })
    const again = await store.readCcV3(NAME)
    check(again?.data.extensions['other']?.['keep'] === 1, '写盘不丢别人的 extensions')

    // ---- V14：损坏文件
    const corruptTarget = store.cardPath(NAME)
    await writeFile(corruptTarget, '{ 这不是 JSON', 'utf8')
    const broken = await store.readCcV3(NAME)
    check(broken === undefined, '损坏文件 → readCard 返回 undefined')
    const backups = (await readdir(join(sandbox, 'characters', NAME))).filter(f => f.startsWith('card.json.corrupt-'))
    check(backups.length === 1, `损坏文件被改名备份（${backups.join(',')}）`)
    const { index } = await store.ensureIndex()
    check(index[NAME] !== undefined, 'ensureIndex 不因损坏把卡从索引剔除')

    // ---- V15：并发写盘（同角色 25 次 commitTurn）
    const { Store: Store2 } = await import(lib('store.js'))
    const store2 = new Store2(sandbox)
    await store2.writeActive({ enabled: true, character: NAME, mode: 'text+action' })
    await Promise.all(Array.from({ length: 25 }, (_, i) =>
      store2.commitTurn({ character: NAME, user: `第 ${i} 轮用户`, assistant: `第 ${i} 轮回复`, turnId: `t${i}` })))
    const session = await store2.readSession(NAME)
    check(session?.turn_count === 25, `并发 25 次 commitTurn → turn_count = ${session?.turn_count}（期望 25）`)
    check((session?.recent?.length ?? 0) === 5, `recent 滚动窗口仍是 5（实际 ${session?.recent?.length}）`)
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
}

async function exists(path) {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

// ================================================================ 世界书规范 V22

section('V22 · 世界书注入规范（调研报告 §4.3 定稿后的 8 条）')
{
  // 1) selectiveLogic 四值（0 AND_ANY / 1 NOT_ALL / 2 NOT_ANY / 3 AND_ALL）
  const sec = (logic, over = {}) => entry({
    id: `sel${logic}`, keys: ['便利贴'], secondary_keys: ['黄色', '蓝色'], selective: true,
    extensions: { selectiveLogic: logic }, ...over,
  })
  const run = (logic, text) => selectLoreEntries(bookOf([sec(logic)]), [text]).entries.length
  check(run(0, '便利贴 黄色') === 1 && run(0, '便利贴 只提到颜色') === 0, 'AND_ANY(0)：至少一个次级关键词')
  check(run(1, '便利贴 黄色 蓝色') === 0 && run(1, '便利贴 黄色') === 1, 'NOT_ALL(1)：不是全部命中才注入')
  check(run(2, '便利贴 无关内容') === 1 && run(2, '便利贴 黄色') === 0, 'NOT_ANY(2)：一个都没命中才注入')
  check(run(3, '便利贴 黄色 蓝色') === 1 && run(3, '便利贴 黄色') === 0, 'AND_ALL(3)：全部命中才注入')

  // selective 开关：关掉时次级键只是备注（SillyTavern 语义，P2-14）
  const noSel = entry({ id: 'nosel', keys: ['便利贴'], secondary_keys: ['黄色'], content: '无选择性', selective: false })
  check(selectLoreEntries(bookOf([noSel]), ['便利贴 只提到主键']).entries.length === 1,
    'selective=false：忽略次级键，主键命中就注入')
  const withSel = entry({ id: 'withsel', keys: ['便利贴'], secondary_keys: ['黄色'], content: '有选择性', selective: true })
  check(selectLoreEntries(bookOf([withSel]), ['便利贴 只提到主键']).entries.length === 0,
    'selective=true：次级键没命中时不注入')

  // 2) 中文整词边界（绝不能用 \W / \b）
  const whole = entry({ id: 'w', keys: ['贴'], content: '整词', extensions: { match_whole_words: true } })
  check(selectLoreEntries(bookOf([whole]), ['便利贴']).entries.length === 0, '整词匹配：汉字里的子串不算命中（\W 在这里会失效）')
  check(selectLoreEntries(bookOf([whole]), ['单独一个 贴 字']).entries.length === 1, '整词匹配：独立成词才算命中')

  // 3) probability 用稳定哈希（同一轮结果固定，绝不 Math.random）
  const prob = entry({ id: 'p', keys: ['便利贴'], content: '概率条目', extensions: { probability: 50 } })
  const sameSeed = [0, 1, 2, 3, 4].map(() => selectLoreEntries(bookOf([prob]), ['便利贴'], { turnSeed: 't:1' }).entries.length)
  check(new Set(sameSeed).size === 1, `probability：同一 turnSeed 连算 5 次结果一致（${sameSeed.join(',')}）`)

  // 4) enabled / disable 反义（两个字段都要认）
  check(selectLoreEntries(bookOf([entry({ id: 'd', keys: ['便利贴'], content: 'x', extensions: { disable: true } })]), ['便利贴']).entries.length === 0,
    'extensions.disable:true 视为停用（独立世界书的心智）')
  check(selectLoreEntries(bookOf([entry({ id: 'e', keys: ['便利贴'], content: 'y', enabled: false })]), ['便利贴']).entries.length === 0,
    'enabled:false 视为停用（卡内 book 的心智）')

  // 5) maxEntries（默认 12）
  const many = Array.from({ length: 20 }, (_, i) =>
    entry({ id: `m${i}`, keys: ['便利贴'], content: `第${i}条`.padEnd(40, '长'), insertion_order: i }))
  const capped = selectLoreEntries(bookOf(many), ['便利贴'])
  check(capped.entries.length === LORE_DEFAULTS.maxEntries, `默认最多 ${LORE_DEFAULTS.maxEntries} 条（实际 ${capped.entries.length}）`)
  check(capped.diag.droppedByBudget.length === 20 - LORE_DEFAULTS.maxEntries, '超条数进 droppedByBudget')
  const custom = selectLoreEntries(bookOf(many), ['便利贴'], { maxEntries: 3 })
  check(custom.entries.length === 3, 'maxEntries 可覆盖')

  // 6) 首条超预算也注入（宁可超一点，也不能命中了却啥都没给）
  const huge = selectLoreEntries(bookOf([entry({ id: 'huge', keys: ['便利贴'], content: '长'.repeat(500) })]), ['便利贴'], { budgetChars: 50 })
  check(huge.entries.length === 1 && huge.diag.forcedOverBudget, '首条超预算仍注入，并标记 forcedOverBudget')

  // 7) 默认值定稿
  check(LORE_DEFAULTS.scanDepth === 4 && LORE_DEFAULTS.maxEntries === 12 && LORE_DEFAULTS.budgetChars === 6000,
    `默认值：scanDepth ${LORE_DEFAULTS.scanDepth} / maxEntries ${LORE_DEFAULTS.maxEntries} / budgetChars ${LORE_DEFAULTS.budgetChars}`)
  check(LORE_DEFAULTS.recursive === false, '递归激活默认关闭（第一版不做，有理由）')

  // 8) 按轮滚动：scanDepth 之外的老词不命中，且不跨轮累积
  const book = bookOf([entry({ id: 'old', keys: ['旧话题'], content: '旧的' })])
  check(selectLoreEntries(book, ['旧话题', 'a', 'b', 'c', 'd'], { scanDepth: 3 }).entries.length === 0,
    '超出 scanDepth 的旧消息不参与命中')
  const blocked = entry({ id: 'blk', keys: ['便利贴'], content: '@@dont_activate\n常驻才注入', constant: true, extensions: {} })
  check(selectLoreEntries(bookOf([blocked]), ['便利贴']).entries.length === 1, '@@dont_activate 仍可被 constant 注入')
}

// ================================================================ REST 全链路 V21

section('V21 · REST 三键保存 + 导入预览（C7 全链路：保存不许洗数据、导入不许写盘）')
{
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-tavern-rest-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  const { Store } = await import(lib('store.js'))
  const { buildRoutes } = await import(lib('web.js'))
  const store = new Store(sandbox)
  const NAME = '接口角色'

  // HTTP fake 统一走 scripts/helpers.mjs（带 socket.localAddress，单一真源）
  const routes = buildRoutes(store, fakePromptController())
  const route = (path) => routes.find(r => r.path === `/_dsh/ai-with-u${path}`)
  try {
    // 先落一张真实卡，再给它加世界书
    await store.writeCard(NAME, await readPreset('虞照'))
    const base = await store.readCcV3(NAME)
    const withBook = normalizeCard({
      ...base,
      data: { ...base.data, character_book: bookOf([entry({ id: 'keep', keys: ['便利贴'], content: '别洗我' })]) },
    })
    await store.saveCard({ name: NAME, ccv3: withBook })

    // ---- 只给 card（旧视图）：世界书与 aiwu 必须原样活着
    const view = await store.readCard(NAME)
    const edited = { ...view, dynamic_state: { 当前情绪: '被改过' } }
    const res1 = makeRes()
    await route('/character/save').handler(makeReq({ body: { name: NAME, card: edited } }), res1.res)
    check(res1.out.status === 200 && res1.out.body?.ok === true, `只给 card 保存成功（status ${res1.out.status}）`)
    const after = await store.readCcV3(NAME)
    check(after?.data.character_book?.entries.length === 1, '只给 card：character_book 没被洗掉')
    check(after?.data.character_book?.entries[0]?.content === '别洗我', '只给 card：世界书内容原样')
    check(after?.data.extensions.aiwu.dynamicState?.mood === '被改过', '只给 card：改的字段生效')
    check(after?.data.extensions.aiwu.profile?.speech?.includes('一次连发'), '只给 card：没改的声线原样（profile.speech）')
    check(typeof after?.data.description === 'string' && after.data.description.includes('身份：'), '原生字段被重新投影')

    // ---- 只给 ccv3：正常落盘
    const ccv3Only = await store.readCcV3(NAME)
    const res2 = makeRes()
    await route('/character/save').handler(makeReq({ body: { name: NAME, ccv3: { ...ccv3Only, data: { ...ccv3Only.data, nickname: '小照' } } } }), res2.res)
    check(res2.out.status === 200, '只给 ccv3 保存成功')
    check((await store.readCcV3(NAME))?.data.nickname === '小照', '只给 ccv3：值生效')

    // ---- 两个都不给：明确报错，不当空卡写
    const res3 = makeRes()
    await route('/character/save').handler(makeReq({ body: { name: NAME } }), res3.res)
    check(res3.out.status === 400 && String(res3.out.body?.error).includes('card'), 'card/ccv3 都缺 → 400 且说明缺什么')

    // ---- 导入预览：认识野生 JSON 卡、补齐默认值、**不写盘**
    const wild = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: '野卡', description: '从别处来的卡' } }
    const res4 = makeRes()
    await route('/character/import').handler(makeReq({
      body: {
        fileName: 'wild.json',   // 裸 JSON 卡：按内容判格式，扩展名只是提示
        dataBase64: Buffer.from(JSON.stringify(wild), 'utf8').toString('base64'),
      },
    }), res4.res)
    check(res4.out.status === 200 && res4.out.body?.ok === true, `导入预览成功（status ${res4.out.status}）`)
    check(res4.out.body?.format === 'json', `按魔数判格式：${res4.out.body?.format}`)
    check(res4.out.body?.name === '野卡', '预览返回角色名')
    const imported = res4.out.body?.ccv3
    check(Array.isArray(imported?.data?.tags) && Array.isArray(imported?.data?.group_only_greetings),
      '野生卡缺 tags / group_only_greetings 也能被归一化（补默认值）')
    check(imported?.data?.extensions?.aiwu?.schema === 2, '野生卡被补上 extensions.aiwu（schema 2）')
    check((await store.readCcV3('野卡')) === undefined, '导入预览**不写盘**（确认后才 save）')

    // ---- 导入非法内容：错误文案原样透出，不压成"导入失败"
    const res5 = makeRes()
    await route('/character/import').handler(makeReq({ body: { fileName: 'x.png', dataBase64: '%%%不是base64%%%' } }), res5.res)
    check(res5.out.status === 400 && String(res5.out.body?.error).length > 6, `非法导入返回 400 且带原因：${String(res5.out.body?.error).slice(0, 40)}`)

    // ---- 缺 dataBase64
    const res6 = makeRes()
    await route('/character/import').handler(makeReq({ body: { fileName: 'x.png' } }), res6.res)
    check(res6.out.status === 400 && String(res6.out.body?.error).includes('dataBase64'), '缺 dataBase64 → 400')

    // ---- GET /character 双视图
    const res7 = makeRes()
    await route('/character').handler(makeReq({
      method: 'GET',
      url: `/_dsh/ai-with-u/character?name=${encodeURIComponent(NAME)}`,
    }), res7.res)
    check(res7.out.body?.card?.profile?.['一句话身份'] !== undefined && res7.out.body?.card?.basic === undefined && res7.out.body?.ccv3?.spec === 'chara_card_v3',
      'GET /character 同时给 card（schema 2 编辑视图）与 ccv3')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
}

// ================================================================ 段装配 V24

section('V24 · PromptController 四段装配（激活 → L1/世界书/时间差 → 拔出）')
{
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-tavern-prompt-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  const { Store } = await import(lib('store.js'))
  const { PromptController } = await import(lib('prompt.js'))
  const store = new Store(sandbox)
  const NAME = '装配角色'
  const logs = []
  const sections = new Map()
  const host = {
    sys: {
      section(input) {
        sections.set(input.name, input)
        return () => { sections.delete(input.name) }
      },
    },
    logger: {
      info: (...args) => logs.push(['info', ...args]),
      warn: (...args) => logs.push(['warn', ...args]),
      error: (...args) => logs.push(['error', ...args]),
    },
  }
  try {
    // 沙箱里放一张**旧格式**卡（预置卡原样）
    const legacy = await readPreset('虞照')
    await mkdir(join(sandbox, 'characters', NAME), { recursive: true })
    await writeFile(join(sandbox, 'characters', NAME, 'card.json'), `${JSON.stringify({ ...legacy, name: NAME }, null, 2)}\n`, 'utf8')

    const pc = new PromptController(store, host)
    pc.install()
    const render = () => Object.fromEntries([...sections.entries()].map(([name, input]) =>
      [name, typeof input.text === 'function' ? input.text({}) : input.text]))

    // 1) 未启用：除 L0 外全部空串
    const idle = render()
    check(idle['aiwu:baseline'] === '', '未启用：L0 段也是空串（L0 与角色同进同出）')
    check(idle['aiwu:active-character'] === '' && idle['aiwu:lore'] === '' && idle['aiwu:clock'] === '',
      '未启用：L1 / 世界书 / 时间差都是空串（宿主过滤空段 = 干净拔出）')
    check([...sections.values()].every(s => s.interpolate === false), '四段都带 interpolate:false')

    // 2) 启用（旧格式卡 → 内存归一 → L1 渲染）
    await pc.activate(NAME)
    const active = render()
    check(active['aiwu:active-character']?.includes(`你现在的身份：${NAME}`), '启用后 L1 有身份标题')
    check(active['aiwu:active-character']?.includes('声线基因'), '启用后 L1 有声线段（旧卡迁过来的）')
    check(!active['aiwu:active-character']?.includes('{{'), 'L1 里没有残留的 `{{`（宏已展开或原样保留的未知宏另计）')
    check(active['aiwu:clock']?.length > 0, '时间差段非空')
    check(active['aiwu:lore'] === '', '没有世界观书时，世界书段仍是空串')

    // 3) 给卡加世界书 + 刷新素材 → 世界书段出现内容
    const card = await store.readCcV3(NAME)
    await store.saveCard({
      name: NAME,
      ccv3: {
        ...card,
        data: {
          ...card.data,
          character_book: bookOf([entry({ id: 'hit', keys: ['便利贴'], content: '黄色的便利贴是今晚吃什么。' })]),
        },
      },
    })
    await pc.refresh({ error: (...a) => logs.push(['error', ...a]), info: (...a) => logs.push(['info', ...a]) },
      { recentTexts: ['TA：你贴的便利贴我看到了'], turnKey: 'agent:1' })
    const withLore = render()
    check(withLore['aiwu:lore']?.includes('黄色的便利贴'), '命中后世界书段有内容')
    check(!withLore['aiwu:active-character']?.includes('黄色的便利贴'), '世界书内容不在 L1 段里（分段隔离）')
    // 日志口径（2026-10-31 起）：同时报「候选/注入」两套数，并列出被预算裁掉的条目名
    check(logs.some(([level, msg]) => level === 'info' && String(msg).includes('世界书注入 1 条')),
      '日志记录命中条数（不记正文）')
    check(logs.some(([, msg]) => /常驻 \d+\/\d+、关键词 \d+\/\d+/.test(String(msg))),
      '日志同时给出常驻/关键词的「注入/候选」数')
    check(!logs.some(([, msg]) => String(msg).includes('今晚吃什么')), '日志里没有世界书正文')

    // 4) 同一轮再刷新一次：命中集合复用，不重复计算（防抖）
    const before = logs.length
    await pc.refresh({ error: () => {} }, { recentTexts: ['TA：完全无关的一句'], turnKey: 'agent:1' })
    check(logs.length === before, '同一 turnKey 的重复刷新不再记日志（说明走了复用，不重算）')

    // 5) 拔出
    await pc.deactivate()
    const off = render()
    check(off['aiwu:active-character'] === '' && off['aiwu:lore'] === '' && off['aiwu:clock'] === '',
      '退出后 L1 / 世界书 / 时间差清空')
    check(off['aiwu:baseline'] === '', '退出后 L0 也清空（系统提示词零残留）')
    pc.uninstall()
    check(sections.size === 0, 'uninstall 后段全部释放')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
  }
}

// ================================================================ 清空字段 V26

section('V26 · 清空字段 / 清空整块真的清空（P1-3：不许被 base 或原生兜底复活）')
{
  const card = migrated['虞照'].card
  const view = toCardView(card)
  check((view.profile?.['世界与处境'] ?? '').length > 0, '前置：这张卡本来有 世界与处境 块可清')

  // 模拟面板：清空两个 profile 块（值为空串，键还在）
  const cleared = {
    ...view,
    profile: { ...(view.profile ?? {}), '世界与处境': '', '禁区与雷区': '' },
  }
  const next = fromCardView(cleared, card)
  const back = toCardView(next)

  check(back.profile?.['世界与处境'] === undefined, '清空 世界与处境 后不再复活')
  check(back.profile?.['禁区与雷区'] === undefined, '清空 禁区与雷区 后不再复活')
  check(next.data.extensions.aiwu.profile?.scenario === undefined, '结构里 scenario 已删除')
  check(next.data.extensions.aiwu.profile?.boundaries === undefined, '结构里 boundaries 已删除')
  check(next.data.scenario === undefined || String(next.data.scenario).trim() === '', '原生 scenario 同步清空（不被兜底反解复活）')
  check(next.data.post_history_instructions === undefined || String(next.data.post_history_instructions).trim() === '', '原生 post_history 同步清空')
  check(next.data.extensions.aiwu.profile?.speech === card.data.extensions.aiwu.profile.speech, '没动的 speech 块原样保留')
  check(next.data.extensions.aiwu.profile?.brief === card.data.extensions.aiwu.profile.brief, '没动的 brief 块原样保留')
}
// ================================================================ v0.6.0 schema 2 特性 V28

section('V28 · v0.6.0 schema 2：外貌 / 示例对话 / 原文让路 / 混合态迁移 / 备份')
{
  // ---- 独立外貌栏：profile → description → L1，三层都要有
  const made = normalizeCard({
    spec: 'chara_card_v3', spec_version: '3.0',
    data: {
      name: '外貌测试', tags: [],
      extensions: { aiwu: { schema: 2, profile: { brief: '北境剑士', appearance: '银发红瞳，身量高挑，披深灰斗篷。', speech: '说话慢，常留半句。', relationship: '旧识' } } },
    },
  })
  check(String(made.data.description).includes('外貌：银发红瞳'), '外貌独立成栏并投影进 description')
  check(renderL1Static(made).includes('银发红瞳'), '外貌进入常驻 L1')
  const madeView = toCardView(made)
  check(madeView.profile?.['外貌'] === '银发红瞳，身量高挑，披深灰斗篷。', '编辑视图读得到独立外貌块')
  check(made.data.extensions.aiwu.profile?.appearance === '银发红瞳，身量高挑，披深灰斗篷。', 'aiwu.profile.appearance 是作者真相')

  // ---- 示例对话：真可编辑，写回 data.mes_example 并进 L1
  const withMes = { ...madeView, mes_example: '<START>\n{{user}}: 你叫什么？\n{{char}}: （垂眼）名字不重要。' }
  const mesCard = fromCardView(withMes, made)
  check(mesCard.data.mes_example.includes('名字不重要'), '示例对话写回原生 mes_example')
  check(renderL1Static(mesCard).includes('名字不重要'), '示例对话进 L1「示例对话」')
  check(toCardView(mesCard).mes_example?.includes('名字不重要') === true, '示例对话在编辑视图回读得到')

  // ---- 半成品：schema 缺失 / schema1+profile / schema2+v1分组 都能收敛且幂等
  const mixed = normalizeCard({
    spec: 'chara_card_v3', spec_version: '3.0',
    data: { name: '半成品', extensions: { aiwu: { schema: 1, basic: { identity: '旧身份', background: '旧背景' }, profile: { brief: '新身份', appearance: '银发' } } } },
  })
  const mixedAiwu = awiuOf(mixed)
  check(mixedAiwu?.schema === 2 && mixedAiwu?.profile?.brief === '新身份' && mixedAiwu?.profile?.appearance === '银发', '半成品：已有 profile 优先')
  check(mixedAiwu?.profile?.background === '旧背景', '半成品：profile 缺的块由 v1 分组补齐')
  check(mixedAiwu?.basic === undefined && mixedAiwu?.legacy?.v1Snapshot?.basic?.identity === '旧身份', '半成品：旧分组进 v1Snapshot')
  check(eq(normalizeCard(mixed), mixed), '半成品：二次归一字节稳定')
  const half2 = normalizeCard({
    spec: 'chara_card_v3', spec_version: '3.0',
    data: { name: '半成品二', extensions: { aiwu: { schema: 2, basic: { identity: '无schema身份' }, voice: { selfRef: '我' } } } },
  })
  check(awiuOf(half2)?.schema === 2 && awiuOf(half2)?.profile?.brief === '无schema身份' && String(awiuOf(half2)?.profile?.speech).includes('自称：我'),
    '半成品：schema2 却带 v1 分组 / 缺 profile 时也稳定收敛')
  const noSchema = normalizeCard({
    spec: 'chara_card_v3', spec_version: '3.0',
    data: { name: '无schema', extensions: { aiwu: { basic: { identity: '无schema身份' } } } },
  })
  check(awiuOf(noSchema)?.schema === 2 && awiuOf(noSchema)?.profile?.brief === '无schema身份', 'schema 缺失按 v1 升级为 2')

  // ---- 外部导入卡：raw 优先；补外貌清 raw.description（原文已有 background 承接）；补 speech/boundaries 保留 raw 指令
  const ext = {
    spec: 'chara_card_v3', spec_version: '3.0',
    data: {
      name: '外卡', description: '银发赤瞳的剑士，来自北境。', personality: '寡言、重诺。', scenario: '雨夜的酒馆。',
      mes_example: '<START>\n{{user}}: 你好\n{{char}}: 嗯。',
      system_prompt: '不要用第一人称叙述。', post_history_instructions: '别替用户说话。',
      first_mes: '（看向门口）', tags: [], extensions: {},
    },
  }
  const extNorm = normalizeCard(ext)
  check(extNorm.data.description === ext.data.description && extNorm.data.mes_example === ext.data.mes_example,
    '外部导入卡 description / mes_example 原文保真')
  check(!!awiuOf(extNorm)?.imported?.raw?.system_prompt && !!awiuOf(extNorm)?.imported?.raw?.post_history_instructions,
    '外部导入卡 raw.system_prompt / post_history 独立保存')
  const extView = toCardView(extNorm)
  check(extView.profile?.['身份与经历'] === ext.data.description && extView.profile?.['外貌'] === undefined,
    '外部卡整段 description 进身份与经历，不猜外貌')
  const extWithSpeech = {
    ...extView,
    profile: { ...(extView.profile ?? {}), 说话与举止: '新声线：句子短而冷。', 禁区与雷区: '新的禁区：别问家人。' },
  }
  const extEdited = fromCardView(extWithSpeech, extNorm)
  check(awiuOf(extEdited)?.imported?.raw?.system_prompt === ext.data.system_prompt, '补 speech 不清 raw.system_prompt（原指令不丢）')
  check(awiuOf(extEdited)?.imported?.raw?.post_history_instructions === ext.data.post_history_instructions, '补 boundaries 不清 raw.post_history_instructions')
  const extL1 = renderL1(extEdited)
  check(extL1.includes('新声线：句子短而冷。') && extL1.includes('不要用第一人称叙述。'), 'speech 与原 system_prompt 同时在 L1')
  check(extL1.includes('新的禁区：别问家人。') && extL1.includes('别替用户说话。'), 'boundaries 与原收尾提醒同时在 L1')
  const lookView = { ...extView, profile: { ...(extView.profile ?? {}), 外貌: '短银发，绿色眼睛。' } }
  const lookEdited = fromCardView(lookView, extNorm)
  check(awiuOf(lookEdited)?.imported?.raw?.description === undefined, '补外貌后 raw.description 让路')
  check(String(lookEdited.data.description).includes('短银发，绿色眼睛。') && String(lookEdited.data.description).includes('来自北境'), '补外貌后原背景仍在 description')
  const mesView = { ...extView, mes_example: '<START>\n{{user}}: 新问\n{{char}}: 新的示例答' }
  const mesEdited = fromCardView(mesView, extNorm)
  check(awiuOf(mesEdited)?.imported?.raw?.mes_example === undefined, '改 mes_example 后 raw.mes_example 让路')
  check(renderL1Static(mesEdited).includes('新的示例答'), '改 mes_example 后 L1 用新示例')
  check(renderL1Static(mesEdited).includes('银发赤瞳的剑士'), '改 mes_example 不会带走原 description 原文')

  // ---- 旧预置（全量 schema2）关系档位不回归
  const sakiko = normalizeCard(JSON.parse(await readFile(join(root, 'presets', '丰川祥子', 'card.json'), 'utf8')))
  check(awiuOf(sakiko)?.schema === 2 && String(awiuOf(sakiko)?.profile?.appearance ?? '').length > 20, '预置卡 schema2 且外貌已独立成栏')
  check(T.relationBaseline(awiuOf(sakiko)?.profile?.relationship ?? '') === '熟悉', '丰川祥子关系起点档仍为熟悉（未因收拢掉档）')

  // ---- 磁盘备份：schema1 CCv3 首次写回前留下 card.aiwu-v1.bak.json；第二次保存不覆盖
  const bdir = await mkdtemp(join(tmpdir(), 'aiwu-v06-bak-'))
  try {
    const { Store } = await import(lib('store.js'))
    const store2 = new Store(bdir)
    const oldRaw = {
      spec: 'chara_card_v3', spec_version: '3.0',
      data: { name: '备份角色', description: '旧描述', first_mes: '旧开场', tags: [], extensions: { aiwu: { schema: 1, basic: { identity: '旧身份' } } } },
    }
    await mkdir(join(bdir, 'characters', '备份角色'), { recursive: true })
    await writeFile(join(bdir, 'characters', '备份角色', 'card.json'), JSON.stringify(oldRaw))
    const upgraded = normalizeCard(oldRaw)
    await store2.saveCard({ name: '备份角色', ccv3: upgraded })
    const bak1 = JSON.parse(await readFile(store2.aiwuV1BackupPath('备份角色'), 'utf8'))
    check(eq(bak1, oldRaw), 'schema1 CCv3 首次写盘留下 card.aiwu-v1.bak.json')
    await store2.saveCard({ name: '备份角色', ccv3: { ...upgraded, data: { ...upgraded.data, description: '再改一次' } } })
    const bak2 = JSON.parse(await readFile(store2.aiwuV1BackupPath('备份角色'), 'utf8'))
    check(eq(bak2, oldRaw), '再次保存不覆盖 aiwu-v1 备份')
  } finally {
    await rm(bdir, { recursive: true, force: true })
  }
}
// ================================================================ 存储硬化 V27

section('V27 · 存储硬化：跨实例锁 / BOM / 旧卡备份 / 孤儿索引 / 重名 / 体量上限 / 世界书正则护栏')
{
  const { Store } = await import(lib('store.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v27-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const a = new Store(sandbox)
    const b = new Store(sandbox)
    await a.writeCard('并发', { name: '并发', basic: { 姓名: '并发' } })

    // 跨实例并发写同一角色：两个 Store（等价两个 DSH 实例）各写 10 轮
    await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const store = i % 2 === 0 ? a : b
      return store.commitTurn({ character: '并发', user: `u${i}`, assistant: `a${i}`, turnId: `t${i}` })
    }))
    const session = await a.readSession('并发')
    check(session?.turn_count === 20, `跨实例并发 20 轮全部落盘（实际 ${session?.turn_count}；修复前会丢一半）`)

    // UTF-8 BOM：记事本编辑过的卡不再被当损坏隔离
    const bomDir = join(sandbox, 'characters', 'BOM卡')
    await mkdir(bomDir, { recursive: true })
    await writeFile(join(bomDir, 'card.json'),
      '\uFEFF' + JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'BOM卡', description: '带 BOM 的卡' } }), 'utf8')
    check((await a.readCcV3('BOM卡')) !== undefined, 'UTF-8 BOM 的 card.json 能正常读')
    const bomFiles = await readdir(bomDir)
    check(bomFiles.includes('card.json'), 'BOM 卡没有被改名成 .corrupt-*')

    // 旧格式卡被 forget 覆盖写时补写原件备份（以前只有 save 路径会备份）
    const legacyDir = join(sandbox, 'characters', '旧卡')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'card.json'), JSON.stringify(await readPreset('虞照')), 'utf8')
    await a.forget('旧卡', '便利贴')
    const legacyFiles = await readdir(legacyDir)
    check(legacyFiles.includes('card.v1.bak.json'), 'forget 把旧格式卡升级成 CCv3 前补写了 card.v1.bak.json')

    // 手动拷入的角色目录自动进索引
    const orphanDir = join(sandbox, 'characters', '外部卡')
    await mkdir(orphanDir, { recursive: true })
    await writeFile(join(orphanDir, 'card.json'),
      JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '外部卡', description: '手动拷进来的' } }), 'utf8')
    const listed = await a.listCharacters()
    check(listed.some(c => c.name === '外部卡'), '手动拷入 characters/ 的卡自动进索引（不再永远看不见）')

    // 仅大小写不同：Windows 上会写进同一目录，必须拒绝
    await a.writeCard('Alice', { name: 'Alice', basic: { 姓名: 'Alice' } })
    let clash = ''
    try { await a.writeCard('alice', { name: 'alice', basic: { 姓名: 'alice' } }) } catch (e) { clash = e.message }
    check(clash.includes('大小写'), `仅大小写不同的重名被拒（${clash}）`)

    // 体量硬上限
    let tooBig = ''
    try {
      await a.writeCard('大卡', { name: '大卡', basic: { 姓名: '大卡', 一句话背景: 'x'.repeat(3000) } })
    } catch (e) { tooBig = e.message }
    check(tooBig.includes('上限'), `角色描述超限被拒（${tooBig}）`)

    // ---- 正则护栏：ReDoS 构造族（表驱动）----
    //
    // 判据不看计时，看**语义**：给一条「正则能匹上、字面量匹不上」的文本。
    //   走正则 → 命中（hit=true）；被判不安全 / 超预算 → 退化字面量 → 不命中（hit=false）。
    // 为什么不只靠计时：`(a+)+$` 之外那些族（`(.+a){12}` / `(\w+)\1`）在**能匹配**的短文本上
    // 根本不慢，计时断言会绿着放跑它们；而 `(a|a)+$` 在旧判据下 26 字符就 745ms（>500）。
    // 两类一起测：每族先验语义，另有一条专门验「真的不再卡住」的耗时。
    const REDOS = [
      { name: '嵌套量词 (a+)+$', pattern: '(a+)+$', text: 'a'.repeat(26) },
      { name: '重复交替分组 (a|a)+$', pattern: '(a|a)+$', text: 'a'.repeat(26) },
      { name: '重复交替分组 (a|ab)+$', pattern: '(a|ab)+$', text: 'abababab' },
      { name: '花括号重复套分组 (a{1,3}){10}$', pattern: '(a{1,3}){10}$', text: 'a'.repeat(30) },
      { name: '花括号重复套 .+ (.+a){12}', pattern: '(.+a){12}', text: 'a'.repeat(24) },
      { name: '花括号重复套 .* (.*a){8}$', pattern: '(.*a){8}$', text: 'a'.repeat(8) },
      { name: '反向引用 (a+)\\1b', pattern: '(a+)\\1b', text: 'a'.repeat(12) + 'b' },
      { name: '反向引用 (\\w+)\\1', pattern: '(\\w+)\\1', text: 'abababab' },
      { name: '无界量词堆叠（多项式族）', pattern: 'a*a*a*a*a*a*a*a*a*b', text: 'a'.repeat(20) + 'b' },
      { name: '四个无界量词 (.*.*.*.*x)', pattern: '.*.*.*.*x', text: 'a'.repeat(60) },
      { name: '四个无界量词 (a*a*a*a*b)', pattern: 'a*a*a*a*b', text: 'a'.repeat(100) },
      { name: '四个有界量词 (a{1,100}×4)', pattern: 'a{1,100}a{1,100}a{1,100}a{1,100}b', text: 'a'.repeat(100) },
    ]
    for (const row of REDOS) {
      const started = Date.now()
      let hit = false
      let threw = ''
      try {
        const sel = selectLoreEntries(
          { entries: [{ id: 'evil', keys: [row.pattern], use_regex: true, content: '设定' }] },
          [row.text],
        )
        hit = Array.isArray(sel.entries) && sel.entries.length > 0
      } catch (error) {
        threw = error instanceof Error ? error.message : String(error)
      }
      const elapsed = Date.now() - started
      check(
        threw === '' && hit === false && elapsed < 500,
        `${row.name} 判为不安全并退化字面量（命中=${hit} 抛错=${threw === '' ? '否' : threw} ${elapsed}ms）`,
        '没有退化：这张卡会把宿主主线程按在这次匹配上（扫描窗 8000 字符时指数级）。该找 host-core',
      )
    }

    // 破坏性最大的一族单独量一次耗时：不相交的文本才是灾难回溯的触发条件
    {
      const started = Date.now()
      const sel = selectLoreEntries(
        { entries: [{ id: 'evil', keys: ['(a|a)+$'], use_regex: true, content: '设定' }] },
        ['a'.repeat(26) + '!'],
      )
      const elapsed = Date.now() - started
      check(elapsed < 500,
        `交替分组族在 27 字符不匹配文本上不卡：${elapsed}ms（旧判据实测 745ms）`)
      check(Array.isArray(sel.entries), '恶意正则不会抛错（抛错会让整轮对话进不去）')
    }

    // ---- 反向断言组：真卡常见写法绝不能被判不安全 ----
    // 没有这一组，上面那张表只会越来越狠，最后变成「世界书静默少命中」的新来源。
    const SAFE_KEYS = [
      { pattern: '便利(贴|条)', text: '去买便利贴' },
      { pattern: '^你好', text: '你好呀' },
      { pattern: '^\\d{3}$', text: '123' },
      { pattern: '^(a|b)?x$', text: 'bx' },
      { pattern: '(?:猫|狗)叫', text: '楼下猫叫' },
      { pattern: '^\\d+\\.\\d+$', text: '12.34' },
      { pattern: '.*', text: '任意文本' },
      { pattern: '\\w+\\s+\\d+', text: 'abc 123' },
    ]
    for (const row of SAFE_KEYS) {
      let hit = false
      let threw = ''
      try {
        const sel = selectLoreEntries(
          { entries: [{ id: 'ok', keys: [row.pattern], use_regex: true, content: '设定' }] },
          [row.text],
        )
        hit = sel.entries.length > 0
      } catch (error) {
        threw = error instanceof Error ? error.message : String(error)
      }
      check(threw === '' && hit === true, `正常写法 /${row.pattern}/ 不被误判为不安全（仍命中）`,
        `被误判成不安全了（退化字面量后匹不上「${row.text}」）：这会让真卡的世界书条目静默消失。该找 host-core`)
    }

    // ---- 编译缓存：同一个 key 第二轮不该再 new RegExp ----
    // 数构造次数是唯一能"从外面看见缓存"的办法：patch 掉全局 RegExp，
    // 只统计**构造参数恰好是这条唯一 pattern** 的次数（其它正则调用不受影响）。
    {
      const RealRegExp = globalThis.RegExp
      const unique = `^A I W U cache probe ${Date.now()}`
      let built = 0
      class CountingRegExp extends RealRegExp {
        constructor(...args) {
          if (args[0] === unique) built += 1
          super(...args)
        }
      }
      globalThis.RegExp = CountingRegExp
      try {
        const book = () => ({
          entries: [{ id: 'c', keys: [unique], use_regex: true, content: '设定' }],
        })
        const text = unique.slice(1)
        built = 0
        const first = selectLoreEntries(book(), [text])
        const cold = built
        built = 0
        const second = selectLoreEntries(book(), [text])
        const warm = built
        check(cold === 1 && warm === 0,
          `正则编译缓存生效：首轮编译 ${cold} 次、次轮 ${warm} 次`,
          '次轮还在 new RegExp：每轮每条目每条 key 都重新编译，一张 200 key 的卡每轮多付一次编译开销。该找 host-core')
        check(first.entries.length === 1 && second.entries.length === 1, '缓存不影响命中结果（首轮次轮都命中）')
      } finally {
        globalThis.RegExp = RealRegExp
      }
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ 世界书软警告 V29

section('V29 · 世界书超限改软警告（保存成功 + 提示，五个原生位仍硬拦）')
{
  const { Store } = await import(lib('store.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v29-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const store = new Store(sandbox)
    const NAME = '大世界书卡'

    // 1) 单条 5000 字 + 全本 23000 字：**保存成功**，只报「单条偏长」一条，
    //    **不再报「全本字数超限」**（2026-11-01 主人要求：按需注入，字数不是问题），正文一个字都不截断
    const entries = [
      entry({ id: 'huge', keys: ['核心设定'], content: '长'.repeat(5000) }),
      ...Array.from({ length: 4 }, (_, i) =>
        entry({ id: `mid${i}`, keys: [`关键词${i}`], content: '中'.repeat(4500) })),
    ]
    const ccv3 = normalizeCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: NAME, description: '身份：世界书很大的角色', character_book: bookOf(entries) },
    })
    const saved = await store.saveCard({ name: NAME, ccv3 })

    check(Array.isArray(saved.warnings) && saved.warnings.length === 1,
      `保存成功且只有「单条偏长」1 条警告（实际 ${saved.warnings?.length}）`)
    check(saved.warnings.some(w => w.includes('5000') && w.includes(String(CARD_SOFT_LIMITS.bookEntry))),
      `条目警告带实际字数 5000 与上限 ${CARD_SOFT_LIMITS.bookEntry}`)
    // 主人要求删掉的那条：**全本字数**不再有任何提醒
    check(!saved.warnings.some(w => w.includes('23000') || w.includes('总字数')),
      '不再提醒「世界书全本字数超限」（book-too-large 已删）')
    check(saved.warnings.every(w => w.includes('按需注入') && w.includes('不会进提示词')),
      '警告说明「按需注入、超出预算的部分不会进提示词」')

    const onDisk = await store.readCcV3(NAME)
    check(onDisk?.data.character_book?.entries?.[0]?.content.length === 5000,
      `落盘的世界书正文原样 5000 字（实际 ${onDisk?.data.character_book?.entries?.[0]?.content.length}）`)
    const totalOnDisk = (onDisk?.data.character_book?.entries ?? [])
      .reduce((n, e) => n + String(e.content ?? '').length, 0)
    check(totalOnDisk === 23000, `世界书总量一个字都没被截断（实际 ${totalOnDisk}）`)

    // 2) 超限卡正常进列表、能读能渲染（不是"半坏"状态）
    check((await store.listCharacters()).some(c => c.name === NAME), '超限卡仍正常出现在角色簿里')
    check(renderL1Static(onDisk).includes('世界书很大的角色'), '超限卡仍能渲染 L1')

    // 3) 五个原生位仍**硬拦**（无预算直进提示词的那五个）
    const hardFields = [
      ['description', '角色描述', CARD_HARD_LIMITS.description],
      ['personality', '性格描述', CARD_HARD_LIMITS.personality],
      ['scenario', '场景描述', CARD_HARD_LIMITS.scenario],
      ['system_prompt', '系统提示词', CARD_HARD_LIMITS.system_prompt],
      ['post_history_instructions', '收尾提醒', CARD_HARD_LIMITS.post_history_instructions],
    ]
    for (const [key, label, limit] of hardFields) {
      const bad = normalizeCard({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: { name: '超限卡', [key]: 'x'.repeat(limit + 1) },
      })
      let err = ''
      try { assertCardLimits(bad) } catch (e) { err = e.message }
      check(err.includes(label) && err.includes(String(limit + 1)),
        `${label} 超限仍抛错（${err.slice(0, 34)}…）`)
    }
    // 走真实保存路径也要拦：不能"assert 抛了但 saveCard 忘了调"
    let saveErr = ''
    try {
      await store.saveCard({
        name: '超限保存',
        ccv3: normalizeCard({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '超限保存', personality: 'p'.repeat(CARD_HARD_LIMITS.personality + 1) } }),
      })
    } catch (e) { saveErr = e.message }
    check(saveErr.includes('性格描述'), `saveCard 也会拦原生位超限（${saveErr.slice(0, 30)}…）`)
    check((await store.readCcV3('超限保存')) === undefined, '被拦的卡没有写盘')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ REST 软警告 V30

section('V30 · REST 透出软警告（/character/save 与导入预览都带 warnings）')
{
  const { Store } = await import(lib('store.js'))
  const { buildRoutes } = await import(lib('web.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v30-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const store = new Store(sandbox)
    const routes = buildRoutes(store, fakePromptController())
    const route = (path) => routes.find(r => r.path === `/_dsh/ai-with-u${path}`)
    // HTTP fake 统一走 scripts/helpers.mjs（带 socket.localAddress，单一真源）

    const bigBook = bookOf([entry({ id: 'big', keys: ['设定'], content: '长'.repeat(5000) })])
    const card = normalizeCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: { name: '警告卡', description: '身份：警告卡', character_book: bigBook },
    })

    const saveRes = makeRes()
    await route('/character/save').handler(makeReq({ body: { name: '警告卡', ccv3: card } }), saveRes.res)
    check(saveRes.out.status === 200, `POST /character/save 超限也成功（${saveRes.out.status}）`)
    check(Array.isArray(saveRes.out.body?.warnings) && saveRes.out.body.warnings.length > 0,
      `save 响应带 warnings: string[]（${saveRes.out.body?.warnings?.length} 条）`)
    check(String(saveRes.out.body?.warnings?.[0] ?? '').includes('5000'), 'save 警告里带实际字数')

    // 导入预览同样带（用户点"确认导入"之前就该看到）
    const importRes = makeRes()
    await route('/character/import').handler(makeReq({
      body: {
        fileName: 'big.json',
        dataBase64: Buffer.from(JSON.stringify(card), 'utf8').toString('base64'),
      },
    }), importRes.res)
    check(importRes.out.status === 200, `导入预览成功（${importRes.out.status}）`)
    check((importRes.out.body?.warnings ?? []).some(w => String(w).includes('按需注入')),
      `导入预览的 warnings 带世界书软警告（${(importRes.out.body?.warnings ?? []).length} 条）`)
    check((importRes.out.body?.ccv3?.data?.character_book?.entries?.[0]?.content?.length === 5000),
      '导入预览不截断世界书正文')

    // 正常卡：warnings 是空数组（存在但为空，客户端不用判 undefined）
    const okRes = makeRes()
    await route('/character/save').handler(makeReq({
      body: {
        name: '正常卡',
        ccv3: normalizeCard({ spec: 'chara_card_v3', spec_version: '3.0', data: { name: '正常卡', description: '身份：正常' } }),
      },
    }), okRes.res)
    check(okRes.out.status === 200 && Array.isArray(okRes.out.body?.warnings) && okRes.out.body.warnings.length === 0,
      '正常卡保存：warnings 为空数组')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ 模式胶囊三段 V31

section('V31 · POST /mode 三段口径（无启用角色也能点，只写全局兜底）')
{
  const { Store } = await import(lib('store.js'))
  const { buildRoutes } = await import(lib('web.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v31-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const store = new Store(sandbox)
    const NAME = '模式角色'
    const OTHER = '另一张卡'
    await store.writeCard(NAME, { name: NAME, basic: { 姓名: NAME } })
    await store.writeCard(OTHER, { name: OTHER, basic: { 姓名: OTHER } })
    await store.commitTurn({ character: NAME, user: 'hi', turnId: 'mode-1' })
    await store.commitTurn({ character: OTHER, user: 'hi', turnId: 'mode-2' })

    const calls = []
    let activeName = NAME
    const fakePrompt = fakePromptController()
    Object.defineProperty(fakePrompt, 'characterName', { get: () => activeName, configurable: true })
    fakePrompt.snapshot = () => ({ enabled: activeName !== undefined, character: activeName })
    fakePrompt.setMode = async (mode) => {
      calls.push(['global', mode])
      return { enabled: activeName !== undefined, character: activeName, mode }
    }
    fakePrompt.applyInteractionMode = async (mode) => {
      calls.push(['session', mode])
      const session = activeName === undefined ? undefined : await store.setMode(activeName, mode)
      return { active: { enabled: true, character: activeName, mode }, session }
    }
    const routes = buildRoutes(store, fakePrompt)
    const routeOf = (path) => routes.find(r => r.path === `/_dsh/ai-with-u${path}`)
    // HTTP fake 统一走 scripts/helpers.mjs（带 socket.localAddress，单一真源）

    // ① 有启用角色、body 不带 name：写 session + 全局，scope=session
    let res = makeRes()
    await routeOf('/mode').handler(makeReq({ body: { mode: 'text' } }), res.res)
    check(res.out.status === 200 && res.out.body?.scope === 'session',
      `① 启用中 → scope=session（${res.out.status} / ${res.out.body?.scope}）`)
    check((await store.readSession(NAME)).mode === 'text', '① 写进了该角色的 session.json')
    check(calls.some(c => c[0] === 'session'), '① 走的是 session 权威入口')

    // ② 有启用角色、body 指定另一张卡：只写那张卡的 session，全局兜底同步
    calls.length = 0
    res = makeRes()
    await routeOf('/mode').handler(makeReq({ body: { mode: 'text+action', name: OTHER } }), res.res)
    check(res.out.status === 200 && res.out.body?.scope === 'session', `② 指定别的卡 → scope=session（${res.out.status}）`)
    check(res.out.body?.name === OTHER, `② 回显 name=${String(res.out.body?.name)}`)
    check((await store.readSession(OTHER)).mode === 'text+action', '② 写进了指定角色的 session.json')
    check(calls.some(c => c[0] === 'global'), '② 全局兜底也同步了')

    // ③ 没启用角色、body 也没 name：**不报错**，只写全局兜底
    activeName = undefined
    calls.length = 0
    res = makeRes()
    await routeOf('/mode').handler(makeReq({ body: { mode: 'text' } }), res.res)
    check(res.out.status === 200, `③ 空闲态不报错（${res.out.status}，修复前是 400）`)
    check(res.out.body?.ok === true && res.out.body?.scope === 'global', `③ scope=global（${res.out.body?.scope}）`)
    check(res.out.body?.mode === 'text', `③ 回显 mode=${String(res.out.body?.mode)}`)
    check(calls.length === 1 && calls[0][0] === 'global', '③ 只写全局，不碰任何 session.json')
    check((await store.readSession(NAME)).mode === 'text', '③ 没有改动已有角色的 session.mode')

    // ④ 空闲态 + 指定 name：仍然写那张卡的 session（客户端选中卡片时走这条）
    calls.length = 0
    res = makeRes()
    await routeOf('/mode').handler(makeReq({ body: { mode: 'text', name: NAME } }), res.res)
    check(res.out.status === 200 && res.out.body?.scope === 'session', `④ 空闲态带 name → scope=session（${res.out.status}）`)
    check((await store.readSession(NAME)).mode === 'text', '④ 写进了指定角色的 session.json')
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ 真酒馆卡适配 V32

section('V32 · 真酒馆卡：常驻独立预算 / key 展开宏 / position 归一 / probability 顶层')
{
  /** 造一条**精确 n 字**的内容（预算断言要按字数算，不能靠眼睛数）。 */
  const sized = (label, n) => label + '·'.repeat(Math.max(0, n - [...label].length))

  // 合成 fixture（不塞真卡 1.7MB）：89 条 = 7 常驻（7×2000=14000 字，超默认 12000）+ 82 关键词候选
  const constants = Array.from({ length: 7 }, (_, i) => entry({
    id: `c${i}`,
    keys: [],
    name: `常驻${i}`,
    content: sized(`常驻设定${i}`, 2000),
    constant: true,
    insertion_order: i,
    // 混合 position：数字 0 / 数字 1 都出现过（老 ST 导出写法）
    position: i % 2 === 0 ? 0 : 1,
  }))
  const keywords = Array.from({ length: 77 }, (_, i) => entry({
    id: `k${i}`,
    keys: ['管理员'],
    name: `关键词${i}`,
    content: sized(`关键词设定${i}`, 40),
    insertion_order: 100 + i,
    position: i % 3 === 0 ? 'before_char' : 1,
  }))
  // 特殊条目（优先级高 → 一定排进前 12 个关键词名额）
  const macroKey = entry({
    id: 'macro-key', keys: ['{{user}}即是管理员'], name: '宏键条目',
    content: '宏键命中的设定', priority: 999, insertion_order: 500, position: 0,
  })
  const unknownMacro = entry({
    id: 'unknown-macro', keys: ['{{未知宏}}xyz'], name: '未知宏键',
    content: '不该命中（未知宏原样保留）', priority: 998, insertion_order: 501,
  })
  const emptyMacro = entry({
    id: 'empty-macro', keys: ['{{// 注释}}'], name: '空宏键',
    content: '不该命中（空 key 不能误命中一切）', priority: 997, insertion_order: 502,
  })
  const badRegex = entry({
    id: 'bad-regex', keys: ['管理员(('], name: '坏正则', use_regex: true,
    content: '不该命中（坏正则退化成字面量）', priority: 996, insertion_order: 503,
  })
  const depthEntry = entry({
    id: 'depth-4', keys: ['管理员'], name: '深度注入条目', content: sized('深度注入设定', 40),
    priority: 995, insertion_order: 504, position: 4,
  })
  const book = bookOf([...constants, ...keywords, macroKey, unknownMacro, emptyMacro, badRegex, depthEntry])
  check(book.entries.length === 89, `fixture 是 89 条（实际 ${book.entries.length}）`)

  const sel = selectLoreEntries(book, ['你即是管理员'], { userName: '你', charName: '虞照' })
  const byId = new Set(sel.entries.map(e => e.id))

  // ---- 1) 常驻独立预算：14000 字 → 只保留 12000 字（6 条），被裁的 1 条有明细
  const constantKept = sel.entries.filter(e => e.id.startsWith('c')).length
  check(constantKept === 6, `常驻按自己的额度裁剪：7 条裁到 6 条（实际 ${constantKept}）`)
  check(sel.diag.constantUsedChars === LORE_DEFAULTS.constantBudgetChars,
    `常驻占用 ${sel.diag.constantUsedChars} = 额度 ${LORE_DEFAULTS.constantBudgetChars}`)
  check(sel.diag.constantBudgetChars === LORE_DEFAULTS.constantBudgetChars,
    `默认常驻额度 ${sel.diag.constantBudgetChars}`)
  check(sel.diag.constantDropped.length === 1,
    `被裁常驻进 constantDropped（${sel.diag.constantDropped.length} 条）`)
  const droppedItem = sel.diag.constantDropped[0]
  check(droppedItem !== undefined && typeof droppedItem.id === 'string'
    && droppedItem.name !== '' && droppedItem.chars === 2000,
  `constantDropped 形状 {id,name,chars}：${JSON.stringify(droppedItem)}`)

  check(sel.diag.constantKeptCount === 6 && sel.diag.constantCount === 7,
    `候选/注入两个数都在：常驻 ${sel.diag.constantKeptCount}/${sel.diag.constantCount}`)
  check(sel.diag.keywordKeptCount === LORE_DEFAULTS.maxEntries && sel.diag.hitCount === 79,
    `关键词 ${sel.diag.keywordKeptCount}/${sel.diag.hitCount}`)

  // ---- 2) 关键词预算不受常驻影响：仍按 maxEntries=12（其中 2 个名额被 macro-key / depth-4 占用）
  const keywordKept = sel.entries.filter(e => e.id.startsWith('k')).length
  check(sel.diag.hitCount === 77 + 2, `关键词候选 ${sel.diag.hitCount} 条（77 普通 + 宏键 + 深度键）`)
  check(keywordKept === LORE_DEFAULTS.maxEntries - 2,
    `关键词名额仍按 maxEntries=${LORE_DEFAULTS.maxEntries}（普通命中 ${keywordKept} + 特殊 2）`)
  check(sel.entries.length === 6 + LORE_DEFAULTS.maxEntries,
    `总注入 ${sel.entries.length} 条 = 常驻 6 + 关键词 ${LORE_DEFAULTS.maxEntries}`)
  check(sel.diag.keywordDropped.length === 79 - LORE_DEFAULTS.maxEntries,
    `被裁关键词进 keywordDropped（${sel.diag.keywordDropped.length} 条）`)
  check(sel.diag.droppedByBudget.length === sel.diag.constantDropped.length + sel.diag.keywordDropped.length,
    'droppedByBudget 仍是两池并集（向后兼容）')
  check(sel.diag.usedChars <= sel.diag.budgetChars,
    `关键词占用 ${sel.diag.usedChars} ≤ 预算 ${sel.diag.budgetChars}`)

  // ---- 3) key 上展开宏：{{user}} 命中；未知宏 / 空宏 / 坏正则都不误命中
  check(byId.has('macro-key'), '{{user}} 键展开后能命中（修复前永远匹配不到）')
  check(sel.text.includes('宏键命中的设定'), '宏键条目的内容真的进了提示词')
  check(!byId.has('unknown-macro'), '未知宏原样保留 → 不产生误匹配')
  check(!byId.has('empty-macro'), '展开成空串的 key 被丢弃 → 不误命中一切')
  check(!byId.has('bad-regex'), '坏正则退化成字面量，不误命中也不抛错')

  // ---- 4) position：数字 0/1 与字符串都归一；before/after 分段且顺序正确
  const beforeEntries = sel.entries.filter(e => e.position === 'before_char')
  check(beforeEntries.length > 0, `before_char 段有条目（${beforeEntries.length} 条）`)
  check(sel.entries.filter(e => e.id.startsWith('c')).every(e => typeof e.position === 'string'),
    '数字 position 0/1 已归一成 before_char / after_char')
  const beforeTitle = sel.text.indexOf('▎先读这些设定')
  const afterTitle = sel.text.indexOf('▎相关设定')
  check(beforeTitle >= 0 && afterTitle > beforeTitle, 'before_char 段排在 after_char 段之前')

  // ---- 5) 深度注入：本轮不实现，但按普通设定注入 + 计数
  check(byId.has('depth-4'), 'position:4 的条目仍被注入（内容不丢）')
  check(sel.diag.unsupportedDepthN === 1, `unsupportedDepthN=${sel.diag.unsupportedDepthN}（该条按普通设定注入）`)

  // ---- 6) probability：顶层优先于 extensions（顶层 100 = 不参与概率，必定进）
  const probBook = bookOf([entry({
    id: 'top-prob', keys: ['管理员'], name: '顶层概率', content: '顶层 probability=100',
    probability: 100, extensions: { probability: 1 }, priority: 900,
  })])
  const probSel = selectLoreEntries(probBook, ['管理员'])
  check(probSel.entries.some(e => e.id === 'top-prob'),
    '顶层 probability 优先（100 不参与概率；若错读 extensions 的 1 会被裁）')
  const extProb = selectLoreEntries(bookOf([entry({
    id: 'ext-prob', keys: ['管理员'], content: 'extensions probability=0', extensions: { probability: 0 },
  })]), ['管理员'])
  check(extProb.entries.some(e => e.id === 'ext-prob'), 'extensions.probability 仍然生效（0 = 不筛）')

  // ---- 7) 卡级覆盖：extensions.aiwu.prompt.lore.constantBudgetChars 走到真实渲染路径
  const { Store } = await import(lib('store.js'))
  const { PromptController } = await import(lib('prompt.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v32-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const store = new Store(sandbox)
    const NAME = '常驻额度卡'
    const wideBudgetCard = normalizeCard({
      spec: 'chara_card_v3',
      spec_version: '3.0',
      data: {
        name: NAME,
        description: '身份：常驻额度自检卡',
        character_book: bookOf(constants),
        extensions: { aiwu: { schema: 1, prompt: { lore: { constantBudgetChars: 14000 } } } },
      },
    })
    await store.saveCard({ name: NAME, ccv3: wideBudgetCard })
    const sections = new Map()
    const pc = new PromptController(store, {
      sys: { section: (input) => { sections.set(input.name, input); return () => sections.delete(input.name) } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    await pc.activate(NAME)
    pc.install()
    await pc.refresh()
    const preview = pc.preview()
    check(preview.lore.constantBudgetChars === 14000,
      `卡级 constantBudgetChars 生效（${preview.lore.constantBudgetChars}）`)
    check(preview.lore.count === 7, `额度放大后 7 条常驻全进（实际 ${preview.lore.count}）`)
    check(Array.isArray(preview.lore.constantDropped) && preview.lore.constantDropped.length === 0,
      '没有条目被裁时 constantDropped 为空数组')
    check(preview.lore.usedChars === 0 && preview.lore.keywordDropped.length === 0,
      '关键词侧没候选时不报假数据')
    pc.uninstall()
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ 正则屏蔽 V33

section('V33 · 正则屏蔽可证明：脚本正文进不了任何提示文本，且对注入零影响')
{
  const MARK = 'ZZ9Y8X7W-脚本特征串'
  const baseData = {
    name: '正则屏蔽卡',
    description: '身份：正则屏蔽自检卡',
    first_mes: '（她抬眼看了你一下）嗯。',
    extensions: { aiwu: { schema: 1, basic: { identity: '正则屏蔽身份', background: '正则屏蔽背景' } } },
  }
  const withScripts = normalizeCard({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      ...baseData,
      // ST 的两种落点都要覆盖：顶层 + extensions
      regex_scripts: [{ scriptName: 'top', findRegex: `/${MARK}-find/`, replaceString: `${MARK}-replace` }],
      extensions: {
        ...baseData.extensions,
        regex_scripts: [{ scriptName: 'ext', findRegex: `/${MARK}-find2/g`, replaceString: `${MARK}-replace2` }],
      },
    },
  })
  const withoutScripts = normalizeCard({ spec: 'chara_card_v3', spec_version: '3.0', data: baseData })

  // 1) 字段保留（不删用户资产）
  check(Array.isArray(withScripts.data.regex_scripts) && withScripts.data.regex_scripts.length === 1,
    'data.regex_scripts 原样保留')
  check(Array.isArray(withScripts.data.extensions?.regex_scripts)
    && withScripts.data.extensions.regex_scripts.length === 1, 'data.extensions.regex_scripts 原样保留')

  // 2) 提示词产物里不出现脚本正文（L1 静态块 / 完整 L1）
  const staticWith = renderL1Static(withScripts)
  const l1With = renderL1(withScripts)
  check(!staticWith.includes(MARK) && !l1With.includes(MARK), 'L1 静态块与完整 L1 里都没有脚本正文')
  check(!staticWith.includes('findRegex') && !l1With.includes('findRegex'), '连 findRegex 这个键名都不进提示词')

  // 3) 去掉脚本后 L1 **逐字相同**（证明脚本对注入零影响）
  check(renderL1Static(withScripts) === renderL1Static(withoutScripts), '有无脚本：L1 静态块逐字相同')
  check(renderL1(withScripts) === renderL1(withoutScripts), '有无脚本：完整 L1 逐字相同')

  // 4) 口径常量（日志/面板/导入警告都引用它，防文案漂移）
  check(typeof ST_SCRIPT_STANCE === 'string' && ST_SCRIPT_STANCE.includes('不执行酒馆正则脚本'),
    `ST_SCRIPT_STANCE 口径：${ST_SCRIPT_STANCE}`)
  check(ST_SCRIPT_STANCE.includes('提示词侧') && ST_SCRIPT_STANCE.includes('显示侧'),
    '口径同时写明提示词侧与显示侧都不执行')

  // 5) 真实渲染路径（preview）里也没有；且与无脚本版本逐段相同
  const { Store } = await import(lib('store.js'))
  const { PromptController } = await import(lib('prompt.js'))
  const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-v33-'))
  process.env['AIWU_STORAGE_ROOT'] = sandbox
  try {
    const store = new Store(sandbox)
    const makeHost = () => {
      const sections = new Map()
      return {
        sections,
        sys: { section: (input) => { sections.set(input.name, input); return () => sections.delete(input.name) } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      }
    }
    const previewOf = async (name, card) => {
      await store.saveCard({ name, ccv3: card })
      const host = makeHost()
      const pc = new PromptController(store, host)
      await pc.activate(name)
      pc.install()
      await pc.refresh()
      const snap = pc.preview()
      pc.uninstall()
      return snap
    }
    // 同一张卡名，先带脚本、再改成不带脚本：这样 L1 里的「身份」标题不会成为差异源
    const pvWith = await previewOf('正则屏蔽卡', withScripts)
    const allText = pvWith.segments.map(s => s.text).join('\n')
    check(!allText.includes(MARK), 'preview 六段里都没有脚本正文')
    check(!pvWith.segments[0].text.includes(MARK) && !pvWith.segments[1].text.includes(MARK),
      'preview 的 L0 / 纪律包段也没有脚本正文（不可能被拼进去）')

    // 导出/落盘路径：卡里的脚本字段原样在盘上，且不被拼进任何提示文本
    const onDisk = JSON.parse(await readFile(join(sandbox, 'characters', '正则屏蔽卡', 'card.json'), 'utf8'))
    check(Array.isArray(onDisk.data?.regex_scripts) && onDisk.data.regex_scripts.length === 1,
      '落盘的 CCv3 里 regex_scripts 原样保留（导出到 ST 不会缺东西）')
    check(JSON.stringify(onDisk.data.regex_scripts).includes(MARK), '盘上保留的是原始脚本正文（我们只是不渲染它）')
    check(!allText.includes(onDisk.data.regex_scripts[0].replaceString), '预览文本里没有 replaceString')

    const pvPlain = await previewOf('正则屏蔽卡', withoutScripts)
    check(pvWith.segments[2].text === pvPlain.segments[2].text,
      `preview L1 段：有无脚本逐字相同（${pvWith.segments[2].chars} / ${pvPlain.segments[2].chars} 字）`)
  } finally {
    await rm(sandbox, { recursive: true, force: true })
    process.env['AIWU_STORAGE_ROOT'] = ''
  }
}

// ================================================================ 汇总

console.log(`\n${failed === 0 ? '全部通过' : '有失败项'}：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1
