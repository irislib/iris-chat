import { containsSecretKey, SECRET_KEY_NAME_ERROR } from '@iris/identity'
import { buildProfileDraft } from '@iris/profile-events'
import { signedProfileHeads } from './deviceSyncRecordStore'
import { verifiedProfileEvent } from './deviceSyncRecords'
import NostrClient, { AppEvent, SecretKeySigner, ExtensionSigner, SharedLoginSigner } from './nostrClient'
import {
  getSharedLoginClient,
  initSharedLoginFlag,
  isSharedLoginEnabled,
  sharedLogin,
  type SharedLoginAccount,
} from './sharedLogin'
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools'
import { writable, derived, get } from 'svelte/store'
import {
  saveLocalProfile,
  clearLocalProfile,
  getLocalProfile,
  observeSignedProfile,
  type Profile,
} from './profile'
import { relayStore, getPublicRelays } from './relayStore'
import {
  configureOwnBlossomRuntime,
  publishOwnBlossomServerListWithDeps,
} from './blossomServers'
import type { BlossomPublishResult } from '@iris/svelte-ui/blossomServersSettings'

// Helper functions
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

export function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return bytes
}

export interface Identity {
  pubkey: string
  signer?: SecretKeySigner | ExtensionSigner | SharedLoginSigner
  displayName: string | null
  isNip07: boolean
  isSharedLogin?: boolean
  isLinkedDevice?: boolean
  freshlyGenerated?: boolean
}

const IDENTITY_STORAGE_KEY = 'iris-chat-identity'
const LINKED_IDENTITY_PREFIX = 'link:'
const SHARED_IDENTITY_PREFIX = 'shared:'

export const identity = writable<Identity | null>(null)

export const isLoggedIn = derived(identity, $identity => $identity !== null)

// Create NostrClient instance with relays from store
const initialPolicy = relayStore.getState()
const initialRelays = getPublicRelays(initialPolicy)
const client = new NostrClient({
  explicitRelayUrls: initialRelays,
  privateRelayUrls: [...initialPolicy.relays],
})

export const nostrClient = writable<NostrClient>(client)
configureOwnBlossomRuntime(client.runtime)

// Start relay status polling (visibility-gated, deduped inside relayStore)
function initRelayTracking() {
  relayStore.updateStatuses(client)
  if (typeof document === 'undefined') return

  let fastPoll: ReturnType<typeof setInterval> | null = null
  let regularPoll: ReturnType<typeof setInterval> | null = null

  const stopPolling = () => {
    if (fastPoll) {
      clearInterval(fastPoll)
      fastPoll = null
    }
    if (regularPoll) {
      clearInterval(regularPoll)
      regularPoll = null
    }
  }

  const isHidden = () => typeof document === 'undefined' || document.hidden

  const startRegularPolling = () => {
    if (isHidden() || regularPoll) return
    regularPoll = setInterval(() => {
      if (isHidden()) {
        stopPolling()
        return
      }
      relayStore.updateStatuses(client)
    }, 5000)
  }

  // Fast polling for up to 5 seconds while visible until relays connect
  if (!isHidden()) {
    let pollCount = 0
    fastPoll = setInterval(() => {
      pollCount++
      if (isHidden()) {
        stopPolling()
        return
      }
      relayStore.updateStatuses(client)
      const state = relayStore.getState()
      if (pollCount >= 25 || (state.relays.size > 0 && state.connectedCount >= state.relays.size)) {
        if (fastPoll) {
          clearInterval(fastPoll)
          fastPoll = null
        }
      }
    }, 200)
    startRegularPolling()
  }

  document.addEventListener('visibilitychange', () => {
    if (isHidden()) {
      stopPolling()
      return
    }
    relayStore.updateStatuses(client)
    startRegularPolling()
  })
}

initRelayTracking()

// Reconnect NostrClient when relays change
let previousPolicy = JSON.stringify([initialRelays, [...initialPolicy.relays]])
relayStore.subscribe(state => {
  const publicRelays = getPublicRelays(state), privateRelays = [...state.relays]
  const policy = JSON.stringify([publicRelays, privateRelays])
  if (previousPolicy === policy) return
  client.setRelays(publicRelays, privateRelays)
  relayStore.updateStatuses(client)
  previousPolicy = policy
})

