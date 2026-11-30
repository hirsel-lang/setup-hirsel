import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';

// Assert the job-visible toolchain, not whether the setup step merely exited 0.
const [version, expectedHit] = process.argv.slice(2);
const fixture = process.env.HIRSEL_QUALIFICATION_DIR;
const { bin: launcher, root, version: selectedVersion, host, commit, 'archive-sha256': archive,
  'record-sha256': record, 'cache-hit': cacheHit } = JSON.parse(process.env.SETUP_OUTPUTS);
const tag = `v${version}`;
const signed = JSON.parse(await readFile(join(fixture, 'catalog', 'tags', `${tag}.json`), 'utf8'));
const bytes = Buffer.from(signed.payload, 'base64');
const release = JSON.parse(bytes);
const row = release.hosts.find(candidate => candidate.host === host);
assert.ok(row, `signed host ${host}`);
assert.equal(host, process.env.FIXTURE_HOST);
assert.equal(selectedVersion, version);
assert.equal(commit, release.commit);
assert.equal(archive, row.sha256);
assert.equal(record, createHash('sha256').update(bytes).digest('hex'));
assert.equal(cacheHit, expectedHit);
assert.equal(await realpath(root), root);
assert.equal(execFileSync(join(root, 'hirsel'), ['--version'], { encoding: 'utf8' }).split('\n')[0], `hirsel ${version}`);
assert.equal(execFileSync(launcher, ['--version'], { encoding: 'utf8' }).split('\n')[0], `hirsel ${version}`);
assert.equal(execFileSync('hirsel', ['--version'], { encoding: 'utf8' }).split('\n')[0], `hirsel ${version}`);
assert.equal(process.env.HIRSEL_TOOLCHAIN, `record:${record}`);
if (process.env.PREVIOUS_ROOT) {
  assert.notEqual(root, process.env.PREVIOUS_ROOT);
  assert.equal(execFileSync(join(process.env.PREVIOUS_ROOT, 'hirsel'), ['--version'], { encoding: 'utf8' }).split('\n')[0], 'hirsel 1.0.0');
}
