import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { invocationPaths } from '../src/invocation.ts';
import { restorePackages } from '../src/packages.ts';

const record = 'a'.repeat(64);
const key = '3f'.repeat(32);

// Verbatim `vendor info --json` from the v0.4.6-pre compiler in a directory without a manifest.
const v2NoWorkspace = '{"v":2,"command":"vendor info","contract":"read","exit":0,"exit_class":"ok","outcome":{"kind":"Observed","effect":"none"},"result":{"key":null,"lock_sha256":null,"release_record_sha256":null,"schema":1,"skip":"no-workspace","workspace":null},"diagnostics":[],"error":null,"next":[]}';

function v2(result: Record<string, unknown>, envelope: Record<string, unknown> = {}) {
  return JSON.stringify({
    ...JSON.parse(v2NoWorkspace),
    result: { ...JSON.parse(v2NoWorkspace).result, release_record_sha256: record, ...result },
    ...envelope,
  });
}

// The v0.4.4-pre reply: the same fields without an envelope.
function bare(result: Record<string, unknown>) {
  return JSON.stringify({ schema: 1, key: null, skip: null, release_record_sha256: record,
    workspace: 'b'.repeat(64), lock_sha256: 'c'.repeat(64), ...result });
}

// Runs restorePackages against a launcher that prints `reply` and records its argv and selection.
async function restoreWith(t: TestContext, reply: string) {
  const root = await mkdtemp(join(tmpdir(), 'setup-hirsel-packages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['ACTIONS_CACHE_URL', 'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_TOKEN']) delete process.env[name];
  const paths = invocationPaths(root);
  await mkdir(paths.bin);
  const calls = join(root, 'calls.json');
  await writeFile(paths.launcher, `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: process.argv.slice(2), toolchain: process.env.HIRSEL_TOOLCHAIN }));
process.stdout.write(${JSON.stringify(reply + '\n')});
`);
  await chmod(paths.launcher, 0o700);
  const restored = await restorePackages(paths, root, record, true);
  const call = JSON.parse(await readFile(calls, 'utf8'));
  assert.deepEqual(call, { argv: ['vendor', 'info', '--json'], toolchain: `record:${record}` });
  return restored;
}

test('the v2 vendor info sample without a workspace skips the package cache', async (t) => {
  assert.equal(await restoreWith(t, v2NoWorkspace), undefined);
  assert.equal(await restoreWith(t, v2({ skip: 'no-lock', workspace: 'b'.repeat(64) })), undefined);
});

test('a v2 vendor info key selects the package cache from result.key', async (t) => {
  const reply = v2({ key, skip: null, workspace: 'b'.repeat(64), lock_sha256: 'c'.repeat(64) });
  assert.deepEqual(await restoreWith(t, reply), { key, hit: false });
});

test('the bare v0.4.4-pre vendor info reply still selects or skips the package cache', async (t) => {
  assert.deepEqual(await restoreWith(t, bare({ key })), { key, hit: false });
  assert.equal(await restoreWith(t, bare({ skip: 'no-lock', lock_sha256: null })), undefined);
  assert.equal(await restoreWith(t, bare({ skip: 'no-workspace', workspace: null, lock_sha256: null })), undefined);
});

test('vendor info replies outside the contract are refused, never read as a skip or key', async (t) => {
  for (const reply of [
    v2({ key, skip: null }, { v: 1 }),
    v2({ key, skip: null }, { v: 3 }),
    v2({ key, skip: null }, { command: 'cache info' }),
    v2({ key, skip: null }, { exit: 2, exit_class: 'usage' }),
    v2({ key, skip: null }, { error: { code: 'internal', message: 'x', retry: null } }),
    v2({}, { result: null }),
    v2({ key, skip: 'no-workspace' }),
    v2({ key: null, skip: null }),
    v2({ key: null, skip: 'later' }),
    v2({ key: key.toUpperCase(), skip: null }),
    v2({ key: key.slice(1), skip: null }),
    bare({ key, skip: 'no-lock' }),
    bare({ key: 'released', skip: null }),
    'null',
    '[]',
  ]) {
    await assert.rejects(restoreWith(t, reply), /unexpected Hirsel vendor info response/, reply);
  }
});
