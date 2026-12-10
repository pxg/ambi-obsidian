// Ambi's Obsidian plugin (sync phase 2): folders of an Obsidian vault as live, shared Ambi vaults on
// the real-time core (Server/CORE.md). The sync engine is src/ambi.ts and knows nothing of Obsidian;
// this file wires it to Obsidian's files, editors, status bar, settings and obsidian:// links.
import { type Editor, type EventRef, MarkdownView, Menu, Notice, Platform as Device, Plugin, TFile, TFolder, normalizePath, setIcon, setTooltip } from "obsidian"
import { Ambi, type Mapping, type Settings } from "./src/ambi.ts"
import { CoreApi, personalVault, sessionFromCode, signInURL } from "./src/api.ts"
import { firstSync, newSecret } from "./src/connect.ts"
import { EditorBindings } from "./src/editor-binding.ts"
import { changedStretch, movingDoneTasks } from "./src/done-tasks.ts"
import { ObsidianFiles, PluginDisk, hidden, obsidianHttp } from "./src/obsidian-platform.ts"
import { realTimers, type Platform } from "./src/platform.ts"
import { AmbiSettingTab, DEFAULT_SERVER } from "./src/settings-tab.ts"
import { StatusBar, menuLines, syncedMessage } from "./src/status-bar.ts"
import { isServerAddress, isVaultId } from "./src/util.ts"

/** The session is kept in Obsidian's local storage for this vault, not in data.json, so a tool that syncs or commits .obsidian never carries it. */
const SESSION_KEY = "ambi-session"

export default class AmbiPlugin extends Plugin {
  settings: Settings = { server: DEFAULT_SERVER, session: null, name: "", mappings: [] }
  ambi: Ambi | null = null
  bindings: EditorBindings | null = null
  platform!: Platform
  private settingTab: AmbiSettingTab | null = null
  private statusBar: StatusBar | null = null
  /** The secret of the sign-in under way, which only this Obsidian has. */
  private signingIn: string | null = null
  /** Obsidian's file events, handled one at a time, in order, as the engine expects. */
  private queue: Promise<void> = Promise.resolve()

