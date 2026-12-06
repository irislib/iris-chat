import { finalizeEvent, generateSecretKey, getPublicKey, nip44, verifyEvent, type Event, type UnsignedEvent } from 'nostr-tools'
import type { NostrRuntime, RuntimeSubscription } from 'nostr-pubsub'
export type SignerRuntime = Pick<NostrRuntime, 'subscribe' | 'publish' | 'query'>

const HEX_KEY = /^[a-f0-9]{64}$/
const TIMEOUT = 120_000
const MAX_MESSAGE = 64 * 1024
const APPROVAL_ERRORS = new Set([
  'Device approval expired. Try again.',
  'Device approval cancelled.',
  'Use your primary device to approve this link.',
  'Device list changed. Try again.',
  'Conflicting device lists. Try again later.',
  'Could not check message servers. Try again.',
  'Too many linked devices.',
  'Device list is too large.',
  'Device list does not match. Try again.',
  'Invalid device link. Try again.',
  'This link already approved a device.',
  'Could not save device link. Try again.',
  'Could not approve this link. Try again.',
])

function approvalErrorMessage(error: unknown): string {
  if (error === 'Your device list changed. Create a new link.') return 'Device list changed. Try again.'
  if (typeof error === 'string' && APPROVAL_ERRORS.has(error)) return error
  if (error === 'Denied' || error === 'Denied by user') return 'Signer declined the request. Try again.'
  // A peer's arbitrary error can contain request data or implementation details.
  return 'Your other device could not approve this link. Try again.'
}

const isLoopbackHost = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]'

export function signerRelayUrls(values: string[]): string[] {
  const isHttpsOrigin = typeof location !== 'undefined' && location.protocol === 'https:'
  const urls = [...new Set(values.map(value => {
    const url = new URL(value)
    const wsAllowed = url.protocol === 'ws:' && !isHttpsOrigin && isLoopbackHost(url.hostname)
    if ((url.protocol !== 'wss:' && !wsAllowed) || url.username || url.password || url.hash) {
      throw new Error('Invalid signer message server.')
    }
    return url.toString()
  }))]
  if (!urls.length || urls.length > 8) throw new Error('Invalid signer message servers.')
  return urls
}

export function parseBunkerLink(value: string) {
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error('Paste a signer link to continue.') }
  if (url.protocol !== 'bunker:' || !HEX_KEY.test(url.hostname) || (url.pathname && url.pathname !== '/') || url.username || url.password || url.port || url.hash) {
    throw new Error('Invalid signer link.')
  }
  return { pubkey: url.hostname, relays: signerRelayUrls(url.searchParams.getAll('relay')), secret: url.searchParams.get('secret') || '' }
}

export interface RemoteSignerOptions {
  relays: string[]
  runtime: SignerRuntime
  bunkerLink?: string
  permissions?: string
  signal: AbortSignal
  onConnectionLink?: (link: string) => void
  onAuthUrl?: (url: string) => void
  timeoutMs?: number
}

type Pending = { method?: string; resolve: (value: string) => void; reject: (error: Error) => void }

/** An ephemeral signing channel. Its key is never an account or device key. */
export class RemoteSigner {
  linkInfo?: unknown
  private key = generateSecretKey()
  private publicKey = getPublicKey(this.key)
  private remoteKey = ''
  private relays: string[] = []
  private subscription?: RuntimeSubscription
  private pending = new Map<string, Pending>()
  private seen = new Set<string>()
  private closed = false
  private error = new Error('Sign-in cancelled.')
  private timer?: ReturnType<typeof setTimeout>
  private challenge = crypto.randomUUID().replaceAll('-', '')
  private waitingConnection?: Pending
  private abort = () => this.close(new Error('Sign-in cancelled.'))

  constructor(private options: RemoteSignerOptions) {
    options.signal.addEventListener('abort', this.abort, { once: true })
    if (options.signal.aborted) this.abort()
  }

  ensureActive() { if (this.closed) throw this.error }

  private check() { this.ensureActive() }

  private startApprovalTimer() {
    this.timer = setTimeout(() => this.close(new Error('Sign-in timed out. Try again.')), this.options.timeoutMs ?? TIMEOUT)
  }

