import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { access, mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  DiskChange,
  ImageRequest,
  MenuAction,
  OpenedFile,
  PdfOptions,
  PdfRender,
  PrintPayload,
  ResolvedImage,
  ThemeSetting,
  UnsavedChoice,
  UpdateInfo,
} from '../shared/api'
import { MIN_PDF_SCALE } from '../shared/api'
import { FILE_HOST, FILE_SCHEME } from '../shared/fileUrl'

const MARKDOWN_EXTENSIONS = ['md', 'markdown', 'mdown', 'mkd', 'txt']
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
}
const MAX_RECENT = 10
const EMBED_WARN_BYTES = 5 * 1024 * 1024

let mainWindow: BrowserWindow | null = null
let allowClose = false
let rendererReady = false
let pendingPaths: string[] = []

// Fixed name so settings (recent.json) always live in the same userData
// folder, however Electron is launched.
app.setName('CliveEdit Desktop')

protocol.registerSchemesAsPrivileged([
  { scheme: FILE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

/* ------------------------------------------------------------------ */
/*  Window                                                            */
/* ------------------------------------------------------------------ */

function loadRenderer(win: BrowserWindow, hash?: string): Promise<void> {
  if (process.env.ELECTRON_RENDERER_URL) {
    return win.loadURL(process.env.ELECTRON_RENDERER_URL + (hash ? `#${hash}` : ''))
  }
  return win.loadFile(join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined)
}

function hardenNavigation(win: BrowserWindow): void {
  // Links inside a document must never navigate the app away. Web links
  // open in the system browser, everything else is ignored.
  const openExternally = (url: string) => {
    if (/^https?:\/\//i.test(url) || url.startsWith('mailto:')) shell.openExternal(url)
  }
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault()
      openExternally(url)
    }
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternally(url)
    return { action: 'deny' }
  })
}

function createMainWindow(): void {
  allowClose = false
  rendererReady = false

  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 640,
    minHeight: 400,
    show: false,
    title: 'CliveEdit Desktop',
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // Chromium's PDF viewer, used by the export preview.
      plugins: true,
    },
  })
  mainWindow = win

  hardenNavigation(win)
  win.once('ready-to-show', () => win.show())
  // Catch changes a watcher missed (network drives, sleep, …).
  win.on('focus', () => watchers.forEach((_w, path) => scheduleCheck(path)))

  // Ask the renderer whether there are unsaved changes before closing.
  win.on('close', (event) => {
    if (allowClose || !rendererReady) return
    event.preventDefault()
    win.webContents.send('app:close-requested')
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    setWatched([])
  })

  loadRenderer(win)
}

function sendMenu(action: MenuAction): void {
  mainWindow?.webContents.send('menu', action)
}

const isMarkdownPath = (p: string) => MARKDOWN_EXTENSIONS.includes(extname(p).slice(1).toLowerCase())

function openPaths(paths: string[]): void {
  const files = paths.filter(isMarkdownPath)
  if (!files.length) return
  if (mainWindow && rendererReady) {
    mainWindow.webContents.send('app:open-paths', files)
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  } else {
    pendingPaths.push(...files)
    if (!mainWindow && app.isReady()) createMainWindow()
  }
}

/* ------------------------------------------------------------------ */
/*  Recent documents                                                  */
/* ------------------------------------------------------------------ */

const recentFile = () => join(app.getPath('userData'), 'recent.json')
let recent: string[] = []

async function loadRecent(): Promise<void> {
  try {
    const parsed = JSON.parse(await readFile(recentFile(), 'utf8'))
    recent = Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : []
  } catch {
    recent = []
  }
}

async function setRecent(paths: string[]): Promise<void> {
  recent = paths.slice(0, MAX_RECENT)
  try {
    await writeFile(recentFile(), JSON.stringify(recent, null, 2))
  } catch {
    // Not fatal — the list just won't survive a restart.
  }
  buildMenu()
  mainWindow?.webContents.send('recent:changed', recent)
}

function addRecent(path: string): Promise<void> {
  app.addRecentDocument(path)
  return setRecent([path, ...recent.filter((p) => p !== path)])
}

/* ------------------------------------------------------------------ */
/*  Settings                                                          */
/* ------------------------------------------------------------------ */

// The renderer styles itself with `prefers-color-scheme`, which follows
// nativeTheme.themeSource — so one setting drives the page, native
// dialogs and the menu bar alike.

