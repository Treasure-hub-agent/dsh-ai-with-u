/**
 * 蒸馏全自动自检（临时武装 + `awu_card_save` + 路由）
 *
 * 直接 import 编译产物（lib/*.js），在 mkdtemp 沙箱里跑，不碰用户真实存档。
 *
 * 覆盖（对应 task-8 的验收清单）：
 *   1. 未武装：工具不可见，直接调用被拒（`code: not-armed`），不写盘
 *   2. arm → 工具可见 → save → 落盘是 CCv3 + 索引更新 + **自动 disarm**
 *   3. 保存一次后再调用 → 工具已卸下 / 被拒
 *   4. 重名不带 overwrite → `name-conflict` + 已有卡摘要 + **盘上字节不变**
 *   5. 重名带 overwrite:true → `action: updated`
 *   6. 非法名字（路径分隔符 / `..` / Windows 保留名 / 非法字符 / 超长）→ 报错且不写盘
 *   7. TTL 到期 → 工具自动卸下、状态变 false、再调用被拒
 *   8. 路由：`POST /distill/arm`、`POST /distill/disarm`、`GET /distill/state`，以及方法校验
 *   9. 非法 data → `invalid-data` 且不写盘
 *  10. 端到端：arm → save 一张最小卡 → `readCardView(name)` 能读到
 *
 * 条目偏长口径：§3 的 warnings 断言是 `length > 0`（走过场不行、也不写死数字）——
 * 阈值统一后 `lengthWarnings` 只认 `LORE_ENTRY_SOFT_LIMIT = 4000`（src/tavern.ts 单一真源，
 * LENGTH_LIMITS.loreEntry / CARD_SOFT_LIMITS.bookEntry 都引用它），本文件不做第二份阈值数字。
 *
 * 运行：node scripts/verify-distill.mjs
 */
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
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

const sandbox = await mkdtemp(join(tmpdir(), 'aiwu-distill-verify-'))
process.env['AIWU_STORAGE_ROOT'] = sandbox
console.log(`沙箱存储根：${sandbox}`)

const { Store } = await import(lib('store.js'))
const { DistillArm, DISTILL_ARM_TTL_MS, saveCardFromModel, distillFlowInfo } = await import(lib('distill.js'))
const { createCardSaveTool } = await import(lib('tools.js'))
const { buildRoutes } = await import(lib('web.js'))

const store = new Store(sandbox)

// ---------------------------------------------------------------- 夹具

/** 假工具服务：记录当前"可见"的工具，disposer 负责移除。 */
const makeToolService = () => {
  const registry = new Map()
  return {
    registry,
    register(tool) {
      registry.set(tool.name, tool)
      return () => { registry.delete(tool.name) }
    },
  }
}

/**
 * 造一个 arm + 配套的工具服务。
 *
 * 模拟 index.ts 的**常驻注册**：工具在「插件作用域」注册一次，`mount` 只检查服务就绪，
 * `unmount` 不注销工具（门控在 `arm.armed`）。这正是不再触发 INACTIVE_EFFECT 的关键。
 */
function makeArm(options = {}) {
  const service = options.service ?? makeToolService()
  let clock = options.now ?? Date.parse('2026-10-30T22:00:00+08:00')
  let arm
  const disposers = []
  arm = new DistillArm({
    mount: () => options.toolsReady !== false,
    unmount: () => {},
  }, () => clock)
  if (options.toolsReady !== false) {
    disposers.push(service.register(createCardSaveTool(store, arm)))
  }
  return {
    arm,
    service,
    registry: service.registry,
    advance(ms) { clock += ms },
    now: () => clock,
    dispose() { for (const d of disposers.reverse()) d() },
  }
}

const cardPathOf = (name) => join(sandbox, 'characters', name, 'card.json')
const exists = async (path) => {
  try { await stat(path); return true } catch { return false }
}
const bytesHash = async (path) => createHash('sha256').update(await readFile(path)).digest('hex')
const characterDirs = async () => {
  try {
    return (await readdir(join(sandbox, 'characters'), { withFileTypes: true }))
      .filter(e => e.isDirectory())
      .map(e => e.name)
  } catch { return [] }
}

const MINIMAL = {
  description: '身份：从作品里蒸馏出来的角色',
  personality: '关键词：护短、嘴硬',
  first_mes: '（他抬眼看了看你）回来了。',
}

// ================================================================ 1. 未武装

