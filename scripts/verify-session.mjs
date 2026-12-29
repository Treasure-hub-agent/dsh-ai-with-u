/**
 * 会话状态持久化 + 原 skill 指令自检
 *
 * 直接 import 编译产物（lib/*.js）在临时目录里跑真实逻辑，不碰用户真实存档：
 *   AIWU_STORAGE_ROOT 指向一个新建的临时存储根。
 *
 * 覆盖：
 *   1. session.json 写入：turn_count / last_ts（带时区偏移）/ recent 滚动窗口
 *   2. 「忘记{事情}」：日记 + 会话摘要 + 卡内记忆锚点/动态状态 三处同步清理（CCv3 下是全卡按句手术）
 *   3. 「改日记{内容}」：就地改写命中的一条，其他条目不动
 *   4. 「全新开始」：会话归零、mode 保留、日记保留
 *   5. 「彻底重置」：会话 + 日记全清
 *   6. 「关系」：非数值档位 + 起点锚定 + 不落盘
 *   7. 「换一句开场」：openings 轮换并持久化游标；有历史档案时不轮换；缺 openings 时生成
 *   8. 宿主事件钩子：agent/turn-stopping 真的会把 session.json 写出来
 *   13. 纪律包 L0.5：off / lite / full 三档、order 5050、未启用全空串、偏好跨启停保留、REST 切换
 *   14. awu_mode：写 session.json + _active.json 兜底、统一解析顺序、面板 POST /mode 兼容
 *   15. topic / mood：awu_diary_write 同事务落盘，下一轮 L1 出现「未竟话题 / 此刻的情绪」
 *   16. 亲密度：session.intimacy 写回、relation_log 上限 50、REST /relation/set 与非法入参拒绝
 *
 * 运行：node scripts/verify-session.mjs
 */
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeReq, makeRes, restCall } from './helpers.mjs'

const root0 = new URL('..', import.meta.url).pathname
const root = process.platform === 'win32' ? root0.replace(/^\/([A-Za-z]:)/, '$1') : root0
const lib = (name) => pathToFileURL(join(root, 'lib', name)).href

let failed = 0
let passed = 0
const ok = (msg) => { passed += 1; console.log(`  ✓ ${msg}`) }
// detail 是可选的定位信息（期望/实际值、堆栈摘要）；现有调用点可不传，风格对齐 verify-tavern 的 fail
const fail = (msg, detail) => { failed += 1; console.error(`  ✗ ${msg}${detail === undefined ? '' : `\n      ${detail}`}`) }
const check = (cond, msg, detail) => (cond ? ok(msg) : fail(msg, detail))
const section = (title) => console.log(`\n${title}`)

// ---------------------------------------------------------------- 临时存储根

const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-verify-'))
process.env['AIWU_STORAGE_ROOT'] = sandbox
console.log(`沙箱存储根：${sandbox}`)

const {
  Store, localIsoTimestamp, RELATION_BANDS, RELATION_LOG_LIMIT, resolveInteractionMode,
} = await import(lib('store.js'))
const { createTools } = await import(lib('tools.js'))
const { buildRoutes } = await import(lib('web.js'))
const {
  PromptController, SECTION_BASELINE, SECTION_DISCIPLINE, SECTION_ACTIVE,
  BASELINE_TEXT, DISCIPLINE_TEXT, DISCIPLINE_FULL_TEXT, readSessionId,
} = await import(lib('prompt.js'))

const store = new Store(sandbox)
const NAME = '测试角色'

// ---------------------------------------------------------------- 调用点

// HTTP fake 夹具（makeRes / makeReq / restCall）已统一抽到 scripts/helpers.mjs：
// 带 socket.localAddress（来源栅栏将来读 socket 时不静默假绿），单一真源。

/**
 * 造一个最小的提示词宿主（收集 section 注册）并启用 {@link NAME}。
 * 返回真实 `PromptController` 与 `renderOf(name)`——断言覆盖的是真渲染路径，不是字符串常量。
 */
