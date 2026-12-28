// A file can hold more than the outliner understands. Saving must write it back.
import { describe, it, expect } from 'vitest'
import { DOWN, RIGHT } from '../src'
import type { Outliner } from '../src'
import { mount, opml, keydown, KEY } from './helpers'

/** What a save writes, without the lines that are different every time. */
const saved = (o: Outliner) =>
  o.toOpml().replace(/\t*<(dateModified|expansionState|lastCursor)\b.*\n/g, '')

function setCursorTo(o: Outliner, text: string): void {
  const all = Array.from(o.root.querySelectorAll<HTMLLIElement>('.concord-node'))
  o.op.setCursor(all.find((li) => li.querySelector('.concord-text')?.textContent === text)!)
}

/** `body` as it is saved, on one line. */
const body = (o: Outliner) => /<body.*<\/body>/s.exec(saved(o))![0].replace(/\n\s*/g, '')

// In the layout toOpml() uses, so that nothing about it should change.
const RICH = `<?xml version="1.0"?>
<!-- made by hand -->
<?xml-stylesheet href="opml.xsl"?>
<opml version="2.0" xmlns:x="urn:x" x:build="7" lang="en">
	<!-- about the file -->
	<x:meta>
  kept <b>as is</b>
</x:meta>
	<head profile="p">
		<!-- first -->
		<title x:lang="en">Doc</title>
		<ownerName role="a">Ann</ownerName>
		<!-- between -->
		<ownerName role="b">Bob <x:nick>B</x:nick></ownerName>
		<x:empty a="1"/>
		<description/>
	</head>
	<x:middle/>
	<body class="wide" x:id="b">
		<x:first/>
		<outline text="p">
			<x:note>one</x:note>
			<outline text="c1"/>
			<x:note>two</x:note>
			<outline text="c2">
				<x:deep><outline text="not ours"/></x:deep>
				</outline>
			loose text
			</outline>
		<!-- between headlines -->
		<outline text="q"/>
		<x:last/>
	</body>
	<x:tail/>
</opml>
<!-- the end -->
`

describe('what the outliner does not understand', () => {
  it('is saved where it was', () => {
    const o = mount(RICH)
    // An empty field is written with an end tag, as it always was.
    const expected = RICH.replace('<description/>', '<description></description>').replace(
      '<x:empty a="1"/>',
      '<x:empty a="1"></x:empty>',
    )
    const once = saved(o)
    // Namespaces are repeated on what is copied out of the file.
    expect(once.replace(/(<x:\w+[^>]*?) xmlns:x="urn:x"/g, '$1')).toBe(expected)
    o.loadOpml(once)
    expect(saved(o)).toBe(once)
  })

  it('does not show up in the outline or in getHeaders()', () => {
    const o = mount(RICH)
    expect(o.toText()).toBe('p\n\tc1\n\tc2\nq\n')
    expect(o.getHeaders()).toEqual({
      title: 'Doc',
      ownerName: 'Bob B',
      'x:empty': '',
      description: '',
    })
  })

  it('does not carry over into the next file', () => {
    const o = mount(RICH)
    o.loadOpml(opml('<outline text="a"/>'))
    expect(saved(o)).toBe(saved(mount(opml('<outline text="a"/>'))))
  })

  it('survives a redraw, hoisted or not', () => {
    const o = mount(RICH)
    const before = saved(o)
    o.setRenderMode(false)
    expect(saved(o)).toBe(before)
    o.hoist()
    o.redraw()
    expect(saved(o)).toBe(before)
  })

  it('is where it was when an undo goes back past a redraw', () => {
    const o = mount(RICH)
    const before = saved(o)
    o.wipe()
    o.setRenderMode(false)
    o.undo()
    expect(saved(o)).toBe(before)
  })
})

