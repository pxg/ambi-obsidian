// Small helpers: base64 for Yjs bytes, a text fingerprint, ids and paths.

export function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

export function fromBase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
}

/**
 * A fingerprint of a text (cyrb53), kept for each markdown copy so a file that still holds what the
 * plugin last wrote is told apart from one someone edited, even after a restart.
 */
export function fingerprint(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + ":" + text.length
}

/** A lowercase UUID, as the core names notes and operations. */
export function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Whether two paths name the same file, ignoring case as the server and the Mac's and phone's disks do. */
export function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** A folder path without slashes at either end; "" is the vault's root. */
export function cleanFolder(folder: string): string {
  return folder.replace(/^\/+|\/+$/g, "")
}

export function joinPath(folder: string, rel: string): string {
  return folder ? `${folder}/${rel}` : rel
}

/** `path` relative to `folder`, or null if it isn't inside it. */
export function inside(folder: string, path: string): string | null {
  if (!folder) return path
  return path.startsWith(folder + "/") ? path.slice(folder.length + 1) : null
}

/** "Trip.md" → "Trip 2.md"; "Logo" → "Logo 2", as the server numbers a path another entry has (Server/src/paths.js). */
export function numbered(path: string, n: number): string {
  const name = path.split("/").pop() ?? path
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return `${path} ${n}`
  const at = path.length - (name.length - dot)
  return `${path.slice(0, at)} ${n}${path.slice(at)}`
}

/** Plain text kept as a live note (any of it may be edited together). As Server/src/paths.js. */
export const TEXT_EXTENSIONS = ["md", "txt", "js", "mjs", "ts", "css", "html", "htm", "json", "csv", "tsv", "yml", "yaml", "xml", "canvas", "base"]
/** A plain-text file bigger than this goes whole, as a file. */
export const TEXT_LARGEST = 512 * 1024
/** The most a note's update from the server may be: its text's limit, with room for its history. */
export const UPDATE_LARGEST = 8 * TEXT_LARGEST
/** The biggest whole file a vault takes. */
export const FILE_LARGEST = 25 * 1024 * 1024

function extension(path: string): string {
  const name = path.split("/").pop() ?? ""
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

/** A path inside a vault the core takes: no "..", no empty parts, no backslash, nothing in a `.git` folder (Server/src/paths.js). */
export function validVaultPath(path: string): boolean {
  return path.length > 0 && path.length < 512 && !path.startsWith("/") && !path.includes("\\") &&
    !path.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")
}

/** A plain-text path, kept as a live note. */
export function isText(path: string): boolean {
  return TEXT_EXTENSIONS.includes(extension(path))
}

/** A note path the core takes: plain text inside the vault. */
export function validNotePath(path: string): boolean {
  return validVaultPath(path) && isText(path)
}

/**
 * Whether the plugin syncs the file at all, as a note or whole. Never Obsidian's plugins, this one or others:
 * their settings can hold passwords and API keys, and code arriving from another device would run on this one.
 */
export function isSynced(path: string): boolean {
  return validVaultPath(path) && !OBSIDIAN_ITSELF.test(path) && !NEVER_SYNCED.test(path)
}

/**
 * The parts of Obsidian's settings that change Obsidian itself: plugins (code, and settings that can hold
 * keys), CSS snippets, appearance, which plugins are on, and hotkeys (security review, 4 Dec).
 */
const OBSIDIAN_ITSELF = /(^|\/)(\.obsidian[^/]*\/(plugins|snippets)(\/|$)|\.obsidian[^/]*\/(appearance|community-plugins|core-plugins|hotkeys)\.json$|plugins\/ambi(\/|$))/i

/**
 * Secrets that never sync, whatever a `.gitignore` says, `!` rules included (security review, 4 Dec):
 * `.env` files, keys and certificates, and `.ssh` and `.aws` folders, at any depth.
 */
const NEVER_SYNCED = /(^|\/)(\.env(\.[^/]*)?$|[^/]*\.(pem|key)$|\.(ssh|aws)(\/|$))/i

/** A note's or operation's id as the server makes them: a lowercase UUID. */
export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
}

