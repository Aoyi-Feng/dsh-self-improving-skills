// Hermes-parity background review harness.
//
// After a completed top-level turn whose tool-call count reached the cadence,
// start a background review fork. The fork is seeded by DSH with the parent's
// completed conversation, so it inherits exactly the context the main session
// uses — including DSH's own compaction state (and, when an external context
// compressor owns the session, that compressor's fork/resume inheritance).
// The child enforces the skills-only tool whitelist at dispatch time, tracks
// successful reads of skill files, and requires read-before-write for existing
// targets. It runs with caller-only delivery and never appends to the parent's
// live transcript.

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import { SkillError } from './skills.js';
import { reviewPrompt } from './enforce.js';

export const REVIEW_TOOL_WHITELIST = Object.freeze(['skill', 'skill_manage', 'read', 'grep', 'glob']);

export function deniedNonWhitelistedTool(toolName) {
  const allowed = REVIEW_TOOL_WHITELIST.join(', ');
  return {
    kind: 'deny',
    reason: `Background review denied non-whitelisted tool: ${toolName}. Allowed here: ${allowed} to read, skill_manage(action='patch'|...) to change skills. Do not retry ${toolName}.`,
  };
}

export function readBeforeWriteMessage({ action, name, label }) {
  return `Refusing background curator ${action} for skill '${name}': the current ${label} content has not been loaded in this review turn. Call skill(name) for SKILL.md, or read(file_path=...) for a supporting file, then retry the write using the content just returned.`;
}

export const BACKGROUND_DELETE_REFUSAL = (name) =>
  `Refusing background curator delete for skill '${name}': autonomous review may not delete skills.`;

function expandHome(filePath, home) {
  if (filePath === '~') return home;
  if (filePath.startsWith('~/')) return join(home, filePath.slice(2));
  return filePath;
}

export class SkillReviewHarness {
  constructor({ store, getService, home = homedir(), interval = 10, standardsPath, logger, onOutcome } = {}) {
    this.store = store;
    this.getService = getService;
    this.home = home;
    this.interval = interval;
    this.standardsPath = standardsPath;
    this.logger = logger;
    // (parentSessionId, 'completed'|'interrupted') => void; fired once per
    // review fork. 'completed' when the fork finished successfully;
    // 'interrupted' when a real cancellation killed it (a superseding
    // trigger does NOT count as an interruption).
    this.onOutcome = onOutcome;
    this.pending = new Map(); // childId -> { parentSessionId, controller }
    this.active = new Map(); // parentSessionId -> { controller, childId, activation, promise }
    this.children = new WeakSet();
    this.childReads = new WeakMap(); // Agent -> Set<string>
    this.childListeners = new WeakMap(); // Agent -> disposers
    this.disposed = false;
  }

  isReviewAgent(agent) {
    return agent != null && this.children.has(agent);
  }

  /** Resolve a user-supplied path to the same canonical form used by the store guard. */
  async canonicalPath(filePath, cwd) {
    const expanded = expandHome(String(filePath), this.home);
    const absolute = isAbsolute(expanded) ? expanded : resolve(cwd || process.cwd(), expanded);
    try {
      return await realpath(absolute);
    } catch {
      return absolute;
    }
  }

  async markRead(agent, filePath) {
    if (!this.isReviewAgent(agent) || typeof filePath !== 'string' || !filePath) return;
    let reads = this.childReads.get(agent);
    if (!reads) {
      reads = new Set();
      this.childReads.set(agent, reads);
    }
    const cwd = agent.session?.header?.cwd;
    reads.add(await this.canonicalPath(filePath, cwd));
  }

  /** Guard invoked inside SkillStore's per-skill lock before mutating an existing target. */
  guardWrite(agent) {
    if (!this.isReviewAgent(agent)) return undefined;
    const reads = this.childReads.get(agent) ?? new Set();
    return async ({ action, name, target, rel }) => {
      const label = rel === 'SKILL.md' ? 'SKILL.md' : rel;
      const canonical = await this.canonicalPath(target, agent.session?.header?.cwd);
      if (reads.has(canonical)) return;
      const existingCanonical = await realpath(target).catch(() => canonical);
      if (reads.has(existingCanonical)) return;
      throw new SkillError(readBeforeWriteMessage({ action, name, label }));
    };
  }

  /**
   * Hermes parity: the review prompt says never delete, and the real delete
   * guard lives in SkillStore + SkillCurator (only curator-managed skills with
   * absorbed_into may be archived). Keep the hook for API compatibility.
   */
  denyDelete(_agent, _name, _absorbedInto) {
    return;
  }

