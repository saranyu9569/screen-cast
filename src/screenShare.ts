// Screen sharing without WebRTC: the instructor's browser encodes the screen once with WebCodecs,
// the server relays the chunks over the existing WebSocket, and each viewer decodes them.
// Chunk wire format: [1 byte: 1 = keyframe, 0 = delta][8 bytes: timestamp µs, float64 LE][encoded data]

const FPS = 15
const KEYFRAME_EVERY = FPS * 2 // late joiners and dropped chunks recover within ~2s
const REPEAT_MS = 2000 // a still screen re-sends its last frame as a keyframe this often
const BITRATE = 1_200_000
const MAX_BACKLOG_BYTES = 512 * 1024 // upload falling behind: skip frames rather than build up delay

// H.264 in Annex B carries its own setup data in every keyframe, so viewers need nothing but the codec string.
const CODECS = ['avc1.42E028', 'vp8']

export function packChunk(chunk: EncodedVideoChunk): ArrayBuffer {
  const buf = new ArrayBuffer(9 + chunk.byteLength)
  const view = new DataView(buf)
  view.setUint8(0, chunk.type === 'key' ? 1 : 0)
  view.setFloat64(1, chunk.timestamp, true)
  chunk.copyTo(new Uint8Array(buf, 9))
  return buf
}

export function unpackChunk(buf: ArrayBuffer): EncodedVideoChunk | null {
  if (buf.byteLength <= 9) return null
  const view = new DataView(buf)
  return new EncodedVideoChunk({
    type: view.getUint8(0) === 1 ? 'key' : 'delta',
    timestamp: view.getFloat64(1, true),
    data: new Uint8Array(buf, 9),
  })
}

// shortcut: capture needs MediaStreamTrackProcessor (Chrome/Edge) so it keeps running while the instructor
// is on another tab or app; add a Worker-based reader if Safari/Firefox instructors must share too.
export const canShareScreen = () =>
  !!nativeApp() ||
  (typeof VideoEncoder !== 'undefined' && 'MediaStreamTrackProcessor' in window && !!navigator.mediaDevices?.getDisplayMedia)

// Inside the VIEW Android app (android/), the tablet can't capture its screen from the web page, so the app does it
// natively and streams the same chunk format straight to the server. It tells the page when sharing ends with a
// 'viewnative-share-ended' window event.
type NativeApp = {
  startScreenShare(token: string): void
  stopScreenShare(): void
  isSharing(): boolean
  changeServer(): void
}
export const nativeApp = () => (window as unknown as { ViewNative?: NativeApp }).ViewNative

export const canViewScreen = () => typeof VideoDecoder !== 'undefined'

type ShareHandlers = {
  onStart: (codec: string) => void
  onChunk: (chunk: ArrayBuffer) => void
  backlog: () => number
  onEnd: () => void
}

/** Asks the user what to share and starts streaming. Resolves with the captured stream and a stop function. */
export async function startScreenShare({ onStart, onChunk, backlog, onEnd }: ShareHandlers) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: FPS } },
    audio: false,
  })
  const track = stream.getVideoTracks()[0]

  let codec = ''
  let encoder: VideoEncoder | null = null
  let size = ''
  let frameCount = 0
  let failures = 0
  let stopped = false
  // A still screen delivers no new frames, so the newest one is kept and re-sent as a keyframe every couple of
  // seconds (like KEY_REPEAT_PREVIOUS_FRAME_AFTER on Android). Without it, viewers who (re)join see nothing until
  // the screen changes, and Chrome reclaims the idle encoder of a hidden tab, which used to end the share.
  let last: VideoFrame | null = null
  let lastAt = 0 // when `last` was captured
  let lastSentAt = 0 // when a frame was last encoded, captured or repeated
  let queue = Promise.resolve() // encodes run one at a time, since configuring awaits

  const configure = async (width: number, height: number) => {
    // H.264 needs even dimensions; the encoder scales the frame to fit.
    const config: VideoEncoderConfig = {
      codec: '', width: width & ~1, height: height & ~1, bitrate: BITRATE, framerate: FPS,
      latencyMode: 'realtime', avc: { format: 'annexb' },
    }
    for (const c of CODECS) {
      if ((await VideoEncoder.isConfigSupported({ ...config, codec: c })).supported) {
        if (encoder?.state === 'configured') encoder.close()
        encoder = new VideoEncoder({
          output: (chunk) => { failures = 0; onChunk(packChunk(chunk)) },
          // The browser can close the encoder (reclaimed in a background tab, GPU reset): the next frame
          // reconfigures it. Only an encoder that keeps failing ends the share.
          error: () => { if (++failures > 3) stop() },
        })
        encoder.configure({ ...config, codec: c })
        if (c !== codec) onStart((codec = c))
        frameCount = 0 // next frame is a keyframe
        return
      }
    }
    throw new Error('เบราว์เซอร์นี้เข้ารหัสวิดีโอไม่ได้')
  }

  const encode = async (frame: VideoFrame, forceKey: boolean) => {
    const nextSize = `${frame.displayWidth}x${frame.displayHeight}`
    if (nextSize !== size || encoder?.state !== 'configured') {
      size = nextSize
      await configure(frame.displayWidth, frame.displayHeight)
    }
    if (stopped) return
    const busy = encoder!.encodeQueueSize > 2 || backlog() > MAX_BACKLOG_BYTES
    const key = forceKey || frameCount % KEYFRAME_EVERY === 0
    if (!busy || key) {
      encoder!.encode(frame, { keyFrame: key })
      frameCount++
    }
  }
  const run = (fn: () => Promise<void>) => (queue = queue.then(fn))

  // Hidden tabs throttle main-thread timers to once a minute; a worker's timer keeps its pace.
  const ticker = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${REPEAT_MS / 2})`])))
  ticker.onmessage = () => {
    const now = performance.now()
    if (stopped || !last || now - lastSentAt < REPEAT_MS) return
    lastSentAt = now
    const copy = new VideoFrame(last, { timestamp: last.timestamp + (now - lastAt) * 1000 })
    run(() => encode(copy, true)).finally(() => copy.close()).catch(stop)
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    ticker.terminate()
    track.stop()
    if (encoder?.state === 'configured') encoder.close()
    last?.close()
    last = null
    onEnd()
  }
  track.addEventListener('ended', stop) // the browser's own "Stop sharing" button

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- not in the DOM typings yet
  const processor = new (window as any).MediaStreamTrackProcessor({ track })
  const reader: ReadableStreamDefaultReader<VideoFrame> = processor.readable.getReader()
  ;(async () => {
    try {
      while (!stopped) {
        const { value: frame, done } = await reader.read()
        if (done || !frame) break
        if (stopped) {
          frame.close()
          break
        }
        last?.close()
        last = frame
        lastAt = lastSentAt = performance.now()
        await run(() => encode(frame, false))
      }
    } catch {
      // fall through to stop
    }
    stop()
  })()

  return { stream, stop }
}
