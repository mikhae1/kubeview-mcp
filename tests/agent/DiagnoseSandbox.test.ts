import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { writeFileSync } from 'fs';
import { IVMSandboxManager } from '../../src/agent/runtime/ivm/IVMSandboxManager.js';
import { RunCodeTool } from '../../src/tools/RunCodeTool.js';
import { ToolSchemaIntrospector } from '../../src/agent/codegen/ToolSchemaIntrospector.js';
import { KubeDiagnoseTool } from '../../src/tools/kubernetes/KubeDiagnoseTool.js';
import type { MCPBridge } from '../../src/agent/bridge/MCPBridge.js';

const tool = new KubeDiagnoseTool();
const client = {
  getCurrentNamespace: () => 'ns',
  getCurrentContext: () => 'ctx',
  core: {
    readNamespacedPod: async () => ({
      metadata: { name: 'app', namespace: 'ns', uid: 'u' },
      spec: {},
      status: { phase: 'Succeeded' },
    }),
    listNamespacedEvent: async () => ({ items: [] }),
  },
};
const registration = {
  qualifiedName: 'cluster__kube_diagnose',
  toolName: 'kube_diagnose',
  server: 'cluster',
  tool: tool.tool,
};
function bridge() {
  return {
    getRegisteredTools: () => [registration],
    callTool: jest.fn(async (_name: string, params: unknown) =>
      tool.execute(params, client as any),
    ),
  };
}
const code = `(async () => ({ names: tools.list().map(t => t.name), result: await tools.kubernetes.diagnose({ name: 'app' }) }))()`;

it('discovers, types, and invokes diagnosis through run_code', async () => {
  const b = bridge();
  const schema = new ToolSchemaIntrospector(b as any).collectToolSchemas()[0].inputSchema;
  const runtime = new RunCodeTool(undefined, '/nonexistent-diagnose-manifest');
  (runtime as any).cachedManifest = [
    {
      server: 'cluster',
      tools: [
        { name: 'kube_diagnose', qualifiedName: registration.qualifiedName, inputSchema: schema },
      ],
    },
  ];
  runtime.setToolExecutor((name, params) => b.callTool(name, params));
  expect(runtime.generateGlobalDts()).toContain('diagnose(args:');
  expect(runtime.generateGlobalDts()).toContain('resourceType?: string');
  const response = await runtime.execute({ code: `return await ${code};` });
  expect(response).toMatchObject({
    success: true,
    result: {
      names: ['tools.kubernetes.diagnose'],
      result: { health: 'healthy', target: { name: 'app' } },
    },
  });
});

it('discovers and invokes diagnosis through the standalone isolated runtime', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'diagnose-ivm-'));
  const b = bridge();
  const runtime = new IVMSandboxManager(b as unknown as MCPBridge, {
    workspaceDir: dir,
    timeoutMs: 5000,
  });
  const entry = path.join(dir, 'main.ts');
  writeFileSync(entry, `await tools.kubernetes.diagnose({ name: 'app' });`);
  try {
    await runtime.run(entry);
    expect(b.callTool).toHaveBeenCalledWith('cluster__kube_diagnose', { name: 'app' });
  } finally {
    await runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
