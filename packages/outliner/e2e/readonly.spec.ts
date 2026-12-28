import { test, expect, type Page } from '@playwright/test'

// An app may turn readonly on and off while the user types, for a sync or a file
// lock. Nothing can be typed in between, and nothing typed is lost on either side.

interface Host {
  loadOpml(x: string): void
  toOpml(): string
  toText(): string
  getTitle(): string
  prefs(p: { readonly?: boolean; titleRow?: boolean }): unknown
  setReadonly(on: boolean): void
  setTextMode(on: boolean): void
  isTextMode(): boolean
  hoist(): boolean
  go(dir: string): boolean
  expandEverything(): void
  redraw(): void
}
type W = { outliner: Host; Outliner: { createOutliner(el: Element): Host } }

const TITLE = '.concord-title-row .concord-text'
const HEADLINE = '.concord-root .concord-text'

/** "plan" with the subs "one" and "two", then "last", under the title "Doc". */
async function open(page: Page, hoisted = false) {
  await page.goto('/e2e/fixtures/title-row.html')
  await page.evaluate((hoisted) => {
    const { outliner } = window as unknown as W
    outliner.loadOpml(
      '<opml version="2.0"><head><title>Doc</title></head><body><outline text="top">' +
        '<outline text="plan"><outline text="one"/><outline text="two"/></outline><outline text="last"/>' +
        '</outline></body></opml>',
    )
    outliner.expandEverything()
    if (hoisted) outliner.hoist()
  }, hoisted)
}

const lock = (page: Page, on: boolean) =>
  page.evaluate((on) => (window as unknown as W).outliner.setReadonly(on), on)
const run = (page: Page, act: (o: Host) => void) =>
  page.evaluate(`(${act.toString()})(window.outliner)`)

/** The title, then every headline. */
const saved = (page: Page) =>
  page.evaluate(() => {
    const { outliner } = window as unknown as W
    const lines = outliner.toText().trim().split(/\s*\n\s*/)
    return [outliner.getTitle(), ...lines].join('|')
  })

/** Put the caret two characters into some text. */
async function caretIn(page: Page, selector: string, text: string) {
  await page.locator(selector).getByText(text, { exact: true }).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
}

/** Where the user types: a headline, a title, or the title of a hoisted headline. */
const PLACES = [
  { where: 'a headline', selector: HEADLINE, text: 'plan', hoisted: false, was: 'Doc|top|plan|one|two|last' },
  { where: 'a hoisted view', selector: HEADLINE, text: 'plan', hoisted: true, was: 'Doc|top|plan|one|two|last' },
  { where: 'the title', selector: TITLE, text: 'Doc', hoisted: false, was: 'Doc|top|plan|one|two|last' },
  { where: 'the title of a hoist', selector: TITLE, text: 'top', hoisted: true, was: 'Doc|top|plan|one|two|last' },
] as const

for (const { where, selector, text, hoisted, was } of PLACES) {
  const typed = (s: string) => was.replace(text, text.slice(0, 2) + s + text.slice(2))

  test.describe(`readonly on and off while typing in ${where}`, () => {
    test.beforeEach(async ({ page }) => {
      await open(page, hoisted)
      await caretIn(page, selector, text)
    })

    test('typing goes on at the same caret', async ({ page }) => {
      await page.keyboard.type('X')
      await lock(page, true)
      await page.keyboard.type('refused')
      await page.keyboard.press('Backspace')
      expect(await saved(page)).toBe(typed('X'))
      await lock(page, false)
      await page.keyboard.type('YZ')
      expect(await saved(page)).toBe(typed('XYZ'))
      await page.keyboard.press('Backspace')
      expect(await saved(page)).toBe(typed('XY'))
    })

    test('however often, and with the same value twice', async ({ page }) => {
      await page.keyboard.type('X')
      for (const letter of 'YZ') {
        for (const on of [true, true, false, false]) await lock(page, on)
        await page.keyboard.type(letter)
      }
      await run(page, (o) => {
        for (let i = 0; i < 3; i++) {
          o.prefs({ readonly: true })
          o.prefs({ titleRow: true })
          o.prefs({ readonly: false })
        }
      })
      await page.keyboard.type('!')
      expect(await saved(page)).toBe(typed('XYZ!'))
    })

    test('what was selected is still selected', async ({ page }) => {
      await page.keyboard.press('Shift+ArrowLeft')
      await lock(page, true)
      await lock(page, false)
      await page.keyboard.type('_')
      expect(await saved(page)).toBe(was.replace(text, text[0] + '_' + text.slice(2)))
    })

    test('a field the user has gone to keeps the caret', async ({ page }) => {
      await page.evaluate(() => document.body.append(document.createElement('input')))
      const input = page.locator('input')
      await lock(page, true)
      await input.click()
      await lock(page, false)
      await expect(input).toBeFocused()
      await page.keyboard.type('X')
      await expect(input).toHaveValue('X')

      await lock(page, true)
      await input.evaluate((el) => el.blur())
      await lock(page, false)
      await expect(page.locator('body')).toBeFocused()
      expect(await saved(page)).toBe(was)
    })

    test('a document loaded meanwhile is not typed into', async ({ page }) => {
      await lock(page, true)
      await run(page, (o) =>
        o.loadOpml('<opml version="2.0"><head><title>New</title></head><body><outline text="new"/></body></opml>'),
      )
      await lock(page, false)
      expect(await page.evaluate(() => (window as unknown as W).outliner.isTextMode())).toBe(false)
      await expect(page.locator(`${TITLE}, ${HEADLINE}`).and(page.locator(':focus'))).toHaveCount(0)
      expect(await saved(page)).toBe('New|new')
    })
  })
}

