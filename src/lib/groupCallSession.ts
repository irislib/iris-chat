import { peerIdFromPubkey, toHex, type FipsIdentity } from '@fips/core'
import {
  OriginCommitSigner,
  OriginCommitVerifier,
  SenderKeyRing,
  decodeOriginCommitBinary,
  encodeOriginCommitBinary,
  isOriginCommitPacket,
  openCallV4Frame,
  sealCallV4Frame,
  unwrapSenderKey,
  wrapSenderKey,
  type OriginCommitMessage,
} from '@iris/calls/crypto'
import { CallForwarder, type CallForwarderStats, type ForwarderSubscriptionEntry } from '@iris/calls/forwarder'
import {
  CallV4Receiver,
  FLAG_DISCARDABLE,
  FLAG_ENCRYPTED,
  FLAG_KEYFRAME,
  TRACK_AUDIO,
  TRACK_SCREEN,
  TRACK_VIDEO_HIGH,
  TRACK_VIDEO_LOW,
  computeRoomTag,
  decodeCallV4Bundle,
  encodeCallV4,
  isCallV4Bundle,
  isCallV4Packet,
  isValidTrackId,
  peekCallV4Header,
  senderTagFromPeer,
  type CallV4Frame,
  type TrackId,
} from '@iris/calls/protocolV4'
import {
  ActiveAudioSelector,
  ReceiverLayerGuard,
  aggregatePublisherDemand,
  computeViewportSubscriptions,
  subscriptionToTracks,
  subscriptionsEqual,
  tracksToSubscription,
  type PeerSubscription,
  type PublisherDemand,
  type ViewportPeer,
} from '@iris/calls/subscriptions'
import {
  CallTopology,
  quantizeRttMs,
  type CallHealthMode,
  type CallTopologyMode,
  type ListenerRouteOptions,
  type PeerCapability,
} from '@iris/calls/topology'
import type { CallEndpoint } from './callSession'

export const GROUP_CALL_PORT = 39513

export interface GroupCallMember {
  /** Member's Nostr owner pubkey (kept strictly local — NEVER sent on IC04 wire or to forwarders). */
  memberPubkey: string
  /** Ephemeral per-call 33-byte compressed FIPS peer hex exchanged over the group's private ratchet channel. */
  ephemeralPeer: string
  videoEnabled: boolean
  screenSharing: boolean
  muted: boolean
}

export interface GroupCallSessionCallbacks {
  onMedia(memberPubkey: string, frame: CallV4Frame): void
  onDemandChanged?(demand: PublisherDemand): void
  onKeyframeRequested?(trackId: TrackId): void
  onOriginForgery?(memberPubkey: string, helperPeer?: string): void
  onTopologyChanged?(metrics: GroupCallMetrics): void
}

export interface GroupCallMetrics {
  mode: CallTopologyMode
  healthMode: CallHealthMode
  peerCount: number
  epoch: number
  eligibleHelpers: string[]
  primaryHelper?: string
  standbyHelper?: string
  uploadHelpers: string[]
  commitHelper?: string
  uploadedPackets: number
  uploadedBytes: number
  receivedPackets: number
  originVerified: number
  originForged: number
  forwarderStats: CallForwarderStats | null
}

export interface GroupCallSessionOptions {
  /** Unique per-call ID (32+ random hex); never reused across calls. */
  callId: string
  /** Fresh ephemeral per-call FIPS identity (from `await generateIdentity()`; never the device/account identity). */
  ephemeralIdentity: FipsIdentity
  endpoint: CallEndpoint
  callbacks: GroupCallSessionCallbacks
  mobile?: boolean
  background?: boolean
  listenEnabled?: boolean
  maxVideoDecoders?: number
  uplinkKbps?: number
  getDirectPeers?: () => ReadonlySet<string>
  tryDirect?: (peerFull: string) => void
  /** Enable periodic self-heal timer (default true). Tests can disable or rely on close(). */
  enableTimer?: boolean
  /** Optional monotonic clock in ms (defaults to performance.now). */
  now?: () => number
}

const MAX_GROUP_PEERS = 64
const MAX_AUDIO_FANOUT = 63
const MAX_VIDEO_FANOUT = 16
const MAX_ZERO_HELPER_DIRECT_TARGETS = 4
const KEY_REQ_COOLDOWN_MS = 500
const KEYFRAME_COOLDOWN_MS = 500
const NACK_MAX_PER_SEC = 128
const COMMIT_FLUSH_MS = 450
const COMMIT_FLUSH_BATCH = 24
const COMMIT_MAX_PER_SEC = 8
const PENDING_DECRYPT_TTL_MS = 500
const PENDING_DECRYPT_MAX_PER_SENDER = 4
const TICK_INTERVAL_MS = 1500
const HELPER_PING_INTERVAL_MS = 1500
const HELPER_STALE_TIMEOUT_MS = 4000
const AUDIO_FWD_RATE_PER_SEC = 75
const AUDIO_FWD_BURST = 30
const VIDEO_FWD_RATE_PER_SEC = 450
const VIDEO_FWD_BURST = 160
const ROUTE_OPTIONS: ListenerRouteOptions = { targetFanout: 16, maxHelpersPerSender: 4, maxPool: 8 }

function quantizeUplinkKbps(uplinkKbps: number, mobile: boolean): number {
  if (mobile) return 0
  if (uplinkKbps >= 20_000) return 25_000
  if (uplinkKbps >= 8_000) return 10_000
  if (uplinkKbps >= 3_000) return 4_000
  return 1_000
}

interface TokenBucket {
  tokens: number
  lastAt: number
}

interface AdmittedPeer {
  memberPubkey: string
  ephemeralPeer: string
  senderTag: number
  joinedAt: number
  videoEnabled: boolean
  screenSharing: boolean
  muted: boolean
  ackedKeyEpoch: number
  capReceived: boolean
  cachedWrapEpoch: number
  cachedWrapHex?: string
  lastKeyReqServedAt: number
  lastKeyReqSentAt: number
  nackWindowStart: number
  nackWindowCount: number
  commitWindowStart: number
  commitWindowCount: number
  lastMediaVia?: string
  directSub: PeerSubscription
  remoteCap: { direct: boolean; mobile: boolean; background: boolean; uplinkKbps: number; maxFanout: number; overloaded?: boolean; bundle?: boolean }
}

interface PendingDecryptFrame {
  at: number
  fromPeer: string
  frame: CallV4Frame
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export function canonicalCompressedPeer(hex: string): string {
  const clean = hex.trim().toLowerCase()
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) return `02${clean.slice(2)}`
  if (/^[0-9a-f]{64}$/.test(clean)) return `02${clean}`
  return ''
}

function allowBucket(
  map: Map<string, TokenBucket>,
  key: string,
  ratePerSec: number,
  burst: number,
  now: number,
): boolean {
  let b = map.get(key)
  if (!b) {
    if (map.size >= MAX_GROUP_PEERS * 2) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    b = { tokens: burst, lastAt: now }
    map.set(key, b)
  }
  const elapsed = Math.max(0, (now - b.lastAt) / 1000)
  b.tokens = Math.min(burst, b.tokens + elapsed * ratePerSec)
  b.lastAt = now
  if (b.tokens < 1) return false
  b.tokens -= 1
  return true
}

/**
 * Privacy-preserving scalable group call session over IC04 (port 39513).
 *
 * - <= 4 participants: direct 1-hop pure-P2P mesh.
 * - 5..64 participants: HRW-sharded depth-2 blind forwarding across top foreground desktop helpers.
 * - Metadata privacy boundary: fresh ephemeral per-call FIPS identity; long-term Nostr pubkeys
 *   and device IDs never appear in IC04 datagrams, control envelopes, or forwarder subscriptions.
 * - Lazy ECDH sender-key distribution with cached wraps, immediate epoch rotation on member removal,
 *   and standby-relayed BIP-340 Schnorr origin commits keeping speaker upload strictly O(1).
 */
export class GroupCallSession {
  readonly callId: string
  readonly identity: FipsIdentity
  readonly localPeer: string
  readonly localSenderTag: number
  readonly roomTag: Uint8Array

