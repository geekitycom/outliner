// The operations layer. Ported from Concord's ConcordOp. Every method acts on
// the live bar cursor (`.concord-cursor`).
import type { Outliner, Snapshot } from './outliner'
import type { Direction, FindOptions, OpmlHeaders } from './types'
import { UP, DOWN, LEFT, RIGHT, FLATUP, FLATDOWN, COMPUTED_HEAD_FIELDS } from './constants'
import { NodeAttributes } from './attributes'
import { NodeRef } from './noderef'
import { escapeXml } from './util'
import { attributesOf, extrasIn, headField, parseXml, withExtras } from './xml'
import { startTag } from './namespaces'
import { encodeQuotes, isAllowedUrl } from './markup'
import { claim, drop, holds, place } from './caret'
import {
  allNodes,
  childNodes,
  childOl,
  getConcordRange,
  nodeParents,
  nextNode,
  prevNode,
  rangeIn,
  selectionIn,
  splitHtml,
  textOf,
  applyRange,
} from './dom'

const scrollEnabled = true
const pixelsAboveOutlineArea = 0

function firstNodeParent(el: Element): HTMLLIElement | null {
  return nodeParents(el)[0] ?? null
}

/**
 * One level of hoist. `node` is the headline that was hoisted to — it stays
 * exactly where it was in the real tree (only its children are moved), so
 * finding it again after de-hoisting requires no bookkeeping beyond this
 * reference. `stash` holds the direct children `root` had *before* this
 * hoist, off the page but otherwise untouched (never round-tripped through
 * OPML), so collapsed state, cursor markers, and any DOM the caller is
 * holding onto all survive intact.
 */
interface HoistFrame {
  node: HTMLLIElement
  stash: HTMLOListElement
}

/** The remembered parameters of the last `find()`, so `findAgain()` can repeat it. */
interface SearchState {
  text: string
  matchCase: boolean
  wrap: boolean
}

export class Op {
  attributes: NodeAttributes
  private hoistStack: HoistFrame[] = []
  private lastSearch: SearchState | null = null
  /** Which headline an element shows. Undo and redraw put new elements in place of
   *  the ones on the page, and this is how the two are matched up. */
  private readonly headlines = new WeakMap<Element, object>()

  constructor(private o: Outliner) {
    this.attributes = new NodeAttributes(o, () => this.getCursor())
  }

  private get root(): HTMLElement {
    return this.o.root
  }

  // --- tree walking ---------------------------------------------------------

  _walk_up(context: HTMLLIElement): HTMLLIElement | null {
    const prev = prevNode(context)
    if (!prev) return firstNodeParent(context)
    return this._last_child(prev)
  }

  _walk_down(context: HTMLLIElement): HTMLLIElement | null {
    const next = nextNode(context)
    if (next) return next
    const parent = firstNodeParent(context)
    return parent ? this._walk_down(parent) : null
  }

  _last_child(context: HTMLLIElement): HTMLLIElement {
    if (context.classList.contains('collapsed')) return context
    const kids = childNodes(context)
    if (kids.length === 0) return context
    return this._last_child(kids[kids.length - 1])
  }

  // --- cursor & modes -------------------------------------------------------

  getCursor(): HTMLLIElement | null {
    return this.root.querySelector('.concord-cursor') as HTMLLIElement | null
  }

  getCursorRef(): NodeRef {
    return this.setCursorContext(this.getCursor()!)
  }

  setCursorContext(node: HTMLLIElement): NodeRef {
    return new NodeRef(this.o, node)
  }

  inTextMode(): boolean {
    return this.root.classList.contains('textMode')
  }

  /** Put the caret in the cursor headline's text -- the outline's text-mode
   *  half of "take the caret back" (`Outliner.pasteBinFocus()` is the other).
   *  No title-row guard here any more: `place()` refuses whenever a different
   *  owner holds the caret, which is that guard generalized, and the version
   *  that cannot be forgotten on one of the two branches. */
  focusCursor(): void {
    const text = textOf(this.getCursor() ?? this.root)
    if (text) place(text)
  }

  blurCursor(): void {
    const c = this.getCursor()
    const text = c ? textOf(c) : null
    if (text) drop(text)
  }

  setCursor(node: HTMLLIElement, multiple?: boolean, multipleRange?: boolean): void {
    this.root
      .querySelectorAll('.concord-cursor')
      .forEach((el) => el.classList.remove('concord-cursor'))
    node.classList.add('concord-cursor')
    if (this.inTextMode()) {
      this.o.editor.edit(node)
    } else {
      this.o.editor.select(node, multiple, multipleRange)
      this.o.pasteBinFocus()
    }
    this.o.fireCallback('opCursorMoved', this.setCursorContext(node))
    this.o.editor.hideContextMenu()
  }

  setTextMode(textMode: boolean): void {
    if (this.o.prefs().readonly) return
    if (this.inTextMode() === textMode) return
    if (textMode) {
      this.root.classList.add('textMode')
      this.o.editor.editorMode()
      const c = this.getCursor()
      if (c) this.o.editor.edit(c)
    } else {
      this.root.classList.remove('textMode')
      this.root
        .querySelectorAll('.editing')
        .forEach((el) => el.classList.remove('editing'))
      this.blurCursor()
      const c = this.getCursor()
      if (c) this.o.editor.select(c)
    }
  }

  // --- change tracking ------------------------------------------------------

  changed(): boolean {
    return this.o.state.changed === true
  }

  clearChanged(): boolean {
    this.o.state.changed = false
    return true
  }

  markChanged(): boolean {
    this.o.state.changed = true
    this.o.state.revision++
    if (!this.inTextMode()) {
      this.root
        .querySelectorAll('.concord-node.dirty')
        .forEach((el) => el.classList.remove('dirty'))
    }
    return true
  }

  /** Make the document as it is now what `undo()` goes back to. */
  saveState(): boolean {
    this.o.state.change = this.snapshot()
    this.o.state.beforeTyping = null
    return true
  }

  /**
   * Copy the whole document, hoisted or not, and the state of the view.
   *
   * The copy is put together through `documentSubs` without moving a live node:
   * this runs on every edit, and a headline that leaves the page for a moment
   * loses the caret that is typing in it.
   */
  snapshot(): Snapshot {
    const copies = (nodes: HTMLLIElement[]) => nodes.map((n) => n.cloneNode(true))
    const tree = document.createDocumentFragment()
    tree.append(...copies(this.documentSubs(null)))
    let view: ParentNode = tree
    for (const { node, stash } of this.hoistStack) {
      const subs = childOl(allNodes(view)[allNodes(stash).indexOf(node)], true)!
      subs.replaceChildren(...copies(this.documentSubs(node)))
      view = subs
    }
    const all = this.documentNodes()
    this.sameHeadlines(all, allNodes(tree))
    const hoists = this.hoistStack.map(({ node }) => all.indexOf(node))
    // These say what is going on right now, which is over by the time of an undo.
    for (const passing of ['dirty', 'editing', 'paste', 'draggable', 'drop-sibling', 'drop-child']) {
      tree.querySelectorAll('.' + passing).forEach((el) => el.classList.remove(passing))
    }
    const cursor = this.getCursor()
    const text = cursor && textOf(cursor)
    const textMode = this.inTextMode()
    return { tree, hoists, textMode, selection: textMode && text ? selectionIn(text) : null }
  }

