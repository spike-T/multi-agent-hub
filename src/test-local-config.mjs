// Regression checks in an isolated copy; never read or modify the user's actual config.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-local-config-'));
try {
  fs.cpSync(path.join(source, 'src'), path.join(root, 'src'), { recursive: true });
  const example = path.join(root, 'hub.config.example.json');
  const local = path.join(root, 'hub.config.json');
  fs.copyFileSync(path.join(source, 'hub.config.example.json'), example);
  const original = fs.readFileSync(example, 'utf8');
  const cfgApi = await import(pathToFileURL(path.join(root, 'src', 'queue-runner.mjs')).href);
  assert.equal(fs.existsSync(local), false);
  const cfg = cfgApi.loadConfig();
  assert.deepEqual(cfg, JSON.parse(original));
  assert.equal(fs.readFileSync(local, 'utf8'), original);
  console.log('PASS first run initializes from the example');

  cfg.roles.test_local_only = { label: 'test role', permissions: ['read_repo'] };
  cfg.roleBindings.test_local_only = 'codex_cli';
  cfg.workers.codex_cli.command = 'C:/dummy/local-codex.exe';
  cfgApi.saveConfig(cfg);
  const saved = fs.readFileSync(local, 'utf8');
  assert.deepEqual(cfgApi.loadConfig(), cfg);
  assert.equal(fs.readFileSync(local, 'utf8'), saved);
  assert.equal(fs.readFileSync(example, 'utf8'), original);
  console.log('PASS local roles/settings persist; example unchanged');

  fs.writeFileSync(local, '{invalid json');
  assert.throws(() => cfgApi.loadConfig(), SyntaxError);
  assert.equal(fs.readFileSync(local, 'utf8'), '{invalid json');
  console.log('PASS malformed local config is not replaced');

  fs.rmSync(local);
  fs.rmSync(example);
  assert.throws(() => cfgApi.loadConfig(), /hub.config.example.json/);
  assert.equal(fs.existsSync(local), false);
  console.log('PASS missing template reports a clear error');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
