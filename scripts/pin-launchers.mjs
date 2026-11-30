import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const [verifier, root, keys, tag, envelope, output = 'launcher-assets.json', ...rest] = process.argv.slice(2);
if (!envelope || rest.length) throw new Error('usage: pin-launchers.mjs HIRSEL_RELEASE ROOT_PUB KEYS TAG RECORD [OUTPUT]');
const inspected = JSON.parse(execFileSync(verifier, ['inspect-record', root, keys, tag, envelope], {
  encoding: 'utf8', maxBuffer: 256 * 1024,
}));
const base = 'https://github.com/hirsel-lang/hirsel/releases/download/';
const hosts = ['aarch64-apple-darwin', 'x86_64-unknown-linux-gnu'];
const table = Object.fromEntries(hosts.map(host => {
  const row = inspected.record.hosts.find(candidate => candidate.host === host);
  const launcher = row?.assets.find(asset => asset.role === 'launcher');
  if (!launcher) throw new Error(`${inspected.record.tag} has no signed launcher for ${host}`);
  return [host, {
    url: `${base}${encodeURIComponent(inspected.record.tag)}/${encodeURIComponent(launcher.name)}`,
    sha256: launcher.sha256,
  }];
}));
await writeFile(output, `${JSON.stringify(table, null, 2)}\n`);
