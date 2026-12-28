// DOM construction, OPML serialization, selection and drag mechanics.
// Ported from Concord's ConcordEditor.
import type { Outliner } from './outliner'
import type { OpmlAttributes } from './types'
import { escapeXml } from './util'
import { declarationsIn, namespacesUsedBy, startTag, type Namespaces } from './namespaces'
import { extrasIn, withExtras } from './xml'
import { iconHtml, setIcon } from './icons'
import { parseInert, renderInline } from './markup'
import { sharedClipboard } from './clipboard'
import { holds, place } from './caret'
import {
  childNodes,
  childOl,
  closestNode,
  directChild,
  getNodeAttributes,
  getNodeExtras,
  getNodeNamespaces,
  iconOf,
  nodeParents,
  setNodeAttributes,
  setNodeExtras,
  setNodeNamespaces,
  textOf,
  wrapperOf,
  applyRange,
  getConcordRange,
  rangeIn,
  type TextSelection,
} from './dom'

/** Escape plain text into HTML, matching jQuery's $("<div/>").text(s).html(). */
function textToHtml(s: string): string {
  const d = document.createElement('div')
  d.textContent = s
  return d.innerHTML
}

/** Decode HTML into text, matching $("<div/>").html(h).text(). */
function htmlToText(h: string): string {
  return parseInert(h).textContent ?? ''
}

export class Editor {
  constructor(private o: Outliner) {}

  private get root(): HTMLElement {
    return this.o.root
  }

  makeNode(): HTMLLIElement {
    const node = document.createElement('li')
    node.className = 'concord-node'
    const wrapper = document.createElement('div')
    wrapper.className = 'concord-wrapper type-icon'
    wrapper.insertAdjacentHTML('afterbegin', iconHtml('caret-right'))
    const text = document.createElement('div')
    text.className = 'concord-text'
    text.setAttribute('contenteditable', 'true')
    wrapper.appendChild(text)
    node.appendChild(wrapper)
    node.appendChild(document.createElement('ol'))
    return node
  }

  dragMode(): void {
    this.o.state.draggingChange = this.o.op.snapshot()
    this.root.classList.add('dragging')
    this.o.state.dragging = true
  }

  dragModeExit(): void {
    if (this.o.state.dragging) {
      this.o.op.markChanged()
      this.o.state.change = this.o.state.draggingChange
    }
    this.root
      .querySelectorAll('.draggable, .drop-sibling, .drop-child')
      .forEach((el) =>
        el.classList.remove('draggable', 'drop-sibling', 'drop-child'),
      )
    this.root.classList.remove('dragging')
    this.o.state.dragging = false
    this.o.state.mousedown = false
  }

  edit(node: HTMLLIElement, empty?: boolean): void {
    const text = textOf(node)
    if (!text) return
    if (empty) text.innerHTML = ''
    // Only touch the caret and the selection if the outline is actually holding
    // the caret. This was an unguarded `.focus()`, and it is reachable from
    // op.setCursor(), so a *programmatic* cursor move -- an app calling go() or
    // find() while the user is typing in the title row -- pulled the caret out
    // of the row mid-edit. The range work has to sit behind the same test:
    // there is one document selection, so collapsing it into a headline would
    // move the visible insertion point out of the row even with focus left
    // alone. The `editing` class below is the outline's own state, not the
    // caret's, so it is set either way.
    const { readonly } = this.o.prefs()
    // Once readonly is off the caret goes to the end, not to where it last was here.
    if (readonly) this.o.state.nodeRanges.delete(node)
    const held = !readonly && place(text)
    if (held && text.childNodes[0]) {
      const range = document.createRange()
      range.selectNodeContents(text)
      range.collapse(false)
      applyRange(range)
    }
    text.classList.add('editing')
    if (!empty && this.root.querySelector('.concord-node.dirty')) {
      this.o.op.markChanged()
    }
  }

  editable(target: Element | null): boolean {
    if (!target) return false
    let el: Element | null = target
    if (!el.classList.contains('concord-text')) {
      el = el.closest('.concord-text')
    }
    return !!el && el.classList.contains('editing')
  }

