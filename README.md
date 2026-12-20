# dsh-self-improving-skills

Incremental Hermes-parity self-improving skills for DeepSeek Harness. It leaves DSH's skill discovery, catalog injection, and `skill` loader untouched and adds:

- **`skill_manage`** — a tool that creates and edits skills in the existing `~/.dsh/skills/` library. Advertised call shape is an atomic `operations` array (`create`, `patch` targeted/full rewrite, `write_file`, `remove_file`, `delete`; up to 20 ops; delete sole op). Legacy flat `action`/`name` fields are also accepted for compatibility.
- **Hermes fuzzy patch** — the full 10-strategy chain: exact → line-trimmed → whitespace-normalized → indentation-flexible → escape-normalized → trimmed-boundary → unicode-normalized → whitespace-collapsed → block-anchor → context-aware, with already-applied detection and closest-line hints.
- **Curator state** — `.usage.json` sidecar tracks provenance (`created_by`: foreground creates are `learn`, background-review creates are `agent`), usage/view/patch counts, category, pinned, and locked; `.archive/` makes background-review deletes recoverable.
- **Skill-first guidance** — a fixed system-prompt section (order 9600) telling the model to record procedures, pitfalls, and user preferences with `skill_manage` when it learns them.
- **Authoring standards** — `references/authoring-standards.md` for DSH tool names and layout.
- **Hermes-parity background skill review** — after a completed turn with `nudgeInterval` tool-calling steps since the last `skill_manage` call (default 10), spawn an isolated review child seeded with the main session's persisted billion-context compression blocks plus the newest messages; when billion-context data is unavailable it falls back to a local compressed snapshot (older turns one line each, recent 24 messages kept in detail). The child does not inherit the raw transcript, so long sessions don't hit the context window limit; it runs in the background with caller-only delivery, a strict tool whitelist, read-before-write, and scripts-only read access.

## Install

Install `dsh-self-improving-skills` from the DSH plugin market, or install the package as a plugin bundle into a profile. Requires DeepSeek Harness 0.1.5-rc.2 or newer; tested with 0.3.0-rc.4. See `cordis.patch.yml` for config keys.

After a new session starts, `skill_manage` is in the tool list and the system prompt includes a "Skills: record what you learn" section.

## Tool

Advertised shape (Hermes parity):

```json
{"operations": [{"action": "patch", "name": "demo-skill", "old_string": "old", "new_string": "new"}]}
```

| action | effect |
| --- | --- |
| `create` | write a new `SKILL.md` from `content`; optional `category` validated and recorded in the sidecar (DSH loads flat layout, so directory stays `<root>/<name>`) |
| `patch` | targeted `old_string`/`new_string` fuzzy replacement in `SKILL.md` or `file_path`; or `content` alone for a full SKILL.md rewrite |
| `write_file` | create or replace a supporting file under `references/`, `templates/`, `scripts/`, or `assets/` (or write/validate `SKILL.md`) |
| `remove_file` | remove a supporting file (never `SKILL.md`) |
| `delete` | delete a skill; optional `absorbed_into` (`""`/omitted for an explicit prune, or an existing umbrella skill); background review archives recoverably |
| `edit` | legacy alias for full rewrite (flat field, accepted but not advertised) |

All operations are atomic: any failure rolls back every touched skill directory and the usage sidecar.

## Guards

- Skill names: lowercase kebab-case, max 64 chars; frontmatter `name` must match the directory name; optional category is a validated lowercase path.
- Frontmatter: YAML subset (mappings, sequences, quoted/plain scalars, inline lists/maps, literal/folded block scalars); `description` is one line, max 500 chars (DSH catalog width; Hermes 1024).
- `SKILL.md` hard limit 100,000 characters and 1 MiB bytes; supporting files max 1 MiB; non-empty body; unchanged legacy descriptions over budget stay editable.
- Path containment: only `SKILL.md` or the four supporting directories; `..`, absolute paths, backslashes, and symlinks rejected.
- Content scan on new lines: private keys, cloud/API tokens, credential-like assignments, and personal home absolute paths.
- Atomic writes (temp file + rename in the same directory) under a per-skill lock.
- Existing skills are never migrated or rewritten; guards only inspect lines added or changed by the tool.
- Curator guards: `locked` blocks edit/patch/write_file/remove_file/delete/create? (create is exempt); corrupt `.usage.json` fails closed for lock checks. `pinned`/essential blocks delete while edits remain allowed. Background review may only delete/archive curator-managed (`created_by: "agent"`) skills with `absorbed_into=<umbrella>`; non-curator-managed, pinned, or locked targets are refused.
- Background review: only `skill`, `skill_manage`, `read`, `grep`, and `glob` are allowed; existing targets require read-before-write in the review turn (`skill(name)` for SKILL.md, `read(file_path=...)` for supporting files); non-whitelisted calls are denied at dispatch while the full tool schema is retained for cache parity.
- Automatic review: `skill_manage` calls reset the step counter; a completed turn crossing the interval triggers at most one review child with a compressed conversation snapshot; aborted turns do not trigger it.

## Curator CLI

```bash
node bin/dsh-skills.mjs list
node bin/dsh-skills.mjs show <skill>
node bin/dsh-skills.mjs lock <skill> | unlock <skill>
node bin/dsh-skills.mjs pin <skill> | unpin <skill>
node bin/dsh-skills.mjs archive <skill> [reason]
node bin/dsh-skills.mjs restore <skill>
node bin/dsh-skills.mjs archive-list
```

`DSH_SKILLS_DIR` overrides the skills root.

## Visibility

DSH watches the skills root (chokidar, depth 1). Creating, replacing, or deleting `SKILL.md` invalidates the catalog, and later steps see the change; no restart is needed. A new session is guaranteed to see the change.

## Config

Set on the plugin row in the profile's `cordis.patch.yml`:

```yaml
- id: dsh-self-improving-skills
  config:
    dir: ~/.dsh/skills
    maxSkillChars: 100000
    maxDescription: 500
    maxFileBytes: 1048576
    guidance: true
    nudgeInterval: 10  # 0 disables the background review
    enforce: true
    curator: true
    essentialSkills: []
```

## Tests

```bash
npm test
```

## License

MIT
