vi.mock('./inviteProvenance', () => ({ sessionFromLocalInvite: async (session: {name?:string}, keys: Set<string>) => session.name === 'authenticated-response-id' && keys.has('c'.repeat(64)) }))
vi.mock('./privateStateStore', () => ({ privateStateVersion: { subscribe: () => () => {} }, privateHistoryAllowed: async () => true, isPrivatelyBlocked: async () => false, projectMessageRead: async (_owner: string, message: unknown) => message }))
vi.mock('./privateStateControl', () => ({ receivePrivateStateControl: async () => {}, applyOwnReadTag: async () => {}, sendOwnReadState: mocks.sendOwnReadState }))
vi.mock('./deviceSyncRecordApply', async (importOriginal: <T>() => Promise<T>) => ({
  ...await importOriginal<typeof import('./deviceSyncRecordApply')>(),
  persistMessageWithReactions: async (_owner: string, message: import('./storage').StoredMessage) => { await (await import('./storage')).saveMessage(message); return message },
}))
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { CHAT_MESSAGE_KIND, RECEIPT_KIND, TYPING_KIND, type Rumor, type OnEventMeta } from 'nostr-double-ratchet'

const MY_PUBKEY = 'a'.repeat(64)
const THEIR_PUBKEY = 'b'.repeat(64)

const mocks = vi.hoisted(() => {
  const statusRank: Record<string, number> = {
    delivered: 1,
    seen: 2,
  }
  const state: { userRecords: Map<string, any>; stateListeners: Set<() => void> } = {
    userRecords: new Map(),
    stateListeners: new Set(),
  }

  return {
    sendOwnReadState: vi.fn(async () => {}),
    durableCallback: undefined as ((event: Rumor, from: string, meta?: OnEventMeta) => Promise<void>) | undefined,
    receivePrivateContact: vi.fn(async () => {}),
    refreshRoster: vi.fn(async () => false),
    parseReceipt: vi.fn((rumor: { kind?: number; content?: string; tags?: string[][] }) => {
      if (rumor.kind !== 15) return null
      if (rumor.content !== 'delivered' && rumor.content !== 'seen') return null
      const messageIds = (rumor.tags || [])
        .filter((tag) => tag[0] === 'e' && !!tag[1])
        .map((tag) => tag[1])
      return { type: rumor.content, messageIds }
    }),
    shouldAdvanceStatus: vi.fn((current: string | undefined, next: string) => {
      const currentRank = current ? (statusRank[current] || 0) : 0
      const nextRank = statusRank[next] || 0
      return nextRank > currentRank
    }),
    updateMessageStatus: vi.fn().mockResolvedValue(undefined),
    updateMessageRecipientStatuses: vi.fn().mockResolvedValue(undefined),
    updateMessageDeliveryTrace: vi.fn().mockResolvedValue(undefined),
    ensureDeviceRegistered: vi.fn().mockResolvedValue(undefined),
    runtimeSendEvent: vi.fn().mockResolvedValue(undefined),
    waitForPeerSendReadySessionManager: vi
      .fn()
      .mockRejectedValue(new Error('manager unavailable in test')),
    getUserRecords: () => state.userRecords,
    onStateChange: (listener: () => void) => {
      state.stateListeners.add(listener)
      return () => { state.stateListeners.delete(listener) }
    },
    setUserRecords: (value: Map<string, any>) => {
      state.userRecords = value
      for (const listener of state.stateListeners) listener()
    },
  }
})

vi.mock('./privateContactControl', () => ({
  PRIVATE_CONTACT_CONTROL_KIND: 10452,
  receivePrivateContactControl: mocks.receivePrivateContact,
}))

vi.mock('./identity', () => {
  const { writable } = require('svelte/store')
  return {
    nostrClient: writable({}),
    getPrivkeyBytes: () => null,
    getPubkey: () => MY_PUBKEY,
    hasNip44Support: () => true,
    isNip07Login: () => false,
  }
})

