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
  })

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
