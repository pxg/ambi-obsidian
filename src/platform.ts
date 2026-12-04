// What the plugin needs from the world around it. Obsidian supplies these in main.ts; the tests
// supply in-memory ones and run the real server in the same process. Nothing else in src/ touches
// Obsidian, so all the sync logic can be tested in node.

export interface HttpRequest {
  method: string
  url: string
  headers: Record<string, string>
  body?: string | Uint8Array
  /** Wants the answer's bytes (a whole file), not only its text. */
  binary?: boolean
}

export interface HttpResponse {
  status: number
  text: string
  /** The answer's bytes, when the request asked for them. */
  bytes?: Uint8Array
}

/** One HTTP call. A network failure throws; any answer from the server resolves. */
export type Http = (request: HttpRequest) => Promise<HttpResponse>

/** The vault's files, by their full path in the Obsidian vault. */
export interface VaultFiles {
  /** Every file's path, dot folders such as .obsidian included (not .git). */
  list(): Promise<string[]>
  /** Whether the vault's `.gitignore` files leave `path` out (read when list() runs). */
  ignored?(path: string): boolean
  /** A file's size and when it last changed, or null if there's no such file. Cheap: no reading. */
  stat(path: string): Promise<{ size: number; mtime: number } | null>
  /** A whole file's bytes, or null if there's no such file. */
  readBytes(path: string): Promise<Uint8Array | null>
  /** Writes a whole file, making its folders if need be. */
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  /** The file's text, or null if there's no such file. */
  read(path: string): Promise<string | null>
  /** Writes the file, making its folders if need be. */
  write(path: string, text: string): Promise<void>
  /** Moves the file; with `links`, updating the links to it in other notes. Obsidian keeps an open editor on it, so a move from another device doesn't close it. */
  rename(from: string, to: string, options?: { links?: boolean }): Promise<void>
  remove(path: string): Promise<void>
  exists(path: string): Promise<boolean>
  folderExists(path: string): Promise<boolean>
}

/** The plugin's own data folder (the local store). `write` must be atomic: all of it or none. */
export interface Disk {
  read(path: string): Promise<string | null>
  write(path: string, text: string): Promise<void>
  remove(path: string): Promise<void>
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
  now(): number
}

/** The browser's WebSocket, or a stand-in with the same shape (y-websocket takes it as a polyfill). */
export type WebSocketClass = new (url: string, protocols?: string | string[]) => WebSocket

export interface Platform {
  http: Http
  WebSocket: WebSocketClass
  files: VaultFiles
  disk: Disk
  timers: Timers
  /** What this device is called in the git history, as in "Edit Trip — Sam, Obsidian on Mac". */
  device?: string
  log(message: string): void
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  now: () => Date.now(),
}
