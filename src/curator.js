// Hermes-parity curator state: per-skill usage/provenance sidecar, pin/lock guards,
// and recoverable archives. All state lives beside the skill library:
//   <root>/.usage.json          map of skill name -> record
//   <root>/.archive/<name>      archived skill directories

import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, lstat, readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { SkillError } from './skills.js';

export const STATE_ACTIVE = 'active';
export const STATE_ARCHIVED = 'archived';

export function nowIso() {
  return new Date().toISOString();
}

function emptyRecord() {
  return {
    created_by: null,
    created_at: null,
    last_used_at: null,
    last_patched_at: null,
    use_count: 0,
    patch_count: 0,
    state: STATE_ACTIVE,
    archived_at: null,
    archived_reason: null,
    locked: false,
    pinned: false,
    category: null,
    schema_version: 1,
  };
}

function normalizeRecord(record) {
  const base = emptyRecord();
  if (!record || typeof record !== 'object' || Array.isArray(record)) return base;
  return {
    ...base,
    ...record,
    use_count: Number.isFinite(record.use_count) ? Math.max(0, Math.trunc(record.use_count)) : 0,
    patch_count: Number.isFinite(record.patch_count) ? Math.max(0, Math.trunc(record.patch_count)) : 0,
    locked: Boolean(record.locked),
    pinned: Boolean(record.pinned),
  };
}

export class SkillCurator {
  constructor({ root, archiveDir, essentialSkills = [], logger } = {}) {
    if (!root) throw new SkillError('curator requires the skills root');
    this.root = root;
    this.archiveDir = archiveDir || join(root, '.archive');
    this.usagePath = join(root, '.usage.json');
    this.essentialSkills = new Set(essentialSkills);
    this.logger = logger;
    this._queue = Promise.resolve();
  }

  async init() {
    await mkdir(this.root, { recursive: true });
  }

  _serial(fn) {
    const next = this._queue.then(fn, fn);
    this._queue = next.catch(() => {});
    return next;
  }

