import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { applyEdits, modify } from 'jsonc-parser';
import { digest, enabled, locked, ROOT, saveJSON } from './common.mjs';
import { loadResources } from './pi.mjs';
import { syncLinks } from './sync.mjs';

const SERVER = 'pi_shared_runtime';
function readText(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error('Antigravity MCP config is not a regular file');
    return fs.readFileSync(file, 'utf8');
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function configData(text) {
  const data = text === null ? {} : JSON.parse(text);
  if (!data || Array.isArray(data) || typeof data !== 'object' ||
      (data.mcpServers !== undefined && (!data.mcpServers || Array.isArray(data.mcpServers) || typeof data.mcpServers !== 'object'))) {
    throw new Error('Invalid Antigravity MCP configuration');
  }
  return data;
}
// Lock coordinates our writers. Compare just before rename so changes by other
// writers detected during the read/prepare window fail closed. Non-cooperating
// writers still need to coordinate at the OS/application level for a true CAS.
function replaceIfUnchanged(file, original, text) {
  if (readText(file) !== original) throw new Error('Antigravity MCP configuration changed concurrently');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    const mode = original === null ? 0o600 : fs.statSync(file).mode & 0o777;
    fs.writeFileSync(temp, text, { mode, flag: 'wx' });
    if (readText(file) !== original) throw new Error('Antigravity MCP configuration changed concurrently');
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
export function mergeAntigravity(file, entry, previousHash, remove = false) {
  const original = readText(file), data = configData(original), existing = data.mcpServers?.[SERVER];
  const owned = existing !== undefined && previousHash && digest(existing) === previousHash;
  if (remove) {
    if (!owned) return existing === undefined ? {} : { conflict: 'Antigravity MCP entry changed; preserved' };
  } else if (existing !== undefined && !owned) {
    return { conflict: 'Antigravity MCP name already owned by user' };
  }
  if (!remove && owned && digest(existing) === digest(entry)) return { hash: previousHash };
  const input = original ?? '{}\n';
  const edits = modify(input, ['mcpServers', SERVER], remove ? undefined : entry, {});
  replaceIfUnchanged(file, original, applyEdits(input, edits));
  return remove ? {} : { hash: digest(entry) };
}
function receiptFile(loc, geminiDir) { return path.join(loc.state, `agy-${digest(path.resolve(geminiDir)).slice(0, 32)}.json`); }
function readReceipt(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
}
export function agyEntry(loc) {
  const env = { PI_SHARED_HOME: loc.home, PI_SHARED_DATA_DIR: loc.data, PI_CODING_AGENT_DIR: loc.data, PI_SHARED_BRIDGE: '1', PI_SHARED_AGY_BRIDGE: '1' };
  if (process.env.PI_SHARED_SDK_ROOT) env.PI_SHARED_SDK_ROOT = path.resolve(process.env.PI_SHARED_SDK_ROOT);
  return { command: process.execPath, args: [path.join(ROOT, 'bin/bridge.mjs')], env };
}
export async function syncAntigravity({ loc, geminiDir, cwd = loc.home, remove = false, resourceProvider = loadResources } = {}) {
  if (!path.isAbsolute(geminiDir) || !path.isAbsolute(cwd)) throw new Error('Antigravity Gemini directory and cwd must be absolute');
  geminiDir = path.resolve(geminiDir); cwd = path.resolve(cwd);
  return locked(path.join(loc.state, 'initialize.lock'), async () => {
    const disabled = process.env.PI_SHARED_AGY === '0' || !enabled(loc);
    const receipt = receiptFile(loc, geminiDir), old = readReceipt(receipt);
    if (disabled && !fs.existsSync(receipt)) return { status: 'disabled' };
    remove ||= disabled;
    const conflicts = [];
    const safeOldLinks = [];
    for (const link of old.links || []) {
      const parent = path.dirname(link.target || '');
      if (![path.join(geminiDir, 'skills'), path.join(geminiDir, 'antigravity-cli/skills')].includes(parent) ||
          !/^[a-zA-Z0-9_-]+$/.test(path.basename(link.target || ''))) {
        conflicts.push({ conflict: 'Invalid Antigravity link receipt; preserved' }); continue;
      }
      let unsafe = false;
      for (let p = parent; p !== geminiDir && p.startsWith(geminiDir + path.sep); p = path.dirname(p)) {
        try { if (fs.lstatSync(p).isSymbolicLink()) unsafe = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      if (unsafe) conflicts.push({ conflict: 'Antigravity skill directory changed to a symlink; preserved' });
      else safeOldLinks.push(link);
    }
    // An Omnigent seed can link these directories to real user trees. Never
    // write through a directory symlink. If both are seeded, the global sync
    // and workspace discovery remain available; Skill is available via MCP.
    let dest;
    if (!remove) {
      for (const rel of ['skills', 'antigravity-cli/skills']) {
        const candidate = path.join(geminiDir, rel);
        let unsafe = false;
        for (let p = candidate; p !== geminiDir && p.startsWith(geminiDir + path.sep); p = path.dirname(p)) {
          try { if (fs.lstatSync(p).isSymbolicLink()) unsafe = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
        }
        if (!unsafe) { dest = candidate; break; }
      }
      if (!dest) conflicts.push({ conflict: 'Antigravity skill directories are symlinks; preserved' });
    }
    let skills = [];
    if (!remove) {
      const { loader } = await resourceProvider(cwd, loc);
      skills = loader.getSkills().skills.filter(s => fs.existsSync(s.filePath));
    }
    // Never follow an unexpected config directory symlink into another tree.
    let mcp;
    try {
      const configDir = path.join(geminiDir, 'config');
      try { if (fs.lstatSync(configDir).isSymbolicLink()) throw new Error('Antigravity config directory is a symlink'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      mcp = mergeAntigravity(path.join(configDir, 'mcp_config.json'), agyEntry(loc), old.hash, remove);
    } catch (e) {
      // Still clean skills on disable, but leave an unreadable config untouched.
      if (!remove) throw e;
      mcp = { conflict: 'Antigravity MCP config unavailable or unsafe; preserved' };
    }
    if (mcp.conflict) conflicts.push(mcp);
    // Persist the MCP ownership before creating links so a later retry can clean it.
    saveJSON(receipt, { geminiDir, cwd, active: !remove, links: old.links || [], hash: mcp.hash || (mcp.conflict ? old.hash : undefined) });
    const links = syncLinks(skills, dest ? [dest] : [], safeOldLinks);
    for (const link of old.links || []) {
      if (!safeOldLinks.includes(link)) { links.managed.push(link); continue; }
      if (links.managed.some(item => item.target === link.target)) continue;
      try {
        const stat = fs.lstatSync(link.target);
        const current = stat.isSymbolicLink() ? path.resolve(path.dirname(link.target), fs.readlinkSync(link.target)) : null;
        if (current !== link.source) {
          if (!links.conflicts.some(item => item.target === link.target)) conflicts.push({ target: link.target, conflict: 'Antigravity skill changed; preserved' });
          links.managed.push(link);
        }
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    conflicts.push(...links.conflicts);
    // Keep ownership on conflicts so a later retry can clean up only our own work.
    const report = { geminiDir, cwd, active: !remove, status: conflicts.length ? 'partial' : disabled ? 'disabled' : remove ? 'removed' : 'ready', conflicts,
      links: links.managed, hash: mcp.hash || (mcp.conflict ? old.hash : undefined) };
    saveJSON(receipt, report);
    return report;
  });
}

// Used on a disabled boot/watch tick so prior direct-CLI and session targets are
// cleaned even if no new agy session is launched. Each target uses the same lock.
export async function cleanupAntigravity(loc) {
  let names;
  try { names = fs.readdirSync(loc.state).filter(n => /^agy-[a-f0-9]{32}\.json$/.test(n)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const results = [];
  for (const name of names) {
    const receipt = readReceipt(path.join(loc.state, name));
    if (typeof receipt.geminiDir !== 'string' || !path.isAbsolute(receipt.geminiDir) || path.basename(receiptFile(loc, receipt.geminiDir)) !== name) continue;
    results.push(await syncAntigravity({ loc, geminiDir: receipt.geminiDir, remove: true }));
  }
  return results;
}

// Refresh only previously registered roots that still exist, with their original
// workspace. Session directories removed by Omnigent must never be recreated.
export async function refreshAntigravity(loc, { resourceProvider = loadResources } = {}) {
  let names;
  try { names = fs.readdirSync(loc.state).filter(n => /^agy-[a-f0-9]{32}\.json$/.test(n)); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  const results = [];
  for (const name of names) {
    const receipt = readReceipt(path.join(loc.state, name));
    if (receipt.active !== true || typeof receipt.geminiDir !== 'string' || !path.isAbsolute(receipt.geminiDir) ||
        path.basename(receiptFile(loc, receipt.geminiDir)) !== name || !fs.existsSync(receipt.geminiDir) ||
        typeof receipt.cwd !== 'string' || !path.isAbsolute(receipt.cwd) || !fs.existsSync(receipt.cwd)) continue;
    results.push(await syncAntigravity({ loc, geminiDir: receipt.geminiDir, cwd: receipt.cwd, resourceProvider }));
  }
  return results;
}
