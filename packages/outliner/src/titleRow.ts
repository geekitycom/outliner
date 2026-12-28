// The opt-in title row (`OutlinerPrefs.titleRow`): a single row rendered
// above the outline that shows -- and edits -- whichever text describes
// "what you're currently looking at": the OPML title at the document root,
// or the text of the headline you're hoisted into. That headline isn't
// visible anywhere else while hoisted (only its children are, via
// `applyHoist` in op.ts), so this row is the only way to read or fix it.
//
// It lives as a sibling of `root`, never inside it: `root`'s children are
// exactly what `outlineToXml()`, `wipe()`, and the hoist stash/apply
// machinery walk and move (see op.ts). If the row were one of those
// children it could be serialized as a stray headline, or get stashed away
// and lost across a hoist. Its own markup is wrapped in a private
// `<ol class="concord">` (not `root`, and never registered with runtime.ts),
// shaped like a single node row -- `concord-node > concord-wrapper >
// node-icon + concord-text` -- so the existing row-metrics CSS
// (`.concord .concord-node .concord-wrapper ...` in styles.css, plus the
// per-instance typography rules `Outliner` generates) applies for free.
//
// It is also deliberately outside the outline's cursor model: only a click
// or Tab starts an edit, never the arrow keys that move the outline's own
// cursor (keyboard.ts and op.ts's traversal are untouched by this file).
// While the field is being edited it *claims the caret* (caret.ts), which is
// what suspends the outline's global keydown dispatch (bound on `document`,
// see globals.ts) so a stray Cmd-B or arrow key edits this field natively
// instead of reaching the outline.
//
// That claim is also the row's entire notion of "am I editing?". There used to
// be a private `editing` boolean beside it, and every bug fixed in this file
// was the same bug: the flag and the caret disagreeing. The flag outlived a
// session whose focus went away without a blur, which froze the row on stale
// text and made `beginEdit()` return early forever ("can't edit the title after
// saving"); clearing it in the wrong place unsuspended the outline while the
// field still had the caret. Held once, as the claim itself, those two can no
// longer drift apart: the row is editing exactly while it is holding a claim.
//
// One case still has to be reconciled against the DOM rather than the claim --
// the caret being taken with no event to hear about it. That is `refresh()`,
// and the reason is written out there.
import type { Outliner } from './outliner'
import { iconHtml } from './icons'
import { applyRange, caretToEnd, rangeIn, selectionIn, textOf } from './dom'
import { claim, drop, holds, suspended } from './caret'

interface BuiltRow {
  element: HTMLDivElement
  text: HTMLElement
}

export class TitleRow {
  /** The element inserted into / removed from the container as the
   *  `titleRow` pref is toggled. Never a child of `root`. */
  readonly element: HTMLDivElement
  private readonly text: HTMLElement
  /** The live claim on the caret, or null when no edit is open. Holding the
   *  disposable *is* holding the caret: there is no second flag saying so. */
  private release: (() => void) | null = null
  /** What the field said when the edit began: where Esc goes back to. */
  private originalText = ''
  /** What the document holds for this edit: the original text until a
   *  serializer or the end of the edit writes something newer. */
  private committedText = ''
  /** The headline this edit began on, or null when it began on the document
   *  title. Resolved at beginEdit, not at commit — see beginEdit. */
  private editTarget: HTMLLIElement | null = null
  /** An edit that readonly has interrupted: see `pause()`. */
  private paused: { resume(): void; forget(): void } | null = null

  constructor(
    private o: Outliner,
    existing?: HTMLDivElement,
  ) {
    const built = existing
      ? { element: existing, text: existing.querySelector('.concord-text') as HTMLElement }
      : TitleRow.build()
    this.element = built.element
    this.text = built.text
    this.bind()
    // Subscribe rather than being called by name: setTitle()/setHeaders()
    // (and a fresh load) only ever call Outliner.fireHeadChange() -- they
    // have no idea this row exists. A second editable head field would
    // subscribe here the same way, needing no new plumbing in op.ts.
    this.o.onHeadChange(() => this.refresh())
  }