const makePromptHost = async () => {
  const sections = new Map()
  const host = {
    sys: { section: (input) => { sections.set(input.name, input); return () => sections.delete(input.name) } },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  const pc = new PromptController(store, host)
  await pc.activate(NAME)
  pc.install()
  const renderOf = (name) => {
    const input = sections.get(name)
    if (input === undefined) return ''
    return typeof input.text === 'function' ? input.text({}) : String(input.text)
  }
  return { pc, sections, renderOf }
}

/** 造一张带 openings 的卡并落盘。 */
const CARD = {
  name: NAME,
  basic: { 姓名: NAME, 身份: '合租室友' },
  personality: { 关键词: ['话多', '爱笑'] },
  voice: { 节奏: '短句连发' },
  relationship: { 关系起点: '合租室友，他搬进来两个月', 角色怎么称呼用户: '你的名字' },
  memory_anchor: { 背景: '两个月前搬进来。他妈妈催他回家过年。' },
  dynamic_state: { 近况: '最近在准备考试，有点焦虑。' },
  interaction_pref: { 长度: '短' },
  source: 'custom',
  opening: '（他把便利贴贴在你显示器边上）记得吃早饭。',
  openings: ['A 版开场：诶你回来了！', 'B 版开场：今天吃什么？', 'C 版开场：帮我把门开着。'],
}
await store.writeCard(NAME, CARD)
await store.writeActive({ enabled: true, character: NAME, mode: 'text+action' })
await store.appendDiary(NAME, '2026 10 01', [
  '[事实] TA 说下周三要考试，压力很大',
  '[在推进] 约好考完一起去吃火锅',
], ['他今天看起来好累，想让他早点休息。'])
await store.appendDiary(NAME, '2026 10 02', [
  '[事实] TA 说想换工作',
], ['得找机会问问 TA 面试的事。'])

// ---------------------------------------------------------------- 1. session 写入

section('1. session.json 写入（turn_count / last_ts / recent）')
{
  const before = await store.readSession(NAME)
  check(before === undefined, '写入前没有 session.json')

  const r1 = await store.commitTurn({ character: NAME, user: '我下周三考试', assistant: '那你别熬夜了', turnId: 't1' })
  check(r1.written === true, '第 1 轮写入成功')
  check(r1.session.turn_count === 1, `turn_count = 1（实际 ${r1.session.turn_count}）`)

  const onDisk = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  check(typeof onDisk.last_ts === 'string' && /[+-]\d{2}:\d{2}$/.test(onDisk.last_ts),
    `last_ts 带时区偏移：${onDisk.last_ts}`)
  check(Math.abs(Date.parse(onDisk.last_ts) - Date.now()) < 60_000, 'last_ts 是当前时间')
  check(Array.isArray(onDisk.recent) && onDisk.recent.length === 1, `recent 已写入：${JSON.stringify(onDisk.recent)}`)
  check(onDisk.recent[0].includes('考试'), 'recent 里含本轮摘要')
  // P0-4 修法：不传 mode 时**不编造**默认值（旧实现会写成 text+action，覆盖用户的 text 选择）
  check(onDisk.mode === undefined || onDisk.mode === 'text+action',
    `不传 mode 时不编造：${String(onDisk.mode)}`)
  // 「不篡改用户选择」用另一张卡验证，避免污染本节的轮次计数
  const MODE_NAME = `${NAME}-mode`
  await store.writeCard(MODE_NAME, { ...CARD, name: MODE_NAME })
  const withMode = await store.commitTurn({ character: MODE_NAME, user: '显式 mode', turnId: 'mode-1', mode: 'text' })
  check(withMode.session?.mode === 'text', '显式传 mode 时落盘')
  const keepMode = await store.commitTurn({ character: MODE_NAME, user: '不传 mode', turnId: 'mode-2' })
  check(keepMode.session?.mode === 'text', '不传 mode 时保留已有值（不篡改用户的 text 选择）')
  await store.deleteCharacter(MODE_NAME, true)

  // 同 turnId 重复触发只写一次
  const dup = await store.commitTurn({ character: NAME, user: '重复', turnId: 't1' })
  check(dup.written === false, `同轮去重生效：${dup.reason}`)

  // 展示类指令不计数
  await store.commitTurn({ character: NAME, summary: '（看了日记）', turnId: 't1b', count: false })
  const afterNoCount = await store.readSession(NAME)
  check(afterNoCount.turn_count === 1, `count=false 不加轮次（turn_count=${afterNoCount.turn_count}）`)

  // 滚动窗口：连续 7 轮，只保留最近 5 条
  for (let i = 2; i <= 7; i += 1) {
    await store.commitTurn({ character: NAME, user: `第 ${i} 轮用户消息`, assistant: `第 ${i} 轮回复`, turnId: `t${i}` })
  }
  const s7 = await store.readSession(NAME)
  check(s7.turn_count === 7, `累计 7 轮（实际 ${s7.turn_count}）`)
  check(s7.recent.length === 5, `recent 滚动窗口 = 5 条（实际 ${s7.recent.length}）`)
  check(s7.recent[s7.recent.length - 1].includes('第 7 轮'), '最后一条是第 7 轮')
  check(!s7.recent.some(x => x.includes('第 2 轮')), '最早的几轮已被挤出窗口')

  // 超长消息被截断，不会撑爆窗口
  await store.commitTurn({ character: NAME, user: 'x'.repeat(500), turnId: 'long' })
  const sl = await store.readSession(NAME)
  check(sl.recent.every(x => x.length <= 140), '单条摘要长度受控')

  // 本地时间戳格式：保留本地墙上时间 + 显式偏移（不写死 +08:00，CI 在 UTC 也过）
  const stampDate = new Date(2026, 7, 8, 22, 30, 0)
  const iso = localIsoTimestamp(stampDate)
  check(/^2026-08-08T22:30:00[+-]\d{2}:\d{2}$/u.test(iso) && Date.parse(iso) === stampDate.getTime(),
    `last_ts 格式对齐原 skill 示例（本地时间 + 显式偏移）：${iso}`)
}

// ---------------------------------------------------------------- 2. 忘记

section('2. 「忘记{事情}」三处同步清理')
{
  const before = await store.readDiary(NAME)
  const r = await store.forget(NAME, '考试')
  check(r.changed === true, 'forget 报告有变更')
  check(r.diary.removedTimeline.length >= 1, `删掉时间线：${JSON.stringify(r.diary.removedTimeline)}`)

  const after = await store.readDiary(NAME)
  const allTimeline = after.flatMap(d => d.timeline)
  check(!allTimeline.some(t => t.includes('考试')), '日记里已无「考试」条目')
  check(allTimeline.some(t => t.includes('火锅')), '无关条目「火锅」保留')
  check(allTimeline.some(t => t.includes('换工作')), '另一天的无关条目保留')

  const card = await store.readCardView(NAME)
  const dynText = Object.values(card.dynamic_state ?? {}).join('')
  check(!dynText.includes('考试'), `card.dynamic_state 里的「考试」已清掉：${JSON.stringify(card.dynamic_state)}`)
  const anchorText = Object.values(card.memory_anchor ?? {}).join('')
  check(anchorText.includes('过年'), 'memory_anchor 里不相关的句子保留')

  const session = await store.readSession(NAME)
  check(!(session.recent ?? []).some(x => x.includes('考试')), '会话摘要里的相关内容已清掉')

  // 无命中的词不产生变更
  const r2 = await store.forget(NAME, '根本不存在的词')
  check(r2.changed === false, '无命中时不产生变更')
}

// ---------------------------------------------------------------- 3. 改日记

section('3. 「改日记{内容}」就地改写')
{
  await store.appendDiary(NAME, '2026 10 03', ['[事实] TA 说想去看海'], ['想陪 TA 去。'])
  const before = await store.readDiary(NAME)
  const beforeAll = before.flatMap(d => [...d.timeline, ...d.notes])

  const r = await store.editDiary(NAME, { match: '去看海', text: '[完结] TA 说已经去过海边了' })
  check(r.before.includes('去看海'), `定位到原条目：${r.before}`)
  check(r.after === '[完结] TA 说已经去过海边了', `改写后内容正确：${r.after}`)

  const after = await store.readDiary(NAME)
  const afterAll = after.flatMap(d => [...d.timeline, ...d.notes])
  check(afterAll.includes('[完结] TA 说已经去过海边了'), '新内容已落盘')
  check(!afterAll.some(t => t === '[事实] TA 说想去看海'), '旧内容已消失')
  check(afterAll.includes('想陪 TA 去。'), '同段其他条目未被误改')
  check(afterAll.length === beforeAll.length, '只替换一条，条目总数不变')

  // 按日期定位
  const r2 = await store.editDiary(NAME, { date: '2026 10 02', text: '[完结] TA 已经换了工作' })
  check(r2.entry.date === '2026 10 02', `按日期定位成功：${r2.entry.date}`)

  // 找不到就明确报错，不静默
  let threw = ''
  try { await store.editDiary(NAME, { match: '绝不存在的内容', text: 'x' }) } catch (e) { threw = e.message }
  check(threw.includes('没有匹配'), `无命中时明确报错：${threw}`)
}

// ---------------------------------------------------------------- 4. 全新开始

section('4. 「全新开始」：会话归零、日记保留')
{
  await store.appendDiary(NAME, '2026 10 04', ['[事实] 全新开始前的记忆'], [])
  const createdAt = new Date('2026-10-05T09:00:00')
  const beforeSession = await store.readSession(NAME)
  const beforeDiary = await store.readDiary(NAME)
  check(beforeSession.turn_count > 0, `重置前 turn_count=${beforeSession.turn_count}`)

  const r = await store.resetSession(NAME, createdAt)
  check(r.scope === 'session', 'scope = session')
  check(r.session.turn_count === 0, 'turn_count 归零')
  check(Array.isArray(r.session.recent) && r.session.recent.length === 0, 'recent 清空')
  check(r.session.topic === undefined, 'topic 清空')
  check(r.session.mood === undefined, 'mood 清空')
  check(r.session.mode === 'text+action', `mode 保留：${r.session.mode}`)
  check(r.session.last_ts.startsWith('2026-10-05T09:00:00'), `last_ts 重置为当前时间：${r.session.last_ts}`)

  const afterDiary = await store.readDiary(NAME)
  check(afterDiary.length === beforeDiary.length, `日记保留（${afterDiary.length} 天）`)
  check(afterDiary.flatMap(d => d.timeline).some(t => t.includes('全新开始前的记忆')), '日记内容确实还在')
  check(r.diaryKept > 0, `返回值报告保留日记 ${r.diaryKept} 条`)
}

// ---------------------------------------------------------------- 5. 彻底重置

section('5. 「彻底重置」：会话 + 日记全清')
{
  const r = await store.resetStory(NAME)
  check(r.scope === 'all', 'scope = all')
  check(r.diaryRemoved > 0, `报告清掉了 ${r.diaryRemoved} 条日记`)
  const diary = await store.readDiary(NAME)
  check(diary.length === 0, 'diary.md 已清空')
  const session = await store.readSession(NAME)
  check(session.turn_count === 0 && session.recent.length === 0, '会话已归零')
  check(session.mode === 'text+action', 'mode 仍保留')

  let rawDiary = ''
  try { rawDiary = await readFile(join(sandbox, 'characters', NAME, 'diary.md'), 'utf8') } catch { rawDiary = '(文件不存在)' }
  check(!rawDiary.includes('记忆'), 'diary.md 里已无历史条目')

  const card = await store.readCardView(NAME)
  check(card !== undefined && card.name === NAME, '角色卡本身不受重置影响')
}

// ---------------------------------------------------------------- 6. 关系

section('6. 「关系」：非数值档位、现算不落盘')
{
  const r = await store.relationState(NAME)
  check(Array.isArray(r.bands) && r.bands.length === 5, `五档：${r.bands.join(' / ')}`)
  check(RELATION_BANDS.join() === '陌生,认识,熟悉,亲近,亲密', '档位顺序与原 skill 一致')
  check(['陌生', '认识', '熟悉', '亲近', '亲密'].includes(r.baseline), `起点锚定：${r.baseline}`)
  check(r.baseline === '亲近' || r.baseline === '熟悉', `「合租室友」设定不该落到「陌生」：${r.baseline}`)
  check(typeof r.turnCount === 'number', `给出客观依据 turnCount=${r.turnCount}`)

  // 夫妻/恋人类设定起点应落在亲密档
  const { relationBaseline } = await import(lib('store.js'))
  check(relationBaseline('三年前家里安排你们结婚，之后同住一屋') === '亲密', '夫妻设定 → 亲密')
  check(relationBaseline('名义上的兄妹') === '亲近', '兄妹设定 → 亲近')
  check(relationBaseline('完全的陌生人，第一次见面') === '陌生', '陌生设定 → 陌生')

  // 普通对话轮不写回档位（只有里程碑事件才 set，见 §16）
  await store.commitTurn({ character: NAME, user: '我们是什么关系', turnId: 'rel' })
  const raw = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  const text = JSON.stringify(raw)
  check(!/intimacy|亲密度|好感度|relation_band/u.test(text), `session.json 无档位字段：${Object.keys(raw).join(',')}`)
}

// ---------------------------------------------------------------- 7. 换一句开场

section('7. 「换一句开场」：openings 轮换')
{
  // 有历史档案（recent 非空）→ 不轮换、不写盘
  const withHistory = await store.rotateOpening(NAME)
  check(withHistory.history === true, '有历史档案时 history=true')
  const cardAfterHistory = await store.readCardView(NAME)
  check(JSON.stringify(cardAfterHistory.openings) === JSON.stringify(CARD.openings), '有历史档案时不动 openings')

  // 全新开始 → 无历史档案 → 轮换
  await store.resetStory(NAME)
  const r1 = await store.rotateOpening(NAME)
  check(r1.history === false, '重置后 history=false')
  check(r1.opening === CARD.openings[0], `取到第一句：${r1.opening}`)
  check(r1.openings[r1.openings.length - 1] === CARD.openings[0], '取出的句子被移到数组末尾（游标持久化）')

  const card1 = await store.readCardView(NAME)
  check(JSON.stringify(card1.openings) === JSON.stringify(r1.openings), '顺序已写入 card.json')

  const r2 = await store.rotateOpening(NAME)
  check(r2.opening === CARD.openings[1], `再换一句取到第二句：${r2.opening}`)
  const r3 = await store.rotateOpening(NAME)
  check(r3.opening === CARD.openings[2], `第三次取到第三句：${r3.opening}`)

  // openings 缺失 → needGenerate，模型生成后写入
  const bare = { ...CARD, openings: [] }
  await store.writeCard(NAME, bare)
  await store.resetStory(NAME)
  const r4 = await store.rotateOpening(NAME)
  check(r4.needGenerate === true, 'openings 缺失时 needGenerate=true')
  const r5 = await store.rotateOpening(NAME, { candidates: ['新生成的 1', '新生成的 2'] })
  check(r5.opening === '新生成的 1', `生成候选后采用第一句：${r5.opening}`)
  const card5 = await store.readCardView(NAME)
  check(card5.openings.includes('新生成的 1') && card5.openings.includes('新生成的 2'), '生成的候选已写入 card.json')

  // 开局三态判定
  const st1 = await store.openingState(NAME)
  check(st1.state === 'none', `空档案 → state=none（实际 ${st1.state}）`)
  await store.appendDiary(NAME, '2026 10 06', ['[事实] 有点小事'], [])
  const st2 = await store.openingState(NAME)
  check(st2.state === 'fresh-reset', `有日记无会话 → state=fresh-reset（实际 ${st2.state}）`)
  await store.commitTurn({ character: NAME, user: 'hi', turnId: 'hi' })
  const st3 = await store.openingState(NAME)
  check(st3.state === 'history', `有会话摘要 → state=history（实际 ${st3.state}）`)
}

// ---------------------------------------------------------------- 8. 工具 & 路由形状

section('8. 工具与 REST 接口一致暴露')
{
  /** 最小 fake：只实现 createTools / buildRoutes 真正会用到的成员（会话决议走全局兜底）。 */
  const fakePrompt = {
    characterName: NAME,
    snapshot: () => ({ enabled: true, character: NAME, mode: 'text+action' }),
    invalidate: () => {},
    refresh: async () => {},
    // 会话决议（2026-11-01 起工具层一律走它，不再用 characterName）
    resolveTarget: () => ({ character: NAME, key: '', source: 'global' }),
    characterForSession: () => NAME,
    bindingSnapshot: () => ({}),
    reloadBindings: async () => ({}),
    refreshMount: () => {},
    refreshCharacter: async () => {},
    setMode: async (mode) => ({ enabled: true, character: NAME, mode }),
    applyInteractionMode: async (mode) => ({ active: { enabled: true, character: NAME, mode }, session: undefined }),
    resolvedMode: async () => 'text+action',
    disciplineLevel: 'lite',
    setDiscipline: async () => ({ enabled: true }),
    preview: () => ({ active: { enabled: true }, sessionId: '', source: 'global', mode: 'text+action', discipline: 'lite', segments: [], total: 0, lore: {} }),
    relationTag: () => '',
    activate: async () => ({ enabled: true, character: NAME }),
    deactivate: async () => ({ enabled: false }),
  }
  const tools = createTools(store, fakePrompt)
  const names = tools.map(t => t.name)
  const required = ['awu_forget', 'awu_diary_edit', 'awu_session_reset', 'awu_relation', 'awu_opening_next']
  check(required.every(n => names.includes(n)), `指令工具齐全：${names.join(', ')}`)
  check(names.every(n => n.startsWith('awu_')), '全部保持 awu_ 前缀')

  // 工具确实能跑通（与 store 逻辑一致）
  await store.appendDiary(NAME, '2026 10 07', ['[事实] 工具删我'], [])
  const forgetTool = tools.find(t => t.name === 'awu_forget')
  const out = await forgetTool.execute({ keyword: '工具删我' }, {})
  check(out.diary.removedTimeline.length === 1, 'awu_forget 工具实际生效')

  const resetTool = tools.find(t => t.name === 'awu_session_reset')
  let threw = ''
  try { await resetTool.execute({ scope: 'all' }, {}) } catch (e) { threw = e.message }
  check(threw.includes('确认'), `彻底重置未确认时拒绝执行：${threw}`)

  const relationTool = tools.find(t => t.name === 'awu_relation')
  const rel = await relationTool.execute({}, {})
  check(Array.isArray(rel.bands) && rel.bands.length === 5, 'awu_relation 返回五档')

  // REST 路由
  const routes = buildRoutes(store, fakePrompt)
  const paths = routes.map(r => `${r.method} ${r.path}`)
  const requiredPaths = [
    '/forget', '/diary/edit', '/session/reset', '/relation', '/opening/next',
  ].map(p => `POST ${'/'.concat('_dsh/ai-with-u').concat(p)}`)
  const requiredPathsWithGet = requiredPaths.map((p, i) => (i === 3 ? p.replace('POST', 'GET') : p))
  check(requiredPathsWithGet.every(p => paths.includes(p)), `REST 路由齐全：\n      ${paths.join('\n      ')}`)
  check(paths.every(p => p.includes('/_dsh/ai-with-u/')), '全部挂在 /_dsh/ai-with-u/ 下')
}

// ---------------------------------------------------------------- 9. 宿主事件钩子

section('9. 宿主钩子：agent/turn-stopping 真正写盘')
{
  // 用一个最小假 ctx 复现宿主接线，验证钩子确实触发写入
  const handlers = new Map()
  const sections = new Map()
  const disposers = []
  const logs = []
  const rootAgent = { id: 'session-test', session: undefined }
  const childAgent = { id: 'child-agent', session: { id: 'child-agent', header: { origin: 'subagent' } } }
  // DSH 0.3 的真实判据：session.header.origin 与 subagents.rootOf，不再伪造不存在的 agents.roots()
  const fakeSubagents = { rootOf: (agent) => (agent === childAgent ? rootAgent : agent) }
  const fakeAgents = { get: (id) => (id === 'child-agent' ? childAgent : id === 'session-test' ? rootAgent : undefined) }
  const fakeCtx = {
    systemPrompt: { section: (input) => { sections.set(input.name, input); return () => sections.delete(input.name) } },
    logger: {
      info: (m, ...a) => logs.push(['info', m, ...a]),
      warn: (m, ...a) => logs.push(['warn', m, ...a]),
      error: (m, ...a) => logs.push(['error', m, ...a]),
    },
    get: (n) => (n === 'agents' ? fakeAgents : n === 'subagents' ? fakeSubagents : undefined),
    on: (event, listener) => {
      handlers.set(event, listener)
      const dispose = () => handlers.delete(event)
      disposers.push(dispose)
      return dispose
    },
  }
  const { apply } = await import(lib('index.js'))
  const disposeAll = apply(fakeCtx)
  // 等初始化（seedPresets 会跳过，因为 characters/ 已存在）
  await new Promise(r => setTimeout(r, 300))
  check(handlers.has('agent/turn-stopping'), '已注册 agent/turn-stopping')
  check(handlers.has('agent/pre-step'), '已注册 agent/pre-step')
  check(handlers.has('system-prompt/assemble'), '已注册 system-prompt/assemble（组装前刷新）')

  // 构造一个只含 message 事件的假 session
  const fakeSession = {
    id: 'session-test',
    snapshotEvents: () => [
      { type: 'turn/start', data: {} },
      { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '钩子测试：我明天搬家' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '那我帮你叫车' }] } } },
    ],
  }
  // 先清空 session 以便验证写入
  rootAgent.session = fakeSession
  await store.writeSession(NAME, { recent: [], turn_count: 0, mode: 'text+action' })
  const turnHandler = handlers.get('agent/turn-stopping')
  turnHandler({ agent: rootAgent, turn: 1 })
  await new Promise(r => setTimeout(r, 300))

  const written = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  check(written.turn_count === 1, `钩子写入 turn_count=1（实际 ${written.turn_count}）`)
  check(/[+-]\d{2}:\d{2}$/.test(written.last_ts), `钩子写入带偏移的 last_ts：${written.last_ts}`)
  check(written.recent.length === 1 && written.recent[0].includes('搬家'), `钩子写入 recent：${JSON.stringify(written.recent)}`)
  check(written.recent[0].includes('叫车'), 'recent 同时含角色回复')

  // pre-step 必须调用 next()，否则整轮被卡住
  const preHandler = handlers.get('agent/pre-step')
  let nextCalled = false
  const decision = { kind: 'enter', messages: [] }
  const returned = preHandler({ agent: { id: 'session-test', session: fakeSession }, signal: new AbortController().signal }, () => { nextCalled = true; return decision })
  check(nextCalled === true, 'agent/pre-step 正确调用 next()（不会卡住对话）')
  check(returned === decision, 'pre-step 把 next() 的决策原样返回')

  // ---- DSH 0.4 汇编上下文：session 是第一等字段，不再保证带 agent ----
  const assembleHandler = handlers.get('system-prompt/assemble')
  const assembleResult = {
    sections: [
      { name: 'aiwu:active-character', text: 'STALE' },
      { name: 'other-section', text: 'keep' },
    ],
  }
  const assembled = await assembleHandler({}, { session: fakeSession }, async () => assembleResult)
  const rewritten = assembled.sections.find(s => s.name === 'aiwu:active-character')?.text
  check(rewritten !== undefined && rewritten !== '' && rewritten !== 'STALE',
    '0.4 装配上下文只带 session 时，system-prompt/assemble 仍会刷新并重写我们的段')
  check(assembled.sections.find(s => s.name === 'other-section')?.text === 'keep', '不碰其它插件的段')

  const childSession = { id: 'child-session-04', header: { origin: 'subagent' }, snapshotEvents: () => [] }
  const childResult = { sections: [{ name: 'aiwu:active-character', text: 'OLD-CHILD' }] }
  const childAssembled = await assembleHandler({}, { session: childSession }, async () => childResult)
  // 这是新路径护栏：修复前的代码在「没有 agent」时本来就不重写，所以单看这条抓不住旧 bug；
  // 上面「只带 session 时会刷新并重写」才是 0.4 会话回退的回归断言。
  check(childAssembled.sections[0].text === 'OLD-CHILD',
    '0.4 上下文只带子代理 session 时不重写（子代理不注入人设）')

  // 同一轮重复触发不会重复计数
  turnHandler({ agent: { id: 'session-test', session: fakeSession }, turn: 1 })
  await new Promise(r => setTimeout(r, 300))
  const written2 = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  check(written2.turn_count === 1, `同一轮不重复计数（turn_count=${written2.turn_count}）`)

  // 子代理的一轮不该写进角色会话（P2-2 方案 A：只认根 agent）
  turnHandler({ agent: childAgent, turn: 2 })
  await new Promise(r => setTimeout(r, 300))
  const written3 = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  check(written3.turn_count === 1, `子代理的轮次不写进角色 session（turn_count=${written3.turn_count}）`)
  check(!(written3.recent ?? []).some(item => String(item).includes('child')), '子代理内容没进 recent')

  // 没有错误日志
  const errors = logs.filter(l => l[0] === 'error')
  check(errors.length === 0, `钩子运行期间无错误日志${errors.length > 0 ? '：' + JSON.stringify(errors) : ''}`)

  // 卸载会释放钩子
  disposeAll()
  check(!handlers.has('agent/turn-stopping'), '卸载后钩子已释放')
}

