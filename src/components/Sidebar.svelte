<script lang="ts">
  import { privateBlockedContacts } from '../lib/privateBlockProjection'
  import { pinnedChatIds } from '../lib/chatPinStore'
  import { identity } from '../lib/identity'
  import { chats, deleteChat, type ChatSession } from '../lib/chat'
  import { groups, groupMessages } from '../lib/groups'
  import { relayStore } from '../lib/relayStore'
  import { following } from '../lib/following'
  import { messageRequests, requestDecisionsByChat, acceptChat, rejectChat } from '../lib/messageRequests'
  import { messageRequestSettings } from '../lib/messageRequestSettings'
  import { isMessageRequestChat, type MessageRequestPolicyContext } from '../lib/messageRequestPolicy'
  import Avatar from './Avatar.svelte'
  import ChatListItem from './ChatListItem.svelte'
  import GroupChatListItem from './GroupChatListItem.svelte'
  import ConnectivityIndicator from './ConnectivityIndicator.svelte'

  interface Props {
    selectedChatId: string | null
    selectedGroupId: string | null
    onSelectChat: (chat: ChatSession) => void
    onSelectGroup: (groupId: string) => void
    onNewChat: () => void
    onSettings: () => void
    onNavigateHome: () => void
  }

  let { selectedChatId, selectedGroupId, onSelectChat, onSelectGroup, onNewChat, onSettings, onNavigateHome }: Props = $props()

  let showConnectivity = $derived($relayStore.showConnectivity)
  let showConnectivityWarning = $derived($relayStore.connectedCount === 0)
  let activeTab = $state<'all' | 'requests'>('all')

  let policyCtx = $derived.by((): MessageRequestPolicyContext => ({
    myPubkey: $identity?.pubkey || null,
    following: $following,
    acceptedChats: $messageRequests.acceptedChats,
    decisions: requestDecisionsByChat($identity?.pubkey ?? ''),
    rejectedChats: $messageRequests.rejectedChats,
    receiveMessageRequests: $messageRequestSettings.receiveMessageRequests,
  }))

  let blockedSet = $derived($identity?.pubkey ? $privateBlockedContacts.get($identity.pubkey) : undefined)

  let requestCount = $derived.by(() => {
    let count = 0
    for (const chat of $chats.values()) {
      if (policyCtx.rejectedChats?.[chat.recipientPubkey] || blockedSet?.has(chat.recipientPubkey)) continue
      if (isMessageRequestChat(chat, policyCtx)) count += 1
    }
    return count
  })

  // Unified sorted items per tab: DMs and groups merged by last message time
  type SidebarItem =
    | { type: 'dm'; chat: ChatSession; lastTime: number }
    | { type: 'group'; groupId: string; lastTime: number }

  let sortedItems = $derived.by(() => {
    const items: SidebarItem[] = []

    for (const chat of $chats.values()) {
      if (policyCtx.rejectedChats?.[chat.recipientPubkey]) continue
      const isBlocked = !!blockedSet?.has(chat.recipientPubkey)
      const isRequest = isMessageRequestChat(chat, policyCtx)
      if (isBlocked && (isRequest || chat.messages.length === 0)) continue
      if (activeTab === 'all' && isRequest) continue
      if (activeTab === 'requests' && !isRequest) continue
      const lastTime = chat.messages[chat.messages.length - 1]?.timestamp || 0
      items.push({ type: 'dm', chat, lastTime })
    }

    if (activeTab === 'all') {
      for (const [groupId, group] of $groups.entries()) {
        const msgs = $groupMessages.get(groupId) || []
        const lastTime = msgs[msgs.length - 1]?.timestamp || group.createdAt || 0
        items.push({ type: 'group', groupId, lastTime })
      }
    }

    const id = (item: SidebarItem) => item.type === 'dm' ? item.chat.id : `group:${item.groupId}`
    return items.sort((a, b) => Number($pinnedChatIds.has(id(b))) - Number($pinnedChatIds.has(id(a))) || b.lastTime - a.lastTime || id(a).localeCompare(id(b)))
  })
</script>

