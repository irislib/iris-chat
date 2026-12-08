import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserCallMedia, type CallMediaCallbacks } from './callMedia'
import type { MediaFrame } from '@iris/calls/protocolV3'

const codec = vi.hoisted(() => ({
  encode: vi.fn(() => new Uint8Array([0xf8, 0x01, 0x02, 0x03])),
  decode: vi.fn(() => new Float32Array(960)),
  close: vi.fn(),
}))
vi.mock('@iris/calls/opus', () => ({
  CallOpus: { open: async () => codec },
  isDtxPacket: (packet: Uint8Array) => packet.length <= 2,
}))

let node: { port: { onmessage?: (event: { data: object }) => void; postMessage: ReturnType<typeof vi.fn> } }
let media: BrowserCallMedia
let send: ReturnType<typeof vi.fn>
let audioClockLag = 0
const audio = (seq: number): MediaFrame => ({ kind: 1, seq, timestamp: seq * 20000, key: true, bytes: new Uint8Array([seq]) })
const event = (data: object) => node.port.onmessage!({ data })

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] })
  vi.clearAllMocks()
  audioClockLag = 0
  const track = { enabled: false, stop: vi.fn() }
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] }) } })
  vi.stubGlobal('AudioContext', class {
    get currentTime() { return (performance.now() - audioClockLag) / 1000 }
    audioWorklet = { addModule: async () => {} }
    createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} })
    resume = async () => {}
    close = async () => {}
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = { onmessage: undefined, postMessage: vi.fn() }
    constructor() { node = this }
    connect() {}
    disconnect() {}
  })
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:call-audio', revokeObjectURL: () => {} })
  send = vi.fn(async () => {})
  media = new BrowserCallMedia({ send, feedback: vi.fn(), highestVideo: () => undefined } as unknown as CallMediaCallbacks)
  await media.open(false)
  media.setState(true, false, false, false)
})

afterEach(() => { media?.stop(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('device-paced browser call media', () => {
  it('decodes only when the audio rendering thread asks for its next block', () => {
    media.receive(audio(0))
    vi.advanceTimersByTime(60)
    expect(codec.decode).not.toHaveBeenCalled()
    event({ playout: .06 })
    expect(codec.decode).toHaveBeenCalledExactlyOnceWith(new Uint8Array([0]), false)
    expect(node.port.postMessage).toHaveBeenCalledWith({ pcm: expect.any(Float32Array) }, expect.any(Array))
  })

  it('drops stale microphone transfers instead of timestamping them as fresh speech', () => {
    vi.advanceTimersByTime(200)
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(node.port.postMessage).toHaveBeenCalledWith({ captured: true })
    event({ pcm: new Float32Array(960), capturedAt: .18 })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0].timestamp).toBe(180000)
  })

  it('acknowledges microphone transfers while muted so unmuting cannot deadlock capture', () => {
    media.setState(true, true, false, false)
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(node.port.postMessage).toHaveBeenCalledWith({ captured: true })
  })

  it('advances the jitter window when old packets are evicted', () => {
    for (let seq = 0; seq < 32; seq++) media.receive(audio(seq))
    vi.advanceTimersByTime(60)
    event({ playout: .06 })
    expect(codec.decode).toHaveBeenCalledExactlyOnceWith(new Uint8Array([16]), false)
  })

  it('acknowledges stale device deadlines without decoding obsolete audio', () => {
    media.receive(audio(0))
    vi.advanceTimersByTime(160)
    event({ playout: .02 })
    expect(codec.decode).not.toHaveBeenCalled()
    expect(node.port.postMessage).toHaveBeenCalledWith({ played: true })
    event({ playout: .16 })
    expect(codec.decode).toHaveBeenCalledOnce()
  })

  it.each([0, 0xffffffff])('accepts the first speech after a mute even when concealment advanced sequence %i', (firstSeq: number) => {
    media.receive({ ...audio(firstSeq), timestamp: 0 })
    for (let time = 20; time <= 180; time += 20) {
      vi.advanceTimersByTime(20)
      event({ playout: time / 1000 })
    }
    vi.advanceTimersByTime(820)
    codec.decode.mockClear()
    const resumedSeq = (firstSeq + 1) >>> 0
    media.receive({ ...audio(resumedSeq), timestamp: 1000000 })
    vi.advanceTimersByTime(40)
    event({ playout: 1.04 })
    expect(codec.decode).toHaveBeenCalledExactlyOnceWith(new Uint8Array([resumedSeq]), false)
  })

  it('does not restart playout for an old duplicate after an idle gap', () => {
    media.receive(audio(0))
    vi.advanceTimersByTime(40)
    event({ playout: .04 })
    vi.advanceTimersByTime(960)
    codec.decode.mockClear()
    media.receive(audio(0))
    vi.advanceTimersByTime(40)
    event({ playout: 1.04 })
    expect(codec.decode).not.toHaveBeenCalled()
  })

  it('keeps audio on the shared call timeline after the audio device clock pauses', () => {
    audioClockLag = 1000
    vi.advanceTimersByTime(1020)
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0][0].timestamp).toBe(1000000)
  })

  it('suppresses Opus DTX silence stubs on the wire while advancing sequence numbers', () => {
    codec.encode
      .mockReturnValueOnce(new Uint8Array([0xf8, 1, 2, 3]))
      .mockReturnValueOnce(new Uint8Array([0xf8]))
      .mockReturnValueOnce(new Uint8Array([0xf8, 0]))
      .mockReturnValueOnce(new Uint8Array([0xf8, 4, 5, 6]))
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    event({ pcm: new Float32Array(960), capturedAt: 0 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][0].seq).toBe(0)
    expect(send.mock.calls[1][0].seq).toBe(3)
  })
})