  async onload(): Promise<void> {
    await this.loadSettings()
    this.platform = {
      http: obsidianHttp,
      WebSocket: window.WebSocket,
      files: new ObsidianFiles(this.app),
      disk: new PluginDisk(this.app, normalizePath(`${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/state`)),
      timers: realTimers,
      device: `Obsidian on ${Device.isIosApp ? (Device.isTablet ? "iPad" : "iPhone") : Device.isAndroidApp ? "Android" : Device.isMacOS ? "Mac" : Device.isWin ? "Windows" : "Linux"}`,
      log: (message) => console.debug(message),
    }
    this.bindings = new EditorBindings(this.app.workspace, () => this.ambi, async (path) => {
      const file = this.app.vault.getFileByPath(path)
      return file ? this.app.vault.read(file) : null
    })
    this.registerEditorExtension(this.bindings.extension())
    this.settingTab = new AmbiSettingTab(this.app, this)
    this.addSettingTab(this.settingTab)

    this.addStatus()

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.syncNow() })
    // "Archive done tasks", as in the app's ••• menu: a command, for a hotkey or the mobile toolbar,
    // the note's ⋯ menu, and an icon in the note's header while it has ticked tasks. The id stays
    // move-done-tasks so hotkeys already set keep working.
    this.addCommand({
      id: "move-done-tasks",
      name: "Archive done tasks",
      icon: "archive",
      editorCallback: (editor) => this.moveDoneTasks(editor),
    })
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file, source) => {
      if (source !== "more-options" || !(file instanceof TFile) || file.extension !== "md") return
      menu.addItem((item) => item.setTitle("Archive done tasks").setIcon("archive").setSection("action")
        .onClick(() => this.archiveIn(file)))
    }))
    // The header icon: the ⋯ menu's order is Obsidian's, so this keeps archiving one tap away.
    let archiveTimer: ReturnType<typeof setTimeout> | undefined
    const refreshArchive = () => {
      clearTimeout(archiveTimer)
      archiveTimer = setTimeout(() => this.showArchiveAction(), 300)
    }
    this.register(() => clearTimeout(archiveTimer))
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.showArchiveAction()))
    this.registerEvent(this.app.workspace.on("layout-change", () => this.showArchiveAction()))
    this.registerEvent(this.app.workspace.on("editor-change", refreshArchive))
    this.registerEvent(this.app.vault.on("modify", refreshArchive))
    this.app.workspace.onLayoutReady(() => this.showArchiveAction())
    this.watchForUpdates()

    // The GitHub sign-in ends at obsidian://ambi?code=<one-time code>. Any web page can open such a link,
    // so it only counts during a sign-in started here, and the server checks it's the same one.
    this.registerObsidianProtocolHandler("ambi", async (params) => {
      if (!params.code) return
      if (!this.signingIn) {
        new Notice("Ambi: to sign in, start from Ambi's settings")
        return
      }
      try {
        await this.setSession(await sessionFromCode(this.platform.http, this.settings.server, params.code, this.signingIn))
        this.signingIn = null
        new Notice("Ambi: signed in")
        this.settingTab?.display()
      } catch (error) {
        new Notice(`Ambi: sign-in didn't work (${(error as Error).message}). Try again from the settings.`)
      }
    })

    // Files are listened to once the vault has loaded: before that Obsidian reports every file as new.
    this.app.workspace.onLayoutReady(async () => {
      await this.startEngine()
      this.registerEvent(this.app.vault.on("create", (file) => {
        if (file instanceof TFile) this.handle(async (ambi) => { await ambi.fileCreated(file.path); this.bindings?.refresh() })
      }))
      this.registerEvent(this.app.vault.on("modify", (file) => {
        // A save can be what an editor waits for to bind (it binds only showing what's on disk).
        if (file instanceof TFile) this.handle(async (ambi) => { await ambi.fileModified(file.path); this.bindings?.refresh() })
      }))
      this.registerEvent(this.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.handle(async (ambi) => ambi.fileDeleted(file.path))
        else if (file instanceof TFolder) this.handle(async (ambi) => ambi.folderDeleted(file.path))
      }))
      this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile) this.handle(async (ambi) => { await ambi.fileRenamed(oldPath, file.path); this.bindings?.refresh() })
        else if (file instanceof TFolder) this.handle((ambi) => ambi.folderRenamed(oldPath, file.path))
      }))
      // Files Obsidian doesn't index (dot folders such as .obsidian, dot files such as .gitignore) only
      // show up in its raw file events, which its typed API leaves out.
      const rawEvents = this.app.vault as unknown as { on(name: "raw", fn: (path: string) => void): EventRef }
      this.registerEvent(rawEvents.on("raw", (path) => {
        if (hidden(path)) this.handle((ambi) => ambi.hiddenChanged(normalizePath(path)))
      }))
      this.registerEvent(this.app.workspace.on("layout-change", () => this.bindings?.refresh()))
      this.registerEvent(this.app.workspace.on("file-open", () => this.bindings?.refresh()))
      this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.bindings?.refresh()))
    })
  }

  /**
   * A newer build copied into the plugin's folder while Obsidian runs (the settings
   * would stay the old ones until Obsidian was reopened): it says so, once, with a
   * button that reloads Ambi in place.
   */
  private watchForUpdates(): void {
    const file = normalizePath(`${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/main.js`)
    let loaded: number | null = null
    let told = false
    const check = async () => {
      let stat: { mtime: number } | null = null
      try {
        stat = await this.app.vault.adapter.stat(file)
      } catch {
        return
      }
      if (!stat) return
      if (loaded === null) {
        loaded = stat.mtime
        return
      }
      if (told || stat.mtime === loaded) return
      told = true
      const fragment = createFragment()
      fragment.createSpan({ text: "Ambi has been updated. " })
      const button = fragment.createEl("button", { text: "Reload Ambi" })
      const notice = new Notice(fragment, 0)
      button.addEventListener("click", () => {
        notice.hide()
        void reloadPlugin(this.app, this.manifest.id)
      })
    }
    void check()
    this.registerInterval(window.setInterval(() => void check(), 30_000))
  }

  /** Ambi's icon in the status bar, always green, with a menu on click (src/status-bar.ts). */
  private addStatus(): void {
    const item = this.addStatusBarItem()
    item.addClass("ambi-status", "mod-clickable")
    const icon = item.createSpan({ cls: "status-bar-item-icon" })
    const words = item.createSpan()
    item.onClickEvent((event) => this.showStatusMenu(event))
    let drawn = ""
    this.statusBar = new StatusBar(realTimers, (view) => {
      if (view.icon !== drawn) {
        drawn = view.icon
        setIcon(icon, view.icon)
        const svg = icon.firstElementChild
        if (view.icon === "sync-small" && svg && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
          svg.animate([{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }], { duration: 2000, iterations: Infinity })
        }
      }
      words.setText(view.words ?? "")
      words.setCssStyles({ marginInlineStart: view.words ? "4px" : "" })
      setTooltip(item, view.detail, { placement: "top" })
    })
  }

  private showStatusMenu(event: MouseEvent): void {
    const menu = new Menu()
    if (this.ambi) {
      for (const line of menuLines(this.ambi.currentStatus(), this.ambi.stats())) menu.addItem((item) => item.setTitle(line).setIsLabel(true))
      menu.addSeparator()
    }
    menu.addItem((item) => item.setTitle("Sync now").setIcon("refresh-cw").onClick(() => this.syncNow()))
    menu.addItem((item) => item.setTitle("Ambi settings").setIcon("settings").onClick(() => {
      // Opening a plugin's settings isn't in Obsidian's typed API.
      const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting
      setting?.open()
      setting?.openTabById(this.manifest.id)
    }))
    menu.showAtMouseEvent(event)
  }

  onunload(): void {
    this.statusBar?.stop()
    this.bindings?.unbindAll()
    void this.ambi?.stop()
    this.ambi = null
  }

  private handle(fn: (ambi: Ambi) => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.ambi) await fn(this.ambi)
    }).catch((error: unknown) => console.error(`ambi: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** (Re)starts the engine with the settings as they are now. */
  async startEngine(): Promise<void> {
    this.bindings?.unbindAll()
    await this.ambi?.stop()
    const ambi = new Ambi(this.platform, () => this.settings)
    ambi.onStatus = (status) => this.statusBar?.status(status)
    ambi.onProgress = (text) => this.statusBar?.progress(text)
    ambi.onUnmap = (mapping) => {
      this.settings.mappings = this.settings.mappings.filter((m) => m.vault !== mapping.vault)
      void this.saveSettings({ restart: false })
      new Notice(`Ambi: "${mapping.folder}" was deleted here, so it's no longer shared from this vault. The shared notes are still on Ambi.`)
    }
    ambi.onMappingsChanged = () => { void this.saveSettings({ restart: false }) }
    this.ambi = ambi
    await ambi.start()
    this.statusBar?.status(ambi.currentStatus())
    this.bindings?.refresh()
  }

  private async syncNow(): Promise<void> {
    if (!this.ambi) return
    if (!this.settings.session) {
      new Notice("Ambi: sign in first, in the plugin's settings")
      return
    }
    await this.ambi.syncNow()
    if (this.ambi) new Notice(syncedMessage(this.ambi.currentStatus()))
  }

  /** Opens GitHub's sign-in in the browser, which comes back to this Obsidian. */
  async signIn(): Promise<void> {
    this.signingIn = newSecret()
    window.open(await signInURL(this.settings.server, this.signingIn))
  }

  async setSession(session: string | null): Promise<void> {
    this.settings.session = session
    this.app.saveLocalStorage(SESSION_KEY, session)
    this.ambi?.sessionChanged()
    this.bindings?.unbindAll()
    this.bindings?.refresh()
  }

  async addMapping(mapping: Mapping): Promise<void> {
    // The id goes into the server's addresses and the plugin's own folder: only one the server makes.
    if (!isVaultId(mapping.vault)) throw new Error("the sync server sent a vault id that isn't one")
    this.settings.mappings.push(mapping)
    await this.saveSettings({ restart: false })
    await this.ambi?.attach(mapping)
  }

  /** Moves the note's ticked tasks to its Done section, as one undoable edit, keeping the caret's line. */
  /** Archives the done tasks in a note, through its editor when it's open for editing (one undo). */
  archiveIn(file: TFile) {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView)
    if (view?.file === file && view.getMode() === "source") this.moveDoneTasks(view.editor)
    else void this.app.vault.process(file, (text) => movingDoneTasks(text) ?? text)
  }

  private archiveActions = new WeakMap<MarkdownView, HTMLElement>()

  /** The open note's archive icon, shown only while it has ticked tasks to archive. */
  showArchiveAction() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView)
    if (!view) return
    let action = this.archiveActions.get(view)
    if (!action) {
      action = view.addAction("archive", "Archive done tasks", () => { if (view.file) this.archiveIn(view.file) })
      this.archiveActions.set(view, action)
    }
    // At the far right, after ⋯, so it's always in the same place (10 Dec: "better for muscle
    // memory"). Obsidian puts new actions at the left; moved each time in case others were added since.
    if (action.nextElementSibling) action.parentElement?.appendChild(action)
    const text = view.getMode() === "source" ? view.editor.getValue() : view.data
    action.style.display = movingDoneTasks(text) === null ? "none" : ""
  }

  moveDoneTasks(editor: Editor) {
    const before = editor.getValue()
    const after = movingDoneTasks(before)
    if (after === null) {
      new Notice("No done tasks to archive")
      return
    }
    const { from, to, text } = changedStretch(before, after)
    editor.transaction({ changes: [{ from: editor.offsetToPos(from), to: editor.offsetToPos(to), text }] })
    this.showArchiveAction()
  }

  /** What Start syncing will do to this vault and the phone's notes, to say before it's done. */
  async describeFirstSync(): Promise<string> {
    const { session, server } = this.settings
    if (!session) return ""
    const vault = await personalVault(this.platform.http, server, session)
    const { notes } = await new CoreApi(this.platform.http, server, vault.id, () => session).changes(0)
    const remote = notes.filter((note) => !note.deleted && !note.file && note.path.endsWith(".md") && !hidden(note.path))
    return firstSync(this.app.vault.getMarkdownFiles().map((file) => file.path), remote.map((note) => note.path))
  }

  /** Syncs the whole vault with the account's own vault on Ambi: the one action most people need. */
  async syncWholeVault(): Promise<void> {
    const session = this.settings.session
    if (!session || !this.ambi) return
    try {
      const vault = await personalVault(this.platform.http, this.settings.server, session)
      if (!this.settings.mappings.some((m) => m.vault === vault.id)) {
        await this.addMapping({ folder: "", vault: vault.id, name: vault.name, personal: true })
      }
      const done = await this.ambi.link(vault.id)
      this.bindings?.refresh()
      new Notice(`Ambi: this vault syncs with your phone now (${done.uploaded.toLocaleString()} notes copied up, ${done.downloaded.toLocaleString()} down).`)
    } catch (error) {
      new Notice(`Ambi: the first sync didn't finish (${(error as Error).message}). Try again from the settings; nothing is lost.`)
    }
  }

  async removeMapping(vault: string): Promise<void> {
    this.bindings?.unbindAll()
    await this.ambi?.unmap(vault)
    this.settings.mappings = this.settings.mappings.filter((m) => m.vault !== vault)
    await this.saveSettings({ restart: false })
    this.bindings?.refresh()
  }

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<Settings>
    this.settings = {
      // Only an https address with a host and nothing else (security review, 4 Dec).
      server: isServerAddress(saved.server) ? saved.server : DEFAULT_SERVER,
      session: (this.app.loadLocalStorage(SESSION_KEY) as string | null) ?? null,
      name: typeof saved.name === "string" ? saved.name : "",
      mappings: Array.isArray(saved.mappings) ? saved.mappings.filter((m) => isVaultId(m?.vault)) : [],
    }
  }

  async saveSettings({ restart }: { restart: boolean }): Promise<void> {
    const { server, name, mappings } = this.settings
    await this.saveData({ server, name, mappings })
    if (restart) await this.startEngine()
  }
}

/** Turns the plugin off and on again, as Settings → Community plugins does, so Obsidian loads its new build. */
async function reloadPlugin(app: unknown, id: string): Promise<void> {
  // Obsidian's plugin manager isn't in its typed API; every plugin-reloading tool uses these two calls.
  const plugins = (app as { plugins?: { disablePlugin(id: string): Promise<void>; enablePlugin(id: string): Promise<void> } }).plugins
  if (!plugins) {
    new Notice("Ambi: reopen Obsidian to use the new version")
    return
  }
  await plugins.disablePlugin(id)
  await plugins.enablePlugin(id)
}