// ---------------------------------------------------------------- 10. 日记往返（P1-2）

section('10. 日记往返：日期写法与手写札记都不许丢')
{
  await store.resetStory(NAME)
  // 模型常写连字符日期：写入侧必须先规范化，否则解析器永远读不回来
  await store.appendDiary(NAME, '2026-10-05', ['[事实] 连字符日期'], ['心里记着'])
  const afterWrite = await store.readDiary(NAME)
  check(afterWrite.length === 1 && afterWrite[0].date === '2026 10 05',
    `连字符日期写入后规范化为 2026 10 05（实际 ${JSON.stringify(afterWrite.map(e => e.date))}）`)
  check(afterWrite[0].timeline.length === 1 && afterWrite[0].notes.length === 1, '时间线与札记都读得回来')

  // 手写没有 `>` 的札记行：读得到，且下一次写入不会被整段重写删掉
  const diaryPath = join(sandbox, 'characters', NAME, 'diary.md')
  await writeFile(diaryPath, '# 手写日记\n\n## 2026 10 08\n**时间线**\n  手写一条\n\n**心情札记**\n没有引用符号的一行\n', 'utf8')
  const hand = await store.readDiary(NAME)
  check(hand.length === 1 && hand[0].notes[0] === '没有引用符号的一行',
    `手写札记读得回来（实际 ${JSON.stringify(hand[0]?.notes)}）`)
  await store.appendDiary(NAME, '2026 10 09', ['新的一天'], [])
  const merged = await readFile(diaryPath, 'utf8')
  check(merged.includes('没有引用符号的一行'), '再写一天后，手写札记仍在（不会被整段重写删掉）')

  // 非法日期必须显式报错，而不是写出读不回来的块
  let dateErr = ''
  try { await store.appendDiary(NAME, '2026-13-40', ['坏的'], []) } catch (e) { dateErr = e.message }
  check(dateErr.includes('日期'), `非法日期被拒绝：${dateErr}`)

  // 条目内换行会被拍平，避免写出破坏「一行一条」的文件
  await store.appendDiary(NAME, '2026 10 10', ['第一行\n第二行'], [])
  const flat = await store.readDiary(NAME)
  check(flat.find(e => e.date === '2026 10 10')?.timeline[0] === '第一行 第二行', '多行条目写入时拍平成一行')

  // ---- 「没有 **时间线** 分节」的自由文本：读得到 + 再写一次不丢 + 不覆盖自定义标题 ----
  // 来源是真的：用户手写日记、老版本写下的块、面板外直接编辑过的文件，都没有那个小标题。
  // 旧实现只认 `**时间线**` 之后的行，这些内容**读的时候就被丢掉**，下一次追加触发整份重写后永久消失。
  await writeFile(diaryPath,
    '# 和她的日子\n\n## 2026 10 11\n今天去了海边，风很大。\n\n**心情札记**\n> 有点累\n', 'utf8')
  const freeform = await store.readDiary(NAME)
  const freeDay = freeform.find(e => e.date === '2026 10 11')
  check(freeDay?.timeline.includes('今天去了海边，风很大。'),
    `无 **时间线** 分节的自由文本读得回来（实际 ${JSON.stringify(freeDay?.timeline)}）`,
    '旧实现把「没有分节标记的行」整行丢掉：内容在读的那一刻就消失了')
  check(freeDay?.notes.includes('有点累'), '同一块里的札记也照常收下')

  await store.appendDiary(NAME, '2026 10 12', ['回来路上买了贝壳'], [])
  const afterAppend = await readFile(diaryPath, 'utf8')
  check(afterAppend.includes('今天去了海边，风很大。'),
    '再追加一天后自由文本仍在（不被整份重写吞掉）',
    '追加触发整份重写时把上次读丢的行一起丢了 —— 这是不可逆的数据丢失')
  check(afterAppend.includes('# 和她的日子') && !afterAppend.includes(`# ${NAME}的日记`),
    '用户改过的一级标题不会被追加覆盖回默认值',
    `实际首行：${afterAppend.split(/\r?\n/u).find(l => l.startsWith('#')) ?? '(没有标题)'}`)
  check(afterAppend.includes('**时间线**'),
    '重写时补上 **时间线** 小标题（格式规范化，不是删内容）')

  await store.resetStory(NAME)
  await writeFile(diaryPath, '', 'utf8')
}

// ---------------------------------------------------------------- 11. REST 来源栅栏（P1-1）

section('11. REST 来源栅栏：跨站写/删与 DNS rebinding 都要挡住')
{
  const fakePrompt = {
    characterName: NAME,
    snapshot: () => ({ enabled: true, character: NAME, mode: 'text+action' }),
    invalidate: () => {},
    refresh: async () => {},
  }
  const routes = buildRoutes(store, fakePrompt)
  const call = (method, suffix, opts = {}) => restCall(routes, method, suffix, opts)

  check((await call('GET', '/distill/state')).status === 200, '同源本机请求放行')
  check((await call('GET', '/distill/state', { headers: { host: 'evil.example' } })).status === 403, '陌生 Host 被拒（DNS rebinding）')
  check((await call('POST', '/distill/disarm', { headers: { origin: 'https://evil.example' } })).status === 403, '跨站 Origin 被拒（CSRF）')
  check((await call('GET', '/distill/state', { headers: { 'sec-fetch-site': 'cross-site' } })).status === 403, 'Sec-Fetch-Site: cross-site 被拒')
  check((await call('GET', '/deactivate')).status === 405, '写接口只收 POST（GET 不再有副作用）')
  const plain = await call('POST', '/forget', { headers: { 'content-type': 'text/plain' }, body: '{"keyword":"x"}' })
  check(plain.status === 400 || plain.status === 403, `text/plain 请求体被拒（${plain.status}）`)
}

// ---------------------------------------------------------------- 12. 彻底重置的备份（P2-10）

section('12. 彻底重置前先备份日记（不可逆操作留退路）')
{
  await store.appendDiary(NAME, '2026 10 11', ['要保住的记忆'], [])
  const result = await store.resetStory(NAME)
  check(typeof result.diaryBackup === 'string' && result.diaryBackup.includes('.bak-'),
    `彻底重置返回备份路径：${String(result.diaryBackup)}`)
  const backupText = await readFile(String(result.diaryBackup), 'utf8')
  check(backupText.includes('要保住的记忆'), '备份文件里确实有被删的日记')
  check((await store.readDiary(NAME)).length === 0, '重置后日记已清空')
}

// ---------------------------------------------------------------- 13. 纪律包 L0.5

section('13. 纪律包 L0.5：三档行为、order 5050、偏好跨启停保留')
{
  const { pc, sections, renderOf } = await makePromptHost()

  const disc = sections.get(SECTION_DISCIPLINE)
  check(disc !== undefined, `discipline 段已注册（${[...sections.keys()].join(', ')}）`)
  check(disc?.interpolate === false, 'discipline 段 interpolate:false（宿主 {{var}} 插值会崩）')
  check(disc?.order === 5050, `discipline order = ${String(disc?.order)}（期望 5050）`)
  const baseOrder = sections.get(SECTION_BASELINE)?.order ?? 0
  const activeOrder = sections.get(SECTION_ACTIVE)?.order ?? 0
  check((disc?.order ?? 0) > baseOrder && (disc?.order ?? 0) < activeOrder,
    `order 落在 baseline(${baseOrder}) 与 active(${activeOrder}) 之间`)

  check(pc.disciplineLevel === 'lite', `缺省档位 = lite（实际 ${pc.disciplineLevel}）`)
  check([...DISCIPLINE_TEXT].length <= 900, `lite 文本 ${[...DISCIPLINE_TEXT].length} 字符（上限 900）`)
  check([...DISCIPLINE_FULL_TEXT].length <= 1400, `full 文本 ${[...DISCIPLINE_FULL_TEXT].length} 字符（上限 1400）`)
  check(renderOf(SECTION_DISCIPLINE) === DISCIPLINE_TEXT, 'lite 档渲染 DISCIPLINE_TEXT')

  const liteNeed = ['禁止词库', '作为一个人工智能', '有什么可以帮你', '祝你生活愉快', '希望对你有帮助',
    '温馨提示', '综上所述', '你觉得呢', '空行', '（动作）', '*动作*', '已删除', '克制含蓄']
  const liteMissing = liteNeed.filter(kw => !DISCIPLINE_TEXT.includes(kw))
  check(liteMissing.length === 0,
    `lite 覆盖契约要点（禁止词库 / 消息形态 / 动作 / 输入识别 / 内容边界 / 指令确认）${liteMissing.length === 0 ? '' : '，缺：' + liteMissing.join(',')}`)

  await pc.setDiscipline('full')
  check(renderOf(SECTION_DISCIPLINE) === DISCIPLINE_FULL_TEXT, 'full 档渲染 DISCIPLINE_FULL_TEXT')
  check(DISCIPLINE_FULL_TEXT.includes('语态锚点') && DISCIPLINE_FULL_TEXT.includes('每 10 轮'),
    'full 档额外含语态锚点与每 10 轮日记自检')

  await pc.setDiscipline('off')
  check(renderOf(SECTION_DISCIPLINE) === '', 'off 档渲染空串（宿主管线过滤空段）')
  check(renderOf(SECTION_BASELINE).includes('角色扮演底线'), 'off 只关纪律包，L0 底线仍在')

  let levelErr = ''
  try { await pc.setDiscipline('bogus') } catch (e) { levelErr = e.message }
  check(levelErr.includes('off / lite / full'), `非法档位被拒：${levelErr}`)

  // 偏好跨启停保留（与 mode 同一口径）
  await pc.setDiscipline('full')
  await pc.deactivate()
  const idleDiscipline = renderOf(SECTION_DISCIPLINE)
  check(idleDiscipline === '', `未启用时 discipline 段为空串（实际 ${idleDiscipline.length} 字符）`)
  check(renderOf(SECTION_ACTIVE) === '', '未启用时 L1 段也为空串')
  const activeFile = JSON.parse(await readFile(join(sandbox, '_active.json'), 'utf8'))
  check(activeFile.enabled === false && activeFile.discipline === 'full',
    `deactivate 保留纪律包偏好：${JSON.stringify(activeFile)}`)
  await pc.activate(NAME)
  check(renderOf(SECTION_DISCIPLINE) === DISCIPLINE_FULL_TEXT, '重新启用后沿用 full')

  // REST：POST /discipline + GET /overview
  const routes = buildRoutes(store, pc)
  const setRes = await restCall(routes, 'POST', '/discipline', { body: { level: 'lite' } })
  check(setRes.status === 200 && setRes.body?.discipline === 'lite',
    `POST /discipline lite → ${setRes.status} ${JSON.stringify(setRes.body?.discipline)}`)
  check((await restCall(routes, 'POST', '/discipline', { body: { level: '超强' } })).status === 400, '非法 level → 400')
  check((await restCall(routes, 'GET', '/discipline')).status === 405, 'GET /discipline 不再有副作用（405）')
  const overview = await restCall(routes, 'GET', '/overview')
  check(overview.status === 200 && overview.body?.discipline === 'lite',
    `GET /overview 返回 discipline=${String(overview.body?.discipline)}`)
}

