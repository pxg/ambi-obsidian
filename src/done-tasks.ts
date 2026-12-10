// "Archive done tasks", as the Ambi app does it (MarkdownTyping.archivingCheckedTasks), so a note
// looks the same whichever one tidied it (in the note's ⋯ menu and as a command, so the
// Task Archiver plugin can be turned off). Pure, so it is tested under node.

const ARCHIVE_HEADING = /^\s*#{1,6}\s+(Archived|Done)\s*$/
const CHECKED_TASK = /^\s*[-*+]\s+\[[xX]\]/
const OPEN_TASK = /^\s*[-*+]\s+\[ \]/

const indent = (line: string) => line.length - line.replace(/^[ \t]*/, "").length

function hasOpenSubtask(lines: string[], index: number): boolean {
  const parent = indent(lines[index])
  for (let next = index + 1; next < lines.length; next++) {
    const line = lines[next]
    if (line.trim() === "") continue
    if (indent(line) <= parent) break
    if (OPEN_TASK.test(line)) return true
  }
  return false
}

/**
 * Moves ticked tasks under `## Done` at the bottom, newest first. A note that already has a Done
 * section uses it; an Archived one (from Task Archiver) is renamed Done. A ticked task with an open subtask stays put. Null when nothing moves.
 */
export function movingDoneTasks(text: string): string | null {
  const lines = text.split("\n")
  let archiveAt = lines.findIndex((line) => ARCHIVE_HEADING.test(line))
  if (archiveAt < 0) archiveAt = lines.length
  const main = lines.slice(0, archiveAt)
  let archive = lines.slice(archiveAt)
  const kept: string[] = []
  const moving: string[] = []
  main.forEach((line, index) => {
    if (CHECKED_TASK.test(line) && !hasOpenSubtask(main, index)) moving.push(line)
    else kept.push(line)
  })
  if (moving.length === 0) return null
  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop()
  if (archive.length === 0) archive = ["## Done"]
  // Task Archiver's heading becomes Done, as in the app (10 Dec: Task Archiver is off now).
  archive[0] = archive[0].replace("Archived", "Done")
  while (archive.length > 1 && archive[1] === "") archive.splice(1, 1)
  if (archive.length > 1 && archive[1].startsWith("#")) moving.push("")
  archive.splice(1, 0, ...moving)
  let result = [...kept, "", ...archive].join("\n")
  if (text.endsWith("\n") && !result.endsWith("\n")) result += "\n"
  return result === text ? null : result
}

/** The one stretch that differs between two texts, so the editor makes one small, undoable change. */
export function changedStretch(before: string, after: string): { from: number; to: number; text: string } {
  let start = 0
  const shortest = Math.min(before.length, after.length)
  while (start < shortest && before[start] === after[start]) start++
  let end = 0
  while (end < shortest - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++
  return { from: start, to: before.length - end, text: after.slice(start, after.length - end) }
}
