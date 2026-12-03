// Post-quantum protection for call media. WebRTC agrees its own media keys (DTLS) with whatever the
// browser offers, today usually plain elliptic curves, so a recorded call could be opened later by a
// quantum computer. Here each side makes a random 256-bit key for what it sends and passes it along in
// its offer or answer, which travel inside the Signal session (PQXDH + SPQR). Every audio and video
// frame is sealed with AES-256-GCM under that key (in a worker) before WebRTC encrypts it again.

type Sealable = (RTCRtpSender | RTCRtpReceiver) & { createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream } }

const scripted = typeof RTCRtpScriptTransform !== 'undefined'
/** Chrome's older API: the connection has to be created asking for it, and then every sender and receiver must be piped. */
const legacy = !scripted && typeof RTCRtpSender !== 'undefined' && 'createEncodedStreams' in RTCRtpSender.prototype
/** Can this browser seal frames at all? (Every current one can; without it a call is DTLS-SRTP only.) */
export const canSeal = scripted || legacy
/** Extra RTCPeerConnection options sealing needs. */
export const sealConfig = (legacy ? { encodedInsertableStreams: true } : {}) as RTCConfiguration

/** Transforms that have sealed or opened a frame, as "<connection id>.<enc|dec>" (reported by the worker). */
const working = new Set<string>()
let w: Worker | null = null
function worker() {
  if (!w) {
    w = new Worker(new URL('./callseal.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e) => working.add(e.data)
  }
  return w
}

const isKey = (k: unknown): k is string => typeof k === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(k)
/** Per connection: its id in the worker, our sending key, which senders/receivers are piped, and whether both sides seal. */
const conns = new WeakMap<RTCPeerConnection, { id: string; key: string; piped: WeakSet<Sealable>; on?: boolean }>()

/**
 * Pipe every sender and receiver of `p` through the worker. Call right after adding our tracks
 * (Chrome ignores a transform attached to a sender any later) and again via `seal`. Frames wait in
 * the worker until `seal` tells it the keys; none flow before the answer is applied anyway.
 */
export function prepare(p: RTCPeerConnection) {
  if (!canSeal) return
  let c = conns.get(p)
  if (!c) conns.set(p, (c = { id: crypto.randomUUID(), key: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))), piped: new WeakSet() }))
  const { id, piped } = c
  const attach = (x: Sealable, op: 'enc' | 'dec') => {
    if (piped.has(x)) return
    piped.add(x)
    if (scripted) return void (x.transform = new RTCRtpScriptTransform(worker(), { id, op }))
    const { readable, writable } = x.createEncodedStreams!()
    worker().postMessage({ id, op, readable, writable }, [readable, writable])
  }
  p.getSenders().forEach((s) => attach(s, 'enc'))
  p.getReceivers().forEach((r) => attach(r, 'dec'))
}

/** Our sending key for this connection, to put in the offer. Nothing if this browser can't seal frames. */
export const offerKey = (p: RTCPeerConnection) => conns.get(p)?.key
/** Our sending key, to put in the answer to an offer that came with the key `theirs`. Nothing if either side can't seal. */
export const answerKey = (p: RTCPeerConnection, theirs: unknown) => (isKey(theirs) ? conns.get(p)?.key : undefined)

/**
 * Seal what we send with our key and open what we receive with `theirs`. Call once the connection
 * has all its senders and receivers and before media can flow: after setRemoteDescription(offer)
 * when answering, before setRemoteDescription(answer) when offering.
 */
export function seal(p: RTCPeerConnection, theirs: unknown) {
  const c = conns.get(p)
  if (!c || c.on !== undefined) return
  // The receivers an offer just created.
  prepare(p)
  // ponytail: a peer on an older Fog sends no key and the call falls back to DTLS-SRTP alone.
  // Refuse instead (and say so on the call screen) once those versions are gone.
  c.on = isKey(theirs)
  worker().postMessage({ id: c.id, keys: c.on ? { enc: c.key, dec: theirs } : {} })
}

/**
 * Is this connection's media really being sealed? Browsers have been seen to ignore a transform
 * without a word, which would send or play frames unsealed. So: once a fair number of packets have
 * gone out (or come in), the worker must have sealed (or opened) at least one frame. False means
 * hang up. True also for a call that never was to be sealed (an older app on the other side).
 */
export async function sealing(p: RTCPeerConnection) {
  const c = conns.get(p)
  if (!c?.on) return true
  let sent = 0
  let got = 0
  ;(await p.getStats()).forEach((s) => {
    if (s.type === 'outbound-rtp') sent += s.packetsSent ?? 0
    if (s.type === 'inbound-rtp') got += s.packetsReceived ?? 0
  })
  return (sent < 100 || working.has(`${c.id}.enc`)) && (got < 100 || working.has(`${c.id}.dec`))
}

/**
 * Video goes as VP8 when frames are sealed. The packetizer has to parse H.264 (and would choke on
 * ciphertext), while VP8 only needs the few header bytes the worker leaves readable. Call before
 * createOffer, and between setRemoteDescription(offer) and createAnswer.
 * ponytail: VP8 is encoded in software on most phones (more battery on video calls); sealing H.264
 * around its NAL headers would bring the hardware encoder back.
 */
export function sealableVideo(p: RTCPeerConnection) {
  if (!canSeal) return
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs.filter((c) => /^video\/(VP8|rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType))
  if (!codecs?.some((c) => /VP8/i.test(c.mimeType))) return
  for (const t of p.getTransceivers()) {
    if ((t.sender.track ?? t.receiver.track).kind !== 'video') continue
    try {
      t.setCodecPreferences(codecs)
    } catch {
      // Left as the browser had it.
    }
  }
}