const settingsFile = () => join(app.getPath('userData'), 'settings.json')
const THEMES: ThemeSetting[] = ['system', 'light', 'dark']

const settings = {
  theme: 'system' as ThemeSetting,
  /** Show the document outline next to the editor */
  outline: false,
}

async function loadSettings(): Promise<void> {
  try {
    const saved = JSON.parse(await readFile(settingsFile(), 'utf8'))
    if (THEMES.includes(saved.theme)) settings.theme = saved.theme
    if (typeof saved.outline === 'boolean') settings.outline = saved.outline
  } catch {
    // No settings yet — keep the defaults.
  }
  nativeTheme.themeSource = settings.theme
}

async function saveSettings(): Promise<void> {
  try {
    await writeFile(settingsFile(), JSON.stringify(settings, null, 2))
  } catch {
    // Not fatal — the choice just won't survive a restart.
  }
  buildMenu()
}

async function setTheme(theme: ThemeSetting): Promise<void> {
  if (!THEMES.includes(theme)) return
  settings.theme = theme
  nativeTheme.themeSource = theme
  await saveSettings()
  mainWindow?.webContents.send('theme:changed', theme)
}

async function setOutline(visible: boolean): Promise<void> {
  settings.outline = visible
  await saveSettings()
  mainWindow?.webContents.send('outline:changed', visible)
}

function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff'
}

/* ------------------------------------------------------------------ */
/*  Menu                                                              */
/* ------------------------------------------------------------------ */

function buildMenu(): void {
  const isMac = process.platform === 'darwin'

  const recentItems: MenuItemConstructorOptions[] = recent.length
    ? [
        ...recent.map((p) => ({ label: p, click: () => openPaths([p]) })),
        { type: 'separator' as const },
        { label: 'Clear Recent', click: () => setRecent([]) },
      ]
    : [{ label: 'No Recent Documents', enabled: false }]

  const checkForUpdatesItem: MenuItemConstructorOptions = {
    label: 'Check for Updates…',
    click: () => checkForUpdates(true),
  }

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              checkForUpdatesItem,
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New', accelerator: 'CmdOrCtrl+N', click: () => sendMenu('new') },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open') },
        { label: 'Open Recent', submenu: recentItems },
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => sendMenu('save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenu('save-as') },
        { label: 'Export as PDF…', accelerator: 'CmdOrCtrl+Shift+E', click: () => sendMenu('export-pdf') },
        { type: 'separator' },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => sendMenu('close-tab') },
        ...(isMac ? [] : [{ type: 'separator' as const }, { role: 'quit' as const }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(isMac
          ? [{ role: 'pasteAndMatchStyle' as const }, { role: 'delete' as const }, { role: 'selectAll' as const }]
          : [{ role: 'delete' as const }, { type: 'separator' as const }, { role: 'selectAll' as const }]),
        { type: 'separator' },
        { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: () => sendMenu('find') },
        { label: 'Find Next', accelerator: isMac ? 'Cmd+G' : 'F3', click: () => sendMenu('find-next') },
        { label: 'Find Previous', accelerator: isMac ? 'Cmd+Shift+G' : 'Shift+F3', click: () => sendMenu('find-prev') },
        ...(isMac
          ? [
              { type: 'separator' as const },
              { label: 'Speech', submenu: [{ role: 'startSpeaking' as const }, { role: 'stopSpeaking' as const }] },
            ]
          : []),
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: () => sendMenu('next-tab') },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: () => sendMenu('prev-tab') },
        { type: 'separator' },
        {
          label: 'Document Outline',
          type: 'checkbox',
          checked: settings.outline,
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => setOutline(!settings.outline),
        },
        {
          label: 'Appearance',
          submenu: [
            { label: 'System', value: 'system' as const },
            { label: 'Light', value: 'light' as const },
            { label: 'Dark', value: 'dark' as const },
          ].map(({ label, value }) => ({
            label,
            type: 'radio' as const,
            checked: nativeTheme.themeSource === value,
            click: () => setTheme(value),
          })),
        },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }]),
      ],
    },
    { role: 'windowMenu' },
    ...(isMac ? [] : [{ role: 'help' as const, submenu: [checkForUpdatesItem] }]),
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/* ------------------------------------------------------------------ */
/*  Local image protocol                                              */
/* ------------------------------------------------------------------ */

