import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';

// The input is produced from a verified release record or by the native
// qualification job. An absent launcher table cannot produce a release bundle.
const [file = 'launcher-assets.json', mode] = process.argv.slice(2);
if (mode !== undefined && mode !== '--fixture') throw new Error('expected: package.mjs [launcher-assets.json [--fixture]]');
const fixture = mode === '--fixture';
const assets = JSON.parse(await readFile(file, 'utf8'));
const expected = ['aarch64-apple-darwin', 'x86_64-unknown-linux-gnu'];
const hosts = Object.keys(assets).sort();
if (fixture ? hosts.length !== 1 || !expected.includes(hosts[0]) : hosts.join() !== expected.join()) {
  throw new Error(fixture ? 'fixture table must name its native host' : 'launcher table must cover both qualified hosts');
}
const launchers = Object.fromEntries(hosts.map(host => {
  const { url, sha256 } = assets[host];
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`invalid launcher digest for ${host}`);
  const source = new URL(url);
  const prefix = 'https://github.com/hirsel-lang/hirsel/releases/download/';
  if (fixture ? source.protocol !== 'file:'
    : !source.href.startsWith(prefix) || !source.pathname.endsWith(`/hirsel-launcher-${host}`) || source.search || source.hash) {
    throw new Error(`invalid launcher source for ${host}`);
  }
  return [host, { url, sha256 }];
}));

await build({
  entryPoints: ['src/main/index.ts', 'src/post/index.ts'],
  outbase: 'src',
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: 'linked',
  define: { LAUNCHER_ASSETS: JSON.stringify(launchers), FIXTURE_BUNDLE: String(fixture) },
  banner: { js: "import {createRequire as __createRequire} from 'node:module';const require=__createRequire(import.meta.url);" },
});