export function generateNewIdentity(): { privkey: string; pubkey: string; nsec: string } {
  const privkeyBytes = generateSecretKey()
  const privkey = bytesToHex(privkeyBytes)
  const pubkey = getPublicKey(privkeyBytes)
  const nsec = nip19.nsecEncode(privkeyBytes)
  return { privkey, pubkey, nsec }
}

export function loadStoredIdentity(): string | null {
  try {
    return localStorage.getItem(IDENTITY_STORAGE_KEY)
  } catch {
    return null
  }
}

export function saveIdentity(privkeyHex: string): void {
  try {
    localStorage.setItem(IDENTITY_STORAGE_KEY, privkeyHex)
  } catch {
    console.warn('Failed to save identity to localStorage')
  }
}

export function saveLinkedIdentity(ownerPubkey: string): void {
  try {
    localStorage.setItem(IDENTITY_STORAGE_KEY, `${LINKED_IDENTITY_PREFIX}${ownerPubkey}`)
  } catch {
    console.warn('Failed to save linked identity to localStorage')
  }
}

export function saveSharedIdentity(ownerPubkey: string): void {
  try {
    localStorage.setItem(IDENTITY_STORAGE_KEY, `${SHARED_IDENTITY_PREFIX}${ownerPubkey.toLowerCase()}`)
  } catch {
    console.warn('Failed to save shared identity to localStorage')
  }
}

export function clearStoredIdentity(): void {
  try {
    localStorage.removeItem(IDENTITY_STORAGE_KEY)
  } catch {
    console.warn('Failed to clear identity from localStorage')
  }
}

function sanitizeDisplayName(displayName: string | null | undefined): string | null {
  const trimmed = displayName?.trim() || null
  if (!trimmed || containsSecretKey(trimmed)) return null
  return trimmed
}

function assertSafeDisplayName(displayName: string | null | undefined): string | null {
  if (containsSecretKey(displayName)) {
    throw new Error(SECRET_KEY_NAME_ERROR)
  }
  return displayName?.trim() || null
}

function resolveLocalProfileName(pubkey: string): string | null {
  const localProfile = getLocalProfile()
  if (!localProfile || localProfile.pubkey !== pubkey) return null
  return sanitizeDisplayName(localProfile.display_name) ?? sanitizeDisplayName(localProfile.name)
}

function publishFreshProfile(pubkey: string, displayName: string, signer: SecretKeySigner | SharedLoginSigner): void {
  const safeName = sanitizeDisplayName(displayName)
  if (!safeName) return
  saveLocalProfile(pubkey, safeName)
  const event = new AppEvent(client, buildProfileDraft(null, { name: safeName, display_name: safeName }))
  void event.sign(signer).then(async () => {
    if (get(identity)?.pubkey !== pubkey) return
    await event.publish()
    await observeSignedProfile(event.rawEvent())
  }).catch(err => console.error('[identity] failed to publish new profile:', err))
}

function activateSharedAccount(
  account: Pick<SharedLoginAccount, 'pubkey' | 'name' | 'method'>,
  displayName: string | null = null,
  freshlyGenerated = false,
): void {
  const normalizedPubkey = account.pubkey.trim().toLowerCase()
  const signer = new SharedLoginSigner(normalizedPubkey, sharedLogin.createEventSigner(normalizedPubkey))
  const resolvedDisplayName = sanitizeDisplayName(displayName) ?? sanitizeDisplayName(account.name)

  client.runtime.setAccount(normalizedPubkey)
  client.signer = signer

  identity.set({
    pubkey: normalizedPubkey,
    signer,
    displayName: resolvedDisplayName,
    isNip07: false,
    isSharedLogin: true,
    isLinkedDevice: false,
    freshlyGenerated,
  })

  if (freshlyGenerated && resolvedDisplayName) {
    publishFreshProfile(normalizedPubkey, resolvedDisplayName, signer)
  }

  saveSharedIdentity(normalizedPubkey)
}

async function activateLocalPrivkey(
  privkeyHex: string,
  displayName: string | null = null,
  freshlyGenerated = false,
  persistSelection = false,
): Promise<void> {
  const normalized = privkeyHex.trim().toLowerCase()
  const safeDisplayName = sanitizeDisplayName(displayName)
  const signer = new SecretKeySigner(normalized)
  const user = await signer.user()

  // Set signer on existing NostrClient instance
  client.runtime.setAccount(user.pubkey)
  client.signer = signer

  identity.set({
    pubkey: user.pubkey,
    signer,
    displayName: safeDisplayName,
    isNip07: false,
    isSharedLogin: false,
    isLinkedDevice: false,
    freshlyGenerated,
  })

  if (freshlyGenerated && safeDisplayName) {
    publishFreshProfile(user.pubkey, safeDisplayName, signer)
  }

  saveIdentity(normalized)
  if (persistSelection && isSharedLoginEnabled()) {
    sharedLogin.selectLocalAccount(user.pubkey)
  }
}

