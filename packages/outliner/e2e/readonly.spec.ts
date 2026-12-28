import { test, expect, type Page } from '@playwright/test'

// An app may turn readonly on and off while the user types, for a sync or a file
// lock. Nothing can be typed in between, and nothing typed is lost on either side:
// the caret stays where it is, and what would change the text there is refused.

interface Host {
  loadOpml(x: string): void
  toOpml(): string
  toText(): string
  getTitle(): string
  prefs(p: { readonly?: boolean; titleRow?: boolean }): unknown
  setReadonly(on: boolean): void
  setTextMode(on: boolean): void
  isTextMode(): boolean
  hasChanged(): boolean
  clearChanged(): void
  setCallbacks(c: { opKeystroke?: () => void }): void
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
const run = <T>(page: Page, act: (o: Host) => T): Promise<T> =>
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

/** Keys that would each change an unlocked headline or title. */
const REFUSED = [
  'x', 'Backspace', 'Delete', 'Enter', 'Shift+Enter', 'ControlOrMeta+Enter',
  'ControlOrMeta+x', 'ControlOrMeta+v', 'ControlOrMeta+b', 'ControlOrMeta+i',
  'ControlOrMeta+z', 'ControlOrMeta+Backspace', 'ControlOrMeta+d',
]

/** Type through an input method. */
async function compose(page: Page, steps: string[], result: string) {
  const ime = await page.context().newCDPSession(page)
  for (const text of steps) {
    await ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  }
  await ime.send('Input.insertText', { text: result })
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

    test('no input of any kind changes the text meanwhile', async ({ page }) => {
      await page.keyboard.press('Shift+ArrowLeft')
      await page.keyboard.press('ControlOrMeta+c')
      await lock(page, true)
      await run(page, (o) => o.clearChanged())
      for (const key of REFUSED) {
        if (selector === TITLE && key.endsWith('Enter')) continue // ends the edit: see below
        await page.keyboard.press(key)
      }
      await page.keyboard.insertText('\u{1f600}') // an emoji picker or dictation
      await compose(page, ['k', '\u304b'], '\u304b')
      expect(await saved(page)).toBe(was)
      expect(await run(page, (o) => o.hasChanged())).toBe(false)
      await lock(page, false)
      await page.keyboard.type('_')
      expect(await saved(page)).toBe(was.replace(text, text[0] + '_' + text.slice(2)))
    })

    test('an input method that is composing goes no further', async ({ page }) => {
      const ime = await page.context().newCDPSession(page)
      const composing = (s: string) =>
        ime.send('Input.imeSetComposition', { text: s, selectionStart: s.length, selectionEnd: s.length })
      await composing('k')
      await lock(page, true)
      await composing('\u304b')
      expect(await saved(page)).toBe(typed('k'))
      await ime.send('Input.insertText', { text: '\u304b' })
      expect(await saved(page)).toBe(typed('k'))
      await lock(page, false)
      await page.keyboard.type('X')
      expect(await saved(page)).toBe(typed('kX'))
    })

    test('text dragged in from the page is refused', async ({ page }) => {
      const drop = async () => {
        await page.evaluate(() => {
          const p = document.querySelector('p') ?? document.body.appendChild(document.createElement('p'))
          p.innerHTML = '<span draggable="true">dragged</span>'
          p.ondragstart = (e) => e.dataTransfer!.setData('text/plain', 'dragged')
        })
        await page.locator('p span').dragTo(page.locator(selector).getByText(text))
      }
      await lock(page, true)
      await drop()
      expect(await saved(page)).toBe(was)
      await lock(page, false)
      await drop()
      expect(await saved(page)).toContain('dragged')
    })

    test('selected text can be copied meanwhile', async ({ page }) => {
      await page.keyboard.press('Shift+End')
      await lock(page, true)
      // Not read back from the clipboard, which tests in other workers write to.
      const copied = page.evaluate(
        () => new Promise((done) => addEventListener('copy', () => done(String(getSelection())), { once: true })),
      )
      await page.keyboard.press('ControlOrMeta+c')
      expect(await copied).toBe(text.slice(2))
    })

    test('the window can be left and come back to', async ({ page }) => {
      await lock(page, true)
      // Leaving a window blurs the field that stays its active element.
      await page.evaluate(() => {
        const el = document.activeElement!
        for (const [type, bubbles] of [['blur', false], ['focusout', true], ['focus', false], ['focusin', true]] as const)
          el.dispatchEvent(new FocusEvent(type, { bubbles }))
      })
      await lock(page, false)
      await page.keyboard.type('X')
      expect(await saved(page)).toBe(typed('X'))
    })

    test('a document loaded meanwhile keeps its text', async ({ page }) => {
      await lock(page, true)
      await run(page, (o) =>
        o.loadOpml('<opml version="2.0"><head><title>New</title></head><body><outline text="new"/></body></opml>'),
      )
      await lock(page, false)
      expect(await saved(page)).toBe('New|new')
      if (selector === TITLE) return
      await page.keyboard.type('XY')
      await page.keyboard.press('Backspace')
      expect(await saved(page)).toBe('New|newX')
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

  test('a paste that the app hears first is kept', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+c')
    await page.keyboard.press('End')
    await run(page, (o) => {
      document.addEventListener('paste', () => {
        o.setReadonly(true)
        setTimeout(() => o.setReadonly(false), 30)
      })
    })
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(() => saved(page)).toBe('Doc|top|planplan|one|two|last')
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

  test('Enter, Esc or a click in the outline ends a title edit meanwhile, and keeps it', async ({ page }) => {
    const title = page.locator(TITLE)
    for (const leave of ['Enter', 'Escape', 'click']) {
      await open(page)
      await caretIn(page, TITLE, 'Doc')
      await page.keyboard.type('X')
      await lock(page, true)
      if (leave === 'click') await page.locator(HEADLINE).getByText('last', { exact: true }).click()
      else await page.keyboard.press(leave)
      await expect(title).not.toBeFocused()
      await expect(title).toHaveAttribute('contenteditable', 'false')
      await lock(page, false)
      await expect(title).not.toBeFocused()
      await expect(title).toHaveAttribute('contenteditable', 'true')
      expect(await saved(page)).toBe('DoXc|top|plan|one|two|last')
    }
  })

  test('a click on a headline takes the typing there from another field', async ({ page }) => {
    await open(page)
    await page.evaluate(() => document.body.prepend(document.createElement('input')))
    await caretIn(page, HEADLINE, 'plan')
    await page.locator('body > input').click()
    await lock(page, true)
    await page.locator(HEADLINE).getByText('plan', { exact: true }).click()
    await lock(page, false)
    await page.keyboard.press('End')
    await page.keyboard.type('X')
    await expect(page.locator('body > input')).toHaveValue('')
    expect(await saved(page)).toBe('Doc|top|planX|one|two|last')
  })

  test('formatting chosen for the next text still applies', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'last')
    await page.keyboard.press('End')
    await page.keyboard.press('ControlOrMeta+b')
    await lock(page, true)
    await lock(page, false)
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last<b>X</b>')
  })

  test('turned on by a listener that hears the typing first, the change still counts', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await run(page, (o) => {
      o.clearChanged()
      document.addEventListener('input', () => o.setReadonly(true), true)
    })
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plXan|one|two|last')
    expect(await run(page, (o) => o.hasChanged())).toBe(true)
  })

  test('turned on by opKeystroke, the key does nothing', async ({ page }) => {
    for (const key of ['q', 'Backspace', 'Enter', 'ControlOrMeta+b']) {
      await open(page)
      await run(page, (o) => {
        o.setTextMode(false)
        o.clearChanged()
        o.setCallbacks({ opKeystroke: () => o.setReadonly(true) })
      })
      await page.keyboard.press(key)
      expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
      expect(await run(page, (o) => o.hasChanged())).toBe(false)
    }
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

  test('text that comes when nothing has the caret is refused', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await run(page, (o) => {
      o.redraw()
      o.setTextMode(false)
    })
    await page.evaluate(() => (document.activeElement as HTMLElement).blur())
    await lock(page, true)
    await page.keyboard.insertText('\u{1f600}')
    expect(await saved(page)).toBe('Doc|top|plan|one|two|last')
  })

  test('Tab while typing does not take the typing to another headline', async ({ page }) => {
    await open(page)
    await caretIn(page, HEADLINE, 'plan')
    await lock(page, true)
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await lock(page, false)
    await page.keyboard.type('X')
    expect(await saved(page)).toBe('Doc|top|plXan|one|two|last')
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
