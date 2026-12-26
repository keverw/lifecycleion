/**
 * Check the packed package the way an app installs it: every entry in `exports` loads by its
 * package name on Node, from an ES module through `import` and from a CommonJS file through
 * `require()`, and renders text with the dependencies it resolved.
 *
 * Needs a build in `dist`. Run by CI, and before a release is published.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

interface PackageJSON {
  name: string;
  main: string;
  exports: Record<string, Record<string, string>>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
}

const rootDir = path.resolve(__dirname, '..');
const packageJSON = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'),
) as PackageJSON;

function run(command: string, args: string[], cwd: string): string {
  const { status, error, stdout } = spawnSync(command, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
  });

  if (status !== 0) {
    throw error ?? new Error(`${command} ${args.join(' ')} failed`);
  }

  return stdout;
}

// Printed by a fixture that ran to its end, since an entry can exit the process as it loads.
const DONE = 'every check passed';

// What both fixtures run once each has its own `load`. The root is the one entry meant to
// throw, with a message naming the subpaths, so one that fails to resolve does not pass.
const checks = `
const failures = [];

for (const subpath of ${JSON.stringify(Object.keys(packageJSON.exports))}) {
  const name = ${JSON.stringify(packageJSON.name)} + subpath.slice(1);
  let message = '';

  try {
    if (Object.keys(await load(name)).length === 0) {
      message = 'exports nothing';
    }
  } catch (error) {
    message = String(error?.message ?? error);
  }

  const isRoot = subpath === '.';

  if (isRoot ? !message.includes('Import from specific subpaths') : message !== '') {
    failures.push(name + ': ' + (message || 'loaded, and the root should not'));
  }
}

const { errorToString } = await load('${packageJSON.name}/error-to-string');

if (!errorToString(new Error('boom')).includes('| Message | boom')) {
  failures.push('errorToString() did not render an error');
}

const { Logger, ArraySink } = await load('${packageJSON.name}/logger');
const sink = new ArraySink();
const logger = new Logger({ sinks: [sink], callProcessExit: false });
logger.errorObject('failed', new Error('boom'));
await logger.close();

if (!sink.logs[0].message.includes('| Message | boom')) {
  failures.push('errorObject() did not render an error');
}

if (failures.length > 0) {
  console.error(failures.join('\\n'));
  process.exit(1);
}

console.log('${DONE}');
`;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'check-package-'));

try {
  const modules = path.join(directory, 'node_modules');
  const installed = path.join(modules, packageJSON.name);

  fs.mkdirSync(installed, { recursive: true });
  run(
    'bun',
    [
      'pm',
      'pack',
      '--ignore-scripts',
      '--quiet',
      '--filename',
      path.join(directory, 'package.tgz'),
    ],
    rootDir,
  );
  run('tar', ['-xzf', '../../package.tgz', '--strip-components=1'], installed);

  for (const [subpath, conditions] of [
    ['main', { main: packageJSON.main }] as const,
    ...Object.entries(packageJSON.exports),
  ]) {
    for (const file of Object.values(conditions)) {
      if (!fs.existsSync(path.join(installed, file))) {
        throw new Error(`${subpath} names ${file}, which is not packed`);
      }
    }
  }

  // Only what the package declares, so an import of anything else fails here too.
  for (const name of Object.keys({
    ...packageJSON.dependencies,
    ...packageJSON.peerDependencies,
  })) {
    fs.symlinkSync(
      path.join(rootDir, 'node_modules', name),
      path.join(modules, name),
    );
  }

  fs.writeFileSync(
    path.join(directory, 'import.mjs'),
    `const load = (name) => import(name);\n${checks}`,
  );
  fs.writeFileSync(
    path.join(directory, 'require.cjs'),
    `const load = (name) => require(name);\n(async () => {${checks}})();`,
  );

  for (const fixture of ['import.mjs', 'require.cjs']) {
    if (!run('node', [fixture], directory).includes(DONE)) {
      throw new Error(`${fixture} ended before its checks did`);
    }

    console.log(
      `${fixture}: ${Object.keys(packageJSON.exports).length} entry points checked`,
    );
  }
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