async function activateLocalNip07(displayName: string | null = null, persistSelection = false): Promise<void> {
  if (!window.nostr) {
    throw new Error('No NIP-07 extension found')
  }

  const signer = new ExtensionSigner(5000)
  const user = await signer.user()

  // Set signer on existing NostrClient instance
  client.runtime.setAccount(user.pubkey)
  client.signer = signer

  identity.set({
    pubkey: user.pubkey,
    signer,
    displayName,
    isNip07: true,
    isSharedLogin: false,
    isLinkedDevice: false,
  })

  // Save marker to remember NIP-07 login
  saveIdentity('nip07')
  if (persistSelection && isSharedLoginEnabled()) {
    sharedLogin.selectLocalAccount(user.pubkey)
  }
}

export async function loginWithPrivkey(
  privkeyHex: string,
  displayName: string | null = null,
  freshlyGenerated = false,
  options: { localOnly?: boolean } = {},
): Promise<void> {
  const normalized = privkeyHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(normalized)) throw new Error('Invalid secret key')
  const trimmedName = assertSafeDisplayName(displayName)
  if (!options.localOnly && isSharedLoginEnabled()) {
    const secretBytes = hexToBytes(normalized)
    let nsec: string
    try {
      nsec = nip19.nsecEncode(secretBytes)
    } finally {
      secretBytes.fill(0)
    }
    const account = await sharedLogin.importNsec(nsec, trimmedName ? { name: trimmedName } : undefined)
    if (account) {
      activateSharedAccount(account, trimmedName ?? account.name ?? null, freshlyGenerated)
      return
    }
  }
  await activateLocalPrivkey(normalized, trimmedName, freshlyGenerated, true)
}

export async function loginWithSharedAccount(
  pubkey: string,
  displayName: string | null = null,
  freshlyGenerated = false,
): Promise<void> {
  const normalizedPubkey = pubkey.trim().toLowerCase()
  const sharedClient = getSharedLoginClient()
  const verifiedPubkey = await sharedClient.getPublicKey(normalizedPubkey)
  const trimmedName = sanitizeDisplayName(displayName)
  activateSharedAccount({ pubkey: verifiedPubkey, name: trimmedName ?? undefined }, trimmedName, freshlyGenerated)
  await sharedLogin.selectSharedAccount(verifiedPubkey, {
    ...(trimmedName ? { name: trimmedName } : {}),
    syncGlobal: true,
  })
}

export async function createSharedIdentity(displayName: string | null = null): Promise<boolean> {
  const trimmed = assertSafeDisplayName(displayName) ?? undefined
  const account = await sharedLogin.createAccount(trimmed ? { name: trimmed } : {})
  if (!account) return false
  activateSharedAccount(account, trimmed ?? account.name ?? null, true)
  return true
}

export async function loginWithNip07(displayName: string | null = null): Promise<void> {
  const trimmedName = assertSafeDisplayName(displayName)
  // Wait briefly for NIP-07 injection (handles slow extension/mocked environments)
  for (let i = 0; i < 10; i++) {
    if (hasNip07()) break
    await new Promise((r) => setTimeout(r, 200))
  }
  if (!window.nostr) {
    throw new Error('No NIP-07 extension found')
  }

  const signer = new ExtensionSigner(5000)
  const user = await signer.user()

  if (isSharedLoginEnabled()) {
    const account = await sharedLogin.registerExtension(
      { pubkey: user.pubkey, ...(trimmedName ? { name: trimmedName } : {}) },
      trimmedName ? { name: trimmedName } : undefined,
    )
    if (account) {
      activateSharedAccount(account, trimmedName ?? account.name ?? null, false)
      return
    }
  }

  // Set signer on existing NostrClient instance
  client.runtime.setAccount(user.pubkey)
  client.signer = signer

  identity.set({
    pubkey: user.pubkey,
    signer,
    displayName: trimmedName,
    isNip07: true,
    isSharedLogin: false,
    isLinkedDevice: false,
  })

  // Save marker to remember NIP-07 login
  saveIdentity('nip07')
  if (isSharedLoginEnabled()) {
    sharedLogin.selectLocalAccount(user.pubkey)
  }
}

