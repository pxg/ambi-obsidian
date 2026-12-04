// An open note in its live room (CORE.md, "Live editing"): y-websocket speaking y-protocols' sync and
// awareness to `/v1/core/vaults/<vault>/notes/<id>/live`, as the phone's editor does
// (Editor/src/live.js). The document is the note's own, from the local store, so the editor is bound
// to it at once, online or not, and the room only adds what other devices did.
import type * as Y from "yjs"
import { WebsocketProvider } from "y-websocket"
import { Awareness } from "y-protocols/awareness"
// @ts-ignore: plain JavaScript without types
import { keepColoursPlain } from "./cursor-colours.js"
import { socketURL } from "./api.ts"
import type { WebSocketClass } from "./platform.ts"

const colours = ["#3a7bd5", "#d5573a", "#2e9d5b", "#9b59b6", "#c08a1e"]

export type LiveStatus = "connecting" | "live" | "offline"

export interface LiveOptions {
  server: string
  vault: string
  id: string
  session: string
  doc: Y.Doc
  name: string
  WebSocket: WebSocketClass
  /** Who's editing, and on what (clientName). */
  client?: string
  onStatus?: (status: LiveStatus) => void
}

export class LiveNote {
  provider: WebsocketProvider
  awareness: Awareness
  doc: Y.Doc
  status: LiveStatus = "connecting"

  constructor(options: LiveOptions) {
    this.doc = options.doc
    this.awareness = new Awareness(options.doc)
    const colour = colours[Math.abs(hash(options.name)) % colours.length]
    this.awareness.setLocalStateField("user", { name: options.name || "Obsidian", color: colour, colorLight: colour + "33" })
    // y-websocket adds "/live", the room name, to the address.
    // First to hear, so the editor only ever sees plain colours.
    keepColoursPlain(this.awareness)
    this.provider = new WebsocketProvider(socketURL(options.server, `/v1/core/vaults/${options.vault}/notes/${options.id}`), "live", options.doc, {
      awareness: this.awareness,
      protocols: ["ambi", options.session],
      params: options.client ? { client: options.client } : {},
      WebSocketPolyfill: options.WebSocket as unknown as typeof WebSocket,
      disableBc: true,
    })
    // The room passes cursors on but doesn't keep them, so a device that joins later wouldn't see
    // this one's cursor until its next renewal, up to 15 seconds on. Seeing someone new, this device
    // says where it is again. (PROTOCOL-NOTES.md suggests the room do this instead.)
    this.awareness.on("change", ({ added }: { added: number[] }, origin: unknown) => {
      if (origin !== "local" && added.some((client) => client !== options.doc.clientID)) this.awareness.setLocalState(this.awareness.getLocalState())
    })
    this.provider.on("status", ({ status }: { status: string }) => {
      this.status = status === "connected" ? "live" : status === "disconnected" ? "offline" : "connecting"
      options.onStatus?.(this.status)
    })
  }

  /** Whether the room has sent its state since connecting. */
  get synced(): boolean {
    return this.provider.synced
  }

  destroy(): void {
    this.provider.destroy()
    this.awareness.destroy()
  }
}

function hash(text: string): number {
  let value = 0
  for (const char of text) value = (value * 31 + (char.codePointAt(0) ?? 0)) | 0
  return value
}
