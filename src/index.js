// dsh-self-improving-skills — self-improving skills for dsh.
//
// Adds one tool, `skill_manage`, that writes new skills into the existing
// ~/.dsh/skills/ library, plus a fixed system-prompt section telling the model
// to record what it learns. Existing dsh skill discovery, the catalog and the
// `skill` tool are untouched; new files are picked up by dsh's own watcher.
//
// Config (all optional, set on this plugin's row in cordis.patch.yml):
//   dir             skills root (default ~/.dsh/skills)
//   maxSkillChars   SKILL.md character limit (default 100000, hard rule)
//   maxDescription  description character limit (default 500)
//   maxFileBytes    supporting file byte limit (default 1048576)
//   home            personal home path rejected inside skill files (default homedir)

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SkillStore } from './skills.js';
import { createSkillManageTool, SKILL_MANAGE_TOOL } from './tool.js';
import { loadDefineTool } from './dsh-tools.js';

export const name = 'dsh-self-improving-skills';

export const inject = ['tools'];

export const SECTION_NAME = 'dsh-self-improving-skills:skills-guidance';
export const SECTION_ORDER = 9600;

const STANDARDS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'references', 'authoring-standards.md');

function isTopLevel(agent) {
  const header = agent?.session?.header;
  return !header || (!header.parentSession && header.origin !== 'subagent');
}

export function guidanceText({ root, standardsPath = STANDARDS_PATH }) {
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
  ].join('\n');
}

/**
 * @param {object} ctx host plugin context
 * @param {object} [config]
 * @param {object} [deps] test hooks: defineTool, loadDefineTool
 */
export async function apply(ctx, config = {}, deps = {}) {
  const home = config.home || homedir();
  const root = config.dir || join(home, '.dsh', 'skills');
  const limits = {
    maxSkillChars: config.maxSkillChars ?? 100_000,
    maxDescription: config.maxDescription ?? 500,
    maxFileBytes: config.maxFileBytes ?? 1_048_576,
  };
  const store = new SkillStore({
    root,
    maxSkillChars: limits.maxSkillChars,
    maxDescription: limits.maxDescription,
    maxFileBytes: limits.maxFileBytes,
    home,
  });
  await store.init();

  const displayRoot = root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root;
  const disposers = [];
  const tooling = { ok: false, error: null, tools: [] };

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

  // ---- fixed skill-first guidance in each new chat's prompt --------------
  if (tooling.ok && config.guidance !== false) {
    const text = guidanceText({ root: displayRoot, standardsPath: STANDARDS_PATH });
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

  // Cordis async plugins must return void: returning a handle is rejected as
  // `Invalid effect`. The plugin fiber releases registrations on unload.
}
