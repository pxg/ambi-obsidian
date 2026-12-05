// The plugin's sync engine, without Obsidian: the mapped folders, each a core vault (vault-sync.ts),
// Obsidian's file events routed to the most specific mapped folder, syncs scheduled from the events
// socket, local changes and a timer, and open notes joined to their live rooms. main.ts wires this
// to Obsidian; the tests drive it directly.
import type * as Y from "yjs"
import type { Awareness } from "y-protocols/awareness"
import { CoreApi, SignedOut, clientName } from "./api.ts"
import { EventsSocket } from "./events.ts"
import { LiveNote } from "./live.ts"
import type { Platform } from "./platform.ts"
import { VaultStore } from "./store.ts"
import { cleanFolder, inside, isSynced, joinPath } from "./util.ts"
import { VaultSync } from "./vault-sync.ts"

export interface Mapping {
  /** A folder of the Obsidian vault, "" for its root. */
  folder: string
  /** The core vault: a shared set's id. */
  vault: string
  /** The shared set's name, for showing. */
  name?: string
  /** The account's own vault (the whole Obsidian vault, synced with the phone), not a set of shared notes. */
  personal?: boolean
}

export interface Settings {
  server: string
  session: string | null
  /** The name shown beside this device's cursor. */
  name: string
  mappings: Mapping[]
}

/** How the sync is going, for the status icon's menu. */
export interface Stats {
  notes: number
  files: number
  /** Notes and files with a change the server hasn't had. */
  waiting: number
  /** When every linked folder had last synced, or null if one hasn't yet. */
  syncedAt: number | null
}

export type Status = "signin" | "syncing" | "offline" | "live" | "idle"

/** How often the engine looks for a sync to run. */
export const TICK_MS = 1000
/** A vault with changes waiting is synced at least this often, */
export const PENDING_MS = 4000
/** and every vault this often, in case an event was missed. */
export const POLL_MS = 60_000
/** Deletes wait this long, so deleting a whole mapped folder is seen as that, not as deleting each note. */
export const DELETE_WAIT_MS = 400

interface Entry {
  mapping: Mapping
  store: VaultStore
  sync: VaultSync
  events: EventsSocket
  wanted: boolean
  lastSync: number
  failures: number
  nextTry: number
  state: "idle" | "syncing" | "ok" | "offline" | "signedout"
  /** The sync running is only a routine check (nothing to send, nothing heard of): not shown as syncing. */
  quiet: boolean
}

export interface OpenNote {
  /** The text the editor must show before it binds. */
  text: string
  doc: Y.Doc
  ytext: Y.Text
  awareness: Awareness
  release(): Promise<void>
}

export class Ambi {
  platform: Platform
  settings: () => Settings
  /** Asked to forget a mapping whose folder was deleted (the notes stay in the shared vault). */
  onUnmap: (mapping: Mapping) => void = () => {}
  /** A mapped folder was renamed, so its mapping changed: the settings want saving. */
  onMappingsChanged: () => void = () => {}
  onStatus: (status: Status) => void = () => {}
  /** A big upload or download's progress, as words for the status bar; null when it's done. */
  onProgress: (text: string | null) => void = () => {}
  private entries = new Map<string, Entry>()
  private open = new Map<string, { live: LiveNote; entry: Entry; id: string; count: number }>()
  private tick: unknown = null
  private status: Status = "idle"
  private deletes: { path: string; folder: boolean }[] = []
  private deleteTimer: unknown = null

  constructor(platform: Platform, settings: () => Settings) {
    this.platform = platform
    this.settings = settings
  }

  private session = () => this.settings().session
  private client = () => clientName(this.settings().name, this.platform.device)

  async start(): Promise<void> {
    for (const mapping of this.settings().mappings) await this.attach(mapping)
    this.tick = this.platform.timers.setInterval(() => this.onTick(), TICK_MS)
    this.report()
  }

