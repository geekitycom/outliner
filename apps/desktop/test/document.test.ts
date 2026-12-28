import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOutliner } from '@andrewshell/outliner'
import type { Outliner } from '@andrewshell/outliner'
import { clearMocks, mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { createMenuActions } from '../src/actions'
import {
  confirmClose,
  confirmQuit,
  initDocument,
  isDirty,
  openDocument,
  openPathAtBoot,
  saveDocument,
  saveDocumentAs,
} from '../src/document'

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

// Dialog promises settle over several microtasks.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const dialog = () => document.querySelector('dialog')
const answer = async (value: string) => {
  dialog()!.close(value)
  await settle()
}

/** Whether Rust would prompt for this window on Cmd-Q or Close Window. */
const rustDirty = () => called('set_dirty').pop()?.dirty ?? false

const titleField = () =>
  outliner.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
const typeTitle = (text: string) => {
  titleField().focus()
  titleField().textContent = text
  titleField().dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const press = (key: string) =>
  titleField().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))

/** Presses Cmd and the key with this code, which jsdom would leave at 0. */
const pressCmd = (which: number) => {
  const event = new KeyboardEvent('keydown', { metaKey: true, bubbles: true, cancelable: true })
  Object.defineProperty(event, 'which', { value: which })
  document.dispatchEvent(event)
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
    case 'plugin:dialog|message':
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

afterEach(async () => {
  // An outline keeps the caret until something else takes it, even once it is
  // off the page. Without this, Cmd-/ in the next test would go to this one's.
  const field = document.createElement('input')
  document.body.appendChild(field)
  field.focus()
  field.blur()
  await settle() // that changed the outline, which is reported a moment later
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

describe('a file that is well-formed XML but not an outline', () => {
  const WEB_PAGE = '<html><head><title>Page</title></head><body><p>hello</p></body></html>'
  const FEED = '<rss version="2.0"><channel><title>Feed</title></channel></rss>'

  const opens: [string, string, () => Promise<void>][] = [
    ['a web page, from Open', WEB_PAGE, openDocument],
    ['a web page, in a new tab', WEB_PAGE, () => openPathAtBoot('/docs/page.xml')],
    ['a feed, from Open', FEED, openDocument],
    ['a feed, in a new tab', FEED, () => openPathAtBoot('/docs/page.xml')],
  ]

  it.each(opens)('is refused and never overwritten: %s', async (_name, contents, open) => {
    files['/docs/page.xml'] = contents
    pick = '/docs/page.xml'
    calls = []

    await open()
    await settle()

    expect(called('plugin:dialog|message').map((args) => args.message)).toEqual([
      'Could not open "page.xml": not a valid OPML file',
    ])
    expect(called('plugin:window|set_title')).toEqual([]) // still "Untitled"
    expect(rustDirty()).toBe(false)

    // The window has no path, so Save asks for one.
    pick = null
    expect(await saveDocument()).toBe(false)
    expect(called('pick_save_path')).toEqual([{ currentPath: null }])
    expect(files).toEqual({ '/docs/page.xml': contents })
  })
})

describe('Run selection', () => {
  const ran = () => (globalThis as Record<string, unknown>).ran
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>).ran
    outliner.setLineText('globalThis.ran = (globalThis.ran ?? 0) + 1')
  })

  const entryPoints: [string, () => void][] = [
    ['the menu item', () => createMenuActions(outliner)['reorg-run-selection']()],
    ['Cmd-/', () => pressCmd(191)],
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

    expect(called('set_dirty').pop()).toMatchObject({ label: 'main', dirty: true })
  })
})