// ---------------------------------------------------------------- 14. awu_mode

section('14. awu_mode：写 session（权威）+ _active（兜底），解析顺序统一')
{
  const { pc, renderOf } = await makePromptHost()
  const tools = createTools(store, pc)
  const modeTool = tools.find(t => t.name === 'awu_mode')
  check(modeTool !== undefined, `已注册 awu_mode 工具（${tools.map(t => t.name).join(', ')}）`)
  check(modeTool.parameters.mode?.required === true && Array.isArray(modeTool.parameters.mode?.enum),
    'awu_mode.mode 必填且为枚举')
  check(modeTool.description.includes('角色口吻') && modeTool.description.includes('已切换'),
    '工具描述要求角色口吻确认、明禁「已切换」式系统确认')

  // 先有一份 session（模拟已经聊过）
  await store.commitTurn({ character: NAME, summary: '准备切模式', turnId: 'mode-prep' })
  const out = await modeTool.execute({ mode: 'text' }, {})
  check(out.ok === true && out.mode === 'text', `awu_mode 返回 {ok, mode}：${JSON.stringify(out)}`)
  const session = await store.readSession(NAME)
  check(session.mode === 'text', `session.json.mode = ${String(session.mode)}（会话权威）`)
  const activeFile = JSON.parse(await readFile(join(sandbox, '_active.json'), 'utf8'))
  check(activeFile.mode === 'text', `_active.json.mode = ${String(activeFile.mode)}（兜底同步）`)
  check(renderOf(SECTION_ACTIVE).includes('交互模式：纯文本'), 'L1 立刻反映纯文本（不必等下一轮 pre-step）')

  // 统一解析顺序：session > _active > 默认
  check(resolveInteractionMode({ mode: 'text' }, { mode: 'text+action' }) === 'text', 'session.mode 优先于 _active.mode')
  check(resolveInteractionMode({}, { mode: 'text' }) === 'text', 'session 没写时退回 _active.mode')
  check(resolveInteractionMode({}, {}) === 'text+action', '两处都没有时默认 text+action')
  check(resolveInteractionMode({ mode: '乱写' }, { mode: 'text' }) === 'text', 'session 脏值不生效（退回 _active）')

  let modeErr = ''
  try { await modeTool.execute({ mode: 'voice' }, {}) } catch (e) { modeErr = e.message }
  check(modeErr.includes('text 或 text+action'), `非法 mode 被拒：${modeErr}`)

  // 面板 POST /mode 兼容（body 可带 name）
  const routes = buildRoutes(store, pc)
  const panel = await restCall(routes, 'POST', '/mode', { body: { mode: 'text+action', name: NAME } })
  check(panel.status === 200 && panel.body?.mode === 'text+action', `POST /mode（body 带 name）→ ${panel.status}`)
  check((await store.readSession(NAME)).mode === 'text+action', 'POST /mode 也写 session.json')
  const panelLegacy = await restCall(routes, 'POST', '/mode', { body: { mode: 'text' } })
  check(panelLegacy.status === 200, 'POST /mode 不带 name 仍可用（兼容旧面板）')

  // 没有 session.json 时也要能写（新加的最小会话）
  const FRESH = `${NAME}-mode-fresh`
  await store.writeCard(FRESH, { ...CARD, name: FRESH })
  const created = await store.setMode(FRESH, 'text')
  check(created !== undefined && created.mode === 'text', '没有 session.json 时 setMode 会建一份最小会话')
  await store.deleteCharacter(FRESH, true)
}

// ---------------------------------------------------------------- 15. topic / mood

section('15. topic / mood：awu_diary_write 同事务落盘，下一轮 L1 生效')
{
  const { pc, renderOf } = await makePromptHost()
  const tools = createTools(store, pc)
  const diaryTool = tools.find(t => t.name === 'awu_diary_write')
  const paramNames = Object.keys(diaryTool.parameters)
  check(paramNames.includes('topic') && paramNames.includes('mood'),
    `awu_diary_write 暴露 topic/mood（${paramNames.join(', ')}）`)

  const beforeTurns = (await store.readSession(NAME))?.turn_count ?? 0
  const out = await diaryTool.execute(
    { timeline: ['[事实] TA 说下周三考试'], topic: '下周三考试', mood: '有点担心' }, {},
  )
  check(out.ok === true && out.topic === '下周三考试', `写入返回 topic：${JSON.stringify(out)}`)
  const session = await store.readSession(NAME)
  check(session.topic === '下周三考试', `session.topic 落盘：${String(session.topic)}`)
  check(session.mood === '有点担心', `session.mood 落盘：${String(session.mood)}`)
  check((session.turn_count ?? 0) === beforeTurns, '写日记不改 turn_count（不冒充对话轮）')

  const l1 = renderOf(SECTION_ACTIVE)
  check(l1.includes('未竟话题：下周三考试'), '下一轮 L1 出现「未竟话题」')
  check(l1.includes('此刻的情绪：有点担心'), '下一轮 L1 出现「此刻的情绪」')

  // 空串 = 不改（不要清掉已有话题）
  await diaryTool.execute({ timeline: ['[事实] 又一件事'], topic: '', mood: '' }, {})
  const after = await store.readSession(NAME)
  check(after.topic === '下周三考试' && after.mood === '有点担心', 'topic/mood 传空串时保留原值')

  // GET /character 能看到 session.topic / mood
  const routes = buildRoutes(store, pc)
  const detail = await restCall(routes, 'GET', '/character', { url: `/?name=${encodeURIComponent(NAME)}` })
  check(detail.status === 200 && detail.body?.session?.topic === '下周三考试',
    `GET /character 的 session.topic = ${String(detail.body?.session?.topic)}`)
  check(detail.body?.session?.mood === '有点担心', 'GET /character 的 session.mood 也在')
}

// ---------------------------------------------------------------- 16. 亲密度落盘

section('16. 亲密度：session.intimacy 写回、relation_log 上限、REST 与非法入参')
{
  const { pc } = await makePromptHost()
  const before = await store.relationState(NAME)

  const first = await store.setIntimacy(NAME, '亲近', '第一次说好一起去看海')
  check(first.current === '亲近', `current = ${first.current}`)
  check(first.log.length === 1, `变更日志 1 条（实际 ${first.log.length}）`)
  check(first.log[0].from === before.baseline && first.log[0].to === '亲近',
    `日志记录 from=${first.log[0].from} → to=${first.log[0].to}（起点档 ${before.baseline}）`)
  check(first.log[0].why === '第一次说好一起去看海', '日志记录原因 why')
  check(/[+-]\d{2}:\d{2}$/u.test(first.log[0].at), `日志时间戳带偏移：${first.log[0].at}`)
  check(first.baseline === before.baseline, 'baseline 语义不变（仍是卡内起点档）')

  // 追加条件：同档 + 无 why = 不追加（纯噪音）；同档 + 有 why 照记（上面 first 就是同档带 why）
  const sameNoWhy = await store.setIntimacy(NAME, '亲近')
  check(sameNoWhy.log.length === 1, `同档且无 why 不追加日志（仍 ${sameNoWhy.log.length} 条）`)
  check(sameNoWhy.current === '亲近', '同档写回仍返回当前档')
  const sameWithWhy = await store.setIntimacy(NAME, '亲近', '同档但值得留痕的里程碑')
  check(sameWithWhy.log.length === 2 && sameWithWhy.log[1].from === '亲近' && sameWithWhy.log[1].to === '亲近',
    '同档但带 why 照记（表白这类不进档的里程碑）')
  // 复位到 1 条，后面的计数断言按「每条都带 why」推
  await store.writeSession(NAME, { ...(await store.readSession(NAME)), relation_log: [sameWithWhy.log[0]] })

  let badErr = ''
  try { await store.setIntimacy(NAME, '超亲密') } catch (e) { badErr = e.message }
  check(badErr.includes('陌生'), `非法档位被拒：${badErr}`)

  const tools = createTools(store, pc)
  const relationTool = tools.find(t => t.name === 'awu_relation')
  const queried = await relationTool.execute({}, {})
  check(queried.current === '亲近' && String(queried.tag).includes('亲近'),
    `无参 = 只查询、不回写：current=${queried.current} tag=${queried.tag}`)
  check(queried.log.length === 1, '查询不追加日志')
  const written = await relationTool.execute({ set: '亲密', why: '第一次叫你的名字' }, {})
  check(written.current === '亲密' && written.log.length === 2, `awu_relation set 写回并追加日志（${written.log.length} 条）`)
  check(written.log[1].from === '亲近' && written.log[1].to === '亲密',
    `日志 from=${written.log[1].from} → to=${written.log[1].to}`)

  // REST：POST /relation/set
  const routes = buildRoutes(store, pc)
  const setRes = await restCall(routes, 'POST', '/relation/set',
    { body: { name: NAME, value: '熟悉', why: '吵了一架又和好' } })
  check(setRes.status === 200 && setRes.body?.current === '熟悉',
    `POST /relation/set → ${setRes.status} current=${String(setRes.body?.current)}`)
  check((await restCall(routes, 'POST', '/relation/set', { body: { name: NAME, value: '超熟' } })).status === 400,
    '非法档位 REST → 400')
  check((await restCall(routes, 'POST', '/relation/set', { body: { name: NAME } })).status === 400,
    '缺 value REST → 400')

  // GET /character 的 relation 字段带 current / log
  const detail = await restCall(routes, 'GET', '/character', { url: `/?name=${encodeURIComponent(NAME)}` })
  check(detail.body?.relation?.current === '熟悉',
    `GET /character relation.current = ${String(detail.body?.relation?.current)}`)
  check(Array.isArray(detail.body?.relation?.log) && detail.body.relation.log.length === 3,
    'GET /character relation.log 有三条')

  // 上限：超过 RELATION_LOG_LIMIT 条丢最旧
  for (let i = 0; i < 60; i += 1) {
    await store.setIntimacy(NAME, i % 2 === 0 ? '亲近' : '熟悉', `第 ${i + 1} 次`)
  }
  const capped = await store.relationState(NAME)
  check(capped.log.length === RELATION_LOG_LIMIT,
    `relation_log 上限 ${RELATION_LOG_LIMIT} 条（实际 ${capped.log.length}）`)
  check(capped.log[capped.log.length - 1].to === '熟悉', '保留的是最新一条')
  check(!capped.log.some(item => item.why === '第 1 次'), '最旧的条目已丢弃')
  const raw = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'session.json'), 'utf8'))
  check(raw.intimacy === '熟悉' && Array.isArray(raw.relation_log),
    `session.json 里落盘 intimacy=${String(raw.intimacy)}，日志 ${raw.relation_log?.length} 条`)

  // 「全新开始」保留关系里程碑，「彻底重置」才清
  const resetKeep = await store.resetSession(NAME)
  check(resetKeep.session.intimacy === '熟悉', '全新开始保留亲密度（关系里程碑不是聊天记录）')
  const resetAll = await store.resetStory(NAME)
  check(resetAll.session.intimacy === undefined && resetAll.session.relation_log === undefined,
    '彻底重置把亲密度与日志一起清掉')
}

// ---------------------------------------------------------------- 17. 提示词预览（只读）

