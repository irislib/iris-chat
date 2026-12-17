import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import type { NostrEvent, NostrFilter, RuntimeSubscribeOptions, RuntimeSubscriptionHandlers } from 'nostr-pubsub'
import {
  BLOSSOM_SERVER_LIST_KIND,
  DEFAULT_BLOSSOM_SERVERS,
  MAX_ATTACHMENT_WRITE_SERVERS,
  MAX_BLOSSOM_DISCOVERED_SERVERS,
  blossomServerUsage,
  blossomSettings,
  clearOwnBlossomCache,
  configureOwnBlossomRuntime,
  getEffectiveBlossomServers,
  getEffectiveBlossomWriteUrls,
  isNewerReplaceableBlossomEvent,
  observeOwnBlossomEvent,
  ownBlossomDiscovery,
  parseOwnBlossomServerListEvent,
  publishOwnBlossomServerListWithDeps,
  recordBlossomServerOutcome,
  resetBlossomSettings,
  resolveEffectiveBlossomServers,
  resolveEffectiveBlossomWriteUrls,
  setDiscoverOwnBlossomServers,
  setOwnBlossomAccount,
} from './blossomServers'
import { isPublicRelayKind } from './publicRelayRouting'

const ALICE = 'a'.repeat(64)
const BOB = 'b'.repeat(64)

function makeKind10063(
  pubkey: string,
  urls: string[],
  overrides: Partial<NostrEvent> = {},
): NostrEvent {
  return {
    id: overrides.id ?? '1'.repeat(64),
    pubkey,
    kind: BLOSSOM_SERVER_LIST_KIND,
    created_at: overrides.created_at ?? 1_700_000_000,
    tags: overrides.tags ?? urls.map((url) => ['server', url]),
    content: overrides.content ?? '',
    sig: overrides.sig ?? 'f'.repeat(128),
  }
}

interface FakeSub {
  filters: NostrFilter[]
  handlers: RuntimeSubscriptionHandlers
  options?: RuntimeSubscribeOptions
  closed: boolean
}

function createFakeRuntime() {
  const subs: FakeSub[] = []
  return {
    subs,
    subscribe(
      filters: NostrFilter[],
      handlers: RuntimeSubscriptionHandlers,
      options?: RuntimeSubscribeOptions,
    ) {
      const sub: FakeSub = { filters, handlers, options, closed: false }
      subs.push(sub)
      return {
        close() {
          sub.closed = true
        },
      }
    },
  }
}

beforeEach(() => {
  localStorage.clear()
  configureOwnBlossomRuntime(null)
  setOwnBlossomAccount(null)
  resetBlossomSettings()
})

afterEach(() => {
  configureOwnBlossomRuntime(null)
  setOwnBlossomAccount(null)
  clearOwnBlossomCache(ALICE)
  clearOwnBlossomCache(BOB)
  resetBlossomSettings()
})

