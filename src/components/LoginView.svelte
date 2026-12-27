<script lang="ts">
  import { onMount, tick } from 'svelte'
  import { parseAccountKeyInput } from '@iris/identity'
  import SignInModal, {
    type SignInModalMode,
    type SignInModalQuickAccount,
  } from '@iris/svelte-ui/SignInModal.svelte'
  import { containsSecretKey, type ImmediateKeyKind } from '@iris/svelte-ui/authInput'
  import {
    bytesToHex,
    createSharedIdentity,
    generateNewIdentity,
    hasNip07,
    loginWithNip07,
    loginWithPrivkey,
    loginWithSharedAccount,
  } from '../lib/identity'
  import { isSharedLoginEnabled, sharedLogin, type SharedLoginAccount } from '../lib/sharedLogin'
  import { isLinkInvite, parseInviteFromHash } from '../lib/chat'
  import { getAnimalName } from '../lib/animalNames'
  import { getErrorMessage } from '../lib/utils'
  import SignerLogin from './SignerLogin.svelte'

  interface Props {
    onlogin: () => void
    inviteTitle?: string
    groupInvite?: boolean
    hasInvite?: boolean
  }

  let { onlogin, inviteTitle = '', groupInvite = false, hasInvite }: Props = $props()

  let displayName = $state('')
  let loading = $state(false)
  let removingAccount = $state(false)
  let externalError = $state('')
  let containerEl = $state<HTMLDivElement | null>(null)
  let sharedAccounts = $state<SharedLoginAccount[]>([])
  let mode = $state<SignInModalMode>('create-profile')
  let showSigner = $state(false)

  const supportsNip07 = hasNip07()
  const inviteFromUrl = parseInviteFromHash()
  const isLinkInviteInUrl = isLinkInvite(inviteFromUrl)
  let hasInviteInUrl = $derived(hasInvite ?? (!!inviteFromUrl && !isLinkInviteInUrl))
  let createSubmitLabel = $derived(groupInvite ? 'Join Group' : hasInviteInUrl ? 'Join Chat' : 'Go')
  let createBusyLabel = $derived(groupInvite || hasInviteInUrl ? 'Joining…' : 'Starting…')

  let quickAccounts = $derived<SignInModalQuickAccount[]>(
    sharedAccounts.map((account) => {
      const label = account.name || getAnimalName(account.pubkey)
      return {
        id: account.pubkey,
        name: label,
        avatarKey: account.pubkey,
        actionLabel: 'Continue',
        removable: true,
        removeLabel: `Remove ${label} from Iris Login`,
      }
    }),
  )

  export async function focusName() {
    await tick()
    // Native dialog closing restores focus after the click's default action.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0
    if (!isTouchDevice && !showSigner && mode === 'create-profile') {
      const input = containerEl?.querySelector<HTMLInputElement>('[data-testid="create-profile-name"]')
      input?.focus()
    }
  }

  onMount(() => {
    void focusName()
    if (isSharedLoginEnabled()) {
      void sharedLogin.getSession({ timeoutMs: 3_500 })
        .then(session => { sharedAccounts = session.accounts })
        .catch(() => {})
    }
  })

  async function handleSecretKeyLogin(
    rawKey: string,
    _kind: ImmediateKeyKind | null,
    signal: AbortSignal,
  ): Promise<boolean | void> {
    externalError = ''
    loading = true
    try {
      const parsed = parseAccountKeyInput(rawKey, { allowPublicKey: false, hexMode: 'secret' })
      if (!parsed || parsed.kind !== 'secret') {
        throw new Error('Enter a valid secret key (nsec or hex).')
      }
      let hex: string
      try {
        hex = bytesToHex(parsed.secretKey)
      } finally {
        parsed.secretKey.fill(0)
      }
      await loginWithPrivkey(hex)
      if (signal.aborted) return false
      onlogin()
    } catch {
      // Decoder errors can include the input. Never echo a secret key.
      throw new Error('Enter a valid secret key (nsec or hex).')
    } finally {
      loading = false
    }
  }

  async function handleNip07Login(signal: AbortSignal): Promise<boolean | void> {
    externalError = ''
    loading = true
    try {
      const safeName = displayName && !containsSecretKey(displayName) ? displayName : null
      await loginWithNip07(safeName)
      if (signal.aborted) return false
      onlogin()
    } catch (e) {
      throw new Error(getErrorMessage(e, 'Failed to login with extension'))
    } finally {
      loading = false
    }
  }

  async function handleSharedAccountLogin(
    quickAccount: SignInModalQuickAccount,
    signal: AbortSignal,
  ): Promise<boolean | void> {
    const account = sharedAccounts.find((item) => item.pubkey === quickAccount.id)
    if (!account) return false
    externalError = ''
    loading = true
    try {
      await loginWithSharedAccount(account.pubkey, account.name || null, false)
      if (signal.aborted) return false
      onlogin()
    } catch (e) {
      throw new Error(getErrorMessage(e, 'Failed to sign in with Iris Login'))
    } finally {
      loading = false
    }
  }

  async function handleRemoveSharedAccount(quickAccount: SignInModalQuickAccount) {
    if (loading || removingAccount) return
    const account = sharedAccounts.find((item) => item.pubkey === quickAccount.id)
    if (!account) return
    const label = account.name || getAnimalName(account.pubkey)
    if (!confirm(`Remove ${label} from Iris Login?\n\nMake sure you have backed up your secret key before removing this profile from login.iris.to.`)) {
      return
    }
    removingAccount = true
    externalError = ''
    try {
      const removed = await sharedLogin.removeAccount(account.pubkey)
      if (!removed) {
        externalError = 'Could not remove profile from Iris Login.'
        return
      }
      sharedAccounts = sharedAccounts.filter((item) => item.pubkey !== account.pubkey)
    } catch (e) {
      externalError = getErrorMessage(e, 'Failed to remove profile from Iris Login')
    } finally {
      removingAccount = false
    }
  }

  async function handleGenerateIdentity(name: string, signal: AbortSignal): Promise<boolean | void> {
    externalError = ''
    loading = true
    try {
      const trimmed = name.trim() || null
      if (isSharedLoginEnabled() && await createSharedIdentity(trimmed)) {
        if (signal.aborted) return false
        onlogin()
        return
      }
      const { privkey } = generateNewIdentity()
      await loginWithPrivkey(privkey, trimmed, true, { localOnly: true })
      if (signal.aborted) return false
      onlogin()
    } catch (e) {
      throw new Error(getErrorMessage(e, 'Failed to generate identity'))
    } finally {
      loading = false
    }
  }

  function openSignerLogin() {
    if (loading || removingAccount) return
    externalError = ''
    showSigner = true
  }
