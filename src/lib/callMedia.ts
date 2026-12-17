import { callEncoding, callVideoFramerate, callVideoSize, type CallQualitySettings } from '@iris/calls/quality'
import { CallAdaptation } from '@iris/calls/adaptation'
import { VoiceCompressor } from '@iris/calls/audio'
import { callAudioWorklet } from '@iris/calls/audioWorklet'
import { CallOpus, isDtxPacket } from '@iris/calls/opus'
import type { CallControl, MediaFrame } from '@iris/calls/protocolV3'
import { deviceOptions, type CallDeviceKind, type CallDevicePreferences, type CallDeviceState, type RoutedAudioContext } from './callDevices'

export interface CallMediaStats {
  receivedAudio: number; receivedVideo: number; sentBytes: number; receivedBytes: number
  audioEnergy: number; concealedAudio: number; videoWidth: number; videoHeight: number
  targetBitrate: number; sentVideoFrames: number; droppedVideoFrames: number
}
export interface CallMediaCallbacks {
  send(frame: MediaFrame, allowed?: () => boolean): Promise<void>
  remoteVideo(canvas: HTMLCanvasElement): void
  feedback(feedback: Pick<CallControl, 'feedback_seq' | 'video_seq' | 'received_frames' | 'received_bytes' | 'interval_ms'>): void
  highestVideo(): number | undefined
  requestKeyframe(): void
  stats?(stats: CallMediaStats): void
  error?(error: Error): void
  devices?(devices: CallDeviceState): void
  deviceError?(message: string): void
  streamChanged?(stream: MediaStream): void
  screenSharing?(sharing: boolean, camera: boolean): void
  screenError?(message: string): void
}
const unsupported = () => new Error('This browser cannot make video calls. Update your browser and try again.')
/** Opus audio and browser H.264 packets travel through the authenticated call session. */
export class BrowserCallMedia {
  stream: MediaStream | null = null
  private generation = 0
  private quality: CallQualitySettings = {}
  private qualityRevision = 0
  private active = false
  private camera = false
  private videoAllowed = false
  private displayStream?: MediaStream
  private cameraBeforeSharing = false
  private screenRequest = 0
  private selectingScreen = false
  private videoSource = 0
  private screenEnded = () => this.stopScreenSharing()
  private muted = false
  private audioContext?: AudioContext
  private audioNode?: AudioWorkletNode
  private microphoneSource?: MediaStreamAudioSourceNode
  private deviceSelection: CallDevicePreferences = { microphone: '', speaker: '', camera: '' }
  private switchingDevice = false
  private devicesRevision = 0
  private deviceLists: Pick<CallDeviceState, 'microphones' | 'speakers' | 'cameras'> = { microphones: [], speakers: [], cameras: [] }
  private cameraFacing: 'user' | 'environment' = 'user'
  private devicesChanged = () => { void this.refreshDevices().catch(() => this.callbacks.deviceError?.('Could not refresh audio devices')) }
  private opus?: CallOpus
  private voiceCompressor = new VoiceCompressor({ sampleRate: 48000 })
  private videoEncoder?: VideoEncoder
  private videoDecoder?: VideoDecoder
  private decoderInit?: VideoDecoderInit
  private capture?: HTMLVideoElement
  private canvas?: HTMLCanvasElement
  private encodeCanvas?: HTMLCanvasElement
  private captureTimer?: ReturnType<typeof setInterval>
  private videoTimer?: ReturnType<typeof setInterval>
  private statsTimer?: ReturnType<typeof setInterval>
  private epoch = 0
  private audioSeq = 0
  private videoSeq = 0
  private videoSending = false
  private lastKey = -Infinity
  private forceKey = true
  private needKey = true
  private lastRemoteVideo?: number
  private lastRequest = -Infinity
  private lastLocalRequest = -Infinity
  private audioQueue = new Map<number, MediaFrame>()
  private audioNext?: number
  private audioStart = 0
  private lastAudioAt = 0
  private lastAudioSequence?: number
  private audioConcealRun = 0
  private videoQueue: Array<{ frame: MediaFrame; arrived: number }> = []
  private playoutOffset?: number
  private renderTimers = new Map<ReturnType<typeof setTimeout>, VideoFrame>()
  private adaptation = new CallAdaptation(2_000_000)
  private feedbackSequence = 0
  private feedbackFrames = 0
  private feedbackBytes = 0
  private feedbackAt = 0
  private configuredBitrate = 0
  private stats: CallMediaStats = { receivedAudio: 0, receivedVideo: 0, sentBytes: 0, receivedBytes: 0, audioEnergy: 0, concealedAudio: 0, videoWidth: 0, videoHeight: 0, targetBitrate: 0, sentVideoFrames: 0, droppedVideoFrames: 0 }
  constructor(private callbacks: CallMediaCallbacks) {}

