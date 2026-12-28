// Undo puts back the whole document as it was before the last edit, along with
// the hoist, mode and caret of that moment. It must hold however the view has
// changed since: nothing twice, nothing missing.
import { describe, it, expect } from 'vitest'
import { DOWN, RIGHT } from '../src'
import type { Outliner } from '../src'
import { mount, opml, bodyTree, keydown, KEY } from './helpers'

const NESTED = opml(
  '<outline text="p"><outline text="c1"><outline text="g"/></outline><outline text="c2"/></outline><outline text="q"/>',
)

/** The document as indented text, whatever part of it is in view. */
const text = (o: Outliner) => o.toText().trimEnd().split('\n').map((l) => l.replace(/\t/g, '-'))

/** The headlines at the top of the view. */
const view = (o: Outliner) =>
  Array.from(o.root.children, (li) => li.querySelector('.concord-text')!.textContent)

function setCursorTo(o: Outliner, headline: string): void {
  const all = Array.from(o.root.querySelectorAll<HTMLLIElement>('.concord-node'))
  o.op.setCursor(all.find((li) => li.querySelector('.concord-text')!.textContent === headline)!)
}

const BEFORE = ['p', '-c1', '--g', '-c2', 'q']

describe('undo across a change of hoist', () => {
  it('of an edit made before hoisting goes back to where it was made', () => {
    const o = mount(NESTED)
    o.setLineText('P')
    o.hoist()
    expect(o.undo()).toBe(true)
    expect(text(o)).toEqual(BEFORE)
    expect(o.isHoisted()).toBe(false)

    // Undo is its own redo, and that goes for the view as well.
    o.undo()
    expect(text(o)).toEqual(['P', '-c1', '--g', '-c2', 'q'])
    expect(view(o)).toEqual(['c1', 'c2'])
    o.deHoist()
    expect(text(o)).toEqual(['P', '-c1', '--g', '-c2', 'q'])
  })

  it('of an edit made while hoisted, once de-hoisted', () => {
    const o = mount(NESTED)
    o.hoist()
    o.insert('new', DOWN)
    o.deHoist()
    expect(text(o)).toEqual(['p', '-c1', '--g', '-new', '-c2', 'q'])
    o.undo()
    expect(text(o)).toEqual(BEFORE)
    expect(o.hoistDepth()).toBe(1)
    expect(view(o)).toEqual(['c1', 'c2'])
    o.deHoistAll()
    expect(text(o)).toEqual(BEFORE)
    expect(view(o)).toEqual(['p', 'q'])
  })

  it('of an edit made one hoist further out', () => {
    const o = mount(NESTED)
    o.hoist()
    o.setLineText('C1')
    o.hoist()
    expect(view(o)).toEqual(['g'])
    o.undo()
    expect(view(o)).toEqual(['c1', 'c2'])
    o.undo()
    expect(view(o)).toEqual(['g'])
    o.deHoistAll()
    expect(text(o)).toEqual(['p', '-C1', '--g', '-c2', 'q'])
  })

  it('does not take the title of the hoisted headline back with an earlier edit', () => {
    const o = mount(NESTED)
    o.prefs({ titleRow: true })
    o.hoist()
    o.setLineText('C1')
    const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    field.focus()
    field.textContent = 'P'
    field.blur()
    expect(text(o)).toEqual(['P', '-C1', '--g', '-c2', 'q'])
    o.undo()
    expect(text(o)).toEqual(['p', '-C1', '--g', '-c2', 'q'])
  })

  it('keeps a title still being typed when it undoes', () => {
    const o = mount(NESTED)
    o.prefs({ titleRow: true })
    o.hoist()
    o.setLineText('C1')
    const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    field.focus()
    field.textContent = 'P'
    o.undo()
    o.undo()
    expect(text(o)).toEqual(['P', '-C1', '--g', '-c2', 'q'])
    field.blur()
    expect(text(o)).toEqual(['P', '-C1', '--g', '-c2', 'q'])
  })
})

