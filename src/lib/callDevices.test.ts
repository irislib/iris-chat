import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserCallMedia, type CallMediaCallbacks } from './callMedia'
import { GroupCallMedia } from './groupCallMedia'
import type { CallDeviceState } from './callDevices'

vi.mock('@iris/calls/opus', () => ({ CallOpus: { open: async () => ({ close: vi.fn(), encode: () => new Uint8Array([0xf8, 1]) }) }, isDtxPacket: () => false }))
class Track {
  enabled = false
  readyState = 'live'
  constructor(readonly id: string, readonly kind: 'audio' | 'video' = 'audio', readonly facingMode?: 'user' | 'environment') {}
  getSettings() { return { deviceId: this.id, ...(this.facingMode ? { facingMode: this.facingMode } : {}), width: 1280, height: 720 } }
  stop = vi.fn(() => { this.readyState = 'ended' })
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks() { return this.tracks }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio') }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video') }
  removeTrack(track: Track) { const i = this.tracks.indexOf(track); if (i >= 0) this.tracks.splice(i, 1) }
  addTrack(track: Track) { this.tracks.push(track) }
}
let media: BrowserCallMedia
let initial: Track
let devices: Array<{ deviceId: string; kind: string; label: string }>
let states: CallDeviceState[]
let getUserMedia: ReturnType<typeof vi.fn>
let enumerateDevices: ReturnType<typeof vi.fn>
let setSinkId: ReturnType<typeof vi.fn>
let contextCount: number
let callbacks: CallMediaCallbacks
let sources: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }>
const latest = () => states.at(-1)!
beforeEach(async () => {
  vi.useFakeTimers()
  initial = new Track('first')
  states = []; sources = []; contextCount = 0
  devices = [
    { deviceId: 'first', kind: 'audioinput', label: 'Built-in microphone' },
    { deviceId: 'usb', kind: 'audioinput', label: 'USB microphone' },
    { deviceId: 'headphones', kind: 'audiooutput', label: 'Headphones' },
  ]
  getUserMedia = vi.fn(async () => new Stream([initial]))
  enumerateDevices = vi.fn(async () => devices)
  setSinkId = vi.fn(async () => {})
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() } })
  vi.stubGlobal('AudioContext', class {
    audioWorklet = { addModule: async () => {} }
    setSinkId = setSinkId
    constructor() { contextCount++ }
    createMediaStreamSource() {
      const source = { connect: vi.fn(), disconnect: vi.fn() }; sources.push(source); return source
    }
    resume = async () => {}
    close = vi.fn(async () => {})
  })
  vi.stubGlobal('AudioWorkletNode', class {
    port = { postMessage: vi.fn() }
    connect() {}
    disconnect() {}
  })
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:audio', revokeObjectURL() {} })
  callbacks = { send: vi.fn(), feedback: vi.fn(), highestVideo: () => undefined, remoteVideo: vi.fn(), requestKeyframe: vi.fn(), devices: value => states.push(value), deviceError: vi.fn(), streamChanged: vi.fn() }
  media = new BrowserCallMedia(callbacks)
  await media.open(false)
  media.setState(true, false, false, false)
})
afterEach(() => { media.stop(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('changing call audio devices', () => {
  it('replaces capture without restarting playback or the call and keeps mute', async () => {
    const next = new Track('usb')
    getUserMedia.mockResolvedValueOnce(new Stream([next]))
    media.setState(true, true, false, false)
    await media.selectDevice('microphone', 'usb')
    expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expect.objectContaining({ deviceId: { exact: 'usb' }, echoCancellation: true }), video: false })
    expect(initial.stop).toHaveBeenCalledOnce()
    expect(next.enabled).toBe(false)
    expect(sources[0].disconnect).toHaveBeenCalledOnce()
    expect(sources[1].connect).toHaveBeenCalledOnce()
    expect(contextCount).toBe(1)
    expect(latest().microphone).toBe('usb')
    media.setState(true, false, false, false)
    expect(next.enabled).toBe(true)
  })
  it('keeps the old microphone on permission or connection failure', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
    await expect(media.selectDevice('microphone', 'usb')).rejects.toThrow('Denied')
    expect(initial.stop).not.toHaveBeenCalled()
    expect(initial.enabled).toBe(true)
    expect(latest().microphone).toBe('')
  })
  it('releases a newly granted microphone if the call ended while permission was pending', async () => {
    const next = new Track('usb')
    let grant!: (stream: Stream) => void
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
    const pending = media.selectDevice('microphone', 'usb')
    media.stop()
    grant(new Stream([next]))
    await pending
    expect(next.stop).toHaveBeenCalledOnce()
    expect(callbacks.streamChanged).not.toHaveBeenCalled()
    expect(media.stream).toBeNull()
  })
  it('keeps the current speaker after a failed switch', async () => {
    await media.selectDevice('speaker', 'headphones')
    setSinkId.mockRejectedValueOnce(new Error('Output unavailable'))
    await expect(media.selectDevice('speaker', '')).rejects.toThrow('Output unavailable')
    expect(latest().speaker).toBe('headphones')
    expect(contextCount).toBe(1)
  })
  it('returns to system defaults after the selected headset is removed', async () => {
    const usb = new Track('usb'), fallback = new Track('first')
    getUserMedia.mockResolvedValueOnce(new Stream([usb]))
    await media.selectDevice('microphone', 'usb')
    await media.selectDevice('speaker', 'headphones')
    usb.readyState = 'ended'
    devices = devices.filter(device => !['usb', 'headphones'].includes(device.deviceId))
    getUserMedia.mockResolvedValueOnce(new Stream([fallback]))
    await media.refreshDevices()
    expect(latest()).toMatchObject({ microphone: '', speaker: '' })
    expect(fallback.enabled).toBe(true)
    expect(setSinkId).toHaveBeenLastCalledWith('')
    expect(contextCount).toBe(1)
  })
  it.each(['microphone', 'speaker'] as const)('reports a successful %s switch even if refreshing the list fails', async (kind: 'microphone' | 'speaker') => {
    const id = kind === 'microphone' ? 'usb' : 'headphones'
    getUserMedia.mockResolvedValueOnce(new Stream([new Track(id)]))
    enumerateDevices.mockRejectedValueOnce(new Error('Enumeration failed'))
    await expect(media.selectDevice(kind, id)).resolves.toBeUndefined()
    expect(latest()[kind]).toBe(id)
    expect(callbacks.deviceError).toHaveBeenCalledWith('Could not refresh audio devices')
  })
  it('ignores an older device list after hotplug and a manual switch', async () => {
    let resolveOld!: (value: typeof devices) => void
    const oldDevices = devices.filter(device => device.deviceId !== 'usb')
    enumerateDevices.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    const oldRefresh = media.refreshDevices()
    await media.refreshDevices()
    const usb = new Track('usb')
    getUserMedia.mockResolvedValueOnce(new Stream([usb]))
    await media.selectDevice('microphone', 'usb')
    resolveOld(oldDevices)
    await oldRefresh
    expect(latest().microphone).toBe('usb')
    expect(latest().microphones.map(device => device.id)).toContain('usb')
    expect(usb.stop).not.toHaveBeenCalled()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
  })
  it('does not undo a pending manual switch with an older enumeration', async () => {
    let resolveOld!: (value: typeof devices) => void
    enumerateDevices.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    const oldRefresh = media.refreshDevices()
    let grant!: (stream: Stream) => void
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { grant = resolve }))
    const switching = media.selectDevice('microphone', 'usb')
    const count = states.length
    resolveOld([])
    await oldRefresh
    expect(states).toHaveLength(count)
    grant(new Stream([new Track('usb')]))
    await switching
    expect(latest().microphone).toBe('usb')
  })
  it('does not fail a call when the device list is temporarily unavailable', async () => {
    enumerateDevices.mockRejectedValueOnce(new Error('Enumeration failed'))
    await expect(media.open(false)).resolves.toBeUndefined()
    expect(callbacks.deviceError).toHaveBeenCalledWith('Could not list audio devices')
    expect(media.stream).not.toBeNull()
  })
})

