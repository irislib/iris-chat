import { generateIdentity, peerIdFromPubkey, toHex, type FipsIdentity } from '@fips/core'
import {
  OriginCommitSigner,
  OriginCommitVerifier,
  SenderKeyRing,
  openCallV4Frame,
  sealCallV4Frame,
  unwrapSenderKey,
  wrapSenderKey,
  type OriginCommitMessage,
} from '@iris/calls/crypto'
import { CallForwarder, type ForwarderSubscriptionEntry } from '@iris/calls/forwarder'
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
  encodeCallV4,
  isCallV4Packet,
  isValidTrackId,
  peekCallV4Header,
  senderTagFromPeer,
  type CallV4Frame,
  type TrackId,
} from '@iris/calls/protocolV4'
import {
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
import { CallTopology, type PeerCapability } from '@iris/calls/topology'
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
  maxVideoDecoders?: number
  uplinkKbps?: number
  getDirectPeers?: () => ReadonlySet<string>
}

const MAX_GROUP_PEERS = 64
const KEY_REQ_COOLDOWN_MS = 500
const KEYFRAME_COOLDOWN_MS = 500
const NACK_MAX_PER_SEC = 128

interface AdmittedPeer {
  memberPubkey: string
  ephemeralPeer: string
  senderTag: number
  videoEnabled: boolean
  screenSharing: boolean
  muted: boolean
  ackedKeyEpoch: number
  lastKeyReqServedAt: number
  lastKeyReqSentAt: number
  nackWindowStart: number
  nackWindowCount: number
  directSub: PeerSubscription
  remoteCap: { mobile: boolean; background: boolean; uplinkKbps: number; maxFanout: number }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export function canonicalCompressedPeer(hex: string): string {
  const clean = hex.trim().toLowerCase()
  if (/^(02|03)[0-9a-f]{64}$/.test(clean)) return `02${clean.slice(2)}`
  if (/^[0-9a-f]{64}$/.test(clean)) return `02${clean}`
  return ''
}

/**
 * Privacy-preserving scalable group call session over IC04 (port 39512).
 *
 * Metadata privacy boundary:
 * - Uses a fresh ephemeral per-call FIPS identity; long-term Nostr pubkeys and device IDs
 *   never appear in IC04 datagrams, control envelopes, or forwarder subscriptions.
 * - Pairwise ECDH sender-key wrapping and epoch rotation revoke removed members immediately.
 * - Periodic BIP-340 Schnorr origin commitments detect forgery even by a key-holding peer forwarder.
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
  private readonly layerGuard = new ReceiverLayerGuard()
  private readonly getDirectPeers?: () => ReadonlySet<string>

  private readonly admitted = new Map<string, AdmittedPeer>() // ephemeralPeer -> AdmittedPeer
  private readonly tagToPeer = new Map<number, string>()
  private readonly localSubs = new Map<string, PeerSubscription>()
  private readonly helperDemand = new Map<string, TrackId[]>() // helperPeer -> demanded tracks from us
  private readonly sentCache = new Map<string, { at: number; packets: Uint8Array[] }>()
  private readonly seqs: Record<TrackId, number> = { 1: 0, 2: 0, 3: 0, 4: 0 }
  private readonly lastLocalKeyframeAt = new Map<TrackId, number>()
  private readonly forwarderSubscribers = new Set<string>()

  private focusedPeer: string | null = null
  private mobile: boolean
  private background: boolean
  private maxVideoDecoders: number
  private uplinkKbps: number
  private lastDemandKey = ''
  private lastCommitFlushAt = 0
  private unregister: () => void
  private closed = false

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
    this.maxVideoDecoders = options.maxVideoDecoders ?? (this.mobile ? 4 : 9)
    this.uplinkKbps = options.uplinkKbps ?? 15_000
    this.getDirectPeers = options.getDirectPeers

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

  private updateLocalCapability() {
    this.topology.updateCapability({
      peer: this.localPeer,
      direct: true,
      rttMs: 1,
      uplinkKbps: this.uplinkKbps,
      mobile: this.mobile,
      background: this.background,
      maxFanout: this.mobile || this.background ? 0 : 12,
    })
  }

  /** Admit an authenticated group member's ephemeral per-call FIPS peer (binding arrived via private group ratchet). */
  admitMember(member: GroupCallMember): boolean {
    const peer = canonicalCompressedPeer(member.ephemeralPeer)
    if (!peer || peer === this.localPeer) return false
    const senderTag = senderTagFromPeer(peer)
    const existing = this.admitted.get(peer)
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
      this.admitted.set(peer, {
        memberPubkey: member.memberPubkey,
        ephemeralPeer: peer,
        senderTag,
        videoEnabled: member.videoEnabled,
        screenSharing: member.screenSharing,
        muted: member.muted,
        ackedKeyEpoch: 0,
        lastKeyReqServedAt: -Infinity,
        lastKeyReqSentAt: -Infinity,
        nackWindowStart: 0,
        nackWindowCount: 0,
        directSub: { audio: false, video: 'none', screen: false },
        remoteCap: { mobile: false, background: false, uplinkKbps: 10_000, maxFanout: 8 },
      })
    }
    this.refreshTopology()
    this.sendCapTo(peer)
    this.sendSenderKeyTo(peer)
    this.sendControl(peer, { type: 'key_req' })
    this.recomputeSubscriptions()
    return true
  }

  private sendCapTo(peer: string) {
    this.sendControl(peer, {
      type: 'cap',
      cap: {
        mobile: this.mobile,
        background: this.background,
        uplinkKbps: this.uplinkKbps,
        maxFanout: this.mobile || this.background ? 0 : 12,
      },
    })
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
    this.layerGuard.removePeer(peer)
    this.keyRing.removeSender(entry.senderTag)
    this.originVerifier.unregisterSender(entry.senderTag)
    this.receiver.removeSender(entry.senderTag)
    this.forwarderSubscribers.delete(peer)
    this.forwarder.removeSubscriber(peer)
    this.topology.removePeer(peer)

    // Revoke access for the departed member by rotating our sender secret and re-wrapping only for remaining peers.
    this.keyRing.rotateLocalEpoch()
    for (const remaining of this.admitted.values()) {
      remaining.ackedKeyEpoch = 0
      this.sendSenderKeyTo(remaining.ephemeralPeer)
    }
    this.refreshTopology()
    this.recomputeSubscriptions()
    this.callbacks.onKeyframeRequested?.(TRACK_VIDEO_LOW)
    this.callbacks.onKeyframeRequested?.(TRACK_VIDEO_HIGH)
    this.callbacks.onKeyframeRequested?.(TRACK_SCREEN)
  }

  setFocusedPeer(ephemeralPeer: string | null) {
    this.focusedPeer = ephemeralPeer ? canonicalCompressedPeer(ephemeralPeer) || null : null
    this.recomputeSubscriptions()
  }

  refreshTopology() {
    const directPeers = this.getDirectPeers?.()
    for (const peer of this.admitted.values()) {
      const cap: PeerCapability = {
        peer: peer.ephemeralPeer,
        direct: directPeers ? directPeers.has(peer.ephemeralPeer) : true,
        rttMs: 40,
        uplinkKbps: peer.remoteCap.uplinkKbps,
        mobile: peer.remoteCap.mobile,
        background: peer.remoteCap.background,
        maxFanout: peer.remoteCap.maxFanout,
      }
      this.topology.updateCapability(cap)
    }
    this.updateLocalCapability()
    this.syncSubscriptionsToPeers()
    this.emitDemandIfChanged()
  }

  currentDemand(): PublisherDemand {
    const combined = new Map<string, PeerSubscription>()
    for (const peer of this.admitted.values()) {
      if (peer.directSub.audio || peer.directSub.video !== 'none' || peer.directSub.screen) {
        combined.set(peer.ephemeralPeer, peer.directSub)
      }
    }
    for (const [helper, tracks] of this.helperDemand) {
      if (!tracks.length) continue
      const existing = combined.get(helper)
      const mergedTracks = new Set<TrackId>([...(existing ? subscriptionToTracks(existing) : []), ...tracks])
      combined.set(helper, tracksToSubscription([...mergedTracks]))
    }
    return aggregatePublisherDemand(combined)
  }

  /** Encrypt once with current SFrame epoch key, fragment into IC04 datagrams, and upload only to demanded targets/helpers. */
  async sendMediaFrame(
    trackId: TrackId,
    plaintext: Uint8Array,
    timestampUs: number,
    options: { keyframe?: boolean; discardable?: boolean } = {},
  ): Promise<number> {
    if (this.closed || !plaintext.length) return 0
    const mediaKey = this.keyRing.localMediaKey()
    if (!mediaKey) return 0

    const demand = this.currentDemand()
    const targets = trackId === TRACK_AUDIO ? demand.audioTargets
      : trackId === TRACK_VIDEO_LOW ? demand.lowTargets
      : trackId === TRACK_VIDEO_HIGH ? demand.highTargets
      : demand.screenTargets
    if (!targets.length) return 0

    if (this.seqs[trackId] >= 0xffffffff) {
      this.keyRing.rotateLocalEpoch()
      this.seqs[trackId] = 0
      for (const peer of this.admitted.keys()) this.sendSenderKeyTo(peer)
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
    this.originSigner.record(header, ciphertext)
    const packets = encodeCallV4({ ...header, payload: ciphertext })
    if (!packets.length) return 0

    const now = performance.now()
    if (trackId !== TRACK_AUDIO) {
      this.sentCache.set(`${trackId}:${seq}`, { at: now, packets })
      for (const [k, v] of this.sentCache) if (now - v.at > 250) this.sentCache.delete(k)
      while (this.sentCache.size > 32) this.sentCache.delete(this.sentCache.keys().next().value!)
    }

    // Deliver each encrypted datagram to every demanded direct peer or assigned blind forwarder.
    const route = this.topology.routeForSender(this.localPeer, this.localSenderTag)
    const uploadTargets = route.mode === 'assisted' && route.primary && targets.includes(route.primary)
      ? [route.primary]
      : targets

    let sent = 0
    for (const dst of uploadTargets) {
      for (const payload of packets) {
        await this.endpoint.sendDatagram({ dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload })
        sent++
      }
    }

    if ((trackId !== TRACK_AUDIO && options.keyframe) || now - this.lastCommitFlushAt >= 300 || this.originSigner.pendingCount >= 24) {
      this.flushOriginCommit(now)
    }
    return sent
  }

  flushOriginCommit(now = performance.now()) {
    const commit = this.originSigner.flush()
    if (!commit) return
    this.lastCommitFlushAt = now
    for (const peer of this.admitted.keys()) {
      this.sendControl(peer, { type: 'origin_commit', commit })
    }
  }

  private sendSenderKeyTo(peer: string) {
    const current = this.keyRing.localSenderSecret()
    if (!current || this.closed) return
    const wrapped = wrapSenderKey(this.identity.secretKey, peer, this.roomTag, current.epoch, current.secret)
    this.sendControl(peer, { type: 'sender_key', epoch: current.epoch, wrapped })
  }

  private recomputeSubscriptions() {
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
    })
    let changed = next.size !== this.localSubs.size
    if (!changed) {
      for (const [peer, sub] of next) {
        if (!subscriptionsEqual(this.localSubs.get(peer), sub)) { changed = true; break }
      }
    }
    this.localSubs.clear()
    for (const [peer, sub] of next) this.localSubs.set(peer, sub)
    if (changed) this.syncSubscriptionsToPeers()
  }

  private syncSubscriptionsToPeers() {
    const helperEntries = new Map<string, ForwarderSubscriptionEntry[]>()
    for (const [peer, sub] of this.localSubs) {
      const entry = this.admitted.get(peer)
      if (!entry) continue
      const tracks = subscriptionToTracks(sub)
      const route = this.topology.routeForSender(peer, entry.senderTag)
      if (route.mode === 'assisted' && route.primary && route.primary !== this.localPeer) {
        this.sendControl(peer, { type: 'sub', tracks: [] })
        const list = helperEntries.get(route.primary) ?? []
        list.push({ senderTag: entry.senderTag, senderPeer: peer, tracks })
        helperEntries.set(route.primary, list)
      } else {
        this.sendControl(peer, { type: 'sub', tracks })
      }
    }
    for (const [helper, entries] of helperEntries) {
      this.sendControl(helper, { type: 'fwd_sub', entries })
    }
  }

  private emitDemandIfChanged() {
    const demand = this.currentDemand()
    const key = `${demand.wantAudio}:${demand.wantLow}:${demand.wantHigh}:${demand.wantScreen}`
    if (key === this.lastDemandKey) return
    this.lastDemandKey = key
    this.callbacks.onDemandChanged?.(demand)
  }

  private sendControl(dst: string, body: Record<string, unknown>) {
    if (this.closed) return
    // Wire control envelope carries ONLY callId + protocol fields; never long-term Nostr pubkeys.
    const payload = textEncoder.encode(JSON.stringify({ v: 1, room: this.callId, ...body }))
    void this.endpoint.sendDatagram({ dst, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload }).catch(() => {})
  }

  private async handleDatagram(fromPeer: string, payload: Uint8Array) {
    const admitted = this.admitted.get(fromPeer)
    if (!admitted) return

    if (isCallV4Packet(payload)) {
      const peeked = peekCallV4Header(payload)
      if (!peeked || (peeked.flags & FLAG_ENCRYPTED) === 0) return
      // Forward blindly for downstream subscribers if this peer is acting as a participant helper.
      await this.forwarder.ingestDatagram(fromPeer, payload)

      // Deliver locally only if the sender is an admitted group member.
      const senderPeer = this.tagToPeer.get(peeked.senderTag >>> 0)
      if (!senderPeer) return
      const member = this.admitted.get(senderPeer)
      if (!member) return
      const route = this.topology.routeForSender(senderPeer, member.senderTag)
      if (fromPeer !== senderPeer && fromPeer !== route.primary && fromPeer !== route.standby) return

      const frame = this.receiver.receive(payload)
      if (!frame) return

      const key = this.keyRing.remoteMediaKey(frame.senderTag, frame.keyEpoch)
      if (!key) {
        const now = performance.now()
        if (now - member.lastKeyReqSentAt >= KEY_REQ_COOLDOWN_MS) {
          member.lastKeyReqSentAt = now
          this.sendControl(senderPeer, { type: 'key_req', epoch: frame.keyEpoch })
        }
        return
      }
      const plaintext = openCallV4Frame(key, frame, frame.payload)
      if (!plaintext) return
      if (!this.receiver.acceptVerified(frame)) return
      this.originVerifier.observeFrame(frame, frame.payload, fromPeer)
      this.callbacks.onMedia(member.memberPubkey, { ...frame, payload: plaintext })
      return
    }

    if (payload.length > 4096) return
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
          ? Math.max(0, Math.min(16, Math.floor(msg.cap.maxFanout)))
          : admitted.remoteCap.maxFanout
        admitted.remoteCap = {
          mobile: typeof msg.cap.mobile === 'boolean' ? msg.cap.mobile : admitted.remoteCap.mobile,
          background: typeof msg.cap.background === 'boolean' ? msg.cap.background : admitted.remoteCap.background,
          uplinkKbps: uplink,
          maxFanout,
        }
        this.refreshTopology()
        break
      }
      case 'sender_key': {
        if (typeof msg.epoch !== 'number' || !Number.isInteger(msg.epoch) || msg.epoch < 1 || msg.epoch > 0xffff || typeof msg.wrapped !== 'string') return
        const secret = unwrapSenderKey(this.identity.secretKey, fromPeer, this.roomTag, msg.epoch, msg.wrapped)
        if (!secret) return
        this.keyRing.installRemoteKey(admitted.senderTag, msg.epoch, secret)
        this.sendControl(fromPeer, { type: 'key_ack', epoch: msg.epoch })
        break
      }
      case 'key_ack': {
        if (typeof msg.epoch === 'number' && Number.isInteger(msg.epoch) && msg.epoch >= 1 && msg.epoch <= 0xffff) {
          admitted.ackedKeyEpoch = Math.max(admitted.ackedKeyEpoch, msg.epoch)
        }
        break
      }
      case 'key_req': {
        const now = performance.now()
        if (now - admitted.lastKeyReqServedAt >= KEY_REQ_COOLDOWN_MS) {
          admitted.lastKeyReqServedAt = now
          this.sendCapTo(fromPeer)
          this.sendSenderKeyTo(fromPeer)
        }
        break
      }
      case 'origin_commit': {
        if (!msg.commit) return
        const commit = msg.commit as OriginCommitMessage
        if ((commit.senderTag >>> 0) !== admitted.senderTag) return
        const res = this.originVerifier.verifyCommit(commit)
        if (res.forged > 0) {
          // Blame the actual ingress helper(s) that delivered forged frames, not blindly route.primary.
          const helpers = (res.forgedPeers ?? []).filter(peer => peer !== fromPeer)
          for (const helper of helpers) this.topology.markHelperUnhealthy(helper)
          this.callbacks.onOriginForgery?.(admitted.memberPubkey, helpers[0])
          this.refreshTopology()
        }
        break
      }
      case 'sub': {
        if (!Array.isArray(msg.tracks)) return
        const tracks = msg.tracks.filter((t: unknown): t is TrackId => typeof t === 'number' && isValidTrackId(t))
        admitted.directSub = tracksToSubscription(tracks)
        this.emitDemandIfChanged()
        break
      }
      case 'fwd_sub': {
        if (!Array.isArray(msg.entries)) return
        const maxFanout = this.mobile || this.background ? 0 : 12
        if (maxFanout === 0) return
        if (!this.forwarderSubscribers.has(fromPeer) && this.forwarderSubscribers.size >= maxFanout) return
        const entries: ForwarderSubscriptionEntry[] = []
        for (const item of msg.entries.slice(0, MAX_GROUP_PEERS)) {
          if (typeof item?.senderTag !== 'number' || !Array.isArray(item.tracks)) continue
          const tag = item.senderTag >>> 0
          if (!this.tagToPeer.has(tag)) continue
          const tracks = item.tracks.filter((t: unknown): t is TrackId => typeof t === 'number' && isValidTrackId(t))
          entries.push({ senderTag: tag, tracks })
        }
        if (entries.some(e => e.tracks.length > 0)) this.forwarderSubscribers.add(fromPeer)
        else this.forwarderSubscribers.delete(fromPeer)
        this.forwarder.setSubscriptions(fromPeer, entries)
        break
      }
      case 'fwd_demand': {
        if (typeof msg.senderTag !== 'number' || (msg.senderTag >>> 0) !== this.localSenderTag || !Array.isArray(msg.tracks)) return
        const tracks = msg.tracks.filter((t: unknown): t is TrackId => typeof t === 'number' && isValidTrackId(t))
        if (tracks.length) this.helperDemand.set(fromPeer, tracks)
        else this.helperDemand.delete(fromPeer)
        this.emitDemandIfChanged()
        break
      }
      case 'keyframe_v4': {
        if (!isValidTrackId(msg.trackId)) return
        if (typeof msg.senderTag === 'number' && (msg.senderTag >>> 0) === this.localSenderTag) {
          const now = performance.now()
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
          const now = performance.now()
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
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.unregister()
    this.forwarder.clear()
    this.keyRing.clear()
    this.admitted.clear()
    this.tagToPeer.clear()
    this.localSubs.clear()
    this.helperDemand.clear()
    this.sentCache.clear()
    this.forwarderSubscribers.clear()
    this.lastLocalKeyframeAt.clear()
  }
}
