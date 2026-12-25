# Plan: Make the Test Suite Faster, Mostly by Running Files in Parallel

Status: not started. Tooling only, no change to shipped code. Do it after PR #35 has merged, on a new branch from main (for example `chore-parallel-tests`). It can go before any other plan, since every later plan's review rounds run the suite many times.

## What It Is Now

`bun test` runs about 10,500 tests across about 300 files, one file after another in one process. A full local run takes about 8 minutes (477 seconds on the run for PR #35's last commit). CI runs the same suite through `test:ci` (`bun test --bail=5`) on Ubuntu and macOS.

Most of that time is waiting, not computing: lifecycle manager tests wait out timeouts and grace periods, and HTTP client tests wait on real sockets and timers. So the CPU sits mostly idle, and running several files at once should cut the wall time by a large factor.

## What Bun 1.4 Offers

- `--parallel[=N]` runs test files in N worker processes (default: the CPU core count). It implies `--isolate`, so each file gets a fresh global object and leaked handles from one file cannot reach another.
- `--timings=<file>` with `--update-timings` records how long each file takes, and `--parallel` then starts the slowest files first, so one long file does not finish alone at the end.
- `--shard=i/n` splits the files across CI jobs, balanced by the same timings file.
- `--concurrent` runs the tests inside a file at the same time. Not a fit here: most files share one manager or one server across their tests.

## Steps

1. **Measure.** Run `bun test --timings=test-timings.json --update-timings` once and list the 20 slowest files. If a few files dominate, look at why (long fixed sleeps, real timeouts that a smaller budget would still prove) before anything else.
2. **Try `--parallel` locally** at a few worker counts and compare wall time. Run it several times in a row to find tests that only fail under load.
3. **Fix what breaks under parallel runs.** Likely causes:
   - fixed ports, fixed temp file or pipe names, or shared directories that two files use at once. Give each file its own (port 0, a unique temp dir).
   - process-wide state such as signal handlers, `process.exitCode`, or environment variables. Each worker is its own process, so this only matters for files that already relied on running alone, which `--isolate` should surface. A reviewer of PR #35 saw 11 tests that expect console output fail when every test file outside `src/lib/lifecycle-manager/` was passed to `bun test` as an explicit list, and pass when those files ran on their own. The same list in sorted order passed here, so an earlier file may leave a global listener or console spy behind only in some orders.
   - timing assumptions that break when the machine is busy: fixed sleeps that expect a timer to have fired. Gate these on events instead, as the macOS CI fixes already did.
   - the Playwright browser tests, which may need a lower worker count or their own run.

   Known timing-sensitive tests to look at first: the warning-deadline test in `shutdown-deadline-clock.test.ts` (it once answered `timeout` instead of `failed` on a busy reviewer machine, then passed five reruns), and the tightest bounds in `shutdown-retry-scheduling.test.ts` and `shutdown-pass-stalls.test.ts`.

4. **Switch the scripts.** `test` and `test:ci` use `--parallel`, with the timings file committed and refreshed now and then (or regenerated in CI and cached). Keep a plain `bun run test:serial` for debugging a single failure.
5. **CI.** Decide whether one parallel job per OS is enough, or whether `--shard` across jobs is worth it. Check the macOS runner separately, since it has fewer cores and was the source of most timing flakes.
6. **Shorten the slowest tests** found in step 1 where a smaller timeout still proves the same thing.

## Risks

- Parallel runs make timing flakes more likely, since every file competes for the CPU. A flaky suite costs more than a slow one, so any test that fails under load gets fixed before the switch, not retried.
- Test output from several workers interleaves. Check that a failure still names its file and test clearly.
- `--parallel` is new in Bun 1.4, and the repo pins Bun in CI. Check its behavior on the pinned version before relying on it.

## Done When

The full suite passes repeatedly under `--parallel` locally and on both CI runners, `bun run test` uses it, and the wall time is recorded in the pull request.
