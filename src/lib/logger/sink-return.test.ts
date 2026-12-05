import { raceSentinel } from '../internal/race-sentinel-test-utils';
import { expect, spyOn, test } from 'bun:test';
import { Logger } from './index';
import type { LogEntry, LoggerDiagnostic, LogSink } from './types';
import { sleep } from '../sleep';

function unreadableReturn(cause: Error): Promise<void> {
  return {
    get then(): never {
      throw cause;
    },
  } as unknown as Promise<void>;
}

for (const context of ['write', 'close'] as const) {
  for (const failureKind of ['throw', 'reject', 'unreadable'] as const) {
    test(`${context} ${failureKind} failures use the configured diagnostic channel`, async () => {
      const output = spyOn(console, 'error').mockImplementation(() => {});
      const failure = new Error('sink failure');
      const diagnostics: LoggerDiagnostic[] = [];
      const delivered: LoggerDiagnostic[] = [];
      const fail = (): Promise<void> => {
        if (failureKind === 'throw') {
          throw failure;
        }
        return failureKind === 'reject'
          ? Promise.reject(failure)
          : unreadableReturn(failure);
      };
      const sink = {
        write: context === 'write' ? fail : (): void => {},
        close: context === 'close' ? fail : (): void => {},
      };
      const logger = new Logger({
        callProcessExit: false,
        sinks: [sink],
        diagnosticSinks: [
          {
            write: (): void => {},
            writeDiagnostic: (diagnostic: LoggerDiagnostic): void => {
              delivered.push(diagnostic);
            },
          },
        ],
      });
      logger.on('diagnostic', (diagnostic) => {
        diagnostics.push(diagnostic as LoggerDiagnostic);
      });
      try {
        if (context === 'close') {
          await logger.close();
        } else {
          logger.info('entry');
        }
        await sleep(0);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].kind).toBe('sink');
        expect(diagnostics[0].context).toBe(context);
        expect(diagnostics[0].sink).toBe(sink);
        expect(delivered).toHaveLength(context === 'write' ? 1 : 0);
        expect(output).not.toHaveBeenCalled();
        if (failureKind === 'unreadable') {
          expect(diagnostics[0].error.cause).toBe(failure);
          expect(diagnostics[0].message).toContain('then could not be read');
          expect(diagnostics[0].message).toContain('Log sink #1');
        } else {
          expect(diagnostics[0].error).toBe(failure);
        }
      } finally {
        output.mockRestore();
      }
    });
  }
}

for (const didDeliver of [false, true]) {
  test(`unreadable diagnostic return retains original context (already delivered: ${didDeliver})`, async () => {
    const output = spyOn(console, 'error').mockImplementation(() => {});
    let deliveries = 0;
    const logger = new Logger({
      callProcessExit: false,
      sinks: [
        {
          write: (): never => {
            throw new Error('original failure');
          },
        },
      ],
      diagnosticSinks: [
        {
          write: (): void => {},
          writeDiagnostic: (): Promise<void> => {
            if (didDeliver) {
              deliveries++;
            }
            // Returning does not prove delivery. A lazy destination can wait until
            // then is invoked, which never happens when reading it already fails.
            return unreadableReturn(new Error('diagnostic return'));
          },
        },
      ],
    });
    try {
      logger.info('entry');
      await sleep(0);
      expect(deliveries).toBe(didDeliver ? 1 : 0);
      expect(output).toHaveBeenCalledTimes(1);
      const message = String(output.mock.calls[0]?.[0]);
      // Previously eager-delivery coverage demanded omission of the original.
      // Retaining it is necessary because the lazy case has no other report.
      expect(message).toContain('original failure');
      expect(message).toContain('Diagnostic sink #1 returned a value');
      expect(message).toContain('diagnostic return');
      expect(message).not.toContain('also threw');
    } finally {
      output.mockRestore();
    }
  });
}