  editorMode(): void {
    this.root
      .querySelectorAll('.selected')
      .forEach((el) => el.classList.remove('selected'))
    this.root
      .querySelectorAll('.editing')
      .forEach((el) => el.classList.remove('editing'))
    this.root
      .querySelectorAll('.selection-toolbar')
      .forEach((el) => el.remove())
  }

  // --- OPML serialization ---------------------------------------------------

  opml(rootEl?: Element, flsubsonly = false): string {
    const target = rootEl ?? this.root
    let title = this.o.op.getTitle()
    if (!title) {
      if (target.classList.contains('concord-node')) {
        title = textOf(target)?.textContent ?? ''
      } else {
        title = ''
      }
    }
    // Only the namespaces: the rest of the envelope is about the whole file.
    const { envelope } = this.o.state
    const root = startTag('opml', { version: '2.0', ...declarationsIn(envelope.opml) })
    const body = startTag('body', declarationsIn(envelope.body), root.scope)
    let opml = '<?xml version="1.0"?>\n' + root.xml + '>\n<head>\n'
    opml += '<title>' + escapeXml(title) + '</title>\n'
    opml += '</head>\n' + body.xml + '>\n'
    if (target.classList.contains('concord-cursor')) {
      opml += this.opmlLine(target as HTMLLIElement, body.scope, 0, flsubsonly)
    } else {
      for (const n of childNodes(target)) opml += this.opmlLine(n, body.scope)
    }
    opml += '</body>\n</opml>\n'
    return opml
  }

  /** A headline's text as it is saved. */
  lineText(node: Element): string {
    return this.savedText(textOf(node)?.innerHTML ?? '')
  }

  /** The text to save for a headline's HTML: its markup, minus the `<br>`
   *  browsers leave at the end of an edited line. That has to be recognized
   *  before unescaping, while it still differs from a `<br>` the user wrote. */
  savedText(html: string): string {
    return this.unescape(html.match(/^([^]+)<br>\s*$/)?.[1] ?? html)
  }

  opmlLine(node: HTMLLIElement, scope: Namespaces, indent = 0, flsubsonly = false): string {
    const text = this.lineText(node)
    let opml = ''
    const tab = () => '\t'.repeat(indent)

    const subheads = this.o.op.documentSubs(node)
    const extras = flsubsonly ? [] : getNodeExtras(node)
    if (!flsubsonly) {
      const attributes = Object.assign({ text }, getNodeAttributes(node), { text })
      const tag = startTag('outline', attributes, scope, getNodeNamespaces(node))
      opml += tab() + tag.xml
      scope = tag.scope
      if (subheads.length === 0 && extras.length === 0) {
        return opml + '/>\n'
      }
      opml += '>\n'
    }

    const childIndent = indent + 1
    const lines = subheads.map((sub) => this.opmlLine(sub, scope, childIndent))
    opml += withExtras(lines, extras, '\t'.repeat(childIndent))

    if (!flsubsonly) {
      opml += '\t'.repeat(childIndent) + '</outline>\n'
    }
    return opml
  }

  textLine(node: HTMLLIElement, indent = 0): string {
    let text = '\t'.repeat(indent)
    text += this.lineText(node)
    text += '\n'
    for (const sub of this.o.op.documentSubs(node)) text += this.textLine(sub, indent + 1)
    return text
  }

  // --- selection ------------------------------------------------------------