/** A vault's id as the server makes them: 16 lowercase hex digits. */
export function isVaultId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value)
}

/** A whole file's hash: 64 lowercase hex digits. */
export function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
}

/** The sync server's address: https, a host, and nothing else (no path, query or credentials). */
export function isServerAddress(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const url = new URL(value.replace(/\/+$/, ""))
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password && (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash
  } catch {
    return false
  }
}

/**
 * A vault's `.gitignore` files, read as git reads them (sync mirrors .gitignore, since many
 * people come from git): blank lines and `#` comments skipped, `!` re-includes, a trailing `/` matches
 * folders only, a pattern with a `/` in it is anchored to its file's folder (otherwise it matches a
 * name at any depth), and `*`, `?`, `**` and `[…]` as globs. A file in an ignored folder is ignored.
 */
export class GitIgnore {
  private rules: { base: string; regex: RegExp; negate: boolean; dirOnly: boolean }[] = []

  /** Adds the rules of the `.gitignore` in folder `base` ("" for the vault's own). */
  add(base: string, text: string): void {
    const added: typeof this.rules = []
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.replace(/(\\\s)?\s*$/, "$1")
      if (!line || line.startsWith("#")) continue
      let negate = false
      if (line.startsWith("!")) {
        negate = true
        line = line.slice(1)
      } else if (line.startsWith("\\")) line = line.slice(1)
      const dirOnly = line.endsWith("/")
      if (dirOnly) line = line.slice(0, -1)
      if (!line) continue
      const anchored = line.includes("/")
      if (line.startsWith("/")) line = line.slice(1)
      const glob = globToRegex(line)
      added.push({ base, regex: new RegExp(anchored ? `^${glob}$` : `^(?:.*/)?${glob}$`), negate, dirOnly })
    }
    this.rules = [...this.rules, ...added].sort((a, b) => depth(a.base) - depth(b.base))
  }

  /** Whether `path` (relative to the vault) is ignored, itself or by one of its folders. */
  ignores(path: string): boolean {
    const parts = path.split("/")
    for (let i = 1; i <= parts.length; i++) {
      if (this.matches(parts.slice(0, i).join("/"), i < parts.length)) return true
    }
    return false
  }

  get empty(): boolean {
    return this.rules.length === 0
  }

  private matches(path: string, isFolder: boolean): boolean {
    let ignored = false
    for (const rule of this.rules) {
      if (rule.dirOnly && !isFolder) continue
      if (rule.base && !path.startsWith(rule.base + "/")) continue
      const rel = rule.base ? path.slice(rule.base.length + 1) : path
      if (rule.regex.test(rel)) ignored = !rule.negate
    }
    return ignored
  }
}

function depth(base: string): number {
  return base ? base.split("/").length : 0
}

function globToRegex(glob: string): string {
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?"
        i += 2
      } else {
        out += ".*"
        i += 1
      }
    } else if (c === "*") out += "[^/]*"
    else if (c === "?") out += "[^/]"
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1)
      if (end < 0) out += "\\["
      else {
        out += "[" + glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]"
        i = end
      }
    } else out += c.replace(/[.+^${}()|\\]/g, "\\$&")
  }
  return out
}

/** The SHA-256 of some bytes, in hex: a whole file's content id on the core. */
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Runs `fn` on `items` in batches of `size`, at most `parallel` batches at once (a whole vault's
 * first upload is thousands of notes: one at a time took 80 s for 2,600 notes).
 */
export async function inBatches<T>(items: T[], size: number, parallel: number, fn: (batch: T[]) => Promise<void>): Promise<void> {
  const batches: T[][] = []
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size))
  let next = 0
  const worker = async () => {
    while (next < batches.length) await fn(batches[next++])
  }
  await Promise.all(Array.from({ length: Math.min(parallel, batches.length) }, worker))
}
