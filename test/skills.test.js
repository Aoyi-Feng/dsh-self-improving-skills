import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, symlink, writeFile, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillStore, SkillError, parseYamlSubset, validateSkillContent } from '../src/skills.js';
import { apply, guidanceText, SECTION_NAME, SECTION_ORDER } from '../src/index.js';
import { loadUserConfigFile, mergeConfig } from '../src/config-file.js';
import { SkillReviewEnforcer, createReviewMessage, reviewPrompt } from '../src/enforce.js';
import {
  SkillReviewHarness,
  REVIEW_TOOL_WHITELIST,
} from '../src/review.js';
import { createSkillManageTool } from '../src/tool.js';
import { SkillHistory } from '../src/history.js';
import { createHistoryRoute, HISTORY_ROUTE } from '../src/history-route.js';
import { fuzzyFindAndReplace } from '../src/fuzzy.js';
import { SkillCurator } from '../src/curator.js';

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
  await assert.rejects(store.delete('demo-skill', 42), /absorbed_into/);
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
  await apply(ctx, { dir: root, home: '/home/tester', historyPath: join(root, '.history.jsonl') }, { defineTool: (tool) => tool, configFile: join(root, 'no-config.json') });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'skill_manage');
  assert.ok(tools[0].parameters.operations);
  assert.equal(tools[0].parameters.action.enum.length, 6);
  assert.equal(tools[0].parameters.operations.items.oneOf.length, 6);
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
  await apply(ctx, { dir: root, home: '/home/tester', guidance: false, historyPath: join(root, '.history.jsonl') }, { defineTool: (tool) => tool, configFile: join(root, 'no-config.json') });
  const tool = tools[0];
  const ok = await tool.execute({ action: 'create', name: 'demo-skill', content: SKILL() });
  assert.match(ok.text, /Created SKILL\.md in skill "demo-skill"/);
  await assert.rejects(
    tool.execute({ action: 'create', name: 'demo-skill', content: SKILL() }),
    (error) => error instanceof SkillError && /rejected — nothing written/.test(error.message),
  );
  await assert.rejects(tool.execute({ action: 'nope', name: 'demo-skill' }), /unknown action/);
});


test('history records session-attributed changes and serves them over the route', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-history-'));
  const root = join(dir, 'skills');
  const historyPath = join(dir, 'history.jsonl');
  const tools = [];
  let route;
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    inject(ids, cb) {
      if (ids.includes('webServer')) {
        cb({ webServer: { register(r) { route = r; return () => {}; } } });
      }
    },
    on() {},
    get(service) {
      if (service === 'sessionTitle') return { get: () => ({ title: 'Backup chat' }) };
      return undefined;
    },
    logger: { warn() {} },
  };
  await apply(ctx, { dir: root, home: dir, guidance: false, historyPath }, { defineTool: (tool) => tool, configFile: join(root, 'no-config.json') });

  assert.ok(route, 'history route registered');
  assert.equal(route.path, HISTORY_ROUTE);
  const session = { id: 'session-abc', header: { id: 'session-abc', cwd: '/work' } };
  const out = await tools[0].execute(
    { action: 'create', name: 'demo-skill', content: SKILL() },
    { agent: { session } },
  );
  assert.match(out.text, /Created SKILL\.md/);

  const req = { method: 'GET', url: '/dsh-self-improving-skills/history?sessionId=session-abc' };
  let status;
  let body;
  const res = { writeHead(s) { status = s; }, end(b) { body = b; } };
  await route.handler(req, res);
  assert.equal(status, 200);
  const data = JSON.parse(body);
  assert.equal(data.entries.length, 1);
  assert.equal(data.entries[0].sessionId, 'session-abc');
  assert.equal(data.entries[0].sessionTitle, 'Backup chat');
  assert.equal(data.entries[0].action, 'create');
  assert.equal(data.entries[0].skill, 'demo-skill');
  assert.equal(data.entries[0].cwd, '/work');
  assert.equal(data.ui.hint, false, 'chatbox hint defaults to off');

  const history = new SkillHistory({ filePath: historyPath });
  await history.record({ sessionId: 'other-session', action: 'patch', skill: 'demo-skill', file: 'SKILL.md' });
  assert.equal((await history.list({ sessionId: 'session-abc' })).length, 1);
  assert.equal((await history.list()).length, 2);
  assert.equal((await history.list())[0].sessionId, 'other-session');

  const bad = { method: 'POST', url: HISTORY_ROUTE };
  let badStatus;
  await route.handler(bad, { writeHead(s) { badStatus = s; }, end() {} });
  assert.equal(badStatus, 405);
});