vi.mock('./storage', () => ({
  saveSession: vi.fn().mockResolvedValue(undefined),
  getAllSessions: vi.fn().mockResolvedValue([]),
  saveMessage: vi.fn().mockResolvedValue(undefined),
  getMessagesForSession: vi.fn().mockResolvedValue([]),
  serializeSessionState: vi.fn(),
  deserializeSessionState: vi.fn(),
  clearAllData: vi.fn(),
  deleteSession: vi.fn().mockResolvedValue(undefined),
  deleteMessagesForSession: vi.fn().mockResolvedValue(undefined),
  deleteMessage: vi.fn().mockResolvedValue(undefined),
  saveInvite: vi.fn().mockResolvedValue(undefined),
  getAllInvites: vi.fn().mockResolvedValue([]),
  updateInviteLabel: vi.fn().mockResolvedValue(undefined),
  addInviteUsedBy: vi.fn().mockResolvedValue(undefined),
  updateMessageStatus: (...args: [string, 'delivered' | 'seen']) => mocks.updateMessageStatus(...args),
  updateMessageRecipientStatuses: (...args: [string, Record<string, 'sent' | 'delivered' | 'seen'>]) =>
    mocks.updateMessageRecipientStatuses(...args),
  updateMessageDeliveryTrace: (...args: [string, unknown]) => mocks.updateMessageDeliveryTrace(...args),
  saveProcessedEvent: vi.fn(),
}))

vi.mock('./privateChats', () => ({
  getSessionManager: () => null,
  waitForSessionManager: () => Promise.reject(new Error('manager unavailable in test')),
  ensureDeviceRegistered: (...args: []) => mocks.ensureDeviceRegistered(...args),
  waitForPeerSendReadySessionManager: (...args: [string]) =>
    mocks.waitForPeerSendReadySessionManager(...args),
  preparePeerNdrRuntime: (...args: [string]) =>
    mocks.waitForPeerSendReadySessionManager(...args),
  waitForNdrRuntime: async () => ({
    sendEvent: (...args: [string, unknown]) => mocks.runtimeSendEvent(...args),
  }),
  waitForSendReadyRuntime: async () => {
    await mocks.ensureDeviceRegistered()
    return { sendEvent: (...args: [string, unknown]) => mocks.runtimeSendEvent(...args) }
  },
  getNdrRuntime: () => ({
    sendEvent: (...args: [string, unknown]) => mocks.runtimeSendEvent(...args),
    sendReceipt: vi.fn().mockResolvedValue(undefined),
    getState: () => ({ currentDevicePubkey: MY_PUBKEY, sessionManagerReady: true }),
    getSessionUserRecords: () => mocks.getUserRecords(),
    onStateChange: (listener: () => void) => mocks.onStateChange(listener),
    onGroupEvent: () => () => {},
    onDurableSessionEvent: (_kinds: readonly number[], callback: NonNullable<typeof mocks.durableCallback>) => {
      mocks.durableCallback = callback
      return () => { mocks.durableCallback = undefined }
    },
    onSessionEvent: () => () => {},
    refreshOwnAppKeysFromRelay: mocks.refreshRoster,
  }),
  republishInvite: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./notifications', () => ({
  updateDMSubscription: vi.fn(),
}))

vi.mock('./groups', () => ({
  groups: require('svelte/store').writable(new Map()),
  handleGroupEvent: vi.fn(),
}))

vi.mock('./typingState', () => ({
  setRemoteTyping: vi.fn(),
  clearRemoteTyping: vi.fn(),
  TYPING_EXPIRY_MS: 10000,
}))

vi.mock('./receiptSettings', () => {
  const { writable } = require('svelte/store')
  return {
    receiptSettings: writable({
      sendDeliveryReceipts: false,
      sendReadReceipts: false,
    }),
  }
})

vi.mock('./typingSettings', () => {
  const { writable } = require('svelte/store')
  return {
    typingSettings: writable({
      sendTypingIndicators: false,
    }),
  }
})

vi.mock('./receipts', () => ({
  parseReceipt: (...args: [{ kind?: number; content?: string; tags?: string[][] }]) =>
    mocks.parseReceipt(...args),
  shouldAdvanceStatus: (...args: [string | undefined, string]) =>
    mocks.shouldAdvanceStatus(...args),
}))