  /** Record that `copies` show the same headlines as `nodes`, one by one. */
  private sameHeadlines(nodes: HTMLLIElement[], copies: HTMLLIElement[]): void {
    nodes.forEach((node, i) => {
      if (!this.headlines.has(node)) this.headlines.set(node, {})
      this.headlines.set(copies[i], this.headlines.get(node)!)
    })
  }

  /** Everything in a snapshot that a save would write. */
  private saved({ tree }: Snapshot): string {
    const top = Array.from(tree.children) as HTMLLIElement[]
    const { opml, body } = this.o.state.envelope
    const { scope } = startTag('body', body, startTag('opml', opml).scope)
    const headlines = top.map((n) => this.o.editor.opmlLine(n, scope)).join('')
    return headlines + this.expansionState(top)
  }

  /**
   * Put the document back as it was before the last edit. There is one step, and
   * it is its own redo.
   *
   * The view goes back too: undoing an edit made before a hoist leaves the hoist,
   * and undoing one made inside it returns there. What is undone is then always
   * in sight, and nothing of the hoist can be left behind in the document.
   */
  undo(): boolean {
    this.o.flushTitleRow() // so that what was typed is part of what is undone
    const { change } = this.o.state
    if (!change) return false
    const now = this.snapshot()
    const changed = this.saved(change) !== this.saved(now)
    this.o.state.change = now

    const nodes = allNodes(change.tree)
    this.root.replaceChildren(change.tree)
    this.hoistStack = []
    for (const i of change.hoists) this.hoistStack.push(this.applyHoist(nodes[i]))
    this.setTextMode(change.textMode)
    const cursor = this.getCursor()
    const text = cursor && textOf(cursor)
    if (!this.inTextMode()) {
      this.o.pasteBinFocus()
    } else if (text) {
      this.o.editor.edit(cursor)
      if (change.selection && holds(text)) applyRange(rangeIn(text, change.selection))
    }
    if (changed) this.markChanged()
    this.o.retargetTitleRow((node) =>
      nodes.find((restored) => this.headlines.get(restored) === this.headlines.get(node)),
    )
    return true
  }

  // --- expand / collapse ----------------------------------------------------

  collapse(triggerCallbacks = true): void {
    const node = this.getCursor()
    if (!node) return
    // Deliberately not mirrored on `expand()` below, which had to move its
    // callback behind its guard. There is no equivalent guard to move it
    // behind here, and there cannot be one: collapsing an *already collapsed*
    // headline is not a no-op. The loop below also collapses every descendant
    // that still has expanded subs -- subs the user cannot see, precisely
    // because this headline is closed over them -- and expansion state is
    // persisted in the OPML (`<head><expansionState>`), so that second collapse
    // is a real change to the saved document. `opCollapse` therefore fires
    // whenever collapse is asked for, because collapse always has work to do.
    if (triggerCallbacks) this.o.fireCallback('opCollapse', this.setCursorContext(node))
    node.classList.add('collapsed')
    node.querySelectorAll('ol').forEach((ol) => {
      if (ol.children.length > 0) ol.parentElement?.classList.add('collapsed')
    })
    this.markChanged()
  }

  expand(triggerCallbacks = true): void {
    const node = this.getCursor()
    if (!node) return
    // The guard comes before the callback, not after it. `opExpand` is
    // documented as the hook for work that happens *because* a headline
    // opened -- the README's example is lazy-loading an include node -- and
    // firing it on an expand that changes nothing made that work run again on
    // every redundant expand: a headline already showing its subs, or a leaf
    // with no subs to show. The leaf case is not hypothetical: events.ts
    // routes a bullet click to `expand()` whenever `subsExpanded()` is false,
    // which is true of every childless headline, so a click on any leaf used
    // to announce an expansion that could not possibly have happened.
    //
    // This method also skips `markChanged()` on the same early return, so a
    // no-op expand was never a document change. The callback now means what its
    // name says: a headline expanded.
    if (!node.classList.contains('collapsed')) return
    if (triggerCallbacks) this.o.fireCallback('opExpand', this.setCursorContext(node))
    node.classList.remove('collapsed')

    if (scrollEnabled) {
      const rect = node.getBoundingClientRect()
      const cursorPosition = rect.top + window.scrollY
      const cursorHeight = node.offsetHeight
      const windowPosition = window.scrollY
      const windowHeight = window.innerHeight
      const text = textOf(node)
      const lineHeight =
        (text ? parseInt(getComputedStyle(text).lineHeight) || 0 : 0) + 6
      if (cursorHeight > windowHeight) {
        const ctscroll = cursorPosition - pixelsAboveOutlineArea - lineHeight
        if (ctscroll > 0) window.scrollTo({ top: ctscroll })
      } else if (
        cursorPosition < windowPosition ||
        cursorPosition + cursorHeight > windowPosition + windowHeight
      ) {
        if (cursorPosition < windowPosition) {
          window.scrollTo({ top: cursorPosition })
        } else if (cursorHeight + lineHeight < windowHeight) {
          window.scrollTo({ top: cursorPosition - (windowHeight - cursorHeight) + lineHeight })
        } else {
          window.scrollTo({ top: cursorPosition })
        }
      }
    }
    this.markChanged()
  }

  // --- bulk expand / collapse -------------------------------------------------
  //
  // The four operations below alter the same `collapsed` class that
  // `expand()`/`collapse()` do, only across many headlines at once, so they owe
  // the document the same `markChanged()`: expansion state is persisted (it is
  // written as `<head><expansionState>` by `outlineToXml()` and consumed again
  // on load), which makes "collapse everything" a real edit to the file. Three
  // of them said nothing at all, so a deliberate reshaping of a large outline
  // could be lost on quit without the user ever being offered a save.
  //
  // They mark *conditionally*, on the same standard `expand()` is held to: the
  // flag means the operation really did something. A no-op expand-all on an
  // already fully-expanded outline leaves the saved bytes identical, and
  // marking anyway produces an unsaved-changes prompt for a keystroke that
  // changed nothing -- which is how a user learns to dismiss that prompt
  // without reading it. `setCollapsed` below is what makes the condition
  // cheap enough to be worth having.

  /**
   * Add or remove `collapsed` on `el`, returning whether that was a real
   * change rather than a request for the state it was already in.
   *
   * The return value is the entire reason this exists. `classList.add`/
   * `remove` are silent about whether they moved anything, and
   * `classList.toggle(cls, force)` returns the *resulting* state, not whether
   * it changed -- so a caller reaching for the obvious one-liner gets a value
   * that is `true` on every expand, no-op or not. Written out by hand at four
   * call sites, the `contains()` check would eventually be inverted at one of
   * them, and the failure is silent in both directions: a document that stops
   * offering to save, or one that always does.
   *
   * "A real change" is deliberately the same test `expand()` applies -- did the
   * class move -- and not "would the serialized `expansionState` differ". Those
   * come apart only for a childless headline carrying the class (`collapse()`
   * adds it without checking for subs, and `outlineToXml()` never records a
   * headline with no subs), and matching `expand()` keeps one rule to remember
   * rather than two that agree almost everywhere.
   */
  private setCollapsed(el: Element, collapsed: boolean): boolean {
    if (el.classList.contains('collapsed') === collapsed) return false
    el.classList.toggle('collapsed', collapsed)
    return true
  }