test('history survives malformed lines and filters by session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-history-raw-'));
  const file = join(dir, 'history.jsonl');
  await writeFile(file, '{"sessionId":"a","skill":"one"}\nnot json\n{"sessionId":"b","skill":"two"}\n');
  const history = new SkillHistory({ filePath: file });
  assert.deepEqual((await history.list()).map((e) => e.skill), ['two', 'one']);
  assert.deepEqual((await history.list({ sessionId: 'a' })).map((e) => e.skill), ['one']);
});

test('review prompt carries Hermes guidance and the 100k rule', () => {
  const text = reviewPrompt({ interval: 10 });
  assert.match(text, /^Review the conversation above and update the skill library/);
  assert.match(text, /Be ACTIVE/);
  assert.match(text, /Read-before-write \(ENFORCED/);
  assert.match(text, /skill_manage/);
  assert.match(text, /Nothing to save/);
  assert.match(text, /100,000/);
  assert.match(text, /Never delete a skill here/);
  const msg = createReviewMessage({ interval: 10 });
  assert.equal(msg.role, 'user');
  assert.equal(msg.source.kind, 'dsh-self-improving-skills');
  assert.equal(msg.source.form, 'notice');
  assert.equal(msg.content[0].type, 'text');
  assert.match(msg.content[0].text, /update the skill library/);
});

test('enforcer counts tool-call steps and consumes once on completed turn', () => {
  const enforcer = new SkillReviewEnforcer({ interval: 3 });
  const session = { id: 's1' };
  const call = (turn, step, name = 'read') => ({
    type: 'tool/call',
    data: { turn, step, name },
  });

  enforcer.observe(session, call(1, 1));
  enforcer.observe(session, call(1, 1, 'grep')); // same step counts once
  enforcer.observe(session, call(1, 2));
  assert.equal(enforcer.isDue(session), false);
  assert.equal(enforcer.consume(session), null);

  enforcer.observe(session, call(1, 3));
  assert.equal(enforcer.isDue(session), true);
  assert.equal(enforcer.consume(session), 'cadence');
  // The counter is NOT reset at trigger time: an interrupted review must not
  // silently consume its opportunity (issue #1). Only complete() resets.
  assert.equal(enforcer.isDue(session), true);
  enforcer.complete(session);
  assert.equal(enforcer.isDue(session), false);
  assert.equal(enforcer.consume(session), null);

  enforcer.observe(session, call(2, 1));
  enforcer.observe(session, call(2, 2));
  enforcer.observe(session, call(2, 3, 'skill_manage'));
  enforcer.observe(session, call(2, 4));
  assert.equal(enforcer.consume(session), null);
});

test('enforcer marks owed make-up when a review is interrupted, abandons at cap', () => {
  const enforcer = new SkillReviewEnforcer({ interval: 2 });
  const session = { id: 's2' };
  const call = (turn, step, name = 'read') => ({
    type: 'tool/call',
    data: { turn, step, name },
  });

  enforcer.observe(session, call(1, 1));
  enforcer.observe(session, call(1, 2));
  assert.equal(enforcer.consume(session), 'cadence');
  // Interrupted before finishing: the session is owed a make-up review.
  assert.equal(enforcer.interrupt(session), true);
  assert.equal(enforcer.consume(session), 'makeup');

  // The make-up is interrupted too: cap (1) reached -> round abandoned and
  // the counter reset so the next round starts from a full cadence.
  assert.equal(enforcer.interrupt(session), false);
  assert.equal(enforcer.isDue(session), false);
  assert.equal(enforcer.consume(session), null);

  // A normally finished review resets the cadence directly.
  enforcer.observe(session, call(2, 1));
  enforcer.observe(session, call(2, 2));
  assert.equal(enforcer.consume(session), 'cadence');
  enforcer.complete(session);
  assert.equal(enforcer.consume(session), null);
});

test('enforcer forgets disposed sessions and does not resurrect state', () => {
  const enforcer = new SkillReviewEnforcer({ interval: 1 });
  const session = { id: 's3' };
  enforcer.observe(session, { type: 'tool/call', data: { turn: 1, step: 1, name: 'read' } });
  assert.equal(enforcer.isDue(session), true);
  enforcer.forget(session);
  assert.equal(enforcer.isDue(session), false);
  // Outcomes arriving after disposal must not resurrect state.
  assert.equal(enforcer.interrupt(session), false);
  assert.equal(enforcer.consume(session), null);
  enforcer.complete(session);
  assert.equal(enforcer.consume(session), null);
});

test('apply wires the background review child at completed turn end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-enforce-'));
  const listeners = {};
  const tools = [];
  const activations = [];
  const services = {
    subagents: {
      getProvider(name) { return name === 'fork' ? { name } : undefined; },
      async startActivation(spec) {
        activations.push(spec);
        return { childId: spec.childId, result: Promise.resolve({ text: 'nothing' }), dispose: async () => {} };
      },
    },
  };
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    inject() {},
    get(name) { return services[name]; },
    on(event, fn) { (listeners[event] ??= []).push(fn); },
    logger: { warn() {} },
  };
  await apply(
    ctx,
    { dir: root, home: '/home/tester', historyPath: join(root, '.history.jsonl'), nudgeInterval: 2 },
    { defineTool: (tool) => tool, configFile: join(root, 'no-config.json') },
  );
  assert.ok(Array.isArray(listeners['session/event']) && listeners['session/event'].length >= 1);
  assert.equal(listeners['agent/turn-stopping'], undefined);

  const session = {
    id: 'parent-session',
    header: {},
    deriveMessages() {
      throw new Error('fork review must not serialize parent messages');
    },
  };
  const agent = { session, ctx: { inject() {} }, header: {}, steer() { throw new Error('must not steer'); } };
  for (const fn of listeners['agent/created'] ?? []) fn({ agent });
  const emit = (ev) => { for (const fn of listeners['session/event']) fn(session, ev); };
  emit({ type: 'tool/call', data: { turn: 1, step: 1, name: 'read' } });
  emit({ type: 'tool/call', data: { turn: 1, step: 2, name: 'bash' } });
  emit({ type: 'turn/end', data: { turn: 1, reason: 'completed' } });
  assert.equal(activations.length, 1);
  assert.equal(activations[0].provider, 'fork');
  assert.equal(activations[0].delivery, 'caller');
  assert.equal(activations[0].parent, agent);
  assert.match(activations[0].prompt[0].text, /^Review the conversation above/);
  assert.doesNotMatch(activations[0].prompt[0].text, /Conversation snapshot/);
  await new Promise((resolve) => setImmediate(resolve));

  // A child session (subagent) is not forced, and aborted turns are not reviewed.
  const childSession = { id: 'child-session', header: { parentSession: 'parent-session', origin: 'subagent' } };
  for (const fn of listeners['session/event']) {
    fn(childSession, { type: 'tool/call', data: { turn: 1, step: 1, name: 'read' } });
    fn(childSession, { type: 'tool/call', data: { turn: 1, step: 2, name: 'bash' } });
    fn(childSession, { type: 'turn/end', data: { turn: 1, reason: 'completed' } });
  }
  assert.equal(activations.length, 1);
  emit({ type: 'tool/call', data: { turn: 2, step: 1, name: 'read' } });
  emit({ type: 'tool/call', data: { turn: 2, step: 2, name: 'read' } });
  emit({ type: 'turn/end', data: { turn: 2, reason: 'aborted' } });
  assert.equal(activations.length, 1);
});

