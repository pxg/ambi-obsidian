// One mapped folder as a core vault (Server/CORE.md), the plugin's counterpart of the phone's
// CoreVault (Sources/CoreVault.swift). Every change is made on the local store first, so it all
// works offline; `sync()` sends and receives whenever the server can be reached:
//
//   operations first, in order  →  the unsent notes' Yjs state  →  the change feed and what changed
//
// The store's Yjs state is the truth; the markdown files are copies. Clients exchange Yjs updates
// only. Text becomes Yjs only as an edit against the note's own Yjs text (`editText`), when someone
// changed a file outside the editor, and then from the text the plugin last wrote to that file, so
// changes that arrived since are kept rather than undone.
import * as Y from "yjs"
import diff from "fast-diff"
// The phone editor's own algorithms, so both turn text into the same Yjs edits.
// @ts-ignore: plain JavaScript without types
import { lineDiff, rebaseTyping } from "./live-rebase.js"
import { ServerError, type Change, type CoreApi, type Op, type Synced } from "./api.ts"
import type { Timers, VaultFiles } from "./platform.ts"
import type { NoteRecord, VaultStore } from "./store.ts"
import { FILE_LARGEST, TEXT_LARGEST, UPDATE_LARGEST, fingerprint, fromBase64, inBatches, isHash, isId, isSynced, isText, joinPath, numbered, samePath, sha256, toBase64, uuid, validNotePath } from "./util.ts"

/** Origins of Yjs updates that came from the server, which never mark a note unsent. */
const SERVER = "server"
const LOAD = "load"
/** Origin of an edit made from a file's text. */
const FILE = "file"
const SYNC_MOST = 50
/** The most operations the server answers in one call (Server/src/core.js, OPS_MOST). */
const OPS_MOST = 200
/** Sync calls in flight at once for a big upload or download. */
const PARALLEL = 4
/** Whole files sent or fetched at once. */
const FILES_PARALLEL = 4
/**
 * A write whose file event never came is forgotten after this long. Normally the event comes and
 * uses it up, so a person later putting the file back to that text is still an edit.
 */
const OWN_WRITE_MS = 30_000

export interface Report {
  sent: number
  received: number
  paths: Record<string, string>
}

export interface VaultSyncOptions {
  vault: string
  /** The mapped folder, "" for the vault's root. */
  folder: string
  api: CoreApi
  store: VaultStore
  files: VaultFiles
  timers: Timers
  log?: (message: string) => void
  /** Whether a full path belongs to this vault (a more specific mapping inside the folder takes its files). */
  owns?: (path: string) => boolean
}

type TextEdit = { at: number; remove?: number; insert?: string }

export class VaultSync {
  vault: string
  folder: string
  api: CoreApi
  store: VaultStore
  files: VaultFiles
  timers: Timers
  log: (message: string) => void
  owns: (path: string) => boolean
  /** Called when a change made here wants sending. */
  onLocalChange: () => void = () => {}
  /** How far a big upload or download has got, for the status bar; done === total when it ends. */
  onProgress: (what: "upload" | "download", done: number, total: number, kind?: "notes" | "files") => void = () => {}
  private docs = new Map<string, Y.Doc>()
  private dirtyDocs = new Set<string>()
  private bound = new Map<string, number>()
  private remote = new WeakSet<object>()
  /** Each copy's text as last written or read, the base for an edit made to the file outside Obsidian's editor. */
  private copyText = new Map<string, string>()
  /**
   * The plugin's writes whose file events haven't come yet, by lowercased full path, oldest first. An
   * event reading one of these is the plugin's own (possibly late, the note having moved on since).
   */
  private expected = new Map<string, { print: string; at: number }[]>()
  /**
   * Whether the server keeps whole files; asked once, at the first sync or link. Until it does, images
   * and PDFs stay on this device only, as before (2 Dec), and notes sync as ever.
   */
  private keepsFiles: boolean | null = null
  /** Whole files' hashes the server has had from here since the plugin started. */
  private uploaded = new Set<string>()
  /**
   * The operations this sync is sending, from their files' upload until the server answers. They're
   * never changed: a file that changes meanwhile gets an update of its own, sent next round. A create
   * changed on its way went out empty while the plugin thought it full, and the server's empty copy
   * then overwrote the picture (5 Dec, pictures copied from the phone into the vault).
   */
  private sendingOps = new Set<string>()
  private running: Promise<Report> | null = null
  /** This run of the plugin, as the server tells devices apart. */
  private device = uuid()
  private again = false
  private saveTimer: unknown = null
  /** True while the folder's first link runs: file events wait for the reconcile after it. */
  private linking = false

  constructor(options: VaultSyncOptions) {
    this.vault = options.vault
    this.folder = options.folder
    this.api = options.api
    this.store = options.store
    this.files = options.files
    this.timers = options.timers
    this.log = options.log ?? (() => {})
    this.owns = options.owns ?? (() => true)
  }

  // MARK: Notes and their Yjs documents

  full(rel: string): string {
    return joinPath(this.folder, rel)
  }

  liveNotes(): NoteRecord[] {
    return [...this.store.notes.values()].filter((note) => !note.deleted)
  }

  /** The live note at `rel`, ignoring case as the disks do; an exact match first. */
  noteAt(rel: string, except?: string): NoteRecord | undefined {
    const live = this.liveNotes().filter((note) => note.id !== except)
    return live.find((note) => note.path === rel) ?? live.find((note) => samePath(note.path, rel))
  }

  /** The note's Yjs document, kept for as long as the plugin runs. */
  doc(id: string): Y.Doc {
    let doc = this.docs.get(id)
    if (doc) return doc
    doc = new Y.Doc()
    const state = this.store.state(id)
    if (state) Y.applyUpdate(doc, state, LOAD)
    doc.on("update", (_update: Uint8Array, origin: unknown) => this.updated(id, origin))
    this.docs.set(id, doc)
    return doc
  }