test('malformed ordinary returns use one bounded diagnostic fallback', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  let writes = 0;
  let diagnostics = 0;
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: (): Promise<void> => {
          writes++;
          return unreadableReturn(
            new Error(writes === 1 ? 'original return' : 'fallback return'),
          );
        },
      },
    ],
    diagnosticSinks: [
      {
        write: () => {
          writes++;
          return unreadableReturn(new Error('fallback return'));
        },
      },
    ],
  });
  logger.on('diagnostic', () => {
    diagnostics++;
  });
  try {
    logger.info('entry');
    await sleep(0);
    expect(writes).toBe(2);
    expect(diagnostics).toBe(1);
    expect(output).toHaveBeenCalledTimes(1);
    const message = String(output.mock.calls[0]?.[0]);
    expect(message).toContain('original return');
    expect(message).toContain('fallback return');
  } finally {
    output.mockRestore();
  }
});

test('close adopts a hostile native promise and reads its method once', async () => {
  let closeReads = 0;
  let ownThenCalls = 0;
  const closed = Promise.resolve();
  void Object.defineProperties(closed, {
    constructor: { value: undefined },
    then: {
      value: (): void => {
        ownThenCalls++;
      },
    },
  });
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        get close() {
          closeReads++;
          return (): Promise<void> => closed;
        },
      },
    ],
  });
  let didEmit = false;
  logger.on('logger', (event) => {
    if ((event as { eventType: string }).eventType === 'close') {
      didEmit = true;
    }
  });
  const result = await Promise.race([
    logger.close().then(() => 'closed'),
    raceSentinel(50, 'timeout'),
  ]);
  expect(result).toBe('closed');
  expect(closeReads).toBe(1);
  expect(ownThenCalls).toBe(0);
  expect(didEmit).toBe(true);
});

test('close identifies unreadable returns without claiming the sink threw', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        close: () =>
          ({
            get then(): never {
              throw new Error('close return');
            },
          }) as unknown as Promise<void>,
      },
    ],
  });
  try {
    await logger.close();
    expect(output).toHaveBeenCalledTimes(1);
    const message = String(output.mock.calls[0]?.[0]);
    expect(message).toContain('Log sink #1 close returned a value');
    expect(message).toContain('then could not be read');
  } finally {
    output.mockRestore();
  }
});

test('close identifies sinks using their configured list indices', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const makeSink = () => ({
    write: () => {},
    close: () =>
      ({
        get then(): never {
          throw new Error('close return');
        },
      }) as unknown as Promise<void>,
  });
  const a = makeSink();
  const b = makeSink();
  const c = makeSink();
  const logger = new Logger({
    callProcessExit: false,
    sinks: [a, b],
    diagnosticSinks: [c, a],
  });
  try {
    await logger.close();
    const lines = output.mock.calls.map((call) => String(call[0]));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Log sink #1 close');
    expect(lines[1]).toContain('Log sink #2 close');
    expect(lines[2]).toContain('Diagnostic sink #1 close');
  } finally {
    output.mockRestore();
  }
});

test('close preserves sink identity when a close hook removes its own sink', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({ callProcessExit: false, sinks: [] });
  const sink = {
    write: () => {},
    close: (): Promise<void> => {
      logger.removeSink(sink);
      return {
        get then(): never {
          throw new Error('close return');
        },
      } as unknown as Promise<void>;
    },
  };
  logger.addSink(sink);
  try {
    await logger.close();
    expect(output).toHaveBeenCalledTimes(1);
    expect(String(output.mock.calls[0]?.[0])).toContain('Log sink #1 close');
  } finally {
    output.mockRestore();
  }
});

test('a sink thenable is adopted from one accessor read without a false sink failure', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  let reads = 0;
  let calls = 0;
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () =>
          ({
            get then() {
              if (++reads > 1) {
                throw new Error('second read');
              }
              return (resolve: () => void): void => {
                calls++;
                resolve();
              };
            },
          }) as unknown as Promise<void>,
      },
    ],
  });
  try {
    logger.info('entry');
    await sleep(0);
    expect(reads).toBe(1);
    expect(calls).toBe(1);
    expect(output).not.toHaveBeenCalled();
  } finally {
    output.mockRestore();
  }
});

