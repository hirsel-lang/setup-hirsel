import { info, warning } from '@actions/core';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { cacheStage, restoreBundle, saveBundle } from './cache.ts';
import { invoke, invocationPaths, LauncherError, launcherEnvironment } from './invocation.ts';

const prefix = 'hirsel-packages-v1-';
const digest = /^[0-9a-f]{64}$/;

export type PackageCache = { key: string; hit: boolean };
type Paths = ReturnType<typeof invocationPaths>;

function packageInfo(text: string, record: string): { key: string } | { skip: string } {
  const row = JSON.parse(text);
  if (row.schema !== 1 || row.release_record_sha256 !== record) {
    throw new Error('compiler reported a package cache for a different release');
  }
  if (row.key === null && (row.skip === 'no-workspace' || row.skip === 'no-lock')) return { skip: row.skip };
  if (row.skip !== null || !digest.test(row.key) || !digest.test(row.workspace) || !digest.test(row.lock_sha256)) {
    throw new Error('compiler returned an invalid package cache key');
  }
  return { key: row.key };
}

export async function restorePackages(paths: Paths, cwd: string, record: string, offline: boolean): Promise<PackageCache | undefined> {
  const env = launcherEnvironment(paths, offline, record);
  const keyInfo = packageInfo(await invoke(paths.launcher, ['vendor', 'info', '--json'], cwd, env), record);
  if ('skip' in keyInfo) {
    info(`Skipping Hirsel package cache: ${keyInfo.skip === 'no-lock' ? 'workspace has no package lock' : 'no workspace found'}.`);
    return undefined;
  }
  const { key } = keyInfo;
  const file = await restoreBundle(paths.directory, prefix + key);
  if (!file) return { key, hit: false };
  try {
    await mkdir(dirname(paths.packageStore), { mode: 0o700, recursive: true });
    await invoke(paths.launcher, ['vendor', 'import', '--archive', file, '--package-store', paths.packageStore], cwd, env);
    return { key, hit: true };
  } catch (error) {
    if (!(error instanceof LauncherError) || (error.exit !== 65 && error.exit !== 66)) throw error;
    warning('The restored Hirsel package cache did not match the locked closure. Discarded the bundle.');
    return { key, hit: false };
  } finally {
    await rm(dirname(file), { recursive: true, force: true });
  }
}

export async function exportPackages(paths: Paths, cwd: string, record: string, selected: PackageCache) {
  if (selected.hit) return;
  const file = await cacheStage(paths.directory);
  const env = launcherEnvironment(paths, true, record);
  const received = await invoke(paths.launcher, ['vendor', '--archive', file, '--package-store', paths.packageStore], cwd, env);
  const keyInfo = packageInfo(received, record);
  if ('key' in keyInfo && keyInfo.key === selected.key) await saveBundle(file, prefix + keyInfo.key);
  else info('Skipping Hirsel package cache save: the selected workspace or lock changed during the job.');
}
