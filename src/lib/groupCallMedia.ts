import { VoiceCompressor } from '@iris/calls/audio'
import { callAudioWorklet } from '@iris/calls/audioWorklet'
import { CallOpus, isDtxPacket } from '@iris/calls/opus'
import {
  FLAG_KEYFRAME,
  TRACK_AUDIO,
  TRACK_SCREEN,
  TRACK_VIDEO_HIGH,
  TRACK_VIDEO_LOW,
  type CallV4Frame,
  type TrackId,
} from '@iris/calls/protocolV4'
import { computeAudioRms, type PublisherDemand } from '@iris/calls/subscriptions'
import { deviceOptions, type CallDeviceKind, type CallDevicePreferences, type CallDeviceState, type RoutedAudioContext } from './callDevices'

const MAX_REMOTE_AUDIO_DECODERS = 8
const REMOTE_IDLE_MS = 5000
const SPEAKING_BADGE_MS = 380

/**
 * Zero-allocation 8-slot AudioWorklet ring-buffer mixer.
 * Eliminates per-frame AudioBuffer/BufferSource GC churn and isolates per-speaker jitter.
 */
const GROUP_AUDIO_MIXER_WORKLET = `
const RING_SIZE = 16384;
const RING_MASK = RING_SIZE - 1;
const MAX_SLOTS = 8;
const PREBUFFER_SAMPLES = 1440;
const MAX_LAG_SAMPLES = 8640;

class GroupAudioMixerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.closed = false;
    this.slots = Array.from({ length: MAX_SLOTS }, () => ({
      buf: new Float32Array(RING_SIZE),
      read: 0,
      write: 0,
      primed: false,
    }));
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (msg === 'close') { this.closed = true; return; }
      const s = this.slots[msg.slot];
      if (!s) return;
      if (msg.reset) { s.read = 0; s.write = 0; s.primed = false; return; }
      const pcm = msg.pcm;
      if (!pcm || !pcm.length) return;
      const queued = (s.write - s.read) & RING_MASK;
      if (queued + pcm.length > MAX_LAG_SAMPLES) {
        s.read = (s.write - PREBUFFER_SAMPLES) & RING_MASK;
      }
      for (let i = 0; i < pcm.length; i++) {
        s.buf[s.write] = pcm[i];
        s.write = (s.write + 1) & RING_MASK;
      }
      if (!s.primed && ((s.write - s.read) & RING_MASK) >= PREBUFFER_SAMPLES) {
        s.primed = true;
      }
    };
  }
  process(_inputs, outputs) {
    if (this.closed) return false;
    const out = outputs[0]?.[0];
    if (!out) return true;
    out.fill(0);
    let active = 0;
    for (let k = 0; k < MAX_SLOTS; k++) {
      const s = this.slots[k];
      if (!s.primed) continue;
      let avail = (s.write - s.read) & RING_MASK;
      if (avail === 0) { s.primed = false; continue; }
      active++;
      const n = avail < out.length ? avail : out.length;
      for (let i = 0; i < n; i++) {
        out[i] += s.buf[s.read];
        s.read = (s.read + 1) & RING_MASK;
      }
    }
    if (active > 1) {
      for (let i = 0; i < out.length; i++) {
        const x = out[i];
        if (x > 0.85 || x < -0.85) out[i] = Math.tanh(x);
      }
    }
    return true;
  }
}
registerProcessor('iris-group-audio-mixer', GroupAudioMixerProcessor);
`

export interface GroupCallMediaCallbacks {
  send(trackId: TrackId, payload: Uint8Array, timestampUs: number, options?: { keyframe?: boolean; discardable?: boolean }): Promise<number>
  onLocalStream?(stream: MediaStream | null): void
  onRemoteVideosChanged?(videos: Map<string, HTMLCanvasElement>): void
  onSpeakingChanged?(pubkeys: string[]): void
  onRemoteAudioEnergy?(memberPubkey: string, rms: number): void
  onScreenSharingChanged?(active: boolean): void
  onDevicesChanged?(devices: CallDeviceState): void
  onDeviceError?(message: string): void
  onError?(message: string): void
}

interface RemoteAudioSlot {
  slot: number
  opus: CallOpus
  lastSeq?: number
  lastPacketMs: number
}

interface RemoteVideoSlot {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D | null
  decoder?: VideoDecoder
  needKey: boolean
  lastTrackId: TrackId
  lastPacketMs: number
}

interface SimulcastLayer {
  trackId: TrackId
  width: number
  height: number
  bitrate: number
  framerate: number
  codec: string
  encoder?: VideoEncoder
  forceKey: boolean
  lastCaptureAt: number
  svcL1T2: boolean
  opening: boolean
  revision: number
}

/**
 * Multi-party WebCodecs + libopus media engine for IC04 group calls.
 * - Demand-driven simulcast video encoders (low/high/screen only run when subscribers demand that layer).
 * - Opus DTX silence suppression (0 bytes/sec during silence).
 * - Zero-GC 8-slot AudioWorklet ring-buffer playback mixer with soft clipping.
 * - Bounded lazy per-participant video decoders + canvases.
 */