test('diagnostic fallback identifies the original log sink list', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {
          throw new Error('write failed');
        },
      },
      {
        write: () => {},
        writeDiagnostic: () =>
          ({
            get then(): never {
              throw new Error('return failed');
            },
          }) as unknown as Promise<void>,
      },
    ],
  });
  try {
    logger.info('entry');
    await sleep(0);
    expect(output).toHaveBeenCalledTimes(1);
    expect(String(output.mock.calls[0]?.[0])).toContain('Log sink #2');
    expect(String(output.mock.calls[0]?.[0])).not.toContain('Diagnostic sink');
  } finally {
    output.mockRestore();
  }
});

test('a write uses its initial sink snapshot when sinks remove and add destinations', () => {
  const deliveries: string[] = [];
  const configuredSinks: { write: () => void }[] = [];
  // Numeric membership, not a caller-overridden iterator, defines destinations.
  Object.defineProperty(configuredSinks, Symbol.iterator, {
    value: () => [].values(),
  });
  const logger = new Logger({ callProcessExit: false, sinks: configuredSinks });
  const added = {
    write: () => {
      deliveries.push('added');
    },
  };
  const first = {
    write: () => {
      deliveries.push('first');
      logger.removeSink(first);
      logger.addSink(added);
    },
  };
  const second = {
    write: () => {
      deliveries.push('second');
    },
  };
  logger.addSink(first);
  logger.addSink(second);
  logger.info('initial');
  expect(deliveries).toEqual(['first', 'second']);
  deliveries.length = 0;
  logger.info('next');
  expect(deliveries).toEqual(['second', 'added']);
});

test('logger owns both sink lists and mutations do not edit the caller arrays', async () => {
  const deliveries: string[] = [];
  const sink = {
    write: (): void => {
      deliveries.push('log');
    },
  };
  const diagnostic = {
    write: (): void => {
      deliveries.push('diagnostic');
    },
  };
  const sinks = [sink];
  const diagnostics = [diagnostic];
  const logger = new Logger({
    callProcessExit: false,
    sinks,
    diagnosticSinks: diagnostics,
  });
  sinks.length = 0;
  diagnostics.length = 0;
  logger.info('entry');
  expect(deliveries).toEqual(['log']);
  expect(logger.getDiagnosticSinks()).toEqual([diagnostic]);
  const extra = { write: (): void => {} };
  logger.addSink(extra);
  logger.addDiagnosticSink(extra);
  expect(sinks).toEqual([]);
  expect(diagnostics).toEqual([]);
  expect(logger.removeSink(extra)).toBe(true);
  expect(logger.removeDiagnosticSink(extra)).toBe(true);
  expect(logger.getSinks()).toEqual([sink]);
  expect(logger.getDiagnosticSinks()).toEqual([diagnostic]);
  await logger.close();
});

for (const key of ['sinks', 'diagnosticSinks'] as const) {
  test(`${key} accepts null as absent and rejects non-array input`, () => {
    const options = (value: unknown) =>
      ({ callProcessExit: false, [key]: value }) as ConstructorParameters<
        typeof Logger
      >[0];
    const logger = new Logger(options(null));
    expect(
      key === 'sinks' ? logger.getSinks() : logger.getDiagnosticSinks(),
    ).toEqual([]);
    const sink = { write: (): void => {} };
    for (const invalid of [new Set([sink]), { 0: sink, length: 1 }, false]) {
      expect(() => new Logger(options(invalid))).toThrow(
        'Logger sink lists must be arrays',
      );
    }
  });
}

