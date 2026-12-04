// Builds main.js, the file Obsidian loads. Obsidian supplies its own CodeMirror and its API at run
// time, so those stay outside the bundle: y-codemirror.next must bind to the very CodeMirror the
// editor runs, not a copy of it.
import esbuild from "esbuild"
import { fileURLToPath } from "node:url"
import path from "node:path"

const here = path.dirname(fileURLToPath(import.meta.url))
const watch = process.argv.includes("--watch")

const options = {
  entryPoints: [path.join(here, "main.ts")],
  bundle: true,
  format: "cjs",
  target: "es2022",
  platform: "browser",
  outfile: path.join(here, "main.js"),
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  sourcemap: watch ? "inline" : false,
  minify: !watch,
  logLevel: "info",
}

if (watch) await (await esbuild.context(options)).watch()
else await esbuild.build(options)
