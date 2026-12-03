<script lang="ts">
  import ChatPinButton from './ChatPinButton.svelte'
  import { nip19 } from 'nostr-tools'
  import Avatar from './Avatar.svelte'
  import SocialDistanceBadge from '@iris/svelte-ui/SocialDistanceBadge.svelte'
  import CopyButton from './CopyButton.svelte'
  import MediaModal from './MediaModal.svelte'
  import { createProfileStore, getProfileName } from '../lib/profile'
  import { getAnimalName } from '../lib/animalNames'
  import { createProfileSessionsStore } from '../lib/profileSessions'
  import { getNdrRuntime } from '../lib/privateChats'
  import { chats } from '../lib/chat'
  import { resolvePictureUrl } from '../lib/profilePicture'
  import { createRuntimeProfileAppKeysStore } from '../lib/profileAppKeysRuntime'
  import type { ProfileAppKeyDevice, ProfileAppKeysState } from '../lib/profileAppKeys'
  import { describeRegisteredDevice } from '../lib/deviceLabels'
  import Name from './Name.svelte'
  import ContactMemory from './ContactMemory.svelte'
  import { identity } from '../lib/identity'
  import { rememberContact } from '../lib/contactMemory'
  import { following, setPublicFollow } from '../lib/following'
  import { peopleGraph, getPeopleGraphSignals } from '../lib/peopleGraph'

  interface Props {
    pubkey: string
    onBack: () => void
    onOpenChat: (pubkey: string) => void | Promise<void>
  }

  let { pubkey, onBack, onOpenChat }: Props = $props()
  let followBusy = $state(false)
  let followError = $state('')
  let chatBusy = $state(false)
  let chatError = $state('')
  let graphSignals = $derived.by(() => { $peopleGraph.version; return getPeopleGraphSignals(pubkey) })
  async function toggleFollow() {
    followBusy = true
    followError = ''
    try {
      const next = !$following.has(pubkey)
      await setPublicFollow(pubkey, next)
      if (next) rememberContact($identity?.pubkey ?? '', pubkey)
    } catch (error) { followError = error instanceof Error ? error.message : 'Could not update follows' }
    finally { followBusy = false }
  }

  // Validate pubkey is a valid hex string
  let isValidPubkey = $derived(typeof pubkey === 'string' && /^[0-9a-f]{64}$/i.test(pubkey))

  // Only create derived values if pubkey is valid
  let profileStore = $derived(isValidPubkey ? createProfileStore(pubkey) : undefined)
  let profile = $derived(profileStore ? $profileStore ?? undefined : undefined)
  let profileName = $derived(isValidPubkey ? getProfileName(profile) : undefined)
  let animalName = $derived(isValidPubkey ? getAnimalName(pubkey) : 'Unknown')
  let profileAppKeysStore = $derived(
    isValidPubkey ? createRuntimeProfileAppKeysStore(pubkey) : undefined
  )
  const emptyProfileAppKeys: ProfileAppKeysState = { devices: [], loading: false }
  let profileAppKeys = $derived(
    profileAppKeysStore ? ($profileAppKeysStore ?? emptyProfileAppKeys) : emptyProfileAppKeys
  )

  let sessionsStore = $derived(isValidPubkey ? createProfileSessionsStore(pubkey, getNdrRuntime()) : undefined)
  let sessions = $derived(sessionsStore ? $sessionsStore : undefined)

  // Check if we have an existing chat with this user
  let hasExistingChat = $derived(isValidPubkey ? $chats.has(pubkey) : false)

  let npub = $derived(isValidPubkey ? nip19.npubEncode(pubkey) : '')

  // Profile picture modal
  let showPictureModal = $state(false)
  let profilePicture = $derived(profile?.picture)
  let proxiedFullPicture = $state<string | null>(null)

  $effect(() => {
    const pic = profilePicture
    proxiedFullPicture = null
    if (!pic) return
    let cancelled = false
    resolvePictureUrl(pic, { width: 800 }).then(url => {
      if (!cancelled) proxiedFullPicture = url
    }).catch(() => {})
    return () => { cancelled = true }
  })

  async function handleOpenChat() {
    chatBusy = true
    chatError = ''
    try {
      rememberContact($identity?.pubkey ?? '', pubkey)
      await onOpenChat(pubkey)
    } catch { chatError = 'Could not start chat. Try again.' }
    finally { chatBusy = false }
  }

  function handleAvatarClick() {
    if (profilePicture) {
      showPictureModal = true
    }
  }

  function formatDeviceCreatedAt(createdAt: number) {
    if (!createdAt) return 'Published time unknown'

    const date = new Date(createdAt * 1000)
    if (Number.isNaN(date.getTime())) return 'Published time unknown'

    return `Published ${date.toLocaleString()}`
  }

  function formatDeviceIdentity(identityPubkey: string) {
    try {
      return nip19.npubEncode(identityPubkey)
    } catch {
      return identityPubkey
    }
  }

  function getDeviceDisplay(device: ProfileAppKeyDevice) {
    return describeRegisteredDevice(device.identityPubkey, device.labels)
  }