  attachChild(agent, childId) {
    const entry = this.pending.get(childId);
    if (!entry || !agent) return false;
    this.pending.delete(childId);
    this.children.add(agent);
    this.childReads.set(agent, new Set());

    const offPre = agent.ctx?.on?.('tools/pre-execute', (exec, next) => {
      if (exec?.agent !== agent) return next();
      if (!REVIEW_TOOL_WHITELIST.includes(exec.name)) return deniedNonWhitelistedTool(exec.name);
      return next();
    });
    const offResult = agent.ctx?.on?.('tools/result', (exec, result) => {
      if (exec?.agent !== agent || result?.isError) return;
      if (exec.name === 'skill') {
        const base = result.value?.resourceBase;
        if (base?.kind === 'directory' && typeof base.path === 'string') {
          void this.markRead(agent, join(base.path, 'SKILL.md'));
        }
      } else if (exec.name === 'read') {
        const filePath = exec.arguments?.file_path;
        if (typeof filePath === 'string') void this.markRead(agent, filePath);
      }
    });
    const offs = [];
    if (typeof offPre === 'function') offs.push(offPre);
    if (typeof offResult === 'function') offs.push(offResult);
    this.childListeners.set(agent, offs);
    return true;
  }

  /** Called from the host's agent/created event. */
  onAgentCreated(agent) {
    if (!agent?.session?.id) return false;
    const childId = String(agent.session.id);
    if (!this.pending.has(childId)) return false;
    return this.attachChild(agent, childId);
  }

  /** True while a review fork is running (or starting) for this parent. */
  isActive(parentSessionId) {
    return this.active.has(parentSessionId);
  }

  /**
   * Cancel the running review for a parent session. `interrupt: false` marks a
   * superseding replace (a new trigger takes over) — only a real interruption
   * reports the 'interrupted' outcome.
   */
  cancel(parentSessionId, { interrupt = true } = {}) {
    const entry = this.active.get(parentSessionId);
    if (!entry) return;
    this.active.delete(parentSessionId);
    this.pending.delete(entry.childId);
    try { entry.controller.abort(); } catch { /* ignore */ }
    try { void entry.activation?.dispose?.()?.catch?.(() => {}); } catch { /* ignore */ }
    if (interrupt) this.notify(parentSessionId, 'interrupted');
  }

  notify(parentSessionId, outcome) {
    try { this.onOutcome?.(parentSessionId, outcome); } catch { /* an observer must not break the harness */ }
  }

  /**
   * Start the background review fork for a top-level parent agent.
   * Returns the background promise (resolves when the child finishes), or null.
   */
  trigger(parentAgent) {
    if (this.disposed || !parentAgent?.session?.id) return null;
    const subagents = this.getService?.('subagents');
    if (!subagents || typeof subagents.startActivation !== 'function') {
      this.logger?.warn?.('[dsh-self-improving-skills] subagents service unavailable; background skill review skipped');
      return null;
    }
    let provider;
    try { provider = subagents.getProvider?.('fork'); } catch { provider = undefined; }
    if (provider === undefined || provider === null) {
      this.logger?.warn?.('[dsh-self-improving-skills] subagent provider "fork" unavailable; background skill review skipped');
      return null;
    }

    const parentSessionId = String(parentAgent.session.id);
    this.cancel(parentSessionId, { interrupt: false });
    const childId = randomUUID();
    const controller = new AbortController();
    const entry = { controller, childId, activation: undefined, promise: undefined };
    this.active.set(parentSessionId, entry);
    this.pending.set(childId, { parentSessionId, controller });

    const promptText = reviewPrompt({
      interval: this.interval,
      standardsPath: this.standardsPath,
    });
    const run = (async () => {
      let finished = false;
      try {
        const activation = await subagents.startActivation({
          provider: 'fork',
          label: 'Skill review',
          childId,
          prompt: [{ type: 'text', text: promptText }],
          parent: parentAgent,
          signal: controller.signal,
          delivery: 'caller',
        });
        entry.activation = activation;
        if (this.active.get(parentSessionId) === entry) {
          entry.childId = String(activation.childId ?? childId);
        }
        try {
          await activation.result;
        } finally {
          const childAgent = this.childFor(entry);
          if (childAgent) {
            for (const off of this.childListeners.get(childAgent) ?? []) {
              try { off(); } catch { /* ignore */ }
            }
            this.childListeners.delete(childAgent);
            this.children.delete(childAgent);
            this.childReads.delete(childAgent);
          }
          try { await activation.dispose?.(); } catch { /* ignore */ }
        }
        finished = true;
      } catch (error) {
        if (!controller.signal.aborted) {
          this.logger?.warn?.(`[dsh-self-improving-skills] background skill review failed: ${error?.message ?? error}`);
        }
      } finally {
        this.pending.delete(childId);
        const wasCurrent = this.active.get(parentSessionId) === entry;
        if (wasCurrent) this.active.delete(parentSessionId);
        // Report the outcome once. An aborted run was already reported by
        // cancel(); a failed run reports nothing — the cadence counter stays
        // due, so the next completed turn retries naturally.
        if (wasCurrent && finished && !controller.signal.aborted) this.notify(parentSessionId, 'completed');
      }
    })();
    entry.promise = run;
    return run;
  }

  childFor(entry) {
    // Locate the attached child via its reserved id in the live registry.
    const agents = this.getService?.('agents');
    const agent = agents?.get?.(entry.childId);
    if (agent && this.children.has(agent)) return agent;
    return undefined;
  }

  dispose() {
    this.disposed = true;
    for (const parentId of [...this.active.keys()]) this.cancel(parentId, { interrupt: false });
  }
}
