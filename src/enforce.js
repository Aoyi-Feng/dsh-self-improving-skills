// Hermes-parity automatic skill review: cadence tracking and review prompt.
//
// Hermes counts tool-calling iterations since the last skill_manage call and,
// when `skills.creation_nudge_interval` is reached (default 10), spawns a
// background review fork AFTER the turn response has been delivered. DSH has
// no built-in hook for this, so this module counts from the session log and
// the harness in review.js triggers the fork at `turn/end`.

import { randomUUID } from 'node:crypto';

export const DEFAULT_NUDGE_INTERVAL = 10;

// How many make-up reviews one interrupted cadence round may get before the
// round is abandoned (counter reset, next round starts from a full cadence).
export const DEFAULT_MAX_MAKEUPS = 1;

export const REVIEW_NOTICE_SUMMARY = 'Skill review due: check and update the skill library';

const LESSON_LAYER_BLOCK = [
  'What a skill IS: the instructions for doing a class of task the most efficient and correct way, to THIS user\'s specifications — the procedure, the tools and commands that work, the order, the user\'s preferences for how the result should look, and the pitfalls that cost time. A future session should be able to follow it and produce what the user wants on the first try. Everything below is about writing that well:',
  '  • Procedure first: the steps in the order they are done, with the concrete commands, tool calls, and decision points. Lessons and pitfalls attach to the step they affect.',
  '  • A pitfall is a generalizable rule + one clause of WHY (the mechanism), imperative. \'Grep the test tree for the SYMBOL before widening a helper signature — hand-rolled mocks reimplement the old shape and fail on a shard you did not run.\' Not a narrative of what happened this session.',
  '  • No PR/issue numbers, dates, ticket IDs, or quoted user text as content — the rule must stand without the incident behind it. Keep a short quote ONLY when the quote itself is the clearest statement of the rule.',
  '  • The same lesson learned twice is ONE rule. Before adding, search the skill (and its references/) for the rule already stated; strengthen or clarify it rather than appending a second copy.',
  '  • Not a duplicate of what the environment already teaches: repo AGENTS.md files, tool schema descriptions, and other always-loaded context. A skill carries the WORKFLOW and the pitfalls; it does not restate the codebase map or a tool\'s parameter list.',
  '  • Always-on rules (standing user preferences, gates that apply to every instance of the task) live in SKILL.md itself, whole. references/ is for depth that is only needed sometimes: a decision table, a recipe, a domain note — each file topical and reusable, never \'<date>-<incident>.md\'. Prefer extending an existing references/ file over creating one; a skill with dozens of one-off references is the failure shape, not the goal.',
  '  • Fix the skill in place when it is wrong: edit the sentence that misled, do not append \'UPDATE: actually...\' underneath it.',
  '',
].join('\n');

const DO_NOT_CAPTURE_BLOCK = [
  ' (these become persistent self-imposed constraints that bite you later when the environment changes):',
  '  • Environment-dependent failures: missing binaries, fresh-install errors, post-migration path mismatches, \'command not found\', unconfigured credentials, uninstalled packages. The user can fix these — they are not durable rules.',
  '  • Negative claims about tools or features (\'browser tools do not work\', \'X tool is broken\', \'cannot use Y from execute_code\'). These harden into refusals the agent cites against itself for months after the actual problem was fixed.',
  '  • Session-specific transient errors that resolved before the conversation ended. If retrying worked, the lesson is the retry pattern, not the original failure.',
  '  • One-off task narratives. A user asking \'summarize today\'s market\' or \'analyze this PR\' is not a class of work that warrants a skill.',
  '',
  '  • Unresolved failures: if the session ended WITHOUT actually finding a working method — you tried several things, none worked, and told the user to check manually — do NOT write those attempts up as a \'reliable workflow\' or \'recommended approach\'. That presents an untested sequence of failures as validated guidance a future session will trust and repeat. Either say \'Nothing to save\', or, only if you are independently confident of a real working alternative (not something you are merely guessing might work), capture ONLY that alternative — never the dead ends, and never dressed up as best practice.',
  '',
  'If a tool failed because of setup state, capture the FIX (install command, config step, env var to set) under an existing setup or troubleshooting skill — never \'this tool does not work\' as a standalone constraint.',
  '',
].join('\n');