  private readonly endpoint: CallEndpoint
  private readonly callbacks: GroupCallSessionCallbacks
  private readonly keyRing: SenderKeyRing
  private readonly originSigner: OriginCommitSigner
  private readonly originVerifier: OriginCommitVerifier
  private readonly receiver: CallV4Receiver
  private readonly topology: CallTopology
  private readonly forwarder: CallForwarder
  private readonly audioSelector = new ActiveAudioSelector({ maxSpeakers: 4 })
  private readonly layerGuard = new ReceiverLayerGuard()
  private readonly getDirectPeers?: () => ReadonlySet<string>
  private readonly tryDirect?: (peerFull: string) => void
  private readonly enableTimer: boolean
  private readonly clock: () => number

  private readonly admitted = new Map<string, AdmittedPeer>() // ephemeralPeer -> AdmittedPeer
  private readonly tagToPeer = new Map<number, string>()
  private readonly localSubs = new Map<string, PeerSubscription>()
  private readonly helperDemand = new Map<string, TrackId[]>() // helperPeer -> demanded tracks from us
  private readonly lastDirectSubSent = new Map<string, string>()
  private readonly lastDirectSubTracks = new Map<string, TrackId[]>()
  private readonly lastFwdSubSent = new Map<string, string>()
  private readonly lastFwdSubEntries = new Map<string, ForwarderSubscriptionEntry[]>()
  private readonly lastFwdSubTagSet = new Map<string, Set<number>>()
  private readonly pendingDecrypt = new Map<string, PendingDecryptFrame[]>()
  private readonly sentCache = new Map<string, { at: number; packets: Uint8Array[] }>()
  private readonly seqs: Record<TrackId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
  private readonly lastLocalKeyframeAt = new Map<TrackId, number>()
  private readonly forwarderAudioSubscribers = new Set<string>()
  private readonly forwarderVideoSubscribers = new Set<string>()
  private readonly fwdAudioLimiter = new Map<string, TokenBucket>()
  private readonly fwdVideoLimiter = new Map<string, TokenBucket>()
  private readonly prevDirectPeers = new Set<string>()
  private readonly lastHelperPingAt = new Map<string, number>()
  private readonly pendingHelperPingAt = new Map<string, number>()

  private cachedDemand: PublisherDemand | null = null
  private cachedBaseRoutes = new Map<string, { mode: CallTopologyMode; primary?: string; standby?: string }>()
  private cachedHighRoutes = new Map<string, { mode: CallTopologyMode; primary?: string; standby?: string }>()
  private pingSeq = 0
  private localOverloaded = false

  private focusedPeer: string | null = null
  private mobile: boolean
  private background: boolean
  private listenEnabled: boolean
  private maxVideoDecoders: number
  private uplinkKbps: number
  private hasSentMedia = false
  private keyDistPending = false
  private lastDemandKey = ''
  private lastTopologyKey = ''
  private lastCommitFlushAt = 0
  private tickCount = 0
  private timer?: ReturnType<typeof setInterval>
  private unregister: () => void
  private closed = false

  // Metrics
  private uploadedPackets = 0
  private uploadedBytes = 0
  private receivedPackets = 0
  private originVerified = 0
  private originForged = 0

  constructor(options: GroupCallSessionOptions) {
    this.callId = options.callId
    this.identity = options.ephemeralIdentity
    this.localPeer = canonicalCompressedPeer(toHex(this.identity.publicKey))
    this.localSenderTag = senderTagFromPeer(this.localPeer)
    this.roomTag = computeRoomTag(options.callId)
    this.endpoint = options.endpoint
    this.callbacks = options.callbacks
    this.mobile = options.mobile ?? false
    this.background = options.background ?? false
    this.listenEnabled = options.listenEnabled ?? true
    this.maxVideoDecoders = options.maxVideoDecoders ?? (this.mobile ? 4 : 9)
    this.uplinkKbps = options.uplinkKbps ?? (this.mobile ? 4_000 : 15_000)
    this.getDirectPeers = options.getDirectPeers
    this.tryDirect = options.tryDirect
    this.enableTimer = options.enableTimer ?? true
    this.clock = options.now ?? (() => performance.now())
    this.lastCommitFlushAt = this.clock()

    this.keyRing = new SenderKeyRing(this.roomTag)
    this.keyRing.rotateLocalEpoch()
    this.originSigner = new OriginCommitSigner(this.identity, this.roomTag, this.localSenderTag)
    this.originVerifier = new OriginCommitVerifier(this.roomTag)
    this.receiver = new CallV4Receiver(this.roomTag, true)
    this.topology = new CallTopology(this.localPeer)

    this.forwarder = new CallForwarder({
      roomTag: this.roomTag,
      sendDatagram: (dst, payload) => this.endpoint.sendDatagram({
        dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload,
      }),
      audioBundleWindowMs: 10,
      maxConcurrentAudioSpeakers: 4,
      maxAudioQueuePacketsPerSubscriber: 24,
      maxOutBytesPerSec: Math.max(1_600_000, Math.round((this.uplinkKbps * 1000 * 0.75) / 8)),
      maxOutPacketsPerSec: 3200,
      onOverloadChange: (overloaded) => {
        if (this.closed || this.localOverloaded === overloaded) return
        this.localOverloaded = overloaded
        this.updateLocalCapability()
        this.broadcastCap()
      },
      onUpstreamDemand: (senderTag, tracks) => {
        const sender = this.tagToPeer.get(senderTag >>> 0)
        if (sender && !this.closed) {
          this.sendControl(sender, { type: 'fwd_demand', senderTag: senderTag >>> 0, tracks: [...tracks] })
        }
      },
      onKeyframeNeeded: (senderTag, trackId) => {
        const sender = this.tagToPeer.get(senderTag >>> 0)
        if (sender && !this.closed) {
          this.sendControl(sender, { type: 'keyframe_v4', senderTag: senderTag >>> 0, trackId })
        }
      },
    })

    this.updateLocalCapability()

    this.unregister = this.endpoint.registerService(GROUP_CALL_PORT, ({ peerId, src, payload }) => {
      if (this.closed) return
      const peer = canonicalCompressedPeer(peerId || src)
      if (!peer) return
      void this.handleDatagram(peer, payload)
    })
  }

  private invalidateCaches() {
    this.cachedDemand = null
    this.cachedBaseRoutes.clear()
    this.cachedHighRoutes.clear()
  }

  private listenerRouteCached(senderPeer: string, senderTag: number, trackId: TrackId = TRACK_AUDIO, now?: number) {
    const highBitrate = trackId === TRACK_VIDEO_HIGH || trackId === TRACK_SCREEN
    const cache = highBitrate ? this.cachedHighRoutes : this.cachedBaseRoutes
    if (now === undefined) {
      const hit = cache.get(senderPeer)
      if (hit) return hit
      const route = highBitrate
        ? this.topology.listenerHelperForTrack(senderPeer, senderTag, trackId, this.localPeer, undefined, ROUTE_OPTIONS)
        : this.topology.listenerHelperForSender(senderPeer, senderTag, this.localPeer, undefined, ROUTE_OPTIONS)
      cache.set(senderPeer, route)
      return route
    }
    const route = highBitrate
      ? this.topology.listenerHelperForTrack(senderPeer, senderTag, trackId, this.localPeer, now, ROUTE_OPTIONS)
      : this.topology.listenerHelperForSender(senderPeer, senderTag, this.localPeer, now, ROUTE_OPTIONS)
    cache.set(senderPeer, route)
    return route
  }

  private commitHelperForLocal(now = this.clock()): string | undefined {
    const hdUploads = this.topology.senderUploadHelpersForTrack(this.localPeer, this.localSenderTag, TRACK_VIDEO_HIGH, now, ROUTE_OPTIONS)
    const hdUploadSet = new Set(hdUploads)
    const uploads = this.topology.senderUploadHelpers(this.localPeer, this.localSenderTag, now, ROUTE_OPTIONS)
    const uploadSet = new Set(uploads)
    const poolSize = this.topology.recommendedHelperPoolSize(this.topology.peerCount(), ROUTE_OPTIONS.targetFanout, ROUTE_OPTIONS.maxPool)
    const pool = this.topology.eligibleHelpers(now).filter(p => p !== this.localPeer && this.admitted.has(p)).slice(0, poolSize)
    if (!pool.length) return undefined
    return pool.find(p => !hdUploadSet.has(p)) ?? pool.find(p => !uploadSet.has(p)) ?? uploads[1] ?? pool[0]
  }

  private localMaxFanout(): number {
    return this.mobile || this.background ? 0 : MAX_AUDIO_FANOUT
  }

