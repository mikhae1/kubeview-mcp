import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const root = process.cwd();
const nodeArgs = [
  '--no-node-snapshot',
  '--import',
  path.join(root, 'bin/node-environment.js'),
  '--import',
  'tsx',
];

function environment(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  delete env.MCP_MODE;
  delete env.MCP_CODE_MODE_DISABLED_TOOLS;
  return {
    ...env,
    ELECTRON_RUN_AS_NODE: '1',
    MCP_ARGO_TOOLS: 'off',
    MCP_ARGOCD_TOOLS: 'off',
    MCP_TRANSPORT: 'stdio',
    MCP_LOG_LEVEL: 'error',
  };
}

it('starts in code mode by default and executes TypeScript through MCP stdio', async () => {
  const client = new Client({ name: 'code-mode-startup-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...nodeArgs, path.join(root, 'src/cli/cli.ts')],
    env: environment(),
    stderr: 'pipe',
  });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'run_code',
      'kube_pod_exec',
    ]);
    const result = await client.callTool({
      name: 'run_code',
      arguments: {
        code: `const answer: number = await Promise.resolve(42);
          return { answer, process: typeof process, diagnosis: tools.help('kube_diagnose')?.name };`,
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      success: true,
      result: { answer: 42, process: 'undefined', diagnosis: 'kube_diagnose' },
    });
  } finally {
    await client.close();
  }
});

it('gives standalone code mode the internal catalog without spawning another MCP server', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'kubeview-startup-'));
  const configPath = path.join(directory, 'config.json');
  writeFileSync(configPath, JSON.stringify({ workspaceDir: directory }));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...nodeArgs,
        path.join(root, 'src/cli/code-mode.ts'),
        '--config',
        configPath,
        '-c',
        'console.info(tools.list().map(tool => tool.name));',
      ],
      { env: { ...environment(), MCP_LOG_LEVEL: 'info' }, timeout: 8000 },
    );
    expect(stdout).toContain('tools.kubernetes.list');
    expect(stdout).toContain('tools.kubernetes.diagnose');
    expect(stdout).toContain('tools.kubernetes.metrics');
    expect(stdout).not.toContain('tools.other.runCode');
    expect(stdout).not.toContain('tools.kubernetes.podExec');
    expect(stdout).not.toContain('tools.kubernetes.portForward');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
