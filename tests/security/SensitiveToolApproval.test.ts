import { isInputRequiredResult, type ServerContext } from '@modelcontextprotocol/server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SensitiveToolApprovalGuard,
  withSensitiveToolAnnotations,
} from '../../src/security/SensitiveToolApproval.js';

function context(state?: unknown, inputResponses?: Record<string, unknown>): ServerContext {
  return {
    mcpReq: {
      method: 'tools/call',
      envelope: {
        'io.modelcontextprotocol/clientInfo': { name: 'approval-test', version: '1.0.0' },
      },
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

    const first = await guard.authorizeAndExecute('kube_pod_exec', params, context(), execute);
    expect(isInputRequiredResult(first)).toBe(true);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const approvalRequest = first.inputRequests?.approval;
    expect(approvalRequest).toMatchObject({ method: 'elicitation/create' });
    expect(JSON.stringify(approvalRequest)).toContain('Context: server default');
    expect(JSON.stringify(approvalRequest)).toContain('Namespace: ops');
    expect(JSON.stringify(approvalRequest)).toContain('Pod: api-0');
    expect(JSON.stringify(approvalRequest)).toContain('[\\"/bin/id\\"]');
    expect(execute).not.toHaveBeenCalled();

    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());
    const approved = await guard.authorizeAndExecute(
      'kube_pod_exec',
      { args: ['/bin/id'], podName: 'api-0', timeoutSeconds: 30, namespace: 'ops' },
      context(verifiedState, {
        approval: { action: 'accept', content: { approved: true } },
      }),
      execute,
    );

    expect(approved).toEqual({ content: [{ type: 'text', text: 'executed' }] });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('shows the same execution mode and stdin that pod exec will use', async () => {
    const guard = new SensitiveToolApprovalGuard();
    const first = await guard.authorizeAndExecute(
      'kube_pod_exec',
      {
        podName: 'api-0',
        argv: '/usr/bin/env printenv',
        stdin: 'TOKEN=value\n',
      },
      context(),
      jest.fn(),
    );
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const approval = JSON.stringify(first.inputRequests?.approval);
    expect(approval).toContain('direct argv [\\"/usr/bin/env\\",\\"printenv\\"]');
    expect(approval).toContain('Stdin: \\"TOKEN=value\\\\n\\"');
  });

  it('shares signed state and atomically prevents replay across replicas', async () => {
    const previousSecret = process.env.MCP_APPROVAL_STATE_SECRET;
    const previousReplayDir = process.env.MCP_APPROVAL_REPLAY_DIR;
    const replayDir = mkdtempSync(path.join(tmpdir(), 'kube-approval-replay-'));
    process.env.MCP_APPROVAL_STATE_SECRET = 'shared-approval-secret-at-least-32-bytes';
    process.env.MCP_APPROVAL_REPLAY_DIR = replayDir;
    try {
      const firstReplica = new SensitiveToolApprovalGuard();
      const secondReplica = new SensitiveToolApprovalGuard();
      const params = { podName: 'api-0', command: 'id' };
      const first = await firstReplica.authorizeAndExecute(
        'kube_pod_exec',
        params,
        context(),
        jest.fn(),
      );
      if (!isInputRequiredResult(first)) throw new Error('expected input_required result');

      const [verifiedBySecondReplica, verifiedByFirstReplica] = await Promise.all([
        secondReplica.requestStateVerifier(first.requestState!, context()),
        firstReplica.requestStateVerifier(first.requestState!, context()),
      ]);
      const execute = jest.fn().mockResolvedValue({ ok: true });
      const results = await Promise.all([
        secondReplica.authorizeAndExecute(
          'kube_pod_exec',
          params,
          context(verifiedBySecondReplica, {
            approval: { action: 'accept', content: { approved: true } },
          }),
          execute,
        ),
        firstReplica.authorizeAndExecute(
          'kube_pod_exec',
          params,
          context(verifiedByFirstReplica, {
            approval: { action: 'accept', content: { approved: true } },
          }),
          execute,
        ),
      ]);
      expect(
        results.filter((result) => deniedText(result).includes('already been used')),
      ).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      if (previousSecret === undefined) delete process.env.MCP_APPROVAL_STATE_SECRET;
      else process.env.MCP_APPROVAL_STATE_SECRET = previousSecret;
      if (previousReplayDir === undefined) delete process.env.MCP_APPROVAL_REPLAY_DIR;
      else process.env.MCP_APPROVAL_REPLAY_DIR = previousReplayDir;
      rmSync(replayDir, { recursive: true, force: true });
    }
  });

  it('binds approval state to the requesting client identity', async () => {
    const guard = new SensitiveToolApprovalGuard();
    const first = await guard.authorizeAndExecute(
      'kube_pod_exec',
      { podName: 'api-0', command: 'id' },
      context(),
      jest.fn(),
    );
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const differentClient = context() as any;
    differentClient.mcpReq.envelope['io.modelcontextprotocol/clientInfo'] = {
      name: 'different-client',
      version: '1.0.0',
    };
    await expect(guard.requestStateVerifier(first.requestState!, differentClient)).rejects.toThrow(
      'bind',
    );
  });

  it('consumes approval state even when the response declines execution', async () => {
    const guard = new SensitiveToolApprovalGuard();
    const params = { podName: 'api-0', command: 'id' };
    const first = await guard.authorizeAndExecute('kube_pod_exec', params, context(), jest.fn());
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());
    await guard.authorizeAndExecute(
      'kube_pod_exec',
      params,
      context(verifiedState, { approval: { action: 'decline' } }),
      jest.fn(),
    );
    const replay = await guard.authorizeAndExecute(
      'kube_pod_exec',
      params,
      context(verifiedState, { approval: { action: 'accept', content: { approved: true } } }),
      jest.fn(),
    );
    expect(deniedText(replay)).toContain('already been used');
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
    const first = await guard.authorizeAndExecute('kube_pod_exec', params, context(), execute);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());

    const result = await guard.authorizeAndExecute(
      'kube_pod_exec',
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
      'kube_pod_exec',
      original,
      undefined,
      execute,
    );
    expect(deniedText(withoutContext)).toContain('interactive MCP approval context');

    const first = await guard.authorizeAndExecute('kube_pod_exec', original, context(), execute);
    if (!isInputRequiredResult(first)) throw new Error('expected input_required result');
    const verifiedState = await guard.requestStateVerifier(first.requestState!, context());
    const substituted = await guard.authorizeAndExecute(
      'kube_pod_exec',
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
        'kube_pod_exec',
        { namespace: 'ops', podName: 'api', command: 'true' },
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
      name: 'kube_pod_exec',
      inputSchema: { type: 'object' },
    });

    expect(exec.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });
});
