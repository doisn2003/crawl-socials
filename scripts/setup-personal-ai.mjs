#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dryRun = process.argv.includes('--dry-run');
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mcpScript = join(repoRoot, 'scripts', 'findlink-mcp.mjs');
const sourceSkill = join(repoRoot, '.agents', 'skills', 'findlink', 'SKILL.md');
const nodeCommand = process.execPath;

if (!existsSync(mcpScript)) throw Error(`Missing MCP server script: ${mcpScript}`);
if (!existsSync(sourceSkill)) throw Error(`Missing FindLink skill file: ${sourceSkill}`);

const mcpEntry = {
  command: nodeCommand,
  args: [mcpScript],
};

function timestampTag() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function mergeMcpJson(configFile, label) {
  let current = {};
  if (existsSync(configFile)) {
    const raw = readFileSync(configFile, 'utf8').trim();
    if (raw) {
      current = JSON.parse(raw);
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw Error(`${label} config is not a JSON object: ${configFile}`);
      }
    }
  }
  const mcpServers = current.mcpServers && typeof current.mcpServers === 'object' && !Array.isArray(current.mcpServers)
    ? { ...current.mcpServers }
    : {};
  mcpServers.findlink = mcpEntry;
  const next = { ...current, mcpServers };

  if (dryRun) {
    console.log(`[dry-run] Would update ${label} MCP config: ${configFile}`);
    console.log(JSON.stringify({ findlink: mcpEntry }, null, 2));
    return;
  }

  mkdirSync(dirname(configFile), { recursive: true });
  if (existsSync(configFile)) {
    const backup = `${configFile}.${timestampTag()}.bak`;
    copyFileSync(configFile, backup);
    console.log(`[backup] ${label}: ${backup}`);
  }
  writeFileSync(configFile, JSON.stringify(next, null, 2) + '\n', 'utf8');
  console.log(`[ok] Updated ${label} MCP config: ${configFile}`);
}

// 1. Antigravity global MCP config + global /findlink skill
const geminiConfigDir = join(homedir(), '.gemini', 'config');
const agyMcpFile = join(geminiConfigDir, 'mcp_config.json');
const agySkillTarget = join(geminiConfigDir, 'skills', 'findlink', 'SKILL.md');

mergeMcpJson(agyMcpFile, 'Antigravity');

if (dryRun) {
  console.log(`[dry-run] Would copy skill to: ${agySkillTarget}`);
} else {
  mkdirSync(dirname(agySkillTarget), { recursive: true });
  copyFileSync(sourceSkill, agySkillTarget);
  console.log(`[ok] Installed Antigravity global skill: ${agySkillTarget}`);
}

// 2. Claude Desktop MCP config (Windows %APPDATA%\Claude\claude_desktop_config.json)
const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
const claudeConfigFile = join(appData, 'Claude', 'claude_desktop_config.json');
mergeMcpJson(claudeConfigFile, 'Claude Desktop');

console.log('\nHoàn tất cài đặt /findlink cho Antigravity & Claude Desktop!');
console.log(`- MCP script: ${mcpScript}`);
console.log(`- Node binary: ${nodeCommand}`);
console.log('- ChatGPT Desktop prompt mẫu: docs/personal-findlink-prompt.md');
