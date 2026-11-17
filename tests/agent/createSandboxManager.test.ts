import { createIsolatedVmSandbox } from '../../src/agent/runtime/createSandboxManager.js';

describe('sandbox factory', () => {
  it('fails closed and disposes partially initialized runtimes', async () => {
    const dispose = jest.fn();
    class FailingSandbox {
      async initialize() {
        throw new Error('native isolate unavailable');
      }
      async run() {}
      dispose = dispose;
    }
    await expect(
      createIsolatedVmSandbox({} as any, { workspaceDir: '/tmp/sandbox' }, async () => ({
        IVMSandboxManager: FailingSandbox as any,
      })),
    ).rejects.toThrow('refusing to execute without isolated-vm');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the native runtime cannot be loaded', async () => {
    await expect(
      createIsolatedVmSandbox({} as any, { workspaceDir: '/tmp/sandbox' }, async () => {
        throw new Error('native module missing');
      }),
    ).rejects.toThrow('refusing to execute without isolated-vm');
  });
});