</script>

<div bind:this={containerEl} class="login-card w-full max-w-md mx-auto p-6 bg-surface rounded-2xl shadow-xl">
  {#if showSigner}
    <SignerLogin {onlogin} onback={() => { showSigner = false; mode = 'sign-in' }} />
  {:else}
    <SignInModal
      modal={false}
      bind:mode
      bind:nameValue={displayName}
      onModeChange={() => { externalError = '' }}
      createTitle="Create profile"
      signInTitle="Sign in"
      nameLabel="Your name"
      nameOptionalLabel="(optional)"
      showNameLabel={true}
      namePlaceholder="Name"
      {createSubmitLabel}
      {createBusyLabel}
      alreadyHaveAccountLabel="Already have a profile?"
      signInSwitchLabel="Sign in"
      dontHaveAccountLabel="Don’t have a profile?"
      createSwitchLabel="Create a profile"
      busy={removingAccount}
      error={externalError}
      {quickAccounts}
      showQuickAccountsInCreate={true}
      onSelectQuickAccount={handleSharedAccountLogin}
      onRemoveQuickAccount={handleRemoveSharedAccount}
      extensionAvailable={supportsNip07}
      extensionLabel="Login with Extension"
      onExtensionLogin={handleNip07Login}
      onCreateProfile={handleGenerateIdentity}
      onKeyLogin={handleSecretKeyLogin}
      allowPublicKey={false}
      allowHexKey={true}
      hexMode="secret"
      keyLabel="Secret key"
      keyPlaceholder="Paste secret key (nsec or hex)"
      showKeySubmitButton={true}
      keySubmitLabel="Log in"
      keyBusyLabel="Logging in…"
    >
      {#snippet createBeforeSubmit()}
        {#if inviteTitle}<p class="text-center text-gray-300 m-0">{inviteTitle}</p>{/if}
      {/snippet}
      {#snippet signInMethods()}
        <button
          type="button"
          class="iris-chat-signin-method"
          onclick={openSignerLogin}
          disabled={loading || removingAccount}
        >
          <span class="i-carbon-devices" aria-hidden="true"></span>
          Link this device
        </button>
      {/snippet}
    </SignInModal>
  {/if}
</div>

<style>
  .login-card {
    --surface: rgb(var(--color-surface));
    --surface-raised: rgb(var(--color-surface-light));
    --text: rgb(var(--color-text));
    --text-muted: rgb(var(--color-muted));
    --accent: rgb(var(--color-primary));
    --accent-contrast: #ffffff;
    --control-bg: rgb(var(--color-control));
    --control-hover: rgb(var(--color-control-hover));
    --control-border: rgb(var(--color-surface-lighter));
    --line: rgb(var(--color-surface-lighter));
    --danger-text: #f87171;
  }

  :global(html[data-theme='light']) .login-card {
    --danger-text: #dc2626;
  }

  .iris-chat-signin-method {
    box-sizing: border-box;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    width: 100%;
    min-height: 2.9rem;
    padding: 0.6rem 1.25rem;
    border: 1px solid var(--control-border);
    border-radius: 999px;
    background: var(--control-bg);
    color: var(--text);
    font: inherit;
    font-size: 0.95rem;
    font-weight: 700;
    cursor: pointer;
    transition: background-color 140ms ease, opacity 140ms ease;
  }

  .iris-chat-signin-method:hover:not(:disabled) {
    background: var(--control-hover);
  }

  .iris-chat-signin-method:disabled {
    opacity: 0.6;
    cursor: default;
  }
</style>