  private static build(): BuiltRow {
    const element = document.createElement('div')
    element.className = 'concord-title-row'
    // A private `<ol class="concord">`, distinct from `root`, purely so the
    // `.concord .concord-node .concord-wrapper ...` selectors in styles.css
    // (and any per-instance typography CSS `Outliner.applyTypography`
    // generates) match this row too, without duplicating those rules.
    const list = document.createElement('ol')
    list.className = 'concord'
    const node = document.createElement('li')
    node.className = 'concord-node concord-title-node'
    const wrapper = document.createElement('div')
    wrapper.className = 'concord-wrapper type-icon'
    wrapper.insertAdjacentHTML('afterbegin', iconHtml('text'))
    const text = document.createElement('div')
    text.className = 'concord-text'
    text.setAttribute('contenteditable', 'true')
    wrapper.appendChild(text)
    node.appendChild(wrapper)
    list.appendChild(node)
    element.appendChild(list)
    return { element, text }
  }

  private bind(): void {
    this.text.addEventListener('focus', () => this.beginEdit())
    this.text.addEventListener('blur', () => this.commit())
    this.text.addEventListener('keydown', (e) => this.onKeydown(e))
  }

  /** Whether an edit session is open, which is exactly "this row is holding
   *  the caret". Not a cached answer: the claim is the thing itself. */
  private editing(): boolean {
    return this.release !== null
  }

  /**
   * Write an open edit into the document, without ending it.
   *
   * Called before serializing so a title the user has typed but not yet
   * blurred out of still makes it into the saved document — pressing Cmd-S
   * straight from the field would otherwise write the *previous* title.
   *
   * The edit stays open because the user is still in it. Ending it here handed
   * back the claim while the field kept the focus, and since no new `focus`
   * event follows, everything typed afterwards belonged to no edit and was
   * never saved.
   */
  flush(): void {
    if (this.editing()) this.write()
  }

  private beginEdit(): void {
    // A `focus` event while a claim is still open means the previous session
    // never ended (a native Save or Open panel takes focus with no blur ever
    // reaching the field). Close it out instead of returning early, which used
    // to leave the row inert for the rest of the session — the "can't edit the
    // title after saving" bug.
    if (this.editing()) this.commit()
    if (this.o.prefs().readonly) return
    this.originalText = this.committedText = this.text.textContent ?? ''
    // Capture *what is being edited* now, not when the edit commits. The row
    // shows the document title at the root and the hoisted headline while
    // hoisted, and a hoist can land between the two: typing a title and then
    // hoisting used to write that text into the newly hoisted headline
    // instead — renaming the wrong thing and losing the title edit. The
    // target is whatever the field was showing when the user started typing.
    this.editTarget = this.o.op.hoistedNode()
    // Last, and only once the edit is really starting (a readonly row returns
    // above without claiming). Claiming as a *field* is what makes the outline
    // decline to take the caret back — `place()` refuses for every caller at
    // once — and what stops the outline acting on keystrokes meant for this
    // field. The claim carries this row's identity, so a modal opening and
    // closing over the top of it cannot release it: that mutual cancellation
    // between two suspenders is the bug docs/adr/0002 exists for.
    const release = claim({ kind: 'field', el: this.text })
    document.addEventListener('mousedown', this.onPressOutline, true)
    this.release = () => {
      document.removeEventListener('mousedown', this.onPressOutline, true)
      release()
    }
  }

  /**
   * A press in an outline ends the edit before the outline or the browser acts on
   * it. Left to the blur, the edit ends halfway through: the outline has already
   * ignored the press, and gives the caret back to the old cursor headline while
   * the browser is moving it to the new one. The next key then replaces the old.
   */
  private readonly onPressOutline = (e: MouseEvent): void => {
    if ((e.target as Element).closest('.concord-root')) this.endEdit()
  }

  private onKeydown(e: KeyboardEvent): void {
    // Belt-and-suspenders: the claim above already makes the document-level
    // dispatcher (keyboard.ts) a no-op, but stop propagation too so nothing
    // upstream ever sees these keys while this field owns them.
    e.stopPropagation()
    if (e.key === 'Enter') {
      e.preventDefault()
      drop(this.text) // -> blur -> commit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      this.cancel()
    }
  }

