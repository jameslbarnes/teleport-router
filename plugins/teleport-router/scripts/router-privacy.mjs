#!/usr/bin/env node
// Router's privacy settings on this computer (~/.router/privacy.json): where Router works, and what it must never be
// sent. The plugin's hooks read the file at the start of each Claude Code session and before each Router call; see
// hooks/privacy.mjs. Nothing here talks to Router.
//
//   node router-privacy.mjs show [<folder>] [--words]       what applies in a folder (default: this one) and the settings
//   node router-privacy.mjs set <folder> on|read|off|attended  a rule for that folder and everything in it
//   node router-privacy.mjs forget <folder>                  remove the folder's rule
//   node router-privacy.mjs default on|read|off|attended     what applies where no rule does
//
// "attended" means Router works in sessions a person is using and is off in every other, such as a scheduled run:
// see attendedBy in hooks/privacy.mjs for how a session counts as one a person is using.
//   node router-privacy.mjs never-send add|remove <text>...  words or names Router must never receive
//   node router-privacy.mjs credentials on|off               the check that stops credentials reaching Router
//   node router-privacy.mjs launch                           how to start one run with no Router in it at all
//
// `set <folder> off` also switches the plugin off in Claude Code's own settings for sessions started in exactly that
// folder (<folder>/.claude/settings.local.json, "enabledPlugins"), so their context holds no Router skill, tools or
// start message. Add --no-claude-code to leave that file alone. Turning the folder back on, or forgetting it, removes
// that switch again, but only one this script wrote: privacy.json remembers which ("claude_code_off").
//
// Options: --file <path> instead of ~/.router/privacy.json, --plugin <name@marketplace> for the Claude Code switch.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ATTENDED, ENV_NAME, absoluteFolder, checkSettings, comparable, displayPath, folderLevel, isRuleValue, sessionDecision,
  settingsPath,
} from '../hooks/privacy.mjs';

const RULE_VALUES = 'on, read, off or attended';
const ATTENDED_MEANS = 'sessions a person is using (a Claude Code session in a terminal, or one whose app sets ' +
  `${ENV_NAME}=attended)`;

export const DEFAULT_PLUGIN = 'teleport-router@teleport-router';

/** The plugin's Claude Code name, from where it is installed (…/plugins/cache/<marketplace>/<plugin>/<version>). */
export function pluginId(script = fileURLToPath(import.meta.url)) {
  const root = path.dirname(path.dirname(script)).replace(/\\/g, '/');
  const m = /\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+$/.exec(root);
  return m ? `${m[2]}@${m[1]}` : DEFAULT_PLUGIN;
}

// ── Reading and writing JSON files, keeping what this script does not know about ────────────

