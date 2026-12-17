import { describe, expect, it, vi } from 'vitest'
import { identityFromSecretKey, toHex } from '@fips/core'
import type { CallEndpoint } from './callSession'
import { GroupCallSession, GROUP_CALL_PORT, canonicalCompressedPeer } from './groupCallSession'
import {
  GROUP_CALL_SIGNAL_KIND,
  buildGroupCallSignalTags,
  encodeGroupCallSignal,
  generateGroupCallId,
  parseGroupCallSignal,
} from './groupCallSignal'
import {
  activeGroupCalls,
  handleGroupRosterChanged,
  handleIncomingGroupCallSignal,
  registerGroupCallTransport,
  resetGroupCalls,
} from './groupCalls'
import { get } from 'svelte/store'
import {
  TRACK_AUDIO,
  TRACK_VIDEO_HIGH,
  isCallV4Bundle,
  isCallV4Packet,
  peekCallV4Header,
  type CallV4Frame,
} from '@iris/calls/protocolV4'
import { isOriginCommitPacket } from '@iris/calls/crypto'

function deterministicIdentities(count: number) {
  return Promise.all(
    Array.from({ length: count }, (_, idx) => {
      const sk = new Uint8Array(32)
      sk[31] = (idx + 1) & 0xff
      sk[30] = ((idx + 1) >> 8) & 0xff
      sk[0] = 0x42
      return identityFromSecretKey(sk)
    }),
  )
}