// Undo puts copies in place of the headlines on the page. An edit open in the title
// row has to follow the headline it is renaming, or what is typed next is lost.
describe('undo while the title row is being edited', () => {
  /** NESTED, hoisted into `p`, with the caret in the title row. */
  function renaming() {
    const o = mount(NESTED)
    o.prefs({ titleRow: true })
    o.hoist()
    const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    const type = (value: string) => {
      field.focus()
      field.textContent = value
    }
    return { o, field, type }
  }

  it('takes back what was typed, and saves what is typed next', () => {
    const { o, field, type } = renaming()
    type('P')
    o.undo()
    expect(document.activeElement).toBe(field)
    expect(field.textContent).toBe('p')
    type('P2')
    expect(text(o)).toEqual(['P2', '-c1', '--g', '-c2', 'q'])
    type('P3')
    field.blur()
    expect(text(o)).toEqual(['P3', '-c1', '--g', '-c2', 'q'])
    o.undo()
    expect(text(o)).toEqual(BEFORE)
  })

  it('puts it back again when that is undone', () => {
    const { o, field, type } = renaming()
    type('P')
    o.undo()
    o.undo()
    expect(field.textContent).toBe('P')
    type('P2')
    field.blur()
    expect(text(o)).toEqual(['P2', '-c1', '--g', '-c2', 'q'])
  })

  it.each([
    ['de-hoisted', (o: Outliner) => o.deHoist()],
    ['hoisted further', (o: Outliner) => o.hoist()],
    ['moved', (o: Outliner) => (o.deHoist(), o.reorg(DOWN))],
    ['redrawn', (o: Outliner) => o.setRenderMode(false)],
  ])('follows the headline when it was %s in the meantime', (_, change) => {
    const { o, field, type } = renaming()
    type('P')
    change(o)
    type('P1')
    o.undo()
    type('P2')
    field.blur()
    expect(text(o)).toContain('P2')
    expect(text(o)).toHaveLength(BEFORE.length)
    expect(text(o)).not.toContain('p')
    o.deHoistAll()
    expect(field.textContent).toBe('t')
  })

  it('leaves an edit of the document title alone', () => {
    const { o, field, type } = renaming()
    o.deHoist()
    o.setLineText('changed')
    type('Title')
    o.undo()
    expect(document.activeElement).toBe(field)
    type('Title 2')
    field.blur()
    expect(o.getTitle()).toBe('Title 2')
    expect(text(o)).toEqual(BEFORE)
  })

  it('ends the edit if there was no such headline before', () => {
    const { o, field } = renaming()
    o.deHoist()
    o.insertXml(opml('<outline text="new"><outline text="sub"/></outline>'), DOWN)
    setCursorTo(o, 'new')
    o.hoist()
    field.focus()
    o.undo()
    expect(document.activeElement).not.toBe(field)
    expect(text(o)).toEqual(BEFORE)
  })
})

describe('hoisted, the rest of the document is safe', () => {
  it('when the last headline in view is deleted', () => {
    const o = mount(opml('<outline text="p"><outline text="c"/></outline><outline text="q"/>'))
    o.hoist()
    o.deleteLine()
    expect(view(o)).toEqual([''])
    expect(o.hoistDepth()).toBe(1)
    expect(text(o)).toEqual(['p', '-', 'q'])
    o.undo()
    expect(text(o)).toEqual(['p', '-c', 'q'])
  })

  it('when the outline is wiped and that is undone', () => {
    const o = mount(NESTED)
    o.hoist()
    o.wipe()
    expect(text(o)).toEqual([''])
    o.undo()
    expect(text(o)).toEqual(BEFORE)
  })

  it('when an app inserts under the hoisted headline', () => {
    const o = mount(NESTED)
    const p = o.cursor
    o.hoist()
    p.insertXml(opml('<outline text="late"/>'), RIGHT)
    expect(text(o)).toEqual(['p', '-c1', '--g', '-c2', '-late', 'q'])
    o.deHoist()
    expect(text(o)).toEqual(['p', '-c1', '--g', '-c2', '-late', 'q'])
  })
})

