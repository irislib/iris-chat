import { canonicalCompressedPeer } from './groupCallSession'

/**
 * Private ephemeral group-call signaling event kind carried strictly inside
 * the group's encrypted sender-key ratchet channel (never published publicly,
 * never carries `p` tags, and never persisted in message history).
 */
export const GROUP_CALL_SIGNAL_KIND = 25051
export const GROUP_CALL_SIGNAL_TTL_SECONDS = 90
export const GROUP_CALL_HEARTBEAT_MS = 25_000
export const GROUP_CALL_PARTICIPANT_STALE_MS = 75_000

export type GroupCallSignalType = 'join' | 'state' | 'leave'

export interface GroupCallSignalPayload {
  v: 1
  t: GroupCallSignalType
  /** Random 32..64 lowercase hex call ID (fresh per call). */
  callId: string
  /** Ephemeral per-call 33-byte compressed FIPS pubkey (`02<64-hex>`). */
  peer: string
  video: boolean
  screen: boolean
  muted: boolean
}

const VALID_TYPES = new Set<GroupCallSignalType>(['join', 'state', 'leave'])
const CALL_ID_RE = /^[0-9a-f]{32,64}$/

export function isValidGroupCallId(value: unknown): value is string {
  return typeof value === 'string' && CALL_ID_RE.test(value)
}

export function generateGroupCallId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

export function encodeGroupCallSignal(signal: Omit<GroupCallSignalPayload, 'v'>): string {
  const peer = canonicalCompressedPeer(signal.peer)
  if (!isValidGroupCallId(signal.callId) || !peer || !VALID_TYPES.has(signal.t)) {
    throw new Error('Invalid group call signal')
  }
  const payload: GroupCallSignalPayload = {
    v: 1,
    t: signal.t,
    callId: signal.callId,
    peer,
    video: Boolean(signal.video),
    screen: Boolean(signal.screen),
    muted: Boolean(signal.muted),
  }
  return JSON.stringify(payload)
}

export function parseGroupCallSignal(content: string): GroupCallSignalPayload | null {
  if (typeof content !== 'string' || content.length === 0 || content.length > 512) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 1) return null
  if (typeof obj.t !== 'string' || !VALID_TYPES.has(obj.t as GroupCallSignalType)) return null
  if (!isValidGroupCallId(obj.callId)) return null
  const peer = typeof obj.peer === 'string' ? canonicalCompressedPeer(obj.peer) : ''
  if (!peer) return null
  if (typeof obj.video !== 'boolean' || typeof obj.screen !== 'boolean' || typeof obj.muted !== 'boolean') {
    return null
  }
  return {
    v: 1,
    t: obj.t as GroupCallSignalType,
    callId: obj.callId,
    peer,
    video: obj.video,
    screen: obj.screen,
    muted: obj.muted,
  }
}

export function buildGroupCallSignalTags(nowSeconds = Math.floor(Date.now() / 1000)): string[][] {
  return [['expiration', String(nowSeconds + GROUP_CALL_SIGNAL_TTL_SECONDS)]]
}
