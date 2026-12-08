import { expect, it } from 'vitest'
import { CallOpus, isDtxPacket } from '@iris/calls/opus'
it('bundled Opus encodes speech-sized packets, decodes audio and conceals a lost packet', async () => {
  const codec = await CallOpus.open()
  let energy = 0
  for (let frame = 0; frame < 10; frame++) {
    const pcm = Float32Array.from({ length: 960 }, (_, i) => .3 * Math.sin((frame * 960 + i) * 2 * Math.PI * 440 / 48000))
    const packet = codec.encode(pcm)
    expect(packet.length).toBeGreaterThan(0)
    expect(packet.length).toBeLessThanOrEqual(1275)
    const decoded = codec.decode(packet)!
    expect(decoded.length).toBe(960)
    energy += decoded.reduce((sum, value) => sum + value * value, 0)
  }
  expect(energy).toBeGreaterThan(1)
  const concealed = codec.decode()!
  expect(concealed.length).toBe(960)
  expect(concealed.some(sample => sample !== 0)).toBe(true)
  codec.close()
  expect(codec.decode()).toBeUndefined()
})

it('suppresses silent frames via Opus DTX and resumes immediately on speech', async () => {
  const codec = await CallOpus.open()
  const speech = Float32Array.from({ length: 960 }, (_, i) => .25 * Math.sin(i * 2 * Math.PI * 440 / 48000))
  const silence = new Float32Array(960)
  for (let i = 0; i < 10; i++) expect(isDtxPacket(codec.encode(speech))).toBe(false)
  let suppressed = 0
  for (let i = 0; i < 150; i++) {
    if (isDtxPacket(codec.encode(silence))) suppressed++
  }
  expect(suppressed).toBeGreaterThan(100)
  const resumed = codec.encode(speech)
  expect(isDtxPacket(resumed)).toBe(false)
  const decoded = codec.decode(resumed)!
  expect(decoded.length).toBe(960)
  expect(decoded.reduce((sum, v) => sum + v * v, 0)).toBeGreaterThan(0.05)
  codec.close()
})