section('1. 未武装：工具常驻但门控关闭、调用被拒、不写盘')
{
  const { arm, registry } = makeArm()
  check(registry.size === 1 && registry.has('awu_card_save'), '插件作用域内已注册 awu_card_save（常驻）')
  check(arm.snapshot().armed === false, '未武装时 armed=false')

  const tool = registry.get('awu_card_save')
  const result = await tool.execute({ name: '未武装角色', data: MINIMAL }, {})
  check(result.ok === false && result.code === 'not-armed', `直接调用被拒（code=${result.code}）`)
  check(!(await exists(cardPathOf('未武装角色'))), '未武装时没有写盘')
}

// ================================================================ 2. 武装 → 工具可用

section('2. arm → 门控打开（参数 schema / 描述要点）')
{
  const { arm, registry } = makeArm()
  const before = registry.size
  const snapshot = arm.arm()
  check(snapshot.armed === true, 'arm 后 armed=true')
  check(typeof snapshot.expiresAt === 'string' && snapshot.expiresAt !== '', `返回 expiresAt：${snapshot.expiresAt}`)
  check(registry.size === before, `arm 不改变注册数（${before} → ${registry.size}，注册只发生在插件作用域）`)

  const tool = registry.get('awu_card_save')
  check(tool !== undefined, '工具服务里有 awu_card_save')
  check(tool?.parameters?.name?.required === true, '参数 name 必填')
  check(tool?.parameters?.data?.required === true, '参数 data 必填')
  check(tool?.parameters?.data?.additionalProperties === true, 'data 是开放对象（additionalProperties: true）')
  check(tool?.parameters?.overwrite?.type === 'boolean', 'overwrite 是可选布尔')
  check(tool?.description?.includes('只在蒸馏武装期间可用') === true, '描述写明"只在蒸馏武装期间可用"')
  check(tool?.description?.includes('自动失效') === true, '描述写明"保存后自动失效"')
  check(tool?.description?.includes('name-conflict') === true, '描述写了重名怎么处理')

  // 数组类参数一律用 items（本工具没有数组参数，这里断言 schema 里没有历史错法 item）
  const serialized = JSON.stringify(tool?.parameters ?? {})
  check(!serialized.includes('"item"'), '参数 schema 里没有 `item`（历史错法）')
}

// ================================================================ 3. save → 落盘 + 索引 + 自动 disarm

section('3. save → CCv3 落盘 + 索引更新 + 自动 disarm')
{
  const { arm, registry } = makeArm()
  arm.arm()
  const tool = registry.get('awu_card_save')
  const NAME = '蒸馏角色'
  const result = await tool.execute({ name: NAME, data: MINIMAL }, {})
  check(result.ok === true && result.action === 'created', `保存成功（action=${result.action}）`)
  check(result.name === NAME, '返回规范化的名字')
  check(result.stats?.total === 18, `stats.total = ${result.stats?.total}（schema 2 字段契约 18 项）`)
  check(typeof result.stats?.filled === 'number' && result.stats.filled > 0, `stats.filled = ${result.stats?.filled}`)
  check(Array.isArray(result.warnings) && result.warnings.length > 0, `给了 ${result.warnings?.length} 条软警告（不阻断保存）`)

  const raw = JSON.parse(await readFile(cardPathOf(NAME), 'utf8'))
  check(raw.spec === 'chara_card_v3' && raw.spec_version === '3.0', '盘上是 CCv3')
  check(raw.data?.name === NAME, 'data.name 已写成角色名')
  check(raw.data?.description?.includes('蒸馏'), '内容原样落盘')

  const index = await store.readIndex()
  check(index[NAME] !== undefined, '索引已更新（面板列表能读到）')

  check(registry.size === 1, `保存成功后工具仍注册（registry=${registry.size}；只关时间窗）`)
  check(arm.snapshot().armed === false, '保存成功后 armed=false（自动 disarm）')
  check(arm.snapshot().lastSaved?.name === NAME, `lastSaved.name = ${arm.snapshot().lastSaved?.name}`)
}

// ================================================================ 4. 保存一次后再调用被拒

section('4. 保存一次后再调用 → 工具已不可用')
{
  const { arm, registry } = makeArm()
  arm.arm()
  const tool = registry.get('awu_card_save')
  await tool.execute({ name: '一次性角色', data: MINIMAL }, {})
  const before = (await characterDirs()).length
  const again = await tool.execute({ name: '第二张', data: MINIMAL }, {})
  check(again.ok === false && again.code === 'not-armed', `再调用被拒（code=${again.code}）`)
  check((await characterDirs()).length === before, '第二张没有落盘')
}

