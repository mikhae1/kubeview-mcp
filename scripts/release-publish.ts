#!/usr/bin/env tsx

import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const rootDir = process.cwd();

type RunnerResult = {
  status: number;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
};

type RunnerOptions = {
  interactive?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
};

export type Runner = (command: string, args: string[], options?: RunnerOptions) => RunnerResult;

type PublishStep = 'all' | 'commit' | 'tag' | 'npm' | 'git' | 'mcp';

type PackageInfo = {
  name: string;
  version: string;
};

type McpPublisherPermission = {
  action?: string;
  resource?: string;
};

type McpPublisherClaims = {
  exp?: number;
  permissions?: McpPublisherPermission[];
};

function readPackageInfo(cwd = rootDir): PackageInfo {
  const packageJsonPath = join(cwd, 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as PackageInfo;
  return {
    name: packageJson.name,
    version: packageJson.version,
  };
}

export function createRunner(
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdout?: Pick<NodeJS.WriteStream, 'write'>;
    stderr?: Pick<NodeJS.WriteStream, 'write'>;
  } = {},
): Runner {
  const {
    cwd = rootDir,
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  } = options;

  return (command, args, commandOptions = {}) => {
    const { interactive = false, quiet = false } = commandOptions;
    const result = spawnSync(command, args, {
      cwd,
      env: { ...env, ...(commandOptions.env || {}) },
      encoding: 'utf8',
      stdio: interactive ? 'inherit' : 'pipe',
    });

    const normalized: RunnerResult = {
      status: result.status ?? (result.error ? 1 : 0),
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr: typeof result.stderr === 'string' ? result.stderr : '',
      error: result.error,
    };

    if (!interactive && !quiet) {
      if (normalized.stdout) stdout.write(normalized.stdout);
      if (normalized.stderr) stderr.write(normalized.stderr);
    }

    return normalized;
  };
}

function formatCommand(command: string, args: string[]): string {
  return [command, ...args].join(' ');
}

function describeFailure(command: string, args: string[], result: RunnerResult): string {
  if (result.error?.code === 'ENOENT') {
    return `Command not found: ${command}`;
  }
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  const details = stderr || stdout;
  return details
    ? `${formatCommand(command, args)} failed: ${details}`
    : `${formatCommand(command, args)} failed with exit code ${result.status}`;
}

function assertSuccess(command: string, args: string[], result: RunnerResult): RunnerResult {
  if (result.status === 0 && !result.error) {
    return result;
  }

  throw new Error(describeFailure(command, args, result));
}

function runCommand(
  runner: Runner,
  command: string,
  args: string[],
  options?: RunnerOptions,
): RunnerResult {
  return runner(command, args, options);
}

function hasStagedChanges(runner: Runner): boolean {
  const result = runCommand(runner, 'git', ['diff', '--cached', '--quiet'], { quiet: true });
  if (result.status === 0) {
    return false;
  }
  if (result.status === 1) {
    return true;
  }

  throw new Error(describeFailure('git', ['diff', '--cached', '--quiet'], result));
}

function getCurrentBranch(runner: Runner): string {
  const result = assertSuccess(
    'git',
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    runCommand(runner, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'], { quiet: true }),
  );
  const branch = result.stdout.trim();
  if (!branch || branch === 'HEAD') {
    throw new Error('Refusing to publish from a detached HEAD');
  }
  return branch;
}

function tagExists(runner: Runner, tagName: string): boolean {
  const args = ['rev-parse', '-q', '--verify', `refs/tags/${tagName}`];
  const result = runCommand(runner, 'git', args, { quiet: true });
  if (result.status === 0) {
    return true;
  }
  if (result.status === 1) {
    return false;
  }

  throw new Error(describeFailure('git', args, result));
}

function npmVersionExists(runner: Runner, packageName: string, version: string): boolean {
  const result = runCommand(runner, 'npm', ['view', `${packageName}@${version}`, 'version'], {
    quiet: true,
  });
  return result.status === 0;
}

function ensureNpmLogin(runner: Runner): void {
  const whoAmIResult = runCommand(runner, 'npm', ['whoami'], { quiet: true });
  if (whoAmIResult.status === 0) {
    return;
  }

  assertSuccess('npm', ['login'], runCommand(runner, 'npm', ['login'], { interactive: true }));
}

function isDuplicateMcpVersion(output: string): boolean {
  return output.includes('invalid version: cannot publish duplicate version');
}

function isNpmVersionNotYetVisible(output: string): boolean {
  return /NPM package '[^']+' exists, but version '[^']+' was not found/.test(output);
}

const DEFAULT_MCP_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000];

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type McpPublisherInvocation = {
  command: string;
  prefixArgs: string[];
};

