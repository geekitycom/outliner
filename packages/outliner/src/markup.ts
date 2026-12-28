// The one place that decides which markup in a headline is rendered.
//
// Headline text is not trusted: it comes from opened files and pastes. A tag is
// rendered only if everything about it is on the lists below; otherwise the tag
// stays in the headline as the text it is. It is never stripped or trimmed to
// fit, because the outline is saved from the live DOM -- whatever is dropped on
// the way in is gone from the user's file on the next save.
//
// The decision is made on a tag the browser has already parsed, not on the
// source string, so there is no second opinion about what a tag says for a
// handler or a scheme to hide in.

const PRESENTATION = ['class', 'title']
/** `border` through `vspace` are how outlines of Concord's era laid images out. */
const IMAGE_LAYOUT = ['width', 'height', 'border', 'align', 'hspace', 'vspace']

const RENDERED_TAGS = new Map<string, readonly string[]>([
  ['b', []],
  ['strong', []],
  ['i', []],
  ['em', []],
  ['strike', []],
  ['del', []],
  ['a', ['href', 'target', 'rel', ...PRESENTATION]],
  ['img', ['src', 'alt', ...IMAGE_LAYOUT, ...PRESENTATION]],
])

/** Classes the outliner finds its own elements by. A link in a document that
 *  claimed to be `concord-cursor` would become the cursor. Case is ignored, as
 *  class selectors ignore it on a page with no doctype. */
const OWN_CLASS =
  /(^|\s)(concord|node-icon|selected|selection-toolbar|editing|dirty|paste|draggable|drop-|dropdown-menu)/i

const LINK_SCHEMES = ['http:', 'https:', 'mailto:', 'tel:', 'sms:', 'ftp:']
/** `blob:` is for images alone: an image never runs script, but a blob opened
 *  as a page runs with the privileges of the page that made it. */
const IMAGE_SCHEMES = ['http:', 'https:', 'blob:']

/** Raster formats only: SVG is the one image format that is also a document
 *  able to carry script. `<img>` would not run it, but nothing here should
 *  depend on where the URL is opened next. */
const RASTER_DATA = /^image\/(png|jpe?g|gif|webp|avif|bmp)[;,]/i

/** Parse HTML without its images loading or its handlers running, which a
 *  detached element of the live document does not prevent. */
export function parseInert(html: string): DocumentFragment {
  const template = document.createElement('template')
  template.innerHTML = html
  return template.content
}

/** Whether a link may point at, or an image load from, `value`. The URL parser
 *  does the reading, so case, whitespace and control characters cannot disguise
 *  a scheme. Relative URLs are allowed; the base only exists to resolve them. */
export function isAllowedUrl(use: 'link' | 'image', value: string): boolean {
  let url: URL
  try {
    url = new URL(value, 'https://relative.invalid/')
  } catch {
    return false
  }
  if (use === 'link') return LINK_SCHEMES.includes(url.protocol)
  if (url.protocol === 'data:') return RASTER_DATA.test(url.pathname)
  return IMAGE_SCHEMES.includes(url.protocol)
}

/** Make `url` safe to save inside a double-quoted attribute (see below). */
export function encodeQuotes(url: string): string {
  return url.replace(/"/g, '%22')
}

function isAllowedAttribute(name: string, value: string): boolean {
  // Headlines are saved with entities decoded, so this could not be written
  // back inside the double quotes the DOM serializes attributes with.
  if (value.includes('"')) return false
  if (name === 'href') return isAllowedUrl('link', value)
  if (name === 'src') return isAllowedUrl('image', value)
  if (name === 'class') return !OWN_CLASS.test(value)
  return true
}

/** The element for a single start tag, or null if it must stay text. */
function parseTag(source: string): Element | null {
  // Entities in a headline are not decoded anywhere else, so not here either.
  const parsed = parseInert(source.replace(/&/g, '&amp;'))
  const el = parsed.firstElementChild
  const allowed = el && RENDERED_TAGS.get(el.localName)
  if (!allowed || parsed.childNodes.length !== 1) return null

  const attributes = Array.from(el.attributes)
  if (!attributes.every((a) => allowed.includes(a.name) && isAllowedAttribute(a.name, a.value))) {
    return null
  }

  const isImage = el.localName === 'img'
  if (isImage && !el.hasAttribute('src')) return null

  // Did the parser keep all of it? It drops a repeated attribute, for one.
  const letters = (s: string) => s.replace(/[\s"'=]/g, '').toLowerCase()
  const kept = letters(el.localName + attributes.map((a) => a.name + a.value).join(''))
  const written = letters(source.slice(1, -1))
  return written === kept || (isImage && written === kept + '/') ? el : null
}

const CLOSING_TAG = /<\/([a-z]+)>/iy
/** What an opening tag is made of after its `<`: an `=` with its value, or a run
 *  of anything else. Only a quote straight after the `=` opens a quoted value,
 *  the one place a tag may hold a `>`; a quote anywhere else is a character
 *  like any other. */
const TAG_PART = /[^<>=]+|=[ \t\n\f\r]*(?:"[^"]*"|'[^']*'|(?![ \t\n\f\r"'])[^ \t\n\f\r<>]*)/y

/**
 * The tags in `source`, with the name of each closing one. This only finds
 * where a tag ends; `parseTag` decides what it means.
 *
 * `read` is what keeps this linear. A scan that finds no `>` starts again at the
 * next `<`, and once it reaches a point an earlier scan passed through, it can
 * only fail the way that one did.
 */
function* findTags(source: string): Generator<{ at: number; tag: string; closing?: string }> {
  const read = new Set<number>()
  let at = source.indexOf('<')
  while (at >= 0) {
    let next = at + 1
    CLOSING_TAG.lastIndex = at
    const closing = CLOSING_TAG.exec(source)
    if (closing) {
      yield { at, tag: closing[0], closing: closing[1].toLowerCase() }
      next = CLOSING_TAG.lastIndex
    } else if (/[a-z]/i.test(source.charAt(next))) {
      let end = next
      while (source[end] !== '>' && !read.has(end)) {
        read.add(end)
        TAG_PART.lastIndex = end
        if (!TAG_PART.test(source)) break
        end = TAG_PART.lastIndex
      }
      if (source[end] === '>') {
        next = end + 1
        yield { at, tag: source.slice(at, next) }
      }
    }
    at = source.indexOf('<', next)
  }
}

/**
 * Turn a headline's text into HTML that is safe to assign to `innerHTML`.
 *
 * A tag that is not allowed, not closed, empty, or already open around itself
 * is left as visible text.
 */
export function renderInline(source: string): string {
  const out: Array<string | Element> = []
  const open: Array<{ el: Element; at: number }> = []
  let end = 0

  for (const { at, tag, closing } of findTags(source)) {
    if (at > end) out.push(source.slice(end, at))
    end = at + tag.length

    if (closing) {
      const i = open.findIndex(({ el }) => el.localName === closing)
      const opener = open[i]
      if (opener && opener.at < out.length - 1) {
        for (const part of out.splice(opener.at + 1)) opener.el.append(part)
        out[opener.at] = opener.el
      } else {
        out.push(tag)
      }
      // Anything opened since was never closed, and is already in `out` as text.
      if (opener) open.length = i
      continue
    }

    const el = parseTag(tag)
    if (el?.localName === 'img') {
      out.push(el)
      continue
    }
    if (el && !open.some((o) => o.el.localName === el.localName)) {
      open.push({ el, at: out.length })
    }
    out.push(tag)
  }
  out.push(source.slice(end))

  const template = document.createElement('template')
  for (const part of out) template.content.append(part)
  return template.innerHTML
}
