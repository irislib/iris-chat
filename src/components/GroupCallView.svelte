<script lang="ts">
  import { onDestroy } from 'svelte'
  import {
    groupCallState,
    groupCallError,
    groupCallDevices,
    groupCallDeviceError,
    localGroupCallStream,
    remoteGroupVideos,
    leaveGroupCall,
    toggleGroupCallMute,
    toggleGroupCallCamera,
    toggleGroupCallScreenShare,
    selectGroupCallDevice,
    flipGroupCallCamera,
    setGroupCallFocus,
    dismissGroupCallError,
  } from '../lib/groupCalls'
  import { isPhoneCameraFlipMode } from '../lib/callDevices'
  import { callSettings, setCallSettings, shouldMirrorLocalVideo } from '../lib/callSettings'
  import { getPubkey } from '../lib/identity'
  import CallDeviceControls from './CallDeviceControls.svelte'
  import Avatar from './Avatar.svelte'
  import Name from './Name.svelte'

  let localVideoEl = $state<HTMLVideoElement>()
  let showSettings = $state(false)
  let settingsCallId = ''
  let now = $state(Date.now())
  const canShareScreen = typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const phoneCameraFlip = isPhoneCameraFlipMode()
  const timer = setInterval(() => { now = Date.now() }, 1000)
  onDestroy(() => clearInterval(timer))

  $effect(() => {
    void $groupCallDevices?.camera
    void $groupCallDevices?.cameraFacing
    if (localVideoEl) {
      localVideoEl.srcObject = $localGroupCallStream
      void localVideoEl.play().catch(() => {})
    }
  })
  $effect(() => {
    const id = $groupCallState?.callId ?? ''
    if (id !== settingsCallId) { settingsCallId = id; showSettings = false }
  })

  function mountCanvas(node: HTMLElement, canvas: HTMLCanvasElement | undefined) {
    function sync(c: HTMLCanvasElement | undefined) {
      if (c) node.replaceChildren(c)
      else node.replaceChildren()
    }
    sync(canvas)
    return { update: sync }
  }

  let myPubkey = $derived(getPubkey() ?? '')
  let elapsed = $derived($groupCallState ? Math.max(0, Math.floor((now - $groupCallState.startedAt) / 1000)) : 0)
  let duration = $derived(`${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`)
  let speakingSet = $derived(new Set($groupCallState?.speakingPubkeys ?? []))
  let totalCount = $derived(($groupCallState?.participants.length ?? 0) + 1)
  let localFacingMode = $derived($groupCallDevices?.cameraFacing ?? $localGroupCallStream?.getVideoTracks?.()[0]?.getSettings?.().facingMode ?? null)
  let canMirrorLocalVideo = $derived(!$groupCallState?.screenSharing && localFacingMode !== 'environment')
  let localVideoMirrored = $derived(shouldMirrorLocalVideo(Boolean($groupCallState?.screenSharing), localFacingMode, $callSettings.mirrorVideo))
  let canFlipCamera = $derived(phoneCameraFlip && Boolean($groupCallState?.camera && !$groupCallState?.screenSharing && ($groupCallDevices?.cameras.length ?? 0) >= 2))
</script>

