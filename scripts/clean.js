#!/usr/bin/env node

import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(scriptsDir, '..', 'dist');

if (path.basename(distDir) !== 'dist') {
  throw new Error(`Refusing to clean unexpected output directory: ${distDir}`);
}

rmSync(distDir, { recursive: true, force: true });