test.describe('readonly on and off', () => {
  test('after moving to another headline, typing goes there', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.type('refused')
    await lock(page, false)
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plan|oneX|two|last')

    await lock(page, true)
    await page.locator(HEADLINE).getByText('last', { exact: true }).click()
    await lock(page, false)
    await page.keyboard.type('Y')
    expect(await saved(page)).toBe('Doc|top|plan|oneX|two|lastY')

    await lock(page, true)
    await run(page, (o) => o.go('up'))
    await lock(page, false)
    await page.keyboard.type('Z')
    expect(await saved(page)).toBe('Doc|top|planZ|oneX|two|lastY')
  })

  test('a click on the page does not lose the caret', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await page.mouse.click(600, 600)
    await page.keyboard.type('refused')
    await lock(page, false)
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plXan|one|two|last')
  })

  test('a title edit does not take the caret from another field', async ({ page }) => {
    await open(page)
    await page.evaluate(() => document.body.prepend(document.createElement('input')))
    const input = page.locator('body > input')
    await input.click()
    await page.locator(TITLE).click()
    // Ending the title edit sends the caret back to the input it came from.
    await lock(page, true)
    await expect(input).toBeFocused()
    await page.keyboard.type('a')
    await lock(page, false)
    await page.keyboard.type('b')
    await expect(input).toHaveValue('ab')
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
  })

  test('text that comes without a key press is refused too', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await page.keyboard.insertText('\u{1f600}') // an emoji picker or dictation
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
  })

  test('a paste just before it is kept', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+c')
    await page.keyboard.press('End')
    // The outliner reads a paste a moment after the browser has made it.
    await page.evaluate(() =>
      document.addEventListener('paste', () =>
        setTimeout(() => (window as unknown as W).outliner.setReadonly(true)),
      ),
    )
    await page.keyboard.press('ControlOrMeta+v')
    await page.waitForTimeout(50)
    expect(await saved(page)).toBe('Doc|top|planplan|one|two|last')
  })

  test('drawing the outline again meanwhile does not move the caret', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await run(page, (o) => {
      o.redraw()
      o.redraw()
    })
    await lock(page, false)
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plXan|one|two|last')
  })

  test('text mode stays off if the app turned it off meanwhile', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await run(page, (o) => o.setTextMode(false))
    await lock(page, false)
    expect(await page.evaluate(() => (window as unknown as W).outliner.isTextMode())).toBe(false)
    await expect(page.locator(HEADLINE).and(page.locator(':focus'))).toHaveCount(0)
  })

  test('the title is left alone once the user has moved in the outline', async ({ page }) => {
    await open(page)
    await caretIn(page, TITLE, 'Doc')
    await lock(page, true)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowUp')
    await lock(page, false)
    await expect(page.locator(TITLE)).not.toBeFocused()
  })

  test('Esc in the title still goes back to before the edit', async ({ page }) => {
    await open(page)
    await caretIn(page, TITLE, 'Doc')
    await page.keyboard.type('X')
    await lock(page, true)
    await lock(page, false)
    await page.keyboard.type('Y')
    await page.keyboard.press('Escape')
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
    await expect(page.locator(TITLE)).not.toBeFocused()
  })

  test('Tab does not find a headline to type in', async ({ page }) => {
    await open(page)
    await lock(page, true)
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab')
      await page.keyboard.type('X')
    }
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
  })

  test('of one outline or both leaves the caret in the one being typed in', async ({ page }) => {
    await open(page)
    await page.evaluate(() => {
      const w = window as unknown as W & { other: Host }
      const el = document.body.appendChild(document.createElement('div'))
      el.id = 'other'
      w.other = w.Outliner.createOutliner(el)
      w.other.loadOpml('<opml version="2.0"><head/><body><outline text="other"/></body></opml>')
    })
    const both = (first: boolean, second: boolean, on: boolean) =>
      page.evaluate(
        ([first, second, on]) => {
          const w = window as unknown as W & { other: Host }
          if (first) w.outliner.setReadonly(on)
          if (second) w.other.setReadonly(on)
        },
        [first, second, on],
      )
    const other = () => page.evaluate(() => (window as unknown as { other: Host }).other.toText().trim())

    await caretIn(page, HEADLINE, 'plan')
    await caretIn(page, '#other ' + HEADLINE, 'other')
    for (const [first, second] of [[true, false], [false, true], [true, true]]) {
      await both(first, second, true)
      await both(first, second, false)
      await page.keyboard.type('X')
    }
    expect(await other()).toBe('otXXXher')

    // Turned off while the user types in the other one, it does not ask for the caret.
    await both(true, false, true)
    await page.keyboard.type('Y')
    await both(true, false, false)
    await page.keyboard.type('Z')
    expect(await other()).toBe('otXXXYZher')
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
  })
})
