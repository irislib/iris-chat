import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, nip19, nip44, type EventTemplate } from 'nostr-tools'
import { finalizeEvent } from 'nostr-tools/pure'
import { get } from 'svelte/store'
import {
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
  SharedLoginUnavailableError,
  type SharedLoginAccount,
  type SharedLoginAccountMethod,
  type SharedLoginClient,
  type SharedLoginRemoteSignerSession,
  type SharedLoginSession,
} from '@iris/identity/sharedLogin'

const mockedClientRef: { current: Partial<SharedLoginClient> | null } = { current: null }

vi.mock('@iris/identity/sharedLogin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@iris/identity/sharedLogin')>()
  return {
    ...actual,
    createSharedLoginClient: vi.fn((options) => {
      if (mockedClientRef.current) {
        return mockedClientRef.current as SharedLoginClient
      }
      return actual.createSharedLoginClient(options)
    }),
  }
})

vi.mock('./nostrWorkerClient', () => ({
  NostrWorkerClient: class {
    setAccount = vi.fn()
    setRelays = vi.fn()
    getRelayStats = vi.fn(() => [])
    subscribe = vi.fn(() => ({ close: vi.fn() }))
    query = vi.fn(async () => ({ events: [], complete: true, reason: 'eose', sources: [] }))
    publish = vi.fn(async () => ({ remoteAccepted: true, queued: false, sources: [] }))
  },
}))

import { SharedLoginSigner } from './nostrClient'
import {
  autoLogin,
  createSharedIdentity,
  generateNewIdentity,
  getPrivkeyHex,
  identity,
  loginLinkedDevice,
  loginWithNip07,
  loginWithPrivkey,
  logout,
  saveIdentity,
} from './identity'
import {
  destroySharedLoginClient,
  isSharedLoginEnabled,
  readSharedLoginSelection,
  sharedLogin,
} from './sharedLogin'
import { RemoteSigner } from './remoteSigner'

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    map,
  }
}

