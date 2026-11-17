import type { ToolBridge } from '../bridge/MCPBridge.js';
import type { SandboxOptions, SandboxRuntime } from './types.js';

type InitializableSandboxRuntime = SandboxRuntime & { initialize(): Promise<void> };
type IsolatedVmLoader = () => Promise<{
  IVMSandboxManager: new (
    bridge: ToolBridge,
    options: SandboxOptions,
  ) => InitializableSandboxRuntime;
}>;

const loadIsolatedVmManager: IsolatedVmLoader = () => import('./ivm/IVMSandboxManager.js');

export async function createSandboxManager(
  bridge: ToolBridge,
  options: SandboxOptions,
): Promise<SandboxRuntime> {
  return createIsolatedVmSandbox(bridge, options);
}

export async function createIsolatedVmSandbox(
  bridge: ToolBridge,
  options: SandboxOptions,
  loadManager: IsolatedVmLoader = loadIsolatedVmManager,
): Promise<SandboxRuntime> {
  let manager: InitializableSandboxRuntime | undefined;
  try {
    const { IVMSandboxManager } = await loadManager();
    manager = new IVMSandboxManager(bridge, options);
    await manager.initialize();
    return manager;
  } catch (error) {
    await manager?.dispose();
    throw new Error('Sandbox isolation unavailable; refusing to execute without isolated-vm.', {
      cause: error,
    });
  }
}