export class GroupCallMedia {
  private readonly callbacks: GroupCallMediaCallbacks
  private readonly maxVideoDecoders: number

  private generation = 0
  private closed = false
  private muted = false
  private camera = false
  private screenSharing = false
  private demand: PublisherDemand = {
    wantAudio: false,
    wantLow: false,
    wantHigh: false,
    wantScreen: false,
    audioTargets: [],
    lowTargets: [],
    highTargets: [],
    screenTargets: [],
    tracksForPeer: () => [],
  }

  private stream: MediaStream | null = null
  private displayStream: MediaStream | null = null
  private audioContext?: AudioContext
  private captureNode?: AudioWorkletNode
  private mixerNode?: AudioWorkletNode
  private micSource?: MediaStreamAudioSourceNode
  private encodeOpus?: CallOpus
  private voiceCompressor = new VoiceCompressor({ sampleRate: 48000 })
  private epoch = performance.now()

  private cameraVideoEl?: HTMLVideoElement
  private screenVideoEl?: HTMLVideoElement
  private captureCanvas?: HTMLCanvasElement
  private captureTimer?: ReturnType<typeof setInterval>
  private pruneTimer?: ReturnType<typeof setInterval>

  private readonly lowLayer: SimulcastLayer = {
    trackId: TRACK_VIDEO_LOW,
    width: 320,
    height: 180,
    bitrate: 180_000,
    framerate: 15,
    codec: 'avc1.42e01e',
    forceKey: true,
    lastCaptureAt: 0,
    svcL1T2: false,
    opening: false,
    revision: 0,
  }
  private readonly highLayer: SimulcastLayer = {
    trackId: TRACK_VIDEO_HIGH,
    width: 960,
    height: 540,
    bitrate: 1_200_000,
    framerate: 24,
    codec: 'avc1.42e028',
    forceKey: true,
    lastCaptureAt: 0,
    svcL1T2: false,
    opening: false,
    revision: 0,
  }
  private readonly screenLayer: SimulcastLayer = {
    trackId: TRACK_SCREEN,
    width: 1280,
    height: 720,
    bitrate: 1_800_000,
    framerate: 12,
    codec: 'avc1.42e028',
    forceKey: true,
    lastCaptureAt: 0,
    svcL1T2: false,
    opening: false,
    revision: 0,
  }

  private readonly remoteAudio = new Map<string, RemoteAudioSlot>()
  private readonly remoteAudioOpening = new Set<string>()
  private readonly remoteVideos = new Map<string, RemoteVideoSlot>()
  private readonly speaking = new Set<string>()
  private deviceSelection: CallDevicePreferences = { microphone: '', speaker: '', camera: '' }
  private deviceLists: Pick<CallDeviceState, 'microphones' | 'speakers' | 'cameras'> = { microphones: [], speakers: [], cameras: [] }
  private switchingDevice = false
  private devicesRevision = 0
  private cameraFacing: 'user' | 'environment' = 'user'
  private screenEnded = () => { this.stopScreenShare() }
  private devicesChanged = () => { void this.refreshDevices().catch(() => this.callbacks.onDeviceError?.('Could not refresh media devices')) }

  constructor(callbacks: GroupCallMediaCallbacks, maxVideoDecoders = 9) {
    this.callbacks = callbacks
    this.maxVideoDecoders = Math.max(1, maxVideoDecoders)
  }

  private microphoneConstraints(id = this.deviceSelection.microphone, exact = false): MediaTrackConstraints {
    return {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: 48000,
      ...(id ? { deviceId: exact ? { exact: id } : { ideal: id } } : {}),
    }
  }

