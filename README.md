# Build Watch

A dead-simple VS Code extension that watches **build tasks** and colors a single status bar item based on state:

- **In progress** → configurable background (default: `warning`)
- **Success** → configurable background (default: theme default / `none`)
- **Failed** → configurable background (default: `error`)

Optionally filter the tasks it reacts to via **regex on task name**.

> Note: VS Code only allows two background colors for status bar items: `statusBarItem.warningBackground` and `statusBarItem.errorBackground`. Choosing `none` uses your theme’s default (no special background).

## Settings

- `buildwatch.taskNameRegex`: string (default `""`)
- `buildwatch.taskNameRegexFlags`: string (default `""`)
- `buildwatch.background.inProgress`: `"none" | "warning" | "error"` (default `"warning"`)
- `buildwatch.background.success`: `"none" | "warning" | "error"` (default `"none"`)
- `buildwatch.background.failed`: `"none" | "warning" | "error"` (default `"error"`)

## How it works

Listens to `vscode.tasks.onDidStartTask`, `onDidEndTaskProcess` (exit code), and `onDidEndTask` (fallback).
Only tasks in `TaskGroup.Build` are considered, and the name must match the optional regex.

## Develop

```bash
npm install
npm run watch
# Press F5 in VS Code to launch Extension Development Host