// ================================================================ 5. 重名冲突

section('5. 重名不带 overwrite → name-conflict + 摘要 + 盘上字节不变')
{
  const NAME = '重名角色'
  await saveCardFromModel(store, { name: NAME, data: MINIMAL })
  const hashBefore = await bytesHash(cardPathOf(NAME))

  const { arm, registry } = makeArm()
  arm.arm()
  const tool = registry.get('awu_card_save')
  const conflict = await tool.execute({
    name: NAME,
    data: { description: '完全不同的新内容', first_mes: '（新的开场）' },
  }, {})
  check(conflict.ok === false && conflict.code === 'name-conflict', `重名被拒（code=${conflict.code}）`)
  check(conflict.existing?.name === NAME, '返回已有卡名字')
  check(typeof conflict.existing?.filled === 'number', `返回已有卡完整度 filled=${conflict.existing?.filled}`)
  check(typeof conflict.existing?.identity === 'string' && conflict.existing.identity !== '', '返回已有卡身份摘要（模型据此决定改名/覆盖）')
  check(String(conflict.error).includes('overwrite'), '错误文案提示可以用 overwrite: true')
  check(await bytesHash(cardPathOf(NAME)) === hashBefore, '**盘上字节完全没变**（拒绝时不写盘）')
  check(arm.snapshot().armed === true, '冲突不算成功，武装仍在（可以改名重试）')

  const overwritten = await tool.execute({
    name: NAME,
    data: { description: '覆盖后的新内容', first_mes: '（覆盖后的开场）' },
    overwrite: true,
  }, {})
  check(overwritten.ok === true && overwritten.action === 'updated', `overwrite:true → action=${overwritten.action}`)
  const raw = JSON.parse(await readFile(cardPathOf(NAME), 'utf8'))
  check(raw.data?.description === '覆盖后的新内容', '覆盖后内容已更新')
}

// ================================================================ 6. 非法名字

section('6. 非法名字 → invalid-name 且不写盘')
{
  const before = (await characterDirs()).length
  const badNames = [
    ['路径分隔符 /', 'a/b'],
    ['反斜杠 \\', 'a\\b'],
    ['上跳 ..', '..'],
    ['点 .', '.'],
    ['Windows 保留名 CON', 'CON'],
    ['Windows 保留名 nul（大小写不敏感）', 'nul'],
    ['保留名带扩展名 COM1.txt', 'COM1.txt'],
    ['非法字符 :', 'a:b'],
    ['非法字符 ?', 'a?b'],
    ['非法字符 |', 'a|b'],
    ['结尾的点（ Windows 会裁掉）', '名字.'],
    ['超长名字', 'x'.repeat(65)],
    ['空名字', '   '],
  ]
  for (const [label, badName] of badNames) {
    const outcome = await saveCardFromModel(store, { name: badName, data: MINIMAL })
    check(outcome.ok === false && outcome.code === 'invalid-name', `${label} → ${outcome.code}`, outcome.ok ? '意外写入' : outcome.error)
  }
  check((await characterDirs()).length === before, '全部非法名字都没有建目录/写盘')
}

// ================================================================ 7. TTL 到期

section('7. TTL 到期 → 状态 false、工具仍常驻、再调用被拒')
{
  const { arm, registry, advance } = makeArm()
  arm.arm(DISTILL_ARM_TTL_MS)
  check(registry.size === 1 && arm.snapshot().armed === true, '武装成功')
  advance(DISTILL_ARM_TTL_MS - 1000)
  check(arm.snapshot().armed === true, '差 1 秒仍有效')
  advance(1001)
  const expired = arm.snapshot()
  check(expired.armed === false, '到期后 armed=false')
  check(registry.size === 1, `到期后工具仍注册（registry=${registry.size}；靠 armed 门控）`)

  const tool = createCardSaveTool(store, arm)
  const outcome = await tool.execute({ name: '过期角色', data: MINIMAL }, {})
  check(outcome.ok === false && outcome.code === 'not-armed', '到期后调用被拒')
  check(!(await exists(cardPathOf('过期角色'))), '到期后没有写盘')
}

// ================================================================ 8. 路由

