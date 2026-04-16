# Bendclaw VS Code Extension

A lightweight VS Code sidebar extension for chatting with the local `bendclaw` CLI in a Codex-style agent panel.

## Features

- sidebar chat UI with collapsible chat list
- multiple chat sessions with persisted history
- draft preservation per session
- current file / selection context chips
- attachment chips for current file and open files
- model selector
- streaming assistant responses
- compact tool activity timeline
- run summary block after each turn
- patch review / apply / rollback actions

## Requirements

- VS Code 1.90+
- `bendclaw` available in `PATH`, or configure `bendclaw.binaryPath`

## Extension Settings

This extension contributes:

- `bendclaw.binaryPath`: path to the `bendclaw` executable
- `bendclaw.model`: optional default model override

## Run locally

1. Open this repository in VS Code.
2. Press `F5` to launch an Extension Development Host.
3. Open the **Bendclaw** view from the activity bar.
4. Start chatting.

## Package locally

```bash
npx @vscode/vsce package
```

## Install locally

```bash
code --install-extension bendclaw-vscode-0.0.1.vsix --force
```

## Notes

- Uses `bendclaw -p ... --output-format stream-json`
- Session history and drafts are persisted by the extension host
- Patch actions are focused on lightweight review/apply/rollback flow
- Implementation intentionally stays framework-free and small
