/* Helpers for reaching into CliveEdit's DOM (search, outline). */

/** The editing area currently shown: rich text (visual mode) or the markdown textarea. */
export type Surface = { kind: 'wysiwyg'; el: HTMLElement } | { kind: 'markdown'; el: HTMLTextAreaElement }

const isShown = (el: Element | null) => !!el && el.getClientRects().length > 0

export function activeSurface(root: HTMLElement): Surface | null {
  const markdown = root.querySelector<HTMLTextAreaElement>('.ce-markdown')
  if (markdown && isShown(markdown)) return { kind: 'markdown', el: markdown }
  const rich = root.querySelector<HTMLElement>('.ce-wysiwyg')
  if (rich && isShown(rich)) return { kind: 'wysiwyg', el: rich }
  return null
}

/** Height covered by sticky bars (toolbar, disk banner) at the top of a document. */
export function stickyInset(root: HTMLElement): number {
  return Array.from(root.querySelectorAll<HTMLElement>('.disk-banner, .ce-toolbar')).reduce(
    (sum, el) => sum + el.offsetHeight,
    0,
  )
}

/** Scroll `scroller` so `rect` (client coordinates) is visible, centred when it was not. */
export function revealRect(scroller: HTMLElement, rect: DOMRect, topInset = 0): void {
  const box = scroller.getBoundingClientRect()
  const top = box.top + topInset
  const margin = 8
  if (rect.top >= top + margin && rect.bottom <= box.bottom - margin) return
  scroller.scrollTop += rect.top - (top + (box.bottom - top - rect.height) / 2)
}

/**
 * Positions of text ranges inside a textarea, relative to its padding box at
 * scroll position 0. Text in a textarea can't be measured directly, so it is
 * laid out in an invisible copy with the same width and typography.
 */
export function measureTextarea(ta: HTMLTextAreaElement, spans: [number, number][]): DOMRect[][] {
  const style = getComputedStyle(ta)
  const mirror = document.createElement('div')
  for (const prop of [
    'fontFamily',
    'fontSize',
    'fontWeight',
    'fontStyle',
    'letterSpacing',
    'wordSpacing',
    'lineHeight',
    'tabSize',
    'textTransform',
    'textIndent',
    'wordBreak',
    'paddingTop',
    'paddingRight',
    'paddingBottom',
    'paddingLeft',
  ] as const) {
    mirror.style[prop] = style[prop]
  }
  Object.assign(mirror.style, {
    position: 'absolute',
    top: '0',
    left: '-99999px',
    visibility: 'hidden',
    boxSizing: 'border-box',
    width: `${ta.clientWidth}px`,
    border: '0',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
  })

  const text = ta.value
  const marks: HTMLElement[] = []
  let pos = 0
  for (const [start, end] of spans) {
    mirror.append(text.slice(pos, start))
    const mark = document.createElement('span')
    mark.textContent = text.slice(start, end)
    mirror.append(mark)
    marks.push(mark)
    pos = end
  }
  mirror.append(text.slice(pos))

  document.body.append(mirror)
  const origin = mirror.getBoundingClientRect()
  const rects = marks.map((mark) =>
    Array.from(mark.getClientRects(), (r) => new DOMRect(r.left - origin.left, r.top - origin.top, r.width, r.height)),
  )
  mirror.remove()
  return rects
}

/** Scroll a textarea so a measured position (see measureTextarea) is in view. */
export function revealInTextarea(ta: HTMLTextAreaElement, rect: DOMRect, align: 'center' | 'top' = 'center'): void {
  const top = ta.scrollTop
  if (align === 'top') ta.scrollTop = rect.top - 8
  else if (rect.top < top || rect.bottom > top + ta.clientHeight) ta.scrollTop = rect.top - (ta.clientHeight - rect.height) / 2
}