import { chats, clearChatData, currentChat, handleManagerEvent, initNdrRuntimeEvents, invites, sendSeenReceipts, type ChatSession } from './chat'
import { getMessagesForSession } from './storage'
import { devices } from './devices'
import { following } from './following'
import { messageRequests } from './messageRequests'
import { messageRequestSettings } from './messageRequestSettings'
import { getMessageRequestPolicyContext, isMessageRequestChat } from './messageRequestPolicy'
import { receiptSettings } from './receiptSettings'

beforeEach(() => {
  chats.set(new Map())
  currentChat.set(null)
  invites.set(new Map())
  devices.reset()
  following.set(new Set())
  messageRequests.set({ acceptedChats: {}, rejectedChats: {} })
  messageRequestSettings.set({ receiveMessageRequests: true })
  receiptSettings.set({
    sendDeliveryReceipts: false,
    sendReadReceipts: false,
  })
  mocks.parseReceipt.mockClear()
  mocks.sendOwnReadState.mockClear()
  mocks.shouldAdvanceStatus.mockClear()
  mocks.updateMessageStatus.mockClear()
  mocks.updateMessageRecipientStatuses.mockClear()
  mocks.updateMessageDeliveryTrace.mockClear()
  mocks.ensureDeviceRegistered.mockClear()
  mocks.ensureDeviceRegistered.mockResolvedValue(undefined)
  mocks.runtimeSendEvent.mockClear()
  mocks.runtimeSendEvent.mockResolvedValue(undefined)
  mocks.waitForPeerSendReadySessionManager.mockClear()
  mocks.setUserRecords(new Map())
})

