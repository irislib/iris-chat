import { get, writable } from 'svelte/store'
import { FipsNode, generateIdentity, toHex, type FipsIdentity, type PeerEvent } from '@fips/core'
import { WebRtcTransport } from '@fips/transport-webrtc'
import { WebSocketTransport } from '@fips/transport-websocket'
import type { CallTopologyMode } from '@iris/calls/topology'
import { callConnectionSettings } from './callConnectionSettings'
import { callDevicePreferences, setCallDevicePreferences, type CallDeviceKind, type CallDeviceState } from './callDevices'
import { callSettings } from './callSettings'
import { getPubkey } from './identity'
import { GroupCallMedia } from './groupCallMedia'
import { GroupCallSession, canonicalCompressedPeer, type GroupCallMetrics } from './groupCallSession'
import {
  GROUP_CALL_HEARTBEAT_MS,
  GROUP_CALL_PARTICIPANT_STALE_MS,
  GROUP_CALL_SIGNAL_KIND,
  buildGroupCallSignalTags,
  encodeGroupCallSignal,
  generateGroupCallId,
  parseGroupCallSignal,
  type GroupCallSignalPayload,
} from './groupCallSignal'

export interface GroupCallParticipant {
  pubkey: string
  ephemeralPeer: string
  video: boolean
  screen: boolean
  muted: boolean
  lastSeenAt: number
}

export interface GroupCallState {
  groupId: string
  groupName: string
  callId: string
  localPeer: string
  status: 'connecting' | 'active'
  startedAt: number
  muted: boolean
  camera: boolean
  screenSharing: boolean
  focusedPeer: string | null
  mode: CallTopologyMode
  participants: GroupCallParticipant[]
  speakingPubkeys: string[]
}

export interface ActiveGroupCallNotice {
  groupId: string
  callId: string
  participants: GroupCallParticipant[]
  updatedAt: number
}

export const groupCallState = writable<GroupCallState | null>(null)
export const activeGroupCalls = writable<Map<string, ActiveGroupCallNotice>>(new Map())
export const localGroupCallStream = writable<MediaStream | null>(null)
export const remoteGroupVideos = writable<Map<string, HTMLCanvasElement>>(new Map())
export const groupCallError = writable<string>('')
export const groupCallDevices = writable<CallDeviceState | null>(null)
export const groupCallDeviceError = writable<string>('')

type SignalSender = (
  groupId: string,
  partialEvent: { content: string; kind: number; tags: string[][] },
) => Promise<unknown>

type GroupLookup = (groupId: string) => { id: string; name: string; members: string[]; accepted?: boolean } | undefined

let sendGroupSignalFn: SignalSender | null = null
let lookupGroupFn: GroupLookup | null = null
let hasActiveOneToOneCallFn: () => boolean = () => false

export function registerOneToOneCallGuard(checker: () => boolean) {
  hasActiveOneToOneCallFn = checker
}

interface ActiveRuntime {
  generation: number
  groupId: string
  callId: string
  identity: FipsIdentity
  node: FipsNode
  webrtc: WebRtcTransport
  session: GroupCallSession
  media: GroupCallMedia
  admittedPeers: Set<string>
  directPeers: Set<string>
  dialCooldown: Map<string, number>
  stopPeerListener: () => void
  heartbeatTimer?: ReturnType<typeof setInterval>
  visibilityHandler?: () => void
}

let runtime: ActiveRuntime | null = null
let runtimeGen = 0
let pruneActiveTimer: ReturnType<typeof setInterval> | undefined

function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && (window.innerWidth < 768 || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent))
}

export function registerGroupCallTransport(sender: SignalSender, lookupGroup: GroupLookup) {
  sendGroupSignalFn = sender
  lookupGroupFn = lookupGroup
}

export function hasActiveGroupCall(): boolean {
  return get(groupCallState) !== null
}

