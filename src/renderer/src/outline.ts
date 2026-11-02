/* Document outline: the headings of a markdown document. */

import { activeSurface, measureTextarea, revealInTextarea, stickyInset } from './editorDom'

export interface Heading {
  level: number
  text: string
  /** Offset of the heading's line in the markdown */
  offset: number
  /** Length of that line */
  length: number
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
/** Lines that can't be the text of a setext heading (lists, quotes, tables, code, …). */
const NOT_PARAGRAPH = /^\s*$|^\s*([-*+]|\d+[.)])\s|^\s*>|^\s*\||^ {4}|^ {0,3}(#{1,6})(\s|$)/

/** Heading text without inline markdown. */
function plainText(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__|~~|\*|_|`)/g, '')
    .replace(/\\(.)/g, '$1')
    .trim()
}

export function parseHeadings(markdown: string): Heading[] {
  const headings: Heading[] = []
  const lines = markdown.split('\n')
  let fence: string | null = null
  let offset = 0
  let previous: { line: string; offset: number } | null = null

  for (const raw of lines) {
    const line = raw.replace(/\r$/, '')
    const lineOffset = offset
    offset += raw.length + 1

    const fenceMatch = FENCE.exec(line)
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length) fence = null
      previous = null
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]
      previous = null
      continue
    }

    const atx = ATX.exec(line)
    if (atx) {
      headings.push({ level: atx[1].length, text: plainText(atx[2] ?? ''), offset: lineOffset, length: line.length })
      previous = null
      continue
    }

    const setext = SETEXT.exec(line)
    if (setext && previous) {
      headings.push({
        level: setext[1][0] === '=' ? 1 : 2,
        text: plainText(previous.line),
        offset: previous.offset,
        length: previous.line.length,
      })
      previous = null
      continue
    }

    previous = NOT_PARAGRAPH.test(line) ? null : { line, offset: lineOffset }
  }
  return headings.filter((h) => h.text)
}

/* ---- Finding headings in the editor ---- */

const normalizeText = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim()

/** Heading element in the rich text editor for each outline entry. */
function headingElements(editor: HTMLElement, headings: Heading[]): (HTMLElement | null)[] {
  const elements = Array.from(editor.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
  if (elements.length === headings.length) return elements
  // Counts differ (e.g. a heading inside a quote): pair them up by text, in order.
  let from = 0
  return headings.map((h) => {
    const index = elements.findIndex((el, i) => i >= from && normalizeText(el.textContent) === normalizeText(h.text))
    if (index === -1) return null
    from = index + 1
    return elements[index]
  })
}

/** Scroll to an outline entry and put the caret at its start. */
export function revealHeading(root: HTMLElement, headings: Heading[], index: number): void {
  const surface = activeSurface(root)
  if (!surface) return

  if (surface.kind === 'markdown') {
    // The textarea may be ahead of the (debounced) model — use its own text.
    const heading = parseHeadings(surface.el.value)[index]
    if (!heading) return
    const [rect] = measureTextarea(surface.el, [[heading.offset, heading.offset + Math.max(heading.length, 1)]])[0]
    surface.el.focus({ preventScroll: true })
    surface.el.setSelectionRange(heading.offset, heading.offset)
    if (rect) revealInTextarea(surface.el, rect, 'top')
    return
  }

  const el = headingElements(surface.el, headings)[index]
  if (!el) return
  root.scrollTop += el.getBoundingClientRect().top - root.getBoundingClientRect().top - stickyInset(root) - 12
  surface.el.focus({ preventScroll: true })
  const range = document.createRange()
  range.setStart(el, 0)
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

/** Outline entry of the section at the top of the visible area (visual mode), -1 if none. */
export function currentHeading(root: HTMLElement, headings: Heading[]): number {
  const surface = activeSurface(root)
  if (surface?.kind !== 'wysiwyg') return -1
  const line = root.getBoundingClientRect().top + stickyInset(root) + 24
  let current = -1
  headingElements(surface.el, headings).forEach((el, i) => {
    if (el && el.getBoundingClientRect().top <= line) current = i
  })
  return current
}
