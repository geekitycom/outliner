import { describe, expect, it } from 'vitest'
import tauriConfig from '../src-tauri/tauri.conf.json'
import capability from '../src-tauri/capabilities/default.json'

// Two promises about what a script in the webview can do. Both are plain JSON
// that nothing else would complain about if it were loosened.

describe('content security policy', () => {
  const csp = tauriConfig.app.security.csp

  it('allows no inline or remote script', () => {
    // 'unsafe-eval' is for Reorg > Run selection. It does not let inline
    // handlers, inline <script> or javascript: URLs run.
    expect(csp['script-src']).toEqual(["'self'", "'unsafe-eval'"])
  })

  it('allows remote images over http and https', () => {
    // Outlines from older tools often have http images.
    expect(csp['img-src']).toEqual(["'self'", 'data:', 'https:', 'http:'])
  })

  it('denies whatever is not listed', () => {
    expect(csp['default-src']).toEqual(["'none'"])
    // These two do not fall back to default-src.
    expect(csp['base-uri']).toEqual(["'none'"])
    expect(csp['form-action']).toEqual(["'none'"])
  })
})

describe('webview permissions', () => {
  it('are exactly the commands the frontend calls', () => {
    // No file pickers: a path is granted by the Rust command that shows the
    // dialog. No core:default: it includes image, menu and tray commands that
    // take file paths.
    expect(capability.permissions).toEqual([
      'core:event:allow-listen',
      'core:event:allow-unlisten',
      'core:window:allow-set-title',
      'core:window:allow-destroy',
      'core:webview:allow-internal-toggle-devtools',
      'dialog:allow-message',
    ])
  })
})