function ensurePruneTimer() {
  if (pruneActiveTimer) return
  pruneActiveTimer = setInterval(() => {
    const now = Date.now()
    let changed = false
    const current = get(activeGroupCalls)
    const next = new Map<string, ActiveGroupCallNotice>()
    for (const [groupId, notice] of current) {
      const alive = notice.participants.filter(p => now - p.lastSeenAt <= GROUP_CALL_PARTICIPANT_STALE_MS)
      if (alive.length !== notice.participants.length) changed = true
      if (alive.length > 0) {
        next.set(groupId, { ...notice, participants: alive })
      } else {
        changed = true
      }
    }
    if (changed) activeGroupCalls.set(next)

    if (runtime) {
      const activeNotice = next.get(runtime.groupId)
      const alivePeers = new Set(activeNotice?.callId === runtime.callId ? activeNotice.participants.map(p => p.ephemeralPeer) : [])
      for (const peer of [...runtime.admittedPeers]) {
        if (!alivePeers.has(peer)) {
          const state = get(groupCallState)
          const p = state?.participants.find(x => x.ephemeralPeer === peer)
          if (p && now - p.lastSeenAt > GROUP_CALL_PARTICIPANT_STALE_MS) {
            runtime.admittedPeers.delete(peer)
            runtime.session.removeMember(peer)
            runtime.media.removeParticipant(p.pubkey)
          }
        }
      }
      syncStateParticipants()
    }
    if (next.size === 0 && !runtime) {
      clearInterval(pruneActiveTimer)
      pruneActiveTimer = undefined
    }
  }, 5000)
}

function syncStateParticipants() {
  const active = runtime
  if (!active) return
  const notice = get(activeGroupCalls).get(active.groupId)
  const myPubkey = getPubkey()
  const participants = (notice && notice.callId === active.callId ? notice.participants : [])
    .filter(p => p.ephemeralPeer !== active.session.localPeer && (!myPubkey || p.pubkey !== myPubkey))
  groupCallState.update(s => s ? {
    ...s,
    participants,
    status: participants.length > 0 ? 'active' : s.status,
  } : null)
}

async function publishCallSignal(groupId: string, signal: Omit<GroupCallSignalPayload, 'v'>): Promise<void> {
  if (!sendGroupSignalFn) return
  const content = encodeGroupCallSignal(signal)
  await sendGroupSignalFn(groupId, {
    kind: GROUP_CALL_SIGNAL_KIND,
    content,
    tags: buildGroupCallSignalTags(),
  }).catch(() => {})
}

/**
 * Handles an incoming decrypted group-call signal from the private group sender-key ratchet.
 * Strictly validates membership & expiration; never persists to chat history.
 */
export function handleIncomingGroupCallSignal(
  groupId: string,
  senderPubkey: string,
  content: string,
  expiresAtSeconds?: number,
): void {
  const nowSec = Math.floor(Date.now() / 1000)
  if (expiresAtSeconds !== undefined && expiresAtSeconds <= nowSec) return
  const signal = parseGroupCallSignal(content)
  if (!signal) return

  const group = lookupGroupFn?.(groupId)
  if (group && (!group.members.includes(senderPubkey) || group.accepted === false)) return

  const myPubkey = getPubkey()
  const now = Date.now()
  const next = new Map(get(activeGroupCalls))
  const existing = next.get(groupId)

  if (signal.t === 'leave') {
    if (existing && existing.callId === signal.callId) {
      const remaining = existing.participants.filter(
        p => p.ephemeralPeer !== signal.peer && p.pubkey !== senderPubkey,
      )
      if (remaining.length > 0) {
        next.set(groupId, { ...existing, participants: remaining, updatedAt: now })
      } else {
        next.delete(groupId)
      }
      activeGroupCalls.set(next)
    }
    if (runtime && runtime.groupId === groupId && runtime.callId === signal.callId) {
      runtime.admittedPeers.delete(signal.peer)
      runtime.session.removeMember(signal.peer)
      runtime.media.removeParticipant(senderPubkey)
      syncStateParticipants()
    }
    return
  }

  // 'join' or 'state'
  if (myPubkey && senderPubkey === myPubkey && runtime?.session.localPeer === signal.peer) {
    return
  }

  let participants: GroupCallParticipant[]
  if (existing && existing.callId === signal.callId) {
    participants = existing.participants.filter(p => p.pubkey !== senderPubkey && p.ephemeralPeer !== signal.peer)
  } else {
    participants = []
  }
  participants.push({
    pubkey: senderPubkey,
    ephemeralPeer: signal.peer,
    video: signal.video,
    screen: signal.screen,
    muted: signal.muted,
    lastSeenAt: now,
  })
  next.set(groupId, { groupId, callId: signal.callId, participants, updatedAt: now })
  activeGroupCalls.set(next)
  ensurePruneTimer()

  if (runtime && runtime.groupId === groupId && runtime.callId === signal.callId && signal.peer !== runtime.session.localPeer) {
    runtime.admittedPeers.add(signal.peer)
    runtime.session.admitMember({
      memberPubkey: senderPubkey,
      ephemeralPeer: signal.peer,
      videoEnabled: signal.video,
      screenSharing: signal.screen,
      muted: signal.muted,
    })
    syncStateParticipants()
    // Reply promptly with our own state on 'join' so late joiners converge in 1 RTT.
    if (signal.t === 'join') {
      const st = get(groupCallState)
      if (st) {
        void publishCallSignal(groupId, {
          t: 'state',
          callId: st.callId,
          peer: st.localPeer,
          video: st.camera,
          screen: st.screenSharing,
          muted: st.muted,
        })
      }
    }
  }
}

