import { afterEach, describe, expect, it, vi } from 'vitest'
import { nip19 } from 'nostr-tools'
import {
  createTabInviteReceiver,
  handoffInviteToActiveTab,
  type BroadcastPortLike,
} from './tabInviteHandoff'
import { parseInAppInviteLink, parseInviteHash, isLinkInvite } from './chat'

class FakeBroadcastHub {
  private ports = new Set<FakePort>()

  connect(): BroadcastPortLike {
    const port = new FakePort(this)
    this.ports.add(port)
    return port
  }

  broadcast(sender: FakePort, data: unknown) {
    for (const port of [...this.ports]) {
      if (port === sender || port.closed) continue
      queueMicrotask(() => {
        if (!port.closed) port.onmessage?.({ data } as MessageEvent)
      })
    }
  }

  disconnect(port: FakePort) {
    this.ports.delete(port)
  }
}

class FakePort implements BroadcastPortLike {
  onmessage: ((event: MessageEvent) => void) | null = null
  closed = false
  constructor(private hub: FakeBroadcastHub) {}
  postMessage(message: unknown) {
    if (!this.closed) this.hub.broadcast(this, structuredClone(message))
  }
  close() {
    this.closed = true
    this.onmessage = null
    this.hub.disconnect(this)
  }
}

const npub = nip19.npubEncode('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798')
const inviteHash = `#/${npub}`

describe('tab invite handoff', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('hands off a valid invite to the active owner tab and reports login state', async () => {
    const hub = new FakeBroadcastHub()
    const ownerPort = hub.connect()
    const received: Array<{ hash: string; type: string }> = []
    const receiver = createTabInviteReceiver({
      tabId: 'owner-tab',
      channel: ownerPort,
      parseInvite: hash => {
        const invite = parseInviteHash(hash)
        return invite && !isLinkInvite(invite) ? invite : null
      },
      needsLogin: () => false,
      onInvite: (invite, hash) => { received.push({ hash, type: invite.type }) },
    })
    receiver.activate()
    ownerPort.onmessage = event => { receiver.handleMessage(event.data) }

    const result = await handoffInviteToActiveTab(inviteHash, {
      createChannel: () => hub.connect(),
    })

    expect(result).toEqual({ handedOff: true, needsLogin: false })
    expect(received).toEqual([{ hash: inviteHash, type: 'pubkey' }])
    ownerPort.close()
  })

  it('buffers invites during the legacy probe and deduplicates retries once activated', async () => {
    vi.useFakeTimers()
    const hub = new FakeBroadcastHub()
    const ownerPort = hub.connect()
    const received: string[] = []
    const receiver = createTabInviteReceiver({
      tabId: 'owner-tab',
      channel: ownerPort,
      parseInvite: hash => parseInviteHash(hash),
      needsLogin: () => true,
      onInvite: (_invite, hash) => { received.push(hash) },
    })
    ownerPort.onmessage = event => { receiver.handleMessage(event.data) }

    const handoff = handoffInviteToActiveTab(inviteHash, {
      retryMs: 50,
      timeoutMs: 1000,
      createChannel: () => hub.connect(),
    })

    await vi.advanceTimersByTimeAsync(120)
    expect(received).toEqual([])
    receiver.activate()
    await vi.advanceTimersByTimeAsync(10)

    expect(await handoff).toEqual({ handedOff: true, needsLogin: true })
    expect(received).toEqual([inviteHash])
    expect(vi.getTimerCount()).toBe(0)
    ownerPort.close()
  })

  it('drops buffered invites without ACKing if ownership is aborted', async () => {
    vi.useFakeTimers()
    const hub = new FakeBroadcastHub()
    const ownerPort = hub.connect()
    const received: string[] = []
    const receiver = createTabInviteReceiver({
      tabId: 'owner-tab',
      channel: ownerPort,
      parseInvite: hash => parseInviteHash(hash),
      needsLogin: () => false,
      onInvite: (_invite, hash) => { received.push(hash) },
    })
    ownerPort.onmessage = event => { receiver.handleMessage(event.data) }

    const handoff = handoffInviteToActiveTab(inviteHash, {
      retryMs: 50,
      timeoutMs: 250,
      createChannel: () => hub.connect(),
    })

    await vi.advanceTimersByTimeAsync(20)
    receiver.abort()
    await vi.advanceTimersByTimeAsync(300)

    expect(await handoff).toEqual({ handedOff: false })
    expect(received).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    ownerPort.close()
  })

  it('ignores device-link invites and times out cleanly when no owner ACKs', async () => {
    vi.useFakeTimers()
    const hub = new FakeBroadcastHub()
    const ownerPort = hub.connect()
    const received: string[] = []
    const receiver = createTabInviteReceiver({
      tabId: 'owner-tab',
      channel: ownerPort,
      parseInvite: hash => {
        const invite = parseInviteHash(hash)
        return invite && !isLinkInvite(invite) ? invite : null
      },
      needsLogin: () => false,
      onInvite: (_invite, hash) => { received.push(hash) },
    })
    receiver.activate()
    ownerPort.onmessage = event => { receiver.handleMessage(event.data) }

    const linkPayload = {
      version: 2,
      inviter: 'b'.repeat(64),
      ephemeralKey: 'c'.repeat(64),
      sharedSecret: 'd'.repeat(64),
      purpose: 'link',
    }
    const linkHash = `#/invite/${encodeURIComponent(JSON.stringify(linkPayload))}`
    const handoff = handoffInviteToActiveTab(linkHash, {
      retryMs: 50,
      timeoutMs: 200,
      createChannel: () => hub.connect(),
    })
    await vi.advanceTimersByTimeAsync(250)

    expect(await handoff).toEqual({ handedOff: false })
    expect(received).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    ownerPort.close()
  })

  it('aborts promptly when the caller cancels', async () => {
    vi.useFakeTimers()
    const hub = new FakeBroadcastHub()
    const controller = new AbortController()
    const handoff = handoffInviteToActiveTab(inviteHash, {
      retryMs: 50,
      timeoutMs: 2000,
      signal: controller.signal,
      createChannel: () => hub.connect(),
    })
    controller.abort()
    expect(await handoff).toEqual({ handedOff: false })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('parseInAppInviteLink', () => {
  it('recognizes same-origin and canonical chat.iris.to chat/group invites while rejecting device links and external hosts', () => {
    const validChat = parseInAppInviteLink(`https://chat.iris.to/${inviteHash}`, 'http://127.0.0.1:4173')
    expect(validChat).toEqual({ type: 'pubkey', pubkey: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' })

    const sameOrigin = parseInAppInviteLink(`http://127.0.0.1:4173/${inviteHash}`, 'http://127.0.0.1:4173')
    expect(sameOrigin).toEqual(validChat)

    const linkPayload = {
      version: 2,
      inviter: 'b'.repeat(64),
      ephemeralKey: 'c'.repeat(64),
      sharedSecret: 'd'.repeat(64),
      purpose: 'link',
    }
    expect(parseInAppInviteLink(`https://chat.iris.to/#/invite/${encodeURIComponent(JSON.stringify(linkPayload))}`, 'https://chat.iris.to')).toBeNull()
    expect(parseInAppInviteLink(`https://example.com/${inviteHash}`, 'https://chat.iris.to')).toBeNull()
    expect(parseInAppInviteLink('https://chat.iris.to/privacy', 'https://chat.iris.to')).toBeNull()
    expect(parseInAppInviteLink(`javascript:${inviteHash}`, 'https://chat.iris.to')).toBeNull()
  })
})
