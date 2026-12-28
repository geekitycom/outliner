// A file that is not XML must not cost the user the outline that is open.
import { afterEach, describe, it, expect, vi } from 'vitest'
import { RIGHT } from '../src'
import type { Outliner } from '../src'
import { mount, opml } from './helpers'

const good = opml('<outline text="new"/>')
const BROKEN: Array<[string, () => string | Document]> = [
  ['cut off halfway', () => good.slice(0, good.indexOf('</body>'))],
  ['with a stray &', () => opml('<outline text="a & b"/>')],
  ['that is not XML', () => 'Not found'],
  ['that is empty', () => ''],
  [
    'already parsed by the app',
    () => new DOMParser().parseFromString('<opml><body><outline text="x"/>', 'application/xml'),
  ],
]

/** A hoisted outline with an undo step, unsaved changes and an open title-row edit. */
function busy() {
  const o = mount(opml('<outline text="p"><outline text="c"/></outline><outline text="q"/>'))
  o.prefs({ titleRow: true })
  o.setLineText('P')
  o.hoist()
  const field = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
  field.focus()
  const heads: unknown[] = []
  o.setCallbacks({ opHeadChange: (headers) => heads.push(headers) })
  return { o, field, heads }
}

function expectUntouched({ o, field, heads }: ReturnType<typeof busy>): void {
  expect(o.toText()).toBe('P\n\tc\nq\n')
  expect(o.getTitle()).toBe('t')
  expect(heads).toEqual([])
  expect(o.isHoisted()).toBe(true)
  expect(o.hasChanged()).toBe(true)
  expect(document.activeElement).toBe(field)
  field.blur()
  o.undo()
  expect(o.toText()).toBe('p\n\tc\nq\n')
}

describe.each(BROKEN)('a file %s', (_, file) => {
  it('is refused by loadOpml()', () => {
    const before = busy()
    expect(before.o.loadOpml(file())).toBe(false)
    expectUntouched(before)
  })

  it.each([
    ['insertXml()', (o: Outliner) => o.insertXml(file())],
    ['NodeRef.insertXml()', (o: Outliner) => o.cursor.insertXml(file() as string, RIGHT)],
  ])('is refused by %s', (_, insert) => {
    const before = busy()
    expect(insert(before.o)).toBe(false)
    expectUntouched(before)

    before.o.clearChanged()
    insert(before.o)
    expect(before.o.hasChanged()).toBe(false)
  })
})

it('loadOpml() says when it has loaded a file', () => {
  expect(mount().loadOpml(good)).toBe(true)
})

describe('open()', () => {
  afterEach(() => vi.restoreAllMocks())
  const answer = (response: Response | Error) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
    )

  it('loads the file and says so', async () => {
    answer(new Response(good))
    const o = mount(opml('<outline text="old"/>'))
    expect(await o.open('id', '/open')).toBe(true)
    expect(o.toText()).toBe('new\n')
  })

  it.each([
    ['does not parse', new Response('<opml><body><outline text="x"/>')],
    ['is an error page', new Response('<html><body><p>Gone</p></body></html>', { status: 404 })],
    ['never comes', new TypeError('Failed to fetch')],
  ])('leaves the outline alone when the answer %s', async (_, response) => {
    answer(response)
    const before = busy()
    expect(await before.o.open('id', '/open')).toBe(false)
    expectUntouched(before)
  })

  it('still leaves something to type in when there was no outline', async () => {
    answer(new Response('nope'))
    const o = mount()
    expect(await o.open('id', '/open')).toBe(false)
    expect(o.toText()).toBe('\n')
  })
})
