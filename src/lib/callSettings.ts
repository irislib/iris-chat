import { createPersistedSettings } from './createSettings'
import { normalizeCallQuality, type CallQualitySettings } from '@iris/calls/quality'
export interface CallSettings extends Record<string, unknown>, CallQualitySettings { voice: boolean; video: boolean; ringtone?: boolean; notifications?: boolean; mirrorVideo?: boolean }
const { store, update } = createPersistedSettings<CallSettings>('iris-chat-calls', { voice: true, video: true, ringtone: true, notifications: true, mirrorVideo: true, ...normalizeCallQuality({}) }, values => ({ voice: values.voice !== false, video: values.video !== false, ringtone: values.ringtone !== false, notifications: values.notifications !== false, mirrorVideo: values.mirrorVideo !== false, ...normalizeCallQuality(values) }))
export const callSettings = store
export const setCallSettings = update
export function shouldMirrorLocalVideo(screenSharing: boolean, facingMode: string | null | undefined, mirrorVideo: boolean | undefined): boolean {
  return !screenSharing && facingMode !== 'environment' && mirrorVideo !== false
}
