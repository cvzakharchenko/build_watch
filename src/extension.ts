import * as vscode from 'vscode';

// BuildWatch — monitors *build-group* tasks and colors a status bar item by state.
// Strictly filters by task.group === "build" (or equivalent TaskGroup.Build id). No name heuristics.
//
// How to mark a task as a **build** task (tasks.json):
//   {
//     "label": "🪟 Build Engine (msbuild)",
//     "type": "shell",
//     "command": "…",
//     "group": "build"
//     // or: "group": { "kind": "build", "isDefault": true }
//   }
// Without a group, this extension will **ignore** the task by design.
//
// ⚠️ VS Code only allows two status bar *background* colors via ThemeColor:
//    - new ThemeColor('statusBarItem.warningBackground')
//    - new ThemeColor('statusBarItem.errorBackground')
// We expose three states by mapping each to: 'none' | 'warning' | 'error'.
// Defaults: inProgress='warning', success='none' (theme default), failed='error'.
//
// Settings expected in package.json (contributes.configuration):
//   "buildwatch.taskNameRegex": string (default "")
//   "buildwatch.taskNameRegexFlags": string (default "")
//   "buildwatch.background.inProgress": "none" | "warning" | "error" (default "warning")
//   "buildwatch.background.success":   "none" | "warning" | "error" (default "none")
//   "buildwatch.background.failed":    "none" | "warning" | "error" (default "error")

// ----- Implementation -----

type BgChoice = 'none' | 'warning' | 'error';

interface Config {
  regex: string;
  regexFlags: string;
  bg: {
    inProgress: BgChoice;
    success: BgChoice;
    failed: BgChoice;
  };
}

// We monitor this group id strictly. If you ever want to make it configurable, plumb a setting and change here.
const MONITOR_GROUP_ID = 'build'; // same as vscode.TaskGroup.Build.id

// Output channel & logging helper
const output = vscode.window.createOutputChannel('Build Watch');
function log(message: string, extra?: unknown) {
  const ts = new Date().toISOString();
  try {
    if (extra !== undefined) {
      output.appendLine(`[${ts}] ${message} ${JSON.stringify(extra)}`);
    } else {
      output.appendLine(`[${ts}] ${message}`);
    }
  } catch {
    output.appendLine(`[${ts}] ${message}`);
  }
}

function getConfig(): Config {
  const cfg = vscode.workspace.getConfiguration('buildwatch');
  const c: Config = {
    regex: cfg.get<string>('taskNameRegex', '') ?? '',
    regexFlags: cfg.get<string>('taskNameRegexFlags', '') ?? '',
    bg: {
      inProgress: cfg.get<BgChoice>('background.inProgress', 'warning')!,
      success: cfg.get<BgChoice>('background.success', 'none')!,
      failed: cfg.get<BgChoice>('background.failed', 'error')!,
    },
  };
  log('Loaded config', c);
  return c;
}

function toThemeColor(choice: BgChoice): vscode.ThemeColor | undefined {
  switch (choice) {
    case 'warning':
      return new vscode.ThemeColor('statusBarItem.warningBackground');
    case 'error':
      return new vscode.ThemeColor('statusBarItem.errorBackground');
    case 'none':
    default:
      return undefined;
  }
}

enum State {
  Idle,
  InProgress,
  Success,
  Failed,
}