for (const key of ['sinks', 'diagnosticSinks'] as const) {
  test(`${key} refuses a length an array cannot have, naming the list`, () => {
    const list = new Proxy([], {
      get: (target, key, receiver) =>
        key === 'length' ? Infinity : Reflect.get(target, key, receiver),
    });

    expect(() => new Logger({ callProcessExit: false, [key]: list })).toThrow(
      new TypeError(`Logger ${key} has no array length`),
    );
  });

  test(`${key} keeps its own entries whatever a Proxy's has trap answers`, async () => {
    const sink = { write: (): void => {} };
    const logger = new Logger({
      callProcessExit: false,
      [key]: new Proxy([sink], { has: () => false }),
    });

    const kept =
      key === 'sinks' ? logger.getSinks() : logger.getDiagnosticSinks();
    expect(kept).toEqual([sink]);
    await logger.close();
  });

  test(`${key} reads only its own entries: a hole its prototype fills is refused as no sink`, () => {
    const list: unknown[] = [];
    list.length = 1;
    Object.setPrototypeOf(
      list,
      Object.assign(Object.create(Array.prototype), {
        0: { write: (): void => {} },
      }),
    );

    expect(
      () => new Logger({ callProcessExit: false, [key]: list as never }),
    ).toThrow(
      new TypeError(
        `Logger ${key}[0] must be a sink with ${key === 'sinks' ? 'a write() method' : 'a write() or writeDiagnostic() method'} (got undefined)`,
      ),
    );
  });

  test(`${key} refuses a hole, and an entry with no write() method, naming its index`, () => {
    const sink = { write: (): void => {} };
    const holey: unknown[] = [];
    holey[1] = sink;

    expect(
      () => new Logger({ callProcessExit: false, [key]: holey as never }),
    ).toThrow(
      new TypeError(
        `Logger ${key}[0] must be a sink with ${key === 'sinks' ? 'a write() method' : 'a write() or writeDiagnostic() method'} (got undefined)`,
      ),
    );
    expect(
      () =>
        new Logger({
          callProcessExit: false,
          [key]: [sink, { write: 'no' }] as never,
        }),
    ).toThrow(
      new TypeError(
        `Logger ${key}[1] must be a sink with ${key === 'sinks' ? 'a write() method' : 'a write() or writeDiagnostic() method'} (got write: string)`,
      ),
    );
  });

  test(`a sparse ${key} list is refused at its first hole, not walked`, () => {
    const list: unknown[] = [];
    list.length = 2 ** 24;

    expect(
      () => new Logger({ callProcessExit: false, [key]: list as never }),
    ).toThrow(`Logger ${key}[0] must be a sink`);

    // Refused at index 0: no other index is asked about, by `in`, by an own-property
    // check or by a read. Thrown, so a walk past the hole stops at the next index asked.
    const touched: string[] = [];
    const record = (index: string | symbol): void => {
      if (typeof index === 'string' && /^\d+$/.test(index)) {
        touched.push(index);

        if (index !== '0') {
          throw new Error(`asked about ${index}`);
        }
      }
    };
    const watched = new Proxy(list, {
      has: (target, index) => {
        record(index);
        return Reflect.has(target, index);
      },
      getOwnPropertyDescriptor: (target, index) => {
        record(index);
        return Reflect.getOwnPropertyDescriptor(target, index);
      },
      get: (target, index, receiver) => {
        record(index);
        return Reflect.get(target, index, receiver) as unknown;
      },
    });

    expect(
      () => new Logger({ callProcessExit: false, [key]: watched as never }),
    ).toThrow(`Logger ${key}[0] must be a sink`);
    expect(touched.length).toBeGreaterThan(0);
    expect(new Set(touched)).toEqual(new Set(['0']));
  });
}

