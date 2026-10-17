import {
  KubeContextError,
  getActiveKubeContext,
  listContexts,
  parseContextPolicy,
  resolveContextName,
  runInKubeContext,
  splitContextArgument,
  withContextParameter,
} from '../../src/kubernetes/KubeContexts.js';

const available = ['dev', 'staging-eu', 'staging-us', 'arn:aws:eks:eu-west-1:1:cluster/prod'];

describe('KubeContexts', () => {
  describe('parseContextPolicy', () => {
    it('returns undefined when unset so every context is allowed', () => {
      expect(parseContextPolicy(undefined)).toBeUndefined();
      expect(parseContextPolicy(' , ')).toBeUndefined();
    });

    it('parses patterns, aliases, and explicit names', () => {
      const policy = parseContextPolicy(
        'dev, staging-*, prod=arn:aws:eks:eu-west-1:1:cluster/prod',
      )!;
      expect(policy.aliases.get('prod')).toBe('arn:aws:eks:eu-west-1:1:cluster/prod');
      expect(policy.explicit).toEqual(['dev', 'arn:aws:eks:eu-west-1:1:cluster/prod']);
      expect(policy.patterns.map((pattern) => pattern.test('staging-us'))).toEqual([false, true]);
    });

    it('rejects wildcard alias targets', () => {
      expect(() => parseContextPolicy('staging=staging-*')).toThrow('Invalid MCP_KUBE_CONTEXTS');
    });
  });

  describe('resolveContextName', () => {
    const policy = parseContextPolicy('dev,staging-*,prod=arn:aws:eks:eu-west-1:1:cluster/prod');

    it('falls back to the default context and allows everything without a policy', () => {
      expect(resolveContextName(undefined, { available, defaultContext: 'dev' })).toBe('dev');
      expect(resolveContextName('staging-us', { available, defaultContext: 'dev' })).toBe(
        'staging-us',
      );
    });

    it('resolves aliases and enforces the allowlist', () => {
      expect(resolveContextName('prod', { available, policy })).toBe(
        'arn:aws:eks:eu-west-1:1:cluster/prod',
      );
      expect(resolveContextName('staging-eu', { available, policy })).toBe('staging-eu');
      expect(() =>
        resolveContextName('dev', {
          available,
          policy: parseContextPolicy('staging-*'),
        }),
      ).toThrow(KubeContextError);
    });

    it('applies the allowlist to the implicit default but always allows the pinned context', () => {
      const stagingOnly = parseContextPolicy('staging-*');
      expect(() =>
        resolveContextName(undefined, { available, defaultContext: 'dev', policy: stagingOnly }),
      ).toThrow("Kubernetes context 'dev' is not allowed by MCP_KUBE_CONTEXTS");
      expect(
        resolveContextName(undefined, {
          available,
          defaultContext: 'dev',
          pinnedContext: 'dev',
          policy: stagingOnly,
        }),
      ).toBe('dev');
    });

    it('reports unknown contexts with the available choices', () => {
      expect(() => resolveContextName('qa', { available, policy })).toThrow(
        "Kubernetes context 'qa' was not found in kubeconfig. Available: prod, dev, staging-eu",
      );
    });

    it('requires a context when kubeconfig has no current-context', () => {
      expect(() => resolveContextName(undefined, { available })).toThrow('No Kubernetes context');
    });
  });

  it('lists allowed contexts with aliases and the default', () => {
    const listing = listContexts(
      [
        { name: 'dev', cluster: 'dev-cluster' },
        { name: 'staging-eu', cluster: 'eu', namespace: 'api' },
        { name: 'other', cluster: 'other' },
      ],
      { defaultContext: 'dev', policy: parseContextPolicy('dev,stg=staging-eu') },
    );
    expect(listing).toEqual({
      defaultContext: 'dev',
      contexts: [
        { name: 'dev', aliases: [], cluster: 'dev-cluster', namespace: 'default', isDefault: true },
        { name: 'staging-eu', aliases: ['stg'], cluster: 'eu', namespace: 'api', isDefault: false },
      ],
    });
  });

  it('adds the context argument without dropping existing properties', () => {
    const tool = withContextParameter({
      name: 'kube_list',
      inputSchema: {
        type: 'object',
        properties: { namespace: { type: 'string' } },
        additionalProperties: false,
      },
    } as any);
    expect(Object.keys((tool.inputSchema as any).properties)).toEqual(['namespace', 'context']);
    expect((tool.inputSchema as any).additionalProperties).toBe(false);
  });

  it('splits the context argument from tool arguments', () => {
    expect(splitContextArgument({ context: 'dev', name: 'api' })).toEqual({
      context: 'dev',
      args: { name: 'api' },
    });
    expect(splitContextArgument(undefined)).toEqual({ args: {} });
  });

  it('scopes the active context to async work', async () => {
    const seen = await runInKubeContext('staging-eu', async () => {
      await Promise.resolve();
      return getActiveKubeContext();
    });
    expect(seen).toBe('staging-eu');
    expect(getActiveKubeContext()).toBeUndefined();
  });
});
