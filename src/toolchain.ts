import { isAbsolute, relative } from 'node:path';
import type { Host } from './bootstrap.ts';
import type { readInputs } from './inputs.ts';
import { invoke, LauncherError } from './invocation.ts';

const digest = /^[0-9a-f]{64}$/;

type Pin = { path: string; request: string; release: string; record_sha256: string };
export type Decision = {
  version: string;
  commit: string;
  host: Host;
  root: string;
  record_sha256: string;
  archive_sha256: string;
  installed: boolean;
  source: 'argument' | 'project';
  request: string;
  pin: Pin | null;
};

const reuseKinds = ['installed', 'archive', 'store', 'none'] as const;
type Reuse = typeof reuseKinds[number];
type Config = ReturnType<typeof readInputs>;
type Launcher = { file: string; cwd: string; env: NodeJS.ProcessEnv; host: Host; home: string };

export class ToolchainRefusal extends Error {
  readonly code: string;
  readonly field?: string;
  constructor(code: string, detail: string, field?: string) {
    super(detail);
    this.code = code;
    this.field = field;
  }
}

async function setupCommand(launcher: Launcher, command: 'resolve' | 'install', args: string[], token?: string) {
  const name = `toolchain setup ${command}`;
  let stdout: string;
  try {
    stdout = await invoke(launcher.file, ['toolchain', 'setup', command, '--json', ...args], launcher.cwd, launcher.env, token);
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    let failure;
    try { failure = JSON.parse(error.stdout); } catch { throw error; }
    if (failure.v !== 1 || failure.command !== name || failure.exit !== error.exit ||
      typeof failure.error?.code !== 'string' || typeof failure.error.detail !== 'string') throw error;
    throw new ToolchainRefusal(failure.error.code, failure.error.detail, failure.error.field);
  }
  const envelope = JSON.parse(stdout);
  if (envelope.v !== 1 || envelope.command !== name || envelope.exit !== 0 || envelope.error !== null) {
    throw new Error('unexpected launcher response');
  }
  return envelope.result;
}

export async function resolveToolchain(launcher: Launcher, config: Config, workspace: string, preseed?: string): Promise<Decision> {
  const argv = ['--checkout-root', workspace];
  if (config.selector) argv.push('--version', config.selector.value);
  if (config.targets.length) argv.push('--targets', config.targets.join(','));
  if (preseed) argv.push('--catalog', preseed);
  try {
    const result = await setupCommand(launcher, 'resolve', argv);
    const child = relative(launcher.home, result.root);
    if (result.host !== launcher.host || !/^[0-9a-f]{40}$/.test(result.commit) ||
      !digest.test(result.record_sha256) || !digest.test(result.archive_sha256) ||
      typeof result.version !== 'string' || !result.version ||
      !isAbsolute(result.root) || !child || child === '..' || child.startsWith('../') || isAbsolute(child) ||
      typeof result.installed !== 'boolean' || result.source !== (config.selector ? 'argument' : 'project')) {
      throw new Error('launcher did not return a signed decision for this host and job');
    }
    return result;
  } catch (error) {
    if (!config.selector && error instanceof ToolchainRefusal && error.field === 'toolchain') {
      error.message += ' Run hirsel toolchain pin SPEC in the project, or specify version or channel.';
    }
    throw error;
  }
}

export async function installToolchain(launcher: Launcher, config: Config, decision: Decision,
  files: { archive?: string; exportArchive?: string },
): Promise<Reuse> {
  const argv = ['--record', decision.record_sha256, '--verify', config.verify];
  if (config.targets.length) argv.push('--targets', config.targets.join(','));
  if (config.checksum) argv.push('--checksum', config.checksum);
  if (files.archive) argv.push('--archive', files.archive);
  if (files.exportArchive) argv.push('--export-archive', files.exportArchive);
  const result = await setupCommand(launcher, 'install', argv,
    config.verify === 'signature+attestation' ? config.token : undefined);
  if (result.host !== decision.host || result.version !== decision.version || result.commit !== decision.commit ||
    result.record_sha256 !== decision.record_sha256 || result.archive_sha256 !== decision.archive_sha256 ||
    result.root !== decision.root || result.installed !== true || !reuseKinds.includes(result.reused)) {
    throw new Error('launcher installed a different decision than it resolved');
  }
  return result.reused;
}

export function corruptArchive(error: unknown): boolean {
  return error instanceof ToolchainRefusal && error.code === 'IntegrityFailure' && error.field === 'archive';
}
