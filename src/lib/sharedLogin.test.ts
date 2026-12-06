import { describe, expect, it } from 'vitest'
import { generateSecretKey, getPublicKey, nip44 } from 'nostr-tools'
import { finalizeEvent } from 'nostr-tools/pure'
import { isSharedLoginEnabled as isSharedLoginEnabledCore } from '@iris/identity/sharedLogin'
import { SharedLoginSigner } from './nostrClient'

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
  }
}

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
})