  text(id: string): string {
    return this.doc(id).getText("note").toJSON()
  }

  /** Updates from `origin` (a live room's provider) came from the server and don't make a note unsent. */
  markRemote(origin: object): void {
    this.remote.add(origin)
  }

  private isRemote(origin: unknown): boolean {
    return origin === SERVER || (typeof origin === "object" && origin !== null && this.remote.has(origin))
  }

  private updated(id: string, origin: unknown): void {
    if (origin === LOAD) return
    this.dirtyDocs.add(id)
    const note = this.store.notes.get(id)
    if (note && !this.isRemote(origin)) {
      note.unsent = true
      note.version++
      this.store.touch()
      this.onLocalChange()
    }
    this.scheduleSave()
  }

  /** Whether anything made here waits for the server. */
  pending(): boolean {
    return this.store.ops.length > 0 || [...this.store.notes.values()].some((note) => note.unsent)
  }

  /**
   * Makes the note read `newText`, as Yjs edits on the text it reads now: the exact base, so nothing
   * is guessed (Editor/src/core-doc.js, edit). True if it changed anything.
   */
  editText(id: string, newText: string): boolean {
    const ytext = this.doc(id).getText("note")
    const old = ytext.toJSON()
    if (old === newText) return false
    this.doc(id).transact(() => {
      let index = 0
      for (const [op, part] of lineDiff(old, newText) as [number, string][]) {
        if (op === diff.EQUAL) index += part.length
        else if (op === diff.DELETE) ytext.delete(index, part.length)
        else {
          ytext.insert(index, part)
          index += part.length
        }
      }
    }, FILE)
    return true
  }

  /**
   * Someone changed the note's file (not through a bound editor) to `content`. The change is what
   * turned the copy the plugin last wrote into `content`; if the note's Yjs text has moved on since
   * (another device's change arrived), that change is moved onto the Yjs text as it is now, as the
   * editor does with typing made while connecting, so neither side's change is lost.
   */
  private applyFileEdit(note: NoteRecord, content: string): void {
    const now = this.text(note.id)
    const base = this.copyText.get(note.id) ?? (note.copy === fingerprint(now) ? now : null)
    if (base === null || base === now) {
      this.editText(note.id, content)
      return
    }
    const ytext = this.doc(note.id).getText("note")
    const edits = rebaseTyping(base, content, now) as TextEdit[]
    this.doc(note.id).transact(() => {
      for (const edit of edits) {
        if (edit.remove) ytext.delete(edit.at, edit.remove)
        if (edit.insert) ytext.insert(edit.at, edit.insert)
      }
    }, FILE)
  }

  // MARK: Whole files (images, PDFs, plain text over 512 KB)

  /** What's on disk for a whole file now: its hash (read only if its size or time changed), or null if it's gone. */
  private async localHash(note: NoteRecord, full: string): Promise<{ hash: string; stat: string; size: number } | null> {
    const stat = await this.files.stat(full)
    if (!stat) return null
    const key = `${stat.size}:${stat.mtime}`
    if (note.copy && note.stat === key) return { hash: note.copy, stat: key, size: stat.size }
    const bytes = await this.files.readBytes(full)
    if (!bytes) return null
    return { hash: await sha256(bytes), stat: key, size: bytes.length }
  }

  /** Records that the file on disk holds `hash` (written or read by the plugin). */
  private async setFileCopy(note: NoteRecord, hash: string): Promise<void> {
    const stat = await this.files.stat(this.full(note.path))
    note.copy = hash
    note.stat = stat ? `${stat.size}:${stat.mtime}` : null
    this.store.touch()
  }

  /** A new whole file from the one at `rel`: a new id and a `create` carrying its hash. Uploaded before its operation goes. */
  private async createWhole(rel: string): Promise<string | null> {
    if (!isSynced(rel) || !this.keepsFiles) return null
    const full = this.full(rel)
    const bytes = await this.files.readBytes(full)
    if (!bytes) return null
    if (bytes.length > FILE_LARGEST) {
      this.log(`ambi: ${rel} is over 25 MB, so it stays on this device only`)
      return null
    }
    const hash = await sha256(bytes)
    const id = uuid()
    const note: NoteRecord = { id, path: rel, deleted: false, epoch: null, unsent: false, version: 0, copy: null, file: { hash, size: bytes.length } }
    this.store.put(note)
    await this.setFileCopy(note, hash)
    this.store.enqueue({ opId: uuid(), op: "create", id, path: rel, file: { hash } })
    this.onLocalChange()
    this.scheduleSave()
    return id
  }

  private async checkFiles(): Promise<void> {
    if (this.keepsFiles !== null) return
    // A vault that has whole files already keeps them: no need to ask (and offline, no way to).
    if ([...this.store.notes.values()].some((note) => note.file)) this.keepsFiles = true
    else this.keepsFiles = await this.api.keepsFiles()
  }

  /** Whether the plugin syncs the file at `rel`: every note, and whole files once the server keeps them. */
  private async syncs(rel: string): Promise<boolean> {
    return isSynced(rel) && !this.ignored(rel) && (this.keepsFiles === true || (await this.isNoteFile(rel)))
  }

  /** Whether the file at `rel` is a note (plain text up to 512 KB) rather than a whole file. */
  private async isNoteFile(rel: string): Promise<boolean> {
    if (!isText(rel)) return false
    const stat = await this.files.stat(this.full(rel))
    return !stat || stat.size <= TEXT_LARGEST
  }

