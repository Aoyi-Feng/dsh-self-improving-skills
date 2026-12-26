# dsh-self-improving-skills

English | [中文](#中文)

## What it's for

An agent that finishes a task and forgets it pays the same tuition twice. This plugin gives DeepSeek Harness procedural memory the agent maintains itself: while working, it records the procedure it worked out, the pitfall it hit, and the correction the user gave — as a skill file in the standard `~/.dsh/skills/` library, written so it loads only when a later task needs it. Every 10 tool-calling steps, a background review re-reads the finished conversation and distils anything worth keeping into the skills it belongs to, so knowledge accumulates across sessions without the user having to ask. DSH's own skill discovery, catalog, and loader are untouched: this only adds the writing half — a guarded `skill_manage` tool, a prompt section that tells the model to use it, and the review loop behind it.

## What it adds

It leaves DSH's skill discovery, catalog injection, and `skill` loader untouched and adds:

- **`skill_manage`** — a tool that creates and edits skills in the existing `~/.dsh/skills/` library. Advertised call shape is an atomic `operations` array (`create`, `patch` targeted/full rewrite, `write_file`, `remove_file`, `delete`; up to 20 ops; delete sole op). Legacy flat `action`/`name` fields are also accepted for compatibility.
- **Hermes fuzzy patch** — the full 10-strategy chain: exact → line-trimmed → whitespace-normalized → indentation-flexible → escape-normalized → trimmed-boundary → unicode-normalized → whitespace-collapsed → block-anchor → context-aware, with already-applied detection and closest-line hints.
- **Curator state** — `.usage.json` sidecar tracks provenance (`created_by`: foreground creates are `learn`, background-review creates are `agent`), usage/view/patch counts, category, pinned, and locked; `.archive/` makes background-review deletes recoverable.
- **Skill-first guidance** — a fixed system-prompt section (order 9600) telling the model to record procedures, pitfalls, and user preferences with `skill_manage` when it learns them.
- **Authoring standards** — `references/authoring-standards.md` for DSH tool names and layout.
- **Hermes-parity background skill review** — after a completed turn with `nudgeInterval` tool-calling steps since the last `skill_manage` call (default 10), start a DSH background fork of the main session. The fork is seeded by DSH with the parent's completed history, so it has exactly the same context as the main session, including DSH's compaction state (and any external context compressor's fork/resume inheritance). No local transcript digest is built. The child runs with caller-only delivery, a strict tool whitelist, read-before-write, and scripts-only read access.
- **Interrupted reviews are made up, not lost** — the cadence counter resets only when a review fork actually finishes. If a review is interrupted (e.g. the next user message cancels it), the session is marked owed and the make-up review spawns at the next completed turn; after one make-up per round the round is abandoned. Every interruption and abandonment is appended to the change history (`review_interrupted` / `review_abandoned`), so a lost review is never silent.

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
- Curator guards: `locked` blocks edit/patch/write_file/remove_file/delete (create is exempt); corrupt `.usage.json` fails closed for lock checks. `pinned`/essential blocks delete while edits remain allowed. Background review may only delete/archive curator-managed (`created_by: "agent"`) skills with `absorbed_into=<umbrella>`; non-curator-managed, pinned, or locked targets are refused.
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

Preferences live in a dedicated user file — edit it directly, no YAML needed:

**`~/.dsh/self-improving-skills/config.json`**

```json
{
  "dir": "~/.dsh/skills",
  "maxSkillChars": 100000,
  "maxDescription": 500,
  "maxFileBytes": 1048576,
  "nudgeInterval": 10,
  "enforce": true,
  "guidance": true,
  "curator": true,
  "hint": false,
  "debug": false,
  "essentialSkills": []
}
```

`hint: true` shows a small skill-library button at the bottom of each chatbox (off by default). The sidebar panel entry always stays available.

`debug: true` adds a log line per interrupted or abandoned background review (developer aid; the history entries are recorded either way).

Precedence, per key: built-in defaults < the plugin's row in the profile's `cordis.patch.yml` < this file. Path values accept `~` (`dir`, `home`, `historyPath`, `archiveDir`). Keys starting with `_` are documentation and ignored; unknown or wrongly typed keys are logged and ignored; a missing or malformed file never blocks the plugin — defaults apply. Changes take effect after restarting or reloading the DSH profile. The curator CLI separately honors `DSH_SKILLS_DIR` for the skills root.

## Tests

```bash
npm test
```

## Safety and behavior

- **No external network, no exfiltration.** The plugin makes no outbound HTTP requests. The only HTTP surface is a host-local route (`/dsh-self-improving-skills/history`) that serves the write history to the Web UI; anonymous remote requests are refused by the web carrier. All state stays local: skills under `~/.dsh/skills/<name>/`, curator sidecars at the skills root (`~/.dsh/skills/.usage.json`, `~/.dsh/skills/.archive/<name>/`), and the write history at `~/.dsh/self-improving-skills/history.jsonl` (mode 0600).
- **Extra model requests.** The background review spawns a child session that runs real model calls (one review turn per `nudgeInterval` tool-calling steps, default 10). Set `nudgeInterval: 0` to disable it, or `enforce: false` to keep the tool without the periodic review.
- **Write scope.** `skill_manage` writes only inside `~/.dsh/skills/<skill-name>/`; path escapes, symlinks, and secret-like content are rejected. It never touches DSH core, other plugins, or anything outside the skills root.
- **Turning the plugin off.** The `skill_manage` tool, the prompt guidance section, and the background review all disappear. Skills already written stay on disk as plain files and DSH keeps loading them through its own skill mechanism — nothing is locked into the plugin.

## License

[MIT + No Capture License (MITNC-1.1)](LICENSE) — MIT-style terms for everyone except Excluded Parties (entities meeting the Section 2(a) conduct criteria). Source-available, not OSI open source. SPDX: `LicenseRef-MITNC-1.1`.

---

## 中文

## 它是做什么的

干完活就忘的 agent，同样的学费要交两遍。这个插件给 DeepSeek Harness 一份由 agent 自己维护的程序性记忆：干活时把想通的流程、踩过的坑、用户的纠正，记成标准 `~/.dsh/skills/` 技能库里的技能文件，写成「后续任务用得上时才加载」的样子。每 10 个工具调用步，一次后台复盘会重读已完成的对话，把值得留的东西蒸馏进对应的技能里——知识跨会话累积，不需要用户开口。DSH 自己的技能发现、catalog 和加载工具一律不动：这里只补「写」的一半——一个带守卫的 `skill_manage` 工具、一段告诉模型该用它的提示词，以及背后的复盘循环。

## 新增内容

- **`skill_manage` 工具** — 在现有 `~/.dsh/skills/` 技能库里创建和编辑技能。推荐调用形式是原子 `operations` 数组（`create`、`patch` 定点替换/全文重写、`write_file`、`remove_file`、`delete`；最多 20 个操作；delete 必须单独一个操作）。为兼容旧版，也接受扁平的 `action`/`name` 字段。
- **Hermes 模糊补丁** — 完整 10 级匹配链：精确 → 去行首尾空格 → 空白归一 → 缩进容错 → 转义归一 → 边界裁剪 → Unicode 归一 → 空白折叠 → 块锚定 → 上下文感知，带「已应用」检测和最近行提示。
- **Curator 状态** — `.usage.json` sidecar 记录来源（`created_by`：前台创建为 `learn`，后台复盘创建为 `agent`）、使用/查看/补丁计数、分类、pinned、locked；`.archive/` 让后台复盘的删除可恢复。
- **Skill-first 指引** — 固定系统提示词段（order 9600），告诉模型：干活时学到流程、坑、用户偏好，就用 `skill_manage` 记下来。
- **写作标准** — `references/authoring-standards.md`，按 DSH 的工具名和目录布局改写。
- **Hermes 对齐的后台技能复盘** — 距上次 `skill_manage` 调用累计 `nudgeInterval` 个工具调用步（默认 10）后，若本轮正常结束，就 fork 一个主会话的后台子会话。fork 由 DSH 用父会话的已完成历史种子化，因此和主会话上下文完全一致（包括 DSH 的压缩状态，以及外部上下文压缩器的 fork/resume 继承）。不在本地另建转录摘要。子会话只允许调用白名单工具、写入前必须先读、只有 scripts 目录可执行读取。
- **复盘被打断不丢机会** — 计数只在复盘子会话真正结束时清零。复盘被中断（比如下一条用户消息把它取消）时，该会话记为欠一次复盘，下一个正常结束的回合自动补跑；每轮最多补一次，超了就放弃本轮。每次中断与放弃都追加进变更历史（`review_interrupted` / `review_abandoned`），复盘丢了不再是静默的。

## 安装

从 DSH 插件市场安装 `dsh-self-improving-skills`，或把包作为 plugin bundle 装进某个 profile。需要 DeepSeek Harness 0.1.5-rc.2 及以上；在 0.3.0-rc.4 上测试通过。配置键见 `cordis.patch.yml`。

新会话开始后，工具列表里会出现 `skill_manage`，系统提示词里会出现「Skills: record what you learn」一段。

## 工具

推荐调用形式（对齐 Hermes）：

```json
{"operations": [{"action": "patch", "name": "demo-skill", "old_string": "old", "new_string": "new"}]}
```

| action | 作用 |
| --- | --- |
| `create` | 用 `content` 写新 `SKILL.md`；可选 `category` 会校验并记入 sidecar（DSH 加载扁平布局，目录仍是 `<root>/<name>`） |
| `patch` | 对 `SKILL.md` 或 `file_path` 做 `old_string`/`new_string` 模糊替换；只给 `content` 则全文重写 SKILL.md |
| `write_file` | 在 `references/`、`templates/`、`scripts/`、`assets/` 下新建或替换支持文件（也可写/校验 `SKILL.md`） |
| `remove_file` | 删除支持文件（永远不删 `SKILL.md`） |
| `delete` | 删除技能；可选 `absorbed_into`（`""`/省略 = 显式清除，或填一个已存在的 umbrella 技能）；后台复盘走可恢复归档 |
| `edit` | 全文重写的旧版别名（扁平字段，兼容但不推荐） |

所有操作都是原子的：任何一步失败，回滚所有被改动的技能目录和 usage sidecar。

## 守卫（guard）

- 技能名：小写连字符，最长 64 字符；frontmatter `name` 必须和目录名一致；可选 category 是校验过的小写路径。
- Frontmatter：YAML 子集（映射、序列、引号/裸标量、行内列表/映射、literal/folded 块标量）；`description` 单行，最长 500 字符（DSH catalog 截断宽度；Hermes 是 1024）。
- `SKILL.md` 硬上限 100,000 字符、1 MiB 字节；支持文件最大 1 MiB；正文非空；超预算的旧 description 不改动仍可编辑。
- 路径限定：只允许 `SKILL.md` 和四个支持目录；`..`、绝对路径、反斜杠、symlink 一律拒绝。
- 新增行内容扫描：私钥、云/API token、类凭据赋值、个人 home 绝对路径。
- 原子写（同目录临时文件 + rename），每个技能一把锁。
- 已有技能绝不迁移或重写；守卫只检查工具新增/改动的行。
- Curator 守卫：`locked` 阻止 edit/patch/write_file/remove_file/delete（create 豁免）；`.usage.json` 损坏时锁检查 fail closed。`pinned`/essential 禁止删除但允许编辑。后台复盘只能删除/归档 curator 管理的（`created_by: "agent"`）技能且必须带 `absorbed_into=<umbrella>`；非 curator 管理、pinned、locked 的目标一律拒绝。
- 后台复盘：只允许 `skill`、`skill_manage`、`read`、`grep`、`glob`；已存在的目标写入前必须在复盘轮内先读（SKILL.md 用 `skill(name)`，支持文件用 `read(file_path=...)`）；非白名单调用在派发时被拒，但完整工具 schema 保留以保缓存一致。
- 自动复盘：`skill_manage` 调用会重置步数计数；正常结束且超过间隔的轮次最多触发一个带压缩快照的复盘子会话；被中止的轮次不触发。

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

`DSH_SKILLS_DIR` 可覆盖技能根目录。

## 可见性

DSH 监视技能根目录（chokidar，深度 1）。新建、替换、删除 `SKILL.md` 都会使 catalog 失效，后续步骤立即看到变化，无需重启；新会话必定看到。

## 配置

偏好设置放在专门的用户文件里——直接改它就行，不用碰 YAML：

**`~/.dsh/self-improving-skills/config.json`**

```json
{
  "dir": "~/.dsh/skills",
  "maxSkillChars": 100000,
  "maxDescription": 500,
  "maxFileBytes": 1048576,
  "nudgeInterval": 10,
  "enforce": true,
  "guidance": true,
  "curator": true,
  "hint": false,
  "debug": false,
  "essentialSkills": []
}
```

`hint: true` 在每个聊天框底部显示一个技能库小按钮（默认关）。侧边栏的技能库面板入口始终保留。

`debug: true` 会在每次复盘被中断或放弃时多记一条日志（开发者调试用；历史条目无论如何都会记）。

逐键优先级：内置默认 < profile `cordis.patch.yml` 里本插件的行 < 本文件。路径值支持 `~`（`dir`、`home`、`historyPath`、`archiveDir`）。以 `_` 开头的键是说明文字、会被忽略；未知或类型错误的键记日志后忽略；文件缺失或 JSON 损坏不会挡住插件加载——走默认值。改完要重启或重载 DSH profile 才生效。curator CLI 另认环境变量 `DSH_SKILLS_DIR` 指定技能根目录。

## 测试

```bash
npm test
```

## 安全与行为

- **不联外网、不外发数据。** 插件不发起任何对外 HTTP 请求。唯一的 HTTP 面是宿主本机路由（`/dsh-self-improving-skills/history`），只把写入历史提供给 Web UI；匿名远程请求会被 web carrier 拒绝。所有状态都在本地：技能在 `~/.dsh/skills/<name>/`，curator sidecar 在技能根目录（`~/.dsh/skills/.usage.json`、`~/.dsh/skills/.archive/<name>/`），写入历史在 `~/.dsh/self-improving-skills/history.jsonl`（0600 权限）。
- **会额外发模型请求。** 后台复盘会 fork 一个子会话跑真实的模型调用（每 `nudgeInterval` 个工具调用步一次复盘轮，默认 10）。设 `nudgeInterval: 0` 可关闭；设 `enforce: false` 可保留工具但去掉周期复盘。
- **写入范围。** `skill_manage` 只写 `~/.dsh/skills/<skill-name>/` 内部；路径逃逸、symlink、类密钥内容一律拒绝。绝不碰 DSH 核心、其他插件或技能根目录之外的任何东西。
- **关掉插件之后。** `skill_manage` 工具、提示词指引段、后台复盘全部消失。已写出的技能以普通文件留在磁盘上，DSH 照常用自己的技能机制加载——没有任何东西被锁死在插件里。

## 许可证

[MIT + No Capture License（MITNC-1.1）](LICENSE) —— 对除「排除方」（满足第 2(a) 条行为标准的实体）之外的所有人给出 MIT 式条款。属 source-available，非 OSI 开源。SPDX：`LicenseRef-MITNC-1.1`。
