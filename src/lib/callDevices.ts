import { createPersistedSettings } from './createSettings'

export interface CallDevicePreferences extends Record<string, unknown> {
  microphone: string
  speaker: string
  camera: string
}
export interface CallDeviceState extends CallDevicePreferences {
  microphones: Array<{ id: string; label: string }>
  speakers: Array<{ id: string; label: string }>
  cameras: Array<{ id: string; label: string }>
  canSelectSpeaker: boolean
  cameraFacing?: 'user' | 'environment'
}
export type CallDeviceKind = 'microphone' | 'speaker' | 'camera'
export type RoutedAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string }

const settings = createPersistedSettings<CallDevicePreferences>('iris-chat-call-devices', {
  microphone: '', speaker: '', camera: '',
}, value => ({
  microphone: typeof value.microphone === 'string' ? value.microphone : '',
  speaker: typeof value.speaker === 'string' ? value.speaker : '',
  camera: typeof value.camera === 'string' ? value.camera : '',
}))
export const callDevicePreferences = settings.store
export const setCallDevicePreferences = settings.update

export function deviceOptions(devices: MediaDeviceInfo[], kind: MediaDeviceKind) {
  const fallback = kind === 'audioinput' ? 'Microphone' : kind === 'audiooutput' ? 'Speaker' : 'Camera'
  return devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications')
    .map((device, index) => ({ id: device.deviceId, label: device.label || `${fallback} ${index + 1}` }))
}

export function isPhoneCameraFlipMode(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)) return true
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
}
