import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ROOT, locked } from '../src/common.mjs';
import { mergeAntigravity, syncAntigravity, cleanupAntigravity, refreshAntigravity } from '../src/antigravity.mjs';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-share-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'pi'), state = path.join(data, 'shared-runtime');
  fs.mkdirSync(data); fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ packages: [ROOT] }));
  return { home, data, state };
}
function provider(skills) { return async () => ({ loader: { getSkills: () => ({ skills }) } }); }
function makeSkill(home, name) {
  const filePath = path.join(home, 'source', name, 'SKILL.md');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `---\nname: ${name}\ndescription: fixture\n---\nShared instructions for ${name}\n`);
  return { name, filePath };
}
test('merge keeps unrelated bytes and user ownership; only remove unchanged owned entry', t => {
  const loc = setup(t), file = path.join(loc.home, '.gemini/config/mcp_config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const input = '{\n  "custom": 42,\n  "mcpServers": {\n    "omnigent": {"command":"relay", "args":["x"]}\n  }\n}\n';
  fs.writeFileSync(file, input); const entry = { command: '/node', args: ['/bridge'] };
  const result = mergeAntigravity(file, entry);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('"omnigent": {"command":"relay", "args":["x"]}'));
  assert.equal(JSON.parse(text).custom, 42);
  assert.equal(mergeAntigravity(file, entry, result.hash).hash, result.hash);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  const edited = JSON.parse(text); edited.mcpServers.pi_shared_runtime.command = 'user';
  fs.writeFileSync(file, JSON.stringify(edited));
  assert.ok(mergeAntigravity(file, entry, result.hash, true).conflict);
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpServers.pi_shared_runtime.command, 'user');
  assert.ok(mergeAntigravity(file, entry).conflict);
});
test('session sync is idempotent, preserves conflicts, and removes only managed links', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session/.gemini'), a = makeSkill(loc.home, 'alpha');
  const opts = { loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) };
  const first = await syncAntigravity(opts); assert.equal(first.status, 'ready');
  const target = path.join(geminiDir, 'skills/alpha'); assert.equal(fs.realpathSync(target), path.dirname(a.filePath));
  const file = path.join(geminiDir, 'config/mcp_config.json'), initial = fs.readFileSync(file, 'utf8');
  const second = await syncAntigravity(opts); assert.equal(second.status, 'ready'); assert.equal(fs.readFileSync(file, 'utf8'), initial);
  fs.unlinkSync(target); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'SKILL.md'), 'user');
  const third = await syncAntigravity(opts); assert.equal(third.status, 'partial');
  await syncAntigravity({ ...opts, remove: true });
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'user');
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpServers.pi_shared_runtime, undefined);
});
test('disabled and busy synchronization do not write session files', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'isolated');
  fs.writeFileSync(path.join(loc.data, 'settings.json'), JSON.stringify({ packages: [] }));
  assert.equal((await syncAntigravity({ loc, geminiDir })).status, 'disabled');
  assert.equal(fs.existsSync(geminiDir), false);
  fs.writeFileSync(path.join(loc.data, 'settings.json'), JSON.stringify({ packages: [ROOT] }));
  let release; const lock = locked(path.join(loc.state, 'initialize.lock'), () => new Promise(r => { release = r; }));
  assert.equal((await syncAntigravity({ loc, geminiDir })).busy, true);
  release(); await lock; assert.equal(fs.existsSync(geminiDir), false);
});
test('seeded skill directory symlinks never cause writes into user skill trees', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session'), a = makeSkill(loc.home, 'alpha');
  const user = path.join(loc.home, 'user-skills'); fs.mkdirSync(user); fs.mkdirSync(geminiDir);
  fs.symlinkSync(user, path.join(geminiDir, 'skills'));
  const result = await syncAntigravity({ loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) });
  assert.equal(result.status, 'ready'); assert.deepEqual(fs.readdirSync(user), []);
  assert.equal(fs.realpathSync(path.join(geminiDir, 'antigravity-cli/skills/alpha')), path.dirname(a.filePath));
});
test('installed Omnigent 0.16 session plus wrapper sync reaches real MCP protocol', { timeout: 60000 }, async t => {
  const site = process.env.OMNIGENT_TEST_SITE;
  const python = process.env.OMNIGENT_TEST_PYTHON;
  const sdk = process.env.PI_SHARED_SDK_ROOT;
  if (!site || !python || !sdk || !fs.existsSync(path.join(site, 'omnigent/harnesses/antigravity_native/bridge.py')) || !fs.existsSync(python)) {
    t.skip('set OMNIGENT_TEST_SITE, OMNIGENT_TEST_PYTHON and PI_SHARED_SDK_ROOT for native integration'); return;
  }
  const loc = setup(t);
  const workspace = path.join(loc.home, 'workspace'); fs.mkdirSync(workspace);
  const token = path.join(loc.home, '.gemini/antigravity-cli/antigravity-oauth-token');
  fs.mkdirSync(path.dirname(token), { recursive: true }); fs.writeFileSync(token, 'test-credential');
  const skill = makeSkill(loc.home, 'nativeprobe');
  fs.writeFileSync(path.join(loc.data, 'settings.json'), JSON.stringify({ packages: [ROOT], skills: [path.dirname(skill.filePath)] }));
  const script = `import os, pathlib, json, subprocess
from omnigent.harnesses.antigravity_native import bridge as m
b=pathlib.Path(${JSON.stringify(path.join(loc.home, 'bridge'))}); w=pathlib.Path(${JSON.stringify(workspace)})
for _ in range(2):
 m.write_mcp_config(b); m.seed_isolated_agy_home(b)
 # The native agy wrapper consumes --gemini_dir and invokes the public API.
 subprocess.run([os.environ['PI_SHARED_AGY_NODE'],os.environ['PI_SHARED_AGY_CLI'],'sync-antigravity','--gemini-dir',str(m.agy_gemini_dir(b)),'--cwd',str(w)],cwd=str(w),check=True,stdout=subprocess.DEVNULL)
print(json.dumps({'home':os.environ['HOME'],'dir':str(m.agy_gemini_dir(b))}))
`;
  const env = { ...process.env, PYTHONPATH: site, HOME: loc.home, PI_SHARED_HOME: loc.home, PI_SHARED_DATA_DIR: loc.data,
    PI_CODING_AGENT_DIR: loc.data, PI_SHARED_AGY_NODE: process.execPath, PI_SHARED_AGY_CLI: path.join(ROOT, 'bin/cli.mjs'), PI_SHARED_SDK_ROOT: sdk };
  const run = spawnSync(python, ['-c', script], { env, cwd: workspace, encoding: 'utf8', timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  const info = JSON.parse(run.stdout.trim()), config = JSON.parse(fs.readFileSync(path.join(info.dir, 'config/mcp_config.json')));
  assert.equal(info.home, loc.home); assert.equal(fs.readFileSync(token, 'utf8'), 'test-credential'); assert.ok(config.mcpServers.omnigent); assert.ok(config.mcpServers.pi_shared_runtime);
  const e = config.mcpServers.pi_shared_runtime;
  assert.equal(fs.realpathSync(path.join(info.dir, 'skills/nativeprobe')), path.dirname(skill.filePath));
  const client = new Client({ name: 'native-agy-fixture', version: '1' });
  const transport = new StdioClientTransport({ command: e.command, args: e.args, cwd: workspace, stderr: 'pipe', env: { ...env, ...e.env } });
  try {
    await client.connect(transport);
    const tools = await client.listTools(); assert.ok(tools.tools.some(x => x.name === 'Skill'));
    const result = await client.callTool({ name: 'Skill', arguments: { skill: 'nativeprobe' } });
    assert.equal(result.isError, false, JSON.stringify(result)); assert.ok(result.content.some(x => x.text?.includes('Shared instructions for nativeprobe')));
    fs.writeFileSync(path.join(loc.data, 'settings.json'), '{"packages":[]}');
    const disabled = await client.callTool({ name: 'Skill', arguments: { skill: 'nativeprobe' } });
    assert.equal(disabled.isError, true, 'a running bridge must reject requests after disable');
  } finally { await client.close(); await transport.close(); }
});
test('disable or agy opt-out cleans only owned artifacts, even after relay rewrite', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session'), a = makeSkill(loc.home, 'alpha');
  const opts = { loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) };
  assert.equal((await syncAntigravity(opts)).status, 'ready');
  const file = path.join(geminiDir, 'config/mcp_config.json');
  fs.writeFileSync(file, '{"mcpServers":{"omnigent":{"command":"relay"}}}\n');
  assert.equal((await syncAntigravity(opts)).status, 'ready');
  assert.ok(JSON.parse(fs.readFileSync(file)).mcpServers.pi_shared_runtime, 'recreate entry after Omnigent rewrites config');
  fs.writeFileSync(path.join(loc.data, 'settings.json'), JSON.stringify({ packages: [] }));
  assert.equal((await syncAntigravity(opts)).status, 'disabled');
  const data = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(data.mcpServers.omnigent, { command: 'relay' });
  assert.equal(data.mcpServers.pi_shared_runtime, undefined);
  assert.equal(fs.existsSync(path.join(geminiDir, 'skills/alpha')), false);
  fs.writeFileSync(path.join(loc.data, 'settings.json'), JSON.stringify({ packages: [ROOT] }));
  assert.equal((await syncAntigravity(opts)).status, 'ready');
  const prior = process.env.PI_SHARED_AGY; process.env.PI_SHARED_AGY = '0';
  try { assert.equal((await syncAntigravity(opts)).status, 'disabled'); }
  finally { if (prior === undefined) delete process.env.PI_SHARED_AGY; else process.env.PI_SHARED_AGY = prior; }
  assert.equal(fs.existsSync(path.join(geminiDir, 'skills/alpha')), false);
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpServers.pi_shared_runtime, undefined);
});
test('opt-out preserves user edited entry and skill while reporting conflict', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session'), a = makeSkill(loc.home, 'alpha');
  const opts = { loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) };
  await syncAntigravity(opts);
  const file = path.join(geminiDir, 'config/mcp_config.json');
  const data = JSON.parse(fs.readFileSync(file)); data.mcpServers.pi_shared_runtime.command = 'user-command'; fs.writeFileSync(file, JSON.stringify(data));
  const target = path.join(geminiDir, 'skills/alpha'); fs.unlinkSync(target); fs.mkdirSync(target);
  fs.writeFileSync(path.join(loc.data, 'settings.json'), '{"packages":[]}');
  const result = await syncAntigravity(opts);
  assert.equal(result.status, 'partial'); assert.ok(result.conflicts.length);
  assert.equal(JSON.parse(fs.readFileSync(file)).mcpServers.pi_shared_runtime.command, 'user-command');
  assert.equal(fs.statSync(target).isDirectory(), true);
});
test('concurrent processes serialize target updates and retry without duplicate ownership', { timeout: 30000 }, async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session');
  const script = `import {syncAntigravity} from ${JSON.stringify(new URL('../src/antigravity.mjs', import.meta.url).href)};\nconst loc=${JSON.stringify(loc)},geminiDir=${JSON.stringify(geminiDir)};\nconst r=await syncAntigravity({loc,geminiDir,cwd:loc.home,resourceProvider:async()=>{await new Promise(r=>setTimeout(r,500));return {loader:{getSkills:()=>({skills:[]})}}}});console.log(JSON.stringify(r));`;
  const start = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', x => out += x); child.stderr.on('data', x => err += x);
    child.on('error', reject); child.on('close', code => code ? reject(new Error(err)) : resolve(JSON.parse(out.trim())));
  });
  const pair = await Promise.all([start(), start()]);
  assert.equal(pair.filter(x => x.status === 'ready').length, 1);
  assert.equal(pair.filter(x => x.busy).length, 1);
  assert.equal((await start()).status, 'ready');
  const config = JSON.parse(fs.readFileSync(path.join(geminiDir, 'config/mcp_config.json')));
  assert.deepEqual(Object.keys(config.mcpServers), ['pi_shared_runtime']);
});