describe('telling Rust about unsaved changes', () => {
  // The cursor starts on "m", where every Reorg command has something to do.
  const NESTED = `<opml version="2.0"><head><title>T</title><expansionState>1,3</expansionState></head><body>
    <outline text="p"><outline text="z"/><outline text="m"><outline text="k"/></outline><outline text="a"/></outline>
    <outline text="q"><outline text="hidden"/></outline>
  </body></opml>`

  beforeEach(async () => {
    files['/docs/a.opml'] = NESTED
    pick = '/docs/a.opml'
    await openDocument()
    outliner.find('m')
    outliner.clearChanged()
    await settle()
    expect(outliner.getLineText()).toBe('m')
    expect(rustDirty()).toBe(false)
  })

  it.each([
    'reorg-move-up',
    'reorg-move-down',
    'reorg-move-left',
    'reorg-move-right',
    'reorg-toggle-comment',
    'reorg-delete-line',
    'reorg-promote',
    'reorg-demote',
    'reorg-sort',
    'collapse',
    'expand-everything',
  ])('after the %s menu command', async (id) => {
    createMenuActions(outliner)[id]()
    await settle()

    expect(rustDirty()).toBe(true)
  })

  // Reads the table itself, so a command added later is checked too.
  it('agrees with the outliner after any menu command', async () => {
    for (const [id, run] of Object.entries(createMenuActions(outliner))) {
      pick = '/docs/a.opml'
      await saveDocument()
      run()
      await settle()
      if (dialog()) await answer('')
      expect([id, rustDirty()]).toEqual([id, outliner.hasChanged()])
    }
  })

  it('after Find opens a collapsed headline', async () => {
    createMenuActions(outliner).find()
    dialog()!.querySelector<HTMLInputElement>('input[type=text]')!.value = 'hidden'
    await answer('ok')

    expect(outliner.getLineText()).toBe('hidden')
    expect(rustDirty()).toBe(true)
  })

  it('after a paste, which the library applies later', async () => {
    outliner.pasteBin.dispatchEvent(new Event('paste', { bubbles: true }))
    outliner.pasteBin.innerHTML = '<p>one</p><p>two</p>'
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(outliner.toOpml()).toContain('text="two"')
    expect(rustDirty()).toBe(true)
  })

  it('after a cut from the Edit menu', async () => {
    outliner.pasteBin.dispatchEvent(new Event('cut', { bubbles: true }))
    await settle()

    expect(outliner.toOpml()).not.toContain('text="m"')
    expect(rustDirty()).toBe(true)
  })

  it('after bold from code that sends no input event', async () => {
    // jsdom's execCommand does nothing, so do what a browser's would.
    const execCommand = vi.spyOn(document, 'execCommand').mockImplementation((command) => {
      const text = outliner.root.querySelector('.concord-cursor > .concord-wrapper .concord-text')!
      if (command === 'bold') text.innerHTML = '<b>m</b>'
      return true
    })
    outliner.bold()
    execCommand.mockRestore()
    await settle()

    expect(rustDirty()).toBe(true)
  })

  it('after Cmd-B with nothing selected, which changes no text', async () => {
    outliner.setTextMode(true)
    await settle()
    pressCmd(66)
    await settle()

    expect(rustDirty()).toBe(outliner.hasChanged())
  })

  it('after a drag released outside the outline', async () => {
    const wrapper = outliner.root.querySelector('.concord-cursor > .concord-wrapper')!
    wrapper.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    wrapper.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true }))
    document.body.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    await settle()

    expect(outliner.hasChanged()).toBe(true)
    expect(rustDirty()).toBe(true)
  })

  it('while a title edit is still being typed, and after Return', async () => {
    typeTitle('New title')
    await settle()
    expect(rustDirty()).toBe(true)

    press('Enter')
    await settle()
    expect(outliner.getTitle()).toBe('New title')
    expect(rustDirty()).toBe(true)
  })

  it('no longer once a title edit is cancelled', async () => {
    typeTitle('New title')
    await settle()
    press('Escape')
    await settle()

    expect(outliner.getTitle()).toBe('T')
    expect(rustDirty()).toBe(false)
  })

  it('when a title edit is left while the library puts the focus back on it', async () => {
    // Happens after typing in a headline, Esc in the title, and clicking the
    // title again: the library restores a selection it saved there. In a
    // browser that also moves the focus, which jsdom has to be told to do.
    outliner.setTextMode(true)
    outliner.clearChanged()
    typeTitle('New title')
    outliner.root.addEventListener('focusin', () => titleField().focus(), { once: true })
    titleField().blur()
    await settle()

    expect(rustDirty()).toBe(true)
    await saveDocument()
    expect(files['/docs/a.opml']).toContain('<title>New title</title>')
  })

  it('while typing in a title that got the focus straight back', async () => {
    await settle()
    outliner.root.querySelector<HTMLElement>('.concord-text')!.focus()
    titleField().focus()
    // The library's own blur listener has the caret go to the outline, and the
    // browser can hand it on to the title before this blur's focusout arrives.
    titleField().addEventListener('blur', () => titleField().focus(), { once: true })
    titleField().blur()
    expect(document.activeElement).toBe(titleField())
    titleField().textContent = 'Typed after'
    titleField().dispatchEvent(new InputEvent('input', { bubbles: true }))
    await settle()

    expect(isDirty()).toBe(true)
    expect(rustDirty()).toBe(true)
  })

  it('asks before closing on a title edit that is still being typed', async () => {
    typeTitle('New title')
    const closing = confirmClose()
    expect(dialog()).not.toBeNull()
    await answer('cancel')

    expect(await closing).toBe(false)
  })

  it('no longer after Save, until undo changes the outline again', async () => {
    createMenuActions(outliner)['reorg-delete-line']()
    await settle()
    outliner.undo()
    await settle()
    expect(rustDirty()).toBe(true)

    await saveDocument()
    expect(rustDirty()).toBe(false)
    outliner.undo() // undoes the undo, so the line is gone again
    await settle()
    expect(rustDirty()).toBe(true)
  })

})

