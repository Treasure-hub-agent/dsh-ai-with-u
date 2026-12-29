/**
 * AI WITH U · 从作品蒸馏角色卡（v3：全自动落盘）
 *
 * 为什么是「发一条消息」而不是「加一个工具」：面板拿不到模型，只能把话递进会话；
 * 流程正文放随包发布的 `distill/flow.md`，指令里只给绝对路径 —— 正文永远不进 system prompt。
 *
 * v3（2026-10-30 22:1x，主人原话：「应该是 AI 直接完成到底直到卡落地保存，并且插件中可以直接读取到
 * 新卡，没必要让用户自己粘贴回来，那样太麻烦」）：
 *  - 流程变成 **arm → 发指令 → AI 自己跑完并调 `awu_card_save` 落盘**；
 *  - 弹层只剩两步：**确认** → **已发送**；粘贴框 / 校验视图 / `parseDistillCard` 接线全部删掉；
 *  - 面板靠轮询 `/characters` 看到新卡（Lead 侧实现），本文件不阻塞弹层、也不写盘。
 *
 * 三个组件：
 *  - `DockSink`   —— 挂在 `conversation.composer.dock` 的**无头**贡献：把 `inputActions` /
 *    `sessionId` / `useInput` 快照存进模块级 sink，供侧栏面板取用（`sidebar.footer.action`
 *    这个席位拿不到 `inputActions`，必须借会话作用域插槽转一手）。
 *  - `DistillDialog` / `DistillButton` / `DistillEntry` —— 面板侧的两步入场。
 *
 * 历史：同一位置的可见小入口 `DockEntry` 从未注册过（主人明确要求底部托盘不留蒸馏按钮），
 * 且要填的 `dock*` 文案一起成了死代码，已删除（2026-10-31，任务 3）。
 *
 * **已完成（第 4 轮，2026-11-02）：自建的 scrim/dialog 副本已换回共享的 `client/parts.tsx` 的 `Overlay`。**
 * 背景：第 2 批统一动效时本文件留了一份「scrim + `.awu-dialog` + 自己的 Esc 监听 + 自己的滚动锁」的副本
 * （因为当时的 `Overlay` 是 `index.tsx` 内部函数、没导出），代价是它天然缺三条兜底，只能手工补：
 *   1. 宿主拖放复位（`resetHostDropState`）—— 现在由 `Overlay` 的卸载 effect 负责，本文件那份已删；
 *   2. `data-still`（动画期去 blur + 层提升）—— 现在由 `Overlay` 的 commit-ref 负责；
 *   3. `data-state="closing"` 的 160ms 退场 —— 现在由 `DistillButton` 的 `usePresence` +
 *      `DialogLayerContext.Provider` 驱动（`Overlay` 自己不接 `open`，卸载时机归调用方）。
 * 同时它落到 `.awu-dialog` 的标准几何（620 宽 / 24 圆角），
 * 旧的 `.awu-distill-dialog`（760 宽 / 16 圆角）覆盖类不再被使用 —— CSS 侧可删（属 CSS 写域）。
 * 「忙碌期不许关」这条也不再靠本文件的守卫：`Overlay` 的 `onRequestClose={() => !busy}` 是
 * Esc / 点遮罩的同一套拦截（`parts.tsx` 的 `onRequestClose`），本文件不再自己 patch 关闭判断。
 *
 * 发送契约（DSH 0.4.0-rc.1 源码核实）：
 *  - `InputActions = { captureInsertion() → TokenSpan, insertText(text, span) → boolean, setDraft(text), …, submit() }`；
 *  - 0.4 起 `insertText` 的 `span` 必填（实现读 `span.draftRev`）：草稿版本变化 / 冻结 / 已卸载时返回 false，
 *    **必须判返回值**；每次尝试现抓 `captureInsertion()`，返回 false 时重抓快照只重试一次
 *    （见 `./composer-insert` 的 `insertInstructionWithFreshSpan`）；
 *  - `submit()` 提交的是 `projection.clipboardText`，同一 tick 里 `insertText` 后紧跟 `submit()` 可靠；
 *  - `submit` **不在官方插件文档里**（只文档化 captureInsertion/insertText）→ 必须
 *    `typeof === 'function'` 防御 + 失败降级，绝不允许它把 slot 渲染或用户草稿搞坏。
 *
 * @module dsh-ai-with-u/client/distill
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'

import { armDistill, disarmDistill, errorText, fetchDistillFlow, fetchDistillState } from './api'
import type { DistillKind } from './api'
import { insertInstructionWithFreshSpan } from './composer-insert'
import { IconClose, IconQuill } from './icons'
import { T_EXIT, usePresence } from './motion'
import { DialogLayerContext, Overlay, RequestCloseButton } from './parts'
import type { Translate } from './text'

// ---------------------------------------------------------------- 输入框 sink

/** slot 注入的 `inputActions`：只声明我们真正会碰的成员。 */
interface ActionBag { [key: string]: unknown }

