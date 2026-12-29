import { expect, spyOn, test } from 'bun:test';
import {
  ArraySink,
  Logger,
  type LoggerExitRequest,
  type LoggerExitState,
  type LogSink,
} from './index';
import { sleep } from '../sleep';

interface ExitEvent {
  eventType: string;
  code?: number;
  endedProcess?: boolean;
}

// A sink whose close is held open until `release()`, so a test can look inside the
// window between `exit-process` and the end of sink cleanup.
function gatedSink(): { sink: LogSink; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return {
    sink: { write: (): void => {}, close: (): Promise<void> => gate },
    release,
  };
}

// Every exit event, with `isFinishingExit` as each listener saw it.
function recordExitEvents(
  logger: Logger,
): { event: ExitEvent; isFinishingExit: boolean }[] {
  const events: { event: ExitEvent; isFinishingExit: boolean }[] = [];
  logger.on<ExitEvent>('logger', (event) => {
    if (event.eventType.startsWith('exit-')) {
      events.push({ event, isFinishingExit: logger.isFinishingExit });
    }
  });

  return events;
}

function completions(
  events: { event: ExitEvent }[],
): { code?: number; endedProcess?: boolean }[] {
  return events
    .filter(({ event }) => event.eventType === 'exit-completed')
    .map(({ event }) => ({
      code: event.code,
      endedProcess: event.endedProcess,
    }));
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  expect(condition()).toBe(true);
}

test('a simulated exit emits exit-completed once, after its sink cleanup settles, with the settled code', async () => {
  const { sink, release } = gatedSink();
  let releaseBeforeExit!: () => void;
  const beforeExitGate = new Promise<void>((resolve) => {
    releaseBeforeExit = resolve;
  });
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({
    sinks: [new ArraySink(), sink],
    callProcessExit: false,
    beforeExitCallback: async ({ isFirstExit }) => {
      if (!isFirstExit) {
        return { action: 'wait' };
      }
      await beforeExitGate;
      return { action: 'proceed' };
    },
  });
  const events = recordExitEvents(logger);

  try {
    logger.exit(0);
    // Joins the pending exit and replaces its code.
    logger.exit(2);
    releaseBeforeExit();
    await waitFor(() => logger.didExit);

    // `exit-process` has fired; cleanup is still held open.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(completions(events)).toEqual([]);

    release();
    await waitFor(() => completions(events).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(events.map(({ event }) => event.eventType)).toEqual([
      'exit-called',
      'exit-called',
      'exit-process',
      'exit-completed',
    ]);
    expect(completions(events)).toEqual([{ code: 2, endedProcess: false }]);
    expect(logger.exitCode).toBe(2);
  } finally {
    release();
    releaseBeforeExit();
    output.mockRestore();
  }
});

test('isFinishingExit is true exactly from exit-process until exit-completed', async () => {
  const { sink, release } = gatedSink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const events = recordExitEvents(logger);

  try {
    expect(logger.isFinishingExit).toBe(false);
    logger.exit(1);
    expect(logger.isFinishingExit).toBe(true);
    expect(logger.isPendingExit).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(logger.isFinishingExit).toBe(true);

    release();
    await waitFor(() => completions(events).length > 0);

    expect(logger.isFinishingExit).toBe(false);
    expect(
      events.map(({ event, isFinishingExit }) => [
        event.eventType,
        isFinishingExit,
      ]),
    ).toEqual([
      ['exit-called', false],
      ['exit-process', true],
      ['exit-completed', false],
    ]);
  } finally {
    release();
  }
});

test('a real exit emits exit-completed with endedProcess: true right before process.exit()', async () => {
  const order: string[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    order.push(`process.exit(${String(code)})`);
  }) as typeof process.exit);
  const output = spyOn(console, 'error').mockImplementation(() => {});

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    let exitCalled = 0;
    logger.on<ExitEvent>('logger', (event) => {
      if (event.eventType === 'exit-called') {
        exitCalled++;
      }
      if (event.eventType === 'exit-completed') {
        order.push(
          `exit-completed(${String(event.code)}, ${String(event.endedProcess)})`,
        );
        // Ignored: this exit has already scheduled process.exit(). Not reported: the
        // process exits with a failure either way.
        logger.exit(7);
      }
    });

    logger.exit(3);
    await waitFor(() => order.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(order).toEqual(['exit-completed(3, true)', 'process.exit(3)']);
    expect(exitCalled).toBe(1);
    expect(logger.exitCode).toBe(3);
    expect(output).not.toHaveBeenCalled();
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('a real exit that finds process.exit gone emits exit-completed with endedProcess: false', async () => {
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  const calls: number[] = [];
  const output = spyOn(console, 'error').mockImplementation(() => {});
  process.exit = ((code?: number) => {
    calls.push(code ?? 0);
  }) as typeof process.exit;

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-process') {
        (process as { exit?: unknown }).exit = undefined;
      }
    });

    logger.exit(4);
    await waitFor(() => completions(events).length > 0);

    expect(completions(events)).toEqual([{ code: 4, endedProcess: false }]);
    expect(calls).toEqual([]);
    expect(output.mock.calls.flat().join('\n')).toContain(
      'process.exit is no longer callable',
    );
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('an exit-completed listener that removes process.exit stops the call it was told was scheduled', async () => {
  // `endedProcess: true` says a real process.exit() was scheduled when the event fired.
  // The call is re-checked after the listeners, and a skip is reported rather than
  // thrown or passed over in silence.
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  const calls: number[] = [];
  const output = spyOn(console, 'error').mockImplementation(() => {});
  process.exit = ((code?: number) => {
    calls.push(code ?? 0);
  }) as typeof process.exit;

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed') {
        (process as { exit?: unknown }).exit = undefined;
      }
    });

    logger.exit(6);
    await waitFor(() => completions(events).length > 0);
    await Promise.resolve();

    expect(completions(events)).toEqual([{ code: 6, endedProcess: true }]);
    expect(calls).toEqual([]);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger process exit skipped: process.exit is no longer callable',
    ]);
    // Ended as a simulated exit does: the next request starts the next exit.
    expect(logger.isFinishingExit).toBe(false);
    logger.exit(2);
    await waitFor(() => completions(events).length > 1);
    expect(completions(events)).toEqual([
      { code: 6, endedProcess: true },
      { code: 2, endedProcess: false },
    ]);
    expect(logger.exitCode).toBe(2);
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('a failure requested from exit-completed after process.exit was removed is ignored, and the next exit() runs', async () => {
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  const output = spyOn(console, 'error').mockImplementation(() => {});
  process.exit = (() => {}) as typeof process.exit;

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    let isFirstCompletion = true;
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed' && isFirstCompletion) {
        isFirstCompletion = false;
        (process as { exit?: unknown }).exit = undefined;
        logger.exit(1);
      }
    });

    logger.exit(0);
    await waitFor(() => completions(events).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Ignored when made - the exit had committed - and not run again afterwards.
    expect(completions(events)).toEqual([{ code: 0, endedProcess: true }]);
    expect(logger.exitCode).toBe(0);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger exit(1) ignored: the logger is already exiting with code 0',
      'Logger process exit skipped: process.exit is no longer callable',
    ]);

    // The latch was released, so a later request is the next exit.
    logger.exit(1);
    await waitFor(() => completions(events).length > 1);
    expect(completions(events)[1]).toEqual({ code: 1, endedProcess: false });
    expect(logger.exitCode).toBe(1);
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('a listener that always exits behind a removed process.exit does not loop', async () => {
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  const output = spyOn(console, 'error').mockImplementation(() => {});
  process.exit = (() => {}) as typeof process.exit;

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    let listenerCalls = 0;
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed' && ++listenerCalls < 50) {
        (process as { exit?: unknown }).exit = undefined;
        logger.exit(1);
      }
    });

    logger.exit(0);
    await waitFor(() => completions(events).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(listenerCalls).toBe(1);
    expect(completions(events)).toEqual([{ code: 0, endedProcess: true }]);
    expect(output).toHaveBeenCalledTimes(2);
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('a failure requested from exit-completed before process.exit runs is reported as ignored', async () => {
  const calls: number[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    calls.push(code ?? 0);
  }) as typeof process.exit);
  const output = spyOn(console, 'error').mockImplementation(() => {});

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed') {
        logger.exit(1);
      }
    });

    logger.exit(0);
    await waitFor(() => calls.length > 0);

    expect(calls).toEqual([0]);
    expect(completions(events)).toEqual([{ code: 0, endedProcess: true }]);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger exit(1) ignored: the logger is already exiting with code 0',
    ]);
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('a real exit whose process.exit and fallback both throw releases the latch', async () => {
  const calls: number[] = [];
  const exit = spyOn(process, 'exit').mockImplementation((code?: number) => {
    calls.push(code ?? 0);
    throw new Error(`exit ${String(code)} refused`);
  });
  const output = spyOn(console, 'error').mockImplementation(() => {});

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);

    logger.exit(0);
    await waitFor(() => calls.length >= 2);
    await Promise.resolve();
    expect(calls).toEqual([0, 1]);

    // The process is still running: the next request is the next exit, not ignored
    // behind one that never happened.
    logger.exit(1);
    await waitFor(() => calls.length >= 4);

    expect(
      events
        .filter(({ event }) => event.eventType === 'exit-called')
        .map(({ event }) => event.code),
    ).toEqual([0, 1]);
    expect(logger.exitCode).toBe(1);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger process exit failed: exit 0 refused',
      'Logger fallback process exit failed: exit 1 refused',
      'Logger process exit failed: exit 1 refused',
      'Logger fallback process exit failed: exit 1 refused',
    ]);
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('a listener that always exits behind a process.exit that throws is ignored and does not loop', async () => {
  // Bounded too: a listener that requests another exit every time, behind a process.exit
  // that always throws, does not start one exit after another.
  const calls: number[] = [];
  const exit = spyOn(process, 'exit').mockImplementation((code?: number) => {
    calls.push(code ?? 0);
    throw new Error(`exit ${String(code)} refused`);
  });
  const output = spyOn(console, 'error').mockImplementation(() => {});

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed') {
        logger.exit(1);
      }
    });

    logger.exit(0);
    await waitFor(() => calls.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls).toEqual([0, 1]);
    expect(
      events
        .filter(({ event }) => event.eventType === 'exit-called')
        .map(({ event }) => event.code),
    ).toEqual([0]);
    expect(completions(events)).toEqual([{ code: 0, endedProcess: true }]);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger exit(1) ignored: the logger is already exiting with code 0',
      'Logger process exit failed: exit 0 refused',
      'Logger fallback process exit failed: exit 1 refused',
    ]);
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('exit-completed fires when sink cleanup fails', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const events = recordExitEvents(logger);
  const close = spyOn(logger, 'close').mockImplementation(() =>
    Promise.reject(new Error('cleanup broke')),
  );

  try {
    logger.exit(5);
    await waitFor(() => completions(events).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(completions(events)).toEqual([{ code: 5, endedProcess: false }]);
    expect(logger.isFinishingExit).toBe(false);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger cleanup failed before exit: cleanup broke',
    ]);
  } finally {
    close.mockRestore();
    output.mockRestore();
  }
});

