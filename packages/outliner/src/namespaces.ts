// Writing XML start tags that always parse.
//
// A file with an undeclared prefix or a malformed name cannot be opened again,
// so the whole outline is lost, not just one attribute. Names reach a save from
// anywhere: the file it was loaded from, a paste out of another document, or an
// app calling the attributes API. This is the one place that makes them safe.
import { escapeXmlAttribute } from './util'
import type { OpmlAttributes } from './types'

/** Prefix to namespace URI. The default namespace has the prefix ''. */
export type Namespaces = ReadonlyMap<string, string>

/** The `xmlns` attributes a file had outside its headlines. */
export interface Declarations {
  opml: OpmlAttributes
  head: OpmlAttributes
  body: OpmlAttributes
  /** Those on the elements of `<head>`, by element name. */
  fields: Record<string, OpmlAttributes>
}

export const NO_DECLARATIONS: Declarations = { opml: {}, head: {}, body: {}, fields: {} }

const XML_URI = 'http://www.w3.org/XML/1998/namespace'
const XMLNS_URI = 'http://www.w3.org/2000/xmlns/'

// XML 1.0's NameStartChar and NameChar, without the colon that separates a prefix.
const START =
  'A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF' +
  '\\u200C\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD' +
  '\\u{10000}-\\u{EFFFF}'
const REST = START + '\\-.0-9\\u00B7\\u0300-\\u036F\\u203F\\u2040'
const NAME = `[${START}][${REST}]*`
// The lint rule sees characters that combine; these are the ends of ranges.
/* eslint-disable no-misleading-character-class */
/** A name with its prefix, if it has one, in the first group. */
const QUALIFIED_NAME = new RegExp(`^(?:(${NAME}):)?${NAME}$`, 'u')
const NOT_IN_NAME = new RegExp(`[^${REST}]`, 'gu')
/* eslint-enable no-misleading-character-class */

/** The nearest thing to `name` that needs no namespace and no escaping. */
function plainName(name: string): string {
  const plain = name.replace(NOT_IN_NAME, '_')
  return QUALIFIED_NAME.test(plain) ? plain : '_' + plain
}

/** The prefix an attribute declares, or null if it is not a declaration. */
function declares(name: string): string | null {
  if (name === 'xmlns') return ''
  return name.startsWith('xmlns:') && QUALIFIED_NAME.test(name) ? name.slice(6) : null
}

function mayDeclare(prefix: string, uri: string): boolean {
  if (prefix === 'xml' || uri === XML_URI) return prefix === 'xml' && uri === XML_URI
  if (prefix === 'xmlns' || uri === XMLNS_URI) return false
  return prefix === '' || escapeXmlAttribute(uri) !== ''
}

/** The declarations on an element of a loaded file, as attributes. */
export function declarationsOn(el: Element | null): OpmlAttributes {
  const found: OpmlAttributes = {}
  for (const { name, value } of Array.from(el?.attributes ?? [])) {
    if (declares(name) !== null) found[name] = value
  }
  return found
}

/** What the prefixes of an element's attributes mean, wherever declared. */
export function namespacesUsedBy(el: Element): Record<string, string> {
  const used: Record<string, string> = {}
  for (const { prefix, namespaceURI } of Array.from(el.attributes)) {
    if (prefix && prefix !== 'xmlns' && namespaceURI) used[prefix] = namespaceURI
  }
  return used
}

/**
 * Write a start tag, short of its closing `>`, with every declaration it needs
 * and `scope` does not provide.
 *
 * `known` says what the attributes' prefixes meant where they came from. It
 * outranks `scope`, where the same prefix may mean something else. A prefix that
 * nothing explains gets a placeholder URI. A name XML cannot hold is written with
 * `_` for what it cannot, which keeps the value.
 *
 * Returns the name for the end tag, and the scope the element's children are in.
 */
export function startTag(
  element: string,
  attributes: OpmlAttributes,
  scope: Namespaces = new Map(),
  known: Record<string, string> = {},
): { name: string; xml: string; scope: Namespaces } {
  const inner = new Map(scope)
  const missing = new Map<string, string>()
  const meanings = new Map(Object.entries(known))
  for (const [name, uri] of Object.entries(attributes)) {
    const prefix = declares(name)
    if (prefix !== null && mayDeclare(prefix, uri)) {
      inner.set(prefix, uri)
      meanings.set(prefix, uri)
    }
  }

  /** `name` as it can be written, and what a parser takes it for. */
  const resolve = (name: string): { written: string; id: string } => {
    const match = QUALIFIED_NAME.exec(name)
    if (!match || match[1] === 'xmlns') return { written: plainName(name), id: plainName(name) }
    const prefix = match[1]
    if (!prefix || prefix === 'xml') return { written: name, id: name }
    const uri = meanings.get(prefix) ?? inner.get(prefix) ?? `urn:undeclared-prefix:${prefix}`
    if (inner.get(prefix) !== uri) {
      inner.set(prefix, uri)
      missing.set(prefix, uri)
    }
    return { written: name, id: `${uri} ${name.slice(prefix.length + 1)}` }
  }

  const { written: name } = resolve(element)
  let xml = '<' + name
  const taken = new Set<string>()
  for (const [attribute, value] of Object.entries(attributes)) {
    if (value === undefined) continue
    const prefix = declares(attribute)
    if (prefix !== null && !mayDeclare(prefix, value)) continue
    let { written, id } = prefix === null ? resolve(attribute) : { written: attribute, id: attribute }
    // Two prefixes may mean one namespace, and two names may come out alike.
    while (taken.has(id) || (written !== attribute && written in attributes)) {
      written = id = plainName(written) + '_'
    }
    taken.add(id)
    xml += ` ${written}="${escapeXmlAttribute(value)}"`
  }
  for (const [prefix, uri] of missing) xml += ` xmlns:${prefix}="${escapeXmlAttribute(uri)}"`
  return { name, xml, scope: inner }
}