function createFakeSharedClient(
  initialAccounts: Array<{ sk: Uint8Array; name?: string; method?: SharedLoginAccountMethod }>,
): Partial<SharedLoginClient> & {
  setSessionState: (status: 'active' | 'signed_out', activePubkey: string | null, updatedAt: number) => void
  addAccount: (entry: { sk: Uint8Array; name?: string; method?: SharedLoginAccountMethod }, updatedAt?: number) => SharedLoginAccount
} {
  const records: Array<{ sk?: Uint8Array; account: SharedLoginAccount }> = initialAccounts.map(({ sk, name, method }) => {
    const pubkey = getPublicKey(sk)
    return {
      sk,
      account: {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: method ?? 'nsec',
        ...(name ? { name } : {}),
        createdAt: Date.now(),
      },
    }
  })

  let status: 'active' | 'signed_out' = records.length > 0 ? 'active' : 'signed_out'
  let activePubkey: string | null = records.at(-1)?.account.pubkey ?? null
  let updatedAt = records.length > 0 ? 1_000 : 0

  const buildSession = (): SharedLoginSession => {
    const accounts = records.map(r => r.account)
    const activeAccount = status === 'active' && activePubkey
      ? accounts.find(a => a.pubkey === activePubkey) ?? null
      : null
    return {
      status: activeAccount ? 'active' : 'signed_out',
      activeAccount,
      accounts,
      updatedAt,
    }
  }

  return {
    origin: 'https://login.iris.to',
    setSessionState(nextStatus, nextActivePubkey, nextUpdatedAt) {
      status = nextStatus
      activePubkey = nextActivePubkey
      updatedAt = nextUpdatedAt
    },
    addAccount({ sk, name, method }, nextUpdatedAt = Date.now()) {
      const pubkey = getPublicKey(sk)
      const account: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: method ?? 'nsec',
        ...(name ? { name } : {}),
        createdAt: nextUpdatedAt,
      }
      records.push({ sk, account })
      status = 'active'
      activePubkey = pubkey
      updatedAt = Math.max(updatedAt + 1, nextUpdatedAt)
      return account
    },
    getSession: vi.fn(async () => buildSession()),
    listAccounts: vi.fn(async () => records.map(r => r.account)),
    createAccount: vi.fn(async (opts?: { name?: string }) => {
      const sk = generateSecretKey()
      const pubkey = getPublicKey(sk)
      const account: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nsec',
        ...(opts?.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      }
      records.push({ sk, account })
      status = 'active'
      activePubkey = pubkey
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return account
    }),
    importNsec: vi.fn(async (rawSecret: string, opts?: { name?: string }) => {
      const decoded = nip19.decode(rawSecret)
      if (decoded.type !== 'nsec') throw new Error('Invalid nsec')
      const sk = decoded.data
      const pubkey = getPublicKey(sk)
      const account: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nsec',
        ...(opts?.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      }
      records.push({ sk, account })
      status = 'active'
      activePubkey = pubkey
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return account
    }),
    importRemoteSignerSession: vi.fn(async (session: SharedLoginRemoteSignerSession, opts?: { name?: string }) => {
      const pubkey = session.pubkey.toLowerCase()
      const account: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'nip46',
        ...(opts?.name ? { name: opts.name } : {}),
        createdAt: Date.now(),
      }
      records.push({ account })
      status = 'active'
      activePubkey = pubkey
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return account
    }),
    registerExtensionAccount: vi.fn(async (input: string | { pubkey: string; name?: string }, opts?: { name?: string }) => {
      const pubkey = (typeof input === 'string' ? input : input.pubkey).toLowerCase()
      const name = opts?.name ?? (typeof input === 'object' ? input.name : undefined)
      const account: SharedLoginAccount = {
        pubkey,
        npub: nip19.npubEncode(pubkey),
        method: 'extension',
        ...(name ? { name } : {}),
        createdAt: Date.now(),
      }
      records.push({ account })
      status = 'active'
      activePubkey = pubkey
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return account
    }),
    setActiveAccount: vi.fn(async (pubkey: string) => {
      status = 'active'
      activePubkey = pubkey.toLowerCase()
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return buildSession()
    }),
    signOut: vi.fn(async () => {
      status = 'signed_out'
      activePubkey = null
      updatedAt = Math.max(updatedAt + 1, Date.now())
      return buildSession()
    }),
    removeAccount: vi.fn(async (pubkey: string) => {
      const normalized = pubkey.toLowerCase()
      const index = records.findIndex(r => r.account.pubkey === normalized)
      if (index === -1) return { removed: false, session: buildSession() }
      records.splice(index, 1)
      if (activePubkey === normalized) {
        const fallback = records.at(-1)?.account.pubkey ?? null
        activePubkey = fallback
        status = fallback ? 'active' : 'signed_out'
        updatedAt = Math.max(updatedAt + 1, Date.now())
      }
      return { removed: true, session: buildSession() }
    }),
    getPublicKey: vi.fn(async (expected: string) => {
      const found = records.find(r => r.account.pubkey === expected.toLowerCase())
      if (!found) throw new Error('Account not found')
      return found.account.pubkey
    }),
    createEventSigner: vi.fn((expected: string) => {
      const found = records.find(r => r.account.pubkey === expected.toLowerCase())
      if (!found) throw new Error('Account not found')
      return {
        method: 'custom' as const,
        getPublicKey: async () => found.account.pubkey,
        signEvent: async (draft: EventTemplate) => {
          if (!found.sk) throw new Error('Mock signer has no sk')
          return finalizeEvent(draft, found.sk)
        },
        nip44Encrypt: async (peer: string, text: string) => {
          if (!found.sk) throw new Error('Mock signer has no sk')
          return nip44.v2.encrypt(text, nip44.v2.utils.getConversationKey(found.sk, peer))
        },
        nip44Decrypt: async (peer: string, text: string) => {
          if (!found.sk) throw new Error('Mock signer has no sk')
          return nip44.v2.decrypt(text, nip44.v2.utils.getConversationKey(found.sk, peer))
        },
      }
    }),
    destroy: vi.fn(),
  }
}

function stubChatOrigin(storage: ReturnType<typeof memoryStorage>, extraWindow: Record<string, unknown> = {}) {
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', {
    location: { origin: 'https://chat.iris.to', href: 'https://chat.iris.to/' },
    history: { state: null, replaceState: vi.fn() },
    ...extraWindow,
  })
}

afterEach(() => {
  mockedClientRef.current = null
  destroySharedLoginClient()
  identity.set(null)
  vi.unstubAllGlobals()
})

