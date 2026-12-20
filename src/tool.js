// The model-facing `skill_manage` tool.

import { SkillError } from './skills.js';

export const SKILL_MANAGE_TOOL = 'skill_manage';

export const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string', required: true } },
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
};

export function skillManageDescription({ root, standardsPath, limits }) {
  return [
    'Create, update or delete skills: your procedural memory for recurring tasks. The operations apply atomically —',
    'any failure rolls every touched skill back. Ops: create (must precede that skill\'s other ops), patch',
    '(targeted old_string/new_string fix — preferred), write_file/remove_file (supporting files), delete (sole op only).',
    'A skill is a reusable procedure for a class of tasks: steps, commands, pitfalls, verification, and the user\'s',
    'preferences for that kind of work. Use skill_manage for know-how; use memory for durable facts (who the user is,',
    'environment, configuration). Skills load only when relevant, so record a workflow as a skill instead of leaving it',
    'in chat history.',
    '',
    `Skills root: ${root} (flat layout: ~/.dsh/skills/<name>/SKILL.md, optionally plus references/, templates/, scripts/, assets/).`,
    'Skill names are lowercase kebab-case, at most 64 chars; frontmatter name must match the directory name.',
    `Description: max ${limits.maxDescription} chars, 'Use when <trigger>. <behavior>.', never the category name (the index shows it).`,
    'Write lessons, not logs: imperative rule + why, no PR numbers/dates/incident narration, one rule per lesson,',
    'references/ named by topic (extend before adding). The skill tool and authoring standards show format conventions.',
    '',
    'Advertised call shape: operations (ordered array, max 20; delete sole op). Legacy flat fields are also accepted:',
    "- create: name + content (full SKILL.md text: YAML frontmatter with name and description, then the markdown body). Fails if the skill exists.",
    '- edit: name + content; replaces the whole SKILL.md (last resort — read it first).',
    "- patch: name + old_string + new_string (+ optional file_path, replace_all). Hermes fuzzy matching chain (exact → line-trimmed → whitespace/indentation/escape/unicode normalization → collapsed → block-anchor → context-aware); if old_string occurs more than once, pass replace_all=true or add context. file_path defaults to SKILL.md.",
    '- write_file: name + file_path + file_content; writes a supporting file under references/, templates/, scripts/, or assets/ (or writes/validates SKILL.md if file_path is SKILL.md).',
    '- remove_file: name + file_path; removes a supporting file (never SKILL.md).',
    '- delete: name + optional absorbed_into. absorbed_into="" (or omitted) explicitly prunes the skill; otherwise it must name an existing skill that absorbed this one. Foreground removes the whole skill directory; background review archives it recoverably.',
    '- create accepts an optional category (validated lowercase path) recorded in the curator sidecar; DSH loads skills from the flat layout, so the directory stays <root>/<name>.',
    '',
    'Guards (enforced before any write): valid YAML-subset frontmatter with non-empty string name matching the directory and single-line',
    `description (max ${limits.maxDescription} chars, should be one sentence ending with a period); non-empty body; SKILL.md hard limit`,
    `${limits.maxSkillChars.toLocaleString('en-US')} chars; supporting files max ${limits.maxFileBytes.toLocaleString('en-US')} bytes; path escapes and symlinks rejected;`,
    'secrets and personal absolute paths rejected; atomic writes with a per-skill lock; curator lock blocks all mutations; pin blocks deletion; in autonomous background review existing targets require read-before-write and deletes are limited to curator-managed skills with absorbed_into (archived, recoverable).',
    '',
    'Before writing a new skill, read the authoring standards:',
    standardsPath,
    '',
    'Body shape: Title + intro → When to Use → Prerequisites → How to Run → Quick Reference → Procedure → Pitfalls → Verification.',
    'Keep it about 100 lines for a simple skill and 200 for a complex one; move long material into references/ with a pointer from SKILL.md.',
  ].join('\n');
}

