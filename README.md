# Local Ollama Coding Assistant

An offline-first VS Code coding assistant powered by Ollama on this PC. Runtime model calls go only to `127.0.0.1:11434`; the extension has no cloud fallback, telemetry, or remotely loaded UI assets.

## Requirements

- VS Code 1.149 or later
- Node.js and npm for development and tests
- Ollama with a model installed locally (default: `qwen2.5-coder:7b`)

Install Ollama, the model, build dependencies, and the extension before going offline. The extension never downloads a model. Use **Check Ollama** in the sidebar to confirm the local server and configured model are ready.

## Build and test

```powershell
npm install
npm test
npm run package
```

The test suite uses a fake server bound to an ephemeral loopback port and does not need internet access or an Ollama model. `npm run package` creates `offline-ollama-coding-assistant-0.2.0.vsix`.

For UI development, open this folder in VS Code and press F5 to launch an Extension Development Host.

## Features

- Local chat streams from Ollama. The active selection or open file can be included as context; extra files must be chosen explicitly.
- **Propose Edit** creates a single-file diff. **Propose Multi-file** is an explicit per-request action limited to five files in one chosen workspace folder.
- Multi-file model output is validated before preview. Each file has a separate diff and independent Apply and Discard controls. Existing file edits stay in the editor buffer until you save; new files are created only after Apply.
- Assistant replies render Markdown and code blocks locally. Code can be copied, and failed or cancelled requests can be retried.
- **Check Ollama** verifies the server and model through the local API. A missing model is reported with setup guidance; it is never pulled automatically.

## Conversation privacy

The `localOllama.historyMode` setting controls new chats:

- `ask` (default): after the first reply, choose **Save on this PC** or **Keep for this session**.
- `auto`: save each turn and its sent code context to VS Code extension storage.
- `session`: keep chat data in memory until the VS Code extension session ends; use **Save** to persist it.

Saved chats remain readable local data and may contain source code. They are not synced by this extension. Existing saved conversations are preserved and migrated on first load. Deleting or clearing chats requires confirmation.

The Markdown renderer is bundled locally under its MIT license. The chat view appears in the built-in Explorer sidebar.

## License

No license for reuse is selected yet (`UNLICENSED` in `package.json`). Choose a license before inviting others to reuse or redistribute the code.