  expandAllLevels(): void {
    const node = this.getCursor()
    if (!node) return
    let changed = this.setCollapsed(node, false)
    // `if (...) changed = true` rather than `changed = f(el) || changed`: the
    // shorter form short-circuits once something has changed and stops
    // expanding the rest of the subtree.
    node.querySelectorAll('.concord-node').forEach((el) => {
      if (this.setCollapsed(el, false)) changed = true
    })
    if (changed) this.markChanged()
  }

  fullCollapse(): void {
    let changed = false
    this.root.querySelectorAll('.concord-node').forEach((el) => {
      if (childNodes(el).length > 0 && this.setCollapsed(el, true)) changed = true
    })
    const cursor = this.getCursor()
    if (cursor) {
      const parents = nodeParents(cursor)
      const top = parents[parents.length - 1]
      if (top) this.o.editor.select(top)
    }
    if (changed) this.markChanged()
  }

  fullExpand(): void {
    let changed = false
    this.root.querySelectorAll('.concord-node').forEach((el) => {
      if (this.setCollapsed(el, false)) changed = true
    })
    if (changed) this.markChanged()
  }

  /**
   * Collapse everything, then re-expand so headlines are visible down
   * through `level`. Levels are 1-based and counted from whatever is
   * currently the top of the view (the real root, or the hoisted node if
   * hoisted): `expandToLevel(1)` shows only the top-level headlines
   * (equivalent to `collapseEverything`), `expandToLevel(2)` additionally
   * reveals their immediate children, and so on. A level deeper than the
   * outline's actual depth is equivalent to `expandEverything`.
   */
  expandToLevel(level: number): void {
    const nodes = Array.from(
      this.root.querySelectorAll('.concord-node'),
    ) as HTMLLIElement[]
    let changed = false
    for (const el of nodes) {
      if (childNodes(el).length === 0) continue
      const depth = nodeParents(el).length + 1
      if (this.setCollapsed(el, depth >= level)) changed = true
    }
    const cursor = this.getCursor()
    if (cursor) {
      const parents = nodeParents(cursor)
      const top = parents[parents.length - 1]
      if (top) this.o.editor.select(top)
    }
    // This one already marked -- it was the only bulk operation that did -- but
    // unconditionally, so asking for the level the outline is already at
    // dirtied the document. That is the same defect as the missing calls above,
    // just pointing the other way, and leaving it would mean the four
    // operations still disagreed about what the changed flag means.
    if (changed) this.markChanged()
  }

  subsExpanded(): boolean {
    const node = this.getCursor()
    if (!node) return false
    return !node.classList.contains('collapsed') && childNodes(node).length > 0
  }

  countSubs(): number {
    const node = this.getCursor()
    return node ? childNodes(node).length : 0
  }

  level(): number {
    const c = this.getCursor()
    return c ? nodeParents(c).length + 1 : 1
  }

  // --- hoist ------------------------------------------------------------------
  //
  // Hoisting focuses the view on a subtree: `root`'s children are swapped for
  // the hoisted node's children, so the node's subs become the top level.
  // Hoists nest (a stack). Critically, this is done by moving the live DOM
  // nodes aside, not by round-tripping through OPML — that would lose
  // expansion state and cursor position. Any code that serializes while hoisted
  // must still see the *complete* document, so it walks `documentSubs` below
  // instead of the DOM.

  /** Move root's current children into a detached list and pull `node`'s children up into root. Pure DOM — no cursor/callback side effects. */
  private applyHoist(node: HTMLLIElement): HoistFrame {
    const stash = document.createElement('ol')
    while (this.root.firstChild) stash.appendChild(this.root.firstChild)
    const ol = childOl(node, true)!
    while (ol.firstChild) this.root.appendChild(ol.firstChild)
    return { node, stash }
  }

  /** Inverse of `applyHoist`: current root children go back under `frame.node`, and the stashed siblings return to root. Pure DOM — no cursor/callback side effects. */
  private undoHoist(frame: HoistFrame): void {
    // In front of anything an app has inserted under the headline meanwhile.
    childOl(frame.node, true)!.prepend(...this.root.childNodes)
    this.root.append(...frame.stash.childNodes)
  }

  /**
   * A headline's subs, or the outline's top level for null, in the complete
   * document: wherever the hoists in force have put them.
   *
   * Serializers read through this rather than putting the tree back together
   * first, because moving a headline in the DOM takes the caret out of it. An
   * autosave would then drop the user's next keystrokes.
   */
  documentSubs(node: HTMLLIElement | null): HTMLLIElement[] {
    const level = node ? this.hoistStack.findIndex((frame) => frame.node === node) + 1 : 0
    if (node && level === 0) return childNodes(node)
    const subs = childNodes(this.hoistStack[level]?.stash ?? this.root)
    // An app can still insert under a hoisted headline through a NodeRef.
    return node ? [...subs, ...childNodes(node)] : subs
  }

  /** Every headline of the complete document, from top to bottom. */
  private documentNodes(): HTMLLIElement[] {
    const nodes: HTMLLIElement[] = []
    const add = (node: HTMLLIElement) => {
      nodes.push(node)
      this.documentSubs(node).forEach(add)
    }
    this.documentSubs(null).forEach(add)
    return nodes
  }

  /** Hoist to the cursor. False if there is no cursor, or it has no subs. */
  hoist(): boolean {
    const node = this.getCursor()
    if (!node) return false
    if (childNodes(node).length === 0) return false
    this.hoistStack.push(this.applyHoist(node))
    const first = childNodes(this.root)[0]
    if (first) this.setCursor(first)
    this.o.refreshTitleRow()
    return true
  }

  /** Pop one level of hoist. False if not currently hoisted. */
  deHoist(): boolean {
    const frame = this.hoistStack.pop()
    if (!frame) return false
    this.undoHoist(frame)
    if (frame.node.isConnected) this.setCursor(frame.node)
    this.o.refreshTitleRow()
    return true
  }

  /** Pop every level of hoist, back to the real root. False if not hoisted. */
  deHoistAll(): boolean {
    if (this.hoistStack.length === 0) return false
    while (this.hoistStack.length > 0) this.deHoist()
    return true
  }

  isHoisted(): boolean {
    return this.hoistStack.length > 0
  }

  hoistDepth(): number {
    return this.hoistStack.length
  }

  /**
   * The headline currently hoisted into (the innermost frame), or null at
   * the real root. Used by the title row (titleRow.ts): while hoisted, this
   * headline's own text isn't reachable through `root` -- `applyHoist` only
   * pulls its *children* up, the headline itself sits in the outer frame's
   * stash -- so this is the one way back to it.
   */
  hoistedNode(): HTMLLIElement | null {
    const frame = this.hoistStack[this.hoistStack.length - 1]
    return frame ? frame.node : null
  }

  // --- find / find-again ------------------------------------------------------
  //
  // Search order is *document* order, not raw DOM sibling order: from a node,
  // first its own children (regardless of collapsed state — see below), then
  // `_walk_down` to the next sibling-or-ancestor's-sibling. That is the same
  // shape of walk `outlineToXml()` uses to build `expansionState`, except that
  // walk deliberately does *not* descend into a collapsed node's children
  // (it's recording what's visible), while find deliberately *does* — a
  // collapsed subtree can still contain the headline the user is looking for,
  // and refusing to search it would be surprising. When a match is found
  // inside one, its collapsed ancestors are expanded so the cursor is
  // actually visible afterwards (see `_reveal`).
  //
  // Because this walk only ever reaches nodes still attached under `root`,
  // hoisting participates for free: displaced subtrees are detached DOM (see
  // `applyHoist`), so they're simply unreachable from here. Find and
  // find-again therefore search only the current hoisted view, never the
  // stashed-away parts of the document -- consistent with the user having
  // deliberately narrowed focus by hoisting -- and can never land the cursor
  // on a detached node.
  //
  // Dirty-marking: a search that finds nothing must never mark the document
  // changed -- it read-only inspects headline text. A search that *does* find
  // a match, though, may need to expand one or more collapsed ancestors to
  // make the match visible, and expansion state is itself persisted (OPML
  // `<head><expansionState>`), exactly like `expand()`. So `find`/`findAgain`
  // mark the document changed if and only if revealing the match actually
  // expanded something -- never on a failed search, and never when the match
  // was already visible.