describe('manager receipts', () => {
  it('syncs own read status with remote read receipts disabled and persists it once', async () => {
    const chat: ChatSession = { id: THEIR_PUBKEY, recipientPubkey: THEIR_PUBKEY, mode: 'manager', messages: [
      { id: 'incoming', content: 'hello', timestamp: 100000, isMine: false },
    ] }
    chats.set(new Map([[chat.id, chat]]))
    sendSeenReceipts(chat, ['incoming'])
    await vi.waitFor(() => expect(mocks.sendOwnReadState).toHaveBeenCalledWith(MY_PUBKEY, chat.id, ['incoming']))
    expect(mocks.updateMessageStatus).toHaveBeenCalledTimes(1)
    expect(mocks.runtimeSendEvent).not.toHaveBeenCalled()
    sendSeenReceipts(chat, ['incoming'])
    expect(mocks.sendOwnReadState).toHaveBeenCalledTimes(1)
  })
  it.each([false, true])('accepts an invite bootstrap without text, respecting rejection (%s)', async (rejected: boolean) => {
    const ephemeral = 'c'.repeat(64)
    invites.set(new Map([['invite-bootstrap', { id: 'invite-bootstrap', invite: {
      type: 'legacy', invite: { inviterEphemeralPublicKey: ephemeral },
    }, createdAt: Date.now(), usedBy: [], unsubscribe: () => {} } as never]]))
    mocks.setUserRecords(new Map([[THEIR_PUBKEY, { devices: new Map([['peer-device', {
      activeSession: { name: 'authenticated-response-id', state: { ourCurrentNostrKey: { publicKey: 'private-session-key' } } }, inactiveSessions: [],
    }]]) }]]))
    messageRequests.set({ acceptedChats: {}, rejectedChats: rejected ? { [THEIR_PUBKEY]: true } : {} })
    messageRequestSettings.set({ receiveMessageRequests: false })
    await handleManagerEvent({ id: 'bootstrap', kind: TYPING_KIND, pubkey: THEIR_PUBKEY,
      content: 'typing', created_at: Math.floor(Date.now() / 1000), tags: [['p', MY_PUBKEY]],
    } as never, THEIR_PUBKEY)
    expect(get(messageRequests).acceptedChats[THEIR_PUBKEY]).toBe(rejected ? undefined : true)
    expect(get(chats).has(THEIR_PUBKEY)).toBe(!rejected)
  })

  it('marks incoming messages as seen when seen receipt arrives from another own session', async () => {
    const now = Date.now()
    const createdAt = Math.floor(now / 1000)

    await handleManagerEvent(
      {
        id: 'in-1',
        kind: CHAT_MESSAGE_KIND,
        pubkey: THEIR_PUBKEY,
        content: 'hello',
        created_at: createdAt,
        tags: [['p', MY_PUBKEY], ['ms', String(now)]],
      } as never,
      THEIR_PUBKEY
    )

    let chat = get(chats).get(THEIR_PUBKEY)
    expect(chat?.messages).toHaveLength(1)
    expect(chat?.messages[0]).toMatchObject({ id: 'in-1', isMine: false })
    expect(chat?.messages[0]?.status).not.toBe('seen')

    await handleManagerEvent(
      {
        id: 'rcpt-1',
        kind: RECEIPT_KIND,
        pubkey: MY_PUBKEY,
        content: 'seen',
        created_at: createdAt + 1,
        tags: [['p', THEIR_PUBKEY], ['e', 'in-1'], ['ms', String(now + 1000)]],
      } as never,
      MY_PUBKEY
    )

    chat = get(chats).get(THEIR_PUBKEY)
    expect(chat?.messages[0]?.status).toBe('seen')
    expect(mocks.updateMessageStatus).toHaveBeenCalledWith('in-1', 'seen')
  })

  it('treats sender-copy receipts from another client as self receipts', async () => {
    const now = Date.now()
    const createdAt = Math.floor(now / 1000)
    const OTHER_CLIENT_PUBKEY = 'c'.repeat(64)

    await handleManagerEvent(
      {
        id: 'in-2',
        kind: CHAT_MESSAGE_KIND,
        pubkey: THEIR_PUBKEY,
        content: 'hello',
        created_at: createdAt,
        tags: [['p', MY_PUBKEY], ['ms', String(now)]],
      } as never,
      THEIR_PUBKEY
    )

    await handleManagerEvent(
      {
        id: 'rcpt-3',
        kind: RECEIPT_KIND,
        pubkey: OTHER_CLIENT_PUBKEY,
        content: 'seen',
        created_at: createdAt + 1,
        tags: [['p', THEIR_PUBKEY], ['e', 'in-2'], ['ms', String(now + 1000)]],
      } as never,
      THEIR_PUBKEY
    )

    const chat = get(chats).get(THEIR_PUBKEY)
    expect(chat?.messages[0]).toMatchObject({
      id: 'in-2',
      isMine: false,
      status: 'seen',
    })
    expect(mocks.updateMessageStatus).toHaveBeenCalledWith('in-2', 'seen')
  })

  it('keeps updating own outgoing messages when seen receipts arrive from peer', async () => {
    const now = Date.now()
    const createdAt = Math.floor(now / 1000)

    await handleManagerEvent(
      {
        id: 'out-1',
        kind: CHAT_MESSAGE_KIND,
        pubkey: MY_PUBKEY,
        content: 'hello peer',
        created_at: createdAt,
        tags: [['p', THEIR_PUBKEY], ['ms', String(now)]],
      } as never,
      MY_PUBKEY
    )

    await handleManagerEvent(
      {
        id: 'rcpt-2',
        kind: RECEIPT_KIND,
        pubkey: THEIR_PUBKEY,
        content: 'seen',
        created_at: createdAt + 1,
        tags: [['p', MY_PUBKEY], ['e', 'out-1'], ['ms', String(now + 1000)]],
      } as never,
      THEIR_PUBKEY
    )

    const chat = get(chats).get(THEIR_PUBKEY)
    expect(chat?.messages[0]).toMatchObject({
      id: 'out-1',
      isMine: true,
      status: 'seen',
      recipientStatuses: {
        [THEIR_PUBKEY]: 'seen',
      },
    })
    expect(mocks.updateMessageStatus).toHaveBeenCalledWith('out-1', 'seen')
    expect(mocks.updateMessageRecipientStatuses).toHaveBeenCalledWith('out-1', {
      [THEIR_PUBKEY]: 'seen',
    })
  })

  it('keeps preexisting empty manager chats from unknown senders in requests', async () => {
    receiptSettings.set({
      sendDeliveryReceipts: true,
      sendReadReceipts: false,
    })

    const existingChat: ChatSession = {
      id: THEIR_PUBKEY,
      recipientPubkey: THEIR_PUBKEY,
      mode: 'manager',
      messages: [],
    }
    chats.set(new Map([[THEIR_PUBKEY, existingChat]]))

    const now = Date.now()
    const createdAt = Math.floor(now / 1000)

    await handleManagerEvent(
      {
        id: 'msg-request-1',
        kind: CHAT_MESSAGE_KIND,
        pubkey: THEIR_PUBKEY,
        content: 'hello from unknown sender',
        created_at: createdAt,
        tags: [['p', MY_PUBKEY], ['ms', String(now)]],
      } as never,
      THEIR_PUBKEY
    )

    const chat = get(chats).get(THEIR_PUBKEY)
    expect(chat?.messages).toHaveLength(1)
    expect(chat?.messages[0]).toMatchObject({
      id: 'msg-request-1',
      isMine: false,
    })
    expect(chat?.messages[0]?.status).toBeUndefined()
    expect(isMessageRequestChat(chat!, getMessageRequestPolicyContext())).toBe(true)
    expect(mocks.waitForPeerSendReadySessionManager).not.toHaveBeenCalled()
  })

  it('accepts the first inbound message when it arrives through a local invite session', async () => {
    receiptSettings.set({
      sendDeliveryReceipts: true,
      sendReadReceipts: false,
    })

    const inviteEphemeralPubkey = 'c'.repeat(64)
    invites.set(new Map([
      [
        'invite-1',
        {
          id: 'invite-1',
          invite: {
            type: 'legacy',
            invite: { inviterEphemeralPublicKey: inviteEphemeralPubkey },
          },
          createdAt: Date.now(),
          usedBy: [],
          unsubscribe: () => {},
        } as never,
      ],
    ]))
    mocks.setUserRecords(new Map([
      [
        THEIR_PUBKEY,
        {
          devices: new Map([
            [
              'peer-device',
              {
                activeSession: {
                  name: 'authenticated-response-id',
                  state: {
                    ourCurrentNostrKey: { publicKey: 'private-session-key' },
                  },
                },
                inactiveSessions: [],
              },
            ],
          ]),
        },
      ],
    ]))

    const now = Date.now()
    const createdAt = Math.floor(now / 1000)

    await handleManagerEvent(
      {
        id: 'invite-msg-1',
        kind: CHAT_MESSAGE_KIND,
        pubkey: THEIR_PUBKEY,
        content: 'hello through invite',
        created_at: createdAt,
        tags: [['p', MY_PUBKEY], ['ms', String(now)]],
      } as never,
      THEIR_PUBKEY
    )

    const chat = get(chats).get(THEIR_PUBKEY)
    const decisions = get(messageRequests)
    expect(chat?.messages).toHaveLength(1)
    expect(chat?.messages[0]).toMatchObject({
      id: 'invite-msg-1',
      isMine: false,
      status: 'delivered',
    })
    expect(decisions.acceptedChats[THEIR_PUBKEY]).toBe(true)
    expect(isMessageRequestChat(chat!, getMessageRequestPolicyContext())).toBe(false)
  })
})