test('an exit() from an exit-completed listener starts the next simulated exit', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const events = recordExitEvents(logger);
  logger.on<ExitEvent>('logger', ({ eventType }) => {
    if (eventType === 'exit-completed' && completions(events).length === 1) {
      logger.exit(6);
    }
  });

  logger.exit(0);
  await waitFor(() => completions(events).length === 2);
  await new Promise((resolve) => setTimeout(resolve, 10));

  expect(events.map(({ event }) => [event.eventType, event.code])).toEqual([
    ['exit-called', 0],
    ['exit-process', 0],
    ['exit-completed', 0],
    ['exit-called', 6],
    ['exit-process', 6],
    ['exit-completed', 6],
  ]);
  expect(logger.exitCode).toBe(6);
  expect(logger.isFinishingExit).toBe(false);
});

test('an emit override that throws on exit-completed still lets a real exit call process.exit()', async () => {
  const calls: unknown[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    calls.push(code);
  }) as typeof process.exit);
  const output = spyOn(console, 'error').mockImplementation(() => {});

  try {
    const logger = new Logger({ sinks: [], callProcessExit: true });
    const originalEmit = logger.emit.bind(logger);
    spyOn(logger, 'emit').mockImplementation((event, data) => {
      if ((data as ExitEvent | undefined)?.eventType === 'exit-completed') {
        throw new Error('completion event unavailable');
      }
      originalEmit(event, data);
    });

    logger.exit(2);
    await waitFor(() => calls.length > 0);

    expect(calls).toEqual([2]);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger exit-completed event failed: completion event unavailable',
    ]);
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('an emit override that throws on exit-process still completes the exit', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const events = recordExitEvents(logger);
  const originalEmit = logger.emit.bind(logger);
  const emit = spyOn(logger, 'emit').mockImplementation((event, data) => {
    if ((data as ExitEvent | undefined)?.eventType === 'exit-process') {
      throw new Error('process event unavailable');
    }
    originalEmit(event, data);
  });

  try {
    expect(() => logger.exit(3)).not.toThrow();
    await waitFor(() => completions(events).length > 0);

    expect(completions(events)).toEqual([{ code: 3, endedProcess: false }]);
    expect(logger.isFinishingExit).toBe(false);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger exit-process event failed: process event unavailable',
    ]);

    // The exit is over, so the next one is processed rather than ignored.
    logger.exit(4);
    await waitFor(() => completions(events).length > 1);
    expect(logger.exitCode).toBe(4);
  } finally {
    emit.mockRestore();
    output.mockRestore();
  }
});