function getMcpPublisherInvocations(): McpPublisherInvocation[] {
  return [
    { command: 'mcp-publisher', prefixArgs: [] },
    { command: 'npx', prefixArgs: ['-y', 'mcp-publisher'] },
  ];
}

function buildMcpPublisherArgs(
  invocation: McpPublisherInvocation,
  args: string[],
): [string, string[]] {
  return [invocation.command, [...invocation.prefixArgs, ...args]];
}

function findAvailableMcpPublisher(runner: Runner): McpPublisherInvocation | null {
  for (const invocation of getMcpPublisherInvocations()) {
    const [command, args] = buildMcpPublisherArgs(invocation, ['--help']);
    const result = runCommand(runner, command, args, { quiet: true });
    if (result.error?.code === 'ENOENT') {
      continue;
    }
    if (result.status === 0) {
      return invocation;
    }
  }
  return null;
}

function parseMcpPublisherClaims(token: string): McpPublisherClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as McpPublisherClaims;
  } catch {
    return null;
  }
}

function readMcpPublisherToken(homeDir = homedir()): string | null {
  const tokenPath = join(homeDir, '.config', 'mcp-publisher', 'token.json');
  try {
    const data = JSON.parse(readFileSync(tokenPath, 'utf8')) as { token?: string };
    return data.token || null;
  } catch {
    return null;
  }
}

function permissionMatchesServer(permission: McpPublisherPermission, serverName: string): boolean {
  if (permission.action !== 'publish' || !permission.resource) {
    return false;
  }

  if (permission.resource.endsWith('*')) {
    return serverName.startsWith(permission.resource.slice(0, -1));
  }

  return permission.resource === serverName;
}

export function isMcpPublisherLoggedIn(homeDir = homedir(), requiredServerName?: string): boolean {
  const token = readMcpPublisherToken(homeDir);
  if (!token) {
    return false;
  }

  const claims = parseMcpPublisherClaims(token);
  if (!claims || typeof claims.exp !== 'number') {
    return false;
  }

  if (claims.exp <= Math.floor(Date.now() / 1000) + 60) {
    return false;
  }

  return requiredServerName
    ? (claims.permissions || []).some((permission) =>
        permissionMatchesServer(permission, requiredServerName),
      )
    : true;
}

function readMcpServerName(cwd = rootDir): string {
  const serverJsonPath = join(cwd, 'server.json');
  const serverJson = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as { name?: string };
  if (!serverJson.name) {
    throw new Error('server.json must contain a name before publishing');
  }
  return serverJson.name;
}

function ensureMcpLogin(runner: Runner, serverName: string, homeDir?: string): void {
  const hasValidToken = isMcpPublisherLoggedIn(homeDir);
  if (hasValidToken && isMcpPublisherLoggedIn(homeDir, serverName)) {
    return;
  }

  const invocation = findAvailableMcpPublisher(runner);
  if (!invocation) {
    return;
  }

  if (hasValidToken) {
    console.log(
      `Stored MCP publisher credentials cannot publish ${serverName}; logging out before reauthentication`,
    );
    const [logoutCommand, logoutArgs] = buildMcpPublisherArgs(invocation, ['logout']);
    assertSuccess(
      logoutCommand,
      logoutArgs,
      runCommand(runner, logoutCommand, logoutArgs, { quiet: true }),
    );
  }

  const [command, args] = buildMcpPublisherArgs(invocation, ['login', 'github']);
  assertSuccess(command, args, runCommand(runner, command, args, { interactive: true }));
}

export function publishMcp(
  options: {
    runner?: Runner;
    cwd?: string;
    homeDir?: string;
    retryDelaysMs?: number[];
    sleep?: (ms: number) => void;
  } = {},
): 'published' | 'skipped' {
  const cwd = options.cwd || rootDir;
  const runner = options.runner || createRunner({ cwd });
  const { retryDelaysMs = DEFAULT_MCP_RETRY_DELAYS_MS, sleep = sleepSync } = options;
  const serverName = readMcpServerName(cwd);
  ensureMcpLogin(runner, serverName, options.homeDir);

  for (let attempt = 0; ; attempt++) {
    try {
      return publishMcpOnce(runner);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= retryDelaysMs.length || !isNpmVersionNotYetVisible(message)) {
        throw error;
      }
      const delay = retryDelaysMs[attempt];
      console.log(
        `npm version not visible to the MCP registry yet, retrying in ${delay / 1000}s (${attempt + 1}/${retryDelaysMs.length})`,
      );
      sleep(delay);
    }
  }
}