describe('durable private control registration admission', () => {
  it.each([[false, false], [false, true], [true, false], [true, true]])('retains a control until this device is registered (sender cached: %s, recipient tag: %s)', async (senderCached: boolean, recipientTag: boolean) => {
    await clearChatData()
    mocks.receivePrivateContact.mockReset().mockResolvedValue(undefined)
    const currentDevice = 'c'.repeat(64), sibling = 'd'.repeat(64)
    devices.setIdentityPubkey(currentDevice)
    devices.setAppKeysManagerReady(true)
    devices.setSessionManagerReady(true)
    devices.setHasLocalAppKeys(true)
    devices.setRegisteredDevices(senderCached ? [{ identityPubkey: sibling, createdAt: 1 }] : [], 1)
    const rumor: Rumor = { id: 'e'.repeat(64), kind: 10452, pubkey: MY_PUBKEY,
      created_at: 1, content: '{}', tags: recipientTag ? [['p', MY_PUBKEY]] : [] }
    const meta = { senderOwnerPubkey: MY_PUBKEY, senderDevicePubkey: sibling }
    const acknowledge = vi.fn()
    vi.useFakeTimers()
    try {
      await initNdrRuntimeEvents()
      const callback = mocks.durableCallback
      if (!callback) throw new Error('Missing durable listener')
      const replay = async () => { await callback(rumor, MY_PUBKEY, meta); acknowledge() }
      await expect(replay()).rejects.toThrow('linked device list')
      expect(acknowledge).not.toHaveBeenCalled()
      expect(mocks.receivePrivateContact).not.toHaveBeenCalled()

      await callback({ ...rumor, tags: [['p', THEIR_PUBKEY]] }, MY_PUBKEY, meta)
      await callback({ ...rumor, tags: [['p', MY_PUBKEY], ['p', THEIR_PUBKEY]] }, MY_PUBKEY, meta)
      expect(mocks.receivePrivateContact).not.toHaveBeenCalled()
      devices.setRegisteredDevices([
        { identityPubkey: currentDevice, createdAt: 2 },
        { identityPubkey: sibling, createdAt: 1 },
      ], 2)
      let finishSave: (() => void) | undefined
      mocks.receivePrivateContact.mockImplementationOnce(() => new Promise<void>((resolve) => { finishSave = resolve }))
      const delivery = replay()
      expect(mocks.receivePrivateContact).toHaveBeenCalledTimes(1)
      expect(acknowledge).not.toHaveBeenCalled()
      if (!finishSave) throw new Error('Durable save was not started')
      finishSave()
      await delivery
      expect(acknowledge).toHaveBeenCalledTimes(1)
    } finally {
      await clearChatData()
      vi.useRealTimers()
    }
  })
})