test('a function with a write method is a sink, and a diagnostic sink may have only writeDiagnostic', async () => {
  const written: unknown[] = [];
  const functionSink = Object.assign(() => {}, {
    write: (entry: unknown) => {
      written.push(entry);
    },
  });
  const diagnosticOnly = { writeDiagnostic: (): void => {} };
  const logger = new Logger({
    callProcessExit: false,
    sinks: [functionSink],
    diagnosticSinks: [diagnosticOnly],
  });
  logger.addSink(functionSink);
  logger.addDiagnosticSink(diagnosticOnly);
  logger.info('hello');

  expect(written).toHaveLength(2);
  expect(logger.getDiagnosticSinks()).toEqual([diagnosticOnly, diagnosticOnly]);
  // Typed only: a diagnostic sink's write() may be absent, so it is not called unchecked.
  const callsWriteUnchecked = (entry: LogEntry): unknown =>
    // @ts-expect-error A diagnostic sink may have no write().
    logger.getDiagnosticSinks()[0].write(entry);
  expect(callsWriteUnchecked).toBeFunction();
  // @ts-expect-error A regular sink needs write().
  expect(() => logger.addSink(diagnosticOnly)).toThrow(
    new TypeError(
      'Logger.addSink() sink must be a sink with a write() method (got write: undefined)',
    ),
  );
  expect(
    () =>
      new Logger({
        callProcessExit: false,
        diagnosticSinks: [{ writeDiagnostic: 'no' } as never],
      }),
  ).toThrow(
    new TypeError(
      'Logger diagnosticSinks[0] must be a sink whose writeDiagnostic, when set, is a method (got writeDiagnostic: string)',
    ),
  );
  await logger.close();
});

for (const addMethod of ['addSink', 'addDiagnosticSink'] as const) {
  test(`${addMethod} refuses a value that is not a sink`, async () => {
    const logger = new Logger({ callProcessExit: false });

    expect(() => logger[addMethod](undefined as never)).toThrow(
      new TypeError(
        `Logger.${addMethod}() sink must be a sink with ${addMethod === 'addSink' ? 'a write() method' : 'a write() or writeDiagnostic() method'} (got undefined)`,
      ),
    );
    expect(() => logger[addMethod]({} as never)).toThrow(
      new TypeError(
        `Logger.${addMethod}() sink must be a sink with ${addMethod === 'addSink' ? 'a write() method' : 'a write() or writeDiagnostic() method'} (got write: undefined)`,
      ),
    );
    const failure = new Error('getter failed');
    const throwing = {
      get write(): never {
        throw failure;
      },
    };
    expect(() => logger[addMethod](throwing as never)).toThrow(
      expect.objectContaining({
        name: 'TypeError',
        message: `Logger.${addMethod}() sink has a method that could not be read`,
        cause: failure,
      }),
    );
    expect(logger.getSinks()).toEqual([]);
    expect(logger.getDiagnosticSinks()).toEqual([]);
    await logger.close();
  });
}

for (const addMethod of ['addSink', 'addDiagnosticSink'] as const) {
  for (const when of ['during', 'after'] as const) {
    test(`${addMethod} refuses new ownership ${when} close`, async () => {
      const gate = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      let ownedCloses = 0;
      let refusedCloses = 0;
      const logger = new Logger({
        callProcessExit: false,
        sinks: [
          {
            write: () => {},
            close: async () => {
              ownedCloses++;
              entered.resolve();
              await gate.promise;
            },
          },
        ],
      });
      const closing = logger.close();
      await entered.promise;
      const refused = {
        write: () => {},
        close: () => {
          refusedCloses++;
        },
      };
      try {
        if (when === 'after') {
          gate.resolve();
          await closing;
        }
        expect(() => logger[addMethod](refused)).toThrow(
          'Cannot add a sink to a closing or closed logger',
        );
        expect(logger.getSinks()).not.toContain(refused);
        expect(logger.getDiagnosticSinks()).not.toContain(refused);
        expect(refusedCloses).toBe(0);
      } finally {
        gate.resolve();
        await closing;
        // A refused sink never becomes logger-owned; its caller disposes it.
        refused.close();
      }
      expect(ownedCloses).toBe(1);
      expect(refusedCloses).toBe(1);
    });
  }
}

test.each(['addSink', 'addDiagnosticSink'] as const)(
  '%s refuses a sink whose write getter closes the logger',
  async (addMethod) => {
    const logger = new Logger({ callProcessExit: false });
    let closing: Promise<unknown> | undefined;
    let closes = 0;
    const sink = {
      get write() {
        closing ??= logger.close();
        return () => {};
      },
      close: () => {
        closes++;
      },
    };

    expect(() => logger[addMethod](sink)).toThrow(
      'Cannot add a sink to a closing or closed logger',
    );
    await closing;
    expect(logger.getSinks()).not.toContain(sink);
    expect(logger.getDiagnosticSinks()).not.toContain(sink);
    // Refused, so the caller still owns it: the logger's close did not close it.
    expect(closes).toBe(0);
  },
);

