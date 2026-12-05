import 'virtual:uno.css'
import './app.css'
import App from './App.svelte'
import { mount } from 'svelte'
import { installChunkRecovery } from '@iris/svelte-ui/chunkRecovery'
import { initServiceWorker } from './swInit'
import { initTheme } from './lib/theme'

installChunkRecovery({
  canReload: () => !document.querySelector('[data-testid="call-screen"]:not([data-status="ended"])'),
})
initTheme()

// Prevent pinch-to-zoom on iOS
document.addEventListener('gesturestart', (e) => e.preventDefault())
document.addEventListener('gesturechange', (e) => e.preventDefault())
document.addEventListener('gestureend', (e) => e.preventDefault())

// Initialize service worker with auto-update
initServiceWorker()

const app = mount(App, {
  target: document.getElementById('app')!,
})

export default app
