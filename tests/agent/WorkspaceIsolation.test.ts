import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { IVMSandboxManager } from '../../src/agent/runtime/ivm/IVMSandboxManager.js';

describe('standalone workspace boundary', () => {
  let root: string;
  let workspace: string;
  let runtime: IVMSandboxManager;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'sandbox-boundary-'));
    workspace = path.join(root, 'work');
    mkdirSync(workspace);
    mkdirSync(path.join(root, 'work-sibling'));
    writeFileSync(path.join(root, 'work-sibling', 'outside.txt'), 'private');
    symlinkSync(path.join(root, 'work-sibling'), path.join(workspace, 'link'));
    runtime = new IVMSandboxManager({ getRegisteredTools: () => [] } as any, {
      workspaceDir: workspace,
      timeoutMs: 1000,
    });
  });
  afterEach(async () => {
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  async function run(code: string) {
    const entry = path.join(workspace, 'main.ts');
    writeFileSync(entry, code);
    return runtime.run(entry);
  }

  it('awaits asynchronous scripts and supports workspace files and relative imports', async () => {
    writeFileSync(
      path.join(workspace, 'value.ts'),
      'export const value = await Promise.resolve(42);',
    );
    await run(`import { value } from './value.ts';
      await fs.writeFile('result.txt', String(value));
      if (await fs.readFile('result.txt') !== '42') throw new Error('bad read');
      if (!await fs.exists('result.txt') || await fs.exists('missing')) throw new Error('bad exists');`);
  });

  it.each(['../work-sibling/outside.txt', 'link/outside.txt'])(
    'rejects reads and writes outside the real workspace: %s',
    async (target) => {
      await expect(run(`await fs.readFile(${JSON.stringify(target)});`)).rejects.toThrow(
        'outside of root',
      );
      await expect(
        run(`await fs.writeFile(${JSON.stringify(target)}, 'overwrite');`),
      ).rejects.toThrow('outside of root');
    },
  );

  it.each(['../work-sibling/outside.txt', './link/outside.txt'])(
    'rejects module imports outside the workspace: %s',
    async (target) => {
      await expect(run(`import ${JSON.stringify(target)};`)).rejects.toThrow(
        'inside the workspace',
      );
    },
  );

  it('propagates async script failures', async () => {
    await expect(
      run(`await fs.exists('missing'); throw new Error('async failure');`),
    ).rejects.toThrow('async failure');
  });

  it('rejects Node built-in imports', async () => {
    await expect(run(`import fs from 'node:fs'; fs.readFileSync('/outside');`)).rejects.toThrow(
      'Only relative workspace imports',
    );
  });

  it('rejects writes through dangling symlinks', async () => {
    symlinkSync(path.join(root, 'outside-new.txt'), path.join(workspace, 'dangling'));
    await expect(run(`await fs.writeFile('dangling', 'escape');`)).rejects.toThrow(
      'outside of root',
    );
  });
});
