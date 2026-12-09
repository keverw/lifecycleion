import { expect, test } from 'bun:test';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MockAdapter } from '../adapters/mock-adapter';
import type { MockFormData } from '../adapters/mock-adapter';
import { NodeAdapter } from '../adapters/node-adapter';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('a global that only shares the name Bun is not Bun', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'not-bun-'));
  try {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(
          new URL('../../internal/is-bun-runtime.ts', import.meta.url),
        ),
      ],
      target: 'node',
      format: 'esm',
    });
    expect(build.success).toBe(true);
    await writeFile(
      join(directory, 'is-bun-runtime.mjs'),
      await build.outputs[0].text(),
    );
    const fixture = join(directory, 'fixture.mjs');
    await writeFile(
      fixture,
      `
        globalThis.Bun = {};
        const { isBunRuntime } = await import('./is-bun-runtime.mjs');
        process.exit(isBunRuntime === false ? 0 : 1);
      `,
    );
    const child = spawnSync('node', [fixture], {
      encoding: 'utf8',
      timeout: 8000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test('the client loads where process has no versions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'no-process-versions-'));
  try {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL('../http-client.ts', import.meta.url)),
      ],
      target: 'node',
      format: 'esm',
    });
    expect(build.success).toBe(true);
    await writeFile(
      join(directory, 'http-client.mjs'),
      await build.outputs[0].text(),
    );
    const fixture = join(directory, 'fixture.mjs');
    await writeFile(
      fixture,
      `
        const real = process;
        globalThis.process = { env: {} };
        const { HTTPClient } = await import('./http-client.mjs');
        globalThis.process = real;
        real.exit(typeof HTTPClient === 'function' ? 0 : 1);
      `,
    );
    const child = spawnSync('node', [fixture], {
      encoding: 'utf8',
      timeout: 8000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test('on Node, a file part is sent under the last segment of its name, through the client or an adapter driven directly, and a File subclass is renamed by the bytes it holds', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'file-part-name-'));
  try {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL('../http-client.ts', import.meta.url)),
        fileURLToPath(new URL('../adapters/node-adapter.ts', import.meta.url)),
        fileURLToPath(new URL('../adapters/fetch-adapter.ts', import.meta.url)),
      ],
      target: 'node',
      format: 'esm',
    });
    expect(build.success).toBe(true);
    for (const output of build.outputs) {
      await writeFile(
        join(directory, output.path.split('/').pop() as string),
        await output.text(),
      );
    }
    const fixture = join(directory, 'fixture.mjs');
    await writeFile(
      fixture,
      `
        import assert from 'node:assert/strict';
        import http from 'node:http';
        import { HTTPClient } from './http-client.js';
        import { NodeAdapter } from './node-adapter.js';
        import { FetchAdapter } from './fetch-adapter.js';

        class Lazy extends File {
          exists() {
            return true;
          }
          get size() {
            return 8;
          }
          stream() {
            return new Blob(['OVERRIDE']).stream();
          }
        }

        const server = http.createServer((request, response) => {
          const chunks = [];
          request.on('data', (chunk) => chunks.push(chunk));
          request.on('end', () => {
            response.setHeader('content-type', 'text/plain');
            response.end(Buffer.concat(chunks).toString('latin1'));
          });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

        const form = new FormData();
        form.append('upload', new Lazy(['x'], 'b.txt'));
        form.append('nested', new File(['y'], 'reports/2024/q1.csv'));
        form.append('lazyNested', new Lazy(['z'], 'deep/c.txt'));
        const origin = 'http://127.0.0.1:' + server.address().port;

        const client = new HTTPClient({
          adapter: new NodeAdapter(),
          baseURL: 'http://127.0.0.1:' + server.address().port,
        });
        const answer = await client.post('/').formData(form).send();
        // Node's own fetch, through the client and driven directly.
        const fetched = await new HTTPClient({
          adapter: new FetchAdapter(),
          baseURL: origin,
        })
          .post('/')
          .formData(form)
          .send();
        const direct = await new FetchAdapter().send({
          requestURL: origin + '/',
          method: 'POST',
          headers: {},
          body: form,
        });
        server.close();

        for (const text of [
          fetched.body,
          new TextDecoder().decode(direct.body),
        ]) {
          assert.ok(text.includes('filename="q1.csv"'), text);
          assert.ok(!text.includes('reports/'), text);
          // Renamed by the bytes it holds, not its own size or stream().
          assert.ok(text.includes('filename="c.txt"'), text);
          assert.ok(/filename="c.txt"[^]*?\\r\\n\\r\\nz\\r\\n/.test(text), text);
        }
        assert.equal(fetched.status, 200);
        assert.equal(answer.status, 200);
        assert.ok(answer.body.includes('filename="b.txt"'), answer.body);
        assert.ok(answer.body.includes('OVERRIDE'), answer.body);
        assert.ok(answer.body.includes('filename="q1.csv"'), answer.body);
        assert.ok(!answer.body.includes('reports/'), answer.body);
        assert.ok(/filename="c.txt"[^]*?\\r\\n\\r\\nz\\r\\n/.test(answer.body), answer.body);

        // A file's own getters are read only once the request is neither refused nor
        // cancelled: the abort reason and the method refusal come first.
        class Unnamed extends File {
          get name() {
            throw new Error('name unreadable');
          }
        }
        const unnamed = new FormData();
        unnamed.append('upload', new Unnamed(['x'], 'x.txt'));
        const stopped = new AbortController();
        stopped.abort('stopped');
        await assert.rejects(
          new FetchAdapter().send({
            requestURL: origin + '/',
            method: 'POST',
            headers: {},
            body: unnamed,
            signal: stopped.signal,
          }),
          (reason) => reason === 'stopped',
        );
        await assert.rejects(
          new FetchAdapter().send({
            requestURL: origin + '/',
            method: 'GET',
            headers: {},
            body: unnamed,
          }),
          (error) => /GET/.test(error.message) && !/name unreadable/.test(error.message),
        );
        await assert.rejects(
          new FetchAdapter().send({
            requestURL: origin + '/',
            method: 'POST',
            headers: {},
            body: unnamed,
          }),
          /name unreadable/,
        );

        // Through the client to a custom adapter: refused once, before the adapter runs.
        let customCalls = 0;
        let customAttempts = 0;
        const customBuilder = new HTTPClient({
          adapter: {
            getType: () => 'fetch',
            send: async () => {
              customCalls++;
              return { status: 204, headers: {}, body: null };
            },
          },
          baseURL: origin,
          retryPolicy: { strategy: 'fixed', maxRetryAttempts: 2, delayMS: 1 },
        })
          .put('/')
          .formData(unnamed)
          .onAttemptEnd(() => {
            customAttempts++;
          });
        const custom = await customBuilder.send();
        assert.equal(customCalls, 0);
        assert.equal(customAttempts, 1);
        assert.equal(custom.isFailed, true);
        assert.equal(customBuilder.error?.code, 'adapter_error', String(customBuilder.error));

        // Through the client to a built-in adapter, which names the files itself once its
        // own checks have passed: a cancel from the 0% callback is still a cancel, and a
        // blocked port is still refused as one.
        const fetchClient = new HTTPClient({ adapter: new FetchAdapter(), baseURL: origin });
        const cancelled = fetchClient.post('/').formData(unnamed);
        cancelled.onUploadProgress((event) => {
          if (event.progress === 0) {
            cancelled.cancel();
          }
        });
        await cancelled.send();
        assert.equal(cancelled.error?.code, 'cancelled', String(cancelled.error));
        const blocked = new HTTPClient({
          adapter: new FetchAdapter(),
          baseURL: 'http://127.0.0.1:6000',
        })
          .post('/')
          .formData(unnamed);
        await blocked.send();
        assert.match(String(blocked.error?.cause ?? blocked.error), /port/i);
        assert.doesNotMatch(String(blocked.error?.cause ?? blocked.error), /name unreadable/);

        // A redirect hop whose form a custom adapter is never handed is reported unsent.
        const hops = [];
        const redirecting = new HTTPClient({
          adapter: {
            getType: () => 'fetch',
            send: async (request) => {
              hops.push(new URL(request.requestURL).pathname);
              return {
                status: 307,
                headers: { location: origin + '/next' },
                body: null,
              };
            },
          },
          baseURL: origin,
          followRedirects: true,
          maxRedirects: 3,
        });
        redirecting.addRequestInterceptor(
          (request) => ({ ...request, body: unnamed }),
          { phases: ['redirect'] },
        );
        const redirected = await redirecting.post('/start').text('x').send();
        assert.deepEqual(hops, ['/start']);
        assert.equal(redirected.wasRedirectFollowed, false);
        assert.equal(redirected.detectedRedirectURL, origin + '/next');

        // NodeAdapter prepares a form after its 0% callback and before the first write,
        // when Node sends the headers: a hop whose form it cannot prepare, or that is
        // cancelled from that callback or while its form is prepared, is reported
        // unsent, and never reaches the server.
        const nodePaths = [];
        const redirectServer = http.createServer((request, response) => {
          nodePaths.push(request.url);
          request.resume();
          response.statusCode = 307;
          response.setHeader('location', '/next');
          response.end();
        });
        await new Promise((resolve) =>
          redirectServer.listen(0, '127.0.0.1', resolve),
        );
        const redirectOrigin =
          'http://127.0.0.1:' + redirectServer.address().port;
        let cancelHop = () => {};
        class Cancelling extends File {
          get name() {
            cancelHop();
            return 'x.txt';
          }
        }
        const cancelling = new FormData();
        cancelling.append('upload', new Cancelling(['x'], 'x.txt'));
        const plain = new FormData();
        plain.append('field', 'value');
        // [label, the hop's body, the hop's progress that cancels it, the error code]
        for (const [label, hopBody, cancelsAt, code] of [
          ['form cannot be prepared', unnamed, undefined, 'adapter_error'],
          ['getter cancels', cancelling, undefined, 'cancelled'],
          ['0% callback cancels', plain, 0, 'cancelled'],
          ['bodiless 100% callback cancels', null, 1, 'cancelled'],
          ['empty body 100% callback cancels', '', 1, 'cancelled'],
        ]) {
          nodePaths.length = 0;
          const nodeRedirecting = new HTTPClient({
            adapter: new NodeAdapter(),
            baseURL: redirectOrigin,
            followRedirects: true,
            maxRedirects: 3,
          });
          nodeRedirecting.addRequestInterceptor(
            (request) => ({ ...request, body: hopBody }),
            { phases: ['redirect'] },
          );
          const builder = nodeRedirecting.post('/start').text('x');
          cancelHop = () => builder.cancel();
          const seen = { 0: 0, 1: 0 };
          builder.onUploadProgress((event) => {
            if (event.progress in seen && ++seen[event.progress] === 2) {
              if (event.progress === cancelsAt) {
                builder.cancel();
              }
            }
          });
          const nodeRedirected = await builder.send();
          assert.equal(builder.error?.code, code, label);
          assert.deepEqual(nodePaths, ['/start'], label);
          assert.equal(nodeRedirected.wasRedirectFollowed, false, label);
          assert.equal(
            nodeRedirected.detectedRedirectURL,
            redirectOrigin + '/next',
            label,
          );
        }
        cancelHop = () => {};
        redirectServer.close();
        process.exit(0);
      `,
    );
    const child = spawnSync('node', [fixture], {
      encoding: 'utf8',
      timeout: 8000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test('on Node, a stand-in Bun global with a version does not change how a form is renamed, a cancel while MockAdapter sizes a form is the cancel, and a form is sized as it is sent before its filenames are read back for the route', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bun-stand-in-'));
  try {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL('../adapters/fetch-adapter.ts', import.meta.url)),
        fileURLToPath(new URL('../adapters/mock-adapter.ts', import.meta.url)),
      ],
      target: 'node',
      format: 'esm',
    });
    expect(build.success).toBe(true);
    for (const output of build.outputs) {
      await writeFile(
        join(directory, output.path.split('/').pop() as string),
        await output.text(),
      );
    }
    const fixture = join(directory, 'fixture.mjs');
    await writeFile(
      fixture,
      `
        import assert from 'node:assert/strict';
        import http from 'node:http';

        globalThis.Bun = { version: '1.0.0' };
        const { FetchAdapter } = await import('./fetch-adapter.js');
        const { MockAdapter } = await import('./mock-adapter.js');

        const server = http.createServer((request, response) => {
          const chunks = [];
          request.on('data', (chunk) => chunks.push(chunk));
          request.on('end', () => {
            response.end(Buffer.concat(chunks).toString('latin1'));
          });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const form = new FormData();
        form.append('nested', new File(['y'], 'reports/2024/q1.csv'));
        const answer = await new FetchAdapter().send({
          requestURL: 'http://127.0.0.1:' + server.address().port + '/',
          method: 'POST',
          headers: {},
          body: form,
        });
        server.close();
        const text = new TextDecoder().decode(answer.body);
        assert.equal(answer.status, 200);
        assert.ok(text.includes('filename="q1.csv"'), text);
        assert.equal(form.get('nested').name, 'reports/2024/q1.csv');

        // MockAdapter sizes a form after reading it: a size getter that cancels and
        // then throws ends the request as the cancel, with no route run.
        const controller = new AbortController();
        class Unsized extends File {
          get size() {
            controller.abort();
            throw new Error('size unreadable');
          }
        }
        const mock = new MockAdapter();
        let runs = 0;
        mock.routes.post('/upload', () => {
          runs++;
          return { status: 200 };
        });
        const unsized = new FormData();
        unsized.append('upload', new Unsized(['x'], 'x.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/upload',
            method: 'POST',
            headers: {},
            body: unsized,
            signal: controller.signal,
          }),
          (error) => error.name === 'AbortError',
        );
        assert.equal(runs, 0);

        // Read back for the route (its \`%0A\` decoded), a file is renamed only once the
        // form as sent - the subclass, whose size NodeAdapter's writer reads - is sized.
        class Sizeless extends File {
          get size() {
            throw new Error('size unreadable');
          }
        }
        const sizeless = new FormData();
        sizeless.append('upload', new Sizeless(['x'], 'r%0As.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/upload',
            method: 'POST',
            headers: {},
            body: sizeless,
          }),
        );
        assert.equal(runs, 0);

        // The route's form is made from what measuring the form read: a \`lastModified\`
        // getter, which nothing sends, is not read, and one that throws refuses nothing,
        // as NodeAdapter sends such a file.
        let modifiedReads = 0;
        class ThrowsModified extends File {
          get lastModified() {
            modifiedReads++;
            throw new Error('lastModified unreadable');
          }
        }
        let routedName;
        mock.routes.post('/named', (req) => {
          routedName = req.body.files.upload.name;
          return { status: 200 };
        });
        const modified = new FormData();
        modified.append('upload', new ThrowsModified(['x'], '%22.txt'));
        const modifiedAnswer = await mock.send({
          requestURL: '/named',
          method: 'POST',
          headers: {},
          body: modified,
        });
        assert.equal(modifiedAnswer.status, 200);
        assert.equal(modifiedReads, 0);
        assert.equal(routedName, '".txt');

        // Under the Content-Type it was sent with, as Node's parser gives it.
        let routedType;
        mock.routes.post('/typed', (req) => {
          routedType = req.body.files.upload.type;
          return { status: 200 };
        });
        const untyped = new FormData();
        untyped.append('upload', new File(['x'], 'x.bin'));
        await mock.send({
          requestURL: '/typed',
          method: 'POST',
          headers: {},
          body: untyped,
        });
        assert.equal(routedType, 'application/octet-stream');
        const spaced = new FormData();
        spaced.append(
          'upload',
          new File(['x'], 'x.txt', { type: '  text/plain  ' }),
        );
        await mock.send({
          requestURL: '/typed',
          method: 'POST',
          headers: {},
          body: spaced,
        });
        assert.equal(routedType, 'text/plain');

        // Stamped when it is read, as Node's parser stamps it: a part carries no
        // modification time.
        let routedModified;
        mock.routes.post('/stamped', (req) => {
          routedModified = req.body.files.upload.lastModified;
          return { status: 200 };
        });
        const stamped = new FormData();
        stamped.append('upload', new File(['x'], 's.txt', { lastModified: 5 }));
        await mock.send({
          requestURL: '/stamped',
          method: 'POST',
          headers: {},
          body: stamped,
        });
        assert.ok(routedModified > 5, String(routedModified));

        // Refused where its bytes are not the size it was measured at, as NodeAdapter's
        // writer refuses it, rather than delivered under a Content-Length it does not fit.
        class Oversized extends File {
          get size() {
            return 100;
          }
        }
        const oversized = new FormData();
        oversized.append('upload', new Oversized(['x'], 'o.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/stamped',
            method: 'POST',
            headers: {},
            body: oversized,
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true &&
            /did not match its Content-Length/.test(error.message),
        );
        // One with a stream() of its own is sent as what that produces, as NodeAdapter
        // sends it: the route is handed those bytes, held to the size it reported.
        let routedText;
        mock.routes.post('/generated', async (req) => {
          routedText = await req.body.files.upload.text();
          return { status: 200 };
        });
        const generatedFile = (text, size) => {
          class Generated extends File {
            get size() {
              return size;
            }
            stream() {
              return new Blob([text]).stream();
            }
          }
          const form = new FormData();
          form.append('upload', new Generated([], 'g.txt'));
          return form;
        };
        const generatedAnswer = await mock.send({
          requestURL: '/generated',
          method: 'POST',
          headers: {},
          body: generatedFile('hello', 5),
        });
        assert.equal(generatedAnswer.status, 200);
        assert.equal(routedText, 'hello');
        for (const [text, size] of [
          ['hey', 5],
          ['hello world', 5],
        ]) {
          await assert.rejects(
            mock.send({
              requestURL: '/generated',
              method: 'POST',
              headers: {},
              body: generatedFile(text, size),
            }),
            (error) =>
              error._lifecycleion_non_retryable_http_adapter_error === true &&
              /did not match its Content-Length/.test(error.message),
          );
        }
        // A cancel ends a stream that never finishes.
        class Endless extends File {
          get size() {
            return 5;
          }
          stream() {
            return new ReadableStream({ pull() {} });
          }
        }
        const endless = new FormData();
        endless.append('upload', new Endless([], 'e.txt'));
        const endlessController = new AbortController();
        setTimeout(() => endlessController.abort(), 20);
        await assert.rejects(
          mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: endless,
            signal: endlessController.signal,
          }),
          (error) => error.name === 'AbortError',
        );
        // As does a timer, for a stream that always has another empty chunk ready.
        class AlwaysReady extends File {
          get size() {
            return 5;
          }
          stream() {
            return new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(0));
              },
            });
          }
        }
        const alwaysReady = new FormData();
        alwaysReady.append('upload', new AlwaysReady([], 'a.txt'));
        const readyController = new AbortController();
        setTimeout(() => readyController.abort(), 1);
        await assert.rejects(
          mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: alwaysReady,
            signal: readyController.signal,
          }),
          (error) => error.name === 'AbortError',
        );
        // Every file is read as NodeAdapter's writer reads it, before the route runs: one
        // on disk changed since it was opened fails as it would on the wire.
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const diskPath = path.join(
          fs.mkdtempSync(path.join(os.tmpdir(), 'mock-disk-')),
          'upload.txt',
        );
        fs.writeFileSync(diskPath, 'hello');
        const onDisk = await fs.openAsBlob(diskPath);
        await new Promise((resolve) => setTimeout(resolve, 20));
        fs.writeFileSync(diskPath, 'changed!');
        const diskForm = new FormData();
        diskForm.append('upload', onDisk, 'upload.txt');
        let diskRuns = 0;
        mock.routes.post('/disk', () => {
          diskRuns++;
          return { status: 200 };
        });
        await assert.rejects(
          mock.send({
            requestURL: '/disk',
            method: 'POST',
            headers: {},
            body: diskForm,
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true,
        );
        assert.equal(diskRuns, 0);
        // And lets go of the stream it read, so the same one can be read again.
        const shared = new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
        class SharedStream extends File {
          stream() {
            return shared;
          }
        }
        for (let send = 0; send < 2; send++) {
          const sharedForm = new FormData();
          sharedForm.append('upload', new SharedStream([], 's.txt'));
          const sharedAnswer = await mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: sharedForm,
          });
          assert.equal(sharedAnswer.status, 200);
        }
        // A file with no stream() - jsdom's File has none - is handed over unread.
        class Streamless extends File {
          get stream() {
            return undefined;
          }
        }
        const streamless = new FormData();
        streamless.append('upload', new Streamless(['held'], 'n.txt'));
        const streamlessAnswer = await mock.send({
          requestURL: '/generated',
          method: 'POST',
          headers: {},
          body: streamless,
        });
        assert.equal(streamlessAnswer.status, 200);
        assert.equal(routedText, 'held');
        // A stream there that is not a function fails the upload, as NodeAdapter's does.
        class NullStream extends File {
          get stream() {
            return null;
          }
        }
        const nullStream = new FormData();
        nullStream.append('upload', new NullStream(['held'], 'z.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: nullStream,
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true &&
            /stream that is not a function/.test(error.message),
        );
        // A stream getter that throws - an attachment gone missing - fails the upload.
        class Missing extends File {
          get stream() {
            throw new Error('attachment missing');
          }
        }
        const missing = new FormData();
        missing.append('upload', new Missing(['held'], 'm.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: missing,
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true &&
            /attachment missing/.test(error.message),
        );
        // Only Uint8Array chunks, as NodeAdapter's writer takes them.
        class Wide extends File {
          get size() {
            return 2;
          }
          stream() {
            return new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint16Array([1]));
                controller.close();
              },
            });
          }
        }
        const wide = new FormData();
        wide.append('upload', new Wide([], 'w.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/generated',
            method: 'POST',
            headers: {},
            body: wide,
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true &&
            /not a Uint8Array/.test(error.message),
        );


        // A file whose bytes the route's copy cannot read - a Proxy over a File that
        // hides the File's internal symbols, which NodeAdapter still sends through its
        // public members - is read only for a route that runs: a missing route
        // and a malformed path answer as for any form, and a route that runs refuses it
        // as the form's mistake, not retried.
        const proxiedForm = () => {
          const form = new FormData();
          form.append(
            'upload',
            new Proxy(new File(['x'], 'p.txt'), {
              get(target, key) {
                if (typeof key === 'symbol' && key !== Symbol.toStringTag) {
                  return undefined;
                }
                const value = Reflect.get(target, key);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          );
          return form;
        };
        for (const [requestURL, status] of [
          ['/missing', 404],
          ['/%E0%A4%A', 400],
        ]) {
          const answer = await mock.send({
            requestURL,
            method: 'POST',
            headers: {},
            body: proxiedForm(),
          });
          assert.equal(answer.status, status);
        }
        await assert.rejects(
          mock.send({
            requestURL: '/typed',
            method: 'POST',
            headers: {},
            body: proxiedForm(),
          }),
          (error) =>
            error._lifecycleion_non_retryable_http_adapter_error === true,
        );

        // Read back under the name it was sent by: a name the upload callback writes
        // afterwards is not read, whether or not the name needed renaming, and whether
        // the route matched before the callback or the callback registered it.
        class Renamable extends File {
          name = 'r%22.txt';
        }
        const renamable = new Renamable(['x'], 'r%22.txt');
        const named = new FormData();
        named.append('upload', renamable);
        await mock.send({
          requestURL: '/named',
          method: 'POST',
          headers: {},
          body: named,
          onUploadProgress: () => {
            renamable.name = 'a-longer-name.txt';
          },
        });
        assert.equal(routedName, 'r".txt');

        class Plain extends File {
          name = 'plain.txt';
        }
        const plain = new Plain(['x'], 'plain.txt');
        const plainForm = new FormData();
        plainForm.append('upload', plain);
        await mock.send({
          requestURL: '/named',
          method: 'POST',
          headers: {},
          body: plainForm,
          onUploadProgress: () => {
            plain.name = 'a/longer/name.txt';
          },
        });
        assert.equal(routedName, 'plain.txt');

        const late = new Plain(['x'], 'plain.txt');
        const lateForm = new FormData();
        lateForm.append('upload', late);
        let lateName;
        const lateAnswer = await mock.send({
          requestURL: '/late',
          method: 'POST',
          headers: {},
          body: lateForm,
          onUploadProgress: (event) => {
            if (event.progress === 0) {
              late.name = 'much-longer.txt';
              mock.routes.post('/late', (req) => {
                lateName = req.body.files.upload.name;
                return { status: 201 };
              });
            }
          },
        });
        assert.equal(lateAnswer.status, 201);
        assert.equal(lateName, 'plain.txt');

        // A cancel made while the form is measured ends the request, and no getter of
        // the file is read for the route.
        const sizeController = new AbortController();
        let renameReads = 0;
        class CancelsWhenSized extends File {
          get size() {
            sizeController.abort();
            return 1;
          }
          get lastModified() {
            renameReads++;
            return 0;
          }
        }
        const sizing = new FormData();
        sizing.append('upload', new CancelsWhenSized(['x'], '%22.txt'));
        await assert.rejects(
          mock.send({
            requestURL: '/upload',
            method: 'POST',
            headers: {},
            body: sizing,
            signal: sizeController.signal,
          }),
          (error) => error.name === 'AbortError',
        );
        assert.equal(renameReads, 0);
        assert.equal(runs, 0);

        // Copying a file for the route reads it through its own members: a Proxy whose
        // trap cancels the request, or clears the routes, while it is copied is heard
        // before the route runs.
        let copiedRuns = 0;
        // Measuring the form reads no symbol through the Proxy; copying it does.
        const trapForm = (onCopy) => {
          let isArmed = true;
          const form = new FormData();
          form.append(
            'upload',
            new Proxy(new File(['x'], 'c.txt'), {
              get(target, key) {
                if (isArmed && typeof key === 'symbol') {
                  isArmed = false;
                  onCopy();
                }
                const value = Reflect.get(target, key);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            }),
          );
          return form;
        };
        const copyController = new AbortController();
        const cancelling = trapForm(() => copyController.abort());
        mock.routes.post('/copied', () => {
          copiedRuns++;
          return { status: 201 };
        });
        await assert.rejects(
          mock.send({
            requestURL: '/copied',
            method: 'POST',
            headers: {},
            body: cancelling,
            signal: copyController.signal,
          }),
          (error) => error.name === 'AbortError',
        );
        assert.equal(copiedRuns, 0);
        const clearing = trapForm(() => mock.routes.clear());
        const cleared = await mock.send({
          requestURL: '/copied',
          method: 'POST',
          headers: {},
          body: clearing,
        });
        assert.equal(cleared.status, 404);
        assert.equal(copiedRuns, 0);
        // Nor is a copy that fails refused once it cleared the routes: the request finds
        // none, as any request would.
        mock.routes.post('/copied', () => {
          copiedRuns++;
          return { status: 201 };
        });
        const hiding = new FormData();
        hiding.append(
          'upload',
          new Proxy(new File(['x'], 'h.txt'), {
            get(target, key) {
              if (typeof key === 'symbol' && key !== Symbol.toStringTag) {
                mock.routes.clear();
                return undefined;
              }
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        );
        const hidden = await mock.send({
          requestURL: '/copied',
          method: 'POST',
          headers: {},
          body: hiding,
        });
        assert.equal(hidden.status, 404);
        assert.equal(copiedRuns, 0);
        // One decision after a copy that failed: the signal is read and the route looked
        // up once, so a route a signal's getter registers on a later read never runs
        // without the form's files.
        let readsAfterCopy = -1;
        const watched = new AbortController().signal;
        Object.defineProperty(watched, 'aborted', {
          get() {
            if (readsAfterCopy >= 0) {
              readsAfterCopy++;
              if (readsAfterCopy === 2) {
                mock.routes.post('/copied', () => {
                  copiedRuns++;
                  return { status: 201 };
                });
              }
            }
            return false;
          },
        });
        mock.routes.post('/copied', () => {
          copiedRuns++;
          return { status: 201 };
        });
        const replaced = new FormData();
        replaced.append(
          'upload',
          new Proxy(new File(['x'], 'r.txt'), {
            get(target, key) {
              if (typeof key === 'symbol' && key !== Symbol.toStringTag) {
                mock.routes.clear();
                readsAfterCopy = 0;
                return undefined;
              }
              const value = Reflect.get(target, key);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          }),
        );
        const replacedAnswer = await mock.send({
          requestURL: '/copied',
          method: 'POST',
          headers: {},
          body: replaced,
          signal: watched,
        });
        assert.equal(replacedAnswer.status, 404);
        assert.equal(copiedRuns, 0);
        process.exit(0);
      `,
    );
    const child = spawnSync('node', [fixture], {
      encoding: 'utf8',
      timeout: 8000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test.each([
  ['reports', true],
  ['hides', false],
])(
  "on Node, where a form's entries hand out the caller's own File, a new File of its bytes renames it, and a form %s the filename a file is appended under, the file is sent under the name it is sent by, and handed to MockAdapter's routes under it where the form reports it",
  async (_label, isAppendedFilenameReported) => {
    const directory = await mkdtemp(join(tmpdir(), 'form-naming-'));
    try {
      const build = await Bun.build({
        entrypoints: [
          fileURLToPath(new URL('./form-entries.ts', import.meta.url)),
          fileURLToPath(
            new URL('../adapters/fetch-adapter.ts', import.meta.url),
          ),
          fileURLToPath(
            new URL('../adapters/mock-adapter.ts', import.meta.url),
          ),
        ],
        target: 'node',
        format: 'esm',
      });
      expect(build.success).toBe(true);
      for (const output of build.outputs) {
        await writeFile(
          join(directory, output.path.split('/').pop() as string),
          await output.text(),
        );
      }
      const fixture = join(directory, 'fixture.mjs');
      await writeFile(
        fixture,
        `
        import assert from 'node:assert/strict';
        import http from 'node:http';

        // As Bun's forms do once https://github.com/oven-sh/bun/pull/44833 ships: a file
        // appended without a filename is handed out as itself. One appended under a
        // filename is handed out as Node's new File of that name where the form reports
        // it, and as itself where it does not.
        const isAppendedFilenameReported = ${String(isAppendedFilenameReported)};
        const appended = new WeakMap();
        const { append, entries } = FormData.prototype;
        FormData.prototype.append = function (key, value, ...filename) {
          const list = appended.get(this) ?? [];
          appended.set(this, list);
          list.push(
            filename.length === 0 || !isAppendedFilenameReported ? value : undefined,
          );
          Reflect.apply(append, this, [key, value, ...filename]);
        };
        FormData.prototype.entries = function* () {
          const list = appended.get(this) ?? [];
          let index = 0;
          for (const [key, value] of entries.call(this)) {
            yield [key, typeof value === 'string' ? value : (list[index] ?? value)];
            index++;
          }
        };
        FormData.prototype.get = function (key) {
          for (const [entryKey, value] of FormData.prototype.entries.call(this)) {
            if (entryKey === key) {
              return value;
            }
          }
          return null;
        };

        // As Bun's files do before https://github.com/oven-sh/bun/pull/45401: a File made of
        // a slice of another renames that one too.
        const slicedFrom = new WeakMap();
        const { slice } = Blob.prototype;
        Blob.prototype.slice = function (...args) {
          const part = Reflect.apply(slice, this, args);
          if (this instanceof NativeFile) {
            slicedFrom.set(part, this);
          }
          return part;
        };
        const NativeFile = File;
        globalThis.File = class File extends NativeFile {
          static [Symbol.hasInstance](value) {
            return value instanceof NativeFile;
          }
          constructor(parts, name, options) {
            super(parts, name, options);
            const source = parts.length === 1 ? slicedFrom.get(parts[0]) : undefined;
            if (source !== undefined) {
              Object.defineProperty(source, 'name', { value: name, configurable: true });
            }
          }
        };

        const { formNaming } = await import('./form-entries.js');
        const { FetchAdapter } = await import('./fetch-adapter.js');
        const { MockAdapter } = await import('./mock-adapter.js');
        assert.deepEqual(formNaming(), {
          renaming: 'none',
          isAppendedFilenameReported,
        });

        const original = new NativeFile(['x'], 'dir/x.txt');
        const form = new FormData();
        form.append('upload', original);

        const server = http.createServer((request, response) => {
          const chunks = [];
          request.on('data', (chunk) => chunks.push(chunk));
          request.on('end', () => {
            response.end(Buffer.concat(chunks).toString('latin1'));
          });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const answer = await new FetchAdapter().send({
          requestURL: 'http://127.0.0.1:' + server.address().port + '/',
          method: 'POST',
          headers: {},
          body: form,
        });
        server.close();
        const text = new TextDecoder().decode(answer.body);
        assert.equal(answer.status, 200);
        assert.ok(text.includes('filename="x.txt"'), text);
        assert.ok(!text.includes('dir/'), text);

        const mock = new MockAdapter();
        let routeName;
        mock.routes.post('/upload', (request) => {
          routeName = request.body.files.upload.name;
          return { status: 200 };
        });
        await mock.send({
          requestURL: '/upload',
          method: 'POST',
          headers: {},
          body: form,
        });
        // Where the form hides it, nothing renames the file without renaming the
        // caller's, so the route is handed the caller's own.
        assert.equal(
          routeName,
          isAppendedFilenameReported ? 'x.txt' : 'dir/x.txt',
        );

        assert.equal(original.name, 'dir/x.txt');
        assert.equal(form.get('upload').name, 'dir/x.txt');
        process.exit(0);
      `,
      );
      const child = spawnSync('node', [fixture], {
        encoding: 'utf8',
        timeout: 8000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stderr).toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test('on Node, NodeAdapter loads and sends in a vm context with no AbortSignal, and hears a cancel from a host signal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'no-abort-signal-'));
  try {
    const build = await Bun.build({
      entrypoints: [
        fileURLToPath(new URL('../adapters/node-adapter.ts', import.meta.url)),
      ],
      target: 'node',
      format: 'cjs',
    });
    expect(build.success).toBe(true);
    await writeFile(
      join(directory, 'node-adapter.cjs'),
      await build.outputs[0].text(),
    );
    const fixture = join(directory, 'fixture.cjs');
    await writeFile(
      fixture,
      `
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const http = require('node:http');
        const path = require('node:path');
        const vm = require('node:vm');

        const total = 512 * 1024;
        let received = 0;
        let resolveClosed;
        const closed = new Promise((resolve) => { resolveClosed = resolve; });
        let isHeldReleased = false;
        let resolveHeldArrived;
        const heldArrived = new Promise((resolve) => { resolveHeldArrived = resolve; });
        const server = http.createServer((request, response) => {
          if (request.url === '/held') {
            // Answered only after a while: a cancel heard sooner rejects first.
            resolveHeldArrived();
            setTimeout(() => {
              isHeldReleased = true;
              response.end('late');
            }, 3000);
            return;
          }
          if (request.url !== '/upload') {
            response.end('ok');
            return;
          }
          // Answered only once the whole body is in, so an upload the cancel did not
          // stop resolves, and fails the assertions below rather than waiting.
          request.on('data', (chunk) => { received += chunk.length; });
          request.on('end', () => response.end());
          request.on('close', resolveClosed);
        });
        server.listen(0, '127.0.0.1', async () => {
          const module = { exports: {} };
          // The web globals the module needs, without AbortSignal or AbortController.
          const context = vm.createContext({
            require, module, exports: module.exports, console, process, Buffer,
            setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
            clearImmediate, queueMicrotask, performance, structuredClone, URL,
            URLSearchParams, TextEncoder, TextDecoder, Blob, File, FormData, Headers,
            ReadableStream, WritableStream, TransformStream, DOMException, EventTarget,
            Event,
          });
          vm.runInContext(
            fs.readFileSync(path.join(__dirname, 'node-adapter.cjs'), 'utf8'),
            context,
          );
          const answer = await new module.exports.NodeAdapter().send({
            requestURL: 'http://127.0.0.1:' + server.address().port + '/',
            method: 'GET',
            headers: {},
          });
          assert.equal(answer.status, 200);

          // A signal from the host, whose AbortSignal the context does not have.
          const controller = new AbortController();
          let loadedAtCancel;
          const outcome = await new module.exports.NodeAdapter()
            .send({
              requestURL: 'http://127.0.0.1:' + server.address().port + '/upload',
              method: 'POST',
              headers: {},
              body: new Uint8Array(total),
              signal: controller.signal,
              onUploadProgress: (event) => {
                if (event.progress > 0 && loadedAtCancel === undefined) {
                  loadedAtCancel = event.loaded;
                  controller.abort();
                }
              },
            })
            .then(() => 'resolved', (error) => error.name);
          await closed;
          assert.equal(outcome, 'AbortError');
          assert.ok(loadedAtCancel < total);
          assert.ok(received <= loadedAtCancel, received + ' > ' + loadedAtCancel);

          // Cancelled while waiting for its answer, with nothing left to write: only the
          // abort event ends it before the server answers.
          const waitingController = new AbortController();
          const waiting = new module.exports.NodeAdapter()
            .send({
              requestURL: 'http://127.0.0.1:' + server.address().port + '/held',
              method: 'GET',
              headers: {},
              signal: waitingController.signal,
            })
            .then(() => 'resolved', (error) => error.name);
          await heldArrived;
          waitingController.abort();
          const waitingOutcome = await waiting;
          assert.equal(isHeldReleased, false, 'rejected only once the server answered');
          assert.equal(waitingOutcome, 'AbortError');

          server.closeAllConnections();
          server.close();
          process.exit(0);
        });
      `,
    );
    const child = spawnSync('node', [fixture], {
      encoding: 'utf8',
      timeout: 8000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

test("MockAdapter hands a route a form's names and filenames as Node's parser reads NodeAdapter's upload", async () => {
  const makeForm = (): FormData => {
    const form = new FormData();
    form.append('a"b', '1');
    form.append('a%22b', '2');
    form.append('x\ny', '3');
    form.append('c%0dd', '4');
    form.append('\uFEFFname', '\uFEFFvalue');
    form.append('\uFEFF\uFEFFtwo', '\uFEFF\uFEFF5');
    form.append('three', '\uFEFF\uFEFF\uFEFF6');
    form.append('f', new File(['d'], 'q"1.txt'));
    form.append('f', new File(['d'], 'r%0As.txt'));
    form.append('f', new File(['d'], 't\nu.txt'));
    form.append('f', new File(['d'], '\uFEFFv.txt'));
    form.append('f', new File(['d'], ''));
    return form;
  };

  let wire: { contentType: string; body: Buffer } | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      wire = {
        contentType: req.headers['content-type'] ?? '',
        body: Buffer.concat(chunks),
      };
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await new NodeAdapter().send({
      requestURL: `http://127.0.0.1:${String(port)}/upload`,
      method: 'POST',
      headers: {},
      body: makeForm(),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // The bytes NodeAdapter sent, parsed by Node's own `formData()`.
  const child = spawnSync(
    'node',
    [
      '-e',
      `
        const chunks = [];
        process.stdin.on('data', (chunk) => chunks.push(chunk));
        process.stdin.on('end', async () => {
          const form = await new Response(Buffer.concat(chunks), {
            headers: { 'content-type': process.argv[1] },
          }).formData();
          const entries = [...form.entries()].map(([key, value]) =>
            typeof value === 'string' ? ['field', key, value] : ['file', key, value.name],
          );
          process.stdout.write(JSON.stringify(entries));
        });
      `,
      wire?.contentType ?? '',
    ],
    { input: wire?.body, encoding: 'utf8', timeout: 8000 },
  );
  expect(child.status, child.stderr).toBe(0);
  const parsedByNode = JSON.parse(child.stdout) as string[][];

  const mock = new MockAdapter();
  let routeBody: MockFormData | undefined;
  mock.routes.post('/upload', (req) => {
    routeBody = req.body as MockFormData;
    return { status: 200 };
  });
  await mock.send({
    requestURL: 'http://api.test/upload',
    method: 'POST',
    headers: {},
    body: makeForm(),
  });
  const fromMock = [
    ...Object.entries(routeBody?.allFields ?? {}).flatMap(([key, values]) =>
      values.map((value) => ['field', key, value]),
    ),
    ...Object.entries(routeBody?.allFiles ?? {}).flatMap(([key, files]) =>
      files.map((file) => ['file', key, file.name]),
    ),
  ];

  expect(fromMock).toEqual(parsedByNode);
}, 15_000);
