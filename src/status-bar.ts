// What Ambi shows in Obsidian's status bar: a small
// green icon, a tick when everything is in sync and turning arrows while changes pass (Obsidian Sync's own icons), with a menu on
// click. Words appear beside it only when something needs the person (signed out, or offline for a
// while) and while a big upload or download runs.
import type { Stats, Status } from "./ambi.ts"
import type { Timers } from "./platform.ts"

/** Offline shorter than this (a dropped connection, the Mac waking) isn't worth words. */
export const OFFLINE_WORDS_MS = 30_000
/** The tick comes back once syncing has been quiet this long: typing syncs every second or so, and the icon mustn't flip each time. */
export const SETTLE_MS = 2000

export interface StatusView {
  icon: "check-small" | "sync-small" | "cloud-off"
  /** Beside the icon, or null for the icon alone. */
  words: string | null
  /** On hover. */
  detail: string
}

const DETAIL: Record<Exclude<Status, "syncing">, string> = {
  signin: "Ambi is signed out",
  offline: "Ambi can't reach its server. Your changes are kept here and sent when it can.",
  live: "Ambi is in sync",
  idle: "Ambi isn't syncing this vault yet",
}

export class StatusBar {
  private show: (view: StatusView) => void
  private timers: Timers
  /** The last status that says how things are. "syncing" isn't one: it passes every few seconds. */
  private settled: Exclude<Status, "syncing"> = "idle"
  private progressText: string | null = null
  private turning = false
  private settleTimer: unknown = null
  private offlineLong = false
  private offlineTimer: unknown = null
  private shown = ""

  constructor(timers: Timers, show: (view: StatusView) => void) {
    this.timers = timers
    this.show = show
    this.render()
  }

  status(status: Status): void {
    this.clearSettle()
    if (status === "syncing") {
      // A retry while offline is "syncing" too: it stays Offline until a sync works.
      if (this.settled !== "offline") this.turning = true
      this.render()
      return
    }
    this.settled = status
    if (status === "live" && this.turning) {
      this.settleTimer = this.timers.setTimeout(() => {
        this.settleTimer = null
        this.turning = false
        this.render()
      }, SETTLE_MS)
    } else {
      this.turning = false
    }
    // A sync that stopped part way through a big upload leaves no count behind.
    if (status === "offline" || status === "signin") this.progressText = null
    if (status !== "offline") this.clearOffline()
    else if (!this.offlineTimer && !this.offlineLong) {
      this.offlineTimer = this.timers.setTimeout(() => {
        this.offlineTimer = null
        this.offlineLong = true
        this.render()
      }, OFFLINE_WORDS_MS)
    }
    this.render()
  }

  /** A big upload or download's count, or null when it's done. */
  progress(text: string | null): void {
    this.progressText = text
    this.render()
  }

  stop(): void {
    this.clearSettle()
    this.clearOffline()
  }

  private clearSettle(): void {
    if (this.settleTimer) this.timers.clearTimeout(this.settleTimer)
    this.settleTimer = null
  }

  private clearOffline(): void {
    if (this.offlineTimer) this.timers.clearTimeout(this.offlineTimer)
    this.offlineTimer = null
    this.offlineLong = false
  }

  private render(): void {
    let words: string | null = null
    if (this.settled === "signin") words = "Sign in"
    else if (this.progressText) words = this.progressText
    else if (this.offlineLong) words = "Offline"
    let icon: StatusView["icon"] = "check-small"
    if (this.settled === "signin" || this.offlineLong) icon = "cloud-off"
    else if (this.turning || this.progressText) icon = "sync-small"
    else if (this.settled === "idle") icon = "cloud-off"
    const detail = icon === "sync-small" ? `Ambi: ${this.progressText ?? "syncing"}` : DETAIL[this.settled]
    const view: StatusView = { icon, words, detail }
    const key = JSON.stringify(view)
    if (key === this.shown) return
    this.shown = key
    this.show(view)
  }
}

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
}

/** The lines at the top of the icon's menu: how the sync is going. */
export function menuLines(status: Status, stats: Stats): string[] {
  const lines = [status === "syncing" ? "Ambi is syncing" : DETAIL[status].split(". ")[0]]
  if (status === "signin" || status === "idle") return lines
  if (stats.syncedAt) lines.push(`Last synced at ${clockTime(stats.syncedAt)}`)
  lines.push(`${count(stats.notes, "note")}, ${count(stats.files, "other file")}`)
  lines.push(stats.waiting ? `${count(stats.waiting, "change")} waiting to send` : "Nothing waiting to send")
  return lines
}

function count(n: number, what: string): string {
  return `${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`
}

/** What Sync now answers with, once its sync has finished. */
export function syncedMessage(status: Status): string {
  if (status === "live") return "Ambi: everything is in sync"
  if (status === "offline") return "Ambi: can't reach the server. Your changes are kept here and sent when it can."
  if (status === "signin") return "Ambi: sign in first, in the plugin's settings"
  if (status === "idle") return "Ambi isn't syncing this vault yet. Set it up in its settings."
  return "Ambi: still syncing"
}
