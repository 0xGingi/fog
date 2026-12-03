// Seals call audio and video, frame by frame, off the main thread (see callseal.ts).
// A sealed frame: [a few clear codec bytes][AES-256-GCM ciphertext + tag][12-byte IV].

type Frame = { data: ArrayBuffer; type?: 'key' | 'delta' | 'empty' }
type Op = 'enc' | 'dec'
/** One sender or receiver of connection `id`. */
type Job = { id: string; op: Op; readable: ReadableStream<Frame>; writable: WritableStream<Frame> }
/** The connection's keys, once the offer and answer have crossed. Neither: the other side can't seal. */
type Keys = { id: string; keys: { enc?: string; dec?: string } }

/**
 * Bytes left readable at the start of a frame: the browser's own packetizer reads them to tell key
 * frames apart (VP8: 10 on a key frame, 3 otherwise) and to read the Opus header (1). They are
 * authenticated (GCM additional data), just not hidden.
 */
const clear = (f: Frame) => (f.type === undefined ? 1 : f.type === 'key' ? 10 : 3)
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

// Transforms are attached as soon as a track is added (Chrome ignores one attached later), before
// the keys are known. No media flows until the answer is applied, and the keys are posted before that.
const waiting = new Map<string, { keys: Promise<Keys['keys']>; got: (k: Keys['keys']) => void }>()
function keysFor(id: string) {
  let w = waiting.get(id)
  if (!w) {
    let got!: (k: Keys['keys']) => void
    w = { keys: new Promise((res) => (got = res)), got }
    waiting.set(id, w)
  }
  return w
}

function run({ id, op, readable, writable }: Job) {
  const key = keysFor(id).keys.then((k) => (k[op] ? crypto.subtle.importKey('raw', unb64(k[op]), 'AES-GCM', false, [op === 'enc' ? 'encrypt' : 'decrypt']) : null))
  let told = false
  const seal = async (f: Frame, ctl: TransformStreamDefaultController<Frame>) => {
    const k = await key
    const data = new Uint8Array(f.data)
    // No key: the other side can't seal frames. Media passes through untouched (still DTLS-SRTP).
    if (!k || !data.length) return ctl.enqueue(f)
    const n = Math.min(clear(f), data.length)
    const head = data.subarray(0, n)
    let out: Uint8Array
    if (op === 'enc') {
      // ponytail: a random IV per frame costs 12 bytes each; safe for 2^32 frames per key (over a year of video).
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: head }, k, data.subarray(n)))
      out = new Uint8Array(n + ct.length + 12)
      out.set(ct, n)
      out.set(iv, n + ct.length)
    } else {
      // Not sealed, or not with this key: dropped, never played.
      if (data.length < n + 28) return
      const end = data.length - 12
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(end), additionalData: head }, k, data.subarray(n, end)).catch(() => null)
      if (!pt) return
      out = new Uint8Array(n + pt.byteLength)
      out.set(new Uint8Array(pt), n)
    }
    out.set(head)
    f.data = out.buffer as ArrayBuffer
    ctl.enqueue(f)
    // Proof for the page that frames really go through here (see `sealing` in callseal.ts).
    if (!told) ((told = true), self.postMessage(`${id}.${op}`))
  }
  readable.pipeThrough(new TransformStream({ transform: seal })).pipeTo(writable).catch(() => {})
}

// RTCRtpScriptTransform (the standard) hands us the streams in an event...
;(self as unknown as { onrtctransform: (e: { transformer: { options: { id: string; op: Op }; readable: Job['readable']; writable: Job['writable'] } }) => void }).onrtctransform = (e) =>
  run({ ...e.transformer.options, readable: e.transformer.readable, writable: e.transformer.writable })
// ...Chrome's older API (createEncodedStreams) posts them. The keys always come by message.
self.onmessage = (e: MessageEvent<Job | Keys>) => {
  if (!('keys' in e.data)) return run(e.data)
  keysFor(e.data.id).got(e.data.keys)
  // Whatever attaches after this still finds the keys; the entry goes when the worker does.
}