  private async listen(urls: string[]) {
    this.check()
    this.subscription?.close()
    this.relays = urls
    this.subscription = this.options.runtime.subscribe([{
      kinds: [24133], '#p': [this.publicKey], since: Math.floor(Date.now() / 1000) - 60,
    }], { onEvent: event => this.receive(event) }, {
      relays: urls, sources: [], cache: 'network-only', localEcho: false,
      signal: this.options.signal,
    })
  }

  async connect(): Promise<string> {
    const bunker = this.options.bunkerLink ? parseBunkerLink(this.options.bunkerLink) : null
    if (bunker) this.remoteKey = bunker.pubkey
    await this.listen(bunker?.relays ?? signerRelayUrls(this.options.relays))
    if (bunker) {
      this.startApprovalTimer()
      const perms = this.options.permissions ?? 'sign_event:37368'
      const result = await this.request('connect', [bunker.pubkey, bunker.secret, perms, JSON.stringify({ name: 'Iris Chat', url: 'https://chat.iris.to' })])
      if (result !== 'ack' && (!bunker.secret || result !== bunker.secret)) throw new Error('Invalid signer confirmation.')
    } else {
      const connected = new Promise<string>((resolve, reject) => { this.waitingConnection = { resolve, reject } })
      const link = new URL(`nostrconnect://${this.publicKey}`)
      for (const relay of this.relays) link.searchParams.append('relay', relay)
      link.searchParams.set('secret', this.challenge)
      link.searchParams.set('perms', 'sign_event:37368')
      link.searchParams.set('name', 'Iris Chat')
      link.searchParams.set('url', 'https://chat.iris.to')
      // Amber treats a literal '+' as a plus, rather than a query-space.
      this.options.onConnectionLink?.(link.toString().replaceAll('+', '%20'))
      await connected
      // Waiting for someone to scan a visible code is not a network request.
      // Bound the actual approval exchange only after the phone responds.
      this.startApprovalTimer()
    }
    this.check()
    // Older signers may explicitly reject this newly optional command.
    const switched = await this.request('switch_relays', [], 3000).catch(error => {
      this.check()
      if ((error instanceof SignerDeniedError && error.unsupported) || error instanceof SignerRequestTimeout) return 'null'
      throw error
    })
    if (switched !== 'null') {
      let urls: unknown
      try { urls = JSON.parse(switched) } catch { throw new Error('Invalid signer message servers.') }
      if (!Array.isArray(urls) || !urls.every(url => typeof url === 'string')) throw new Error('Invalid signer message servers.')
      await this.listen(signerRelayUrls(urls))
    }
    const owner = await this.request('get_public_key', [])
    if (!HEX_KEY.test(owner)) throw new Error('Invalid user ID from signer.')
    return owner
  }

  async signEvent(event: UnsignedEvent): Promise<Event> {
    const response = await this.request('sign_event', [JSON.stringify(event)])
    if (response.length > 32 * 1024) throw new Error('Invalid signer response.')
    let signed: Event
    try { signed = JSON.parse(response) as Event } catch { throw new Error('Invalid signer response.') }
    try {
      const info = await this.request('iris_get_link_info', [], 3000)
      this.linkInfo = JSON.parse(info)
    } catch (error) {
      this.check()
      if (!(error instanceof SignerDeniedError && error.unsupported) && !(error instanceof SignerRequestTimeout)) throw new Error('Invalid device-link information.')
    }
    return signed
  }

  get transportPubkey(): string { return this.publicKey }

  exportRemoteSignerSession(ownerPubkey: string): { pubkey: string; connection: string; clientKey: string } | null {
    const normalizedOwner = ownerPubkey.trim().toLowerCase()
    if (this.closed || !HEX_KEY.test(normalizedOwner) || !HEX_KEY.test(this.remoteKey) || !this.relays.length) {
      return null
    }
    const url = new URL(`bunker://${this.remoteKey}`)
    for (const relay of this.relays) url.searchParams.append('relay', relay)
    const clientKey = Array.from(this.key, byte => byte.toString(16).padStart(2, '0')).join('')
    return {
      pubkey: normalizedOwner,
      connection: url.toString(),
      clientKey,
    }
  }

