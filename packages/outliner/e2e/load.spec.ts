import { test, expect } from '@playwright/test'

// What only a real browser's XML parser and serializer can show: each has its own way
// to report an error, and its own order for attributes.

type W = { outliner: { loadOpml(x: string | Document): boolean; toOpml(): string; toText(): string } }

const ERROR = '<parsererror xmlns="http://www.w3.org/1999/xhtml">log</parsererror>'

test.beforeEach(({ page }) => page.goto('/e2e/fixtures/demo.html').then(() => {}))

for (const parsed of [false, true]) {
  const load = `loadOpml(${parsed ? 'Document' : 'string'})`
  const file = (body: string) => `<opml version="2.0"><head/>${body}</opml>`

  for (const [what, xml] of [
    ['cut off', '<opml version="2.0"><head/><body><outline text="new"/>'],
    ['with a stray &', file('<body><outline text="a & b"/></body>')],
    ['with an error in it and an element of that name', file(`<body>${ERROR}<outline text="a & b"/></body>`)],
    ['with nothing in it', ''],
  ]) {
    test(`${load} refuses a file ${what}`, async ({ page }) => {
      expect(
        await page.evaluate(
          ([xml, parsed]) => {
            const { outliner } = window as unknown as W
            const doc = new DOMParser().parseFromString(xml as string, 'application/xml')
            return [outliner.loadOpml(parsed ? doc : (xml as string)), outliner.toText()]
          },
          [xml, parsed],
        ),
      ).toEqual([false, 'a\n'])
    })
  }

  for (const [where, xml] of [
    ['in a headline', file(`<body><outline text="new">${ERROR}</outline></body>`)],
    ['first in the file', `<opml version="2.0">${ERROR}<head/><body><outline text="new"/></body></opml>`],
  ]) {
    test(`${load} takes a file with a <parsererror> of its own ${where}`, async ({ page }) => {
      const [ok, text, saved] = await page.evaluate(
        ([xml, parsed]) => {
          const { outliner } = window as unknown as W
          const doc = new DOMParser().parseFromString(xml as string, 'application/xml')
          return [outliner.loadOpml(parsed ? doc : (xml as string)), outliner.toText(), outliner.toOpml()]
        },
        [xml, parsed],
      )
      expect([ok, text]).toEqual([true, 'new\n'])
      expect(saved).toContain(ERROR)
    })
  }
}

test('saving again changes nothing in what the outliner does not understand', async ({ page }) => {
  const [first, second] = await page.evaluate(() => {
    const { outliner } = window as unknown as W
    const save = () => outliner.toOpml().replace(/<dateModified>.*/, '')
    outliner.loadOpml(
      '<opml version="2.0" xmlns:y="urn:b"><head><f>1<y:g b="2" y:a="1"/>c&#13;d</f></head><body>' +
        '<outline text="a"><data id="1" y:a="2"/><n v="a&#13;b">c&#13;d<m y:b="1"/></n><!-- c --></outline>' +
        '</body></opml>',
    )
    const first = save()
    outliner.loadOpml(first)
    return [first, save()]
  })
  expect(second).toBe(first)
  expect(first).toContain('>c&#13;d<')
})
