// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey } from 'nostr-tools'
import { HashTree, MemoryStore, fromHex, nhashEncode, sha256, toHex } from '@hashtree/core'
import { get } from 'svelte/store'

vi.mock('./identity', () => ({
  getPubkey: vi.fn(),
  getPrivkeyBytes: vi.fn(),
  getSharedLoginSigner: () => null,
  isNip07Login: () => false,
  isLinkedDeviceLogin: () => false,
}))

import { getPubkey, getPrivkeyBytes } from './identity'
import {
  activateAttachmentPeers,
  attachmentUploadInfo,
  deactivateAttachmentPeers,
  downloadFile,
  formatFileLink,
  getAttachmentCache,
  setAttachmentAccount,
  uploadFile,
} from './hashtree'
import {
  BLOSSOM_SERVER_LIST_KIND,
  blossomServerUsage,
  clearOwnBlossomCache,
  configureOwnBlossomRuntime,
  observeOwnBlossomEvent,
  resetBlossomSettings,
  setDiscoverOwnBlossomServers,
} from './blossomServers'

function makeKind10063(pubkey: string, urls: string[], createdAt = 1_700_000_000) {
  return {
    id: '1'.repeat(64),
    pubkey,
    kind: BLOSSOM_SERVER_LIST_KIND,
    created_at: createdAt,
    tags: urls.map((url) => ['server', url]),
    content: '',
    sig: 'f'.repeat(128),
  }
}

const usedPubkeys: string[] = []

beforeEach(() => {
  localStorage.clear()
  configureOwnBlossomRuntime(null)
  resetBlossomSettings()
})

afterEach(async () => {
  setAttachmentAccount(null)
  await deactivateAttachmentPeers()
  for (const pk of usedPubkeys.splice(0)) clearOwnBlossomCache(pk)
  resetBlossomSettings()
  await new Promise((resolve) => setTimeout(resolve, 0))
  vi.unstubAllGlobals()
  await getAttachmentCache().db.transaction('rw', getAttachmentCache().db.tables, async () => {
    for (const table of getAttachmentCache().db.tables) await table.clear()
  })
})

function loginNewAccount() {
  const secret = generateSecretKey()
  const pubkey = getPublicKey(secret)
  usedPubkeys.push(pubkey)
  vi.mocked(getPubkey).mockReturnValue(pubkey)
  vi.mocked(getPrivkeyBytes).mockReturnValue(secret)
  setAttachmentAccount(pubkey)
  return { secret, pubkey }
}

it('replicates attachments to defaults and discovered own kind 10063 servers without blocking on a failing secondary server', async () => {
  const { pubkey } = loginNewAccount()
  observeOwnBlossomEvent(makeKind10063(pubkey, ['https://blossom.user.example']))

  let secondaryHealthy = false
  const uploadsByOrigin = new Map<string, number>()

  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const origin = new URL(input).origin
    uploadsByOrigin.set(origin, (uploadsByOrigin.get(origin) ?? 0) + 1)
    if (origin === 'https://blossom.user.example' && !secondaryHealthy) {
      return new Response('unavailable', { status: 503 })
    }
    const bytes = new Uint8Array(await (init!.body as Blob).arrayBuffer())
    const hash = toHex(await sha256(bytes))
    return Response.json({ sha256: hash, size: bytes.byteLength }, { status: 201 })
  }))

  // Even while the user's secondary Blossom server returns 503, requireRemote resolves
  // as soon as default upload.iris.to acknowledges.
  const payload = new TextEncoder().encode('Encrypted attachment payload for multi-server replication')
  const uploaded = await uploadFile(new File([payload], 'photo.png'), undefined, { requireRemote: true })
  const infoBefore = await attachmentUploadInfo(formatFileLink(uploaded.nhash, uploaded.filename))
  expect(infoBefore[0]?.uploadedUrls).toHaveLength(1)
  expect(infoBefore[0]?.uploadedUrls[0]).toMatch(/^https:\/\/upload\.iris\.to\/[a-f0-9]{64}\.bin$/)

  // Secondary server failure is recorded for Settings diagnostics.
  await vi.waitFor(() => {
    expect(get(blossomServerUsage)['https://blossom.user.example']?.failed).toBeGreaterThanOrEqual(1)
  }, { timeout: 5000 })

  // Now with both servers healthy, a fresh upload replicates to BOTH upload.iris.to and blossom.user.example.
  secondaryHealthy = true
  const second = await uploadFile(new File([new TextEncoder().encode('second file')], 'doc.txt'), undefined, { requireRemote: true })
  await vi.waitFor(async () => {
    const info = await attachmentUploadInfo(formatFileLink(second.nhash, second.filename))
    expect(info[0]?.uploadedUrls).toHaveLength(2)
    expect(info[0]?.uploadedUrls.some((url) => url.startsWith('https://upload.iris.to/'))).toBe(true)
    expect(info[0]?.uploadedUrls.some((url) => url.startsWith('https://blossom.user.example/'))).toBe(true)
  }, { timeout: 5000 })
})

