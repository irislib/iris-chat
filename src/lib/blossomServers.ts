/**
 * Own BUD-03 (kind 10063) Blossom server discovery, opt-out, merge, and session diagnostics.
 *
 * - Discovers the signed-in user's own kind 10063 Blossom server list using SWR
 *   (immediate sanitized localStorage hydration + non-blocking cache-first Nostr subscription).
 * - Strictly sanitizes discovered URLs to public HTTPS only (no credentials, query, fragment,
 *   private/loopback/local hosts, or oversized URLs).
 * - Respects the user's `discoverOwnBlossomServers` opt-out preference (default: true).
 * - Never mutates `DEFAULT_BLOSSOM_SERVERS`.
 * - Resets immediately on account switch or logout.
 */

import { writable, derived, get } from 'svelte/store'
import {
  BLOSSOM_SERVER_LIST_KIND,
  MAX_BLOSSOM_DISCOVERED_SERVERS,
  buildBlossomServerListTemplate,
  formatBlossomHostLabel,
  getPublishableWriteBlossomUrls,
  mergeBlossomServersForPublish,
  sanitizePublishableBlossomUrl,
  type BlossomPublishResult,
  type BlossomServerItem,
  type BlossomServerUsage,
  type SanitizeBlossomUrlOptions,
} from '@iris/svelte-ui/blossomServersSettings'
import type { NostrEvent, NostrFilter, RuntimeSubscribeOptions, RuntimeSubscriptionHandlers } from 'nostr-pubsub'
import { createPersistedSettings } from './createSettings'

export {
  BLOSSOM_SERVER_LIST_KIND,
  MAX_BLOSSOM_DISCOVERED_SERVERS,
  buildBlossomServerListTemplate,
  formatBlossomHostLabel,
  getPublishableWriteBlossomUrls,
  mergeBlossomServersForPublish,
  sanitizePublishableBlossomUrl,
}

export interface BlossomServerConfig extends BlossomServerItem {
  url: string
  read: boolean
  write: boolean
}

/** Default Blossom servers. Never mutate this list or its entries. */
export const DEFAULT_BLOSSOM_SERVERS: readonly BlossomServerConfig[] = Object.freeze([
  Object.freeze({ url: 'https://upload.iris.to', write: true, read: false }),
  Object.freeze({ url: 'https://cdn.iris.to', write: false, read: true }),
])

/** Matches AttachmentStore.begin() server limit. */
export const MAX_ATTACHMENT_WRITE_SERVERS = 8
const MAX_BLOSSOM_URL_LENGTH = 2048
const OWN_BLOSSOM_CACHE_PREFIX = 'iris-chat-own-blossom:v1:'
const HEX_PUBKEY_RE = /^[a-f0-9]{64}$/

export interface BlossomSettings extends Record<string, unknown> {
  discoverOwnBlossomServers: boolean
}

const {
  store: blossomSettingsStore,
  update: updateBlossomSettings,
  reset: resetBlossomSettingsStore,
} = createPersistedSettings<BlossomSettings>(
  'iris-chat-blossom-settings',
  { discoverOwnBlossomServers: true },
  (parsed) => ({
    discoverOwnBlossomServers: parsed.discoverOwnBlossomServers !== false,
  }),
)

export const blossomSettings = blossomSettingsStore

export interface OwnBlossomEventMeta {
  createdAt: number
  id: string
}

export interface OwnBlossomDiscoveryState {
  pubkey: string | null
  servers: string[]
  latestEvent: OwnBlossomEventMeta | null
  loading: boolean
  loadedFromCache: boolean
  revalidated: boolean
}

export interface OwnBlossomRuntimeLike {
  subscribe: (
    filters: NostrFilter[],
    handlers: RuntimeSubscriptionHandlers,
    options?: RuntimeSubscribeOptions,
  ) => { close(): void }
}

const EMPTY_DISCOVERY_STATE: OwnBlossomDiscoveryState = Object.freeze({
  pubkey: null,
  servers: [],
  latestEvent: null,
  loading: false,
  loadedFromCache: false,
  revalidated: false,
})