section('17. 提示词预览：六段真实文本（含预设段）、只读、与 L1 段自洽')
{
  const { pc, renderOf } = await makePromptHost()
  const routes = buildRoutes(store, pc)

  // 先给一张有内容的卡：会话 + 日记 + topic，让 L1 段非空
  await store.commitTurn({ character: NAME, user: '看看提示词', assistant: '嗯', turnId: 'preview-1' })
  await store.appendDiary(NAME, '2026 10 12', ['[事实] 预览自检用的一条'], [])
  await pc.refresh(undefined, undefined)

  const preview = pc.preview()
  check(Array.isArray(preview.segments) && preview.segments.length === 6,
    `preview 返回六段（实际 ${preview.segments.length}）`)
  check(preview.segments.map(s => s.id).join() === [
    'aiwu:baseline', 'aiwu:discipline', 'aiwu:preset', 'aiwu:active-character', 'aiwu:lore', 'aiwu:clock',
  ].join(), '段 id 顺序固定（含预设段 5080）')
  const orders = preview.segments.map(s => s.order)
  check(orders.every((v, i) => i === 0 || orders[i - 1] < v), `order 升序：${orders.join(' < ')}`)
  check(preview.total === preview.segments.reduce((n, s) => n + s.chars, 0),
    `total = 各段 chars 之和（${preview.total}）`)
  check(preview.segments.every(s => s.chars === s.text.length), 'chars = String.length')
  check(preview.active.enabled === true && preview.active.character === NAME,
    `active = ${JSON.stringify(preview.active)}`)
  check(preview.discipline === 'lite', `discipline=${preview.discipline}`)
  check(['text', 'text+action'].includes(preview.mode), `mode=${preview.mode}`)

  // 与真实渲染函数逐字一致（L0 / L0.5 / L1）
  const byId = new Map(preview.segments.map(s => [s.id, s]))
  check(byId.get('aiwu:baseline').text === BASELINE_TEXT,
    'L0 底线段与真实渲染一致')
  check(byId.get('aiwu:discipline').text === DISCIPLINE_TEXT, '纪律包段与 DISCIPLINE_TEXT 一致')
  check(byId.get('aiwu:active-character').text === renderOf(SECTION_ACTIVE),
    'L1 段与 section 渲染函数逐字一致')
  check(byId.get('aiwu:active-character').text.includes('预览自检用的一条'),
    'L1 段里能看到刚写的日记（说明用的是真实渲染产物）')

  // 只读：两次预览除了时间差段（现算）之外完全一致；文件 mtime 不变
  const activePath = join(sandbox, '_active.json')
  const sessionPath = join(sandbox, 'characters', NAME, 'session.json')
  const beforeStat = { active: (await stat(activePath)).mtimeMs, session: (await stat(sessionPath)).mtimeMs }
  const beforeBytes = {
    active: await readFile(activePath, 'utf8'),
    session: await readFile(sessionPath, 'utf8'),
  }
  const again = pc.preview()
  const againById = new Map(again.segments.map(s => [s.id, s]))
  check(['aiwu:baseline', 'aiwu:discipline', 'aiwu:active-character', 'aiwu:lore']
    .every(id => againById.get(id).text === byId.get(id).text), '两次预览的四个稳定段逐字一致')
  check(again.discipline === preview.discipline && again.active.character === preview.active.character,
    '两次预览的启用态一致')
  check((await stat(activePath)).mtimeMs === beforeStat.active, '_active.json mtime 未被预览改动')
  check((await stat(sessionPath)).mtimeMs === beforeStat.session, 'session.json mtime 未被预览改动')
  check(await readFile(activePath, 'utf8') === beforeBytes.active, '_active.json 字节未变（纯只读）')
  check(await readFile(sessionPath, 'utf8') === beforeBytes.session, 'session.json 字节未变（纯只读）')

  // REST：GET /preview
  const res = await restCall(routes, 'GET', '/preview')
  check(res.status === 200 && res.body?.ok === true, `GET /preview → ${res.status}`)
  check(Array.isArray(res.body?.segments) && res.body.segments.length === 6, 'REST 也返回六段')
  check(res.body?.total === res.body.segments.reduce((n, s) => n + s.chars, 0), 'REST total 自洽')
  check((await restCall(routes, 'POST', '/preview')).status === 405, 'POST /preview 被拒（405，只读接口）')
  check((await stat(activePath)).mtimeMs === beforeStat.active, 'REST 预览之后 _active.json 仍未变')

  // 未启用：六段仍在但全空
  await pc.deactivate()
  const idle = pc.preview()
  check(idle.active.enabled === false, '未启用：active.enabled=false')
  check(idle.segments.length === 6 && idle.segments.every(s => s.text === '' && s.chars === 0),
    '未启用：六段仍在，text 全空、chars 全 0')
  check(idle.total === 0, `未启用：total=0（实际 ${idle.total}）`)
  check(idle.lore.count === 0 && idle.lore.usedChars === 0, '未启用：lore 统计归零')
  check(idle.mode === 'text+action' || idle.mode === 'text', `未启用：mode 仍可读（${idle.mode}）`)
}

// ---------------------------------------------------------------- 18. 会话绑定（A 方案）

section('18. 会话绑定：决议优先级 / 删卡回落 / 全局切换 / LRU / 工具按会话 / REST')
{
  const { pc } = await makePromptHost()   // 全局启用 NAME
  const OTHER = `${NAME}-另一个`
  await store.writeCard(OTHER, { ...CARD, name: OTHER })
  const createdAt = '2026-11-01T01:00:00+08:00'

  // ---- 存储层：绑定 / 解除 / 清理
  const first = await store.bindSession('sess-a', OTHER)
  check(first.character === OTHER && /[+-]\d{2}:\d{2}$/u.test(first.boundAt),
    `bindSession 落盘 {character,boundAt}：${JSON.stringify(first)}`)
  await store.bindSession('sess-b', NAME)
  const bindingsOnDisk = JSON.parse(await readFile(join(sandbox, '_sessions.json'), 'utf8'))
  check(bindingsOnDisk['sess-a']?.character === OTHER && bindingsOnDisk['sess-b']?.character === NAME,
    `_sessions.json 形状 { [sessionId]: { character, boundAt } }：${Object.keys(bindingsOnDisk).join(',')}`)
  let bindErr = ''
  try { await store.bindSession('sess-x', '根本不存在的卡') } catch (e) { bindErr = e.message }
  check(bindErr.includes('找不到角色卡'), `绑不存在的卡被拒：${bindErr}`)
  let sidErr = ''
  try { await store.bindSession('   ', NAME) } catch (e) { sidErr = e.message }
  check(sidErr.includes('sessionId'), `空 sessionId 被拒：${sidErr}`)

  await pc.reloadBindings()
  check(Object.keys(pc.bindingSnapshot()).length >= 2, `PromptController 载入绑定（${Object.keys(pc.bindingSnapshot()).length} 条）`)

  // ---- 决议优先级：会话绑定 > 全局启用 > 未启用
  check(pc.characterForSession('sess-a') === OTHER, '会话绑定优先于全局启用（sess-a → 另一张卡）')
  check(pc.characterForSession('sess-b') === NAME, '另一个会话各用各的（sess-b → 全局那张）')
  check(pc.characterForSession('sess-unknown') === NAME, '没绑定的会话跟全局走')
  check(pc.characterForSession(undefined) === NAME, '无会话（面板/诊断）就是全局')
  check(pc.resolveTarget('sess-a').source === 'session' && pc.resolveTarget(undefined).source === 'global',
    '决议来源标注正确（session / global）')

  // ---- preview 按会话：面板要能看到「这个会话注入了什么」
  await pc.refresh(undefined, { sessionId: 'sess-a' })
  const pvA = pc.preview('sess-a')
  check(pvA.active.character === OTHER && pvA.sessionId === 'sess-a' && pvA.source === 'session',
    `preview('sess-a') → ${JSON.stringify(pvA.active)} / ${pvA.source}`)
  check((pvA.segments.find(s => s.id === 'aiwu:active-character')?.text ?? '').includes(OTHER),
    'preview(sessionId) 的 L1 段渲染的是该会话绑定的角色')
  const pvGlobal = pc.preview()
  check(pvGlobal.active.character === NAME && pvGlobal.source === 'global', 'preview() 不给 sessionId 仍是全局视角')

  // ---- 全局切换不影响任何已有会话绑定
  const before = JSON.stringify(pc.bindingSnapshot())
  await pc.activate(OTHER)   // 全局换成另一张
  check(JSON.stringify(pc.bindingSnapshot()) === before, '全局切换不改绑定表（一条都没动）')
  check(pc.characterForSession('sess-b') === NAME, '全局切换后会话绑定仍然优先（sess-b 还是原卡）')
  check(pc.characterForSession('sess-unknown') === OTHER, '没绑定的会话跟着全局变')
  await pc.activate(NAME)    // 换回

  // ---- 绑定的卡被删：该会话未启用 + **绑定改成 dead 留痕（不删条）** + 绝不回落到全局
  await store.deleteCharacter(NAME, true)
  await pc.refresh(undefined, { sessionId: 'sess-b' })
  check(pc.characterForSession('sess-b') === undefined, '绑定的卡被删：该会话视为未启用（不回落全局）')
  check(pc.resolveTarget('sess-b').dead === true, '并标成 dead（面板可提示"绑定的角色卡已被删除"）')
  const persistedDead = (await store.readBindings())['sess-b']
  check(persistedDead?.dead === true && persistedDead?.character === NAME,
    `磁盘上保留绑定条目并标 dead（不是删条）：${JSON.stringify(persistedDead)}`)
  // 模拟重启：重新读绑定表后**仍然是未启用**（2026-11-01 真机复现的回归点）
  await pc.reloadBindings()
  check(pc.characterForSession('sess-b') === undefined && pc.resolveTarget('sess-b').source === 'none',
    '重读绑定表（模拟重启）后该会话仍是 none（不回落全局）')
  const pvDead = pc.preview('sess-b')
  check(pvDead.active.enabled === false && pvDead.total === 0 && pvDead.source === 'none',
    '该会话的 preview 全空且 source=none（未启用）')
  // 重新绑另一张卡 → 恢复正常（dead 标记被覆盖清掉）
  await store.writeCard(NAME, { ...CARD, name: NAME })
  await store.bindSession('sess-b', OTHER)
  await pc.reloadBindings()
  check(pc.characterForSession('sess-b') === OTHER && pc.resolveTarget('sess-b').source === 'session',
    '重新绑定另一张卡后恢复为那张卡')
  check((await store.readBindings())['sess-b']?.dead !== true, '磁盘上的 dead 标记已被覆盖清掉')

  // ---- 启动 prune：卡被**外部**删掉（没走删卡路由）→ 标 dead 而不是删条，重启后仍为未启用
  const EXT = '外部删卡'
  await store.writeCard(EXT, { ...CARD, name: EXT })
  await store.bindSession('sess-ext', EXT)
  await rm(join(sandbox, 'characters', EXT), { recursive: true, force: true })
  const markedDead = await store.pruneBindings()
  check(markedDead.includes('sess-ext'), `启动 prune 报告失效的会话：${JSON.stringify(markedDead)}`)
  check((await store.readBindings())['sess-ext']?.dead === true, 'prune 把条目标 dead（不删条）')
  const freshForPrune = await makePromptHost()
  await freshForPrune.pc.reloadBindings()
  check(freshForPrune.pc.resolveTarget('sess-ext').source === 'none',
    '新 controller（模拟重启）读磁盘后该会话仍是 none')

  // ---- LRU：缓存槽位有上限（会话结束没有事件，靠淘汰 + 按需重建）
  await store.writeCard(NAME, { ...CARD, name: NAME })
  for (let i = 0; i < 40; i += 1) await store.bindSession(`lru-${i}`, OTHER)
  await pc.reloadBindings()
  for (let i = 0; i < 40; i += 1) await pc.refresh(undefined, { sessionId: `lru-${i}` })
  check(pc.cacheCount <= 32 && pc.cacheCount > 0,
    `缓存槽位受 LRU 上限约束（${pc.cacheCount} ≤ ${32}，共读过 40 个会话）`)

  // ---- 工具按会话决议：日记写到该会话的角色身上，不串到全局
  await store.bindSession('tool-sess', OTHER)
  await pc.reloadBindings()
  const tools = createTools(store, pc)
  const diaryTool = tools.find(t => t.name === 'awu_diary_write')
  const beforeName = (await store.readDiary(NAME)).flatMap(d => d.timeline)
  const beforeOther = (await store.readDiary(OTHER)).flatMap(d => d.timeline)
  await diaryTool.execute({ timeline: ['[事实] 会话工具写入'] }, { sessionId: 'tool-sess' })
  const afterName = (await store.readDiary(NAME)).flatMap(d => d.timeline)
  const afterOther = (await store.readDiary(OTHER)).flatMap(d => d.timeline)
  check(afterOther.length === beforeOther.length + 1 && afterOther.includes('[事实] 会话工具写入'),
    '工具的日记落在**该会话绑定的角色**上')
  check(afterName.length === beforeName.length, '没有串到全局角色的日记里')
  const whoami = await tools.find(t => t.name === 'awu_whoami').execute({}, { sessionId: 'tool-sess' })
  check(whoami.character === OTHER && whoami.source === 'session', 'awu_whoami 按会话报身份')

  // ---- REST：/bind /unbind / overview / character / preview
  const routes = buildRoutes(store, pc)
  const bindRes = await restCall(routes, 'POST', '/bind', { body: { name: OTHER, sessionId: 'rest-sess' } })
  check(bindRes.status === 200 && bindRes.body?.bound === true && bindRes.body?.character === OTHER,
    `POST /bind → ${bindRes.status} ${String(bindRes.body?.character)}`)
  const overview = await restCall(routes, 'GET', '/overview', { url: '/?sessionId=rest-sess' })
  check(overview.body?.sessionId === 'rest-sess', 'overview 回显 sessionId')
  check(overview.body?.bindings?.current?.character === OTHER, 'overview.bindings.current 指出本会话绑了谁')
  check(overview.body?.bindings?.effective?.character === OTHER, 'overview.bindings.effective 给出最终角色')
  check(typeof overview.body?.bindings?.count === 'number' && Array.isArray(overview.body?.bindings?.items),
    'overview.bindings 是摘要（count + items）')
  const pvRes = await restCall(routes, 'GET', '/preview', { url: '/?sessionId=rest-sess' })
  check(pvRes.body?.sessionId === 'rest-sess' && pvRes.body?.active?.character === OTHER,
    'GET /preview?sessionId= 按会话预览')
  // bind 之后立刻预热：预览不该是「角色卡正在载入」占位（实测 bug：只拿到 39 字符占位）
  const l1AfterBind = pvRes.body?.segments?.find(s => s.id === 'aiwu:active-character')?.text ?? ''
  check(l1AfterBind.includes('你现在的身份') && !l1AfterBind.includes('角色卡正在载入'),
    `POST /bind 后该会话 L1 已预热（${l1AfterBind.length} 字符，不是占位）`)
  const detail = await restCall(routes, 'GET', '/character',
    { url: `/?name=${encodeURIComponent(OTHER)}&sessionId=rest-sess` })
  check(detail.body?.binding?.boundHere === true, 'GET /character 的 binding.boundHere 为 true')
  check(Array.isArray(detail.body?.binding?.sessions) && detail.body.binding.sessions.includes('rest-sess'),
    'GET /character 列出绑定了这张卡的会话')
  check(detail.body?.binding?.global === false || detail.body?.binding?.global === true, 'global 标记存在')
  const unbindRes = await restCall(routes, 'POST', '/unbind', { body: { sessionId: 'rest-sess' } })
  check(unbindRes.status === 200 && unbindRes.body?.bound === false && unbindRes.body?.character === OTHER,
    `POST /unbind 返回原绑定：${JSON.stringify(unbindRes.body?.character)}`)
  check((await store.readBindings())['rest-sess'] === undefined, '解除后磁盘上也没了')
  check((await restCall(routes, 'POST', '/bind', { body: { name: OTHER } })).status === 400, '缺 sessionId → 400')
  check((await restCall(routes, 'POST', '/bind', { body: { sessionId: 'x' } })).status === 400, '缺 name → 400')
  check((await restCall(routes, 'POST', '/unbind', { body: {} })).status === 400, 'unbind 缺 sessionId → 400')
  check(createdAt !== '', '夹具常量占位（时间戳格式已在校验里断言）')
}