test('a diagnostic sink with a writeDiagnostic method is taken whatever its write, which nothing reads', async () => {
  const delivered: unknown[] = [];
  const sink = {
    get write(): never {
      throw new Error('write is not for diagnostics');
    },
    writeDiagnostic: (diagnostic: unknown) => {
      delivered.push(diagnostic);
    },
  };
  const configured = new Logger({
    callProcessExit: false,
    diagnosticSinks: [sink],
  });
  const added = new Logger({ callProcessExit: false });
  added.addDiagnosticSink(sink);

  expect(configured.getDiagnosticSinks()).toEqual([sink]);
  expect(added.getDiagnosticSinks()).toEqual([sink]);
  // As a regular sink, its `write` is what entries go through: refused.
  expect(() => added.addSink(sink as unknown as LogSink)).toThrow(
    'has a method that could not be read',
  );
  await configured.close();
  await added.close();
});

test('concurrent close calls join one sink cleanup', async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let closeEvents = 0;
  const sink = {
    write: () => {},
    close: () => {
      calls++;
      return gate.promise;
    },
  };
  const logger = new Logger({
    callProcessExit: false,
    sinks: [sink],
    diagnosticSinks: [sink],
  });
  logger.on('logger', (event) => {
    if ((event as { eventType: string }).eventType === 'close') {
      closeEvents++;
    }
  });
  const first = logger.close();
  const second = logger.close();
  expect(second).toBe(first);
  let isFinished = false;
  void second.then(() => {
    isFinished = true;
  });
  await Promise.resolve();
  expect(isFinished).toBe(false);
  gate.resolve();
  await Promise.all([first, second]);
  expect(isFinished).toBe(true);
  await logger.close();
  expect(calls).toBe(1);
  expect(closeEvents).toBe(1);
});

test('diagnostic methods ignore a hostile own bind and retain their receiver', async () => {
  const delivered: LoggerDiagnostic[] = [];
  const sink = {
    write: () => {},
    writeDiagnostic(this: unknown, diagnostic: LoggerDiagnostic) {
      expect(this).toBe(sink);
      delivered.push(diagnostic);
    },
  };
  // eslint-disable-next-line @typescript-eslint/unbound-method
  Object.defineProperty(sink.writeDiagnostic, 'bind', {
    get() {
      throw new Error('bind must not be read');
    },
  });
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write() {
          throw new Error('original');
        },
      },
    ],
    diagnosticSinks: [sink],
  });
  try {
    logger.info('trigger');
    await sleep(0);
    expect(delivered).toHaveLength(1);
    expect(output).not.toHaveBeenCalled();
  } finally {
    output.mockRestore();
    await logger.close();
  }
});

test('null diagnostic methods still fall back to ordinary write', async () => {
  let writes = 0;
  const sink = {
    write: () => {
      writes++;
    },
    writeDiagnostic: null,
  };
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write() {
          throw new Error('original');
        },
      },
    ],
    diagnosticSinks: [sink as unknown as LogSink],
  });
  try {
    logger.info('trigger');
    await sleep(0);
    expect(writes).toBe(1);
  } finally {
    await logger.close();
  }
});

for (const mode of ['return', 'await'] as const) {
  test(`a sink cannot ${mode} its own logger close completion`, async () => {
    const diagnostics: LoggerDiagnostic[] = [];
    let calls = 0;
    const hook = (): Promise<void> => {
      calls++;
      return logger.close();
    };
    const logger = new Logger({
      callProcessExit: false,
      sinks: [
        {
          write: () => {},
          close:
            mode === 'return'
              ? hook
              : async () => {
                  await hook();
                },
        },
      ],
    });
    logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
      diagnostics.push(diagnostic);
    });
    const closing = logger.close();
    expect(
      await Promise.race([
        closing.then(() => 'closed'),
        raceSentinel(50, 'hung'),
      ]),
    ).toBe('closed');
    await sleep(0);
    expect(calls).toBe(1);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].context).toBe('close');
    expect(diagnostics[0].error.message).toContain('sink close hook');
    expect(logger.getSinks()).toHaveLength(0);
    expect(logger.close()).toBe(closing);
  });
}

