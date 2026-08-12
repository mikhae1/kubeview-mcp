import fs from 'node:fs';
import path from 'node:path';

describe('npm package contents and build hygiene', () => {
  it('ships every file referenced by package metadata and runtime build scripts', () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    );
    expect(packageJson.files).toEqual(
      expect.arrayContaining([
        'server.json',
        'kube-mcp.code-mode.example.json',
        'scripts/clean.js',
        'tsconfig.build.json',
      ]),
    );
  });

  it('cleans dist before compiling production sources only', () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    );
    expect(packageJson.scripts.build).toContain('npm run clean');
    const buildConfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'tsconfig.build.json'), 'utf8'),
    );
    expect(buildConfig.include).toEqual(['src/**/*', 'scripts/**/*']);
    expect(buildConfig.exclude).toContain('tests');
  });
});
