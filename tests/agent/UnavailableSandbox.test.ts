import { IsolatedRuntime } from '../../src/agent/runtime/IsolatedRuntime.js';
import { createSandboxManager } from '../../src/agent/runtime/createSandboxManager.js';

jest.mock('isolated-vm', () => {
  throw new Error('native binary unavailable');
});

it('fails closed when the native sandbox cannot load, even with the former override', async () => {
  const override = process.env.KUBE_MCP_FORCE_VM_SANDBOX;
  process.env.KUBE_MCP_FORCE_VM_SANDBOX = '1';
  try {
    await expect(IsolatedRuntime.create()).rejects.toThrow('no unsafe fallback');
    await expect(createSandboxManager({} as any, { workspaceDir: '/tmp/sandbox' })).rejects.toThrow(
      'refusing to execute without isolated-vm',
    );
  } finally {
    if (override === undefined) delete process.env.KUBE_MCP_FORCE_VM_SANDBOX;
    else process.env.KUBE_MCP_FORCE_VM_SANDBOX = override;
  }
});