  /** End the edit, keeping what was typed. */
  private commit(): void {
    const release = this.release
    if (!release) return
    // Cleared before anything else runs. Releasing the caret hands it back to
    // the outline, which fires head-change and refresh work that re-enters this
    // class; every one of those paths has to see a row that is no longer
    // editing, or `refresh()` goes on refusing to update the text.
    this.release = null
    // Written before the caret goes back: that can put the focus straight back
    // on this field, and the edit it begins would take this text as its own.
    try {
      this.write()
    } finally {
      // Even if the host's opHeadChange throws: nothing else can release this.
      this.editTarget = null
      release()
    }
    // The view may have moved on while the edit held the row still.
    this.refresh()
  }

  private write(): void {
    const value = this.text.textContent ?? ''
    if (value === this.committedText) return // no-op edit: don't dirty the document
    const first = this.committedText === this.originalText
    this.committedText = value
    // Before setTitle() tells the host, whose opHeadChange may throw.
    this.o.op.markChanged()
    const node = this.editTarget
    if (node) {
      // One undo for the whole edit, however often it is saved along the way.
      if (first) this.o.op.saveState()
      // No isConnected guard here, deliberately: a hoisted headline is
      // *supposed* to be detached. applyHoist() stashes the displaced part of
      // the tree in a detached list and restores it on de-hoist, so the
      // node this edit targets is off-document for the whole hoist. Skipping
      // detached nodes silently dropped every rename made while hoisted.
      const t = textOf(node)
      if (t) t.innerHTML = this.o.editor.escape(value)
    } else {
      this.o.setTitle(value)
    }
  }

  /**
   * End the edit and put back the text from before it began — not from the last
   * save. A save can come from an autosave the user never saw, so stopping there
   * would leave them with half a title. If one did write the edit into the
   * document, this takes it out again, which is a change like any other.
   */
  private cancel(): void {
    this.text.textContent = this.originalText
    try {
      this.flush()
    } finally {
      this.abortEdit() // even if the host's opHeadChange throws, as in commit()
    }
  }

  /** End the edit without touching the document, e.g. when it is about to be
   *  replaced. */
  abortEdit(): void {
    this.paused?.forget()
    const release = this.release
    if (!release) return
    this.release = null
    this.editTarget = null
    release()
    drop(this.text) // the blur reaches commit(), already a no-op: the claim is gone
    this.refresh()
  }

  /** End the edit, keeping what was typed. */
  endEdit(): void {
    drop(this.text) // -> blur -> commit()
    this.commit() // for an edit whose focus went away without a blur
  }

  /**
   * Follow the headline being edited to the element that has replaced it. If an
   * undo changed its text, the edit starts over from there. If the undo took the
   * headline away, there is nothing left to edit.
   */
  retarget(replacement: (node: HTMLLIElement) => HTMLLIElement | undefined): void {
    this.paused?.forget()
    const before = this.editTarget
    if (before) {
      const after = replacement(before)
      if (!after) return this.abortEdit()
      this.editTarget = after
      const text = this.o.editor.lineText(after)
      if (text !== this.o.editor.lineText(before)) {
        this.originalText = this.committedText = this.text.textContent = text
        if (holds(this.text)) caretToEnd(this.text)
      }
    }
    this.refresh()
  }