test('background review enforces tool whitelist and read-before-write', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  await store.writeFile('demo-skill', 'references/note.md', 'old note');

  const childHandlers = {};
  const child = {
    session: { id: 'child-1', header: { parentSession: 'parent-1', origin: 'subagent', cwd: root } },
    ctx: {
      on(event, fn) { (childHandlers[event] ??= []).push(fn); return () => {}; },
    },
  };
  const harness = new SkillReviewHarness({
    store,
    home: '/home/tester',
    getService: () => ({ agents: { get: (id) => (id === 'child-1' ? child : undefined) } }),
    logger: { warn() {} },
  });
  harness.pending.set('child-1', { parentSessionId: 'parent-1', controller: new AbortController() });
  assert.equal(harness.onAgentCreated(child), true);
  assert.equal(harness.isReviewAgent(child), true);
  assert.deepEqual(REVIEW_TOOL_WHITELIST, ['skill', 'skill_manage', 'read', 'grep', 'glob']);

  const pre = childHandlers['tools/pre-execute'][0];
  let allowed = false;
  const deny = pre({ agent: child, name: 'bash' }, () => { allowed = true; return { kind: 'allow' }; });
  assert.equal(deny.kind, 'deny');
  assert.match(deny.reason, /non-whitelisted tool: bash/);
  assert.equal(allowed, false);
  assert.equal(pre({ agent: child, name: 'skill' }, () => ({ kind: 'allow' })).kind, 'allow');

  const guard = harness.guardWrite(child);
  await assert.rejects(() => store.patch('demo-skill', { old_string: 'A tiny procedure.', new_string: 'A small procedure.' }, { guard }),
    /has not been loaded in this review turn/);
  await assert.rejects(() => store.writeFile('demo-skill', 'references/note.md', 'new note', { guard }),
    /has not been loaded in this review turn/);
  // New files need no prior read.
  await store.writeFile('demo-skill', 'references/new.md', 'brand new', { guard });

  const onResult = childHandlers['tools/result'][0];
  onResult(
    { agent: child, name: 'skill', arguments: { name: 'demo-skill' } },
    { isError: false, value: { resourceBase: { kind: 'directory', path: join(root, 'demo-skill') } } },
  );
  onResult(
    { agent: child, name: 'read', arguments: { file_path: join(root, 'demo-skill', 'references/note.md') } },
    { isError: false, value: { content: 'old note' } },
  );
  await new Promise((resolve) => setImmediate(resolve));

  const patched = await store.patch('demo-skill', { old_string: 'A tiny procedure.', new_string: 'A small procedure.' }, { guard });
  assert.equal(patched.action, 'patch');
  await store.writeFile('demo-skill', 'references/note.md', 'new note', { guard });
  await store.removeFile('demo-skill', 'references/note.md', { guard });
  harness.denyDelete(child, 'demo-skill');
});