<div class="h-full flex flex-col bg-surface border-r border-surface-lighter">
  <!-- Header -->
  <header class="h-16 px-4 flex items-center justify-between border-b border-surface-lighter flex-shrink-0">
    <button
      class="flex items-center gap-2 select-none bg-transparent border-none p-0 cursor-pointer hover:opacity-80 transition-opacity"
      onclick={onNavigateHome}
      aria-label="Go to home"
    >
      <img src={`${import.meta.env.BASE_URL}iris-logo.png`} alt="Iris" class="w-8 h-8" draggable="false" />
      <h1 class="text-xl font-bold">
        <span class="text-primary">iris</span> chat
      </h1>
    </button>
    <div class="flex items-center gap-1">
      {#if showConnectivity || showConnectivityWarning}
        <ConnectivityIndicator onclick={onSettings} />
      {/if}
      <button
        class="cursor-pointer bg-transparent border-none p-0 hover:opacity-80 transition-opacity"
        onclick={onSettings}
        aria-label="Settings"
      >
        <Avatar pubkey={$identity?.pubkey || ''} size={32} />
      </button>
    </div>
  </header>

  <!-- New Chat Button -->
  <div class="p-3 border-b border-surface-lighter flex-shrink-0">
    <button
      class="btn-primary w-full flex items-center justify-center gap-2"
      onclick={onNewChat}
    >
      <span class="i-carbon-add"></span>
      New Chat
    </button>
  </div>

  <!-- Tabs -->
  <div class="px-3 pt-2 pb-1 border-b border-surface-lighter flex gap-2 flex-shrink-0">
    <button
      class="flex-1 px-3 py-2 rounded-lg text-sm transition-colors {activeTab === 'all' ? 'bg-surface-light text-white' : 'text-gray-400 hover:bg-surface-light/50'}"
      onclick={() => (activeTab = 'all')}
      data-testid="sidebar-tab-all"
      aria-pressed={activeTab === 'all'}
    >
      All
    </button>
    <button
      class="flex-1 px-3 py-2 rounded-lg text-sm transition-colors flex items-center justify-center gap-2 {activeTab === 'requests' ? 'bg-surface-light text-white' : 'text-gray-400 hover:bg-surface-light/50'}"
      onclick={() => (activeTab = 'requests')}
      data-testid="sidebar-tab-requests"
      aria-pressed={activeTab === 'requests'}
    >
      Requests
      {#if requestCount > 0}
        <span class="min-w-5 h-5 px-1.5 rounded-full bg-primary text-white text-xs flex items-center justify-center">
          {requestCount > 99 ? '99+' : requestCount}
        </span>
      {/if}
    </button>
  </div>

  <!-- Chat List -->
  <div class="flex-1 overflow-y-auto overscroll-contain" data-testid="sidebar-chat-list">
    {#if sortedItems.length > 0}
      {#each sortedItems as item (item.type === 'dm' ? item.chat.id : item.groupId)}
        {#if item.type === 'dm'}
          <div class="{selectedChatId === item.chat.id ? 'bg-surface-light' : ''}">
            <ChatListItem
              chat={item.chat}
              onopen={() => onSelectChat(item.chat)}
              showRequestActions={activeTab === 'requests'}
              onaccept={() => {
                acceptChat(item.chat.recipientPubkey)
                onSelectChat(item.chat)
              }}
              onreject={() => {
                rejectChat(item.chat.recipientPubkey)
                deleteChat(item.chat)
              }}
            />
          </div>
        {:else}
          {@const group = $groups.get(item.groupId)}
          {#if group}
            <div class="{selectedGroupId === item.groupId ? 'bg-surface-light' : ''} {group.accepted !== true ? 'opacity-60' : ''}">
              <GroupChatListItem {group} messages={$groupMessages.get(item.groupId) || []} onopen={() => onSelectGroup(item.groupId)} />
            </div>
          {/if}
        {/if}
      {/each}
    {:else}
      <div class="text-center py-8 px-4">
        <div class="i-carbon-chat text-4xl text-gray-600 mx-auto mb-2"></div>
        <p class="text-gray-400 text-sm">No chats yet</p>
      </div>
    {/if}
  </div>
</div>
