// Owns the current file path and dirty state, and three of the four file
// operations the menu (in src-tauri/src/lib.rs) drives: Open, Save, Save
// As. New is the odd one out — it always opens a brand-new tab and needs no
// state from this module, so Rust creates that tab directly with no round
// trip through here (see create_document_window in lib.rs).
//
// Module-level state (`outliner`, `currentPath` below) is safe per-tab: each
// Tauri window (and, now that this app has native tabs, each tab IS a
// window — see the README's "Multi-window" section) is a separate webview
// with its own JS realm, so there's exactly one copy of this module's state
// per tab automatically — no registry keyed by window label is needed.
import type { Outliner } from '@andrewshell/outliner'
import { EMPTY_OPML } from '@andrewshell/outliner'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { message } from '@tauri-apps/plugin-dialog'
import { confirmDiscard, confirmRun } from './modal'

// Assigned once by initDocument(); every other export assumes it has run
// first, same precondition as calling any other method on a torn-down
// Outliner instance.
let outliner: Outliner
let currentPath: string | null = null

function basename(path: string): string {
  return path.split(/[/\\]/).pop() ?? path
}

/**
 * What the user calls this document — its filename, or "Untitled" if it has
 * never been saved. Used for the window title and to name the document in
 * the unsaved-changes prompt, which matters when the quit flow walks several
 * open windows one at a time.
 */
function documentName(): string {
  return currentPath ? basename(currentPath) : 'Untitled'
}

/** Parses OPML/XML, surfacing malformed markup instead of loading garbage. */
function parseOpml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('not valid XML')
  }
  return doc
}

/**
 * Shared error surface for both file I/O failures and rejected Tauri
 * commands (e.g. a window permission that's missing from
 * capabilities/default.json — see the README's "Design notes" section).
 * `path` is used verbatim as the message's subject, not necessarily a
 * filesystem path.
 */
export async function reportError(action: string, path: string, err: unknown): Promise<void> {
  await message(`Could not ${action} "${basename(path)}": ${String(err)}`, {
    title: 'GeekityFlow',
    kind: 'error',
  })
}

// Last title and dirty value sent to Rust. syncTitle() runs after every DOM
// change in the outline, cursor moves included (see initDocument below), so it
// only makes an IPC call when one of these actually differs.
let lastSentTitle: string | null = null
let lastSentDirty: boolean | null = null

// The title row's text when it took focus or was last saved, or null while it
// doesn't have the focus. The library marks the document changed only when it
// writes a title edit into it, on Return, blur or a save. Until then this is
// the one way to see that there is something to lose.
let titleBeforeEdit: string | null = null

// Saves still being written. The file isn't safe on disk until they finish, so
// the document counts as unsaved until then.
let writesInFlight = 0

function titleText(): string {
  return outliner.container.querySelector('.concord-title-row .concord-text')?.textContent ?? ''
}

function syncTitle(): void {
  const dirty = isDirty()
  // Just the document's name, with no app-name suffix on unsaved documents:
  // this string is the *tab* label now, not only the window title, and
  // "Untitled — GeekityFlow" next to a plain "testing.opml" reads as
  // inconsistent while eating tab width that the filename needs.
  const base = documentName()
  const title = dirty ? `• ${base}` : base
  if (title !== lastSentTitle) {
    lastSentTitle = title
    // setTitle() needs its own core:window:allow-set-title grant (core:default
    // only covers read-only window commands) — if that permission ever
    // regresses, fail loudly to devtools instead of silently, as it did
    // before this was caught.
    getCurrentWindow()
      .setTitle(title)
      .catch((err: unknown) => {
        console.error('setTitle failed:', err)
      })
  }

  if (dirty !== lastSentDirty) {
    lastSentDirty = dirty
    // set_dirty is an app-defined command (like read_file/write_file), not
    // a plugin command, so it isn't ACL-gated — no capability entry needed.
    // Rust keeps its own copy of this window's dirty flag because the quit
    // flow (Cmd-Q, see main.ts's 'menu-quit' listener) has to know *before*
    // prompting anything whether there's anything to prompt about, and Rust
    // has no way to reach into this window's JS state on its own.
    invoke('set_dirty', { label: getCurrentWindow().label, dirty }).catch((err: unknown) => {
      console.error('set_dirty failed:', err)
    })
  }
}

