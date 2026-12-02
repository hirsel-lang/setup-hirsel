import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceCommit = '1234567890123456789012345678901234567890';
const script = fileURLToPath(new URL('../publish/publish.sh', import.meta.url));

async function publishFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hirsel-publish-test-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = join(root, 'checkout');
  const cwd = join(workspace, 'nested package');
  const runnerTemp = join(root, 'runner temp');
  const summary = join(root, 'summary');
  const calls = join(root, 'calls');
  const launcher = join(root, 'verified launcher');
  await mkdir(cwd, { recursive: true });
  await mkdir(runnerTemp);
  const git = spawnSync('git', ['init', '--quiet', workspace], { encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  await writeFile(join(workspace, '.git', 'HEAD'), sourceCommit + '\n');
  await writeFile(launcher, `#!/usr/bin/env node
const fs = require('node:fs');
const { env } = process;
const route = env.XDG_CONFIG_HOME
  ? fs.readFileSync(env.XDG_CONFIG_HOME + '/hirsel/config.hcfg', 'utf8')
  : null;
fs.appendFileSync(env.FIXTURE_CALLS, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), route,
  oidc: [env.ACTIONS_ID_TOKEN_REQUEST_URL, env.ACTIONS_ID_TOKEN_REQUEST_TOKEN],
  stdin: fs.readFileSync(0, 'utf8'),
}) + '\\n');
console.log(env.FIXTURE_RECEIPT);
process.exit(Number(env.FIXTURE_EXIT));
`, { mode: 0o700 });
  const env = {
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: workspace,
    GITHUB_STEP_SUMMARY: summary,
    RUNNER_TEMP: runnerTemp,
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture-only',
    HIRSEL_PUBLISH_BIN: launcher,
    HIRSEL_PUBLISH_ROUTE: '',
    HIRSEL_PUBLISH_DRY_RUN: 'false',
    HIRSEL_PUBLISH_WORKSPACE: 'false',
    FIXTURE_CALLS: calls,
    FIXTURE_EXIT: '0',
    FIXTURE_RECEIPT: '{"ok":true,"dry_run":true}',
  };
  return {
    root, workspace, cwd, runnerTemp, calls, summary, env,
    run(overrides: NodeJS.ProcessEnv = {}) {
      return spawnSync('bash', [script], { cwd, env: { ...env, ...overrides }, encoding: 'utf8' });
    },
  };
}

test('publish passes the job identity and pinned route to Hirsel and records the dry-run receipt', async (t) => {
  const f = await publishFixture(t);
  const route = 'fixture route pins\n';
  await writeFile(join(f.workspace, 'route pins.hcfg'), route);
  const result = f.run({
    HIRSEL_PUBLISH_ROUTE: 'route pins.hcfg',
    HIRSEL_PUBLISH_DRY_RUN: 'true',
    HIRSEL_PUBLISH_WORKSPACE: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(f.calls, 'utf8')), {
    args: ['publish', '--json', '--dry-run', '--workspace', '--source-commit', sourceCommit],
    cwd: f.cwd,
    route,
    oidc: [f.env.ACTIONS_ID_TOKEN_REQUEST_URL, f.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN],
    stdin: '',
  });
  assert.equal(await readFile(f.summary, 'utf8'), '### Hirsel publish\n\n    {"ok":true,"dry_run":true}\n\n');
  assert.deepEqual(await readdir(f.runnerTemp), []);
});

test('publish propagates a refusal exit and preserves the refusal for the caller', async (t) => {
  const f = await publishFixture(t);
  const refusal = '{"ok":false,"code":"pending-proof"}';
  const result = f.run({ FIXTURE_EXIT: '7', FIXTURE_RECEIPT: refusal });
  assert.equal(result.status, 7, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(f.calls, 'utf8')).args, ['publish', '--json', '--source-commit', sourceCommit]);
  assert.match(await readFile(f.summary, 'utf8'), /^    \{"ok":false,"code":"pending-proof"\}$/m);
});

test('publish never starts Hirsel without OIDC or when inputs would escape checkout or change the requested mode', async (t) => {
  const f = await publishFixture(t);
  await writeFile(join(f.root, 'outside.hcfg'), 'outside checkout\n');
  await symlink(f.root, join(f.workspace, 'escape'));
  await symlink(join(f.root, 'outside.hcfg'), join(f.workspace, 'symlink.hcfg'));
  for (const [overrides, reason] of [
    [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }, /id-token: write/],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: '' }, /id-token: write/],
    [{ HIRSEL_PUBLISH_DRY_RUN: 'yes' }, /dry-run must be true or false/],
    [{ HIRSEL_PUBLISH_WORKSPACE: 'yes' }, /workspace must be true or false/],
    [{ HIRSEL_PUBLISH_ROUTE: '../outside.hcfg' }, /within the checkout/],
    [{ HIRSEL_PUBLISH_ROUTE: 'escape/outside.hcfg' }, /within the checkout/],
    [{ HIRSEL_PUBLISH_ROUTE: 'symlink.hcfg' }, /within the checkout/],
  ] as const) {
    const result = f.run(overrides);
    assert.ok(result.status && result.status > 0, result.stderr);
    assert.match(result.stderr, reason);
  }
  await assert.rejects(readFile(f.calls), { code: 'ENOENT' });
});