for (const mode of ['throw', 'reject'] as const) {
  test(`a close event listener ${mode} does not poison later close calls`, async () => {
    const logger = new Logger({ callProcessExit: false, sinks: [] });
    const diagnostics: LoggerDiagnostic[] = [];
    logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
      diagnostics.push(diagnostic);
    });
    logger.on<{ eventType: string }>('logger', (event) => {
      if (event.eventType === 'close') {
        if (mode === 'throw') {
          throw new Error('close listener failed');
        }
        return Promise.reject(new Error('close listener failed'));
      }
    });
    const closing = logger.close();
    await closing;
    expect(logger.close()).toBe(closing);
    await logger.close();
    await sleep(0);
    expect(diagnostics).toHaveLength(1);
  });
}

test('re-entrant close returns a rejected promise instead of throwing', async () => {
  let didReturnPromise = false;
  let didCatch = false;
  const logger: Logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        close(): Promise<void> {
          const pending = logger.close();
          didReturnPromise = pending instanceof Promise;
          return pending.catch(() => {
            didCatch = true;
          });
        },
      },
    ],
  });
  logger.on('diagnostic', () => {});
  await logger.close();
  expect(didReturnPromise).toBe(true);
  expect(didCatch).toBe(true);
});

test('a returned then getter cannot join its own logger close', async () => {
  const diagnostics: LoggerDiagnostic[] = [];
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        close() {
          return {
            get then() {
              const pending = logger.close();
              return pending.then.bind(pending);
            },
          } as unknown as Promise<void>;
        },
      },
    ],
  });
  logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
    diagnostics.push(diagnostic);
  });
  const closing = logger.close();
  expect(
    await Promise.race([
      closing.then(() => 'closed'),
      raceSentinel(50, 'hung'),
    ]),
  ).toBe('closed');
  await sleep(0);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0].context).toBe('close');
});

test('exit requested by a sink hook waits for cleanup and reaches process exit', async () => {
  const gate = Promise.withResolvers<void>();
  const codes: number[] = [];
  const exit = spyOn(process, 'exit').mockImplementation(((code: number) => {
    codes.push(code);
  }) as typeof process.exit);
  const logger = new Logger({
    callProcessExit: true,
    sinks: [
      {
        write: () => {},
        close() {
          logger.exit(1);
          return gate.promise;
        },
      },
    ],
  });
  logger.on('diagnostic', () => {});
  try {
    const closing = logger.close();
    await Promise.resolve();
    expect(codes).toEqual([]);
    gate.resolve();
    await closing;
    await sleep(0);
    expect(codes).toEqual([1]);
  } finally {
    gate.resolve();
    exit.mockRestore();
  }
});

test('close publishes its completion before listener-unregistration callbacks', async () => {
  const logger = new Logger({ callProcessExit: false, sinks: [] });
  let nested: Promise<void> | undefined;
  let calls = 0;
  logger.unregisterReportErrorListener = () => {
    calls++;
    if (calls === 1) {
      nested = logger.close();
    }
    return 'success';
  };
  const first = logger.close();
  expect(nested).toBe(first);
  await first;
  expect(calls).toBe(1);
});

for (const value of [false, 0, '']) {
  test(`non-callable diagnostic method ${JSON.stringify(value)} is refused as no sink`, () => {
    expect(
      () =>
        new Logger({
          callProcessExit: false,
          diagnosticSinks: [
            { write: () => {}, writeDiagnostic: value } as unknown as LogSink,
          ],
        }),
    ).toThrow(
      'Logger diagnosticSinks[0] must be a sink whose writeDiagnostic, when set, is a method (got writeDiagnostic:',
    );
  });
}

