// Reading XML that comes from outside, and holding on to the parts of it that the
// outliner has no use for. They are not the outliner's to throw away: other
// programs put them there, so the next save writes them back.
import type { OpmlAttributes } from './types'

/** Where browsers put the error for a file that is not XML: Gecko, then the rest. */
const PARSER_ERROR = [
  'http://www.mozilla.org/newlayout/xml/parsererror.xml',
  'http://www.w3.org/1999/xhtml',
]

/**
 * Parse `xml`, or return null if it is not well-formed. A browser does not throw:
 * it returns what it read before the mistake, with an error element in it. An app
 * that did its own parsing may hand over a document like that.
 */
export function parseXml(xml: string | Document): Document | null {
  const doc = typeof xml === 'string' ? new DOMParser().parseFromString(xml, 'application/xml') : xml
  if (!doc.documentElement) return null
  const failed = PARSER_ERROR.some((ns) => doc.getElementsByTagNameNS(ns, 'parsererror').length > 0)
  return failed ? null : doc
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
  return Array.from(nodes, (node) => serializer.serializeToString(node)).join('')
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
