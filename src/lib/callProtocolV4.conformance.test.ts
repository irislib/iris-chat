import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { fromHex, identityFromSecretKey, toHex } from '@fips/core'
import {
  OriginCommitSigner,
  OriginCommitVerifier,
  deriveMediaKey,
  openCallV4Frame,
  sealCallV4Frame,
  unwrapSenderKey,
  wrapSenderKey,
} from '@iris/calls/crypto'
import {
  CallV4Receiver,
  FLAG_ENCRYPTED,
  FLAG_KEYFRAME,
  TRACK_VIDEO_HIGH,
  buildCallV4Aad,
  computeRoomTag,
  encodeCallV4,
  senderTagFromPeer,
  type CallV4Header,
} from '@iris/calls/protocolV4'
import { CallTopology } from '@iris/calls/topology'

const VECTORS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'callProtocolV4.vectors.json')

async function computeCanonicalVectors() {
  const roomId = 'iris-group-conformance-room-v4'
  const roomTag = computeRoomTag(roomId)

  // Deterministic secp256k1 secrets chosen so Alice is 03-parity and Bob is 02-parity (testing both parities!).
  const aliceSecret = fromHex('11'.repeat(32))
  const bobSecret = fromHex('22'.repeat(32))
  const carolSecret = fromHex('33'.repeat(32))
  const alice = await identityFromSecretKey(aliceSecret)
  const bob = await identityFromSecretKey(bobSecret)
  const carol = await identityFromSecretKey(carolSecret)

  const alicePeer = toHex(alice.publicKey)
  const bobPeer = toHex(bob.publicKey)
  const carolPeer = toHex(carol.publicKey)
  const aliceTag = senderTagFromPeer(alicePeer)

  const senderSecret = fromHex('a5'.repeat(32))
  const epoch = 7
  const mediaKey = deriveMediaKey(senderSecret, roomTag)

  // Deterministic 2500-byte Annex B H.264-like payload -> 3 IC04 fragments (1100 + 1100 + 316 with 16B AEAD tag).
  const plaintext = new Uint8Array(2500)
  plaintext.set([0, 0, 0, 1, 0x65], 0)
  for (let i = 5; i < plaintext.length; i++) plaintext[i] = (i * 37 + 13) & 0xff

  const header: CallV4Header = {
    roomTag,
    senderTag: aliceTag,
    trackId: TRACK_VIDEO_HIGH,
    flags: FLAG_KEYFRAME | FLAG_ENCRYPTED,
    keyEpoch: epoch,
    seq: 42,
    timestampUs: 1_234_567_890_123,
  }
  const aad = buildCallV4Aad(header)
  const ciphertext = sealCallV4Frame(mediaKey, header, plaintext)
  const packets = encodeCallV4({ ...header, payload: ciphertext })

  const wrappedForBob = wrapSenderKey(alice.secretKey, bobPeer, roomTag, epoch, senderSecret)
  const wrappedForCarol = wrapSenderKey(alice.secretKey, carolPeer, roomTag, epoch, senderSecret)

  const signer = new OriginCommitSigner(alice, roomTag, aliceTag)
  signer.record(header, ciphertext)
  const commit = signer.flush()!

  // Deterministic 6-peer topology for HRW Rendezvous consensus across TS and Rust.
  const peers = [
    { peer: alicePeer, direct: true, rttMs: 25, uplinkKbps: 20_000, mobile: false, background: false, maxFanout: 12 },
    { peer: bobPeer, direct: true, rttMs: 30, uplinkKbps: 18_000, mobile: false, background: false, maxFanout: 12 },
    { peer: carolPeer, direct: true, rttMs: 40, uplinkKbps: 15_000, mobile: false, background: false, maxFanout: 12 },
    { peer: '02' + '44'.repeat(32), direct: true, rttMs: 35, uplinkKbps: 12_000, mobile: false, background: false, maxFanout: 12 },
    { peer: '02' + '55'.repeat(32), direct: true, rttMs: 50, uplinkKbps: 5_000, mobile: true, background: false, maxFanout: 0 },
    { peer: '02' + '66'.repeat(32), direct: false, rttMs: 90, uplinkKbps: 50_000, mobile: false, background: false, maxFanout: 12 },
  ]
  const topology = new CallTopology(alicePeer)
  for (const cap of peers) topology.updateCapability(cap)
  const routeAlice = topology.routeForSender(alicePeer, aliceTag)
  const routeMobile = topology.routeForSender(peers[4].peer, senderTagFromPeer(peers[4].peer))

  return {
    roomId,
    roomTagHex: toHex(roomTag),
    aliceSecretHex: toHex(aliceSecret),
    alicePeerHex: alicePeer,
    aliceXOnlyHex: toHex(alice.xOnlyPubkey),
    aliceSenderTag: aliceTag,
    bobSecretHex: toHex(bobSecret),
    bobPeerHex: bobPeer,
    carolSecretHex: toHex(carolSecret),
    carolPeerHex: carolPeer,
    senderSecretHex: toHex(senderSecret),
    epoch,
    mediaKeyHex: toHex(mediaKey),
    header: {
      senderTag: header.senderTag,
      trackId: header.trackId,
      flags: header.flags,
      keyEpoch: header.keyEpoch,
      seq: header.seq,
      timestampUs: header.timestampUs,
    },
    aadHex: toHex(aad),
    plaintextHex: toHex(plaintext),
    ciphertextHex: toHex(ciphertext),
    packetsHex: packets.map(toHex),
    wrappedForBobHex: wrappedForBob,
    wrappedForCarolHex: wrappedForCarol,
    originCommit: commit,
    topology: {
      peers,
      eligibleHelpers: topology.eligibleHelpers(),
      routeAlice,
      routeMobile,
    },
  }
}

