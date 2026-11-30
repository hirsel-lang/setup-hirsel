import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isFeatureAvailable, restoreCache, saveCache } from '@actions/cache';

const fileName = 'payload';
const trustedEvents = new Set(['push', 'schedule', 'workflow_dispatch']);

export function cacheAccess(event: string | undefined, jobStatus: string | undefined, sharePackages = false) {
  const trusted = event !== undefined && trustedEvents.has(event);
  // Fork workflows can read GitHub caches in their base branch's scope even
  // if this Action never asks for one. Require disclosure approval before
  // using project caches at all. Do not use caches on privileged triggers.
  return {
    archive: trusted || event === 'pull_request',
    project: trusted && sharePackages,
    export: trusted,
    save: trusted && jobStatus === 'success',
  };
}

export async function cacheStage(job: string) {
  return join(await mkdtemp(join(job, 'cache-')), fileName);
}

// Cache versions depend on the path strings. Glob resolves the stable name
// from cwd; tar resolves it from GITHUB_WORKSPACE. Point both at staging for
// one operation at a time, then restore the process context.
async function inStage<T>(file: string, run: () => Promise<T>): Promise<T> {
  const workspace = process.env.GITHUB_WORKSPACE;
  const cwd = process.cwd();
  const stage = dirname(file);
  process.chdir(stage);
  process.env.GITHUB_WORKSPACE = stage;
  try {
    return await run();
  } finally {
    if (workspace === undefined) delete process.env.GITHUB_WORKSPACE;
    else process.env.GITHUB_WORKSPACE = workspace;
    process.chdir(cwd);
  }
}

async function singlePayload(file: string): Promise<boolean> {
  if (basename(file) !== fileName) return false;
  const names = await readdir(dirname(file));
  if (names.length !== 1 || names[0] !== fileName) return false;
  const stat = await lstat(file, { throwIfNoEntry: false });
  return stat !== undefined && stat.isFile() && stat.nlink === 1 && stat.size > 0;
}

// Returning a staged file does not admit its contents. The launcher or
// compiler must still verify the expected digest and content inventory.
export async function restoreBundle(job: string, key: string,
  restore: typeof restoreCache = async (...args) => isFeatureAvailable() ? restoreCache(...args) : undefined,
) {
  const file = await cacheStage(job);
  let retained = false;
  try {
    const matched = await inStage(file, () => restore([fileName], key, []));
    retained = matched === key && await singlePayload(file);
    return retained ? file : undefined;
  } finally {
    if (!retained) await rm(dirname(file), { recursive: true, force: true });
  }
}

export async function saveBundle(file: string, key: string,
  save: typeof saveCache = async (...args) => isFeatureAvailable() ? saveCache(...args) : -1,
) {
  if (!await singlePayload(file)) throw new Error('cache export did not produce a single regular bundle');
  await inStage(file, () => save([fileName], key));
}