describe('iris-chat shared login signer and origin gating', () => {
  it('enables by default on https://chat.iris.to and stays off on non-iris.to origins', () => {
    const storage = memoryStorage()
    expect(isSharedLoginEnabledCore(storage, { origin: 'https://chat.iris.to' })).toBe(true)
    expect(isSharedLoginEnabledCore(storage, { origin: 'http://127.0.0.1:5173' })).toBe(false)
    expect(isSharedLoginEnabledCore(storage, { origin: 'https://example.com' })).toBe(false)
    storage.setItem('iris:shared-login:enabled', '0')
    expect(isSharedLoginEnabledCore(storage, { origin: 'https://chat.iris.to' })).toBe(false)
  })

  it('SharedLoginSigner delegates signing and NIP-44 without holding owner secret bytes locally', async () => {
    const aliceSk = generateSecretKey()
    const alicePk = getPublicKey(aliceSk)
    const bobSk = generateSecretKey()
    const bobPk = getPublicKey(bobSk)

    const signer = new SharedLoginSigner(alicePk, {
      method: 'custom',
      getPublicKey: async () => alicePk,
      signEvent: async (draft) => finalizeEvent(draft, aliceSk),
      nip44Encrypt: async (peer, text) => nip44.v2.encrypt(text, nip44.v2.utils.getConversationKey(aliceSk, peer)),
      nip44Decrypt: async (peer, text) => nip44.v2.decrypt(text, nip44.v2.utils.getConversationKey(aliceSk, peer)),
    })

    expect(await signer.user()).toEqual({ pubkey: alicePk })
    const signed = await signer.signEvent({ kind: 37368, created_at: 1_700_000_000, tags: [['d', 'test']], content: '' })
    expect(signed.pubkey).toBe(alicePk)
    const encrypted = await signer.nip44Encrypt(bobPk, 'hello from shared chat')
    const decryptedByBob = nip44.v2.decrypt(encrypted, nip44.v2.utils.getConversationKey(bobSk, alicePk))
    expect(decryptedByBob).toBe('hello from shared chat')
    expect(await signer.nip44Decrypt(bobPk, encrypted)).toBe('hello from shared chat')
    expect('privateKey' in signer).toBe(false)
  })

  it('autoLogin coordinates startup hydration, per-app choice, global sign-out, and re-login', async () => {
    const storage = memoryStorage()
    stubChatOrigin(storage)

    const aliceSk = generateSecretKey()
    const alicePk = getPublicKey(aliceSk)
    const bobSk = generateSecretKey()
    const carolSk = generateSecretKey()
    const carolPk = getPublicKey(carolSk)
    const fakeClient = createFakeSharedClient([{ sk: aliceSk, name: 'Alice' }])
    mockedClientRef.current = fakeClient

    expect(isSharedLoginEnabled()).toBe(true)
    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(alicePk)
    expect(get(identity)?.isSharedLogin).toBe(true)
    expect(getPrivkeyHex()).toBeNull()
    expect(storage.getItem('iris-chat-identity')).toBe(`shared:${alicePk}`)

    // Another app adds Bob -> Chat reload keeps its per-app choice (Alice).
    fakeClient.addAccount({ sk: bobSk, name: 'Bob' }, Date.now() + 500)
    identity.set(null)
    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(alicePk)

    // Global sign-out clears active shared session cleanly on reload.
    fakeClient.setSessionState('signed_out', null, Date.now() + 2_000)
    identity.set(null)
    expect(await autoLogin()).toBe(false)
    expect(get(identity)).toBeNull()
    expect(storage.getItem('iris-chat-identity')).toBeNull()
    expect(readSharedLoginSelection()).toEqual({ kind: 'signed_out' })

    // Re-login on another app as Carol automatically activates Carol on next load.
    fakeClient.addAccount({ sk: carolSk, name: 'Carol' }, Date.now() + 5_000)
    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(carolPk)
    expect(get(identity)?.isSharedLogin).toBe(true)

    // Logout writes signed_out and awaits notifying login.iris.to for shared sessions.
    await logout()
    expect(get(identity)).toBeNull()
    expect(readSharedLoginSelection()).toEqual({ kind: 'signed_out' })
    expect(fakeClient.signOut).toHaveBeenCalledTimes(1)
    expect(await autoLogin()).toBe(false)
  })

  it('keeps cached shared session when resolveStartupSession reports bridge unavailable', async () => {
    const storage = memoryStorage()
    stubChatOrigin(storage)

    const aliceSk = generateSecretKey()
    const alicePk = getPublicKey(aliceSk)
    const fakeClient = createFakeSharedClient([{ sk: aliceSk, name: 'Alice' }])
    mockedClientRef.current = fakeClient

    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(alicePk)
    expect(get(identity)?.displayName).toBe('Alice')
    expect(storage.getItem('iris-chat-identity')).toBe(`shared:${alicePk}`)

    // Reload while login.iris.to bridge is offline/timed out: keep cached shared session gracefully.
    identity.set(null)
    destroySharedLoginClient()
    mockedClientRef.current = {
      origin: 'https://login.iris.to',
      getSession: vi.fn(async () => { throw new SharedLoginUnavailableError('Bridge timed out') }),
      createEventSigner: fakeClient.createEventSigner,
      destroy: vi.fn(),
    }

    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(alicePk)
    expect(get(identity)?.isSharedLogin).toBe(true)
    expect(get(identity)?.displayName).toBe('Alice')
    expect(storage.getItem('iris-chat-identity')).toBe(`shared:${alicePk}`)
  })

  it('passes localOnly: true on logout for local privkey, NIP-07, and linked-device accounts', async () => {
    const storage = memoryStorage()
    const extSk = generateSecretKey()
    const extPk = getPublicKey(extSk)
    stubChatOrigin(storage, {
      nostr: {
        getPublicKey: async () => extPk,
        signEvent: async (draft: EventTemplate) => finalizeEvent(draft, extSk),
      },
    })

    const aliceSk = generateSecretKey()
    const fakeClient = createFakeSharedClient([{ sk: aliceSk, name: 'Alice' }])
    mockedClientRef.current = fakeClient

    // 1. Local privkey logout must NOT call global signOut on login.iris.to.
    const local = generateNewIdentity()
    await loginWithPrivkey(local.privkey, 'Local User', false, { localOnly: true })
    expect(get(identity)?.isSharedLogin).toBe(false)
    await logout()
    expect(get(identity)).toBeNull()
    expect(fakeClient.signOut).not.toHaveBeenCalled()
    expect(readSharedLoginSelection()).toEqual({ kind: 'signed_out' })

    // 2. Linked device logout must NOT call global signOut on login.iris.to.
    const linkedOwner = getPublicKey(generateSecretKey())
    await loginLinkedDevice(linkedOwner, 'Linked')
    expect(get(identity)?.isLinkedDevice).toBe(true)
    await logout()
    expect(get(identity)).toBeNull()
    expect(fakeClient.signOut).not.toHaveBeenCalled()
    expect(readSharedLoginSelection()).toEqual({ kind: 'signed_out' })

    // 3. Explicit localOnly logout on a shared account keeps login.iris.to signed in globally.
    await createSharedIdentity('Shared User')
    expect(get(identity)?.isSharedLogin).toBe(true)
    await logout({ localOnly: true })
    expect(get(identity)).toBeNull()
    expect(fakeClient.signOut).not.toHaveBeenCalled()
    expect(readSharedLoginSelection()).toEqual({ kind: 'signed_out' })
  })

  it('preserves existing local privkey and linked-device logins even on global sign-out', async () => {
    const storage = memoryStorage()
    stubChatOrigin(storage)

    const aliceSk = generateSecretKey()
    const fakeClient = createFakeSharedClient([{ sk: aliceSk, name: 'Alice' }])
    fakeClient.setSessionState('signed_out', null, Date.now() + 5_000)
    mockedClientRef.current = fakeClient

    const local = generateNewIdentity()
    saveIdentity(local.privkey)
    sharedLogin.selectLocalAccount(local.pubkey)
    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(local.pubkey)
    expect(get(identity)?.isSharedLogin).toBe(false)
    expect(getPrivkeyHex()).toBe(local.privkey)

    const linkedOwner = getPublicKey(generateSecretKey())
    await loginLinkedDevice(linkedOwner, 'Linked')
    identity.set(null)
    expect(await autoLogin()).toBe(true)
    expect(get(identity)?.pubkey).toBe(linkedOwner)
    expect(get(identity)?.isLinkedDevice).toBe(true)
    expect(get(identity)?.isSharedLogin).toBe(false)
    expect(fakeClient.getSession).not.toHaveBeenCalled()
  })

  it('delegates privkey, NIP-07, and createAccount to shared login and falls back locally when bridge is unavailable', async () => {
    const storage = memoryStorage()
    const extSk = generateSecretKey()
    const extPk = getPublicKey(extSk)
    stubChatOrigin(storage, {
      nostr: {
        getPublicKey: async () => extPk,
        signEvent: async (draft: EventTemplate) => finalizeEvent(draft, extSk),
      },
    })

    const fakeClient = createFakeSharedClient([])
    mockedClientRef.current = fakeClient

    // 1. Create account delegates to shared login.
    expect(await createSharedIdentity('Created User')).toBe(true)
    expect(fakeClient.createAccount).toHaveBeenCalledWith({ name: 'Created User' })
    expect(get(identity)?.isSharedLogin).toBe(true)
    expect(getPrivkeyHex()).toBeNull()

    // 2. Privkey sign-in imports into shared login (keeping nsec out of localStorage).
    const imported = generateNewIdentity()
    await loginWithPrivkey(imported.privkey, 'Imported User')
    expect(fakeClient.importNsec).toHaveBeenCalledWith(imported.nsec, { name: 'Imported User' })
    expect(get(identity)?.pubkey).toBe(imported.pubkey)
    expect(get(identity)?.isSharedLogin).toBe(true)
    expect(getPrivkeyHex()).toBeNull()
    expect(storage.getItem('iris-chat-identity')).toBe(`shared:${imported.pubkey}`)

    // 3. NIP-07 registers extension account in shared login.
    await loginWithNip07('Ext User')
    expect(fakeClient.registerExtensionAccount).toHaveBeenCalledWith(
      { pubkey: extPk, name: 'Ext User' },
      { name: 'Ext User' },
    )
    expect(get(identity)?.pubkey).toBe(extPk)
    expect(get(identity)?.isSharedLogin).toBe(true)
    expect(storage.getItem('iris-chat-identity')).toBe(`shared:${extPk}`)

    // 4. Bridge unavailable falls back cleanly to local storage.
    destroySharedLoginClient()
    mockedClientRef.current = {
      origin: 'https://login.iris.to',
      createAccount: vi.fn(async () => { throw new SharedLoginUnavailableError() }),
      importNsec: vi.fn(async () => { throw new SharedLoginUnavailableError() }),
      registerExtensionAccount: vi.fn(async () => { throw new SharedLoginUnavailableError() }),
      destroy: vi.fn(),
    }

    expect(await createSharedIdentity('Fallback')).toBe(false)

    const fallback = generateNewIdentity()
    await loginWithPrivkey(fallback.privkey, 'Local Fallback')
    expect(get(identity)?.pubkey).toBe(fallback.pubkey)
    expect(get(identity)?.isSharedLogin).toBe(false)
    expect(getPrivkeyHex()).toBe(fallback.privkey)
    expect(storage.getItem('iris-chat-identity')).toBe(fallback.privkey)

    await loginWithNip07('Local Ext')
    expect(get(identity)?.pubkey).toBe(extPk)
    expect(get(identity)?.isSharedLogin).toBe(false)
    expect(get(identity)?.isNip07).toBe(true)
    expect(storage.getItem('iris-chat-identity')).toBe('nip07')
  })

  it('RemoteSigner exports a secret-free bunker session before close and clears it after close', () => {
    const controller = new AbortController()
    const runtime = {
      subscribe: vi.fn(() => ({ close: vi.fn() })),
      publish: vi.fn(async () => ({ accepted: true, remoteAccepted: true, queued: false, sources: [] })),
      query: vi.fn(async () => ({ events: [], complete: true, reason: 'eose' as const, sources: [] })),
    }
    const remotePubkey = getPublicKey(generateSecretKey())
    const ownerPubkey = getPublicKey(generateSecretKey())
    const signer = new RemoteSigner({
      runtime,
      relays: ['wss://relay.example.com'],
      bunkerLink: `bunker://${remotePubkey}?relay=wss://relay.example.com&secret=topsecret`,
      permissions: SHARED_LOGIN_REMOTE_SIGNER_PERMISSIONS,
      signal: controller.signal,
    })

    // Simulate connected state so exportRemoteSignerSession produces a valid secret-free session.
    ;(signer as unknown as { remoteKey: string; relays: string[] }).remoteKey = remotePubkey
    ;(signer as unknown as { remoteKey: string; relays: string[] }).relays = ['wss://relay.example.com/']

    const exported = signer.exportRemoteSignerSession(ownerPubkey)
    expect(exported).toMatchObject({
      pubkey: ownerPubkey,
      connection: `bunker://${remotePubkey}?relay=wss%3A%2F%2Frelay.example.com%2F`,
    })
    expect(exported?.clientKey).toMatch(/^[0-9a-f]{64}$/)
    expect(exported?.connection).not.toContain('topsecret')

    signer.close()
    expect(signer.exportRemoteSignerSession(ownerPubkey)).toBeNull()
  })
})
