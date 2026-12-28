// Outline text is not trusted: it arrives from opened files and pastes. These
// tests pin the two promises made about it in README's "Untrusted outlines" --
// markup outside the allowlist is shown as the text it is, never built, and
// neither outcome changes what gets saved.
//
// jsdom does not compile `onerror=` and friends, so nothing here can observe a
// handler *running*; e2e/sanitize.spec.ts does that in Chromium. What this file
// observes is what the document holds after each way in.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Outliner } from '../src'
import { renderInline } from '../src/markup'
import { KEY, bodyTree, keydown, mount, opml, topTexts } from './helpers'

const HOSTILE = "<img src='x' onerror='window.hit=true' >"

const attr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

/** An outliner whose only headline holds `text`, loaded the way a file is. */
const load = (text: string) => mount(opml(`<outline text="${attr(text)}"/>`))

const headline = (o: Outliner, n = 0) =>
  o.root.querySelectorAll<HTMLElement>('.concord-text')[n]

const elementsIn = (el: Element) =>
  Array.from(el.querySelectorAll('*')).map((e) => e.localName)

/** What a user sees when markup is refused: exactly what they wrote. */
function expectLiteral(el: HTMLElement, text: string) {
  expect(elementsIn(el)).toEqual([])
  expect(el.textContent).toBe(text)
}

describe('rejected markup is shown as text and saved unchanged', () => {
  it.each([
    ['event handler on an image', HOSTILE],
    ['handler with no whitespace before it', '<img src="x"onerror="hit()">'],
    ['slash-separated handler', '<img/onerror=hit() src=x>'],
    ['upper-case handler', '<IMG SRC="x" ONERROR="hit()">'],
    ['handler hidden behind a quoted >', '<img title=">" src="x" onerror="hit()">'],
    ['handler on a link', '<a href="https://x.com" onclick="hit()">go</a>'],
    ['handler on bold', '<b onmouseover="hit()">go</b>'],
    ['style attribute', '<a href="https://x.com" style="position:fixed">go</a>'],
    ['srcset', '<img src="a.png" srcset="b.png 2x">'],
    ['script element', '<script>hit()</script>'],
    ['svg element', '<svg onload="hit()"></svg>'],
    ['iframe', '<iframe src="https://x.com"></iframe>'],
    ['javascript: link', '<a href="javascript:hit()">go</a>'],
    ['mixed-case javascript: link', '<a href="JaVaScRiPt:hit()">go</a>'],
    ['whitespace before the scheme', '<a href=" \tjavascript:hit()">go</a>'],
    ['tab inside the scheme', '<a href="java\tscript:hit()">go</a>'],
    ['vbscript: link', '<a href="vbscript:hit()">go</a>'],
    ['data: link', '<a href="data:text/html,<script>hit()</script>">go</a>'],
    ['blob: link', '<a href="blob:https://x.com/1">go</a>'],
    ['tel: image', '<img src="tel:+15550100">'],
    ['file: link', '<a href="file:///etc/passwd">go</a>'],
    ['javascript: image', '<img src="javascript:hit()">'],
    ['non-image data: image', '<img src="data:text/html,hi">'],
    ['SVG data: image', '<img src="data:image/svg+xml,<svg/>">'],
    ['class the outliner uses itself', '<a href="x" class="concord-node">go</a>'],
    // On a page with no doctype, class selectors ignore case.
    ['the same class in another case', '<a href="x" class="CONCORD-CURSOR">go</a>'],
    ['the selection class in another case', '<a href="x" class="big Selected">go</a>'],
    // Rendering these would drop or corrupt part of what was written.
    ['repeated attribute', '<a href="one" href="two">go</a>'],
    ['double quote inside a value', `<a href="x" title='say "hi"'>go</a>`],
    ['self-closed bold', '<b/>go</b>'],
    // Not markup anyone meant.
    ['unclosed tag', '<b>go'],
    ['stray closing tag', 'go</b>'],
    ['empty element', '<b></b>'],
    ['image with no source', 'the <img> tag'],
    ['trailing break', 'one<br>'],
    ['comparison', 'a < b && c > d'],
  ])('%s', (_name, text) => {
    // A tab in an XML attribute is only a tab if it is written as a reference.
    const o = mount(opml(`<outline text="${attr(text).replace(/\t/g, '&#9;')}"/>`))
    expectLiteral(headline(o), text)
    expect(topTexts(o.toOpml())).toEqual([text])
  })

  it('leaves entities undecoded, so an encoded scheme is a relative URL, not a script', () => {
    const text = '<a href="&#106;avascript:hit()">go</a>'
    const o = load(text)
    expect(headline(o).querySelector('a')?.getAttribute('href')).toBe('&#106;avascript:hit()')
    expect(headline(o).querySelector('a')?.protocol).not.toBe('javascript:')
    expect(topTexts(o.toOpml())).toEqual([text])
  })

  it('refuses one tag without refusing its neighbours', () => {
    const text = '<b>bold</b> <img src="x" onerror="hit()"> <i>it</i>'
    const o = load(text)
    expect(elementsIn(headline(o))).toEqual(['b', 'i'])
    expect(headline(o).textContent).toBe('bold <img src="x" onerror="hit()"> it')
    expect(topTexts(o.toOpml())).toEqual([text])
  })

  it('keeps both halves of misnested tags', () => {
    const text = '<b>1<i>2</b>3</i>'
    const o = load(text)
    expect(headline(o).textContent).toBe('1<i>23</i>')
    expect(topTexts(o.toOpml())).toEqual([text])
  })
})

