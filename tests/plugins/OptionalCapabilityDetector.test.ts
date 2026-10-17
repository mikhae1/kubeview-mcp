import { KubernetesClient } from '../../src/kubernetes/KubernetesClient.js';
import {
  clearOptionalCapabilityCache,
  detectOptionalCapabilities,
} from '../../src/plugins/OptionalCapabilityDetector.js';

jest.mock('../../src/kubernetes/KubernetesClient.js');

describe('optional capability detection', () => {
  const envNames = [
    'MCP_ARGO_TOOLS',
    'MCP_ARGOCD_TOOLS',
    'MCP_DISABLE_ARGO_PLUGIN',
    'MCP_DISABLE_ARGOCD_PLUGIN',
    'ARGOCD_SERVER',
    'ARGOCD_AUTH_TOKEN',
    'MCP_KUBE_CONTEXTS',
  ] as const;
  const original = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  const getRaw = jest.fn();

  beforeEach(() => {
    clearOptionalCapabilityCache();
    jest.clearAllMocks();
    for (const name of envNames) delete process.env[name];
    (KubernetesClient as unknown as jest.Mock).mockImplementation(() => ({
      getCurrentContext: () => 'dev-context',
      refreshCurrentContext: jest.fn().mockResolvedValue(undefined),
      getRaw,
    }));
  });

  afterAll(() => {
    for (const name of envNames) {
      const value = original[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('detects Argo and Argo CD resources without consulting local CLIs', async () => {
    getRaw.mockResolvedValue({
      resources: [{ name: 'workflows' }, { name: 'cronworkflows' }, { name: 'applications' }],
    });
    await expect(detectOptionalCapabilities()).resolves.toEqual({
      argo: true,
      argoWorkflows: true,
      argoCronWorkflows: true,
      argocd: true,
    });
    expect(getRaw).toHaveBeenCalledWith('/apis/argoproj.io/v1alpha1');
  });

  it('omits capabilities on discovery failure and caches by context for 60 seconds', async () => {
    getRaw.mockRejectedValue(new Error('forbidden'));
    const first = await detectOptionalCapabilities({}, 1_000);
    const cached = await detectOptionalCapabilities({}, 60_999);
    expect(first).toEqual({
      argo: false,
      argoWorkflows: false,
      argoCronWorkflows: false,
      argocd: false,
    });
    expect(cached).toEqual(first);
    expect(getRaw).toHaveBeenCalledTimes(1);

    await detectOptionalCapabilities({}, 61_000);
    expect(getRaw).toHaveBeenCalledTimes(2);
  });

  it('registers capabilities found in any exact context named by MCP_KUBE_CONTEXTS', async () => {
    process.env.MCP_KUBE_CONTEXTS = 'dev-context,staging-*,ops=ops-context';
    const probed: Array<string | undefined> = [];
    (KubernetesClient as unknown as jest.Mock).mockImplementation(
      (config: { context?: string } = {}) => ({
        getCurrentContext: () => config.context ?? 'dev-context',
        getRaw: jest.fn(async () => {
          probed.push(config.context);
          return config.context === 'ops-context'
            ? { resources: [{ name: 'applications' }] }
            : { resources: [] };
        }),
      }),
    );

    await expect(detectOptionalCapabilities()).resolves.toEqual({
      argo: false,
      argoWorkflows: false,
      argoCronWorkflows: false,
      argocd: true,
    });
    expect(probed).toEqual([undefined, 'ops-context']);
  });

  it('enables remote Argo CD without discovery when Argo is off', async () => {
    process.env.MCP_ARGO_TOOLS = 'off';
    process.env.ARGOCD_SERVER = 'argocd.example.com';
    process.env.ARGOCD_AUTH_TOKEN = 'secret';
    await expect(detectOptionalCapabilities()).resolves.toEqual({
      argo: false,
      argoWorkflows: false,
      argoCronWorkflows: false,
      argocd: true,
    });
    expect(getRaw).not.toHaveBeenCalled();
  });

  it('honors explicit overrides and legacy off aliases', async () => {
    process.env.MCP_ARGO_TOOLS = 'on';
    process.env.MCP_ARGOCD_TOOLS = 'off';
    await expect(detectOptionalCapabilities()).resolves.toEqual({
      argo: true,
      argoWorkflows: true,
      argoCronWorkflows: true,
      argocd: false,
    });

    clearOptionalCapabilityCache();
    delete process.env.MCP_ARGO_TOOLS;
    delete process.env.MCP_ARGOCD_TOOLS;
    process.env.MCP_DISABLE_ARGO_PLUGIN = '1';
    process.env.MCP_DISABLE_ARGOCD_PLUGIN = 'true';
    await expect(detectOptionalCapabilities()).resolves.toEqual({
      argo: false,
      argoWorkflows: false,
      argoCronWorkflows: false,
      argocd: false,
    });
  });
});
