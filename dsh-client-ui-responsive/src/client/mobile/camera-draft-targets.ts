import { SESSION_ID_ATTRIBUTE } from './session-marker.ts'

interface Target { sessionId?: string }

/** One per page. Only ordinary camera captures lack a target in the host queue. */
export class CameraDraftTargets {
  private capture?: Target & { waitingSince?: number }
  private readonly receipts = new Map<string, Target & { expires: number }>()
  private readonly entries = new Map<string, Target>()

  begin(): void {
    this.capture = { sessionId: document.documentElement.getAttribute(SESSION_ID_ATTRIBUTE)?.trim() || undefined }
  }

  finish(reply: Record<string, unknown> | null): void {
    const capture = this.capture
    this.capture = undefined
    if (!capture || reply?.ok !== true || typeof reply.path !== 'string' || typeof reply.bytes !== 'number') return
    // FileIncoming.copyIn chooses a unique name. The queue exposes its basename and size.
    const name = reply.path.slice(reply.path.lastIndexOf('/') + 1)
    if (!name) return
    const now = Date.now()
    for (const [key, value] of this.receipts) if (value.expires <= now) this.receipts.delete(key)
    this.receipts.set(reply.bytes + ':' + name, { sessionId: capture.sessionId, expires: now + 10 * 60_000 })
  }

  /** Undefined defers this item. A target without a session means create a blank session. */
  resolve(item: { entryId: string, name: string, bytes: number }, current: string | undefined): Target | undefined {
    const pinned = this.entries.get(item.entryId)
    if (pinned) return pinned
    const key = item.bytes + ':' + item.name
    const receipt = this.receipts.get(key)
    this.receipts.delete(key)
    const now = Date.now()
    if (receipt && receipt.expires > now) {
      this.entries.set(item.entryId, receipt)
      return receipt
    }
    // The queue can win the race with onPhotoCaptured. Allow one poll interval for
    // the receipt. If it never arrives, avoid guessing a different chat after a switch.
    if (this.capture) {
      this.capture.waitingSince ??= now
      if (now - this.capture.waitingSince < 4000) return undefined
      if (current !== this.capture.sessionId) current = undefined
    }
    const target = { sessionId: current }
    this.entries.set(item.entryId, target)
    return target
  }

  forget(entryId: string): void {
    this.entries.delete(entryId)
  }
}
