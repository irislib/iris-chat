<script lang="ts">
  import { callDevices, callDeviceError, selectCallDevice } from '../lib/calls'
  import type { CallDeviceKind, CallDeviceState } from '../lib/callDevices'

  let {
    devices = undefined,
    error = undefined,
    showCamera = false,
    cameraDisabled = false,
    onSelect = selectCallDevice,
  }: {
    devices?: CallDeviceState | null
    error?: string
    showCamera?: boolean
    cameraDisabled?: boolean
    onSelect?: (kind: CallDeviceKind, id: string) => Promise<void>
  } = $props()

  let activeDevices = $derived(devices !== undefined ? devices : $callDevices)
  let activeError = $derived(error !== undefined ? error : $callDeviceError)
  let changing = $state(false)
  async function change(kind: CallDeviceKind, event: Event) {
    const select = event.currentTarget as HTMLSelectElement
    changing = true
    try { await onSelect(kind, select.value) }
    finally { select.value = activeDevices?.[kind] ?? ''; changing = false }
  }
</script>

{#if activeDevices}
  <div class="devices">
    <label>Microphone
      <select value={activeDevices.microphone} disabled={changing} onchange={event => change('microphone', event)}>
        <option value="">System default</option>
        {#each activeDevices.microphones as device}<option value={device.id}>{device.label}</option>{/each}
      </select>
    </label>
    {#if activeDevices.canSelectSpeaker}
      <label>Speaker
        <select value={activeDevices.speaker} disabled={changing} onchange={event => change('speaker', event)}>
          <option value="">System default</option>
          {#each activeDevices.speakers as device}<option value={device.id}>{device.label}</option>{/each}
        </select>
      </label>
    {:else}
      <p>Choose your speaker in your device’s sound settings.</p>
    {/if}
    {#if showCamera && activeDevices.cameras.length > 0}
      <label>Camera
        <select value={activeDevices.camera} disabled={changing || cameraDisabled} onchange={event => change('camera', event)}>
          <option value="">System default</option>
          {#each activeDevices.cameras as device}<option value={device.id}>{device.label}</option>{/each}
        </select>
      </label>
    {/if}
  </div>
{/if}
{#if activeError}<p class="error" role="alert">{activeError}</p>{/if}

<style>
  .devices { display: flex; flex-direction: column; gap: 16px; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; }
  select { width: 100%; min-width: 0; padding: 10px; border-radius: 8px; background: #28363d; color: white; }
  p { font-size: 13px; color: #d2dde2; }
  .error { color: #ffd0cc; }
</style>
