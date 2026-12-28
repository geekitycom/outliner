import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOutliner } from '@andrewshell/outliner'
import type { Outliner } from '@andrewshell/outliner'
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { createMenuActions } from '../src/actions'
import { initDocument, openDocument, saveDocument, saveDocumentAs } from '../src/document'

// document.ts and the library run for real here, against a stand-in for the
// Rust side: `files` is the disk, `pick` is what the user chooses in the next
// native dialog.
let files: Record<string, string>
let pick: string | null
let calls: { cmd: string; args: Record<string, unknown> }[]
let outliner: Outliner

const opml = (line: string) =>
  `<opml version="2.0"><head><title>T</title></head><body><outline text="${line}"/></body></opml>`

function called(cmd: string) {
  return calls.filter((call) => call.cmd === cmd).map((call) => call.args)
}

function native(cmd: string, args: Record<string, unknown>): unknown {
  calls.push({ cmd, args })
  switch (cmd) {
    case 'pick_open_path':
    case 'pick_save_path':
      return pick
    case 'read_file':
      return files[args.path as string]
    case 'write_file':
      files[args.path as string] = args.contents as string
      return null
    case 'open_path_in_new_tab':
    case 'set_dirty':
    case 'plugin:window|set_title':
      return null
    default:
      throw new Error(`${cmd} is not available to the webview`)
  }
}

beforeEach(() => {
  files = {}
  pick = null
  calls = []
  mockWindows('main')
  mockIPC((cmd, args) => native(cmd, args as Record<string, unknown>))
  const container = document.createElement('div')
  document.body.appendChild(container)
  outliner = createOutliner(container, { prefs: { titleRow: true } })
  initDocument(outliner)
})

afterEach(() => {
  // An outline keeps the caret until something else takes it, even once it is
  // off the page. Without this, Cmd-/ in the next test would go to this one's.
  const field = document.createElement('input')
  document.body.appendChild(field)
  field.focus()
  field.blur()
  clearMocks()
})

describe('choosing files through native dialogs', () => {
  it('opens the chosen file in a blank tab', async () => {
    files['/docs/a.opml'] = opml('hello')
    pick = '/docs/a.opml'

    await openDocument()

    expect(outliner.getLineText()).toBe('hello')
  })

  it('opens the chosen file in a new tab when this one has a document', async () => {
    files['/docs/a.opml'] = opml('hello')
    pick = '/docs/a.opml'
    await openDocument()

    pick = '/docs/b.opml'
    await openDocument()

    expect(called('open_path_in_new_tab')).toEqual([{ path: '/docs/b.opml' }])
    expect(outliner.getLineText()).toBe('hello')
  })

  it('writes Save As to the chosen file, and later saves to the same one', async () => {
    outliner.setLineText('first')
    pick = '/docs/new.opml'
    expect(await saveDocumentAs()).toBe(true)
    expect(files['/docs/new.opml']).toContain('text="first"')

    outliner.setLineText('second')
    expect(await saveDocument()).toBe(true)
    expect(files['/docs/new.opml']).toContain('text="second"')
    expect(called('pick_save_path')).toEqual([{ currentPath: null }])
  })

  it('writes nothing when the save dialog is cancelled', async () => {
    expect(await saveDocumentAs()).toBe(false)

    expect(files).toEqual({})
  })
})

describe('Run selection', () => {
  const dialog = () => document.querySelector('dialog')
  // Dialog promises settle over several microtasks.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const answer = async (value: string) => {
    dialog()!.close(value)
    await settle()
  }
  const ran = () => (globalThis as Record<string, unknown>).ran
  const pressKey = () => {
    const event = new KeyboardEvent('keydown', { metaKey: true, bubbles: true, cancelable: true })
    // The library reads `which`, which jsdom leaves at 0. 191 is the slash key.
    Object.defineProperty(event, 'which', { value: 191 })
    document.dispatchEvent(event)
  }

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>).ran
    outliner.setLineText('globalThis.ran = (globalThis.ran ?? 0) + 1')
  })

  const entryPoints: [string, () => void][] = [
    ['the menu item', () => createMenuActions(outliner)['reorg-run-selection']()],
    ['Cmd-/', pressKey],
  ]

  it.each(entryPoints)('%s shows the line and runs nothing until confirmed', async (_name, start) => {
    start()
    await settle()

    expect(ran()).toBeUndefined()
    expect(dialog()!.textContent).toContain('JavaScript')
    expect(dialog()!.textContent).toContain('globalThis.ran = (globalThis.ran ?? 0) + 1')

    await answer('run')
    expect(ran()).toBe(1)
    expect(outliner.toOpml()).toContain('<outline text="1"')
  })

  it.each(entryPoints)('%s runs nothing when dismissed', async (_name, start) => {
    start()
    await settle()
    await answer('') // Esc

    expect(dialog()).toBeNull()
    expect(ran()).toBeUndefined()
  })

  it('asks once when triggered again while already asking', async () => {
    const run = createMenuActions(outliner)['reorg-run-selection']
    run()
    run()
    await settle()

    expect(document.querySelectorAll('dialog')).toHaveLength(1)
    await answer('')
  })

  it('asks again when the line changed while the prompt was open', async () => {
    createMenuActions(outliner)['reorg-run-selection']()
    await settle()
    outliner.setLineText('globalThis.ran = "other"')
    await answer('run')

    expect(ran()).toBeUndefined()
    expect(dialog()!.textContent).toContain('globalThis.ran = "other"')
    await answer('')
  })

  it('tells Rust the document has unsaved changes once it has run', async () => {
    createMenuActions(outliner)['reorg-run-selection']()
    await settle()
    await answer('run')

    expect(called('set_dirty').pop()).toEqual({ label: 'main', dirty: true })
  })
})
