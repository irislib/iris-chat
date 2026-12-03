import { createPersistedSettings } from './createSettings'

export interface NotificationSettings extends Record<string, unknown> {
  enabled: boolean
  serverUrl: string
  declined: boolean
}

const DEFAULT_SERVER_URL = 'https://notifications.iris.to'
const defaults: NotificationSettings = {
  enabled: false,
  serverUrl: DEFAULT_SERVER_URL,
  declined: false,
}

export function normalizeNotificationServerUrl(raw: string): string {
  const url = new URL(raw.trim())
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
    throw new Error('Notification server URL must use https://')
  }
  return url.href.replace(/\/+$/, '')
}

const { store, update, reset } = createPersistedSettings(
  'iris-chat-notifications',
  defaults,
)

export const notificationSettings = {
  subscribe: store.subscribe,
  setEnabled: (enabled: boolean) => update({ enabled }),
  setServerUrl: (serverUrl: string) => update({ serverUrl: normalizeNotificationServerUrl(serverUrl) }),
  setDeclined: (declined: boolean) => update({ declined }),
  reset,
}
