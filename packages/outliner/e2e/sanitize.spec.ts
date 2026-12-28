import { test, expect, type Page } from '@playwright/test'

type Host = {
  outliner: {
    loadOpml(x: string, setFocus?: boolean, rawHtml?: boolean): void
    toOpml(): string
    setLineText(t: string): boolean
    getLineText(): string | null
    insert(t: string): unknown
    insertText(t: string): void
    insertImage(url: string): void
    setTextMode(on: boolean): void
    link(url: string): void
  }
}

// jsdom never compiles an `onerror=` attribute, so whether a handler *runs* can
// only be answered here. test/sanitize.test.ts covers the rule itself, case by
// case; this file proves the rule holds in a browser, one test per way in.
const HOSTILE = [
  `<img src='x' onerror='hit("spec")' >`,
  `<img src="x"onerror="hit('unspaced')">`,
  `<img/onerror=hit('slash') src=x>`,
  `<img title=">" src="x" onerror="hit('quoted')">`,
  `<IMG SRC=x ONERROR=hit('upper')>`,
  `<a href="x" onfocus="hit('focus')" autofocus tabindex="0">a</a>`,
  `<svg onload="hit('svg')"></svg>`,
]

async function open(page: Page) {
  await page.goto('/e2e/fixtures/demo.html')
  await page.evaluate(() => {
    const hits: string[] = []
    Object.assign(window, { hits, hit: (name: string) => hits.push(name) })
  })
}

/** What has run, once a deliberately broken image added *after* everything
 *  under test has reported its own error -- so theirs would have fired too. */
async function hits(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    for (let i = 0; i < 3; i++) {
      await new Promise((done) => {
        const img = new Image()
        img.onerror = done
        img.src = 'x?' + i
      })
    }
    return (window as unknown as { hits: string[] }).hits
  })
}

const load = (page: Page, texts: string[], raw = false) =>
  page.evaluate(
    ([texts, raw]) => {
      const body = document.implementation.createDocument(null, 'opml')
      const root = body.documentElement.appendChild(body.createElement('body'))
      for (const t of texts) {
        root.appendChild(body.createElement('outline')).setAttribute('text', t)
      }
      ;(window as unknown as Host).outliner.loadOpml(
        new XMLSerializer().serializeToString(body),
        true,
        raw,
      )
    },
    [texts, raw] as const,
  )

test.describe('untrusted outline content', () => {
  test('the harness does see a handler run when HTML is trusted', async ({ page }) => {
    await open(page)
    await load(page, [HOSTILE[0]], true)
    expect(await hits(page)).toContain('spec')
  })

  test('opening a file runs nothing, shows the markup, and saves it back', async ({ page }) => {
    await open(page)
    await load(page, HOSTILE)
    expect(await hits(page)).toEqual([])
    await expect(page.locator('.concord-text')).toHaveText(HOSTILE)
    const saved = await page.evaluate(() => {
      const xml = (window as unknown as Host).outliner.toOpml()
      const doc = new DOMParser().parseFromString(xml, 'application/xml')
      return Array.from(doc.querySelectorAll('outline')).map((n) => n.getAttribute('text'))
    })
    expect(saved).toEqual(HOSTILE)
  })

  test('setting and inserting text runs nothing', async ({ page }) => {
    await open(page)
    await page.evaluate((hostile) => {
      const o = (window as unknown as Host).outliner
      for (const h of hostile) {
        o.setLineText(h)
        o.insert(h)
        o.insertText(h)
        o.insertText(`${h}\n\n- child`)
      }
      o.insertImage(`x" onerror="hit('image')`)
    }, HOSTILE)
    expect(await hits(page)).toEqual([])
  })

  test('pasted HTML is flattened to text without running', async ({ page }) => {
    await open(page)
    // <plaintext> holds its content as raw text, and the paste code turns tags
    // starting with "p" into line breaks -- which used to set that text loose
    // as live markup in a detached element of this page.
    await page.evaluate(() => {
      const text = document.querySelector('.concord-text')!
      text.dispatchEvent(new Event('paste', { bubbles: true }))
      const raw = document.createElement('plaintext')
      raw.textContent = `pasted <img src=x onerror="hit('paste')">`
      document.querySelector('.pasteBin')!.replaceChildren(raw)
    })
    await expect(page.locator('.concord-text', { hasText: 'pasted' })).toHaveCount(1)
    expect(await hits(page)).toEqual([])
  })

  test('formatting, links and images still render', async ({ page }) => {
    await open(page)
    await load(page, [
      '<b>b</b> <i>i</i> <strike>s</strike>',
      '<a href="https://example.com/?a=1&b=2" title="t">link</a>',
      '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">',
    ])
    await expect(page.locator('.concord-text b')).toHaveText('b')
    await expect(page.locator('.concord-text strike')).toHaveText('s')
    await expect(page.locator('.concord-text a')).toHaveAttribute(
      'href',
      'https://example.com/?a=1&b=2',
    )
    await expect(page.locator('.concord-text img')).toHaveJSProperty('naturalWidth', 1)
  })

  test('clicking an ordinary link opens it with no handle on this page', async ({ page }) => {
    await open(page)
    await load(page, ['<a href="/e2e/fixtures/title-row.html">go</a>'])
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.locator('.concord-text a').click(),
    ])
    await popup.waitForLoadState()
    expect(new URL(popup.url()).pathname).toBe('/e2e/fixtures/title-row.html')
    expect(await popup.evaluate(() => window.opener)).toBeNull()
  })

  test('clicking a script link opens nothing', async ({ page }) => {
    await open(page)
    await load(page, [`<a href="java\tscript:opener.hit('link')">go</a>`], true)
    let popups = 0
    page.on('popup', () => popups++)
    await page.locator('.concord-text a').click()
    expect(await hits(page)).toEqual([])
    expect(popups).toBe(0)
  })

  test('link() and insertImage() in text mode accept only allowed URLs', async ({ page }) => {
    await open(page)
    const result = await page.evaluate(() => {
      const o = (window as unknown as Host).outliner
      const text = document.querySelector<HTMLElement>('.concord-text')!
      const selectAll = () => {
        o.setTextMode(true)
        text.focus()
        getSelection()!.selectAllChildren(text)
      }
      selectAll()
      o.link('javascript:hit(1)')
      const refused = text.innerHTML
      o.link('https://example.com/"q')
      const linked = o.getLineText()
      selectAll()
      getSelection()!.collapseToEnd()
      o.insertImage('javascript:hit(1)')
      const noImage = text.querySelectorAll('img').length
      o.insertImage('/a.png')
      return { refused, linked, noImage, images: text.querySelectorAll('img').length }
    })
    expect(result).toEqual({
      refused: 'a',
      linked: '<a href="https://example.com/%22q">a</a>',
      noImage: 0,
      images: 1,
    })
  })
})