  /** A new note or whole file from the file at `rel`, whichever it is. */
  private async createLocal(rel: string): Promise<string | null> {
    if (await this.isNoteFile(rel)) {
      const content = await this.files.read(this.full(rel))
      return content === null ? null : this.createFromFile(rel, content)
    }
    return this.createWhole(rel)
  }

  /** The whole file changed on disk: if its content is new, an `update` with its hash. */
  private async wholeModified(note: NoteRecord): Promise<void> {
    const local = await this.localHash(note, this.full(note.path))
    if (!local) return
    if (local.hash === note.copy) {
      if (note.stat !== local.stat) {
        note.stat = local.stat
        this.store.touch()
      }
      return
    }
    if (local.size > FILE_LARGEST) {
      this.log(`ambi: ${note.path} is over 25 MB, so the change stays on this device only`)
      return
    }
    const from = note.file?.hash
    note.file = { hash: local.hash, size: local.size }
    note.copy = local.hash
    note.stat = local.stat
    this.store.touch()
    // One content operation per file waits at a time: a queued create or update takes the newest content.
    const queued = this.store.ops.find((op) => op.id === note.id && op.file && !this.sendingOps.has(op.opId))
    if (queued) {
      queued.file = { hash: local.hash }
      this.onLocalChange()
      this.scheduleSave()
      return
    }
    this.enqueue({ op: "update", id: note.id, file: { hash: local.hash }, ...(from ? { base: from } : {}) })
  }

  /**
   * Brings the whole file on disk to the content the core has. A change made here that hasn't gone
   * yet is kept: moved aside as a file of its own, never overwritten.
   */
  private async writeWhole(note: NoteRecord): Promise<void> {
    if (note.deleted || !note.file) return
    const full = this.full(note.path)
    const local = await this.localHash(note, full)
    // Deleted or moved here, and the event for it is still on its way (as in writeCopy).
    if (!local && note.copy !== null) return
    if (local?.hash === note.file.hash) {
      if (note.copy !== local.hash || note.stat !== local.stat) await this.setFileCopy(note, local.hash)
      return
    }
    if (local && note.copy !== null && local.hash !== note.copy) {
      await this.rescue(note.path)
    } else if (local && note.copy === null && !this.noteAt(note.path, note.id)) {
      // Never written here, and a file no entry has is at its path: kept beside it.
      await this.rescue(note.path)
    } else if (local && note.copy === null) {
      // Another entry has the path: the server will number one of them; this one waits until then.
      return
    }
    const want = note.file.hash
    const bytes = await this.api.getFile(want)
    if ((await sha256(bytes)) !== want) throw new Error(`the file for ${note.path} didn't match its hash`)
    if (note.deleted || note.file?.hash !== want) return
    await this.files.writeBytes(full, bytes)
    await this.setFileCopy(note, want)
  }

  /**
   * This device changed a whole file that another device had changed first: this version moves aside
   * as a file of its own ("cat 2.png"), and the file takes the other device's content.
   */
  private async keepBoth(id: string, theirs: { hash: string; size: number }): Promise<void> {
    const note = this.store.notes.get(id)
    if (!note || note.deleted || !note.file) return
    note.file = theirs
    await this.rescue(note.path)
    note.copy = null
    note.stat = null
    this.store.touch()
    this.again = true
  }

  /** Sends the bytes of whole files whose operations are queued, before the operations go. */
  private async uploadFiles(report: Report): Promise<void> {
    const ids = [...new Set(this.store.ops.filter((op) => op.file && this.sendingOps.has(op.opId)).map((op) => op.id))]
    const waiting = ids.filter((id) => {
      const op = [...this.store.ops].reverse().find((o) => o.id === id && o.file)
      return op && !this.uploaded.has(op.file!.hash)
    })
    if (!waiting.length) return
    let done = 0
    await inBatches(waiting, 1, FILES_PARALLEL, async ([id]) => {
      const note = this.store.notes.get(id)
      done++
      if (!note || note.deleted || !note.file) return
      const bytes = await this.files.readBytes(this.full(note.path))
      if (!bytes || bytes.length > FILE_LARGEST) return
      const hash = await sha256(bytes)
      if (hash !== note.file.hash) {
        // Changed again since: the newest content goes, for every queued operation of the file.
        note.file = { hash, size: bytes.length }
        note.copy = hash
        this.store.touch()
      }
      for (const op of this.store.ops) if (op.id === id && op.file && this.sendingOps.has(op.opId)) op.file = { hash }
      try {
        if (!this.uploaded.has(hash)) await this.api.putFile(hash, bytes)
      } catch (error) {
        // Refused for good (too big, say): the file stays on this device only, and nothing waits on it.
        if (!(error instanceof ServerError) || error.status >= 500) throw error
        this.log(`ambi: ${note.path} wasn't taken (${error.message}), so it stays on this device only`)
        this.store.removeOps(new Set(this.store.ops.filter((op) => op.id === id).map((op) => op.opId)))
        this.store.notes.delete(id)
        this.store.touch()
        return
      }
      this.uploaded.add(hash)
      report.sent++
      if (waiting.length > 20) this.onProgress("upload", done, waiting.length, "files")
    })
  }

  // MARK: The markdown copies

  /** The plugin is about to write `text` at `full`: its file event will be the plugin's own. */
  private expect(full: string, text: string): void {
    const now = this.timers.now()
    const key = full.toLowerCase()
    const list = (this.expected.get(key) ?? []).filter((entry) => now - entry.at < OWN_WRITE_MS)
    list.push({ print: fingerprint(text), at: now })
    this.expected.set(key, list.slice(-8))
  }

