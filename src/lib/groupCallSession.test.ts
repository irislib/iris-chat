import { describe, expect, it } from 'vitest'
import { generateIdentity, toHex } from '@fips/core'
import type { CallEndpoint } from './callSession'
import { GroupCallSession, GROUP_CALL_PORT, canonicalCompressedPeer } from './groupCallSession'
import {
  TRACK_AUDIO,
  TRACK_VIDEO_HIGH,
  TRACK_VIDEO_LOW,
  isCallV4Packet,
  peekCallV4Header,
  type CallV4Frame,
} from '@iris/calls/protocolV4'

class InMemoryFipsBus {
  private handlers = new Map<string, (ctx: { peerId?: string; src: string; payload: Uint8Array }) => void>()
  readonly wireLog: Array<{ src: string; dst: string; payload: Uint8Array }> = []

  endpointFor(peer: string): CallEndpoint {
    const normalized = canonicalCompressedPeer(peer)
    return {
      sendDatagram: async ({ dst, payload }) => {
        const dstNorm = canonicalCompressedPeer(dst)
        this.wireLog.push({ src: normalized, dst: dstNorm, payload: payload.slice() })
        const handler = this.handlers.get(dstNorm)
        if (handler) handler({ peerId: normalized.slice(2), src: normalized, payload })
      },
      registerService: (_port, handler) => {
        this.handlers.set(normalized, handler)
        return () => { this.handlers.delete(normalized) }
      },
    }
  }
}

