import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get, writable } from 'svelte/store'
import { finalizeEvent, getPublicKey } from 'nostr-tools'
import { CHAT_MESSAGE_KIND, type Rumor } from 'nostr-double-ratchet'

const hoisted = vi.hoisted(() => {
  const { getPublicKey } = require('nostr-tools') as typeof import('nostr-tools')
  const ownerKey = new Uint8Array(32).fill(7)
  const owner = getPublicKey(ownerKey)
  return {
    ownerKey,
    owner,
    ownerHex: Array.from(ownerKey, (b) => b.toString(16).padStart(2, '0')).join(''),
  }
})
const ownerKey = hoisted.ownerKey
const OWNER = hoisted.owner
const BLOCKED_PEER = 'b'.repeat(64)
const BLOCKED_DEVICE = 'c'.repeat(64)
const OTHER_MEMBER = 'd'.repeat(64)

vi.mock('./identity', async () => {
  const { writable } = await import('svelte/store')
  return {
    identity: writable({ pubkey: hoisted.owner }),
    nostrClient: writable({}),
    getPrivkeyBytes: () => hoisted.ownerKey,
    getPrivkeyHex: () => hoisted.ownerHex,
    getPubkey: () => hoisted.owner,
    hasNip44Support: () => true,
    isNip07Login: () => false,
    isLinkedDeviceLogin: () => false,
  }
})

vi.mock('./notifications', () => ({
  updateDMSubscription: vi.fn(),
  refreshGroupPushSubscriptions: vi.fn(),
}))

vi.mock('./privateChats', () => ({
  getNdrRuntime: () => ({
    getState: () => ({ currentDevicePubkey: hoisted.owner, ownerPubkey: hoisted.owner, registeredDevices: [] }),
    getSessionUserRecords: () => new Map(),
    getKnownAppKeysSnapshots: () => [],
    applyTrustedAppKeysSnapshot: vi.fn().mockResolvedValue('unchanged'),
    sendEvent: vi.fn().mockResolvedValue(undefined),
    sendReceipt: vi.fn().mockResolvedValue(undefined),
    sendTyping: vi.fn().mockResolvedValue(undefined),
  }),
  waitForNdrRuntime: vi.fn(),
  waitForSendReadyRuntime: vi.fn(),
  preparePeerNdrRuntime: vi.fn().mockResolvedValue(undefined),
  ensureDeviceRegistered: vi.fn().mockResolvedValue(undefined),
  republishInvite: vi.fn().mockResolvedValue(undefined),
  ensureGroupTransport: vi.fn().mockResolvedValue(undefined),
  syncGroupTransport: vi.fn(),
}))

import { db, getMessagesForSession } from './storage'
import { savePrivateStateEvent } from './privateStateStore'
import { replaceBlockedContacts } from './privateBlockProjection'
import { chats, currentChat, handleManagerEvent } from './chat'
import { groups, groupMessages, handleGroupEvent } from './groups'
import { applyDeviceSyncSnapshot } from './deviceSync'
import { acceptChat, clearMessageRequestDecisions, loadMessageRequestDecisions } from './messageRequests'

function blockEvent(target: string, blocked: boolean, revision: number, blockedSince: number, createdAt: number) {
  return finalizeEvent(
    {
      kind: 10454,
      created_at: createdAt,
      tags: [
        ['p', OWNER],
        ['d', `iris:block:${target}`],
      ],
      content: JSON.stringify({
        v: 1,
        owner: OWNER,
        target,
        blocked,
        revision,
        blockedSince,
        deletedAt: 0,
      }),
    },
    ownerKey,
  )
}

function textRumor(id: string, pubkey: string, content: string, createdAt: number, extraTags: string[][] = []): Rumor {
  return {
    id,
    kind: CHAT_MESSAGE_KIND,
    pubkey,
    created_at: createdAt,
    content,
    tags: [['p', OWNER], ...extraTags],
  }
}

