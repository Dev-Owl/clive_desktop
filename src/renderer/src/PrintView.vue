<template>
  <div v-if="markdown !== null" class="print" :class="{ 'print--squeeze': squeeze }">
    <MarkdownViewer :model-value="markdown" :bordered="false" :code-copy-button="false" />
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref } from 'vue'
import { MarkdownViewer } from '@dev_owl/cliveedit'
import { MIN_PDF_SCALE } from '../../shared/api'
import { setDocumentBase } from './baseHref'

/*
 * Rendered in a hidden window by the main process, which then calls
 * webContents.printToPDF(). We signal readiness once every image has
 * either loaded or failed, so missing local images never block export.
 *
 * The window is exactly as wide as the printable area of the page. Text
 * and code wrap, but a table can still be wider than the page (many
 * columns, long URLs). We then report a scale that shrinks the page content
 * so it fits. If that would make the text too small, or shrinking is turned
 * off, table cells may also break inside words ("squeeze").
 */

const IMAGE_TIMEOUT_MS = 10_000
const markdown = ref<string | null>(null)
const squeeze = ref(false)

/** Scale that makes the content fit the window width (1 when it already fits). */
function fitScale(): number {
  const available = document.documentElement.clientWidth
  const needed = document.documentElement.scrollWidth
  return needed > available ? available / needed : 1
}

function waitForImages(): Promise<void> {
  const pending = Array.from(document.images).filter((img) => !img.complete)
  const all = Promise.all(
    pending.map(
      (img) =>
        new Promise<void>((resolve) => {
          img.addEventListener('load', () => resolve(), { once: true })
          img.addEventListener('error', () => resolve(), { once: true })
        }),
    ),
  )
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, IMAGE_TIMEOUT_MS))
  return Promise.race([all.then(() => undefined), timeout])
}

window.api.onPrintLoad(async (payload) => {
  setDocumentBase(payload.baseHref)
  markdown.value = payload.markdown
  await nextTick()
  await waitForImages()
  await document.fonts.ready

  let scale = fitScale()
  if (scale < 1 && (!payload.fitToWidth || scale < MIN_PDF_SCALE)) {
    squeeze.value = true
    await nextTick()
    scale = fitScale()
  }
  window.api.printReady(payload.fitToWidth ? scale : 1)
})
</script>