  async stop(): Promise<void> {
    if (this.tick) this.platform.timers.clearInterval(this.tick)
    this.tick = null
    for (const open of this.open.values()) open.live.destroy()
    this.open.clear()
    for (const entry of this.entries.values()) {
      entry.events.stop()
      await entry.sync.close()
    }
    this.entries.clear()
  }

  /** Starts syncing a mapped folder. A folder not linked yet waits for `link`. */
  async attach(mapping: Mapping): Promise<void> {
    if (this.entries.has(mapping.vault)) return
    const folder = cleanFolder(mapping.folder)
    const store = new VaultStore(this.platform.disk, mapping.vault)
    await store.load()
    const entry: Entry = {
      mapping: { ...mapping, folder },
      store,
      sync: null as unknown as VaultSync,
      events: null as unknown as EventsSocket,
      wanted: true,
      lastSync: 0,
      failures: 0,
      nextTry: 0,
      state: "idle",
      quiet: false,
    }
    entry.sync = new VaultSync({
      vault: mapping.vault,
      folder,
      api: new CoreApi(this.platform.http, this.settings().server, mapping.vault, this.session, this.client),
      store,
      files: this.platform.files,
      timers: this.platform.timers,
      log: (message) => this.platform.log(message),
      owns: (path) => this.route(path)?.entry === entry,
    })
    entry.sync.onLocalChange = () => this.want(entry)
    entry.sync.onProgress = (what, done, total, kind = "notes") => {
      this.onProgress(done >= total ? null : `${what === "upload" ? "Uploading" : "Downloading"} ${done.toLocaleString()} of ${total.toLocaleString()} ${kind}`)
    }
    entry.events = new EventsSocket({
      server: this.settings().server,
      vault: mapping.vault,
      session: this.session,
      WebSocket: this.platform.WebSocket,
      timers: this.platform.timers,
      onChanged: (seq) => { if (seq !== entry.store.seq) this.want(entry) },
      // Reconnecting, the feed is read whatever the socket says, so nothing missed while away is lost.
      onConnected: (connected) => { if (connected) this.want(entry) },
    })
    this.entries.set(mapping.vault, entry)
    if (store.linked) {
      await entry.sync.reconcile()
      entry.events.start()
    }
  }

  async detach(vault: string): Promise<void> {
    const entry = this.entries.get(vault)
    if (!entry) return
    for (const [key, open] of this.open) {
      if (open.entry === entry) {
        open.live.destroy()
        this.open.delete(key)
      }
    }
    entry.events.stop()
    await entry.sync.close()
    this.entries.delete(vault)
    this.report()
  }

  /** Stops syncing a folder and forgets its local store. The files and the server's notes stay. */
  async unmap(vault: string): Promise<void> {
    const entry = this.entries.get(vault)
    const store = entry?.store ?? new VaultStore(this.platform.disk, vault)
    if (!entry) await store.load()
    await this.detach(vault)
    await store.erase()
  }

  /** Whether a path in the vault syncs at all: a path the core takes that the vault's .gitignore doesn't leave out. */
  private syncs(path: string): boolean {
    return isSynced(path) && !this.platform.files.ignored?.(path)
  }

  /** The note an editor at `path` would bind to, as "vault:id", or null. */
  noteKey(path: string): string | null {
    const at = this.linkedRoute(path)
    const note = at?.entry.sync.noteAt(at.rel)
    // A whole file (a note over 512 KB, say) is never live: Obsidian saving it is an ordinary change.
    return at && note && !note.file ? `${at.entry.mapping.vault}:${note.id}` : null
  }

  vaultSync(vault: string): VaultSync | null {
    return this.entries.get(vault)?.sync ?? null
  }

  isLinked(vault: string): boolean {
    return this.entries.get(vault)?.store.linked ?? false
  }

