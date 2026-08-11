import { isInputRequiredResult, type ServerContext } from '@modelcontextprotocol/server';
import {
  SensitiveToolApprovalGuard,
  withSensitiveToolAnnotations,
} from '../../src/security/SensitiveToolApproval.js';

function context(state?: unknown, inputResponses?: Record<string, unknown>): ServerContext {
  return {
    mcpReq: {
      requestState: () => state,
      inputResponses,
    },
  } as unknown as ServerContext;
}

function deniedText(result: unknown): string {
  return JSON.stringify(result);
}

describe('SensitiveToolApprovalGuard', () => {
  it('binds approval to the exact tool and canonical arguments', async () => {
    const guard = new SensitiveToolApprovalGuard();
    const execute = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'executed' }] });
    const params = {
      namespace: 'ops',
      podName: 'api-0',
      args: ['/bin/id'],
      timeoutSeconds: 30,
    };

    const first = await guard.authorizeAndExecute('kube_exec', params, context(), execute);
    expect(isInputRequiredResult(first)).toBe(true);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const approvalRequest = first.inputRequests?.approval;
    expect(approvalRequest).toMatchObject({ method: 'elicitation/create' });
    expect(JSON.stringify(approvalRequest)).toContain('Namespace: ops');
    expect(JSON.stringify(approvalRequest)).toContain('Pod: api-0');
    expect(JSON.stringify(approvalRequest)).toContain('[\\"/bin/id\\"]');
    expect(execute).not.toHaveBeenCalled();

    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());
    const approved = await guard.authorizeAndExecute(
      'kube_exec',
      { args: ['/bin/id'], podName: 'api-0', timeoutSeconds: 30, namespace: 'ops' },
      context(verifiedState, {
        approval: { action: 'accept', content: { approved: true } },
      }),
      execute,
    );

    expect(approved).toEqual({ content: [{ type: 'text', text: 'executed' }] });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['decline', { action: 'decline' }],
    ['cancel', { action: 'cancel' }],
    ['explicit rejection', { action: 'accept', content: { approved: false } }],
    ['malformed acceptance', { action: 'accept', content: { approved: 'yes' } }],
  ])('denies execution on %s', async (_label, response) => {
    const guard = new SensitiveToolApprovalGuard();
    const execute = jest.fn();
    const params = { podName: 'api-0', command: 'true' };
    const first = await guard.authorizeAndExecute('kube_exec', params, context(), execute);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());

    const result = await guard.authorizeAndExecute(
      'kube_exec',
      params,
      context(verifiedState, { approval: response }),
      execute,
    );

    expect(deniedText(result)).toContain('denied');
    expect(execute).not.toHaveBeenCalled();
  });

  it('denies missing interactive context and argument substitution', async () => {
    const guard = new SensitiveToolApprovalGuard();
    const execute = jest.fn();
    const original = { podName: 'api-0', command: 'echo safe' };

    const withoutContext = await guard.authorizeAndExecute(
      'kube_exec',
      original,
      undefined,
      execute,
    );
    expect(deniedText(withoutContext)).toContain('interactive MCP approval context');

    const first = await guard.authorizeAndExecute('kube_exec', original, context(), execute);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());
    const substituted = await guard.authorizeAndExecute(
      'kube_exec',
      { podName: 'api-0', command: 'rm -f /tmp/data' },
      context(verifiedState, {
        approval: { action: 'accept', content: { approved: true } },
      }),
      execute,
    );

    expect(deniedText(substituted)).toContain('does not match');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects tampered and expired request state', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-08-11T12:00:00Z'));
    try {
      const guard = new SensitiveToolApprovalGuard();
      const first = await guard.authorizeAndExecute(
        'kube_port',
        { namespace: 'ops', serviceName: 'api', remotePort: 443 },
        context(),
        jest.fn(),
      );
      if (!isInputRequiredResult(first)) throw new Error('expected input_required result');

      await expect(
        guard.requestStateVerifier(`${first.requestState!}tampered`, context()),
      ).rejects.toThrow();

      jest.setSystemTime(new Date('2026-08-11T12:10:01Z'));
      await expect(guard.requestStateVerifier(first.requestState!, context())).rejects.toThrow();
    } finally {
      jest.useRealTimers();
    }
  });

  it('sets security-relevant tool annotations', () => {
    const exec = withSensitiveToolAnnotations({
      name: 'kube_exec',
      inputSchema: { type: 'object' },
    });
    const port = withSensitiveToolAnnotations({
      name: 'kube_port',
      inputSchema: { type: 'object' },
    });

    expect(exec.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(port.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
  });
});