/** Revokes removed group members immediately from any active group call (rotates SFrame epoch). */
export function handleGroupRosterChanged(groupId: string, members: readonly string[]) {
  const memberSet = new Set(members)
  const myPubkey = getPubkey()

  const next = new Map(get(activeGroupCalls))
  const notice = next.get(groupId)
  if (notice) {
    const kept = notice.participants.filter(p => memberSet.has(p.pubkey))
    if (kept.length > 0) next.set(groupId, { ...notice, participants: kept })
    else next.delete(groupId)
    activeGroupCalls.set(next)
  }

  if (!runtime || runtime.groupId !== groupId) return
  if (myPubkey && !memberSet.has(myPubkey)) {
    void leaveGroupCall()
    return
  }

  const state = get(groupCallState)
  for (const p of state?.participants ?? []) {
    if (!memberSet.has(p.pubkey)) {
      runtime.admittedPeers.delete(p.ephemeralPeer)
      runtime.session.removeMemberByOwner(p.pubkey)
      runtime.media.removeParticipant(p.pubkey)
    }
  }
  syncStateParticipants()
}

export async function startOrJoinGroupCall(groupId: string, video: boolean): Promise<void> {
  groupCallError.set('')
  if (hasActiveOneToOneCallFn()) {
    groupCallError.set('End your current call before joining a group call.')
    return
  }
  if (runtime) {
    if (runtime.groupId === groupId) return
    await leaveGroupCall()
  }

  const settings = get(callSettings)
  if (!(video ? settings.video : settings.voice)) {
    groupCallError.set('Calls are turned off in Settings.')
    return
  }

  const group = lookupGroupFn?.(groupId)
  const myPubkey = getPubkey()
  if (!group || !myPubkey || !group.members.includes(myPubkey) || group.accepted === false) {
    groupCallError.set('You cannot join a call in this group.')
    return
  }

  const existingNotice = get(activeGroupCalls).get(groupId)
  const callId = existingNotice?.callId ?? generateGroupCallId()
  const gen = ++runtimeGen
  const mobile = isMobileViewport()

  const identity = await generateIdentity()
  if (gen !== runtimeGen) { identity.secretKey.fill(0); return }

  const admittedPeers = new Set<string>()
  const directPeers = new Set<string>()
  const dialCooldown = new Map<string, number>()

  const connSettings = get(callConnectionSettings)
  const webrtc = new WebRtcTransport({
    stunServers: connSettings.stunServers,
    advertiseOnNostr: false,
    autoConnect: false,
    acceptConnections: true,
    allowIncomingPeer: remote => admittedPeers.has(canonicalCompressedPeer(remote)),
    maxConnections: mobile ? 8 : 24,
    ordered: false,
    maxRetransmits: 0,
  })
  const transports = connSettings.servers.length
    ? [new WebSocketTransport({ seedUrls: connSettings.servers }), webrtc]
    : [webrtc]

  // Fresh ephemeral per-call FipsNode: never shares account/device identity or Nostr discovery.
  const node = new FipsNode({
    identity,
    transports,
    forwarding: false,
    strictClient: true,
    routingMode: 'reply_learned',
  })

  let media: GroupCallMedia | null = null
  let session: GroupCallSession | null = null

  try {
    await node.start()
    if (gen !== runtimeGen) throw new Error('Call cancelled')

    const stopPeerListener = node.on('peer', raw => {
      const ev = raw as PeerEvent
      const canonical = canonicalCompressedPeer(ev.peerId || ev.remotePubkey || '')
      if (!canonical || !admittedPeers.has(canonical)) return
      const isDirect = ev.remoteAddr?.transport === 'webrtc'
      if (ev.state === 'connected' && isDirect) {
        directPeers.add(canonical)
        session?.refreshTopology()
      } else if (ev.state === 'disconnected' && directPeers.delete(canonical)) {
        session?.refreshTopology()
      }
    })

    const tryDirect = (peerFull: string) => {
      const canonical = canonicalCompressedPeer(peerFull)
      if (!canonical || !admittedPeers.has(canonical) || directPeers.has(canonical)) return
      const now = performance.now()
      if (now - (dialCooldown.get(canonical) ?? -Infinity) < 8000) return
      dialCooldown.set(canonical, now)
      void webrtc.connect({ transport: 'webrtc', addr: canonical }).catch(() => {})
    }

    media = new GroupCallMedia(
      {
        send: (trackId, payload, tsUs, opts) =>
          session ? session.sendMediaFrame(trackId, payload, tsUs, opts) : Promise.resolve(0),
        onLocalStream: stream => { if (runtime?.generation === gen) localGroupCallStream.set(stream) },
        onRemoteVideosChanged: map => { if (runtime?.generation === gen) remoteGroupVideos.set(map) },
        onSpeakingChanged: pubkeys => {
          if (runtime?.generation === gen) {
            groupCallState.update(s => s ? { ...s, speakingPubkeys: pubkeys } : null)
          }
        },
        onRemoteAudioEnergy: (memberPubkey, rms) => {
          if (runtime?.generation === gen) session?.reportLocalAudioEnergy(memberPubkey, rms)
        },
        onScreenSharingChanged: active => {
          if (runtime?.generation !== gen) return
          groupCallState.update(s => s ? { ...s, screenSharing: active } : null)
          const st = get(groupCallState)
          if (st) {
            void publishCallSignal(groupId, {
              t: 'state',
              callId: st.callId,
              peer: st.localPeer,
              video: st.camera,
              screen: active,
              muted: st.muted,
            })
          }
        },
        onDevicesChanged: devices => {
          if (runtime?.generation === gen) {
            groupCallDevices.set(devices)
            setCallDevicePreferences({ microphone: devices.microphone, speaker: devices.speaker, camera: devices.camera })
          }
        },
        onDeviceError: message => { if (runtime?.generation === gen) groupCallDeviceError.set(message) },
        onError: message => { if (runtime?.generation === gen) groupCallError.set(message) },
      },
      mobile ? 4 : 9,
    )

    session = new GroupCallSession({
      callId,
      ephemeralIdentity: identity,
      endpoint: node,
      mobile,
      background: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      getDirectPeers: () => directPeers,
      tryDirect,
      callbacks: {
        onMedia: (memberPubkey, frame) => { media?.receive(memberPubkey, frame) },
        onDemandChanged: demand => { media?.setDemand(demand) },
        onKeyframeRequested: trackId => { media?.requestKeyframe(trackId) },
        onTopologyChanged: (m: GroupCallMetrics) => {
          if (runtime?.generation === gen) {
            groupCallState.update(s => s ? { ...s, mode: m.mode } : null)
          }
        },
      },
    })

    const visibilityHandler = () => {
      if (runtime?.generation === gen) {
        session?.setBackground(document.visibilityState === 'hidden')
      }
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', visibilityHandler)
    }

    const active: ActiveRuntime = {
      generation: gen,
      groupId,
      callId,
      identity,
      node,
      webrtc,
      session,
      media,
      admittedPeers,
      directPeers,
      dialCooldown,
      stopPeerListener,
      visibilityHandler,
    }
    runtime = active

    groupCallState.set({
      groupId,
      groupName: group.name,
      callId,
      localPeer: session.localPeer,
      status: 'connecting',
      startedAt: Date.now(),
      muted: false,
      camera: video,
      screenSharing: false,
      focusedPeer: null,
      mode: 'mesh',
      participants: [],
      speakingPubkeys: [],
    })

    // Admit any participants already observed in activeGroupCalls for this callId.
    if (existingNotice && existingNotice.callId === callId) {
      for (const p of existingNotice.participants) {
        if (p.pubkey === myPubkey || p.ephemeralPeer === session.localPeer) continue
        if (!group.members.includes(p.pubkey)) continue
        admittedPeers.add(p.ephemeralPeer)
        session.admitMember({
          memberPubkey: p.pubkey,
          ephemeralPeer: p.ephemeralPeer,
          videoEnabled: p.video,
          screenSharing: p.screen,
          muted: p.muted,
        })
      }
      syncStateParticipants()
    }

    await media.open({ video, muted: false, devices: get(callDevicePreferences) })
    if (runtime?.generation !== gen) {
      media.stop()
      return
    }

    await publishCallSignal(groupId, {
      t: 'join',
      callId,
      peer: session.localPeer,
      video,
      screen: false,
      muted: false,
    })

    active.heartbeatTimer = setInterval(() => {
      if (runtime?.generation !== gen) return
      const st = get(groupCallState)
      if (!st) return
      void publishCallSignal(groupId, {
        t: 'state',
        callId: st.callId,
        peer: st.localPeer,
        video: st.camera,
        screen: st.screenSharing,
        muted: st.muted,
      })
    }, GROUP_CALL_HEARTBEAT_MS)
    ensurePruneTimer()
  } catch (error) {
    if (runtime?.generation === gen) {
      await leaveGroupCall()
    } else {
      session?.close()
      media?.stop()
      await node.stop().catch(() => {})
      identity.secretKey.fill(0)
    }
    groupCallError.set(error instanceof Error ? error.message : 'Could not join group call.')
  }
}

