import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { invocationPaths } from '../src/invocation.ts';
import { exportPackages, restorePackages } from '../src/packages.ts';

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

function v2Archive(result: Record<string, unknown>, envelope: Record<string, unknown> = {}) {
  return v2({ key, skip: null, workspace: 'b'.repeat(64), lock_sha256: 'c'.repeat(64), ...result }, {
    command: 'vendor', contract: 'execute', outcome: { kind: 'Exported', effect: 'committed' }, ...envelope,
  });
}

// The v0.4.4-pre reply: the same fields without an envelope.
function bare(result: Record<string, unknown>) {
  return JSON.stringify({ schema: 1, key: null, skip: null, release_record_sha256: record,
    workspace: 'b'.repeat(64), lock_sha256: 'c'.repeat(64), ...result });
}

async function launcherWith(t: TestContext, reply: string, archive?: string) {
  const root = await mkdtemp(join(tmpdir(), 'setup-hirsel-packages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ['ACTIONS_CACHE_URL', 'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_TOKEN']) delete process.env[name];
  const paths = invocationPaths(root);
  await mkdir(paths.bin);
  const calls = join(root, 'calls.json');
  await writeFile(paths.launcher, `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv, toolchain: process.env.HIRSEL_TOOLCHAIN, offline: process.env.HIRSEL_OFFLINE }));
const archive = ${JSON.stringify(archive)};
if (archive !== undefined) writeFileSync(argv[argv.indexOf('--archive') + 1], archive);
process.stdout.write(${JSON.stringify(reply + '\n')});
`);
  await chmod(paths.launcher, 0o700);
  return { paths, readCall: async () => JSON.parse(await readFile(calls, 'utf8')) };
}

async function restoreWith(t: TestContext, reply: string) {
  const { paths, readCall } = await launcherWith(t, reply);
  const restored = await restorePackages(paths, paths.directory, record, true);
  assert.deepEqual(await readCall(), { argv: ['vendor', 'info', '--json'], toolchain: `record:${record}`, offline: '1' });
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

test('vendor archive accepts v2 and v0.4.4-pre replies for the selected closure', async (t) => {
  for (const reply of [v2Archive({}), bare({ key })]) {
    const { paths, readCall } = await launcherWith(t, reply, 'fixture archive');
    await exportPackages(paths, paths.directory, record, { key, hit: false });
    const { argv, toolchain, offline } = await readCall();
    const file = argv[2];
    assert.deepEqual(argv, ['vendor', '--archive', file, '--package-store', paths.packageStore]);
    assert.equal(toolchain, `record:${record}`);
    assert.equal(offline, '1');
    assert.equal(await readFile(file, 'utf8'), 'fixture archive');
  }
});

test('vendor archive uses the v2 result key to decide whether to save', async (t) => {
  const otherKey = '9a'.repeat(32);
  const changed = await launcherWith(t, v2Archive({ key: otherKey }, { key, skip: null }));
  await exportPackages(changed.paths, changed.paths.directory, record, { key, hit: false });

  const matching = await launcherWith(t, v2Archive({}, { key: otherKey, skip: null }));
  await assert.rejects(exportPackages(matching.paths, matching.paths.directory, record, { key, hit: false }),
    /cache export did not produce a single regular bundle/);
});

test('malformed vendor archive replies cannot select a cache key', async (t) => {
  for (const reply of [
    v2Archive({}, { v: 3, key, skip: null }),
    v2Archive({}, { v: undefined }),
    v2Archive({}, { command: 'vendor info' }),
    v2Archive({}, { exit: 2 }),
    v2Archive({}, { error: { code: 'internal' } }),
    v2Archive({}, { result: null }),
    v2Archive({ key: 'short' }, { key, skip: null }),
    bare({ key, skip: 'no-lock' }),
    'null',
  ]) {
    const { paths } = await launcherWith(t, reply, 'fixture archive');
    await assert.rejects(exportPackages(paths, paths.directory, record, { key, hit: false }),
      /unexpected Hirsel vendor info response/, reply);
  }
});
