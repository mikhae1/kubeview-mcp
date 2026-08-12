import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadCodeModeConfig } from '../../src/utils/CodeModeConfig.js';

describe('code-mode disabled tool configuration', () => {
  const previous = process.env.MCP_CODE_MODE_DISABLED_TOOLS;

  afterEach(() => {
    if (previous === undefined) delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
    else process.env.MCP_CODE_MODE_DISABLED_TOOLS = previous;
  });

  it('uses the default when neither JSON nor environment provides a value', () => {
    delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
    const directory = mkdtempSync(path.join(tmpdir(), 'kube-mcp-config-'));
    try {
      expect(loadCodeModeConfig(directory).disabledTools).toEqual(['kube_port_forward']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses JSON and lets the environment override it', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'kube-mcp-config-'));
    writeFileSync(
      path.join(directory, 'kube-mcp.code-mode.json'),
      JSON.stringify({ disabledTools: ['kube_net'] }),
    );
    try {
      delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
      expect(loadCodeModeConfig(directory).disabledTools).toEqual(['kube_net']);

      process.env.MCP_CODE_MODE_DISABLED_TOOLS = ' kube_port_forward, kube_net ';
      expect(loadCodeModeConfig(directory).disabledTools).toEqual([
        'kube_port_forward',
        'kube_net',
      ]);

      process.env.MCP_CODE_MODE_DISABLED_TOOLS = '';
      expect(loadCodeModeConfig(directory).disabledTools).toEqual([]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects putting the permanently guarded pod exec in the configurable list', () => {
    process.env.MCP_CODE_MODE_DISABLED_TOOLS = 'kube_pod_exec';
    const directory = mkdtempSync(path.join(tmpdir(), 'kube-mcp-config-'));
    try {
      expect(() => loadCodeModeConfig(directory)).toThrow('permanently guarded');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed for an invalid JSON policy instead of falling back to the example', () => {
    delete process.env.MCP_CODE_MODE_DISABLED_TOOLS;
    const directory = mkdtempSync(path.join(tmpdir(), 'kube-mcp-config-'));
    writeFileSync(
      path.join(directory, 'kube-mcp.code-mode.json'),
      JSON.stringify({ disabledTools: ['kube_pod_exec'] }),
    );
    try {
      expect(() => loadCodeModeConfig(directory)).toThrow('permanently guarded');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