export function createSkillManageTool({ store, defineTool, root, standardsPath, limits, onResult, review }) {
  const description = skillManageDescription({ root, standardsPath, limits });
  const op = (action, props = {}) => ({
    type: 'object',
    additionalProperties: false,
    properties: {
      action: { type: 'string', const: action, required: true },
      name: { type: 'string', required: true },
      ...props,
    },
  });
  // Hermes advertises ONE call shape (operations). Legacy flat fields stay
  // accepted by execute() for old transcripts and direct callers.
  return defineTool({
    name: SKILL_MANAGE_TOOL,
    description,
    parameters: {
      // Legacy flat single-op fields (accepted, not the primary advertised
      // shape). Declared here because the DSH runtime validates arguments
      // against the schema, unlike Hermes's compat_args pass-through.
      action: { type: 'string', enum: ['create', 'edit', 'patch', 'write_file', 'remove_file', 'delete'] },
      name: { type: 'string' },
      content: { type: 'string' },
      category: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
      file_path: { type: 'string' },
      file_content: { type: 'string' },
      absorbed_into: { type: 'string' },
      operations: {
        type: 'array',
        description: 'Ordered ops (a single edit is a list of one); each names its target skill (lowercase, hyphens/underscores, max 64 chars). Each action is its own shape; another action\'s text slot is invalid. Atomic: up to 20 operations, any failure rolls back every touched skill. delete must be the sole operation.',
        items: {
          oneOf: [
            op('create', {
              content: { type: 'string', required: true, description: 'Full SKILL.md text (YAML frontmatter + markdown body).' },
              category: { type: 'string', description: 'Optional category subdir (e.g. \'devops\'); recorded in the curator sidecar.' },
            }),
            op('patch', {
              old_string: { type: 'string', required: true, description: 'Text to find (Hermes fuzzy matching chain).' },
              new_string: { type: 'string', required: true, description: 'Replacement text; empty string deletes the match.' },
              replace_all: { type: 'boolean', description: 'Replace all occurrences (default false).' },
              file_path: { type: 'string', description: 'Optional supporting file; default SKILL.md.' },
            }),
            op('patch', {
              content: { type: 'string', required: true, description: 'Full SKILL.md rewrite (REPLACES the whole file; last resort — read it first).' },
            }),
            op('write_file', {
              file_path: { type: 'string', required: true, description: 'Supporting file path under references/, templates/, scripts/, or assets/ (or SKILL.md to validate/replace it).' },
              file_content: { type: 'string', required: true, description: 'Full text of the supporting file.' },
            }),
            op('remove_file', {
              file_path: { type: 'string', required: true, description: 'Supporting file path to remove (never SKILL.md).' },
            }),
            op('delete', {
              absorbed_into: { type: 'string', description: 'Curator consolidation only: umbrella skill that absorbed this one (must exist).' },
            }),
          ],
        },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      if (!args || typeof args !== 'object') throw new SkillError('arguments must be an object');
      const { action, name } = args;
      const agent = exec?.agent;
      const guard = review?.guardWrite?.(agent);
      const isReview = Boolean(review?.isReviewAgent?.(agent));
      let result;
      let batchResults = null;
      try {
        if (args.operations !== undefined) {
          if (action !== undefined && action !== null) throw new SkillError('pass either action or operations, not both');
          batchResults = await store.batch(args.operations, { defaultName: name, isReview, guard });
        } else {
          switch (action) {
            case 'create':
              result = await store.create(name, args.content, {
                category: args.category,
                createdBy: isReview ? 'agent' : 'learn',
              });
              break;
            case 'edit': result = await store.edit(name, args.content, { guard }); break;
            case 'patch':
              if (args.content !== undefined && (args.old_string !== undefined || args.new_string !== undefined)) {
                throw new SkillError('patch takes either old_string/new_string or content, not both');
              }
              if (args.content !== undefined) {
                result = await store.edit(name, args.content, { guard });
              } else {
                result = await store.patch(name, {
                  file_path: args.file_path,
                  old_string: args.old_string,
                  new_string: args.new_string,
                  replace_all: args.replace_all ?? false,
                }, { guard });
              }
              break;
            case 'write_file': result = await store.writeFile(name, args.file_path, args.file_content, { guard }); break;
            case 'remove_file': result = await store.removeFile(name, args.file_path, { guard }); break;
            case 'delete':
              review?.denyDelete?.(agent, name, args.absorbed_into);
              result = await store.delete(name, args.absorbed_into, { isReview });
              break;
            default: throw new SkillError(`unknown action "${action}"; expected create, edit, patch, write_file, remove_file, delete, or operations`);
          }
        }
      } catch (error) {
        if (error instanceof SkillError) throw new SkillError(`skill_manage rejected — nothing written: ${error.message}`);
        throw error;
      }
      let auditError = null;
      if (typeof onResult === 'function') {
        try {
          if (batchResults) {
            for (const item of batchResults) {
              await onResult({ args: { action: item.action, name: item.name }, result: item, exec });
            }
          } else {
            await onResult({ args, result, exec });
          }
        } catch (error) {
          auditError = String(error?.message ?? error);
        }
      }
      let text = batchResults
        ? `Applied ${batchResults.length} operation${batchResults.length === 1 ? '' : 's'} atomically.\n` +
          batchResults.map((item) => renderResult(item, root)).join('\n\n')
        : renderResult(result, root);
      if (auditError) text += `\nHistory not recorded: ${auditError}`;
      return { text };
    },
  });
}

export function renderResult(result, root) {
  const lines = [];
  if (result.action === 'delete') {
    lines.push(result.archived
      ? `Archived skill "${result.name}" (${result.path}); recoverable from the archive.`
      : `Deleted skill "${result.name}" (${result.path}).`);
    lines.push(result.absorbedInto
      ? `Absorbed into existing skill "${result.absorbedInto}".`
      : 'Explicit prune (absorbed_into="").');
    lines.push('The skill catalog updates for later steps; a new session is guaranteed not to see it.');
    return lines.join('\n');
  }
  if (result.action === 'remove_file') {
    lines.push(`Removed ${result.displayPath} from skill "${result.name}" (${result.path}).`);
    return lines.join('\n');
  }
  const verb = { create: 'Created', edit: 'Updated', patch: 'Patched', write_file: 'Wrote' }[result.action] ?? 'Wrote';
  const extra = result.action === 'patch' && result.replacements ? `, ${result.replacements} replacement${result.replacements === 1 ? '' : 's'}` : '';
  lines.push(`${verb} ${result.displayPath} in skill "${result.name}": ${result.chars} chars, ${result.bytes} bytes (${result.path}${extra}).`);
  if (result.action === 'patch' && result.strategy && result.strategy !== 'exact') {
    lines.push(`Match strategy: ${result.strategy}${result.gutterStripped ? ' (line-number gutter stripped)' : ''}.`);
  }
  if (result.boundaryNote) lines.push(`Note: ${result.boundaryNote}`);
  if (result.category) lines.push(`Category: ${result.category}.`);
  if (result.lint?.length) {
    lines.push(`Lint (advisory): ${result.lint.join('; ')}`);
  }
  lines.push(`Skills root: ${root}. The skill catalog refreshes for later steps; a new session is guaranteed to see the change.`);
  if (result.action === 'create') {
    lines.push(`To load it in this session: skill name "${result.name}".`);
  }
  return lines.join('\n');
}
