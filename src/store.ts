// The local store for one core vault: the truth on this device for its notes (CORE.md, "The
// client's side"). The markdown files in the mapped folder are copies written from it.
//
//   state/<vault>/index.json    the change cursor, the queue of file operations, and each note's
//                               path, deletion, epoch, unsent flag and version
//   state/<vault>/<id>.yjs      each note's Yjs state, base64
//
// Each file is written atomically by the Disk. Note states are written before the index, so an
// index never names a state that isn't there yet.
import type { Disk } from "./platform.ts"
import type { FileContent, Op } from "./api.ts"
import { fromBase64, toBase64 } from "./util.ts"

export interface NoteRecord {
  id: string
  /** Relative to the mapped folder, as the core names it. */
  path: string
  deleted: boolean
  /** The room's epoch, from the last sync (CORE.md, "Epoch"). */
  epoch: string | null
  /** Changes made here that the server hasn't confirmed it stored. */
  unsent: boolean
  /** Counts changes made here, so a sync clears `unsent` only if nothing changed while it was out. */
  version: number
  /**
   * The fingerprint of the copy as the plugin last wrote or read it, or null if never written. For a
   * whole file, the SHA-256 of its bytes.
   */
  copy: string | null
  /** Set for a whole file (an image, a PDF): its content on the core. A note has none, and never gets one. */
  file?: FileContent | null
  /** A whole file's size and modified time when `copy` was taken, so an unchanged file isn't read again. */
  stat?: string | null
}

interface IndexFile {
  format: 1
  vault: string
  seq: number
  linked: boolean
  ops: Op[]
  notes: NoteRecord[]
}

export class VaultStore {
  disk: Disk
  vault: string
  dir: string
  seq = 0
  /** Whether the folder's first link (upload or download) is done; until then nothing syncs. */
  linked = false
  ops: Op[] = []
  notes = new Map<string, NoteRecord>()
  private states = new Map<string, Uint8Array>()
  private dirtyStates = new Set<string>()
  private dirtyIndex = false
  private saving: Promise<void> = Promise.resolve()

  constructor(disk: Disk, vault: string, dir = "state") {
    this.disk = disk
    this.vault = vault
    this.dir = `${dir}/${vault}`
  }

  async load(): Promise<void> {
    const text = await this.disk.read(`${this.dir}/index.json`)
    if (!text) return
    const index = JSON.parse(text) as IndexFile
    this.seq = index.seq ?? 0
    this.linked = index.linked === true
    this.ops = index.ops ?? []
    for (const note of index.notes ?? []) {
      this.notes.set(note.id, note)
      const state = await this.disk.read(`${this.dir}/${note.id}.yjs`)
      if (state) this.states.set(note.id, fromBase64(state))
    }
  }

  state(id: string): Uint8Array | null {
    return this.states.get(id) ?? null
  }

  setState(id: string, state: Uint8Array): void {
    this.states.set(id, state)
    this.dirtyStates.add(id)
  }

  put(note: NoteRecord): void {
    this.notes.set(note.id, note)
    this.dirtyIndex = true
  }

  touch(): void {
    this.dirtyIndex = true
  }

  enqueue(op: Op): void {
    this.ops.push(op)
    this.dirtyIndex = true
  }

  removeOps(answered: Set<string>): void {
    this.ops = this.ops.filter((op) => !answered.has(op.opId))
    this.dirtyIndex = true
  }

  setSeq(seq: number): void {
    this.seq = seq
    this.dirtyIndex = true
  }

  get dirty(): boolean {
    return this.dirtyIndex || this.dirtyStates.size > 0
  }

  /** Writes what changed. Saves run one after another, so an older one never lands after a newer one. */
  save(): Promise<void> {
    this.saving = this.saving.then(() => this.write(), () => this.write())
    return this.saving
  }

  /** Forgets the vault on this device (its mapping was removed). The notes stay on the server. */
  async erase(): Promise<void> {
    await this.saving.catch(() => {})
    for (const id of this.notes.keys()) await this.disk.remove(`${this.dir}/${id}.yjs`)
    await this.disk.remove(`${this.dir}/index.json`)
    this.notes.clear()
    this.states.clear()
    this.ops = []
    this.seq = 0
    this.linked = false
  }

  private async write(): Promise<void> {
    const states = [...this.dirtyStates]
    this.dirtyStates.clear()
    const index = this.dirtyIndex
    this.dirtyIndex = false
    try {
      for (const id of states) {
        const state = this.states.get(id)
        if (state) await this.disk.write(`${this.dir}/${id}.yjs`, toBase64(state))
      }
      if (index || states.length) {
        const file: IndexFile = { format: 1, vault: this.vault, seq: this.seq, linked: this.linked, ops: this.ops, notes: [...this.notes.values()] }
        await this.disk.write(`${this.dir}/index.json`, JSON.stringify(file))
      }
    } catch (error) {
      // Tried again with the next save.
      for (const id of states) this.dirtyStates.add(id)
      this.dirtyIndex = this.dirtyIndex || index
      throw error
    }
  }
}
