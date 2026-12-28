// A prefixed name needs a declaration in scope, or the saved file cannot be
// parsed at all. jsdom's parser, like the browsers', refuses such a file.
import { describe, it, expect } from 'vitest'
import { RIGHT } from '../src'
import type { Outliner } from '../src'
import { mount, opml } from './helpers'

const DC = 'http://purl.org/dc/elements/1.1/'

function parse(xml: string): Document {
  const doc = new DOMParser().parseFromString(xml, 'application/xml')
  expect(doc.querySelector('parsererror')?.textContent).toBeUndefined()
  return doc
}

/** Attributes by namespace, which is what a prefix means. */
function outlines(xml: string) {
  return Array.from(parse(xml).querySelectorAll('outline')).map((el) =>
    Object.fromEntries(
      Array.from(el.attributes)
        .filter((a) => a.namespaceURI !== 'http://www.w3.org/2000/xmlns/')
        .map((a) => [a.namespaceURI ? `{${a.namespaceURI}}${a.localName}` : a.name, a.value]),
    ),
  )
}

const body = (xml: string) => xml.slice(xml.indexOf('<body'))

function setCursorTo(o: Outliner, text: string): void {
  const all = Array.from(o.root.querySelectorAll<HTMLLIElement>('.concord-node'))
  o.op.setCursor(all.find((li) => li.querySelector('.concord-text')?.textContent === text)!)
}

describe('namespaces in a file', () => {
  it('declared on <opml>, <head> and <body> are saved where they were', () => {
    const o = mount(
      '<opml version="2.0" xmlns="http://opml.org/spec2" xmlns:x="urn:x">' +
        '<head xmlns:h="urn:h"><title>t</title></head>' +
        '<body xmlns:y="urn:y"><outline text="a" x:foo="1" y:bar="2"/></body></opml>',
    )
    const saved = o.toOpml()
    expect(saved).toContain('<opml version="2.0" xmlns="http://opml.org/spec2" xmlns:x="urn:x">')
    expect(saved).toContain('<head xmlns:h="urn:h">')
    expect(saved).toContain('<body xmlns:y="urn:y">')
    expect(saved).toContain('<outline text="a" x:foo="1" y:bar="2"/>')
    expect(outlines(saved)).toEqual([{ text: 'a', '{urn:x}foo': '1', '{urn:y}bar': '2' }])
  })

  it('declared on a headline follow what uses them when it moves away', () => {
    const o = mount(
      opml('<outline text="p" xmlns:x="urn:x"><outline text="c" x:foo="1"/></outline>'),
    )
    expect(body(o.toOpml())).toContain('<outline text="c" x:foo="1"/>')

    setCursorTo(o, 'p')
    o.promote()

    expect(outlines(o.toOpml())).toEqual([{ text: 'p' }, { text: 'c', '{urn:x}foo': '1' }])
  })

  it('keep the meaning of a prefix the file declares twice', () => {
    const o = mount(
      '<opml version="2.0" xmlns:x="urn:outer"><head/><body>' +
        '<outline text="p" xmlns:x="urn:inner" x:a="1"><outline text="c" x:a="2"/></outline>' +
        '<outline text="q" x:a="3"/></body></opml>',
    )
    const attributes = [
      { text: 'p', '{urn:inner}a': '1' },
      { text: 'c', '{urn:inner}a': '2' },
      { text: 'q', '{urn:outer}a': '3' },
    ]
    expect(outlines(o.toOpml())).toEqual(attributes)
    setCursorTo(o, 'p')
    o.promote()
    expect(outlines(o.toOpml())).toEqual(attributes)
  })

  it('do not carry over into the next file', () => {
    const o = mount('<opml version="2.0" xmlns:x="urn:x"><head/><body><outline text="a"/></body></opml>')
    o.loadOpml(opml('<outline text="b"/>'))
    expect(o.toOpml()).not.toContain('xmlns')
  })

  it('survive a render mode toggle', () => {
    const o = mount(
      '<opml version="2.0" xmlns:x="urn:x"><head/><body><outline text="a" x:foo="1"/></body></opml>',
    )
    o.setRenderMode(false)
    expect(outlines(o.toOpml())).toEqual([{ text: 'a', '{urn:x}foo': '1' }])
  })

  it('are saved for elements in <head>, wherever they are declared', () => {
    const o = mount(
      `<opml version="2.0" xmlns:dc="${DC}"><head><x:title xmlns:x="urn:x">no</x:title>` +
        '<title>yes</title><dc:creator>me</dc:creator></head><body><outline text="a"/></body></opml>',
    )
    expect(o.getTitle()).toBe('yes')
    const head = parse(o.toOpml()).querySelector('head')!
    expect(head.getElementsByTagNameNS(DC, 'creator')[0].textContent).toBe('me')
    expect(head.getElementsByTagNameNS('urn:x', 'title')[0].textContent).toBe('no')
    expect(o.getHeaders()).toEqual({ title: 'yes', 'x:title': 'no', 'dc:creator': 'me' })
  })
})

