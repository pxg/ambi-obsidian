// The Platform (platform.ts) in Obsidian: the vault's files through its API, so Obsidian's views,
// links and caches stay right; the local store in the plugin's own folder; HTTP through requestUrl,
// which isn't held to the browser's cross-origin rules.
import { type App, TFile, TFolder, normalizePath, requestUrl } from "obsidian"
import type { Disk, Http, VaultFiles } from "./platform.ts"
import { GitIgnore } from "./util.ts"

export const obsidianHttp: Http = async ({ method, url, headers, body, binary }) => {
  const sent = body instanceof Uint8Array ? (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer) : body
  const response = await requestUrl({ url, method, headers, body: sent, throw: false })
  if (binary && response.status === 200) return { status: response.status, text: "", bytes: new Uint8Array(response.arrayBuffer) }
  return { status: response.status, text: response.text }
}

/**
 * A path in a dot folder (.obsidian, .claude…) or a dot file: Obsidian doesn't index these, so they're
 * read and written on disk through its adapter (dot folders sync, Obsidian's settings too).
 */
export function hidden(path: string): boolean {
  return normalizePath(path).split("/").some((part) => part.startsWith("."))
}

export class ObsidianFiles implements VaultFiles {
  app: App
  private ignore = new GitIgnore()

  constructor(app: App) {
    this.app = app
  }