describe('changing cameras, flipping front/rear on phones, and group call devices', () => {
  function stubVideoGlobals() {
    vi.stubGlobal('VideoEncoder', class {
      state = 'configured'
      encodeQueueSize = 0
      static isConfigSupported = async () => ({ supported: true })
      configure = vi.fn()
      encode = vi.fn()
      close = vi.fn(() => { this.state = 'closed' })
    })
    vi.stubGlobal('VideoDecoder', class {
      state = 'configured'
      decodeQueueSize = 0
      static isConfigSupported = async () => ({ supported: true })
      configure = vi.fn()
      decode = vi.fn()
      close = vi.fn(() => { this.state = 'closed' })
    })
    vi.stubGlobal('document', {
      createElement: (tag: string) => tag === 'video'
        ? { muted: false, playsInline: false, srcObject: null, readyState: 0, play: vi.fn(async () => {}), pause: vi.fn() }
        : { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }) },
    })
  }

  it('switches cameras live in 1:1 video calls, recovers if unplugged, and flips front/rear', async () => {
    stubVideoGlobals()
    const audioTrack = new Track('first', 'audio')
    const frontCam = new Track('front-cam', 'video', 'user')
    const usbCam = new Track('usb-cam', 'video', 'user')
    const rearCam = new Track('rear-cam', 'video', 'environment')
    const fallbackCam = new Track('front-cam', 'video', 'user')
    devices = [
      { deviceId: 'first', kind: 'audioinput', label: 'Built-in microphone' },
      { deviceId: 'headphones', kind: 'audiooutput', label: 'Headphones' },
      { deviceId: 'front-cam', kind: 'videoinput', label: 'Front camera' },
      { deviceId: 'usb-cam', kind: 'videoinput', label: 'USB webcam' },
      { deviceId: 'rear-cam', kind: 'videoinput', label: 'Rear camera' },
    ]
    getUserMedia.mockResolvedValueOnce(new Stream([audioTrack, frontCam]))
    await media.open(true, {}, { microphone: '', speaker: '', camera: '' })
    media.setState(true, false, true, true)
    expect(latest().cameras).toHaveLength(3)
    expect(latest().cameraFacing).toBe('user')

    // Desktop camera switch: replaces video track without touching audio or AudioContext.
    getUserMedia.mockResolvedValueOnce(new Stream([usbCam]))
    await media.selectDevice('camera', 'usb-cam')
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: expect.objectContaining({ deviceId: { exact: 'usb-cam' } }),
    })
    expect(frontCam.stop).toHaveBeenCalledOnce()
    expect(audioTrack.stop).not.toHaveBeenCalled()
    expect(usbCam.enabled).toBe(true)
    expect(latest().camera).toBe('usb-cam')

    // Unplugged USB webcam falls back cleanly to system default camera.
    usbCam.readyState = 'ended'
    devices = devices.filter(d => d.deviceId !== 'usb-cam')
    getUserMedia.mockResolvedValueOnce(new Stream([fallbackCam]))
    await media.refreshDevices()
    expect(latest().camera).toBe('')
    expect(fallbackCam.enabled).toBe(true)

    // Phone flip toggles front -> rear (and stops mirroring via cameraFacing === 'environment').
    getUserMedia.mockResolvedValueOnce(new Stream([rearCam]))
    await media.flipCamera()
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: expect.objectContaining({ facingMode: { exact: 'environment' } }),
    })
    expect(fallbackCam.stop).toHaveBeenCalledOnce()
    expect(latest().cameraFacing).toBe('environment')
    expect(latest().camera).toBe('')

    // Flipping back toggles rear -> front.
    const frontAgain = new Track('front-cam', 'video', 'user')
    getUserMedia.mockResolvedValueOnce(new Stream([frontAgain]))
    await media.flipCamera()
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: expect.objectContaining({ facingMode: { exact: 'user' } }),
    })
    expect(rearCam.stop).toHaveBeenCalledOnce()
    expect(latest().cameraFacing).toBe('user')
  })

  it('supports mic, speaker, camera selection and phone camera flip in group calls', async () => {
    stubVideoGlobals()
    const gStates: CallDeviceState[] = []
    const gMic1 = new Track('first', 'audio')
    const gMic2 = new Track('usb', 'audio')
    const gCam1 = new Track('front-cam', 'video', 'user')
    const gCam2 = new Track('usb-cam', 'video', 'user')
    const gRear = new Track('rear-cam', 'video', 'environment')
    devices = [
      { deviceId: 'first', kind: 'audioinput', label: 'Built-in mic' },
      { deviceId: 'usb', kind: 'audioinput', label: 'USB mic' },
      { deviceId: 'headphones', kind: 'audiooutput', label: 'Headphones' },
      { deviceId: 'front-cam', kind: 'videoinput', label: 'Front camera' },
      { deviceId: 'usb-cam', kind: 'videoinput', label: 'USB webcam' },
    ]
    const groupMedia = new GroupCallMedia({
      send: vi.fn(async () => 1),
      onDevicesChanged: d => gStates.push(d),
      onDeviceError: vi.fn(),
      onLocalStream: vi.fn(),
    })
    try {
      getUserMedia.mockResolvedValueOnce(new Stream([gMic1, gCam1]))
      await groupMedia.open({ video: true, devices: { microphone: 'first', speaker: 'headphones', camera: 'front-cam' } })
      expect(setSinkId).toHaveBeenLastCalledWith('headphones')
      expect(gStates.at(-1)).toMatchObject({ microphone: 'first', speaker: 'headphones', camera: 'front-cam', cameraFacing: 'user' })
      expect(gStates.at(-1)!.cameras).toHaveLength(2)

      getUserMedia.mockResolvedValueOnce(new Stream([gMic2]))
      await groupMedia.selectDevice('microphone', 'usb')
      expect(gMic1.stop).toHaveBeenCalledOnce()
      expect(gStates.at(-1)!.microphone).toBe('usb')

      getUserMedia.mockResolvedValueOnce(new Stream([gCam2]))
      await groupMedia.selectDevice('camera', 'usb-cam')
      expect(gCam1.stop).toHaveBeenCalledOnce()
      expect(gStates.at(-1)!.camera).toBe('usb-cam')

      getUserMedia.mockResolvedValueOnce(new Stream([gRear]))
      await groupMedia.flipCamera()
      expect(gCam2.stop).toHaveBeenCalledOnce()
      expect(gStates.at(-1)!.cameraFacing).toBe('environment')
    } finally {
      groupMedia.stop()
    }
  })
})
