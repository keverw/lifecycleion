import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import path from 'node:path';

// Without `keepStuckDependencies`, a start() that hangs past its timeout must not keep the process
// alive through what it depends on: here a database whose interval only its stop() clears.
const moduleDir = path.resolve(import.meta.dirname, '..');

type Mode =
  | 'startup'
  | 'shutdown'
  | 'short-budget'
  | 'rollback-beside'
  | 'requester'
  | 'wait-abandoned'
  | 'warning-timeout'
  | 'forced-stall';

function run(
  mode: Mode,
  isInTerminal = false,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
}> {
  const script = `
    import { Logger } from ${JSON.stringify(path.join(moduleDir, 'logger'))};
    import { BaseComponent, LifecycleManager } from ${JSON.stringify(path.join(moduleDir, 'lifecycle-manager'))};
    const logger = new Logger({ sinks: [], callProcessExit: false });
    class Database extends BaseComponent {
      start() { this.timer = setInterval(() => {}, 1000); }
      stop() { clearInterval(this.timer); }
    }
    class Hung extends BaseComponent {
      start() { return new Promise(() => {}); }
      stop() {}
    }
    const mode = ${JSON.stringify(mode)};
    const manager = new LifecycleManager({ logger, shutdownWarningTimeoutMS: mode === 'warning-timeout' ? 100 : -1, attachSignalsOnStart: true, detachSignalsOnStop: true, ...(mode === 'startup' || mode === 'rollback-beside' ? { startupOptions: { keepStuckDependencies: false } } : { shutdownOptions: { keepStuckDependencies: false } }) });
    const app = new Hung(logger, { name: 'app', dependencies: ['db'], startupTimeoutMS: 100 });
    const failing = new Hung(logger, { name: 'failing' });
    const db = new Database(logger, { name: 'db' });
    // Outlasts the budget below, so the shutdown ends before it stops anything.
    if (mode === 'warning-timeout') db.onShutdownWarning = () => new Promise(() => {});
    await manager.registerComponent(db);
    if (mode === 'rollback-beside') {
      // Fails the startup with the app's own start still within its timeout.
      failing.start = async () => {
        void manager.startComponent('app', { allowDuringBulkStartup: true });
        throw new Error('bad config');
      };
      await manager.registerComponent(failing);
    }
    if (mode === 'requester') {
      app.start = async function () {
        await this.lifecycle.stopAllComponents();
        await new Promise(() => {});
      };
    }
    await manager.registerComponent(app);
    if (mode === 'startup' || mode === 'rollback-beside') {
      console.log((await manager.startAllComponents()).code);
    } else if (mode === 'forced-stall') {
      app.start = () => {};
      app.stop = () => { throw new Error('stop failed'); };
      app.onShutdownForce = app.stop;
      await manager.startAllComponents();
      await manager.stopComponent('app');
      app.start = () => new Promise(() => {});
      await manager.startComponent('app', { forceStalled: true });
      console.log((await manager.stopAllComponents({ keepStuckDependencies: false })).code);
    } else {
      await manager.startComponent('db');
      const starting = manager.startComponent('app');
      if (mode === 'requester') {
        console.log((await starting).code);
      } else {
        if (mode !== 'short-budget') await starting;
        const options = {
          'short-budget': { timeoutMS: 20 },
          'warning-timeout': { timeoutMS: 20 },
          'wait-abandoned': { timeoutMS: 20, waitForAbandonedStarts: true },
        }[mode];
        console.log((await manager.stopAllComponents(options)).code);
      }
    }
    if (${isInTerminal}) console.log('in a terminal: ' + process.stdin.isTTY);
  `;
  if (isInTerminal) {
    return runInTerminal(script);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output: output.trim() });
    });
  });
}

// Attached signals read a terminal's stdin, which keeps a process alive by itself.
async function runInTerminal(
  script: string,
): Promise<Awaited<ReturnType<typeof run>>> {
  let output = '';
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, '-e', script], {
    terminal: {
      data: (_terminal, data) => {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    await child.exited;
    return {
      code: child.exitCode,
      signal: child.signalCode,
      output: output.trim().replaceAll('\r\n', '\n'),
    };
  } finally {
    clearTimeout(timer);
    child.terminal?.close();
  }
}

const cases: [Mode, string, string][] = [
  ['startup', 'a startup fails on it', 'required_component_failed'],
  ['shutdown', 'a shutdown beside it', 'cleanup_incomplete'],
  [
    'short-budget',
    'a shutdown whose budget ran out before its timeout',
    'shutdown_timeout',
  ],
  [
    'rollback-beside',
    'a rollback that ended before its timeout',
    'required_component_failed',
  ],
  ['requester', 'a shutdown it requested itself', 'component_startup_timeout'],
  [
    'wait-abandoned',
    'a shutdown that waited out its budget on it',
    'shutdown_timeout',
  ],
  [
    'warning-timeout',
    'a shutdown that ran out of budget before it stopped anything',
    'shutdown_timeout',
  ],
  [
    'forced-stall',
    'a shutdown beside it as the forced start of a stall',
    'cleanup_incomplete',
  ],
];

for (const [mode, description, output] of cases) {
  test(`a start() that never settles does not keep the process alive without keepStuckDependencies after ${description}`, async () => {
    expect(await run(mode)).toEqual({ code: 0, signal: null, output });
  }, 30_000);
}

for (const [mode, description, output] of cases) {
  // Left stalled, which keeps the signals attached, for Ctrl+C to retry or force it.
  if (mode === 'forced-stall') {
    continue;
  }
  test.skipIf(process.platform === 'win32')(
    `a start() that never settles does not keep the process alive in a terminal without keepStuckDependencies after ${description}`,
    async () => {
      expect(await run(mode, true)).toEqual({
        code: 0,
        signal: null,
        output: `${output}\nin a terminal: true`,
      });
    },
    30_000,
  );
}
