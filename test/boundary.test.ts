import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { copyVerifiedLauncher, hostTriple } from '../src/bootstrap.ts';
import { cacheAccess, restoreBundle, saveBundle } from '../src/cache.ts';
import { projectDirectory, readInputs } from '../src/inputs.ts';
import { writeMatcher } from '../src/matcher.ts';
import { invoke, invocationPaths, launcherEnvironment } from '../src/invocation.ts';

const launcher = 'fixture launcher\n';
const digest = 'f03c7c5f1136a8bdb54a3f27b8580355fa4a797501d5f2afc8eb9f1b187ec054';

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'setup-hirsel-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('only supported native runner combinations can choose a launcher', () => {
  assert.equal(hostTriple('linux', 'x64', '2.39'), 'x86_64-unknown-linux-gnu');
  assert.equal(hostTriple('darwin', 'arm64'), 'aarch64-apple-darwin');
  for (const [platform, arch, libc] of [
    ['linux', 'x64', null], ['linux', 'arm64', '2.39'], ['darwin', 'x64'], ['win32', 'x64'],
  ] as const) {
    assert.throws(() => hostTriple(platform, arch, libc), /unsupported Hirsel host/);
  }
});

test('offline staging copies verified bytes, rejects changed bytes and never leaves a candidate executable', async (t) => {
  const root = await scratch(t);
  const preseed = join(root, 'preseed');
  const executable = join(root, 'hirsel');
  await writeFile(preseed, launcher);
  await copyVerifiedLauncher(preseed, executable, digest);
  await writeFile(preseed, 'changed after staging');
  assert.equal(await readFile(executable, 'utf8'), launcher);
  await assert.rejects(copyVerifiedLauncher(preseed, join(root, 'bad'), digest), /launcher SHA-256 mismatch/);
  await assert.rejects(readFile(join(root, 'bad')), { code: 'ENOENT' });
});

test('working-directory cannot escape the physical checkout through a symlink or ..', async (t) => {
  const root = await scratch(t);
  const workspace = join(root, 'checkout');
  const nested = join(workspace, 'examples', 'native app');
  await mkdir(nested, { recursive: true });
  await symlink(root, join(workspace, 'escape'));
  assert.equal(await projectDirectory(workspace, 'examples/native app'), await realpath(nested));
  await assert.rejects(projectDirectory(workspace, 'escape'), /within GITHUB_WORKSPACE/);
  await assert.rejects(projectDirectory(workspace, '..'), /within GITHUB_WORKSPACE/);
});

test('inputs refuse conflicting selection, unsupported modes, and ambiguous cache values', () => {
  const read = (values: Record<string, string>) => readInputs(name => values[name] ?? '');
  assert.deepEqual([...read({}).cache], ['archive', 'packages']);
  assert.deepEqual([...read({ cache: 'none' }).cache], []);
  for (const [input, reason] of [
    [{ version: 'v1.2.3', channel: 'stable' }, /version or channel/],
    [{ channel: 'nightly' }, /channel/],
    [{ cache: 'none,archive' }, /cache/],
    [{ verify: 'none' }, /verify/],
    [{ checksum: 'bad' }, /checksum/],
    [{ targets: 'x86_64-unknown-linux-gnu,,aarch64-apple-darwin' }, /targets/],
  ] as const) {
    assert.throws(() => read(input), reason);
  }
});

test('launcher receives unchanged argv, token only on stdin, and no Actions credentials', async (t) => {
  const root = await scratch(t);
  const fixture = join(root, 'fixture.mjs');
  await writeFile(fixture, `import { readFileSync } from 'node:fs';
    console.log(JSON.stringify({ argv: process.argv.slice(2), token: readFileSync(0, 'utf8'), env: process.env }));`);
  const restore = { ...process.env };
  t.after(() => {
    for (const name of ['ACTIONS_RUNTIME_TOKEN', 'GH_TOKEN', 'INPUT_TOKEN', 'HIRSEL_TOOLCHAIN']) {
      if (restore[name] === undefined) delete process.env[name];
      else process.env[name] = restore[name];
    }
  });
  Object.assign(process.env, { ACTIONS_RUNTIME_TOKEN: 'runner', GH_TOKEN: 'ambient', INPUT_TOKEN: 'input', HIRSEL_TOOLCHAIN: 'old' });
  const value = 'a b; echo [literal]';
  const paths = invocationPaths(root);
  const result = JSON.parse(await invoke(process.execPath, [fixture, '--argument', value], root,
    launcherEnvironment(paths, true), 'token-only-on-stdin'));
  assert.deepEqual(result.argv, ['--argument', value]);
  assert.equal(result.token, 'token-only-on-stdin');
  assert.equal(result.env.HIRSEL_HOME, paths.home);
  assert.equal(result.env.HIRSEL_OFFLINE, '1');
  for (const name of ['ACTIONS_RUNTIME_TOKEN', 'GH_TOKEN', 'INPUT_TOKEN', 'HIRSEL_TOOLCHAIN']) {
    assert.equal(result.env[name], undefined);
  }
});

