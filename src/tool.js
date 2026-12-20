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
    'Create, update, or remove a skill in the DSH skill library (the directory the skill tool loads from).',
    'A skill is a reusable procedure for a class of tasks: steps, commands, pitfalls, verification, and the user\'s',
    'preferences for that kind of work. Use skill_manage for know-how; use memory for durable facts (who the user is,',
    'environment, configuration). Skills load only when relevant, so record a workflow as a skill instead of leaving it',
    'in chat history.',
    '',
    `Skills root: ${root} (flat layout: ~/.dsh/skills/<name>/SKILL.md, optionally plus references/, templates/, scripts/, assets/).`,
    'Skill names are lowercase kebab-case, at most 64 chars; frontmatter name must match the directory name.',
    '',
    'Actions:',
    "- create: name + content (full SKILL.md text: YAML frontmatter with name and description, then the markdown body). Fails if the skill exists.",
    '- edit: name + content; replaces the whole SKILL.md (last resort — read it first).',
    "- patch: name + old_string + new_string (+ optional file_path, replace_all). Replaces exact text; if old_string occurs more than once, pass replace_all=true or add context. file_path defaults to SKILL.md.",
    '- write_file: name + file_path + file_content; writes a supporting file under references/, templates/, scripts/, or assets/ (or validates SKILL.md if file_path is SKILL.md).',
    '- remove_file: name + file_path; removes a supporting file (never SKILL.md).',
    '- delete: name + absorbed_into; required guard. absorbed_into="" explicitly prunes the skill; otherwise it must name an existing skill that absorbed this one. Deleting removes the whole skill directory.',
    '',
    'Guards (enforced before any write): valid YAML-subset frontmatter with non-empty string name matching the directory and single-line',
    `description (max ${limits.maxDescription} chars, should be one sentence ending with a period); non-empty body; SKILL.md hard limit`,
    `${limits.maxSkillChars.toLocaleString('en-US')} chars; supporting files max ${limits.maxFileBytes.toLocaleString('en-US')} bytes; path escapes and symlinks rejected;`,
    'secrets and personal absolute paths rejected; atomic writes with a per-skill lock.',
    '',
    'Before writing a new skill, read the authoring standards:',
    standardsPath,
    '',
    'Body shape: Title + intro → When to Use → Prerequisites → How to Run → Quick Reference → Procedure → Pitfalls → Verification.',
    'Keep it about 100 lines for a simple skill and 200 for a complex one; move long material into references/ with a pointer from SKILL.md.',
  ].join('\n');
}

export function createSkillManageTool({ store, defineTool, root, standardsPath, limits }) {
  const description = skillManageDescription({ root, standardsPath, limits });
  return defineTool({
    name: SKILL_MANAGE_TOOL,
    description,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['create', 'edit', 'patch', 'write_file', 'remove_file', 'delete'],
        description: 'What to do.',
      },
      name: {
        type: 'string',
        required: true,
        description: 'Skill name: lowercase kebab-case (a-z, 0-9, hyphens), max 64 chars.',
      },
      content: { type: 'string', description: 'create/edit: full SKILL.md text (YAML frontmatter + markdown body).' },
      old_string: { type: 'string', description: 'patch: exact text to find.' },
      new_string: { type: 'string', description: 'patch: replacement text; empty string deletes the match.' },
      replace_all: { type: 'boolean', description: 'patch: replace every occurrence (default false).' },
      file_path: { type: 'string', description: 'patch/write_file/remove_file: path relative to the skill dir; default SKILL.md. Supporting files live under references/, templates/, scripts/, assets/.' },
      file_content: { type: 'string', description: 'write_file: full text of the supporting file.' },
      absorbed_into: { type: 'string', description: 'delete guard: "" for an explicit prune, or the name of the existing skill that absorbed this skill.' },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      if (!args || typeof args !== 'object') throw new SkillError('arguments must be an object');
      const { action, name } = args;
      let result;
      try {
        switch (action) {
          case 'create': result = await store.create(name, args.content); break;
          case 'edit': result = await store.edit(name, args.content); break;
          case 'patch':
            result = await store.patch(name, {
              file_path: args.file_path,
              old_string: args.old_string,
              new_string: args.new_string,
              replace_all: args.replace_all ?? false,
            });
            break;
          case 'write_file': result = await store.writeFile(name, args.file_path, args.file_content); break;
          case 'remove_file': result = await store.removeFile(name, args.file_path); break;
          case 'delete': result = await store.delete(name, args.absorbed_into); break;
          default: throw new SkillError(`unknown action "${action}"; expected create, edit, patch, write_file, remove_file, or delete`);
        }
      } catch (error) {
        if (error instanceof SkillError) throw new SkillError(`skill_manage rejected — nothing written: ${error.message}`);
        throw error;
      }
      return { text: renderResult(result, root) };
    },
  });
}

export function renderResult(result, root) {
  const lines = [];
  if (result.action === 'delete') {
    lines.push(`Deleted skill "${result.name}" (${result.path}).`);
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
  if (result.lint?.length) {
    lines.push(`Lint (advisory): ${result.lint.join('; ')}`);
  }
  lines.push(`Skills root: ${root}. The skill catalog refreshes for later steps; a new session is guaranteed to see the change.`);
  if (result.action === 'create') {
    lines.push(`To load it in this session: skill name "${result.name}".`);
  }
  return lines.join('\n');
}
