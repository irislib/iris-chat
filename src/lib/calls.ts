import { privateBlockedContacts, blockedContacts } from './privateBlockProjection'
import { get, writable } from 'svelte/store'
import type { FipsNode } from '@fips/core'
import { chats, recordCallHistory } from './chat'
import { callHistoryFromState } from './callHistory'
import { getNdrRuntime, preparePeerNdrRuntime } from './privateChats'
import { getMessageRequestPolicyContext, isChatRejected } from './messageRequestPolicy'
import { messageRequests } from './messageRequests'
import { callSettings } from './callSettings'
import { callDevicePreferences, setCallDevicePreferences, type CallDeviceKind, type CallDeviceState } from './callDevices'
import { CallSession, type CallState } from './callSession'
import { BrowserCallMedia, type CallMediaStats } from './callMedia'
import { CallRingtone } from './callRingtone'
import { CallNotification } from './callNotification'
import { createProfileStore, getProfileName } from './profile'
import { getAnimalName } from './animalNames'
import { getPubkey } from './identity'
import { contactMemory } from './contactMemory'
import { hasActiveGroupCall, registerOneToOneCallGuard } from './groupCalls'
const ringtone = new CallRingtone()
const callNotification = new CallNotification()

export const callState = writable<CallState | null>(null)
registerOneToOneCallGuard(() => {
  const s = get(callState)
  return Boolean(s && s.status !== 'ended')
})
export const callError = writable('')
export const callScreenSharing = writable({ active: false, pending: false })
export const callMediaStats = writable<CallMediaStats | null>(null)
export const localCallStream = writable<MediaStream | null>(null)
export const remoteCallVideo = writable<HTMLCanvasElement | null>(null)
let session: CallSession | null = null
let runtimeCleanup: (() => void) | undefined
let connectedPeers: () => string[] = () => []
let connectCallPeers: ((owner: string) => Promise<void>) | undefined
let wakeCallPeers: ((state: CallState) => Promise<void>) | undefined
let starting = false
const answersInFlight = new Set<string>()
let media: BrowserCallMedia | null = null
let generation = 0
export const callDevices = writable<CallDeviceState | null>(null)
export const callDeviceError = writable('')

export async function selectCallDevice(kind: CallDeviceKind, id: string) {
  const current = media
  if (!current) return
  callDeviceError.set('')
  try { await current.selectDevice(kind, id) }
  catch (error) {
    if (media === current) callDeviceError.set(error instanceof Error ? error.message : 'Could not change media device')
  }
}

export async function flipCallCamera() {
  const current = media, state = get(callState)
  if (!current || !state?.video || !state.camera || get(callScreenSharing).active || get(callScreenSharing).pending) return
  callError.set('')
  try { await current.flipCamera() }
  catch (error) {
    if (media === current) callError.set(error instanceof Error ? error.message : 'Could not switch camera')
  }
}

function isCallableOwner(owner: string, context: ReturnType<typeof getMessageRequestPolicyContext>): boolean {
  if (!owner || owner === context.myPubkey || isChatRejected(owner, context)) return false
  const chat = Array.from(get(chats).values()).find(c => c.recipientPubkey === owner)
  // Following someone's posts does not grant permission to ring us.
  return Boolean(chat && (context.acceptedChats[owner] || chat.messages.some(message => message.isMine)))
}

