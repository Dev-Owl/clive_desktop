<template>
  <div class="modal-backdrop modal-backdrop--wide" @mousedown.self="emit('close')">
    <div
      ref="dialog"
      class="modal export"
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-dialog-title"
      tabindex="-1"
      @keydown.esc.prevent="emit('close')"
    >
      <header class="export__head">
        <h2 id="export-dialog-title">Export as PDF</h2>
        <div class="export__options">
          <div class="segmented" role="radiogroup" aria-label="Orientation">
            <button
              v-for="o in orientations"
              :key="o.value"
              type="button"
              role="radio"
              :aria-checked="options.orientation === o.value"
              :class="{ 'segmented--on': options.orientation === o.value }"
              @click="options.orientation = o.value"
            >
              {{ o.label }}
            </button>
          </div>
          <label class="export__check" title="Shrink the page content when a table is wider than the page">
            <input v-model="options.fitToWidth" type="checkbox" />
            Shrink wide content to fit
          </label>
        </div>
      </header>

      <div class="export__preview">
        <iframe v-if="pdfUrl" :key="pdfUrl" :src="`${pdfUrl}#view=FitH`" title="PDF preview" />
        <div v-if="error" class="export__status export__status--error">Could not render the PDF: {{ error }}</div>
        <div v-else-if="rendering" class="export__status">Rendering preview…</div>
      </div>

      <footer class="export__foot">
        <span class="export__note">
          <template v-if="scale < 1">Content shrunk to {{ Math.round(scale * 100) }} % so it fits the page width.</template>
        </span>
        <div class="modal__buttons">
          <button type="button" @click="emit('close')">Cancel</button>
          <button type="button" class="primary" :disabled="!pdf || rendering || saving" @click="save">
            {{ saving ? 'Saving…' : 'Export…' }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { PdfOptions, PdfOrientation } from '../../shared/api'

/*
 * Renders the document exactly as it will be exported and shows it in
 * Chromium's PDF viewer, so the user can pick the orientation before saving.
 * The bytes shown are the bytes saved.
 */

const props = defineProps<{ markdown: string; docPath: string | null; title: string }>()
const emit = defineEmits<{ close: []; exported: [path: string] }>()

const STORAGE_KEY = 'pdf-export-options'
const orientations: { value: PdfOrientation; label: string }[] = [
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
]

function loadOptions(): PdfOptions {
  const fallback: PdfOptions = { orientation: 'portrait', fitToWidth: true }
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    return {
      orientation: stored?.orientation === 'landscape' ? 'landscape' : 'portrait',
      fitToWidth: typeof stored?.fitToWidth === 'boolean' ? stored.fitToWidth : fallback.fitToWidth,
    }
  } catch {
    return fallback
  }
}

const options = reactive<PdfOptions>(loadOptions())
const pdf = ref<Uint8Array | null>(null)
const pdfUrl = ref<string | null>(null)
const scale = ref(1)
const rendering = ref(false)
const saving = ref(false)
const error = ref('')
let renderId = 0
const dialog = ref<HTMLElement | null>(null)

async function render(): Promise<void> {
  const id = ++renderId
  rendering.value = true
  error.value = ''
  const result = await window.api.renderPdf(props.markdown, props.docPath, { ...options })
  if (id !== renderId) return // options changed meanwhile; a newer render is on its way
  rendering.value = false
  if ('error' in result) {
    error.value = result.error
    return
  }
  pdf.value = result.data
  scale.value = result.scale
  if (pdfUrl.value) URL.revokeObjectURL(pdfUrl.value)
  pdfUrl.value = URL.createObjectURL(new Blob([result.data as Uint8Array<ArrayBuffer>], { type: 'application/pdf' }))
}

async function save(): Promise<void> {
  if (!pdf.value) return
  saving.value = true
  try {
    const out = await window.api.savePdf(pdf.value, props.docPath, props.title)
    if (out) emit('exported', out)
  } finally {
    saving.value = false
  }
}

watch(options, () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(options))
  render()
})

onMounted(() => {
  dialog.value?.focus()
  render()
})
onBeforeUnmount(() => {
  renderId++
  if (pdfUrl.value) URL.revokeObjectURL(pdfUrl.value)
})
</script>