const discoveryStore = writable<OwnBlossomDiscoveryState>({ ...EMPTY_DISCOVERY_STATE, servers: [] })
export const ownBlossomDiscovery = { subscribe: discoveryStore.subscribe }

const usageStore = writable<Record<string, BlossomServerUsage>>({})
export const blossomServerUsage = { subscribe: usageStore.subscribe }

let activeOwner: string | null = null
let activeSubscription: { close(): void } | undefined
let discoveryGeneration = 0
let configuredRuntime: OwnBlossomRuntimeLike | null = null

function normalizePubkey(pubkey: string | null | undefined): string | null {
  if (typeof pubkey !== 'string') return null
  const normalized = pubkey.trim().toLowerCase()
  return HEX_PUBKEY_RE.test(normalized) ? normalized : null
}

function sanitizeBlossomUrl(raw: unknown, options: SanitizeBlossomUrlOptions = {}): string | null {
  const sanitized = sanitizePublishableBlossomUrl(raw, options)
  if (!sanitized || sanitized.length > MAX_BLOSSOM_URL_LENGTH) return null
  return sanitized
}

/**
 * NIP-01 replaceable event ordering: higher created_at wins; on ties, smaller event id wins.
 */
export function isNewerReplaceableBlossomEvent(
  candidate: Pick<NostrEvent, 'created_at' | 'id'>,
  current: OwnBlossomEventMeta | null | undefined,
): boolean {
  const createdAt = typeof candidate.created_at === 'number' && Number.isSafeInteger(candidate.created_at) && candidate.created_at >= 0
    ? candidate.created_at
    : -1
  if (createdAt < 0) return false
  const id = typeof candidate.id === 'string' ? candidate.id : ''
  if (!current) return true
  if (createdAt !== current.createdAt) return createdAt > current.createdAt
  if (!id || !current.id) return false
  return id < current.id
}

/**
 * Parse and strictly sanitize a user's own BUD-03 kind 10063 event.
 * Returns `null` if the event is malformed or does not match `expectedPubkey`;
 * returns `[]` if valid with no usable servers (e.g. user cleared their list).
 */
export function parseOwnBlossomServerListEvent(
  event: Partial<NostrEvent> | null | undefined,
  expectedPubkey: string,
  options: SanitizeBlossomUrlOptions & { maxServers?: number } = {},
): string[] | null {
  const normalizedOwner = normalizePubkey(expectedPubkey)
  if (!normalizedOwner) return null
  if (!event || event.kind !== BLOSSOM_SERVER_LIST_KIND || !Array.isArray(event.tags)) {
    return null
  }
  if (typeof event.pubkey !== 'string' || event.pubkey.trim().toLowerCase() !== normalizedOwner) {
    return null
  }
  if (typeof event.created_at !== 'number' || !Number.isSafeInteger(event.created_at) || event.created_at < 0) {
    return null
  }

  const maxServers = Math.min(
    64,
    Math.max(0, options.maxServers ?? MAX_BLOSSOM_DISCOVERED_SERVERS),
  )
  const urls: string[] = []
  const seen = new Set<string>()
  for (const tag of event.tags) {
    if (!Array.isArray(tag) || tag[0] !== 'server' || typeof tag[1] !== 'string') continue
    const sanitized = sanitizeBlossomUrl(tag[1], options)
    if (!sanitized || seen.has(sanitized)) continue
    seen.add(sanitized)
    urls.push(sanitized)
    if (urls.length >= maxServers) break
  }
  return urls
}

/**
 * Merge immutable default Blossom servers with discovered own kind 10063 servers.
 * - Never mutates `defaults`.
 * - When `discoverOwnBlossomServers` is false, returns fresh copies of `defaults` only.
 * - Existing default entries preserve their read/write roles (so read-only `cdn.iris.to`
 *   is never promoted to a broken write target).
 * - Additional sanitized own servers are appended as `{ read: true, write: true }`.
 */
