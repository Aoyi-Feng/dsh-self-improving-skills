// dsh-self-improving-skills — self-improving skills for dsh.
//
// Adds one tool, `skill_manage`, that writes new skills into the existing
// ~/.dsh/skills/ library, plus a fixed system-prompt section telling the model
// to record what it learns. Existing dsh skill discovery, the catalog and the
// `skill` tool are untouched; new files are picked up by dsh's own watcher.
//
// Config (all optional). Two sources, merged per key — the user config file
// wins over the cordis row, which wins over the built-in defaults:
//   1. ~/.dsh/self-improving-skills/config.json  (dedicated user file; missing
//      or malformed is fine — defaults apply, a warning is logged)
//   2. this plugin's row in the profile's cordis.patch.yml
//   dir             skills root (default ~/.dsh/skills)
//   maxSkillChars   SKILL.md character limit (default 100000, hard rule)
//   maxDescription  description character limit (default 500)
//   maxFileBytes    supporting file byte limit (default 1048576)
//   home            personal home path rejected inside skill files (default homedir)
//   historyPath     skill-change audit trail (default ~/.dsh/self-improving-skills/history.jsonl)
//   nudgeInterval   tool-calling steps between forced skill reviews (default 10; 0 disables)
//   enforce         false to disable the forced post-cadence skill review (default true)

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillStore } from './skills.js';
import { createSkillManageTool, SKILL_MANAGE_TOOL } from './tool.js';
import { loadDefineTool } from './dsh-tools.js';
import { SkillHistory } from './history.js';
import { createHistoryRoute } from './history-route.js';
import { SkillReviewEnforcer, DEFAULT_NUDGE_INTERVAL } from './enforce.js';
import { SkillReviewHarness } from './review.js';
import { SkillCurator } from './curator.js';
import { configFilePath, loadUserConfigFile, mergeConfig } from './config-file.js';

export const name = 'dsh-self-improving-skills';

export const inject = ['tools'];

export const SECTION_NAME = 'dsh-self-improving-skills:skills-guidance';
export const SECTION_ORDER = 9600;

const STANDARDS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'authoring-standards.md');

function isTopLevel(agent) {
  const header = agent?.session?.header;
  return !header || (!header.parentSession && header.origin !== 'subagent');
}

export function guidanceText({ root, standardsPath = STANDARDS_PATH, interval = DEFAULT_NUDGE_INTERVAL }) {
  return [
    '## Skills: record what you learn',
    '',
    "Skills come first: when you learn something while doing a task — a procedure, a pitfall, or the user's preferences and corrections for that kind of work — record it in the skill you used or built for the task (skill_manage), where it loads only when relevant.",
    '',
    "When you work out a non-trivial workflow, record it with skill_manage for future reuse. If a skill has issues, fix it with skill_manage(action='patch').",
    '',
    `- Skills live in ${root}/<skill-name>/SKILL.md, with optional references/, templates/, scripts/, and assets/. SKILL.md starts with YAML frontmatter containing name and description; keep SKILL.md under 100,000 characters and move long detail into references/.`,
    '- Use memory for durable facts (who the user is, environment, configuration); use skill_manage for procedures, pitfalls, and task-specific know-how.',
    `- Create a skill with skill_manage(action="create", name="...", content="<full SKILL.md>"). Before writing a new skill, read the authoring standards: ${standardsPath}`,
    `- Automatic skill review: after a completed turn that ran ${interval} tool-calling steps without a skill_manage call, DSH launches a background skill-review child with a compressed conversation snapshot (Hermes-style) that can update the skill library, with read-before-write guards. It does not ask you mid-turn; keep recording lessons with skill_manage during the task.`,
    '- In that background review, only skill, skill_manage, read, grep, and glob are allowed; existing skill files must be read in the review before they are overwritten or removed, and delete is refused.',
  ].join('\n');
}

/**
 * @param {object} ctx host plugin context
 * @param {object} [config]
 * @param {object} [deps] test hooks: defineTool, loadDefineTool, configFile
 */