section('8. 路由：/distill/arm · /distill/state · /distill/disarm（含方法校验）')
{
  const { arm, registry } = makeArm()
  const fakePrompt = {
    characterName: undefined,
    snapshot: () => ({ enabled: false }),
    relationTag: () => '',
    invalidate: () => {},
    refresh: async () => {},
    activate: async () => ({ enabled: false }),
  }
  const routes = buildRoutes(store, fakePrompt, arm)
  const route = (path) => routes.find(r => r.path === `/_dsh/ai-with-u${path}`)

  // HTTP fake 统一走 scripts/helpers.mjs（带 socket.localAddress，单一真源）。
  // 薄适配：{out,res} 包回原先平铺的 res 形状、(method[, body][, url]) 位置签名转 opts——
  // 本节与 §12 的调用点保持零改动，实现没有第二份。
  const fakeRes = () => {
    const { out, res } = makeRes()
    return { out, ...res }
  }
  const fakeReq = (method, body, url) => makeReq({ method, body, url })

  const res1 = fakeRes()
  await route('/distill/arm').handler(fakeReq('POST'), res1)
  check(res1.out.status === 200 && res1.out.body?.ok === true, `POST /distill/arm → ${res1.out.status}`)
  check(typeof res1.out.body?.instruction === 'string' && res1.out.body.instruction.includes('flow.md'),
    'arm 返回指令文本（含 flow.md 路径）')
  check(typeof res1.out.body?.path === 'string', 'arm 返回 flow 绝对路径')
  check(typeof res1.out.body?.expiresAt === 'string' && res1.out.body.expiresAt !== '', 'arm 返回到期时间')
  check(registry.size === 1, 'arm 之后工具仍在（常驻注册，只开时间窗）')

  const res2 = fakeRes()
  await route('/distill/state').handler(fakeReq('GET'), res2)
  check(res2.out.body?.ok === true && res2.out.body?.armed === true, 'GET /distill/state 显示已武装')

  const res3 = fakeRes()
  await route('/distill/arm').handler(fakeReq('GET'), res3)
  check(res3.out.status === 405 && String(res3.out.body?.error).includes('POST'), `GET /distill/arm 被方法校验拒绝（${res3.out.status}）`)

  const res4 = fakeRes()
  await route('/distill/disarm').handler(fakeReq('POST'), res4)
  check(res4.out.status === 200 && res4.out.body?.armed === false, 'POST /distill/disarm 解除武装')
  check(registry.size === 1, `disarm 之后工具仍注册（registry=${registry.size}），不再注销`)

  // 真正的门控：disarm 后直接调用必须被拒（工具还在，但权力收回）
  const gated = await registry.get('awu_card_save').execute({ name: '解除后角色', data: MINIMAL }, {})
  check(gated.ok === false && gated.code === 'not-armed', `disarm 后调用被拒（code=${gated.code}）`)
  check(!(await exists(cardPathOf('解除后角色'))), 'disarm 后没有写盘')

  const res5 = fakeRes()
  await route('/distill/state').handler(fakeReq('GET'), res5)
  check(res5.out.body?.armed === false, 'GET /distill/state 显示已解除')
}

// ================================================================ 9. 非法 data

section('9. 非法 data → invalid-data 且不写盘')
{
  const before = (await characterDirs()).length
  const cases = [
    ['data 不是对象', '不是对象'],
    ['data 是数组', []],
    ['data 是空对象', {}],
    ['data 全空白', { description: '   ', personality: '  ', first_mes: '' }],
  ]
  for (const [label, data] of cases) {
    const outcome = await saveCardFromModel(store, { name: '非法数据角色', data })
    check(outcome.ok === false && outcome.code === 'invalid-data', `${label} → ${outcome.code}`, outcome.ok ? '意外写入' : outcome.error)
  }
  check((await characterDirs()).length === before, '非法 data 都没有写盘')
}

// ================================================================ 10. 端到端

