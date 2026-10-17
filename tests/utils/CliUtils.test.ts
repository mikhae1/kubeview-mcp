import { EventEmitter } from 'node:events';
import { spawn } from 'child_process';
import { executeCliCommand } from '../../src/utils/CliUtils.js';
import { runInKubeContext } from '../../src/kubernetes/KubeContexts.js';

jest.mock('child_process', () => ({ spawn: jest.fn() }));

function fakeProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: jest.fn(),
  });
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from('{}'));
    child.emit('close', 0);
  });
  return child;
}

describe('executeCliCommand kube context', () => {
  const spawnMock = spawn as unknown as jest.Mock;

  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => fakeProcess());
  });

  it.each([
    ['helm', ['list', '-o', 'json'], ['--kube-context', 'staging', 'list', '-o', 'json']],
    ['argo', ['list'], ['--context', 'staging', 'list']],
    ['argocd', ['app', 'list'], ['--kube-context', 'staging', 'app', 'list']],
  ])('prepends the %s context flag for the active context', async (tool, args, expected) => {
    await runInKubeContext('staging', () => executeCliCommand(tool, args));
    expect(spawnMock).toHaveBeenCalledWith(tool, expected, expect.any(Object));
  });

  it('leaves arguments untouched without an active context or when the flag is present', async () => {
    await executeCliCommand('helm', ['list']);
    await runInKubeContext('staging', () =>
      executeCliCommand('helm', ['list', '--kube-context=prod']),
    );
    expect(spawnMock.mock.calls.map((call) => call[1])).toEqual([
      ['list'],
      ['list', '--kube-context=prod'],
    ]);
  });
});
