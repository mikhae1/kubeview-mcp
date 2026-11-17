#!/usr/bin/env node
import { promises as fs } from 'fs';
import path from 'path';
import winston from 'winston';
import { MCPBridge } from '../agent/bridge/MCPBridge.js';
import { LocalToolBridge } from '../agent/bridge/LocalToolBridge.js';
import { createInternalCatalog } from '../index.js';
import { createSandboxManager } from '../agent/runtime/createSandboxManager.js';
import {
  parseCodeModeConfig,
  toBridgeConfig,
  type CodeModeConfig,
} from '../agent/config/CodeModeConfig.js';
import { PERMANENT_CODE_MODE_DENIALS, normalizeToolName } from '../utils/ToolPolicy.js';

interface CliOptions {
  code?: string;
  file?: string;
  config?: string;
  help?: boolean;
}

function parseArgs(): CliOptions {
  const args = process.argv.slice(2);
  const options: CliOptions = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-c' || arg === '--code') {
      options.code = args[++i];
    } else if (arg === '-f' || arg === '--file') {
      options.file = args[++i];
    } else if (arg === '--config') {
      options.config = args[++i];
    } else if (arg === '-h' || arg === '--help') {
      options.help = true;
    } else if (!arg.startsWith('-') && !options.code && !options.file) {
      // Treat first non-flag argument as inline code
      options.code = arg;
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`
Usage: kubeview-mcp-code-mode [options] [code]

Run TypeScript code in the kubeview-mcp sandbox with access to Kubernetes, Helm, and Argo tools.

Options:
  -c, --code <code>    Inline TypeScript code to execute
  -f, --file <path>    Path to TypeScript file to execute
  --config <path>      Path to code-mode config (default: kube-mcp.code-mode.json)
  -h, --help           Show this help message

Examples:
  # Run inline code
  npm run code-mode -- -c "const pods = await tools.kubernetes.list({}); console.log(pods);"

  # Run a file
  npm run code-mode -- -f ./my-script.ts

  # Run with piped code
  echo 'console.log(await kubeMetrics({}));' | npm run code-mode

  # Run default workspace/main.ts
  npm run code-mode

Available namespaces in sandbox:
  tools.kubernetes.*, tools.helm.*, tools.argo.*, tools.argocd.*, tools.other.*
  tools.list(), tools.search(), tools.help(), tools.call(), tools.servers(), tools.disabled()
  fs.readFile(), fs.writeFile(), fs.listDir(), fs.exists()

Security:
  kube_pod_exec is always unavailable. Configure kube_port_forward with disabledTools or
  MCP_CODE_MODE_DISABLED_TOOLS; standalone mode has no trusted pod-exec approval UI.
`);
}

async function readStdin(): Promise<string | undefined> {
  // Check if stdin has data (non-TTY means piped input)
  if (process.stdin.isTTY) {
    return undefined;
  }

  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      process.stdin.pause();
      resolve(data.trim() || undefined);
    };

    const onData = (chunk: string) => {
      data += chunk;
      // Input is actually flowing, so stop guarding against the "nothing
      // piped in" case below and wait for the stream to fully end instead.
      clearTimeout(idleTimer);
    };
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);

    // stdin can be non-TTY without anything actually being piped in (e.g. a
    // redirected but already-closed descriptor). Give it a brief grace
    // period to see whether any data shows up before falling back to
    // running the default/flag-provided entry file instead.
    const idleTimer = setTimeout(finish, 100);
  });
}