describe('in <head>', () => {
  it('a field that is set again keeps its attributes, and the others are left alone', () => {
    const o = mount(RICH)
    o.setHeaders({ ownerName: 'Cy' })
    o.setTitle('New')
    expect(saved(o)).toContain('<title x:lang="en">New</title>')
    expect(saved(o)).toContain('<ownerName role="a">Ann</ownerName>')
    expect(saved(o)).toContain('<ownerName role="b">Cy</ownerName>')
  })

  it('a field that is set to what it was keeps its elements', () => {
    const o = mount(RICH)
    const before = saved(o)
    o.setHeaders(o.getHeaders())
    expect(saved(o)).toBe(before)
  })

  it('a second title does not replace the first', () => {
    const o = mount('<opml version="2.0"><head><title>1</title><title>2</title></head><body/></opml>')
    expect(o.getTitle()).toBe('1')
    o.loadOpml(o.toOpml())
    expect(o.getTitle()).toBe('1')
    expect(saved(o).match(/<title>\d/g)).toEqual(['<title>1', '<title>2'])
  })

  it('a title found outside <head> is not saved twice', () => {
    const o = mount('<opml version="2.0"><title>T</title><body><outline text="a"/></body></opml>')
    expect(o.getTitle()).toBe('T')
    expect(saved(o).match(/<title>/g)).toHaveLength(1)
  })

  it('computed fields inside other elements are not taken for the real ones', () => {
    const o = mount(
      '<opml version="2.0"><old><expansionState>1</expansionState><title>no</title></old>' +
        '<head><title>yes</title><expansionState></expansionState></head>' +
        '<body><outline text="a"><outline text="b"/></outline></body></opml>',
    )
    expect(o.getTitle()).toBe('yes')
    expect(o.subsExpanded()).toBe(false)
  })
})

describe('inside a headline', () => {
  const NOTE = '<n>1</n>'
  const file = opml(
    `<outline text="p"><outline text="a">${NOTE}</outline><outline text="b"/></outline><outline text="q"/>`,
  )

  it('moves with it', () => {
    const o = mount(file)
    setCursorTo(o, 'p')
    o.expand()
    setCursorTo(o, 'a')
    o.reorg(DOWN)
    setCursorTo(o, 'p')
    o.promote()
    expect(body(o)).toBe(
      `<body><outline text="p"/><outline text="b"/><outline text="a">${NOTE}</outline><outline text="q"/></body>`,
    )
  })

  it('stays with it while hoisted, and through an undo', () => {
    const o = mount(file)
    const before = body(o)
    o.hoist()
    expect(body(o)).toBe(before)
    setCursorTo(o, 'a')
    o.deleteLine()
    expect(body(o)).not.toContain(NOTE)
    o.undo()
    expect(body(o)).toBe(before)
    o.deHoist()
    expect(body(o)).toBe(before)
  })

  it('is copied and pasted with it', () => {
    const o = mount(opml(`<outline text="a">${NOTE}</outline>`))
    o.copy()
    o.paste()
    expect(body(o)).toBe(`<body>${`<outline text="a">${NOTE}</outline>`.repeat(2)}</body>`)
    expect(o.cursorToOpml()).toContain(NOTE)
  })

  it('is inserted with it', () => {
    const o = mount(opml('<outline text="z"/>'))
    o.insertXml(opml(`<outline text="a">${NOTE}</outline>`), DOWN)
    o.cursor.insertXml(opml(`<outline text="b">${NOTE}</outline>`), RIGHT)
    expect(body(o).split(NOTE)).toHaveLength(3)
  })

  it('stays when its subs are deleted', () => {
    const o = mount(opml(`<outline text="a"><outline text="b"/>${NOTE}</outline>`))
    o.deleteSubs()
    expect(body(o)).toBe(`<body><outline text="a">${NOTE}</outline></body>`)
  })

  it('stays when the headline is joined to the one above it', () => {
    const o = mount(opml(`<outline text="a"><n>0</n></outline><outline text="b">${NOTE}</outline>`))
    o.pasteBin.focus()
    o.go(DOWN)
    keydown(KEY.backspace, { metaKey: true })
    expect(body(o)).toBe(`<body><outline text="ab"><n>0</n>${NOTE}</outline></body>`)
  })
})