</script>

<div class="h-full flex flex-col bg-panel">
  <!-- Header -->
  <header class="h-16 px-4 flex items-center gap-3 border-b border-surface-lighter flex-shrink-0 bg-surface">
    <button
      class="chat-header-button"
      onclick={onBack}
      aria-label="Back"
    >
      <span class="i-carbon-arrow-left text-xl"></span>
    </button>
    <h1 class="text-xl font-semibold">Profile</h1>
  </header>

  <!-- Content -->
  <div class="flex-1 overflow-y-auto overscroll-contain p-4">
    {#if isValidPubkey}
      <div class="max-w-lg mx-auto space-y-6">
        <!-- Profile Card -->
        <div class="bg-surface rounded-2xl p-6 text-center">
          <!-- Avatar -->
          <div class="flex justify-center mb-4" data-testid="profile-avatar">
            {#if profilePicture}
              <button
                class="rounded-full cursor-pointer hover:opacity-90 transition-opacity"
                onclick={handleAvatarClick}
                aria-label="View profile picture"
              >
                <Avatar {pubkey} size={96} showBadge={false} />
              </button>
            {:else}
              <Avatar {pubkey} size={96} showBadge={false} />
            {/if}
          </div>

          <!-- Name -->
          <h2 class="text-2xl font-bold mb-1">
            <Name {pubkey} />
          </h2>

          {#if $identity}
            <p class="flex items-center justify-center gap-2 text-sm text-gray-400 mt-3" data-testid="follow-distance">
              <SocialDistanceBadge
                distance={pubkey === $identity.pubkey ? 0 : $following.has(pubkey) ? 1 : graphSignals.hasPublicPath ? graphSignals.followDistance : null}
                followedByFriends={graphSignals.friendsFollowing}
                muted={graphSignals.mutedByYou} overmuted={graphSignals.overmuted} />
              <span>
              {#if $identity.pubkey === pubkey}You
              {:else if graphSignals.mutedByYou}Muted by you
              {:else if $following.has(pubkey)}Followed by you
              {:else if graphSignals.overmuted}More mutes than follows in your network
              {:else if graphSignals.hasPublicPath && graphSignals.friendsFollowing > 0}
                Followed by {graphSignals.friendsFollowing} {graphSignals.friendsFollowing === 1 ? 'person you follow' : 'people you follow'}
              {:else if graphSignals.hasPublicPath && graphSignals.followDistance === 3}Followed by friends of friends
              {:else}Not followed by anyone you follow{/if}
              </span>
            </p>
          {/if}
          {#if $identity && $identity.pubkey !== pubkey}
            <div class="my-4">
              <button class="btn-secondary text-sm" disabled={followBusy || !$identity.signer}
                title={$identity.signer ? 'Your follows are public' : 'Use your main device to follow'}
                onclick={toggleFollow}>{$following.has(pubkey) ? 'Unfollow' : 'Follow'} (public)</button>
              {#if followError}<p role="alert" class="text-sm text-red-400 mt-2">{followError}</p>{/if}
              <ContactMemory {pubkey} />
            </div>
          {/if}

          <!-- NIP-05 -->
          {#if profile?.nip05}
            <p class="text-primary text-sm mb-4">{profile.nip05}</p>
          {:else}
            <div class="mb-4"></div>
          {/if}

          <!-- About -->
          {#if profile?.about}
            <p class="text-gray-300 text-sm whitespace-pre-wrap break-words mb-6 text-left bg-surface-light rounded-lg p-4">
              {profile.about}
            </p>
          {/if}

          {#if hasExistingChat}<ChatPinButton chatId={pubkey} />{/if}

          <!-- npub Copy Button -->
          <div class="mb-4 flex">
            <CopyButton text={npub} maxLength={48} />
          </div>

          <details
            class="mb-4 rounded-xl border border-surface-lighter bg-surface-light/60 text-left"
            data-testid="profile-appkeys-disclosure"
          >
            <summary class="cursor-pointer px-4 py-3 select-none">
              <span class="text-sm font-medium text-gray-200">Devices and sessions</span>
              <span class="block text-xs text-gray-400 mt-1">
                {#if profileAppKeys.devices.length > 0}
                  {profileAppKeys.devices.length}
                  {profileAppKeys.devices.length === 1 ? ' device' : ' devices'}
                {:else if profileAppKeys.loading}
                  Checking devices…
                {:else}
                  No devices found
                {/if}
              </span>
              <span class="block text-xs text-gray-400 mt-1" data-testid="profile-session-count">
                {#if sessions?.loading}
                  Checking sessions…
                {:else}
                  {sessions?.total ?? 0} {(sessions?.total ?? 0) === 1 ? 'session' : 'sessions'} on this browser
                {/if}
              </span>
            </summary>

            <div class="border-t border-surface-lighter px-4 py-3 space-y-3">
              {#if sessions && !sessions.loading}
                <p class="text-sm text-gray-400">{sessions.active} active · {sessions.older} older sessions</p>
              {/if}
              {#if profileAppKeys.devices.length > 0}
                {#if profileAppKeys.loading}
                  <p class="text-xs text-gray-500">Refreshing devices…</p>
                {/if}

                {#each profileAppKeys.devices as device}
                  {@const deviceDisplay = getDeviceDisplay(device)}
                  <div class="space-y-2">
                    <div class="min-w-0">
                      <div class="text-sm text-gray-200 truncate">{deviceDisplay.title}</div>
                      {#if deviceDisplay.subtitle}
                        <div class="text-xs text-gray-400 truncate">{deviceDisplay.subtitle}</div>
                      {/if}
                    </div>
                    <CopyButton
                      text={formatDeviceIdentity(device.identityPubkey)}
                      label="Copy device ID"
                      maxLength={48}
                      className="text-xs"
                    />
                    <p class="text-xs text-gray-500">{formatDeviceCreatedAt(device.createdAt)}</p>
                  </div>
                {/each}
              {:else if profileAppKeys.loading}
                <p class="text-sm text-gray-400">
                  Checking devices…
                </p>
              {:else}
                <p class="text-sm text-gray-400">
                  No published devices found.
                </p>
              {/if}
            </div>
          </details>

          <!-- Chat Button -->
          <button
            class="w-full btn-primary flex items-center justify-center gap-2"
            onclick={handleOpenChat}
            disabled={chatBusy}
          >
            <span class="i-carbon-chat"></span>
            {$identity?.pubkey === pubkey ? 'Message' : hasExistingChat ? 'Open Chat' : 'Start Chat'}
          </button>
          {#if chatError}<p role="alert" class="text-sm text-red-400 mt-2">{chatError}</p>{/if}
        </div>
      </div>
    {:else}
      <div class="max-w-lg mx-auto text-center py-8">
        <p class="text-gray-400">Invalid profile</p>
        <button
          class="mt-4 btn-secondary"
          onclick={onBack}
        >
          Go Back
        </button>
      </div>
    {/if}
  </div>
</div>

{#if showPictureModal && proxiedFullPicture}
  <MediaModal
    src={proxiedFullPicture}
    nhash={null}
    filename={profileName || animalName}
    type="image"
    onclose={() => showPictureModal = false}
  />
{/if}