  /** Document-order successor of `node`, descending into children (collapsed or not) before moving on. */
  private _searchNext(node: HTMLLIElement): HTMLLIElement | null {
    const kids = childNodes(node)
    if (kids.length > 0) return kids[0]
    return this._walk_down(node)
  }

  /** Expand any collapsed ancestors of `node` and move the cursor there. */
  private _reveal(node: HTMLLIElement): void {
    let expanded = false
    for (const ancestor of nodeParents(node)) {
      if (ancestor.classList.contains('collapsed')) {
        ancestor.classList.remove('collapsed')
        expanded = true
      }
    }
    this.setCursor(node)
    this.focusCursor()
    if (expanded) this.markChanged()
  }

  private _matches(node: HTMLLIElement, needle: string, matchCase: boolean): boolean {
    const text = textOf(node)?.textContent ?? ''
    return (matchCase ? text : text.toLowerCase()).includes(needle)
  }

  private _search(text: string, matchCase: boolean, wrap: boolean): boolean {
    const needle = matchCase ? text : text.toLowerCase()
    const start = this.getCursor()

    let node = start ? this._searchNext(start) : (this.root.querySelector('.concord-node') as HTMLLIElement | null)
    while (node) {
      if (this._matches(node, needle, matchCase)) {
        this._reveal(node)
        return true
      }
      node = this._searchNext(node)
    }

    if (wrap) {
      let wrapped = this.root.querySelector('.concord-node') as HTMLLIElement | null
      while (wrapped && wrapped !== start) {
        if (this._matches(wrapped, needle, matchCase)) {
          this._reveal(wrapped)
          return true
        }
        wrapped = this._searchNext(wrapped)
      }
      // The only match may be the node the search started from -- wrapping
      // all the way back around should still find it.
      if (start && this._matches(start, needle, matchCase)) {
        this._reveal(start)
        return true
      }
    }
    return false
  }

  /**
   * Search headline text starting *after* the current cursor, in document
   * order (see above), and move the cursor to the first match. Matching is
   * case-insensitive unless `matchCase` is set. Wraps around to the top after
   * the last match unless `wrap: false`. Remembers the search (text and
   * options) so `findAgain()` can repeat it. Returns whether a match was found.
   */
  find(text: string, options?: FindOptions): boolean {
    const matchCase = options?.matchCase ?? false
    const wrap = options?.wrap ?? true
    if (!text) return false
    this.lastSearch = { text, matchCase, wrap }
    return this._search(text, matchCase, wrap)
  }

  /** Repeat the last `find()` from the current cursor. False if there's no previous search, or no further match. */
  findAgain(): boolean {
    if (!this.lastSearch) return false
    const { text, matchCase, wrap } = this.lastSearch
    return this._search(text, matchCase, wrap)
  }

  // --- text formatting ------------------------------------------------------

  private execFormat(command: string): void {
    this.saveState()
    if (this.inTextMode()) {
      document.execCommand(command)
    } else {
      // Formatting outside text mode has to borrow the caret: execCommand acts
      // on the document selection, so the headline must be focused and fully
      // selected for the duration, then handed back. Claiming says that out
      // loud instead of leaving this as the one place that moves the caret on
      // its own authority -- and it buys two things. During the dance the
      // outline is the owner, so focusCursor() is allowed even if the caret was
      // in a field a moment ago (formatting a selection while some app's field
      // has focus would otherwise have selected and boldened *that* field's
      // contents). And the release puts the caret back the way the previous
      // owner wants it, which for the idle outline is the pasteBin -- the
      // trailing pasteBinFocus() this used to spell out, but correct too when
      // the caret came from somewhere else entirely.
      const release = claim({ kind: 'outline', root: this.root })
      try {
        this.focusCursor()
        document.execCommand('selectAll')
        document.execCommand(command)
        document.execCommand('unselect')
        this.blurCursor()
      } finally {
        release()
      }
    }
    this.markChanged()
  }

  bold(): void {
    this.execFormat('bold')
  }

  italic(): void {
    this.execFormat('italic')
  }

  strikethrough(): void {
    this.execFormat('strikeThrough')
  }

  /** Link the selection to `url`, unless a click on it would be refused. */
  link(url: string): void {
    if (!this.inTextMode() || !isAllowedUrl('link', url)) return
    if (!this.o.eventsEnabled()) {
      this.o.onResume(() => this.link(url))
      return
    }
    if (!getConcordRange()) this.o.editor.restoreSelection()
    if (getConcordRange()) {
      this.saveState()
      document.execCommand('createLink', false, encodeQuotes(url))
      this.markChanged()
    }
  }

  // --- text content ---------------------------------------------------------

  getLineText(): string | null {
    const node = this.getCursor()
    if (!node) return null
    return this.o.editor.lineText(node)
  }

  setLineText(text: string): boolean {
    this.saveState()
    const node = this.getCursor()
    if (!node) return false
    const t = textOf(node)
    if (t) t.innerHTML = this.o.editor.escape(text)
    this.markChanged()
    return true
  }

  /** Move what follows the caret into a new headline below. One undo reverts it. */
  splitLine(): void {
    const cursor = this.getCursor()
    const text = cursor ? textOf(cursor) : null
    const range = getConcordRange()
    if (!text || !range || !text.contains(range.endContainer)) return
    const unsplit = this.snapshot()
    const { editor } = this.o
    const [left, right] = splitHtml(text, range).map((html) => editor.savedText(html))
    text.innerHTML = editor.escape(left)
    this.insert(right, DOWN)
    this.o.state.change = unsplit
  }

  getRenderMode(): boolean {
    const rm = this.o.state.renderMode
    return rm !== undefined ? rm === true : true
  }

  setRenderMode(mode: boolean): boolean {
    this.o.state.renderMode = mode
    this.redraw()
    return true
  }

  setStyle(css: string): boolean {
    this.o.setCustomStyle(css)
    return true
  }

  // --- title & headers ------------------------------------------------------
  //
  // `state.headers` is the single store for OPML `<head>` data -- title
  // included (`title` is just another key in the same map). getTitle()/
  // setTitle() are accessors over it, so there is exactly one place the
  // title lives: setHeaders({ title: ... }) and setTitle(...) can never
  // disagree, because they write the same field.

  getTitle(): string {
    return this.o.state.headers['title'] ?? ''
  }

  setTitle(title: string): boolean {
    this.o.state.headers['title'] = title
    // setTitle() alone does not mark the document changed -- callers that
    // represent a real user edit (titleRow.ts's commit()) call markChanged()
    // themselves; a plain programmatic setTitle() (e.g. from xmlToOutline on
    // load) must not look like an unsaved change.
    this.o.fireHeadChange(this.getHeaders())
    return true
  }

