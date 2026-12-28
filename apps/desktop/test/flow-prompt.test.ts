import { beforeAll, beforeEach, expect, it } from 'vitest'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'

// main.ts for real, against a stand-in for the Rust side that can send it the
// events of a quit.
const handlers: Record<string, number> = {}
let answers: unknown[] = []
let failDialogs = false

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const dialogs = () => document.querySelectorAll<HTMLDialogElement>('dialog')

/** Sends the quit prompt. A repeat is what another Cmd-Q sends meanwhile. */
async function prompt(repeat: boolean): Promise<void> {
  const { runCallback } = (window as unknown as {
    __TAURI_INTERNALS__: { runCallback: (id: number, event: unknown) => void }
  }).__TAURI_INTERNALS__
  runCallback(handlers['menu-quit'], { event: 'menu-quit', id: 1, payload: repeat })
  await settle()
}

const edit = async () => {
  const text = document.querySelector('.concord-root .concord-text')!
  text.textContent = 'typed'
  text.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await settle()
}

let app: HTMLElement

beforeAll(async () => {
  mockWindows('main')
  mockIPC((cmd, args) => {
    const a = args as Record<string, unknown>
    if (cmd === 'plugin:event|listen') handlers[a.event as string] = a.handler as number
    if (cmd === 'flow_response') answers.push(a.proceed)
    if (failDialogs && cmd === 'pick_save_path') throw new Error('no dialog')
    if (failDialogs && cmd === 'plugin:dialog|message') throw new Error('no dialog')
    return null
  })
  app = document.createElement('div')
  app.id = 'app'
  document.body.appendChild(app)
  await import('../src/main')
})

beforeEach(() => {
  answers = []
  document.body.appendChild(app)
})

// The page has just loaded here, so this has to stay the first test.
it('answers a repeated prompt when the page never saw the first', async () => {
  await prompt(true)

  expect(answers).toEqual([true])
})

it('asks once and answers once, however often the prompt is repeated', async () => {
  await edit()
  await prompt(false)
  await prompt(true)
  expect(dialogs()).toHaveLength(1)
  expect(answers).toEqual([])

  dialogs()[0].close('discard')
  await settle()
  await prompt(true) // sent before the answer arrived
  expect(dialogs()).toHaveLength(0)
  expect(answers).toEqual([true])
})

it('cancels the quit when asking goes wrong, rather than never answering', async () => {
  await edit()
  failDialogs = true
  await prompt(false)
  dialogs()[0].close('save')
  await settle()
  await settle()

  expect(answers).toEqual([false])
})