  select(node: HTMLLIElement, multiple = false, multipleRange = false): void {
    if (!node) return
    this.selectionMode(multiple)
    if (multiple) {
      nodeParents(node).forEach((p) => p.classList.remove('selected'))
      node
        .querySelectorAll('.concord-node.selected')
        .forEach((el) => el.classList.remove('selected'))
    }
    if (multiple && multipleRange) {
      const prevSelected = this.prevAll(node).some((n) =>
        n.classList.contains('selected'),
      )
      if (prevSelected) {
        let stamp = false
        for (const n of this.prevAll(node).reverse()) {
          if (n.classList.contains('selected')) stamp = true
          else if (stamp) n.classList.add('selected')
        }
      } else {
        const nextSelected = this.nextAll(node).some((n) =>
          n.classList.contains('selected'),
        )
        if (nextSelected) {
          let stamp = true
          for (const n of this.nextAll(node)) {
            if (n.classList.contains('selected')) stamp = false
            else if (stamp) n.classList.add('selected')
          }
        }
      }
    }
    const text = textOf(node)
    if (text?.classList.contains('editing')) text.classList.remove('editing')
    node.classList.add('selected')
    this.dragModeExit()
    if (this.root.querySelector('.concord-node.dirty')) this.o.op.markChanged()
  }

  selectionMode(multiple = false): void {
    if (!multiple) {
      this.root
        .querySelectorAll('.selected')
        .forEach((el) => el.classList.remove('selected'))
    }
    this.root
      .querySelectorAll('.selection-toolbar')
      .forEach((el) => el.remove())
  }

  private prevAll(node: Element): HTMLLIElement[] {
    const out: HTMLLIElement[] = []
    let s = node.previousElementSibling
    while (s) {
      if (s.classList.contains('concord-node')) out.push(s as HTMLLIElement)
      s = s.previousElementSibling
    }
    return out // nearest-first, like jQuery prevAll()
  }

  private nextAll(node: Element): HTMLLIElement[] {
    const out: HTMLLIElement[] = []
    let s = node.nextElementSibling
    while (s) {
      if (s.classList.contains('concord-node')) out.push(s as HTMLLIElement)
      s = s.nextElementSibling
    }
    return out
  }

  // --- build (OPML -> DOM) ---------------------------------------------------

  /**
   * @param flInsertRawHtml Trusted HTML only: headline text goes into the page
   *   as is, and any script in it runs. See `Outliner.loadOpml`.
   */
  build(
    outline: Element,
    collapsed?: boolean,
    level = 1,
    flInsertRawHtml?: boolean,
  ): HTMLLIElement {
    const node = document.createElement('li')
    node.className = 'concord-node concord-level-' + level

    const attributes: Record<string, string> = {}
    for (const attr of Array.from(outline.attributes)) {
      if (attr.name !== 'text') {
        attributes[attr.name] = attr.value
        if (attr.name === 'type') node.setAttribute('opml-type', attr.value)
      }
    }
    setNodeAttributes(node, attributes)
    setNodeNamespaces(node, namespacesUsedBy(outline))

    const wrapper = document.createElement('div')
    wrapper.className = 'concord-wrapper type-icon'

    wrapper.insertAdjacentHTML('afterbegin', iconHtml(this.iconFor(attributes)))
    if (attributes['isComment'] === 'true') node.classList.add('concord-comment')

    const text = document.createElement('div')
    text.className = 'concord-text concord-level-' + level + '-text'
    text.setAttribute('contenteditable', 'true')
    const rawText = outline.getAttribute('text') ?? ''
    text.innerHTML = flInsertRawHtml ? rawText : this.escape(rawText)

    if (attributes['cssTextClass'] !== undefined) {
      for (const cls of attributes['cssTextClass'].split(/\s+/)) {
        if (cls) text.classList.add(cls)
      }
    }

    const children = document.createElement('ol')
    const childOutlines = Array.from(outline.children).filter(
      (c) => c.tagName.toLowerCase() === 'outline',
    )
    setNodeExtras(node, extrasIn(outline, childOutlines))
    for (const child of childOutlines) {
      children.appendChild(this.build(child, collapsed, level + 1, flInsertRawHtml))
    }
    if (collapsed && childOutlines.length > 0) node.classList.add('collapsed')

    wrapper.appendChild(text)
    node.appendChild(wrapper)
    node.appendChild(children)
    return node
  }

