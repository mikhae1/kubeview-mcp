import { loadTransportConfig } from '../../src/server/TransportConfig.js';
import { assertSensitiveApprovalDeploymentConfig } from '../../src/security/SensitiveToolApproval.js';

describe('loadTransportConfig', () => {
  it('does not enforce HTTP host validation when transport remains stdio', () => {
    expect(() =>
      loadTransportConfig({
        MCP_HTTP_HOST: '0.0.0.0',
      } as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it('still enforces HTTP host validation in HTTP mode', () => {
    expect(() =>
      loadTransportConfig({
        MCP_TRANSPORT: 'http',
        MCP_HTTP_HOST: '0.0.0.0',
      } as NodeJS.ProcessEnv),
    ).toThrow('MCP_HTTP_HOST=0.0.0.0 requires explicit MCP_ALLOWED_HOSTS');
  });

  it('uses the stateless 2026 HTTP entry without a session-mode toggle', () => {
    const config = loadTransportConfig({
      MCP_TRANSPORT: 'http',
      MCP_HTTP_STATELESS: 'false',
    } as NodeJS.ProcessEnv);

    expect(config.http).not.toHaveProperty('stateless');
  });

  it('requires shared signing and replay configuration for HTTP approvals', () => {
    expect(() => assertSensitiveApprovalDeploymentConfig('stdio', {})).not.toThrow();
    expect(() => assertSensitiveApprovalDeploymentConfig('http', {})).toThrow(
      'MCP_APPROVAL_STATE_SECRET',
    );
    expect(() =>
      assertSensitiveApprovalDeploymentConfig('http', {
        MCP_APPROVAL_STATE_SECRET: 'shared-approval-secret-at-least-32-bytes',
        MCP_APPROVAL_REPLAY_DIR: 'relative/path',
      }),
    ).toThrow('MCP_APPROVAL_REPLAY_DIR');
    expect(() =>
      assertSensitiveApprovalDeploymentConfig('http', {
        MCP_APPROVAL_STATE_SECRET: 'shared-approval-secret-at-least-32-bytes',
        MCP_APPROVAL_REPLAY_DIR: '/shared/kubeview/approvals',
      }),
    ).not.toThrow();
  });
});
