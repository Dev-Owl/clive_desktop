/* Search in the document.
 *
 * Matches are shown without touching the editor's DOM, so the content and
 * its undo history are never affected:
 * - visual mode highlights DOM ranges with the CSS Custom Highlight API
 *   (styled by ::highlight(find-match) / ::highlight(find-current)),
 * - markdown mode draws boxes over the textarea, whose text can't be styled.
 */

export function searchPattern(query: string, matchCase: boolean): RegExp | null {
  if (!query) return null
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? 'g' : 'gi')
}

/* ---- Visual mode ---- */

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'UL', 'OL', 'TD', 'TH', 'TR', 'TABLE', 'PRE', 'BLOCKQUOTE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
])
/** Editor UI inside the content, like the language label of code blocks. */
const NOT_CONTENT = '.ce-code-lang, .ce-code-lang-input, [contenteditable="false"]'

function blockOf(node: Node, root: HTMLElement): Element {
  let el = node.parentElement
  while (el && el !== root && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement
  return el ?? root
}

/** Ranges of all matches in the rich text editor. Matches may span formatting, never blocks. */
export function findRanges(root: HTMLElement, pattern: RegExp): Range[] {
  const segments: { node: Text; start: number }[] = []
  let text = ''
  let block: Element | null = null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(NOT_CONTENT) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const b = blockOf(node, root)
    // The query is a single line, so a newline keeps matches inside one block.
    if (block && b !== block) text += '\n'
    block = b
    segments.push({ node, start: text.length })
    text += node.data
  }

  const ranges: Range[] = []
  let first = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index
    const end = start + match[0].length
    while (first < segments.length - 1 && segments[first + 1].start <= start) first++
    let last = first
    while (last < segments.length - 1 && segments[last + 1].start < end) last++
    const range = document.createRange()
    range.setStart(segments[first].node, start - segments[first].start)
    range.setEnd(segments[last].node, end - segments[last].start)
    ranges.push(range)
  }
  return ranges
}

export function highlightRanges(all: Range[], current: Range | null): void {
  CSS.highlights.set('find-match', new Highlight(...all))
  if (current) CSS.highlights.set('find-current', new Highlight(current))
  else CSS.highlights.delete('find-current')
}

export function clearHighlights(): void {
  CSS.highlights.delete('find-match')
  CSS.highlights.delete('find-current')
}

/* ---- Markdown mode ---- */

export function findOffsets(text: string, pattern: RegExp): [number, number][] {
  return Array.from(text.matchAll(pattern), (m): [number, number] => [m.index, m.index + m[0].length])
}

/** Match boxes drawn over a textarea, clipped to the visible part of the document. */
export class TextareaOverlay {
  private readonly el = document.createElement('div')
  private readonly inner = document.createElement('div')

  constructor(
    readonly textarea: HTMLTextAreaElement,
    private readonly clip: HTMLElement,
    private readonly topInset: () => number,
  ) {
    this.el.className = 'find-overlay'
    this.el.append(this.inner)
    document.body.append(this.el)
  }

  /** rects as returned by measureTextarea, one list per match. */
  render(rects: DOMRect[][], current: number): void {
    this.inner.replaceChildren(
      ...rects.flatMap((list, i) =>
        list.map((r) => {
          const box = document.createElement('div')
          box.className = i === current ? 'find-overlay__box find-overlay__box--current' : 'find-overlay__box'
          Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` })
          return box
        }),
      ),
    )
    this.position()
  }

  /** Follow the textarea when it or the document scrolls or resizes. */
  position(): void {
    const ta = this.textarea
    const rect = ta.getBoundingClientRect()
    const left = rect.left + ta.clientLeft
    const top = rect.top + ta.clientTop
    const clip = this.clip.getBoundingClientRect()
    const visibleTop = Math.max(top, clip.top + this.topInset())
    const visibleBottom = Math.min(top + ta.clientHeight, clip.bottom)
    Object.assign(this.el.style, {
      left: `${left}px`,
      top: `${visibleTop}px`,
      width: `${ta.clientWidth}px`,
      height: `${Math.max(0, visibleBottom - visibleTop)}px`,
    })
    this.inner.style.transform = `translate(${-ta.scrollLeft}px, ${top - visibleTop - ta.scrollTop}px)`
  }

  destroy(): void {
    this.el.remove()
  }
}
