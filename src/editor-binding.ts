// Binding Obsidian's editors to notes' Yjs text with y-codemirror.next. One extension, registered
// once for every editor, holds a compartment; an editor showing a note in a linked folder has its
// compartment filled with yCollab for that note, and emptied when it shows something else.
//
// Only one editor per note is bound: Obsidian keeps several panes of one file in step itself, and two
// bound panes would each pass the other's typing into the note a second time.
import { Compartment, EditorState, Transaction, type Extension } from "@codemirror/state"
import type { EditorView } from "@codemirror/view"
import { yCollab, ySyncAnnotation } from "y-codemirror.next"
import { MarkdownView, type Workspace } from "obsidian"
import type { Ambi, OpenNote } from "./ambi.ts"
import { cursorStyle } from "./cursor-style.ts"

interface Bound {
  key: string
  open: OpenNote
}

/** The few parts of an Obsidian leaf the bindings read: its file and its editor. */
export interface EditorLeaf {
  path: string | null
  cm: EditorView | null
}

export class EditorBindings {
  ambi: () => Ambi | null
  leaves: () => EditorLeaf[]
  read: (path: string) => Promise<string | null>
  compartment = new Compartment()
  private bound = new Map<EditorView, Bound>()
  private binding = new Set<EditorView>()

  /**
   * `read` gives a file's text on disk. An editor is bound only while it shows exactly that: when a
   * pane opens another note, Obsidian names the new file first and loads its text a moment later,
   * and an editor bound in between handed the previous note's text to the new one as an edit
   * (a phone note took a Mac note's text, and the Mac note was emptied).
   */
  constructor(workspace: Workspace | (() => EditorLeaf[]), ambi: () => Ambi | null, read: (path: string) => Promise<string | null>) {
    this.leaves = typeof workspace === "function" ? workspace : () => obsidianLeaves(workspace)
    this.ambi = ambi
    this.read = read
  }

  /** The extension every editor gets. */
  extension(): Extension {
    return [
      this.compartment.of([]),
      cursorStyle,
      // Changes from other devices aren't this editor's to undo: Obsidian's undo history skips them,
      // so Cmd+Z undoes only what was typed here.
      EditorState.transactionExtender.of((tr) => (tr.annotation(ySyncAnnotation) ? { annotations: Transaction.addToHistory.of(false) } : null)),
    ]
  }

  /** Brings every editor's binding in line with the note it shows. Called whenever the layout or a file changes. */
  refresh(): void {
    const ambi = this.ambi()
    const views = new Map<EditorView, { key: string | null; path: string }>()
    for (const leaf of this.leaves()) {
      if (!leaf.cm || !leaf.path) continue
      views.set(leaf.cm, { key: ambi ? ambi.noteKey(leaf.path) : null, path: leaf.path })
    }
    const wanted = new Set<string>()
    // Editors that keep their note first, so another pane of the same note doesn't take its place.
    for (const [cm, bound] of this.bound) {
      // Obsidian replaces an editor's state when it loads a file, which drops the binding's extension.
      const intact = this.compartment.get(cm.state) !== undefined && !isEmpty(this.compartment.get(cm.state))
      if (intact && views.get(cm)?.key === bound.key && !wanted.has(bound.key)) wanted.add(bound.key)
      else this.unbind(cm)
    }
    for (const [cm, { key, path }] of views) {
      if (!key || this.bound.has(cm) || wanted.has(key) || !ambi) continue
      wanted.add(key)
      void this.bindWhenLoaded(cm, key, path)
    }
  }

  /** Binds once the editor shows its file's text exactly; until then a later refresh tries again. */
  private async bindWhenLoaded(cm: EditorView, key: string, path: string): Promise<void> {
    if (this.binding.has(cm)) return
    this.binding.add(cm)
    try {
      const disk = await this.read(path)
      const ambi = this.ambi()
      if (disk === null || !ambi || this.bound.has(cm)) return
      const leaf = this.leaves().find((l) => l.cm === cm)
      if (leaf?.path !== path || ambi.noteKey(path) !== key) return
      if (cm.state.doc.toString() !== disk) return
      if ([...this.bound.values()].some((b) => b.key === key)) return
      this.bind(cm, key, path, ambi)
    } finally {
      this.binding.delete(cm)
    }
  }

  private bind(cm: EditorView, key: string, path: string, ambi: Ambi): boolean {
    const open = ambi.openNote(path, cm.state.doc.toString())
    if (!open) return false
    const shown = cm.state.doc.toString()
    if (shown !== open.text) {
      // The editor must read exactly the note's text before binding; only the part that differs is
      // replaced, so the cursor stays where it was.
      let start = 0
      while (start < shown.length && start < open.text.length && shown[start] === open.text[start]) start++
      let end = 0
      while (end < shown.length - start && end < open.text.length - start && shown[shown.length - 1 - end] === open.text[open.text.length - 1 - end]) end++
      cm.dispatch({
        changes: { from: start, to: shown.length - end, insert: open.text.slice(start, open.text.length - end) },
        annotations: Transaction.addToHistory.of(false),
      })
    }
    cm.dispatch({ effects: this.compartment.reconfigure(yCollab(open.ytext, open.awareness, { undoManager: false })) })
    this.bound.set(cm, { key, open })
    return true
  }

  private unbind(cm: EditorView): void {
    const bound = this.bound.get(cm)
    if (!bound) return
    this.bound.delete(cm)
    try {
      cm.dispatch({ effects: this.compartment.reconfigure([]) })
    } catch {
      // The editor is gone already.
    }
    bound.open.release().catch(() => {})
  }

  unbindAll(): void {
    for (const cm of [...this.bound.keys()]) this.unbind(cm)
  }
}

function isEmpty(extension: Extension | undefined): boolean {
  return Array.isArray(extension) && extension.length === 0
}

/** Obsidian's markdown panes, as the file each shows and its CodeMirror editor (which Obsidian doesn't type). */
function obsidianLeaves(workspace: Workspace): EditorLeaf[] {
  return workspace.getLeavesOfType("markdown").flatMap((leaf) => {
    const view = leaf.view
    if (!(view instanceof MarkdownView) || !view.file) return []
    return [{ path: view.file.path, cm: (view.editor as unknown as { cm?: EditorView }).cm ?? null }]
  })
}