export function callOwnerForPeer(peer: string): string | undefined {
  if (!/^(02|03)[0-9a-f]{64}$/.test(peer)) return
  const deviceKey = peer.slice(2)
  const context = getMessageRequestPolicyContext()
  try {
    const matchingOwners = getNdrRuntime().getKnownAppKeysSnapshots()
      .filter(s => s.appKeys.getAllDevices().some(d => d.identityPubkey.toLowerCase() === deviceKey))
      .map(s => s.ownerPubkey)
      .filter(owner => isCallableOwner(owner, context))
    // Require an unambiguous eligible owner; an unrelated cached AppKeys event cannot block a contact.
    if (matchingOwners.length === 1) return matchingOwners[0]
  } catch { /* Account has not finished loading. */ }
}
function stopMedia() {
  ringtone.stop()
  callNotification.clear()
  generation++
  media?.stop(); media = null
  callScreenSharing.set({ active: false, pending: false })
  localCallStream.set(null)
  remoteCallVideo.set(null)
  callMediaStats.set(null)
  callDevices.set(null)
  callDeviceError.set('')
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none'
}
export function knownCallDevices(owner: string): string[] {
  const context = getMessageRequestPolicyContext()
  if (!isCallableOwner(owner, context)) return []
  try {
    return getNdrRuntime().getKnownAppKeysSnapshots()
      .find(s => s.ownerPubkey === owner)
      ?.appKeys.getAllDevices()
      .map(d => d.identityPubkey)
      .filter(p => /^[0-9a-f]{64}$/i.test(p) && callOwnerForPeer(`02${p.toLowerCase()}`) === owner)
      .slice(0, 16) ?? []
  } catch { return [] }
}
export function attachCalls(node: FipsNode, peers: () => string[], connect?: (owner: string) => Promise<void>, wake?: (state: CallState) => Promise<void>) {
  detachCalls()
  window.addEventListener('pointerdown', ringtone.unlock)
  window.addEventListener('keydown', ringtone.unlock)
  const clearAlerts = () => { ringtone.stop(); callNotification.clear() }
  window.addEventListener('pagehide', clearAlerts)
  connectedPeers = peers
  connectCallPeers = connect
  wakeCallPeers = wake
  session = new CallSession(node, callOwnerForPeer, () => get(callSettings), (owner, id) =>
    // Chat hydration loads its complete message history before admission.
    Array.from(get(chats).values()).some(chat => chat.recipientPubkey === owner &&
      chat.messages.some(message => message.call?.callId === id)),
  )
  session.onEnded = stopMedia
  session.onMedia = frame => media?.receive(frame)
  session.onFeedback = feedback => media?.feedback(feedback)
  session.onKeyframe = () => media?.requestKeyframe()
  const attachedSession = session
  let dismissalTimer: ReturnType<typeof setTimeout> | undefined
  let dismissalCallId: string | undefined
  const cancelDismissal = () => {
    clearTimeout(dismissalTimer)
    dismissalTimer = undefined
    dismissalCallId = undefined
  }
  const clearEndedCall = (id?: string) => {
    const state = get(attachedSession.state)
    if (session === attachedSession && state?.status === 'ended' && (!id || state.id === id)) attachedSession.clear()
  }
  const visibilityChanged = () => { if (document.visibilityState !== 'visible') clearEndedCall() }
  document.addEventListener('visibilitychange', visibilityChanged)
  let historyKey = ''
  const unsubscribe = session.state.subscribe(state => {
    if (state) {
      const key = JSON.stringify([state.id, state.status, state.video, state.connected, state.endedAt, state.outcome])
      if (key !== historyKey) { historyKey = key; recordCallHistory(state.owner, callHistoryFromState(state)) }
    }
    callState.set(state)
    if (state?.direction === 'incoming' && state.status === 'ringing' && !answersInFlight.has(state.id) && get(callSettings).ringtone !== false) ringtone.start()
    else ringtone.stop()
    const chat = state && Array.from(get(chats).values()).find(c => c.recipientPubkey === state.owner)
    callNotification.update(state?.direction === 'incoming' && state.status === 'ringing' && !answersInFlight.has(state.id) && get(callSettings).notifications !== false
      ? { id: state.id, name: contactMemory.get(getPubkey() ?? '', state.owner)?.nickname || contactMemory.get(getPubkey() ?? '', state.owner)?.accepted_name || getProfileName(get(createProfileStore(state.owner, false))) || getAnimalName(state.owner), video: state.video, chatId: chat?.id, ownerPubkey: getPubkey() ?? undefined } : null)
    if (state) media?.setState(state.status === 'active', state.muted, state.camera, state.video)
    if (state?.status !== 'ended' || state.id !== dismissalCallId) cancelDismissal()
    if (state?.status === 'ended') {
      // Allow time to read a remote end/failure, without retaining an overlay
      // in a hidden tab where browser timers may be suspended.
      if (document.visibilityState !== 'visible') clearEndedCall(state.id)
      else if (dismissalTimer === undefined) {
        dismissalCallId = state.id
        dismissalTimer = setTimeout(() => clearEndedCall(state.id), 1500)
      }
    }
  })
  const settingsUnsubscribe = callSettings.subscribe(settings => {
    const state = get(callState)
    if (settings.ringtone === false) ringtone.stop()
    if (settings.notifications === false) callNotification.clear()
    void media?.setQuality(settings).catch(() => callError.set('Could not change call quality'))
    if (state && state.status !== 'ended' && !(state.video ? settings.video || (state.status === 'ringing' && state.direction === 'incoming' && settings.voice) : settings.voice)) session?.end('Calls disabled')
  })
  const checkContact = () => { session?.checkContact() }
  const decisionsUnsubscribe = messageRequests.subscribe(checkContact)
  const blocksUnsubscribe = privateBlockedContacts.subscribe(checkContact)
  const chatsUnsubscribe = chats.subscribe(checkContact)
  runtimeCleanup = () => {
    cancelDismissal()
    unsubscribe(); settingsUnsubscribe(); decisionsUnsubscribe(); blocksUnsubscribe(); chatsUnsubscribe()
    window.removeEventListener('pointerdown', ringtone.unlock)
    window.removeEventListener('keydown', ringtone.unlock)
    window.removeEventListener('pagehide', clearAlerts)
    document.removeEventListener('visibilitychange', visibilityChanged)
    ringtone.dispose(); callNotification.clear()
  }
}
export function detachCalls() {
  session?.dispose()
  runtimeCleanup?.(); runtimeCleanup = undefined
  session = null; connectCallPeers = undefined; wakeCallPeers = undefined; stopMedia(); callState.set(null)
}
async function openMedia(video: boolean, capturedSession: CallSession, callId: string) {
  const token = ++generation
  const isCurrent = () => session === capturedSession && get(capturedSession.state)?.id === callId && get(capturedSession.state)?.status !== 'ended'
  const fail = (error: Error) => { if (isCurrent()) { capturedSession.end('Call could not connect'); callError.set(error.message) } }
  const next = new BrowserCallMedia({
    send: (frame, allowed) => isCurrent() ? capturedSession.sendMedia(frame, allowed) : Promise.resolve(),
    remoteVideo: canvas => { if (isCurrent()) remoteCallVideo.set(canvas) },
    feedback: feedback => { if (isCurrent()) capturedSession.sendFeedback(feedback) },
    highestVideo: () => isCurrent() ? capturedSession.highestVideo : undefined,
    requestKeyframe: () => { if (isCurrent()) capturedSession.requestKeyframe() },
    stats: stats => { if (isCurrent()) { callMediaStats.set(stats); capturedSession.updateStats(stats.receivedAudio, stats.receivedVideo) } },
    error: fail,
    devices: devices => { if (isCurrent()) { callDevices.set(devices); setCallDevicePreferences({ microphone: devices.microphone, speaker: devices.speaker, camera: devices.camera }) } },
    deviceError: message => { if (isCurrent()) callDeviceError.set(message) },
    streamChanged: stream => { if (isCurrent()) localCallStream.set(stream) },
    screenSharing: (active, camera) => {
      if (!isCurrent()) return
      callScreenSharing.set({ active, pending: false })
      const state = get(capturedSession.state)
      if (state?.status === 'active') capturedSession.setMedia(state.muted, camera)
    },
    screenError: message => { if (isCurrent()) callError.set(message) },
  })
  media = next
  try {
    await next.open(video, get(callSettings), get(callDevicePreferences))
    if (token !== generation || !isCurrent()) { next.stop(); throw new Error('Call ended') }
    capturedSession.markMediaReady()
    localCallStream.set(next.stream)
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({ title: video ? 'Video call' : 'Voice call', artist: 'Iris' })
      navigator.mediaSession.playbackState = 'playing'
      // Supported browsers connect headset and operating-system call controls.
      for (const [action, handler] of [['hangup', endCall], ['togglemicrophone', toggleCallMute], ['togglecamera', toggleCallCamera]] as const) {
        try { navigator.mediaSession.setActionHandler(action as MediaSessionAction, handler) } catch { /* Browser has no call action support. */ }
      }
    }
    return next
  } catch (error) { next.stop(); if (media === next) media = null; throw error }
}
export async function startCall(owner: string, video: boolean) {
  if (starting || (get(callState) && get(callState)?.status !== 'ended')) return
  if (hasActiveGroupCall()) { callError.set('Leave your group call before starting a new call.'); return }
  starting = true
  callError.set('')
  let startedId: string | undefined
  const initialSession = session
  try {
    if (blockedContacts(getPubkey()).has(owner)) throw new Error('Unblock this person to call.')
    if (!session) throw new Error('Calls are not ready yet. Register this device in Settings.')
    if (!(video ? get(callSettings).video : get(callSettings).voice)) return
    const current = session
    // A freshly accepted invite may still be loading the signed device roster.
    if (!knownCallDevices(owner).length) await preparePeerNdrRuntime(owner)
    if (session !== current) return
    const adjacent = connectedPeers().filter(p => callOwnerForPeer(p) === owner)
    // Authenticated device identities are routable even without a direct link.
    current.start(owner, [...adjacent, ...knownCallDevices(owner).map(device => `02${device.toLowerCase()}`)], video)
    startedId = get(current.state)?.id
    const wakeState = get(current.state)
    if (wakeState) void wakeCallPeers?.(wakeState).catch(() => {})
    // NAT traversal must not delay or prevent an offer on the existing FIPS route.
    if (!adjacent.length) void connectCallPeers?.(owner).catch(() => {})
    await openMedia(video, current, startedId!)
    const state = get(callState)
    if (state) media?.setState(state.status === 'active', state.muted, state.camera, state.video)
  } catch (error) {
    if (session === initialSession && (!startedId || (get(callState)?.id === startedId && get(callState)?.status !== 'ended'))) {
      session?.end('Call could not start'); callError.set(error instanceof Error ? error.message : 'Microphone or camera unavailable')
    }
  } finally { starting = false }
}
export async function answerCall(video: boolean) {
  callError.set('')
  if (hasActiveGroupCall()) { callError.set('Leave your group call before answering.'); return }
  const current = session, state = get(callState)
  if (!current || state?.direction !== 'incoming' || state.status !== 'ringing' || answersInFlight.has(state.id)) return
  if (!current.checkContact()) return
  const withVideo = video && state.video && get(callSettings).video
  if (!withVideo && !get(callSettings).voice) return
  answersInFlight.add(state.id)
  ringtone.stop()
  callNotification.clear()
  try {
    const captured = await openMedia(withVideo, current, state.id)
    if (session !== current || get(callState)?.id !== state.id || get(callState)?.status !== 'ringing') {
      captured.stop()
      if (media === captured) { media = null; localCallStream.set(null) }
      return
    }
    current.accept(withVideo)
  } catch (error) {
    if (session === current && get(callState)?.id === state.id && get(callState)?.status === 'ringing') {
      current.end('Microphone or camera unavailable'); callError.set(error instanceof Error ? error.message : 'Microphone or camera unavailable')
    }
  } finally { answersInFlight.delete(state.id) }
}
export function endCall() {
  const state = get(callState)
  const current = session
  current?.end('Call ended', true, state?.direction === 'incoming' && state.status === 'ringing' ? 'declined' : undefined)
  current?.clear()
}
export function dismissCall() { session?.clear(); callError.set('') }
export function toggleCallMute() { const s = get(callState); if (s) session?.setMedia(!s.muted, s.camera) }
export function toggleCallCamera() { const s = get(callState); if (s?.video && !get(callScreenSharing).active && !get(callScreenSharing).pending) session?.setMedia(s.muted, !s.camera) }

export async function toggleCallScreenShare() {
  const current = media, state = get(callState)
  if (!current || state?.status !== 'active' || !state.video || get(callScreenSharing).pending) return
  callError.set('')
  if (get(callScreenSharing).active) { current.stopScreenSharing(); return }
  callScreenSharing.set({ active: false, pending: true })
  try { await current.startScreenSharing() }
  catch (error) { if (media === current) callError.set(error instanceof Error ? error.message : 'Could not share the screen') }
  finally { if (media === current) callScreenSharing.update(value => ({ ...value, pending: false })) }
}