test('cache admits exactly one regular payload from an exact hit in private staging', async (t) => {
  const root = await scratch(t);
  const key = 'exact-release';
  const originalWorkspace = process.env.GITHUB_WORKSPACE;
  const originalCwd = process.cwd();
  for (const bad of ['wrong key', 'extra member', 'symlink']) {
    const file = await restoreBundle(root, key, async paths => {
      const cwd = process.env.GITHUB_WORKSPACE!;
      assert.notEqual(cwd, originalWorkspace);
      assert.ok(cwd.startsWith(`${root}/`));
      const target = join(cwd, paths[0]);
      if (bad === 'symlink') await symlink('/dev/null', target);
      else await writeFile(target, launcher);
      if (bad === 'extra member') await writeFile(join(cwd, 'extra'), 'unexpected');
      return bad === 'wrong key' ? `${key}-other` : key;
    });
    assert.equal(file, undefined, bad);
    assert.equal(process.env.GITHUB_WORKSPACE, originalWorkspace);
    assert.equal(process.cwd(), originalCwd);
  }
  const file = await restoreBundle(root, key, async paths => {
    await writeFile(join(process.env.GITHUB_WORKSPACE!, paths[0]), launcher);
    return key;
  });
  assert.ok(file);
  assert.equal(await readFile(file, 'utf8'), launcher);
  await saveBundle(file, key, async (paths, given) => {
    assert.equal(given, key);
    assert.equal(await readFile(paths[0], 'utf8'), launcher);
    return 1;
  });
});

test('PRs can read public archives only and failed or privileged jobs cannot write any cache', () => {
  const pullRequest = { archive: true, project: false, export: false, save: false };
  assert.deepEqual(cacheAccess('pull_request', 'success'), pullRequest);
  assert.deepEqual(cacheAccess('pull_request', 'success', true), pullRequest);
  for (const event of ['pull_request_target', 'workflow_run']) {
    assert.deepEqual(cacheAccess(event, 'success'), { archive: false, project: false, export: false, save: false });
  }
  for (const status of ['failure', 'cancelled', undefined]) {
    assert.equal(cacheAccess('push', status).save, false);
  }
  assert.deepEqual(cacheAccess('push', 'success'), { archive: true, project: false, export: true, save: true });
  assert.deepEqual(cacheAccess('push', 'success', true), { archive: true, project: true, export: true, save: true });
});

test('matcher follows the compiler primary site and never overmatches its causal or source-less spans', async (t) => {
  const root = await scratch(t);
  const first = await writeMatcher(root, 'first');
  const second = await writeMatcher(root, 'second');
  assert.notEqual(first.path, second.path);
  assert.equal(first.owners.some(owner => second.owners.includes(owner)), false);
  const { problemMatcher } = JSON.parse(await readFile(first.path, 'utf8'));
  function annotation(line: string) {
    for (const { pattern: [p] } of problemMatcher) {
      const m = new RegExp(p.regexp).exec(line);
      if (m) return [m[p.file], m[p.line], m[p.column], m[p.code], m[p.message]];
    }
  }
  const subdir = '/checkout/examples/native app/src/main.hirsel';
  assert.deepEqual(annotation(`${subdir}:7:5-8: LANG-17 missing arm`), [subdir, '7', '5', 'LANG-17', 'missing arm']);
  assert.deepEqual(annotation(`${subdir}:2:1-4:17: incomplete unbuilt construct`), [subdir, '2', '1', 'incomplete', 'unbuilt construct']);
  assert.deepEqual(annotation(`${subdir}:11:2: resource exhausted`), [subdir, '11', '2', 'resource', 'exhausted']);
  assert.deepEqual(annotation('LANG-17: missing arm'), [undefined, undefined, undefined, 'LANG-17', 'missing arm']);
  for (const line of [
    `  moved_here: ${subdir}:5:2`,
    'std.example 16..22: LANG-17 missing arm',
    '{"file":"src/main.hirsel","rule":"LANG-17","message":"missing arm"}',
    'src/main.hirsel:7:5-8: LANG-17 missing arm',
  ]) assert.equal(annotation(line), undefined, line);
});
