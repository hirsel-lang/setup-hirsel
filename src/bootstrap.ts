import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { chmod, open, rm } from 'node:fs/promises';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const releasePrefix = 'https://github.com/hirsel-lang/hirsel/releases/download/';
const redirectOrigins = new Set([
  'https://github.com',
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
]);
const maxLauncherBytes = 64 * 1024 * 1024;

export type Host = 'x86_64-unknown-linux-gnu' | 'aarch64-apple-darwin';
export type LauncherAsset = Readonly<{ url: string; sha256: string }>;

function runtimeLibc(): unknown {
  if (process.platform !== 'linux') return undefined;
  const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return report.header.glibcVersionRuntime;
}

export function hostTriple(
  platform: string = process.platform,
  arch: string = process.arch,
  glibc: unknown = runtimeLibc(),
): Host {
  if (platform === 'linux' && arch === 'x64' && typeof glibc === 'string' && glibc) {
    return 'x86_64-unknown-linux-gnu';
  }
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  throw new Error(`unsupported Hirsel host: ${platform}/${arch}${platform === 'linux' && !glibc ? ' (requires GNU libc)' : ''}`);
}

function requireDigest(digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('invalid pinned launcher SHA-256');
}

async function stage(bytes: Readable | ReadableStream<Uint8Array>, destination: string, expected: string) {
  let created = false;
  const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 });
  output.once('open', () => { created = true; });
  try {
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(bytes, new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > maxLauncherBytes) return done(new Error('launcher exceeds the download size limit'));
        hash.update(chunk);
        done(null, chunk);
      },
    }), output);
    if (hash.digest('hex') !== expected) throw new Error('launcher SHA-256 mismatch');
    await chmod(destination, 0o700);
  } catch (error) {
    if (created) await rm(destination, { force: true });
    throw error;
  }
}

export async function copyVerifiedLauncher(source: string, destination: string, sha256: string) {
  requireDigest(sha256);
  const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > maxLauncherBytes) throw new Error('invalid preseeded launcher file');
    await stage(file.createReadStream(), destination, sha256);
  } finally {
    await file.close();
  }
}

// Download only the pinned public launcher. Release records, toolchains and
// compiler archives are never fetched by this adapter.
export async function downloadLauncher(asset: LauncherAsset, host: Host, destination: string) {
  requireDigest(asset.sha256);
  let url = new URL(asset.url);
  if (!url.href.startsWith(releasePrefix) || !url.pathname.endsWith(`/hirsel-launcher-${host}`) || url.search || url.hash) {
    throw new Error('invalid pinned launcher URL');
  }
  const signal = AbortSignal.timeout(120_000);
  for (let hop = 0; hop <= 4; hop++) {
    if (!redirectOrigins.has(url.origin) || url.username || url.password) {
      throw new Error('launcher download redirected outside GitHub Releases HTTPS');
    }
    const response = await fetch(url, { redirect: 'manual', credentials: 'omit', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next) throw new Error('launcher redirect is missing its location');
      url = new URL(next, url);
    } else if (response.status === 200 && response.body) {
      await stage(response.body, destination, asset.sha256);
      return;
    } else {
      await response.body?.cancel();
      throw new Error(`launcher download failed with HTTP ${response.status}`);
    }
  }
  throw new Error('too many launcher download redirects');
}
