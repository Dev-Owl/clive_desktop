<template>
  <div class="findbar" role="search">
    <input
      ref="input"
      v-model="query"
      class="findbar__input"
      :class="{ 'findbar__input--none': query && !count }"
      placeholder="Find in document"
      aria-label="Find in document"
      spellcheck="false"
      @keydown="onKeydown"
    />
    <span class="findbar__count" aria-live="polite">{{ status }}</span>
    <button
      class="icon-btn"
      :class="{ 'icon-btn--on': matchCase }"
      title="Match case"
      aria-label="Match case"
      :aria-pressed="matchCase"
      @click="matchCase = !matchCase"
    >
      <span class="findbar__case" aria-hidden="true">Aa</span>
    </button>
    <button class="icon-btn" title="Previous match (Shift+Enter)" aria-label="Previous match" :disabled="!count" @click="step(-1)">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
    </button>
    <button class="icon-btn" title="Next match (Enter)" aria-label="Next match" :disabled="!count" @click="step(1)">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
    </button>
    <button class="icon-btn" title="Close (Esc)" aria-label="Close search" @click="close()">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { activeSurface, measureTextarea, revealInTextarea, revealRect, stickyInset } from './editorDom'
import type { Surface } from './editorDom'
import { clearHighlights, findOffsets, findRanges, highlightRanges, searchPattern, TextareaOverlay } from './find'

const props = defineProps<{
  /** The active document (.doc element), null while none is open */
  root: HTMLElement | null
}>()
const emit = defineEmits<{ close: [] }>()

const input = ref<HTMLInputElement | null>(null)
const query = ref('')
const matchCase = ref(false)
const count = ref(0)
const current = ref(-1)

const status = computed(() => {
  if (!query.value) return ''
  return count.value ? `${current.value + 1} of ${count.value}` : 'No results'
})

let surface: Surface | null = null
/** Visual mode matches */
let ranges: Range[] = []
/** Markdown mode matches (character offsets) and their measured boxes */
let offsets: [number, number][] = []
let rects: DOMRect[][] = []
let overlay: TextareaOverlay | null = null

/* ---- Searching ---- */

/** Index of the first match at or below the top of the visible area. */
function firstVisible(): number {
  if (!surface || !props.root) return 0
  if (surface.kind === 'markdown') {
    const top = surface.el.scrollTop
    const i = rects.findIndex((list) => (list[0]?.bottom ?? 0) > top)
    return Math.max(i, 0)
  }
  const top = props.root.getBoundingClientRect().top + stickyInset(props.root)
  const i = ranges.findIndex((r) => r.getBoundingClientRect().bottom > top)
  return Math.max(i, 0)
}

/**
 * Search again. `from`: 'keep' stays at the current match (the document
 * changed), 'view' starts at the first visible one (the query changed).
 */
function refresh(from: 'keep' | 'view', reveal: boolean): void {
  const previous = current.value
  surface = props.root ? activeSurface(props.root) : null
  const pattern = searchPattern(query.value, matchCase.value)

  ranges = []
  offsets = []
  rects = []
  if (surface?.kind !== 'markdown' || overlay?.textarea !== surface.el) {
    overlay?.destroy()
    overlay = null
  }

  if (surface && pattern && props.root) {
    if (surface.kind === 'wysiwyg') {
      ranges = findRanges(surface.el, pattern)
      count.value = ranges.length
    } else {
      offsets = findOffsets(surface.el.value, pattern)
      rects = measureTextarea(surface.el, offsets)
      count.value = offsets.length
      const root = props.root
      overlay ??= new TextareaOverlay(surface.el, root, () => stickyInset(root))
    }
  } else {
    count.value = 0
  }

  if (!count.value) current.value = -1
  else if (from === 'keep' && previous >= 0) current.value = Math.min(previous, count.value - 1)
  else current.value = firstVisible()

  paint()
  if (reveal) revealCurrent()
}

function paint(): void {
  if (surface?.kind === 'wysiwyg') highlightRanges(ranges, ranges[current.value] ?? null)
  else clearHighlights()
  overlay?.render(rects, current.value)
}

function revealCurrent(): void {
  const root = props.root
  if (!root || !surface || current.value < 0) return
  if (surface.kind === 'wysiwyg') {
    revealRect(root, ranges[current.value].getBoundingClientRect(), stickyInset(root))
    return
  }
  const rect = rects[current.value]?.[0]
  if (!rect) return
  const ta = surface.el
  revealInTextarea(ta, rect)
  const box = ta.getBoundingClientRect()
  const top = box.top + ta.clientTop - ta.scrollTop
  revealRect(root, new DOMRect(box.left + rect.left, top + rect.top, rect.width, rect.height), stickyInset(root))
  overlay?.position()
}

function step(delta: number): void {
  if (!count.value) return
  current.value = (current.value + delta + count.value) % count.value
  paint()
  revealCurrent()
}

watch([query, matchCase], () => refresh('view', true))
watch(
  () => props.root,
  () => {
    observe()
    refresh('view', true)
  },
)

/* ---- Following edits, mode switches and layout changes ---- */

let mutations: MutationObserver | null = null
const resizes = new ResizeObserver(() => refreshSoon())
let timer: ReturnType<typeof setTimeout> | undefined

function refreshSoon(): void {
  clearTimeout(timer)
  timer = setTimeout(() => refresh('keep', false), 150)
}

function observe(): void {
  mutations?.disconnect()
  resizes.disconnect()
  if (!props.root) return
  mutations = new MutationObserver(refreshSoon)
  // `style` catches switching between visual and markdown mode.
  mutations.observe(props.root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['style'] })
  resizes.observe(props.root)
}

// Typing in the textarea changes no DOM.
const onInput = (event: Event) => {
  if (props.root?.contains(event.target as Node)) refreshSoon()
}
const onScroll = () => overlay?.position()

onMounted(() => {
  observe()
  document.addEventListener('input', onInput, true)
  document.addEventListener('scroll', onScroll, true)
  window.addEventListener('resize', onScroll)
})

onBeforeUnmount(() => {
  clearTimeout(timer)
  mutations?.disconnect()
  resizes.disconnect()
  document.removeEventListener('input', onInput, true)
  document.removeEventListener('scroll', onScroll, true)
  window.removeEventListener('resize', onScroll)
  clearHighlights()
  overlay?.destroy()
})

/* ---- Keyboard & closing ---- */

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    event.preventDefault()
    step(event.shiftKey ? -1 : 1)
  } else if (event.key === 'Escape') {
    event.preventDefault()
    close()
  }
}

/** Close and continue editing at the current match, selected. */
function close(): void {
  if (surface) {
    surface.el.focus({ preventScroll: true })
    if (surface.kind === 'wysiwyg' && ranges[current.value]) {
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(ranges[current.value])
    } else if (surface.kind === 'markdown' && offsets[current.value]) {
      surface.el.setSelectionRange(...offsets[current.value])
    }
  }
  emit('close')
}

/** Text selected in the editor, to search for when the bar opens. */
function editorSelection(): string {
  const active = document.activeElement
  const text =
    active instanceof HTMLTextAreaElement
      ? active.value.slice(active.selectionStart, active.selectionEnd)
      : window.getSelection()?.toString() ?? ''
  return props.root?.contains(active) && !text.includes('\n') ? text : ''
}

/** Focus the input, starting with the selected text if there is any. */
async function focus(): Promise<void> {
  const seed = editorSelection()
  if (seed) query.value = seed
  await nextTick()
  input.value?.focus()
  input.value?.select()
}

defineExpose({ focus, step })
</script>