  /** The mapped folder a path belongs to: the most specific one that holds it. */
  route(path: string): { entry: Entry; rel: string } | null {
    let best: { entry: Entry; rel: string } | null = null
    for (const entry of this.entries.values()) {
      const rel = inside(entry.mapping.folder, path)
      if (rel === null) continue
      if (!best || entry.mapping.folder.length > best.entry.mapping.folder.length) best = { entry, rel }
    }
    return best
  }

  /** A path in a linked folder, or null. Files in folders not linked yet are left alone. */
  private linkedRoute(path: string): { entry: Entry; rel: string } | null {
    const found = this.route(path)
    return found && found.entry.store.linked ? found : null
  }

  // MARK: Obsidian's file events (full vault paths)

  async fileCreated(path: string): Promise<void> {
    if (!this.syncs(path)) return
    const at = this.linkedRoute(path)
    if (at) await at.entry.sync.fileCreated(at.rel)
  }

  async fileModified(path: string): Promise<void> {
    if (!this.syncs(path)) return
    const at = this.linkedRoute(path)
    if (at) await at.entry.sync.fileModified(at.rel)
  }

  async fileRenamed(oldPath: string, path: string): Promise<void> {
    const from = this.syncs(oldPath) ? this.linkedRoute(oldPath) : null
    const to = this.syncs(path) ? this.linkedRoute(path) : null
    if (from && to && from.entry === to.entry) return from.entry.sync.fileRenamed(from.rel, to.rel)
    // Moved between folders: out of one vault and into another.
    if (from) await from.entry.sync.fileDeleted(from.rel)
    if (to) await to.entry.sync.fileCreated(to.rel)
  }

  /** A folder moved: a mapped folder keeps its mapping under the new name; the notes inside move. */
  async folderRenamed(oldPath: string, path: string): Promise<void> {
    const old = cleanFolder(oldPath)
    const now = cleanFolder(path)
    if (!old) return
    let remapped = false
    for (const entry of this.entries.values()) {
      const rest = entry.mapping.folder === old ? "" : inside(old, entry.mapping.folder)
      if (rest === null) continue
      const folder = joinPath(now, rest).replace(/\/$/, "")
      entry.mapping.folder = folder
      entry.sync.folder = folder
      const mapping = this.settings().mappings.find((m) => m.vault === entry.mapping.vault)
      if (mapping) mapping.folder = folder
      remapped = true
    }
    if (remapped) this.onMappingsChanged()
    // Notes inside the folder (but not a mapped folder moved whole) move with it. If Obsidian also
    // sends an event for each file, those find the notes already moved.
    for (const entry of [...this.entries.values()]) {
      if (!entry.store.linked) continue
      for (const note of entry.sync.liveNotes()) {
        const full = entry.sync.full(note.path)
        const rest = inside(old, full)
        if (rest !== null) await this.fileRenamed(full, joinPath(now, rest))
      }
    }
  }

  /**
   * A change Obsidian doesn't report as a file event: a file in a dot folder (.obsidian…) or a dot file,
   * which it doesn't index. A `.gitignore` changing reads the rules again: notes it now leaves out stop
   * syncing, and files it lets back in are taken up.
   */
  async hiddenChanged(path: string): Promise<void> {
    if (path === ".gitignore" || path.endsWith("/.gitignore")) {
      for (const entry of this.entries.values()) {
        if (!entry.store.linked) continue
        await entry.sync.reconcile()
        this.want(entry)
      }
    }
    if (!isSynced(path)) return
    if (await this.platform.files.exists(path)) {
      const at = this.syncs(path) ? this.linkedRoute(path) : null
      if (!at) return
      if (at.entry.sync.noteAt(at.rel)) await at.entry.sync.fileModified(at.rel)
      else await at.entry.sync.fileCreated(at.rel)
    } else if (!(await this.platform.files.folderExists(path))) {
      this.fileDeleted(path)
    }
  }

  fileDeleted(path: string): void {
    this.deletes.push({ path, folder: false })
    this.planDeletes()
  }