export function isDirty(): boolean {
  if (writesInFlight > 0 || outliner.hasChanged()) return true
  return titleBeforeEdit !== null && titleText() !== titleBeforeEdit
}

/** Makes what is on screen now the state that later edits are compared with. */
function clearDirty(): void {
  outliner.clearChanged()
  if (titleBeforeEdit !== null) titleBeforeEdit = titleText()
}

/**
 * Wires the outliner up to dirty tracking and title sync, then loads a
 * blank document. Call once, right after mounting.
 */
export function initDocument(instance: Outliner): void {
  outliner = instance

  outliner.setCallbacks({
    opKeystroke: (event) => {
      // The keyboard route to Run selection, for a Cmd-/ the menu did not
      // take. `captured` stops the library from running the line itself.
      if (event.keystroke === 'run-selection') {
        event.captured = true
        event.domEvent.preventDefault()
        void runSelection()
      }
    },
  })

  // The library has a changed flag but no callback for it, and the callbacks
  // it does have miss menu commands, pastes, drags and title edits. Every edit
  // changes the DOM in here, though, whichever route it came by, so watch that.
  // The observer runs once the code making the change has finished, by which
  // time the library has set its flag.
  new MutationObserver(syncTitle).observe(outliner.container, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  })
  // Cmd-B with nothing selected marks the document changed with no change to
  // the DOM. The library's own listener was added first, so it has run by now.
  document.addEventListener('keydown', syncTitle)

  outliner.container.addEventListener('focusin', (event) => {
    if ((event.target as Element).closest('.concord-title-row')) titleBeforeEdit = titleText()
  })
  outliner.container.addEventListener('focusout', () => {
    // The title can still have the focus here: the library may have put it
    // back before this event arrived, or the user switched to another app.
    const inTitle = document.activeElement?.closest('.concord-title-row')
    titleBeforeEdit = inTitle ? titleText() : null
    // Leaving the title can mark the document changed with no change to the DOM.
    syncTitle()
  })

  // markChanged() is only called by structural operations in op.ts — plain
  // text edits never reach it, so hasChanged() alone misses them. An `input`
  // event is the one signal every text edit fires.
  //
  // Bound to `root`, not `container`: the title row (prefs.titleRow, enabled
  // in main.ts) is a sibling of root *inside* container, so a container-level
  // listener would also mark the document dirty for every keystroke typed
  // into it — including an edit the user then cancels with Esc, leaving a
  // document that claims unsaved changes it doesn't have. A committed title
  // edit still marks the document changed: the library's own commit path
  // calls markChanged() itself (titleRow.ts), for both the root-title and
  // hoisted-rename cases — Op.setTitle alone does not.
  outliner.root.addEventListener('input', () => {
    outliner.markChanged()
    syncTitle()
  })

  currentPath = null
  outliner.loadOpml(EMPTY_OPML)
  clearDirty()
  syncTitle()
}

/**
 * Runs the unsaved-changes prompt when the document is dirty and reports
 * whether it's safe to proceed — with the Save choice actually saved first,
 * and the whole thing aborted if that save is itself cancelled or fails. It
 * asks again if the document was edited while that save was being written.
 * Used by the window's own close guard (closeTab() in main.ts, for the
 * traffic light and the predefined Close Tab menu item) and, via this
 * window's 'menu-close-window-group' listener, by Rust's Close Window
 * flow when walking a tab group (see close_window_group in lib.rs) — New
 * and Open never need it: New always opens a fresh tab (nothing here to
 * discard) and Open either loads into an already-blank tab or opens a new
 * one, so neither ever discards this window's content.
 */
