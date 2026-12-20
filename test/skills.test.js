import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillStore, SkillError, parseYamlSubset, validateSkillContent } from '../src/skills.js';
import { apply, guidanceText, SECTION_NAME, SECTION_ORDER } from '../src/index.js';

const SKILL = (name = 'demo-skill', extra = '') => `---
name: ${name}
description: Back up a notes directory and verify the archive.
version: 0.1.0
platforms: [linux, macos]
metadata:
  dsh:
    tags: [Backup, Notes]
${extra}---

# Backup notes

A tiny procedure. It does not restore archives.

## When to Use
- The user asks to back up notes.

## Procedure
1. Run the backup.

## Verification
Check the archive exists.
`;

async function freshStore(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'skill-manager-'));
  const store = new SkillStore({ root, home: '/home/tester', ...options });
  await store.init();
  return { root, store };
}

test('YAML subset parses inline lists, nested maps, quoted scalars and URLs', () => {
  const fm = parseYamlSubset([
    'name: demo-skill',
    'description: "Back up notes: a guide."',
    'platforms: [linux, macos]',
    'metadata:',
    '  dsh:',
    '    tags: [Backup, Notes]',
    '    url: https://example.com/x',
    '    enabled: true',
    'list:',
    '  - one',
    '  - two',
  ].join('\n'));
  assert.equal(fm.name, 'demo-skill');
  assert.equal(fm.description, 'Back up notes: a guide.');
  assert.deepEqual(fm.platforms, ['linux', 'macos']);
  assert.deepEqual(fm.metadata.dsh.tags, ['Backup', 'Notes']);
  assert.equal(fm.metadata.dsh.enabled, true);
  assert.deepEqual(fm.list, ['one', 'two']);
});

test('YAML subset rejects malformed frontmatter', () => {
  assert.throws(() => parseYamlSubset('name: [unclosed'), /unterminated|expected/);
  assert.throws(() => parseYamlSubset('name: a\nname: b'), /duplicate key/);
  assert.throws(() => parseYamlSubset('name: a\n\tname: b'), /tabs/);
  assert.throws(() => parseYamlSubset('name: "unterminated'), /unterminated/);
});

test('YAML subset supports folded and literal block scalars', () => {
  const folded = parseYamlSubset('description: >\n  first line\n  second line\n\n  new para\nname: demo');
  assert.equal(folded.description, 'first line second line\nnew para\n');
  assert.equal(folded.name, 'demo');
  const literal = parseYamlSubset('description: |-\n  one\n  two');
  assert.equal(literal.description, 'one\ntwo');
});

test('create writes a valid skill and reports path, sizes and lint', async () => {
  const { root, store } = await freshStore();
  const result = await store.create('demo-skill', SKILL());
  assert.equal(result.action, 'create');
  assert.equal(result.path, join(root, 'demo-skill', 'SKILL.md'));
  assert.equal(result.chars, SKILL().length);
  assert.ok(result.bytes > 0);
  assert.deepEqual(result.lint, []);
  const disk = await readFile(join(root, 'demo-skill', 'SKILL.md'), 'utf8');
  assert.equal(disk, SKILL());
});