function registerFileProtocol(): void {
  // Serves *images only* from the local disk, so documents can reference
  // pictures next to them. Anything else (or a missing file) is a 404,
  // which the browser shows as a broken image — the document still loads.
  protocol.handle(FILE_SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      if (url.host !== FILE_HOST) return new Response(null, { status: 404 })

      let filePath = decodeURIComponent(url.pathname)
      if (/^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1) // Windows drive

      const mime = IMAGE_MIME[extname(filePath).toLowerCase()]
      if (!mime) return new Response(null, { status: 404 })

      const info = await stat(filePath)
      if (!info.isFile()) return new Response(null, { status: 404 })

      const res = await net.fetch(pathToFileURL(filePath).toString())
      return new Response(res.body, { status: 200, headers: { 'content-type': mime } })
    } catch {
      return new Response(null, { status: 404 })
    }
  })
}

/* ------------------------------------------------------------------ */
/*  Images: embed or link                                             */
/* ------------------------------------------------------------------ */

/** Path usable as a markdown/URL reference ("img/my%20pic.png", "/C:/x.png"). */
function toUrlPath(p: string): string {
  let out = p.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(out)) out = '/' + out
  return out
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
    .join('/')
}

function timestamp(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function uniquePath(dir: string, base: string, ext: string): Promise<string> {
  for (let i = 0; ; i++) {
    const candidate = join(dir, `${base}${i ? `-${i}` : ''}${ext}`)
    try {
      await access(candidate)
    } catch {
      return candidate
    }
  }
}

async function resolveImage(req: ImageRequest): Promise<ResolvedImage | null> {
  const name = req.filePath ? basename(req.filePath) : req.name || 'image.png'
  const ext = extname(name).toLowerCase()
  const mime = req.mime || IMAGE_MIME[ext]
  // Only ever read real image files from disk.
  if (req.filePath && !IMAGE_MIME[ext]) return null
  if (!req.filePath && !req.bytes) return null

  const alt = basename(name, extname(name)).replace(/[[\]\\]/g, '') || 'image'
  const size = req.filePath ? (await stat(req.filePath)).size : req.bytes!.byteLength
  const docDir = req.docPath ? dirname(req.docPath) : null

  type Choice = 'embed' | 'link' | 'save'
  const choices: { label: string; value: Choice }[] = [{ label: 'Embed in Document', value: 'embed' }]
  const detail = ['Embed stores the image inside the markdown file. The document stays self-contained but gets larger.']
  if (req.filePath) {
    choices.push({ label: 'Link to File', value: 'link' })
    detail.push(
      docDir
        ? 'Link references the image file by a path relative to the document.'
        : 'Link references the image file by its absolute path. Save the document first to get a relative path.',
    )
  } else if (docDir) {
    choices.push({ label: 'Save Next to Document', value: 'save' })
    detail.push('Save copies the image into an "images" folder next to the document and links it.')
  } else {
    detail.push('Save the document first to store pasted images as separate files.')
  }
  if (size > EMBED_WARN_BYTES) {
    detail.push(`This image is ${(size / 1024 / 1024).toFixed(1)} MB, embedding it makes the document large.`)
  }

  const buttons = [...choices.map((c) => c.label), 'Cancel']
  const { response } = await dialog.showMessageBox(mainWindow!, {
    type: 'question',
    message: `Insert image "${name}"`,
    detail: detail.join('\n\n'),
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
  })
  const choice = choices[response]?.value
  if (!choice) return null

  if (choice === 'embed') {
    const data = req.filePath ? await readFile(req.filePath) : Buffer.from(req.bytes!)
    return { src: `data:${mime || 'image/png'};base64,${data.toString('base64')}`, alt }
  }

  if (choice === 'link') {
    const target = docDir ? relative(docDir, req.filePath!) : req.filePath!
    return { src: toUrlPath(target), alt }
  }

  // save: write clipboard data next to the document
  const imagesDir = join(docDir!, 'images')
  await mkdir(imagesDir, { recursive: true })
  const outExt = Object.keys(IMAGE_MIME).find((e) => IMAGE_MIME[e] === mime) ?? '.png'
  const target = await uniquePath(imagesDir, `pasted-image-${timestamp()}`, outExt)
  await writeFile(target, Buffer.from(req.bytes!))
  return { src: toUrlPath(relative(docDir!, target)), alt }
}

/* ------------------------------------------------------------------ */
/*  PDF export                                                        */
/* ------------------------------------------------------------------ */

// A4 in inches, and the margin on every side.
const PAGE_INCHES = { width: 8.27, height: 11.69 }
const PAGE_MARGIN_INCHES = 0.6
const CSS_PX_PER_INCH = 96

async function renderPdf(markdown: string, baseHref: string | null, options: PdfOptions): Promise<PdfRender> {
  const landscape = options.orientation === 'landscape'
  const pageWidth = landscape ? PAGE_INCHES.height : PAGE_INCHES.width
  // The hidden window is as wide as the printable area, so the layout it
  // measures is the layout that ends up on paper.
  const printableWidth = Math.round((pageWidth - 2 * PAGE_MARGIN_INCHES) * CSS_PX_PER_INCH)

  const win = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: printableWidth,
    height: 1200,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  hardenNavigation(win)

  try {
    const ready = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out rendering the document')), 30_000)
      const onReady = (event: Electron.IpcMainEvent, scale: unknown) => {
        if (event.sender !== win.webContents) return
        clearTimeout(timer)
        ipcMain.removeListener('print:ready', onReady)
        resolve(typeof scale === 'number' && Number.isFinite(scale) ? scale : 1)
      }
      ipcMain.on('print:ready', onReady)
    })

    await loadRenderer(win, 'print')
    const payload: PrintPayload = { markdown, baseHref, fitToWidth: options.fitToWidth }
    win.webContents.send('print:load', payload)
    const scale = Math.min(1, Math.max(MIN_PDF_SCALE, await ready))

    const data = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      landscape,
      scale,
      margins: {
        top: PAGE_MARGIN_INCHES,
        bottom: PAGE_MARGIN_INCHES,
        left: PAGE_MARGIN_INCHES,
        right: PAGE_MARGIN_INCHES,
      },
    })
    return { data: new Uint8Array(data), scale }
  } finally {
    win.destroy()
  }
}