describe('a title edit that goes on after a save', () => {
  const savedTitle = () => /<title>(.*)<\/title>/.exec(files['/docs/a.opml'])![1]
  /** The dot, Rust's flag, and whether closing would ask. They must agree. */
  const unsaved = () => {
    const dot = String(called('plugin:window|set_title').pop()?.value).startsWith('•')
    expect({ dot, asks: isDirty() }).toEqual({ dot: rustDirty(), asks: rustDirty() })
    return rustDirty()
  }

  beforeEach(async () => {
    files['/docs/a.opml'] = opml('one')
    pick = '/docs/a.opml'
    await openDocument()
    typeTitle('A')
    await saveDocument()
    expect(savedTitle()).toBe('A')
    expect(unsaved()).toBe(false)
    typeTitle('AB')
    await settle()
    expect(unsaved()).toBe(true)
  })

  it('is written by the next save', async () => {
    await saveDocument()
    await settle()

    expect(savedTitle()).toBe('AB')
    expect(unsaved()).toBe(false)
  })

  it.each<[string, () => void]>([
    ['Return', () => press('Enter')],
    ['clicking away', () => titleField().blur()],
  ])('is asked about after %s', async (_name, leave) => {
    leave()
    await settle()
    expect(unsaved()).toBe(true)

    const quitting = confirmQuit()
    await answer('save')
    expect(await quitting).toBe(true)
    expect(savedTitle()).toBe('AB')
    expect(unsaved()).toBe(false)
  })

  it('is written when Quit asks and the answer is Save', async () => {
    const quitting = confirmQuit()
    await answer('save')

    expect(await quitting).toBe(true)
    expect(savedTitle()).toBe('AB')
    expect(unsaved()).toBe(false)
  })

  it('goes back to the title from before the save on Esc, which is unsaved', async () => {
    press('Escape')
    await settle()

    expect(titleField().textContent).toBe('T')
    expect(unsaved()).toBe(true)
  })

})

