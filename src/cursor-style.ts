// How other devices' cursors look in Obsidian. y-codemirror draws a thin line with a tiny dot, which
// disappears behind Obsidian's own cursor when both are in the same place. The line
// flashes, and the dot above it is bigger and stays, so the other device's place always shows.
import { EditorView } from "@codemirror/view"

export const cursorStyle = EditorView.theme({
  // The dot takes its colour from the line's background, so that stays, clipped so it doesn't show under the line.
  ".cm-ySelectionCaret": { backgroundClip: "content-box", borderLeftWidth: "1.5px", borderRightWidth: "1.5px", animation: "ambi-flash 1s steps(1) infinite" },
  ".cm-ySelectionCaretDot": { width: ".6em", height: ".6em", top: "-.45em", left: "-.35em", boxShadow: "0 0 0 1.5px var(--background-primary, white)" },
  "@keyframes ambi-flash": { "50%": { borderColor: "transparent" } },
  "@media (prefers-reduced-motion: reduce)": { ".cm-ySelectionCaret": { animation: "none" } },
})