export function reviewPrompt({
  interval = DEFAULT_NUDGE_INTERVAL,
  standardsPath = 'the skill_manage authoring standards',
} = {}) {
  return [
    'Review the conversation above and update the skill library. Be ACTIVE — most sessions produce at least one skill update, even if small. A pass that does nothing is a missed learning opportunity, not a neutral outcome.',
    '',
    'Target shape of the library: CLASS-LEVEL skills, each with a SKILL.md of always-on rules and a small `references/` set of topical depth. Not a flat list of narrow one-session skills, and not an umbrella hoarding a references/ file per session. This shapes HOW you update, not WHETHER you update.',
    '',
    LESSON_LAYER_BLOCK,
    'Signals to look for (any one of these warrants action):',
    '  • User corrected your style, tone, format, legibility, or verbosity. Frustration signals like \'stop doing X\', \'this is too verbose\', \'don\'t format like this\', \'why are you explaining\', \'just give me the answer\', \'you always do Y and I hate it\', or an explicit \'remember this\' are FIRST-CLASS skill signals, not just memory signals. Update the relevant skill(s) to embed the preference so the next session starts already knowing.',
    '  • User corrected your workflow, approach, or sequence of steps. Encode the correction as a pitfall or explicit step in the skill that governs that class of task.',
    '  • Non-trivial technique, fix, workaround, debugging path, or tool-usage pattern emerged that a future session would benefit from. Capture it.',
    '  • A skill that got loaded or consulted this session turned out to be wrong, missing a step, or outdated. Patch it NOW.',
    '',
    'Preference order — prefer the earliest action that fits, but do pick one when a signal above fired:',
    '  1. UPDATE A CURRENTLY-LOADED SKILL. Look back through the conversation for skills the user loaded or you read with the `skill` tool. If any of them covers the territory of the new learning, PATCH that one first (re-load it with `skill(name)` during this review — see Read-before-write below). It is the skill that was in play, so it\'s the right one to extend — whoever wrote it: hand-written, installed, or bundled skills are all yours to improve. The one exception is a skill the user LOCKED (curator lock): skill_manage refuses it — do not retry and do not recreate it under another name; put the suggested change in your summary instead.',
    '  2. UPDATE AN EXISTING UMBRELLA (from the session skill catalog + `skill(name)`). If no loaded skill fits but an existing class-level skill does, patch it. Add a subsection, a pitfall, or broaden a trigger.',
    '  3. ADD A SUPPORT FILE under an existing umbrella. Skills can be packaged with three kinds of support files — use the right directory per kind:',
    '     • `references/<topic>.md` — topical depth needed only sometimes: a decision table, a reproduction recipe, provider quirks, condensed domain notes or API excerpts. Name it by TOPIC and extend an existing file when one covers the topic; do not create a per-session or per-incident file, and do not paste error transcripts — distill them to the rule.',
    '     • `templates/<name>.<ext>` — starter files meant to be copied and modified (boilerplate configs, scaffolding, a known-good example the agent can `reproduce with modifications`).',
    '     • `scripts/<name>.<ext>` — statically re-runnable actions the skill can invoke directly (verification scripts, fixture generators, deterministic probes, anything the agent should run rather than hand-type each time).',
    '     Add support files via skill_manage action=write_file with file_path starting \'references/\', \'templates/\', or \'scripts/\' (or `assets/` for binary assets). The umbrella\'s SKILL.md should gain a one-line pointer to any new support file so future agents know it exists.',
    '  4. CREATE A NEW CLASS-LEVEL UMBRELLA SKILL when no existing skill covers the class. The name MUST be at the class level. The name MUST NOT be a specific PR number, error string, feature codename, library-alone name, or \'fix-X / debug-Y / audit-Z-today\' session artifact. If the proposed name only makes sense for today\'s task, it\'s wrong — fall back to (1), (2), or (3).',
    '',
    'Read-before-write (ENFORCED — skill_manage refuses otherwise): before you patch or edit an existing skill\'s SKILL.md, call `skill(name)` for that skill during this review. Before you overwrite or remove an EXISTING supporting file, call `read(file_path=...)` for that exact file. Content quoted earlier in the conversation transcript does NOT count — the guard requires a fresh load within this review, and your write must be based on what `skill(name)` or `read` just returned. Creating a brand-new skill or adding a NEW supporting file needs no prior read. If a write is refused with a read-before-write error, load the named target once and retry the write once; do not loop.',
    '',
    'Review tooling: only `skill`, `read`, `grep`, `glob` and `skill_manage` are available here. Your final reply is the report — do not attempt to message the parent session, search the context, or run shell commands.',
    '',
    'Authoring standards (read before writing): ' + standardsPath,
    'SKILL.md hard limit: 100,000 characters. Move long detail into references/ and keep a pointer in SKILL.md.',
    '',
    'User-preference embedding (important): when the user expressed a style/format/workflow preference, the update belongs in the SKILL.md body, not just in memory. Memory captures \'who the user is and what the current situation and state of your operations are\'; skills capture \'how to do this class of task for this user\'. When they complain about how you handled a task, the skill that governs that task needs to carry the lesson.',
    '',
    'If you notice two existing skills that overlap, note it in your reply. Never delete a skill here.',
    '',
    'Do NOT capture' + DO_NOT_CAPTURE_BLOCK,
    '\'Nothing to save.\' is a real option but should NOT be the default. If the session ran smoothly with no corrections and produced no new technique, just say \'Nothing to save.\' and stop. Otherwise, act.',
  ].join('\n');
}

