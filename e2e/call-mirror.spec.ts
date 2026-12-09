import { test, expect, useTestRelay } from './fixtures'
import { chromium, type BrowserContext } from '@playwright/test'
import { startLocalFipsWebSocketSeed } from './fixtures/localFipsWebSocketSeed'
import { TestRelay } from './test-relay'
import { blockOtherWebSockets } from './fixtures/webSocketIsolation'

test('mirrors local camera by default, toggles from call settings and settings view, and auto-unmirrors rear camera', async ({ baseURL }, testInfo) => {
  test.setTimeout(120000)
  const seed = await startLocalFipsWebSocketSeed()
  const relay = new TestRelay()
  await relay.start()
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  })
  const contexts: BrowserContext[] = []
  async function user(facingMode: 'user' | 'environment') {
    const context = await browser.newContext({
      baseURL,
      permissions: ['microphone', 'camera'],
      serviceWorkers: 'block',
      viewport: { width: 1100, height: 780 },
    })
    contexts.push(context)
    await useTestRelay(context, relay.url)
    await context.addInitScript(({ seedUrl, mode }) => {
      localStorage.setItem('iris-chat-call-servers', JSON.stringify({ servers: [seedUrl], stunServers: [] }))
      const origGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async constraints => {
        const stream = await origGetUserMedia(constraints)
        for (const track of stream.getVideoTracks()) {
          const origGetSettings = track.getSettings.bind(track)
          track.getSettings = () => ({ ...origGetSettings(), facingMode: mode })
        }
        return stream
      }
    }, { seedUrl: seed.url, mode: facingMode })
    await context.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort())
    await blockOtherWebSockets(context, [seed.url, relay.url])
    const page = await context.newPage()
    await page.goto('/')
    await page.getByRole('button', { name: 'Go', exact: true }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Devices', exact: true }).click()
    const register = page.getByRole('button', { name: 'Register this device' })
    await expect(async () => {
      if (await register.isVisible()) await register.click()
      await expect(page.getByText('This device', { exact: true }).first()).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 30000 })
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page).toHaveURL(/#settings$/)
    await page.getByRole('button', { name: 'Back', exact: true }).click()
    return page
  }

  try {
    const front = await user('user')
    const rear = await user('environment')

    // Verify Calls settings page exposes Mirror video enabled by default.
    await front.getByRole('button', { name: 'Settings', exact: true }).click()
    await front.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Calls', exact: true }).click()
    const settingsSwitch = front.getByRole('switch', { name: 'Mirror video', exact: true })
    await expect(settingsSwitch).toHaveAttribute('aria-checked', 'true')
    await front.screenshot({ path: testInfo.outputPath('settings-calls.png') })
    await front.getByRole('button', { name: 'Back', exact: true }).click()
    await front.getByRole('button', { name: 'Back', exact: true }).click()

    await front.getByRole('button', { name: 'New Chat', exact: true }).click()
    const invite = (await front.locator('button[title*="#"]').first().getAttribute('title'))!.replace('https://chat.iris.to', baseURL!)
    await rear.getByRole('button', { name: 'New Chat', exact: true }).click()
    await rear.getByPlaceholder('Paste invite link').fill(invite)
    await rear.getByPlaceholder('Type a message...').fill('Mirror check')
    await rear.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(async () => {
      for (const tab of ['sidebar-tab-all', 'sidebar-tab-requests']) {
        await front.getByTestId(tab).click()
        const item = front.getByTestId('sidebar-chat-list').getByRole('button', { name: /Mirror check/ }).first()
        if (await item.isVisible()) { await item.click(); return }
      }
      throw new Error('Waiting for chat')
    }).toPass({ timeout: 30000 })
    if (await front.getByTestId('request-accept-chat').isVisible()) await front.getByTestId('request-accept-chat').click()

    await front.getByRole('button', { name: 'Video call', exact: true }).click()
    await expect(rear.getByRole('button', { name: 'Answer with video' })).toBeVisible()
    await rear.getByRole('button', { name: 'Answer with video' }).click()
    await expect(front.getByTestId('call-screen')).toHaveAttribute('data-status', 'active')
    await expect(rear.getByTestId('call-screen')).toHaveAttribute('data-status', 'active')

    // Front camera is mirrored by default and toggles live from Call settings.
    const frontLocal = front.getByLabel('Your camera')
    await expect(frontLocal).toBeVisible()
    await expect(frontLocal).toHaveCSS('transform', 'matrix(-1, 0, 0, 1, 0, 0)')

    await front.getByRole('button', { name: 'Call settings', exact: true }).click()
    const inCallSwitch = front.getByRole('switch', { name: 'Mirror video', exact: true })
    await expect(inCallSwitch).toHaveAttribute('aria-checked', 'true')
    await front.screenshot({ path: testInfo.outputPath('in-call-settings.png') })
    await inCallSwitch.click()
    await expect(inCallSwitch).toHaveAttribute('aria-checked', 'false')
    await expect(frontLocal).toHaveCSS('transform', 'none')

    // Rear camera is auto-unmirrored and hides the Mirror video toggle.
    const rearLocal = rear.getByLabel('Your camera')
    await expect(rearLocal).toBeVisible()
    await expect(rearLocal).toHaveCSS('transform', 'none')
    await rear.getByRole('button', { name: 'Call settings', exact: true }).click()
    await expect(rear.getByRole('switch', { name: 'Mirror video', exact: true })).toHaveCount(0)

    await front.getByRole('button', { name: 'End call', exact: true }).click()
    await expect(front.getByTestId('call-screen')).toBeHidden()
    await expect(rear.getByTestId('call-screen')).toBeHidden()

    // Unmirrored preference persists back to Settings -> Calls.
    await front.getByRole('button', { name: 'Settings', exact: true }).click()
    await front.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Calls', exact: true }).click()
    await expect(front.getByRole('switch', { name: 'Mirror video', exact: true })).toHaveAttribute('aria-checked', 'false')
  } finally {
    await Promise.all(contexts.map(c => c.close()))
    await browser.close()
    await relay.stop()
    await seed.close()
  }
})