function publishMcpOnce(runner: Runner): 'published' | 'skipped' {
  for (const invocation of getMcpPublisherInvocations()) {
    const [command, args] = buildMcpPublisherArgs(invocation, ['publish', 'server.json']);
    const result = runCommand(runner, command, args, { quiet: true });
    const output = `${result.stdout}\n${result.stderr}`;

    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }

    if (result.status === 0 && !result.error) {
      return 'published';
    }
    if (isDuplicateMcpVersion(output)) {
      console.log('Version already published to MCP registry, skipping');
      return 'skipped';
    }

    if (result.error?.code !== 'ENOENT') {
      throw new Error(describeFailure(command, args, result));
    }
  }

  throw new Error(
    'Unable to publish to the MCP registry because neither `mcp-publisher` nor `npx mcp-publisher` is available',
  );
}

function runCommit(runner: Runner, version: string): 'committed' | 'skipped' {
  if (!hasStagedChanges(runner)) {
    console.log('No staged changes, skipping commit');
    return 'skipped';
  }

  assertSuccess(
    'git',
    ['commit', '-m', `Release v${version}`],
    runCommand(runner, 'git', ['commit', '-m', `Release v${version}`], { interactive: true }),
  );
  return 'committed';
}

function runTag(runner: Runner, version: string): 'tagged' | 'skipped' {
  const tagName = `v${version}`;
  if (tagExists(runner, tagName)) {
    console.log(`Tag ${tagName} already exists, skipping`);
    return 'skipped';
  }

  assertSuccess(
    'git',
    ['tag', tagName],
    runCommand(runner, 'git', ['tag', tagName], { interactive: true }),
  );
  console.log(`Tagged version ${tagName}`);
  return 'tagged';
}

function runNpmPublish(
  runner: Runner,
  packageName: string,
  version: string,
): 'published' | 'skipped' {
  if (npmVersionExists(runner, packageName, version)) {
    console.log(`Version ${version} already published to npm, skipping`);
    return 'skipped';
  }

  ensureNpmLogin(runner);
  assertSuccess('npm', ['publish'], runCommand(runner, 'npm', ['publish'], { interactive: true }));
  return 'published';
}

function runGitPush(runner: Runner): string {
  const branch = getCurrentBranch(runner);
  assertSuccess(
    'git',
    ['push', 'origin', branch, '--follow-tags'],
    runCommand(runner, 'git', ['push', 'origin', branch, '--follow-tags'], { interactive: true }),
  );
  return branch;
}

function runMcpPublish(runner: Runner, cwd: string, homeDir?: string): 'published' | 'skipped' {
  runGitPush(runner);
  return publishMcp({ runner, cwd, homeDir });
}

const stepHandlers: Record<
  Exclude<PublishStep, 'all'>,
  (context: { cwd: string; runner: Runner; packageInfo: PackageInfo; homeDir?: string }) => unknown
> = {
  commit: ({ runner, packageInfo }) => runCommit(runner, packageInfo.version),
  tag: ({ runner, packageInfo }) => runTag(runner, packageInfo.version),
  npm: ({ runner, packageInfo }) => runNpmPublish(runner, packageInfo.name, packageInfo.version),
  git: ({ runner }) => runGitPush(runner),
  mcp: ({ runner, cwd, homeDir }) => runMcpPublish(runner, cwd, homeDir),
};

export function runPublishWorkflow(
  options: {
    step?: PublishStep;
    cwd?: string;
    runner?: Runner;
    packageInfo?: PackageInfo;
    homeDir?: string;
  } = {},
): void {
  const {
    step = 'all',
    cwd = rootDir,
    runner = createRunner({ cwd }),
    packageInfo = readPackageInfo(cwd),
    homeDir,
  } = options;

  const context = { cwd, runner, packageInfo, homeDir };

  if (step === 'all') {
    stepHandlers.commit(context);
    stepHandlers.tag(context);
    stepHandlers.npm(context);
    stepHandlers.mcp(context);
    return;
  }

  const handler = stepHandlers[step];
  if (!handler) {
    throw new Error(`Unknown publish step: ${step}`);
  }

  handler(context);
}

const invokedPath = process.argv[1] || '';
const isDirectRun =
  invokedPath.endsWith('/scripts/release-publish.ts') ||
  invokedPath.endsWith('\\scripts\\release-publish.ts') ||
  invokedPath.endsWith('/scripts/release-publish.js') ||
  invokedPath.endsWith('\\scripts\\release-publish.js');

if (isDirectRun) {
  try {
    const step = (process.argv[2] as PublishStep | undefined) || 'all';
    runPublishWorkflow({ step });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
