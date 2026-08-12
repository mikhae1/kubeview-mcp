import fs from 'fs';
import path from 'path';

function collectTypeScriptFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTypeScriptFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }

  return files;
}

describe('MCP 2026-07-28 SDK compatibility', () => {
  it('pins the split TypeScript SDK v2 packages in package.json and package-lock.json', () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    );
    const packageLock = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package-lock.json'), 'utf8'),
    );
    const expected = {
      '@modelcontextprotocol/client': '^2.0.0',
      '@modelcontextprotocol/core': '^2.0.0',
      '@modelcontextprotocol/node': '^2.0.0',
      '@modelcontextprotocol/server': '^2.0.0',
    };

    expect(packageLock.version).toBe(packageJson.version);
    expect(packageLock.packages[''].version).toBe(packageJson.version);

    for (const [name, version] of Object.entries(expected)) {
      expect(packageJson.dependencies[name]).toBe(version);
      expect(packageLock.packages[''].dependencies[name]).toBe(version);
    }
    expect(packageJson.dependencies['@modelcontextprotocol/sdk']).toBeUndefined();
  });

  it('contains no imports from the legacy monolithic SDK package', () => {
    const workspaceRoot = process.cwd();
    const filesToScan = [
      ...collectTypeScriptFiles(path.join(workspaceRoot, 'src')),
      ...collectTypeScriptFiles(path.join(workspaceRoot, 'tests')),
    ];
    const violations = filesToScan
      .filter(
        (filePath) =>
          filePath !== path.join(workspaceRoot, 'tests/compat/McpSdkCompatibility.test.ts'),
      )
      .filter((filePath) => fs.readFileSync(filePath, 'utf8').includes('@modelcontextprotocol/sdk'))
      .map((filePath) => path.relative(workspaceRoot, filePath));

    expect(violations).toEqual([]);
  });
});