describe('GroupCallSession pure-P2P metadata privacy, E2EE rekey, and participant helper forwarding', () => {
  it('never leaks long-term Nostr member pubkeys on the wire, uses pure-P2P participant forwarding, and revokes removed members via epoch rotation', async () => {
    const bus = new InMemoryFipsBus()
    const callId = 'ff'.repeat(16)
    const owners = ['aa', 'bb', 'cc', 'dd', 'ee'].map(ch => ch.repeat(32))
    const ids = await Promise.all(owners.map(() => generateIdentity()))
    const peers = ids.map(id => toHex(id.publicKey))
    const received = peers.map(() => [] as Array<{ from: string; frame: CallV4Frame }>)

    // 5 pure-P2P participants (zero dedicated forwarder server!):
    // peer 0 = Alice (publisher), peer 1 = desktop helper, peers 2..4 = mobile/viewer leaves.
    const sessions = peers.map((peer, idx) => new GroupCallSession({
      callId,
      ephemeralIdentity: ids[idx],
      endpoint: bus.endpointFor(peer),
      mobile: idx >= 2,
      uplinkKbps: idx === 1 ? 50_000 : 5_000,
      callbacks: { onMedia: (from, frame) => received[idx].push({ from, frame }) },
    }))

    try {
      for (let i = 0; i < sessions.length; i++) {
        for (let j = 0; j < sessions.length; j++) {
          if (i === j) continue
          sessions[i].admitMember({
            memberPubkey: owners[j],
            ephemeralPeer: peers[j],
            videoEnabled: j === 0,
            screenSharing: false,
            muted: false,
          })
        }
        // All viewers pin Alice so everyone wants HD through the participant helper!
        if (i !== 0) sessions[i].setFocusedPeer(peers[0])
      }

      // Alice uploads her HD frame ONCE to the elected participant helper, which fans it out to the other 3 peers!
      const secretFrame1 = new TextEncoder().encode('SECRET-FRAME-BEFORE-REMOVAL')
      bus.wireLog.length = 0
      const sentCount1 = await sessions[0].sendMediaFrame(TRACK_VIDEO_HIGH, secretFrame1, 100_000, { keyframe: true })
      expect(sentCount1).toBe(1)
      await new Promise(r => setTimeout(r, 15))

      for (let i = 1; i < sessions.length; i++) {
        expect(received[i]).toHaveLength(1)
        expect(received[i][0].from).toBe(owners[0])
        expect(new TextDecoder().decode(received[i][0].frame.payload)).toBe('SECRET-FRAME-BEFORE-REMOVAL')
      }

      // Wire privacy inspection: NO wire datagram may contain any long-term Nostr owner pubkey OR plaintext media!
      const allWireText = bus.wireLog.map(e => new TextDecoder('latin1').decode(e.payload)).join('\n')
      for (const owner of owners) expect(allWireText).not.toContain(owner)
      expect(allWireText).not.toContain('SECRET-FRAME-BEFORE-REMOVAL')

      // Remove peer 4 (Erin): Alice rotates epoch immediately. Even if a stale packet reaches Erin, Erin cannot decrypt Epoch 2!
      const erinPeer = peers[4]
      for (let i = 0; i < 4; i++) sessions[i].removeMember(erinPeer)
      const secretFrame2 = new TextEncoder().encode('SECRET-FRAME-AFTER-REMOVAL')
      bus.wireLog.length = 0
      await sessions[0].sendMediaFrame(TRACK_VIDEO_HIGH, secretFrame2, 200_000, { keyframe: true })
      await new Promise(r => setTimeout(r, 15))

      expect(received[1]).toHaveLength(2)
      expect(new TextDecoder().decode(received[1][1].frame.payload)).toBe('SECRET-FRAME-AFTER-REMOVAL')
      expect(received[1][1].frame.keyEpoch).toBe(2)

      // Replay an Epoch 2 packet directly to Erin — Erin MUST NOT be able to decrypt it!
      const epoch2Packet = bus.wireLog.find(w => isCallV4Packet(w.payload))!.payload
      await bus.endpointFor(peers[0]).sendDatagram({ dst: erinPeer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload: epoch2Packet })
      expect(received[4]).toHaveLength(1)

      // Verify low-layer demand stays false when nobody subscribed to TRACK_VIDEO_LOW.
      expect(sessions[0].currentDemand().wantLow).toBe(false)
      expect(sessions[0].currentDemand().wantHigh).toBe(true)
      expect(sessions[0].currentDemand().wantAudio).toBe(true)

      // Verify zero cleartext speaking/VAD bits in IC04 flags across all forwarded packets.
      for (const entry of bus.wireLog) {
        const hdr = peekCallV4Header(entry.payload)
        if (hdr) expect(hdr.flags & ~0x07).toBe(0)
      }
    } finally {
      for (const s of sessions) s.close()
    }
  })

  it('detects a key-holding malicious participant helper forging a frame via BIP-340 Schnorr origin commits', async () => {
    const bus = new InMemoryFipsBus()
    const callId = 'ee'.repeat(16)
    const aliceOwner = '11'.repeat(32)
    const bobOwner = '22'.repeat(32)
    const aliceId = await generateIdentity()
    const bobId = await generateIdentity()
    const alicePeer = toHex(aliceId.publicKey)
    const bobPeer = toHex(bobId.publicKey)

    const forgeries: string[] = []
    const alice = new GroupCallSession({
      callId,
      ephemeralIdentity: aliceId,
      endpoint: bus.endpointFor(alicePeer),
      callbacks: { onMedia: () => {} },
    })
    const bob = new GroupCallSession({
      callId,
      ephemeralIdentity: bobId,
      endpoint: bus.endpointFor(bobPeer),
      callbacks: {
        onMedia: () => {},
        onOriginForgery: member => forgeries.push(member),
      },
    })

    alice.admitMember({ memberPubkey: bobOwner, ephemeralPeer: bobPeer, videoEnabled: false, screenSharing: false, muted: false })
    bob.admitMember({ memberPubkey: aliceOwner, ephemeralPeer: alicePeer, videoEnabled: false, screenSharing: false, muted: false })

    const realAudio = new Uint8Array([0xf8, 1, 2, 3, 4, 5])
    await alice.sendMediaFrame(TRACK_AUDIO, realAudio, 20_000)
    alice.flushOriginCommit()
    expect(forgeries).toHaveLength(0)

    const realPayload = new Uint8Array([0xf8, 9, 8, 7, 6])
    const fakePayload = new Uint8Array([0xf8, 0, 0, 0, 0])
    const savedKey = (alice as any).keyRing.localMediaKey() as Uint8Array
    const { sealCallV4Frame } = await import('@iris/calls/crypto')
    const { encodeCallV4, FLAG_ENCRYPTED } = await import('@iris/calls/protocolV4')
    const fakeHeader = {
      roomTag: alice.roomTag,
      senderTag: alice.localSenderTag,
      trackId: TRACK_AUDIO,
      flags: FLAG_ENCRYPTED,
      keyEpoch: 1,
      seq: 1,
      timestampUs: 40_000,
    }
    const fakeCt = sealCallV4Frame(savedKey, fakeHeader, fakePayload)
    for (const pkt of encodeCallV4({ ...fakeHeader, payload: fakeCt })) {
      await bus.endpointFor(alicePeer).sendDatagram({ dst: bobPeer, srcPort: GROUP_CALL_PORT, dstPort: GROUP_CALL_PORT, payload: pkt })
    }
    await alice.sendMediaFrame(TRACK_AUDIO, realPayload, 40_000)
    alice.flushOriginCommit()
    expect(forgeries).toEqual([aliceOwner])

    alice.close(); bob.close()
  })
})