describe('IC04 cross-language conformance vectors', () => {
  it('matches canonical IC04 wire, SFrame AEAD, ECDH key-wrap, Schnorr commit, and HRW topology vectors', async () => {
    const computed = await computeCanonicalVectors()
    if (process.env.WRITE_VECTORS === '1' || !existsSync(VECTORS_PATH)) {
      writeFileSync(VECTORS_PATH, `${JSON.stringify(computed, null, 2)}\n`)
    }
    const fixture = JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))

    // Deterministic fields must match bit-for-bit (Schnorr uses randomized aux_rand, so verify signature semantically).
    expect(computed.roomTagHex).toBe(fixture.roomTagHex)
    expect(computed.alicePeerHex).toBe(fixture.alicePeerHex)
    expect(computed.bobPeerHex).toBe(fixture.bobPeerHex)
    expect(computed.carolPeerHex).toBe(fixture.carolPeerHex)
    expect(computed.aliceSenderTag).toBe(fixture.aliceSenderTag)
    expect(computed.mediaKeyHex).toBe(fixture.mediaKeyHex)
    expect(computed.aadHex).toBe(fixture.aadHex)
    expect(computed.ciphertextHex).toBe(fixture.ciphertextHex)
    expect(computed.packetsHex).toEqual(fixture.packetsHex)
    expect(computed.wrappedForBobHex).toBe(fixture.wrappedForBobHex)
    expect(computed.wrappedForCarolHex).toBe(fixture.wrappedForCarolHex)
    expect(computed.originCommit.entries).toEqual(fixture.originCommit.entries)
    expect(computed.topology).toEqual(fixture.topology)

    // Verify full decode/unwrap/open/Schnorr verification from fixture bytes.
    const roomTag = fromHex(fixture.roomTagHex)
    const bobSecret = fromHex(fixture.bobSecretHex)
    const unwrapped = unwrapSenderKey(bobSecret, fixture.alicePeerHex, roomTag, fixture.epoch, fixture.wrappedForBobHex)
    expect(unwrapped && toHex(unwrapped)).toBe(fixture.senderSecretHex)

    const receiver = new CallV4Receiver(roomTag)
    let reassembled = null
    for (const pktHex of fixture.packetsHex) {
      reassembled = receiver.receive(fromHex(pktHex), 1000)
    }
    expect(reassembled).not.toBeNull()
    const opened = openCallV4Frame(fromHex(fixture.mediaKeyHex), reassembled!, reassembled!.payload)
    expect(opened && toHex(opened)).toBe(fixture.plaintextHex)

    const verifier = new OriginCommitVerifier(roomTag)
    verifier.registerSender(fixture.aliceSenderTag, fromHex(fixture.aliceXOnlyHex))
    verifier.observeFrame(reassembled!, reassembled!.payload)
    const verifyRes = verifier.verifyCommit(fixture.originCommit)
    expect(verifyRes).toEqual({ ok: true, verified: 1, forged: 0 })
  })
})
