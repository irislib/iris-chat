// @vitest-environment node
// Exercise the installed TCP and Noise transports, including the identity the
// provider actually authenticates and the request bytes it actually receives.
import { afterEach, expect, it, vi } from 'vitest'
import { FipsNode, generateIdentity, toHex } from '@fips/core'
import { WebSocketTransport } from '@fips/transport-websocket'
import { FipsTcpEndpoint, type ConnectionId } from '@fips/tcp'
import { MemoryStore, sha256, type Hash, type Store } from '@hashtree/core'
import { TcpBlobTransport } from '@hashtree/fips-transport'
import { WebSocket } from 'ws'
import { startLocalFipsWebSocketSeed } from '../../e2e/fixtures/localFipsWebSocketSeed'
import { createAttachmentTransport } from './attachmentTransport'
import { normalizeDeviceSyncPeer } from './deviceSyncTcp'

const PORT = 39018
const emptyStore = (): Store => ({ get: async () => null, put: async () => false,
  has: async () => false, delete: async () => false })
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 5))
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
  vi.unstubAllGlobals()
})

async function network(count: number) {
  vi.stubGlobal('WebSocket', WebSocket)
  const seed = await startLocalFipsWebSocketSeed()
  cleanups.push(() => seed.close())
  const nodes: FipsNode[] = []
  for (let index = 0; index < count; index++) {
    const node = new FipsNode({ identity: await generateIdentity(), forwarding: false,
      routingMode: 'reply_learned', transports: [new WebSocketTransport({ seedUrls: [seed.url] })] })
    cleanups.push(() => node.stop())
    await node.start(); nodes.push(node)
  }
  await vi.waitFor(() => expect(seed.connectedPeers()).toHaveLength(count), { timeout: 5000 })
  return { seed, nodes }
}

/** An independent TCP server observes the full serialized application request. */
function observeProvider(node: FipsNode, blocks: Map<string, Uint8Array>) {
  const tcp = new FipsTcpEndpoint(node, PORT)
  const requests: { peer: string; wire: Uint8Array }[] = []
  const tasks = new Set<Promise<void>>()
  let closed = false, pumping = false, rejectNext = false, hold = false
  const readExact = async (connection: ConnectionId, size: number): Promise<Uint8Array | null> => {
    const out = new Uint8Array(size); let length = 0
    const deadline = Date.now() + 5000
    while (!closed && length < size && Date.now() < deadline) {
      const bytes = await tcp.read(connection, size - length)
      if (bytes.length) { out.set(bytes, length); length += bytes.length }
      else {
        if (await tcp.isReadClosed(connection)) return null
        await pause()
      }
    }
    return !closed && length === size ? out : null
  }
  const serve = async (connection: ConnectionId) => {
    const peer = (await tcp.peer(connection))!
    while (!closed) {
      const head = await readExact(connection, 4)
      if (!head || head[0] !== 0x48) return
      const version = head[1]
      if (version === 2 && head[2] === 2) {
        if (!await readExact(connection, 4)) return
        continue
      }
      const bodyLen = version === 2 ? 36 : 32
      const body = await readExact(connection, bodyLen)
      if (!body) return
      const wire = new Uint8Array(4 + bodyLen); wire.set(head, 0); wire.set(body, 4)
      requests.push({ peer, wire })
      if (rejectNext) { rejectNext = false; await tcp.abort(connection); return }
      if (hold) return
      const hashOffset = version === 2 ? 8 : 4
      const data = blocks.get(toHex(wire.slice(hashOffset)))
      if (version === 2) {
        const reply = new Uint8Array(12 + (data?.length ?? 0))
        reply.set([0x48, 2, data ? 1 : 0, 1])
        reply.set(wire.slice(4, 8), 4)
        new DataView(reply.buffer).setUint32(8, data?.length ?? 0)
        if (data) reply.set(data, 12)
        await tcp.write(connection, reply)
        continue
      }
      const reply = new Uint8Array(7 + (data?.length ?? 0))
      reply.set([0x48, 1, data ? 1 : 0])
      new DataView(reply.buffer).setUint32(3, data?.length ?? 0)
      if (data) reply.set(data, 7)
      await tcp.write(connection, reply)
      await tcp.close(connection)
      return
    }
  }
  const timer = setInterval(() => {
    if (closed || pumping) return
    pumping = true
    void (async () => {
      await tcp.poll()
      for (;;) {
        const connection = await tcp.accept()
        if (connection === undefined) break
        const task = serve(connection).catch(() => undefined)
        tasks.add(task); void task.finally(() => tasks.delete(task))
      }
    })().catch(() => undefined).finally(() => { pumping = false })
  }, 5)
  cleanups.push(async () => {
    closed = true; clearInterval(timer)
    await Promise.allSettled([...tasks])
    while (pumping) await pause()
    await tcp.dispose()
  })
  return { requests, rejectNext: () => { rejectNext = true }, hold: () => { hold = true }, resume: () => { hold = false } }
}