  folderDeleted(path: string): void {
    this.deletes.push({ path: cleanFolder(path), folder: true })
    this.planDeletes()
  }

  private planDeletes(): void {
    if (this.deleteTimer) return
    this.deleteTimer = this.platform.timers.setTimeout(() => {
      this.deleteTimer = null
      this.flushDeletes().catch((error: unknown) => this.platform.log(`ambi: ${error instanceof Error ? error.message : String(error)}`))
    }, DELETE_WAIT_MS)
  }

  /**
   * Deletes, once they've settled. A mapped folder that's gone is unmapped rather than taken as
   * every note in it deleted: deleting the folder here mustn't empty the shared vault for everyone.
   */
  async flushDeletes(): Promise<void> {
    if (this.deleteTimer) this.platform.timers.clearTimeout(this.deleteTimer)
    this.deleteTimer = null
    const deletes = this.deletes
    this.deletes = []
    for (const entry of [...this.entries.values()]) {
      const folder = entry.mapping.folder
      const covered = deletes.some((d) => d.folder && (d.path === folder || inside(d.path, folder) !== null))
      if (folder && covered && !(await this.platform.files.folderExists(folder))) {
        const mapping = entry.mapping
        await this.detach(mapping.vault)
        this.onUnmap(mapping)
      }
    }
    for (const { path, folder } of deletes) {
      if (!folder) {
        if (!this.syncs(path)) continue
        const at = this.linkedRoute(path)
        if (!at) continue
        // Made again since (a daily note, say): the note goes on with what the file holds now.
        if (await this.platform.files.exists(path)) await at.entry.sync.fileModified(at.rel)
        else await at.entry.sync.fileDeleted(at.rel)
        continue
      }
      for (const entry of this.entries.values()) {
        if (!entry.store.linked) continue
        for (const note of entry.sync.liveNotes()) {
          const full = entry.sync.full(note.path)
          if (inside(path, full) !== null && this.route(full)?.entry === entry) await entry.sync.fileDeleted(note.path)
        }
      }
    }
  }

  // MARK: Open notes

  /**
   * Binds an editor to the note at `path`: the note's Yjs document, joined to its live room. Null if
   * the path isn't a note in a linked folder (yet). `editorText` is what the editor shows now.
   */
  openNote(path: string, editorText: string): OpenNote | null {
    const at = this.linkedRoute(path)
    const session = this.session()
    if (!at || !session) return null
    const note = at.entry.sync.noteAt(at.rel)
    if (!note || note.file) return null
    const key = `${at.entry.mapping.vault}:${note.id}`
    const text = at.entry.sync.prepareBind(note.id, editorText)
    let open = this.open.get(key)
    if (!open) {
      const doc = at.entry.sync.bind(note.id)
      const live = new LiveNote({
        server: this.settings().server,
        vault: at.entry.mapping.vault,
        id: note.id,
        session,
        doc,
        name: this.settings().name,
        client: this.client(),
        WebSocket: this.platform.WebSocket,
      })
      at.entry.sync.markRemote(live.provider)
      open = { live, entry: at.entry, id: note.id, count: 0 }
      this.open.set(key, open)
    }
    open.count++
    const held = open
    let released = false
    return {
      text,
      doc: held.live.doc,
      ytext: held.live.doc.getText("note"),
      awareness: held.live.awareness,
      release: async () => {
        if (released) return
        released = true
        held.count--
        if (held.count > 0) return
        held.live.destroy()
        this.open.delete(key)
        await held.entry.sync.unbind(held.id)
        // Leaving a note, a sync confirms everything typed in it is stored (CORE.md).
        this.want(held.entry)
      },
    }
  }

  // MARK: Linking a folder

  /** How many notes a first link would upload from the folder and download from the vault. */
  async planLink(vault: string): Promise<{ local: number; remote: number }> {
    const entry = this.entries.get(vault)
    if (!entry) throw new Error("not mapped")
    const { notes } = await entry.sync.api.changes(0)
    return { local: (await entry.sync.localFiles()).length, remote: notes.filter((note) => !note.deleted).length }
  }

