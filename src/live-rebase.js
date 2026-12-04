// Typing done on a copy of the note, moved onto the room's text (26 Nov). See live.js.
import diff from "fast-diff"

/**
 * The edits that turned `before` into `after` (typing while connecting), moved onto `room`, the
 * room's text, which may differ from `before`. Returns [{ at, remove, insert }] in room positions,
 * last first, ready to apply in order.
 */
export function rebaseTyping(before, after, room) {
  const report = { keptBoth: 0 }
  // Lines changed on both sides are never mixed letter by letter: a phone that was out of the room
  // for hours, its text full of old versions of lines changed since, came back as nonsense. Such
  // lines are merged whole, keeping both versions; only typing on lines the room left alone is moved
  // over letter by letter.
  const merged = mergeLines(before, after, room, report)
  const edits = merged !== null ? rebaseLetters(room, merged, room) : rebaseLetters(before, after, room)
  // How many places two versions of the same lines were kept, for the device to say so.
  edits.keptBoth = report.keptBoth
  return edits
}

function rebaseLetters(before, after, room) {
  // Where each boundary between characters of `before` is in `room`: `left` before any text the
  // room inserted there, `right` after it. A deletion ends at `left`, so it never takes the other
  // side's new text with it; typing goes in at `right`.
  const left = []
  const right = []
  let b = 0
  let r = 0
  const mark = () => {
    if (left[b] === undefined) left[b] = r
    if (right[b] === undefined) right[b] = r
  }
  for (const [op, part] of lineDiff(before, room)) {
    if (op === diff.INSERT) {
      if (left[b] === undefined) left[b] = r
      r += part.length
      right[b] = r
    } else {
      for (let i = 0; i < part.length; i++) {
        mark()
        b++
        if (op === diff.EQUAL) r++
      }
    }
  }
  mark()
  const edits = []
  let index = 0
  for (const [op, part] of lineDiff(before, after)) {
    if (op === diff.EQUAL) {
      index += part.length
    } else if (op === diff.DELETE) {
      const at = right[index]
      edits.push({ at, remove: Math.max(0, left[index + part.length] - at), insert: "" })
      index += part.length
    } else {
      edits.push({ at: right[index], remove: 0, insert: part })
    }
  }
  return edits.sort((a, b) => b.at - a.at)
}


const UNTICKED = /^(\s*[-*+]\s+)\[[xX]\]/
const unticked = (line) => line.replace(UNTICKED, "$1[ ]")
const isTicked = (line) => UNTICKED.test(line)

/**
 * Two versions of the same lines that differ only in which tasks are ticked: one copy, with every
 * task ticked on either side (Sync Conflicts, "ticks win": ticking is what people mean to do).
 */
function tickedTogether(a, b) {
  if (a.length !== b.length || !a.some((line, i) => line !== b[i])) return null
  for (let i = 0; i < a.length; i++) if (unticked(a[i]) !== unticked(b[i])) return null
  return a.map((line, i) => (isTicked(line) || !isTicked(b[i]) ? line : b[i]))
}