  /** Whether `content` at `full` is a write of the plugin's whose event hasn't come yet. */
  private expecting(full: string, content: string): boolean {
    const now = this.timers.now()
    const print = fingerprint(content)
    return (this.expected.get(full.toLowerCase()) ?? []).some((entry) => entry.print === print && now - entry.at < OWN_WRITE_MS)
  }

  /** A file event read `content`: if it's an expected write, that write (and any older) is accounted for. */
  private consume(full: string, content: string): boolean {
    const key = full.toLowerCase()
    const list = this.expected.get(key) ?? []
    const print = fingerprint(content)
    const at = list.findIndex((entry) => entry.print === print && this.timers.now() - entry.at < OWN_WRITE_MS)
    if (at < 0) return false
    const rest = list.slice(at + 1)
    if (rest.length) this.expected.set(key, rest)
    else this.expected.delete(key)
    return true
  }

  /** Whether the file's `content` is what the plugin last wrote or read there, or a write still on its way: not an edit. */
  private isCopy(note: NoteRecord, full: string, content: string): boolean {
    return fingerprint(content) === note.copy || this.expecting(full, content)
  }

  private setCopy(note: NoteRecord, text: string): void {
    note.copy = fingerprint(text)
    this.copyText.set(note.id, text)
    this.store.touch()
  }

  isBound(id: string): boolean {
    return (this.bound.get(id) ?? 0) > 0
  }

  /** Whether some other live note reads `text` (its copy there may be what a file still holds). */
  private heldElsewhere(text: string, id: string): boolean {
    return this.liveNotes().some((note) => note.id !== id && this.text(note.id) === text)
  }

  /**
   * Writes the note's text to its file. Never while it's bound to an open editor: Obsidian saves that
   * itself. A file holding an edit the plugin hasn't heard about yet takes it in first.
   */
  async writeCopy(note: NoteRecord, { force = false } = {}): Promise<void> {
    if (note.file) return this.writeWhole(note)
    if (note.deleted || (this.isBound(note.id) && !force)) return
    const full = this.full(note.path)
    const current = await this.files.read(full)
    if (current !== null && current !== this.text(note.id) && note.copy !== null && !this.isCopy(note, full, current) && !this.heldElsewhere(current, note.id)) {
      this.applyFileEdit(note, current)
    }
    // The file was here and is gone: deleted or moved, and Obsidian's event for it is still on its way.
    // Writing it again would bring a deleted note back.
    if (current === null && note.copy !== null && !force) return
    const text = this.text(note.id)
    if (current === text) {
      this.setCopy(note, text)
      return
    }
    // The copy is recorded once written: until then the file still holds the old one, and an editor
    // opening on it mid-write mustn't take it for an edit.
    this.expect(full, text)
    await this.files.write(full, text)
    this.setCopy(note, text)
  }

  /** A file at `rel` that no note has, in the way of a note arriving there: moved aside and uploaded as a note of its own. */
  private async rescue(rel: string): Promise<void> {
    if (!(await this.files.exists(this.full(rel)))) return
    let n = 2
    while (await this.files.exists(this.full(numbered(rel, n)))) n++
    const aside = numbered(rel, n)
    // Whatever had the path stops having it: the file moves aside and becomes an entry of its own.
    const owner = this.noteAt(rel)
    await this.files.rename(this.full(rel), this.full(aside))
    if (owner?.file) {
      owner.copy = null
      owner.stat = null
    }
    await this.createLocal(aside)
  }

  /** The note moved from `oldRel` to its path now: its file follows, by a move when the file there is its own. */
  private async moveCopy(note: NoteRecord, oldRel: string, { links = false } = {}): Promise<void> {
    const from = this.full(oldRel)
    const to = this.full(note.path)
    if (samePath(from, to)) {
      if (from !== to && (await this.files.exists(from))) await this.files.rename(from, to)
      return
    }
    if (note.file) {
      const local = await this.localHash(note, from)
      const mine = local !== null && local.hash === note.copy && !this.noteAt(oldRel, note.id)
      if (await this.files.exists(to)) {
        if (!this.noteAt(note.path, note.id)) await this.rescue(note.path)
      }
      if (mine && !(await this.files.exists(to))) {
        await this.files.rename(from, to)
        await this.setFileCopy(note, local.hash)
        return
      }
      note.copy = null
      await this.writeWhole(note)
      return
    }
    const content = await this.files.read(from)
    const other = this.noteAt(oldRel, note.id)
    const mine = content !== null && (this.isBound(note.id) || content === this.text(note.id) || this.isCopy(note, from, content))
    if (await this.files.exists(to)) {
      if (!this.noteAt(note.path, note.id)) await this.rescue(note.path)
    }
    if (mine && !other && !(await this.files.exists(to))) {
      await this.files.rename(from, to, { links })
      if (this.isBound(note.id)) return
      if (content !== this.text(note.id)) await this.writeCopy(note)
      else this.setCopy(note, content)
      return
    }
    // An edit made to the file at its old path that the plugin hadn't heard about is kept.
    if (content !== null && !mine && !other && note.copy !== null && !this.heldElsewhere(content, note.id)) this.applyFileEdit(note, content)
    await this.writeCopy(note, { force: true })
    if (content !== null && !other) await this.files.remove(from)
  }

  /**
   * The note was deleted elsewhere: its file goes, unless the file holds an edit made here that the
   * server hasn't had, which keeps the note (typing wins over a delete, CORE.md). True if it was kept.
   */
  private async removeCopy(note: NoteRecord): Promise<boolean> {
    const full = this.full(note.path)
    if (note.file) {
      const local = await this.localHash(note, full)
      if (local && note.copy !== null && local.hash !== note.copy) {
        // Changed here and not sent: the change brings it back.
        await this.wholeModified(note)
        return true
      }
      note.deleted = true
      this.store.touch()
      if (local && !this.noteAt(note.path, note.id)) await this.files.remove(full)
      return false
    }
    const content = await this.files.read(full)
    if (content !== null && content !== this.text(note.id) && note.copy !== null && !this.isCopy(note, full, content)) {
      this.applyFileEdit(note, content)
      this.setCopy(note, content)
      return true
    }
    note.deleted = true
    this.store.touch()
    if (content !== null && !this.noteAt(note.path, note.id)) await this.files.remove(full)
    return false
  }