test('review tool passes harness guards into skill_manage actions', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  const childHandlers = {};
  const child = {
    args: null,
    session: { id: 'child-2', header: { parentSession: 'p', origin: 'subagent', cwd: root } },
    ctx: { on(event, fn) { (childHandlers[event] ??= []).push(fn); return () => {}; } },
  };
  const harness = new SkillReviewHarness({ store, home: '/home/tester', getService: () => ({}), logger: { warn() {} } });
  harness.pending.set('child-2', { parentSessionId: 'p', controller: new AbortController() });
  harness.onAgentCreated(child);
  const tool = createSkillManageTool({
    store,
    defineTool: (t) => t,
    root: '/skills',
    standardsPath: '/standards.md',
    limits: { maxDescription: 500, maxSkillChars: 100000, maxFileBytes: 1048576 },
    review: {
      isReviewAgent: (agent) => harness.isReviewAgent(agent),
      guardWrite: (agent) => harness.guardWrite(agent),
      denyDelete: (agent, name) => harness.denyDelete(agent, name),
    },
  });
  await assert.rejects(
    () => tool.execute({ action: 'patch', name: 'demo-skill', old_string: 'A tiny procedure.', new_string: 'X.' }, { agent: child }),
    /has not been loaded in this review turn/,
  );
  await assert.rejects(
    () => tool.execute({ action: 'delete', name: 'demo-skill', absorbed_into: '' }, { agent: child }),
    /absorbed_into=<umbrella>|absorbed into an umbrella/,
  );
});

