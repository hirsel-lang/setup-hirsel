import type { PackageCache } from './packages.ts';

export type JobState = {
  cwd: string;
  record: string;
  archive?: { file: string; key: string };
  packages?: PackageCache;
};