test('a close override that throws synchronously still completes the exit', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const events = recordExitEvents(logger);
  const close = spyOn(logger, 'close').mockImplementation(() => {
    throw new Error('cleanup refused');
  });

  try {
    expect(() => logger.exit(5)).not.toThrow();
    await waitFor(() => completions(events).length > 0);

    expect(completions(events)).toEqual([{ code: 5, endedProcess: false }]);
    expect(logger.isFinishingExit).toBe(false);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      'Logger cleanup failed before exit: cleanup refused',
    ]);
  } finally {
    close.mockRestore();
    output.mockRestore();
  }
});

test('a close override that returns a non-promise is treated as already closed', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  class SyncCloseLogger extends Logger {
    public override close(): any {
      void super.close();
    }
  }
  const logger = new SyncCloseLogger({ sinks: [], callProcessExit: false });
  const events = recordExitEvents(logger);

  try {
    expect(() => logger.exit(1)).not.toThrow();
    await waitFor(() => completions(events).length > 0);

    expect(completions(events)).toEqual([{ code: 1, endedProcess: false }]);
    expect(logger.isFinishingExit).toBe(false);
    expect(output).not.toHaveBeenCalled();
  } finally {
    output.mockRestore();
  }
});

test('a close override returning a thenable whose then throws on read still completes the exit', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({ sinks: [], callProcessExit: false });
  const events = recordExitEvents(logger);
  const close = spyOn(logger, 'close').mockImplementation(
    () =>
      ({
        get then(): never {
          throw new Error('then unreadable');
        },
      }) as unknown as Promise<void>,
  );

  try {
    expect(() => logger.exit(3)).not.toThrow();
    await waitFor(() => completions(events).length > 0);

    expect(completions(events)).toEqual([{ code: 3, endedProcess: false }]);
    expect(logger.isFinishingExit).toBe(false);
    expect(output.mock.calls.map((call) => String(call[0]))).toEqual([
      "Logger cleanup failed before exit: Returned value's then could not be read: then unreadable",
    ]);
  } finally {
    close.mockRestore();
    output.mockRestore();
  }
});

// A console shim that calls `exit(code)` once, on the first report containing `trigger`.
function exitingShim(
  getLogger: () => Logger,
  trigger: string,
  code: number,
): ReturnType<typeof spyOn> {
  let hasExited = false;
  return spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    if (!hasExited && String(args[0]).includes(trigger)) {
      hasExited = true;
      getLogger().exit(code);
    }
  });
}

function eventLog(events: { event: ExitEvent }[]): string[] {
  return events.map(({ event }) =>
    event.eventType === 'exit-completed'
      ? `${event.eventType} ${String(event.code)} ${String(event.endedProcess)}`
      : `${event.eventType} ${String(event.code)}`,
  );
}

test('an exit a console shim makes from the skip report is the next exit, after this one completes', async () => {
  // The skip is reported once the exit has settled - latch released, `exit-completed`
  // fired - so a shim that exits from it starts the next exit, neither dropped behind an
  // exit that never happened nor run inside it.
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  let logger!: Logger;
  const output = exitingShim(() => logger, 'process exit skipped', 1);
  process.exit = (() => {}) as typeof process.exit;

  try {
    logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-process') {
        (process as { exit?: unknown }).exit = undefined;
      }
    });

    logger.exit(0);
    await waitFor(() => completions(events).length > 1);

    expect(eventLog(events)).toEqual([
      'exit-called 0',
      'exit-process 0',
      'exit-completed 0 false',
      'exit-called 1',
      'exit-process 1',
      'exit-completed 1 false',
    ]);
    expect(logger.exitCode).toBe(1);
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('an exit a console shim makes from the skip report after exit-completed is the next exit', async () => {
  const actualExit = Object.getOwnPropertyDescriptor(process, 'exit');
  let logger!: Logger;
  const output = exitingShim(() => logger, 'process exit skipped', 1);
  process.exit = (() => {}) as typeof process.exit;

  try {
    logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);
    logger.on<ExitEvent>('logger', ({ eventType }) => {
      if (eventType === 'exit-completed') {
        (process as { exit?: unknown }).exit = undefined;
      }
    });

    logger.exit(0);
    await waitFor(() => completions(events).length > 1);

    expect(eventLog(events)).toEqual([
      'exit-called 0',
      'exit-process 0',
      'exit-completed 0 true',
      'exit-called 1',
      'exit-process 1',
      'exit-completed 1 false',
    ]);
  } finally {
    if (actualExit) {
      Object.defineProperty(process, 'exit', actualExit);
    }
    output.mockRestore();
  }
});

test('a console shim that exits on every failed process.exit report does not loop', async () => {
  // Both failures are reported while the exit is still committed, so the shim's requests
  // are ignored, as an `exit-completed` listener's are; the next exit is the caller's.
  const calls: number[] = [];
  const exit = spyOn(process, 'exit').mockImplementation((code?: number) => {
    calls.push(code ?? 0);
    throw new Error(`exit ${String(code)} refused`);
  });
  let logger!: Logger;
  const output = spyOn(console, 'error').mockImplementation(
    (...args: unknown[]) => {
      if (String(args[0]).includes('process exit failed')) {
        logger.exit(1);
      }
    },
  );

  try {
    logger = new Logger({ sinks: [], callProcessExit: true });
    const events = recordExitEvents(logger);

    logger.exit(1);
    await waitFor(() => calls.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(calls).toEqual([1, 1]);
    expect(
      events
        .filter(({ event }) => event.eventType === 'exit-called')
        .map(({ event }) => event.code),
    ).toEqual([1]);

    // The latch was released, so the caller's next request is the next exit.
    logger.exit(2);
    await waitFor(() => calls.length >= 4);
    expect(calls).toEqual([1, 1, 2, 1]);
  } finally {
    exit.mockRestore();
    output.mockRestore();
  }
});

test('beforeExitCallback is passed one LoggerExitState per exit, following its phase and code', async () => {
  const { sink, release } = gatedSink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const states: LoggerExitState[] = [];
  let phaseAtCompleted: string | undefined;
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-completed') {
      phaseAtCompleted = states[0]?.phase;
    }
  });
  const requests: LoggerExitRequest[] = [];
  logger.setBeforeExitCallback((request) => {
    requests.push(request);
    states.push(request.exitState);
    return states.length === 1 ? { action: 'wait' } : { action: 'proceed' };
  });

  logger.exit(0);
  expect(states[0]?.code).toBe(0);
  logger.exit(1);
  logger.exit(0);
  expect(states).toHaveLength(3);
  // One request object per call, frozen, each with its own code and isFirstExit.
  expect(requests[0]).not.toBe(requests[1]);
  expect(Object.isFrozen(requests[0])).toBe(true);
  expect(requests.map((r) => [r.requestedCode, r.isFirstExit])).toEqual([
    [0, true],
    [1, false],
    [0, false],
  ]);
  // The exit settled on the last failure, whatever the last request asked for.
  expect(states[2]).toBe(states[0]);
  expect(states[2]?.code).toBe(1);
  states.splice(2);
  expect(states[0]).toBe(states[1]);
  expect(states[0]?.phase).toBe('pending');
  expect(states[0]?.code).toBe(1);
  await waitFor(() => logger.isFinishingExit);
  expect(states[0]?.phase).toBe('finishing');
  expect(states[0]?.code).toBe(1);
  release();
  await waitFor(() => !logger.isFinishingExit);
  expect(phaseAtCompleted).toBe('completed');
  expect(Object.isFrozen(states[0])).toBe(true);

  logger.exit(0);
  expect(states).toHaveLength(3);
  expect(states[2]).not.toBe(states[0]);
  expect(states[2]?.phase).toBe('pending');
  expect(states[2]?.code).toBe(0);
  expect(states[0]?.code).toBe(1);
  logger.exit(0);
  await waitFor(() => !logger.isPendingExit && !logger.isFinishingExit);
});