describe('BUD-03 kind 10063 parsing, sanitization, and replaceable ordering', () => {
  it('sanitizes public HTTPS URLs, deduplicates, strips trailing slashes, and caps at 6', () => {
    const event = makeKind10063(ALICE, [
      'https://blossom.one.example/',
      'https://blossom.one.example///',
      'http://insecure.example.com',
      'https://localhost:3000',
      'https://127.0.0.1/files',
      'https://[::1]/files',
      'https://10.0.0.1/files',
      'https://192.168.1.5/files',
      'https://172.16.0.9/files',
      'https://169.254.169.254/latest',
      'https://printer.local',
      'https://service.internal',
      'https://intranet',
      'https://user:pass@blossom.cred.example',
      'https://blossom.query.example?token=1',
      'https://blossom.frag.example#hash',
      `https://blossom.long.example/${'a'.repeat(2100)}`,
      'https://blossom.two.example/media/',
      'https://blossom.three.example',
      'https://blossom.four.example',
      'https://blossom.five.example',
      'https://blossom.six.example',
      'https://blossom.seven.example',
    ])

    const parsed = parseOwnBlossomServerListEvent(event, ALICE)
    expect(parsed).toEqual([
      'https://blossom.one.example',
      'https://blossom.two.example/media',
      'https://blossom.three.example',
      'https://blossom.four.example',
      'https://blossom.five.example',
      'https://blossom.six.example',
    ])
    expect(parsed).toHaveLength(MAX_BLOSSOM_DISCOVERED_SERVERS)
  })

  it('rejects wrong kind, mismatched pubkey, or invalid created_at, and accepts an empty server list', () => {
    expect(parseOwnBlossomServerListEvent(makeKind10063(BOB, ['https://b.example']), ALICE)).toBeNull()
    expect(parseOwnBlossomServerListEvent({ ...makeKind10063(ALICE, ['https://a.example']), kind: 10002 }, ALICE)).toBeNull()
    expect(parseOwnBlossomServerListEvent({ ...makeKind10063(ALICE, ['https://a.example']), created_at: -1 }, ALICE)).toBeNull()
    expect(parseOwnBlossomServerListEvent(makeKind10063(ALICE, []), ALICE)).toEqual([])
  })

  it('orders replaceable events by created_at descending then event id ascending', () => {
    const base = { createdAt: 1000, id: '5'.repeat(64) }
    expect(isNewerReplaceableBlossomEvent({ created_at: 1001, id: '9'.repeat(64) }, base)).toBe(true)
    expect(isNewerReplaceableBlossomEvent({ created_at: 999, id: '0'.repeat(64) }, base)).toBe(false)
    expect(isNewerReplaceableBlossomEvent({ created_at: 1000, id: '4'.repeat(64) }, base)).toBe(true)
    expect(isNewerReplaceableBlossomEvent({ created_at: 1000, id: '5'.repeat(64) }, base)).toBe(false)
    expect(isNewerReplaceableBlossomEvent({ created_at: 1000, id: '6'.repeat(64) }, base)).toBe(false)
  })

  it('routes kind 10063 as a public relay kind without affecting private kinds', () => {
    expect(isPublicRelayKind(BLOSSOM_SERVER_LIST_KIND)).toBe(true)
    expect(isPublicRelayKind(1059)).toBe(false)
    expect(isPublicRelayKind(1060)).toBe(false)
    expect(isPublicRelayKind(30078)).toBe(false)
    expect(isPublicRelayKind(37368)).toBe(false)
  })
})

describe('effective server merging and default immutability', () => {
  it('merges discovered servers without mutating defaults or promoting read-only cdn.iris.to to write', () => {
    const snapshot = DEFAULT_BLOSSOM_SERVERS.map((server) => ({ ...server }))
    const merged = resolveEffectiveBlossomServers([
      'https://upload.iris.to/',
      'https://cdn.iris.to',
      'https://blossom.alice.example/',
      'http://127.0.0.1:9000',
    ])

    expect(merged).toEqual([
      { url: 'https://upload.iris.to', write: true, read: false },
      { url: 'https://cdn.iris.to', write: false, read: true },
      { url: 'https://blossom.alice.example', write: true, read: true },
    ])
    expect(resolveEffectiveBlossomWriteUrls([
      'https://cdn.iris.to',
      'https://blossom.alice.example',
    ])).toEqual(['https://upload.iris.to', 'https://blossom.alice.example'])
    expect(DEFAULT_BLOSSOM_SERVERS).toEqual(snapshot)
  })

  it('respects discoverOwnBlossomServers=false opt-out and enforces MAX_ATTACHMENT_WRITE_SERVERS', () => {
    expect(
      resolveEffectiveBlossomServers(['https://blossom.alice.example'], { discoverOwnBlossomServers: false }),
    ).toEqual([
      { url: 'https://upload.iris.to', write: true, read: false },
      { url: 'https://cdn.iris.to', write: false, read: true },
    ])

    const many = Array.from({ length: 12 }, (_, idx) => `https://s${idx}.example.com`)
    const writes = resolveEffectiveBlossomWriteUrls(many)
    expect(writes[0]).toBe('https://upload.iris.to')
    expect(writes.length).toBeLessThanOrEqual(MAX_ATTACHMENT_WRITE_SERVERS)
    expect(writes.length).toBe(1 + MAX_BLOSSOM_DISCOVERED_SERVERS)
  })
})