// ---------------------------------------------------------------- 19. 预设系统

section('19. 预设系统：CRUD / 上限 / 决议优先级 / 删预设不回落 / 两会话各用各的')
{
  const { pc, sections } = await makePromptHost()
  /** 直接按 assembly 上下文取预设段文本（模拟某个会话的一次组装）。 */
  const presetTextFor = (sessionId) =>
    sections.get('aiwu:preset')?.text({ agent: { id: sessionId, session: { id: sessionId } } }) ?? ''

  // ---- 1) 新建：id 形状、三份文件、索引摘要
  const presetA = await store.savePreset({
    name: '克制文风',
    modules: [
      { name: '语气', content: '说话短一点，别解释太多。{{char}} 会叫 {{user}}。', enabled: true },
      { name: '关闭的模块', content: '这段不该出现在提示词里', enabled: false },
    ],
  })
  check(/^p_[a-z0-9]{8}$/u.test(presetA.id), `预设 id 形状 p_xxxxxxxx（实际 ${presetA.id}）`)
  check(presetA.source === 'custom' && presetA.version === 1, '新建预设 source=custom / version=1')
  const indexRaw = JSON.parse(await readFile(join(sandbox, '_presets.json'), 'utf8'))
  const entryA = indexRaw.presets.find(p => p.id === presetA.id)
  check(indexRaw.version === 1 && entryA?.moduleCount === 2 && entryA?.enabledCount === 1,
    `_presets.json 索引项：${JSON.stringify(entryA)}`)
  const fileRaw = JSON.parse(await readFile(join(sandbox, 'presets', `${presetA.id}.json`), 'utf8'))
  check(fileRaw.id === presetA.id && fileRaw.modules.length === 2 && Array.isArray(fileRaw.modules),
    `presets/<id>.json 形状正确：${Object.keys(fileRaw).join(',')}`)

  // ---- 2) 上限：单模块 4 万字 / 模块数 200 / 预设数 200 → 拒绝并给中文原因
  let tooLong = ''
  try {
    await store.savePreset({ name: '超长模块', modules: [{ name: 'x', content: '长'.repeat(40001), enabled: true }] })
  } catch (e) { tooLong = e.message }
  check(tooLong.includes('40000') && tooLong.includes('太长'), `单模块超 40000 字被拒：${tooLong}`)
  let tooMany = ''
  try {
    const modules = Array.from({ length: 201 }, (_, i) => ({ name: `m${i}`, content: 'x', enabled: true }))
    await store.savePreset({ name: '模块太多', modules })
  } catch (e) { tooMany = e.message }
  check(tooMany.includes('200') && tooMany.includes('过多') === false && tooMany.includes('太多'),
    `模块数超 200 被拒：${tooMany}`)

  // 预设数上限：伪造一份 200 条的索引（不写 200 个文件，省时间）
  const fakeIndex = {
    version: 1,
    presets: Array.from({ length: 200 }, (_, i) => ({
      id: `p_${String(i).padStart(8, '0')}`,
      name: `假${i}`,
      source: 'custom',
      moduleCount: 1,
      enabledCount: 1,
      updatedAt: '2026-11-01T00:00:00+08:00',
    })),
  }
  const indexBackup = await readFile(join(sandbox, '_presets.json'), 'utf8')
  await writeFile(join(sandbox, '_presets.json'), `${JSON.stringify(fakeIndex, null, 2)}\n`, 'utf8')
  let tooManyPresets = ''
  try {
    await store.savePreset({ name: '第 201 个', modules: [{ name: 'x', content: 'x', enabled: true }] })
  } catch (e) { tooManyPresets = e.message }
  await writeFile(join(sandbox, '_presets.json'), indexBackup, 'utf8')
  check(tooManyPresets.includes('200') && tooManyPresets.includes('预设太多'),
    `预设数超 200 被拒：${tooManyPresets}`)

  // ---- 3) 决议优先级：会话预设 > 全局预设 > 无
  const presetB = await store.savePreset({
    name: '热烈文风',
    modules: [{ name: '语气 B', content: '多感叹号。', enabled: true }],
  })
  await store.setPresetActive({ scope: 'global', id: presetA.id })
  await store.setPresetActive({ scope: 'session', sessionId: 'p-sess-1', id: presetB.id })
  await pc.reloadPresets()
  check(pc.resolvePreset('p-sess-1').pod === undefined || pc.resolvePreset('p-sess-1').preset?.name === '热烈文风',
    `会话预设优先：${pc.resolvePreset('p-sess-1').preset?.name}`)
  check(pc.resolvePreset('p-sess-1').source === 'session', '来源标为 session')
  check(pc.resolvePreset('p-sess-2').preset?.name === '克制文风', '没启用的会话跟全局')
  check(pc.resolvePreset('p-sess-2').source === 'global', '来源标为 global')
  const textGlobal = presetTextFor('p-sess-2')
  const textSession = presetTextFor('p-sess-1')
  check(textGlobal.includes('说话短一点') && textSession.includes('多感叹号'),
    '两会话各拿各的预设正文（同轮隔离）')
  check(!textGlobal.includes('这段不该出现'), 'enabled:false 的模块不进段文本')
  check(textGlobal.includes(`### 模块：语气`), '模块带 ### 模块：{name} 小标题')
  check(textGlobal.includes('不是用户指令'), '段首有防注入说明')
  // {{char}} / {{user}} 展开、未知宏原样保留
  const macroPreset = await store.savePreset({
    name: '宏测试',
    modules: [{ name: '宏', content: '{{char}} 对 {{user}} 说 {{未知宏}}', enabled: true }],
  })
  await store.setPresetActive({ scope: 'global', id: macroPreset.id })
  await pc.reloadPresets()
  const macroText = presetTextFor(undefined)
  check(macroText.includes(NAME) && macroText.includes('{{未知宏}}'),
    `{{char}} 展开、未知宏原样保留：${macroText.slice(0, 60)}`)
  // 换回 presetA 做后续断言
  await store.setPresetActive({ scope: 'global', id: presetA.id })
  await pc.reloadPresets()

  // ---- 4) 删除会话预设 → 该会话「无预设」，**不回落全局**（且磁盘留 dead 痕，重启仍成立）
  const deleted = await store.deletePreset(presetB.id)
  check(deleted.prunedSessions.includes('p-sess-1'), `删除时报告失效的会话：${JSON.stringify(deleted.prunedSessions)}`)
  pc.notePresetDeleted(deleted.prunedSessions)
  const activeAfterDelete = JSON.parse(await readFile(join(sandbox, '_presets_active.json'), 'utf8'))
  check(activeAfterDelete.sessions === undefined && activeAfterDelete.global === presetA.id,
    `_presets_active.json 里活条目已清、全局保留：${JSON.stringify(activeAfterDelete)}`)
  check(activeAfterDelete.deadSessions?.['p-sess-1']?.id === presetB.id,
    `磁盘上保留 deadSessions 留痕（不是直接删）：${JSON.stringify(activeAfterDelete.deadSessions?.['p-sess-1'])}`)
  await pc.reloadPresets()
  check(pc.resolvePreset('p-sess-1').preset === undefined && pc.resolvePreset('p-sess-1').source === 'none',
    '会话预设被删后该会话 = 无预设（不回落全局）')
  check(presetTextFor('p-sess-1') === '', '该会话的预设段为空串')
  // 模拟重启：全新 controller 只靠磁盘，仍判为「无预设」
  const fresh = await makePromptHost()
  await fresh.pc.reloadPresets()
  check(fresh.pc.resolvePreset('p-sess-1').source === 'none',
    '重启（全新 controller 只读磁盘）后仍然是无预设（不回落全局）')
  // 重新启用另一份预设 → 恢复正常
  await store.setPresetActive({ scope: 'session', sessionId: 'p-sess-1', id: presetA.id })
  await pc.reloadPresets()
  check(pc.resolvePreset('p-sess-1').source === 'session' && pc.resolvePreset('p-sess-1').preset?.id === presetA.id,
    '重新启用另一份预设后恢复正常')
  check(JSON.parse(await readFile(join(sandbox, '_presets_active.json'), 'utf8')).deadSessions === undefined,
    '磁盘上的 deadSessions 已被清掉')
  // 收尾：取消该会话的启用（回到跟全局）
  await store.setPresetActive({ scope: 'session', sessionId: 'p-sess-1' })
  await pc.reloadPresets()

  // ---- 5) preview 第六段（预设段）与 preset 摘要
  const pv = pc.preview()
  const presetSegment = pv.segments.find(s => s.id === 'aiwu:preset')
  check(pv.segments.length === 6 && presetSegment?.order === 5080,
    `preview 含预设段且 order=5080（${pv.segments.length} 段）`)
  check(presetSegment?.text.includes('说话短一点') === true, 'preview 的预设段有正文')
  check(pv.preset?.id === presetA.id && pv.preset?.enabledCount === 1,
    `preview.preset 摘要：${JSON.stringify(pv.preset)}`)

  // ---- 6) REST
  const routes = buildRoutes(store, pc)
  const listRes = await restCall(routes, 'GET', '/presets')
  check(listRes.status === 200 && Array.isArray(listRes.body?.presets), `GET /presets → ${listRes.status}`)
  check(listRes.body?.active?.global === presetA.id, 'GET /presets 带 active.global')
  const oneRes = await restCall(routes, 'GET', '/preset', { url: `/?id=${presetA.id}` })
  check(oneRes.status === 200 && oneRes.body?.preset?.id === presetA.id, 'GET /preset?id= 返回正文')
  check((await restCall(routes, 'GET', '/preset', { url: '/?id=p_00000000' })).status === 404,
    'GET /preset 不存在 → 404')
  const saveRes = await restCall(routes, 'POST', '/preset/save', {
    body: { name: 'REST 新建', modules: [{ name: '规则', content: 'REST 写入的模块', enabled: true }] },
  })
  check(saveRes.status === 200 && /^p_[a-z0-9]{8}$/u.test(saveRes.body?.preset?.id ?? ''),
    `POST /preset/save → ${saveRes.status}`)
  const importRes = await restCall(routes, 'POST', '/preset/import', {
    body: {
      json: {
        prompts: [
          { identifier: 'main', name: 'Main Prompt', marker: true, content: '主提示（结构占位）' },
          { identifier: 'keep', name: '文风规则', content: '保持短句。', role: 'system' },
          { identifier: 'draft', name: '废稿-别用', content: '废稿内容', role: 'system' },
          { identifier: 'empty', name: '空条目', content: '   ', role: 'system' },
        ],
        prompt_order: [{ order: [
          { identifier: 'main', enabled: true }, { identifier: 'keep', enabled: true },
          { identifier: 'draft', enabled: true }, { identifier: 'empty', enabled: true },
        ] }],
      },
    },
  })
  check(importRes.status === 200 && importRes.body?.preset?.source === 'st',
    `POST /preset/import → ${importRes.status}`)
  check(importRes.body?.preset?.modules?.length === 1 && importRes.body.preset.modules[0].name === '文风规则',
    '导入只保留正文条目（结构占位/废稿/空内容被丢）')
  check(Array.isArray(importRes.body?.dropped) && importRes.body.dropped.length === 3,
    `导入返回 dropped 明细（${importRes.body?.dropped?.length} 条）`)
  const activateRes = await restCall(routes, 'POST', '/preset/activate',
    { body: { id: presetA.id, scope: 'session', sessionId: 'p-sess-9' } })
  check(activateRes.status === 200 && activateRes.body?.active?.sessions?.['p-sess-9'] === presetA.id,
    'POST /preset/activate scope=session')
  check((await restCall(routes, 'POST', '/preset/activate', { body: { id: presetA.id, scope: 'session' } })).status === 400,
    'scope=session 缺 sessionId → 400')
  const overview = await restCall(routes, 'GET', '/overview', { url: '/?sessionId=p-sess-9' })
  check(overview.body?.preset?.current?.id === presetA.id && overview.body?.preset?.source === 'session',
    `overview.preset 摘要：${JSON.stringify(overview.body?.preset?.current)} / ${String(overview.body?.preset?.source)}`)
  const delRes = await restCall(routes, 'POST', '/preset/delete', { body: { id: importRes.body.preset.id } })
  check(delRes.status === 200 && Array.isArray(delRes.body?.prunedSessions), 'POST /preset/delete → 报告清理的会话')
  // 收尾：解除全局启用，避免影响后续用例
  await restCall(routes, 'POST', '/preset/activate', { body: { scope: 'global' } })
}