test('a LoggerExitState turns finishing only once its committed code is published', async () => {
  const seen: Array<{ phase: string | undefined; exitCode: number }> = [];
  let state: LoggerExitState | undefined;

  class ObservedLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      seen.push({ phase: state?.phase, exitCode: this.exitCode });
      return false;
    }
  }

  const logger = new ObservedLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-process') {
      seen.push({ phase: state?.phase, exitCode: logger.exitCode });
    }
  });
  logger.setBeforeExitCallback(({ exitState }) => {
    state = exitState;
    return { action: 'proceed' };
  });

  logger.exit(17);
  await waitFor(() => !logger.isPendingExit && !logger.isFinishingExit);

  // Every 'finishing' read sees the committed code.
  for (const entry of seen) {
    if (entry.phase === 'finishing') {
      expect(entry.exitCode).toBe(17);
    }
  }
  expect(seen.at(-1)).toEqual({ phase: 'finishing', exitCode: 17 });
  expect(state?.code).toBe(17);
});

test('a request an endsProcessOnExit getter makes while the exit commits counts toward it', async () => {
  let state: LoggerExitState | undefined;
  const seenPhases: Array<string | undefined> = [];

  // Asks for a failure whenever it is read while a successful exit is pending.
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (state !== undefined) {
        seenPhases.push(state.phase);
      }
      if (this.isPendingExit && this.pendingExitCode === 0) {
        this.exit(19);
      }
      return false;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  let callbacks = 0;
  logger.setBeforeExitCallback(({ exitState }) => {
    callbacks++;
    state = exitState;
    return { action: 'proceed' };
  });

  logger.exit(0);
  await waitFor(() => !logger.isPendingExit && !logger.isFinishingExit);

  expect(seenPhases[0]).toBe('pending');
  expect(logger.exitCode).toBe(19);
  expect(state?.code).toBe(19);
  // Folded into the exit, with no callback of its own.
  expect(callbacks).toBe(1);
});

test('an endsProcessOnExit getter that requests an exit on every read neither recurses nor loses its code', async () => {
  let reads = 0;
  const called: Array<number | undefined> = [];

  class AlwaysRequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      reads++;
      this.exit(1);
      return false;
    }
  }

  const logger = new AlwaysRequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-called') {
      called.push(event.code);
    }
  });

  logger.exit(0);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);

  expect(called).toEqual([0]);
  expect(logger.exitCode).toBe(1);
  expect(reads).toBeLessThan(10);
});

test('a real exit commits a failure its endsProcessOnExit getter requests while it commits', async () => {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);

  try {
    let readsAfterPending = 0;

    class RequestingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        if (this.isPendingExit && this.pendingExitCode === 0) {
          this.exit(19);
        }
        // A read once the exit stopped taking requests would leave a request made from it
        // ignored. The commit reads the mode once, while the exit is still pending.
        if (this.isFinishingExit && !this.didExit) {
          readsAfterPending++;
        }
        return true;
      }
    }

    const logger = new RequestingLogger({
      sinks: [new ArraySink()],
      callProcessExit: true,
    });
    logger.exit(0);
    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([19]);
    expect(readsAfterPending).toBe(0);
  } finally {
    exitSpy.mockRestore();
  }
});

test('a failure an endsProcessOnExit getter requests counts after the request whose read made it', async () => {
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (this.pendingExitCode === 0) {
        this.exit(19);
      }
      return false;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  let calls = 0;
  const pendingCodes: Array<number | undefined> = [];
  logger.setBeforeExitCallback(() => {
    calls++;
    pendingCodes.push(logger.pendingExitCode);
    return calls === 1 ? { action: 'wait' } : { action: 'proceed' };
  });

  logger.exit(0);
  logger.exit(2);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);

  expect(pendingCodes).toEqual([0, 19]);
  expect(logger.exitCode).toBe(19);
});

test('an endsProcessOnExit getter that logs an exit code does not recurse', async () => {
  const sink = new ArraySink();

  class LoggingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (this.pendingExitCode === 0) {
        this.error('failed', { exitCode: 19 });
      }
      return false;
    }
  }

  const logger = new LoggingLogger({ sinks: [sink], callProcessExit: false });
  logger.exit(0);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);

  expect(logger.exitCode).toBe(19);
  expect(
    sink.logs.filter((entry) => entry.message === 'failed').length,
  ).toBeLessThan(5);
});

test('an invalid code an endsProcessOnExit getter requests for a real exit reads normalized', async () => {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);

  try {
    class RequestingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        if (!this.isPendingExit && !this.didExit) {
          this.exit(300);
        }
        return true;
      }
    }

    const logger = new RequestingLogger({
      sinks: [new ArraySink()],
      callProcessExit: true,
    });
    const seen: Array<number | undefined> = [];
    logger.setBeforeExitCallback(({ exitState }) => {
      seen.push(logger.pendingExitCode, exitState.code);
      return { action: 'proceed' };
    });

    logger.exit(0);
    await waitFor(() => exits.length > 0);
    expect(seen).toEqual([1, 1]);
    expect(exits).toEqual([1]);
  } finally {
    exitSpy.mockRestore();
  }
});

test('an exit() with no argument from an endsProcessOnExit getter does not strand the requests after it', async () => {
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (this.pendingExitCode === 0) {
        this.exit();
        this.exit(19);
      }
      return false;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  logger.exit(0);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(19);
});

test('a then accessor on an endsProcessOnExit answer that exits commits the exit once', async () => {
  let thenReads = 0;
  const answer = {
    get then(): undefined {
      // Capped, so a regression stays finite.
      if (thenReads++ < 20) {
        logger.exit(1);
      }
      return undefined;
    },
  };

  class AnsweringLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      return answer as unknown as boolean;
    }
  }

  const logger = new AnsweringLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  const processed: Array<number | undefined> = [];
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-process') {
      processed.push(event.code);
    }
  });

  logger.exit(0);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  await sleep(20);
  expect(processed).toEqual([1]);
});