  async _readStrict() {
    let text;
    try {
      text = await readFile(this.usagePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new SkillError(`skills/.usage.json is unreadable: ${error.message}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      throw new SkillError(`skills/.usage.json is not valid JSON: ${error.message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new SkillError('skills/.usage.json must contain a JSON object');
    }
    return data;
  }

  async _readBestEffort() {
    try {
      return await this._readStrict();
    } catch (error) {
      this.logger?.warn?.(`[dsh-self-improving-skills] ${error.message}`);
      return {};
    }
  }

  async _write(data) {
    const tmp = join(this.root, `.usage.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(JSON.stringify(data, null, 2) + '\n', 'utf8');
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    await rename(tmp, this.usagePath);
  }

  async _update(fn) {
    return this._serial(async () => {
      const data = await this._readStrict();
      const outcome = await fn(data);
      await this._write(data);
      return outcome;
    });
  }

  async getRecord(name) {
    const data = await this._readBestEffort();
    return normalizeRecord(data[name]);
  }

  async listRecords() {
    const data = await this._readBestEffort();
    const out = {};
    for (const [name, rec] of Object.entries(data)) out[name] = normalizeRecord(rec);
    return out;
  }

  async recordCreated(name, { createdBy = 'user', category = null } = {}) {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.created_by = createdBy;
      rec.created_at = rec.created_at || nowIso();
      rec.state = STATE_ACTIVE;
      rec.category = category || rec.category || null;
      data[name] = rec;
      return rec;
    });
  }

  async adopt(name, createdBy = 'agent') {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.created_by = createdBy;
      rec.created_at = rec.created_at || nowIso();
      data[name] = rec;
      return rec;
    });
  }

  async recordView(name) {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.last_viewed_at = nowIso();
      data[name] = rec;
      return rec;
    });
  }

  async recordPatch(name, action = 'patch') {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.patch_count += 1;
      rec.last_patched_at = nowIso();
      rec.last_action = action;
      data[name] = rec;
      return rec;
    });
  }

  async forget(name) {
    return this._update((data) => {
      delete data[name];
      return true;
    });
  }

  async isCuratorManaged(name) {
    const rec = await this.getRecord(name);
    return rec.created_by === 'agent';
  }

  async isLocked(name, { strict = true } = {}) {
    let data;
    if (strict) {
      try {
        data = await this._readStrict();
      } catch (error) {
        throw new SkillError(`lock state could not be verified: ${error.message}`);
      }
    } else {
      data = await this._readBestEffort();
    }
    return Boolean(normalizeRecord(data[name]).locked);
  }

  async assertNotLocked(name, action) {
    if (action === 'create') return;
    if (this.essentialSkills.has(name)) return;
    if (await this.isLocked(name, { strict: true })) {
      throw new SkillError(`Refusing ${action}: skill "${name}" is locked by the user. Ask the user to unlock it before editing.`);
    }
  }

  async setLocked(name, locked) {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.locked = Boolean(locked);
      data[name] = rec;
      return rec;
    });
  }

  async setPinned(name, pinned) {
    return this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.pinned = Boolean(pinned);
      data[name] = rec;
      return rec;
    });
  }

  async isPinned(name) {
    const rec = await this.getRecord(name);
    return rec.pinned;
  }

  async assertNotPinnedDelete(name) {
    if (this.essentialSkills.has(name)) {
      throw new SkillError(`Skill "${name}" is essential and cannot be deleted. Patches and edits are still allowed.`);
    }
    if (await this.isPinned(name)) {
      throw new SkillError(`Skill "${name}" is pinned and cannot be deleted. Patches and edits are still allowed.`);
    }
  }

  /** Background review may only archive curator-owned sediment, never user/pinned/locked skills. */
  async assertBackgroundDeleteAllowed(name) {
    if (await this.isPinned(name)) {
      throw new SkillError(`Refusing background curator delete for pinned skill "${name}": pinned skills are off-limits to autonomous maintenance.`);
    }
    if (await this.isLocked(name, { strict: true })) {
      throw new SkillError(`Refusing background curator delete for locked skill "${name}".`);
    }
    if (!(await this.isCuratorManaged(name))) {
      throw new SkillError(`Refusing background curator delete for skill "${name}": the skill is not curator-managed (created_by is not "agent"). Only curator-managed skills may be archived autonomously.`);
    }
  }

  async _relocateSkillDir(name, dest) {
    const src = join(this.root, name);
    const st = await lstat(src).catch(() => null);
    if (!st || !st.isDirectory()) throw new SkillError(`skill "${name}" not found`);
    await mkdir(join(dest, '..'), { recursive: true });
    await rename(src, dest);
    try { await utimes(dest, new Date(), new Date()); } catch { /* best effort */ }
  }

  async archive(name, reason = 'archived') {
    let dest = join(this.archiveDir, name);
    if (await lstat(dest).catch(() => null)) {
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      dest = join(this.archiveDir, `${name}-${stamp}`);
    }
    await this._relocateSkillDir(name, dest);
    await this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.state = STATE_ARCHIVED;
      rec.archived_at = nowIso();
      rec.archived_reason = reason;
      data[name] = rec;
      return rec;
    });
    return dest;
  }

  async listArchived() {
    const entries = await readdir(this.archiveDir, { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
  }

  async restore(name) {
    const src = join(this.archiveDir, name);
    let source = src;
    let st = await lstat(source).catch(() => null);
    if (!st || !st.isDirectory()) {
      const entries = await readdir(this.archiveDir).catch(() => []);
      const prefix = `${name}-`;
      const duplicate = entries
        .filter((entry) => entry.startsWith(prefix) && /^\d{14}$/.test(entry.slice(prefix.length)))
        .sort()
        .reverse()[0];
      if (!duplicate) throw new SkillError(`skill "${name}" not found in archive`);
      source = join(this.archiveDir, duplicate);
    }
    const dest = join(this.root, name);
    if (await lstat(dest).catch(() => null)) throw new SkillError(`destination already exists: ${dest}`);
    await rename(source, dest);
    await this._update((data) => {
      const rec = normalizeRecord(data[name]);
      rec.state = STATE_ACTIVE;
      rec.archived_at = null;
      rec.archived_reason = null;
      data[name] = rec;
      return rec;
    });
    return dest;
  }
}
