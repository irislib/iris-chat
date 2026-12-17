// @vitest-environment node
import 'fake-indexeddb/auto'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'svelte/server'
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools'
import { getAnimalName } from '../lib/animalNames'
import { identity } from '../lib/identity'

const sharedLoginMock = vi.hoisted(() => ({
  origin: 'http://login.npub1testpublisher.iris.localhost:8080',
  removeAccount: vi.fn(async (_pubkey: string) => true),
  getSession: vi.fn(async () => ({
    status: 'signed_out' as const,
    activeAccount: null,
    accounts: [],
    updatedAt: 0,
  })),
}))

vi.mock('../lib/sharedLogin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/sharedLogin')>()
  return {
    ...actual,
    isSharedLoginEnabled: vi.fn(() => true),
    getSharedLoginOrigin: vi.fn(() => sharedLoginMock.origin),
    sharedLogin: {
      ...actual.sharedLogin,
      getOrigin: () => sharedLoginMock.origin,
      isEnabled: () => true,
      getSession: sharedLoginMock.getSession,
      removeAccount: sharedLoginMock.removeAccount,
    },
  }
})

import LoginView from './LoginView.svelte'
import SettingsView from './SettingsView.svelte'

const loginViewSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src', 'components', 'LoginView.svelte'),
  'utf8',
)
const settingsViewSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src', 'components', 'SettingsView.svelte'),
  'utf8',
)

afterEach(() => {
  identity.set(null)
  sharedLoginMock.removeAccount.mockReset().mockResolvedValue(true)
  vi.unstubAllGlobals()
})

describe('LoginView and SettingsView shared login UI', () => {
  it('SettingsView renders the configured getSharedLoginOrigin() backup link and Remove from Iris Login action', () => {
    const pubkey = getPublicKey(generateSecretKey())
    const npub = nip19.npubEncode(pubkey)
    identity.set({
      pubkey,
      displayName: 'Alice',
      isNip07: false,
      isSharedLogin: true,
      isLinkedDevice: false,
    })

    const { body } = render(SettingsView, {
      props: {
        page: 'profile',
        onNavigate: vi.fn(),
        onBack: vi.fn(),
        onLogout: vi.fn(),
      },
    })

    const expectedUrl = `${sharedLoginMock.origin}/#backup=${encodeURIComponent(npub)}`
    expect(body).toContain(`href="${expectedUrl}"`)
    expect(body).toContain('Back up on login.iris.to')
    expect(body).toContain('Remove from Iris Login')
    expect(settingsViewSource).toContain('getSharedLoginBackupUrl(npub, getSharedLoginOrigin())')
    expect(settingsViewSource).toContain('sharedLogin.removeAccount($identity.pubkey)')
    expect(settingsViewSource).toContain('await onLogout({ localOnly: true })')
  })

  it('LoginView uses getAnimalName fallback instead of truncated npub and wires confirmed sharedLogin.removeAccount', () => {
    vi.stubGlobal('window', {
      location: { hash: '', pathname: '/', origin: 'https://chat.iris.to', href: 'https://chat.iris.to/' },
    })
    const pubkey = getPublicKey(generateSecretKey())
    expect(getAnimalName(pubkey)).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/)

    const { body } = render(LoginView, { props: { onlogin: vi.fn() } })
    expect(body).toContain('Already have a profile?')

    expect(loginViewSource).toContain('getAnimalName(account.pubkey)')
    expect(loginViewSource).not.toContain('account.npub.slice(')
    expect(loginViewSource).toContain('confirm(')
    expect(loginViewSource).toContain('sharedLogin.removeAccount(account.pubkey)')
  })
})
