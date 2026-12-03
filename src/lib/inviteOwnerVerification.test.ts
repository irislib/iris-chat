import { describe, expect, it, vi } from 'vitest'
import { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools'
import { AppKeys, type Invite, type NdrRuntime } from 'nostr-double-ratchet'
import { ensureVerifiedInviteOwnerAppKeys } from './inviteOwnerVerification'

function createSignedAppKeysEvent(ownerSecretKey: Uint8Array, devicePubkeys: string[], createdAt: number) {
  const appKeys = new AppKeys(
    devicePubkeys.map((identityPubkey) => ({ identityPubkey, createdAt }))
  )
  const unsigned = appKeys.getEvent({ ownerPubkey: getPublicKey(ownerSecretKey), createdAt })
  return finalizeEvent(unsigned, ownerSecretKey)
}

function createFakeClient() {
  const handlers: { event: Array<(ev: { rawEvent: () => unknown }) => void>; eose: Array<() => void> } = {
    event: [],
    eose: [],
  }
  let started = false
  let stopped = false
  const sub = {
    on(name: string, fn: (...args: any[]) => void) {
      if (name === 'event') handlers.event.push(fn)
      if (name === 'eose') handlers.eose.push(fn)
      return sub
    },
    start() { started = true },
    stop() { stopped = true },
  }
  return {
    client: {
      subscribe: vi.fn(() => sub as any),
    },
    emitEvent(raw: unknown) {
      for (const fn of [...handlers.event]) fn({ rawEvent: () => raw })
    },
    emitEose() {
      for (const fn of [...handlers.eose]) fn()
    },
    isStarted: () => started,
    isStopped: () => stopped,
  }
}

describe('ensureVerifiedInviteOwnerAppKeys', () => {
  it('applies owner-signed AppKeys and resolves on EOSE when the invite device is authorized', async () => {
    const ownerSk = generateSecretKey()
    const ownerPk = getPublicKey(ownerSk)
    const devicePk = getPublicKey(generateSecretKey())
    const fake = createFakeClient()
    const applyTrustedAppKeysSnapshot = vi.fn().mockResolvedValue('advanced')
    const runtime = {
      applyTrustedAppKeysSnapshot,
      getKnownDeviceIdentityPubkeysForOwner: () => [],
    } as unknown as NdrRuntime

    const promise = ensureVerifiedInviteOwnerAppKeys(
      runtime,
      { ownerPubkey: ownerPk, inviter: devicePk } as Invite,
      { client: fake.client, timeoutMs: 2000 }
    )

    expect(fake.isStarted()).toBe(true)
    fake.emitEvent(createSignedAppKeysEvent(ownerSk, [devicePk], 1700000000))
    fake.emitEose()

    await expect(promise).resolves.toBe(true)
    expect(fake.isStopped()).toBe(true)
    expect(applyTrustedAppKeysSnapshot).toHaveBeenCalledTimes(1)
    expect(applyTrustedAppKeysSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerPubkey: ownerPk,
        createdAt: 1700000000,
      })
    )
  })

  it('resolves immediately when authorized AppKeys arrive live after EOSE', async () => {
    const ownerSk = generateSecretKey()
    const ownerPk = getPublicKey(ownerSk)
    const devicePk = getPublicKey(generateSecretKey())
    const fake = createFakeClient()
    const applyTrustedAppKeysSnapshot = vi.fn().mockResolvedValue('advanced')
    const runtime = {
      applyTrustedAppKeysSnapshot,
      getKnownDeviceIdentityPubkeysForOwner: () => [],
    } as unknown as NdrRuntime

    const promise = ensureVerifiedInviteOwnerAppKeys(
      runtime,
      { ownerPubkey: ownerPk, inviter: devicePk } as Invite,
      { client: fake.client, timeoutMs: 2000 }
    )

    fake.emitEose()
    fake.emitEvent(createSignedAppKeysEvent(ownerSk, [devicePk], 1700000005))

    await expect(promise).resolves.toBe(true)
    expect(applyTrustedAppKeysSnapshot).toHaveBeenCalledTimes(1)
  })

  it('returns false for a spoofed invite whose device is not in the owner AppKeys', async () => {
    const victimSk = generateSecretKey()
    const victimPk = getPublicKey(victimSk)
    const realDevicePk = getPublicKey(generateSecretKey())
    const attackerDevicePk = getPublicKey(generateSecretKey())
    const fake = createFakeClient()
    const applyTrustedAppKeysSnapshot = vi.fn().mockResolvedValue('advanced')
    const runtime = {
      applyTrustedAppKeysSnapshot,
      getKnownDeviceIdentityPubkeysForOwner: () => [],
    } as unknown as NdrRuntime

    const promise = ensureVerifiedInviteOwnerAppKeys(
      runtime,
      { ownerPubkey: victimPk, inviter: attackerDevicePk } as Invite,
      { client: fake.client, timeoutMs: 30 }
    )

    fake.emitEvent(createSignedAppKeysEvent(victimSk, [realDevicePk], 1700000000))
    fake.emitEose()

    await expect(promise).resolves.toBe(false)
    expect(applyTrustedAppKeysSnapshot).toHaveBeenCalledTimes(1)
    const applied = applyTrustedAppKeysSnapshot.mock.calls[0][0].appKeys as AppKeys
    expect(applied.getAllDevices().map((d) => d.identityPubkey)).toEqual([realDevicePk])
  })

  it('ignores AppKeys events signed by a different author pubkey', async () => {
    const victimPk = getPublicKey(generateSecretKey())
    const attackerSk = generateSecretKey()
    const attackerDevicePk = getPublicKey(generateSecretKey())
    const fake = createFakeClient()
    const applyTrustedAppKeysSnapshot = vi.fn().mockResolvedValue('advanced')
    const runtime = {
      applyTrustedAppKeysSnapshot,
      getKnownDeviceIdentityPubkeysForOwner: () => [],
    } as unknown as NdrRuntime

    const promise = ensureVerifiedInviteOwnerAppKeys(
      runtime,
      { ownerPubkey: victimPk, inviter: attackerDevicePk } as Invite,
      { client: fake.client, timeoutMs: 30 }
    )

    fake.emitEvent(createSignedAppKeysEvent(attackerSk, [attackerDevicePk], 1700000000))
    fake.emitEose()

    await expect(promise).resolves.toBe(false)
    expect(applyTrustedAppKeysSnapshot).not.toHaveBeenCalled()
  })

  it('skips network lookup when runtime already authorizes the device for the claimed owner', async () => {
    const ownerPk = getPublicKey(generateSecretKey())
    const devicePk = getPublicKey(generateSecretKey())
    const fake = createFakeClient()
    const applyTrustedAppKeysSnapshot = vi.fn()
    const runtime = {
      applyTrustedAppKeysSnapshot,
      getKnownDeviceIdentityPubkeysForOwner: () => [devicePk],
    } as unknown as NdrRuntime

    await expect(
      ensureVerifiedInviteOwnerAppKeys(
        runtime,
        { ownerPubkey: ownerPk, inviter: devicePk } as Invite,
        { client: fake.client, timeoutMs: 2000 }
      )
    ).resolves.toBe(true)
    expect(fake.client.subscribe).not.toHaveBeenCalled()
    expect(applyTrustedAppKeysSnapshot).not.toHaveBeenCalled()
  })
})
