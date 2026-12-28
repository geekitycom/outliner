// Reading XML that comes from outside.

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
  const failed = PARSER_ERROR.some((ns) => doc.getElementsByTagNameNS(ns, 'parsererror').length > 0)
  return failed ? null : doc
}