test('fuzzy patch: indentation and escape drift strategies', () => {
  const original = [
    '## Procedure',
    '1. Run the backup.',
    '   - keep the archive',
    '',
    'Use "quotes" here.',
  ].join('\n');
  const shifted = fuzzyFindAndReplace(
    original,
    '1. Run the backup.\n- keep the archive',
    '1. Run the backup.\n- verify the archive',
  );
  assert.equal(shifted.error, null);
  assert.ok(shifted.replacements === 1);
  assert.ok(shifted.strategy !== 'exact');
  assert.match(shifted.content, /- verify the archive/);

  const unicode = fuzzyFindAndReplace(original, 'Use \u201Cquotes\u201D here.', 'Use "quotes" here.');
  assert.equal(unicode.error, null);
  assert.match(unicode.content, /Use "quotes" here\./);
  assert.notEqual(unicode.strategy, 'exact');

  const already = fuzzyFindAndReplace(original, 'nope', 'Use "quotes" here.');
  assert.ok(already.error);
  assert.match(already.error, /not found/i);
});

test('category is validated and recorded; lock blocks edits but not create', async () => {
  const { root, store } = await freshStore();
  const curator = new SkillCurator({ root });
  await curator.init();
  store.curator = curator;

  const created = await store.create('agent-skill', SKILL('agent-skill'), {
    category: 'ops/backup',
    createdBy: 'agent',
  });
  assert.equal(created.category, 'ops/backup');
  const record = await curator.getRecord('agent-skill');
  assert.equal(record.created_by, 'agent');
  assert.equal(record.category, 'ops/backup');

  await assert.rejects(
    store.create('bad-category', SKILL('bad-category'), { category: '../escape' }),
    /category/i,
  );

  await curator.setLocked('agent-skill', true);
  await assert.rejects(
    store.patch('agent-skill', { old_string: 'A tiny procedure.', new_string: 'A small procedure.' }),
    /locked/,
  );
  await store.create('still-allowed', SKILL('still-allowed'));
  assert.equal((await curator.getRecord('still-allowed')).created_by, 'learn');
  await curator.setLocked('agent-skill', false);
  const patched = await store.patch('agent-skill', {
    old_string: 'A tiny procedure.',
    new_string: 'A small procedure.',
  });
  assert.equal(patched.action, 'patch');
  assert.equal((await curator.getRecord('agent-skill')).patch_count, 1);
});

