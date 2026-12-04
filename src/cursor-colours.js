// Other people's cursor colours. Editors put a cursor's colour in a style attribute as it is, so from
// someone a note is shared with it could be any CSS: covering the screen, or fetching a picture that
// says where you are. Only a plain colour counts.
const plain = (value) => typeof value === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)

/** Keeps every cursor's colour plain. Call it before the editor listens to `awareness`, so it's first to hear. */
export function keepColoursPlain(awareness) {
  awareness.on("change", () => {
    for (const state of awareness.getStates().values()) {
      const user = state.user
      if (!user) continue
      if (typeof user !== "object") {
        delete state.user
        continue
      }
      if (!plain(user.color)) user.color = "#3a7bd5"
      if (!plain(user.colorLight)) user.colorLight = user.color.slice(0, 7) + "33"
      if (typeof user.name !== "string") user.name = "Someone"
    }
  })
}
