import { describe, expect, it, vi } from 'vitest'
import { fromHex, identityFromSecretKey, toHex } from '@fips/core'
import { messageMarkdown } from './messageMarkdown'
import { isImageFile, parseFileLink, safeDecodeFilename } from './hashtree'
import { generateProxyUrl } from './imgproxy'
import { safeDirectFilename } from './directFileProtocol'
import { normalizeNotificationServerUrl } from './notificationStore'
import { resolveNotificationTarget } from './notificationNavigation'
import { reactionControl } from './deviceSyncRecords'
import { projectReactionHeads } from './deviceSyncRecordStore'
import { cloneReactions } from './chatMessageHelpers'
import {
  OriginCommitSigner,
  OriginCommitVerifier,
  SenderKeyRing,
  deriveMediaKey,
  openCallV4Frame,
  sealCallV4Frame,
  unwrapSenderKey,
  wrapSenderKey,
} from '@iris/calls/crypto'
import {
  CallV4Receiver,
  FLAG_ENCRYPTED,
  TRACK_AUDIO,
  computeRoomTag,
  encodeCallV4,
  senderTagFromPeer,
} from '@iris/calls/protocolV4'
import { GroupCallSession, GROUP_CALL_PORT, canonicalCompressedPeer } from './groupCallSession'
import { NostrWorkerClient } from './nostrWorkerClient'
import { parseLinkInviteInput } from './linkInvites'
import { handleGroupRosterFactRumor } from './groups'
import { parseSerializedGroupRuntimeRumor } from './groupWake'
import worker from '../../scripts/static-assets-worker.mjs'