it('does not write to discovered own servers when discoverOwnBlossomServers is opted out', async () => {
  const { pubkey } = loginNewAccount()
  observeOwnBlossomEvent(makeKind10063(pubkey, ['https://blossom.optout.example']))
  setDiscoverOwnBlossomServers(false)

  const origins = new Set<string>()
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    origins.add(new URL(input).origin)
    const bytes = new Uint8Array(await (init!.body as Blob).arrayBuffer())
    return Response.json({ sha256: toHex(await sha256(bytes)), size: bytes.byteLength }, { status: 201 })
  }))

  await uploadFile(new File([new TextEncoder().encode('opt-out payload')], 'note.txt'), undefined, { requireRemote: true })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect([...origins]).toEqual(['https://upload.iris.to'])
})

it('falls back to discovered own kind 10063 server on read and reports failed Blossom servers if all fail', async () => {
  const { pubkey } = loginNewAccount()
  activateAttachmentPeers({ registerService: () => () => {}, sendDatagram: async () => {} }, () => [], () => false)
  observeOwnBlossomEvent(makeKind10063(pubkey, ['https://blossom.fallback.example']))

  const remoteStore = new MemoryStore()
  const bytes = new Uint8Array([3, 1, 4, 1, 5, 9, 2, 6])
  const { cid } = await new HashTree({ store: remoteStore }).putFile(bytes)
  const nhash = nhashEncode(cid)

  // cdn.iris.to misses (404), discovered own server serves the encrypted block.
  const queriedOrigins = new Set<string>()
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input)
    queriedOrigins.add(url.origin)
    if (url.origin === 'https://cdn.iris.to') {
      return new Response(null, { status: 404 })
    }
    if (url.origin === 'https://blossom.fallback.example') {
      const hash = /\/([a-f0-9]{64})\.bin$/.exec(url.pathname)?.[1]
      const data = hash ? await remoteStore.get(fromHex(hash)) : null
      return new Response(data ? new Uint8Array(data) : null, { status: data ? 200 : 404 })
    }
    return new Response(null, { status: 404 })
  }))

  expect(await downloadFile(nhash)).toEqual(bytes)
  expect(queriedOrigins.has('https://cdn.iris.to')).toBe(true)
  expect(queriedOrigins.has('https://blossom.fallback.example')).toBe(true)

  // Clear local cache and test failure diagnostics when ALL read servers fail.
  await getAttachmentCache().db.transaction('rw', getAttachmentCache().db.tables, async () => {
    for (const table of getAttachmentCache().db.tables) await table.clear()
  })
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const origin = new URL(input).origin
    if (origin === 'https://cdn.iris.to') return new Response('bad gateway', { status: 503 })
    return new Response('unavailable', { status: 502 })
  }))

  await expect(downloadFile(nhash)).rejects.toThrow(/cdn\.iris\.to.*503|blossom\.fallback\.example.*502/)
  try {
    await downloadFile(nhash)
  } catch (error) {
    const message = (error as Error).message
    expect(message).toContain('cdn.iris.to')
    expect(message).toContain('blossom.fallback.example')
  }

  // Test 404 across all servers surfaces which servers were checked.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
  await expect(downloadFile(nhash)).rejects.toThrow('File not found (checked cdn.iris.to, blossom.fallback.example)')
})

it('immediately isolates discovered Blossom servers across account switch', async () => {
  const alice = loginNewAccount()
  observeOwnBlossomEvent(makeKind10063(alice.pubkey, ['https://alice-only.example']))

  // Switch to Bob (no kind 10063 servers).
  loginNewAccount()

  const origins = new Set<string>()
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    origins.add(new URL(input).origin)
    const bytes = new Uint8Array(await (init!.body as Blob).arrayBuffer())
    return Response.json({ sha256: toHex(await sha256(bytes)), size: bytes.byteLength }, { status: 201 })
  }))

  await uploadFile(new File([new TextEncoder().encode('bob file')], 'bob.txt'), undefined, { requireRemote: true })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect([...origins]).toEqual(['https://upload.iris.to'])
})