export function resolveEffectiveBlossomServers(
  discoveredServers: readonly string[],
  options: {
    discoverOwnBlossomServers?: boolean
    defaults?: readonly BlossomServerConfig[]
    allowLoopbackHttp?: boolean
  } = {},
): BlossomServerConfig[] {
  const defaults = options.defaults ?? DEFAULT_BLOSSOM_SERVERS
  const merged: BlossomServerConfig[] = defaults.map((server) => ({
    url: server.url.trim().replace(/\/+$/, ''),
    read: server.read,
    write: server.write,
  }))

  if (options.discoverOwnBlossomServers === false || discoveredServers.length === 0) {
    return merged
  }

  const seen = new Set<string>(merged.map((server) => server.url))
  let writeCount = merged.filter((server) => server.write).length
  let added = 0

  for (const raw of discoveredServers) {
    if (added >= MAX_BLOSSOM_DISCOVERED_SERVERS || writeCount >= MAX_ATTACHMENT_WRITE_SERVERS) break
    const sanitized = sanitizeBlossomUrl(raw, { allowLoopbackHttp: options.allowLoopbackHttp })
    if (!sanitized || seen.has(sanitized)) continue
    seen.add(sanitized)
    merged.push({ url: sanitized, read: true, write: true })
    writeCount += 1
    added += 1
  }

  return merged
}

export function resolveEffectiveBlossomWriteUrls(
  discoveredServers: readonly string[],
  options: {
    discoverOwnBlossomServers?: boolean
    defaults?: readonly BlossomServerConfig[]
    allowLoopbackHttp?: boolean
  } = {},
): string[] {
  return resolveEffectiveBlossomServers(discoveredServers, options)
    .filter((server) => server.write)
    .map((server) => server.url)
    .slice(0, MAX_ATTACHMENT_WRITE_SERVERS)
}

export function getEffectiveBlossomServers(): BlossomServerConfig[] {
  const settings = get(blossomSettings)
  const discovery = get(discoveryStore)
  const discovered = activeOwner && discovery.pubkey === activeOwner ? discovery.servers : []
  return resolveEffectiveBlossomServers(discovered, {
    discoverOwnBlossomServers: settings.discoverOwnBlossomServers,
  })
}

export function getEffectiveBlossomWriteUrls(): string[] {
  return getEffectiveBlossomServers()
    .filter((server) => server.write)
    .map((server) => server.url)
    .slice(0, MAX_ATTACHMENT_WRITE_SERVERS)
}

export const effectiveBlossomServers = derived(
  [blossomSettings, discoveryStore],
  ([$settings, $discovery]) =>
    resolveEffectiveBlossomServers($discovery.pubkey ? $discovery.servers : [], {
      discoverOwnBlossomServers: $settings.discoverOwnBlossomServers,
    }),
)

function cacheKey(pubkey: string): string {
  return `${OWN_BLOSSOM_CACHE_PREFIX}${pubkey}`
}

interface PersistedOwnBlossomCache {
  createdAt: number
  id: string
  servers: string[]
}

function readCachedOwnBlossom(pubkey: string): PersistedOwnBlossomCache | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(cacheKey(pubkey))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    const createdAt = typeof record.createdAt === 'number' && Number.isSafeInteger(record.createdAt) && record.createdAt >= 0
      ? record.createdAt
      : -1
    const id = typeof record.id === 'string' ? record.id : ''
    if (createdAt < 0 || !Array.isArray(record.servers)) return null
    const servers: string[] = []
    const seen = new Set<string>()
    for (const item of record.servers) {
      const sanitized = sanitizeBlossomUrl(item)
      if (!sanitized || seen.has(sanitized)) continue
      seen.add(sanitized)
      servers.push(sanitized)
      if (servers.length >= MAX_BLOSSOM_DISCOVERED_SERVERS) break
    }
    return { createdAt, id, servers }
  } catch {
    return null
  }
}

