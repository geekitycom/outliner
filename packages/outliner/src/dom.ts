// Vanilla DOM helpers that replace the jQuery idioms Concord relied on.
import type { OpmlAttributes } from './types'
import type { Extra } from './xml'

/** Build a single element from an HTML string. */
export function htmlToElement<T extends Element = HTMLElement>(html: string): T {
  const tpl = document.createElement('template')
  tpl.innerHTML = html.trim()
  return tpl.content.firstElementChild as unknown as T
}

/** The nearest ancestor-or-self `.concord-node`, or null. */
export function closestNode(el: Element | null): HTMLLIElement | null {
  return (el?.closest('.concord-node') as HTMLLIElement) ?? null
}

/** The `.concord-node` ancestors of `el`, nearest first (excludes self). */
export function nodeParents(el: Node): HTMLLIElement[] {
  const out: HTMLLIElement[] = []
  let p = el.parentElement
  while (p) {
    if (p.classList.contains('concord-node')) out.push(p as HTMLLIElement)
    p = p.parentElement
  }
  return out
}

/**
 * The immediate `.concord-node` children.
 *
 * For a node `<li>`, these live inside its child `<ol>`. For the root, which is
 * itself the `<ol class="concord-root">`, the `.concord-node`s are direct
 * children — so iterate the element itself in that case.
 */
export function childNodes(el: Element): HTMLLIElement[] {
  const ol = el.tagName === 'OL' ? el : directChild(el, 'ol')
  if (!ol) return []
  return Array.from(ol.children).filter((c) =>
    c.classList.contains('concord-node'),
  ) as HTMLLIElement[]
}

/** Every headline under `root`, in document order. */
export function allNodes(root: ParentNode): HTMLLIElement[] {
  return Array.from(root.querySelectorAll<HTMLLIElement>('.concord-node'))
}

/** First direct child element matching a tag/class selector. */
export function directChild(el: Element, selector: string): HTMLElement | null {
  for (const c of Array.from(el.children)) {
    if (c.matches(selector)) return c as HTMLElement
  }
  return null
}

/** Previous sibling that is a `.concord-node`. */
export function prevNode(li: Element): HTMLLIElement | null {
  let s = li.previousElementSibling
  while (s) {
    if (s.classList.contains('concord-node')) return s as HTMLLIElement
    s = s.previousElementSibling
  }
  return null
}

/** Next sibling that is a `.concord-node`. */
export function nextNode(li: Element): HTMLLIElement | null {
  let s = li.nextElementSibling
  while (s) {
    if (s.classList.contains('concord-node')) return s as HTMLLIElement
    s = s.nextElementSibling
  }
  return null
}

/** The `.concord-wrapper` of a node. */
export function wrapperOf(li: Element): HTMLElement | null {
  return directChild(li, '.concord-wrapper')
}

/** The `.concord-text` (contenteditable) of a node. */
export function textOf(li: Element): HTMLElement | null {
  const w = wrapperOf(li)
  return w ? directChild(w, '.concord-text') : null
}

/** The `.node-icon` span of a node. */
export function iconOf(li: Element): HTMLElement | null {
  const w = wrapperOf(li)
  return w ? directChild(w, '.node-icon') : null
}

/** The child `<ol>` of a node (creating it if asked). */
export function childOl(li: Element, create = false): HTMLOListElement | null {
  let ol = directChild(li, 'ol') as HTMLOListElement | null
  if (!ol && create) {
    ol = document.createElement('ol')
    li.appendChild(ol)
  }
  return ol
}

// --- clone-safe per-node OPML attribute storage -----------------------------
// Stored as JSON in a `data-opml` attribute so cloneNode(true) preserves it.

export function getNodeAttributes(li: Element): OpmlAttributes {
  const raw = li.getAttribute('data-opml')
  if (!raw) return {}
  try {
    return JSON.parse(raw) as OpmlAttributes
  } catch {
    return {}
  }
}

export function setNodeAttributes(li: Element, attrs: OpmlAttributes): void {
  const keys = Object.keys(attrs)
  if (keys.length === 0) {
    li.removeAttribute('data-opml')
  } else {
    li.setAttribute('data-opml', JSON.stringify(attrs))
  }
}

/** What the prefixes in a headline's attributes meant in the file they came from
 *  (see namespaces.ts). Kept on the element for the same reason: a clone pasted
 *  into another document has to bring it along. */
export function getNodeNamespaces(li: Element): Record<string, string> {
  return JSON.parse(li.getAttribute('data-opml-ns') ?? '{}') as Record<string, string>
}

export function setNodeNamespaces(li: Element, namespaces: Record<string, string>): void {
  if (Object.keys(namespaces).length > 0) {
    li.setAttribute('data-opml-ns', JSON.stringify(namespaces))
  }
}