function readJson(file) {
  if (!existsSync(file)) return { value: {}, exists: false };
  let value;
  try { value = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch {
    throw new Error(`${file} is not valid JSON. Fix it by hand first; nothing was changed.`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} does not hold a JSON object. Fix it by hand first; nothing was changed.`);
  return { value, exists: true };
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

// ── Folders as the settings file keeps them ─────────────────────────────────────────────────

/** How a folder is written in privacy.json: ~/… inside the home folder, else the absolute path, with forward slashes. */
export function folderKey(folder, { home = homedir(), platform = process.platform } = {}) {
  const abs = absoluteFolder(folder, { home, platform });
  if (!abs) return null;
  const shown = displayPath(abs, home).replace(/\\/g, '/');
  return shown.length > 1 ? shown.replace(/\/+$/, '') : shown;
}

/** The key already in `folders` that names the same folder, if any. */
function sameFolder(folders, key, opts) {
  const want = comparable(absoluteFolder(key, opts), opts.platform);
  return Object.keys(folders).find(k => {
    const abs = absoluteFolder(k, opts);
    return abs && comparable(abs, opts.platform) === want;
  });
}

// ── Claude Code's own switch for one folder ─────────────────────────────────────────────────

const claudeFile = abs => path.join(abs, '.claude', 'settings.local.json');

/** Switch the plugin off for sessions started in `abs`. Returns what happened, in words. */
function claudeOff(abs, plugin, owned, key) {
  let isDir = false;
  try { isDir = statSync(abs).isDirectory(); } catch { /* missing */ }
  if (!isDir) return `${abs} does not exist yet, so Claude Code's own setting was not written there. Run this again once it exists.`;
  const file = claudeFile(abs);
  const { value } = readJson(file);
  const plugins = value.enabledPlugins && typeof value.enabledPlugins === 'object' ? value.enabledPlugins : {};
  if (plugins[plugin] === false) {
    return owned.includes(key) ? `Claude Code was already set not to load Router in sessions started there (${file}).`
      : `Claude Code was already set not to load Router in sessions started there (${file}); that setting is yours and stays as it is.`;
  }
  value.enabledPlugins = { ...plugins, [plugin]: false };
  writeJson(file, value);
  if (!owned.includes(key)) owned.push(key);
  return `Claude Code will not load Router in sessions started in that folder (${file}), so they hold no Router skill, tools or start message. ` +
    'Sessions started in a folder inside it still load Router, and the plugin keeps it off there.';
}

/** Undo a switch this script wrote. Returns what happened, in words, or ''. */
function claudeOn(abs, plugin, owned, key) {
  const i = owned.indexOf(key);
  if (i < 0) return '';
  owned.splice(i, 1);
  const file = claudeFile(abs);
  if (!existsSync(file)) return '';
  const { value } = readJson(file);
  if (!value.enabledPlugins || value.enabledPlugins[plugin] !== false) return '';
  delete value.enabledPlugins[plugin];
  if (!Object.keys(value.enabledPlugins).length) delete value.enabledPlugins;
  if (Object.keys(value).length) writeJson(file, value); else rmSync(file);
  return `Removed the Claude Code setting this script had written in ${file}, so Claude Code loads Router there again.`;
}

// ── The commands ───────────────────────────────────────────────────────────────────────────

/**
 * Run one command. Returns the text to print. Throws an Error with a plain message when the command cannot be done;
 * nothing is changed then.
 */
export function run(argv, { home = homedir(), cwd = process.cwd(), env = process.env, platform = process.platform,
  plugin: pluginDefault = pluginId() } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    file: { type: 'string' }, plugin: { type: 'string' }, words: { type: 'boolean' }, 'no-claude-code': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } });
  const file = values.file ? path.resolve(cwd, values.file) : settingsPath(home);
  const plugin = values.plugin || pluginDefault;
  const opts = { home, platform };
  const [command, ...rest] = positionals;
  if (!command || values.help) return usage();

  const folderArg = value => {
    if (!value) throw new Error('Name a folder.');
    const resolved = value.startsWith('~') ? value : path.resolve(cwd, value);
    const key = folderKey(resolved, opts);
    if (!key) throw new Error(`${value} is not a folder path this script understands.`);
    return { key, abs: absoluteFolder(key, opts) };
  };
  const load = () => {
    const { value, exists } = readJson(file);
    const checked = checkSettings(value);
    if (checked.error) throw new Error(`${file} cannot be used: ${checked.error}. Fix it by hand first; nothing was changed.`);
    return { raw: value, exists };
  };
  const owned = raw => (Array.isArray(raw.claude_code_off) ? raw.claude_code_off.filter(k => typeof k === 'string') : []);
  const save = (raw, ownedList) => {
    if (ownedList.length) raw.claude_code_off = ownedList; else delete raw.claude_code_off;
    writeJson(file, raw);
  };

  if (command === 'show') {
    const where = rest[0] ? folderArg(rest[0]).abs : cwd;
    const { raw, exists } = load();
    const settings = checkSettings(raw).settings;
    const lines = [`Router's privacy settings on this computer: ${displayPath(file, home)}${exists ? '' : ' (not created yet; Router works as usual everywhere)'}`];
    lines.push(`  Where no folder rule applies: ${settings.default}`);
    const folders = Object.entries(settings.folders);
    if (folders.length) {
      lines.push('  Folder rules (the most specific one that contains a session\'s starting folder decides):');
      const ownedList = owned(raw);
      for (const [k, level] of folders.sort(([a], [b]) => a.localeCompare(b))) {
        lines.push(`    ${level.padEnd(8)}  ${k}${ownedList.includes(k) ? '  (Claude Code is also set not to load Router in sessions started there)' : ''}`);
      }
    } else lines.push('  Folder rules: none');
    if ([settings.default, ...Object.values(settings.folders)].includes(ATTENDED)) lines.push(`  "attended": Router works only in ${ATTENDED_MEANS}, and is off in every other, such as a scheduled run.`);
    const words = settings.never_send;
    lines.push(`  Never sent to Router: ${words.length ? (values.words ? words.map(w => JSON.stringify(w)).join(', ') : `${words.length} word${words.length === 1 ? '' : 's'} or name${words.length === 1 ? '' : 's'} (add --words to list them)`) : 'nothing listed'}`);
    lines.push(`  Credential check: ${settings.check_credentials ? 'on' : 'off'}`);
    const rule = exists ? folderLevel(where, settings, opts) : null;
    if (rule && rule.level === ATTENDED) {
      const how = rule.rule ? `the rule for ${rule.rule}` : 'the default';
      lines.push('', `In a session started in ${where}, Router works if a person is using it and is off otherwise, because of ${how}.`);
      lines.push(`A session counts as one a person is using when Claude Code runs it in a terminal, or when the app that starts it sets ${ENV_NAME}=attended.`);
    } else {
      const decision = sessionDecision({ folders: [where], env, home, platform, file });
      lines.push('', `A session started in ${where} gets Router ${decision.level === 'on' ? 'as usual' : decision.level === 'read' ? 'read-only' : 'off'}: ${decision.why}.`);
    }
    lines.push(env[ENV_NAME] ? `${ENV_NAME}=${env[ENV_NAME]} is set in this shell, which counts above.` : `${ENV_NAME} is not set in this shell.`);
    return lines.join('\n');
  }

  if (command === 'set') {
    const [folder, level] = rest;
    if (!isRuleValue(level)) throw new Error(`Say what Router should be in that folder: ${RULE_VALUES}.`);
    const { key, abs } = folderArg(folder);
    const { raw } = load();
    raw.folders = raw.folders && typeof raw.folders === 'object' ? raw.folders : {};
    const existing = sameFolder(raw.folders, key, opts);
    if (existing && existing !== key) delete raw.folders[existing];
    raw.folders[key] = level;
    const ownedList = owned(raw);
    if (existing && existing !== key) { const i = ownedList.indexOf(existing); if (i >= 0) ownedList[i] = key; }
    const notes = [];
    if (level === 'off' && !values['no-claude-code']) notes.push(claudeOff(abs, plugin, ownedList, key));
    if (level !== 'off') { const undone = claudeOn(abs, plugin, ownedList, key); if (undone) notes.push(undone); }
    save(raw, ownedList);
    const said = level === ATTENDED
      ? `In ${key} and every folder inside it that has no rule of its own, Router now works only in ${ATTENDED_MEANS}. Scheduled runs and other sessions started there that nobody marks get Router off.`
      : `In ${key} and every folder inside it that has no rule of its own, ${{ on: 'Router works as usual', read: 'Router is read-only (search and read, never write)', off: 'Router is off' }[level]} for sessions started there.`;
    return [said, ...notes].join('\n');
  }

  if (command === 'forget') {
    const { key, abs } = folderArg(rest[0]);
    const { raw } = load();
    const folders = raw.folders && typeof raw.folders === 'object' ? raw.folders : {};
    const existing = sameFolder(folders, key, opts);
    if (!existing) return `There is no rule for ${key}.`;
    delete folders[existing];
    const ownedList = owned(raw);
    const undone = claudeOn(abs, plugin, ownedList, existing);
    save(raw, ownedList);
    const now = folderLevel(abs, checkSettings(raw).settings, opts);
    return [`Removed the rule for ${existing}. Sessions started there now get ${now.level}${now.rule ? ` from the rule for ${now.rule}` : ' from the default'}.`, undone].filter(Boolean).join('\n');
  }

  if (command === 'default') {
    const [level] = rest;
    if (!isRuleValue(level)) throw new Error(`Say what Router should be where no folder rule applies: ${RULE_VALUES}.`);
    const { raw } = load();
    raw.default = level;
    save(raw, owned(raw));
    if (level === ATTENDED) return `Where no folder rule applies, Router now works only in ${ATTENDED_MEANS}. Scheduled runs, \`claude -p\` and other sessions nobody marks get Router off.`;
    return level === 'off'
      ? 'Router is now off wherever no folder rule turns it on. Add rules such as `set ~/src on` for the folders where you want it.'
      : `Where no folder rule applies, Router is now ${level === 'on' ? 'on as usual' : 'read-only'}.`;
  }

  if (command === 'never-send') {
    const [how, ...words] = rest;
    if (!['add', 'remove'].includes(how) || !words.length) throw new Error('Use never-send add <text>... or never-send remove <text>....');
    const { raw } = load();
    const list = Array.isArray(raw.never_send) ? raw.never_send.filter(w => typeof w === 'string') : [];
    const same = (a, b) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');
    let changed = 0;
    for (const word of words.map(w => w.trim()).filter(Boolean)) {
      if (how === 'add' && !list.some(w => same(w, word))) { list.push(word); changed++; }
      if (how === 'remove') { const before = list.length; for (let i = list.length - 1; i >= 0; i--) if (same(list[i], word)) list.splice(i, 1); changed += before - list.length; }
    }
    raw.never_send = list;
    save(raw, owned(raw));
    const short = how === 'add' ? words.filter(w => w.trim().length > 0 && w.trim().length < 3) : [];
    return [`${how === 'add' ? 'Added' : 'Removed'} ${changed} ${changed === 1 ? 'entry' : 'entries'}; the list now holds ${list.length}. A Router call whose text contains one, in any case, is stopped before it leaves this computer.`,
      short.length ? `Note: very short entries (${short.map(w => JSON.stringify(w)).join(', ')}) match inside other words too, and may stop calls you meant to make.` : ''].filter(Boolean).join('\n');
  }

  if (command === 'credentials') {
    const [how] = rest;
    if (!['on', 'off'].includes(how)) throw new Error('Use credentials on or credentials off.');
    const { raw } = load();
    if (how === 'off') raw.check_credentials = false; else delete raw.check_credentials;
    save(raw, owned(raw));
    return how === 'off' ? 'The credential check is off. Your Router key and never-send list are still checked.'
      : 'The credential check is on.';
  }

  if (command === 'launch') {
    const settingsFile = path.join(path.dirname(file), 'claude-without-router.json');
    const wanted = { enabledPlugins: { [plugin]: false } };
    let note = '';
    const { value, exists } = readJson(settingsFile);
    if (!exists || JSON.stringify(value) !== JSON.stringify(wanted)) { writeJson(settingsFile, wanted); note = `(wrote ${settingsFile})`; }
    const [name, market] = plugin.split('@');
    return [
      'To start one run with no Router in it at all (no skill, no tools, no start message), launch it with:',
      '',
      `  Claude Code:  claude -p --settings "${settingsFile}" ...   ${note}`,
      `  Codex:        codex exec -c plugins.${name}@${market}.enabled=false -c mcp_servers.router.enabled=false ...`,
      '                (use the name you gave Router\'s server in Codex in place of "router"; `codex mcp list` shows it)',
      '',
      'An agent run from your own code through the Claude Agent SDK can pass the same file as its settings option.',
      `To keep Router readable in those runs but never written to, set ${ENV_NAME}=read in their environment instead.`,
      'Router instructions you added to CLAUDE.md or AGENTS.md yourself still load; these switches cover only the plugin.',
    ].join('\n');
  }

  throw new Error(`Unknown command ${command}.\n\n${usage()}`);
}