describe('blocked user message suppression', () => {
  beforeEach(async () => {
    await db.messages.clear()
    await db.sessions.clear()
    await db.groups.clear()
    await db.sessionManager.clear()
    await db.processedEvents.clear()
    localStorage.clear()
    chats.set(new Map())
    currentChat.set(null)
    groups.set(new Map())
    groupMessages.set(new Map())
    replaceBlockedContacts(OWNER, new Set())
    clearMessageRequestDecisions()
    loadMessageRequestDecisions(OWNER)
    await db.sessionManager.put({ key: 'v1/device-manager/owner-pubkey', value: OWNER })
  })

  it('drops live direct and group messages from already-blocked users even with backdated timestamps', async () => {
    acceptChat(BLOCKED_PEER)
    groups.set(
      new Map([
        [
          'shared',
          {
            id: 'shared',
            name: 'Shared',
            members: [OWNER, BLOCKED_PEER, OTHER_MEMBER],
            admins: [OWNER],
            createdAt: 10_000,
            accepted: true,
          },
        ],
      ]),
    )
    groupMessages.set(new Map([['shared', []]]))

    await savePrivateStateEvent(OWNER, blockEvent(BLOCKED_PEER, true, 1, 1000, 1000), () => true)

    // Backdated direct message (created_at < blockedSince) and post-block direct message must both be dropped.
    await handleManagerEvent(textRumor('dm-backdated', BLOCKED_PEER, 'backdated dm', 900), BLOCKED_PEER)
    await handleManagerEvent(textRumor('dm-new', BLOCKED_PEER, 'new dm', 1500), BLOCKED_PEER)
    expect(get(chats).has(BLOCKED_PEER)).toBe(false)
    expect(await db.messages.get('dm-backdated')).toBeUndefined()
    expect(await db.messages.get('dm-new')).toBeUndefined()

    // Backdated group message (created_at < blockedSince) and post-block group message must both be dropped.
    await handleGroupEvent(textRumor('grp-backdated', BLOCKED_PEER, 'backdated group', 900, [['l', 'shared']]), BLOCKED_PEER)
    await handleGroupEvent(textRumor('grp-new', BLOCKED_PEER, 'new group', 1500, [['l', 'shared']]), BLOCKED_PEER)
    expect(get(groupMessages).get('shared')).toEqual([])
    expect(await db.messages.get('grp-backdated')).toBeUndefined()
    expect(await db.messages.get('grp-new')).toBeUndefined()
  })

  it('hides direct and group messages from blocked intervals immediately when a late block arrives without deviceSync', async () => {
    const pre = { id: 'dm-before', content: 'before block', timestamp: 50_000, isMine: false, senderPubkey: BLOCKED_PEER }
    const post = { id: 'dm-after', content: 'after block', timestamp: 150_000, isMine: false, senderPubkey: BLOCKED_DEVICE }
    const session = { id: BLOCKED_PEER, recipientPubkey: BLOCKED_PEER, mode: 'manager' as const, messages: [pre, post] }
    chats.set(new Map([[BLOCKED_PEER, session]]))
    currentChat.set(session)
    await db.messages.bulkPut([
      { ...pre, sessionId: BLOCKED_PEER },
      { ...post, sessionId: BLOCKED_PEER },
    ])

    const grpPre = { id: 'grp-before', content: 'group before', timestamp: 50_000, isMine: false, senderPubkey: BLOCKED_PEER }
    const grpPost = { id: 'grp-after', content: 'group after', timestamp: 150_000, isMine: false, senderPubkey: BLOCKED_PEER }
    groupMessages.set(new Map([['shared', [grpPre, grpPost]]]))
    await db.messages.bulkPut([
      { ...grpPre, sessionId: 'group:shared' },
      { ...grpPost, sessionId: 'group:shared' },
    ])

    await savePrivateStateEvent(OWNER, blockEvent(BLOCKED_PEER, true, 1, 100, 100), () => true)
    await vi.waitFor(() => {
      expect(get(chats).get(BLOCKED_PEER)?.messages.map((m) => m.id)).toEqual(['dm-before'])
      expect(get(currentChat)?.messages.map((m) => m.id)).toEqual(['dm-before'])
      expect(get(groupMessages).get('shared')?.map((m) => m.id)).toEqual(['grp-before'])
    })

    // Reloading from IndexedDB also suppresses post-block direct messages (even with device-pubkey senderPubkey).
    const reloadedDm = await getMessagesForSession(BLOCKED_PEER)
    expect(reloadedDm.map((m) => m.id)).toEqual(['dm-before'])
    const reloadedGrp = await getMessagesForSession('group:shared')
    expect(reloadedGrp.map((m) => m.id)).toEqual(['grp-before'])
  })

  it('rejects blocked-interval chats and messages inside live deviceSync snapshots while keeping pre-block history', async () => {
    groups.set(
      new Map([
        [
          'shared',
          {
            id: 'shared',
            name: 'Shared',
            members: [OWNER, BLOCKED_PEER, OTHER_MEMBER],
            admins: [OWNER],
            createdAt: 10_000,
            accepted: true,
          },
        ],
      ]),
    )
    groupMessages.set(new Map([['shared', []]]))

    await savePrivateStateEvent(OWNER, blockEvent(BLOCKED_PEER, true, 1, 100, 100), () => true)

    await applyDeviceSyncSnapshot(
      {
        v: 1,
        type: 'snapshot',
        rosterAt: 0,
        appKeys: [],
        chats: [{ id: BLOCKED_PEER, updatedAt: 150 }],
        groups: [],
        messages: [
          { chatId: BLOCKED_PEER, id: 'snap-dm-before', author: BLOCKED_PEER, body: 'old dm', createdAt: 50 },
          { chatId: BLOCKED_PEER, id: 'snap-dm-after', author: BLOCKED_PEER, body: 'blocked dm', createdAt: 150 },
          { chatId: 'group:shared', id: 'snap-grp-before', author: BLOCKED_PEER, body: 'old grp', createdAt: 50 },
          { chatId: 'group:shared', id: 'snap-grp-after', author: BLOCKED_PEER, body: 'blocked grp', createdAt: 150 },
        ],
      },
      OWNER,
      0,
      () => true,
    )

    expect(get(chats).get(BLOCKED_PEER)?.messages.map((m) => m.id)).toEqual(['snap-dm-before'])
    expect(await db.messages.get('snap-dm-after')).toBeUndefined()
    expect(get(groupMessages).get('shared')?.map((m) => m.id)).toEqual(['snap-grp-before'])
    expect(await db.messages.get('snap-grp-after')).toBeUndefined()
  })
})