test('a request a sink makes after an endsProcessOnExit getter requested one counts later', async () => {
  let hasRequested = false;
  const logger = new (class extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (!hasRequested) {
        hasRequested = true;
        this.exit(19);
      }
      return false;
    }
  })({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'stopping') {
            logger.exit(2);
          }
        },
      },
    ],
    callProcessExit: false,
  });

  // The entry's mode read makes the getter request 19, then a sink requests 2 while
  // the entry is written, then the entry's own request of 0 never downgrades.
  logger.info('stopping', { exitCode: 0 });
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(2);
});

test('an exit code an endsProcessOnExit getter logs during an exit() read leaves the getter request for that read to fold', async () => {
  let hasRequested = false;
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (!hasRequested) {
        hasRequested = true;
        this.exit(5);
        this.info('shutting down', { exitCode: 0 });
      }
      return false;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  // The getter's 5 folds after 7, the request whose read made it, and wins as the later
  // failure; the logged 0 never downgrades it.
  logger.exit(7);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(5);
});

test('an invalid code an endsProcessOnExit getter requests before logging an exit code reads normalized for a real exit', async () => {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);

  try {
    let hasRequested = false;
    class RequestingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        if (!hasRequested) {
          hasRequested = true;
          this.exit(300);
          this.info('shutting down', { exitCode: 0 });
        }
        return true;
      }
    }

    const logger = new RequestingLogger({
      sinks: [new ArraySink()],
      callProcessExit: true,
    });
    const seen: Array<number | undefined> = [];
    logger.setBeforeExitCallback(({ exitState }) => {
      seen.push(logger.pendingExitCode, exitState.code);
      return { action: 'proceed' };
    });

    logger.exit(0);
    await waitFor(() => exits.length > 0);
    expect(seen.slice(0, 2)).toEqual([1, 1]);
    expect(exits).toEqual([1]);
  } finally {
    exitSpy.mockRestore();
  }
});

test('a request an endsProcessOnExit getter makes that is not a number does not strand the exit', async () => {
  const exits: unknown[] = [];
  const exitSpy = spyOn(process, 'exit').mockImplementation(((
    code?: number,
  ) => {
    exits.push(code);
  }) as typeof process.exit);
  const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});

  try {
    class RequestingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        if (this.pendingExitCode === 0) {
          (this.exit as (code: unknown) => void)(Object.create(null));
          this.exit(19);
        }
        return true;
      }
    }

    const logger = new RequestingLogger({
      sinks: [new ArraySink()],
      callProcessExit: true,
    });
    logger.exit(0);
    await waitFor(() => exits.length > 0);
    expect(exits).toEqual([19]);
    expect(
      consoleSpy.mock.calls.some((call) =>
        String(call[0]).includes('Logger exit code object is invalid'),
      ),
    ).toBe(true);
  } finally {
    consoleSpy.mockRestore();
    exitSpy.mockRestore();
  }
});

test('an exit() a console shim makes from a report of a getter request a log entry folds joins that entry exit', () => {
  let hasRequested = false;
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (!hasRequested) {
        hasRequested = true;
        this.exit(-1);
      }
      return true;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: true,
  });
  let hasShimExited = false;
  const consoleSpy = spyOn(console, 'error').mockImplementation(
    (message: unknown) => {
      if (!hasShimExited && String(message).includes('is invalid')) {
        hasShimExited = true;
        logger.exit(5);
      }
    },
  );
  const called: number[] = [];
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-called') {
      called.push(event.code as number);
    }
  });
  const requests: LoggerExitRequest[] = [];
  logger.setBeforeExitCallback((request) => {
    requests.push(request);
    return { action: 'wait' };
  });

  try {
    logger.info('stopping', { exitCode: 0 });
    expect(hasShimExited).toBe(true);
    expect(called).toEqual([0]);
    expect(requests.map(({ exitState }) => exitState.code)).toEqual([5]);
  } finally {
    consoleSpy.mockRestore();
  }
});

test('an exit() with no code requests 0, so it keeps a pending failure', async () => {
  class RequestingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (this.pendingExitCode === 7) {
        this.exit();
      }
      return false;
    }
  }

  const logger = new RequestingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  logger.exit(7);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(7);

  const direct = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  direct.exit();
  await waitFor(() => direct.didExit && !direct.isFinishingExit);
  expect(direct.exitCode).toBe(0);
});

// A `beforeExitCallback` that proceeds a tick after the first request and has repeats wait,
// so requests made while that first one is handled join it rather than commit at once.
function proceedOnNextTick(logger: Logger): void {
  logger.setBeforeExitCallback(({ isFirstExit }) =>
    isFirstExit
      ? sleep(0).then(() => ({ action: 'proceed' as const }))
      : { action: 'wait' },
  );
}

test('a failure a sink requests while a log entry with a failing exit code is written counts after that entry', async () => {
  let hasRequested = false;
  const logger = new (class extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (!hasRequested) {
        hasRequested = true;
        this.exit(19);
      }
      return false;
    }
  })({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'failed') {
            logger.exit(5);
          }
        },
      },
    ],
    callProcessExit: false,
  });

  proceedOnNextTick(logger);
  // The entry's 3 is requested with the log call, then the getter's 19 while its code is
  // read, then the sink's 5 while it is written: 5 is the last failure.
  logger.error('failed', { exitCode: 3 });
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(5);
});

test('a log entry with a failing exit code keeps its code over a success a sink requests while it is written', async () => {
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'failed') {
            logger.exit(0);
          }
        },
      },
    ],
    callProcessExit: false,
  });

  proceedOnNextTick(logger);
  logger.error('failed', { exitCode: 3 });
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(3);
});

test("a sink's exit(0) that commits at once while a failing log entry is written exits with the entry's failure", async () => {
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'fatal') {
            logger.exit(0);
          }
        },
      },
    ],
    callProcessExit: false,
  });

  logger.error('fatal', { exitCode: 3 });
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(3);
});

test('a failure a template value getter requests while a failing log entry is rendered counts after that entry', async () => {
  const logger = new Logger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  proceedOnNextTick(logger);
  let hasRequested = false;
  logger.error('failed {{detail}}', {
    exitCode: 3,
    params: {
      get detail(): string {
        if (!hasRequested) {
          hasRequested = true;
          logger.exit(5);
        }
        return 'x';
      },
    },
  });
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(5);
});

test('a failure a sink requests while an entry the endsProcessOnExit getter logs is written counts after that entry', async () => {
  let hasLogged = false;
  class LoggingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      if (!hasLogged) {
        hasLogged = true;
        this.error('nested', { exitCode: 3 });
      }
      return false;
    }
  }

  const logger = new LoggingLogger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'nested') {
            logger.exit(5);
          }
        },
      },
    ],
    callProcessExit: false,
  });
  logger.exit(7);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(5);
});