export async function confirmClose(): Promise<boolean> {
  if (!isDirty()) return true
  const choice = await confirmDiscard(documentName())
  if (choice === 'cancel') return false
  if (choice === 'save') return (await saveDocument()) && confirmClose()
  return true // discard
}

/**
 * Runs the same unsaved-changes prompt as confirmClose(), for a window
 * Rust's Quit flow (the state machine in src-tauri/src/flow.rs, run by
 * run_flow in lib.rs) has singled out as dirty in response to Cmd-Q. Not just confirmClose()
 * reused as-is, because the two callers need different things done with a
 * "discard" choice:
 *
 * - confirmClose()'s callers (closeTab() in main.ts for the traffic light/
 *   Close Tab; flow_response in lib.rs, via this window's own
 *   'menu-close-window-group' listener, for Close Window's tab-group walk)
 *   both destroy this window right after a truthy result, which drops its
 *   entry from Rust's dirty map on its own (see the Destroyed handler in
 *   lib.rs) — nothing further to clean up here.
 * - This window stays *open* through a quit — Rust works through every
 *   dirty window in turn, only exiting once they're all resolved, and
 *   "Don't Save" doesn't close anything. So the changed flag has to be
 *   cleared explicitly here: otherwise the window would still read as
 *   dirty when the quit flow's final app.exit(0) call re-triggers Rust's
 *   own ExitRequested check, which would then refuse to exit an app whose
 *   own quit flow just finished successfully. Making the state honest here
 *   (rather than giving Rust a "trust me" bypass flag) is what keeps that
 *   from happening.
 */
export async function confirmQuit(): Promise<boolean> {
  if (!isDirty()) return true
  const choice = await confirmDiscard(documentName())
  if (choice === 'cancel') return false
  if (choice === 'save') return (await saveDocument()) && confirmQuit()
  // discard: see doc comment above for why this clears the flag itself
  // instead of leaving it to whatever closed the window in confirmClose()'s
  // case (nothing closes this window during a quit).
  clearDirty()
  syncTitle()
  return true
}

// True while Run selection is asking, so that a second Cmd-/ (a menu
// accelerator still fires with a dialog open) can't stack a second prompt and
// run the line twice.
let confirmingRun = false

/**
 * Reorg > Run selection, for both the menu item and the library's own Cmd-/.
 *
 * The line runs as JavaScript with everything this window can do, and it may
 * have come from a file someone else wrote, so it is always shown first.
 */
export async function runSelection(): Promise<void> {
  if (confirmingRun) return
  confirmingRun = true
  try {
    let shown: string
    do {
      shown = outliner.getLineText() ?? ''
      if (!(await confirmRun(shown))) return
      // Other menu commands still work while the prompt is open and can move
      // the cursor, so what would run now may not be what was approved.
    } while (shown !== (outliner.getLineText() ?? ''))
    outliner.runSelection()
  } finally {
    confirmingRun = false
  }
}

/**
 * Asks Rust to show a native file dialog, and returns the chosen path or null.
 *
 * Rust runs the dialog, rather than this side calling the dialog plugin, so
 * that Rust learns which paths the user chose. read_file, write_file and
 * open_path_in_new_tab refuse any other path (see src-tauri/src/grants.rs).
 */
async function pickPath(
  command: 'pick_open_path' | 'pick_save_path',
  args?: { currentPath: string | null },
): Promise<string | null> {
  try {
    return await invoke<string | null>(command, args)
  } catch (err) {
    await reportError('choose', 'file', err)
    return null
  }
}

/** Whether a file can be loaded into this window with nothing to lose. */
function isBlank(): boolean {
  return currentPath === null && !isDirty()
}

async function openInNewTab(path: string): Promise<void> {
  try {
    await invoke('open_path_in_new_tab', { path })
  } catch (err) {
    await reportError('open', path, err)
  }
}

