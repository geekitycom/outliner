import { test, expect, type Page } from '@playwright/test'

/** Read the outline structure from the page's window.outliner.toOpml(). */
async function structure(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as { outliner: { toOpml(): string } }
    const doc = new DOMParser().parseFromString(w.outliner.toOpml(), 'application/xml')
    const tops = Array.from(doc.querySelectorAll('body > outline'))
    const kids = tops[0]
      ? Array.from(tops[0].children).filter(
          (c) => c.tagName.toLowerCase() === 'outline',
        )
      : []
    return {
      top: tops.map((o) => o.getAttribute('text') ?? ''),
      firstChildren: kids.map((o) => o.getAttribute('text') ?? ''),
    }
  })
}

test.describe('editing (global build)', () => {
  test('type, Return inserts a sibling, Tab nests it', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('End')
    await page.keyboard.type('X') // "a" -> "aX"
    await page.keyboard.press('Enter') // new sibling
    await page.keyboard.type('child')
    await page.keyboard.press('Tab') // demote under previous

    const s = await structure(page)
    expect(s.top).toEqual(['aX'])
    expect(s.firstChildren).toEqual(['child'])
  })

  test('Ctrl-B applies bold via execCommand (needs a real browser)', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('Control+a') // select the headline text
    await page.keyboard.press('Control+b') // bold
    const html = await page.locator('.concord-text').first().innerHTML()
    // execCommand wraps the selection in markup (<b>/<strong>/styled span)
    expect(html).toContain('<')
  })

  test('Cmd-Return inside a link splits the link in two', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.evaluate(() =>
      (window as unknown as { outliner: { setLineText(t: string): void } }).outliner.setLineText(
        '<b><a href="/x?a=1&b=2">link</a></b> tail',
      ),
    )
    // Past the end of the text, so the click opens no link.
    const { width, height } = (await page.locator('.concord-text').first().boundingBox())!
    await page.locator('.concord-text').first().click({ position: { x: width - 2, y: height / 2 } })
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ControlOrMeta+Enter')

    expect((await structure(page)).top).toEqual([
      '<b><a href="/x?a=1&b=2">li</a></b>',
      '<b><a href="/x?a=1&b=2">nk</a></b> tail',
    ])
  })

  /** Load one headline, "a", and select it by its bullet. */
  async function selectHeadline(page: Page) {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-wrapper .node-icon').first().click()
  }

  test('Home, End and other keys that type nothing keep a selected headline', async ({ page }) => {
    await selectHeadline(page)
    for (const key of ['Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Escape', 'F2', 'Shift', 'Alt']) {
      await page.keyboard.press(key)
      expect((await structure(page)).top, key).toEqual(['a'])
    }
    await page.keyboard.type('new')
    expect((await structure(page)).top).toEqual(['new'])
  })

  test('an input method replaces a selected headline only once it writes something', async ({ page }) => {
    await selectHeadline(page)
    const ime = await page.context().newCDPSession(page)
    await ime.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Process',
      windowsVirtualKeyCode: 229,
    })
    expect((await structure(page)).top).toEqual(['a'])
    await ime.send('Input.imeSetComposition', { text: '\u306b', selectionStart: 1, selectionEnd: 1 })
    await ime.send('Input.insertText', { text: '\u65e5\u672c' })
    expect((await structure(page)).top).toEqual(['\u65e5\u672c'])
    await page.keyboard.press('ControlOrMeta+z')
    expect((await structure(page)).top).toEqual(['a'])
  })

  test('every way of changing text marks the outline changed, and moving about does not', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    type W = { outliner: { setLineText(t: string): void; clearChanged(): void; hasChanged(): boolean } }
    const reset = () =>
      page.evaluate(() => {
        const { outliner } = window as unknown as W
        outliner.setLineText('one two')
        outliner.clearChanged()
      })
    const changed = () => page.evaluate(() => (window as unknown as W).outliner.hasChanged())
    await page.locator('.concord-text').first().click()

    for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'Shift+ArrowLeft', 'Escape']) {
      await reset()
      await page.keyboard.press(key)
      expect(await changed(), key).toBe(false)
    }
    for (const key of ['Backspace', 'Delete', 'ControlOrMeta+x', 'x']) {
      await reset()
      await page.keyboard.press('ControlOrMeta+a')
      expect(await changed(), 'selecting').toBe(false)
      await page.keyboard.press(key)
      expect(await changed(), key).toBe(true)
    }
    await reset()
    await page.keyboard.press('End')
    await page.keyboard.insertText('\u{1f600}') // an emoji picker or dictation: no key press
    expect(await changed()).toBe(true)
  })

  test('moving the caret does not use up the undo', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('End')
    await page.keyboard.type('bc')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ControlOrMeta+z')
    expect((await structure(page)).top).toEqual(['abc'])
  })

  /** Put the caret after "he" in the one headline, "hello", typed there. */
  async function caretInHello(page: Page) {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('Backspace')
    await page.keyboard.type('hello')
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
  }

  for (const [edit, press, after] of [
    ['a split', ['ControlOrMeta+Enter'], 'heZllo'],
    ['a new headline', ['Enter'], 'heZllo'],
    ['bold', ['Shift+ArrowRight', 'ControlOrMeta+b'], 'heZlo'], // over the selected "l"
    ['a cut', ['Shift+ArrowRight', 'ControlOrMeta+x'], 'heZlo'],
  ] as const) {
    test(`typing goes on where the caret was after undoing ${edit}`, async ({ page }) => {
      await caretInHello(page)
      for (const key of press) await page.keyboard.press(key)
      await page.keyboard.press('ControlOrMeta+z')
      expect((await structure(page)).top).toEqual(['hello'])
      await page.keyboard.type('Z')
      expect((await structure(page)).top).toEqual([after])
    })
  }

  test('typing over a selected headline works after undoing a delete', async ({ page }) => {
    await selectHeadline(page)
    await page.keyboard.press('Backspace')
    await page.keyboard.press('ControlOrMeta+z')
    expect((await structure(page)).top).toEqual(['a'])
    await page.keyboard.type('new')
    expect((await structure(page)).top).toEqual(['new'])
  })

  test('a key that deletes nothing leaves the last undo and the changed flag alone', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    type W = { outliner: { clearChanged(): void; hasChanged(): boolean } }
    const changed = () => page.evaluate(() => (window as unknown as W).outliner.hasChanged())
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('ControlOrMeta+Enter') // "a" and an empty headline
    await page.evaluate(() => (window as unknown as W).outliner.clearChanged())
    await page.keyboard.press('Home')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('ArrowUp')
    expect(await changed()).toBe(false)
    await page.keyboard.press('ControlOrMeta+z')
    expect((await structure(page)).top).toEqual(['a'])
  })

  test('pasting after undoing a paste pastes in one place', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.locator('.concord-text').first().click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('ControlOrMeta+c')
    const paste = async () => {
      await page.keyboard.press('ControlOrMeta+v')
      await page.waitForTimeout(50) // the outliner reads the paste a moment later
    }
    await page.keyboard.press('End')
    await paste()
    expect((await structure(page)).top).toEqual(['aa'])
    await page.keyboard.press('ControlOrMeta+z')
    expect((await structure(page)).top).toEqual(['a'])
    await page.keyboard.press('Enter')
    await paste()
    expect((await structure(page)).top).toEqual(['a', 'a'])
  })

  test('a click on another headline moves the typing there', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.evaluate(() =>
      (window as unknown as { outliner: { insertText(t: string): void } }).outliner.insertText(
        'bbbb\ncccc',
      ),
    )
    const text = (i: number) => page.locator('.concord-root .concord-text').nth(i)
    /** Click at the very start or end of a headline's text. */
    const click = async (i: number, where: 'start' | 'end') => {
      const box = (await text(i).boundingBox())!
      await text(i).click({ position: { x: where === 'start' ? 1 : box.width - 2, y: box.height / 2 } })
    }
    await click(1, 'end')
    await page.keyboard.type('1')
    await click(2, 'end')
    await page.keyboard.type('2')
    await click(1, 'start') // not where the caret was left
    await page.keyboard.type('3')
    expect((await structure(page)).top).toEqual(['a', '3bbbb1', 'cccc2'])
  })

  // The caret stays between the same two characters, whether the markup around it
  // is on screen or not.
  for (const hoisted of [false, true]) {
    test(`a render toggle while typing keeps the edit and the caret${hoisted ? ', hoisted' : ''}`, async ({
      page,
    }) => {
      await page.goto('/e2e/fixtures/demo.html')
      await page.evaluate((hoisted) => {
        const { outliner } = window as unknown as {
          outliner: { loadOpml(x: string): void; hoist(): void }
        }
        const line = '<outline text="a &lt;b&gt;bold&lt;/b&gt; &amp;amp; c"/>'
        outliner.loadOpml(
          `<opml version="2.0"><head/><body>${hoisted ? `<outline text="p">${line}</outline>` : line}</body></opml>`,
        )
        if (hoisted) outliner.hoist()
      }, hoisted)
      const saved = async () => {
        const { top, firstChildren } = await structure(page)
        return hoisted ? firstChildren : top
      }
      const text = page.locator('.concord-root .concord-text')
      await text.click()
      await page.keyboard.press('Home')
      for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')

      await page.keyboard.press('ControlOrMeta+Backquote') // show the markup
      await expect(text).toBeFocused()
      await page.keyboard.type('1')
      expect(await saved()).toEqual(['a <b>bo1ld</b> &amp; c'])

      await page.keyboard.press('ControlOrMeta+Backquote') // and hide it
      await page.keyboard.type('2')
      expect(await saved()).toEqual(['a <b>bo12ld</b> &amp; c'])

      await page.keyboard.press('Shift+ArrowLeft')
      await page.keyboard.press('Shift+ArrowLeft')
      await page.keyboard.press('ControlOrMeta+Backquote')
      await page.keyboard.type('3') // over what was selected
      expect(await saved()).toEqual(['a <b>bo3ld</b> &amp; c'])

      for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft') // inside <b>
      await page.keyboard.press('ControlOrMeta+Backquote')
      await page.keyboard.type('4')
      expect(await saved()).toHaveLength(1)
      expect((await saved())[0].replace('4', '')).toEqual('a <b>bo3ld</b> &amp; c')
    })
  }

  test('readonly blocks editing but keeps the text', async ({ page }) => {
    await page.goto('/e2e/fixtures/demo.html')
    await page.evaluate(() =>
      (window as unknown as { outliner: { setReadonly(b: boolean): void } }).outliner.setReadonly(true),
    )
    await page.locator('.concord-text').first().click()
    await page.keyboard.type('ZZZ')
    expect(await page.locator('.concord-text').first().textContent()).toBe('a')
  })
})