test('a failure a sink requests while a failing log entry is written reports replacing that entry code', async () => {
  const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const logger = new Logger({
      sinks: [
        {
          write: (entry): void => {
            if (entry.message === 'failed') {
              logger.exit(5);
            }
          },
        },
      ],
      callProcessExit: false,
    });
    proceedOnNextTick(logger);
    logger.error('failed', { exitCode: 3 });
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.exitCode).toBe(5);
    expect(
      consoleSpy.mock.calls.some((call) =>
        String(call[0]).includes(
          'Logger exit(5) replaces the pending exit code 3',
        ),
      ),
    ).toBe(true);
  } finally {
    consoleSpy.mockRestore();
  }
});

test("a replaced exit() decides a log entry's exit request", async () => {
  class RecordingLogger extends Logger {
    public readonly requested: number[] = [];
    public override exit(code: number = 0): void {
      this.requested.push(code);
    }
  }

  const recording = new RecordingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  recording.error('fatal', { exitCode: 3 });
  expect(recording.requested).toEqual([3]);
  expect(recording.isPendingExit).toBe(false);

  class MappingLogger extends Logger {
    public override exit(code: number = 0): void {
      super.exit(code === 0 ? 0 : 1);
    }
  }

  const mapping = new MappingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  mapping.error('fatal', { exitCode: 7 });
  await waitFor(() => mapping.didExit && !mapping.isFinishingExit);
  expect(mapping.exitCode).toBe(1);
});

test("a failure a sink requests while an exit-called listener's failing entry is written is the requestedCode beforeExit sees", async () => {
  const logger = new Logger({
    sinks: [
      {
        write: (entry): void => {
          if (entry.message === 'stopping') {
            logger.exit(5);
          }
        },
      },
    ],
    callProcessExit: false,
  });
  let hasLogged = false;
  logger.on('logger', (event: ExitEvent) => {
    if (event.eventType === 'exit-called' && !hasLogged) {
      hasLogged = true;
      logger.error('stopping', { exitCode: 3 });
    }
  });
  const seen: Array<{ requestedCode: number; code: number }> = [];
  logger.setBeforeExitCallback(({ requestedCode, exitState }) => {
    seen.push({ requestedCode, code: exitState.code });
    return { action: 'proceed' };
  });

  logger.exit(0);
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(seen[0]).toEqual({ requestedCode: 5, code: 5 });
  expect(logger.exitCode).toBe(5);
});

test('an entry the endsProcessOnExit getter logs once an exit has committed does not carry into the next exit', async () => {
  const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    let hasLogged = false;
    class LoggingLogger extends Logger {
      public override get endsProcessOnExit(): boolean {
        if (this.isFinishingExit && !hasLogged) {
          hasLogged = true;
          this.error('late', { exitCode: 19 });
        }
        return false;
      }
    }

    const logger = new LoggingLogger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    logger.on('logger', (event: ExitEvent) => {
      if (event.eventType === 'exit-process') {
        logger.info('closing', { exitCode: 0 });
      }
    });

    logger.exit(0);
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(hasLogged).toBe(true);
    expect(logger.isPendingExit).toBe(false);

    logger.exit(0);
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.exitCode).toBe(0);
  } finally {
    consoleSpy.mockRestore();
  }
});

test("a log entry's exit runs when an overridden emit throws for its log event", async () => {
  class ThrowingLogger extends Logger {
    public override emit(event: string, data?: unknown): void {
      if ((data as { eventType?: string } | undefined)?.eventType === 'log') {
        throw new Error('emit failed');
      }
      super.emit(event, data);
    }
  }

  const logger = new ThrowingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  expect(() => logger.error('fatal', { exitCode: 3 })).toThrow('emit failed');
  await waitFor(() => logger.didExit && !logger.isFinishingExit);
  expect(logger.exitCode).toBe(3);
});

for (const isPending of [false, true]) {
  test(`a log entry whose message is not a string is written as text and its exit runs${isPending ? ', with an exit already pending' : ''}`, async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    if (isPending) {
      logger.setBeforeExitCallback(async ({ isFirstExit }) => {
        if (!isFirstExit) {
          return { action: 'wait' };
        }
        await sleep(10);
        return { action: 'proceed' };
      });
      logger.exit(0);
      expect(logger.isPendingExit).toBe(true);
    }
    // Not a string, as from a JavaScript caller or a caught `any`.
    const message = new Error('boom {{id}}') as unknown as string;
    logger.error(message, { params: { id: 1 }, exitCode: 3 });
    expect(sink.logs.map((entry) => entry.message)).toEqual([
      'Error: boom {{id}}',
    ]);
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.isPendingExit).toBe(false);
    expect(logger.exitCode).toBe(3);
  });
}

test('a message whose text cannot be read does not throw out of the log call', async () => {
  const sink = new ArraySink();
  const logger = new Logger({
    sinks: [sink],
    diagnosticSinks: [new ArraySink()],
    callProcessExit: false,
  });
  const hostile = new Proxy(
    {},
    {
      get: () => {
        throw new Error('cannot read');
      },
      ownKeys: () => {
        throw new Error('cannot list');
      },
    },
  );
  for (const message of [hostile, Symbol('s'), null, undefined, 5]) {
    logger.error(message as string, { params: { id: 1 } });
    logger.error(message as string);
  }
  expect(sink.logs).toHaveLength(10);
  expect(sink.logs.every((entry) => typeof entry.message === 'string')).toBe(
    true,
  );
  await logger.close();
});

test("the endsProcessOnExit getter sees a log entry's valid exit code pending on its first read", () => {
  const reads: Array<number | undefined> = [];
  class ReadingLogger extends Logger {
    public override get endsProcessOnExit(): boolean {
      reads.push(this.pendingExitCode);
      return false;
    }
  }

  const logger = new ReadingLogger({
    sinks: [new ArraySink()],
    callProcessExit: false,
  });
  logger.setBeforeExitCallback(() => ({ action: 'wait' }));
  logger.error('fatal', { exitCode: 3 });
  expect(reads[0]).toBe(3);
});

test("a mock of exit() on Logger.prototype decides a log entry's exit request", () => {
  const exitSpy = spyOn(Logger.prototype, 'exit').mockImplementation(() => {});
  try {
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
    });
    logger.error('fatal', { exitCode: 3 });
    expect(exitSpy).toHaveBeenCalledWith(3);
    expect(logger.isPendingExit).toBe(false);
  } finally {
    exitSpy.mockRestore();
  }
});

for (const isWithParams of [false, true]) {
  test(`an object passed as the message is logged without its fields${isWithParams ? ', with params' : ''}`, async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      class AsyncText {
        public password = 'hunter2';

        public toString(): string {
          return Promise.reject(new Error('hunter2')) as unknown as string;
        }
      }
      class AsyncTextError extends Error {
        public password = 'hunter2';

        public override toString(): string {
          return Promise.reject(new Error('hunter2')) as unknown as string;
        }
      }
      class AsyncMessageError extends Error {
        public override get message(): string {
          return Promise.reject(new Error('hunter2')) as unknown as string;
        }
      }
      for (const message of [
        { password: 'hunter2' },
        ['hunter2'],
        new AsyncText(),
        () => 'hunter2',
        new AsyncTextError('boom'),
        new AsyncMessageError(),
      ]) {
        logger.error(message as unknown as string, {
          redactedKeys: ['password'],
          params: isWithParams ? { id: 1 } : undefined,
        });
      }
      await sleep(10);
      expect(sink.logs.map((entry) => entry.message)).toEqual([
        '[message is an object, not a string]',
        '[message is an object, not a string]',
        '[message is an object, not a string]',
        '[message is a function, not a string]',
        'Error: boom',
        'Error',
      ]);
      expect(JSON.stringify(sink.logs)).not.toContain('hunter2');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await logger.close();
    }
  });
}

