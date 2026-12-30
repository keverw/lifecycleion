/**
 * Test-only helper: more real time for a test on GitHub's macOS runners.
 *
 * Those runners can pause a process for longer than a tight limit allows, so a test that
 * passes everywhere else fails there now and then, for no fault in the code.
 */
const SCALE =
  process.env.CI === 'true' && process.platform === 'darwin' ? 10 : 1;

/**
 * `ms`, or ten times that on a macOS CI runner.
 *
 * Wrap a test's time limit, and any time that has to stay shorter or longer than it: the
 * work that must fit in it or overrun it, and any assertion on either. Scaling only some of
 * them changes what the test checks. A short wait that only lets earlier work finish needs
 * no scaling, nor does a limit of several seconds on a process that should exit at once.
 * A test that waits for an event or controls the clock needs none either: prefer those.
 */
export function testMS(ms: number): number {
  return ms * SCALE;
}