test('a regular sink with a writeDiagnostic that is no method is refused where it is handed over', async () => {
  // With no diagnostic sinks, the regular sinks are handed diagnostics through it.
  const notAMethod = { write: () => {}, writeDiagnostic: 'oops' };
  const message =
    'must be a sink whose writeDiagnostic, when set, is a method (got writeDiagnostic: string)';

  expect(
    () => new Logger({ callProcessExit: false, sinks: [notAMethod as never] }),
  ).toThrow(new TypeError(`Logger sinks[0] ${message}`));

  const logger = new Logger({ callProcessExit: false });
  expect(() => logger.addSink(notAMethod as never)).toThrow(
    new TypeError(`Logger.addSink() sink ${message}`),
  );
  // A nullish one is none.
  logger.addSink({ write: () => {}, writeDiagnostic: null } as never);
  logger.addSink({ write: () => {}, writeDiagnostic: undefined });
  await logger.close();
});

test('an ignored re-entrant close rejection is contained during shutdown', async () => {
  let calls = 0;
  const diagnostics: LoggerDiagnostic[] = [];
  const logger: Logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        close(): void {
          calls++;
          // Wrappers may request close without returning or awaiting that request.
          void logger.close();
        },
      },
    ],
  });
  logger.on<LoggerDiagnostic>('diagnostic', (diagnostic) => {
    diagnostics.push(diagnostic);
  });
  await logger.close();
  // Let the runtime perform its unhandled-rejection check as well as microtasks.
  await sleep(0);
  expect(calls).toBe(1);
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0].context).toBe('close');
  expect(diagnostics[0].kind).toBe('sink');
  expect(logger.getSinks()).toHaveLength(0);
});

test('an ignored re-entrant close uses the normal console fallback without listeners', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const logger: Logger = new Logger({
    callProcessExit: false,
    sinks: [
      {
        write: () => {},
        close(): void {
          void logger.close();
        },
      },
    ],
  });
  try {
    await logger.close();
    await sleep(0);
    expect(output).toHaveBeenCalledTimes(1);
    expect(String(output.mock.calls[0][0])).toContain('sink close hook');
  } finally {
    output.mockRestore();
  }
});

for (const factory of ['test', 'frontend'] as const) {
  test(`${factory} logger factory copies numeric sink membership without caller iteration`, async () => {
    let writes = 0;
    const sink: LogSink = {
      write: () => {
        writes++;
      },
    };
    const sinks = [sink];
    Object.defineProperty(sinks, Symbol.iterator, {
      value: () => {
        throw new Error('caller iterator must not select sinks');
      },
    });
    const { logger } =
      factory === 'test'
        ? Logger.createTestOptimizedLogger({ sinks })
        : Logger.createFrontendOptimizedLogger({ sinks, muteConsole: true });
    try {
      logger.info('factory snapshot');
      expect(writes).toBe(1);
      expect(logger.getSinks()).toContain(sink);
    } finally {
      await logger.close();
    }
  });
}

test('a sink promise whose species read throws is a sink error, not a throw from the log call', async () => {
  const output = spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('species read');
  const returned = Promise.resolve();
  let reads = 0;
  // `Promise.resolve()` reads it once and gets `Promise`; observing then reads it again.
  void Object.defineProperty(returned, 'constructor', {
    get() {
      reads++;
      if (reads > 1) {
        throw failure;
      }
      return Promise;
    },
  });
  const written: string[] = [];
  const diagnostics: LoggerDiagnostic[] = [];
  const logger = new Logger({
    callProcessExit: false,
    sinks: [
      { write: (): Promise<void> => returned },
      { write: (entry): void => void written.push(entry.message) },
    ],
  });
  logger.on('diagnostic', (diagnostic) => {
    diagnostics.push(diagnostic as LoggerDiagnostic);
  });
  try {
    expect(() => logger.info('entry')).not.toThrow();
    expect(written).toEqual(['entry']);
    await sleep(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].error).toBe(failure);
  } finally {
    output.mockRestore();
  }
});
