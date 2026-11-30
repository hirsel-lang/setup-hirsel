import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { getInput } from '@actions/core';

const channels = ['stable', 'pre'] as const;
const cacheKinds = ['archive', 'packages'] as const;
type CacheKind = typeof cacheKinds[number];

function choice<const T extends string>(input: string, value: string, values: readonly T[]): T {
  const selected = values.find(option => option === value);
  if (!selected) throw new Error(`${input} must be ${values.join(' or ')}`);
  return selected;
}

function csv(input: string, value: string): string[] {
  const entries = value.split(',').map(word => word.trim());
  if (entries.some(word => !word) || new Set(entries).size !== entries.length) {
    throw new Error(`${input} must be a comma-separated list of distinct nonempty values`);
  }
  return entries;
}

export function readInputs(read: (name: string) => string = getInput) {
  const version = read('version');
  const channel = read('channel');
  if (version && channel) throw new Error('specify version or channel, not both');
  const selector = version ? { kind: 'version' as const, value: version }
    : channel ? { kind: 'channel' as const, value: choice('channel', channel, channels) }
    : undefined;
  const cacheInput = read('cache') || 'archive,packages';
  const cache = new Set<CacheKind>(cacheInput === 'none' ? [] :
    csv('cache', cacheInput).map(value => choice('cache', value, cacheKinds)));
  const checksum = read('checksum').toLowerCase();
  if (checksum && !/^[0-9a-f]{64}$/.test(checksum)) throw new Error('checksum must be a SHA-256 digest');
  const targets = read('targets');
  return {
    selector,
    workingDirectory: read('working-directory') || '.',
    cache,
    checksum: checksum || undefined,
    verify: choice('verify', read('verify') || 'signature', ['signature', 'signature+attestation']),
    token: read('token') || undefined,
    targets: targets ? csv('targets', targets) : [],
    matcher: choice('problem-matcher', read('problem-matcher') || 'true', ['true', 'false']) === 'true',
  };
}

export async function projectDirectory(workspace: string, workingDirectory: string): Promise<string> {
  const root = await realpath(workspace);
  const directory = await realpath(resolve(root, workingDirectory));
  const child = relative(root, directory);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child) || !(await stat(directory)).isDirectory()) {
    throw new Error('working-directory must be a directory within GITHUB_WORKSPACE');
  }
  return directory;
}
