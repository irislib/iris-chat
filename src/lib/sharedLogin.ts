import {
  applySharedLoginFlag,
  createSharedLoginClient,
  DEFAULT_SHARED_LOGIN_ORIGIN,
  getSharedLoginBackupUrl,
  isSharedLoginEnabled as isSharedLoginEnabledCore,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginClient,
  type SharedLoginSelection,
  type SharedLoginStorage,
} from '@iris/identity/sharedLogin'

export {
  getSharedLoginBackupUrl,
  isSharedLoginUnavailableError,
  readSharedLoginSelection,
  writeSharedLoginSelection,
  type SharedLoginAccount,
  type SharedLoginSelection,
}

let client: SharedLoginClient | null = null

function hasConfiguredSharedLoginOrigin(): boolean {
  const configured = import.meta.env?.VITE_IRIS_LOGIN_ORIGIN
  return typeof configured === 'string' && configured.trim().length > 0
}

export function getSharedLoginOrigin(): string {
  const configured = import.meta.env?.VITE_IRIS_LOGIN_ORIGIN
  if (typeof configured === 'string' && configured.trim()) {
    return configured.trim()
  }
  return DEFAULT_SHARED_LOGIN_ORIGIN
}

export function isSharedLoginEnabled(storage?: SharedLoginStorage | null): boolean {
  return isSharedLoginEnabledCore(storage, {
    defaultEnabled: hasConfiguredSharedLoginOrigin() ? true : undefined,
  })
}

export function initSharedLoginFlag(): boolean {
  const result = applySharedLoginFlag({
    defaultEnabled: hasConfiguredSharedLoginOrigin() ? true : undefined,
  })
  if (!result.enabled) {
    destroySharedLoginClient()
  }
  return result.enabled
}

export function getSharedLoginClient(): SharedLoginClient {
  if (!isSharedLoginEnabled()) {
    throw new Error('Shared login is disabled.')
  }
  if (!client) {
    client = createSharedLoginClient({
      origin: getSharedLoginOrigin(),
    })
  }
  return client
}

export function destroySharedLoginClient(): void {
  if (client) {
    client.destroy()
    client = null
  }
}
