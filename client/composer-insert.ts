/**
 * DSH 0.4 InputActions.insertText(text, span) 的轻量适配。
 *
 * 0.4 的 `span` 是 `captureInsertion()` 当场返回的草稿版本快照，缺了它实现会直接
 * 读 `span.draftRev` 抛错。因此这里只做三件事：
 *   1. 每次尝试插入前现抓一次快照；
 *   2. `insertText` 返回 false（草稿版本变化 / 冻结 / 卸载，此时并未写入）时，
 *      重抓一份快照只重试一次；抛错不重试，避免把真实故障重复执行两遍；
 *   3. 缺 `captureInsertion`、取快照抛错/为空、`insertText` 抛错都走 `onError` 留痕。
 *
 * 不依赖 React/DOM，纯控制流，方便 Node 侧用 `client/composer-insert.ts` 做契约自检；
 * 正式打包仍由 esbuild 从 distill.tsx 一并打进 `lib/client.js`。
 */
export interface ComposerInsertAdapter {
  /** 调 `InputActions.insertText(text, span)`，把它是否返回 true 归一成布尔值。 */
  insertText: (text: string, span: unknown) => boolean
  /** 调 `InputActions.captureInsertion()`，取本次插入的草稿版本快照。 */
  captureInsertion?: () => unknown
  /** 诊断日志出口；默认静默，调用方通常传 `console.error`。 */
  onError?: (message: string, error?: unknown) => void
}

type InsertAttempt = 'ok' | 'retry' | 'failed'

function attemptInsert(adapter: ComposerInsertAdapter, instruction: string): InsertAttempt {
  const { insertText, captureInsertion, onError } = adapter
  if (captureInsertion === undefined) {
    onError?.('宿主未提供 captureInsertion，无法按 DSH 0.4 契约插入指令')
    return 'failed'
  }
  let span: unknown
  try {
    span = captureInsertion()
  } catch (error) {
    onError?.('captureInsertion 失败', error)
    return 'failed'
  }
  if (span === undefined || span === null) {
    onError?.('captureInsertion 返回空快照，放弃插入')
    return 'failed'
  }
  try {
    return insertText(instruction, span) === true ? 'ok' : 'retry'
  } catch (error) {
    onError?.('insertText 抛错', error)
    return 'failed'
  }
}

/** 把一条指令插进当前输入框；成功返回 true，任何失败返回 false（调用方据此保留复制兜底）。 */
export function insertInstructionWithFreshSpan(
  adapter: ComposerInsertAdapter,
  instruction: string,
): boolean {
  const first = attemptInsert(adapter, instruction)
  if (first === 'ok') return true
  if (first === 'failed') return false
  // first === 'retry'：0.4 的 false 仅表示本次没写进去（版本不符 / 冻结 / 卸载），重抓快照重试一次安全。
  return attemptInsert(adapter, instruction) === 'ok'
}