  /** Show a headline's text and attributes again, for a change of render mode or
   *  of `prefs.typeIcons`. */
  redraw(node: HTMLLIElement): void {
    const text = textOf(node)
    if (text) text.innerHTML = this.escape(this.lineText(node))
    const attributes = getNodeAttributes(node)
    this.setNodeIcon(node, this.iconFor(attributes))
    node.classList.toggle('concord-comment', attributes['isComment'] === 'true')
  }

  private iconFor({ icon, type }: OpmlAttributes): string {
    const forType = type && this.o.prefs().typeIcons?.[type]
    return (icon === type ? forType : null) || icon || forType || 'caret-right'
  }

  // --- context menu ---------------------------------------------------------

  hideContextMenu(): void {
    const dd = this.o.state.dropdown
    if (dd) {
      dd.remove()
      this.o.state.dropdown = null
    }
  }

  showContextMenu(x: number, y: number): void {
    const prefs = this.o.prefs()
    if (!prefs.contextMenu) return
    this.hideContextMenu()
    const template = prefs.contextMenu as HTMLElement | string
    const source =
      typeof template === 'string'
        ? (document.querySelector(template) as HTMLElement | null)
        : template
    if (!source) return
    const dd = source.cloneNode(true) as HTMLElement
    this.o.container.appendChild(dd)
    dd.addEventListener('click', (e) => {
      if ((e.target as Element).closest('a')) this.hideContextMenu()
    })
    Object.assign(dd.style, {
      position: 'absolute',
      top: y + 'px',
      left: x + 'px',
      cursor: 'default',
      display: '',
    })
    this.o.state.dropdown = dd
  }

  // --- escaping -------------------------------------------------------------

  /** A headline's text as HTML for `innerHTML`, whatever that text contains. */
  escape(s: string): string {
    return this.o.op.getRenderMode() ? renderInline(s) : textToHtml(s)
  }

  unescape(s: string): string {
    const h = s.replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return htmlToText(h)
  }

  // --- selection persistence ------------------------------------------------

  getSelection(): Range | null {
    return getConcordRange()
  }

  /** Remember the selection for the headline it is in. That is not always the
   *  cursor: a click has moved the cursor by the time the old headline loses focus. */
  saveSelection(): Range | null {
    const range = this.getSelection()
    const node = range && nodeParents(range.startContainer)[0]
    if (node) this.o.state.nodeRanges.set(node, range.cloneRange())
    return range
  }

  restoreSelection(range?: Range): Range | undefined {
    const cursor = this.o.op.getCursor()
    if (!cursor) return undefined
    const r = range ?? this.o.state.nodeRanges.get(cursor)
    if (r) {
      try {
        applyRange(r.cloneRange())
      } catch (e) {
        console.log(e)
      } finally {
        this.o.state.nodeRanges.delete(cursor)
      }
    }
    return r
  }

  /** The selection in a headline, or the one it had when it lost the caret, as
   *  places in its saved text. There it means the same in either render mode. */
  savedSelection(node: Element): TextSelection | null {
    const text = textOf(node)
    const live = this.getSelection()
    const range = live && text && holds(text) ? live : this.o.state.nodeRanges.get(node)
    if (!text || !range || !text.contains(range.commonAncestorContainer)) return null

    const offset = (container: Node, at: number): number => {
      const before = document.createRange()
      before.setStart(text, 0)
      before.setEnd(container, at)
      const holder = document.createElement('div')
      holder.append(before.cloneContents())
      // Tags that are open here are closed in the copy. They do not count yet.
      let open = 0
      let el = container instanceof Element ? container : container.parentElement
      for (; el && el !== text; el = el.parentElement) open++
      return this.unescape(holder.innerHTML.replace(new RegExp(`(?:</[^>]*>){${open}}$`), '')).length
    }
    return {
      start: offset(range.startContainer, range.startOffset),
      end: offset(range.endContainer, range.endOffset),
    }
  }

  /** Select in a headline what `savedSelection` returned, now if it has the caret,
   *  or else when it gets it back. */
  selectSaved(node: Element, { start, end }: TextSelection): void {
    const text = textOf(node)!
    const range = rangeIn(text, { start: this.shownOffset(node, start), end: this.shownOffset(node, end) })
    if (holds(text)) applyRange(range)
    else this.o.state.nodeRanges.set(node, range)
  }

