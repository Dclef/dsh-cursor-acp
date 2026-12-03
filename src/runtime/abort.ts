/**
 * 统一的 AbortSignal 辅助函数与错误构造工具。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { BuiltinLlmFailureCode } from '@deepseek-ai/dsh-llm'

export function cursorError(code: string, message: string, cause?: unknown): LlmError {
  return LlmError.fromFailure({ code, message }, cause !== undefined ? { cause } : undefined)
}

export function builtinError(code: BuiltinLlmFailureCode, message: string, cause?: unknown): LlmError {
  return new LlmError(message, code, cause !== undefined ? { cause } : undefined)
}

export function throwIfAborted(signal?: AbortSignal, message = 'Cursor ACP 请求已取消'): void {
  if (!signal?.aborted) return
  const reason = signal.reason
  const detail = reason instanceof Error ? reason.message : typeof reason === 'string' && reason.trim() ? reason.trim() : message
  throw new LlmError(detail, 'ABORTED', reason !== undefined ? { cause: reason } : undefined)
}

export async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal, message = 'Cursor ACP 请求已取消'): Promise<T> {
  if (!signal) return promise
  throwIfAborted(signal, message)
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          const reason = signal.reason
          const detail = reason instanceof Error ? reason.message : typeof reason === 'string' && reason.trim() ? reason.trim() : message
          reject(new LlmError(detail, 'ABORTED', reason !== undefined ? { cause: reason } : undefined))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