  // MARK: Changes made here

  /** A new note from a file: a new id, a `create` operation, and its text as an edit into an empty document. */
  createFromFile(rel: string, text: string): string | null {
    if (!validNotePath(rel) || this.ignored(rel)) return null
    const id = uuid()
    const note: NoteRecord = { id, path: rel, deleted: false, epoch: null, unsent: false, version: 0, copy: null }
    this.store.put(note)
    this.editText(id, text)
    this.setCopy(note, text)
    this.store.enqueue({ opId: uuid(), op: "create", id, path: rel })
    this.onLocalChange()
    this.scheduleSave()
    return id
  }

  private enqueue(op: Omit<Op, "opId">): void {
    this.store.enqueue({ opId: uuid(), ...op })
    this.onLocalChange()
    this.scheduleSave()
  }

  /** Obsidian made a file (a new note here, or a copy the plugin wrote). */
  async fileCreated(rel: string): Promise<void> {
    if (this.linking) return
    if (this.noteAt(rel)) return this.fileModified(rel)
    if (!(await this.isNoteFile(rel))) {
      if (!this.noteAt(rel) && this.keepsFiles) await this.createWhole(rel)
      return
    }
    const content = await this.files.read(this.full(rel))
    if (content === null || this.noteAt(rel)) return
    this.createFromFile(rel, content)
  }

  /** A file changed on disk: Obsidian saving, the plugin's own write, or another app. Only the last is an edit. */
  async fileModified(rel: string): Promise<void> {
    if (this.linking) return
    const note = this.noteAt(rel)
    if (!note) return this.fileCreated(rel)
    if (note.file) return this.wholeModified(note)
    // An open editor is bound to the note's Yjs text: Obsidian saving it is never news.
    if (this.isBound(note.id)) return
    const full = this.full(note.path)
    const content = await this.files.read(full)
    if (content === null) return
    const own = this.consume(full, content)
    const text = this.text(note.id)
    if (content === text) {
      this.setCopy(note, content)
      return
    }
    if (own || fingerprint(content) === note.copy) {
      // A copy the plugin wrote earlier; the note has moved on since, and the file follows.
      await this.writeCopy(note)
      return
    }
    this.applyFileEdit(note, content)
    if (this.text(note.id) !== content) await this.writeCopy(note)
    else this.setCopy(note, content)
  }

  /** A file moved within this vault's folder. */
  async fileRenamed(oldRel: string, newRel: string): Promise<void> {
    if (this.linking) return
    // The plugin's own move: the store has the note there already.
    if (this.liveNotes().some((note) => note.path === newRel)) return
    const note = this.noteAt(oldRel)
    if (!note || this.ignored(newRel) || !(note.file ? isSynced(newRel) : validNotePath(newRel))) {
      if (note) await this.fileDeleted(oldRel)
      return this.fileCreated(newRel)
    }
    note.path = newRel
    this.store.touch()
    this.enqueue({ op: "rename", id: note.id, path: newRel })
  }

  /** A file was deleted (or moved out of the folder). The plugin's own removals find no live note there. */
  async fileDeleted(rel: string): Promise<void> {
    if (this.linking) return
    const note = this.noteAt(rel)
    if (!note) return
    note.deleted = true
    // Typing kept here for a note that's now deleted goes with it: sending it would bring the note back.
    note.unsent = false
    this.store.touch()
    this.copyText.delete(note.id)
    this.enqueue({ op: "delete", id: note.id })
  }

  // MARK: Open editors

  /**
   * An editor showing `editorText` is about to bind to the note. Returns the text it must show: the
   * note's Yjs text, after taking in the editor's text if it holds an edit the plugin hasn't heard
   * about (the file changed while Obsidian was closed, say).
   */
  prepareBind(id: string, editorText: string): string {
    const note = this.store.notes.get(id)
    if (!note) return editorText
    const text = this.text(id)
    if (editorText !== text && !this.isCopy(note, this.full(note.path), editorText)) this.applyFileEdit(note, editorText)
    return this.text(id)
  }

  bind(id: string): Y.Doc {
    this.bound.set(id, (this.bound.get(id) ?? 0) + 1)
    return this.doc(id)
  }

  /** The editor let go: the copy is brought up to date, in case Obsidian hadn't saved the last change. */
  async unbind(id: string): Promise<void> {
    const left = (this.bound.get(id) ?? 1) - 1
    if (left > 0) {
      this.bound.set(id, left)
      return
    }
    this.bound.delete(id)
    const note = this.store.notes.get(id)
    if (!note || note.deleted) return
    const full = this.full(note.path)
    const text = this.text(id)
    const content = await this.files.read(full)
    // No file: the editor closed because the note was deleted (or it's being moved), and the engine
    // hears of that a moment later. Writing it would bring the note back.
    if (content === null) return
    if (content === text) {
      this.setCopy(note, text)
      return
    }
    // The editor was the note: what's on disk is only an older save of it.
    this.setCopy(note, text)
    this.expect(full, text)
    await this.files.write(full, text)
  }

  // MARK: Sync