async function main(): Promise<void> {
  const options = parseArgs();

  if (options.help) {
    printHelp();
    return;
  }

  const logger = winston.createLogger({
    level: process.env.MCP_LOG_LEVEL || 'info',
    format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
    transports: [new winston.transports.Console()],
  });

  const configPath = path.resolve(
    options.config ?? process.env.KUBE_MCP_CODE_MODE_CONFIG ?? 'kube-mcp.code-mode.json',
  );

  const config = await loadConfig(configPath, logger);
  const disabledTools = resolveDisabledTools(config.disabledTools);
  const workspaceDir = path.resolve(config.workspaceDir);

  await ensureWorkspaceStructure(workspaceDir, logger);

  const bridgeOptions = {
    enablePII: config.enablePII,
    logger,
    deniedTools: [...PERMANENT_CODE_MODE_DENIALS, ...disabledTools],
  };
  const bridge = config.servers.length
    ? new MCPBridge(toBridgeConfig(config), bridgeOptions)
    : new LocalToolBridge((await createInternalCatalog()).server, bridgeOptions);

  let sandbox: Awaited<ReturnType<typeof createSandboxManager>> | undefined;
  let tempFile: string | undefined;
  try {
    if (bridge instanceof MCPBridge) {
      logger.info('Connecting to configured MCP servers...');
      await bridge.initialize();
    }
    sandbox = await createSandboxManager(bridge, {
      workspaceDir,
      memoryLimitMb: config.sandbox.memoryLimitMb,
      timeoutMs: config.sandbox.timeoutMs,
      logger,
    });

    // Determine what code to run
    let entryFile: string;

    // Check for inline code, file path, or stdin
    const code = options.code ?? (options.file ? undefined : await readStdin());

    if (code) {
      // Write inline code to temp file
      tempFile = path.join(workspaceDir, `.temp-${Date.now()}.ts`);
      await fs.writeFile(tempFile, code, 'utf-8');
      entryFile = tempFile;
      logger.info('Executing inline code...');
    } else if (options.file) {
      entryFile = path.resolve(options.file);
      logger.info(`Executing file: ${entryFile}`);
    } else {
      entryFile = process.env.KUBE_MCP_AGENT_ENTRY || path.join(workspaceDir, 'main.ts');
      logger.info(`Executing default entry: ${entryFile}`);
    }

    await sandbox.run(entryFile);
  } finally {
    // Cleanup temp file
    if (tempFile) {
      try {
        await fs.unlink(tempFile);
      } catch {
        // Ignore cleanup errors
      }
    }
    await sandbox?.dispose();
    await bridge.close();
  }
}

async function loadConfig(configPath: string, logger: winston.Logger): Promise<CodeModeConfig> {
  if (!(await fileExists(configPath))) {
    logger.warn(`Config not found at ${configPath}, using defaults`);
    return {
      workspaceDir: './workspace',
      enablePII: false,
      disabledTools: ['kube_port_forward'],
      sandbox: {
        memoryLimitMb: 256,
        timeoutMs: 30000,
      },
      servers: [],
    };
  }
  const content = await fs.readFile(configPath, 'utf-8');
  return parseCodeModeConfig(JSON.parse(content));
}

function resolveDisabledTools(jsonValue: string[]): string[] {
  const envValue = process.env.MCP_CODE_MODE_DISABLED_TOOLS;
  const selected =
    envValue === undefined
      ? jsonValue
      : envValue
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
  const normalized = [...new Set(selected.map(normalizeToolName))];
  if (normalized.includes('kube_pod_exec')) {
    throw new Error('kube_pod_exec is permanently guarded and cannot be configured');
  }
  return normalized;
}

async function ensureWorkspaceStructure(
  workspaceDir: string,
  logger: winston.Logger,
): Promise<void> {
  await fs.mkdir(workspaceDir, { recursive: true });
  const skillsDir = path.join(workspaceDir, 'skills');
  await fs.mkdir(skillsDir, { recursive: true });

  const skillDoc = path.join(skillsDir, 'SKILL.md');
  if (!(await fileExists(skillDoc))) {
    await fs.writeFile(
      skillDoc,
      '# Skills Directory\n\nDocument reusable agent snippets here. Provide intent, inputs, and outputs for each skill.',
      'utf-8',
    );
  }

  const entryFile = path.join(workspaceDir, 'main.ts');
  if (!(await fileExists(entryFile))) {
    logger.info(`Creating starter agent script at ${entryFile}`);
    await fs.writeFile(
      entryFile,
      `// Default entry point - edit this file or use -c flag for inline code
console.log('kubeview-mcp code-mode ready');
console.log('Available tools:', tools.list().map(t => t.name).join(', '));
`,
      'utf-8',
    );
  }
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

main().catch((error) => {
  console.error('Code-mode execution failed:', error);
  process.exit(1);
});
