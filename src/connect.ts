// Connecting to the phone with a QR code: the phone opens it and agrees, and this Obsidian is signed in
// to the phone's account. The code is the hash of a secret that never leaves here until it's swapped for
// the session, so someone who only sees the code can't use it.
import type { Http, Timers } from "./platform.ts"
import { sessionForSecret } from "./api.ts"
import { sha256 } from "./util.ts"

export const POLL_MS = 2000
/** A code left on screen is replaced by a new one after this long. */
export const CODE_LASTS_MS = 10 * 60 * 1000

export function newSecret(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

export interface PhoneOptions {
  http: Http
  server: string
  timers: Timers
  /** A code to show: the address the QR code holds, and the link that opens Ambi on this same device. */
  onCode: (code: { url: string; link: string }) => void
  onSession: (session: string) => void
}

export class PhoneConnection {
  private options: PhoneOptions
  private stopped = false
  private secret = ""
  private madeAt = 0
  private timer: unknown = null

  constructor(options: PhoneOptions) {
    this.options = options
  }

  async start(): Promise<void> {
    await this.show()
    this.plan()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) this.options.timers.clearTimeout(this.timer)
    this.timer = null
  }

  private async show(): Promise<void> {
    this.secret = newSecret()
    this.madeAt = this.options.timers.now()
    const code = (await sha256(new TextEncoder().encode(this.secret))).slice(0, 32)
    if (!this.stopped) this.options.onCode({ url: `${this.options.server.replace(/\/+$/, "")}/connect/${code}`, link: `ambi://connect?code=${code}` })
  }

  private plan(): void {
    if (!this.stopped) this.timer = this.options.timers.setTimeout(() => void this.check(), POLL_MS)
  }

  private async check(): Promise<void> {
    try {
      const session = await sessionForSecret(this.options.http, this.options.server, this.secret)
      if (this.stopped) return
      if (session) {
        this.stop()
        this.options.onSession(session)
        return
      }
      if (this.options.timers.now() - this.madeAt > CODE_LASTS_MS) await this.show()
    } catch {
      // Offline: the code stays, and it's asked again.
    }
    this.plan()
  }
}

/** What the first sync will do, for asking first. `local` and `remote` are the notes' paths here and in Ambi. */
export function firstSync(local: string[], remote: string[]): string {
  const key = (path: string) => path.toLowerCase()
  const there = new Set(remote.map(key))
  const here = new Set(local.map(key))
  const up = local.filter((path) => !there.has(key(path))).length
  const down = remote.filter((path) => !here.has(key(path))).length
  const notes = (n: number, whose: string) => `Your ${n === 1 ? "" : `${n.toLocaleString("en-GB")} `}${whose} note${n === 1 ? "" : "s"}`
  return [
    up ? `${notes(up, "Obsidian")} will appear on your iPhone.` : "",
    down ? `${notes(down, "iPhone")} will be added to this vault.` : "",
    up || down ? "Nothing is deleted or replaced." : "Your notes here and on your iPhone will be kept in step.",
  ].filter(Boolean).join(" ")
}