export async function loginLinkedDevice(
  ownerPubkey: string,
  displayName: string | null = null,
  persistSelection = true,
): Promise<void> {
  client.runtime.setAccount(ownerPubkey)
  client.signer = undefined

  identity.set({
    pubkey: ownerPubkey,
    signer: undefined,
    displayName,
    isNip07: false,
    isSharedLogin: false,
    isLinkedDevice: true,
  })

  saveLinkedIdentity(ownerPubkey)
  if (persistSelection && isSharedLoginEnabled()) {
    sharedLogin.selectLocalAccount(ownerPubkey)
  }
}

export async function autoLogin(displayName: string | null = null): Promise<boolean> {
  initSharedLoginFlag()
  // Check for stored identity (user's own identity, NOT from URL hash)
  // URL hash contains meeting nsec, not user identity
  const storedValue = loadStoredIdentity()
  if (storedValue) {
    if (storedValue.startsWith(SHARED_IDENTITY_PREFIX)) {
      const ownerPubkey = storedValue.slice(SHARED_IDENTITY_PREFIX.length).trim().toLowerCase()
      if (!ownerPubkey || !/^[0-9a-f]{64}$/.test(ownerPubkey)) {
        clearStoredIdentity()
        return false
      }
      if (!isSharedLoginEnabled()) {
        return false
      }
      const startupEpoch = sharedLogin.getUserEpoch()
      const resolution = await sharedLogin.resolveStartupSession({
        currentAccountKind: 'shared',
        currentPubkey: ownerPubkey,
      })
      if (resolution.action === 'activate') {
        activateSharedAccount(
          resolution.account,
          displayName ?? resolution.account.name ?? resolveLocalProfileName(resolution.account.pubkey),
          false,
        )
        return true
      }
      if (resolution.action === 'sign_out') {
        client.runtime.setAccount()
        client.signer = undefined
        identity.set(null)
        clearStoredIdentity()
        clearLocalProfile()
        return false
      }
      if (sharedLogin.getUserEpoch() !== startupEpoch) {
        return false
      }
      if (resolution.unavailable) {
        const selection = sharedLogin.readSelection()
        const cachedName = selection?.kind === 'shared' && selection.pubkey === ownerPubkey
          ? selection.name
          : undefined
        activateSharedAccount(
          { pubkey: ownerPubkey, ...(cachedName ? { name: cachedName } : {}) },
          displayName ?? cachedName ?? resolveLocalProfileName(ownerPubkey),
          false,
        )
        return true
      }
      const kept = resolution.accounts.find((account) => account.pubkey === ownerPubkey)
      if (kept && sharedLogin.readSelection()?.kind === 'shared') {
        activateSharedAccount(kept, displayName ?? kept.name ?? resolveLocalProfileName(kept.pubkey), false)
        return true
      }
      return false
    }

    if (storedValue.startsWith(LINKED_IDENTITY_PREFIX)) {
      const ownerPubkey = storedValue.slice(LINKED_IDENTITY_PREFIX.length)
      if (ownerPubkey && ownerPubkey.length === 64) {
        await loginLinkedDevice(ownerPubkey, displayName ?? resolveLocalProfileName(ownerPubkey), false)
        return true
      }
      return false
    }

    const fallbackName = displayName ?? getLocalProfile()?.display_name ?? getLocalProfile()?.name ?? null
    if (storedValue === 'nip07') {
      // Wait for NIP-07 extension to inject window.nostr
      for (let i = 0; i < 10; i++) {
        if (hasNip07()) break
        await new Promise((r) => setTimeout(r, 200))
      }
      if (hasNip07()) {
        try {
          await activateLocalNip07(fallbackName, false)
          return true
        } catch {
          return false
        }
      }
      return false
    } else {
      // It's a local privkey
      try {
        await activateLocalPrivkey(storedValue, fallbackName, false, false)
        return true
      } catch {
        return false
      }
    }
  }

  if (isSharedLoginEnabled()) {
    const resolution = await sharedLogin.resolveStartupSession({ currentAccountKind: 'none' })
    if (resolution.action === 'activate') {
      activateSharedAccount(
        resolution.account,
        displayName ?? resolution.account.name ?? resolveLocalProfileName(resolution.account.pubkey),
        false,
      )
      return true
    }
  }

  return false
}