  private cameraConstraints(options: { deviceId?: string; exactDevice?: boolean; facing?: 'user' | 'environment'; exactFacing?: boolean } = {}): MediaTrackConstraints {
    const base: MediaTrackConstraints = { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 24, max: 30 } }
    if (options.facing) {
      return { ...base, facingMode: options.exactFacing ? { exact: options.facing } : { ideal: options.facing } }
    }
    const id = options.deviceId !== undefined ? options.deviceId : this.deviceSelection.camera
    if (id) {
      return { ...base, deviceId: options.exactDevice ? { exact: id } : { ideal: id } }
    }
    return { ...base, facingMode: { ideal: this.cameraFacing } }
  }

  async open(options: { video: boolean; muted?: boolean; devices?: Partial<CallDevicePreferences> }): Promise<void> {
    this.stop()
    this.closed = false
    const token = ++this.generation
    this.muted = options.muted ?? false
    this.camera = options.video
    this.cameraFacing = 'user'
    this.deviceSelection = {
      microphone: options.devices?.microphone ?? '',
      speaker: options.devices?.speaker ?? '',
      camera: options.devices?.camera ?? '',
    }
    this.epoch = performance.now()
    this.voiceCompressor.reset()

    if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) {
      throw new Error('Microphone unavailable. Open Iris in a secure, up-to-date browser.')
    }

    const opus = await CallOpus.open()
    if (token !== this.generation) { opus.close(); throw new Error('Call ended') }
    this.encodeOpus = opus

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: this.microphoneConstraints(),
        video: options.video ? this.cameraConstraints() : false,
      })
      if (token !== this.generation) {
        stream.getTracks().forEach(t => t.stop())
        throw new Error('Call ended')
      }
      this.stream = stream
      const facing = stream.getVideoTracks()[0]?.getSettings?.().facingMode
      this.cameraFacing = facing === 'environment' ? 'environment' : 'user'
      for (const track of stream.getAudioTracks()) track.enabled = !this.muted
      for (const track of stream.getVideoTracks()) track.enabled = this.camera

      const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
      this.audioContext = context

      const captureUrl = URL.createObjectURL(new Blob([callAudioWorklet], { type: 'text/javascript' }))
      const mixerUrl = URL.createObjectURL(new Blob([GROUP_AUDIO_MIXER_WORKLET], { type: 'text/javascript' }))
      try {
        await context.audioWorklet.addModule(captureUrl)
        await context.audioWorklet.addModule(mixerUrl)
      } finally {
        URL.revokeObjectURL(captureUrl)
        URL.revokeObjectURL(mixerUrl)
      }
      if (token !== this.generation) throw new Error('Call ended')

      const captureNode = new AudioWorkletNode(context, 'iris-call-audio', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
      })
      this.captureNode = captureNode
      this.micSource = context.createMediaStreamSource(stream)
      this.micSource.connect(captureNode)

      const mixerNode = new AudioWorkletNode(context, 'iris-group-audio-mixer', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      })
      this.mixerNode = mixerNode
      mixerNode.connect(context.destination)

      captureNode.port.onmessage = event => {
        if (event.data.playout !== undefined) {
          captureNode.port.postMessage({ played: true })
          return
        }
        captureNode.port.postMessage({ captured: true })
        if (token !== this.generation || this.closed || this.muted || !this.demand.wantAudio) return
        const captureAge = Math.max(0, context.currentTime - event.data.capturedAt)
        if (captureAge > 0.1) return
        const pcm: Float32Array = event.data.pcm
        this.voiceCompressor.processInPlace(pcm)
        const bytes = opus.encode(pcm)
        if (isDtxPacket(bytes)) return
        const tsUs = Math.max(0, Math.round((performance.now() - this.epoch) * 1000 - captureAge * 1_000_000))
        void this.callbacks.send(TRACK_AUDIO, bytes, tsUs, { keyframe: true }).catch(() => {})
      }

      if (options.video) {
        this.attachCameraElement(stream)
      }

      await context.resume()
      const routed = context as RoutedAudioContext
      if (this.deviceSelection.speaker && routed.setSinkId) {
        try { await routed.setSinkId(this.deviceSelection.speaker) }
        catch {
          this.deviceSelection.speaker = ''
          this.callbacks.onDeviceError?.('Selected speaker unavailable. Using the system default.')
        }
      } else {
        this.deviceSelection.speaker = ''
      }
      if (token !== this.generation) throw new Error('Call ended')
      navigator.mediaDevices.addEventListener?.('devicechange', this.devicesChanged)
      await this.refreshDevices().catch(() => this.callbacks.onDeviceError?.('Could not list media devices'))
      this.syncVideoEncoders()
      this.startTimers()
      this.callbacks.onLocalStream?.(this.displayStream ?? this.stream)
    } catch (error) {
      if (token === this.generation) this.stop()
      throw error
    }
  }

  private attachCameraElement(stream: MediaStream) {
    if (this.cameraVideoEl) {
      this.cameraVideoEl.srcObject = null
    }
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
    void video.play().catch(() => {})
    this.cameraVideoEl = video
  }

  setMuted(muted: boolean) {
    this.muted = muted
    for (const track of this.stream?.getAudioTracks() ?? []) {
      track.enabled = !muted
    }
  }

  async setCamera(enabled: boolean): Promise<boolean> {
    if (this.closed) return false
    if (!enabled) {
      this.camera = false
      for (const track of this.stream?.getVideoTracks() ?? []) track.enabled = false
      this.syncVideoEncoders()
      return false
    }
    if (!globalThis.VideoEncoder || !globalThis.VideoDecoder) {
      this.callbacks.onError?.('This browser does not support video calls.')
      return false
    }
    const existing = this.stream?.getVideoTracks().find(t => t.readyState === 'live')
    if (existing) {
      existing.enabled = true
      this.camera = true
      this.syncVideoEncoders()
      this.callbacks.onLocalStream?.(this.displayStream ?? this.stream)
      return true
    }
    const camStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: this.cameraConstraints(),
    })
    if (this.closed) {
      camStream.getTracks().forEach(t => t.stop())
      return false
    }
    const vTrack = camStream.getVideoTracks()[0]
    if (!vTrack) return false
    const facing = vTrack.getSettings?.().facingMode
    this.cameraFacing = facing === 'environment' ? 'environment' : 'user'
    if (this.stream) {
      for (const old of this.stream.getVideoTracks()) { this.stream.removeTrack(old); old.stop() }
      this.stream.addTrack(vTrack)
      this.attachCameraElement(this.stream)
    }
    this.camera = true
    this.lowLayer.forceKey = true
    this.highLayer.forceKey = true
    this.syncVideoEncoders()
    this.callbacks.onLocalStream?.(this.displayStream ?? this.stream)
    void this.refreshDevices().catch(() => {})
    return true
  }

  private installCameraTrack(replacement: MediaStream, track: MediaStreamTrack, selectedId: string, fallbackFacing?: 'user' | 'environment') {
    track.enabled = this.camera
    if (this.stream) {
      for (const old of this.stream.getVideoTracks()) { this.stream.removeTrack(old); old.stop() }
      this.stream.addTrack(track)
      this.attachCameraElement(this.stream)
    }
    for (const extra of replacement.getTracks()) if (extra !== track) extra.stop()
    const facing = track.getSettings?.().facingMode
    this.cameraFacing = facing === 'environment' || facing === 'user' ? facing : (fallbackFacing ?? 'user')
    this.deviceSelection.camera = selectedId
    this.lowLayer.forceKey = true
    this.highLayer.forceKey = true
    this.callbacks.onLocalStream?.(this.displayStream ?? this.stream)
  }

  async selectDevice(kind: CallDeviceKind, id: string): Promise<void> {
    if (this.switchingDevice) throw new Error('A media device is already changing')
    const context = this.audioContext as RoutedAudioContext | undefined
    const captureNode = this.captureNode
    const token = this.generation
    if (this.closed || !context || !captureNode || !this.stream) throw new Error('Call ended')
    this.switchingDevice = true
    this.devicesRevision++
    try {
      if (kind === 'speaker') {
        if (!context.setSinkId) throw new Error('Choose the speaker in your system sound settings')
        await context.setSinkId(id)
        if (token !== this.generation || this.closed) return
        this.deviceSelection.speaker = id
      } else if (kind === 'camera') {
        if (this.screenSharing) throw new Error('Stop sharing your screen to change the camera')
        const hasLiveCam = this.camera || Boolean(this.stream.getVideoTracks().find(t => t.readyState === 'live'))
        if (!hasLiveCam) {
          this.deviceSelection.camera = id
        } else {
          const replacement = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: this.cameraConstraints({ deviceId: id, exactDevice: Boolean(id) }),
          })
          if (token !== this.generation || this.closed) {
            replacement.getTracks().forEach(t => t.stop())
            return
          }
          const track = replacement.getVideoTracks()[0]
          if (!track) { replacement.getTracks().forEach(t => t.stop()); throw new Error('Camera unavailable') }
          this.installCameraTrack(replacement, track, id)
        }
      } else {
        const replacement = await navigator.mediaDevices.getUserMedia({
          audio: this.microphoneConstraints(id, Boolean(id)),
          video: false,
        })
        if (token !== this.generation || this.closed) {
          replacement.getTracks().forEach(t => t.stop())
          return
        }
        const track = replacement.getAudioTracks()[0]
        if (!track) { replacement.getTracks().forEach(t => t.stop()); throw new Error('Microphone unavailable') }
        track.enabled = !this.muted
        let source: MediaStreamAudioSourceNode
        try {
          source = context.createMediaStreamSource(replacement)
          source.connect(captureNode)
        } catch (error) {
          replacement.getTracks().forEach(t => t.stop())
          throw error
        }
        const previous = this.stream.getAudioTracks()
        try { this.micSource?.disconnect() } catch { /* ignore */ }
        this.micSource = source
        for (const old of previous) { this.stream.removeTrack(old); old.stop() }
        this.stream.addTrack(track)
        this.deviceSelection.microphone = id
        this.callbacks.onLocalStream?.(this.displayStream ?? this.stream)
      }
    } finally {
      this.switchingDevice = false
    }
    if (token !== this.generation || this.closed) return
    this.devicesRevision++
    this.publishDevices()
    await this.refreshDevices().catch(() => {
      if (token === this.generation && !this.closed) this.callbacks.onDeviceError?.('Could not refresh media devices')
    })
  }

  async flipCamera(): Promise<void> {
    if (this.switchingDevice) throw new Error('A media device is already changing')
    const token = this.generation
    if (this.closed || !this.stream || !this.camera) throw new Error('Turn on your camera to flip it')
    if (this.screenSharing) throw new Error('Stop sharing your screen to flip the camera')
    const nextFacing: 'user' | 'environment' = this.cameraFacing === 'environment' ? 'user' : 'environment'
    this.switchingDevice = true
    this.devicesRevision++
    try {
      let replacement: MediaStream
      let selectedId = ''
      try {
        replacement = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: this.cameraConstraints({ facing: nextFacing, exactFacing: true }),
        })
      } catch (error) {
        const currentId = this.stream.getVideoTracks()[0]?.getSettings?.().deviceId || this.deviceSelection.camera
        const cameras = this.deviceLists.cameras
        if (cameras.length < 2) throw error
        const idx = cameras.findIndex(c => c.id === currentId)
        const nextCam = cameras[(idx + 1) % cameras.length]
        selectedId = nextCam.id
        replacement = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: this.cameraConstraints({ deviceId: nextCam.id, exactDevice: true }),
        })
      }
      if (token !== this.generation || this.closed || this.screenSharing) {
        replacement.getTracks().forEach(t => t.stop())
        return
      }
      const track = replacement.getVideoTracks()[0]
      if (!track) { replacement.getTracks().forEach(t => t.stop()); throw new Error('Camera unavailable') }
      this.installCameraTrack(replacement, track, selectedId, nextFacing)
    } finally {
      this.switchingDevice = false
    }
    if (token !== this.generation || this.closed) return
    this.devicesRevision++
    this.publishDevices()
    await this.refreshDevices().catch(() => {})
  }

  async refreshDevices(): Promise<void> {
    const token = this.generation
    if (this.closed || !this.audioContext || !navigator.mediaDevices?.enumerateDevices) return
    const revision = ++this.devicesRevision
    let devices: MediaDeviceInfo[]
    try { devices = await navigator.mediaDevices.enumerateDevices() }
    catch (error) {
      if (token === this.generation && !this.closed && revision === this.devicesRevision) throw error
      return
    }
    if (token !== this.generation || this.closed || revision !== this.devicesRevision) return
    const microphones = deviceOptions(devices, 'audioinput')
    const speakers = deviceOptions(devices, 'audiooutput')
    const cameras = deviceOptions(devices, 'videoinput')
    this.deviceLists = { microphones, speakers, cameras }
    if (!this.switchingDevice) {
      const aTrack = this.stream?.getAudioTracks()[0]
      if (aTrack?.readyState === 'ended' || (this.deviceSelection.microphone && !microphones.some(d => d.id === this.deviceSelection.microphone))) {
        await this.selectDevice('microphone', '')
        return
      }
      if (this.deviceSelection.speaker && !speakers.some(d => d.id === this.deviceSelection.speaker)) {
        await this.selectDevice('speaker', '')
        return
      }
      if (this.camera && !this.screenSharing) {
        const vTrack = this.stream?.getVideoTracks()[0]
        if (vTrack?.readyState === 'ended' || (this.deviceSelection.camera && !cameras.some(d => d.id === this.deviceSelection.camera))) {
          await this.selectDevice('camera', '')
          return
        }
      }
    }
    this.publishDevices()
  }

  private publishDevices() {
    this.callbacks.onDevicesChanged?.({
      ...this.deviceSelection,
      ...this.deviceLists,
      canSelectSpeaker: typeof (this.audioContext as RoutedAudioContext)?.setSinkId === 'function',
      cameraFacing: this.cameraFacing,
    })
  }

  async startScreenShare(): Promise<boolean> {
    if (this.closed || this.screenSharing) return this.screenSharing
    if (!navigator.mediaDevices?.getDisplayMedia || !globalThis.VideoEncoder) {
      throw new Error('Screen sharing is not supported in this browser.')
    }
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 15, max: 30 } },
      audio: false,
    })
    if (this.closed) {
      display.getTracks().forEach(t => t.stop())
      return false
    }
    const track = display.getVideoTracks()[0]
    if (!track) {
      display.getTracks().forEach(t => t.stop())
      return false
    }
    track.addEventListener('ended', this.screenEnded, { once: true })
    this.displayStream = display
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = display
    void video.play().catch(() => {})
    this.screenVideoEl = video
    this.screenSharing = true
    this.syncVideoEncoders()
    this.callbacks.onScreenSharingChanged?.(true)
    this.callbacks.onLocalStream?.(this.displayStream)
    return true
  }

  stopScreenShare() {
    if (!this.screenSharing && !this.displayStream) return
    this.screenSharing = false
    for (const track of this.displayStream?.getTracks() ?? []) {
      track.removeEventListener('ended', this.screenEnded)
      track.stop()
    }
    this.displayStream = null
    if (this.screenVideoEl) {
      this.screenVideoEl.srcObject = null
      this.screenVideoEl = undefined
    }
    this.syncVideoEncoders()
    this.callbacks.onScreenSharingChanged?.(false)
    this.callbacks.onLocalStream?.(this.stream)
  }

  setDemand(demand: PublisherDemand) {
    this.demand = demand
    this.syncVideoEncoders()
  }

  requestKeyframe(trackId: TrackId) {
    if (trackId === TRACK_VIDEO_LOW) this.lowLayer.forceKey = true
    else if (trackId === TRACK_VIDEO_HIGH) this.highLayer.forceKey = true
    else if (trackId === TRACK_SCREEN) this.screenLayer.forceKey = true
  }

  private syncVideoEncoders() {
    if (this.closed || !globalThis.VideoEncoder) return
    this.ensureLayerEncoder(this.lowLayer, this.camera && this.demand.wantLow)
    this.ensureLayerEncoder(this.highLayer, this.camera && this.demand.wantHigh)
    this.ensureLayerEncoder(this.screenLayer, this.screenSharing && this.demand.wantScreen)

    const anyVideo = Boolean(
      this.lowLayer.encoder || this.lowLayer.opening
      || this.highLayer.encoder || this.highLayer.opening
      || this.screenLayer.encoder || this.screenLayer.opening,
    )
    if (anyVideo && !this.captureTimer) {
      this.captureTimer = setInterval(() => this.captureVideoTick(), 40)
    } else if (!anyVideo && this.captureTimer) {
      clearInterval(this.captureTimer)
      this.captureTimer = undefined
    }
  }

  private layerConfig(layer: SimulcastLayer, withSvc: boolean): VideoEncoderConfig {
    return {
      codec: layer.codec,
      width: layer.width,
      height: layer.height,
      bitrate: layer.bitrate,
      framerate: layer.framerate,
      latencyMode: 'realtime',
      bitrateMode: 'constant',
      avc: { format: 'annexb' },
      ...(withSvc ? { scalabilityMode: 'L1T2' } : {}),
    }
  }

  private ensureLayerEncoder(layer: SimulcastLayer, active: boolean) {
    if (!active) {
      layer.revision++
      layer.opening = false
      layer.svcL1T2 = false
      if (layer.encoder && layer.encoder.state !== 'closed') {
        try { layer.encoder.close() } catch { /* ignore */ }
      }
      layer.encoder = undefined
      return
    }
    if ((layer.encoder && layer.encoder.state !== 'closed') || layer.opening) return
    layer.forceKey = true
    layer.opening = true
    const token = this.generation
    const rev = ++layer.revision
    void this.openLayerEncoder(layer, token, rev)
  }

  private async openLayerEncoder(layer: SimulcastLayer, token: number, rev: number) {
    // Only mark non-key frames discardable when L1T2 temporal scalability is active
    // and the encoder tags temporalLayerId > 0; dropping non-SVC H.264 P-frames breaks decode until next keyframe.
    let useSvc = false
    if (typeof VideoEncoder.isConfigSupported === 'function') {
      try {
        useSvc = Boolean((await VideoEncoder.isConfigSupported(this.layerConfig(layer, true))).supported)
      } catch {
        useSvc = false
      }
    }
    if (token !== this.generation || this.closed || layer.revision !== rev) {
      if (layer.revision === rev) layer.opening = false
      return
    }
    layer.svcL1T2 = useSvc
    const encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (token !== this.generation || this.closed || layer.encoder !== encoder) return
        if (chunk.byteLength === 0 || chunk.byteLength > 262_144) {
          layer.forceKey = true
          return
        }
        const bytes = new Uint8Array(chunk.byteLength)
        chunk.copyTo(bytes)
        const keyframe = chunk.type === 'key'
        const temporalId = (metadata as { svc?: { temporalLayerId?: number } } | undefined)?.svc?.temporalLayerId ?? 0
        const discardable = Boolean(layer.svcL1T2 && !keyframe && temporalId > 0)
        const tsUs = Math.max(0, Math.round(chunk.timestamp))
        void this.callbacks.send(layer.trackId, bytes, tsUs, { keyframe, discardable }).catch(() => {})
      },
      error: () => {
        if (layer.encoder === encoder) layer.encoder = undefined
      },
    })
    try {
      encoder.configure(this.layerConfig(layer, useSvc))
      layer.encoder = encoder
    } catch {
      try { encoder.close() } catch { /* ignore */ }
    } finally {
      if (layer.revision === rev) layer.opening = false
    }
  }

  private captureVideoTick() {
    if (this.closed) return
    const now = performance.now()
    if (this.camera && this.cameraVideoEl && this.cameraVideoEl.readyState >= 2) {
      this.encodeVideoLayer(this.lowLayer, this.cameraVideoEl, now)
      this.encodeVideoLayer(this.highLayer, this.cameraVideoEl, now)
    }
    if (this.screenSharing && this.screenVideoEl && this.screenVideoEl.readyState >= 2) {
      this.encodeVideoLayer(this.screenLayer, this.screenVideoEl, now)
    }
  }

  private encodeVideoLayer(layer: SimulcastLayer, source: HTMLVideoElement, now: number) {
    const encoder = layer.encoder
    if (!encoder || encoder.state !== 'configured' || encoder.encodeQueueSize >= 2) return
    const minIntervalMs = 1000 / layer.framerate
    if (!layer.forceKey && now - layer.lastCaptureAt < minIntervalMs * 0.9) return
    layer.lastCaptureAt = now

    if (!this.captureCanvas) this.captureCanvas = document.createElement('canvas')
    const canvas = this.captureCanvas
    if (canvas.width !== layer.width || canvas.height !== layer.height) {
      canvas.width = layer.width
      canvas.height = layer.height
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(source, 0, 0, layer.width, layer.height)

    const tsUs = Math.max(0, Math.round((now - this.epoch) * 1000))
    const frame = new VideoFrame(canvas, { timestamp: tsUs })
    const keyFrame = layer.forceKey
    layer.forceKey = false
    try {
      encoder.encode(frame, { keyFrame })
    } catch {
      layer.forceKey = true
    } finally {
      frame.close()
    }
  }

  receive(memberPubkey: string, frame: CallV4Frame) {
    if (this.closed) return
    if (frame.trackId === TRACK_AUDIO) {
      this.receiveAudio(memberPubkey, frame)
      return
    }
    this.receiveVideo(memberPubkey, frame)
  }

  private allocAudioSlot(): number {
    let used = 0
    for (const s of this.remoteAudio.values()) used |= 1 << s.slot
    for (let i = 0; i < MAX_REMOTE_AUDIO_DECODERS; i++) {
      if ((used & (1 << i)) === 0) return i
    }
    return 0
  }

  private receiveAudio(memberPubkey: string, frame: CallV4Frame) {
    const now = performance.now()
    const existing = this.remoteAudio.get(memberPubkey)
    if (!existing) {
      if (this.remoteAudioOpening.has(memberPubkey)) return
      if (this.remoteAudio.size >= MAX_REMOTE_AUDIO_DECODERS) {
        let oldestKey: string | undefined
        let oldestAt = Infinity
        for (const [k, v] of this.remoteAudio) {
          if (v.lastPacketMs < oldestAt) { oldestAt = v.lastPacketMs; oldestKey = k }
        }
        if (oldestKey) {
          const evicted = this.remoteAudio.get(oldestKey)!
          evicted.opus.close()
          this.mixerNode?.port.postMessage({ slot: evicted.slot, reset: true })
          this.remoteAudio.delete(oldestKey)
        }
      }
      this.remoteAudioOpening.add(memberPubkey)
      const token = this.generation
      void CallOpus.open().then(opus => {
        this.remoteAudioOpening.delete(memberPubkey)
        if (token !== this.generation || this.closed) { opus.close(); return }
        const slotState: RemoteAudioSlot = { slot: this.allocAudioSlot(), opus, lastPacketMs: performance.now() }
        this.remoteAudio.set(memberPubkey, slotState)
        this.decodeRemoteAudio(memberPubkey, slotState, frame, performance.now())
      }).catch(() => {
        this.remoteAudioOpening.delete(memberPubkey)
      })
      return
    }
    this.decodeRemoteAudio(memberPubkey, existing, frame, now)
  }

  private decodeRemoteAudio(memberPubkey: string, slotState: RemoteAudioSlot, frame: CallV4Frame, now: number) {
    const resetWindow = slotState.lastSeq !== undefined && (now - slotState.lastPacketMs > 1200 || (slotState.lastSeq > 32 && frame.seq < 16))
    if (slotState.lastSeq !== undefined && ((frame.seq - slotState.lastSeq) | 0) <= 0 && !resetWindow) return
    if (resetWindow) {
      this.mixerNode?.port.postMessage({ slot: slotState.slot, reset: true })
    }
    slotState.lastSeq = frame.seq
    slotState.lastPacketMs = now

    if (!this.speaking.has(memberPubkey)) {
      this.speaking.add(memberPubkey)
      this.callbacks.onSpeakingChanged?.([...this.speaking])
    }

    const decoded = slotState.opus.decode(frame.payload)
    if (!decoded || !decoded.length || !this.mixerNode) return
    const rms = computeAudioRms(decoded)
    if (rms > 0.004) this.callbacks.onRemoteAudioEnergy?.(memberPubkey, rms)
    const copy = new Float32Array(decoded.length)
    copy.set(decoded)
    this.mixerNode.port.postMessage({ slot: slotState.slot, pcm: copy }, [copy.buffer])
  }

  private receiveVideo(memberPubkey: string, frame: CallV4Frame) {
    if (!globalThis.VideoDecoder) return
    const now = performance.now()
    const isKey = (frame.flags & FLAG_KEYFRAME) !== 0
    let slot = this.remoteVideos.get(memberPubkey)
    if (!slot) {
      if (!isKey) return
      if (this.remoteVideos.size >= this.maxVideoDecoders) {
        let oldestKey: string | undefined
        let oldestAt = Infinity
        for (const [k, v] of this.remoteVideos) {
          if (v.lastPacketMs < oldestAt) { oldestAt = v.lastPacketMs; oldestKey = k }
        }
        if (oldestKey) this.dropRemoteVideo(oldestKey)
      }
      const canvas = document.createElement('canvas')
      slot = {
        canvas,
        ctx: canvas.getContext('2d'),
        needKey: true,
        lastTrackId: frame.trackId,
        lastPacketMs: now,
      }
      this.remoteVideos.set(memberPubkey, slot)
      this.emitRemoteVideos()
    }
    if (slot.lastTrackId !== frame.trackId) {
      slot.lastTrackId = frame.trackId
      slot.needKey = true
    }
    if (slot.needKey && !isKey) return
    slot.lastPacketMs = now

    if (!slot.decoder || slot.decoder.state === 'closed') {
      const target = slot
      const decoder = new VideoDecoder({
        output: vf => {
          try {
            if (target.canvas.width !== vf.displayWidth || target.canvas.height !== vf.displayHeight) {
              target.canvas.width = vf.displayWidth
              target.canvas.height = vf.displayHeight
            }
            target.ctx?.drawImage(vf, 0, 0, target.canvas.width, target.canvas.height)
          } finally {
            vf.close()
          }
        },
        error: () => {
          target.decoder = undefined
          target.needKey = true
        },
      })
      try {
        decoder.configure({ codec: 'avc1.42e028', optimizeForLatency: true })
        slot.decoder = decoder
      } catch {
        try { decoder.close() } catch { /* ignore */ }
        return
      }
    }
    if (slot.decoder.decodeQueueSize >= 4) {
      slot.needKey = true
      return
    }
    slot.needKey = false
    try {
      slot.decoder.decode(new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: frame.timestampUs,
        data: frame.payload,
      }))
    } catch {
      slot.needKey = true
    }
  }

  private dropRemoteVideo(memberPubkey: string) {
    const slot = this.remoteVideos.get(memberPubkey)
    if (!slot) return
    if (slot.decoder && slot.decoder.state !== 'closed') {
      try { slot.decoder.close() } catch { /* ignore */ }
    }
    this.remoteVideos.delete(memberPubkey)
    this.emitRemoteVideos()
  }

  private emitRemoteVideos() {
    const out = new Map<string, HTMLCanvasElement>()
    for (const [k, v] of this.remoteVideos) out.set(k, v.canvas)
    this.callbacks.onRemoteVideosChanged?.(out)
  }

  removeParticipant(memberPubkey: string) {
    const audio = this.remoteAudio.get(memberPubkey)
    if (audio) {
      audio.opus.close()
      this.mixerNode?.port.postMessage({ slot: audio.slot, reset: true })
      this.remoteAudio.delete(memberPubkey)
    }
    if (this.speaking.delete(memberPubkey)) {
      this.callbacks.onSpeakingChanged?.([...this.speaking])
    }
    this.dropRemoteVideo(memberPubkey)
  }

  private startTimers() {
    if (this.pruneTimer) return
    this.pruneTimer = setInterval(() => {
      const now = performance.now()
      let speakingChanged = false
      for (const [pk, slot] of this.remoteAudio) {
        if (now - slot.lastPacketMs > SPEAKING_BADGE_MS && this.speaking.delete(pk)) {
          speakingChanged = true
        }
        if (now - slot.lastPacketMs > REMOTE_IDLE_MS) {
          slot.opus.close()
          this.mixerNode?.port.postMessage({ slot: slot.slot, reset: true })
          this.remoteAudio.delete(pk)
        }
      }
      if (speakingChanged) this.callbacks.onSpeakingChanged?.([...this.speaking])

      let videoChanged = false
      for (const [pk, slot] of this.remoteVideos) {
        if (now - slot.lastPacketMs > REMOTE_IDLE_MS) {
          if (slot.decoder && slot.decoder.state !== 'closed') {
            try { slot.decoder.close() } catch { /* ignore */ }
          }
          this.remoteVideos.delete(pk)
          videoChanged = true
        }
      }
      if (videoChanged) this.emitRemoteVideos()
    }, 300)
  }

  stop() {
    this.closed = true
    this.generation++
    this.deviceLists = { microphones: [], speakers: [], cameras: [] }
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.devicesChanged)
    clearInterval(this.captureTimer); this.captureTimer = undefined
    clearInterval(this.pruneTimer); this.pruneTimer = undefined
    for (const layer of [this.lowLayer, this.highLayer, this.screenLayer]) {
      if (layer.encoder && layer.encoder.state !== 'closed') {
        try { layer.encoder.close() } catch { /* ignore */ }
      }
      layer.encoder = undefined
    }
    this.stopScreenShare()
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = null
    if (this.cameraVideoEl) { this.cameraVideoEl.srcObject = null; this.cameraVideoEl = undefined }
    try { this.micSource?.disconnect() } catch { /* ignore */ }
    this.micSource = undefined
    try { this.captureNode?.port.postMessage('close') } catch { /* ignore */ }
    this.captureNode?.port.close?.(); this.captureNode?.disconnect(); this.captureNode = undefined
    try { this.mixerNode?.port.postMessage('close') } catch { /* ignore */ }
    this.mixerNode?.port.close?.(); this.mixerNode?.disconnect(); this.mixerNode = undefined
    this.encodeOpus?.close(); this.encodeOpus = undefined
    for (const slot of this.remoteAudio.values()) slot.opus.close()
    this.remoteAudio.clear()
    this.remoteAudioOpening.clear()
    for (const slot of this.remoteVideos.values()) {
      if (slot.decoder && slot.decoder.state !== 'closed') {
        try { slot.decoder.close() } catch { /* ignore */ }
      }
    }
    this.remoteVideos.clear()
    this.speaking.clear()
    const ctx = this.audioContext
    this.audioContext = undefined
    void ctx?.close().catch(() => {})
    this.callbacks.onLocalStream?.(null)
    this.callbacks.onRemoteVideosChanged?.(new Map())
    this.callbacks.onSpeakingChanged?.([])
  }
}