  async link(vault: string): Promise<{ uploaded: number; downloaded: number }> {
    const entry = this.entries.get(vault)
    if (!entry) throw new Error("not mapped")
    const result = await entry.sync.link()
    entry.events.start()
    entry.lastSync = this.platform.timers.now()
    entry.state = "ok"
    this.report()
    return result
  }

  // MARK: Syncing

  /** The session changed (signed in or out): everything connects again with it. */
  sessionChanged(): void {
    for (const entry of this.entries.values()) {
      entry.failures = 0
      entry.nextTry = 0
      entry.state = "idle"
      if (entry.store.linked) entry.events.restart()
      this.want(entry)
    }
    this.report()
  }

  private want(entry: Entry): void {
    entry.wanted = true
  }

  /** Syncs every linked folder now, and waits for it. */
  async syncNow(): Promise<void> {
    for (const entry of this.entries.values()) {
      entry.nextTry = 0
      await this.run(entry)
    }
  }

  private onTick(): void {
    const now = this.platform.timers.now()
    for (const entry of this.entries.values()) {
      if (!entry.store.linked || entry.state === "syncing" || entry.state === "signedout" || now < entry.nextTry) continue
      const due = entry.wanted || (entry.sync.pending() && now - entry.lastSync >= PENDING_MS) || now - entry.lastSync >= POLL_MS
      if (due) this.run(entry, !entry.wanted && !entry.sync.pending()).catch(() => {})
    }
  }

  private async run(entry: Entry, quiet = false): Promise<void> {
    if (!entry.store.linked) return
    // Only when all was well: a retry while offline is still offline until it works.
    entry.quiet = quiet && entry.state === "ok"
    if (!this.session()) {
      entry.state = "signedout"
      this.report()
      return
    }
    entry.wanted = false
    entry.state = "syncing"
    this.report()
    try {
      await entry.sync.sync()
      entry.state = "ok"
      entry.failures = 0
      entry.lastSync = this.platform.timers.now()
    } catch (error) {
      if (error instanceof SignedOut) {
        entry.state = "signedout"
      } else {
        // Offline, or the server's having trouble: tried again later, waiting longer each time.
        entry.state = "offline"
        entry.failures++
        entry.nextTry = this.platform.timers.now() + Math.min(60_000, 1000 * 2 ** Math.min(entry.failures, 6))
        this.platform.log(`ambi: sync of ${entry.mapping.vault} failed: ${(error as Error)?.message}`)
      }
    }
    this.report()
  }

  stats(): Stats {
    const stats: Stats = { notes: 0, files: 0, waiting: 0, syncedAt: null }
    const times: number[] = []
    for (const entry of this.entries.values()) {
      if (!entry.store.linked) continue
      for (const note of entry.sync.liveNotes()) {
        if (note.file) stats.files++
        else stats.notes++
      }
      const unsent = [...entry.store.notes.values()].filter((note) => note.unsent).map((note) => note.id)
      stats.waiting += new Set([...entry.store.ops.map((op) => op.id), ...unsent]).size
      times.push(entry.lastSync)
    }
    if (times.length && Math.min(...times) > 0) stats.syncedAt = Math.min(...times)
    return stats
  }

  currentStatus(): Status {
    return this.status
  }

  private report(): void {
    const entries = [...this.entries.values()].filter((entry) => entry.store.linked)
    let status: Status
    if (!this.session() || entries.some((entry) => entry.state === "signedout")) status = "signin"
    else if (!entries.length) status = "idle"
    else if (entries.some((entry) => entry.state === "syncing" && !entry.quiet)) status = "syncing"
    else if (entries.some((entry) => entry.state === "offline")) status = "offline"
    else status = "live"
    if (status === this.status) return
    this.status = status
    this.onStatus(status)
  }
}