  private localIsDirect(): boolean {
    if (!this.getDirectPeers) return true
    return this.getDirectPeers().size > 0 || this.admitted.size === 0
  }

  private updateLocalCapability() {
    this.topology.updateCapability({
      peer: this.localPeer,
      direct: this.localIsDirect(),
      rttMs: quantizeRttMs(20),
      uplinkKbps: quantizeUplinkKbps(this.uplinkKbps, this.mobile),
      mobile: this.mobile,
      background: this.background,
      maxFanout: this.localMaxFanout(),
      overloaded: this.localOverloaded,
    })
    this.cachedBaseRoutes.clear()
    this.cachedHighRoutes.clear()
  }

  private ensureTimer() {
    if (!this.enableTimer || this.timer || this.closed || this.admitted.size === 0) return
    this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS)
  }

  private stopTimerIfIdle() {
    if (this.timer && (this.closed || this.admitted.size === 0)) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  metrics(now = this.clock()): GroupCallMetrics {
    const uploadHelpers = this.topology.senderUploadHelpers(this.localPeer, this.localSenderTag, now, ROUTE_OPTIONS)
    const commitHelper = this.commitHelperForLocal(now)
    const health = this.topology.topologyHealth(now)
    return {
      mode: this.topology.mode(now),
      healthMode: health.mode,
      peerCount: this.admitted.size,
      epoch: this.keyRing.currentEpoch,
      eligibleHelpers: this.topology.eligibleHelpers(now),
      primaryHelper: uploadHelpers[0],
      standbyHelper: commitHelper,
      uploadHelpers,
      commitHelper,
      uploadedPackets: this.uploadedPackets,
      uploadedBytes: this.uploadedBytes,
      receivedPackets: this.receivedPackets,
      originVerified: this.originVerified,
      originForged: this.originForged,
      forwarderStats: this.mobile ? null : this.forwarder.stats(),
    }
  }

  /** Returns the bounded set of ephemeral peers this node should maintain direct WebRTC links with. */
  preferredDirectPeers(now = this.clock()): string[] {
    if (this.admitted.size === 0) return []
    const mode = this.topology.mode(now)
    if (mode === 'mesh' && this.admitted.size <= 3) {
      return [...this.admitted.keys()]
    }
    const poolSize = Math.min(8, this.topology.recommendedHelperPoolSize(this.topology.peerCount(), ROUTE_OPTIONS.targetFanout, ROUTE_OPTIONS.maxPool))
    const helpers = this.topology.eligibleHelpers(now).filter(p => p !== this.localPeer && this.admitted.has(p)).slice(0, poolSize)
    if (helpers.length > 0) return helpers
    return [...this.admitted.keys()].sort().slice(0, MAX_ZERO_HELPER_DIRECT_TARGETS)
  }

  /** Feed locally decrypted audio energy (RMS) into receiver-side top-K selector (zero cleartext VAD on wire). */
  reportLocalAudioEnergy(memberPubkey: string, energy: number, priority = 0, now = this.clock()) {
    for (const entry of this.admitted.values()) {
      if (entry.memberPubkey === memberPubkey) {
        this.audioSelector.reportActivity(entry.ephemeralPeer, energy, priority, now)
        if (this.admitted.size > 8) this.recomputeSubscriptions()
        break
      }
    }
  }

  setBackground(background: boolean) {
    if (this.closed || this.background === background) return
    this.background = background
    if (background) {
      this.forwarder.clear()
      this.forwarderAudioSubscribers.clear()
      this.forwarderVideoSubscribers.clear()
    }
    this.refreshTopology()
    for (const peer of this.admitted.keys()) this.sendCapTo(peer)
  }

  setListenEnabled(enabled: boolean) {
    if (this.closed || this.listenEnabled === enabled) return
    this.listenEnabled = enabled
    this.recomputeSubscriptions(true)
  }

  /** Admit an authenticated group member's ephemeral per-call FIPS peer (binding arrived via private group ratchet). */
  admitMember(member: GroupCallMember): boolean {
    if (this.closed) return false
    const peer = canonicalCompressedPeer(member.ephemeralPeer)
    if (!peer || peer === this.localPeer) return false
    const senderTag = senderTagFromPeer(peer)
    const existing = this.admitted.get(peer)
    let isNew = false
    if (existing) {
      existing.videoEnabled = member.videoEnabled
      existing.screenSharing = member.screenSharing
      existing.muted = member.muted
    } else {
      if (this.admitted.size >= MAX_GROUP_PEERS) return false
      if (senderTag === this.localSenderTag || this.tagToPeer.has(senderTag)) return false
      const xOnly = new Uint8Array(32)
      const xHex = peerIdFromPubkey(peer)
      for (let i = 0; i < 32; i++) xOnly[i] = parseInt(xHex.slice(i * 2, i * 2 + 2), 16)
      this.originVerifier.registerSender(senderTag, xOnly)
      this.tagToPeer.set(senderTag, peer)
      const now = this.clock()
      this.topology.recordPeerActivity(peer, now)
      const directNow = !this.getDirectPeers || this.getDirectPeers().has(peer)
      if (directNow) this.prevDirectPeers.add(peer)
      this.admitted.set(peer, {
        memberPubkey: member.memberPubkey,
        ephemeralPeer: peer,
        senderTag,
        joinedAt: now,
        videoEnabled: member.videoEnabled,
        screenSharing: member.screenSharing,
        muted: member.muted,
        ackedKeyEpoch: 0,
        capReceived: false,
        cachedWrapEpoch: 0,
        lastKeyReqServedAt: -Infinity,
        lastKeyReqSentAt: -Infinity,
        nackWindowStart: 0,
        nackWindowCount: 0,
        commitWindowStart: 0,
        commitWindowCount: 0,
        directSub: { audio: false, video: 'none', screen: false },
        remoteCap: { direct: directNow, mobile: false, background: false, uplinkKbps: 10_000, maxFanout: MAX_AUDIO_FANOUT, overloaded: false, bundle: false },
      })
      isNew = true
    }
    this.invalidateCaches()
    this.ensureTimer()
    this.refreshTopology()
    if (isNew) {
      this.sendCapTo(peer)
      if (this.hasSentMedia && !this.keyDistPending) {
        this.sendSenderKeyTo(peer)
      }
    }
    this.recomputeSubscriptions()
    this.dialPreferredDirect(this.clock())
    return true
  }

  private sendCapTo(peer: string, isReply = false) {
    this.sendControl(peer, {
      type: 'cap',
      ...(isReply ? { reply: true } : {}),
      cap: {
        direct: this.localIsDirect(),
        mobile: this.mobile,
        background: this.background,
        uplinkKbps: quantizeUplinkKbps(this.uplinkKbps, this.mobile),
        maxFanout: this.localMaxFanout(),
        overloaded: this.localOverloaded,
        bundle: true,
      },
    })
  }

  private broadcastCap() {
    if (this.closed || this.admitted.size === 0) return
    const payload = this.encodeControl({
      type: 'cap',
      cap: {
        direct: this.localIsDirect(),
        mobile: this.mobile,
        background: this.background,
        uplinkKbps: quantizeUplinkKbps(this.uplinkKbps, this.mobile),
        maxFanout: this.localMaxFanout(),
        overloaded: this.localOverloaded,
        bundle: true,
      },
    })
    for (const peer of this.admitted.keys()) {
      void this.endpoint.sendDatagram({ dst: peer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload }).catch(() => {})
    }
  }

  /** Remove a member, immediately rotating our SFrame sender epoch so the removed peer cannot decrypt future frames. */
  removeMember(ephemeralPeer: string) {
    const peer = canonicalCompressedPeer(ephemeralPeer)
    const entry = this.admitted.get(peer)
    if (!entry) return
    this.admitted.delete(peer)
    this.tagToPeer.delete(entry.senderTag)
    this.localSubs.delete(peer)
    this.helperDemand.delete(peer)
    this.lastDirectSubSent.delete(peer)
    this.lastDirectSubTracks.delete(peer)
    this.lastFwdSubSent.delete(peer)
    this.lastFwdSubEntries.delete(peer)
    this.lastFwdSubTagSet.delete(peer)
    this.layerGuard.removePeer(peer)
    this.audioSelector.removePeer(peer)
    this.keyRing.removeSender(entry.senderTag)
    this.originVerifier.unregisterSender(entry.senderTag)
    this.receiver.removeSender(entry.senderTag)
    this.forwarderAudioSubscribers.delete(peer)
    this.forwarderVideoSubscribers.delete(peer)
    this.forwarder.removeSubscriber(peer)
    this.fwdAudioLimiter.delete(peer)
    this.fwdVideoLimiter.delete(peer)
    this.prevDirectPeers.delete(peer)
    this.lastHelperPingAt.delete(peer)
    this.pendingHelperPingAt.delete(peer)
    this.topology.removePeer(peer)
    for (const key of this.pendingDecrypt.keys()) {
      if (key.startsWith(`${entry.senderTag}:`)) this.pendingDecrypt.delete(key)
    }
    this.invalidateCaches()

    // Flush any pending origin commit from the outgoing epoch before rotating.
    this.flushOriginCommit()
    // Always rotate our sender epoch immediately on member removal so the departed peer is revoked.
    this.keyRing.rotateLocalEpoch()
    for (const remaining of this.admitted.values()) {
      remaining.ackedKeyEpoch = 0
      remaining.cachedWrapEpoch = 0
      remaining.cachedWrapHex = undefined
    }
    if (this.hasSentMedia) {
      // Active publishers re-wrap & distribute immediately; silent listeners defer ECDH wraps until they transmit.
      this.keyDistPending = false
      for (const remaining of this.admitted.values()) {
        this.sendSenderKeyTo(remaining.ephemeralPeer)
      }
      this.callbacks.onKeyframeRequested?.(TRACK_VIDEO_LOW)
      this.callbacks.onKeyframeRequested?.(TRACK_VIDEO_HIGH)
      this.callbacks.onKeyframeRequested?.(TRACK_SCREEN)
    } else {
      this.keyDistPending = true
    }

    if (this.admitted.size > 0) {
      this.refreshTopology()
      this.recomputeSubscriptions()
      this.dialPreferredDirect(this.clock())
    } else {
      this.stopTimerIfIdle()
      this.emitDemandIfChanged()
      this.emitTopologyIfChanged()
    }
  }

  /** Remove any admitted ephemeral peer(s) belonging to a Nostr owner pubkey (e.g. roster revocation). */
  removeMemberByOwner(memberPubkey: string) {
    const matches = [...this.admitted.values()]
      .filter(p => p.memberPubkey === memberPubkey)
      .map(p => p.ephemeralPeer)
    for (const peer of matches) this.removeMember(peer)
  }

  setFocusedPeer(ephemeralPeer: string | null) {
    const next = ephemeralPeer ? canonicalCompressedPeer(ephemeralPeer) || null : null
    if (this.focusedPeer === next) return
    this.focusedPeer = next
    this.recomputeSubscriptions()
  }

  refreshTopology(now = this.clock()) {
    if (this.closed) return
    const directPeers = this.getDirectPeers?.()
    if (directPeers) {
      for (const prev of [...this.prevDirectPeers]) {
        if (!directPeers.has(prev) && this.admitted.has(prev)) {
          this.prevDirectPeers.delete(prev)
          this.topology.markDirectDisconnected(prev, now)
        }
      }
      for (const p of directPeers) {
        if (this.admitted.has(p)) this.prevDirectPeers.add(p)
      }
    }
    for (const peer of this.admitted.values()) {
      // Never let stale remoteCap.direct keep a helper elected after local WebRTC disconnects!
      const effectiveDirect = directPeers
        ? directPeers.has(peer.ephemeralPeer) && peer.remoteCap.direct
        : peer.remoteCap.direct
      const cap: PeerCapability = {
        peer: peer.ephemeralPeer,
        direct: effectiveDirect,
        rttMs: quantizeRttMs(20),
        uplinkKbps: quantizeUplinkKbps(peer.remoteCap.uplinkKbps, peer.remoteCap.mobile),
        mobile: peer.remoteCap.mobile,
        background: peer.remoteCap.background,
        maxFanout: peer.remoteCap.mobile || peer.remoteCap.background ? 0 : peer.remoteCap.maxFanout,
        overloaded: peer.remoteCap.overloaded ?? false,
      }
      this.topology.updateCapability(cap)
    }
    this.updateLocalCapability()
    this.invalidateCaches()
    this.syncSubscriptionsToPeers()
    this.emitDemandIfChanged()
    this.emitTopologyIfChanged()
  }

  currentDemand(): PublisherDemand {
    if (this.cachedDemand) return this.cachedDemand
    const combined = new Map<string, PeerSubscription>()
    for (const peer of this.admitted.values()) {
      if (peer.directSub.audio || peer.directSub.video !== 'none' || peer.directSub.screen) {
        combined.set(peer.ephemeralPeer, peer.directSub)
      }
    }
    for (const [helper, tracks] of this.helperDemand) {
      if (!tracks.length || !this.admitted.has(helper)) continue
      const existing = combined.get(helper)
      const mergedTracks = new Set<TrackId>([...(existing ? subscriptionToTracks(existing) : []), ...tracks])
      combined.set(helper, tracksToSubscription([...mergedTracks]))
    }
    this.cachedDemand = aggregatePublisherDemand(combined)
    return this.cachedDemand
  }

  private ensureSenderKeyDistributed() {
    if (!this.hasSentMedia || this.keyDistPending) {
      this.hasSentMedia = true
      this.keyDistPending = false
      for (const peer of this.admitted.keys()) {
        this.sendSenderKeyTo(peer)
      }
    }
  }

  /** Encrypt once with current SFrame epoch key, fragment into IC04 datagrams, and upload in O(1) via helper or direct mesh. */
  async sendMediaFrame(
    trackId: TrackId,
    plaintext: Uint8Array,
    timestampUs: number,
    options: { keyframe?: boolean; discardable?: boolean } = {},
  ): Promise<number> {
    if (this.closed || !plaintext.length || this.admitted.size === 0) return 0

    const demand = this.currentDemand()
    const targets = trackId === TRACK_AUDIO ? demand.audioTargets
      : trackId === TRACK_VIDEO_LOW ? demand.lowTargets
      : trackId === TRACK_VIDEO_HIGH ? demand.highTargets
      : demand.screenTargets
    if (!targets.length) return 0

    this.ensureSenderKeyDistributed()

    if (this.seqs[trackId] >= 0xffffffff) {
      this.flushOriginCommit()
      this.keyRing.rotateLocalEpoch()
      this.seqs[trackId] = 0
      for (const entry of this.admitted.values()) {
        entry.ackedKeyEpoch = 0
        entry.cachedWrapEpoch = 0
        entry.cachedWrapHex = undefined
        this.sendSenderKeyTo(entry.ephemeralPeer)
      }
    }
    const activeMediaKey = this.keyRing.localMediaKey()
    if (!activeMediaKey) return 0
    const seq = this.seqs[trackId]++ >>> 0
    const flags = FLAG_ENCRYPTED
      | (options.keyframe ? FLAG_KEYFRAME : 0)
      | (options.discardable ? FLAG_DISCARDABLE : 0)
    const header = {
      roomTag: this.roomTag,
      senderTag: this.localSenderTag,
      trackId,
      flags,
      keyEpoch: this.keyRing.currentEpoch,
      seq,
      timestampUs,
    }
    const ciphertext = sealCallV4Frame(activeMediaKey, header, plaintext)
    const now = this.clock()
    if (this.originSigner.pendingCount === 0) this.lastCommitFlushAt = now
    this.originSigner.record(header, ciphertext)
    const packets = encodeCallV4({ ...header, payload: ciphertext })
    if (!packets.length) return 0

    if (trackId !== TRACK_AUDIO) {
      this.sentCache.set(`${trackId}:${seq}`, { at: now, packets })
      for (const [k, v] of this.sentCache) if (now - v.at > 250) this.sentCache.delete(k)
      while (this.sentCache.size > 32) this.sentCache.delete(this.sentCache.keys().next().value!)
    }

    // Deliver each encrypted datagram via listener-sharded helpers, direct mesh, or 0-helper degraded cap.
    const health = this.topology.topologyHealth(now)
    let uploadTargets: string[]
    if (health.mode === 'degraded') {
      // 0-helper guard: never fall back to 63x full mesh; shed video and cap direct audio targets <= 4.
      if (trackId !== TRACK_AUDIO) return 0
      const activeAudio = this.audioSelector.select(now)
      const prioritized: string[] = []
      const seen = new Set<string>()
      if (this.focusedPeer && targets.includes(this.focusedPeer)) {
        prioritized.push(this.focusedPeer)
        seen.add(this.focusedPeer)
      }
      for (const peer of activeAudio) {
        if (prioritized.length >= MAX_ZERO_HELPER_DIRECT_TARGETS) break
        if (targets.includes(peer) && !seen.has(peer)) {
          prioritized.push(peer)
          seen.add(peer)
        }
      }
      for (const peer of targets) {
        if (prioritized.length >= MAX_ZERO_HELPER_DIRECT_TARGETS) break
        if (!seen.has(peer)) {
          prioritized.push(peer)
          seen.add(peer)
        }
      }
      uploadTargets = prioritized
    } else if (health.mode === 'assisted') {
      const sharded = this.topology.senderUploadHelpersForTrack(this.localPeer, this.localSenderTag, trackId, now, ROUTE_OPTIONS)
      const demandedHelpers = sharded.filter(h => targets.includes(h))
      uploadTargets = demandedHelpers.length > 0 ? demandedHelpers : (sharded.length > 0 && trackId === TRACK_AUDIO ? sharded : targets)
    } else {
      uploadTargets = targets
    }

    let sent = 0
    for (const dst of uploadTargets) {
      for (const payload of packets) {
        this.uploadedPackets++
        this.uploadedBytes += payload.byteLength
        await this.endpoint.sendDatagram({ dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload })
        sent++
      }
    }

    if ((trackId !== TRACK_AUDIO && options.keyframe) || now - this.lastCommitFlushAt >= COMMIT_FLUSH_MS || this.originSigner.pendingCount >= COMMIT_FLUSH_BATCH) {
      this.flushOriginCommit(now)
    }
    return sent
  }

  flushOriginCommit(now = this.clock()) {
    if (this.closed || this.originSigner.pendingCount === 0) return
    const commit = this.originSigner.flush()
    if (!commit) return
    this.lastCommitFlushAt = now
    // Compact binary IC4C (~3.7x smaller than JSON), relayed via disjoint standby/commit helper.
    const payload = encodeOriginCommitBinary(this.roomTag, commit) ?? this.encodeControl({ type: 'origin_commit', commit })

    const relayHelper = this.commitHelperForLocal(now)
    if (this.topology.mode(now) === 'assisted' && relayHelper && this.admitted.has(relayHelper)) {
      void this.endpoint.sendDatagram({ dst: relayHelper, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload }).catch(() => {})
      return
    }
    const maxDirect = this.topology.topologyHealth(now).mode === 'degraded' ? MAX_ZERO_HELPER_DIRECT_TARGETS : this.admitted.size
    let count = 0
    for (const peer of this.admitted.keys()) {
      if (count++ >= maxDirect) break
      void this.endpoint.sendDatagram({ dst: peer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload }).catch(() => {})
    }
  }

  private sendSenderKeyTo(peer: string) {
    const current = this.keyRing.localSenderSecret()
    if (!current || this.closed) return
    const entry = this.admitted.get(peer)
    let wrapped: string
    if (entry && entry.cachedWrapEpoch === current.epoch && entry.cachedWrapHex) {
      wrapped = entry.cachedWrapHex
    } else {
      wrapped = wrapSenderKey(this.identity.secretKey, peer, this.roomTag, current.epoch, current.secret)
      if (entry) {
        entry.cachedWrapEpoch = current.epoch
        entry.cachedWrapHex = wrapped
      }
    }
    this.sendControl(peer, { type: 'sender_key', epoch: current.epoch, wrapped })
  }

  private recomputeSubscriptions(forceSync = false, now = this.clock()) {
    const health = this.topology.topologyHealth(now)
    this.audioSelector.setMaxSpeakers(Math.min(4, health.recommendedAudioCap))
    const selectedAudio = (this.admitted.size > 8 || health.mode === 'degraded')
      ? this.audioSelector.select(now)
      : undefined
    const viewportPeers: ViewportPeer[] = [...this.admitted.values()].map(p => ({
      peer: p.ephemeralPeer,
      videoEnabled: p.videoEnabled,
      screenSharing: p.screenSharing,
    }))
    const next = computeViewportSubscriptions({
      peers: viewportPeers,
      focusedPeer: this.focusedPeer,
      maxVideoDecoders: this.maxVideoDecoders,
      degradedPeers: this.layerGuard.degradedSet(),
      audioEnabled: this.listenEnabled,
      activeAudioPeers: selectedAudio && selectedAudio.size > 0 ? selectedAudio : undefined,
    })
    let changed = next.size !== this.localSubs.size
    if (!changed) {
      for (const [peer, sub] of next) {
        if (!subscriptionsEqual(this.localSubs.get(peer), sub)) { changed = true; break }
      }
    }
    this.localSubs.clear()
    for (const [peer, sub] of next) this.localSubs.set(peer, sub)
    if (changed || forceSync) this.syncSubscriptionsToPeers(forceSync)
  }

  private syncSubscriptionsToPeers(force = false) {
    const helperEntries = new Map<string, Map<number, { senderTag: number; tracks: TrackId[] }>>()
    const addHelperTracks = (helper: string, senderTag: number, addTracks: TrackId[]) => {
      if (!addTracks.length) return
      let perSender = helperEntries.get(helper)
      if (!perSender) {
        perSender = new Map()
        helperEntries.set(helper, perSender)
      }
      const existing = perSender.get(senderTag)
      if (existing) {
        for (const t of addTracks) if (!existing.tracks.includes(t)) existing.tracks.push(t)
      } else {
        perSender.set(senderTag, { senderTag, tracks: [...addTracks] })
      }
    }

    for (const [peer, sub] of this.localSubs) {
      const entry = this.admitted.get(peer)
      if (!entry) continue
      const tracks = subscriptionToTracks(sub)
      const baseTracks: TrackId[] = []
      const highTracks: TrackId[] = []
      for (const t of tracks) {
        if (t === TRACK_VIDEO_HIGH || t === TRACK_SCREEN) highTracks.push(t)
        else baseTracks.push(t)
      }

      const directTracks: TrackId[] = []
      const viaHelpers: string[] = []
      const assignGroup = (group: TrackId[], trackId: TrackId) => {
        if (!group.length) return
        const route = this.listenerRouteCached(peer, entry.senderTag, trackId)
        if (
          route.mode === 'assisted' &&
          route.primary &&
          route.primary !== this.localPeer &&
          route.primary !== peer &&
          this.admitted.has(route.primary)
        ) {
          addHelperTracks(route.primary, entry.senderTag, group)
          if (!viaHelpers.includes(route.primary)) viaHelpers.push(route.primary)
        } else {
          for (const t of group) directTracks.push(t)
        }
      }
      assignGroup(baseTracks, TRACK_AUDIO)
      if (highTracks.length) assignGroup(highTracks, highTracks[0])

      const directKey = viaHelpers.length > 0 && directTracks.length === 0
        ? 'via:' + viaHelpers.join(',')
        : 'direct:' + directTracks.join(',') + (viaHelpers.length > 0 ? '|via:' + viaHelpers.join(',') : '')
      this.lastDirectSubTracks.set(peer, directTracks)
      if (force || this.lastDirectSubSent.get(peer) !== directKey) {
        this.lastDirectSubSent.set(peer, directKey)
        this.sendControl(peer, { type: 'sub', tracks: directTracks })
      }
    }

    const allHelpers = new Set<string>([...this.lastFwdSubSent.keys(), ...helperEntries.keys()])
    for (const helper of allHelpers) {
      if (!this.admitted.has(helper)) {
        this.lastFwdSubSent.delete(helper)
        this.lastFwdSubEntries.delete(helper)
        this.lastFwdSubTagSet.delete(helper)
        continue
      }
      const perSender = helperEntries.get(helper)
      const entries: ForwarderSubscriptionEntry[] = perSender
        ? [...perSender.values()].sort((a, b) => a.senderTag - b.senderTag)
        : []
      const key = entries.map(e => `${e.senderTag}:${e.tracks.join('.')}`).join(';')
      if (!force && this.lastFwdSubSent.get(helper) === key) continue
      if (entries.length > 0) {
        this.lastFwdSubSent.set(helper, key)
        this.lastFwdSubEntries.set(helper, entries)
        this.lastFwdSubTagSet.set(helper, new Set(entries.map(e => e.senderTag)))
      } else {
        this.lastFwdSubSent.delete(helper)
        this.lastFwdSubEntries.delete(helper)
        this.lastFwdSubTagSet.delete(helper)
      }
      this.sendControl(helper, { type: 'fwd_sub', entries })
    }
  }

  /** Lightweight O(helpers) refresh (<=5 packets in assisted mode) to self-heal UDP packet loss. */
  private refreshActiveSubscriptions() {
    if (this.closed) return
    for (const [helper, entries] of this.lastFwdSubEntries) {
      if (entries.length > 0 && this.admitted.has(helper)) {
        this.sendControl(helper, { type: 'fwd_sub', entries })
      }
    }
    for (const [peer, tracks] of this.lastDirectSubTracks) {
      if (tracks.length > 0 && this.admitted.has(peer)) {
        this.sendControl(peer, { type: 'sub', tracks })
      }
    }
  }

  private dialPreferredDirect(now: number) {
    if (this.closed || !this.tryDirect || this.admitted.size === 0) return
    const directSet = this.getDirectPeers?.()
    const preferred = this.preferredDirectPeers(now)
    const isSelfHelper = this.topology.eligibleHelpers(now).slice(0, 5).includes(this.localPeer)
    for (const peer of preferred) {
      if (directSet?.has(peer)) continue
      const entry = this.admitted.get(peer)
      if (!entry) continue
      if (this.topology.mode(now) === 'mesh') {
        if (this.localPeer < peer || now - entry.joinedAt >= 2000) this.tryDirect(peer)
      } else if (!isSelfHelper || this.localPeer < peer) {
        this.tryDirect(peer)
      }
    }
  }

  private activeHelpersInUse(now: number): Set<string> {
    const active = new Set<string>()
    for (const h of this.topology.senderUploadHelpers(this.localPeer, this.localSenderTag, now, ROUTE_OPTIONS)) {
      if (this.admitted.has(h)) active.add(h)
    }
    for (const h of this.topology.senderUploadHelpersForTrack(this.localPeer, this.localSenderTag, TRACK_VIDEO_HIGH, now, ROUTE_OPTIONS)) {
      if (this.admitted.has(h)) active.add(h)
    }
    const commit = this.commitHelperForLocal(now)
    if (commit && this.admitted.has(commit)) active.add(commit)
    for (const helper of this.lastFwdSubEntries.keys()) {
      if (this.admitted.has(helper)) active.add(helper)
    }
    return active
  }

  private handleOriginCommitPayload(fromPeer: string, commit: OriginCommitMessage, rawPayload: Uint8Array, now: number) {
    const senderTag = commit.senderTag >>> 0
    const senderPeer = this.tagToPeer.get(senderTag)
    if (!senderPeer) return
    const senderEntry = this.admitted.get(senderPeer)
    if (!senderEntry) return

    if (now - senderEntry.commitWindowStart >= 1000) {
      senderEntry.commitWindowStart = now
      senderEntry.commitWindowCount = 0
    }
    if (++senderEntry.commitWindowCount > COMMIT_MAX_PER_SEC) return

    const res = this.originVerifier.verifyCommit(commit)
    if (res.invalidSignature) return
    this.originVerified += res.verified
    if (res.forged > 0) {
      this.originForged += res.forged
      const helpers = (res.forgedPeers ?? []).filter(peer => peer !== senderPeer)
      const badHelper = helpers[0] ?? (senderEntry.lastMediaVia !== senderPeer ? senderEntry.lastMediaVia : undefined)
      for (const helper of helpers) this.topology.markHelperUnhealthy(helper, now)
      if (!helpers.length && badHelper) this.topology.markHelperUnhealthy(badHelper, now)
      this.callbacks.onOriginForgery?.(senderEntry.memberPubkey, badHelper)
      this.refreshTopology(now)
    }

    // Disjoint standby/commit helper relays verified compact IC4C/JSON commit to all other peers.
    if (fromPeer === senderPeer && this.topology.mode(now) === 'assisted' && !this.background && !this.mobile) {
      const eligible = this.topology.eligibleHelpers(now)
      if (eligible.includes(this.localPeer)) {
        for (const dst of this.admitted.keys()) {
          if (dst !== senderPeer) {
            void this.endpoint.sendDatagram({ dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload: rawPayload }).catch(() => {})
          }
        }
      }
    }
  }

  private async handleMediaPacket(fromPeer: string, payload: Uint8Array, now: number) {
    const peeked = peekCallV4Header(payload)
    if (!peeked || (peeked.flags & FLAG_ENCRYPTED) === 0) return
    const senderTag = peeked.senderTag >>> 0

    // 1. Blind depth-2 forwarding (with @iris/calls 0.1.4 audio AQM + IC4B cross-speaker bundling).
    if (
      !this.mobile &&
      !this.background &&
      this.tagToPeer.get(senderTag) === fromPeer &&
      this.forwarder.subscribersFor(senderTag, peeked.trackId).length > 0
    ) {
      const allowFwd = peeked.trackId === TRACK_AUDIO
        ? allowBucket(this.fwdAudioLimiter, fromPeer, AUDIO_FWD_RATE_PER_SEC, AUDIO_FWD_BURST, now)
        : allowBucket(this.fwdVideoLimiter, fromPeer, VIDEO_FWD_RATE_PER_SEC, VIDEO_FWD_BURST, now)
      if (allowFwd) {
        await this.forwarder.ingestDatagram(fromPeer, payload, now)
      }
    }

    // 2. Deliver locally only if the sender is an admitted group member via direct or authorized helper hop.
    if (!this.listenEnabled && peeked.trackId === TRACK_AUDIO) return
    const senderPeer = this.tagToPeer.get(senderTag)
    if (!senderPeer) return
    const member = this.admitted.get(senderPeer)
    if (!member) return
    if (fromPeer !== senderPeer) {
      const subscribed = this.lastFwdSubTagSet.get(fromPeer)
      if (!subscribed?.has(senderTag)) {
        const route = this.listenerRouteCached(senderPeer, member.senderTag, peeked.trackId)
        if (
          fromPeer !== route.primary
          && fromPeer !== route.standby
          && !this.topology.senderUploadHelpersForTrack(senderPeer, member.senderTag, peeked.trackId, now, ROUTE_OPTIONS).includes(fromPeer)
        ) return
      }
    }

    const frame = this.receiver.receive(payload, now)
    if (!frame) return

    const key = this.keyRing.remoteMediaKey(frame.senderTag, frame.keyEpoch, now)
    if (!key) {
      this.bufferPendingDecrypt(frame, fromPeer, now)
      if (now - member.lastKeyReqSentAt >= KEY_REQ_COOLDOWN_MS) {
        member.lastKeyReqSentAt = now
        this.sendControl(senderPeer, { type: 'key_req', epoch: frame.keyEpoch })
      }
      return
    }
    this.deliverVerifiedFrame(member, fromPeer, frame, key)
  }

  private emitDemandIfChanged() {
    const demand = this.currentDemand()
    const key = `${demand.wantAudio}:${demand.wantLow}:${demand.wantHigh}:${demand.wantScreen}`
    if (key === this.lastDemandKey) return
    this.lastDemandKey = key
    this.callbacks.onDemandChanged?.(demand)
  }

  private emitTopologyIfChanged() {
    if (!this.callbacks.onTopologyChanged) return
    const m = this.metrics()
    const key = `${m.mode}:${m.peerCount}:${m.primaryHelper ?? ''}:${m.standbyHelper ?? ''}:${m.eligibleHelpers.slice(0, 4).join(',')}`
    if (key === this.lastTopologyKey) return
    this.lastTopologyKey = key
    this.callbacks.onTopologyChanged(m)
  }

  private encodeControl(body: Record<string, unknown>): Uint8Array {
    // Wire control envelope carries ONLY callId + protocol fields; never long-term Nostr pubkeys.
    return textEncoder.encode(JSON.stringify({ v: 1, room: this.callId, ...body }))
  }

  private sendControl(dst: string, body: Record<string, unknown>) {
    if (this.closed) return
    const payload = this.encodeControl(body)
    void this.endpoint.sendDatagram({ dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload }).catch(() => {})
  }

  private bufferPendingDecrypt(frame: CallV4Frame, fromPeer: string, now: number) {
    const key = `${frame.senderTag >>> 0}:${frame.keyEpoch}`
    let list = this.pendingDecrypt.get(key)
    if (!list) {
      if (this.pendingDecrypt.size >= 32) {
        const oldest = this.pendingDecrypt.keys().next().value
        if (oldest !== undefined) this.pendingDecrypt.delete(oldest)
      }
      list = []
      this.pendingDecrypt.set(key, list)
    }
    list.push({ at: now, fromPeer, frame })
    while (list.length > PENDING_DECRYPT_MAX_PER_SENDER) list.shift()
  }

  private drainPendingDecrypt(member: AdmittedPeer, epoch: number, now: number) {
    const key = `${member.senderTag >>> 0}:${epoch}`
    const buffered = this.pendingDecrypt.get(key)
    if (!buffered) return
    this.pendingDecrypt.delete(key)
    const mediaKey = this.keyRing.remoteMediaKey(member.senderTag, epoch, now)
    if (!mediaKey) return
    for (const item of buffered) {
      if (now - item.at <= PENDING_DECRYPT_TTL_MS) {
        this.deliverVerifiedFrame(member, item.fromPeer, item.frame, mediaKey)
      }
    }
  }

  private deliverVerifiedFrame(member: AdmittedPeer, fromPeer: string, frame: CallV4Frame, key: Uint8Array) {
    const plaintext = openCallV4Frame(key, frame, frame.payload)
    if (!plaintext) return
    if (!this.receiver.acceptVerified(frame)) return
    member.lastMediaVia = fromPeer
    this.originVerifier.observeFrame(frame, frame.payload, fromPeer)
    this.receivedPackets++
    this.callbacks.onMedia(member.memberPubkey, { ...frame, payload: plaintext })
  }

  private async handleDatagram(fromPeer: string, payload: Uint8Array) {
    const admitted = this.admitted.get(fromPeer)
    if (!admitted) return
    const now = this.clock()
    this.topology.recordPeerActivity(fromPeer, now)
    this.pendingHelperPingAt.delete(fromPeer)

    // 1. Cross-speaker opaque IC4B audio bundle from helper.
    if (isCallV4Bundle(payload)) {
      const inner = decodeCallV4Bundle(payload, this.roomTag)
      if (!inner) return
      for (const pkt of inner) {
        await this.handleMediaPacket(fromPeer, pkt, now)
      }
      return
    }

    // 2. Single IC04 media datagram.
    if (isCallV4Packet(payload)) {
      await this.handleMediaPacket(fromPeer, payload, now)
      return
    }

    // 3. Compact binary IC4C BIP-340 Schnorr origin commitment.
    if (isOriginCommitPacket(payload)) {
      const commit = decodeOriginCommitBinary(payload, this.roomTag)
      if (commit) this.handleOriginCommitPayload(fromPeer, commit, payload, now)
      return
    }

    if (payload.length > 8192) return
    let msg: any
    try { msg = JSON.parse(textDecoder.decode(payload)) } catch { return }
    if (msg.v !== 1 || msg.room !== this.callId) return

    switch (msg.type) {
      case 'cap': {
        if (!msg.cap || typeof msg.cap !== 'object') return
        const uplink = typeof msg.cap.uplinkKbps === 'number' && Number.isFinite(msg.cap.uplinkKbps)
          ? Math.max(0, Math.min(100_000, Math.round(msg.cap.uplinkKbps)))
          : admitted.remoteCap.uplinkKbps
        const maxFanout = typeof msg.cap.maxFanout === 'number' && Number.isFinite(msg.cap.maxFanout)
          ? Math.max(0, Math.min(MAX_AUDIO_FANOUT, Math.floor(msg.cap.maxFanout)))
          : admitted.remoteCap.maxFanout
        const wasFirstCap = !admitted.capReceived
        const prevCap = admitted.remoteCap
        const nextCap = {
          direct: typeof msg.cap.direct === 'boolean' ? msg.cap.direct : prevCap.direct,
          mobile: typeof msg.cap.mobile === 'boolean' ? msg.cap.mobile : prevCap.mobile,
          background: typeof msg.cap.background === 'boolean' ? msg.cap.background : prevCap.background,
          uplinkKbps: uplink,
          maxFanout,
          overloaded: typeof msg.cap.overloaded === 'boolean' ? msg.cap.overloaded : (prevCap.overloaded ?? false),
          bundle: typeof msg.cap.bundle === 'boolean' ? msg.cap.bundle : (prevCap.bundle ?? false),
        }
        admitted.capReceived = true
        admitted.remoteCap = nextCap
        if (nextCap.bundle) {
          this.forwarder.setSubscriberBundleSupport(fromPeer, true)
        }
        const changed = wasFirstCap
          || prevCap.direct !== nextCap.direct
          || prevCap.mobile !== nextCap.mobile
          || prevCap.background !== nextCap.background
          || prevCap.uplinkKbps !== nextCap.uplinkKbps
          || prevCap.maxFanout !== nextCap.maxFanout
          || prevCap.overloaded !== nextCap.overloaded
        if (wasFirstCap) {
          this.lastFwdSubSent.delete(fromPeer)
          this.lastDirectSubSent.delete(fromPeer)
          if (!msg.reply) this.sendCapTo(fromPeer, true)
        }
        if (changed) {
          this.refreshTopology(now)
          this.dialPreferredDirect(now)
        }
        break
      }
      case 'helper_ping': {
        this.sendControl(fromPeer, { type: 'helper_pong', seq: typeof msg.seq === 'number' ? msg.seq : 0 })
        break
      }
      case 'helper_pong': {
        // Activity already recorded above via topology.recordPeerActivity(fromPeer, now).
        break
      }
      case 'sender_key': {
        if (typeof msg.epoch !== 'number' || !Number.isInteger(msg.epoch) || msg.epoch < 1 || msg.epoch > 0xffff || typeof msg.wrapped !== 'string') return
        const secret = unwrapSenderKey(this.identity.secretKey, fromPeer, this.roomTag, msg.epoch, msg.wrapped)
        if (!secret) return
        const now = this.clock()
        this.keyRing.installRemoteKey(admitted.senderTag, msg.epoch, secret, now)
        this.sendControl(fromPeer, { type: 'key_ack', epoch: msg.epoch })
        this.drainPendingDecrypt(admitted, msg.epoch, now)
        break
      }
      case 'key_ack': {
        if (typeof msg.epoch === 'number' && Number.isInteger(msg.epoch) && msg.epoch >= 1 && msg.epoch <= 0xffff) {
          admitted.ackedKeyEpoch = Math.max(admitted.ackedKeyEpoch, msg.epoch)
        }
        break
      }
      case 'key_req': {
        const now = this.clock()
        if (now - admitted.lastKeyReqServedAt >= KEY_REQ_COOLDOWN_MS) {
          admitted.lastKeyReqServedAt = now
          this.sendCapTo(fromPeer)
          if (this.hasSentMedia || this.keyDistPending) {
            this.hasSentMedia = true
            this.keyDistPending = false
            this.sendSenderKeyTo(fromPeer)
          }
        }
        break
      }
      case 'origin_commit': {
        if (!msg.commit) return
        this.handleOriginCommitPayload(fromPeer, msg.commit as OriginCommitMessage, payload, now)
        break
      }
      case 'sub': {
        if (!Array.isArray(msg.tracks)) return
        const tracks = msg.tracks.filter((t: unknown): t is TrackId => typeof t === 'number' && isValidTrackId(t))
        const nextSub = tracksToSubscription(tracks)
        if (!subscriptionsEqual(admitted.directSub, nextSub)) {
          admitted.directSub = nextSub
          this.cachedDemand = null
          this.emitDemandIfChanged()
        }
        break
      }
      case 'fwd_sub': {
        if (!Array.isArray(msg.entries)) return
        const maxAudio = this.localMaxFanout()
        if (maxAudio === 0) return
        if (!this.forwarderAudioSubscribers.has(fromPeer) && this.forwarderAudioSubscribers.size >= maxAudio) return

        const allowVideo = this.forwarderVideoSubscribers.has(fromPeer) || this.forwarderVideoSubscribers.size < MAX_VIDEO_FANOUT
        const entries: ForwarderSubscriptionEntry[] = []
        let wantsAudioOrAny = false
        let wantsVideo = false
        for (const item of msg.entries.slice(0, MAX_GROUP_PEERS)) {
          if (typeof item?.senderTag !== 'number' || !Array.isArray(item.tracks)) continue
          const tag = item.senderTag >>> 0
          if (!this.tagToPeer.has(tag)) continue
          const tracks: TrackId[] = item.tracks.filter((t: unknown): t is TrackId => {
            if (typeof t !== 'number' || !isValidTrackId(t)) return false
            if (t !== TRACK_AUDIO && !allowVideo) return false
            return true
          })
          if (tracks.length > 0) wantsAudioOrAny = true
          if (tracks.some((t: TrackId) => t !== TRACK_AUDIO)) wantsVideo = true
          entries.push({ senderTag: tag, tracks })
        }
        if (wantsAudioOrAny) this.forwarderAudioSubscribers.add(fromPeer)
        else this.forwarderAudioSubscribers.delete(fromPeer)
        if (wantsVideo) this.forwarderVideoSubscribers.add(fromPeer)
        else this.forwarderVideoSubscribers.delete(fromPeer)
        this.forwarder.setSubscriptions(fromPeer, entries)
        break
      }
      case 'fwd_demand': {
        if (typeof msg.senderTag !== 'number' || (msg.senderTag >>> 0) !== this.localSenderTag || !Array.isArray(msg.tracks)) return
        const tracks = msg.tracks.filter((t: unknown): t is TrackId => typeof t === 'number' && isValidTrackId(t))
        if (tracks.length) this.helperDemand.set(fromPeer, tracks)
        else this.helperDemand.delete(fromPeer)
        this.cachedDemand = null
        this.emitDemandIfChanged()
        break
      }
      case 'keyframe_v4': {
        if (!isValidTrackId(msg.trackId)) return
        if (typeof msg.senderTag === 'number' && (msg.senderTag >>> 0) === this.localSenderTag) {
          const now = this.clock()
          const last = this.lastLocalKeyframeAt.get(msg.trackId) ?? -Infinity
          if (now - last >= KEYFRAME_COOLDOWN_MS) {
            this.lastLocalKeyframeAt.set(msg.trackId, now)
            this.callbacks.onKeyframeRequested?.(msg.trackId)
          }
        } else if (typeof msg.senderTag === 'number' && this.tagToPeer.has(msg.senderTag >>> 0)) {
          const targetTag = msg.senderTag >>> 0
          if (this.forwarder.subscribersFor(targetTag, msg.trackId).includes(fromPeer)) {
            this.forwarder.handleKeyframeRequest(targetTag, msg.trackId)
          }
        }
        break
      }
      case 'nack_v4': {
        if (!isValidTrackId(msg.trackId) || typeof msg.seq !== 'number' || !Array.isArray(msg.missing)) return
        const senderTag = typeof msg.senderTag === 'number' ? msg.senderTag >>> 0 : this.localSenderTag
        const missing = [...new Set<number>(msg.missing.filter((i: unknown): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0).slice(0, 64))]
        if (senderTag === this.localSenderTag) {
          const now = this.clock()
          if (now - admitted.nackWindowStart >= 1000) {
            admitted.nackWindowStart = now
            admitted.nackWindowCount = 0
          }
          const cached = this.sentCache.get(`${msg.trackId}:${msg.seq >>> 0}`)
          if (cached) {
            for (const i of missing) {
              if (admitted.nackWindowCount >= NACK_MAX_PER_SEC) break
              const pkt = cached.packets[i]
              if (pkt) {
                admitted.nackWindowCount++
                void this.endpoint.sendDatagram({ dst: fromPeer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload: pkt }).catch(() => {})
              }
            }
          }
        } else {
          await this.forwarder.handleNack(fromPeer, { senderTag, trackId: msg.trackId, seq: msg.seq >>> 0, missing })
        }
        break
      }
      case 'leave': {
        this.removeMember(fromPeer)
        break
      }
    }
  }

  /** Periodic self-heal + fast ~3.5-4s silent-helper liveness tick (runs every 1.5s when timer enabled). */
  tick(now = this.clock()) {
    if (this.closed || this.admitted.size === 0) return
    this.tickCount++

    // Flush any queued cross-speaker IC4B audio bundles on helper tick.
    void this.forwarder.flushAudioBundles(undefined, now).catch(() => {})

    // Probe active helpers with lightweight helper_ping and expire any helper that stays
    // silent past HELPER_STALE_TIMEOUT_MS after being probed (~3.5-4.5s failover, zero false drops on quiet rooms).
    const activeHelpers = this.activeHelpersInUse(now)
    let failedAny = false
    for (const helper of activeHelpers) {
      const pendingSince = this.pendingHelperPingAt.get(helper)
      if (pendingSince !== undefined && now - pendingSince >= HELPER_STALE_TIMEOUT_MS) {
        this.topology.markHelperUnhealthy(helper, now)
        this.pendingHelperPingAt.delete(helper)
        this.lastHelperPingAt.delete(helper)
        failedAny = true
      }
    }
    if (failedAny) {
      this.refreshTopology(now)
    }
    for (const helper of this.activeHelpersInUse(now)) {
      const lastPing = this.lastHelperPingAt.get(helper) ?? -Infinity
      if (now - lastPing >= HELPER_PING_INTERVAL_MS) {
        this.lastHelperPingAt.set(helper, now)
        if (!this.pendingHelperPingAt.has(helper)) {
          this.pendingHelperPingAt.set(helper, now)
        }
        this.sendControl(helper, { type: 'helper_ping', seq: ++this.pingSeq })
      }
    }

    if (this.originSigner.pendingCount > 0 && now - this.lastCommitFlushAt >= COMMIT_FLUSH_MS) {
      this.flushOriginCommit(now)
    }

    for (const [key, list] of this.pendingDecrypt) {
      while (list.length && now - list[0].at > PENDING_DECRYPT_TTL_MS) list.shift()
      if (list.length === 0) this.pendingDecrypt.delete(key)
    }

    // Refresh active helper subscriptions (O(helpers)) and upstream demand every 3s,
    // and send capability keepalive every 9s (~16x lower idle chatter at 64 members).
    if (this.tickCount % 2 === 0) {
      this.refreshTopology(now)
      if (this.tickCount % 6 === 0) {
        this.broadcastCap()
      }
      this.refreshActiveSubscriptions()
      if (!this.mobile && !this.background) {
        for (const [tag, senderPeer] of this.tagToPeer) {
          if (!this.admitted.has(senderPeer)) continue
          const tracks = this.forwarder.upstreamTracks(tag)
          if (tracks.length > 0) {
            this.sendControl(senderPeer, { type: 'fwd_demand', senderTag: tag, tracks })
          }
        }
      }
      if (this.hasSentMedia && !this.keyDistPending) {
        const epoch = this.keyRing.currentEpoch
        for (const entry of this.admitted.values()) {
          if (entry.ackedKeyEpoch !== epoch) this.sendSenderKeyTo(entry.ephemeralPeer)
        }
      }
    }
    this.dialPreferredDirect(now)
  }

  close() {
    if (this.closed) return
    this.flushOriginCommit()
    if (this.admitted.size > 0) {
      const leavePayload = this.encodeControl({ type: 'leave' })
      for (const peer of this.admitted.keys()) {
        void this.endpoint.sendDatagram({ dst: peer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload: leavePayload }).catch(() => {})
      }
    }
    this.closed = true
    clearInterval(this.timer)
    this.timer = undefined
    this.unregister()
    this.forwarder.clear()
    this.keyRing.clear()
    this.audioSelector.clear()
    this.admitted.clear()
    this.tagToPeer.clear()
    this.localSubs.clear()
    this.helperDemand.clear()
    this.lastDirectSubSent.clear()
    this.lastDirectSubTracks.clear()
    this.lastFwdSubSent.clear()
    this.lastFwdSubEntries.clear()
    this.lastFwdSubTagSet.clear()
    this.pendingDecrypt.clear()
    this.sentCache.clear()
    this.forwarderAudioSubscribers.clear()
    this.forwarderVideoSubscribers.clear()
    this.fwdAudioLimiter.clear()
    this.fwdVideoLimiter.clear()
    this.prevDirectPeers.clear()
    this.lastHelperPingAt.clear()
    this.pendingHelperPingAt.clear()
    this.lastLocalKeyframeAt.clear()
    this.invalidateCaches()
  }
}
