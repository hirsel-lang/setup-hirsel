import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exportVariable } from '@actions/core';
import template from './problem-matcher.json' with { type: 'json' };

export async function writeMatcher(directory: string, invocation: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(invocation)) throw new Error('invalid matcher invocation ID');
  const problemMatcher = template.problemMatcher.map(config => ({
    ...config,
    owner: `${config.owner}-${invocation}`,
  }));
  const path = join(directory, `hirsel-matcher-${invocation}.json`);
  await writeFile(path, JSON.stringify({ problemMatcher }), { flag: 'wx', mode: 0o600 });
  return { path, owners: problemMatcher.map(config => config.owner) };
}

function commandValue(value: string) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

export function registerMatcher(path: string) {
  exportVariable('HIRSEL_DIAGNOSTIC_PATHS', 'absolute');
  console.log(`::add-matcher::${commandValue(path)}`);
}

export function removeMatcher(invocation: string) {
  for (const { owner } of template.problemMatcher) console.log(`::remove-matcher owner=${owner}-${invocation}::`);
}
