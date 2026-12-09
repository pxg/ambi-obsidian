# Ambi

Sync your notes with the Ambi iPhone app as you type.

What you write in Obsidian appears in Ambi on your iPhone, and the other way round. Edits made in both places are merged. You can also share a note with someone else who uses Ambi and write in it together.

Ambi is in beta. Keep a backup of your vault while you try it.

## What you need

- The Ambi iPhone app. [Get the free beta](https://testflight.apple.com/join/W3GHQukt).

## Install

1. In Obsidian, open **Settings → Community plugins**, choose **Browse**, search for **Ambi**, then choose **Install** and **Enable**. Or open [Ambi in Obsidian's plugin directory](https://community.obsidian.md/plugins/ambi) and choose **Add to Obsidian**.
2. Open **Settings → Ambi**, and scan the QR code with your iPhone's camera. Tap **Open in Ambi**, then **Connect**.
3. In Obsidian, choose **Start syncing**. It says what will happen to your notes first.

If you installed Ambi through BRAT, you can keep it there or remove it from BRAT's list: Obsidian updates it from the directory either way.

## If you use the Obsidian Git plugin

Signed in to Ambi with Apple? Carry on as you are: Ambi doesn't touch your repository.

Signed in with GitHub, to the repository Obsidian Git uses? Turn off Obsidian Git's automatic commit, pull and push. Ambi already keeps the repository up to date, and two things saving the same line leaves conflict markers in your notes.

## Your notes and privacy

- **An account is required.** It's the one you use in the iPhone app, signed in with Apple or GitHub.
- **Network use:** the plugin connects to Ambi's server, `ambi-sync.ambi-notes.workers.dev`, hosted by Cloudflare. It keeps your notes, pictures and other files so they can sync, and copies them to a private GitHub repository: yours if you connected one, otherwise one of ours.
- **Encryption:** notes are encrypted on the way to the server, but not end to end.
- **The whole vault syncs,** including Obsidian's settings, but not your plugins or their settings, which can hold passwords and API keys. To leave something else out, add it to a `.gitignore` file in your vault.
- **No telemetry in the plugin.** The server keeps counts of how much it's used, to run the service. See the [privacy policy](https://claude.ai/artifact/2hfBRbNV5NiJWwgxzcE3oa).
- The server's code isn't public.

## Problems and ideas

[Open an issue](https://github.com/pxg/ambi-obsidian/issues). Please leave private notes out of it.

## Build it yourself

With Node 23.6 or later, run `npm ci` and `npm run build`, which writes `main.js`.

## Licence

[MIT](LICENSE)
