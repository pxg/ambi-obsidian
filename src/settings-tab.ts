// The plugin's settings: sign in, then sync this vault with Ambi; the name beside this device's
// cursor; and, under Advanced, the server.
import { type App, Modal, Notice, Platform, PluginSettingTab, Setting } from "obsidian"
import qrcode from "qrcode-generator"
import { PhoneConnection } from "./connect.ts"
import type AmbiPlugin from "../main.ts"

export const DEFAULT_SERVER = "https://ambi-sync.ambi-notes.workers.dev"

export class AmbiSettingTab extends PluginSettingTab {
  plugin: AmbiPlugin

  constructor(app: App, plugin: AmbiPlugin) {
    super(app, plugin)
    this.plugin = plugin
  }

  /** Shows the server and shared folders, which most people never need. */
  private advanced = false

  /** Waiting for the phone to agree, while the QR code is on screen. */
  private phone: PhoneConnection | null = null

  hide(): void {
    this.phone?.stop()
    this.phone = null
  }

  /** The QR code the phone opens to connect this vault (on a phone, a button that does the same). */
  private showPhone(): void {
    const setting = new Setting(this.containerEl)
      .setName("Connect to Ambi on your iPhone")
      .setDesc(Platform.isMobile ? "Ambi opens and asks before connecting." : "Point your iPhone's camera at this code and tap the link. Ambi asks before connecting.")
    const code = this.containerEl.createDiv()
    code.style.margin = "0 0 1.5em"
    this.phone = new PhoneConnection({
      http: this.plugin.platform.http,
      server: this.plugin.settings.server,
      timers: this.plugin.platform.timers,
      onCode: ({ url, link }) => {
        if (Platform.isMobile) {
          setting.clear()
          setting.addButton((button) => button.setCta().setButtonText("Open Ambi").onClick(() => { window.open(link) }))
        } else {
          drawCode(code, url)
        }
      },
      onSession: async (session) => {
        await this.plugin.setSession(session)
        new Notice("Ambi: connected to your iPhone")
        this.display()
      },
    })
    void this.phone.start()
  }

  display(): void {
    this.hide()
    const { containerEl } = this
    const settings = this.plugin.settings
    containerEl.empty()

    // One thing to do at a time: sign in, then sync this vault.
    const whole = settings.mappings.find((m) => m.personal)
    const notes = this.app.vault.getMarkdownFiles().length.toLocaleString()
    if (!settings.session) {
      this.showPhone()
      new Setting(containerEl)
        .setName("Or sign in with GitHub")
        .setDesc("Only if you sign in to Ambi with GitHub on your iPhone.")
        .addButton((button) => button.setButtonText("Sign in with GitHub").onClick(() => this.plugin.signIn()))
    } else if (!whole) {
      new Setting(containerEl)
        .setName("Sync this vault with Ambi")
        .setDesc(`Your ${notes} notes appear in Ambi on your phone and stay in step as you type, both ways. Pictures and PDFs come too.`)
        .addButton((button) => button.setCta().setButtonText("Start syncing").onClick(async () => {
          let what: string
          try {
            what = await this.plugin.describeFirstSync()
          } catch (error) {
            new Notice(`Ambi: couldn't reach your notes (${(error as Error).message}). Try again.`)
            return
          }
          new ConfirmModal(this.app, "Sync this vault with Ambi", what, "Start syncing", async () => {
            await this.plugin.syncWholeVault()
            this.display()
          }).open()
        }))
    } else {
      const linked = this.plugin.ambi?.isLinked(whole.vault) ?? false
      const row = new Setting(containerEl)
        .setName(linked ? "This vault syncs with Ambi" : "This vault hasn't finished its first sync")
        .setDesc(linked ? "Typing here appears on your phone within a second, and the other way round." : "Try again: nothing is lost by starting over.")
      if (!linked) row.addButton((button) => button.setCta().setButtonText("Try again").onClick(async () => {
        await this.plugin.syncWholeVault()
        this.display()
      }))
      row.addButton((button) => button.setButtonText("Stop syncing").onClick(() => {
        new ConfirmModal(this.app, "Stop syncing this vault?", "Your notes stay here and in Ambi; they just stop keeping in step.", "Stop syncing", async () => {
          await this.plugin.removeMapping(whole.vault)
          this.display()
        }).open()
      }))
    }

    new Setting(containerEl)
      .setName("Your name")
      .setDesc("Shown beside your cursor on your other devices.")
      .addText((text) => text.setValue(settings.name).onChange(async (value) => {
        settings.name = value.trim()
        await this.plugin.saveSettings({ restart: false })
      }))

    if (settings.session) {
      new Setting(containerEl)
        .setName("Account")
        .setDesc("Signed in to Ambi.")
        .addButton((button) => button.setButtonText("Sign out").onClick(async () => {
          await this.plugin.setSession(null)
          this.display()
        }))
    }

    new Setting(containerEl)
      .setName("Advanced")
      .setDesc("The server Ambi syncs with.")
      .addToggle((toggle) => toggle.setValue(this.advanced).onChange((value) => {
        this.advanced = value
        this.display()
      }))
    if (!this.advanced) return

    new Setting(containerEl)
      .setName("Server")
      .setDesc("Ambi's sync server. Leave it as it is unless you're testing Ambi itself.")
      .addText((text) => text.setPlaceholder(DEFAULT_SERVER).setValue(settings.server).onChange(async (value) => {
        settings.server = value.trim() || DEFAULT_SERVER
        await this.plugin.saveSettings({ restart: true })
      }))

    // Shared folders came before shared notes (3 Dec), which need no setting up here. One added then can be removed.
    for (const mapping of settings.mappings.filter((m) => !m.personal)) {
      new Setting(containerEl)
        .setName(`Shared folder: ${mapping.folder || "(the whole vault)"}`)
        .setDesc("From before shared notes. Removing it keeps the notes here.")
        .addButton((button) => button.setButtonText("Remove").onClick(async () => {
          await this.plugin.removeMapping(mapping.vault)
          this.display()
        }))
    }
  }
}

/** Draws `text` as a QR code: dark on white, with the white edge cameras need, whatever the theme. */
function drawCode(into: HTMLElement, text: string): void {
  const code = qrcode(0, "M")
  code.addData(text)
  code.make()
  const count = code.getModuleCount()
  let path = ""
  for (let row = 0; row < count; row++) {
    for (let column = 0; column < count; column++) if (code.isDark(row, column)) path += `M${column + 4} ${row + 4}h1v1h-1z`
  }
  into.empty()
  const svg = into.createSvg("svg", { attr: { viewBox: `0 0 ${count + 8} ${count + 8}`, width: "200", height: "200", role: "img", "aria-label": "QR code that connects Ambi on your iPhone" } })
  svg.style.background = "white"
  svg.style.borderRadius = "8px"
  svg.createSvg("path", { attr: { d: path, fill: "black" } })
}

/** Asks once before something big happens. */
class ConfirmModal extends Modal {
  constructor(app: App, title: string, text: string, action: string, go: () => Promise<void>) {
    super(app)
    this.setTitle(title)
    this.contentEl.createEl("p", { text })
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setCta().setButtonText(action).onClick(async () => {
        this.close()
        await go()
      }))
  }
}