/* ------------------------------------------------------------------ */
/*  External changes                                                  */
/* ------------------------------------------------------------------ */

// Open documents are watched so edits made by other programs can be
// offered for reload. The folder is watched rather than the file itself:
// many editors save by writing a new file and renaming it over the old
// one, which ends a watch on the file. Changes are detected by content, so
// our own saves (and touch-only updates) never count as a change.

const watchers = new Map<string, FSWatcher>()
const checkTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** Content last read from / written to disk, null when the file is missing. */
const diskText = new Map<string, string | null>()

async function readDisk(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

async function checkFile(path: string): Promise<void> {
  if (!watchers.has(path)) return
  let content: string | null
  try {
    content = await readDisk(path)
  } catch {
    return // unreadable for now (locked, permissions) — try again on the next event
  }
  if (!watchers.has(path) || content === diskText.get(path)) return
  diskText.set(path, content)
  const change: DiskChange = { path, content }
  mainWindow?.webContents.send('file:changed', change)
}

/** Writers often emit several events per save — wait for them to finish. */
function scheduleCheck(path: string): void {
  clearTimeout(checkTimers.get(path))
  checkTimers.set(
    path,
    setTimeout(() => {
      checkTimers.delete(path)
      checkFile(path)
    }, 200),
  )
}

function setWatched(paths: string[]): void {
  const wanted = new Set(paths)
  for (const [path, watcher] of watchers) {
    if (wanted.has(path)) continue
    watcher.close()
    watchers.delete(path)
    clearTimeout(checkTimers.get(path))
    checkTimers.delete(path)
    diskText.delete(path)
  }
  for (const path of wanted) {
    if (watchers.has(path)) continue
    const name = basename(path)
    try {
      const watcher = watch(dirname(path), (_event, filename) => {
        if (!filename || filename.toString() === name) scheduleCheck(path)
      })
      watcher.on('error', () => {
        watcher.close()
        if (watchers.get(path) === watcher) watchers.delete(path)
      })
      watchers.set(path, watcher)
    } catch {
      continue // folder gone or not watchable — the focus check can't help either
    }
    // Normally known from opening the file; otherwise take the current state.
    if (!diskText.has(path)) readDisk(path).then((c) => diskText.has(path) || diskText.set(path, c), () => {})
  }
}

/* ------------------------------------------------------------------ */
/*  Updates                                                           */
/* ------------------------------------------------------------------ */

// New versions are published as GitHub releases (see the release workflow).
// The app only points the user to them; downloading and installing stays
// manual. "latest" skips drafts and pre-releases.

const LATEST_RELEASE_URL = 'https://api.github.com/repos/Dev-Owl/clive_desktop/releases/latest'

/** Release page of a newer version, once one was found. */
let updateUrl: string | null = null
let update: UpdateInfo | null = null
let updateNoticeSent = false

/** The newest published release, null while there is none. */
async function fetchLatestRelease(): Promise<{ version: string; url: string } | null> {
  const res = await net.fetch(LATEST_RELEASE_URL, { headers: { accept: 'application/vnd.github+json' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`GitHub answered with status ${res.status}.`)
  const release = await res.json()
  const version = String(release.tag_name ?? '').replace(/^v/i, '')
  const url = String(release.html_url ?? '')
  if (!version || !url.startsWith('https://github.com/')) throw new Error('Unexpected answer from GitHub.')
  return { version, url }
}

/** True when version `a` is higher than `b` (x.y.z, pre-release suffixes ignored). */
function isNewer(a: string, b: string): boolean {
  const parts = (v: string) => v.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0)
  const pa = parts(a)
  const pb = parts(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff) return diff > 0
  }
  return false
}

/** Show the in-app update notice once the window can take it. */
function sendUpdateNotice(): void {
  if (!update || updateNoticeSent || !mainWindow || !rendererReady) return
  updateNoticeSent = true
  mainWindow.webContents.send('update:available', update)
}

function messageBox(options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  return mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)
}