for (const isWithParams of [false, true]) {
  test(`errorObject() logs the error's own text as it is${isWithParams ? ', filling params into the prefix alone' : ''}`, async () => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    const text = String.raw`bad {{id}} \{{id}} {{id\}} {"a":{"b":{}}}`;
    const error = new Error(text);
    error.stack = undefined;
    for (const target of [
      logger,
      logger.service('billing'),
      logger.service('billing').entity('job'),
    ]) {
      target.errorObject('job {{id}}', error, {
        params: isWithParams ? { id: 7 } : undefined,
      });
      const message = sink.logs.at(-1)?.message ?? '';
      expect(message).toStartWith(isWithParams ? 'job 7: ' : 'job {{id}}: ');
      expect(message).toContain(text);
      // Nothing is escaped for the render, so the template holds the same text.
      expect(sink.logs.at(-1)?.template).toContain(text);
    }
    await logger.close();
  });
}

test.each([undefined, null])(
  'errorObject() with the prefix %s logs the error and runs its exit',
  async (prefix) => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    logger.errorObject(prefix as unknown as string, new Error('boom'), {
      exitCode: 3,
    });
    expect(sink.logs[0].message).toContain('boom');
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.exitCode).toBe(3);
  },
);

for (const scope of ['root', 'service', 'entity']) {
  const targetOf = (logger: Logger) => {
    if (scope === 'root') {
      return logger;
    }
    const service = logger.service('jobs');
    return scope === 'service' ? service : service.entity('worker');
  };

  test(`errorObject() on ${scope} loggers records its exit before the error is rendered`, async () => {
    const pending: Array<number | undefined> = [];
    const logger = new Logger({
      sinks: [new ArraySink()],
      callProcessExit: false,
      redactFunction: () => {
        pending.push(logger.pendingExitCode);
        logger.exit(0);
        return '[hidden]';
      },
    });
    const error = Object.assign(new Error('fatal'), {
      additionalInfo: { token: 'x' },
      sensitiveFieldNames: ['token'],
    });
    targetOf(logger).errorObject('failed', error, { exitCode: 3 });
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(pending).toEqual([3]);
    expect(logger.exitCode).toBe(3);
  });

  test(`errorObject() on ${scope} loggers keeps the error's text when redaction replaces null params`, async () => {
    const sink = new ArraySink();
    const logger = new Logger({
      sinks: [sink],
      diagnosticSinks: [new ArraySink()],
      callProcessExit: false,
    });
    const error = new Error(String.raw`bad {{id}} x\}} y`);
    error.stack = undefined;
    targetOf(logger).errorObject('cfg {{', error, {
      params: null as unknown as Record<string, unknown>,
      redactedKeys: ['id'],
    });
    expect(sink.logs[0].message).toStartWith('cfg {{: ');
    expect(sink.logs[0].message).toContain(error.message);
    await logger.close();
  });
}

test('an Error passed as the message is held to the render limit', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  logger.error(new Error('x'.repeat(2_000_000)) as unknown as string);
  for (const text of [sink.logs[0].message, sink.logs[0].template]) {
    expect(text.length).toBeLessThan(1_000_100);
    expect(text).toEndWith('[max length exceeded]');
  }
  await logger.close();
});

test.each(['name', 'message'])(
  'an Error passed as the message whose %s cannot be read is reported',
  async (key) => {
    const sink = new ArraySink();
    const logger = new Logger({
      sinks: [sink],
      diagnosticSinks: [new ArraySink()],
      callProcessExit: false,
    });
    const failures: unknown[] = [];
    logger.on('diagnostic', (diagnostic) => {
      const { kind, path, error } = diagnostic as Record<string, unknown>;
      failures.push({ kind, path, error });
    });
    const cause = new Error('cannot read');
    const error = new Error('boom');
    Object.defineProperty(error, key, {
      get: () => {
        throw cause;
      },
    });
    logger.error(error as unknown as string, { params: { id: 1 } });
    expect(sink.logs[0].message).toBe(
      key === 'name'
        ? '[unrenderable: text]: boom'
        : 'Error: [unrenderable: text]',
    );
    await logger.close();
    expect(failures).toEqual([{ kind: 'render', path: key, error: cause }]);
  },
);

test('an Error passed as the errorObject() prefix that cannot be read is reported to diagnostics', async () => {
  const sink = new ArraySink();
  const logger = new Logger({
    sinks: [sink],
    diagnosticSinks: [new ArraySink()],
    callProcessExit: false,
  });
  const failures: unknown[] = [];
  logger.on('diagnostic', (diagnostic) => {
    failures.push((diagnostic as { error?: unknown }).error);
  });
  let reads = 0;
  const pending: Array<number | undefined> = [];
  const cause = new Error('cannot read');
  const prefix = new Error('boom');
  Object.defineProperty(prefix, 'message', {
    get: () => {
      reads++;
      pending.push(logger.pendingExitCode);
      throw cause;
    },
  });
  const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const target of [logger, logger.service('jobs')]) {
      target.errorObject(prefix as unknown as string, new Error('late'));
    }
    logger.errorObject(prefix as unknown as string, new Error('late'), {
      exitCode: 3,
    });
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(sink.logs).toHaveLength(3);
    expect(sink.logs[0].message).toStartWith('Error: [unrenderable: text]: ');
    expect(failures).toEqual([cause, cause, cause]);
    expect(pending).toEqual([undefined, undefined, 3]);
    // A closed logger writes nothing, so it does not read the prefix either.
    logger.errorObject(prefix as unknown as string, new Error('late'));
    expect(reads).toBe(3);
    expect(consoleSpy).not.toHaveBeenCalled();
  } finally {
    consoleSpy.mockRestore();
  }
});

