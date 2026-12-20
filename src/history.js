// Append-only audit trail of skill_manage changes, plus read helpers for the UI.

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const HISTORY_VERSION = 1;

export class SkillHistory {
  constructor({ filePath, maxEntries = 2000 }) {
    if (!filePath) throw new TypeError('SkillHistory needs filePath');
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.queue = Promise.resolve();
    this.writes = 0;
  }

  record(entry) {
    const task = this.queue.then(async () => {
      const line = JSON.stringify({
        version: HISTORY_VERSION,
        at: entry.at ?? new Date().toISOString(),
        ...entry,
      }) + '\n';
      await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
      await appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      this.writes += 1;
      if (this.writes % 50 === 0) await this.#compact();
    });
    // Keep the chain alive after a failed write; the caller still sees its own rejection.
    this.queue = task.catch(() => {});
    return task;
  }

  async #compact() {
    const text = await readFile(this.filePath, 'utf8').catch(() => '');
    const lines = text.split('\n').filter(Boolean);
    if (lines.length <= this.maxEntries) return;
    const kept = lines.slice(-this.maxEntries).join('\n') + '\n';
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmp, kept, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, this.filePath);
  }

  /** Newest-first history entries, optionally restricted to one session. */
  async list({ sessionId, limit = 200 } = {}) {
    await this.queue.catch(() => {});
    let text;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw error;
    }
    const entries = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!entry || typeof entry !== 'object') continue;
        if (sessionId && entry.sessionId !== sessionId) continue;
        entries.push(entry);
      } catch {
        // A torn or hand-edited line must not hide the rest of the history.
      }
    }
    const cap = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    return entries.slice(-cap).reverse();
  }

  async count({ sessionId } = {}) {
    return (await this.list({ sessionId, limit: 1000 })).length;
  }
}
