import { NATIVE_CONTROL_OPERATIONS, type NativeControlReply } from './native-bridge.js'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

const operations: readonly string[] = NATIVE_CONTROL_OPERATIONS
const phases = ['prepared', 'dispatching', 'unknown', 'settled', 'cancelled']
const backends = ['a11y', 'shizuku', 'root', 'browserHost', 'webViewHost', 'local']
const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const object = (value: unknown): NativeControlReply =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as NativeControlReply : {}

function counts(raw: unknown, fields: readonly string[]) {
  const values = object(raw)
  const result: Record<string, number> = {}
  for (const key of fields) {
    const n = values[key]
    if (number(n)) result[key] = n
  }
  return result
}

// Summaries are process observations, not authority to dispatch. Do not echo
// untrusted error strings, fingerprints, receipt bodies, or arbitrary call IDs.
export function statusDiagnostics(reply: NativeControlReply): Record<string, JsonValue> {
  const diagnostics: Record<string, JsonValue> = {}
  if (reply.ok === false && reply.code === 'operation-unknown') {
    const { callId, operation, admittedAtMs, cause } = object(reply.blockingCall)
    switch (cause) {
      case 'restart': diagnostics.reason = '进程重启时没有拿到确定结果。'; break
      case 'cancelled-in-flight': diagnostics.reason = '操作派发后才收到取消请求。'; break
      case 'timeout': diagnostics.reason = '等待操作结果超时。'; break
      case 'persistence': diagnostics.reason = '执行记录未能可靠保存。'; break
    }
    diagnostics.hint = '上次操作可能已执行。请先核实实际结果，不要自动重发或更换编号重试。结果未确认时可继续无关操作。'
    if (typeof callId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(callId)) {
      diagnostics.blockingCallId = callId
    }
    if (typeof operation === 'string' && operations.includes(operation)) diagnostics.operation = operation
    if (number(admittedAtMs) && admittedAtMs > 0) diagnostics.admittedAtMs = admittedAtMs
  } else if (reply.ok === true && reply.code === 'capabilities') {
    const { kind, observedAtMs, plannedBackends, webViewHost } = object(reply.availability)
    if (kind === 'policy-snapshot') {
      const routes: Record<string, string[]> = {}
      for (const op of operations) {
        const list = object(plannedBackends)[op]
        if (Array.isArray(list)) routes[op] = backends.filter(name => list.includes(name))
      }
      diagnostics.hint = '通道状态和候选路径为采样时的策略判断，不是实机探活。实际执行前会重新核验。'
      if (number(observedAtMs) && observedAtMs > 0) diagnostics.observedAtMs = observedAtMs
      if (typeof webViewHost === 'string' &&
        ['unknown', 'host-unavailable', 'background', 'document-unavailable', 'foreground-document'].includes(webViewHost)) {
        diagnostics.webViewHost = webViewHost
      }
      diagnostics.plannedBackends = routes
    }
  } else if (reply.ok === false && reply.code === 'capacity-exhausted') {
    diagnostics.hint = '账本容量或预留空间不足。等待在途请求结束，先核实未知操作的实际结果，不要清空记录重试。'
  } else return {}

  const { count, limit, retireCompleted, byPhase, byOperation, workingCount, workingLimit, byteLimit,
    snapshotBytes, reservedBytes } = object(reply.ledger)
  if (number(count) && number(limit) && typeof retireCompleted === 'boolean') {
    const known = counts(byOperation, operations)
    const pressure: Record<string, number> = reply.code === 'capacity-exhausted' && number(snapshotBytes) && number(reservedBytes)
      ? { snapshotBytes, reservedBytes } : {}
    if (retireCompleted && pressure.reservedBytes === 0) {
      diagnostics.hint = '当前没有已预留的在途请求。请保留账本并提供容量与阶段统计以便排查，不要重启、清账或重放未知操作。'
    }
    diagnostics.ledger = { count, limit, retireCompleted,
      ...pressure,
      ...(number(workingCount) && number(workingLimit) && number(byteLimit)
        ? { workingCount, workingLimit, byteLimit } : {}), byPhase: counts(byPhase, phases), byOperation: known,
      other: Math.max(0, count - Object.values(known).reduce((sum, value) => sum + value, 0)) }
  }
  return Object.keys(diagnostics).length ? { diagnostics } : {}
}