describe('one undo reverts one command', () => {
  it('joining a headline to the one above', () => {
    const o = mount(opml('<outline text="a"/><outline text="b"/>'))
    o.pasteBin.focus()
    o.go(DOWN)
    keydown(KEY.backspace, { metaKey: true })
    expect(text(o)).toEqual(['ab'])
    o.undo()
    expect(text(o)).toEqual(['a', 'b'])
  })

  it('running a headline that has subs', () => {
    const o = mount(opml('<outline text="1+1"><outline text="kept"/></outline>'))
    o.runSelection()
    expect(text(o)).toEqual(['1+1', '-2'])
    o.undo()
    expect(text(o)).toEqual(['1+1', '-kept'])
  })
})

describe('undo and the changed flag', () => {
  it('leaves the outline unchanged when only the display was different', () => {
    const o = mount(opml('<outline text="a"/><outline text="b"/>'))
    o.setTextMode(true)
    o.op.saveState()
    o.root.querySelector('.concord-node')!.classList.add('dirty')
    setCursorTo(o, 'b')
    o.setTextMode(false)
    o.clearChanged()
    expect(o.undo()).toBe(true)
    expect(o.hasChanged()).toBe(false)
  })

  it('leaves it unchanged when what is expanded is out of sight, so not saved', () => {
    const o = mount(NESTED)
    o.hoist()
    o.op.saveState()
    o.expand() // c1, inside p, which is collapsed
    const saved = o.toOpml()
    o.clearChanged()
    o.undo()
    expect(o.toOpml()).toBe(saved)
    expect(o.hasChanged()).toBe(false)
  })

  it('marks it changed when a headline comes back expanded', () => {
    const o = mount(NESTED)
    o.op.saveState()
    o.expand()
    o.clearChanged()
    o.undo()
    expect(o.hasChanged()).toBe(true)
  })
})

it('undo does not reach into the document that was open before', () => {
  const o = mount(opml('<outline text="first"/>'))
  o.setLineText('edited')
  o.loadOpml(opml('<outline text="second"/>'))
  expect(o.undo()).toBe(false)
  expect(bodyTree(o.toOpml()).map((n) => n.text)).toEqual(['second'])
})

it('setLineText marks the outline changed', () => {
  const o = mount(opml('<outline text="a"/>'))
  o.clearChanged()
  o.setLineText('b')
  expect(o.hasChanged()).toBe(true)
})

describe('undo of a comment', () => {
  it.each([
    ['Cmd-\\', (o: Outliner) => (o.pasteBin.focus(), keydown(KEY.backslash, { metaKey: true }))],
    ['toggleComment()', (o: Outliner) => o.toggleComment()],
    ['makeComment()', (o: Outliner) => o.makeComment()],
  ])('made with %s leaves the edit before it', (_, comment) => {
    const o = mount(opml('<outline text="a"/>'))
    o.setLineText('edited')
    comment(o)
    expect(o.isComment()).toBe(true)
    o.undo()
    expect(text(o)).toEqual(['edited'])
    expect(o.isComment()).toBe(false)
    o.undo()
    expect(o.isComment()).toBe(true)
  })

  it('taken away puts it back', () => {
    const o = mount(opml('<outline text="a" isComment="true"/>'))
    o.setLineText('edited')
    o.unComment()
    o.undo()
    expect(text(o)).toEqual(['edited'])
    expect(o.isComment()).toBe(true)
  })

  it('leaves the edit before a makeComment() that had nothing to do', () => {
    const o = mount(opml('<outline text="a" isComment="true"/>'))
    o.setLineText('edited')
    o.makeComment()
    o.undo()
    expect(text(o)).toEqual(['a'])
  })
})