describe('allowed markup renders and round-trips', () => {
  it.each([
    ['formatting', '<b>a</b> <strong>b</strong> <i>c</i> <em>d</em> <strike>e</strike> <del>f</del>'],
    ['nested formatting', '<b>a <i>b</i></b>'],
    ['http link', '<a href="http://x.com/?a=1&b=2#c">go</a>'],
    ['https link', '<a href="https://x.com" title="t" target="_blank" rel="nofollow" class="u-url">go</a>'],
    ['mailto link', '<a href="mailto:a@x.com">go</a>'],
    ['tel link', '<a href="tel:+15550100">go</a>'],
    ['sms link', '<a href="sms:+15550100?body=hi">go</a>'],
    ['ftp link', '<a href="ftp://x.com/a.txt">go</a>'],
    ['relative link', '<a href="../notes/today.html">go</a>'],
    ['link wrapping an image', '<a href="https://x.com"><img src="a.png"></a>'],
    ['> inside a value', '<a href="x" title="a > b">go</a>'],
    ['image', '<img src="https://x.com/a.png" alt="A" title="t" width="10" height="20" class="left">'],
    ['legacy image layout', '<img src="a.png" border="0" align="right" hspace="5" vspace="5">'],
    ['relative image', '<img src="images/a.png">'],
    ['blob image', '<img src="blob:https://x.com/0b1c">'],
    ['inline raster image', '<img src="data:image/png;base64,iVBORw0KGgo=">'],
  ])('%s', (_name, text) => {
    const o = load(text)
    expect(headline(o).textContent).not.toContain('<')
    expect(headline(o).querySelector('*')).not.toBeNull()
    expect(topTexts(o.toOpml())).toEqual([text])
  })

  it('keeps every attribute of a tag written loosely, normalizing only its quoting', () => {
    const o = load("<IMG SRC=a.png ALT='A b' />")
    const img = headline(o).querySelector('img')!
    expect(img.getAttribute('src')).toBe('a.png')
    expect(img.getAttribute('alt')).toBe('A b')
    expect(topTexts(o.toOpml())).toEqual(['<img src="a.png" alt="A b">'])
  })

  it.each([
    ["<a href=http://example.com/bob's>link</a>", `<a href="http://example.com/bob's">link</a>`],
    ["<img src=a.png alt=Bob's>", `<img src="a.png" alt="Bob's">`],
    [`<a href = 'x' title= "a > b">go</a>`, '<a href="x" title="a > b">go</a>'],
  ])('takes a quote to open a value only straight after the =: %s', (text, saved) => {
    const o = load(text)
    expect(headline(o).textContent).not.toContain('<')
    expect(topTexts(o.toOpml())).toEqual([saved])
  })

  it.each([
    ["x<y, that's <b>important</b>, isn't it ->", 'important'],
    ['<a title="x <b>go</b>', 'go'],
  ])('renders the bold in %s, whatever the stray < before it', (text, bold) => {
    const o = load(text)
    expect(elementsIn(headline(o))).toEqual(['b'])
    expect(headline(o).querySelector('b')!.textContent).toBe(bold)
    expect(topTexts(o.toOpml())).toEqual([text])
  })

  // Each of these makes a scan that starts over at every `<` read to the end of
  // the text every time. Quadratic work takes minutes at this length.
  it.each(['<a " ="', `<a ='"<a ="'`, '<a "', "<a '", '<a =', '<a = ', '<a', '<a x="y" ', '<'])(
    'reads 400,000 characters of %j in one pass',
    (unit) => {
      const text = unit.repeat(400_000 / unit.length)
      const start = performance.now()
      expect(renderInline(text)).not.toMatch(/<[a-z]/)
      expect(performance.now() - start).toBeLessThan(2000)
    },
  )

  it('shows everything as text with render mode off, and saves the same thing', () => {
    const text = '<b>a</b> <img src="a.png">'
    const o = load(text)
    o.setRenderMode(false)
    expectLiteral(headline(o), text)
    expect(topTexts(o.toOpml())).toEqual([text])
  })
})