describe('namespaces between documents', () => {
  const source =
    '<opml version="2.0" xmlns:x="urn:x"><head/><body><outline text="a" x:foo="1"/></body></opml>'

  it('go along with a headline that is pasted', () => {
    const from = mount(source)
    const to = mount('<opml version="2.0" xmlns:x="urn:other"><head/><body><outline text="b" x:foo="2"/></body></opml>')
    from.copy()
    to.state.clipboard = from.state.clipboard
    to.paste()
    expect(outlines(to.toOpml())).toEqual([
      { text: 'b', '{urn:other}foo': '2' },
      { text: 'a', '{urn:x}foo': '1' },
    ])
  })

  it('go along with inserted OPML, from either insertXml', () => {
    const o = mount(opml('<outline text="b"/>'))
    o.cursor.insertXml(source, RIGHT)
    o.insertXml(source)
    const a = { text: 'a', '{urn:x}foo': '1' }
    expect(outlines(o.toOpml())).toEqual([{ text: 'b' }, a, a])
  })

  it('are declared in the OPML of a single headline', () => {
    const o = mount(source)
    o.cursor.attributes.setOne('x:bar', '2')
    expect(outlines(o.cursorToOpml())).toEqual([
      { text: 'a', '{urn:x}foo': '1', '{urn:x}bar': '2' },
    ])
  })
})

describe('names set through the API', () => {
  it('use the declaration the file has for their prefix', () => {
    const o = mount('<opml version="2.0" xmlns:x="urn:x"><head/><body><outline text="a"/></body></opml>')
    o.cursor.attributes.setOne('x:foo', '1')
    o.setHeaders({ 'x:bar': '2' })
    const saved = o.toOpml()
    expect(body(saved)).toContain('<outline text="a" x:foo="1"/>')
    expect(outlines(saved)).toEqual([{ text: 'a', '{urn:x}foo': '1' }])
    expect(parse(saved).getElementsByTagNameNS('urn:x', 'bar')[0].textContent).toBe('2')
  })

  it('still make a file that opens when nothing declares their prefix', () => {
    const o = mount(opml('<outline text="a"/>'))
    o.cursor.attributes.setOne('x:foo', '1')
    o.setHeaders({ 'dc:creator': 'me' })
    const saved = o.toOpml()
    parse(saved)

    o.loadOpml(saved)
    expect(o.cursor.attributes.getOne('x:foo')).toBe('1')
    expect(o.getHeaders()['dc:creator']).toBe('me')
    // Settled: the next save says the same.
    expect(body(o.toOpml())).toBe(body(saved))
  })

  it.each([
    'my note', '1st', '', ':', 'a:', ':a', 'a:b:c', 'a:1', 'a"b', 'a>b', 'a=b', '-x', '\u0000',
    'xmlns:a:b', 'xmlns:', 'xmlns:1', '\ud800', '\u00d7',
  ])('keep their value, and a file that opens, when they are no XML name: %j', (name) => {
    const o = mount(opml('<outline text="a"/>'))
    o.cursor.attributes.setOne(name, 'kept')
    o.setHeaders({ [name]: 'kept' })
    const doc = parse(o.toOpml())
    expect(Array.from(doc.querySelector('outline')!.attributes, (a) => a.value)).toContain('kept')
    expect(Array.from(doc.querySelector('head')!.children, (c) => c.textContent)).toContain('kept')
  })

  it('never write one attribute twice', () => {
    const o = mount(
      '<opml version="2.0" xmlns:a="urn:same" xmlns:b="urn:same"><head/><body><outline text="t"/></body></opml>',
    )
    o.cursor.attributes.setGroup({ 'my note': '1', 'my=note': '2', my_note: '3', 'a:x': '4', 'b:x': '5' })
    const saved = outlines(o.toOpml())[0]
    expect(Object.values(saved).sort()).toEqual(['1', '2', '3', '4', '5', 't'])
    expect(saved).toMatchObject({ my_note: '3', '{urn:same}x': '4' })
  })

  it.each([
    ['xmlns:x', ''],
    ['xmlns:x', '\u0000'],
    ['xmlns:xmlns', 'urn:x'],
    ['xmlns:xml', 'urn:x'],
    ['xmlns:x', 'http://www.w3.org/XML/1998/namespace'],
    ['xmlns:x', 'http://www.w3.org/2000/xmlns/'],
    ['xmlns', 'http://www.w3.org/2000/xmlns/'],
  ])('leave out a declaration XML forbids: %s=%j', (name, value) => {
    const o = mount(opml('<outline text="a"/>'))
    o.cursor.attributes.setGroup({ [name]: value, 'x:foo': '1' })
    const doc = parse(o.toOpml())
    expect(doc.querySelector('outline')!.getAttribute('x:foo')).toBe('1')
  })

  it('may use the xml prefix, which needs no declaration', () => {
    const o = mount(opml('<outline text="a" xml:lang="en"/>'))
    expect(body(o.toOpml())).toContain('<outline text="a" xml:lang="en"/>')
  })
})

it('an ordinary file is saved exactly as before', () => {
  const o = mount(
    opml('<outline text="a &amp; b" type="rss" xmlUrl="u?a=1&amp;b=2"><outline text="c" my-x.1="&#9;"/></outline>'),
  )
  o.setHeaders({ ownerName: 'A <b>' })
  const saved = o.toOpml().replace(/<dateModified>[^<]*/, '<dateModified>')
  expect(saved).toBe(`<?xml version="1.0"?>
<opml version="2.0">
	<head>
		<title>t</title>
		<ownerName>A &lt;b&gt;</ownerName>
		<dateModified></dateModified>
		<expansionState></expansionState>
		<lastCursor>0</lastCursor>
	</head>
	<body>
		<outline text="a &amp; b" type="rss" xmlUrl="u?a=1&amp;b=2">
			<outline text="c" my-x.1="&#9;"/>
			</outline>
	</body>
</opml>
`)
})