export async function leaveGroupCall(): Promise<void> {
  runtimeGen++
  const active = runtime
  runtime = null
  const st = get(groupCallState)
  groupCallState.set(null)
  localGroupCallStream.set(null)
  remoteGroupVideos.set(new Map())
  groupCallDevices.set(null)
  groupCallDeviceError.set('')

  if (!active) return
  clearInterval(active.heartbeatTimer)
  if (active.visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', active.visibilityHandler)
  }
  active.stopPeerListener()
  active.media.stop()
  active.session.close()

  if (st) {
    void publishCallSignal(active.groupId, {
      t: 'leave',
      callId: active.callId,
      peer: st.localPeer,
      video: false,
      screen: false,
      muted: true,
    })
  }
  await active.node.stop().catch(() => {})
  active.identity.secretKey.fill(0)
}

export function toggleGroupCallMute() {
  const active = runtime
  const st = get(groupCallState)
  if (!active || !st) return
  const nextMuted = !st.muted
  active.media.setMuted(nextMuted)
  groupCallState.update(s => s ? { ...s, muted: nextMuted } : null)
  void publishCallSignal(st.groupId, {
    t: 'state',
    callId: st.callId,
    peer: st.localPeer,
    video: st.camera,
    screen: st.screenSharing,
    muted: nextMuted,
  })
}