/**
 * On start the check is quiet: a notice appears only when there is a new
 * version. From the menu it always answers, errors included.
 */
async function checkForUpdates(manual: boolean): Promise<void> {
  const current = app.getVersion()
  let latest: { version: string; url: string } | null
  try {
    latest = await fetchLatestRelease()
  } catch (err) {
    if (manual) {
      await messageBox({
        type: 'error',
        message: 'Could not check for updates',
        detail: (err as Error).message,
      })
    }
    return
  }

  if (latest && isNewer(latest.version, current)) {
    update = { version: latest.version, current }
    updateUrl = latest.url
    if (!manual) {
      sendUpdateNotice()
      return
    }
    const { response } = await messageBox({
      type: 'info',
      message: `CliveEdit Desktop ${latest.version} is available`,
      detail: `You are using version ${current}. Download the new version from GitHub?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (response === 0) shell.openExternal(latest.url)
  } else if (manual) {
    await messageBox({
      type: 'info',
      message: 'You’re up to date',
      detail: `CliveEdit Desktop ${current} is the newest version.`,
    })
  }
}

/* ------------------------------------------------------------------ */
/*  IPC                                                               */
/* ------------------------------------------------------------------ */

async function readMarkdown(path: string): Promise<OpenedFile> {
  const content = await readFile(path, 'utf8')
  diskText.set(path, content)
  return { path, content }
}

async function writeMarkdown(path: string, content: string): Promise<void> {
  await writeFile(path, content, 'utf8')
  diskText.set(path, content)
}

const markdownFilters = [
  { name: 'Markdown', extensions: MARKDOWN_EXTENSIONS },
  { name: 'All Files', extensions: ['*'] },
]

function registerIpc(): void {
  ipcMain.handle('dialog:open', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile', 'multiSelections'],
      filters: markdownFilters,
    })
    if (result.canceled) return []
    const files: OpenedFile[] = []
    for (const p of result.filePaths) {
      try {
        files.push(await readMarkdown(p))
        await addRecent(p)
      } catch (err) {
        dialog.showErrorBox('Could not open file', `${p}\n\n${(err as Error).message}`)
      }
    }
    return files
  })

  ipcMain.handle('file:read', async (_e, path: string) => {
    try {
      const file = await readMarkdown(path)
      await addRecent(path)
      return file
    } catch (err) {
      // Drop entries that no longer exist from the recent list.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        await setRecent(recent.filter((p) => p !== path))
      }
      return { error: (err as Error).message }
    }
  })

  ipcMain.handle('file:save', async (_e, path: string, content: string) => {
    try {
      await writeMarkdown(path, content)
      await addRecent(path)
      return { ok: true }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })

  ipcMain.handle('dialog:save-as', async (_e, suggestedName: string, content: string) => {
    const result = await dialog.showSaveDialog(mainWindow!, {
      defaultPath: suggestedName,
      filters: markdownFilters,
    })
    if (result.canceled || !result.filePath) return null
    try {
      await writeMarkdown(result.filePath, content)
      await addRecent(result.filePath)
      return result.filePath
    } catch (err) {
      dialog.showErrorBox('Could not save file', (err as Error).message)
      return null
    }
  })

  ipcMain.handle(
    'pdf:render',
    async (_e, markdown: string, baseHref: string | null, options: PdfOptions) => {
      try {
        return await renderPdf(markdown, baseHref, options)
      } catch (err) {
        return { error: (err as Error).message }
      }
    },
  )

  ipcMain.handle('pdf:save', async (_e, data: Uint8Array, docPath: string | null, title: string) => {
    const defaultName = (docPath ? basename(docPath, extname(docPath)) : title) + '.pdf'
    const defaultPath = docPath ? join(dirname(docPath), defaultName) : defaultName
    const result = await dialog.showSaveDialog(mainWindow!, {
      defaultPath,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    })
    if (result.canceled || !result.filePath) return null
    try {
      await writeFile(result.filePath, data)
      return result.filePath
    } catch (err) {
      dialog.showErrorBox('PDF export failed', (err as Error).message)
      return null
    }
  })

  ipcMain.handle('image:pick', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: Object.keys(IMAGE_MIME).map((e) => e.slice(1)) }],
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle('image:resolve', async (_e, req: ImageRequest) => {
    try {
      return await resolveImage(req)
    } catch (err) {
      dialog.showErrorBox('Could not insert image', (err as Error).message)
      return null
    }
  })

  ipcMain.on('file:watch', (event, paths: string[]) => {
    if (event.sender === mainWindow?.webContents) setWatched(paths)
  })

  ipcMain.handle('theme:get', () => nativeTheme.themeSource)
  ipcMain.handle('theme:set', (_e, theme: ThemeSetting) => setTheme(theme))

  ipcMain.handle('outline:get', () => settings.outline)
  ipcMain.handle('outline:set', (_e, visible: boolean) => setOutline(!!visible))

  ipcMain.on('update:open', () => {
    if (updateUrl) shell.openExternal(updateUrl)
  })

  ipcMain.handle('recent:get', () => recent)
  ipcMain.handle('recent:clear', () => setRecent([]))

  ipcMain.handle('dialog:unsaved', async (_e, names: string[]): Promise<UnsavedChoice> => {
    const single = names.length === 1
    const { response } = await dialog.showMessageBox(mainWindow!, {
      type: 'warning',
      buttons: [single ? 'Save' : 'Save All', "Don't Save", 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: single
        ? `Do you want to save the changes to "${names[0]}"?`
        : `You have unsaved changes in ${names.length} documents.`,
      detail: single ? 'Your changes will be lost if you don’t save them.' : names.join('\n'),
    })
    return (['save', 'discard', 'cancel'] as const)[response]
  })

  ipcMain.on('window:state', (_e, title: string, dirty: boolean) => {
    if (!mainWindow) return
    mainWindow.setTitle(title)
    if (process.platform === 'darwin') mainWindow.setDocumentEdited(dirty)
  })

  ipcMain.on('app:confirm-close', () => {
    allowClose = true
    mainWindow?.close()
  })

  ipcMain.on('app:renderer-ready', (event) => {
    if (event.sender !== mainWindow?.webContents) return
    rendererReady = true
    if (pendingPaths.length) {
      mainWindow.webContents.send('app:open-paths', pendingPaths)
      pendingPaths = []
    }
    sendUpdateNotice()
  })
}

/* ------------------------------------------------------------------ */
/*  App lifecycle                                                     */
/* ------------------------------------------------------------------ */

// Files passed on the command line (Windows / Linux file association).
const argvFiles = (argv: string[]) => argv.slice(1).filter((a) => !a.startsWith('-') && isMarkdownPath(a))

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    openPaths(argvFiles(argv))
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  // macOS: files dropped on the dock icon / opened via Finder.
  app.on('open-file', (event, path) => {
    event.preventDefault()
    openPaths([path])
  })

  app.whenReady().then(async () => {
    await loadRecent()
    await loadSettings()
    nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(windowBackground()))
    registerFileProtocol()
    registerIpc()
    buildMenu()
    pendingPaths.push(...argvFiles(process.argv))
    createMainWindow()
    checkForUpdates(false)

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
