import { Marked, Renderer } from 'marked'
import DOMPurify from 'dompurify'
import { messageMentions } from './mentions'

const escape = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const PROFILE_HREF = /^#profile-[0-9a-f]{64}$/

export const MARKDOWN_SANITIZE_CONFIG = {
  ALLOWED_TAGS: [
    'p', 'br', 'a', 'strong', 'b', 'em', 'i', 'del', 's',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'table', 'thead', 'tbody', 'tr', 'th', 'td',
    'img', 'sup', 'sub',
  ],
  ALLOWED_ATTR: ['href', 'target', 'rel', 'src', 'alt', 'title', 'class', 'align'],
  ALLOW_DATA_ATTR: false,
}

let hookInstalled = false
function ensureSanitizeHook() {
  if (hookInstalled || typeof DOMPurify.addHook !== 'function') return
  hookInstalled = true
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href')
      if (href && PROFILE_HREF.test(href)) {
        node.removeAttribute('target')
        node.removeAttribute('rel')
        if (node.getAttribute('class') !== 'message-mention') node.removeAttribute('class')
      } else {
        node.removeAttribute('class')
        if (href) {
          node.setAttribute('target', '_blank')
          node.setAttribute('rel', 'noopener noreferrer')
        } else {
          node.removeAttribute('target')
          node.removeAttribute('rel')
        }
      }
      return
    }
    node.removeAttribute('class')
    node.removeAttribute('target')
    node.removeAttribute('rel')
    if (node.tagName === 'IMG') {
      const src = node.getAttribute('src')?.trim() ?? ''
      if (src && !/^(?:https?:|\/)/i.test(src)) {
        // Disallow active/local schemes (blob:, data:image/svg+xml, etc.) in markdown images
        try {
          const parsed = new URL(src, 'https://example.invalid')
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') node.removeAttribute('src')
        } catch {
          node.removeAttribute('src')
        }
      }
    }
  })
}

export function sanitizeMarkdownHtml(rawHtml: string): string {
  ensureSanitizeHook()
  return DOMPurify.sanitize(rawHtml, MARKDOWN_SANITIZE_CONFIG)
}

// Strings free of markdown, HTML, URL/email autolink, and mention triggers render identically to `<p>${text}</p>\n`.
const PLAIN_TEXT_UNSAFE = /^\s|\s$|[\r\n\t<>&*_~`\[\]()\\=|:\/@]| {2,}|^[-+#]|^\d+\.|www\./i
const MAX_CACHE_ENTRIES = 1000
const markdownCache = new Map<string, string>()

let activeNames: Record<string, string> = {}
const renderer = new Renderer()
renderer.link = function (token) {
  const mention = messageMentions(token.raw)[0]
  if (mention?.start === 0 && mention.end === token.raw.length) {
    const label = activeNames[mention.pubkey] ? '@' + activeNames[mention.pubkey] : mention.label
    return `<a href="#profile-${mention.pubkey}" class="message-mention">${escape(label)}</a>`
  }
  return `<a href="${escape(token.href)}" target="_blank" rel="noopener noreferrer">${this.parser.parseInline(token.tokens)}</a>`
}
const marked = new Marked({ gfm: true, breaks: true, renderer })

export function messageMarkdown(text: string, names: Record<string, string> = {}): string {
  if (!text) return ''
  if (!PLAIN_TEXT_UNSAFE.test(text)) return `<p>${text}</p>\n`

  let cacheKey = text
  if (text.includes('](nostr:npub1')) {
    const mentions = messageMentions(text)
    if (mentions.length > 0) {
      cacheKey = `${text}\0${mentions.map((mention) => `${mention.pubkey}=${names[mention.pubkey] ?? ''}`).join('\0')}`
    }
  }

  const cached = markdownCache.get(cacheKey)
  if (cached !== undefined) {
    markdownCache.delete(cacheKey)
    markdownCache.set(cacheKey, cached)
    return cached
  }

  activeNames = names
  let html: string
  try {
    html = sanitizeMarkdownHtml(marked.parse(text, { async: false }) as string)
  } finally {
    activeNames = {}
  }

  if (markdownCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = markdownCache.keys().next().value
    if (oldest !== undefined) markdownCache.delete(oldest)
  }
  markdownCache.set(cacheKey, html)
  return html
}