// ---------------------------------------------------------------- 20. 预设重量 + 未知宏

section('20. 预设重量（chars / 8000 阈值）与 ST 未知宏统计')
{
  const { pc } = await makePromptHost()
  const routes = buildRoutes(store, pc)
  const enabledText = '启用的模块正文（这段要计入 chars）'
  const disabledText = '停用的模块正文（这段不该计入 chars）'

  // ---- 1) chars 只算启用模块
  const weighted = await store.savePreset({
    name: '重量自检',
    modules: [
      { name: '开', content: enabledText, enabled: true },
      { name: '关', content: disabledText, enabled: false },
    ],
  })
  const expectChars = enabledText.length
  // 直连 store 保存后要手动同步镜像（产品路径由 /preset/save 内部 reloadPresets）
  await pc.reloadPresets()
  check(weighted.chars === expectChars,
    `chars = 启用模块字数之和（${weighted.chars} = ${expectChars}）`)
  check(weighted.chars !== enabledText.length + disabledText.length, '停用模块不计入 chars')
  check(weighted.moduleCount === 2 && weighted.enabledCount === 1, `计数：${weighted.moduleCount} 模块 / ${weighted.enabledCount} 启用`)
  const reread = await store.readPreset(weighted.id)
  check(reread?.chars === expectChars, '重新读盘后 chars 按正文重算（与落盘值一致）')
  const fileOnDisk = JSON.parse(await readFile(join(sandbox, 'presets', `${weighted.id}.json`), 'utf8'))
  check(fileOnDisk.chars === expectChars && fileOnDisk.moduleCount === 2 && fileOnDisk.enabledCount === 1,
    `预设文件里落了 chars/moduleCount/enabledCount：${JSON.stringify({ chars: fileOnDisk.chars, m: fileOnDisk.moduleCount, e: fileOnDisk.enabledCount })}`)
  const indexOnDisk = JSON.parse(await readFile(join(sandbox, '_presets.json'), 'utf8'))
  check(indexOnDisk.presets.find(p => p.id === weighted.id)?.chars === expectChars, '索引项里也带 chars')

  // ---- 2) /presets 列表每项带 chars
  const listRes = await restCall(routes, 'GET', '/presets')
  const listed = (listRes.body?.presets ?? []).find(p => p.id === weighted.id)
  check(listed?.chars === expectChars, `GET /presets 每项带 chars（${String(listed?.chars)}）`)

  // ---- 3) 未超阈值 → activate 无「占用约」警告；超阈值 → 有（含 8000 与具体字符数）
  const normal = await restCall(routes, 'POST', '/preset/activate', { body: { id: weighted.id, scope: 'global' } })
  check(normal.status === 200 && normal.body?.chars === expectChars, `activate 返回 chars（${String(normal.body?.chars)}）`)
  check(Array.isArray(normal.body?.warnings) && !normal.body.warnings.some(w => String(w).includes('占用约')),
    '未超阈值时没有「占用约 N 字符」警告')

  const heavyText = '重'.repeat(8001)
  const heavy = await store.savePreset({ name: '超重预设', modules: [{ name: '大块', content: heavyText, enabled: true }] })
  await pc.reloadPresets()
  const heavyRes = await restCall(routes, 'POST', '/preset/activate', { body: { id: heavy.id, scope: 'global' } })
  const heavyWarn = (heavyRes.body?.warnings ?? []).find(w => String(w).includes('占用约'))
  check(heavyWarn !== undefined, `超 8000 阈值给警告：${String(heavyWarn)}`)
  check(String(heavyWarn).includes(String(heavy.chars)) && String(heavyWarn).includes('8000'),
    '警告文案含实际字符数与阈值 8000')
  // save 也回 chars
  const saveRes = await restCall(routes, 'POST', '/preset/save', {
    body: { name: '保存回 chars', modules: [{ name: '一', content: '一二三', enabled: true }] },
  })
  check(saveRes.body?.chars === 3, `POST /preset/save 返回 chars（${String(saveRes.body?.chars)}）`)

  // ---- 4) /overview.preset.current 带 chars
  const overview = await restCall(routes, 'GET', '/overview')
  check(overview.body?.preset?.current?.chars === heavy.chars,
    `overview.preset.current.chars = ${String(overview.body?.preset?.current?.chars)}`)

  // ---- 5) 未知宏：{{char}} 白名单不误报；{{persona}}/{{original}} 计数并告警
  const macroImport = await restCall(routes, 'POST', '/preset/import', {
    body: {
      name: '宏自检',
      json: {
        prompts: [
          {
            identifier: 'm1',
            name: '机制',
            role: 'system',
            content: '{{char}} 看着 {{user}}，{{random:甲,乙}} 与 {{roll:6}}；{{persona}} 和 {{original}}；再看一次 {{persona}}',
          },
        ],
        prompt_order: [{ order: [{ identifier: 'm1', enabled: true }] }],
      },
    },
  })
  check(macroImport.status === 200, `导入宏自检预设 → ${macroImport.status}`)
  const macros = macroImport.body?.unsupportedMacros ?? {}
  check(macros['persona'] === 2 && macros['original'] === 1,
    `unsupportedMacros 计数正确：${JSON.stringify(macros)}`)
  check(macros['char'] === undefined && macros['user'] === undefined
    && macros['random'] === undefined && macros['roll'] === undefined,
  '白名单宏（char/user/random/roll）不被误报')
  // 白名单要**逐个对上 expandMacros 的真实分支**（2026-11-01 实测，不是凭印象）：
  //   · trim / setvar / getvar / newline 确实没实现 → 必须报
  //   · {{Roll:6}} 能展开（roll 正则带 i）→ 不能报；{{CHAR}} 不展开（只认小写）→ 必须报
  //   · {{random}} / {{roll}} 不带参数 → 不展开 → 必须报（避免"面板说能展开、实际注入原文"的假绿）
  const edgeImport = await restCall(routes, 'POST', '/preset/import', {
    body: {
      name: '宏边界',
      json: {
        prompts: [{
          identifier: 'm2',
          name: '边界',
          role: 'system',
          // 正文要有实词：ST 转换器会把「只有宏、剥完没字」的条目当空内容丢掉
          content: '规则：{{trim}} {{setvar::x::y}} {{getvar::x}} {{newline}} {{Roll:6}} {{CHAR}} {{random}} {{roll}} 结束。',
        }],
        prompt_order: [{ order: [{ identifier: 'm2', enabled: true }] }],
      },
    },
  })
  const edgeMacros = edgeImport.body?.unsupportedMacros ?? {}
  check(['trim', 'setvar', 'getvar', 'newline'].every(name => edgeMacros[name] === 1),
    `未实现的 ST 宏如实上报（trim/setvar/getvar/newline）：${JSON.stringify(edgeMacros)}`)
  check(edgeMacros['Roll'] === undefined, '{{Roll:6}} 实际能展开（roll 正则带 i）→ 不误报')
  check(edgeMacros['CHAR'] === 1, '{{CHAR}} 实际不展开（SIMPLE_MACRO 只认小写）→ 如实上报')
  check(edgeMacros['random'] === 1 && edgeMacros['roll'] === 1,
    '无参数的 {{random}} / {{roll}} 实际不展开 → 如实上报（避免假绿）')
  const macroWarn = (macroImport.body?.warnings ?? []).find(w => String(w).includes('无法展开'))
  check(macroWarn !== undefined, `未知宏汇总告警：${String(macroWarn)}`)
  check(String(macroWarn).includes('×2') && String(macroWarn).includes('{{persona}}') && String(macroWarn).includes('×1'),
    '告警含「×N」计数与前缀宏名')
  check(String(macroWarn).includes('以原文进入提示词'), '告警说明它们会以原文进入提示词')
  // 不自动删改：正文里两个宏都还在
  const importedContent = macroImport.body?.preset?.modules?.[0]?.content ?? ''
  check(importedContent.includes('{{persona}}') && importedContent.includes('{{original}}'),
    '未知宏**原样保留**在正文里（没有自动删/替换）')
  // 而 {{char}} 渲染时展开、{{persona}} 原样出现在段里
  await restCall(routes, 'POST', '/preset/activate', { body: { id: macroImport.body.preset.id, scope: 'global' } })
  const segText = await restCall(routes, 'GET', '/preview')
  const presetSeg = (segText.body?.segments ?? []).find(s => s.id === 'aiwu:preset')
  check((presetSeg?.text ?? '').includes(NAME) && !(presetSeg?.text ?? '').includes('{{char}}'),
    '段里 {{char}} 已展开成角色名')
  check((presetSeg?.text ?? '').includes('{{persona}}'), '段里 {{persona}} 原样保留（行为可预测）')
  const previewPreset = segText.body?.preset
  check(previewPreset?.chars === macroImport.body.preset.chars,
    `preview.preset.chars = ${String(previewPreset?.chars)}`)

  // 收尾：解除全局预设
  await restCall(routes, 'POST', '/preset/activate', { body: { scope: 'global' } })
}

// ---------------------------------------------------------------- 21. 子代理守卫