export function usage() {
  return [
    'Router privacy settings on this computer (~/.router/privacy.json):',
    '  show [<folder>] [--words]        what applies in a folder (default: this one), and the settings',
    '  set <folder> on|read|off|attended  a rule for that folder and everything in it; off also switches the plugin',
    '                                   off in Claude Code for sessions started there (--no-claude-code to skip)',
    '  forget <folder>                  remove the folder\'s rule',
    '  default on|read|off|attended     what applies where no folder rule does',
    '  ("attended": Router only in sessions a person is using; off in scheduled runs and other unmarked sessions)',
    '  never-send add|remove <text>...  words or names Router must never receive',
    '  credentials on|off               the check that stops credentials reaching Router',
    '  launch                           how to start one run with no Router in it at all',
    `ROUTER_SESSION=read or off in a session's environment makes it stricter, never looser; ROUTER_SESSION=attended marks`,
    'a session as one a person is using, which matters only where a rule says attended.',
  ].join('\n');
}

/** True when this file was run directly (compares real paths, so a linked plugin folder still runs). */
function isEntry() {
  try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntry()) {
  try {
    process.stdout.write(`${run(process.argv.slice(2))}\n`);
  } catch (e) {
    process.stderr.write(`${e && e.message ? e.message : e}\n`);
    process.exit(1);
  }
}