export async function toggleGroupCallCamera() {
  const active = runtime
  const st = get(groupCallState)
  if (!active || !st) return
  try {
    const nextCamera = await active.media.setCamera(!st.camera)
    groupCallState.update(s => s ? { ...s, camera: nextCamera } : null)
    void publishCallSignal(st.groupId, {
      t: 'state',
      callId: st.callId,
      peer: st.localPeer,
      video: nextCamera,
      screen: st.screenSharing,
      muted: st.muted,
    })
  } catch (error) {
    groupCallError.set(error instanceof Error ? error.message : 'Could not toggle camera.')
  }
}

export async function toggleGroupCallScreenShare() {
  const active = runtime
  const st = get(groupCallState)
  if (!active || !st) return
  groupCallError.set('')
  if (st.screenSharing) {
    active.media.stopScreenShare()
    return
  }
  try {
    await active.media.startScreenShare()
  } catch (error) {
    groupCallError.set(error instanceof Error ? error.message : 'Could not share screen.')
  }
}

export async function selectGroupCallDevice(kind: CallDeviceKind, id: string): Promise<void> {
  const active = runtime
  if (!active) return
  groupCallDeviceError.set('')
  try {
    await active.media.selectDevice(kind, id)
  } catch (error) {
    if (runtime === active) {
      groupCallDeviceError.set(error instanceof Error ? error.message : 'Could not change media device.')
    }
  }
}

export async function flipGroupCallCamera(): Promise<void> {
  const active = runtime
  const st = get(groupCallState)
  if (!active || !st || !st.camera || st.screenSharing) return
  groupCallError.set('')
  try {
    await active.media.flipCamera()
  } catch (error) {
    if (runtime === active) {
      groupCallError.set(error instanceof Error ? error.message : 'Could not switch camera.')
    }
  }
}

export function setGroupCallFocus(ephemeralPeer: string | null) {
  const active = runtime
  const st = get(groupCallState)
  if (!active || !st) return
  const next = st.focusedPeer === ephemeralPeer ? null : ephemeralPeer
  active.session.setFocusedPeer(next)
  groupCallState.update(s => s ? { ...s, focusedPeer: next } : null)
}

export function dismissGroupCallError() {
  groupCallError.set('')
}

export function resetGroupCalls() {
  void leaveGroupCall()
  activeGroupCalls.set(new Map())
  groupCallError.set('')
  clearInterval(pruneActiveTimer)
  pruneActiveTimer = undefined
}