  getHeaders(): OpmlHeaders {
    return { ...this.o.state.headers }
  }

  /**
   * Merge `headers` into the authored `<head>` map (`Object.assign`
   * semantics): every key present overwrites the current value -- setting
   * `title` here works exactly like `setTitle()`, since they share the same
   * store -- and every key *not* present is left untouched. This is
   * deliberate: a caller patching in one custom field (e.g.
   * `{ ownerName: 'x' }`) must not silently wipe out the title or any other
   * field it didn't mention. Pass a full `getHeaders()` snapshot back in
   * (spread with your changes) if you specifically want replace-all
   * semantics.
   *
   * Computed field names (`COMPUTED_HEAD_FIELDS`) are silently ignored --
   * they're regenerated at serialization time (see `outlineToXml`), so
   * accepting one here would let it leak into `getHeaders()` as if the user
   * had authored it.
   */
  setHeaders(headers: OpmlHeaders): boolean {
    for (const name of Object.keys(headers)) {
      if (COMPUTED_HEAD_FIELDS.has(name)) continue
      this.o.state.headers[name] = headers[name]
    }
    this.markChanged()
    this.o.fireHeadChange(this.getHeaders())
    return true
  }

  // --- movement -------------------------------------------------------------

  go(direction: Direction, count = 1, multiple?: boolean, textMode?: boolean): boolean {
    let cursor: HTMLLIElement | null = this.getCursor()
    if (!cursor) return false
    this.setTextMode(textMode ?? false)
    let able = false
    switch (direction) {
      case UP:
        for (let i = 0; i < count; i++) {
          const prev = prevNode(cursor)
          if (prev) {
            cursor = prev
            able = true
          } else break
        }
        this.setCursor(cursor, multiple)
        break
      case DOWN:
        for (let i = 0; i < count; i++) {
          const next = nextNode(cursor)
          if (next) {
            cursor = next
            able = true
          } else break
        }
        this.setCursor(cursor, multiple)
        break
      case LEFT:
        for (let i = 0; i < count; i++) {
          const parent = firstNodeParent(cursor)
          if (parent) {
            cursor = parent
            able = true
          } else break
        }
        this.setCursor(cursor, multiple)
        break
      case RIGHT:
        for (let i = 0; i < count; i++) {
          const kids: HTMLLIElement[] = childNodes(cursor)
          if (kids.length > 0) {
            cursor = kids[0]
            able = true
          } else break
        }
        this.setCursor(cursor, multiple)
        break
      case FLATUP: {
        let nodeCount = 0
        let c: HTMLLIElement | null = cursor
        while (c && nodeCount < count) {
          c = this._walk_up(c)
          if (c && !c.classList.contains('collapsed') && childNodes(c).length > 0) {
            nodeCount++
            able = true
            if (nodeCount === count) {
              this.setCursor(c, multiple)
              break
            }
          }
        }
        break
      }
      case FLATDOWN: {
        let nodeCount = 0
        let c: HTMLLIElement | null = cursor
        while (c && nodeCount < count) {
          let next: HTMLLIElement | null = null
          if (!c.classList.contains('collapsed')) {
            next = childNodes(c)[0] ?? null
          }
          if (!next) next = this._walk_down(c)
          c = next
          if (c && !c.classList.contains('collapsed') && childNodes(c).length > 0) {
            nodeCount++
            able = true
            if (nodeCount === count) this.setCursor(c, multiple)
          }
        }
        break
      }
    }
    this.markChanged()
    return able
  }

  // --- insertion ------------------------------------------------------------

  /** @param flInsertRawHtml Trusted HTML only: `insertText` goes into the page
   *    as is, and any script in it runs. See `Outliner.insert`. */
  insert(insertText: string, insertDirection: Direction = DOWN, flInsertRawHtml?: boolean): HTMLLIElement {
    this.saveState()
    const cursor = this.getCursor()!
    let level = nodeParents(cursor).length + 1
    if (insertDirection === RIGHT) level += 1
    else if (insertDirection === LEFT) level -= 1

    const node = this.o.editor.makeNode()
    node.classList.add('concord-level-' + level)
    const text = textOf(node)!
    text.classList.add('concord-level-' + level + '-text')
    if (insertText && insertText !== '') {
      text.innerHTML = flInsertRawHtml ? insertText : this.o.editor.escape(insertText)
    }

    switch (insertDirection) {
      case DOWN:
        cursor.insertAdjacentElement('afterend', node)
        break
      case RIGHT:
        childOl(cursor, true)!.prepend(node)
        this.expand(false)
        break
      case UP:
        cursor.insertAdjacentElement('beforebegin', node)
        break
      case LEFT: {
        const parent = firstNodeParent(cursor)
        if (parent) parent.insertAdjacentElement('afterend', node)
        break
      }
    }
    this.setCursor(node)
    this.markChanged()
    this.o.fireCallback('opInsert', this.setCursorContext(node))
    return node
  }

  insertImage(url: string): void {
    const src = encodeQuotes(url)
    const markup = `<img src="${src}">`
    if (!this.inTextMode()) this.insert(markup, DOWN)
    else {
      this.saveState()
      if (isAllowedUrl('image', src)) document.execCommand('insertImage', false, src)
      else document.execCommand('insertText', false, markup)
    }
  }