describe('runtime chat reconciliation', () => {
  const record = (device: string) => ({ devices: new Map([[device, { activeSession: {}, inactiveSessions: [] }]]) })

  it('retries restoring an accepted conversation after a transient storage failure', async () => {
    await clearChatData()
    vi.useFakeTimers()
    const read = vi.mocked(getMessagesForSession)
    read.mockRejectedValueOnce(new Error('temporary storage failure')).mockResolvedValue([])
    mocks.setUserRecords(new Map([[THEIR_PUBKEY, record('c'.repeat(64))]]))
    messageRequests.set({ acceptedChats: { [THEIR_PUBKEY]: true }, rejectedChats: {} })
    try {
      await initNdrRuntimeEvents()
      await vi.advanceTimersByTimeAsync(500)
      expect(get(chats).has(THEIR_PUBKEY)).toBe(true)
    } finally {
      read.mockReset().mockResolvedValue([])
      await clearChatData()
      vi.useRealTimers()
    }
  })

  it.each([THEIR_PUBKEY, MY_PUBKEY])('reconciles a replaced device identity without a count change (owner %s)', async (owner) => {
    await clearChatData()
    vi.useFakeTimers()
    const alias = 'c'.repeat(64)
    chats.set(new Map([[alias, { id: alias, recipientPubkey: alias, mode: 'manager', messages: [] }]]))
    mocks.setUserRecords(new Map([[owner, record('d'.repeat(64))]]))
    try {
      await initNdrRuntimeEvents()
      expect(get(chats).has(alias)).toBe(true)
      mocks.setUserRecords(new Map([[owner, record(alias)]]))
      await vi.advanceTimersByTimeAsync(500)
      expect(get(chats).has(alias)).toBe(false)
      expect(get(chats).has(owner)).toBe(true)
    } finally {
      await clearChatData()
      vi.useRealTimers()
    }
  })
})
