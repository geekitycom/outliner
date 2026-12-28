// Reading XML that comes from outside, and holding on to the parts of it that the
// outliner has no use for. They are not the outliner's to throw away: other
// programs put them there, so the next save writes them back.
import type { OpmlAttributes } from './types'

/**
 * Whether a browser put an error in `doc` instead of throwing. Gecko returns nothing
 * but the error. Blink and WebKit put it first in the root element, before what they
 * read, and start it with a heading. A file may hold an element of that name itself.
 */
function failedToParse({ documentElement: root }: Document): boolean {
  if (root.namespaceURI === 'http://www.mozilla.org/newlayout/xml/parsererror.xml') return true
  const first = root.firstElementChild
  return (
    first?.localName === 'parsererror' &&
    first.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
    first.firstElementChild?.localName === 'h3'
  )
}

/**
 * Whether this is an outline: OPML, a `<body>` that holds headlines, or an empty `<body>`
 * on its own. A web page has a `<body>` too, and so do other formats.
 */
function holdsOutline(doc: Document): boolean {
  const root = doc.documentElement.localName
  if (root === 'opml') return true
  const body = doc.querySelector('body')
  if (!body) return false
  if (Array.from(body.children).some((el) => el.tagName.toLowerCase() === 'outline')) return true
  return root === 'body' && body.children.length === 0 && !body.textContent?.trim()
}

/** Parse `xml`, or return null if it is not well-formed or not an outline. An app that
 *  did its own parsing may hand over a document with an error in it. */
export function parseOpml(xml: string | Document): Document | null {
  const doc = typeof xml === 'string' ? new DOMParser().parseFromString(xml, 'application/xml') : xml
  return doc.documentElement && !failedToParse(doc) && holdsOutline(doc) ? doc : null
}

/** An element, comment, processing instruction or text that the outliner does not
 *  use, and how many of the things around it that it does use come first. */
export interface Extra {
  after: number
  xml: string
}

/** An element of `<head>` that `getHeaders()` has the text of. */
export interface HeadField {
  attributes: OpmlAttributes
  /** What it holds, if that is more than text, and the text that stands for it. */
  content?: { text: string; xml: string }
}

/** What a loaded file had around its headlines, for the next save. */
export interface Envelope {
  opml: OpmlAttributes
  head: OpmlAttributes
  body: OpmlAttributes
  fields: ReadonlyMap<string, HeadField>
  extras: Record<'file' | 'opml' | 'head' | 'body', Extra[]>
}

export const EMPTY_ENVELOPE: Envelope = {
  opml: {},
  head: {},
  body: {},
  fields: new Map(),
  extras: { file: [], opml: [], head: [], body: [] },
}

export function attributesOf(el: Element | null | undefined): OpmlAttributes {
  return Object.fromEntries(Array.from(el?.attributes ?? [], (a) => [a.name, a.value]))
}

/** The nodes as XML that stands on its own, with the namespaces it needs. */
function toXml(nodes: Iterable<Node>): string {
  const serializer = new XMLSerializer()
  // A bare \r is read back as \n.
  const write = (node: Node) => serializer.serializeToString(node).replace(/\r/g, '&#13;')
  return Array.from(nodes, (node) => {
    const xml = write(node)
    if (node.nodeType !== Node.ELEMENT_NODE) return xml
    // Reading it back moves the namespaces to the front, where they will stay.
    return write(new DOMParser().parseFromString(xml, 'application/xml').documentElement)
  }).join('')
}

/** What `el` holds, for `<head>`. */
export function headField(el: Element): HeadField {
  const plain = Array.from(el.childNodes).every((node) => node instanceof Text)
  return {
    attributes: attributesOf(el),
    content: plain ? undefined : { text: el.textContent ?? '', xml: toXml(el.childNodes) },
  }
}

/**
 * The children of `parent` that the outliner does not use. `used` are the ones it
 * does, in the order they will be saved in. `ignored` are ones not to be kept.
 */
export function extrasIn(
  parent: Node,
  used: ReadonlyArray<Node | null | undefined>,
  ignored: ReadonlySet<Node> = new Set(),
): Extra[] {
  const places = new Map(used.map((node, i) => [node, i + 1]))
  const extras: Extra[] = []
  let after = 0
  for (const child of Array.from(parent.childNodes)) {
    const place = places.get(child)
    if (place !== undefined) after = Math.max(after, place)
    else if (!ignored.has(child)) {
      const xml = toXml([child]).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '')
      if (xml) extras.push({ after, xml })
    }
  }
  return extras
}

/** Join `lines`, with the extras put back where they were among them. */
export function withExtras(lines: string[], extras: Extra[], indent: string): string {
  let xml = ''
  let next = 0
  for (let i = 0; i <= lines.length; i++) {
    while (next < extras.length && (extras[next].after <= i || i === lines.length)) {
      xml += indent + extras[next++].xml + '\n'
    }
    xml += lines[i] ?? ''
  }
  return xml
}
