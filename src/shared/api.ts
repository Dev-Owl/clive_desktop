/* Types (and a few constants) shared between the main process, preload script and renderer. */

export interface OpenedFile {
  path: string
  content: string
}

/** A document changed by another program; content is null when it was deleted. */
export interface DiskChange {
  path: string
  content: string | null
}

/** An image the user wants to insert (picked, dropped or pasted). */
export interface ImageRequest {
  /** Path of the document being edited, null while unsaved */
  docPath: string | null
  /** Image file on disk, null for clipboard images (screenshots) */
  filePath: string | null
  name: string
  mime: string
  /** Image data when there is no file on disk */
  bytes: Uint8Array | null
}

export interface ResolvedImage {
  src: string
  alt: string
}

export type ThemeSetting = 'system' | 'light' | 'dark'

export type UnsavedChoice = 'save' | 'discard' | 'cancel'

/** A newer release published on GitHub. */
export interface UpdateInfo {
  version: string
  /** Version of the running app */
  current: string
}

/** Below this, text gets too small to read; the print view wraps harder instead. */
export const MIN_PDF_SCALE = 0.5

export type PdfOrientation = 'portrait' | 'landscape'

export interface PdfOptions {
  orientation: PdfOrientation
  /** Shrink the page content when tables or images are wider than the page. */
  fitToWidth: boolean
}

export interface PdfRender {
  data: Uint8Array
  /** Scale the content was printed at (1 = 100 %). */
  scale: number
}

export interface PrintPayload {
  markdown: string
  baseHref: string | null
  fitToWidth: boolean
}

export type MenuAction =
  | 'new'
  | 'open'
  | 'save'
  | 'save-as'
  | 'export-pdf'
  | 'close-tab'
  | 'next-tab'
  | 'prev-tab'
  | 'find'
  | 'find-next'
  | 'find-prev'

export interface DesktopApi {
  platform: NodeJS.Platform

  /* files */
  openDialog(): Promise<OpenedFile[]>
  readFile(path: string): Promise<OpenedFile | { error: string }>
  saveFile(path: string, content: string): Promise<{ ok: true } | { error: string }>
  saveAsDialog(suggestedName: string, content: string): Promise<string | null>
  /** Render the document to PDF bytes, for the export preview. */
  renderPdf(markdown: string, docPath: string | null, options: PdfOptions): Promise<PdfRender | { error: string }>
  /** Ask where to save a rendered PDF and write it; null when cancelled. */
  savePdf(data: Uint8Array, docPath: string | null, title: string): Promise<string | null>
  /** Report the open documents, so changes made outside the app are noticed. */
  watchFiles(paths: string[]): void
  onFileChanged(cb: (change: DiskChange) => void): void

  /* images */
  pickImage(): Promise<string | null>
  /** Ask whether to embed or link the image; null when cancelled. */
  resolveImage(request: ImageRequest): Promise<ResolvedImage | null>

  /* recent documents */
  getRecent(): Promise<string[]>
  clearRecent(): Promise<void>
  onRecentChanged(cb: (paths: string[]) => void): void

  /* appearance */
  getTheme(): Promise<ThemeSetting>
  setTheme(theme: ThemeSetting): Promise<void>
  onThemeChanged(cb: (theme: ThemeSetting) => void): void

  /* document outline (shown next to the editor) */
  getOutlineVisible(): Promise<boolean>
  setOutlineVisible(visible: boolean): Promise<void>
  onOutlineVisibleChanged(cb: (visible: boolean) => void): void

  /* updates */
  onUpdateAvailable(cb: (update: UpdateInfo) => void): void
  /** Open the release page of the available update in the browser. */
  openUpdate(): void

  /* window / lifecycle */
  confirmUnsaved(names: string[]): Promise<UnsavedChoice>
  setWindowState(title: string, dirty: boolean): void
  confirmClose(): void
  onCloseRequested(cb: () => void): void
  onOpenPaths(cb: (paths: string[]) => void): void
  onMenu(cb: (action: MenuAction) => void): void
  rendererReady(): void

  /* hidden print window */
  onPrintLoad(cb: (payload: PrintPayload) => void): void
  /** Rendering is done; `scale` is what the content must shrink to to fit the page width. */
  printReady(scale: number): void

  /** Absolute path of a file dropped onto the window. */
  pathForFile(file: File): string

  /** URL of the folder containing `filePath`, usable as <base href>. */
  baseHrefForFile(filePath: string): string
}
