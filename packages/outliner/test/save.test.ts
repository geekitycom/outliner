import { afterEach, describe, it, expect, vi } from 'vitest'
import { mount, opml } from './helpers'

/** An outline with one unsaved change, and a `fetch` the test answers itself. */
function saving() {
  let resolve!: (response: Response) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<Response>((yes, no) => {
    resolve = yes
    reject = no
  })
  const fetched = vi.spyOn(globalThis, 'fetch').mockReturnValue(promise)
  const o = mount(opml('<outline text="a"/>'))
  o.prefs({ titleRow: true })
  o.setLineText('b')
  o.markChanged()
  const posted = () => (fetched.mock.lastCall?.[1]?.body as URLSearchParams).get('opml')
  return { o, fetched, posted, resolve, reject }
}

afterEach(() => vi.restoreAllMocks())

describe('save()', () => {
  it('posts the outline and marks it unchanged once the server has it', async () => {
    const { o, posted, resolve } = saving()
    const done = o.save('id', '/save')
    expect(posted()).toContain('text="b"')
    expect(o.hasChanged()).toBe(true) // not saved yet
    resolve(new Response('{"ok":1}'))
    expect(await done).toEqual({ ok: 1 })
    expect(o.hasChanged()).toBe(false)
  })

  it('sends nothing when nothing changed', async () => {
    const { o, fetched } = saving()
    o.clearChanged()
    expect(await o.save('id', '/save')).toBeUndefined()
    expect(fetched).not.toHaveBeenCalled()
  })

  it('posts a title typed but not yet blurred out of', async () => {
    const { o, posted, resolve } = saving()
    o.clearChanged()
    const el = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    el.focus()
    el.textContent = 'Budget'
    const done = o.save('id', '/save')
    expect(posted()).toContain('<title>Budget</title>')
    el.textContent = 'Budget 2027'
    el.blur()
    resolve(new Response('{}'))
    await done
    expect(o.hasChanged()).toBe(true)
  })

  it('leaves the outline changed when a title was typed into during the request', async () => {
    const { o, posted, resolve } = saving()
    const el = o.container.querySelector<HTMLElement>('.concord-title-row .concord-text')!
    el.focus()
    el.textContent = 'Budget'
    const done = o.save('id', '/save')
    el.textContent = 'Budget 2027'
    resolve(new Response('{}'))
    await done
    expect(posted()).toContain('<title>Budget</title>')
    expect(o.hasChanged()).toBe(true)
    expect(document.activeElement).toBe(el)
    el.blur()
  })

  it('leaves the outline changed when setLineText() ran during the request', async () => {
    const { o, resolve } = saving()
    const done = o.save('id', '/save')
    o.setLineText('c')
    resolve(new Response('{}'))
    await done
    expect(o.hasChanged()).toBe(true)
  })

  it('leaves the outline changed when an edit was undone during the request', async () => {
    const { o, resolve } = saving()
    const done = o.save('id', '/save')
    o.undo()
    resolve(new Response('{}'))
    await done
    expect(o.hasChanged()).toBe(true)
    expect(o.toOpml()).toContain('text="a"')
  })

  it('marks it unchanged when only the render mode changed during the request', async () => {
    const { o, resolve } = saving()
    const done = o.save('id', '/save')
    o.setRenderMode(false)
    resolve(new Response('{}'))
    await done
    expect(o.hasChanged()).toBe(false)
  })

  it('leaves the outline changed when it was edited during the request', async () => {
    const { o, posted, resolve } = saving()
    const done = o.save('id', '/save')
    o.insert('typed meanwhile', 'down')
    resolve(new Response('{}'))
    await done
    expect(o.hasChanged()).toBe(true)
    await o.save('id', '/save')
    expect(posted()).toContain('typed meanwhile')
  })

  it('leaves the outline changed when the request fails', async () => {
    const { o, reject } = saving()
    const done = o.save('id', '/save')
    reject(new TypeError('offline'))
    await expect(done).rejects.toThrow(TypeError)
    expect(o.hasChanged()).toBe(true)
  })

  it('leaves the outline changed when the server refuses it, and returns the answer', async () => {
    const { o, resolve } = saving()
    const done = o.save('id', '/save')
    resolve(new Response('{"error":"full"}', { status: 507 }))
    expect(await done).toEqual({ error: 'full' })
    expect(o.hasChanged()).toBe(true)
  })

  it('does not mark another document, loaded during the request, as changed', async () => {
    const { o, resolve } = saving()
    const done = o.save('id', '/save')
    o.loadOpml(opml('<outline text="z"/>'))
    resolve(new Response('', { status: 500 }))
    await done
    expect(o.hasChanged()).toBe(false)
  })
})