/** Build a user-role review prompt message (used by tests/diagnostics). */
export function createReviewMessage({ interval = DEFAULT_NUDGE_INTERVAL, standardsPath } = {}) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: reviewPrompt({ interval, standardsPath }) }],
    source: {
      kind: 'dsh-self-improving-skills',
      form: 'notice',
      summary: REVIEW_NOTICE_SUMMARY,
    },
  };
}

export class SkillReviewEnforcer {
  constructor({ interval = DEFAULT_NUDGE_INTERVAL, maxMakeups = DEFAULT_MAX_MAKEUPS } = {}) {
    this.interval = Number.isInteger(interval) && interval > 0 ? interval : 0;
    this.maxMakeups = Number.isInteger(maxMakeups) && maxMakeups >= 0 ? maxMakeups : DEFAULT_MAX_MAKEUPS;
    // Keyed by session id (string) so the harness can report outcomes for a
    // parent by id while events arrive with the session object.
    this.states = new Map();
    // Keys dropped by forget(): outcomes arriving after disposal must not
    // resurrect state for a session that is gone.
    this.dead = new Set();
  }

  stateKey(session) {
    if (session == null) return null;
    if (typeof session === 'string') return session;
    const id = session.id ?? session.header?.id ?? session.session?.id;
    return id == null ? null : String(id);
  }

  stateFor(session) {
    const key = this.stateKey(session);
    if (key == null || this.dead.has(key)) return undefined;
    let state = this.states.get(key);
    if (state === undefined) {
      state = { itersSinceSkill: 0, countedSteps: new Set(), owed: false, makeups: 0 };
      this.states.set(key, state);
    }
    return state;
  }

  /** Drop the tracked state for a session (e.g. when its agent is disposed). */
  forget(session) {
    const key = this.stateKey(session);
    if (key == null) return;
    this.states.delete(key);
    this.dead.add(key);
  }

  /** Observe a session event; counts distinct tool-calling steps since skill_manage. */
  observe(session, event) {
    if (this.interval === 0 || session == null || event == null) return;
    if (event.type !== 'tool/call') return;
    const data = event.data ?? {};
    const state = this.stateFor(session);
    if (!state) return;
    if (data.name === 'skill_manage') {
      state.itersSinceSkill = 0;
      state.countedSteps.clear();
      return;
    }
    const stepKey = `${data.turn}:${data.step}`;
    if (!state.countedSteps.has(stepKey)) {
      state.countedSteps.add(stepKey);
      state.itersSinceSkill += 1;
    }
  }

  /** True when the session has reached the review cadence. */
  isDue(session) {
    if (this.interval === 0 || session == null) return false;
    const state = this.stateFor(session);
    return state != null && state.itersSinceSkill >= this.interval;
  }

  /**
   * Call at a completed turn end. Returns 'makeup' when a previously
   * interrupted review should be retried, 'cadence' when the session reached
   * the review cadence, or null. The cadence counter is NOT reset here: only
   * complete() resets it, once the review fork actually finished, so an
   * interrupted review no longer silently consumes its review opportunity.
   */
  consume(session) {
    if (this.interval === 0 || session == null) return null;
    const state = this.stateFor(session);
    if (!state) return null;
    if (state.owed) {
      state.owed = false;
      state.makeups += 1;
      return 'makeup';
    }
    if (state.itersSinceSkill >= this.interval) {
      state.makeups = 0;
      return 'cadence';
    }
    return null;
  }

  /** The review fork finished normally: reset this session's cadence counter. */
  complete(session) {
    const state = this.stateFor(session);
    if (!state) return;
    state.itersSinceSkill = 0;
    state.countedSteps.clear();
    state.owed = false;
    state.makeups = 0;
  }

  /**
   * The review fork was interrupted (cancelled/aborted). Returns true when the
   * session was marked owed a make-up review (spawned at the next completed
   * turn end); false when the make-up cap was reached — the round is then
   * abandoned and the counter reset so the next round starts from a full
   * cadence instead of re-triggering every turn.
   */
  interrupt(session) {
    if (this.interval === 0 || session == null) return false;
    const state = this.stateFor(session);
    if (!state) return false;
    if (state.makeups >= this.maxMakeups) {
      state.owed = false;
      state.itersSinceSkill = 0;
      state.countedSteps.clear();
      state.makeups = 0;
      return false;
    }
    state.owed = true;
    return true;
  }
}