function writeCachedOwnBlossom(pubkey: string, data: PersistedOwnBlossomCache): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(cacheKey(pubkey), JSON.stringify(data))
  } catch {
    // Storage may be unavailable or full.
  }
}

export function clearOwnBlossomCache(pubkey?: string | null): void {
  const normalized = normalizePubkey(pubkey)
  if (!normalized) return
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.removeItem(cacheKey(normalized))
  } catch {
    // Ignore storage errors.
  }
}

function closeActiveSubscription(): void {
  const existing = activeSubscription
  activeSubscription = undefined
  try {
    existing?.close()
  } catch {
    // Ignore close errors.
  }
}

function startOwnBlossomRevalidation(owner: string, generation: number): void {
  closeActiveSubscription()
  if (!configuredRuntime || typeof configuredRuntime.subscribe !== 'function') {
    return
  }
  if (!get(blossomSettings).discoverOwnBlossomServers) {
    return
  }

  discoveryStore.update((state) => (
    state.pubkey === owner ? { ...state, loading: true } : state
  ))

  try {
    activeSubscription = configuredRuntime.subscribe(
      [{ kinds: [BLOSSOM_SERVER_LIST_KIND], authors: [owner], limit: 10 }],
      {
        onEvent: (event) => {
          if (generation !== discoveryGeneration || activeOwner !== owner) return
          observeOwnBlossomEvent(event)
        },
        onEose: () => {
          if (generation !== discoveryGeneration || activeOwner !== owner) return
          discoveryStore.update((state) => (
            state.pubkey === owner ? { ...state, loading: false, revalidated: true } : state
          ))
        },
        onError: () => {
          if (generation !== discoveryGeneration || activeOwner !== owner) return
          discoveryStore.update((state) => (
            state.pubkey === owner ? { ...state, loading: false } : state
          ))
        },
      },
      { cache: 'cache-first', sources: [] },
    )
  } catch {
    if (generation === discoveryGeneration && activeOwner === owner) {
      discoveryStore.update((state) => (
        state.pubkey === owner ? { ...state, loading: false } : state
      ))
    }
  }
}

/**
 * Wire the Nostr runtime used for own kind 10063 SWR revalidation.
 * Called once by `identity.ts` after creating `NostrClient` (or by tests).
 */
export function configureOwnBlossomRuntime(runtime: OwnBlossomRuntimeLike | null): void {
  configuredRuntime = runtime
  if (activeOwner && get(blossomSettings).discoverOwnBlossomServers) {
    startOwnBlossomRevalidation(activeOwner, discoveryGeneration)
  }
}

/**
 * Observe a signed kind 10063 event for the active account.
 * Enforces NIP-01 replaceable ordering and updates both live state and SWR cache.
 */
export function observeOwnBlossomEvent(
  event: Partial<NostrEvent>,
  options: SanitizeBlossomUrlOptions = {},
): boolean {
  const owner = activeOwner
  if (!owner) return false
  const current = get(discoveryStore)
  if (current.pubkey !== owner) return false
  if (!isNewerReplaceableBlossomEvent(event as Pick<NostrEvent, 'created_at' | 'id'>, current.latestEvent)) {
    return false
  }
  const urls = parseOwnBlossomServerListEvent(event, owner, options)
  if (urls === null) return false

  const meta: OwnBlossomEventMeta = {
    createdAt: event.created_at!,
    id: typeof event.id === 'string' ? event.id : '',
  }
  discoveryStore.set({
    pubkey: owner,
    servers: urls,
    latestEvent: meta,
    loading: current.loading,
    loadedFromCache: current.loadedFromCache,
    revalidated: current.revalidated,
  })
  writeCachedOwnBlossom(owner, { createdAt: meta.createdAt, id: meta.id, servers: urls })
  return true
}

/**
 * Switch the active account for own BUD-03 discovery.
 * Immediately cancels prior subscriptions, resets in-memory discovered servers and diagnostics,
 * hydrates SWR cache for the new account (if any), and starts background revalidation.
 */