  async open(video: boolean, quality: CallQualitySettings = {}, devices: Partial<CallDevicePreferences> = {}) {
    this.stop()
    const token = this.generation
    this.quality = quality
    this.deviceSelection = { microphone: devices.microphone ?? '', speaker: devices.speaker ?? '', camera: devices.camera ?? '' }
    this.cameraFacing = 'user'
    this.voiceCompressor.reset()
    this.adaptation = new CallAdaptation(callEncoding(quality).maxBitrate)
    if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) throw new Error('Microphone unavailable. Open Iris in a secure, up-to-date browser.')
    if (video) {
      if (!globalThis.VideoEncoder || !globalThis.VideoDecoder) throw unsupported()
      const config = this.videoConfig()
      if (!(await VideoEncoder.isConfigSupported(config)).supported || !(await VideoDecoder.isConfigSupported({ codec: 'avc1.42e028', optimizeForLatency: true })).supported) throw unsupported()
    }
    const opus = await CallOpus.open()
    if (token !== this.generation) { opus.close(); throw new Error('Call ended') }
    this.opus = opus
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: this.microphoneConstraints(), video: video ? this.cameraConstraints() : false })
      if (token !== this.generation) { stream.getTracks().forEach(track => track.stop()); throw new Error('Call ended') }
      this.stream = stream
      const facing = stream.getVideoTracks()[0]?.getSettings?.().facingMode
      this.cameraFacing = facing === 'environment' ? 'environment' : 'user'
      stream.getTracks().forEach(track => { track.enabled = false })
      const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
      this.audioContext = context
      const workletUrl = URL.createObjectURL(new Blob([callAudioWorklet], { type: 'text/javascript' }))
      try { await context.audioWorklet.addModule(workletUrl) } finally { URL.revokeObjectURL(workletUrl) }
      if (token !== this.generation) throw new Error('Call ended')
      const node = new AudioWorkletNode(context, 'iris-call-audio', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
      this.audioNode = node
      this.microphoneSource = context.createMediaStreamSource(stream)
      this.microphoneSource.connect(node)
      node.connect(context.destination)
      node.port.onmessage = event => {
        if (event.data.playout !== undefined) {
          node.port.postMessage({ played: true })
          // The audio device supplies the clock. Late main-thread callbacks must
          // not burst old requests into a second wall-clock-paced playback queue.
          if (token === this.generation && context.currentTime - event.data.playout < .1) this.playAudio()
          return
        }
        node.port.postMessage({ captured: true })
        const captureAge = Math.max(0, context.currentTime - event.data.capturedAt)
        if (token !== this.generation || !this.active || this.muted || captureAge > .1) return
        const pcm: Float32Array<ArrayBuffer> = event.data.pcm
        // AudioContext time pauses during interruptions. Map sample age onto the
        // same call clock as video instead of accumulating a permanent offset.
        const timestamp = Math.max(0, Math.round((performance.now() - this.epoch) * 1000 - captureAge * 1000000))
        const seq = this.audioSeq++ >>> 0
        this.voiceCompressor.processInPlace(pcm)
        const bytes = opus.encode(pcm)
        // RFC 6716 / libopus DTX emits 1-2 byte silence stubs; suppress them on the wire
        // while keeping sequence numbers monotonic so old/new receivers rebase cleanly.
        if (isDtxPacket(bytes)) return
        this.send({ kind: 1, seq, timestamp, key: true, bytes })
      }
      if (video) {
        this.openVideo(stream, token)
        this.videoTimer = setInterval(() => this.playVideo(), 10)
      }
      this.epoch = performance.now()
      this.feedbackAt = this.epoch
      this.statsTimer = setInterval(() => this.report(), 1000)
      await context.resume()
      const routed = context as RoutedAudioContext
      if (this.deviceSelection.speaker && routed.setSinkId) {
        try { await routed.setSinkId(this.deviceSelection.speaker) }
        catch { this.deviceSelection.speaker = ''; this.callbacks.deviceError?.('Selected speaker unavailable. Using the system default.') }
      } else this.deviceSelection.speaker = ''
      if (token !== this.generation) throw new Error('Call ended')
      navigator.mediaDevices.addEventListener?.('devicechange', this.devicesChanged)
      await this.refreshDevices().catch(() => this.callbacks.deviceError?.('Could not list audio devices'))
    } catch (error) { if (token === this.generation) this.stop(); throw error }
  }
  private microphoneConstraints(): MediaTrackConstraints {
    const id = this.deviceSelection.microphone
    return { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: 48000,
      ...(id ? { deviceId: { ideal: id } } : {}) }
  }
  private cameraConstraints(options: { deviceId?: string; exactDevice?: boolean; facing?: 'user' | 'environment'; exactFacing?: boolean } = {}): MediaTrackConstraints {
    const size = callEncoding(this.quality)
    const base: MediaTrackConstraints = { width: { ideal: size.width }, height: { ideal: size.height }, frameRate: { ideal: size.maxFramerate, max: 30 } }
    if (options.facing) {
      return { ...base, facingMode: options.exactFacing ? { exact: options.facing } : { ideal: options.facing } }
    }
    const id = options.deviceId !== undefined ? options.deviceId : this.deviceSelection.camera
    if (id) {
      return { ...base, deviceId: options.exactDevice ? { exact: id } : { ideal: id } }
    }
    return { ...base, facingMode: { ideal: 'user' } }
  }
  private installCameraTrack(replacement: MediaStream, track: MediaStreamTrack, selectedId: string, fallbackFacing?: 'user' | 'environment') {
    track.enabled = this.active && this.camera && !this.displayStream
    const previous = this.stream!.getVideoTracks()
    for (const old of previous) { this.stream!.removeTrack(old); old.stop() }
    this.stream!.addTrack(track)
    const facing = track.getSettings?.().facingMode
    this.cameraFacing = facing === 'environment' || facing === 'user' ? facing : (fallbackFacing ?? 'user')
    this.deviceSelection.camera = selectedId
    this.replaceVideoSource(this.stream!)
    this.callbacks.streamChanged?.(this.displayStream ?? this.stream!)
    // Release any unused tracks from the temporary wrapper stream.
    for (const extra of replacement.getTracks()) if (extra !== track) extra.stop()
  }
  async selectDevice(kind: CallDeviceKind, id: string) {
    if (this.switchingDevice) throw new Error('A media device is already changing')
    const context = this.audioContext as RoutedAudioContext | undefined, node = this.audioNode, token = this.generation
    if (!context || !node || !this.stream) throw new Error('Call ended')
    if (kind === 'camera') {
      if (!this.videoAllowed || !this.videoEncoder) throw new Error('Camera is only available in video calls')
      if (this.displayStream) throw new Error('Stop sharing your screen to change the camera')
    }
    this.switchingDevice = true
    this.devicesRevision++
    try {
      if (kind === 'speaker') {
        if (!context.setSinkId) throw new Error('Choose the speaker in your system sound settings')
        await context.setSinkId(id)
        if (token !== this.generation) return
        this.deviceSelection.speaker = id
      } else if (kind === 'camera') {
        const replacement = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: this.cameraConstraints({ deviceId: id, exactDevice: Boolean(id) }),
        })
        if (token !== this.generation || this.displayStream) { replacement.getTracks().forEach(track => track.stop()); return }
        const track = replacement.getVideoTracks()[0]
        if (!track) { replacement.getTracks().forEach(track => track.stop()); throw new Error('Camera unavailable') }
        try { this.installCameraTrack(replacement, track, id) }
        catch (error) { replacement.getTracks().forEach(t => t.stop()); throw error }
      } else {
        const constraints = { ...this.microphoneConstraints(), deviceId: id ? { exact: id } : undefined }
        const replacement = await navigator.mediaDevices.getUserMedia({ audio: constraints, video: false })
        if (token !== this.generation) { replacement.getTracks().forEach(track => track.stop()); return }
        const track = replacement.getAudioTracks()[0]
        if (!track) { replacement.getTracks().forEach(track => track.stop()); throw new Error('Microphone unavailable') }
        track.enabled = this.active && !this.muted
        let source: MediaStreamAudioSourceNode
        try { source = context.createMediaStreamSource(replacement); source.connect(node) }
        catch (error) { replacement.getTracks().forEach(track => track.stop()); throw error }
        const previous = this.stream!.getAudioTracks()
        this.microphoneSource?.disconnect()
        this.microphoneSource = source
        for (const old of previous) { this.stream!.removeTrack(old); old.stop() }
        this.stream!.addTrack(track)
        this.deviceSelection.microphone = id
        this.callbacks.streamChanged?.(this.displayStream ?? this.stream!)
      }
    } finally { this.switchingDevice = false }
    if (token !== this.generation) return
    this.devicesRevision++
    this.publishDevices()
    await this.refreshDevices().catch(() => {
      if (token === this.generation) this.callbacks.deviceError?.('Could not refresh audio devices')
    })
  }
  async flipCamera() {
    if (this.switchingDevice) throw new Error('A media device is already changing')
    const token = this.generation
    if (!this.stream || !this.videoAllowed || !this.videoEncoder) throw new Error('Camera is only available in video calls')
    if (this.displayStream) throw new Error('Stop sharing your screen to flip the camera')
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
      if (token !== this.generation || this.displayStream) { replacement.getTracks().forEach(track => track.stop()); return }
      const track = replacement.getVideoTracks()[0]
      if (!track) { replacement.getTracks().forEach(track => track.stop()); throw new Error('Camera unavailable') }
      this.installCameraTrack(replacement, track, selectedId, nextFacing)
    } finally { this.switchingDevice = false }
    if (token !== this.generation) return
    this.devicesRevision++
    this.publishDevices()
    await this.refreshDevices().catch(() => {})
  }
  async refreshDevices() {
    const token = this.generation
    if (!this.audioContext || !navigator.mediaDevices?.enumerateDevices) return
    const revision = ++this.devicesRevision
    let devices: MediaDeviceInfo[]
    try { devices = await navigator.mediaDevices.enumerateDevices() }
    catch (error) {
      if (token === this.generation && revision === this.devicesRevision) throw error
      return
    }
    if (token !== this.generation || revision !== this.devicesRevision) return
    const microphones = deviceOptions(devices, 'audioinput'), speakers = deviceOptions(devices, 'audiooutput'), cameras = deviceOptions(devices, 'videoinput')
    this.deviceLists = { microphones, speakers, cameras }
    if (!this.switchingDevice) {
      const track = this.stream?.getAudioTracks()[0]
      const selected = this.deviceSelection.microphone
      if (track?.readyState === 'ended' || (selected && !microphones.some(d => d.id === selected))) {
        // A removed headset must not leave the call permanently without a mic.
        await this.selectDevice('microphone', '')
        return
      }
      if (this.deviceSelection.speaker && !speakers.some(d => d.id === this.deviceSelection.speaker)) {
        await this.selectDevice('speaker', '')
        return
      }
      if (this.videoAllowed && !this.displayStream) {
        const vTrack = this.stream?.getVideoTracks()[0]
        const selectedCam = this.deviceSelection.camera
        if (vTrack?.readyState === 'ended' || (selectedCam && !cameras.some(d => d.id === selectedCam))) {
          await this.selectDevice('camera', '')
          return
        }
      }
    }
    this.publishDevices()
  }
  private publishDevices() {
    this.callbacks.devices?.({
      ...this.deviceSelection,
      ...this.deviceLists,
      canSelectSpeaker: typeof (this.audioContext as RoutedAudioContext)?.setSinkId === 'function',
      cameraFacing: this.cameraFacing,
    })
  }
  private videoConfig(stream = this.displayStream ?? this.stream): VideoEncoderConfig {
    const quality = callEncoding(this.quality)
    const capture = stream?.getVideoTracks()[0]?.getSettings()
    return { codec: quality.codec, ...callVideoSize(this.quality, capture, this.adaptation.target), bitrate: this.adaptation.target, framerate: callVideoFramerate(this.quality, this.adaptation.target), latencyMode: 'realtime', bitrateMode: 'constant', avc: { format: 'annexb' } }
  }
  private createVideoEncoder(stream: MediaStream, token: number, source: number) {
    const allowed = () => token === this.generation && source === this.videoSource && this.active && this.camera
    const encoder = new VideoEncoder({ output: chunk => {
      if (!allowed()) return
      // Number encoded output, not capture attempts: codecs may skip input.
      const seq = this.videoSeq++ >>> 0
      this.adaptation.sentFrame()
      if (this.videoSending || (performance.now() - this.epoch) * 1000 - chunk.timestamp > 150000) { this.stats.droppedVideoFrames++; this.forceKey = true; return }
      const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes)
      if (bytes.length > 262144) { this.forceKey = true; return }
      this.videoSending = true
      this.stats.sentVideoFrames++
      void this.send({ kind: 2, seq, timestamp: chunk.timestamp, key: chunk.type === 'key', bytes }, allowed).finally(() => { if (token === this.generation && source === this.videoSource) this.videoSending = false })
    }, error: error => {
      if (token !== this.generation || source !== this.videoSource) return
      if (this.displayStream) { this.stopScreenSharing(); this.callbacks.screenError?.('Screen sharing stopped. Try again.') }
      else this.fail(error, token)
    } })
    try { encoder.configure(this.videoConfig(stream)) } catch (error) { encoder.close(); throw error }
    return encoder
  }
  private replaceVideoSource(stream: MediaStream) {
    const source = this.videoSource + 1
    const encoder = this.createVideoEncoder(stream, this.generation, source)
    // Invalidate queued output and fragmented sends before changing the source.
    this.videoSource = source
    if (this.videoEncoder?.state !== 'closed') this.videoEncoder?.close()
    this.videoEncoder = encoder
    this.configuredBitrate = this.adaptation.target
    this.videoSending = false; this.forceKey = true
    this.capture!.srcObject = stream
    void this.capture!.play().catch(() => {})
  }
  async startScreenSharing(): Promise<boolean> {
    if (this.displayStream || this.selectingScreen || !this.active || !this.videoAllowed || !this.videoEncoder || !navigator.mediaDevices?.getDisplayMedia) return false
    const request = ++this.screenRequest, token = this.generation, previousCamera = this.camera
    this.selectingScreen = true
    let selected: MediaStream | undefined
    try {
      // Called directly from the Share screen button: the browser owns source
      // selection and permission. Never capture system audio over the call mic.
      selected = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15, max: 15 } }, audio: false })
      if (token !== this.generation || request !== this.screenRequest || !this.active || !this.videoAllowed) { selected.getTracks().forEach(track => track.stop()); return false }
      const track = selected.getVideoTracks()[0]
      if (!track || track.readyState === 'ended') throw new Error('The selected screen is unavailable')
      selected.getAudioTracks().forEach(track => { selected!.removeTrack(track); track.stop() })
      this.replaceVideoSource(selected)
      this.displayStream = selected
      this.cameraBeforeSharing = previousCamera
      track.addEventListener('ended', this.screenEnded, { once: true })
      this.setState(this.active, this.muted, true, true)
      this.callbacks.streamChanged?.(selected)
      this.callbacks.screenSharing?.(true, true)
      return true
    } catch (error) {
      selected?.getTracks().forEach(track => track.stop())
      if (token !== this.generation || request !== this.screenRequest) return false
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return false
      throw error
    } finally { if (request === this.screenRequest) this.selectingScreen = false }
  }
  stopScreenSharing() {
    this.screenRequest++; this.selectingScreen = false
    const screen = this.displayStream
    if (!screen) return
    this.displayStream = undefined
    screen.getVideoTracks().forEach(track => track.removeEventListener('ended', this.screenEnded))
    screen.getTracks().forEach(track => track.stop())
    let camera = this.cameraBeforeSharing
    try { if (this.stream && this.capture) this.replaceVideoSource(this.stream) }
    catch {
      // A camera restore failure must never stop the microphone or transport.
      this.videoSource++; camera = false
      if (this.videoEncoder?.state !== 'closed') this.videoEncoder?.close()
      this.callbacks.screenError?.('Could not restore the camera')
    }
    this.setState(this.active, this.muted, camera, this.videoAllowed)
    if (this.stream) this.callbacks.streamChanged?.(this.stream)
    this.callbacks.screenSharing?.(false, camera)
  }
  private openVideo(stream: MediaStream, token: number) {
    const video = document.createElement('video'); video.muted = true; video.playsInline = true; video.srcObject = stream; void video.play().catch(() => {})
    this.capture = video
    this.canvas = document.createElement('canvas')
    this.encodeCanvas = document.createElement('canvas')
    this.callbacks.remoteVideo(this.canvas)
    this.videoEncoder = this.createVideoEncoder(stream, token, this.videoSource)
    this.configuredBitrate = this.adaptation.target
    this.decoderInit = { output: frame => {
      if (token !== this.generation || !this.active || !this.canvas) { frame.close(); return }
      const draw = () => {
        if (token === this.generation && this.active && this.canvas) {
          if (this.canvas.width !== frame.displayWidth) this.canvas.width = frame.displayWidth
          if (this.canvas.height !== frame.displayHeight) this.canvas.height = frame.displayHeight
          this.canvas.getContext('2d')!.drawImage(frame, 0, 0)
          this.stats.receivedVideo++; this.stats.videoWidth = frame.displayWidth; this.stats.videoHeight = frame.displayHeight
        }
        frame.close()
      }
      const delay = Math.min(100, Math.max(0, frame.timestamp / 1000 + (this.playoutOffset ?? 0) - performance.now()))
      const timer = setTimeout(() => { this.renderTimers.delete(timer); draw() }, delay)
      this.renderTimers.set(timer, frame)
    }, error: () => { if (token === this.generation) { this.needKey = true; this.requestKey() } } }
    this.videoDecoder = new VideoDecoder(this.decoderInit)
    this.videoDecoder.configure({ codec: 'avc1.42e028', optimizeForLatency: true })
    let nextCapture = 0
    this.captureTimer = setInterval(() => {
      if (!this.active || !this.camera || token !== this.generation || video.readyState < 2) return
      const now = performance.now()
      if (now + 2 < nextCapture) return
      nextCapture = Math.max(now, nextCapture + 1000 / callVideoFramerate(this.quality, this.adaptation.target))
      if (!this.videoEncoder || this.videoEncoder.state !== 'configured' || this.videoEncoder.encodeQueueSize > 1 || this.videoSending) { this.stats.droppedVideoFrames++; return }
      const canvas = this.encodeCanvas!
      const config = this.videoConfig()
      if (canvas.width !== config.width) canvas.width = config.width
      if (canvas.height !== config.height) canvas.height = config.height
      canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height)
      const timestamp = Math.round((now - this.epoch) * 1000)
      const frame = new VideoFrame(canvas, { timestamp })
      const keyFrame = this.forceKey || now - this.lastKey >= 3000
      if (keyFrame) { this.forceKey = false; this.lastKey = now }
      this.videoEncoder.encode(frame, { keyFrame }); frame.close()
    }, 10)
  }
  private async send(frame: MediaFrame, allowed?: () => boolean) {
    this.stats.sentBytes += frame.bytes.length
    try { await this.callbacks.send(frame, allowed) } catch { /* Loss is recovered by codec concealment/keyframe feedback. */ }
  }
  receive(frame: MediaFrame) {
    if (!this.active) return
    const now = performance.now()
    this.stats.receivedBytes += frame.bytes.length
    this.playoutOffset ??= now + 60 - frame.timestamp / 1000
    if (frame.kind === 1) {
      const sinceReceived = this.lastAudioSequence === undefined ? 1 : (frame.seq - this.lastAudioSequence) >>> 0
      if (this.audioNext === undefined || now - this.lastAudioAt > 200) {
        // Concealment can advance beyond the sender's sequence while muted.
        // Restart from fresh speech, but never from a delayed duplicate.
        if (sinceReceived === 0 || sinceReceived >= 0x80000000) return
        this.audioQueue.clear(); this.audioNext = frame.seq; this.audioStart = now + 40
      } else if (((frame.seq - this.audioNext) >>> 0) >= 0x80000000) return
      if (sinceReceived < 0x80000000) this.lastAudioSequence = frame.seq
      this.audioQueue.set(frame.seq, frame)
      this.lastAudioAt = now
      while (this.audioQueue.size > 16) {
        const oldest = [...this.audioQueue.keys()].reduce((a, b) => ((a - this.audioNext!) >>> 0) < ((b - this.audioNext!) >>> 0) ? a : b)
        this.audioQueue.delete(oldest); this.audioNext = (oldest + 1) >>> 0
      }
    } else {
      this.feedbackFrames++; this.feedbackBytes += frame.bytes.length
      if (this.lastRemoteVideo !== undefined && ((frame.seq - this.lastRemoteVideo) >>> 0) >= 0x80000000) return
      this.videoQueue.push({ frame, arrived: now })
      this.videoQueue.sort((a, b) => a.frame.timestamp - b.frame.timestamp)
      if (this.videoQueue.length > 8) { this.videoQueue.shift(); this.needKey = true; this.requestKey() }
    }
  }
  private playAudio() {
    if (!this.active) return
    const now = performance.now()
    if (this.audioNext !== undefined && now >= this.audioStart && now - this.lastAudioAt < 200) {
      const frame = this.audioQueue.get(this.audioNext), next = this.audioQueue.get((this.audioNext + 1) >>> 0)
      if (!frame && !next) {
        if (this.audioConcealRun >= 5) return
        this.audioConcealRun++
      } else {
        this.audioConcealRun = 0
      }
      const pcm = this.opus?.decode(frame?.bytes ?? next?.bytes, !frame && !!next)
      this.audioQueue.delete(this.audioNext); this.audioNext = (this.audioNext + 1) >>> 0
      if (pcm) {
        if (frame) { this.stats.receivedAudio++; this.stats.audioEnergy += pcm.reduce((sum, sample) => sum + sample * sample, 0) / 48000 }
        else this.stats.concealedAudio++
        this.audioNode?.port.postMessage({ pcm }, [pcm.buffer])
      }
    }
  }
  private playVideo() {
    if (!this.active) return
    const now = performance.now()
    while (this.videoQueue.length && now - this.videoQueue[0].arrived >= 50) {
      // Fragment repair can take longer than the normal playout buffer. Keep
      // dependent frames briefly so a repaired IDR is not rejected as obsolete.
      const first = this.videoQueue[0]
      const missingReference = this.lastRemoteVideo === undefined ? !first.frame.key :
        first.frame.seq !== ((this.lastRemoteVideo + 1) >>> 0)
      if (missingReference && now - first.arrived < 200) break
      const { frame } = this.videoQueue.shift()!
      const gap = this.lastRemoteVideo !== undefined && frame.seq !== ((this.lastRemoteVideo + 1) >>> 0)
      if (gap) { this.needKey = true; this.requestKey() }
      this.lastRemoteVideo = frame.seq
      if (this.needKey && !frame.key) continue
      if (!this.videoDecoder || this.videoDecoder.decodeQueueSize > 3) { this.needKey = true; this.requestKey(); continue }
      if (frame.key) {
        if (this.videoDecoder.state === 'closed') this.openDecoderAgain()
        this.needKey = false
      }
      try { this.videoDecoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp: frame.timestamp, data: frame.bytes })) }
      catch { this.needKey = true; this.requestKey() }
    }
  }
  private openDecoderAgain() {
    // Decoder errors invalidate references. A new keyframe starts a fresh decoder.
    const previous = this.videoDecoder
    if (!previous || previous.state !== 'closed') return
    this.videoDecoder = new VideoDecoder(this.decoderInit!)
    this.videoDecoder.configure({ codec: 'avc1.42e028', optimizeForLatency: true })
  }
  private requestKey() { const now = performance.now(); if (now - this.lastRequest >= 1000) { this.lastRequest = now; this.callbacks.requestKeyframe() } }
  requestKeyframe() { const now = performance.now(); if (now - this.lastLocalRequest >= 1000) { this.lastLocalRequest = now; this.forceKey = true } }
  feedback(feedback: CallControl) { if (this.active && this.camera) { this.adaptation.feedback(feedback); this.configureBitrate() } }
  private configureBitrate() {
    if (this.videoEncoder?.state === 'configured' && this.configuredBitrate !== this.adaptation.target) {
      this.videoEncoder.configure(this.videoConfig()); this.configuredBitrate = this.adaptation.target; this.forceKey = true
    }
  }
  private report() {
    if (!this.active) return
    const now = performance.now()
    if (this.camera) { this.adaptation.tick(now); this.configureBitrate() }
    this.callbacks.feedback({ feedback_seq: this.feedbackSequence++ >>> 0, video_seq: this.callbacks.highestVideo(), received_frames: this.feedbackFrames, received_bytes: this.feedbackBytes, interval_ms: Math.max(200, Math.min(5000, Math.round(now - this.feedbackAt))) })
    this.feedbackAt = now; this.feedbackFrames = 0; this.feedbackBytes = 0
    this.stats.targetBitrate = this.adaptation.target
    this.callbacks.stats?.({ ...this.stats })
  }
  setState(active: boolean, muted: boolean, camera: boolean, videoAllowed: boolean) {
    if (active && !this.active) { this.epoch = performance.now(); this.adaptation.begin(this.epoch) }
    if (camera && !this.camera) this.forceKey = true
    this.active = active; this.muted = muted; this.camera = camera && videoAllowed; this.videoAllowed = videoAllowed
    this.stream?.getAudioTracks().forEach(track => { track.enabled = active && !muted })
    this.stream?.getVideoTracks().forEach(track => { if (!videoAllowed) track.stop(); else track.enabled = active && camera && !this.displayStream })
    this.audioNode?.port.postMessage({ active: active && !muted })
  }
  async setQuality(quality: CallQualitySettings) {
    const revision = ++this.qualityRevision, token = this.generation
    const old = callEncoding(this.quality), next = callEncoding(quality)
    if (this.videoEncoder && (old.width !== next.width || old.codec !== next.codec)) {
      const config = { ...this.videoConfig(), width: next.width, height: next.height, codec: next.codec }
      if (!(await VideoEncoder.isConfigSupported(config)).supported) throw unsupported()
    }
    if (revision !== this.qualityRevision || token !== this.generation) return
    this.quality = quality; this.adaptation.setCap(next.maxBitrate)
    this.configureBitrate()
    if (this.videoEncoder?.state === 'configured' && (old.width !== next.width || old.maxFramerate !== next.maxFramerate)) {
      await this.stream?.getVideoTracks()[0]?.applyConstraints({ width: { ideal: next.width }, height: { ideal: next.height }, frameRate: { ideal: next.maxFramerate, max: 30 } })
      if (revision === this.qualityRevision && token === this.generation && this.videoEncoder?.state === 'configured') { this.videoEncoder.configure(this.videoConfig()); this.forceKey = true }
    }
  }
  private fail(error: Error, token: number) { if (token === this.generation) this.callbacks.error?.(error) }
  stop() {
    this.generation++; this.active = false
    this.screenRequest++; this.selectingScreen = false; this.videoSource++
    this.displayStream?.getVideoTracks().forEach(track => track.removeEventListener('ended', this.screenEnded))
    this.displayStream?.getTracks().forEach(track => track.stop()); this.displayStream = undefined
    this.deviceLists = { microphones: [], speakers: [], cameras: [] }
    navigator.mediaDevices?.removeEventListener?.('devicechange', this.devicesChanged)
    this.microphoneSource?.disconnect(); this.microphoneSource = undefined
    clearInterval(this.captureTimer); clearInterval(this.videoTimer); clearInterval(this.statsTimer)
    for (const [timer, frame] of this.renderTimers) { clearTimeout(timer); frame.close() }
    this.renderTimers.clear()
    if (this.audioNode) {
      this.audioNode.port.onmessage = null
      this.audioNode.port.postMessage({ stop: true })
      this.audioNode.port.close?.()
      this.audioNode.disconnect()
      this.audioNode = undefined
    }
    void this.audioContext?.close().catch(() => {}); this.audioContext = undefined
    if (this.videoEncoder && this.videoEncoder.state !== 'closed') this.videoEncoder.close()
    if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close()
    this.videoEncoder = undefined; this.videoDecoder = undefined
    this.opus?.close(); this.opus = undefined
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = null
    if (this.capture) { this.capture.pause(); this.capture.srcObject = null; this.capture = undefined }
    this.canvas = undefined; this.encodeCanvas = undefined
    this.audioQueue.clear(); this.videoQueue = []
  }
}