  /** One sync at a time; a call during one runs another after it, so nothing asked for is missed. */
  sync(): Promise<Report> {
    if (this.running) {
      this.again = true
      return this.running
    }
    const run = async () => {
      let report: Report = { sent: 0, received: 0, paths: {} }
      try {
        do {
          this.again = false
          report = await this.syncOnce()
        } while (this.again)
        return report
      } finally {
        this.running = null
      }
    }
    this.running = run()
    return this.running
  }

  private async syncOnce(): Promise<Report> {
    const report: Report = { sent: 0, received: 0, paths: {} }
    if (!this.store.linked) return report
    await this.checkFiles()
    await this.flush()
    const sending = new Set(this.store.ops.map((op) => op.opId))
    this.sendingOps = sending
    try {
      await this.uploadFiles(report)
      await this.sendOps(report)
    } finally {
      this.sendingOps = new Set()
    }
    // Queued while these went (a file changed on the way): their files go up first, in another round.
    // Ones the server didn't answer wait for the next sync, as before.
    if (this.store.ops.some((op) => !sending.has(op.opId))) this.again = true
    await this.sendUnsent(report)
    await this.receive(report)
    await this.flush()
    return report
  }

  private async sendOps(report: Report): Promise<void> {
    // In order, OPS_MOST a call (the server answers no more than that): a whole vault's first upload
    // is thousands of creates (2 Dec).
    while (this.store.ops.length) {
      const answered = await this.sendSomeOps(report)
      if (!answered) break
    }
  }

  /** Sends the next OPS_MOST operations; returns how many were answered. */
  private async sendSomeOps(report: Report): Promise<number> {
    const pending = this.store.ops.filter((op) => this.sendingOps.has(op.opId)).slice(0, OPS_MOST)
    if (!pending.length) return 0
    const { results } = await this.api.ops(pending)
    const answered = new Set<string>()
    for (let i = 0; i < pending.length; i++) {
      const op = pending[i]
      const result = results[i]
      if (!result) break
      answered.add(op.opId)
      if (result.error === "conflict" && result.file) {
        await this.keepBoth(op.id, result.file)
        continue
      }
      if (result.error) {
        this.log(`ambi: ${op.op} of ${op.id} answered ${result.error}`)
        continue
      }
      // The server's path wins (another note had it, so this one was numbered), unless a later
      // operation of this device's moves the note again anyway.
      const later = this.store.ops.some((other) => other.id === op.id && other !== op && (!pending.includes(other) || pending.indexOf(other) > i))
      const note = this.store.notes.get(op.id)
      if (op.op !== "delete" && result.path && this.wanted(result.path) && !later && note && !note.deleted && note.path !== result.path) {
        const old = note.path
        note.path = result.path
        this.store.touch()
        await this.moveCopy(note, old)
        report.paths[op.id] = result.path
      }
    }
    this.store.removeOps(answered)
    return answered.size
  }

  private async sendUnsent(report: Report): Promise<void> {
    const unsent = [...this.store.notes.values()].filter((note) => note.unsent && !note.file)
    const big = unsent.length > SYNC_MOST * 2
    let done = 0
    await inBatches(unsent, SYNC_MOST, PARALLEL, async (batch) => {
      const versions = new Map(batch.map((note) => [note.id, note.version]))
      const notes = batch.map((note) => {
        const doc = this.doc(note.id)
        return { id: note.id, sv: toBase64(Y.encodeStateVector(doc)), update: toBase64(Y.encodeStateAsUpdate(doc)) }
      })
      const answers = await this.api.sync(notes)
      for (const answer of answers) {
        const note = this.store.notes.get(answer.id)
        if (!note) continue
        if (answer.missing) {
          // The server never had the note (its create was lost): it's made again, then sent.
          if (!note.deleted && !this.store.ops.some((op) => op.id === note.id)) {
            this.enqueue({ op: "create", id: note.id, path: note.path })
            this.again = true
          }
          continue
        }
        if (this.take(answer) && !note.deleted) await this.writeCopy(note)
        // Stored on the server: unsent clears, unless the note changed while this was out.
        if (note.version === versions.get(note.id)) {
          note.unsent = false
          this.store.touch()
        }
        report.sent++
      }
      done += batch.length
      if (big) this.onProgress("upload", done, unsent.length)
    })
  }

  private async receive(report: Report): Promise<void> {
    const { seq, notes: changes } = await this.api.changes(this.store.seq)
    const fetch: string[] = []
    const wholes: NoteRecord[] = []
    for (const change of changes) {
      // Never a path outside the vault, in a .git folder, in the plugin's own or that .gitignore leaves
      // out, nor an id or hash that isn't one, whatever the server says (security review, 4 Dec).
      if (!this.trusted(change)) continue
      let note = this.store.notes.get(change.id)
      if (!note) {
        if (change.deleted) continue
        note = this.recordFor(change)
        this.store.put(note)
        if (!note.file) fetch.push(note.id)
        continue
      }
      // An operation of this device's still queued for the note decides its path and deletion.
      const queued = this.store.ops.some((op) => op.id === change.id)
      if (!queued) {
        if (change.deleted && !note.deleted) {
          // Unsent typing here keeps the note: the next sync sends it, which brings it back.
          if (!note.unsent) await this.removeCopy(note)
        } else if (!change.deleted) {
          const revived = note.deleted
          note.deleted = false
          if (note.path !== change.path) {
            const old = note.path
            note.path = change.path
            if (!revived) await this.moveCopy(note, old, { links: await this.takesLinks(change) })
          }
          if (revived) {
            // Back from a delete: typing here before the delete was never sent (the delete dropped
            // it), but it's in the note's state, so it's sent now and every device ends up the same.
            note.copy = null
            note.unsent = true
            note.version++
          }
        }
        this.store.touch()
      }
      if (note.deleted) continue
      if (note.file) {
        if (change.file && !queued && change.file.hash !== note.file.hash) note.file = change.file
        continue
      }
      fetch.push(note.id)
    }
    // Every whole file whose content here isn't the core's, so one that failed before is tried again.
    for (const note of this.liveNotes()) {
      if (note.file && note.copy !== note.file.hash && !this.store.ops.some((op) => op.id === note.id)) wholes.push(note)
    }
    await this.fetchWholes(wholes, report)
    const big = fetch.length > SYNC_MOST * 2
    let done = 0
    await inBatches(fetch, SYNC_MOST, PARALLEL, async (batch) => {
      const answers = await this.api.sync(batch.map((id) => ({ id, sv: toBase64(Y.encodeStateVector(this.doc(id))) })))
      for (const answer of answers) {
        const note = this.store.notes.get(answer.id)
        if (!note || answer.missing) continue
        const changed = this.take(answer)
        if (changed) report.received++
        if ((changed || note.copy === null) && !note.deleted) await this.writeCopy(note)
      }
      done += batch.length
      if (big) this.onProgress("download", done, fetch.length)
    })
    this.store.setSeq(seq)
  }

