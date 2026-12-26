window.__ModuleLoader__.load({
  id: 'dsh-self-improving-skills',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useState } = React;

    const PANEL_ID = 'dsh-self-improving-skills';
    const HISTORY_PATH = '/dsh-self-improving-skills/history';
    const ACTION_LABEL = {
      create: '新建',
      edit: '重写',
      patch: '修改',
      write_file: '写文件',
      remove_file: '删文件',
      delete: '删除',
    };

    const hair = 'color-mix(in srgb, currentColor 15%, transparent)';
    const soft = 'color-mix(in srgb, currentColor 6%, transparent)';
    const styles = {
      root: { height: '100%', overflow: 'auto', padding: '24px clamp(16px, 4vw, 40px)', boxSizing: 'border-box', color: 'inherit' },
      header: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '6px' },
      title: { margin: 0, fontSize: '20px', fontWeight: 600 },
      subtle: { fontSize: '12px', opacity: 0.68 },
      button: { padding: '5px 10px', borderRadius: '8px', border: `1px solid ${hair}`, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '12px' },
      input: { padding: '5px 9px', borderRadius: '8px', border: `1px solid ${hair}`, background: 'transparent', color: 'inherit', fontSize: '12px', minWidth: '180px' },
      group: { marginTop: '16px', border: `1px solid ${hair}`, borderRadius: '12px', overflow: 'hidden' },
      groupHead: { padding: '9px 12px', background: soft, display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' },
      groupTitle: { fontSize: '13px', fontWeight: 600 },
      mono: { fontFamily: 'var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)', fontSize: '11px', opacity: 0.72, wordBreak: 'break-all' },
      tableWrap: { overflowX: 'auto' },
      grid: { display: 'grid', gridTemplateColumns: '86px minmax(130px, 1fr) minmax(160px, 1.6fr) 160px', gap: '10px', alignItems: 'center', padding: '7px 12px', borderTop: `1px solid ${hair}`, fontSize: '12px', minWidth: '560px' },
      gridHead: { fontSize: '11px', opacity: 0.6, background: soft },
      badge: { display: 'inline-block', padding: '1px 7px', borderRadius: '999px', background: soft, border: `1px solid ${hair}`, fontSize: '11px', whiteSpace: 'nowrap' },
      ellipsis: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      hint: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 9px', margin: '0 0 6px 8px',
        borderRadius: '999px', border: `1px solid ${hair}`, background: soft, color: 'inherit',
        fontSize: '11px', lineHeight: '18px', cursor: 'pointer', opacity: 0.86, maxWidth: '100%', boxSizing: 'border-box',
      },
      hintText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      empty: { marginTop: '24px', padding: '20px', border: `1px dashed ${hair}`, borderRadius: '12px', fontSize: '13px', opacity: 0.75, lineHeight: 1.7 },
    };

    function historyUrl(sessionId) {
      const url = new URL(HISTORY_PATH, window.location.origin);
      if (sessionId) url.searchParams.set('sessionId', sessionId);
      url.searchParams.set('limit', '200');
      return url.toString();
    }

    async function fetchHistory(sessionId) {
      const response = await fetch(historyUrl(sessionId), {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data || !Array.isArray(data.entries)) throw new Error('unexpected history payload');
      return data;
    }

    function useHistory(sessionId, refreshMs) {
      const [state, setState] = useState({ entries: [], root: null, historyPath: null, hint: false, loading: true, error: null });
      const [tick, setTick] = useState(0);
      useEffect(() => {
        let alive = true;
        let timer = null;
        const load = async () => {
          try {
            const data = await fetchHistory(sessionId);
            if (!alive) return;
            setState({
              entries: data.entries,
              root: data.root ?? null,
              historyPath: data.historyPath ?? null,
              hint: data.ui?.hint === true,
              loading: false,
              error: null,
            });
          } catch (error) {
            if (!alive) return;
            setState((prev) => ({ ...prev, loading: false, error: String(error && error.message ? error.message : error) }));
          }
          if (alive && refreshMs > 0) timer = window.setTimeout(load, refreshMs);
        };
        load();
        return () => {
          alive = false;
          if (timer) window.clearTimeout(timer);
        };
      }, [sessionId, refreshMs, tick]);
      return { ...state, refresh: () => setTick((n) => n + 1) };
    }

    function formatTime(value) {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value ?? '');
      return date.toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
      });
    }

    function groupBySession(entries) {
      const groups = new Map();
      for (const entry of entries) {
        const key = entry.sessionId || '__unknown__';
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            sessionId: entry.sessionId || null,
            title: entry.sessionTitle || null,
            entries: [],
          });
        }
        const group = groups.get(key);
        if (!group.title && entry.sessionTitle) group.title = entry.sessionTitle;
        group.entries.push(entry);
      }
      return [...groups.values()];
    }

    function SkillHistoryPanel() {
      const { entries, root, historyPath, loading, error, refresh } = useHistory(undefined, 0);
      const [query, setQuery] = useState('');
      const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return entries;
        return entries.filter((entry) => [
          entry.skill, entry.sessionTitle, entry.sessionId, entry.action, entry.file, entry.cwd,
        ].some((value) => String(value ?? '').toLowerCase().includes(needle)));
      }, [entries, query]);
      const groups = useMemo(() => groupBySession(filtered), [filtered]);
      const sessionCount = new Set(entries.map((entry) => entry.sessionId || '__unknown__')).size;

      return h('div', { style: styles.root },
        h('div', { style: styles.header },
          h('h2', { style: styles.title }, '技能变更历史'),
          h('span', { style: styles.subtle }, `${entries.length} 次变更 · ${sessionCount} 个会话`),
          h('button', { type: 'button', style: styles.button, onClick: refresh }, loading ? '加载中…' : '刷新'),
          h('input', {
            style: styles.input,
            value: query,
            placeholder: '筛选 skill / 会话 / 文件',
            'aria-label': '筛选技能变更历史',
            onChange: (event) => setQuery(event.target.value),
          }),
        ),
        h('div', { style: styles.subtle },
          '每次 skill_manage 成功写入都会带会话 ID 记录在这里；会话标题取记录时的标题。'),
        error ? h('div', { style: { ...styles.empty, borderStyle: 'solid' } }, `读取失败：${error}`) : null,
        !loading && !error && entries.length === 0
          ? h('div', { style: styles.empty },
              '还没有 skill 变更记录。agent 用 skill_manage 新建或修改 skill 后会出现在这里。')
          : null,
        !loading && entries.length > 0 && filtered.length === 0
          ? h('div', { style: styles.empty }, '没有匹配的记录。')
          : null,
        groups.map((group) => h('section', { key: group.key, style: styles.group },
          h('div', { style: styles.groupHead },
            h('span', { style: styles.groupTitle }, group.title || '未命名会话'),
            group.sessionId
              ? h('span', { style: styles.mono, title: group.sessionId }, group.sessionId)
              : h('span', { style: styles.mono }, '无会话 ID（旧记录）'),
            h('span', { ...styles.subtle, marginLeft: 'auto' }, `${group.entries.length} 次变更`),
          ),
          h('div', { style: styles.tableWrap },
            h('div', { style: { ...styles.grid, ...styles.gridHead, borderTop: 'none' } },
              h('span', null, '动作'),
              h('span', null, 'Skill'),
              h('span', null, '文件'),
              h('span', null, '时间'),
            ),
            group.entries.map((entry, index) => h('div', {
              key: `${entry.at || ''}:${entry.skill || ''}:${index}`,
              style: styles.grid,
            },
              h('span', null, h('span', { style: styles.badge }, ACTION_LABEL[entry.action] || entry.action || '变更')),
              h('span', { style: styles.ellipsis, title: entry.skill || '' }, entry.skill || '—'),
              h('span', { style: { ...styles.ellipsis, ...styles.mono }, title: entry.path || entry.file || '' }, entry.file || '—'),
              h('span', { style: { ...styles.subtle, whiteSpace: 'nowrap' }, title: entry.at || '' }, formatTime(entry.at)),
            )),
          ),
        )),
        h('div', { style: { ...styles.subtle, marginTop: '18px', lineHeight: 1.7 } },
          root ? h('div', null, '技能目录：', h('span', { style: styles.mono }, root)) : null,
          historyPath ? h('div', null, '历史文件：', h('span', { style: styles.mono }, historyPath)) : null,
        ),
      );
    }

    function SkillHint({ sessionId, onOpen }) {
      const { entries, hint } = useHistory(sessionId, 8000);
      const latest = entries[0];
      const text = latest
        ? `技能库 · 本会话变更 ${entries.length} 项 · 最近：${ACTION_LABEL[latest.action] || latest.action} ${latest.skill}`
        : '技能库 · 用 skill_manage 记录可复用流程';
      // The chatbox hint is a user preference (config file `hint`, default off):
      // render nothing until the host confirms it is enabled.
      if (hint !== true) return null;
      return h('button', {
        type: 'button',
        style: styles.hint,
        title: '打开技能变更历史',
        'aria-label': '打开技能变更历史',
        onClick: onOpen,
      }, h('span', { style: styles.hintText }, text));
    }

    function SkillIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z' }),
      h('path', { d: 'M4 20.5A2.5 2.5 0 0 0 6.5 23H19v-5' }),
      h('path', { d: 'M9 8h6M9 12h5' }));
    }

    return {
      inject: ['slots'],
      name: 'dsh-self-improving-skills',
      apply(ctx) {
        let layout;
        ctx.inject?.(['layout'], (scoped) => {
          layout = scoped.layout;
        });
        const openPanel = () => {
          try {
            layout?.selectPanel?.(PANEL_ID);
          } catch {
            // The panel is not registered yet; nothing to open.
          }
        };
        const Hint = (props) => h(SkillHint, { ...props, onOpen: openPanel });

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 4,
          label: () => '技能库',
        }, SkillIcon));
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, SkillHistoryPanel));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'self-improving-skills-hint',
          order: 20,
        }, Hint));
      },
    };
  },
});
