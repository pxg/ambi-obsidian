// The server's calls the plugin makes: the core's (Server/CORE.md) for one vault, and the account's
// (sign-in, the shared sets it's in). Yjs data travels as base64.
import type { Http } from "./platform.ts"
import { sha256 } from "./util.ts"

export class SignedOut extends Error {
  constructor() {
    super("sign in again")
  }
}

/** The server answered, but not with 200. A network failure throws the transport's own error instead. */
export class ServerError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** A whole file's content on the core (CORE.md, "Which files, and whole files"). */
export interface FileContent {
  hash: string
  size: number
}

export interface Change {
  id: string
  path: string
  deleted: boolean
  seq: number
  /** Set for a whole file (an image, a PDF); a note has none. */
  file?: FileContent
  /** Someone else renamed this shared note: the path this vault's links still have (CORE.md, Shared notes). */
  relink?: { from: string; n: number }
}

export interface SyncNote {
  id: string
  sv?: string
  update?: string
}

export interface Synced {
  id: string
  update?: string
  sv?: string
  epoch?: string
  changed?: boolean
  missing?: boolean
}

export interface Op {
  opId: string
  op: "create" | "rename" | "delete" | "update" | "relink"
  /** A relink's number, from the change feed. */
  n?: number
  id: string
  path?: string
  /** A whole file's content: on its create, and on an update. */
  file?: { hash: string }
  /** An update's content it was changed from: the server refuses it if the file has moved on since. */
  base?: string
}

export interface OpResult {
  opId: string | null
  id: string | null
  path?: string
  deleted?: boolean
  file?: FileContent
  /** A relink's answer: this device has the job. */
  relink?: { from: string; n: number }
  error?: string
}

export interface SharedSet {
  id: string
  name: string
  members?: number
  mine?: boolean
}

function trimServer(server: string): string {
  return server.replace(/\/+$/, "")
}

async function parse<T>(response: { status: number; text: string }): Promise<T> {
  if (response.status === 401) throw new SignedOut()
  if (response.status !== 200) {
    let message = `the sync server answered ${response.status}`
    try {
      const error = (JSON.parse(response.text) as { error?: unknown } | null)?.error
      if (typeof error === "string") message = `the sync server said: ${error}`
    } catch { /* not JSON: the status says enough */ }
    throw new ServerError(response.status, message)
  }
  return JSON.parse(response.text) as T
}

/** Who's editing, and on what, for the git history (Server/src/people.js). */
export function clientName(name: string, device = "Obsidian"): string {
  return `${encodeURIComponent(name)}/${encodeURIComponent(device)}`
}

/** The core's calls for one vault, with the account's session. */
export class CoreApi {
  http: Http
  server: string
  vault: string
  session: () => string | null
  client: () => string

  constructor(http: Http, server: string, vault: string, session: () => string | null, client: () => string = () => "") {
    this.http = http
    this.server = trimServer(server)
    this.vault = vault
    this.session = session
    this.client = client
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const session = this.session()
    if (!session) throw new SignedOut()
    const headers: Record<string, string> = { Authorization: `Bearer ${session}`, "Ambi-Client": this.client() }
    if (body !== undefined) headers["Content-Type"] = "application/json"
    const response = await this.http({
      method,
      url: `${this.server}/v1/core/vaults/${this.vault}/${path}`,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return parse<T>(response)
  }

  changes(since: number): Promise<{ seq: number; notes: Change[] }> {
    return this.call("GET", `changes?since=${since}`)
  }

  async sync(notes: SyncNote[]): Promise<Synced[]> {
    return (await this.call<{ notes: Synced[] }>("POST", "sync", { notes })).notes
  }

  ops(ops: Op[]): Promise<{ seq: number; results: OpResult[] }> {
    return this.call("POST", "ops", { ops })
  }

  /** Stores a whole file's bytes by their SHA-256 (a no-op if the server has them). */
  async putFile(hash: string, bytes: Uint8Array): Promise<void> {
    const session = this.session()
    if (!session) throw new SignedOut()
    const response = await this.http({
      method: "PUT",
      url: `${this.server}/v1/core/vaults/${this.vault}/files/${hash}`,
      headers: { Authorization: `Bearer ${session}`, "Content-Type": "application/octet-stream" },
      body: bytes,
    })
    await parse(response)
  }

  /** Whether the server keeps whole files (images, PDFs) yet: it answers 501 where its storage isn't set up. */
  async keepsFiles(): Promise<boolean> {
    const session = this.session()
    if (!session) throw new SignedOut()
    const response = await this.http({
      method: "HEAD",
      url: `${this.server}/v1/core/vaults/${this.vault}/files/${"0".repeat(64)}`,
      headers: { Authorization: `Bearer ${session}` },
    })
    if (response.status === 401) throw new SignedOut()
    return response.status === 404 || response.status === 200
  }

  /** A whole file's bytes, by their SHA-256. */
  async getFile(hash: string): Promise<Uint8Array> {
    const session = this.session()
    if (!session) throw new SignedOut()
    const response = await this.http({
      method: "GET",
      url: `${this.server}/v1/core/vaults/${this.vault}/files/${hash}`,
      headers: { Authorization: `Bearer ${session}` },
      binary: true,
    })
    if (response.status !== 200) await parse(response)
    return response.bytes ?? new Uint8Array()
  }
}

/** The WebSocket address for a path on the server: https becomes wss. */
export function socketURL(server: string, path: string): string {
  return trimServer(server).replace(/^http/, "ws") + path
}

async function postAccount<T>(http: Http, server: string, path: string, fields: Record<string, unknown>): Promise<T> {
  const response = await http({
    method: "POST",
    url: `${trimServer(server)}${path}`,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fields),
  })
  return parse<T>(response)
}

/** The shared sets (core vaults) the account belongs to. */
export async function listShared(http: Http, server: string, session: string): Promise<SharedSet[]> {
  return (await postAccount<{ shared: SharedSet[] }>(http, server, "/v1/shared", { session })).shared
}

/** The account's own vault on the core (POST /v1/vault): made on first ask, committed to its own repository. */
export async function personalVault(http: Http, server: string, session: string): Promise<{ id: string; name: string; repo: string }> {
  return postAccount(http, server, "/v1/vault", { session })
}

/**
 * Swaps the one-time code from obsidian://ambi?code= (the GitHub sign-in) for the account's session. It
 * takes the secret that sign-in started from, so a link from anywhere else can't sign this vault in.
 */
export async function sessionFromCode(http: Http, server: string, code: string, secret: string): Promise<string> {
  const answer = await postAccount<{ session?: string }>(http, server, "/v1/notes-access", { code, secret })
  if (!answer.session) throw new SignedOut()
  return answer.session
}

/** The session of the phone that agreed to this secret's code (connect.ts), or null if none has yet. */
export async function sessionForSecret(http: Http, server: string, secret: string): Promise<string | null> {
  const response = await http({
    method: "POST",
    url: `${trimServer(server)}/v1/connect/claim`,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret }),
  })
  if (response.status === 202) return null
  return (await parse<{ session: string }>(response)).session
}

/** Where the GitHub sign-in starts for the plugin, with the SHA-256 of its secret: it ends at obsidian://ambi?code=. */
export async function signInURL(server: string, secret: string): Promise<string> {
  return `${trimServer(server)}/v1/github/start?client=obsidian&proof=${await sha256(new TextEncoder().encode(secret))}`
}