  /**
   * Mirror `root`'s readonly state onto the row: no typing, and the same
   * cursor styling the outline gets.
   *
   * `contenteditable` is the load-bearing half. `beginEdit()` refusing to open
   * a session (and `commit()` therefore never running) blocks the *write*, but
   * it does nothing about the field itself: the browser still accepted every
   * keystroke, showed the typed characters, and then discarded them the moment
   * anything refreshed the row. A readonly document that lets you type a new
   * title and then loses it looks broken, not protected — so the field stops
   * taking input at all, which is what `prefs: { readonly: true }` promises.
   *
   * Called from `Outliner.applyTitleRowPref()`, which runs on *every*
   * `prefs()` update including the one the constructor makes from
   * `options.prefs` — so a row born readonly is never briefly typeable, even
   * though `build()` had to create the field editable (readonly is not known
   * at that point, and the common case is a writable row).
   *
   * An edit already open when readonly arrives is committed: it was typed while
   * the document could still be changed, and the text of a headline typed at the
   * same moment is in the document too. It has to end one way or the other. Its
   * claim would leave the outline suspended behind a field nobody can type in.
   * When readonly goes off again, the edit goes on: see `pause()`.
   */
  setReadonly(readonly: boolean): void {
    if (readonly && this.editing() && holds(this.text)) this.pause()
    else if (readonly) this.endEdit()
    this.text.setAttribute('contenteditable', readonly ? 'false' : 'true')
    this.element.querySelector('ol')?.classList.toggle('readonly', readonly)
    if (!readonly) this.paused?.resume()
  }

  /**
   * End the edit, but be ready to go on with it. The caret goes to the outline
   * meanwhile, and the next key typed there would replace the cursor headline. Once
   * the caret or the cursor has gone anywhere else, there is no going back.
   */
  private pause(): void {
    const { editTarget, originalText } = this
    const selection = selectionIn(this.text)
    const typed = this.text.textContent
    this.endEdit()

    const { op, editor } = this.o
    const { cursorMoves } = op
    const textMode = op.inTextMode()
    const parked = document.activeElement
    // The caret can also go back to another field, where the user may type on.
    if (parked !== document.body && !this.o.container.contains(parked)) return
    const onFocusIn = (e: Event) => {
      if (e.target !== parked) forget() // the same place again is the window coming back
    }
    const forget = () => {
      this.paused = null
      document.removeEventListener('focusin', onFocusIn)
    }
    document.addEventListener('focusin', onFocusIn)
    const resume = () => {
      forget()
      if (suspended() || op.cursorMoves !== cursorMoves || op.inTextMode() !== textMode) return
      const text = editTarget ? editor.lineText(editTarget) : op.getTitle()
      this.text.textContent = text
      // Focusing the field begins an edit, with a claim of its own.
      claim({ kind: 'field', el: this.text })()
      if (!this.editing()) return
      this.editTarget = editTarget
      if (text !== typed) return caretToEnd(this.text)
      this.originalText = originalText
      if (selection) applyRange(rangeIn(this.text, selection))
    }
    this.paused = { resume, forget }
  }

  /**
   * Push the current "what you're looking at" text into the field. A no-op
   * while the user has it mid-edit, so an external change doesn't clobber
   * what they're typing.
   *
   * "Mid-edit" is reconciled against where the caret physically is, not just
   * against the claim. A claim freezes caret.ts's ambient bookkeeping — that is
   * the whole point of one — so the row cannot be *told* that a native Save or
   * Open panel has taken the caret away without a blur ever reaching the field.
   * (There is no event to be told by: that is what makes the case hard.) An
   * unreconciled session made this method a permanent no-op, so the row froze
   * on stale text — open a file, the body updates, the title still reads
   * "Untitled" — and every later click re-entered `beginEdit()` on a session
   * belonging to a document that no longer exists.
   *
   * Settling it as a *commit* rather than a cancel is deliberate: the text in
   * the field is the user's, typed on purpose, and this is the last chance to
   * keep it. `Outliner.loadOpml()` calls `abortEdit()` first for the one case
   * where keeping it would be wrong — the edit belongs to the document being
   * replaced.
   *
   * A hoist or de-hoist mid-edit does not end the edit, although the row should
   * now show something else. Giving the caret back to the outline would make the
   * user's next key replace the cursor headline. What they type goes on reaching
   * `editTarget`, and `commit()` refreshes the row.
   */
  refresh(): void {
    if (this.editing()) {
      if (holds(this.text)) return
      this.commit()
    }
    const text = this.currentText()
    if (this.text.textContent !== text) this.text.textContent = text
  }

  private currentText(): string {
    const node = this.o.op.hoistedNode()
    if (node) return this.o.editor.lineText(node)
    return this.o.op.getTitle()
  }
}
