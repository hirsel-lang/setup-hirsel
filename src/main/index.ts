import { addPath, exportVariable, info, saveState, setFailed, setOutput, setSecret, warning } from '@actions/core';
import { realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyVerifiedLauncher, downloadLauncher, hostTriple, type Host, type LauncherAsset } from '../bootstrap.ts';
import { cacheAccess, cacheStage, restoreBundle } from '../cache.ts';
import { projectDirectory, readInputs } from '../inputs.ts';
import { createInvocation, launcherEnvironment } from '../invocation.ts';
import { registerMatcher, writeMatcher } from '../matcher.ts';
import { restorePackages } from '../packages.ts';
import type { JobState } from '../state.ts';
import { corruptArchive, installToolchain, resolveToolchain } from '../toolchain.ts';

// Build-time definitions; the production bundle has no test launcher bypass.
declare const LAUNCHER_ASSETS: Readonly<Partial<Record<Host, LauncherAsset>>>;
declare const FIXTURE_BUNDLE: boolean;

async function main() {
  const config = readInputs();
  const host = hostTriple();
  const asset = LAUNCHER_ASSETS[host];
  if (!asset) throw new Error(`the Action has no pinned launcher for ${host}`);
  const offline = process.env.HIRSEL_OFFLINE === '1';
  const workspace = await realpath(process.env.GITHUB_WORKSPACE || '.');
  const cwd = await projectDirectory(workspace, config.workingDirectory);
  const paths = await createInvocation();
  const env = launcherEnvironment(paths, offline);
  const launcher = { file: paths.launcher, cwd, env, host, home: paths.home };
  const catalog = process.env.HIRSEL_ACTIONS_CATALOG_PRESEED || undefined;
  const preseedArchive = process.env.HIRSEL_ACTIONS_ARCHIVE_PRESEED || undefined;
  const preseedLauncher = process.env.HIRSEL_ACTIONS_LAUNCHER_PRESEED || (FIXTURE_BUNDLE ? fileURLToPath(asset.url) : undefined);
  if (!offline && (catalog || preseedArchive)) throw new Error('catalog and archive preseeds require HIRSEL_OFFLINE=1');
  if (offline && (!preseedLauncher || !catalog || !preseedArchive)) {
    throw new Error('offline setup requires launcher, catalog and archive preseeds');
  }
  if ([preseedLauncher, catalog, preseedArchive].some(path => path && !isAbsolute(path))) {
    throw new Error('Hirsel preseeds must use absolute paths');
  }
  if (preseedLauncher) await copyVerifiedLauncher(preseedLauncher, paths.launcher, asset.sha256);
  else await downloadLauncher(asset, host, paths.launcher);
  if (config.token) {
    if (/[\r\n]/.test(config.token)) throw new Error('token must be one line');
    setSecret(config.token);
  }

  const decision = await resolveToolchain(launcher, config, workspace, catalog);
  if (config.selector) {
    if (decision.pin) info(`Project pin: ${JSON.stringify(decision.pin.request)} → ${decision.pin.release} (${JSON.stringify(decision.pin.path)})`);
    else info('Project pin: none');
    info(`Explicit ${config.selector.kind}: ${JSON.stringify(decision.request)} → ${decision.version}`);
  }
  const access = cacheAccess(process.env.GITHUB_EVENT_NAME, undefined,
    process.env.HIRSEL_ACTIONS_SHARE_PACKAGE_CACHE === '1');
  const archiveKey = `hirsel-archive-v1-${host}-${decision.archive_sha256}`;
  const cacheArchives = !offline && config.cache.has('archive') && access.archive;
  const cachedArchive = cacheArchives && !decision.installed ? await restoreBundle(paths.directory, archiveKey) : undefined;
  const exportArchive = cacheArchives && access.export && !cachedArchive && !decision.installed
    ? await cacheStage(paths.directory) : undefined;
  let reused;
  try {
    reused = await installToolchain(launcher, config, decision, { archive: preseedArchive ?? cachedArchive, exportArchive });
  } catch (error) {
    if (!cachedArchive || !corruptArchive(error)) throw error;
    warning('The restored Hirsel release archive failed admission. Fetching its signed identity once.');
    reused = await installToolchain(launcher, config, decision, {});
  } finally {
    if (cachedArchive) await rm(dirname(cachedArchive), { recursive: true, force: true });
  }
  const cacheHit = reused === 'installed' || reused === 'store' || (reused === 'archive' && cachedArchive !== undefined);
  const packages = !offline && config.cache.has('packages') && access.project
    ? await restorePackages(paths, cwd, decision.record_sha256, offline) : undefined;
  if (config.matcher) {
    const { path } = await writeMatcher(paths.directory, paths.id);
    saveState('matcher', 'registered');
    registerMatcher(path);
  }
  const state: JobState = { cwd, record: decision.record_sha256, packages };
  if (exportArchive) state.archive = { file: exportArchive, key: archiveKey };
  addPath(paths.bin);
  exportVariable('HIRSEL_HOME', paths.home);
  exportVariable('HIRSEL_TOOLCHAIN', `record:${decision.record_sha256}`);
  exportVariable('XDG_CACHE_HOME', paths.cacheHome);
  for (const [name, value] of Object.entries({
    version: decision.version, commit: decision.commit, host, root: decision.root, bin: paths.launcher,
    'record-sha256': decision.record_sha256, 'archive-sha256': decision.archive_sha256, 'cache-hit': cacheHit,
  })) setOutput(name, value);
  saveState('ready', JSON.stringify(state));
  info(`Hirsel ${decision.version} (${host}, ${decision.source})`);
}

await main().catch(error => setFailed(error instanceof Error ? error.message : String(error)));