  /** Every file Obsidian indexes, and every file in a dot folder anywhere in the vault (never .git). */
  async list(): Promise<string[]> {
    const indexed = this.app.vault.getFiles().map((file) => file.path)
    const dotted: string[] = []
    const adapter = this.app.vault.adapter
    const walk = async (folder: string, inside: boolean): Promise<void> => {
      let listed: { files: string[]; folders: string[] }
      try {
        listed = await adapter.list(folder)
      } catch {
        return
      }
      for (const file of listed.files) {
        const path = normalizePath(file)
        if (inside || path.split("/").pop()!.startsWith(".")) dotted.push(path)
      }
      for (const sub of listed.folders) {
        const path = normalizePath(sub)
        const name = path.split("/").pop()!
        // A repository's own .git, and Obsidian's plugins, never sync; nor does Obsidian's trash.
        if (name === ".git" || /(^|\/)(\.obsidian[^/]*\/plugins|plugins\/ambi)$/i.test(path) || path === ".trash") continue
        await walk(path, inside || name.startsWith("."))
      }
    }
    await walk("", false)
    const all = [...indexed, ...dotted]
    const ignore = new GitIgnore()
    for (const path of all) {
      if (path === ".gitignore" || path.endsWith("/.gitignore")) {
        const text = await this.read(path)
        if (text !== null) ignore.add(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", text)
      }
    }
    this.ignore = ignore
    return all
  }

  ignored(path: string): boolean {
    return this.ignore.ignores(normalizePath(path))
  }

  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    if (hidden(path)) {
      const stat = await this.app.vault.adapter.stat(normalizePath(path))
      return stat && stat.type === "file" ? { size: stat.size, mtime: stat.mtime } : null
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    return file ? { size: file.stat.size, mtime: file.stat.mtime } : null
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    if (hidden(path)) {
      const adapter = this.app.vault.adapter
      return (await adapter.exists(normalizePath(path))) ? new Uint8Array(await adapter.readBinary(normalizePath(path))) : null
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    return file ? new Uint8Array(await this.app.vault.readBinary(file)) : null
  }

  async writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    const data = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    if (hidden(path)) {
      await this.adapterFolderFor(path)
      await this.app.vault.adapter.writeBinary(normalizePath(path), data)
      return
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    if (file) {
      await this.app.vault.modifyBinary(file, data)
      return
    }
    await this.folderFor(path)
    await this.app.vault.createBinary(normalizePath(path), data)
  }

  async read(path: string): Promise<string | null> {
    if (hidden(path)) {
      const adapter = this.app.vault.adapter
      return (await adapter.exists(normalizePath(path))) ? adapter.read(normalizePath(path)) : null
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    return file ? this.app.vault.read(file) : null
  }

  private async adapterFolderFor(path: string): Promise<void> {
    const parts = normalizePath(path).split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join("/")
      if (!(await this.app.vault.adapter.exists(folder))) await this.app.vault.adapter.mkdir(folder)
    }
  }

  private async folderFor(path: string): Promise<void> {
    const parts = normalizePath(path).split("/").slice(0, -1)
    for (let i = 1; i <= parts.length; i++) {
      const folder = parts.slice(0, i).join("/")
      if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder)
    }
  }

  async write(path: string, text: string): Promise<void> {
    if (hidden(path)) {
      await this.adapterFolderFor(path)
      await this.app.vault.adapter.write(normalizePath(path), text)
      return
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    if (file) {
      await this.app.vault.modify(file, text)
      return
    }
    await this.folderFor(path)
    await this.app.vault.create(normalizePath(path), text)
  }

  async rename(from: string, to: string, { links = false } = {}): Promise<void> {
    if (hidden(from) || hidden(to)) {
      await this.adapterFolderFor(to)
      await this.app.vault.adapter.rename(normalizePath(from), normalizePath(to))
      return
    }
    const file = this.app.vault.getFileByPath(normalizePath(from))
    if (!file) throw new Error(`no file at ${from}`)
    await this.folderFor(to)
    if (links) {
      // Renamed by someone it's shared with: their device updated their links, this one updates these.
      await this.app.fileManager.renameFile(file, normalizePath(to))
      return
    }
    // The vault's own rename, not the file manager's: links in other notes were already updated on
    // the device that moved the note, and updating them again here would edit those notes twice.
    await this.app.vault.rename(file, normalizePath(to))
  }

  async remove(path: string): Promise<void> {
    if (hidden(path)) {
      // Obsidian's trash doesn't take files it doesn't index: its own .trash folder, then, by hand.
      const adapter = this.app.vault.adapter
      if (await adapter.exists(normalizePath(path))) await adapter.trashLocal(normalizePath(path))
      return
    }
    const file = this.app.vault.getFileByPath(normalizePath(path))
    // To the trash the person chose in Obsidian's settings, so a delete from elsewhere can be undone.
    if (file) await this.app.fileManager.trashFile(file)
  }

  async exists(path: string): Promise<boolean> {
    if (hidden(path)) return (await this.app.vault.adapter.stat(normalizePath(path)))?.type === "file"
    return this.app.vault.getAbstractFileByPath(normalizePath(path)) instanceof TFile
  }

  async folderExists(path: string): Promise<boolean> {
    if (hidden(path)) return (await this.app.vault.adapter.stat(normalizePath(path)))?.type === "folder"
    return this.app.vault.getAbstractFileByPath(normalizePath(path)) instanceof TFolder
  }
}

/** The plugin's data folder, `.obsidian/plugins/ambi/`. Each write goes to a new file first, then takes the old one's place. */
export class PluginDisk implements Disk {
  app: App
  base: string

  constructor(app: App, base: string) {
    this.app = app
    this.base = base
  }

  private at(path: string): string {
    return normalizePath(`${this.base}/${path}`)
  }

  async read(path: string): Promise<string | null> {
    const adapter = this.app.vault.adapter
    const target = this.at(path)
    if (await adapter.exists(target)) return adapter.read(target)
    // A write that stopped between removing the old file and moving the new one into place.
    if (await adapter.exists(`${target}.new`)) return adapter.read(`${target}.new`)
    return null
  }

  async write(path: string, text: string): Promise<void> {
    const adapter = this.app.vault.adapter
    const target = this.at(path)
    const folder = target.split("/").slice(0, -1).join("/")
    if (folder && !(await adapter.exists(folder))) await adapter.mkdir(folder)
    await adapter.write(`${target}.new`, text)
    if (await adapter.exists(target)) await adapter.remove(target)
    await adapter.rename(`${target}.new`, target)
  }

  async remove(path: string): Promise<void> {
    const adapter = this.app.vault.adapter
    const target = this.at(path)
    if (await adapter.exists(target)) await adapter.remove(target)
  }
}