test('create rejects invalid skill names, duplicate skills, and bad frontmatter', async () => {
  const { store } = await freshStore();
  await assert.rejects(store.create('Demo_Skill', SKILL('Demo_Skill')), /invalid skill name/);
  await assert.rejects(store.create('a'.repeat(65), SKILL('a'.repeat(65))), /limit is 64/);
  await assert.rejects(store.create('demo-skill', 'no frontmatter\n'), /must start with YAML frontmatter/);
  await assert.rejects(store.create('demo-skill', SKILL().replace(/^description:.*\n/m, '')), /description/);
  await assert.rejects(store.create('demo-skill', SKILL().replace('name: demo-skill', 'name: other-skill')), /does not match/);
  await assert.rejects(store.create('demo-skill', SKILL().replace('version: 0.1.0', 'disableModelInvocation: true')), /legacy key/);
  await assert.rejects(store.create('demo-skill', SKILL().replace(/description:.*/, 'description: "' + 'x'.repeat(501) + '."')), /limit is 500/);
  await assert.rejects(store.create('demo-skill', SKILL().replace(/# Backup notes[\s\S]*/, '')), /body is empty/);
  await store.create('demo-skill', SKILL());
  await assert.rejects(store.create('demo-skill', SKILL()), /already exists/);
});

test('SKILL.md over the 100k hard limit is rejected before writing', async () => {
  const { root, store } = await freshStore();
  const big = SKILL() + 'x'.repeat(100_001);
  await assert.rejects(store.create('big-skill', big.replace('name: demo-skill', 'name: big-skill')), /hard limit is 100,000/);
  await assert.rejects(lstat(join(root, 'big-skill')), /ENOENT/);
  const exact = SKILL('edge-skill') + 'x'.repeat(100_000 - SKILL('edge-skill').length);
  const result = await store.create('edge-skill', exact);
  assert.equal(result.chars, 100_000);
});

test('path escapes, absolute paths, disallowed dirs and symlinks are rejected', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  for (const bad of ['../victim.md', 'references/../../victim.md', '/tmp/victim.md', 'references\\x.md', 'other/x.md', '.hidden/x.md', 'references/a/../../../x.md']) {
    await assert.rejects(store.writeFile('demo-skill', bad, 'x'), /file_path|escape|must use|not allowed/);
  }
  await assert.rejects(store.writeFile('../victim', 'SKILL.md', 'x'), /invalid skill name/);
  const outside = await mkdtemp(join(tmpdir(), 'outside-'));
  await symlink(outside, join(root, 'demo-skill', 'references'));
  await assert.rejects(store.writeFile('demo-skill', 'references/x.md', 'x'), /symlink/);
  await rm(join(root, 'demo-skill', 'references'));
});

test('secret and personal absolute path scans block writes', async () => {
  const { store } = await freshStore();
  const secret = SKILL().replace('## Procedure', '## Procedure\nkey = AKIAABCDEFGHIJKLMNOP');
  await assert.rejects(store.create('demo-skill', secret), /AWS access key|secrets/);
  const personal = SKILL().replace('## Procedure', '## Procedure\nSee /home/tester/notes.');
  await assert.rejects(store.create('demo-skill', personal), /personal absolute path/);
});

test('supporting files: write, patch, remove, and SKILL.md validation through write_file', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  const w = await store.writeFile('demo-skill', 'references/notes.md', 'hello\nworld\n');
  assert.equal(w.displayPath, 'references/notes.md');
  assert.equal(await readFile(join(root, 'demo-skill', 'references/notes.md'), 'utf8'), 'hello\nworld\n');

  await store.writeFile('demo-skill', 'scripts/run.sh', 'echo hi\n');
  await store.patch('demo-skill', { file_path: 'scripts/run.sh', old_string: 'hi', new_string: 'hello' });
  assert.equal(await readFile(join(root, 'demo-skill', 'scripts/run.sh'), 'utf8'), 'echo hello\n');

  await assert.rejects(store.removeFile('demo-skill', 'SKILL.md'), /SKILL\.md cannot/);
  await store.removeFile('demo-skill', 'references/notes.md');
  await assert.rejects(lstat(join(root, 'demo-skill', 'references/notes.md')), /ENOENT/);
  await assert.rejects(store.writeFile('demo-skill', 'SKILL.md', 'broken'), /frontmatter/);
});

test('patch handles exact matching, multi-match guard and replace_all', async () => {
  const { store } = await freshStore();
  await store.create('demo-skill', SKILL());
  await assert.rejects(store.patch('demo-skill', { old_string: 'missing', new_string: 'x' }), /not found/);
  await assert.rejects(store.patch('demo-skill', { old_string: '', new_string: 'x' }), /non-empty old_string/);
  const two = SKILL().replace('## Procedure\n1. Run the backup.', '## Procedure\n1. Run the backup.\n2. Run the backup.');
  await store.edit('demo-skill', two);
  await assert.rejects(store.patch('demo-skill', { old_string: 'Run the backup', new_string: 'Run' }), /occurs 2 times/);
  const all = await store.patch('demo-skill', { old_string: 'Run the backup', new_string: 'Run', replace_all: true });
  assert.equal(all.replacements, 2);
  const one = await store.patch('demo-skill', { old_string: 'A tiny procedure.', new_string: 'A small procedure.' });
  assert.equal(one.replacements, 1);
});

test('delete requires absorbed_into guard and removes the directory', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  await store.create('target-skill', SKILL('target-skill'));
  await assert.rejects(store.delete('demo-skill'), /absorbed_into/);
  await assert.rejects(store.delete('demo-skill', 'demo-skill'), /cannot equal/);
  await assert.rejects(store.delete('demo-skill', 'missing-skill'), /does not exist/);
  const result = await store.delete('demo-skill', 'target-skill');
  assert.equal(result.absorbedInto, 'target-skill');
  await assert.rejects(lstat(join(root, 'demo-skill')), /ENOENT/);
  await store.create('prune-me', SKILL('prune-me'));
  await store.delete('prune-me', '');
  await assert.rejects(lstat(join(root, 'prune-me')), /ENOENT/);
});

test('apply registers skill_manage and injects the fixed guidance section', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-plugin-'));
  const tools = [];
  const sections = [];
  const listeners = {};
  const agent = {
    session: { header: {} },
    ctx: {
      inject(ids, cb) {
        cb({ systemPrompt: { section(s) { sections.push(s); } } });
        return { dispose() {} };
      },
    },
  };
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    inject(ids, cb) { if (ids.includes('agents')) cb({ agents: { list: () => [agent] } }); },
    on(event, fn) { listeners[event] = fn; },
    logger: { warn() {} },
  };
  await apply(ctx, { dir: root, home: '/home/tester' }, { defineTool: (tool) => tool });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'skill_manage');
  assert.equal(tools[0].parameters.action.required, true);
  assert.equal(tools[0].parameters.name.required, true);
  assert.ok(tools[0].parameters.action.enum.includes('create'));
  assert.ok(tools[0].description.includes('100,000'));
  const section = sections.find((s) => s.name === SECTION_NAME);
  assert.ok(section);
  assert.equal(section.order, SECTION_ORDER);
  assert.ok(section.text.includes('skill_manage'));
  assert.ok(section.text.includes('Skills come first'));
  assert.ok(section.text.includes('100,000'));

  // The prompt text is fixed (no timestamps) so it does not invalidate the cached prefix.
  assert.equal(guidanceText({ root: '~/.dsh/skills' }), guidanceText({ root: '~/.dsh/skills' }));
});

test('tool execute creates a skill and rejects bad input with a guard error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-tool-'));
  const tools = [];
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    inject() {},
    on() {},
    logger: { warn() {} },
  };
  await apply(ctx, { dir: root, home: '/home/tester', guidance: false }, { defineTool: (tool) => tool });
  const tool = tools[0];
  const ok = await tool.execute({ action: 'create', name: 'demo-skill', content: SKILL() });
  assert.match(ok.text, /Created SKILL\.md in skill "demo-skill"/);
  await assert.rejects(
    tool.execute({ action: 'create', name: 'demo-skill', content: SKILL() }),
    (error) => error instanceof SkillError && /rejected — nothing written/.test(error.message),
  );
  await assert.rejects(tool.execute({ action: 'nope', name: 'demo-skill' }), /unknown action/);
});