test('pin/lock guards and background review archive/restore', async () => {
  const { root, store } = await freshStore();
  const curator = new SkillCurator({ root, essentialSkills: ['essential-skill'] });
  await curator.init();
  store.curator = curator;

  await store.create('agent-skill', SKILL('agent-skill'), { createdBy: 'agent' });
  await store.create('umbrella', SKILL('umbrella'));
  await curator.setPinned('agent-skill', true);
  await assert.rejects(store.delete('agent-skill', 'umbrella'), /pinned/);
  await assert.rejects(store.delete('agent-skill', 'umbrella', { isReview: true }), /pinned/);
  await curator.setPinned('agent-skill', false);

  await curator.setLocked('agent-skill', true);
  await assert.rejects(
    store.delete('agent-skill', 'umbrella', { isReview: true }),
    /locked/,
  );
  await curator.setLocked('agent-skill', false);

  await assert.rejects(
    store.delete('agent-skill', '', { isReview: true }),
    /absorbed_into=<umbrella>/,
  );
  const archived = await store.delete('agent-skill', 'umbrella', { isReview: true });
  assert.equal(archived.archived, true);
  await assert.rejects(lstat(join(root, 'agent-skill')), /ENOENT/);
  const archivedList = await curator.listArchived();
  assert.ok(archivedList.includes('agent-skill'));
  const restored = await curator.restore('agent-skill');
  assert.equal(restored, join(root, 'agent-skill'));
  assert.ok((await readFile(join(root, 'agent-skill', 'SKILL.md'), 'utf8')).includes('agent-skill'));

  await store.create('user-skill', SKILL('user-skill'));
  await assert.rejects(
    store.delete('user-skill', 'umbrella', { isReview: true }),
    /not curator-managed/,
  );
  await store.create('essential-skill', SKILL('essential-skill'));
  await assert.rejects(store.delete('essential-skill', ''), /essential/);
});

test('usage sidecar fails closed for lock checks when corrupt', async () => {
  const { root, store } = await freshStore();
  const curator = new SkillCurator({ root, logger: { warn() {} } });
  await curator.init();
  store.curator = curator;
  await store.create('demo-skill', SKILL());
  await writeFile(join(root, '.usage.json'), '{broken', 'utf8');
  await assert.rejects(
    store.patch('demo-skill', { old_string: 'A tiny procedure.', new_string: 'A small procedure.' }),
    /lock state could not be verified/,
  );
});

test('atomic batch rolls back on failure and enforces limits', async () => {
  const { root, store } = await freshStore();
  await store.create('demo-skill', SKILL());
  await assert.rejects(
    store.batch([
      { action: 'patch', name: 'demo-skill', old_string: 'A tiny procedure.', new_string: 'A small procedure.' },
      { action: 'patch', name: 'demo-skill', old_string: 'missing text', new_string: 'x' },
    ]),
    /not found/i,
  );
  const after = await readFile(join(root, 'demo-skill', 'SKILL.md'), 'utf8');
  assert.match(after, /A tiny procedure\./);

  const ok = await store.batch([
    { action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'note\n' },
    { action: 'patch', name: 'demo-skill', old_string: 'A tiny procedure.', new_string: 'A small procedure.' },
  ]);
  assert.equal(ok.length, 2);
  assert.match(await readFile(join(root, 'demo-skill', 'SKILL.md'), 'utf8'), /A small procedure\./);
  await assert.rejects(
    store.batch([
      { action: 'delete', name: 'demo-skill', absorbed_into: '' },
      { action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'x' },
    ]),
    /sole operation/,
  );
  await assert.rejects(
    store.batch(Array.from({ length: 21 }, () => ({ action: 'write_file', name: 'demo-skill', file_path: 'references/notes.md', file_content: 'x' }))),
    /limit is 20/,
  );
});