describe("Don't Save during a quit that may still be cancelled", () => {
  /** Rust stops a quit when a window that has answered reports an edit. */
  const reports = () => called('set_dirty').filter((args) => args.edited).length
  const dontSave = async () => {
    const quitting = confirmQuit()
    await answer('discard')
    expect(await quitting).toBe(true)
    await settle()
  }

  beforeEach(async () => {
    files['/docs/a.opml'] = opml('one')
    pick = '/docs/a.opml'
    await openDocument()
    outliner.insert('two')
    await settle()
  })

  it('leaves the document unsaved, in the title bar and for Rust', async () => {
    await dontSave()

    expect(isDirty()).toBe(true)
    expect(rustDirty()).toBe(true)
    expect(called('plugin:window|set_title').pop()?.value).toBe('• a.opml')
    expect(files['/docs/a.opml']).not.toContain('two')
  })

  it.each([
    ['a close', confirmClose],
    ['another quit', confirmQuit],
  ])('has %s ask again', async (_name, confirm) => {
    await dontSave()

    const asking = confirm()
    expect(dialog()).not.toBeNull()
    await answer('cancel')
    expect(await asking).toBe(false)
  })

  it('has a save clear it', async () => {
    await dontSave()
    expect(await saveDocument()).toBe(true)

    expect(files['/docs/a.opml']).toContain('two')
    expect(rustDirty()).toBe(false)
  })

  it('outlasts a save that fails', async () => {
    await dontSave()
    mockIPC((cmd, args) => {
      if (cmd === 'write_file') throw new Error('disk full')
      return native(cmd, args as Record<string, unknown>)
    })
    expect(await saveDocument()).toBe(false)

    expect(rustDirty()).toBe(true)
  })

  it('reports an edit made afterwards, which the answer was not about', async () => {
    await dontSave()
    const before = reports()
    outliner.insert('three')
    await settle()

    expect(reports()).toBe(before + 1)
    expect(rustDirty()).toBe(true)
  })

  it.each<[string, () => Promise<unknown>]>([
    ['without changes', () => saveDocument()],
    ["after Don't Save", dontSave],
  ])('does not take a save for another edit, in a document %s', async (_name, prepare) => {
    await prepare()
    const before = reports()
    const saving = saveDocument()
    await settle()
    expect(await saving).toBe(true)

    expect(reports()).toBe(before)
    expect(rustDirty()).toBe(false)
  })

  describe('and a save that is still being written', () => {
    let finishWrite: (error?: string) => void
    beforeEach(async () => {
      await saveDocument()
      mockIPC((cmd, args) => {
        if (cmd !== 'write_file') return native(cmd, args as Record<string, unknown>)
        return new Promise<void>((resolve, reject) => {
          finishWrite = (error) => (error ? reject(new Error(error)) : resolve())
        })
      })
    })

    it('counts as unsaved for Rust, but not as an edit', async () => {
      const before = reports()
      const saving = saveDocument()
      expect([rustDirty(), isDirty(), reports()]).toEqual([true, true, before])
      finishWrite()
      await saving
      expect([rustDirty(), isDirty(), reports()]).toEqual([false, false, before])
    })

    it('reports an edit made meanwhile', async () => {
      const before = reports()
      const saving = saveDocument()
      outliner.insert('three')
      await settle()
      expect(reports()).toBe(before + 1)
      finishWrite()
      await saving
      expect(rustDirty()).toBe(true)
    })

    it('reports the changes that a failed write leaves unsaved', async () => {
      outliner.insert('three')
      const saving = saveDocument()
      const before = reports()
      finishWrite('disk full')
      await saving
      expect(reports()).toBe(before + 1)
      expect(rustDirty()).toBe(true)
    })
  })

  it('does not take leaving a half-typed title for another edit', async () => {
    typeTitle('New title')
    await settle()
    await dontSave()
    const before = reports()
    titleField().blur() // Rust moves the focus to the next window
    await settle()

    expect(reports()).toBe(before)
    expect(rustDirty()).toBe(true)
  })
})

