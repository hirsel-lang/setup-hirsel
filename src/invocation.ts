import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { getState, saveState } from '@actions/core';

declare const FIXTURE_BUNDLE: boolean;

const prefix = 'setup-hirsel-';
const stateKey = 'invocation';

export function invocationPaths(directory: string) {
  const bin = join(directory, 'bin');
  return {
    directory,
    id: basename(directory),
    bin,
    launcher: join(bin, 'hirsel'),
    home: join(directory, 'manager'),
    cacheHome: join(directory, 'xdg-cache'),
    packageStore: join(directory, 'xdg-cache', 'hirsel', 'packages'),
  };
}

export async function createInvocation() {
  const temp = await runnerTemp();
  const paths = invocationPaths(await mkdtemp(join(temp, prefix)));
  try {
    saveState(stateKey, paths.directory);
    await chmod(paths.directory, 0o700);
    await mkdir(paths.bin, { mode: 0o700 });
    return paths;
  } catch (error) {
    await rm(paths.directory, { recursive: true, force: true });
    throw error;
  }
}

export async function previousInvocation() {
  const directory = getState(stateKey);
  if (!directory) return undefined;
  const temp = await runnerTemp();
  if (dirname(directory) !== temp || !/^setup-hirsel-[a-zA-Z0-9]{6}$/.test(basename(directory))) {
    throw new Error('invalid setup-hirsel post directory');
  }
  const stat = await lstat(directory, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw new Error('unsafe setup-hirsel post directory');
  return invocationPaths(directory);
}

async function runnerTemp() {
  const value = process.env.RUNNER_TEMP;
  if (!value || !isAbsolute(value)) throw new Error('RUNNER_TEMP must name an absolute runner scratch directory');
  return realpath(value);
}

export class LauncherError extends Error {
  readonly exit: number | string | null;
  readonly stdout: string;
  constructor(exit: number | string | null, stdout: string, stderr: string) {
    super(stderr.trim() || `Hirsel exited with ${exit ?? 'an unknown error'}`);
    this.exit = exit;
    this.stdout = stdout;
  }
}

// Start with an allowlist: action inputs, the Actions service token, GitHub
// credentials and the selection from any earlier setup must not reach this
// process. Construct argv directly; never interpolate a shell command.
export function launcherEnvironment(paths: ReturnType<typeof invocationPaths>, offline: boolean, record?: string) {
  const env: NodeJS.ProcessEnv = {
    HIRSEL_HOME: paths.home,
    HIRSEL_OFFLINE: offline ? '1' : '0',
    XDG_CACHE_HOME: paths.cacheHome,
  };
  if (record) env.HIRSEL_TOOLCHAIN = `record:${record}`;
  if (typeof FIXTURE_BUNDLE !== 'undefined' && FIXTURE_BUNDLE) {
    env.HIRSEL_QUALIFICATION_DIR = process.env.HIRSEL_QUALIFICATION_DIR;
  }
  const system = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'XDG_RUNTIME_DIR'];
  for (const key of system) if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}

export function invoke(launcher: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(launcher, args, { cwd, env, maxBuffer: 1024 * 1024, shell: false }, (error, stdout, stderr) => {
      if (error) reject(new LauncherError(error.code ?? error.signal ?? null, stdout, stderr));
      else resolve(stdout);
    });
    // The native command may refuse before reading its optional token.
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.stdin?.end(stdin);
  });
}
