import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmRun } from '../src/modal'

const shown = () => document.querySelector('dialog pre')!
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) => b.textContent === name)!

afterEach(() => {
  document.querySelector('dialog')?.close('')
  vi.restoreAllMocks()
})

describe('what the Run selection prompt shows', () => {
  const display = (code: string) => {
    void confirmRun(code)
    return shown().textContent
  }

  it('shows ordinary code as it is', () => {
    const code = `const naïve = "héllo, 日本語 שלום"; f(a,  b) // done`
    expect(display(code)).toBe(code)
  })

  it.each([
    ['newlines', '\n', 60],
    ['non-breaking spaces', '\u00a0', 20000],
    ['spaces', ' ', 20000],
    ['tabs', '\t', 100],
    ['zero-width spaces', '\u200b', 100],
    ['combining marks', '\u0336', 100],
    ['a mixture', ' \u00a0\n\u202e', 500],
  ])('replaces padding made of %s with a count', (_name, padding, times) => {
    const length = (padding.length * times).toLocaleString('en-US')

    const text = display(`1+1${padding.repeat(times)};evil()`)

    expect(text).toContain(`${length} hidden characters`)
    expect(text).toContain(';evil()')
    expect(text!.length).toBeLessThan(80)
  })

  it.each([
    ['carriage return', '\r', '\\r'],
    ['line feed', '\n', '\\n'],
    ['line separator', '\u2028', '\\u{2028}'],
    ['paragraph separator', '\u2029', '\\u{2029}'],
  ])('starts a new line after a %s, which ends a // comment', (_name, char, escape) => {
    expect(display(`// safe${char}evil()`)).toBe(`// safe${escape}\nevil()`)
  })

  it('starts a new line after padding that would end a // comment', () => {
    const text = display(`// safe${' '.repeat(50)}\u2028${' '.repeat(50)}evil()`)

    expect(text).toMatch(/^\/\/ safe.*101 hidden characters.*\nevil\(\)$/)
  })

  it.each([
    ['right-to-left override', '\u202e', '\\u{202e}'],
    ['bidi isolate', '\u2066', '\\u{2066}'],
    ['zero-width joiner', '\u200d', '\\u{200d}'],
    ['non-breaking space', '\u00a0', '\\u{a0}'],
    ['tab', '\t', '\\t'],
    ['vertical tab', '\v', '\\u{b}'],
    ['null', '\0', '\\u{0}'],
    ['Hangul filler, a valid variable name', '\u3164', '\\u{3164}'],
    ['blank Braille pattern', '\u2800', '\\u{2800}'],
    ['object replacement character', '\ufffc', '\\u{fffc}'],
    ['tag character', '\u{e0041}', '\\u{e0041}'],
    ['variation selector', '\ufe0f', '\\u{fe0f}'],
    ['lone surrogate', '\ud800', '\\u{d800}'],
  ])('shows a %s as an escape', (_name, char, escape) => {
    expect(display(`a${char}b`)).toBe(`a${escape}b`)
  })

  it('tells an escape it added from the same text in the code', () => {
    display('"\\u{202e}" + "\u202e"')

    expect([...shown().children].map((el) => el.textContent)).toEqual(['\\u{202e}'])
  })
})

describe('when the code does not fit in the Run selection prompt', () => {
  // jsdom has no layout, so say how tall the code and its box are.
  const layout = (scrollHeight: number, clientHeight: number) => {
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight)
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight)
  }
  const scrollTo = (top: number) => {
    shown().scrollTop = top
    shown().dispatchEvent(new Event('scroll'))
  }

  it('lets Run be used at once if it all fits', () => {
    layout(100, 100)
    void confirmRun('1+1')

    expect(button('Run').disabled).toBe(false)
    expect(document.querySelector('dialog')!.textContent).not.toContain('Scroll')
  })

  it('keeps Run off, and says why, until the end has been in view', () => {
    layout(500, 100)
    void confirmRun('1+1')
    expect(button('Run').disabled).toBe(true)
    expect(document.querySelector('dialog')!.textContent).toContain('Scroll')

    scrollTo(300)
    expect(button('Run').disabled).toBe(true)

    scrollTo(400)
    expect(button('Run').disabled).toBe(false)

    scrollTo(0) // having seen it is enough
    expect(button('Run').disabled).toBe(false)
  })

  it('lets Run be used once the window is made big enough', () => {
    layout(500, 100)
    void confirmRun('1+1')
    layout(500, 500)
    window.dispatchEvent(new Event('resize'))

    expect(button('Run').disabled).toBe(false)
  })

  it('can be scrolled and answered from the keyboard', () => {
    layout(500, 100)
    void confirmRun('1+1')

    // WebKit skips buttons on Tab unless they have a tabindex of their own.
    for (const el of [shown(), button('Cancel'), button('Run')]) {
      expect(el.getAttribute('tabindex')).toBe('0')
    }
  })
})