  /** Whether this device is to update the links to a note someone else renamed: one device does. */
  private async takesLinks(change: Change): Promise<boolean> {
    if (!change.relink) return false
    const { n } = change.relink
    // The same id if it's asked again: an answer that was lost still counts.
    const { results } = await this.api.ops([{ opId: `relink-${this.device}-${change.id}-${n}`, op: "relink", id: change.id, n }])
    return Boolean(results[0]?.relink)
  }

  /** A record for an entry the server has and this device hasn't seen yet. */
  private recordFor(change: Change): NoteRecord {
    return { id: change.id, path: change.path, deleted: false, epoch: null, unsent: false, version: 0, copy: null, ...(change.file ? { file: change.file } : {}) }
  }

  /** Writes whole files whose content here isn't the core's, a few at once. One that fails is tried at the next sync. */
  private async fetchWholes(wholes: NoteRecord[], report: Report): Promise<void> {
    let done = 0
    await inBatches(wholes, 1, FILES_PARALLEL, async ([note]) => {
      try {
        const before = note.copy
        await this.writeWhole(note)
        if (note.copy !== before) report.received++
      } catch (error) {
        this.log(`ambi: couldn't fetch ${note.path}: ${error instanceof Error ? error.message : String(error)}`)
      }
      done++
      if (wholes.length > 20) this.onProgress("download", done, wholes.length, "files")
    })
  }

  /** Merges what the server sent into the note. True if it changed the note. */
  private take(answer: Synced): boolean {
    const note = this.store.notes.get(answer.id)
    if (!note) return false
    if (answer.epoch) {
      if (note.epoch && note.epoch !== answer.epoch) this.log(`ambi: note ${note.id} has a new epoch; phase 1 never makes one (CORE.md)`)
      note.epoch = answer.epoch
      this.store.touch()
    }
    if (!answer.update) return false
    // Far bigger than any note can be: not taken (security review, 4 Dec).
    if (answer.update.length > (UPDATE_LARGEST * 4) / 3 + 4) {
      this.log(`ambi: note ${note.id}'s update from the server was too big to take`)
      return false
    }
    const doc = this.doc(answer.id)
    const before = Y.encodeStateVector(doc)
    const text = this.text(answer.id)
    Y.applyUpdate(doc, fromBase64(answer.update), SERVER)
    const after = Y.encodeStateVector(doc)
    return this.text(answer.id) !== text || before.length !== after.length || before.some((b, i) => b !== after[i])
  }

  // MARK: Linking and catching up

  /**
   * The folder's first link: the vault's notes are fetched, each file here becomes a note (unless a
   * note at its path already reads the same), then the uploads are sent and the vault's notes are
   * written. A file and a note at the same path with different text are both kept: the server
   * numbers the upload's path. Needs the server.
   */
  async link(): Promise<{ uploaded: number; downloaded: number }> {
    this.linking = true
    let uploaded = 0
    let downloaded = 0
    try {
      await this.checkFiles()
      const { seq, notes } = await this.api.changes(0)
      const remote = notes.filter((change) => !change.deleted && this.trusted(change))
      for (const change of remote) {
        if (!this.store.notes.has(change.id)) this.store.put(this.recordFor(change))
      }
      const remoteNotes = remote.filter((change) => !change.file)
      let fetched = 0
      await inBatches(remoteNotes, SYNC_MOST, PARALLEL, async (batch) => {
        const answers = await this.api.sync(batch.map((change) => ({ id: change.id, sv: toBase64(Y.encodeStateVector(this.doc(change.id))) })))
        for (const answer of answers) if (!answer.missing) this.take(answer)
        fetched += batch.length
        if (remoteNotes.length > SYNC_MOST * 2) this.onProgress("download", fetched, remoteNotes.length)
      })
      const claimed = new Set<string>()
      for (const rel of await this.localFiles()) {
        if (!(await this.isNoteFile(rel))) {
          // A whole file the core has at this path with the same content is the same file.
          const bytes = await this.files.readBytes(this.full(rel))
          if (!bytes) continue
          const hash = await sha256(bytes)
          const there = this.liveNotes().find((note) => note.file?.hash === hash && samePath(note.path, rel) && !claimed.has(note.id))
          if (there) {
            claimed.add(there.id)
            await this.setFileCopy(there, hash)
            continue
          }
          if (await this.createWhole(rel)) uploaded++
          continue
        }
        const content = await this.files.read(this.full(rel))
        if (content === null) continue
        const there = this.liveNotes().find((note) => !note.file && samePath(note.path, rel) && !claimed.has(note.id) && remote.some((r) => r.id === note.id))
        if (there && this.text(there.id) === content) {
          claimed.add(there.id)
          this.setCopy(there, content)
          continue
        }
        if (this.createFromFile(rel, content)) uploaded++
      }
      this.store.setSeq(seq)
      this.store.linked = true
      this.store.touch()
      await this.flush()
      await this.syncOnce()
      for (const note of this.liveNotes()) {
        if (note.copy === null) {
          await this.writeCopy(note)
          downloaded++
        }
      }
      await this.flush()
    } finally {
      this.linking = false
    }
    await this.reconcile()
    return { uploaded, downloaded }
  }

