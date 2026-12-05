// Hearing about changes (CORE.md): the vault's events socket says {"type":"changed","seq":N} whenever
// the vault's seq moves, and the plugin then reads the change feed. A missed message costs nothing, as
// the plugin reads the feed on every reconnect and on a timer as well.
import { socketURL } from "./api.ts"
import type { Timers, WebSocketClass } from "./platform.ts"

const PING_MS = 25_000
const LONGEST_WAIT_MS = 30_000

export interface EventsOptions {
  server: string
  vault: string
  session: () => string | null
  WebSocket: WebSocketClass
  timers: Timers
  onChanged: (seq: number) => void
  onConnected?: (connected: boolean) => void
}

export class EventsSocket {
  options: EventsOptions
  connected = false
  private socket: WebSocket | null = null
  private stopped = false
  private failures = 0
  private retry: unknown = null
  private ping: unknown = null

  constructor(options: EventsOptions) {
    this.options = options
  }

  start(): void {
    this.stopped = false
    this.open()
  }

  private open(): void {
    const { server, vault, session, WebSocket, timers } = this.options
    const token = session()
    if (this.stopped || !token) return
    const socket = new WebSocket(socketURL(server, `/v1/core/vaults/${vault}/events`), ["ambi", token])
    this.socket = socket
    socket.onopen = () => {
      this.failures = 0
      this.set(true)
      this.ping = timers.setInterval(() => {
        try { socket.send("ping") } catch { /* closing: onclose connects again */ }
      }, PING_MS)
    }
    socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") return
      try {
        const message = JSON.parse(event.data) as { type?: string; seq?: unknown } | null
        if (message?.type === "changed" && typeof message.seq === "number") this.options.onChanged(message.seq)
      } catch { /* not a message of ours */ }
    }
    socket.onerror = () => {}
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = null
      if (this.ping) timers.clearInterval(this.ping)
      this.ping = null
      this.set(false)
      if (this.stopped) return
      this.failures++
      const wait = Math.min(LONGEST_WAIT_MS, 500 * 2 ** Math.min(this.failures, 6))
      this.retry = timers.setTimeout(() => {
        this.retry = null
        this.open()
      }, wait)
    }
  }

  private set(connected: boolean): void {
    if (this.connected === connected) return
    this.connected = connected
    this.options.onConnected?.(connected)
  }

  /** Connects again now (the session changed, or the network came back). */
  restart(): void {
    this.stop()
    this.start()
  }

  stop(): void {
    this.stopped = true
    const { timers } = this.options
    if (this.retry) timers.clearTimeout(this.retry)
    if (this.ping) timers.clearInterval(this.ping)
    this.retry = null
    this.ping = null
    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.onclose = null
      try { socket.close() } catch { /* already closed */ }
    }
    this.set(false)
  }
}
