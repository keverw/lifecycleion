/**
 * Test-only helper: more real time for a test on GitHub's macOS runners.
 *
 * Those runners can pause a process for longer than a tight limit allows, so a test that
 * passes everywhere else fails there now and then, for no fault in the code.
 */
const SCALE = process.env.CI && process.platform === 'darwin' ? 10 : 1;

/**
 * `ms`, or ten times that on a macOS CI runner.
 *
 * Wrap every time in a test that is compared with another - the limit, the work that has to
 * fit in it or overrun it, and any assertion on either. Scaling only some of them changes
 * what the test checks. Where a test can wait for an event or control the clock instead,
 * prefer that: it needs no scaling.
 */
export function testMS(ms: number): number {
  return ms * SCALE;
}