  insertText(text: string): void {
    const editor = this.o.editor
    const nodesOl = document.createElement('ol')
    let lastLevel = 0
    let startingLine = 0
    const startingLevel = 0
    let lastNode: HTMLLIElement | null = null
    let parent: HTMLLIElement | null = null
    const parents: Record<number, HTMLLIElement> = {}
    const lines = text.split(/\r\n|[\n\r\u2028\u2029]/)
    let workflowy = true
    let workflowyParent: HTMLLIElement | null = null

    let firstLineWithContent = 0
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].match(/^\s*$/)) {
        firstLineWithContent = i
        break
      }
    }
    if (lines.length > firstLineWithContent + 2) {
      if (
        lines[firstLineWithContent].match(/^([\t\s]*)-.*$/) == null &&
        lines[firstLineWithContent].match(/^.+$/) &&
        lines[firstLineWithContent + 1] === ''
      ) {
        startingLine = firstLineWithContent + 2
        workflowyParent = editor.makeNode()
        textOf(workflowyParent)!.innerHTML = editor.escape(lines[firstLineWithContent])
      }
    }
    for (let i = startingLine; i < lines.length; i++) {
      const line = lines[i]
      if (line !== '' && !line.match(/^\s+$/) && line.match(/^([\t\s]*)-.*$/) == null) {
        workflowy = false
        break
      }
    }
    if (!workflowy) {
      startingLine = 0
      workflowyParent = null
    }
    for (let i = startingLine; i < lines.length; i++) {
      const line = lines[i]
      if (line !== '' && !line.match(/^\s+$/)) {
        const matches = line.match(/^([\t\s]*)(.+)$/)!
        const node = editor.makeNode()
        let nodeText = editor.escape(matches[2])
        if (workflowy) {
          const wm = nodeText.match(/^([\t\s]*)-\s*(.+)$/)
          if (wm != null) nodeText = wm[2]
        }
        textOf(node)!.innerHTML = nodeText
        let level = startingLevel
        if (matches[1]) {
          level = workflowy
            ? matches[1].length / 2 + startingLevel
            : matches[1].length + startingLevel
          if (level > lastLevel) {
            if (lastNode) parents[lastLevel] = lastNode
            parent = lastNode
          } else if (level > 0 && level < lastLevel) {
            parent = parents[level - 1] ?? null
          }
        }
        if (parent && level > 0) {
          childOl(parent, true)!.appendChild(node)
          parent.classList.add('collapsed')
        } else {
          for (const k of Object.keys(parents)) delete parents[+k]
          nodesOl.appendChild(node)
        }
        lastNode = node
        lastLevel = level
      }
    }
    if (workflowyParent) {
      if (nodesOl.children.length > 0) workflowyParent.classList.add('collapsed')
      const wfOl = childOl(workflowyParent, true)!
      while (nodesOl.firstChild) wfOl.appendChild(nodesOl.firstChild)
      nodesOl.replaceChildren(workflowyParent)
    }
    if (nodesOl.children.length > 0) {
      this.saveState()
      this.setTextMode(false)
      const cursor = this.getCursor()!
      const inserted = Array.from(nodesOl.children) as HTMLLIElement[]
      let anchor: Element = cursor
      for (const n of inserted) {
        anchor.insertAdjacentElement('afterend', n)
        anchor = n
      }
      const next = nextNode(cursor)
      if (next) this.setCursor(next)
      this.o.state.clipboard = null
      this.markChanged()
      editor.recalculateLevels()
    }
  }

  /** False, with nothing changed, if `opmltext` does not parse. */
  insertXml(opmltext: string | Document, dir: Direction = DOWN): boolean {
    const doc = parseXml(opmltext)
    if (!doc) return false
    this.saveState()
    const cursor = this.getCursor()!
    let level = nodeParents(cursor).length + 1
    if (dir === RIGHT) level += 1
    else if (dir === LEFT) level -= 1

    const body = doc.querySelector('body')
    const nodes: HTMLLIElement[] = []
    if (body) {
      for (const outline of Array.from(body.children)) {
        if (outline.tagName.toLowerCase() === 'outline') {
          nodes.push(this.o.editor.build(outline, true, level))
        }
      }
    }
    const expansionState = doc.querySelector('expansionState')
    if (expansionState && expansionState.textContent) {
      const states = expansionState.textContent.split(',')
      let nodeId = 1
      for (const wrap of nodes) {
        const all = [wrap, ...(wrap.querySelectorAll('.concord-node') as unknown as HTMLLIElement[])]
        for (const n of all) {
          if (states.indexOf('' + nodeId) >= 0) n.classList.remove('collapsed')
          nodeId++
        }
      }
    }
    switch (dir) {
      case DOWN: {
        let anchor: Element = cursor
        for (const n of nodes) {
          anchor.insertAdjacentElement('afterend', n)
          anchor = n
        }
        break
      }
      case RIGHT: {
        const ol = childOl(cursor, true)!
        for (const n of nodes.reverse()) ol.prepend(n)
        this.expand(false)
        break
      }
      case UP:
        for (const n of nodes) cursor.insertAdjacentElement('beforebegin', n)
        break
      case LEFT: {
        const parent = firstNodeParent(cursor)
        if (parent) {
          let anchor: Element = parent
          for (const n of nodes) {
            anchor.insertAdjacentElement('afterend', n)
            anchor = n
          }
        }
        break
      }
    }
    this.markChanged()
    return true
  }

  // --- delete ---------------------------------------------------------------

  deleteLine(): void {
    this.saveState()
    if (this.inTextMode()) {
      const cursor = this.getCursor()!
      let p: HTMLLIElement | null = prevNode(cursor)
      if (!p) p = firstNodeParent(cursor)
      cursor.remove()
      this.restoreAfterDelete(p)
    } else {
      const selected = Array.from(
        this.root.querySelectorAll('.selected'),
      ) as HTMLLIElement[]
      if (selected.length >= 1) {
        const first = selected[0]
        let p: HTMLLIElement | null = prevNode(first)
        if (!p) p = firstNodeParent(first)
        selected.forEach((el) => el.remove())
        this.restoreAfterDelete(p)
      }
    }
    if (this.root.querySelectorAll('.concord-node').length === 0) {
      const node = this.insert('', DOWN)
      this.setCursor(node)
    }
    this.markChanged()
  }

  private restoreAfterDelete(p: HTMLLIElement | null): void {
    if (p) {
      this.setCursor(p)
    } else {
      const first = this.root.querySelector('.concord-node') as HTMLLIElement | null
      if (first) this.setCursor(first)
      else this.startBlank()
    }
  }

  deleteSubs(): void {
    const node = this.getCursor()
    if (node && childNodes(node).length > 0) {
      this.saveState()
      childOl(node)?.replaceChildren()
    }
    this.markChanged()
  }

  // --- reorganize -----------------------------------------------------------

  promote(): void {
    const node = this.getCursor()
    if (!node) return
    const kids = childNodes(node)
    if (kids.length > 0) {
      this.saveState()
      for (const child of kids.reverse()) node.insertAdjacentElement('afterend', child)
      const parentOl = node.parentElement
      if (parentOl) {
        this.o.editor.recalculateLevels(
          Array.from(parentOl.querySelectorAll('.concord-node')) as HTMLLIElement[],
        )
      }
      this.markChanged()
    }
  }

  demote(): void {
    const node = this.getCursor()
    if (!node) return
    const following: HTMLLIElement[] = []
    let s = nextNode(node)
    while (s) {
      following.push(s)
      s = nextNode(s)
    }
    if (following.length > 0) {
      this.saveState()
      const ol = childOl(node, true)!
      for (const sib of following) ol.appendChild(sib)
      node.classList.remove('collapsed')
      this.o.editor.recalculateLevels(
        Array.from(node.querySelectorAll('.concord-node')) as HTMLLIElement[],
      )
      this.markChanged()
    }
  }

  reorg(direction: Direction, count = 1): boolean {
    let able = false
    let cursor = this.getCursor()!
    let toMove: HTMLLIElement[] = [cursor]
    const selected = Array.from(
      this.root.querySelectorAll('.selected'),
    ) as HTMLLIElement[]
    if (selected.length > 1) {
      cursor = selected[0]
      toMove = selected
    }
    let iteration = 1

    switch (direction) {
      case UP: {
        let prev = prevNode(cursor)
        if (prev) {
          while (iteration < count) {
            const pp = prevNode(prev)
            if (pp) prev = pp
            else break
            iteration++
          }
          this.saveState()
          for (const n of toMove) prev.insertAdjacentElement('beforebegin', n)
          able = true
        }
        break
      }
      case DOWN: {
        let anchor = cursor
        if (!this.inTextMode() && selected.length > 0) anchor = selected[selected.length - 1]
        let next = nextNode(anchor)
        if (next) {
          while (iteration < count) {
            const nn = nextNode(next)
            if (nn) next = nn
            else break
            iteration++
          }
          this.saveState()
          let insertAfter: Element = next
          for (const n of toMove) {
            insertAfter.insertAdjacentElement('afterend', n)
            insertAfter = n
          }
          able = true
        }
        break
      }
      case LEFT: {
        const outline = cursor.parentElement
        if (outline && !outline.classList.contains('concord-root')) {
          let parent = outline.parentElement as HTMLLIElement
          while (iteration < count) {
            const pp = firstNodeParent(parent)
            if (pp) parent = pp
            else break
            iteration++
          }
          this.saveState()
          let insertAfter: Element = parent
          for (const n of toMove) {
            insertAfter.insertAdjacentElement('afterend', n)
            insertAfter = n
          }
          const following: HTMLLIElement[] = []
          let s = nextNode(parent)
          while (s) {
            following.push(s, ...(Array.from(s.querySelectorAll('.concord-node')) as HTMLLIElement[]))
            s = nextNode(s)
          }
          this.o.editor.recalculateLevels(following)
          able = true
        }
        break
      }
      case RIGHT: {
        let prev = prevNode(cursor)
        if (prev) {
          this.saveState()
          while (iteration < count) {
            const kids = childNodes(prev)
            if (kids.length > 0) prev = kids[kids.length - 1]
            else break
            iteration++
          }
          const prevOl = childOl(prev, true)!
          for (const n of toMove) prevOl.appendChild(n)
          prev.classList.remove('collapsed')
          this.o.editor.recalculateLevels(
            Array.from(prev.querySelectorAll('.concord-node')) as HTMLLIElement[],
          )
          able = true
        }
        break
      }
    }
    if (able) {
      if (this.inTextMode()) {
        const c = this.getCursor()
        if (c) this.setCursor(c)
      }
      this.markChanged()
      const node = this.getCursor()
      if (node) this.o.fireCallback('opReorg', this.setCursorContext(node))
    }
    return able
  }

  // --- clipboard ------------------------------------------------------------

  copy(): void {
    if (!this.inTextMode()) {
      this.o.state.clipboard = Array.from(
        this.root.querySelectorAll('.selected'),
      ).map((n) => n.cloneNode(true) as HTMLLIElement)
    }
  }

  cut(): void {
    if (!this.inTextMode()) {
      this.copy()
      this.deleteLine()
    }
  }

  paste(): void {
    if (this.inTextMode()) return
    const clip = this.o.state.clipboard
    if (clip && clip.length > 0) {
      this.saveState()
      this.root
        .querySelectorAll('.selected')
        .forEach((el) => el.classList.remove('selected'))
      const cursor = this.getCursor()!
      const clones = clip.map((n) => n.cloneNode(true) as HTMLLIElement)
      let anchor: Element = cursor
      for (const n of clones) {
        anchor.insertAdjacentElement('afterend', n)
        anchor = n
      }
      this.setCursor(clones[0], clones.length > 1)
      this.markChanged()
    }
  }

  // --- redraw & misc --------------------------------------------------------

  /** Rebuild every headline, keeping the hoists, the cursor, the caret and an open
   *  title-row edit on the headlines they were on. */
  redraw(): void {
    const before = this.documentNodes()
    const cursor = this.getCursor()
    const textMode = this.inTextMode()
    const selection = cursor && this.o.editor.savedSelection(cursor)
    const hoisted = this.hoistStack.map((frame) => frame.node)
    // Through toOpml(), which settles a title-row edit: the headline it may be
    // renaming is about to be replaced.
    const xml = this.o.toOpml()
    const wasChanged = this.changed()
    this.xmlToOutline(xml)
    const after = this.documentNodes()
    this.sameHeadlines(before, after)
    const rebuilt = (node: HTMLLIElement): HTMLLIElement | undefined => after[before.indexOf(node)]
    // OPML does not say what is expanded inside a collapsed headline, which may be
    // the one the view is hoisted into.
    after.forEach((node, i) => {
      node.classList.toggle('collapsed', before[i].classList.contains('collapsed'))
    })
    for (const node of hoisted) this.hoistStack.push(this.applyHoist(rebuilt(node)!))
    this.o.retargetTitleRow(rebuilt)
    const at = (cursor && rebuilt(cursor)) ?? childNodes(this.root)[0]
    if (at) this.setCursor(at)
    if (textMode && at) {
      this.setTextMode(true)
      if (selection) this.o.editor.selectSaved(at, selection)
    }
    if (wasChanged) this.markChanged()
  }

  runSelection(): void {
    // eslint-disable-next-line no-eval
    const value = eval(this.getLineText() ?? '')
    const before = this.snapshot()
    this.deleteSubs()
    this.insert(String(value), RIGHT)
    this.o.state.change = before
    this.o.script.makeComment()
    this.go(LEFT, 1)
  }

  sort(): void {
    this.saveState()
    const cursor = this.getCursor()!
    const parentOl = cursor.parentElement
    if (!parentOl) return
    const items = Array.from(parentOl.children) as HTMLElement[]
    items.sort((a, b) => {
      const ka = (a.textContent ?? '').toLowerCase()
      const kb = (b.textContent ?? '').toLowerCase()
      if (ka < kb) return -1
      if (ka > kb) return 1
      return 0
    })
    for (const li of items) parentOl.appendChild(li)
    this.markChanged()
  }

  /** Leave one empty headline in view, with the cursor on it. */
  private startBlank(): void {
    const node = this.o.editor.makeNode()
    this.root.replaceChildren(node)
    this.setTextMode(false)
    this.setCursor(node)
  }

  /** Empty the whole document, hoisted or not. */
  wipe(): void {
    if (this.root.querySelectorAll('.concord-node').length > 0) this.saveState()
    this.hoistStack = []
    this.startBlank()
    this.markChanged()
    // Clearing hoistStack above can switch the title row from "hoisted
    // headline" back to "document title" even though the title text itself
    // is untouched by wipe().
    this.o.refreshTitleRow()
  }

  // --- OPML I/O -------------------------------------------------------------

  cursorToXml(): string {
    return this.o.editor.opml(this.getCursor()!)
  }

  cursorToXmlSubsOnly(): string {
    return this.o.editor.opml(this.getCursor()!, true)
  }

  getNodeOpml(node: HTMLLIElement): string {
    return this.o.editor.opml(node, true)
  }

  outlineToText(): string {
    // Same rule as `outlineToXml()` below: a serializer owes the caller the
    // *complete* document, not whatever subtree happens to be hoisted into view.
    // `find()` deliberately stays on the other side of this line (it searches
    // only the hoisted view, because the user narrowed focus on purpose).
    let text = ''
    for (const n of this.documentSubs(null)) text += this.o.editor.textLine(n)
    return text
  }

  /** How many visible headlines come before the cursor in the complete document.
   *  While hoisted, the cursor there is the outermost hoisted headline. */
  private saveCursor(): number {
    let cursor = this.hoistStack[0]?.node ?? this.getCursor()
    let ct = 0
    while (cursor) {
      const prev = this._walk_up(cursor)
      if (prev) {
        cursor = prev
        ct++
      } else break
    }
    return ct
  }

  /** `<head><expansionState>`: which headlines are expanded, counting those in sight. */
  private expansionState(top: HTMLLIElement[]): string {
    const expanded: number[] = []
    let nodeId = 1
    const visit = (node: HTMLLIElement) => {
      const id = nodeId++
      const subs = this.documentSubs(node)
      if (node.classList.contains('collapsed') || subs.length === 0) return
      expanded.push(id)
      subs.forEach(visit)
    }
    top.forEach(visit)
    return expanded.join(',')
  }

  outlineToXml(ownerName?: string, ownerEmail?: string, ownerId?: string): string {
    // Serialize the complete document, not whatever's currently hoisted into
    // view — see `documentSubs`. This is what stops a Save made while hoisted
    // from writing out only the hoisted subtree.
    //
    // getHeaders() is always the clean authored map -- 'title' included,
    // computed fields never -- so the three computed fields below are
    // simply appended, never overwriting anything a user actually wrote.
    const head: OpmlHeaders = this.getHeaders()
    if (ownerName) head['ownerName'] = ownerName
    if (ownerEmail) head['ownerEmail'] = ownerEmail
    if (ownerId) head['ownerId'] = ownerId
    head['dateModified'] = new Date().toUTCString()

    head['expansionState'] = this.expansionState(this.documentSubs(null))
    head['lastCursor'] = String(this.saveCursor())

    const { envelope } = this.o.state
    const { extras } = envelope
    const opmlTag = startTag('opml', Object.assign({ version: '' }, envelope.opml, { version: '2.0' }))
    const headTag = startTag('head', envelope.head, opmlTag.scope)
    const bodyTag = startTag('body', envelope.body, opmlTag.scope)

    const fields = Object.entries(head).map(([name, value]) => {
      if (value === undefined) return ''
      const { attributes = {}, content } = envelope.fields.get(name) ?? {}
      const field = startTag(name, attributes, headTag.scope)
      const xml = content?.text === value ? content.xml : escapeXml(value)
      return `\t\t${field.xml}>${xml}</${field.name}>\n`
    })
    const headlines = this.documentSubs(null).map((n) =>
      this.o.editor.opmlLine(n, bodyTag.scope, 2),
    )
    const parts = [
      `\t${headTag.xml}>\n${withExtras(fields, extras.head, '\t\t')}\t</head>\n`,
      `\t${bodyTag.xml}>\n${withExtras(headlines, extras.body, '\t\t')}\t</body>\n`,
    ]
    const opml = `${opmlTag.xml}>\n${withExtras(parts, extras.opml, '\t')}</opml>\n`
    return '<?xml version="1.0"?>\n' + withExtras([opml], extras.file, '')
  }

  /** False, with nothing changed, if `xmlText` does not parse.
   *  @param flInsertRawHtml Trusted HTML only: headline text goes into the page
   *    as is, and any script in it runs. See `Outliner.loadOpml`. */
  xmlToOutline(
    xmlText: string | Document,
    flSetFocus = true,
    flInsertRawHtml?: boolean,
  ): boolean {
    const doc = parseXml(xmlText)
    if (!doc) return false
    // Loading a document replaces the whole tree, which would leave any
    // hoist frames pointing at detached nodes from the old one.
    this.hoistStack = []
    this.root.replaceChildren()

    // The parts are looked for where OPML has them first, because another
    // program's elements may contain elements of the same name. Only then
    // anywhere, matching legacy Concord documents.
    const find = (name: string, ...parents: Array<Element | null>): Element | null => {
      for (const parent of parents) {
        const child = Array.from(parent?.children ?? []).find((el) => el.tagName === name)
        if (child) return child
      }
      return doc.querySelector(name)
    }
    const body = find('body', doc.documentElement)
    const opml = body?.parentElement ?? doc.documentElement
    const head = find('head', opml)
    const titleEl = find('title', head, opml)

    // Of a field that is there more than once, one is in `headers`: the first
    // title, and the last of any other. The rest are kept as they are.
    // Computed fields are regenerated at save time (see
    // outlineToXml/COMPUTED_HEAD_FIELDS) -- consumed below for their *effect*
    // (expansion state, cursor restore), never stored as if the user authored
    // them, so getHeaders() doesn't report them after a round trip.
    const authored = new Map<string, Element>()
    const computed = new Set<Element>()
    for (const child of Array.from(head?.children ?? [])) {
      if (COMPUTED_HEAD_FIELDS.has(child.tagName)) computed.add(child)
      else if (child.tagName !== 'title') {
        authored.delete(child.tagName) // so that it takes the place of the last one
        authored.set(child.tagName, child)
      }
    }
    // 'title' is always present, and always the first key, matching the order
    // every other load/save path produces, even if <head> is missing.
    const headers: OpmlHeaders = { title: titleEl?.textContent ?? '' }
    for (const [name, el] of authored) headers[name] = el.textContent ?? ''

    const fields = new Map(Array.from([...computed, ...authored.values()], (el) => [el.tagName, headField(el)]))
    if (titleEl) fields.set('title', headField(titleEl))
    const outlines = Array.from(body?.children ?? []).filter(
      (el) => el.tagName.toLowerCase() === 'outline',
    )
    this.o.state.headers = headers
    this.o.state.envelope = {
      opml: attributesOf(opml),
      head: attributesOf(head),
      body: attributesOf(body),
      fields,
      extras: {
        file: extrasIn(doc, [doc.documentElement]),
        opml: extrasIn(opml, [head, body], new Set(titleEl ? [titleEl] : [])),
        head: head ? extrasIn(head, [titleEl, ...authored.values()], computed) : [],
        body: body ? extrasIn(body, outlines) : [],
      },
    }
    // The one notification for "head data changed" on load -- also what
    // switches the title row from a stale previous document's title back to
    // this one's (see Outliner.fireHeadChange).
    this.o.fireHeadChange(this.getHeaders())

    for (const outline of outlines) {
      this.root.appendChild(this.o.editor.build(outline, true, undefined, flInsertRawHtml))
    }
    this.o.state.changed = false

    const expansionState = find('expansionState', head)
    if (expansionState && expansionState.textContent) {
      const states = expansionState.textContent.split(/\s*,\s*/)
      let nodeId = 1
      let cursor: HTMLLIElement | null = this.root.querySelector('.concord-node')
      while (cursor) {
        if (states.indexOf('' + nodeId) >= 0) cursor.classList.remove('collapsed')
        nodeId++
        let next: HTMLLIElement | null = null
        if (!cursor.classList.contains('collapsed')) next = childNodes(cursor)[0] ?? null
        if (!next) next = this._walk_down(cursor)
        cursor = next
      }
    }
    this.setTextMode(false)

    if (flSetFocus) {
      const first = this.root.querySelector('.concord-node') as HTMLLIElement | null
      if (first) this.setCursor(first)
      const lastCursor = find('lastCursor', head)
      if (lastCursor && lastCursor.textContent) {
        const ix = parseInt(lastCursor.textContent)
        if (!isNaN(ix)) {
          let cursor = this.getCursor()
          let moved: HTMLLIElement | null = null
          for (let i = 1; i <= ix && cursor; i++) {
            let next: HTMLLIElement | null = null
            if (!cursor.classList.contains('collapsed')) next = childNodes(cursor)[0] ?? null
            if (!next) next = this._walk_down(cursor)
            cursor = next
            moved = next
          }
          if (moved) this.setCursor(moved)
        }
      }
    }
    return true
  }

  // --- traversal ------------------------------------------------------------

  visitLevel(cb: (child: NodeRef) => void): boolean {
    const cursor = this.getCursor()
    if (cursor) {
      for (const child of childNodes(cursor)) cb(this.setCursorContext(child))
    }
    return true
  }

  visitToSummit(cb: (node: NodeRef) => boolean): boolean {
    let cursor = this.getCursor()
    while (cursor && cb(this.setCursorContext(cursor))) {
      const parent = firstNodeParent(cursor)
      if (parent) cursor = parent
      else break
    }
    return true
  }

  visitAll(cb: (node: NodeRef) => boolean | void): void {
    const nodes = Array.from(
      this.root.querySelectorAll('.concord-node'),
    ) as HTMLLIElement[]
    for (const n of nodes) {
      const ret = cb(this.setCursorContext(n))
      if (ret === false) break
    }
  }
}
