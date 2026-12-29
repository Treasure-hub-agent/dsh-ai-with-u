/**
 * 客户端运行契约自检（DSH 0.4.0-rc.1）：
 *  - 真正执行 lib/client.js 的 factory 与 apply：校验 locale 三参数逐语言注册、两个 slot 注册、
 *    卸载清理与中途失败回滚；
 *  - 直接导入 client/composer-insert.ts（Node 24 原生类型剥离），校验
 *    InputActions.insertText(text, span) 的必填快照：首次成功、版本不符 false 时重抓 span 重试一次、
 *    两次 false、缺 captureInsertion、抓快照/插入抛错只报一次不重试。
 */
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))
const require = createRequire(join(root, 'package.json'))

let pass = 0
let fail = 0
const check = (ok, label, detail = '') => {
  if (ok) {
    pass += 1
    console.log(`  ✓ ${label}${detail !== '' ? `：${detail}` : ''}`)
  } else {
    fail += 1
    console.error(`  ✗ ${label}${detail !== '' ? `：${detail}` : ''}`)
  }
}

// ---------------------------------------------------------------- 最小 DOM / loader 桩（与 verify-bundle 同款）
const store = {}
const makeEl = () => ({
  dataset: {}, style: {}, textContent: '',
  appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
})
globalThis.window = {
  __ModuleLoader__: { load: spec => { store.spec = spec } },
  addEventListener() {}, removeEventListener() {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  innerWidth: 1440, innerHeight: 900,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}
globalThis.document = {
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: makeEl,
  head: makeEl(),
  body: makeEl(),
  addEventListener() {}, removeEventListener() {},
  getElementById: () => null,
}

console.log('客户端运行契约自检：')

await import(pathToFileURL(join(root, 'lib/client.js')).href)
const spec = store.spec
check(spec !== undefined && typeof spec.factory === 'function', 'lib/client.js 已注册模块 factory')

/** fake Cordis ctx：effect 立即运行回调并保留清理函数；slots.inject 立即运行回调以观察 register。 */
const makeCtx = (options = {}) => {
  const effects = []
  const localeCalls = []
  const localeDisposed = []
  const slotInjects = []
  const slotRegistrations = []
  let registerCount = 0
  const slots = {
    inject(name, callback) {
      slotInjects.push(name)
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(definition, component) {
      slotRegistrations.push({ definition, component })
      return () => {}
    },
  }
  const locale = {
    register(namespace, localeArg, dictionaries) {
      registerCount += 1
      if (options.failOnRegister === registerCount) throw new Error('probe: locale register failed')
      localeCalls.push({ argsLength: arguments.length, namespace, locale: localeArg, dictionaries })
      return () => { localeDisposed.push(localeArg) }
    },
  }
  const ctx = {
    effect(callback, label) {
      const cleanup = callback()
      effects.push({ label, cleanup })
      return typeof cleanup === 'function' ? cleanup : () => {}
    },
    locale,
    slots,
  }
  const disposeAll = () => {
    for (let i = effects.length - 1; i >= 0; i -= 1) {
      const cleanup = effects[i].cleanup
      if (typeof cleanup === 'function') cleanup()
    }
  }
  return { ctx, effects, localeCalls, localeDisposed, slotInjects, slotRegistrations, disposeAll }
}

// ---------------------------------------------------------------- 1. apply：locale / slots / effect 清理
if (spec !== undefined && typeof spec.factory === 'function') {
  const mod = spec.factory(name => require(name))

  const normal = makeCtx()
  let applyError
  try { mod.apply(normal.ctx) } catch (error) { applyError = error }
  check(applyError === undefined, 'apply 在 fake ctx 上执行未抛错',
    applyError === undefined ? '' : (applyError instanceof Error ? applyError.message : String(applyError)))
  check(normal.localeCalls.length === 2, 'locale 按语言注册两次（zh / en）', String(normal.localeCalls.length))
  check(normal.localeCalls.every(call => call.argsLength === 3 && call.namespace === 'ai-with-u'),
    '每次调用都是 register(namespace, locale, dict) 三参数且命名空间为 ai-with-u',
    JSON.stringify(normal.localeCalls.map(call => [call.argsLength, call.namespace, call.locale])))
  check(normal.localeCalls.map(call => call.locale).join(',') === 'zh,en',
    '注册语言顺序为 zh,en（0.4 单语言形式）', normal.localeCalls.map(call => call.locale).join(','))
  check(normal.localeCalls.every(call => typeof call.dictionaries === 'object'
    && call.dictionaries !== null && Object.keys(call.dictionaries).length > 0),
  '两个语言的字典均非空对象')
  check(normal.slotInjects.includes('sidebar.footer.action')
    && normal.slotInjects.includes('conversation.composer.dock'),
  '两个 0.4 插槽仍通过 slots.inject 挂载', normal.slotInjects.join(','))
  check(normal.slotRegistrations.length === 2
    && normal.slotRegistrations.every(entry => entry.definition.locale === 'ai-with-u'),
  'slot 注册声明 locale: ai-with-u（供宿主注入 t）')
  normal.disposeAll()
  check(normal.localeDisposed.join(',') === 'en,zh',
    '卸载时按逆序释放两个语言的 disposer', normal.localeDisposed.join(','))

  // 第二种语言注册抛错：第一条要回滚，错误要上抛（不能留下半边字典）
  const partial = makeCtx({ failOnRegister: 2 })
  let partialError
  try { mod.apply(partial.ctx) } catch (error) { partialError = error }
  check(partialError instanceof Error && partialError.message.includes('probe: locale register failed'),
    '第二次语言注册失败会向上传播（不静默吞错）',
    partialError === undefined ? '未抛错' : String(partialError.message))
  check(partial.localeCalls.length === 1 && partial.localeDisposed.join(',') === 'zh',
    '第二条注册失败时回滚已注册的 zh', partial.localeDisposed.join(','))
  partial.disposeAll()
}

// ---------------------------------------------------------------- 2. composer-insert：insertText(text, span) 必填快照契约
const helperUrl = pathToFileURL(join(root, 'client', 'composer-insert.ts')).href
const { insertInstructionWithFreshSpan } = await import(helperUrl)

{
  const span = { draftRev: 1 }
  let captures = 0
  let inserts = 0
  const seen = []
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: (text, argSpan) => { inserts += 1; seen.push({ text, span: argSpan }); return true },
    captureInsertion: () => { captures += 1; return span },
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-首次成功')
  check(ok === true && captures === 1 && inserts === 1
    && seen[0]?.text === '指令-首次成功' && seen[0]?.span === span && logs.length === 0,
  '首次返回 true：只抓一次快照、原样传入指令与快照、不报错')
}

{
  const spans = [{ draftRev: 1 }, { draftRev: 2 }]
  let captures = 0
  let inserts = 0
  const seenSpans = []
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: (_text, argSpan) => {
      inserts += 1
      seenSpans.push(argSpan)
      return inserts === 2
    },
    captureInsertion: () => spans[captures++],
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-重抓重试')
  check(ok === true && captures === 2 && inserts === 2
    && seenSpans[0] === spans[0] && seenSpans[1] === spans[1] && logs.length === 0,
  '首次返回 false（版本不符）→ 重抓新快照重试一次成功，两次快照命中正确')
}

{
  const spans = [{ draftRev: 1 }, { draftRev: 2 }]
  let captures = 0
  let inserts = 0
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: () => { inserts += 1; return false },
    captureInsertion: () => spans[captures++],
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-两次被拒')
  check(ok === false && captures === 2 && inserts === 2 && logs.length === 0,
    '连续两次返回 false：只重试一次就放弃，不无休止重试')
}

{
  let inserts = 0
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: () => { inserts += 1; return true },
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-缺快照能力')
  check(ok === false && inserts === 0 && logs.length === 1 && logs[0].message.includes('captureInsertion'),
    '缺 captureInsertion：不调用 insertText、返回 false 并留一条诊断日志')
}

{
  const boom = new Error('capture boom')
  let captures = 0
  let inserts = 0
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: () => { inserts += 1; return true },
    captureInsertion: () => { captures += 1; throw boom },
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-抓快照抛错')
  check(ok === false && captures === 1 && inserts === 0
    && logs.length === 1 && logs[0].error === boom,
  'captureInsertion 抛错：不重试、不调用 insertText，日志带上原始错误')
}

{
  const boom = new Error('insert boom')
  let captures = 0
  let inserts = 0
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: () => { inserts += 1; throw boom },
    captureInsertion: () => { captures += 1; return { draftRev: 9 } },
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-插入抛错')
  check(ok === false && captures === 1 && inserts === 1
    && logs.length === 1 && logs[0].error === boom,
  'insertText 抛错：只调用一次，不重试，日志带上原始错误')
}

{
  let inserts = 0
  const logs = []
  const ok = insertInstructionWithFreshSpan({
    insertText: () => { inserts += 1; return true },
    captureInsertion: () => null,
    onError: (message, error) => logs.push({ message, error }),
  }, '指令-空快照')
  check(ok === false && inserts === 0 && logs.length === 1 && logs[0].message.includes('空快照'),
    'captureInsertion 返回空快照：不调用 insertText、返回 false 并留日志')
}

console.log('')
if (fail > 0) {
  console.error(`客户端运行契约自检失败：通过 ${pass} 项，失败 ${fail} 项。`)
  process.exit(1)
}
console.log(`客户端运行契约自检全部通过（${pass} 项）。`)
