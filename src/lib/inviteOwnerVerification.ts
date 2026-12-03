import { get } from 'svelte/store'
import {
  AppKeys,
  applyAppKeysSnapshot,
  buildAppKeysFilter,
  type Invite,
  type NdrRuntime,
} from 'nostr-double-ratchet'
import type { VerifiedEvent } from 'nostr-tools'
import { nostrClient } from './identity'
import { CacheMode, type EventFilter, type EventSubscription } from './nostrClient'

// Existing NIP-07 / imported accounts run an 8s absent-roster discovery window
// (APP_KEYS_FETCH_TIMEOUT_MS) before publishing their initial AppKeys event.
// Legitimate already-published invites resolve immediately on EOSE/live event.
const DEFAULT_VERIFY_TIMEOUT_MS = 10_000
const MAX_FUTURE_SKEW_SECONDS = 300
const HEX_64 = /^[0-9a-f]{64}$/i

interface InviteVerificationClient {
  subscribe: (
    filter: EventFilter,
    opts: {
      closeOnEose: boolean
      cacheUsage: CacheMode
      sources?: readonly string[]
    },
    autoStart?: boolean
  ) => EventSubscription
}

function includesDevice(appKeys: AppKeys | undefined, deviceId: string): boolean {
  return (
    appKeys
      ?.getAllDevices()
      .some((device) => device.identityPubkey.trim().toLowerCase() === deviceId) ?? false
  )
}

/**
 * Pre-fetch and apply owner-signed AppKeys for an invite's claimed owner before
 * SessionManager.acceptInvite runs its short (50ms) lookup.
 *
 * Security invariant: never trusts the invite's claimed owner without an
 * owner-signed kind-30078 AppKeys event authorizing the invite's device key.
 */
export async function ensureVerifiedInviteOwnerAppKeys(
  runtime: Pick<NdrRuntime, 'applyTrustedAppKeysSnapshot' | 'getKnownDeviceIdentityPubkeysForOwner'>,
  invite: Pick<Invite, 'ownerPubkey' | 'deviceId' | 'inviter'>,
  options: {
    client?: InviteVerificationClient
    timeoutMs?: number
  } = {}
): Promise<boolean> {
  const claimedOwner = invite.ownerPubkey?.trim().toLowerCase()
  const deviceId = (invite.deviceId || invite.inviter)?.trim().toLowerCase()
  if (!claimedOwner || !deviceId || claimedOwner === deviceId) return true
  if (!HEX_64.test(claimedOwner) || !HEX_64.test(deviceId)) return false
  if (typeof runtime.applyTrustedAppKeysSnapshot !== 'function') return false

  if (typeof runtime.getKnownDeviceIdentityPubkeysForOwner === 'function') {
    const known = runtime.getKnownDeviceIdentityPubkeysForOwner(claimedOwner)
    if (known.some((pubkey) => pubkey.trim().toLowerCase() === deviceId)) {
      return true
    }
  }

  const client = options.client ?? (get(nostrClient) as InviteVerificationClient | undefined)
  if (!client || typeof client.subscribe !== 'function') return false

  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS
  const snapshot = await new Promise<{ appKeys: AppKeys; createdAt: number } | null>((resolve) => {
    let settled = false
    let eose = false
    let latest: { appKeys: AppKeys; createdAt: number } | null = null
    let sub: EventSubscription | undefined

    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sub?.stop()
      resolve(latest)
    }

    const timer = setTimeout(finish, timeoutMs)

    try {
      sub = client.subscribe(
        buildAppKeysFilter(claimedOwner) as EventFilter,
        { closeOnEose: false, cacheUsage: CacheMode.PARALLEL, sources: ['fips'] },
        false
      )
      sub.on('event', (appEvent) => {
        if (settled) return
        const raw = appEvent.rawEvent() as VerifiedEvent
        if (
          raw.pubkey?.trim().toLowerCase() !== claimedOwner ||
          !Number.isSafeInteger(raw.created_at) ||
          raw.created_at > Math.floor(Date.now() / 1000) + MAX_FUTURE_SKEW_SECONDS
        ) {
          return
        }
        try {
          const incoming = AppKeys.fromEvent(raw)
          const update = applyAppKeysSnapshot({
            currentAppKeys: latest?.appKeys,
            currentCreatedAt: latest?.createdAt,
            incomingAppKeys: incoming,
            incomingCreatedAt: raw.created_at,
          })
          if (update.decision !== 'stale') {
            latest = { appKeys: update.appKeys, createdAt: update.createdAt }
          }
          if (eose && includesDevice(latest?.appKeys, deviceId)) {
            finish()
          }
        } catch {
          // Ignore malformed AppKeys events.
        }
      })
      sub.on('eose', () => {
        eose = true
        if (includesDevice(latest?.appKeys, deviceId)) {
          finish()
        }
      })
      sub.start()
    } catch {
      finish()
    }
  })

  if (!snapshot) return false
  await runtime
    .applyTrustedAppKeysSnapshot({
      ownerPubkey: claimedOwner,
      appKeys: snapshot.appKeys,
      createdAt: snapshot.createdAt,
    })
    .catch(() => {})
  return includesDevice(snapshot.appKeys, deviceId)
}