describe('SWR discovery lifecycle, opt-out, account switch, and logout reset', () => {
  it('hydrates SWR cache synchronously, revalidates via Nostr, enforces replaceable order, and resets on switch/logout', () => {
    const runtime = createFakeRuntime()
    configureOwnBlossomRuntime(runtime)

    setOwnBlossomAccount(ALICE)
    expect(runtime.subs).toHaveLength(1)
    expect(runtime.subs[0]!.filters).toEqual([{ kinds: [10063], authors: [ALICE], limit: 10 }])
    expect(runtime.subs[0]!.options).toEqual({ cache: 'cache-first', sources: [] })
    expect(get(ownBlossomDiscovery).loading).toBe(true)

    // Initial event arrives.
    runtime.subs[0]!.handlers.onEvent(
      makeKind10063(ALICE, ['https://one.example/', 'http://localhost:8080'], { created_at: 200, id: 'b'.repeat(64) }),
      { source: 'relay', cached: false },
    )
    expect(get(ownBlossomDiscovery).servers).toEqual(['https://one.example'])
    expect(getEffectiveBlossomWriteUrls()).toEqual(['https://upload.iris.to', 'https://one.example'])

    // Older event is ignored.
    runtime.subs[0]!.handlers.onEvent(
      makeKind10063(ALICE, ['https://stale.example'], { created_at: 100, id: 'a'.repeat(64) }),
      { source: 'relay', cached: false },
    )
    expect(get(ownBlossomDiscovery).servers).toEqual(['https://one.example'])

    // Newer replaceable update replaces list and EOSE finishes loading.
    runtime.subs[0]!.handlers.onEvent(
      makeKind10063(ALICE, ['https://two.example', 'https://three.example'], { created_at: 300, id: 'c'.repeat(64) }),
      { source: 'relay', cached: false },
    )
    runtime.subs[0]!.handlers.onEose?.({ complete: true, reason: 'eose', sources: [] })
    expect(get(ownBlossomDiscovery)).toMatchObject({
      pubkey: ALICE,
      servers: ['https://two.example', 'https://three.example'],
      loading: false,
      revalidated: true,
    })

    recordBlossomServerOutcome(ALICE, 'https://two.example', { operation: 'write', ok: true, bytes: 128 })
    expect(get(blossomServerUsage)['https://two.example']?.uploaded).toBe(1)

    // Switch to BOB: ALICE subscription closes, state & usage reset immediately, late ALICE event ignored.
    setOwnBlossomAccount(BOB)
    expect(runtime.subs[0]!.closed).toBe(true)
    expect(runtime.subs).toHaveLength(2)
    expect(get(ownBlossomDiscovery).pubkey).toBe(BOB)
    expect(get(ownBlossomDiscovery).servers).toEqual([])
    expect(get(blossomServerUsage)).toEqual({})
    expect(getEffectiveBlossomWriteUrls()).toEqual(['https://upload.iris.to'])

    runtime.subs[0]!.handlers.onEvent(
      makeKind10063(ALICE, ['https://late.example'], { created_at: 999, id: '0'.repeat(64) }),
      { source: 'relay', cached: false },
    )
    expect(get(ownBlossomDiscovery).servers).toEqual([])

    // Switching back to ALICE hydrates SWR cache immediately before network response!
    setOwnBlossomAccount(ALICE)
    expect(get(ownBlossomDiscovery)).toMatchObject({
      pubkey: ALICE,
      servers: ['https://two.example', 'https://three.example'],
      loadedFromCache: true,
      revalidated: false,
    })

    // Logout resets immediately and clears state.
    setOwnBlossomAccount(null)
    expect(runtime.subs[2]!.closed).toBe(true)
    expect(get(ownBlossomDiscovery)).toMatchObject({ pubkey: null, servers: [], latestEvent: null })
    expect(getEffectiveBlossomWriteUrls()).toEqual(['https://upload.iris.to'])

    // Clearing cache prevents re-hydration after explicit sign-out.
    clearOwnBlossomCache(ALICE)
    setOwnBlossomAccount(ALICE)
    expect(get(ownBlossomDiscovery).servers).toEqual([])
    expect(get(ownBlossomDiscovery).loadedFromCache).toBe(false)
  })

  it('honors opt-out toggle immediately and restarts revalidation when re-enabled', () => {
    const runtime = createFakeRuntime()
    configureOwnBlossomRuntime(runtime)
    setOwnBlossomAccount(ALICE)
    observeOwnBlossomEvent(makeKind10063(ALICE, ['https://alice.example'], { created_at: 500 }))

    expect(get(blossomSettings).discoverOwnBlossomServers).toBe(true)
    expect(getEffectiveBlossomServers().map((s) => s.url)).toContain('https://alice.example')

    // Opt out: active subscription closes and effective servers revert to defaults only.
    setDiscoverOwnBlossomServers(false)
    expect(runtime.subs[0]!.closed).toBe(true)
    expect(getEffectiveBlossomServers()).toEqual([
      { url: 'https://upload.iris.to', write: true, read: false },
      { url: 'https://cdn.iris.to', write: false, read: true },
    ])
    expect(getEffectiveBlossomWriteUrls()).toEqual(['https://upload.iris.to'])

    // Re-enable: starts fresh subscription and immediately re-enables discovered server.
    setDiscoverOwnBlossomServers(true)
    expect(runtime.subs).toHaveLength(2)
    expect(getEffectiveBlossomWriteUrls()).toEqual(['https://upload.iris.to', 'https://alice.example'])
  })
})