export function setOwnBlossomAccount(owner: string | null): void {
  const normalized = normalizePubkey(owner)
  if (normalized === activeOwner && (!normalized || get(discoveryStore).pubkey === normalized)) {
    return
  }

  discoveryGeneration += 1
  const generation = discoveryGeneration
  closeActiveSubscription()
  activeOwner = normalized
  usageStore.set({})

  if (!normalized) {
    discoveryStore.set({ ...EMPTY_DISCOVERY_STATE, servers: [] })
    return
  }

  const cached = readCachedOwnBlossom(normalized)
  discoveryStore.set({
    pubkey: normalized,
    servers: cached ? [...cached.servers] : [],
    latestEvent: cached ? { createdAt: cached.createdAt, id: cached.id } : null,
    loading: false,
    loadedFromCache: cached !== null,
    revalidated: false,
  })

  if (get(blossomSettings).discoverOwnBlossomServers) {
    startOwnBlossomRevalidation(normalized, generation)
  }
}

export function setDiscoverOwnBlossomServers(enabled: boolean): void {
  const next = Boolean(enabled)
  const prev = get(blossomSettings).discoverOwnBlossomServers
  updateBlossomSettings({ discoverOwnBlossomServers: next })
  if (prev === next) return
  if (!next) {
    closeActiveSubscription()
    discoveryStore.update((state) => (state.loading ? { ...state, loading: false } : state))
  } else if (activeOwner) {
    startOwnBlossomRevalidation(activeOwner, discoveryGeneration)
  }
}

export function resetBlossomSettings(): void {
  resetBlossomSettingsStore()
  if (activeOwner && !activeSubscription) {
    startOwnBlossomRevalidation(activeOwner, discoveryGeneration)
  }
}

/** Record per-server session telemetry for diagnostics in Settings. */
export function recordBlossomServerOutcome(
  owner: string,
  serverUrl: string,
  outcome: { operation: 'read' | 'write'; ok: boolean; bytes?: number; error?: string },
): void {
  const normalizedOwner = normalizePubkey(owner)
  if (!normalizedOwner || normalizedOwner !== activeOwner) return
  const normalizedUrl = serverUrl.trim().replace(/\/+$/, '')
  if (!normalizedUrl) return

  usageStore.update((current) => {
    const prev = current[normalizedUrl] ?? {
      url: normalizedUrl,
      bytesSent: 0,
      bytesReceived: 0,
      uploaded: 0,
      failed: 0,
      lastError: null,
    }
    const next: BlossomServerUsage = { ...prev }
    if (outcome.ok) {
      if (outcome.operation === 'write') {
        next.bytesSent = (prev.bytesSent ?? 0) + (outcome.bytes ?? 0)
        next.uploaded = (prev.uploaded ?? 0) + 1
      } else {
        next.bytesReceived = (prev.bytesReceived ?? 0) + (outcome.bytes ?? 0)
      }
      next.lastError = null
    } else {
      next.failed = (prev.failed ?? 0) + 1
      next.lastError = outcome.error?.trim() || 'Request failed'
    }
    return { ...current, [normalizedUrl]: next }
  })
}

/**
 * Format a concise diagnostic error when all Blossom read servers fail.
 */
export function formatBlossomReadError(
  remoteError: unknown,
  serverFailures: ReadonlyMap<string, string>,
): Error {
  if (serverFailures.size > 0) {
    const details = [...serverFailures.entries()]
      .map(([server, reason]) => `${formatBlossomHostLabel(server)}: ${reason}`)
      .join('; ')
    return new Error(`Failed to load file from Blossom servers (${details})`)
  }
  if (remoteError instanceof Error) return remoteError
  return new Error(String(remoteError || 'Failed to load file from Blossom servers'))
}

export function formatBlossomNotFoundError(servers: readonly BlossomServerConfig[]): Error {
  const readHosts = servers
    .filter((server) => server.read !== false)
    .map((server) => formatBlossomHostLabel(server.url))
  if (!readHosts.length) return new Error('File not found')
  return new Error(`File not found (checked ${readHosts.join(', ')})`)
}