test('disabled cleanup covers every recorded session without recreating deleted sessions', async t => {
  const loc = setup(t), a = makeSkill(loc.home, 'alpha');
  const dirs = [path.join(loc.home, '.gemini'), path.join(loc.home, 'session/.gemini')];
  for (const geminiDir of dirs) await syncAntigravity({ loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) });
  fs.rmSync(path.join(loc.home, 'session'), { recursive: true });
  fs.writeFileSync(path.join(loc.data, 'settings.json'), '{"packages":[]}');
  const results = await cleanupAntigravity(loc);
  assert.equal(results.length, 2); assert.ok(results.every(r => r.status === 'disabled'));
  assert.equal(fs.existsSync(path.join(dirs[0], 'skills/alpha')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs[0], 'config/mcp_config.json'))).mcpServers.pi_shared_runtime, undefined);
  assert.equal(fs.existsSync(path.join(loc.home, 'session')), false);
});

test('refresh updates skills but never resurrects explicitly removed targets', async t => {
  const loc = setup(t), geminiDir = path.join(loc.home, 'session'), a = makeSkill(loc.home, 'alpha'), b = makeSkill(loc.home, 'beta');
  const opts = { loc, geminiDir, cwd: loc.home, resourceProvider: provider([a]) };
  await syncAntigravity(opts);
  const refreshed = await refreshAntigravity(loc, { resourceProvider: provider([b]) });
  assert.equal(refreshed[0].status, 'ready');
  assert.equal(fs.existsSync(path.join(geminiDir, 'skills/alpha')), false);
  assert.equal(fs.realpathSync(path.join(geminiDir, 'skills/beta')), path.dirname(b.filePath));
  await syncAntigravity({ ...opts, remove: true });
  assert.deepEqual(await refreshAntigravity(loc, { resourceProvider: provider([a]) }), []);
  assert.equal(fs.existsSync(path.join(geminiDir, 'skills/alpha')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(geminiDir, 'config/mcp_config.json'))).mcpServers.pi_shared_runtime, undefined);
});