  /** Whether a path from the server may be written here: synced, and not left out by .gitignore. */
  private wanted(rel: string): boolean {
    return isSynced(rel) && !this.ignored(rel)
  }

  /** A change from the server this device will act on. */
  private trusted(change: Change): boolean {
    return isId(change.id) && this.wanted(change.path) && (!change.file || isHash(change.file.hash))
  }

  /** Whether the vault's .gitignore leaves the file at `rel` out. */
  private ignored(rel: string): boolean {
    return this.files.ignored?.(this.full(rel)) ?? false
  }

  /**
   * Notes the vault's .gitignore now leaves out (sync mirrors .gitignore), and Obsidian's plugins,
   * which synced before 0.1.2, stop syncing: deleted on
   * the server, so the phone and GitHub drop them, while the file here stays as it is (marked deleted
   * first, the server's delete finds nothing of this device's to remove).
   */
  private async forgetIgnored(): Promise<void> {
    let forgot = 0
    for (const note of this.liveNotes()) {
      if (!this.ignored(note.path) && isSynced(note.path)) continue
      note.deleted = true
      note.unsent = false
      this.copyText.delete(note.id)
      this.store.removeOps(new Set(this.store.ops.filter((op) => op.id === note.id).map((op) => op.opId)))
      this.enqueue({ op: "delete", id: note.id })
      forgot++
    }
    if (forgot) {
      this.store.touch()
      this.log(`ambi: ${forgot} files that don't sync any more are left out (the files here stay)`)
    }
  }

  /** The files this vault syncs in its folder (notes and whole files), relative to it. */
  async localFiles(): Promise<string[]> {
    const out: string[] = []
    for (const path of await this.files.list()) {
      if (!this.owns(path)) continue
      const rel = this.folder ? (path.startsWith(this.folder + "/") ? path.slice(this.folder.length + 1) : null) : path
      if (rel !== null && (await this.syncs(rel))) out.push(rel)
    }
    return out
  }

  /**
   * Catching up with what happened to the files while the plugin wasn't listening (Obsidian closed,
   * say): edits become edits, new files become notes, a file moved away is matched to its note by its
   * text, and a note whose file is gone is written again, so nothing is lost by a missed event.
   */
  async reconcile(): Promise<void> {
    if (!this.store.linked) return
    await this.checkFiles().catch(() => {})
    await this.files.list() // reads the .gitignore files
    await this.forgetIgnored()
    const seen = new Set<string>()
    const untracked: { rel: string; content: string }[] = []
    const untrackedWhole: { rel: string; hash: string }[] = []
    for (const rel of await this.localFiles()) {
      const note = this.noteAt(rel)
      if (note && !seen.has(note.id)) {
        seen.add(note.id)
        if (note.file) await this.wholeModified(note)
        else if (!this.isBound(note.id)) await this.fileModified(note.path)
        continue
      }
      if (!(await this.isNoteFile(rel))) {
        const bytes = await this.files.readBytes(this.full(rel))
        if (bytes) untrackedWhole.push({ rel, hash: await sha256(bytes) })
        continue
      }
      const content = await this.files.read(this.full(rel))
      if (content !== null) untracked.push({ rel, content })
    }
    const missing = this.liveNotes().filter((note) => !seen.has(note.id))
    for (const { rel, hash } of untrackedWhole) {
      // A whole file moved while the plugin wasn't listening is found by its content.
      const at = missing.findIndex((note) => note.file && (note.copy === hash || note.file.hash === hash))
      if (at >= 0) {
        const [note] = missing.splice(at, 1)
        note.path = rel
        await this.setFileCopy(note, hash)
        this.enqueue({ op: "rename", id: note.id, path: rel })
      } else {
        await this.createWhole(rel)
      }
    }
    for (const { rel, content } of untracked) {
      const at = missing.findIndex((note) => !note.file && (this.text(note.id) === content || fingerprint(content) === note.copy))
      if (at >= 0) {
        const [note] = missing.splice(at, 1)
        note.path = rel
        this.store.touch()
        this.enqueue({ op: "rename", id: note.id, path: rel })
        await this.fileModified(rel)
      } else {
        this.createFromFile(rel, content)
      }
    }
    for (const note of missing) {
      note.copy = null
      note.stat = null
      try {
        await this.writeCopy(note)
      } catch (error) {
        this.log(`ambi: couldn't write ${note.path} again: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await this.flush()
  }

  // MARK: Saving

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = this.timers.setTimeout(() => {
      this.saveTimer = null
      this.flush().catch((error) => this.log(`ambi: couldn't save ${this.vault}: ${error instanceof Error ? error.message : String(error)}`))
    }, 200)
  }

  /** Writes changed note states and the index to the plugin's data folder. */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      this.timers.clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    for (const id of this.dirtyDocs) {
      const doc = this.docs.get(id)
      if (doc) this.store.setState(id, Y.encodeStateAsUpdate(doc))
    }
    this.dirtyDocs.clear()
    if (this.store.dirty) await this.store.save()
  }

  /** Lets go of the documents (the plugin is unloading). */
  async close(): Promise<void> {
    await this.flush()
    for (const doc of this.docs.values()) doc.destroy()
    this.docs.clear()
  }
}