{#if $groupCallState}
  <div
    class="group-call-screen"
    role="dialog"
    tabindex="-1"
    aria-modal="true"
    aria-label="Group call"
    data-testid="group-call-screen"
    data-mode={$groupCallState.mode}
  >
    <header class="group-call-header">
      <div class="group-call-title">
        <h1>{$groupCallState.groupName}</h1>
        <p>
          {duration} · {totalCount} {totalCount === 1 ? 'person' : 'people'}
          <span class="mode-badge">{$groupCallState.mode === 'assisted' ? 'Assisted' : 'Direct'}</span>
        </p>
      </div>
      {#if $groupCallError}
        <p class="call-error" role="alert">{$groupCallError}</p>
      {/if}
    </header>

    <div class="participant-grid" class:single={totalCount <= 2} class:large={totalCount > 6}>
      <!-- Local participant tile -->
      <div class="tile" class:focused={$groupCallState.focusedPeer === null && totalCount === 1}>
        {#if ($groupCallState.camera || $groupCallState.screenSharing) && $localGroupCallStream}
          <video
            class="tile-video"
            class:mirrored={localVideoMirrored}
            bind:this={localVideoEl}
            muted
            autoplay
            playsinline
            aria-label={$groupCallState.screenSharing ? 'Your screen' : 'Your camera'}
          ></video>
        {:else if myPubkey}
          <Avatar pubkey={myPubkey} size={72} />
        {/if}
        <div class="tile-label">
          <span>You</span>
          {#if $groupCallState.muted}
            <span class="i-carbon-microphone-off-filled text-xs opacity-80" aria-label="Muted"></span>
          {/if}
        </div>
      </div>

      <!-- Remote participants -->
      {#each $groupCallState.participants as participant (participant.ephemeralPeer)}
        {@const videoCanvas = $remoteGroupVideos.get(participant.pubkey)}
        {@const isFocused = $groupCallState.focusedPeer === participant.ephemeralPeer}
        {@const isSpeaking = speakingSet.has(participant.pubkey)}
        <button
          type="button"
          class="tile"
          class:focused={isFocused}
          class:speaking={isSpeaking}
          onclick={() => setGroupCallFocus(participant.ephemeralPeer)}
          aria-pressed={isFocused}
        >
          {#if videoCanvas && (participant.video || participant.screen)}
            <div class="tile-canvas" use:mountCanvas={videoCanvas}></div>
          {:else}
            <Avatar pubkey={participant.pubkey} size={72} />
          {/if}
          <div class="tile-label">
            <span class="truncate"><Name pubkey={participant.pubkey} /></span>
            {#if participant.muted}
              <span class="i-carbon-microphone-off-filled text-xs opacity-80" aria-label="Muted"></span>
            {/if}
          </div>
        </button>
      {/each}
    </div>

    {#if showSettings}
      <div class="quality-panel" role="region" aria-label="Call settings">
        <CallDeviceControls
          devices={$groupCallDevices}
          error={$groupCallDeviceError}
          showCamera={!phoneCameraFlip}
          cameraDisabled={$groupCallState.screenSharing}
          onSelect={selectGroupCallDevice}
        />
        {#if canMirrorLocalVideo}
          <div class="quality-options">
            <div class="mirror-option">
              <span>Mirror video</span>
              <button
                class="mirror-switch"
                class:on={$callSettings.mirrorVideo !== false}
                role="switch"
                aria-checked={$callSettings.mirrorVideo !== false}
                aria-label="Mirror video"
                onclick={() => setCallSettings({ mirrorVideo: $callSettings.mirrorVideo === false })}
              >
                <span></span>
              </button>
            </div>
          </div>
        {/if}
      </div>
    {/if}

    <div class="call-controls">
      <div>
        <button
          class="round"
          class:off={$groupCallState.muted}
          title={$groupCallState.muted ? 'Unmute microphone' : 'Mute microphone'}
          aria-label={$groupCallState.muted ? 'Unmute microphone' : 'Mute microphone'}
          aria-pressed={$groupCallState.muted}
          onclick={toggleGroupCallMute}
        >
          <span class={$groupCallState.muted ? 'i-carbon-microphone-off-filled' : 'i-carbon-microphone-filled'}></span>
        </button>
        <span>{$groupCallState.muted ? 'Unmute' : 'Mute'}</span>
      </div>
      <div>
        <button
          class="round"
          class:off={!$groupCallState.camera}
          title={$groupCallState.camera ? 'Turn camera off' : 'Turn camera on'}
          aria-label={$groupCallState.camera ? 'Turn camera off' : 'Turn camera on'}
          aria-pressed={!$groupCallState.camera}
          onclick={toggleGroupCallCamera}
        >
          <span class={$groupCallState.camera ? 'i-carbon-video-filled' : 'i-carbon-video-off-filled'}></span>
        </button>
        <span>Camera</span>
      </div>
      {#if canFlipCamera}
        <div>
          <button
            class="round"
            title="Flip camera"
            aria-label="Flip camera"
            onclick={flipGroupCallCamera}
          >
            <span class="i-carbon-renew"></span>
          </button>
          <span>Flip</span>
        </div>
      {/if}
      {#if canShareScreen}
        <div>
          <button
            class="round"
            class:off={$groupCallState.screenSharing}
            title={$groupCallState.screenSharing ? 'Stop sharing' : 'Share screen'}
            aria-label={$groupCallState.screenSharing ? 'Stop sharing' : 'Share screen'}
            aria-pressed={$groupCallState.screenSharing}
            onclick={toggleGroupCallScreenShare}
          >
            <span class="i-carbon-screen"></span>
          </button>
          <span>{$groupCallState.screenSharing ? 'Stop' : 'Share'}</span>
        </div>
      {/if}
      <div>
        <button
          class="round"
          title="Call settings"
          aria-label="Call settings"
          aria-expanded={showSettings}
          onclick={() => showSettings = !showSettings}
        >
          <span class="i-carbon-settings"></span>
        </button>
        <span>Settings</span>
      </div>
      <div>
        <button
          class="round decline"
          title="Leave call"
          aria-label="Leave call"
          onclick={leaveGroupCall}
        >
          <span class="i-carbon-phone-off-filled"></span>
        </button>
        <span>Leave</span>
      </div>
    </div>
  </div>
{:else if $groupCallError}
  <div class="call-toast" role="alert">
    <span>{$groupCallError}</span>
    <button title="Dismiss" aria-label="Dismiss" onclick={dismissGroupCallError}>×</button>
  </div>
{/if}

<style>
  .group-call-screen {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    flex-direction: column;
    color: white;
    background: #131c20;
    padding: max(20px, env(safe-area-inset-top)) 20px max(24px, env(safe-area-inset-bottom));
    gap: 16px;
  }
  .group-call-header {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    text-align: center;
  }
  .group-call-title h1 { font-size: 20px; font-weight: 600; }
  .group-call-title p { color: #b9c9d0; font-size: 13px; display: flex; align-items: center; justify-content: center; gap: 8px; }
  .mode-badge { padding: 2px 8px; border-radius: 999px; background: #ffffff18; color: #d8ece4; font-size: 11px; }
  .call-error { color: #ffd0cc; font-size: 13px; }
  .participant-grid {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
    align-content: center;
    overflow-y: auto;
    width: min(1160px, 100%);
    margin: 0 auto;
  }
  .participant-grid.single { grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); }
  .participant-grid.large { grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); }
  .tile {
    position: relative;
    aspect-ratio: 16 / 10;
    border-radius: 16px;
    background: #1c2a30;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 2px solid transparent;
    color: white;
    transition: border-color 150ms;
  }
  .tile.speaking { border-color: #22a66d; }
  .tile.focused { grid-column: span 2; border-color: #4cc2ff; }
  .tile-video, .tile-canvas, .tile-canvas :global(canvas) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .tile-video.mirrored { transform: scaleX(-1); }
  .tile-label {
    position: absolute;
    left: 10px;
    bottom: 10px;
    max-width: calc(100% - 20px);
    padding: 4px 10px;
    border-radius: 999px;
    background: #0d1417cc;
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .call-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 24px;
    flex-shrink: 0;
  }
  .call-controls > div { display: flex; flex-direction: column; align-items: center; gap: 7px; font-size: 12px; }
  .round { width: 58px; height: 58px; border-radius: 50%; display: grid; place-items: center; background: #ffffff25; color: white; }
  .round > span { font-size: 24px; }
  .round:hover { filter: brightness(1.16); }
  .round.off { background: white; color: #131c20; }
  .round.decline { background: #e34550; }
  .quality-panel {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    bottom: 120px;
    z-index: 3;
    width: min(340px, calc(100vw - 32px));
    max-height: calc(100dvh - 180px);
    overflow-y: auto;
    padding: 20px;
    border-radius: 18px;
    background: #172328f5;
  }
  .quality-options { margin-top: 20px; display: flex; flex-direction: column; gap: 14px; }
  .mirror-option { display: flex; align-items: center; justify-content: space-between; gap: 16px; font-size: 14px; }
  .mirror-switch { width: 40px; height: 22px; border-radius: 999px; background: #ffffff30; position: relative; transition: background-color 150ms; flex-shrink: 0; }
  .mirror-switch.on { background: #22a66d; }
  .mirror-switch > span { position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%; background: white; transition: transform 150ms; }
  .mirror-switch.on > span { transform: translateX(18px); }
  .call-toast {
    position: fixed;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 100;
    display: flex;
    gap: 16px;
    align-items: center;
    background: #3f2020;
    color: white;
    padding: 14px 18px;
    border-radius: 16px;
    max-width: 90vw;
  }
  @media (max-width: 640px) {
    .participant-grid { grid-template-columns: repeat(2, 1fr); }
    .tile.focused { grid-column: span 2; }
    .round { width: 52px; height: 52px; }
  }
</style>