  /** How many characters are on screen before a place in a headline's saved text. */
  private shownOffset(node: Element, at: number): number {
    if (!this.o.op.getRenderMode()) return at
    const saved = this.lineText(node)
    // A mark inside a tag or an entity would break it, so it goes after.
    for (const { 0: whole, index } of saved.matchAll(/<[^<>]*>|&#?\w+;/g)) {
      if (index < at && at < index + whole.length) at = index + whole.length
    }
    const mark = '\uFFFF' // not a character, so not in the text
    return htmlToText(this.escape(saved.slice(0, at) + mark + saved.slice(at))).indexOf(mark)
  }

  recalculateLevels(context?: HTMLLIElement[]): void {
    const nodes =
      context ??
      (Array.from(
        this.root.querySelectorAll('.concord-node'),
      ) as HTMLLIElement[])
    for (const node of nodes) {
      const text = textOf(node)
      const m = node.className.match(/concord-level-(\d+)/)
      if (m) {
        node.classList.remove('concord-level-' + m[1])
        text?.classList.remove('concord-level-' + m[1] + '-text')
      }
      const level = nodeParents(node).length + 1
      node.classList.add('concord-level-' + level)
      text?.classList.add('concord-level-' + level + '-text')
    }
  }

  // --- paste sanitizing -----------------------------------------------------

  sanitize = (): void => {
    const pasteBin = this.o.pasteBin
    this.root.querySelectorAll('.concord-text.paste').forEach((el) => {
      const concordText = el as HTMLElement
      if (pasteBin.textContent === '...') return
      let h = pasteBin.innerHTML
      h = h.replace(
        new RegExp('<(div|p|blockquote|pre|li|br|dd|dt|code|h\\d)[^>]*(/)?>', 'gi'),
        '\n',
      )
      h = htmlToText(h)

      let clipboardMatch = false
      const clip = sharedClipboard.get()
      if (clip) {
        const trimmedClip = clip.text.replace(/^[\s\r\n]+|[\s\r\n]+$/g, '')
        const trimmedPaste = h.replace(/^[\s\r\n]+|[\s\r\n]+$/g, '')
        if (trimmedClip === trimmedPaste && clip.data) {
          const nodes = clip.data.map((n) => {
            const clone = n.cloneNode(true) as HTMLLIElement
            clone.querySelectorAll('ol').forEach((ol) => {
              if (ol.children.length > 0)
                ol.parentElement?.classList.add('collapsed')
            })
            return clone
          })
          this.o.state.clipboard = nodes
          this.o.op.setTextMode(false)
          this.o.op.paste()
          clipboardMatch = true
        }
      }

      if (!clipboardMatch) {
        sharedClipboard.clear()
        let numberOfLines = 0
        for (const line of h.split('\n')) {
          if (line !== '' && !line.match(/^\s+$/)) numberOfLines++
        }
        if (!this.o.op.inTextMode() || numberOfLines > 1) {
          this.o.op.insertText(h)
        } else {
          this.o.op.saveState()
          place(concordText)
          const node = concordText.closest('.concord-node') as HTMLLIElement
          const range = this.o.state.nodeRanges.get(node)
          if (range) {
            try {
              applyRange(range)
            } catch (e) {
              console.log(e)
            } finally {
              this.o.state.nodeRanges.delete(node)
            }
          }
          document.execCommand('insertText', false, h)
          this.o.state.clipboard = null
          this.o.op.markChanged()
        }
      }
      concordText.classList.remove('paste')
    })
  }

  /** Swap a node's icon in place (used by attribute changes). */
  setNodeIcon(node: HTMLLIElement, iconName: string): void {
    const icon = iconOf(node)
    if (icon) setIcon(icon, iconName)
  }

  // small re-exports used by other modules
  wrapperOf = wrapperOf
  textOf = textOf
  directChild = directChild
  closestNode = closestNode
  childOl = childOl
}