for (const how of ['errorObject', 'error']) {
  for (const ending of ['close', 'exit']) {
    test(`${how}() does not write to a sink its redactFunction closed with ${ending}()`, async () => {
      const events: string[] = [];
      const logger = new Logger({
        callProcessExit: false,
        sinks: [
          {
            write: () => {
              events.push('write');
            },
            close: () => {
              events.push('close');
            },
          },
        ],
        redactFunction: () => {
          events.push('mask');
          if (ending === 'exit') {
            logger.exit(0);
          } else {
            void logger.close();
          }
          return '[hidden]';
        },
      });
      logger.on('logger', (event) => {
        if ((event as { eventType: string }).eventType === 'log') {
          events.push('log event');
        }
      });
      if (how === 'error') {
        logger.error('token={{token}}', {
          params: { token: 'x' },
          redactedKeys: ['token'],
          exitCode: 3,
        });
      } else {
        const error = Object.assign(new Error('fatal'), {
          additionalInfo: { token: 'x' },
          sensitiveFieldNames: ['token'],
        });
        logger.errorObject('failed', error, { exitCode: 3 });
      }
      await waitFor(() => logger.didExit && !logger.isFinishingExit);
      expect(events).toEqual(['mask', 'close']);
      expect(logger.exitCode).toBe(3);
      expect(logger.isPendingExit).toBe(false);
    });
  }
}

test('an ordinary log call does not write out an error its options hold, whatever else they hold', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const plain = {
    params: { token: 'hunter2' },
    redactedKeys: ['token'],
    isErrorObject: true,
    'errorObject entry': true,
    error: Object.assign(new Error('details'), {
      additionalInfo: { token: 'hunter2' },
    }),
  };
  const answersAnySymbol = new Proxy(plain, {
    get: (target, key): unknown =>
      typeof key === 'symbol' ? true : Reflect.get(target, key),
  });
  const echoesSymbols = new Proxy(plain, {
    get: (target, key): unknown =>
      typeof key === 'symbol' ? key : Reflect.get(target, key),
  });
  for (const options of [plain, answersAnySymbol, echoesSymbols]) {
    logger.info('Started', options);
    logger.service('jobs').warn('Started', options);
    logger.service('jobs').entity('worker').raw('Started', options);
  }
  for (const { message, template } of sink.logs) {
    expect([message, template]).toEqual(['Started', 'Started']);
  }
  expect(sink.logs).toHaveLength(9);
  await logger.close();
});

test('an errorObject() entry holds its error to the render limit', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const error = new Error('x'.repeat(1_100_000));
  error.stack = undefined;
  logger.errorObject('failed', error);
  for (const text of [sink.logs[0].message, sink.logs[0].template]) {
    expect(text.length).toBeLessThan(1_000_100);
    expect(text).toEndWith('[max length exceeded]');
  }
  await logger.close();
});

test('an errorObject() prefix that is a huge Error is held to the prefix limit', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const prefix = new Error('x'.repeat(1_100_000));
  prefix.name = prefix.message;
  logger.errorObject(prefix as unknown as string, new Error('boom'));
  for (const text of [sink.logs[0].message, sink.logs[0].template]) {
    expect(text.length).toBeLessThan(110_000);
    expect(text).toContain('boom');
  }
  await logger.close();
});

test('a long errorObject() prefix does not push out the error or cut a placeholder', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const error = new Error('database unavailable');
  logger.errorObject('Request {{body}}', error, {
    params: { body: 'x'.repeat(1_100_000) },
  });
  logger.errorObject(`Job {{${' '.repeat(1_000_005)}id}} done`, error, {
    params: { id: 7 },
  });
  const [body, padded] = sink.logs.map((entry) => entry.message);
  expect(body).toContain('[max length exceeded]');
  expect(body).toContain('database unavailable');
  expect(padded).toStartWith('Job 7 done: ');
  expect(padded).toContain('database unavailable');
  await logger.close();
});

test('an errorObject() call still writes its error through a handleLog() override that spreads the options', async () => {
  class TaggingLogger extends Logger {
    protected override handleLog(
      ...[type, template, options]: Parameters<Logger['handleLog']>
    ): void {
      super.handleLog(type, template, { ...options, tags: ['app'] });
    }
  }
  const sink = new ArraySink();
  const logger = new TaggingLogger({ sinks: [sink], callProcessExit: false });
  logger.errorObject('failed', new Error('boom'));
  logger.service('jobs').errorObject('failed', new Error('boom'));
  for (const entry of sink.logs) {
    expect(entry.message).toContain('boom');
    expect(entry.tags).toEqual(['app']);
  }
  expect(sink.logs).toHaveLength(2);
  await logger.close();
});

for (const how of ['error', 'errorObject'] as const) {
  test(`${how}() writes the entry and runs its exit when filling in the message throws`, async () => {
    const sink = new ArraySink();
    const logger = new Logger({
      sinks: [sink],
      diagnosticSinks: [new ArraySink()],
      callProcessExit: false,
    });
    const failures: unknown[] = [];
    logger.on('diagnostic', (diagnostic) => {
      failures.push((diagnostic as { error?: unknown }).error);
    });
    // As the engine does for a template near its string limit, which takes about 512 MB.
    const tooLong = new RangeError('Invalid string length');
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const realReplace = String.prototype.replace;
    const spy = spyOn(String.prototype, 'replace').mockImplementation(function (
      this: string,
      ...args: unknown[]
    ): string {
      if (String(this) === 'job {{id}}') {
        throw tooLong;
      }
      return Reflect.apply(realReplace, this, args) as string;
    });
    try {
      const options = { params: { id: 7 }, exitCode: 3 };
      if (how === 'error') {
        logger.error('job {{id}}', options);
      } else {
        logger.errorObject('job {{id}}', new Error('boom'), options);
      }
    } finally {
      spy.mockRestore();
    }
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.exitCode).toBe(3);
    expect(sink.logs).toHaveLength(1);
    expect(sink.logs[0].message).toStartWith('job {{id}}');
    expect(failures).toEqual([tooLong]);
  });
}

test.each([
  ['a plain object', { message: 'custom failure', code: 'E42' }, 'E42'],
  ['a string', 'disk full', 'disk full'],
  ['a number', 42, '42'],
  ['null', null, 'null'],
  ['undefined', undefined, 'undefined'],
])(
  'errorObject() logs %s passed as the error and runs its exit',
  async (_name, error, expected) => {
    const sink = new ArraySink();
    const logger = new Logger({ sinks: [sink], callProcessExit: false });
    logger.errorObject('failed', error, { exitCode: 3 });
    expect(sink.logs[0].message).toStartWith('failed: ');
    expect(sink.logs[0].message).toContain(expected);
    expect(sink.logs[0].error).toBe(error);
    await waitFor(() => logger.didExit && !logger.isFinishingExit);
    expect(logger.exitCode).toBe(3);
  },
);

test('a URL logged as a param or an error does not show its password', async () => {
  const sink = new ArraySink();
  const logger = new Logger({ sinks: [sink], callProcessExit: false });
  const url = new URL('https://bob:hunter2@example.com/');
  logger.info('{{url}} {{o}}', { params: { url, o: { url } } });
  logger.errorObject('{{url}}', url, { params: { url } });
  logger.errorObject('failed', { request: url });
  logger.errorObject('failed', new Error('x', { cause: url }));
  for (const { message } of sink.logs) {
    expect(message).toContain('https://bob:***@example.com/');
    expect(message).not.toContain('hunter2');
  }
  expect(sink.logs).toHaveLength(4);
  await logger.close();
});