it('keeps provider requests anonymous on real wire retries, restart, and shutdown', async () => {
  const { seed, nodes: [device, provider, attacker] } = await network(3)
  const owner = await generateIdentity(), deviceKey = toHex(device.identity.publicKey)
  const bytes = new TextEncoder().encode('encrypted attachment fixture'), hash = await sha256(bytes)
  const server = observeProvider(provider, new Map([[toHex(hash), bytes]]))
  const store = new MemoryStore()
  const providerKey = toHex(provider.identity.publicKey)
  const identifiedSend = vi.spyOn(device, 'sendDatagram')
  const makeReader = () => createAttachmentTransport({ endpoint: device, store,
    // An unrelated peer in this list still must never receive identified reads.
    siblings: () => [providerKey], allowSibling: () => false,
    providers: { servers: [seed.url], ownPeer: deviceKey, peers: () => [providerKey] } })
  const first = makeReader(); cleanups.push(() => first.close())
  server.rejectNext()
  expect(await first.get(hash)).toEqual(bytes)
  expect(server.requests).toHaveLength(2)
  const anonymous = server.requests[0]!.peer
  const expectedV1 = new Uint8Array(36); expectedV1.set([0x48, 1, 1, 0]); expectedV1.set(hash, 4)
  const expectedV2 = new Uint8Array(40); expectedV2.set([0x48, 2, 1, 0, 0, 0, 0, 1]); expectedV2.set(hash, 8)
  for (const request of server.requests) {
    expect(request.wire).toEqual(request.wire[1] === 2 ? expectedV2 : expectedV1)
    expect(request.peer).toBe(anonymous)
    expect(request.peer.slice(2)).not.toBe(deviceKey.slice(2))
    expect(request.peer.slice(2)).not.toBe(toHex(owner.xOnlyPubkey))
  }
  // The anonymous endpoint cannot expose the identified endpoint's cache, even
  // when an unrelated provider already knows the exact hash to probe.
  await store.put(hash, bytes)
  const probe = new TcpBlobTransport({ endpoint: attacker, localStore: emptyStore(), timeoutMs: 600 })
  cleanups.push(() => probe.close())
  await expect(probe.get(hash, [anonymous], 0)).rejects.toThrow()
  await probe.close()
  await first.close()
  await vi.waitFor(() => expect(seed.connectedPeers().map(normalizeDeviceSyncPeer))
    .not.toContain(normalizeDeviceSyncPeer(anonymous)), { timeout: 5000 })
  const second = makeReader(); cleanups.push(() => second.close())
  // Keep the source cache out of this read so the remote wire is exercised.
  await store.delete(hash)
  expect(await second.get(hash)).toEqual(bytes)
  expect(server.requests).toHaveLength(3)
  expect(server.requests[2]!.peer.slice(2)).not.toBe(anonymous.slice(2))
  expect(server.requests[2]!.peer.slice(2)).not.toBe(deviceKey.slice(2))
  server.hold()
  const pending = second.get(hash).catch(() => null)
  await vi.waitFor(() => expect(server.requests).toHaveLength(4), { timeout: 5000 })
  await second.close()
  expect(await pending).toBeNull()
  const count = server.requests.length
  expect(await second.get(hash)).toBeNull()
  await pause()
  expect(server.requests).toHaveLength(count)
  expect(identifiedSend).not.toHaveBeenCalled()
}, 30000)

