import { test, expect, type Page } from '@playwright/test'

type PageOutliner = {
  outliner: {
    hoist(): boolean
    clearChanged(): boolean
    hasChanged(): boolean
    toOpml(): string
    toText(): string
    save(id: string, url: string): Promise<unknown>
  }
}

/** Put the caret in `a1`, hoisted into `a`, with the `a` of it selected. */
async function selectInHoistedHeadline(page: Page) {
  await page.goto('/e2e/fixtures/title-row.html')
  await page.evaluate(() => (window as unknown as PageOutliner).outliner.hoist())
  const headline = page.locator('.concord-root .concord-text')
  await headline.click()
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  return headline
}

test.describe('saving while the caret is in a hoisted headline', () => {
  for (const changed of [true, false]) {
    test(`save() with ${changed ? 'changes' : 'nothing to save'} leaves the selection alone`, async ({
      page,
    }) => {
      const posts: string[] = []
      await page.route('**/save', async (route) => {
        posts.push(route.request().postData() ?? '')
        await route.fulfill({ json: {} })
      })
      const headline = await selectInHoistedHeadline(page)
      if (changed) {
        await page.keyboard.type('X')
        await page.keyboard.press('Shift+ArrowLeft')
      } else {
        await page.evaluate(() => (window as unknown as PageOutliner).outliner.clearChanged())
      }

      await page.evaluate(() => (window as unknown as PageOutliner).outliner.save('1', '/save'))
      expect(posts).toHaveLength(changed ? 1 : 0)
      await expect(headline).toBeFocused()
      await page.keyboard.type('yz')
      await expect(headline).toHaveText('yz1')
    })
  }

  test('toOpml() and toText() leave the selection alone', async ({ page }) => {
    const headline = await selectInHoistedHeadline(page)
    await page.evaluate(() => {
      const { outliner } = window as unknown as PageOutliner
      outliner.toOpml()
      outliner.toText()
    })
    await page.keyboard.type('yz')
    await expect(headline).toHaveText('yz1')
  })

  test('typing during the request is still unsaved afterwards', async ({ page }) => {
    let answer = () => {}
    const answered = new Promise<void>((resolve) => (answer = resolve))
    await page.route('**/save', async (route) => {
      await answered
      await route.fulfill({ json: {} })
    })
    const headline = await selectInHoistedHeadline(page)
    await page.keyboard.type('X')
    const request = page.waitForRequest('**/save')
    const done = page.evaluate(() =>
      (window as unknown as PageOutliner).outliner.save('1', '/save'),
    )
    await request
    await page.keyboard.type('Y')
    answer()
    await done
    await expect(headline).toHaveText('XY1')
    expect(
      await page.evaluate(() => (window as unknown as PageOutliner).outliner.hasChanged()),
    ).toBe(true)
  })

  const EDITS: Array<[string, (page: Page) => Promise<void>, string]> = [
    ['text from an input method', (page) => page.keyboard.insertText('Y'), 'Y1'],
    ['a cut', (page) => page.keyboard.press('ControlOrMeta+x'), '1'],
  ]
  for (const [name, edit, after] of EDITS) {
    test(`${name} during the request is still unsaved afterwards`, async ({ page }) => {
      let answer = () => {}
      const answered = new Promise<void>((resolve) => (answer = resolve))
      await page.route('**/save', async (route) => {
        await answered
        await route.fulfill({ json: {} })
      })
      const headline = await selectInHoistedHeadline(page)
      await page.keyboard.type('X')
      await page.keyboard.press('Shift+ArrowLeft')
      const request = page.waitForRequest('**/save')
      const done = page.evaluate(() =>
        (window as unknown as PageOutliner).outliner.save('1', '/save'),
      )
      await request
      await edit(page)
      answer()
      await done
      await expect(headline).toHaveText(after)
      expect(
        await page.evaluate(() => (window as unknown as PageOutliner).outliner.hasChanged()),
      ).toBe(true)
    })
  }
})