let sinkActions: ActionBag | undefined
let sinkSession = ''
let sinkInput: { phase?: string; draft?: string } | undefined

const sinkListeners = new Set<() => void>()

function notifySink(): void {
  for (const listener of sinkListeners) {
    try {
      listener()
    } catch (error) {
      // 全项目禁止空 catch：订阅方自己炸了要留痕，但不能连累其它订阅
      console.error('[ai-with-u] 蒸馏 sink 订阅回调失败', error)
    }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 取 `inputActions` 上的一个方法；不是函数就返回 undefined（宿主版本差异的兜底）。 */
function actionFn(name: string): ((...args: unknown[]) => unknown) | undefined {
  const raw = sinkActions?.[name]
  return typeof raw === 'function' ? raw as (...args: unknown[]) => unknown : undefined
}

/**
 * 读 slot 注入的 `useInput` 快照（拿 `phase` 与 `draft`）。
 *
 * 写法与已安装的 `dsh-story` 同款：slot 把 hook 当 prop 注入，缺了就不调用。这确实是
 * 「条件调用 hook」，但它是宿主这套 slot 约定的既定用法，且同一 slot 的 prop 在手挂载
 * 期间是稳定的；换成别处没有的更安全写法反而要碰宿主内部 API。
 */
function useInputSnapshot(useInput: unknown): { phase?: string; draft?: string } | undefined {
  let snapshot: unknown
  if (typeof useInput === 'function') {
    try {
      snapshot = (useInput as (select: (value: unknown) => unknown) => unknown)((value: unknown) => value)
    } catch (error) {
      console.error('[ai-with-u] 读 useInput 快照失败', error)
      snapshot = undefined
    }
  }
  const record = asRecord(snapshot)
  if (record === undefined) return undefined
  return {
    phase: typeof record['phase'] === 'string' ? record['phase'] : undefined,
    draft: typeof record['draft'] === 'string' ? record['draft'] : undefined,
  }
}

/**
 * 无头 dock 贡献：把会话作用域的能力转交给面板。
 *
 * 在 `entry.tsx` 里注册到 `conversation.composer.dock`（kind=list / scope=session）；
 * 组件本身**不渲染任何东西**，只做转交。
 */
export function DockSink(props: {
  inputActions?: unknown
  sessionId?: string
  useInput?: unknown
  useChat?: unknown
}): JSX.Element | null {
  const { inputActions, sessionId, useInput } = props
  const input = useInputSnapshot(useInput)

  useEffect(() => {
    sinkActions = asRecord(inputActions)
    sinkSession = typeof sessionId === 'string' ? sessionId : ''
    notifySink()
    return () => {
      sinkActions = undefined
      sinkSession = ''
      sinkInput = undefined
      notifySink()
    }
  }, [inputActions, sessionId])

  useEffect(() => {
    // 快照只更新、不通知：它不是「能不能发」的判据，避免每次输入都触发面板重渲染
    sinkInput = input
  }, [input])

  return null
}

/**
 * 蒸馏弹层当前是否开着（模块级计数 + 订阅）。
 *
 * 为什么面板需要知道这件事：蒸馏弹层**不在面板的 `dialog` 状态里** —— 它由 `DistillButton`
 * 自己持有 `open`。而面板级的 Esc 判断是「dialog 为空 且 不在编辑 → 关面板」，于是
 * 在蒸馏弹层里按 Esc 会**连面板一起关掉**（实测：120ms 后 panel 进 closing）。
 * 旧版是蒸馏自己监听文档级 Esc，同样抢不过面板（注册更晚），属存量问题。
 * 现在给面板一个明确的判据：还有几层我们自己的浮层开着。
 */
let overlayOpenCount = 0
const overlayListeners = new Set<(open: boolean) => void>()

const notifyOverlay = (): void => {
  const open = overlayOpenCount > 0
  for (const listener of overlayListeners) listener(open)
}

/** 非 React 读取（给事件回调用）。 */
export function distillOverlayOpen(): boolean {
  return overlayOpenCount > 0
}

/** 订阅版本（给面板的 Esc 判断用）。 */
export function useDistillOverlayOpen(): boolean {
  const [open, setOpen] = useState<boolean>(() => overlayOpenCount > 0)
  useEffect(() => {
    overlayListeners.add(setOpen)
    setOpen(overlayOpenCount > 0)
    return () => { overlayListeners.delete(setOpen) }
  }, [])
  return open
}

/**
 * dock 是否已拿到 0.4 可用的输入框能力：write 入口 `insertText` 与必填 span 的来源
 * `captureInsertion` 缺一不可（决定面板按钮写「发送」还是「输入框未就绪」）。
 */
export function composerReady(): boolean {
  return actionFn('insertText') !== undefined && actionFn('captureInsertion') !== undefined
}

/** 订阅 composerReady() 的 React 版本（面板重渲染时才知道 dock 到位了）。 */
export function useComposerReady(): boolean {
  const [ready, setReady] = useState<boolean>(() => composerReady())
  useEffect(() => {
    const update = (): void => setReady(composerReady())
    sinkListeners.add(update)
    update()
    return () => { sinkListeners.delete(update) }
  }, [])
  return ready
}

/** 当前 sink 绑定的会话 id（多会话时用于提示；空串 = 没绑定）。 */
export function composerSessionId(): string {
  return sinkSession
}

/**
 * 订阅「当前 sink 会话 id」的 React 版本（同 `useComposerReady` 的做法）：
 * DockSink 挂上 / 切会话时会 notifySink，面板据此拿到宿主给的真实 sessionId。
 *
 * `sidebar.footer.action` 这个席位拿不到 `sessionId` prop（只有会话作用域插槽有），
 * 所以主面板要接会话时都是从这里借（同一份真源，不自己猜 id）。
 */
export function useComposerSession(): string {
  const [sessionId, setSessionId] = useState<string>(() => composerSessionId())
  useEffect(() => {
    const update = (): void => setSessionId(composerSessionId())
    sinkListeners.add(update)
    update()
    return () => { sinkListeners.delete(update) }
  }, [])
  return sessionId
}

// ---------------------------------------------------------------- 发送

/**
 * 发送结果。
 *
 * - `sent`   —— 指令已进会话并已提交；
 * - `filled` —— 只填进了输入框，没提交（`note` 说明原因：`busy` 会话正在生成 / `no-submit` 宿主没暴露 submit）；
 * - 失败一律把 `instruction` 原样带回来，面板负责显示 + 复制兜底。
 *
 * ⚠️ 相对约定的两处扩展（不影响只读 `ok` / `mode` 的调用方）：失败原因多了 `flow-failed`
 * （没拿到指令，且 `/distill/flow` 兜底也失败），成功/失败都多了 `note` / `error`。
 */
export type SendResult =
  | { ok: true; mode: 'sent' | 'filled'; instruction: string; note?: 'busy' | 'no-submit' }
  | {
    ok: false
    reason: 'no-dock' | 'flow-failed' | 'insert-failed' | 'submit-failed'
    instruction: string
    error?: string
  }

/**
 * 把蒸馏指令发进当前会话：`insertText` → （可用则）`submit`。
 *
 * v3 起指令由调用方传入（`POST /distill/arm` 的返回值）——**arm 必须先做**，因为 AI 的落盘工具
 * 只在那个窗口内可用。传空时退回 `GET /distill/flow`（兜底：只把指令填进输入框，不参与正式流程）。
 *
 * 每一步都防御式：任何一步不成立都返回可操作的结果，绝不抛给面板、绝不假装发成功。
 */
export async function sendDistillInstruction(instructionInput?: string): Promise<SendResult> {
  let instruction = typeof instructionInput === 'string' ? instructionInput.trim() : ''
  if (instruction === '') {
    try {
      instruction = (await fetchDistillFlow()).instruction
    } catch (error) {
      return { ok: false, reason: 'flow-failed', instruction: '', error: errorText(error) }
    }
  }

  const insertText = actionFn('insertText')
  if (insertText === undefined) {
    return { ok: false, reason: 'no-dock', instruction }
  }

  // DSH 0.4 的 insertText(text, span) 需要当场抓取的草稿版本快照；控制流抽到 composer-insert，
  // 这里只把模块级 sink 上的宿主方法接进去（Node 侧对同一实现有契约自检）。
  const capture = actionFn('captureInsertion')
  const inserted = insertInstructionWithFreshSpan({
    insertText: (text, span) => insertText.call(sinkActions, text, span) === true,
    captureInsertion: capture === undefined ? undefined : () => capture.call(sinkActions),
    onError: (message, error) => console.error(`[ai-with-u] ${message}`, error),
  }, instruction)
  if (!inserted) {
    return { ok: false, reason: 'insert-failed', instruction }
  }

  // 已知 phase 不干净（0.4 起有 adjudicating / claimed / submitting / sending）时
  // submit 不会按预期工作 —— 不要装作发出去了
  const phase = sinkInput?.phase
  if (phase !== undefined && phase !== 'plain') {
    return { ok: true, mode: 'filled', instruction, note: 'busy' }
  }

  const submit = actionFn('submit')
  if (submit === undefined) {
    return { ok: true, mode: 'filled', instruction, note: 'no-submit' }
  }
  try {
    // 同一 tick 里 insertText 之后紧跟 submit() 是可靠的（submit 提交的是 clipboardText 投影）
    await Promise.resolve(submit.call(sinkActions))
    return { ok: true, mode: 'sent', instruction }
  } catch (error) {
    console.error('[ai-with-u] submit 失败，已保留输入框内容', error)
    return { ok: false, reason: 'submit-failed', instruction, error: errorText(error) }
  }
}

// ---------------------------------------------------------------- 公共 arm + 发送

/** arm 请求载荷：两条流程共用同一个窗口接口。 */
export interface ArmRequest {
  kind: DistillKind
  /** 仅 `create` 用：要补全的骨架卡名（宿主据此把覆盖目标钉进指令）。 */
  name?: string
}

/**
 * 「给这张骨架卡补全人设」的 arm 载荷。
 *
 * 宿主靠 `kind` 分流执行手册（distill → flow.md，create → flow-create.md），
 * 再用 `name` 把「补完覆盖哪张卡」写进指令 —— 所以名字必须一起送。
 */
export function createArm(name: string): ArmRequest {
  return { kind: 'create', name }
}

/** 「从作品蒸馏一张新卡」用的 arm 载荷（默认就是它）。 */
export const DISTILL_ARM: ArmRequest = { kind: 'distill' }

/** arm + 发送的合成结果。 */
export interface ArmSendOutcome {
  /** arm 是否成功；失败时没有指令可发 */
  armed: boolean
  /** arm 失败原因（后端原文，直接给用户看） */
  armError?: string
  /** 要发进会话的指令（arm 失败时为空串） */
  instruction: string
  /** 发送结果；arm 失败时为 undefined */
  send?: SendResult
}

/**
 * 公共「让 AI 干活」通道：`arm(kind)` → `insertText` → `submit`。
 *
 * 蒸馏入口（`DistillDialog`）与自创卡补全入口（新建弹层）**共用这一个函数**，
 * 两条流程只差 `kind`；insertText / submit 那套防御逻辑只留一份，谁也别再抄第二遍。
 *
 * 顺序不能反：AI 的落盘工具只在 arm 出来的窗口内可用，先发指令再 arm 会让它存不了卡。
 */
export async function armAndSendInstruction(request: ArmRequest = DISTILL_ARM): Promise<ArmSendOutcome> {
  let instruction = ''
  try {
    instruction = (await armDistill(request.kind, request.name, composerSessionId())).instruction
  } catch (error) {
    return { armed: false, armError: errorText(error), instruction: '' }
  }
  const send = await sendDistillInstruction(instruction)
  return { armed: true, instruction: send.instruction, send }
}

/** 发送失败码 → 一句人话（两个入口共用，避免文案两处漂移）。 */
export function sendFailureText(
  reason: 'no-dock' | 'flow-failed' | 'insert-failed' | 'submit-failed',
  t: Translate,
): string {
  if (reason === 'no-dock') return t('distill.noDock')
  if (reason === 'flow-failed') return t('distill.flowFailed')
  if (reason === 'insert-failed') return t('distill.insertFailed')
  return t('distill.submitFailed')
}

// ---------------------------------------------------------------- 复制兜底

/** 复制到剪贴板；失败不抛错（面板会显示可手动选中的文本）。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
    if (clipboard !== undefined && typeof clipboard.writeText === 'function') {
      await clipboard.writeText(text)
      return true
    }
  } catch (error) {
    console.error('[ai-with-u] 写剪贴板失败', error)
  }
  return false
}

/* 弹层里的「关闭类」按钮统一用 `./parts` 的 RequestCloseButton（与 Esc / 点遮罩同一套拦截）；
   本文件曾有一份本地副本，已合并进 parts，避免两套口径各自漂移。 */

export interface DistillDialogProps {
  t: Translate
  /** 用户主动关闭（遮罩 / Esc / 关闭按钮）。 */
  onClose: () => void
  /** 「这件事算完成了」：发送成功后通知外层（外层可据此刷新或什么都不做）。 */
  onDone: () => void
}

/**
 * 蒸馏确认弹层：发送指令 → 回显结果 → 复制兜底。
 *
 * 不写盘、不解析卡片：卡片回填等 CCv3 格式定稿（见文件头）。
 */
export function DistillDialog(props: DistillDialogProps): JSX.Element {
  const { t, onClose, onDone } = props
  const ready = useComposerReady()

  /** 两步：确认 → 已发送。没有第三步，也不再接收任何粘贴内容。 */
  const [step, setStep] = useState<'confirm' | 'result'>('confirm')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | undefined>(undefined)
  const [manual, setManual] = useState('')
  const [savedNote, setSavedNote] = useState('')
  /** 指令是否真的发出去了 —— 决定关弹层时该 onDone() 还是 disarm()。 */
  const sentRef = useRef(false)

  // 开门先看一眼窗口状态：上一次刚存过卡就给一句上下文，别让用户以为要重来
  useEffect(() => {
    let alive = true
    void fetchDistillState()
      .then(state => {
        if (!alive) return
        const name = state.lastSaved?.name ?? ''
        if (name !== '') setSavedNote(t('distill.lastSaved', { name }))
      })
      .catch((error: unknown) => {
        // 状态接口只做锦上添花：读不到不影响主流程，但要留痕（禁止空 catch）
        console.error('[ai-with-u] 读 /distill/state 失败（不影响蒸馏）', error)
      })
    return () => { alive = false }
  }, [t])

  /**
   * 关闭：**没发出去就 disarm**，把这次窗口收掉（否则上一条 arm 会一直挂着）；
   * 发出去了才 onDone()，让外层刷新/收尾。
   *
   * 「忙碌期不许关」**不在这里守**：那属于「这次 Esc/点遮罩算不算数」，交给 `Overlay` 的
   * `onRequestClose={() => !busy}`（见下面的 JSX）。弹层内两个关闭按钮本来就是
   * `disabled={busy}`，所以三条路径口径一致，不会出现「Esc 拦得住、按钮拦不住」。
   */
  const close = useCallback((): void => {
    if (!sentRef.current) {
      void disarmDistill().catch((error: unknown) => {
        console.error('[ai-with-u] 取消蒸馏时 disarm 失败（不影响使用）', error)
      })
    } else {
      onDone()
    }
    onClose()
  }, [onClose, onDone])

  const reasonText = (reason: 'no-dock' | 'flow-failed' | 'insert-failed' | 'submit-failed'): string =>
    sendFailureText(reason, t)

  /**
   * 「开始蒸馏」= arm（开窗口拿指令）→ 发送通道 → 停在第二步如实回显。
   *
   * 具体顺序与降级都在 `armAndSendInstruction` 里（与自创卡补全共用同一份实现）。
   */
  const onStart = (): void => {
    if (busy) return
    setBusy(true)
    setNote(undefined)
    setManual('')
    void (async () => {
      const outcome = await armAndSendInstruction(DISTILL_ARM)
      setStep('result')
      if (!outcome.armed) {
        setNote({ tone: 'err', text: t('distill.armFailed', { reason: outcome.armError ?? '' }) })
        return
      }
      const sent = outcome.send
      setManual(outcome.instruction)
      if (sent === undefined || !sent.ok) {
        setNote({ tone: 'err', text: sent === undefined ? t('distill.insertFailed') : reasonText(sent.reason) })
        return
      }
      sentRef.current = true
      if (sent.mode === 'sent') setNote({ tone: 'ok', text: t('distill.sent') })
      else if (sent.note === 'busy') setNote({ tone: 'warn', text: t('distill.busyFilled') })
      else setNote({ tone: 'warn', text: t('distill.filled') })
    })().catch((error: unknown) => {
      setStep('result')
      setNote({ tone: 'err', text: errorText(error) })
    }).finally(() => setBusy(false))
  }

  const onCopy = (): void => {
    if (manual === '') return
    void copyToClipboard(manual).then(ok => {
      setNote({
        tone: ok ? 'ok' : 'warn',
        text: ok ? t('distill.copied') : t('distill.copyFailed'),
      })
    })
  }

  const failed = note !== undefined && note.tone === 'err'

  /*
    ⚠️ 第 4 轮：这里从「自建 scrim + 自建 dialog」换回了共享的 `Overlay`（`client/parts.tsx`）。
    换掉之后**自动获得**过去手工补的三条兜底，别再在文件里留第二份：
      1. 宿主拖放复位（`resetHostDropState`，Overlay 的卸载 effect）；
      2. 首帧 `data-still`（commit 阶段挂、animationend/兜底摘）——去 blur + 层提升；
      3. `data-state="closing"` 的 160ms 退场（`closing` 由外层 `DialogLayerContext` 广播）。
    并被 `.awu-dialog` 的标准几何接管（620 宽 / 24 圆角）；`.awu-distill-dialog` 那个 760/16 的
    尺寸覆盖类因此不再使用（CSS 侧可删，属 CSS 写域）。
  */
  return (
    <Overlay
      label={t('distill.title')}
      onClose={close}
      /*
        忙碌期（arm / send 在飞）这次 Esc / 点遮罩不算数：返回 false 由 Overlay 吃掉。
        口径与旧的自建 Esc 监听（`if (… || busy) return`）一致，但改成走共享拦截器，
        弹层内按钮将来若去掉 `disabled` 也不会绕过它。
      */
      onRequestClose={() => !busy}
    >
      <div className="awu-dialogHead">
        <IconQuill size={16} />
        <span>{t('distill.title')}</span>
        <RequestCloseButton
          className="awu-iconBtn awu-distill-close"
          label={t('common.close')}
          disabled={busy}
          fallback={close}
        >
          <IconClose size={14} />
        </RequestCloseButton>
      </div>

      <div className="awu-dialogBody">
          {step === 'confirm' ? (
            <>
              <div className="awu-distill-why">{t('distill.why')}</div>

              <ol className="awu-distill-steps">
                <li><span className="awu-distill-num">1</span><span>{t('distill.step1')}</span></li>
                <li><span className="awu-distill-num">2</span><span>{t('distill.step2')}</span></li>
                <li><span className="awu-distill-num">3</span><span>{t('distill.step3')}</span></li>
              </ol>

              {savedNote !== '' && <div className="awu-distill-warn" data-tone="ok">{savedNote}</div>}
              {!ready && <div className="awu-distill-warn" data-tone="warn">{t('distill.noDock')}</div>}

              <div className="awu-distill-hint">{t('distill.savedHint')}</div>
            </>
          ) : (
            <>
              {note !== undefined && (
                <div
                  className="awu-distill-status"
                  data-tone={note.tone === 'err' ? 'danger' : note.tone === 'warn' ? 'warn' : 'ok'}
                  /*
                    播报语义（a11y 自检 ④ 此前把这行登记成"待补"）：
                    `role="status"` 固定为 polite，**不按 tone 切 alert**——同一个节点上改 role
                    的播报行为在 NVDA/JAWS 上不可靠（多数实现只在插入时读一次），err 也走 polite。
                    `aria-live` 显式写上：宿主可能覆盖 role 的隐式 live 值。
                  */
                  role="status"
                  aria-live="polite"
                >
                  {note.text}
                </div>
              )}

              {!failed && <div className="awu-distill-hint">{t('distill.savedHint')}</div>}

              {failed && manual !== '' && (
                <>
                  <label className="awu-label" htmlFor="awu-distill-manual">{t('distill.copy')}</label>
                  <textarea
                    id="awu-distill-manual"
                    className="awu-distill-paste"
                    style={{ minHeight: 72 }}
                    readOnly
                    value={manual}
                    onFocus={event => event.currentTarget.select()}
                  />
                </>
              )}

              <div className="awu-distill-hint">{t('distill.noProgress')}</div>
            </>
          )}
        </div>

        <div className="awu-dialogFoot">
          {step === 'confirm' ? (
            <>
              <RequestCloseButton className="awu-btn" disabled={busy} fallback={close}>
                {t('common.cancel')}
              </RequestCloseButton>
              <button
                type="button"
                className="awu-btn"
                data-kind="primary"
                onClick={onStart}
                disabled={busy || !ready}
                title={ready ? t('distill.start') : t('distill.noDock')}
              >
                <IconQuill size={13} />
                {busy ? t('common.busy') : ready ? t('distill.start') : t('distill.noDockShort')}
              </button>
            </>
          ) : (
            <>
              {failed && manual !== '' && (
                <button type="button" className="awu-btn" onClick={onCopy}>
                  {t('distill.copy')}
                </button>
              )}
              <RequestCloseButton className="awu-btn" kind="primary" fallback={close}>
                {t('distill.done')}
              </RequestCloseButton>
            </>
          )}
        </div>
    </Overlay>
  )
}

/**
 * 面板侧的「蒸馏角色卡」主入口按钮：自带弹层，接线只需要一行。
 *
 * 2026-10-30 视觉反馈后重做（主人原话：「'蒸馏'按钮在面板上有些小了不明显」）：
 *  - 从 `data-size="sm"` + `data-kind="ghost"`（被「新建角色」压住的小字）改成 **默认尺寸 + primary**；
 *  - 文案从「蒸馏」改成完整的「蒸馏角色卡」（`distill.title`），图标保留；
 *  - **不写死尺寸/颜色**：尺寸与配色全部交给 `data-*` 和 `awu-distill-*` 类，面板从 452px 改到 720px
 *    大窗、以及液态玻璃视觉都不需要动这个组件。
 *
 * ```tsx
 * <DistillButton t={t} />          // 只要按钮
 * <DistillEntry t={t} />           // 按钮 + 一行说明（角色簿顶部的独立一块，推荐）
 * ```
 */
export function DistillButton(props: { t: Translate; label?: string }): JSX.Element {
  const { t, label } = props
  const [open, setOpen] = useState(false)
  /**
   * 退场：`open=false` 后先留 `T_EXIT`(160ms) 让 `Overlay` 画完，再真正卸载
   * （契约 §2.2：`Overlay` 自己不接 `open`，卸载时机由调用方决定）。
   * 退场态通过 `DialogLayerContext` 广播给它 —— 不提供 Provider 的话 `closing` 恒 false，
   * 功能正常但退场动画不会播。
   */
  const presence = usePresence(open, T_EXIT)

  /**
   * 把「本层开着」登记到模块级计数里，供面板的 Esc 判断使用。
   * 只认 `open`（不认 presence.mounted）：一旦用户按下 Esc 开始退场，这一层就不再抢 Esc 了，
   * 再按一次关面板是符合预期的。
   */
  useEffect(() => {
    if (!open) return undefined
    overlayOpenCount += 1
    notifyOverlay()
    return () => {
      /*
        下限兜底：模块被重新求值（HMR / 打包出双副本）时模块级变量会归 0，
        而此时**旧副本的 cleanup 仍会跑** → 直接减就是 −1 → 再开一层只回到 0，
        `distillOverlayOpen()` 恒 false，面板的 Esc 判断会重新踩回「Esc 连面板一起关」。
        clamp 到 0 之后，任何残留 cleanup 都不会把计数打到负数。
      */
      overlayOpenCount = Math.max(0, overlayOpenCount - 1)
      notifyOverlay()
    }
  }, [open])

  return (
    <>
      <button
        type="button"
        className="awu-btn awu-distill-cta"
        data-kind="primary"
        title={t('distill.entryTitle')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <IconQuill size={14} />
        {label ?? t('distill.title')}
      </button>
      {presence.mounted && (
        <DialogLayerContext.Provider value={presence.closing}>
          <DistillDialog
            t={t}
            onClose={() => setOpen(false)}
            onDone={() => setOpen(false)}
          />
        </DialogLayerContext.Provider>
      )}
    </>
  )
}

/**
 * 角色簿顶部的**独立一块**：主 CTA + 一行极短说明。
 *
 * 为什么单独做一个组件而不是把说明塞进 `DistillButton`：按钮可以在工具行里内联用，
 * 而「CTA + 说明」是块级排版（`awu-distill-entry` 用 flex 竖排，宽度随容器走），两者共用一个按钮。
 *
 * 文案：`distill.entryHint` 已经并进 `text.ts`（zh/en 都有），所以直接取；
 * 原先那套「key 原样返回就退回 entryTitle」的兜底已删（永不命中的死代码）。
 */
export function DistillEntry(props: { t: Translate; label?: string; hint?: string }): JSX.Element {
  const { t, label, hint: hintProp } = props
  const hint = hintProp ?? t('distill.entryHint')
  return (
    <div className="awu-distill-entry">
      <DistillButton t={t} label={label} />
      <div className="awu-distill-entryHint">{hint}</div>
    </div>
  )
}