export function activate(ctx: vscode.ExtensionContext) {
  log('Activating Build Watch…');

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10_000);
  item.name = 'Build Watch';
  item.text = '$(tools) Build: idle';
  item.tooltip = 'Monitors build-group tasks and shows status — click to open logs';
  item.show();

  // Command to open logs from the status bar
  const showLogsCmd = vscode.commands.registerCommand('buildwatch.showLogs', () => {
    output.show(true);
  });
  item.command = 'buildwatch.showLogs';
  ctx.subscriptions.push(showLogsCmd);

  // Log currently known tasks and their groups to help setup
  vscode.tasks.fetchTasks().then(
    tasks => {
      log('Enumerating known tasks & groups…');
      for (const t of tasks) {
        const gid = (t.group as vscode.TaskGroup | undefined)?.id;
        const type = (t.definition as any)?.type as string | undefined;
        log('task discovered', { name: t.name, groupId: gid, type });
      }
    },
    (err: unknown) => {
      log('fetchTasks failed', { error: String(err) });
    }
  );

  let config = getConfig();
  let state: State = State.Idle;
  let pattern: RegExp | undefined;

  function rebuildRegex() {
    log('Rebuilding task-name regex', { regex: config.regex, flags: config.regexFlags });
    try {
      pattern = config.regex ? new RegExp(config.regex, config.regexFlags) : undefined;
      log('Regex ready', { hasPattern: !!pattern });
    } catch (err) {
      pattern = undefined;
      const msg = (err as Error).message;
      log('Regex build failed', { error: msg });
      vscode.window.showWarningMessage(`buildwatch.taskNameRegex is invalid: ${msg}`);
    }
  }
  rebuildRegex();

  function setState(newState: State, detail?: { name?: string; exitCode?: number }) {
    const from = State[state];
    const to = State[newState];
    state = newState;

    switch (newState) {
      case State.InProgress: {
        item.text = `$(sync~spin) Build…${detail?.name ? ' ' + detail.name : ''}`;
        item.backgroundColor = toThemeColor(config.bg.inProgress);
        item.tooltip = `Build in progress${detail?.name ? `: ${detail.name}` : ''} — click to open logs`;
        break;
      }
      case State.Success: {
        item.text = `$(check) Build OK${detail?.name ? ' ' + detail.name : ''}`;
        item.backgroundColor = toThemeColor(config.bg.success);
        item.tooltip = `Last build succeeded${detail?.name ? `: ${detail.name}` : ''} — click to open logs`;
        break;
      }
      case State.Failed: {
        const code = detail?.exitCode;
        item.text = `$(error) Build FAILED${detail?.name ? ' ' + detail.name : ''}${
          typeof code === 'number' ? ` (exit ${code})` : ''
        }`;
        item.backgroundColor = toThemeColor(config.bg.failed);
        item.tooltip = `Last build failed${detail?.name ? `: ${detail.name}` : ''} — click to open logs`;
        break;
      }
      case State.Idle:
      default: {
        item.text = '$(tools) Build: idle';
        item.backgroundColor = undefined; // theme default
        item.tooltip = 'Waiting for build… — click to open logs';
        break;
      }
    }

    log('State change', { from, to, detail });
  }

  // We only match tasks whose group id equals MONITOR_GROUP_ID and (optionally) match the regex.
  const warnedNoGroup = new Set<string>();
  function matchesMonitoredGroup(task: vscode.Task): boolean {
    const gid = (task.group as vscode.TaskGroup | undefined)?.id;
    const isDesired = gid === MONITOR_GROUP_ID || task.group === vscode.TaskGroup.Build; // strict group check

    if (!isDesired && !gid && !warnedNoGroup.has(task.name)) {
      warnedNoGroup.add(task.name);
      log('Task has no group; ignoring (set "group": "build" in tasks.json)', { task: task.name });
    }
    return isDesired;
  }

  function matches(task: vscode.Task): boolean {
    const inGroup = matchesMonitoredGroup(task);
    const nameOk = pattern ? pattern.test(task.name) : true;
    const res = inGroup && nameOk;
    log('match check', { task: task.name, groupOk: inGroup, nameOk, result: res });
    return res;
  }

  const active = new Set<vscode.TaskExecution>();
  const exitCodes = new Map<vscode.TaskExecution, number | undefined>();

  ctx.subscriptions.push(
    item,

    // Track task starts
    vscode.tasks.onDidStartTask(e => {
      const task = e.execution.task;
      const gid = (task.group as vscode.TaskGroup | undefined)?.id;
      log('onDidStartTask', { task: task.name, groupId: gid });
      if (!matches(task)) return;
      active.add(e.execution);
      log('Added to active set', { size: active.size });
      setState(State.InProgress, { name: task.name });
    }),

    // Preferred: gives us the exit code (0=success, non-zero=failure, undefined=terminated)
    vscode.tasks.onDidEndTaskProcess(e => {
      const task = e.execution.task;
      const gid = (task.group as vscode.TaskGroup | undefined)?.id;
      log('onDidEndTaskProcess', { task: task.name, groupId: gid, exitCode: e.exitCode });
      if (!matches(task)) return;
      exitCodes.set(e.execution, e.exitCode);
      active.delete(e.execution);
      log('Removed from active set', { size: active.size });
      if (active.size === 0) {
        if (e.exitCode === 0) setState(State.Success, { name: task.name, exitCode: 0 });
        else if (typeof e.exitCode === 'number') setState(State.Failed, { name: task.name, exitCode: e.exitCode });
        else setState(State.Failed, { name: task.name }); // terminated/unknown => treat as failure
        exitCodes.clear();
        log('Cleared exitCodes map after last task');
      }
    }),

    // Fallback: triggers even when there is no underlying process (e.g., custom/background tasks)
    vscode.tasks.onDidEndTask(e => {
      const task = e.execution.task;
      const gid = (task.group as vscode.TaskGroup | undefined)?.id;
      log('onDidEndTask', { task: task.name, groupId: gid });
      if (!matches(task)) return;
      active.delete(e.execution);
      log('Removed from active set', { size: active.size });
      if (active.size === 0) {
        const code = exitCodes.get(e.execution);
        if (code === 0) setState(State.Success, { name: task.name, exitCode: 0 });
        else if (typeof code === 'number') setState(State.Failed, { name: task.name, exitCode: code });
        else setState(State.Success, { name: task.name }); // ended without code => assume success
        exitCodes.clear();
        log('Cleared exitCodes map after last task (fallback path)');
      }
    }),

    // React to settings edits instantly
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('buildwatch')) {
        log('Configuration changed');
        config = getConfig();
        rebuildRegex();
        setState(state); // re-apply style mapping
      }
    })
  );

  log('Build Watch activated. Use the status bar or run command: buildwatch.showLogs');
}

export function deactivate() {
  log('Deactivating Build Watch…');
  output.dispose();
}