it('cancels a pending anonymous read when its provider becomes a sibling and recovers through an allowed provider', async () => {
  const { seed, nodes: [device, firstProvider, secondProvider] } = await network(3)
  const own = normalizeDeviceSyncPeer(toHex(device.identity.publicKey))
  const first = normalizeDeviceSyncPeer(toHex(firstProvider.identity.publicKey))
  const second = normalizeDeviceSyncPeer(toHex(secondProvider.identity.publicKey))
  const bytes = new Uint8Array([31, 41, 59]), hash = await sha256(bytes)
  const nextBytes = new Uint8Array([26, 53, 58]), nextHash = await sha256(nextBytes)
  const a = observeProvider(firstProvider, new Map([[toHex(hash), bytes]]))
  const b = observeProvider(secondProvider, new Map([[toHex(nextHash), nextBytes]]))
  const siblings = new Set<string>()
  let providers = [first]
  const ownSessions: string[] = []
  const unsubscribe = device.on('session', event => ownSessions.push(normalizeDeviceSyncPeer((event as { remotePubkey: string }).remotePubkey)))
  cleanups.push(async () => { unsubscribe() })
  const liveStop = vi.spyOn(device, 'stop')
  const reader = createAttachmentTransport({ endpoint: device, store: new MemoryStore(),
    siblings: () => [...siblings], allowSibling: peer => siblings.has(normalizeDeviceSyncPeer(peer)),
    providers: { servers: [seed.url], ownPeer: `03${own.slice(2)}`,
      peers: () => [own, `03${own.slice(2)}`, ...providers] } })
  cleanups.push(() => reader.close())
  expect(await reader.get(hash)).toEqual(bytes)
  const anonymous = a.requests[0]!.peer
  a.hold()
  const pending = reader.get(hash)
  await vi.waitFor(() => expect(a.requests).toHaveLength(2), { timeout: 5000 })
  siblings.add(first)
  providers = [first, second]
  // This is the same synchronous policy entry point used by the device store.
  const changed = reader.updatePeers()
  const count = a.requests.length
  await changed
  await expect(pending).resolves.toBeNull()
  a.resume()
  expect(await reader.get(nextHash)).toEqual(nextBytes)
  // A newly authorized sibling may receive the identified local-only attempt,
  // but no request from the anonymous reader may continue to that identity.
  expect(a.requests.slice(count).every(request => request.peer !== anonymous)).toBe(true)
  expect(b.requests.length).toBeGreaterThan(0)
  expect(b.requests.every(request => request.peer === anonymous)).toBe(true)
  expect(ownSessions).not.toContain(normalizeDeviceSyncPeer(anonymous))
  expect(liveStop).not.toHaveBeenCalled()
  liveStop.mockRestore()
}, 30000)

it('serves cached attachment blocks by exact hash to a peer outside the device roster', async () => {
  const { nodes: [holder, unrelated] } = await network(2)
  const store = new MemoryStore(), bytes = new Uint8Array([17, 23, 42]), hash = await sha256(bytes)
  await store.put(hash, bytes)
  const service = createAttachmentTransport({ endpoint: holder, store,
    siblings: () => [], allowSibling: () => false })
  cleanups.push(() => service.close())
  const client = new TcpBlobTransport({ endpoint: unrelated, localStore: emptyStore(), timeoutMs: 1200 })
  cleanups.push(() => client.close())
  const peers = [toHex(holder.identity.publicKey)]
  expect(await client.get(hash, peers, 0)).toEqual(bytes)
  expect(await client.get(await sha256(new Uint8Array([99])), peers, 0)).toBeNull()
}, 10000)