export interface PublishOwnBlossomDeps {
  pubkey: string
  isLinkedDevice?: boolean
  hasOwnerSigner: boolean
  queryEvents: (
    filters: NostrFilter[],
    options: { cache: 'cache-only' | 'network-only'; sources: readonly string[] },
  ) => Promise<{ events: NostrEvent[]; complete: boolean; reason: string; sources: readonly { id: string }[] }>
  signAndPublish: (template: ReturnType<typeof buildBlossomServerListTemplate>) => Promise<NostrEvent>
  isStillCurrent: () => boolean
  additions?: readonly string[]
  allowLoopbackHttp?: boolean
}

/**
 * Merge-safe BUD-03 kind 10063 publication for owner-signed accounts.
 * Reads existing remote & cached kind 10063 before publishing so existing servers are preserved.
 * Linked devices are rejected because kind 10063 is an owner-level replaceable event.
 */
export async function publishOwnBlossomServerListWithDeps(
  deps: PublishOwnBlossomDeps,
): Promise<BlossomPublishResult> {
  const owner = normalizePubkey(deps.pubkey)
  if (!owner) throw new Error('Not logged in')
  if (deps.isLinkedDevice || !deps.hasOwnerSigner) {
    throw new Error('Manage file servers on your main device')
  }

  const additions = deps.additions ?? getPublishableWriteBlossomUrls(DEFAULT_BLOSSOM_SERVERS, {
    allowLoopbackHttp: deps.allowLoopbackHttp,
  })
  const filter: NostrFilter[] = [{ kinds: [BLOSSOM_SERVER_LIST_KIND], authors: [owner], limit: 10 }]
  const [cached, remote] = await Promise.all([
    deps.queryEvents(filter, { cache: 'cache-only', sources: [] }),
    deps.queryEvents(filter, { cache: 'network-only', sources: [] }),
  ])
  if (!deps.isStillCurrent()) throw new Error('Account changed')

  const currentState = get(discoveryStore)
  let latestMeta: OwnBlossomEventMeta | null = currentState.pubkey === owner ? currentState.latestEvent : null
  let existingUrls: string[] = currentState.pubkey === owner ? [...currentState.servers] : []

  for (const event of [...cached.events, ...remote.events]) {
    if (!isNewerReplaceableBlossomEvent(event, latestMeta)) continue
    const parsed = parseOwnBlossomServerListEvent(event, owner, {
      allowLoopbackHttp: deps.allowLoopbackHttp,
      maxServers: 64,
    })
    if (parsed === null) continue
    latestMeta = { createdAt: event.created_at, id: event.id }
    existingUrls = parsed
  }

  if (!remote.complete || remote.reason !== 'eose' || remote.sources.length === 0) {
    throw new Error('Could not read your existing Nostr file server list. Try again once a relay is available.')
  }

  const merged = mergeBlossomServersForPublish(existingUrls, additions, {
    allowLoopbackHttp: deps.allowLoopbackHttp,
  })
  if (merged.length === 0) {
    throw new Error('No publishable public HTTPS file servers configured')
  }

  const additionSet = new Set(
    mergeBlossomServersForPublish([], additions, { replace: true, allowLoopbackHttp: deps.allowLoopbackHttp }),
  )
  const preservedExistingCount = existingUrls.filter((url) => !additionSet.has(url)).length

  const template = buildBlossomServerListTemplate(merged, {
    latestExistingCreatedAt: latestMeta?.createdAt,
    allowLoopbackHttp: deps.allowLoopbackHttp,
  })
  const signed = await deps.signAndPublish(template)
  if (!deps.isStillCurrent()) throw new Error('Account changed')

  observeOwnBlossomEvent(signed, { allowLoopbackHttp: deps.allowLoopbackHttp })
  return {
    servers: merged,
    preservedExistingCount,
  }
}