export async function logout(options: { localOnly?: boolean } = {}): Promise<void> {
  const currentIdentity = get(identity)
  const storedIdentity = loadStoredIdentity()
  const wasSharedLogin = currentIdentity
    ? Boolean(currentIdentity.isSharedLogin)
    : Boolean(storedIdentity?.startsWith(SHARED_IDENTITY_PREFIX))

  client.runtime.setAccount()
  client.signer = undefined
  identity.set(null)
  clearStoredIdentity()
  clearLocalProfile()
  if (isSharedLoginEnabled()) {
    await sharedLogin.signOut({ localOnly: options.localOnly || !wasSharedLogin })
  }
}

type ProfileEdit = { name?: string; picture?: string; baseProfile?: Profile }
let profileWriter: Promise<unknown> = Promise.resolve()

export function updateOwnProfile(input: ProfileEdit): Promise<Profile> {
  const account = get(identity)
  const next = profileWriter.then(() => {
    if (get(identity)?.signer !== account?.signer) throw new Error('Account changed')
    return saveProfileEdit(input, account)
  })
  profileWriter = next.catch(() => {})
  return next
}

async function saveProfileEdit(input: ProfileEdit, currentIdentity: Identity | null): Promise<Profile> {
  if (!currentIdentity) {
    throw new Error('Not logged in')
  }

  const name = input.name?.trim()
  const picture = input.picture?.trim()

  if (input.name !== undefined && !name) {
    throw new Error('Name cannot be empty')
  }
  if (name && containsSecretKey(name)) {
    throw new Error(SECRET_KEY_NAME_ERROR)
  }
  if (input.picture !== undefined && !picture) {
    throw new Error('Picture URL cannot be empty')
  }
  if (input.name === undefined && input.picture === undefined) {
    throw new Error('No profile changes provided')
  }

  const { pubkey, signer } = currentIdentity
  if (!signer) throw new Error('Edit your profile on your main device')
  const filter = [{ kinds: [0], authors: [pubkey], limit: 1 }]
  const [local, cached, remote] = await Promise.all([
    signedProfileHeads(pubkey, new Set([pubkey])),
    client.runtime.query(filter, { cache: 'cache-only' }),
    client.runtime.query(filter, { cache: 'network-only' }),
  ])
  const candidates = [...local, ...cached.events, ...remote.events]
    .filter(event => event.pubkey === pubkey && event.kind === 0)
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
  const head = candidates[0] ? verifiedProfileEvent(candidates[0]) : null
  if ((candidates.length && !head) || (!head && (!remote.complete || remote.reason !== 'eose' || !remote.sources.length))) {
    throw new Error('Could not read your full public profile. Try again once a relay is available.')
  }
  const shown = input.baseProfile
  if (shown?.eventId && shown.pubkey === pubkey && shown.eventId !== head?.id) {
    if (!head || (shown.eventCreatedAt ?? 0) > head.created_at ||
        (shown.eventCreatedAt === head.created_at && shown.eventId < head.id)) {
      throw new Error('Your latest public profile is missing. Refresh your profile and try again.')
    }
    const latest = JSON.parse(head.content)
    if ((name && ((shown.name ?? '') !== (latest.name ?? '') ||
          (shown.display_name ?? shown.name ?? '') !== (latest.display_name ?? latest.name ?? ''))) ||
        (picture && (shown.picture ?? '') !== (latest.picture ?? ''))) {
      await observeSignedProfile(head)
      throw new Error('This field changed elsewhere. Review the latest profile and save again.')
    }
  }

  const patch = { ...(name && { name, display_name: name }), ...(picture && { picture }) }
  const event = new AppEvent(client, buildProfileDraft(head ?? null, patch))
  if (get(identity)?.signer !== signer || (await signer.user()).pubkey !== pubkey) throw new Error('Account changed')
  await event.sign(signer)
  if (event.pubkey !== pubkey || !verifiedProfileEvent(event.rawEvent())) {
    throw new Error('This signed profile exceeds the supported size or is invalid.')
  }
  const [newest] = await signedProfileHeads(pubkey, new Set([pubkey]))
  if (get(identity)?.signer !== signer) throw new Error('Account changed')
  if (newest && (!head || newest.created_at > head.created_at ||
      newest.created_at === head.created_at && newest.id < head.id)) {
    throw new Error('Your profile changed while signing. Review it and save again.')
  }
  await event.publish()
  if (get(identity)?.signer !== signer) throw new Error('Account changed')
  const updatedProfile = await observeSignedProfile(event.rawEvent(), true)
  if (!updatedProfile) throw new Error('Could not save your signed profile on this device.')
  identity.update(value => value?.pubkey === pubkey
    ? { ...value, displayName: updatedProfile.display_name || updatedProfile.name || null } : value)
  if (get(identity)?.isSharedLogin && name && isSharedLoginEnabled()) {
    void getSharedLoginClient().updateAccountMetadata(pubkey, { name }).catch(() => undefined)
  }

  return updatedProfile
}

