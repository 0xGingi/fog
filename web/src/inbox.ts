// A relay item may be a message, a receipt or a change on another device.
// Its server timestamp is separate from any date supplied by the sender.
export type Envelope = {
  id: number; ts: number; from: string | null; dev?: number; sealed?: boolean; body: string
}
export type Arrival = { id: number; ts: number; replay?: boolean }
export type SyncProgress = { total: number; saved: number; paused?: boolean }

export const PAGE_SIZE = 64

/** Collect individual frames from an older relay or a suspended web view
 * into the same bounded pages as the modern replay protocol. */
export class InboxBuffer {
  private items: Envelope[] = []
  private bytes = 0

  add(m: Envelope) {
    this.items.push(m)
    this.bytes += m.body.length
    if (this.items.length >= PAGE_SIZE || this.bytes >= 256 * 1024) return this.take()
  }

  take() {
    const items = this.items
    this.items = []
    this.bytes = 0
    return items
  }
}

export type Receipt =
  | { t: 'receipt'; ids: string[]; s: 'delivered' | 'read'; g?: string }
  | { t: 'sk-ack'; g: string; id: string; received: boolean; ref?: string }

/** A receipt never crosses a conversation, sender or read/delivered boundary. */
export class Receipts {
  private pending = new Map<string, { peer: string; packet: Receipt }>()

  add(peer: string, packet: Receipt) {
    // A sender distributes the same chain with every message until the
    // offline device confirms it. Confirm once, but preserve each repair.
    if (packet.t === 'sk-ack') {
      const key = [peer, packet.g, packet.id, packet.received ? 'ok' : packet.ref].join('/')
      this.pending.set(key, { peer, packet })
      return
    }
    const key = peer + '/' + (packet.g ?? '') + '/' + packet.s
    const existing = this.pending.get(key)
    if (existing?.packet.t === 'receipt') existing.packet.ids.push(...packet.ids)
    else this.pending.set(key, { peer, packet: { ...packet, ids: [...packet.ids] } })
  }

  snapshot() {
    return Array.from(this.pending.values(), ({ peer, packet }) => ({
      peer, packet: packet.t === 'receipt' ? { ...packet, ids: [...packet.ids] } : packet,
    }))
  }

  take() {
    const next = this.pending.entries().next()
    if (next.done) return
    const [key, { peer, packet }] = next.value
    if (packet.t === 'sk-ack' || packet.ids.length <= 256) {
      this.pending.delete(key)
      return { peer, packet }
    }
    return { peer, packet: { ...packet, ids: packet.ids.splice(0, 256) } }
  }
}

/** A suspended web view may resume with old frames on a still-open socket.
 * Use the relay's clock when available, never the sender's message timestamp. */
export function queuedBeforeResume(ts: number, now: number, resumedAt: number, relayClock = true) {
  // Old relays don't tell us their time. Use the device clock only for
  // the initial burst on resume, so clock skew can't mute a live socket.
  if (!relayClock && (!resumedAt || now - resumedAt > 5000)) return false
  return ts < resumedAt || now - ts > 30_000
}