/** A note's lines, each with its line break, so joining them gives the text back exactly. */
function linesOf(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/**
 * The changes from `base` to `other`, by whole lines: [{ from, to, lines }] meaning base lines
 * from..to (exclusive) became `lines`. Lines are turned into single characters so fast-diff can
 * compare them; null when a note has too many different lines for that.
 */
function lineHunks(base, other, table) {
  const encode = (lines) => {
    let out = ""
    for (const line of lines) {
      if (!table.has(line)) {
        if (table.size >= 6000) return null
        table.set(line, String.fromCharCode(0xe000 + table.size))
      }
      out += table.get(line)
    }
    return out
  }
  const a = encode(base)
  const b = encode(other)
  if (a === null || b === null) return null
  const hunks = []
  let i = 0
  let j = 0
  let open = null
  const close = () => {
    if (open) hunks.push(open)
    open = null
  }
  for (const [op, part] of diff(a, b)) {
    if (op === diff.EQUAL) {
      close()
      i += part.length
      j += part.length
    } else {
      open ??= { from: i, to: i, lines: [] }
      if (op === diff.DELETE) {
        i += part.length
        open.to = i
      } else {
        open.lines.push(...other.slice(j, j + part.length))
        j += part.length
      }
    }
  }
  close()
  return hunks
}

/**
 * A three-way merge of whole lines, or null when no line changed on both sides (letter-by-letter
 * moving is then safe and keeps typing exact). Where both sides changed the same lines differently,
 * the room's version comes first and the device's after it, so nothing is lost or mixed.
 */
export function mergeLines(before, after, room, report = { keptBoth: 0 }) {
  const base = linesOf(before)
  const table = new Map()
  const ours = lineHunks(base, linesOf(after), table)
  const theirs = lineHunks(base, linesOf(room), table)
  if (!ours || !theirs || !ours.length || !theirs.length) return null
  // Two changes clash when their lines overlap, or both add lines at the same place. A change next
  // to another (a line added just below a changed one) doesn't.
  const clash = (x, y) => (x.from < y.to && y.from < x.to) || (x.from === x.to && y.from === y.to && x.from === y.from) ||
    (x.from === x.to && y.from < x.from && x.from < y.to) || (y.from === y.to && x.from < y.from && y.from < x.to)
  if (!ours.some((x) => theirs.some((y) => clash(x, y)))) return null
  const roomLines = new Set(linesOf(room))
  const out = []
  let at = 0
  let o = 0
  let t = 0
  while (o < ours.length || t < theirs.length) {
    const x = ours[o]
    const y = theirs[t]
    const first = !y || (x && (x.from < y.from || (x.from === y.from && x.from === x.to))) ? "mine" : "room"
    const mine = []
    const room = []
    const take = (side) => {
      const h = side === "mine" ? ours[o++] : theirs[t++]
      ;(side === "mine" ? mine : room).push(h)
      return h
    }
    const head = take(first)
    out.push(...base.slice(at, head.from))
    at = head.from
    let to = head.to
    // Everything that clashes with what's taken so far, from either side.
    for (let grew = true; grew; ) {
      grew = false
      for (const side of ["mine", "room"]) {
        const list = side === "mine" ? ours : theirs
        const i = side === "mine" ? o : t
        const h = list[i]
        if (!h) continue
        const inside = h.from < to || (h.from === h.to && to === at && h.from === at)
        if (inside) {
          take(side)
          to = Math.max(to, h.to)
          grew = true
        }
      }
    }
    const apply = (hunks) => {
      const lines = []
      let k = at
      for (const h of hunks) {
        lines.push(...base.slice(k, h.from), ...h.lines)
        k = h.to
      }
      lines.push(...base.slice(k, to))
      return lines
    }
    if (!mine.length) out.push(...apply(room))
    else if (!room.length) out.push(...apply(mine))
    else {
      const a = apply(room)
      const b = apply(mine)
      const ticked = tickedTogether(a, b)
      if (a.join("") === b.join("")) out.push(...a)
      else if (ticked) out.push(...ticked)
      else {
        // Both kept: the room's lines, then the lines the device wrote that the room doesn't have.
        report.keptBoth++
        out.push(...a)
        const added = mine.flatMap((h) => h.lines).filter((line) => !roomLines.has(line))
        if (added.length && out.length && !out[out.length - 1].endsWith("\n")) out[out.length - 1] += "\n"
        out.push(...added)
      }
    }
    at = to
  }
  out.push(...base.slice(at))
  return out.join("")
}

/** How many letters two lines share at the start and at the end (not overlapping). */
function shared(a, b) {
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let q = 0
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++
  // Never between the two halves of an emoji (a surrogate pair).
  const high = (c) => c >= 0xd800 && c <= 0xdbff
  if (p > 0 && high(a.charCodeAt(p - 1))) p--
  if (q > 0 && high(a.charCodeAt(a.length - 1 - q))) q--
  return [p, q]
}

/** Two versions of one line: at least half of the longer one is shared at its start and end. */
function alike(a, b) {
  const [p, q] = shared(a, b)
  return (p + q) * 2 >= Math.max(a.length, b.length)
}

/**
 * fast-diff's changes from `a` to `b` ([op, text], op -1 delete, 0 equal, 1 insert), but never
 * across a line boundary: added or removed lines come whole, and letters are compared only within
 * a run of changed lines. fast-diff alone can say "a line was added" as "these letters were added
 * inside the line next to it" when neighbouring lines look alike, and typing from elsewhere at that
 * spot then ends up in pieces (found by the agent soak test, 28 Nov).
 */
export function lineDiff(a, b) {
  const table = new Map()
  const old = linesOf(a)
  const hunks = lineHunks(old, linesOf(b), table)
  if (hunks === null) return diff(a, b)
  const ops = []
  const push = (op, text) => {
    if (!text) return
    const last = ops[ops.length - 1]
    if (last && last[0] === op) last[1] += text
    else ops.push([op, text])
  }
  let at = 0
  for (const { from, to, lines } of hunks) {
    push(diff.EQUAL, old.slice(at, from).join(""))
    const goneLines = old.slice(from, to)
    const letters = (gone, added) => {
      const [p, q] = shared(gone, added)
      push(diff.EQUAL, gone.slice(0, p))
      push(diff.DELETE, gone.slice(p, gone.length - q))
      push(diff.INSERT, added.slice(p, added.length - q))
      push(diff.EQUAL, gone.slice(gone.length - q))
    }
    // Each changed line is paired with its new version while they still look alike (a tick, a
    // word), and compared letter by letter within it; other lines are added or removed whole.
    let i = 0
    let j = 0
    while (i < goneLines.length || j < lines.length) {
      if (i < goneLines.length && j < lines.length && alike(goneLines[i], lines[j])) {
        letters(goneLines[i++], lines[j++])
      } else if (i < goneLines.length && goneLines.length - i >= lines.length - j) {
        push(diff.DELETE, goneLines[i++])
      } else {
        push(diff.INSERT, lines[j++])
      }
    }
    at = to
  }
  push(diff.EQUAL, old.slice(at).join(""))
  return ops
}