describe('iris-chat IC04 64-member group calls, @iris/calls 0.1.4 scaling, silent-helper failover, and wire metadata privacy', () => {
  it('scales to 64 participants with listener-sharded helpers, IC4B bundling, compact IC4C disjoint commits, E2EE top-4 cap, deafen suppression, and zero owner-pubkey leakage', { timeout: 15_000 }, async () => {
    const N = 64
    const callId = 'cc'.repeat(16)
    const ids = await deterministicIdentities(N)
    const peers = ids.map(id => canonicalCompressedPeer(toHex(id.publicKey)))
    const owners = Array.from({ length: N }, (_, i) => (i + 1).toString(16).padStart(64, 'a'))
    const directAll = new Set(peers)

    const handlers = new Map<string, (ctx: { peerId?: string; src: string; payload: Uint8Array }) => void>()
    const received = Array.from({ length: N }, () => [] as Array<{ from: string; frame: CallV4Frame }>)
    const sentFrom = Array.from({ length: N }, () => [] as Array<{ dst: string; payload: Uint8Array }>)

    const makeEndpoint = (idx: number): CallEndpoint => {
      const myPeer = peers[idx]
      return {
        sendDatagram: async ({ dst, payload }) => {
          const dstNorm = canonicalCompressedPeer(dst)
          const copy = payload.slice()
          sentFrom[idx].push({ dst: dstNorm, payload: copy })
          const handler = handlers.get(dstNorm)
          if (handler) queueMicrotask(() => handler({ peerId: myPeer.slice(2), src: myPeer, payload: copy }))
        },
        registerService: (_port, handler) => {
          handlers.set(myPeer, handler)
          return () => { handlers.delete(myPeer) }
        },
      }
    }

    // Peers 0..15: foreground desktops (eligible helpers); Peers 16..63: mobile/leaves
    const sessions = peers.map((_, idx) => new GroupCallSession({
      callId,
      ephemeralIdentity: ids[idx],
      endpoint: makeEndpoint(idx),
      mobile: idx >= 16,
      uplinkKbps: idx < 16 ? 30_000 : 4_000,
      getDirectPeers: () => directAll,
      enableTimer: false,
      callbacks: { onMedia: (from, frame) => received[idx].push({ from, frame }) },
    }))

    try {
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i === j) continue
          sessions[i].admitMember({
            memberPubkey: owners[j],
            ephemeralPeer: peers[j],
            videoEnabled: false,
            screenSharing: false,
            muted: false,
          })
        }
      }
      await new Promise(r => setTimeout(r, 60))

      // All 64 peers converge on assisted mode & the exact same top-8 quantized helper pool.
      const top8 = sessions[0].metrics().eligibleHelpers.slice(0, 8)
      expect(top8).toHaveLength(8)
      for (let i = 0; i < N; i++) {
        const m = sessions[i].metrics()
        expect(m.mode).toBe('assisted')
        expect(m.eligibleHelpers.slice(0, 8)).toEqual(top8)
      }

      // Peer 40 deafens -> receives 0 audio frames.
      sessions[40].setListenEnabled(false)
      await new Promise(r => setTimeout(r, 20))

      // Mobile leaf peer 25 uploads to 4 listener-sharded helpers (not 1 helper -> 62, not 63 mesh!).
      const speakerIdx = 25
      const uploadHelpers = sessions[speakerIdx].metrics().uploadHelpers
      expect(uploadHelpers).toHaveLength(4)
      sentFrom[speakerIdx].length = 0
      const opus = new Uint8Array(48).fill(0xf8)
      const FRAMES = 5
      for (let f = 0; f < FRAMES; f++) {
        const uploaded = await sessions[speakerIdx].sendMediaFrame(TRACK_AUDIO, opus, 40_000 * (f + 1), { keyframe: true })
        expect(uploaded).toBe(4)
      }
      // Flush helper IC4B bundles so all 62 listeners receive audio before the periodic IC4C origin commit arrives.
      await new Promise(r => setTimeout(r, 25))
      for (const h of top8) sessions[peers.indexOf(h)].tick(performance.now())
      await new Promise(r => setTimeout(r, 30))
      sessions[speakerIdx].flushOriginCommit()
      await new Promise(r => setTimeout(r, 30))

      // Compact binary IC4C origin commit: sent ONLY to disjoint commit helper (1 pkt, NOT 63 JSON!).
      const commitHelper = sessions[speakerIdx].metrics().commitHelper!
      expect(uploadHelpers).not.toContain(commitHelper)
      const commitPackets = sentFrom[speakerIdx].filter(p => isOriginCommitPacket(p.payload))
      expect(commitPackets.length).toBeGreaterThanOrEqual(1)
      expect(commitPackets.length).toBeLessThanOrEqual(2)
      for (const pkt of commitPackets) {
        expect(pkt.dst).toBe(commitHelper)
        expect(uploadHelpers).not.toContain(pkt.dst)
      }

      // All 62 listening peers received all 5 frames across listener-sharded helpers!
      for (let i = 0; i < N; i++) {
        if (i === speakerIdx || i === 40) {
          expect(received[i]).toHaveLength(0)
        } else {
          expect(received[i]).toHaveLength(FRAMES)
          expect(received[i][0].from).toBe(owners[speakerIdx])
        }
      }

      // Cross-speaker IC4B bundling: verify helpers emitted opaque IC4B bundles!
      const helperBundles = top8.reduce((sum, h) => sum + (sessions[peers.indexOf(h)].metrics().forwarderStats?.audioBundlesSent ?? 0), 0)
      expect(helperBundles).toBeGreaterThan(0)

      // Disjoint commit helper verified & relayed binary IC4C commit to listeners!
      expect(sessions[0].metrics().originVerified).toBe(FRAMES)
      expect(sessions[63].metrics().originVerified).toBe(FRAMES)
      expect(sessions[0].metrics().originForged).toBe(0)

      // Idle refresh on a mobile leaf is bounded O(helpers), never an O(N) 63-peer storm.
      const leafIdx = 26
      sentFrom[leafIdx].length = 0
      const idleBase = performance.now()
      sessions[leafIdx].tick(idleBase + 2000)
      sessions[leafIdx].tick(idleBase + 4000)
      expect(sentFrom[leafIdx].length).toBeLessThanOrEqual(32)
      expect(sessions[leafIdx].preferredDirectPeers().length).toBeLessThanOrEqual(8)

      // Wire privacy inspection across ALL datagrams from speaker & primary helper: zero Nostr owner pubkeys!
      const primaryIdx = peers.indexOf(uploadHelpers[0])
      const inspectedWire = [...sentFrom[speakerIdx], ...sentFrom[primaryIdx]]
        .map(e => new TextDecoder('latin1').decode(e.payload))
        .join('\n')
      for (const owner of owners) {
        expect(inspectedWire).not.toContain(owner)
      }
      // Verify IC4B bundles were seen on helper wire output.
      expect(sentFrom[primaryIdx].some(p => isCallV4Bundle(p.payload))).toBe(true)

      // Roster revocation: remove peer 63 by Nostr owner pubkey -> epoch increments & peer 63 cannot decrypt.
      const beforeEpoch = sessions[speakerIdx].metrics().epoch
      sessions[speakerIdx].removeMemberByOwner(owners[63])
      expect(sessions[speakerIdx].metrics().epoch).toBe(beforeEpoch + 1)
      const count63Before = received[63].length
      const count0Before = received[0].length
      await sessions[speakerIdx].sendMediaFrame(TRACK_AUDIO, new Uint8Array([0xf8, 9, 9, 9]), 999_000, { keyframe: true })
      for (const h of top8) sessions[peers.indexOf(h)].tick(performance.now())
      await new Promise(r => setTimeout(r, 40))
      expect(received[0].length).toBe(count0Before + 1)
      expect(received[63].length).toBe(count63Before)
    } finally {
      for (const s of sessions) s.close()
    }
  })

  it('handles fast silent 1-helper failover (~4s), local direct disconnect, standby crash, and 0-helper degraded guard', async () => {
    const N = 16 // > maxSafeMeshPeers (12) so 0 helpers triggers degraded guard
    const callId = 'dd'.repeat(16)
    const ids = await deterministicIdentities(N)
    const peers = ids.map(id => canonicalCompressedPeer(toHex(id.publicKey)))
    const owners = Array.from({ length: N }, (_, i) => (i + 1).toString(16).padStart(64, 'b'))
    const directSets = peers.map(() => new Set(peers))
    const dead = new Set<number>()

    const handlers = new Map<string, (ctx: { peerId?: string; src: string; payload: Uint8Array }) => void>()
    const received = Array.from({ length: N }, () => [] as Array<{ from: string; frame: CallV4Frame }>)
    const sentFrom = Array.from({ length: N }, () => [] as Array<{ dst: string; payload: Uint8Array }>)

    const makeEndpoint = (idx: number): CallEndpoint => {
      const myPeer = peers[idx]
      return {
        sendDatagram: async ({ dst, payload }) => {
          if (dead.has(idx)) return
          const dstNorm = canonicalCompressedPeer(dst)
          const copy = payload.slice()
          sentFrom[idx].push({ dst: dstNorm, payload: copy })
          const dstIdx = peers.indexOf(dstNorm)
          if (dstIdx >= 0 && dead.has(dstIdx)) return
          const handler = handlers.get(dstNorm)
          if (handler) queueMicrotask(() => handler({ peerId: myPeer.slice(2), src: myPeer, payload: copy }))
        },
        registerService: (_port, handler) => {
          handlers.set(myPeer, handler)
          return () => { handlers.delete(myPeer) }
        },
      }
    }

    // 4 desktop helpers (0..3) + 12 mobile leaves (4..15) sharing one deterministic test clock.
    let simNow = 10_000
    const sessions = peers.map((_, idx) => new GroupCallSession({
      callId,
      ephemeralIdentity: ids[idx],
      endpoint: makeEndpoint(idx),
      mobile: idx >= 4,
      uplinkKbps: idx < 4 ? 25_000 : 4_000,
      getDirectPeers: () => directSets[idx],
      enableTimer: false,
      now: () => simNow,
      callbacks: { onMedia: (from, frame) => received[idx].push({ from, frame }) },
    }))

    try {
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i === j) continue
          sessions[i].admitMember({
            memberPubkey: owners[j],
            ephemeralPeer: peers[j],
            videoEnabled: false,
            screenSharing: false,
            muted: false,
          })
        }
      }
      await new Promise(r => setTimeout(r, 40))

      const speakerIdx = 8
      const listenerIdx = 12
      const primaryHelper = sessions[speakerIdx].metrics().primaryHelper!
      const primaryIdx = peers.indexOf(primaryHelper)
      expect(primaryIdx).toBeGreaterThanOrEqual(0)

      // 1. Silent 1-helper crash (no leave packet, direct link still looks open -> ping/liveness expires at ~4s!).
      dead.add(primaryIdx)
      for (let step = 1; step <= 4; step++) {
        simNow += 1500
        for (let i = 0; i < N; i++) {
          if (!dead.has(i)) sessions[i].tick(simNow)
        }
        await new Promise(r => setTimeout(r, 15))
      }
      expect(sessions[speakerIdx].metrics(simNow).primaryHelper).not.toBe(primaryHelper)
      expect(sessions[speakerIdx].metrics(simNow).mode).toBe('assisted')

      // Audio resumes seamlessly through failover helper!
      received[listenerIdx].length = 0
      await sessions[speakerIdx].sendMediaFrame(TRACK_AUDIO, new Uint8Array([0xf8, 7, 7, 7]), 40_000, { keyframe: true })
      await new Promise(r => setTimeout(r, 15))
      for (let h = 0; h < 4; h++) if (!dead.has(h)) sessions[h].tick(simNow + 40)
      await new Promise(r => setTimeout(r, 30))
      expect(received[listenerIdx].length).toBeGreaterThanOrEqual(1)

      // 2. Local WebRTC disconnects on remaining helpers -> stale remoteCap.direct cleared immediately -> 0-helper degraded guard!
      for (let h = 0; h < 4; h++) {
        dead.add(h)
        directSets[speakerIdx].delete(peers[h])
      }
      simNow += 100
      sessions[speakerIdx].refreshTopology(simNow)
      expect(sessions[speakerIdx].metrics(simNow).healthMode).toBe('degraded')
      expect(sessions[speakerIdx].metrics(simNow).eligibleHelpers).toHaveLength(0)

      // 0-helper guard caps direct audio fanout <= 4 (NEVER 15x/63x full mesh!) and sheds video to 0.
      sentFrom[speakerIdx].length = 0
      await sessions[speakerIdx].sendMediaFrame(TRACK_AUDIO, new Uint8Array([0xf8, 5, 5]), 80_000, { keyframe: true })
      const audioTargets = new Set(sentFrom[speakerIdx].filter(p => isCallV4Packet(p.payload)).map(p => p.dst))
      expect(audioTargets.size).toBeLessThanOrEqual(4)
      expect(audioTargets.size).toBeGreaterThanOrEqual(1)

      const videoSent = await sessions[speakerIdx].sendMediaFrame(TRACK_VIDEO_HIGH, new Uint8Array(600).fill(3), 80_000, { keyframe: true })
      expect(videoSent).toBe(0)
    } finally {
      for (const s of sessions) s.close()
    }
  })

  it('validates private group-call signals with zero p-tags, rejects non-members/expired rumors, and revokes on roster change', () => {
    resetGroupCalls()
    const alice = '11'.repeat(32)
    const bob = '22'.repeat(32)
    const stranger = '99'.repeat(32)
    const groupId = 'group-privacy-1'
    const callId = generateGroupCallId()
    const ephemeralPeer = '02' + 'ab'.repeat(32)

    const sendMock = vi.fn(async () => null)
    registerGroupCallTransport(sendMock, id => id === groupId ? {
      id: groupId,
      name: 'Friends',
      members: [alice, bob],
      accepted: true,
    } : undefined)

    // Tags carry ONLY expiration — zero `p` tags or long-term pubkeys.
    const tags = buildGroupCallSignalTags(1_700_000_000)
    expect(tags).toEqual([['expiration', '1700000090']])
    expect(tags.some(t => t[0] === 'p')).toBe(false)
    expect(GROUP_CALL_SIGNAL_KIND).toBe(25051)
    expect(GROUP_CALL_PORT).toBe(39513)

    const encoded = encodeGroupCallSignal({
      t: 'join',
      callId,
      peer: ephemeralPeer,
      video: true,
      screen: false,
      muted: false,
    })
    // Wire signal payload carries ONLY ephemeral FIPS peer, never owner pubkeys.
    expect(encoded).not.toContain(alice)
    expect(encoded).not.toContain(bob)
    expect(parseGroupCallSignal(encoded)).toEqual({
      v: 1,
      t: 'join',
      callId,
      peer: ephemeralPeer,
      video: true,
      screen: false,
      muted: false,
    })

    // Malformed payloads rejected cleanly.
    expect(parseGroupCallSignal('{"v":2}')).toBeNull()
    expect(parseGroupCallSignal('not-json')).toBeNull()
    expect(parseGroupCallSignal(JSON.stringify({ v: 1, t: 'join', callId: 'short', peer: ephemeralPeer, video: false, screen: false, muted: false }))).toBeNull()

    // Stranger cannot advertise an active call in the group.
    handleIncomingGroupCallSignal(groupId, stranger, encoded)
    expect(get(activeGroupCalls).get(groupId)).toBeUndefined()

    // Expired rumor ignored.
    handleIncomingGroupCallSignal(groupId, bob, encoded, Math.floor(Date.now() / 1000) - 10)
    expect(get(activeGroupCalls).get(groupId)).toBeUndefined()

    // Valid member signal creates active call notice.
    handleIncomingGroupCallSignal(groupId, bob, encoded)
    expect(get(activeGroupCalls).get(groupId)?.participants).toHaveLength(1)
    expect(get(activeGroupCalls).get(groupId)?.participants[0].pubkey).toBe(bob)

    // Roster change removing Bob immediately clears Bob from active call notice.
    handleGroupRosterChanged(groupId, [alice])
    expect(get(activeGroupCalls).get(groupId)).toBeUndefined()

    resetGroupCalls()
  })

  it('shards HD video across 3 helpers in a 16-member call while keeping audio on 1 helper', { timeout: 15_000 }, async () => {
    const N = 16
    const callId = 'dd'.repeat(16)
    const ids = await deterministicIdentities(N)
    const peers = ids.map(id => canonicalCompressedPeer(toHex(id.publicKey)))
    const owners = Array.from({ length: N }, (_, i) => (i + 1).toString(16).padStart(64, 'b'))
    const directAll = new Set(peers)

    const handlers = new Map<string, (ctx: { peerId?: string; src: string; payload: Uint8Array }) => void>()
    const receivedAudio = Array.from({ length: N }, () => 0)
    const receivedHd = Array.from({ length: N }, () => 0)
    const sentFrom = Array.from({ length: N }, () => [] as Array<{ dst: string; payload: Uint8Array }>)

    const makeEndpoint = (idx: number): CallEndpoint => {
      const myPeer = peers[idx]
      return {
        sendDatagram: async ({ dst, payload }) => {
          const dstNorm = canonicalCompressedPeer(dst)
          const copy = payload.slice()
          sentFrom[idx].push({ dst: dstNorm, payload: copy })
          const handler = handlers.get(dstNorm)
          if (handler) queueMicrotask(() => handler({ peerId: myPeer.slice(2), src: myPeer, payload: copy }))
        },
        registerService: (_port, handler) => {
          handlers.set(myPeer, handler)
          return () => { handlers.delete(myPeer) }
        },
      }
    }

    // Peer 0 = presenter (mobile/non-helper), Peers 1..4 = foreground desktop helpers, Peers 5..15 = mobile viewers.
    const sessions = peers.map((_, idx) => new GroupCallSession({
      callId,
      ephemeralIdentity: ids[idx],
      endpoint: makeEndpoint(idx),
      mobile: idx < 1 || idx > 4,
      uplinkKbps: idx >= 1 && idx <= 4 ? 30_000 : 4_000,
      getDirectPeers: () => directAll,
      enableTimer: false,
      callbacks: {
        onMedia: (_from, frame) => {
          if (frame.trackId === TRACK_AUDIO) receivedAudio[idx]++
          if (frame.trackId === TRACK_VIDEO_HIGH) receivedHd[idx]++
        },
      },
    }))

    try {
      for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
          if (i === j) continue
          sessions[i].admitMember({
            memberPubkey: owners[j],
            ephemeralPeer: peers[j],
            videoEnabled: j === 0,
            screenSharing: false,
            muted: false,
          })
        }
        if (i !== 0) sessions[i].setFocusedPeer(peers[0])
      }
      await new Promise(r => setTimeout(r, 80))

      sentFrom[0].length = 0
      await sessions[0].sendMediaFrame(TRACK_AUDIO, new Uint8Array(40).fill(0x33), 20_000, { keyframe: true })
      await sessions[0].sendMediaFrame(TRACK_VIDEO_HIGH, new Uint8Array(4500).fill(0x44), 33_000, { keyframe: true })
      await new Promise(r => setTimeout(r, 60))

      const audioTargets = new Set(
        sentFrom[0]
          .filter(p => isCallV4Packet(p.payload) && peekCallV4Header(p.payload)?.trackId === TRACK_AUDIO)
          .map(p => p.dst),
      )
      const hdTargets = new Set(
        sentFrom[0]
          .filter(p => isCallV4Packet(p.payload) && peekCallV4Header(p.payload)?.trackId === TRACK_VIDEO_HIGH)
          .map(p => p.dst),
      )

      expect(audioTargets.size).toBe(1)
      expect(hdTargets.size).toBe(3)
      for (const h of audioTargets) expect(hdTargets.has(h)).toBe(true)

      for (let i = 1; i < N; i++) {
        expect(receivedAudio[i]).toBeGreaterThanOrEqual(1)
        expect(receivedHd[i]).toBeGreaterThanOrEqual(1)
      }
    } finally {
      for (const s of sessions) s.close()
    }
  })
})