export async function apply(ctx, config = {}, deps = {}) {
  // Dedicated user config file (~/.dsh/self-improving-skills/config.json)
  // overrides the cordis row per key; a missing/invalid file never blocks load.
  // deps.configFile overrides the path (tests).
  const { config: fileConfig, warnings } = await loadUserConfigFile(deps.configFile ?? configFilePath());
  for (const warning of warnings) ctx.logger?.warn?.(`[${name}] ${warning}`);
  config = mergeConfig(config, fileConfig);
  // Path-valued keys accept `~` / `~/...` and expand against the resolved home.
  const systemHome = homedir();
  const expandHome = (value, fallback, base) => {
    if (typeof value !== 'string' || value.length === 0) return fallback;
    if (value === '~') return base;
    if (value.startsWith('~/')) return join(base, value.slice(2));
    return value;
  };
  const home = expandHome(config.home, systemHome, systemHome);
  const root = expandHome(config.dir, join(home, '.dsh', 'skills'), home);
  const historyPath = expandHome(config.historyPath, join(home, '.dsh', 'self-improving-skills', 'history.jsonl'), home);
  const limits = {
    maxSkillChars: config.maxSkillChars ?? 100_000,
    maxDescription: config.maxDescription ?? 500,
    maxFileBytes: config.maxFileBytes ?? 1_048_576,
  };
  const curator = config.curator === false ? null : new SkillCurator({
    root,
    archiveDir: expandHome(config.archiveDir, join(root, '.archive'), home),
    essentialSkills: config.essentialSkills || [],
    logger: ctx.logger,
  });
  if (curator) await curator.init();
  const store = new SkillStore({
    root,
    maxSkillChars: limits.maxSkillChars,
    maxDescription: limits.maxDescription,
    maxFileBytes: limits.maxFileBytes,
    home,
    curator,
  });
  await store.init();

  const displayRoot = root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root;
  const history = new SkillHistory({ filePath: historyPath });
  const disposers = [];
  const tooling = { ok: false, error: null, tools: [] };

  const serve = (serviceName) => {
    try {
      return ctx.get?.(serviceName) ?? ctx[serviceName];
    } catch {
      return undefined;
    }
  };

  // Best-effort session title/cwd for history entries spawned outside a tool
  // call (review outcomes); never blocks or throws.
  const sessionMetaFor = (sessionId) => {
    try {
      const agents = serve('agents');
      const session = agents?.get?.(sessionId)?.session;
      const titles = serve('sessionTitle');
      const title = session ? titles?.get?.(session)?.title : null;
      return {
        sessionTitle: typeof title === 'string' ? title : null,
        cwd: session?.header?.cwd ?? null,
      };
    } catch {
      return { sessionTitle: null, cwd: null };
    }
  };

  const nudgeInterval = config.nudgeInterval ?? DEFAULT_NUDGE_INTERVAL;
  // The enforcer is created in the enforce block below; the harness reports
  // review outcomes through this late-bound hook (a no-op until then).
  let reviewEnforcer = null;
  const reviewHarness = new SkillReviewHarness({
    store,
    getService: serve,
    home,
    interval: nudgeInterval,
    standardsPath: STANDARDS_PATH,
    logger: ctx.logger,
    onOutcome: (parentSessionId, outcome) => {
      if (!reviewEnforcer) return;
      if (outcome === 'completed') {
        reviewEnforcer.complete(parentSessionId);
        return;
      }
      if (outcome !== 'interrupted') return;
      const owed = reviewEnforcer.interrupt(parentSessionId);
      const meta = sessionMetaFor(parentSessionId);
      void history.record({
        sessionId: parentSessionId,
        sessionTitle: meta.sessionTitle,
        cwd: meta.cwd,
        action: owed ? 'review_interrupted' : 'review_abandoned',
        skill: null,
        file: null,
        path: null,
        chars: null,
        bytes: null,
        absorbedInto: null,
      }).catch((error) => {
        ctx.logger?.warn?.(`[${name}] history record failed: ${error?.message ?? error}`);
      });
      if (config.debug) {
        ctx.logger?.debug?.(`[${name}] background skill review ${owed ? 'interrupted (make-up owed at next completed turn)' : 'abandoned (make-up cap reached; cadence reset)'} for session ${parentSessionId}`);
      }
    },
  });

  // Usage telemetry: every skill load bumps the view/use clock in the sidecar.
  ctx.on?.('session/event', (session, event) => {
    if (!curator || event?.type !== 'tool/call') return;
    const data = event.data ?? {};
    if (data.name !== 'skill') return;
    let skillName = null;
    try {
      const parsed = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
      skillName = parsed?.name ?? null;
    } catch { /* ignore malformed arguments */ }
    if (typeof skillName === 'string' && skillName) {
      void curator.recordView(skillName).catch(() => {});
    }
  });

  const recordChange = async ({ args, result, exec }) => {
    const session = exec?.agent?.session;
    const header = session?.header;
    const sessionId = session?.id ?? header?.id ?? exec?.sessionId ?? null;
    let sessionTitle = null;
    try {
      const titles = serve('sessionTitle');
      sessionTitle = titles?.get?.(session)?.title ?? null;
    } catch {
      // The title is decoration for the panel; never block an audit entry on it.
    }
    await history.record({
      sessionId: sessionId == null ? null : String(sessionId),
      sessionTitle: typeof sessionTitle === 'string' ? sessionTitle : null,
      cwd: header?.cwd ?? null,
      action: result.action ?? args?.action ?? null,
      skill: result.name ?? args?.name ?? null,
      file: result.displayPath ?? (result.action === 'delete' ? '(skill directory)' : result.path ?? null),
      path: result.path ?? null,
      chars: result.chars ?? null,
      bytes: result.bytes ?? null,
      absorbedInto: result.absorbedInto ?? null,
    });
  };

  // ---- the model's tool ---------------------------------------------------
  if (ctx.tools?.register) {
    try {
      const defineTool = deps.defineTool ?? (await (deps.loadDefineTool ?? loadDefineTool)());
      const tool = createSkillManageTool({
        store,
        defineTool,
        root: displayRoot,
        standardsPath: STANDARDS_PATH,
        limits,
        onResult: recordChange,
        review: {
          isReviewAgent: (agent) => reviewHarness.isReviewAgent(agent),
          guardWrite: (agent) => reviewHarness.guardWrite(agent),
          denyDelete: (agent, name) => reviewHarness.denyDelete(agent, name),
        },
      });
      const dispose = ctx.tools.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
      tooling.tools.push(tool.name);
      tooling.ok = true;
    } catch (error) {
      tooling.error = String(error?.message ?? error);
      ctx.logger?.warn?.(`[${name}] tools not registered: ${tooling.error}`);
    }
  } else {
    tooling.error = 'this dsh has no tool registry';
  }

  // ---- session-attributed change history for the Web UI -------------------
  ctx.inject?.(['webServer'], (scope) => {
    const webServer = scope.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    try {
      const route = createHistoryRoute({ history, root: displayRoot, hint: config.hint === true });
      const register = () => webServer.register(route);
      if (typeof scope.effect === 'function') {
        scope.effect(register, `${name}: history route`);
      } else {
        register();
      }
    } catch (error) {
      ctx.logger?.warn?.(`[${name}] history route not registered: ${error?.message ?? error}`);
    }
  });

  // ---- fixed skill-first guidance in each new chat's prompt --------------
  if (tooling.ok && config.guidance !== false) {
    const text = guidanceText({ root: displayRoot, standardsPath: STANDARDS_PATH, interval: nudgeInterval });
    const briefed = new WeakMap();

    const installGuidance = (agent) => {
      const agentCtx = agent?.ctx;
      if (!agentCtx || briefed.has(agentCtx) || !isTopLevel(agent)) return;
      try {
        // Fixed text, read once per chat, so the cached prompt prefix holds.
        const fiber = agentCtx.inject?.(['systemPrompt'], (scope) => {
          if (!isTopLevel(agent)) return;
          try {
            scope.systemPrompt?.section?.({ name: SECTION_NAME, order: SECTION_ORDER, text });
          } catch {
            // Already registered (for example after a plugin reload): a duplicate name throws.
          }
        });
        if (fiber) briefed.set(agentCtx, fiber);
      } catch (error) {
        ctx.logger?.warn?.(`[${name}] no skill guidance for this chat: ${error?.message ?? error}`);
      }
    };

    const uninstallGuidance = (agent) => {
      const agentCtx = agent?.ctx;
      const fiber = agentCtx && briefed.get(agentCtx);
      if (!fiber) return;
      briefed.delete(agentCtx);
      try { fiber.dispose?.(); } catch { /* teardown must not throw */ }
    };

    // Existing agents (a plugin reload).
    ctx.inject?.(['agents'], (scope) => {
      for (const agent of scope.agents?.list?.() ?? []) installGuidance(agent);
    });
    ctx.on?.('agent/created', (payload) => installGuidance(payload?.agent));
    ctx.on?.('agent/session-start', (payload) => installGuidance(payload?.agent));
    ctx.on?.('agent/disposed', (payload) => uninstallGuidance(payload?.agent));
  }

  // ---- Hermes-parity automatic skill review --------------------------------
  if (tooling.ok && config.enforce !== false && Number.isInteger(nudgeInterval) && nudgeInterval > 0) {
    const enforcer = new SkillReviewEnforcer({ interval: nudgeInterval });
    reviewEnforcer = enforcer;
    const topLevelSession = (session) => {
      const header = session?.header;
      return !header || (!header.parentSession && header.origin !== 'subagent');
    };
    const liveAgents = new Map();

    const rememberAgent = (agent) => {
      try { reviewHarness.onAgentCreated(agent); } catch (error) {
        ctx.logger?.warn?.(`[${name}] background review child setup failed: ${error?.message ?? error}`);
      }
      if (isTopLevel(agent) && agent?.session?.id != null) liveAgents.set(String(agent.session.id), agent);
    };
    const forgetAgent = (agent) => {
      if (agent?.session?.id != null) {
        const key = String(agent.session.id);
        if (liveAgents.get(key) === agent) liveAgents.delete(key);
        enforcer.forget(key);
      }
    };
    ctx.inject?.(['agents'], (scope) => {
      for (const agent of scope.agents?.list?.() ?? []) rememberAgent(agent);
    });
    ctx.on?.('agent/created', (payload) => rememberAgent(payload?.agent));
    ctx.on?.('agent/session-start', (payload) => rememberAgent(payload?.agent));
    ctx.on?.('agent/disposed', (payload) => forgetAgent(payload?.agent));

    const findParentAgent = (session) => {
      const key = session?.id == null ? null : String(session.id);
      if (key != null && liveAgents.has(key)) return liveAgents.get(key);
      const agents = serve('agents');
      const bySessionId = agents?.get?.(session?.id);
      if (bySessionId) return bySessionId;
      return key == null ? undefined : agents?.get?.(key);
    };

    ctx.on?.('session/event', (session, event) => {
      if (!topLevelSession(session)) return;
      if (event?.type === 'turn/start') {
        if (session?.id != null) reviewHarness.cancel(String(session.id));
        return;
      }
      enforcer.observe(session, event);
      if (event?.type !== 'turn/end') return;
      const reason = event.data?.reason;
      const kind = typeof reason === 'string' ? reason : reason?.kind;
      if (kind !== undefined && kind !== 'completed') return;
      const sessionId = session?.id == null ? null : String(session.id);
      // A review fork is already running for this session: leave the cadence
      // counter alone — the fork's outcome (complete/interrupt) decides what
      // happens next instead of spawning a superseding review every turn.
      if (sessionId != null && reviewHarness.isActive(sessionId)) return;
      const due = enforcer.consume(session);
      if (!due) return;
      const parent = findParentAgent(session);
      if (!parent || !isTopLevel(parent)) return;
      const pending = reviewHarness.trigger(parent);
      if (!pending) {
        // The fork could not start (dependency unavailable). Reset the counter
        // so a broken dependency does not re-warn on every completed turn.
        enforcer.complete(session);
        return;
      }
      pending.catch((error) => {
        ctx.logger?.warn?.(`[${name}] background skill review failed: ${error?.message ?? error}`);
      });
    });
  }

  // Cordis async plugins must return void: returning a handle is rejected as
  // `Invalid effect`. The plugin fiber releases registrations on unload.
}
