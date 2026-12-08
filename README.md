# Platerec Support

A small tray app (Windows and macOS) for capturing a region of the screen, annotating it, and either sending it to the [Plate Recognizer](https://platerecognizer.com) API or uploading it and getting a shareable link.

Built with [Tauri 2](https://tauri.app), React and TypeScript. The screenshot hosting is a Cloudflare Worker backed by a private R2 bucket.

## Features

- Global hotkey to capture a screen region.
- Editor to annotate the capture before sending it.
- Upload to your own screenshot Worker; the public link is returned and ready to share.
- Send an image to the Plate Recognizer plate-reader API.
- Runs from the system tray and can start with the system.

## Project layout

| Path | What it is |
| --- | --- |
| `src/` | React UI (settings window, capture overlay, editor) |
| `src-tauri/` | Rust side: tray, hotkey, screen capture, config, uploads |
| `worker/` | Cloudflare Worker that stores and serves the screenshots |

## Development

Requirements: [Node.js](https://nodejs.org), [Rust](https://rustup.rs) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run tauri dev      # run the app in development
npm run tauri build    # build the installer
```

## Configuration

Open the app from the tray and fill in **Settings**:

- **API token**: your Plate Recognizer token.
- **Capture hotkey**: the global shortcut that starts a capture.
- **Upload URL** and **Upload key**: address and password of your screenshot Worker.

Settings are stored locally in `PlateRecognizerTray/config.json` inside the user data directory. Nothing is stored in this repository.

## Screenshot Worker

The Worker in `worker/` receives uploads (`PUT /upload`, `Authorization: Bearer <UPLOAD_KEY>`, PNG or JPEG body) and returns `{ "url": "..." }`. Images are served only through the Worker; the R2 bucket stays private.

```bash
cd worker
npx wrangler secret put UPLOAD_KEY   # the upload password
npx wrangler deploy
```

Edit `worker/wrangler.toml` to use your own domain and bucket name first.

## License

[MIT](LICENSE). You can copy and modify the code, as long as you keep the copyright notice and the license text.
