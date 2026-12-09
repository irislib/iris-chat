import { get } from 'svelte/store'
import { afterEach, expect, it } from 'vitest'
import { callSettings, setCallSettings, shouldMirrorLocalVideo } from './callSettings'

afterEach(() => {
  setCallSettings({ mirrorVideo: true })
})

it('defaults mirrorVideo to true and persists changes', () => {
  expect(get(callSettings).mirrorVideo).toBe(true)
  setCallSettings({ mirrorVideo: false })
  expect(get(callSettings).mirrorVideo).toBe(false)
})

it('mirrors front and desktop cameras only when enabled, never rear cameras or screen shares', () => {
  expect(shouldMirrorLocalVideo(false, 'user', true)).toBe(true)
  expect(shouldMirrorLocalVideo(false, undefined, true)).toBe(true)
  expect(shouldMirrorLocalVideo(false, null, undefined)).toBe(true)
  expect(shouldMirrorLocalVideo(false, 'environment', true)).toBe(false)
  expect(shouldMirrorLocalVideo(true, 'user', true)).toBe(false)
  expect(shouldMirrorLocalVideo(false, 'user', false)).toBe(false)
})