describe('security audit regressions', () => {
  it('strips phishing forms, overlay classes/styles, active media, and unsafe targets from markdown messages', () => {
    const html = messageMarkdown(
      '<div class="fixed inset-0 z-50" style="position:fixed;inset:0"><form action="https://evil.example"><input name="nsec"><button>Verify</button></form></div>'
      + '<audio src="https://evil.example/a.mp3" autoplay></audio>'
      + '<a href="https://evil.example" target="_top" class="fixed inset-0">click</a>'
      + '<img src="data:image/svg+xml,<svg/>">',
    )
    expect(html).not.toContain('<form')
    expect(html).not.toContain('<input')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('<audio')
    expect(html).not.toContain('style=')
    expect(html).not.toContain('fixed inset-0')
    expect(html).not.toContain('target="_top"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain('data:image/svg+xml')
  })

  it('excludes active SVG documents from auto-loaded images and decodes malformed file links safely', () => {
    expect(isImageFile('diagram.svg')).toBe(false)
    expect(isImageFile('photo.png')).toBe(true)
    expect(safeDecodeFilename('bad%ZZname.png')).toBe('bad%ZZname.png')
    expect(parseFileLink('nhash1abc123/bad%E0%A4%A.png')).toEqual({
      nhash: 'nhash1abc123',
      filename: 'bad%E0%A4%A.png',
    })
  })

  it('prevents imgproxy prefix bypass and rejects non-HTTP(S) or credentialed URLs', async () => {
    const spoofedDomain = await generateProxyUrl('https://imgproxy.iris.to.attacker.example/track.png')
    expect(spoofedDomain.startsWith('https://imgproxy.iris.to/')).toBe(true)
    expect(spoofedDomain).not.toBe('https://imgproxy.iris.to.attacker.example/track.png')

    expect(await generateProxyUrl('https://imgproxy.iris.to@attacker.example/track.png')).toBe('')
    expect(await generateProxyUrl('data:image/svg+xml,<svg/>')).toBe('')
    expect(await generateProxyUrl('blob:https://chat.iris.to/1234')).toBe('')
    expect(await generateProxyUrl('javascript:alert(1)')).toBe('')
    expect(await generateProxyUrl('https://imgproxy.iris.to/sig/path')).toBe('https://imgproxy.iris.to/sig/path')
  })

  it('sets security headers and ignores spoofed X-Forwarded-Proto over TLS in static-assets-worker', async () => {
    vi.stubGlobal('HTMLRewriter', class {
      on() { return this }
      transform(response: Response) { return response }
    })
    try {
      const request = new Request('https://chat.iris.to/', {
        headers: { 'x-forwarded-proto': 'http' },
      }) as Request & { cf?: { tlsVersion?: string } }
      request.cf = { tlsVersion: 'TLSv1.3' }
      const response = await worker.fetch(request, {
        ASSETS: {
          fetch: async () => new Response('<html><head></head><body>ok</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
        },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('strict-transport-security')).toContain('max-age=')
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('binds Call v4 sender-key wrapping directionally, blocks reflection, and validates epochs', async () => {
    const roomTag = computeRoomTag('room-security-test')
    const alice = await identityFromSecretKey(fromHex('11'.repeat(32)))
    const bob = await identityFromSecretKey(fromHex('22'.repeat(32)))
    const alicePeer = toHex(alice.publicKey)
    const bobPeer = toHex(bob.publicKey)
    const secretA = fromHex('aa'.repeat(32))
    const secretB = fromHex('bb'.repeat(32))

    const wrappedAtoB = wrapSenderKey(alice.secretKey, bobPeer, roomTag, 1, secretA)
    const wrappedBtoA = wrapSenderKey(bob.secretKey, alicePeer, roomTag, 1, secretB)

    // Reflection attack: Bob reflecting Alice's wrapped blob back to Alice MUST fail.
    expect(unwrapSenderKey(alice.secretKey, bobPeer, roomTag, 1, wrappedAtoB)).toBeNull()
    expect(unwrapSenderKey(bob.secretKey, alicePeer, roomTag, 1, wrappedBtoA)).toBeNull()

    // Normal directional unwrap succeeds.
    expect(toHex(unwrapSenderKey(bob.secretKey, alicePeer, roomTag, 1, wrappedAtoB)!)).toBe(toHex(secretA))
    expect(toHex(unwrapSenderKey(alice.secretKey, bobPeer, roomTag, 1, wrappedBtoA)!)).toBe(toHex(secretB))

    // Out-of-range / non-integer epochs are rejected.
    expect(() => wrapSenderKey(alice.secretKey, bobPeer, roomTag, 0, secretA)).toThrow()
    expect(() => wrapSenderKey(alice.secretKey, bobPeer, roomTag, 65537, secretA)).toThrow()
    expect(unwrapSenderKey(bob.secretKey, alicePeer, roomTag, 65537, wrappedAtoB)).toBeNull()
    expect(unwrapSenderKey(bob.secretKey, alicePeer, roomTag, Number.NaN, wrappedAtoB)).toBeNull()

    // SenderKeyRing rejects invalid epochs cleanly.
    const ring = new SenderKeyRing(roomTag)
    ring.installRemoteKey(123, 65537, secretA)
    expect(ring.remoteMediaKey(123, 65537)).toBeUndefined()
  })

  it('prevents pre-AEAD Call v4 completed poisoning, rejects replayed frames, and detects uncommitted forgeries', async () => {
    const roomTag = computeRoomTag('room-replay-test')
    const alice = await identityFromSecretKey(fromHex('11'.repeat(32)))
    const aliceTag = senderTagFromPeer(toHex(alice.publicKey))
    const key = deriveMediaKey(fromHex('cc'.repeat(32)), roomTag)
    const receiver = new CallV4Receiver(roomTag, true)

    const header = { roomTag, senderTag: aliceTag, trackId: TRACK_AUDIO, flags: FLAG_ENCRYPTED, keyEpoch: 1, seq: 10, timestampUs: 1000 }
    // Junk unauthenticated packet arrives first — must NOT poison seq 10.
    const junkPkt = encodeCallV4({ ...header, payload: new Uint8Array(32).fill(0xff) })[0]
    const junkFrame = receiver.receive(junkPkt, 100)
    expect(junkFrame).not.toBeNull()
    expect(openCallV4Frame(key, junkFrame!, junkFrame!.payload)).toBeNull()

    // Legitimate packet for seq 10 still reassembles and decrypts.
    const realCt = sealCallV4Frame(key, header, new Uint8Array([1, 2, 3, 4]))
    const realPkt = encodeCallV4({ ...header, payload: realCt })[0]
    const realFrame = receiver.receive(realPkt, 110)
    expect(realFrame).not.toBeNull()
    expect(openCallV4Frame(key, realFrame!, realFrame!.payload)).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(receiver.acceptVerified(realFrame!, 110)).toBe(true)

    // Replay of seq 10 is rejected after commit.
    expect(receiver.receive(realPkt, 120)).toBeNull()

    // Uncommitted forged frame injected inside a committed batch span is caught with exact ingress peer.
    const verifier = new OriginCommitVerifier(roomTag)
    verifier.registerSender(aliceTag, alice.xOnlyPubkey)
    const signer = new OriginCommitSigner(alice, roomTag, aliceTag)

    const realHdr0 = { ...header, seq: 10 }
    const realCt0 = sealCallV4Frame(key, realHdr0, new Uint8Array([1, 2, 3]))
    signer.record(realHdr0, realCt0)
    verifier.observeFrame(realHdr0, realCt0, '02' + 'dd'.repeat(32))

    const forgedHdr = { ...header, seq: 11 }
    const forgedCt = sealCallV4Frame(key, forgedHdr, new Uint8Array([9, 9, 9]))
    verifier.observeFrame(forgedHdr, forgedCt, '02' + 'ee'.repeat(32))

    const realHdr2 = { ...header, seq: 12 }
    const realCt2 = sealCallV4Frame(key, realHdr2, new Uint8Array([5, 6, 7]))
    signer.record(realHdr2, realCt2)
    verifier.observeFrame(realHdr2, realCt2, '02' + 'dd'.repeat(32))

    const res = verifier.verifyCommit(signer.flush()!)
    expect(res.ok).toBe(false)
    expect(res.verified).toBe(2)
    expect(res.forged).toBe(1)
    expect(res.forgedPeers).toEqual(['02' + 'ee'.repeat(32)])
  })

  it('normalizes 03-parity peers for removal and blocks mobile forwarder subscriptions in GroupCallSession', async () => {
    // 11..11 has 03 parity (verified by conformance vector)
    const alice = await identityFromSecretKey(fromHex('11'.repeat(32)))
    const bob = await identityFromSecretKey(fromHex('22'.repeat(32)))
    expect(toHex(alice.publicKey).startsWith('03')).toBe(true)

    const sent: Array<{ dst: string; payload: Uint8Array }> = []
    let handler: ((ctx: { peerId?: string; src: string; payload: Uint8Array }) => void) | undefined
    const endpoint = {
      sendDatagram: async (args: { dst: string; srcPort: number; dstPort: number; payload: Uint8Array }) => {
        sent.push({ dst: args.dst, payload: args.payload })
      },
      registerService: (_port: number, cb: typeof handler) => { handler = cb; return () => {} },
    }
    const bobSession = new GroupCallSession({
      callId: 'ab'.repeat(16),
      ephemeralIdentity: bob,
      endpoint,
      mobile: true,
      callbacks: { onMedia: () => {} },
    })
    try {
      expect(GROUP_CALL_PORT).toBe(39513)
      expect(bobSession.admitMember({
        memberPubkey: 'aa'.repeat(32),
        ephemeralPeer: toHex(alice.publicKey),
        videoEnabled: true,
        screenSharing: false,
        muted: false,
      })).toBe(true)

      // Mobile session ignores fwd_sub requests.
      const before = sent.length
      handler?.({
        peerId: toHex(alice.xOnlyPubkey),
        src: canonicalCompressedPeer(toHex(alice.publicKey)),
        payload: new TextEncoder().encode(JSON.stringify({
          v: 1,
          room: 'ab'.repeat(16),
          type: 'fwd_sub',
          entries: [{ senderTag: senderTagFromPeer(toHex(alice.publicKey)), tracks: [1, 3] }],
        })),
      })
      expect(sent.length).toBe(before)

      // Removing 03-parity peer using x-only pubkey MUST succeed and rotate epoch from 1 -> 2.
      expect((bobSession as any).keyRing.currentEpoch).toBe(1)
      bobSession.removeMember(toHex(alice.xOnlyPubkey))
      expect((bobSession as any).keyRing.currentEpoch).toBe(2)
    } finally {
      bobSession.close()
    }
  })

  it('safely handles prototype keys and oversized messageIds in reactions', () => {
    const target = { id: 'm1', sessionId: 'peer', content: 'hi', timestamp: 1000, isMine: false }
    for (const badKey of ['constructor', 'toString', 'valueOf', '__proto__', 'prototype']) {
      expect(() => projectReactionHeads(target, [{
        chatId: 'peer', id: 'r1', author: 'a'.repeat(64), createdAt: 2, messageId: 'm1', emoji: badKey,
      }])).not.toThrow()
    }
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      expect(reactionControl({ content: forbidden, tags: [['e', 'm1']] })).toBeUndefined()
    }
    expect(reactionControl({ content: '👍', tags: [['e', 'x'.repeat(129)]] })).toBeUndefined()
    expect(cloneReactions({ '👍': ['u1'], constructor: ['bad'] as unknown as string[] })).toEqual({ '👍': ['u1'] })
  })

  it('restricts worker signing oracle to NIP-42 auth events for configured relays', async () => {
    const sign = vi.fn(async () => ({ id: '1', pubkey: 'a'.repeat(64), sig: 'b'.repeat(128), kind: 22242, created_at: 1, tags: [], content: '' }))
    const messages: Array<Record<string, unknown>> = []
    let onmessage: ((e: { data: Record<string, unknown> }) => void) | undefined
    vi.stubGlobal('Worker', class {
      set onmessage(fn: typeof onmessage) { onmessage = fn }
      postMessage(msg: Record<string, unknown>) { messages.push(msg) }
      terminate() {}
    })
    const client = new NostrWorkerClient(sign)
    try {
      client.setRelays(['wss://relay.example'])
      client.subscribe([{ kinds: [1] }], { onEvent() {} })

      // Non-22242 event MUST be rejected without invoking signer.
      onmessage?.({ data: { type: 'sign', id: 1, relay: 'wss://relay.example', event: { kind: 37368, created_at: 1, tags: [], content: '' } } })
      // Unconfigured relay MUST be rejected.
      onmessage?.({ data: { type: 'sign', id: 2, relay: 'wss://evil.example', event: { kind: 22242, created_at: 1, tags: [['challenge', 'c'], ['relay', 'wss://evil.example']], content: '' } } })
      await vi.waitFor(() => expect(messages.filter(m => m.method === 'signed')).toHaveLength(2))
      expect(sign).not.toHaveBeenCalled()
      for (const reply of messages.filter(m => m.method === 'signed')) {
        expect(reply.error).toContain('Unauthorized')
      }
    } finally {
      client.close()
      vi.unstubAllGlobals()
    }
  })

  it('rejects unsafe direct filenames, notification URLs, unsigned group roster rumors, and colliding notification targets', () => {
    expect(safeDirectFilename('invoice\u202Egpj.exe')).toBe(false)
    expect(safeDirectFilename('CON.txt')).toBe(false)
    expect(safeDirectFilename('trailing. ')).toBe(false)
    expect(safeDirectFilename('report.pdf')).toBe(true)

    expect(() => normalizeNotificationServerUrl('http://notifications.evil.example')).toThrow()
    expect(() => normalizeNotificationServerUrl('https://user:pass@notifications.iris.to')).toThrow()
    expect(normalizeNotificationServerUrl('https://notifications.iris.to/')).toBe('https://notifications.iris.to')

    // Unsigned kind-37368 rumor without authenticatedSender MUST be rejected.
    expect(handleGroupRosterFactRumor({
      id: 'a'.repeat(64),
      pubkey: 'b'.repeat(64),
      kind: 37368,
      created_at: 1700000001,
      content: '',
      tags: [['type', 'group_roster'], ['schema', '1'], ['d', 'g1'], ['group_id', 'g1']],
    })).toBe(false)

    // Non-integer / negative created_at rejected by parseSerializedGroupRuntimeRumor.
    expect(parseSerializedGroupRuntimeRumor(JSON.stringify({
      pubkey: 'a'.repeat(64), kind: 14, content: 'hi', created_at: -5, tags: [['l', 'g1']],
    }))).toBeNull()

    // Link invite parser requires explicit purpose === 'link' and valid 64-hex fields.
    expect(parseLinkInviteInput(JSON.stringify({
      version: 2, inviter: 'a'.repeat(64), ephemeralKey: 'b'.repeat(64), sharedSecret: 'c'.repeat(64),
    }), 'd'.repeat(64))).toBeNull()
    expect(parseLinkInviteInput(JSON.stringify({
      version: 2, inviter: 'not-hex', ephemeralKey: 'b'.repeat(64), sharedSecret: 'c'.repeat(64), purpose: 'link',
    }), 'd'.repeat(64))).toBeNull()

    // 64-hex DM pubkey notification target prefers DM chat over a colliding groupId.
    const peerHex = 'a'.repeat(64)
    expect(resolveNotificationTarget(
      { chatId: peerHex, ownerPubkey: 'b'.repeat(64) },
      'b'.repeat(64),
      new Set([peerHex]),
      new Set([peerHex]),
    )).toBe('chat')
  })
})
