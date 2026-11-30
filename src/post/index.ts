import { getInput, getState, warning } from '@actions/core';
import { rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { cacheAccess, saveBundle } from '../cache.ts';
import { previousInvocation } from '../invocation.ts';
import { removeMatcher } from '../matcher.ts';
import { exportPackages } from '../packages.ts';
import type { JobState } from '../state.ts';

async function post() {
  const paths = await previousInvocation();
  if (!paths) return;
  try {
    if (getState('matcher') === 'registered') {
      removeMatcher(paths.id);
    }
    const saved = getState('ready');
    if (!saved) return;
    const state = JSON.parse(saved) as JobState;
    const access = cacheAccess(process.env.GITHUB_EVENT_NAME, getInput('job-status'),
      process.env.HIRSEL_ACTIONS_SHARE_PACKAGE_CACHE === '1');
    if (!access.save) return;
    if (state.archive && dirname(dirname(state.archive.file)) === paths.directory) {
      try {
        await saveBundle(state.archive.file, state.archive.key);
      } catch {
        warning('Hirsel archive cache was not saved.');
      }
    }
    if (access.project && state.packages) {
      try {
        await exportPackages(paths, state.cwd, state.record, state.packages);
      } catch {
        warning('Hirsel package cache was not saved: the locked closure was unavailable or cache export failed.');
      }
    }
  } finally {
    await rm(paths.directory, { recursive: true, force: true });
  }
}

await post().catch(() => warning('Hirsel setup post-job cleanup did not complete.'));