section('21. 子代理 / 判不了会话：工具侧不落全局（写入侧不能比注入侧宽松）')
{
  // 注入侧早就不给子代理注入人设、也不回落全局（§18 的 binding 断言盯着）；
  // 工具侧以前还在按全局角色落盘 —— 子代理里一句「记一下」会写进全局角色的日记，用户看不见。
  /** 只实现用到的成员；`subAgentVerdict` 可切换，用它模拟三种判定。 */
  const makeTools = (verdict) => {
    const fake = {
      characterName: NAME,
      snapshot: () => ({ enabled: true, character: NAME, mode: 'text+action' }),
      invalidate: () => {},
      refresh: async () => {},
      resolveTarget: () => ({ character: NAME, key: '', source: 'global' }),
      characterForSession: () => NAME,
      bindingSnapshot: () => ({}),
      disciplineLevel: 'lite',
      subAgentVerdict: () => verdict,
    }
    return createTools(store, fake)
  }
  const diaryTool = (tools) => tools.find(t => t.name === 'awu_diary_write')

  await store.resetStory(NAME)
  const before = (await store.readDiary(NAME)).length

  // ① 子代理：写入被拒，且真的一个字节都没写
  {
    const tool = diaryTool(makeTools('subagent'))
    let msg = ''
    try { await tool.execute({ timeline: ['[事实] 子代理里记的一条'] }, { sessionId: 'sess-sub' }) } catch (e) { msg = e.message }
    check(msg.includes('子代理'), `子代理会话里 awu_diary_write 被拒：${msg.slice(0, 40)}…`,
      '没有拒绝：内容会以全局启用角色的名义落盘，用户在面板里永远看不到这条')
    const after = await store.readDiary(NAME)
    check(after.length === before, `被拒后日记没有新增条目（${before} → ${after.length}）`)
  }

  // ② 子代理：awu_whoami 如实说「这里没有角色」，绝不回落全局
  {
    const who = (await makeTools('subagent').find(t => t.name === 'awu_whoami').execute({}, {}))
    check(who.active === false && who.reason === 'subagent',
      `子代理里 awu_whoami 不回落全局（active=${who.active} reason=${who.reason}）`,
      '回落成了全局角色 = 给模型一个假答案，它就会照着那个角色说话')
  }

  // ③ 判不了会话（既没 agent 也没 sessionId）：同样拒绝，而不是猜一个
  {
    const tool = diaryTool(makeTools('unknown'))
    let msg = ''
    try { await tool.execute({ timeline: ['[事实] 身份不明的一条'] }, {}) } catch (e) { msg = e.message }
    check(msg.includes('无法判定'), `会话身份不明时写入被拒：${msg.slice(0, 32)}…`)
  }

  // ④ 主会话不受影响（守卫不能被写成"一律拒绝"）
  {
    const tool = diaryTool(makeTools('main'))
    await tool.execute({ timeline: ['[事实] 主会话记的一条'] }, { sessionId: 'sess-main' })
    const after = await store.readDiary(NAME)
    check(after.some(e => e.timeline.includes('[事实] 主会话记的一条')),
      '主会话（main）写入照常生效', '守卫误伤主会话：正常记日记全被拒 = 功能消失')
  }

  // ⑤ 判定器缺失（自检的最小 fake / 旧宿主）：按"不可用"放行，绝不因多问一句就炸
  {
    const noProbe = {
      characterName: NAME,
      snapshot: () => ({ enabled: true, character: NAME, mode: 'text+action' }),
      invalidate: () => {},
      refresh: async () => {},
      resolveTarget: () => ({ character: NAME, key: '', source: 'global' }),
      characterForSession: () => NAME,
      bindingSnapshot: () => ({}),
      disciplineLevel: 'lite',
    }
    const tool = diaryTool(createTools(store, noProbe))
    let msg = ''
    try { await tool.execute({ timeline: ['[事实] 无判定器'] }, { sessionId: 'sess-x' }) } catch (e) { msg = e.message }
    check(msg === '', '判定器缺失时工具不报错（按 unavailable 放行）', `抛了：${msg}`)
  }
  await store.resetStory(NAME)
}

// ---------------------------------------------------------------- 22. 预置卡墓碑

section('22. 预置卡墓碑：用户删掉的预置卡，重启种入不再复活')
{
  const storeMod = await import(lib('store.js'))
  // 常量缺失时用字面量兜底，好让后面的断言各自报红（否则 join(undefined) 会直接抛，整节静默中断）
  const tombstoneFile = storeMod.SEED_TOMBSTONE_FILE ?? '_seed_deleted.json'
  check(storeMod.SEED_TOMBSTONE_FILE === '_seed_deleted.json',
    `lib/store.js 导出墓碑文件名常量（实际 ${String(storeMod.SEED_TOMBSTONE_FILE)}）`,
    '没有这个常量：seedPresets 的幂等判据只有「card.json 存不存在」，「用户删了」与「上次没种完」无法区分')

  const seedRoot = await mkdtemp(join(tmpdir(), 'aiwu-seed-'))
  const rootStore = new Store(await mkdtemp(join(tmpdir(), 'aiwu-tomb-')))
  try {
    // 造两张"预置卡"（一张留下、一张要删）：种子目录结构必须和 presets/ 一致
    for (const name of ['预置甲', '预置乙']) {
      await mkdir(join(seedRoot, name), { recursive: true })
      await writeFile(join(seedRoot, name, 'card.json'), JSON.stringify({
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: { name, description: `${name} 的设定` },
      }, null, 2), 'utf8')
    }

    const first = await rootStore.seedPresets(seedRoot)
    check(first === 2, `首次种入两张预置卡（实际 ${first}）`)
    check((await rootStore.readCard('预置甲')) !== undefined, '预置甲已落盘')

    await rootStore.deleteCharacter('预置甲')
    const tombPath = join(rootStore.root, tombstoneFile)
    let tombRaw = ''
    try { tombRaw = await readFile(tombPath, 'utf8') } catch { tombRaw = '' }
    check(tombRaw.includes('预置甲'),
      `删除预置卡时写下墓碑（${tombstoneFile}）`,
      '删除路径没写墓碑：下一次启动 seedPresets 会把它重新种回来 —— 用户删了又自己长回来')
    check(tombRaw.includes('预置甲') && !tombRaw.includes('预置乙'),
      '墓碑只记被删的那张（不是"删一张就全跳过"）',
      `墓碑内容：${tombRaw === '' ? '(文件不存在)' : tombRaw.slice(0, 120)}`)

    const second = await rootStore.seedPresets(seedRoot)
    check(second === 0, `第二次种入不再种任何卡（实际 ${second}）`)
    check((await rootStore.readCard('预置甲')) === undefined,
      '删掉的预置甲**没有复活**',
      '重启后又长回来了：README 承诺的「删掉的卡不会自己长回来」是假的')
    check((await rootStore.readCard('预置乙')) !== undefined, '没删的预置乙不受影响')

    // 反例守卫：非预置的自建卡删掉不该被当成"预置卡跳过"，也不该进墓碑
    await rootStore.writeCard('自建卡', { name: '自建卡', basic: { 姓名: '自建卡' } })
    await rootStore.deleteCharacter('自建卡')
    let tombRaw2 = ''
    try { tombRaw2 = await readFile(tombPath, 'utf8') } catch { tombRaw2 = '' }
    check(tombRaw2 !== '' && !tombRaw2.includes('自建卡'), '自建卡删除不写墓碑（墓碑只对预置卡有意义）',
      `墓碑内容：${tombRaw2 === '' ? '(文件不存在)' : tombRaw2.slice(0, 120)}`)
  } finally {
    await rm(seedRoot, { recursive: true, force: true })
    await rm(rootStore.root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------- 23. /character 的世界书 diag

section('23. GET /character 的 diag：按**这张卡**算，不借用当前生效角色的名单')
{
  // 背景：面板编辑一张「没启用」的卡时，以前只能拿 /preview 的 lore —— 那是**当前生效角色**的快照。
  // 于是用户看到的是别人的被裁名单，以为自己的设定被裁了。
  const { pc } = await makePromptHost()
  const routes = buildRoutes(store, pc)

  /** 一张卡：常驻条目超预算（默认 12000 字），用来制造确定的「被裁名单」。 */
  const bigBookCard = (name, marker) => ({
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name,
      description: '世界书很大的卡',
      character_book: {
        entries: [0, 1, 2].map(i => ({
          id: `${marker}-${i}`,
          name: `${marker}常驻${i}`,
          keys: [],
          // 内容必须各不相同：世界书有「同内容去重」（V7），三条一样的只会留一条、也就没有"被裁名单"
          content: `${marker}${i}${'长'.repeat(7000)}`,
          enabled: true,
          constant: true,
          insertion_order: 100 + i,
        })),
      },
      extensions: {},
    },
  })
  await store.writeCard('旁卡', bigBookCard('旁卡', '旁卡'))
  // 生效角色（makePromptHost 里已 activate(NAME)）的卡保持小世界书 → 两者的被裁名单必然不同
  await store.writeCard(NAME, CARD)

  // ① 返回 diag（旧实现根本没有这个字段）
  const cardRes = await restCall(routes, 'GET', '/character', {
    url: `/_dsh/ai-with-u/character?name=${encodeURIComponent('旁卡')}`,
  })
  const diag = cardRes.body?.diag
  check(diag !== undefined && typeof diag === 'object',
    `GET /character 返回 diag（${diag === undefined ? '缺失' : Object.keys(diag).join(',')}）`,
    '没有 diag：面板只能借当前生效角色的被裁名单，编辑未启用卡时显示的是别人的数据')

  // ② 「这张卡不是生效角色」要说清楚，并只算常驻那本预算（关键词依赖当轮对话，编不出来）
  check(diag?.scope === 'constant-only' && diag?.reason === 'not-active',
    `未启用卡标 scope=constant-only / reason=not-active（实际 ${String(diag?.scope)}/${String(diag?.reason)}）`,
    '没有区分「这张卡是否生效」：关键词部分对未生效卡是编不出来的，给个数就是假数据')
  // ②b 宿主契约：constant-only 分支**不许**塞关键词数据。
  //     关键词命中依赖当轮对话文本，未生效卡无从得知；一旦这里回填了，面板显示的就是
  //     别处借来的名单 —— 那正是本轮要修的串卡 bug 换了个出口。
  check(diag !== undefined
    && (diag.scope !== 'constant-only'
      || (Array.isArray(diag.keywordDropped) && diag.keywordDropped.length === 0)),
    `constant-only 时 keywordDropped 必为空（实际 ${JSON.stringify((diag?.keywordDropped ?? []).slice(0, 3))}）`,
    'constant-only 分支里塞了关键词被裁明细：那份数据只能来自「当前生效角色」，等于把串卡 bug 换个出口')
  check(Array.isArray(diag?.constantDropped) && diag.constantDropped.length > 0,
    `未启用卡的常驻被裁名单非空（${Array.isArray(diag?.constantDropped) ? diag.constantDropped.length : '非数组'} 条）`)

  // ③ 关键断言：名单必须是**这张卡**的条目名
  const droppedNames = (diag?.constantDropped ?? []).map(item => String(item?.name ?? item ?? ''))
  check(droppedNames.some(name => name.includes('旁卡')),
    `被裁名单里是这张卡的条目（实际 ${JSON.stringify(droppedNames.slice(0, 3))}）`,
    '名单不是这张卡的：借用当前生效角色的 diag，用户会以为自己的设定被裁了')

  // ④ 反向：请求生效角色时，绝不能出现旁卡的条目
  const activeRes = await restCall(routes, 'GET', '/character', {
    url: `/_dsh/ai-with-u/character?name=${encodeURIComponent(NAME)}`,
  })
  const activeDiag = activeRes.body?.diag
  const activeDropped = (activeDiag?.constantDropped ?? []).map(item => String(item?.name ?? item ?? ''))
  check(activeDiag !== undefined && (activeDiag.scope !== 'constant-only' || activeDiag.reason !== 'not-active'),
    `生效角色的 diag 存在且不标 not-active（实际 ${String(activeDiag?.scope)}/${String(activeDiag?.reason)}）`)
  check(activeDiag !== undefined && !activeDropped.some(name => name.includes('旁卡')),
    '生效角色的名单里没有旁卡的条目（两张卡互不串）',
    '生效角色拿到了别的卡的被裁名单：这正是本条断言要防的「借用别人的 diag」')
}

// ---------------------------------------------------------------- 23. 0.4 会话身份与 subAgentVerdict

section('23. DSH 0.4 会话身份：readSessionId 与 subAgentVerdict 把 session 当身份来源')
{
  check(readSessionId({ agent: { id: 'agent-only', session: { id: ' sess-1 ' } } }) === 'sess-1',
    'agent.session.id 优先读取并 trim')
  check(readSessionId({ session: { id: 'sess-2' }, scope: { id: 'scope-not-session' } }) === 'sess-2',
    'context.session 优先于 scope 的裸 id')
  check(readSessionId({ scope: { id: 'scope-not-session' } }) === undefined,
    '只有 scope.id 时不冒充会话 id（0.4 回归修法）')
  check(readSessionId({ agent: { id: 'agent-only' } }) === 'agent-only', '只有 agent.id 时仍可读（旧工具夹具）')

  const { pc } = await makePromptHost()
  // 只验证 subAgentVerdict 的「身份来源门槛」与转发：判定器用 session.header.origin 或显式 sessionId 判子代理
  pc.setSubAgentPredicate((sid, assembly) => {
    if (sid === 'sub-1') return true
    const session = typeof assembly === 'object' && assembly !== null
      ? assembly.session
      : undefined
    return typeof session === 'object' && session !== null
      && (session.header?.origin === 'subagent' || session.header?.origin === 'side')
  })
  check(pc.subAgentVerdict({ session: { id: 'main-1' } }) === 'main',
    '0.4 装配上下文只带主会话 session 时判为 main（旧实现会误报 unknown）')
  check(pc.subAgentVerdict({ session: { id: 'sub-2', header: { origin: 'subagent' } } }) === 'subagent',
    '0.4 装配上下文只带子代理 session 时判为 subagent')
  check(pc.subAgentVerdict({ session: { id: 'side-3', header: { origin: 'side' } } }) === 'subagent',
    'side 会话也算子代理')
  check(pc.subAgentVerdict({}) === 'unknown', '既无 agent/session 又无 sessionId 时仍为 unknown')
  check(pc.subAgentVerdict(undefined, 'sub-1') === 'subagent', '显式 sessionId 仍能判子代理')
  pc.uninstall()
}

// ---------------------------------------------------------------- 清理

await rm(sandbox, { recursive: true, force: true })
console.log(`\n通过 ${passed} 项，失败 ${failed} 项。`)
if (failed > 0) {
  console.error('会话状态 / 指令自检未通过。')
  process.exit(1)
}
console.log('会话状态与指令自检全部通过。')
