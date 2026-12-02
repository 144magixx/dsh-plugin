import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.resolve(here, '../lib/index.js');
const child = path.join(here, 'fixtures/integration-child.mjs');

/** The installed DSH app's own runtime: Electron started as plain Node, which can import from app.asar. */
function installedRuntime() {
  const candidates = [
    process.env.DSH_NODE_EXECUTABLE && { exe: process.env.DSH_NODE_EXECUTABLE, packages: process.env.DSH_INSTALL_DIR && path.join(process.env.DSH_INSTALL_DIR, '..') },
    { exe: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', packages: '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai' },
  ].filter(Boolean);
  for (const { exe, packages } of candidates) {
    const root = packages && (path.basename(packages) === '@deepseek-ai' ? packages : path.join(packages, '@deepseek-ai'));
    // Plain Node cannot see inside app.asar, so only the executable can be checked from here.
    if (exe && fs.existsSync(exe) && root) return { exe, root };
  }
  return undefined;
}
const runtime = installedRuntime();

test('real DSH packages: schema-only slimming, sessions, restrictions, conditions, waterfall, disable/re-enable', { skip: runtime ? false : 'installed DSH runtime not found' }, () => {
  const run = spawnSync(runtime.exe, [child], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_ASAR_PACKAGES: runtime.root, PLUGIN_ENTRY: plugin },
    encoding: 'utf8', timeout: 60000,
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const report = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(report.ok, true);
  assert.ok(report.checks.length >= 20, `only ${report.checks.length} checks ran`);
});