describe('the <br> a browser leaves at the end of an edited line', () => {
  it.each(['one', 'one\ntwo', '<b>one</b>'])('is not saved with %j', (text) => {
    const o = load('a')
    o.setLineText(text)
    headline(o).append(document.createElement('br'))
    expect(o.getLineText()).toBe(text)
    expect(topTexts(o.toOpml())).toEqual([text])
    expect(o.toText()).toBe(text + '\n')
  })
})

describe('every way text gets in applies the same rule', () => {
  it('setLineText', () => {
    const o = load('a')
    o.setLineText(HOSTILE)
    expectLiteral(headline(o), HOSTILE)
  })

  it('insert', () => {
    const o = load('a')
    const node = o.insert(HOSTILE)
    expectLiteral(headline(o, 1), HOSTILE)
    expect(node.getLineText()).toBe(HOSTILE)
  })

  it('insertXml, on the outline and on a node handle', () => {
    const o = load('a')
    const doc = opml(`<outline text="${attr(HOSTILE)}"/>`)
    o.insertXml(doc)
    o.cursor.insertXml(doc)
    expect(o.root.querySelector('img')).toBeNull()
    expect(o.toText().split(HOSTILE)).toHaveLength(3)
  })

  it('insertText, for each pasted line', () => {
    const o = load('a')
    o.insertText(`${HOSTILE}\n\t${HOSTILE}`)
    expect(o.root.querySelector('img')).toBeNull()
    expect(bodyTree(o.toOpml())[1]).toMatchObject({
      text: HOSTILE,
      children: [{ text: HOSTILE }],
    })
  })

  it('insertText, for the heading line of a Workflowy-style paste', () => {
    const o = load('a')
    o.insertText(`${HOSTILE}\n\n- one\n- <b>two</b>`)
    expect(o.root.querySelector('img')).toBeNull()
    expect(bodyTree(o.toOpml())[1]).toMatchObject({
      text: HOSTILE,
      children: [{ text: 'one' }, { text: '<b>two</b>' }],
    })
    expect(o.root.querySelector('b')?.textContent).toBe('two')
  })

  it('renaming a hoisted headline in the title row', () => {
    const o = mount(opml('<outline text="a"><outline text="a1"/></outline>'))
    o.prefs({ titleRow: true })
    o.hoist()
    const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    field.focus()
    field.textContent = HOSTILE
    field.blur()
    o.deHoist()
    expectLiteral(headline(o), HOSTILE)
  })

  it('the document title, which is never rendered as markup', () => {
    const o = mount(opml('<outline text="a"/>').replace('>t<', `>${attr(HOSTILE)}<`))
    o.prefs({ titleRow: true })
    const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    expectLiteral(field, HOSTILE)
  })
})