describe('merge-safe kind 10063 publishing and linked-device guard', () => {
  it('refuses kind 10063 publication on linked devices or without owner signer', async () => {
    const queryEvents = vi.fn()
    const signAndPublish = vi.fn()

    await expect(publishOwnBlossomServerListWithDeps({
      pubkey: ALICE,
      isLinkedDevice: true,
      hasOwnerSigner: false,
      queryEvents,
      signAndPublish,
      isStillCurrent: () => true,
    })).rejects.toThrow('main device')

    await expect(publishOwnBlossomServerListWithDeps({
      pubkey: ALICE,
      isLinkedDevice: false,
      hasOwnerSigner: false,
      queryEvents,
      signAndPublish,
      isStillCurrent: () => true,
    })).rejects.toThrow('main device')

    expect(queryEvents).not.toHaveBeenCalled()
    expect(signAndPublish).not.toHaveBeenCalled()
  })

  it('refuses to publish when offline so an existing kind 10063 list cannot be clobbered', async () => {
    const signAndPublish = vi.fn()
    await expect(publishOwnBlossomServerListWithDeps({
      pubkey: ALICE,
      isLinkedDevice: false,
      hasOwnerSigner: true,
      queryEvents: async (_filters, opts) => ({
        events: [],
        complete: opts.cache === 'cache-only',
        reason: opts.cache === 'cache-only' ? 'cache' : 'timeout',
        sources: [],
      }),
      signAndPublish,
      isStillCurrent: () => true,
    })).rejects.toThrow('relay is available')

    expect(signAndPublish).not.toHaveBeenCalled()
  })

  it('merge-safely preserves all existing servers (even > 6), bumps created_at monotonically, and updates SWR state', async () => {
    setOwnBlossomAccount(ALICE)
    const existingServers = [
      'https://s1.example.com',
      'https://s2.example.com',
      'https://s3.example.com',
      'https://s4.example.com',
      'https://s5.example.com',
      'https://s6.example.com',
      'https://s7.example.com',
    ]
    const futureCreatedAt = Math.floor(Date.now() / 1000) + 120
    const existingEvent = makeKind10063(ALICE, existingServers, { created_at: futureCreatedAt })

    let publishedTemplate: ReturnType<typeof import('@iris/svelte-ui/blossomServersSettings').buildBlossomServerListTemplate> | undefined
    const result = await publishOwnBlossomServerListWithDeps({
      pubkey: ALICE,
      isLinkedDevice: false,
      hasOwnerSigner: true,
      queryEvents: async (_filters, opts) => ({
        events: opts.cache === 'network-only' ? [existingEvent] : [],
        complete: true,
        reason: opts.cache === 'cache-only' ? 'cache' : 'eose',
        sources: opts.cache === 'network-only' ? [{ id: 'wss://relay.example' }] : [],
      }),
      signAndPublish: async (template) => {
        publishedTemplate = template
        return {
          ...template,
          id: '2'.repeat(64),
          pubkey: ALICE,
          sig: 'e'.repeat(128),
        }
      },
      isStillCurrent: () => true,
    })

    expect(result.servers).toEqual([...existingServers, 'https://upload.iris.to'])
    expect(result.preservedExistingCount).toBe(7)
    expect(publishedTemplate?.kind).toBe(10063)
    expect(publishedTemplate?.created_at).toBe(futureCreatedAt + 1)
    expect(publishedTemplate?.tags).toContainEqual(['server', 'https://upload.iris.to'])
    expect(publishedTemplate?.tags).toContainEqual(['server', 'https://s7.example.com'])
    // Discovery caps live fan-out at MAX_BLOSSOM_DISCOVERED_SERVERS (6) while preserving full published list.
    expect(get(ownBlossomDiscovery).servers).toEqual(existingServers.slice(0, MAX_BLOSSOM_DISCOVERED_SERVERS))
  })
})