describe('typing while Open is still reading the file', () => {
  let finishRead: (error?: string) => void

  beforeEach(() => {
    files['/docs/a.opml'] = opml('from disk')
    pick = '/docs/a.opml'
    mockIPC((cmd, args) => {
      if (cmd !== 'read_file') return native(cmd, args as Record<string, unknown>)
      return new Promise((resolve, reject) => {
        finishRead = (error) => (error ? reject(error) : resolve(native(cmd, args as Record<string, unknown>)))
      })
    })
  })

  const opens: [string, () => Promise<void>][] = [
    ['Open', openDocument],
    ['a new tab', () => openPathAtBoot('/docs/a.opml')],
  ]

  it.each(opens)('keeps the text and moves the file to another tab, from %s', async (_name, open) => {
    const opening = open()
    await settle()
    outliner.setLineText('typed')
    outliner.markChanged()
    finishRead()
    await opening
    await settle()

    expect(outliner.getLineText()).toBe('typed')
    expect(called('open_path_in_new_tab')).toEqual([{ path: '/docs/a.opml' }])
    expect(rustDirty()).toBe(true)
  })

  it('leaves a file that is not an outline to the new tab, which refuses it', async () => {
    files['/docs/a.opml'] = '<html><body><p>hello</p></body></html>'
    const opening = openDocument()
    await settle()
    outliner.setLineText('typed')
    outliner.markChanged()
    finishRead()
    await opening
    await settle()

    expect(outliner.getLineText()).toBe('typed')
    expect(called('open_path_in_new_tab')).toEqual([{ path: '/docs/a.opml' }])
    expect(rustDirty()).toBe(true)
    pick = null
    expect(await saveDocument()).toBe(false) // still has no path to write to
    expect(called('write_file')).toEqual([])
  })

  it('keeps a title that is still being typed', async () => {
    const opening = openDocument()
    await settle()
    typeTitle('My title')
    finishRead()
    await opening

    expect(titleField().textContent).toBe('My title')
    expect(called('open_path_in_new_tab')).toHaveLength(1)
  })

  it('keeps a document that was saved meanwhile', async () => {
    const opening = openDocument()
    await settle()
    outliner.setLineText('typed')
    pick = '/docs/mine.opml'
    await saveDocumentAs()
    finishRead()
    await opening

    expect(outliner.getLineText()).toBe('typed')
    expect(called('open_path_in_new_tab')).toEqual([{ path: '/docs/a.opml' }])
  })

  it.each<[string, () => void]>([
    ['cannot be read', () => finishRead('no such file')],
    ['is not OPML', () => { files['/docs/a.opml'] = '<opml'; finishRead() }],
  ])('keeps the text when the file %s, and says so', async (_name, finish) => {
    const opening = openDocument()
    await settle()
    outliner.setLineText('typed')
    outliner.markChanged()
    finish()
    await opening
    await settle()

    expect(outliner.getLineText()).toBe('typed')
    expect(called('plugin:dialog|message')).toHaveLength(1)
    expect(called('open_path_in_new_tab')).toEqual([])
    expect(rustDirty()).toBe(true)
  })
})

describe('an edit made while a save is being written', () => {
  let finishWrite: (error?: string) => void

  beforeEach(async () => {
    files['/docs/a.opml'] = opml('one')
    pick = '/docs/a.opml'
    await openDocument()
    mockIPC((cmd, args) => {
      if (cmd !== 'write_file') return native(cmd, args as Record<string, unknown>)
      return new Promise((resolve, reject) => {
        finishWrite = (error) => (error ? reject(error) : resolve(native(cmd, args as Record<string, unknown>)))
      })
    })
    outliner.insert('two')
    await settle()
  })

  it('stays unsaved', async () => {
    const saving = saveDocument()
    outliner.insert('three')
    finishWrite()
    await saving
    await settle()

    expect(files['/docs/a.opml']).not.toContain('three')
    expect(rustDirty()).toBe(true)
  })

  it('is asked about again when the save came from closing', async () => {
    const closing = confirmClose()
    await answer('save')
    outliner.insert('three')
    finishWrite()
    await settle()

    expect(dialog()).not.toBeNull()
    await answer('cancel')
    expect(await closing).toBe(false)
  })

  it('leaves the document unsaved when the write fails', async () => {
    const saving = saveDocument()
    finishWrite('disk full')
    await saving

    expect(rustDirty()).toBe(true)
  })

  it('counts as unsaved while a document without changes is written again', async () => {
    outliner.clearChanged()
    outliner.root.classList.toggle('any-change') // has the state reported
    await settle()
    expect(rustDirty()).toBe(false)

    const saving = saveDocument()
    expect(rustDirty()).toBe(true)

    finishWrite()
    await saving
    expect(rustDirty()).toBe(false)
  })

  it('counts as unsaved until the write is done', async () => {
    const saving = saveDocument()
    outliner.root.classList.toggle('any-change') // has the state reported mid-write
    await settle()
    expect(rustDirty()).toBe(true)

    finishWrite()
    await saving
    expect(rustDirty()).toBe(false)
  })
})
