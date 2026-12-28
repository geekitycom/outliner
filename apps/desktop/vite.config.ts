import { defineConfig, type Plugin } from 'vite'
import tauriConfig from './src-tauri/tauri.conf.json' with { type: 'json' }

// Tauri attaches app.security.csp to files it serves itself, but in `tauri
// dev` the pages come from this server. Putting the same policy in the page
// means a violation shows up while developing rather than only in a bundle.
//
// A meta tag rather than `server.headers`, because Vite leaves its headers off
// a 304. The webview's cached page would keep whatever policy it was first
// served with, whereas a tag is part of the body and so changes the ETag.
//
// The additions to connect-src and worker-src are for Vite's own client: its
// HMR socket, and the blob worker it uses to wait for a restarted server.
const { csp } = tauriConfig.app.security
const devCsp: Record<string, string[]> = {
  ...csp,
  'connect-src': [...csp['connect-src'], "'self'", 'ws://localhost:1420'],
  'worker-src': ['blob:'],
}

const devCspTag: Plugin = {
  name: 'dev-csp',
  apply: 'serve',
  transformIndexHtml: () => [
    {
      tag: 'meta',
      attrs: {
        'http-equiv': 'Content-Security-Policy',
        content: Object.entries(devCsp)
          .map(([directive, sources]) => `${directive} ${sources.join(' ')}`)
          .join('; '),
      },
      injectTo: 'head-prepend',
    },
  ],
}

// Standard Tauri v2 frontend config: the dev server must sit at a fixed,
// known port (1420) so src-tauri/tauri.conf.json's devUrl can point at it,
// and Tauri's own CLI output shouldn't be wiped by Vite clearing the screen.
export default defineConfig({
  clearScreen: false,
  plugins: [devCspTag],
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_'],
})
