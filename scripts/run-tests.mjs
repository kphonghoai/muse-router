import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(currentDir, '..');
const testsDir = path.join(projectRoot, 'tests');

/**
 * Recursively collects all *.test.ts files under a directory in deterministic order.
 */
function collectTestFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      results.push(path.relative(projectRoot, fullPath));
    }
  }
  return results;
}

const rawArgs = process.argv.slice(2);
const enableCoverage = rawArgs.includes('--coverage');
const explicitFiles = rawArgs.filter((arg) => arg !== '--coverage');
const testFiles = explicitFiles.length > 0 ? explicitFiles : collectTestFiles(testsDir);

if (testFiles.length === 0) {
  console.error('No test files found under tests/.');
  process.exit(1);
}

const nodeArgs = ['--test'];
if (enableCoverage) {
  nodeArgs.push(
    '--experimental-test-coverage',
    '--test-coverage-include=src/**/*.ts',
    '--test-coverage-exclude=tests/**',
  );
}
nodeArgs.push(...testFiles);

const childEnv = {
  ...process.env,
  CI: 'true',
};

const result = spawnSync(process.execPath, nodeArgs, {
  cwd: projectRoot,
  env: childEnv,
  stdio: 'inherit',
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