/** What a headline had inside it besides other headlines (see xml.ts). On the
 *  element as well, so that it goes wherever the headline or a copy of it goes. */
export function getNodeExtras(li: Element): Extra[] {
  return JSON.parse(li.getAttribute('data-opml-extras') ?? '[]') as Extra[]
}

export function setNodeExtras(li: Element, extras: Extra[]): void {
  if (extras.length > 0) li.setAttribute('data-opml-extras', JSON.stringify(extras))
  else li.removeAttribute('data-opml-extras')
}

// --- selection helpers ------------------------------------------------------

/** Current selection Range if it lives inside a `.concord-node`, else null. */
export function getConcordRange(): Range | null {
  const sel = window.getSelection()
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0)
    const container = range.startContainer as Element
    const el =
      container.nodeType === Node.ELEMENT_NODE
        ? (container as Element)
        : container.parentElement
    if (el && el.closest('.concord-node')) {
      return range
    }
  }
  return null
}

/** Replace the document selection with `range`. */
export function applyRange(range: Range): void {
  const sel = window.getSelection()
  if (!sel) return
  sel.removeAllRanges()
  sel.addRange(range)
}

/** A selection in a headline's text, in characters from its start. */
export interface TextSelection {
  start: number
  end: number
}

/** The selection inside `field`, or null. */
export function selectionIn(field: Element): TextSelection | null {
  const sel = window.getSelection()
  if (!sel?.rangeCount) return null
  const range = sel.getRangeAt(0)
  if (!field.contains(range.commonAncestorContainer)) return null
  const before = document.createRange()
  before.setStart(field, 0)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  return { start, end: start + range.toString().length }
}

/** The range between two character offsets in `field`. */
export function rangeIn(field: Element, { start, end }: TextSelection): Range {
  const range = document.createRange()
  range.selectNodeContents(field)
  range.collapse(true)
  const texts = document.createTreeWalker(field, NodeFilter.SHOW_TEXT)
  let passed = 0
  while (texts.nextNode()) {
    const text = texts.currentNode as Text
    if (start >= passed && start <= passed + text.length) range.setStart(text, start - passed)
    if (end >= passed && end <= passed + text.length) {
      range.setEnd(text, end - passed)
      break
    }
    passed += text.length
  }
  return range
}

/**
 * What `field` holds on either side of `range`'s end, as HTML. Formatting around
 * that point is closed on the left and opened again on the right.
 */
export function splitHtml(field: Element, range: Range): [string, string] {
  // A browser's trailing <br> would otherwise become the whole of the right side.
  if (field.lastChild?.nodeName === 'BR') field.lastChild.remove()
  field.normalize()
  const right = range.cloneRange()
  right.collapse(false)
  right.setEnd(field, field.childNodes.length)
  // From the edge of an element, step outside it: splitting it there would
  // leave an empty copy behind.
  for (;;) {
    const { startContainer: at, startOffset: offset } = right
    if (at === field) break
    const length = at instanceof Text ? at.length : at.childNodes.length
    if (offset === 0) right.setStartBefore(at)
    else if (offset === length) right.setStartAfter(at)
    else break
  }
  const holder = document.createElement('div')
  holder.append(right.extractContents())
  return [field.innerHTML, holder.innerHTML]
}

/** Put the caret at the end of a contenteditable element's contents. */
export function caretToEnd(el: Element): void {
  const range = document.createRange()
  range.selectNodeContents(el)
  range.collapse(false)
  applyRange(range)
}

/**
 * Keep the browser from changing any text in `el` while `refused()` says so. The
 * caret and the selection stay as they are, so the user can go on once it is over.
 */
export function refuseInput(el: Element, refused: () => boolean): void {
  let undo: (() => void) | null = null
  let composing = false // since before it was refused
  el.addEventListener('compositionstart', () => (composing = !refused()))
  el.addEventListener('compositionend', () => (composing = false))
  el.addEventListener('beforeinput', (e) => {
    undo = null
    if (!refused()) return
    e.preventDefault()
    // An input method changes the text all the same, so take that out afterwards.
    const text = (e.target as Element).closest('.concord-text')
    const selection = text && selectionIn(text)
    if (e.cancelable || !text || !selection) return
    // The browser has selected what was composed so far. That stays, so go after it.
    if (composing) selection.start = selection.end
    const { innerHTML } = text
    undo = () => {
      text.innerHTML = innerHTML
      applyRange(rangeIn(text, selection))
    }
  })
  el.addEventListener('input', (e) => {
    if (!undo) return
    e.stopImmediatePropagation()
    undo()
    undo = null
  })
}