/**
 * Reads `path` from disk and loads it into this window, which was blank when
 * the read began. If the user has typed something since, that stays and the
 * file goes to a new tab, as it would have if they had typed before opening.
 */
async function loadFromDisk(path: string): Promise<void> {
  let contents: string
  try {
    contents = await invoke<string>('read_file', { path })
  } catch (err) {
    await reportError('open', path, err)
    return
  }

  const invalid = () => reportError('open', path, 'not a valid OPML file')
  let doc: Document
  try {
    doc = parseOpml(contents)
  } catch {
    return invalid()
  }

  if (!isBlank()) return openInNewTab(path)

  // Well-formed, but a web page or a feed, say. Taking its path would have the
  // next save overwrite it.
  if (!outliner.loadOpml(doc)) return invalid()
  clearDirty()
  currentPath = path
  syncTitle()
}

/**
 * Loads `path` at window startup — main.ts calls this when it finds a
 * `?path=` query param, which is how a window created by Open (see below)
 * learns what to load. The query string is not proof of anything: Rust granted
 * this window the path when it built it, and read_file refuses one it did not.
 * A future "open with" integration has to record its grant the same way. No
 * confirmClose() guard: the window just booted, and loadFromDisk() keeps
 * anything typed before the file arrives.
 */
export async function openPathAtBoot(path: string): Promise<void> {
  await loadFromDisk(path)
}

/**
 * File > Open. Shows the native picker, then either loads the chosen file
 * into this window or hands it to a new tab grouped with this one,
 * depending on whether this window already "belongs" to a document:
 *
 * - blank AND untouched (no path, not dirty) — nothing to lose, load here.
 * - anything else (has a path, or is dirty, or both) — this window's
 *   document is left completely alone and the new file opens in a new tab
 *   instead (see open_path_in_new_tab in src-tauri/src/lib.rs — it groups
 *   the new tab with whichever window invoked this command, i.e. this
 *   one). That means no confirmClose() prompt on this path either: we're
 *   not discarding this window's content, just not touching it.
 */
export async function openDocument(): Promise<void> {
  const selected = await pickPath('pick_open_path')
  if (selected === null) return // dialog cancelled

  await (isBlank() ? loadFromDisk(selected) : openInNewTab(selected))
}

/**
 * Writes the document to `path`, and reports whether that worked.
 *
 * The changed flag is cleared before the write rather than after it, so that
 * it is set again by an edit made meanwhile, which isn't in the file.
 */
async function writeDocument(path: string): Promise<boolean> {
  const contents = outliner.toOpml()
  const hadChanges = outliner.hasChanged()
  clearDirty()
  writesInFlight++
  syncTitle() // so that Rust agrees with isDirty() while the write runs
  try {
    await invoke('write_file', { path, contents })
  } catch (err) {
    writesInFlight--
    if (hadChanges) outliner.markChanged()
    syncTitle()
    await reportError('save', path, err)
    return false
  }
  writesInFlight--
  currentPath = path
  syncTitle()
  return true
}

export async function saveDocument(): Promise<boolean> {
  return currentPath ? writeDocument(currentPath) : saveDocumentAs()
}

export async function saveDocumentAs(): Promise<boolean> {
  const selected = await pickPath('pick_save_path', { currentPath })
  if (selected === null) return false // dialog cancelled

  // Give the saved file a sensible <head><title> when it doesn't have one of
  // its own — but never overwrite a title the user set.
  //
  // This used to assign the filename unconditionally. That was harmless when
  // the OPML title had no UI at all, and became data loss the moment the
  // title row made it visible and editable: type a title, save, and Save As
  // silently replaced it with the filename. Only a document still carrying
  // the untouched default gets the filename now.
  const current = outliner.getTitle().trim()
  if (current === '' || current === 'Untitled') {
    outliner.setTitle(basename(selected))
  }

  return writeDocument(selected)
}