test('background review forks when available and skips without a fork provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-fork-'));
  const listeners = {};
  const activations = [];
  const services = {
    subagents: {
      getProvider(name) { return name === 'fork' ? { name } : undefined; },
      async startActivation(spec) {
        activations.push(spec);
        return { childId: spec.childId, result: Promise.resolve({ text: 'nothing' }), dispose: async () => {} };
      },
    },
  };
  const ctx = {
    tools: { register() { return () => {}; } },
    inject() {},
    get(name) { return services[name]; },
    on(event, fn) { (listeners[event] ??= []).push(fn); },
    logger: { warn() {} },
  };
  await apply(
    ctx,
    { dir: join(root, 'skills'), home: root, historyPath: join(root, '.history.jsonl'), nudgeInterval: 1 },
    { defineTool: (tool) => tool, configFile: join(root, 'no-config.json') },
  );
  const session = { id: 'session-parent-fork', header: {} };
  const agent = { session, ctx: { inject() {} }, header: {} };
  for (const fn of listeners['agent/created'] ?? []) fn({ agent });
  for (const fn of listeners['session/event']) {
    fn(session, { type: 'tool/call', data: { turn: 1, step: 1, name: 'read' } });
    fn(session, { type: 'turn/end', data: { turn: 1, reason: 'completed' } });
  }
  assert.equal(activations.length, 1);
  assert.equal(activations[0].provider, 'fork');
  assert.match(activations[0].prompt[0].text, /^Review the conversation above/);
  await new Promise((resolve) => setImmediate(resolve));
});

test('user config file loads, validates, and merges over the cordis row', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-config-'));
  const path = join(dir, 'config.json');

  // Missing file: defaults, no warnings.
  let r = await loadUserConfigFile(path);
  assert.deepEqual(r.config, {});
  assert.deepEqual(r.warnings, []);

  // Malformed JSON: warning, empty config.
  await writeFile(path, '{ not json');
  r = await loadUserConfigFile(path);
  assert.deepEqual(r.config, {});
  assert.match(r.warnings[0], /invalid JSON/);

  // Non-object: warning.
  await writeFile(path, '[]');
  r = await loadUserConfigFile(path);
  assert.match(r.warnings[0], /expected a JSON object/);

  // Valid file: typed keys kept, unknown and wrongly typed dropped, _ keys ignored.
  await writeFile(path, JSON.stringify({
    _help: { note: 'docs' },
    nudgeInterval: 3,
    guidance: false,
    maxSkillChars: 5000,
    essentialSkills: ['a', 'b'],
    unknownKey: 1,
    maxDescription: 'not-a-number',
  }));
  r = await loadUserConfigFile(path);
  assert.deepEqual(r.config, { nudgeInterval: 3, guidance: false, maxSkillChars: 5000, essentialSkills: ['a', 'b'] });
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings.join('|'), /unknown config key "unknownKey"/);
  assert.match(r.warnings.join('|'), /"maxDescription".*expected posInt/);

  // Merge precedence: the file wins per key over the cordis row.
  assert.deepEqual(mergeConfig({ dir: '/row', nudgeInterval: 10 }, { nudgeInterval: 3 }), { dir: '/row', nudgeInterval: 3 });
});

test('apply merges the user config file over the cordis row and expands ~ paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'skill-cfg-apply-'));
  const configFile = join(dir, 'config.json');
  await writeFile(configFile, JSON.stringify({ dir: '~/skills-from-file', guidance: false }));
  const tools = [];
  const sections = [];
  const agent = {
    session: { header: {} },
    ctx: { inject(ids, cb) { cb({ systemPrompt: { section(s) { sections.push(s); } } }); return { dispose() {} }; } },
  };
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    inject(ids, cb) { if (ids.includes('agents')) cb({ agents: { list: () => [agent] } }); },
    on() {},
    logger: { warn() {} },
  };
  // The cordis row sets dir too; the file must win, and ~ expands against home.
  await apply(ctx, { dir: join(dir, 'row-skills'), home: dir, historyPath: join(dir, 'h.jsonl') }, { defineTool: (tool) => tool, configFile });
  assert.equal(tools.length, 1);
  assert.equal(sections.length, 0, 'guidance:false from the config file must suppress the section');
  const res = await tools[0].execute({ action: 'create', name: 'demo-skill', content: SKILL() });
  assert.ok(res.text.includes(join(dir, 'skills-from-file', 'demo-skill')), res.text);
});