  private request(method: string, params: string[], timeoutMs = 90_000): Promise<string> {
    this.check()
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new SignerRequestTimeout('Sign-in timed out. Try again.'))
      }, timeoutMs)
      const fail = (error: Error) => { clearTimeout(timer); this.pending.delete(id); reject(error) }
      this.pending.set(id, {
        method,
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: fail,
      })
      try {
        const conversationKey = nip44.v2.utils.getConversationKey(this.key, this.remoteKey)
        const event = finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', this.remoteKey]], content: nip44.v2.encrypt(JSON.stringify({ id, method, params }), conversationKey) }, this.key)
        this.options.runtime.publish(event, { relays: this.relays, sources: [], requireAck: true, queue: false, localEcho: false }).then(result => {
          if (!result.remoteAccepted) throw new Error('Signer request was not accepted')
        }).catch(() => {
          if (this.pending.has(id)) fail(new Error('Could not reach signer. Try again.'))
        })
      } catch { fail(new Error('Invalid signer connection.')) }
    })
  }

  private remember(id: string) {
    this.seen.add(id)
    if (this.seen.size > 128) this.seen.delete(this.seen.values().next().value!)
  }

  private receive(raw: Event) {
    // Common-runtime events are immutable; never inherit a public verified marker.
    const event = { id: raw.id, pubkey: raw.pubkey, sig: raw.sig, kind: raw.kind,
      created_at: raw.created_at, content: raw.content, tags: raw.tags.map(tag => [...tag]) }
    if (this.closed || this.seen.has(event.id) || event.kind !== 24133 || event.content.length > MAX_MESSAGE || !event.tags.some(tag => tag[0] === 'p' && tag[1] === this.publicKey) || !verifyEvent(event)) return
    if (this.remoteKey && event.pubkey !== this.remoteKey) return
    try {
      const plaintext = nip44.v2.decrypt(event.content, nip44.v2.utils.getConversationKey(this.key, event.pubkey))
      const response = JSON.parse(plaintext) as { id?: unknown; result?: unknown; error?: unknown }
      if (typeof response.id !== 'string') return
      if (!this.remoteKey) {
        if (!this.waitingConnection || response.result !== this.challenge || response.error) return
        this.remoteKey = event.pubkey
        this.remember(event.id)
        this.waitingConnection.resolve(this.remoteKey)
        this.waitingConnection = undefined
        return
      }
      const pending = this.pending.get(response.id)
      if (!pending) return
      this.remember(event.id)
      if (response.result === 'auth_url') {
        const url = new URL(String(response.error))
        const httpLoopback = url.protocol === 'http:' && isLoopbackHost(url.hostname)
        if ((url.protocol !== 'https:' && !httpLoopback) || url.username || url.password) throw new Error('Invalid signer approval link.')
        this.options.onAuthUrl?.(url.toString())
        return
      }
      this.pending.delete(response.id)
      if (response.error) pending.reject(new SignerDeniedError(
        /unknown method|unsupported|not supported|not implemented|method not found/i.test(String(response.error)),
        pending.method === 'sign_event' ? approvalErrorMessage(response.error) : undefined,
      ))
      else if (pending.method === 'switch_relays' && (response.result === null || Array.isArray(response.result))) pending.resolve(JSON.stringify(response.result))
      else if (typeof response.result !== 'string') pending.reject(new Error('Invalid signer response.'))
      else pending.resolve(response.result)
    } catch {
      // Unauthenticated/malformed relay traffic cannot change a pending request.
    }
  }

  close(error = new Error('Sign-in cancelled.')) {
    if (this.closed) return
    this.closed = true
    this.error = error
    clearTimeout(this.timer)
    this.options.signal.removeEventListener('abort', this.abort)
    this.waitingConnection?.reject(error)
    this.waitingConnection = undefined
    for (const pending of this.pending.values()) pending.reject(error)
    this.pending.clear()
    this.subscription?.close()
    this.key.fill(0)
  }
}

class SignerDeniedError extends Error {
  constructor(readonly unsupported: boolean, message = 'Signer declined the request. Try again.') { super(message) }
}
class SignerRequestTimeout extends Error {}