describe('insertImage', () => {
  it('inserts an image for an ordinary URL', () => {
    const o = load('a')
    o.insertImage('https://x.com/a.png?b=1&c=2')
    expect(headline(o, 1).querySelector('img')?.getAttribute('src')).toBe(
      'https://x.com/a.png?b=1&c=2',
    )
  })

  it('cannot be broken out of with a quote in the URL', () => {
    const o = load('a')
    o.insertImage('x" onerror="hit()')
    const img = headline(o, 1).querySelector('img')!
    expect(img.getAttributeNames()).toEqual(['src'])
  })

  it('shows the markup, not an image, for a URL that is not allowed', () => {
    const o = load('a')
    o.insertImage('javascript:hit()')
    expectLiteral(headline(o, 1), '<img src="javascript:hit()">')
  })
})

describe('rawHtml is the trusted opt-out', () => {
  it('still builds whatever the host passes', () => {
    const o = mount()
    o.loadOpml(opml('<outline text="&lt;span style=\'color:red\'&gt;x&lt;/span&gt;"/>'), true, true)
    expect(headline(o).querySelector('span')?.style.color).toBe('red')
    o.insert('<u>y</u>', undefined, true)
    expect(headline(o, 1).querySelector('u')?.textContent).toBe('y')
  })
})

describe('runSelection', () => {
  it('can be switched off from opKeystroke, as the README tells hosts to', () => {
    const o = load('1 + 1')
    o.setCallbacks({
      opKeystroke: (event) => {
        if (event.keystroke === 'run-selection') event.captured = true
      },
    })
    o.pasteBin.focus()
    keydown(KEY.slash, { metaKey: true })
    expect(bodyTree(o.toOpml())[0].children).toEqual([])

    o.setCallbacks({})
    keydown(KEY.slash, { metaKey: true })
    expect(bodyTree(o.toOpml())[0].children).toMatchObject([{ text: '2' }])
  })
})

describe('clicking a link', () => {
  afterEach(() => vi.restoreAllMocks())

  /** Put an anchor in the outline without going through the allowlist, as
   *  trusted rawHtml or the browser's own editing can, then click it. */
  function openedBy(href: string): unknown[][] {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const o = mount()
    o.loadOpml(opml('<outline text="&lt;a&gt;go&lt;/a&gt;"/>'), true, true)
    const a = headline(o).querySelector('a')!
    a.setAttribute('href', href)
    a.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    return open.mock.calls
  }

  it.each(['https://x.com/', 'http://x.com/', 'mailto:a@x.com', 'tel:+15550100', 'notes.html'])(
    'opens %s, giving it no handle on this page',
    (href) => {
      expect(openedBy(href)).toEqual([[href, '_blank', 'noopener']])
    },
  )

  it.each([
    'javascript:hit()',
    'JAVASCRIPT:hit()',
    ' \u0001javascript:hit()',
    'java\nscript:hit()',
    'vbscript:hit()',
    'data:text/html,<script>hit()</script>',
    'blob:https://x.com/1',
    'file:///etc/passwd',
  ])('does not open %j', (href) => {
    expect(openedBy(href)).toEqual([])
  })
})