section('10. 端到端：arm → save 最小卡 → readCardView 能读到')
{
  const { arm, registry } = makeArm()
  arm.arm()
  const NAME = '端到端角色'
  const outcome = await registry.get('awu_card_save').execute({
    name: NAME,
    data: {
      first_mes: '（他提着一袋橘子站在门口）……正好，多买了。',
      alternate_greetings: ['（他把伞递给你）外面在下雨。', '（他在楼下招手）等我两分钟。'],
      mes_example: '<START>\n{{user}}: 今天怎么回来这么晚？\n{{char}}: （把橘子往你怀里一塞）……顺路。',
      extensions: {
        aiwu: {
          schema: 2,
          profile: {
            brief: '住在楼下的邻居',
            personality: '安静、细心',
            speech: '慢，一句话说完就停；自称「我」；叫你「你」',
            relationship: '邻居，搬来半年；他叫你「你」',
          },
        },
      },
    },
  }, {})
  check(outcome.ok === true, '端到端保存成功')

  const view = await store.readCardView(NAME)
  check(view?.name === NAME, `readCardView 读到 name=${view?.name}`)
  check(view?.profile?.['一句话身份'] === '住在楼下的邻居', 'schema 2 视图能读到身份')
  check(view?.opening?.includes('橘子'), 'schema 2 视图能读到开场白')
  check(Array.isArray(view?.openings) && view.openings.length === 2, 'alternate_greetings 进了视图的 openings')
  check(view?.profile?.['说话与举止']?.includes('慢，一句话说完就停'), '模型给的 profile.speech 被保留（没被投影洗掉）')
  check(String(view?.mes_example ?? '').includes('顺路'), 'mes_example 进了编辑视图')

  // 面板侧的「新卡」判据：索引里有 + 视图读得出
  const index = await store.readIndex()
  check(index[NAME] !== undefined, '索引里有这张新卡（面板列表可见）')
  check(arm.snapshot().lastSaved?.name === NAME, 'lastSaved 供面板提示「新卡已保存」')
}

// ================================================================ 11. P0-8 原生投影

section('11. P0-8：蒸馏落盘的 CCv3 必须带齐五处原生投影（否则导出到别的酒馆前端是空卡）')
{
  const { arm, registry } = makeArm()
  arm.arm()
  const NAME = '投影角色'
  // 只给结构、原生位一个字都不给 —— 这正是模型蒸输出来的形状
  const outcome = await registry.get('awu_card_save').execute({
    name: NAME,
    data: {
      name: NAME,
      first_mes: '（她把伞收好）久等了。',
      extensions: {
        aiwu: {
          schema: 1,
          basic: { identity: '羽丘的女子高中生', background: '从大小姐变成了打零工的人' },
          voice: { pace: '短，一到两句就收', catchphrases: ['不必了，谢谢。'], selfRef: '我', callsUser: '你', emotes: ['被问住时「……嗯。」'], forbidden: '不解释、不诉苦', gestures: ['（把手套摘下来叠齐）'] },
          personality: { keywords: ['端整', '决断'], contradiction: '越客气说明越远', towardClose: '替你把决定做完' },
          world: { origin: '丰川家的女儿', gap: '父亲被逐出家门', nowadays: '白天上课晚上打工' },
          interactionPref: { length: '短', emoji: '不用', comfortZone: '曲子、书', taboo: '别问「你还好吗」' },
        },
      },
    },
  }, {})
  check(outcome.ok === true, '投影自检卡保存成功')

  // 直接读**盘上**的 CCv3 —— 这才是外部前端看见的东西
  const onDisk = JSON.parse(await readFile(join(sandbox, 'characters', NAME, 'card.json'), 'utf8'))
  const d = onDisk.data
  check(onDisk.spec === 'chara_card_v3', '盘上 spec 是 chara_card_v3')
  check(typeof d.description === 'string' && d.description.includes('身份：羽丘的女子高中生'),
    'P0-8 盘上 description 非空且是投影', `实际：${JSON.stringify(String(d.description).slice(0, 40))}`)
  check(typeof d.personality === 'string' && d.personality.includes('关键词：端整'),
    'P0-8 盘上 personality 非空且是投影', `实际：${JSON.stringify(String(d.personality).slice(0, 40))}`)
  check(typeof d.scenario === 'string' && d.scenario.includes('来处：丰川家的女儿'),
    'P0-8 盘上 scenario 非空且是投影', `实际：${JSON.stringify(String(d.scenario).slice(0, 40))}`)
  check(typeof d.system_prompt === 'string' && d.system_prompt.includes('声线基因'),
    'P0-8 盘上 system_prompt 非空且是投影', `实际：${JSON.stringify(String(d.system_prompt).slice(0, 40))}`)
  check(typeof d.post_history_instructions === 'string' && d.post_history_instructions.includes('收尾提醒'),
    'P0-8 盘上 post_history_instructions 非空且是投影', `实际：${JSON.stringify(String(d.post_history_instructions).slice(0, 40))}`)
  // 结构性内容不能被投影顺手洗掉
  check(String(d.extensions?.aiwu?.profile?.speech ?? '').includes('不必了，谢谢。'), '投影后结构里的声线原样还在')
  check(d.extensions?.aiwu?.imported === undefined, '自制卡不该产生 imported.raw（否则 L1 会走原文保真分支）')

  // ---- v0.6.0：只有 extensions.aiwu.profile，没有任何原生位，也必须能过 substantive 校验并自动投影
  arm.arm()
  const pureName = '纯人设'
  const pureOutcome = await registry.get('awu_card_save').execute({
    name: pureName,
    data: {
      name: pureName,
      extensions: { aiwu: { schema: 2, profile: { appearance: '银发金瞳，白色长风衣。', speech: '说话极轻，句尾带气音。' } } },
    },
  }, {})
  check(pureOutcome.ok === true, '纯 profile（无任何原生位）也被 awu_card_save 接受')
  const pureDisk = JSON.parse(await readFile(join(sandbox, 'characters', pureName, 'card.json'), 'utf8'))
  check(String(pureDisk.data.description).includes('外貌：银发金瞳'), '纯 profile 自动投影 description 含外貌')
  check(String(pureDisk.data.system_prompt).includes('说话极轻'), '纯 profile 自动投影 system_prompt')
}

