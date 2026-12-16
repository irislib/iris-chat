import { writable } from 'svelte/store'
import type { ChatInvite } from './chat'

export const TAB_CHANNEL_NAME = 'iris-chat-tab'
export const OPEN_INVITE_TYPE = 'open-invite'
export const OPEN_INVITE_ACK_TYPE = 'open-invite-ack'

const MAX_REQUEST_ID_LENGTH = 128
const MAX_HASH_LENGTH = 4096
const MAX_HANDLED_REQUESTS = 32
const MAX_BUFFERED_REQUESTS = 4

export interface OpenInviteMessage {
  type: typeof OPEN_INVITE_TYPE
  tabId: string
  requestId: string
  hash: string
}

export interface OpenInviteAckMessage {
  type: typeof OPEN_INVITE_ACK_TYPE
  tabId: string
  requestId: string
  needsLogin: boolean
}

export type InviteHandoffResult =
  | { handedOff: true; needsLogin: boolean }
  | { handedOff: false }

export interface BroadcastPortLike {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown): void
  close(): void
}

export const inAppInviteRequest = writable<ChatInvite | null>(null)

export function openInAppInvite(invite: ChatInvite): void {
  inAppInviteRequest.set(invite)
}

export function isOpenInviteMessage(data: unknown): data is OpenInviteMessage {
  if (!data || typeof data !== 'object') return false
  const msg = data as Record<string, unknown>
  return (
    msg.type === OPEN_INVITE_TYPE &&
    typeof msg.tabId === 'string' &&
    msg.tabId.length > 0 &&
    msg.tabId.length <= MAX_REQUEST_ID_LENGTH &&
    typeof msg.requestId === 'string' &&
    msg.requestId.length > 0 &&
    msg.requestId.length <= MAX_REQUEST_ID_LENGTH &&
    typeof msg.hash === 'string' &&
    msg.hash.length > 1 &&
    msg.hash.length <= MAX_HASH_LENGTH
  )
}

export function isOpenInviteAckMessage(data: unknown): data is OpenInviteAckMessage {
  if (!data || typeof data !== 'object') return false
  const msg = data as Record<string, unknown>
  return (
    msg.type === OPEN_INVITE_ACK_TYPE &&
    typeof msg.tabId === 'string' &&
    msg.tabId.length > 0 &&
    msg.tabId.length <= MAX_REQUEST_ID_LENGTH &&
    typeof msg.requestId === 'string' &&
    msg.requestId.length > 0 &&
    msg.requestId.length <= MAX_REQUEST_ID_LENGTH &&
    typeof msg.needsLogin === 'boolean'
  )
}

export function createTabInviteReceiver(options: {
  tabId: string
  channel: Pick<BroadcastPortLike, 'postMessage'>
  parseInvite: (hash: string) => ChatInvite | null
  needsLogin: () => boolean
  onInvite: (invite: ChatInvite, hash: string) => void
}) {
  let active = false
  let aborted = false
  const buffered: OpenInviteMessage[] = []
  const handled = new Map<string, boolean>()

  const deliver = (message: OpenInviteMessage) => {
    if (aborted) return
    const prior = handled.get(message.requestId)
    if (prior !== undefined) {
      options.channel.postMessage({
        type: OPEN_INVITE_ACK_TYPE,
        tabId: options.tabId,
        requestId: message.requestId,
        needsLogin: options.needsLogin(),
      } satisfies OpenInviteAckMessage)
      return
    }
    const invite = options.parseInvite(message.hash)
    if (!invite) return
    if (handled.size >= MAX_HANDLED_REQUESTS) {
      const oldest = handled.keys().next().value
      if (oldest !== undefined) handled.delete(oldest)
    }
    const needsLogin = options.needsLogin()
    handled.set(message.requestId, needsLogin)
    options.onInvite(invite, message.hash)
    options.channel.postMessage({
      type: OPEN_INVITE_ACK_TYPE,
      tabId: options.tabId,
      requestId: message.requestId,
      needsLogin,
    } satisfies OpenInviteAckMessage)
  }

  return {
    handleMessage(data: unknown): boolean {
      if (aborted || !isOpenInviteMessage(data) || data.tabId === options.tabId) return false
      if (!active) {
        if (!buffered.some(item => item.requestId === data.requestId)) {
          if (buffered.length >= MAX_BUFFERED_REQUESTS) buffered.shift()
          buffered.push(data)
        }
        return true
      }
      deliver(data)
      return true
    },
    activate() {
      if (aborted || active) return
      active = true
      while (buffered.length > 0) {
        const next = buffered.shift()!
        deliver(next)
      }
    },
    abort() {
      aborted = true
      buffered.length = 0
    },
  }
}

export function handoffInviteToActiveTab(
  hash: string,
  options: {
    timeoutMs?: number
    retryMs?: number
    signal?: AbortSignal
    createChannel?: (name: string) => BroadcastPortLike
  } = {}
): Promise<InviteHandoffResult> {
  if (!hash || hash.length < 2 || hash.length > MAX_HASH_LENGTH) {
    return Promise.resolve({ handedOff: false })
  }
  if (options.signal?.aborted) {
    return Promise.resolve({ handedOff: false })
  }
  const createChannel =
    options.createChannel ??
    (typeof BroadcastChannel === 'function'
      ? (name: string) => new BroadcastChannel(name)
      : undefined)
  if (!createChannel) {
    return Promise.resolve({ handedOff: false })
  }

  const timeoutMs = options.timeoutMs ?? 2500
  const retryMs = options.retryMs ?? 200
  const senderTabId = crypto.randomUUID()
  const requestId = crypto.randomUUID()

  return new Promise<InviteHandoffResult>(resolve => {
    let settled = false
    let channel: BroadcastPortLike
    try {
      channel = createChannel(TAB_CHANNEL_NAME)
    } catch {
      resolve({ handedOff: false })
      return
    }

    let retryTimer: ReturnType<typeof setInterval> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: InviteHandoffResult) => {
      if (settled) return
      settled = true
      if (retryTimer !== undefined) clearInterval(retryTimer)
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      options.signal?.removeEventListener('abort', onAbort)
      channel.onmessage = null
      try { channel.close() } catch { /* ignore */ }
      resolve(result)
    }

    const onAbort = () => finish({ handedOff: false })
    options.signal?.addEventListener('abort', onAbort, { once: true })

    channel.onmessage = event => {
      if (!isOpenInviteAckMessage(event.data)) return
      if (event.data.tabId === senderTabId || event.data.requestId !== requestId) return
      finish({ handedOff: true, needsLogin: event.data.needsLogin })
    }

    const send = () => {
      if (settled) return
      try {
        channel.postMessage({
          type: OPEN_INVITE_TYPE,
          tabId: senderTabId,
          requestId,
          hash,
        } satisfies OpenInviteMessage)
      } catch {
        finish({ handedOff: false })
      }
    }

    timeoutTimer = setTimeout(() => finish({ handedOff: false }), timeoutMs)
    retryTimer = setInterval(send, retryMs)
    send()
  })
}
