# dsh-self-improving-skills

Incremental self-improving skills for DeepSeek Harness. It leaves DSH's skill discovery, catalog injection, and `skill` loader untouched and adds:

- **`skill_manage`** — a tool that creates and edits skills in the existing `~/.dsh/skills/` library (`create`, `edit`, `patch`, `write_file`, `remove_file`, `delete`).
- **Skill-first guidance** — a fixed system-prompt section (order 9600) telling the model to record procedures, pitfalls, and user preferences with `skill_manage` when it learns them.
- **Authoring standards** — `references/authoring-standards.md` for DSH tool names and layout.

## Install

Install `dsh-self-improving-skills` from the DSH plugin market, or install the package as a plugin bundle into a profile. Requires DeepSeek Harness 0.1.5-rc.2 or newer; tested with 0.3.0-rc.4.

After a new session starts, `skill_manage` is in the tool list and the system prompt includes a "Skills: record what you learn" section.

## Tool

`skill_manage` requires `action` and `name`:

| action | effect |
| --- | --- |
| `create` | write a new `SKILL.md` from `content` |
| `edit` | replace an existing `SKILL.md` from `content` |
| `patch` | replace `old_string` with `new_string` in `SKILL.md` or `file_path`; `old_string` must be unique unless `replace_all` is true |
| `write_file` | create or replace a supporting file under `references/`, `templates/`, `scripts/`, or `assets/` |
| `remove_file` | remove a supporting file |
| `delete` | delete a skill; requires `absorbed_into` (`""` for an explicit prune, or an existing skill that absorbed it) |

## Guards

- Skill names: lowercase kebab-case, max 64 chars; frontmatter `name` must match the directory name.
- Frontmatter: YAML subset (mappings, sequences, quoted/plain scalars, inline lists/maps, literal/folded block scalars); `description` is one line, max 500 chars.
- `SKILL.md` hard limit 100,000 characters and 1 MiB bytes; supporting files max 1 MiB; non-empty body.
- Path containment: only `SKILL.md` or the four supporting directories; `..`, absolute paths, backslashes, and symlinks rejected.
- Content scan on new lines: private keys, cloud/API tokens, credential-like assignments, and personal home absolute paths.
- Atomic writes (temp file + rename in the same directory) under a per-skill lock.
- Existing skills are never migrated or rewritten; guards only inspect lines added or changed by the tool.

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
```

## Tests

```bash
npm test
```

## License

MIT
