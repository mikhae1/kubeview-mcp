import {
  createIsolatedVmSandboxWithFallback,
  shouldUseIsolatedVm,
} from '../../src/agent/runtime/createSandboxManager.js';
import { VmSandboxManager } from '../../src/agent/runtime/vm/VmSandboxManager.js';

describe('shouldUseIsolatedVm', () => {
  it('selects isolated-vm only for Node 24 launched without snapshots', () => {
    expect(shouldUseIsolatedVm('24.9.0', ['--no-node-snapshot'], false)).toBe(true);
    expect(shouldUseIsolatedVm('24.9.0', [], false)).toBe(false);
  });

  it.each(['20.19.0', '22.18.0', '25.0.0', '26.0.0'])('uses node:vm on Node %s', (version) => {
    expect(shouldUseIsolatedVm(version, ['--no-node-snapshot'], false)).toBe(false);
  });

  it('honors the force-VM override', () => {
    expect(shouldUseIsolatedVm('24.9.0', ['--no-node-snapshot'], true)).toBe(false);
  });

  it('warns and falls back when isolated-vm initialization fails', async () => {
    const warn = jest.fn();
    class FailingSandbox {
      async initialize() {
        throw new Error('native isolate unavailable');
      }
      async run() {}
      async dispose() {}
    }

    const runtime = await createIsolatedVmSandboxWithFallback(
      {} as any,
      { workspaceDir: '/tmp/kube-mcp-sandbox-test', logger: { warn } as any },
      async () => ({ IVMSandboxManager: FailingSandbox as any }),
    );

    expect(runtime).toBeInstanceOf(VmSandboxManager);
    expect(warn).toHaveBeenCalledWith(
      'Failed to initialize isolated-vm sandbox, falling back to VM sandbox.',
      expect.objectContaining({ error: expect.any(Error) }),
    );
  });
});