let blossomListWriter: Promise<unknown> = Promise.resolve()

/**
 * Merge-safely publish the signed-in owner's public HTTPS write Blossom servers
 * to their BUD-03 kind 10063 list, preserving any existing published servers.
 * Only owner-signed accounts may publish kind 10063 (linked devices are rejected).
 */
export function publishOwnBlossomServerList(additions?: readonly string[]): Promise<BlossomPublishResult> {
  const account = get(identity)
  const next = blossomListWriter.then(() => {
    if (!account || get(identity)?.signer !== account.signer || get(identity)?.pubkey !== account.pubkey) {
      throw new Error('Account changed')
    }
    return publishOwnBlossomServerListWithDeps({
      pubkey: account.pubkey,
      isLinkedDevice: account.isLinkedDevice,
      hasOwnerSigner: Boolean(account.signer && !account.isLinkedDevice),
      additions,
      isStillCurrent: () => {
        const latest = get(identity)
        return Boolean(latest && latest.pubkey === account.pubkey && latest.signer === account.signer && !latest.isLinkedDevice)
      },
      queryEvents: (filters, options) => client.runtime.query(filters, options),
      signAndPublish: async (template) => {
        const signer = account.signer
        if (!signer || account.isLinkedDevice) {
          throw new Error('Manage file servers on your main device')
        }
        const active = get(identity)
        if (!active || active.signer !== signer || (await signer.user()).pubkey !== account.pubkey) {
          throw new Error('Account changed')
        }
        const event = new AppEvent(client, template)
        await event.sign(signer)
        if (event.pubkey !== account.pubkey) {
          throw new Error('Account changed')
        }
        await event.publish({ requireAck: true, queue: false })
        return event.rawEvent()
      },
    })
  })
  blossomListWriter = next.catch(() => {})
  return next
}

export function hasNip07(): boolean {
  return typeof window !== 'undefined' && !!window.nostr
}

export function hasNip44Support(): boolean {
  if (get(identity)?.isSharedLogin) return true
  return (
    typeof window !== 'undefined' &&
    typeof window.nostr?.nip44?.encrypt === 'function' &&
    typeof window.nostr?.nip44?.decrypt === 'function'
  )
}

// Get the private key hex from current identity (only works for non-NIP07/non-shared local key)
export function getPrivkeyHex(): string | null {
  const currentIdentity = get(identity)
  if (!currentIdentity || currentIdentity.isNip07 || currentIdentity.isSharedLogin || !currentIdentity.signer) return null

  const signer = currentIdentity.signer as SecretKeySigner
  return signer.privateKey || null
}

export function getPrivkeyBytes(): Uint8Array | null {
  const hex = getPrivkeyHex()
  if (!hex) return null
  return hexToBytes(hex)
}

export function getPubkey(): string | null {
  const currentIdentity = get(identity)
  if (!currentIdentity) return null
  return currentIdentity.pubkey
}

export function isNip07Login(): boolean {
  const currentIdentity = get(identity)
  return currentIdentity?.isNip07 ?? false
}

export function isLinkedDeviceLogin(): boolean {
  const currentIdentity = get(identity)
  return currentIdentity?.isLinkedDevice ?? false
}

export function getSharedLoginSigner(): SharedLoginSigner | null {
  const currentIdentity = get(identity)
  if (!currentIdentity?.isSharedLogin || !currentIdentity.signer) return null
  return currentIdentity.signer as SharedLoginSigner
}

// Window.nostr type is provided by nostr-tools/nip07
// We just need to declare it exists on window for TypeScript
declare const window: Window & { nostr?: import('nostr-tools/nip07').WindowNostr }
