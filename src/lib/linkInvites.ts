import { Invite } from 'nostr-double-ratchet'

const DEFAULT_LINK_INVITE_ROOTS = ['https://chat.iris.to', 'https://iris.to']

type LinkInvitePayload = {
  version?: number
  inviter?: string
  ephemeralKey?: string
  inviterEphemeralPublicKey?: string
  sharedSecret?: string
  purpose?: string
  owner?: string
  ownerPubkey?: string
}

const HEX_64 = /^[0-9a-f]{64}$/i

function parseInvitePayload(url: string): { purpose?: string; owner?: string; inviter?: string; ephemeralKey?: string; sharedSecret?: string } | null {
  try {
    const parsed = new URL(url)
    const rawHash = invitePayloadFromHash(parsed.hash)
    if (!rawHash) return null
    const decoded = decodeURIComponent(rawHash)
    const data = JSON.parse(decoded) as Record<string, unknown>
    if (!data || typeof data !== 'object') return null
    const inviter = typeof data.inviter === 'string' ? data.inviter : undefined
    const sharedSecret = typeof data.sharedSecret === 'string' ? data.sharedSecret : undefined
    const ephemeralKey =
      typeof data.ephemeralKey === 'string'
        ? data.ephemeralKey
        : typeof data.inviterEphemeralPublicKey === 'string'
          ? data.inviterEphemeralPublicKey
          : undefined
    return {
      purpose: typeof data.purpose === 'string' ? data.purpose : undefined,
      owner:
        typeof data.owner === 'string'
          ? data.owner
          : typeof data.ownerPubkey === 'string'
            ? data.ownerPubkey
            : undefined,
      inviter,
      ephemeralKey,
      sharedSecret,
    }
  } catch {
    return null
  }
}

function normalizeInvitePayload(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const decoded = trimmed.startsWith('%7B') ? decodeURIComponent(trimmed) : trimmed
  if (!decoded.startsWith('{')) return null

  let data: LinkInvitePayload
  try {
    data = JSON.parse(decoded) as LinkInvitePayload
  } catch {
    return null
  }

  if (!data || typeof data !== 'object') return null

  const inviter = typeof data.inviter === 'string' ? data.inviter : undefined
  const sharedSecret =
    typeof data.sharedSecret === 'string' ? data.sharedSecret : undefined
  const ephemeralKey =
    typeof data.ephemeralKey === 'string'
      ? data.ephemeralKey
      : typeof data.inviterEphemeralPublicKey === 'string'
        ? data.inviterEphemeralPublicKey
        : undefined

  if (data.version !== 2 || !inviter || !sharedSecret || !ephemeralKey) return null
  if (!HEX_64.test(inviter) || !HEX_64.test(sharedSecret) || !HEX_64.test(ephemeralKey)) return null

  const payload: Record<string, string | number> = {
    version: data.version,
    inviter,
    ephemeralKey,
    sharedSecret,
  }

  const purpose = typeof data.purpose === 'string' ? data.purpose : undefined
  const owner =
    typeof data.owner === 'string'
      ? data.owner
      : typeof data.ownerPubkey === 'string'
        ? data.ownerPubkey
        : undefined

  if (purpose) payload.purpose = purpose
  if (owner) payload.owner = owner

  return JSON.stringify(payload)
}

function normalizeInvitePayloadFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    const rawHash = invitePayloadFromHash(parsed.hash)
    if (!rawHash) return null
    const decoded = decodeURIComponent(rawHash)
    return normalizeInvitePayload(decoded)
  } catch {
    return null
  }
}

function invitePayloadFromHash(hash: string): string | null {
  let raw = hash.startsWith('#') ? hash.slice(1) : hash
  raw = raw.replace(/^\/+/, '')
  if (raw.toLowerCase().startsWith('invite/')) {
    raw = raw.slice('invite/'.length).replace(/^\/+/, '')
  }
  return raw || null
}

export function parseLinkInviteInput(
  input: string,
  ownerPubkey: string,
  roots: string[] = DEFAULT_LINK_INVITE_ROOTS
): Invite | null {
  const trimmed = input.trim()
  if (!trimmed) return null

  let cleaned = trimmed
  if (cleaned.startsWith('nostr:')) {
    cleaned = cleaned.slice('nostr:'.length)
  }

  const candidates: string[] = []

  if (cleaned.includes('://')) {
    candidates.push(cleaned)
  }

  if (cleaned.startsWith('#')) {
    for (const root of roots) {
      candidates.push(`${root}${cleaned}`)
    }
  }

  if (!cleaned.includes('://')) {
    const hash = cleaned.startsWith('{') ? encodeURIComponent(cleaned) : cleaned
    for (const root of roots) {
      candidates.push(`${root}#${hash.replace(/^#/, '')}`)
    }
  }

  const normalizedPayload = normalizeInvitePayload(cleaned)
  if (normalizedPayload) {
    const encoded = encodeURIComponent(normalizedPayload)
    for (const root of roots) {
      candidates.push(`${root}#${encoded}`)
    }
  }

  for (const url of candidates) {
    const tryParse = (candidate: string): Invite | null => {
      try {
        const payload = parseInvitePayload(candidate)
        // Require explicit purpose === 'link' so ordinary chat invites cannot be abused for device takeover.
        if (!payload || payload.purpose !== 'link') return null
        if (!payload.inviter || !HEX_64.test(payload.inviter) ||
          !payload.ephemeralKey || !HEX_64.test(payload.ephemeralKey) ||
          !payload.sharedSecret || !HEX_64.test(payload.sharedSecret)) return null
        if (payload.owner && (!HEX_64.test(payload.owner) || payload.owner.toLowerCase() !== ownerPubkey.toLowerCase())) return null
        return Invite.fromUrl(candidate)
      } catch {
        return null
      }
    }

    const invite = tryParse(url)
    if (invite) return invite

    const normalizedPayload = normalizeInvitePayloadFromUrl(url)
    if (normalizedPayload) {
      try {
        const normalizedUrl = new URL(url)
        normalizedUrl.hash = encodeURIComponent(normalizedPayload)
        const normalizedInvite = tryParse(normalizedUrl.toString())
        if (normalizedInvite) return normalizedInvite
      } catch {
        // ignore normalization failure
      }
    }
  }

  return null
}
