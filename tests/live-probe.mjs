// Explicit live, read-only integration probe; deliberately excluded from npm test.
// It calls pi_shared_status, then each call named in PI_SHARED_LIVE_PROBE_CALLS: a JSON array of
// [tool name, arguments] pairs, read-only calls of what this host shares, for example
//   PI_SHARED_LIVE_PROBE_CALLS='[["Skill", {"skill": "<a skill of this host>"}]]' node tests/live-probe.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs';
import { locations, ROOT, saveJSON, safeError } from '../src/common.mjs';
import path from 'node:path';
const report = { date: new Date().toISOString(), calls: [] };
function extraCalls() {
  const text = process.env.PI_SHARED_LIVE_PROBE_CALLS;
  if (!text) return [];
  const calls = JSON.parse(text);
  const pair = c => Array.isArray(c) && c.length === 2 && typeof c[0] === 'string' && c[0] !== ''
    && c[1] !== null && typeof c[1] === 'object' && !Array.isArray(c[1]);
  if (!Array.isArray(calls) || !calls.every(pair)) throw new Error('PI_SHARED_LIVE_PROBE_CALLS must be a JSON array of [tool name, arguments object] pairs');
  return calls;
}
const client = new Client({ name: 'pi-shared-live-probe', version: '1' });
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin/bridge.mjs')],
  cwd: locations().home, stderr: 'pipe', env: { ...process.env, PI_SHARED_BRIDGE: '1' } });
try {
  await client.connect(transport);
  const tools = await client.listTools(); report.tools = tools.tools.map(t => t.name);
  for (const [name, args] of [['pi_shared_status', {}], ...extraCalls()]) {
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 90000 });
      // Store only success metadata; avoid documents, account data and server details.
      report.calls.push({ name, success: !result.isError, contentTypes: result.content.map(c => c.type),
        textBytes: result.content.reduce((n, c) => n + (c.text?.length || 0), 0) });
    } catch (e) { report.calls.push({ name, success: false, error: safeError(e) }); }
    console.log(JSON.stringify(report.calls.at(-1)));
  }
} finally {
  await client.close(); saveJSON(path.join(locations().state, 'live-probe.json'), report);
}
