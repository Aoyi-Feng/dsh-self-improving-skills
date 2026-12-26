// User-facing config file loader for dsh-self-improving-skills.
//
// The plugin reads its preferences from a dedicated JSON file instead of
// requiring edits to the profile's cordis.patch.yml:
//
//   ~/.dsh/self-improving-skills/config.json
//
// Precedence: built-in defaults < cordis row config < this file. Keys the
// file does not set fall through to the cordis row / defaults. A missing
// file is normal (defaults); a malformed file is warned about and ignored —
// the plugin never fails to load because of it.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const CONFIG_DIR_NAME = join('.dsh', 'self-improving-skills');
export const CONFIG_FILE_NAME = 'config.json';

/** Absolute path of the dedicated config file for the given home. */
export function configFilePath(home = homedir()) {
  return join(home, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

// key -> validator. A key failing its validator is warned about and dropped.
const KEY_TYPES = {
  dir: 'string',
  home: 'string',
  historyPath: 'string',
  archiveDir: 'string',
  maxSkillChars: 'posInt',
  maxDescription: 'posInt',
  maxFileBytes: 'posInt',
  nudgeInterval: 'nonNegInt',
  guidance: 'boolean',
  enforce: 'boolean',
  curator: 'boolean',
  hint: 'boolean',
  debug: 'boolean',
  essentialSkills: 'stringArray',
};

function valid(kind, value) {
  switch (kind) {
    case 'string': return typeof value === 'string' && value.length > 0;
    case 'posInt': return Number.isInteger(value) && value > 0;
    case 'nonNegInt': return Number.isInteger(value) && value >= 0;
    case 'boolean': return typeof value === 'boolean';
    case 'stringArray': return Array.isArray(value) && value.every((v) => typeof v === 'string');
    default: return false;
  }
}

/**
 * Read the dedicated config file. Returns `{ config, warnings }`; `config`
 * only contains recognized, well-typed keys (keys starting with `_` are
 * documentation and are ignored). Never throws.
 */
export async function loadUserConfigFile(path, { logger } = {}) {
  const config = {};
  const warnings = [];
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warnings.push(`cannot read ${path}: ${error?.message ?? error}`);
    }
    return { config, warnings };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return { config, warnings: [`ignoring ${path}: invalid JSON (${error?.message ?? error})`] };
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return { config, warnings: [`ignoring ${path}: expected a JSON object`] };
  }
  for (const [key, value] of Object.entries(data)) {
    if (key.startsWith('_')) continue; // documentation keys
    const kind = KEY_TYPES[key];
    if (!kind) {
      warnings.push(`ignoring unknown config key "${key}" in ${path}`);
      continue;
    }
    if (!valid(kind, value)) {
      warnings.push(`ignoring config key "${key}" in ${path}: expected ${kind}, got ${JSON.stringify(value)}`);
      continue;
    }
    config[key] = value;
  }
  return { config, warnings };
}

/** Merge cordis row config with the user config file (file wins per key). */
export function mergeConfig(rowConfig = {}, fileConfig = {}) {
  return { ...rowConfig, ...fileConfig };
}