// ================================================================ 12. 通道 kind

section('12. 时间窗通道 kind：distill（缺省）/ create（骨架卡 AI 补全）')
{
  // ---- 1) DistillArm：kind 缺省 distill、arm 可切、snapshot 带 kind
  const { arm } = makeArm()
  check(arm.snapshot().kind === 'distill' && arm.snapshot().armed === false,
    `未武装时 kind 缺省 distill（实际 ${arm.snapshot().kind}）`)
  const armedDistill = arm.arm()
  check(armedDistill.kind === 'distill', `arm() 缺省 kind=distill（实际 ${armedDistill.kind}）`)
  const armedCreate = arm.arm(undefined, 'create')
  check(armedCreate.kind === 'create' && armedCreate.armed === true,
    `arm(undefined,'create') → kind=create（实际 ${armedCreate.kind}）`)
  check(typeof armedCreate.expiresAt === 'string' && armedCreate.expiresAt !== '', 'create 通道也给 expiresAt')
  arm.disarm()
  check(arm.snapshot().kind === 'distill', '窗口关闭后 kind 回到缺省 distill')

  // ---- 2) 流程文件：两条通道各读各的，指令里带对应路径
  const createFlow = await distillFlowInfo('create')
  check(createFlow.kind === 'create', `distillFlowInfo('create').kind = ${createFlow.kind}`)
  check(createFlow.path.endsWith(`flow-create.md`) && createFlow.path.includes('distill'),
    `create 读的是 distill/flow-create.md（${createFlow.path}）`)
  check(createFlow.flowChars > 3000, `flow-create.md 非空且够用（${createFlow.flowChars} 字）`)
  check(createFlow.instruction.includes('flow-create.md'), 'create 指令里含 flow-create.md 路径')
  check(createFlow.instruction.includes('骨架卡') && createFlow.instruction.includes('overwrite: true'),
    'create 指令说明这是骨架卡补全、且要带 overwrite: true')

  const distillFlow = await distillFlowInfo()
  check(distillFlow.kind === 'distill', `缺省仍是蒸馏通道（kind=${distillFlow.kind}）`)
  check(distillFlow.path.endsWith('flow.md') && !distillFlow.path.includes('flow-create'),
    '缺省读的是 distill/flow.md（向后兼容）')
  check(distillFlow.instruction.includes('蒸馏') || distillFlow.instruction.includes('flow.md'),
    '蒸馏指令内容没变口径')

  // ---- 3) 名字是强约束：指令里必须点名 + 禁止改名
  const named = await distillFlowInfo('create', '林晚')
  check(named.name === '林晚', `create 指令带上骨架卡名（name=${named.name}）`)
  check(named.instruction.includes('林晚'), '指令正文出现骨架卡名')
  check(named.instruction.includes('一个字都不要改') || named.instruction.includes('不要自己改名'),
    '指令把名字写成强约束（不许按推断改名）')
  check(named.instruction.includes('name-conflict') && named.instruction.includes('overwrite: true'),
    '指令写清 name-conflict 的处置（就是那张卡，带 overwrite 覆盖）')
  const unnamed = await distillFlowInfo('create')
  check(unnamed.instruction.includes('先问我') || unnamed.instruction.includes('先问我是哪张卡'),
    '没给名字时要求先问用户是哪张卡')

  // ---- 4) flow-create.md 自身：行数与要点（任务书要求 300-500 行）
  const createText = await readFile(join(root, 'distill', 'flow-create.md'), 'utf8')
  const lineCount = createText.split(/\r?\n/u).length
  check(lineCount >= 300 && lineCount <= 500, `flow-create.md 行数 ${lineCount}（要求 300-500）`)
  const mustHave = [
    ['awu_card_save', '保存入口'],
    ['overwrite: true', '覆盖逻辑'],
    ['name-conflict', '重名处置'],
    ['[待补]', '待补标记'],
    ['[AI推断]', '推断标记'],
    ['3-5', '一次问完 3-5 个问题'],
    ['profile.appearance', '键名对照（禁止自创键 / 外貌独立栏）'],
    ['不给角色改名', '名字强约束'],
  ]
  const missing = mustHave.filter(([kw]) => !createText.includes(kw)).map(([, label]) => label)
  check(missing.length === 0, `flow-create.md 含全部要点${missing.length === 0 ? '' : '，缺：' + missing.join('、')}`)

  // ---- 5) 路由：arm 带 kind / state 带 kind / flow 带 ?kind
  const { arm: routeArm } = makeArm()
  const fakePrompt = {
    characterName: undefined,
    snapshot: () => ({ enabled: false }),
    relationTag: () => '',
    invalidate: () => {},
    refresh: async () => {},
    activate: async () => ({ enabled: false }),
  }
  const routes = buildRoutes(store, fakePrompt, routeArm)
  const routeOf = (path) => routes.find(r => r.path === `/_dsh/ai-with-u${path}`)
  // HTTP fake 统一走 scripts/helpers.mjs（与 §8 同款薄适配，实现没有第二份）
  const fakeRes = () => {
    const { out, res } = makeRes()
    return { out, ...res }
  }
  const fakeReq = (method, body, url) => makeReq({ method, body, url })

  let res = fakeRes()
  await routeOf('/distill/arm').handler(fakeReq('POST', { kind: 'create', name: '林晚' }), res)
  check(res.out.status === 200 && res.out.body?.kind === 'create',
    `POST /distill/arm {kind:create} → kind=${String(res.out.body?.kind)}`)
  check(res.out.body?.name === '林晚', `arm 响应回显 name=${String(res.out.body?.name)}`)
  check(String(res.out.body?.instruction ?? '').includes('flow-create.md'), 'create 通道指令指向 flow-create.md')

  res = fakeRes()
  await routeOf('/distill/state').handler(fakeReq('GET'), res)
  check(res.out.body?.armed === true && res.out.body?.kind === 'create',
    `GET /distill/state 带 kind=${String(res.out.body?.kind)}`)

  res = fakeRes()
  await routeOf('/distill/flow').handler({
    ...fakeReq('GET'),
    url: '/?kind=create',
  }, res)
  check(res.out.body?.kind === 'create' && String(res.out.body?.instruction ?? '').includes('flow-create.md'),
    'GET /distill/flow?kind=create 走补全通道')

  res = fakeRes()
  await routeOf('/distill/flow').handler(fakeReq('GET'), res)
  check(res.out.body?.kind === 'distill' && String(res.out.body?.path ?? '').endsWith('flow.md'),
    'GET /distill/flow 不带参数 → 蒸馏通道（向后兼容）')

  res = fakeRes()
  await routeOf('/distill/arm').handler(fakeReq('POST', { kind: '养卡' }), res)
  check(res.out.status === 400 && String(res.out.body?.error).includes('distill'),
    `非法 kind → 400（${res.out.status}）`)

  res = fakeRes()
  await routeOf('/distill/arm').handler(fakeReq('POST', undefined), res)
  check(res.out.status === 200 && res.out.body?.kind === 'distill',
    'POST /distill/arm 不带 body → 蒸馏通道（旧面板兼容）')
}

// ================================================================ 汇总

await rm(sandbox, { recursive: true, force: true })
console.log(`\n${failed === 0 ? '蒸馏全自动自检全部通过' : '有失败项'}：${passed} 通过 / ${failed} 失败`)
if (failed > 0) process.exitCode = 1
