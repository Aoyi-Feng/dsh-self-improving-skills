#!/usr/bin/env node
// Curator CLI for dsh-self-improving-skills. Operates on the flat DSH skill
// library (default ~/.dsh/skills) and its .usage.json / .archive/ sidecars.

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SkillCurator } from '../src/curator.js';
import { listSkillNames } from '../src/skills.js';

function expand(path) {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return resolve(path);
}

function usage() {
  console.log(`Usage: dsh-skills [--root DIR] <command> [args]

Commands:
  list                       List skill records and archive state
  show <skill>               Show one skill's record
  lock <skill> | unlock <skill>
  pin <skill> | unpin <skill>
  archive <skill> [reason]   Move a skill into .archive/ (refuses pinned/essential)
  restore <skill>            Restore an archived skill to the flat library
  usage <skill>              Show usage counters
  archive-list               List archived skill directories

Environment: DSH_SKILLS_DIR overrides the skills root.
`);
}

const argv = process.argv.slice(2);
let root = expand(process.env.DSH_SKILLS_DIR || join(homedir(), '.dsh', 'skills'));
if (argv[0] === '--root') {
  root = expand(argv[1] || '');
  argv.splice(0, 2);
}
const [command, name, ...rest] = argv;
if (!command || command === '--help' || command === '-h') {
  usage();
  process.exit(command ? 0 : 2);
}

const curator = new SkillCurator({ root });
await curator.init();

function row(name, record) {
  const flags = [record.pinned ? 'pinned' : '', record.locked ? 'locked' : '', record.state]
    .filter(Boolean)
    .join(',');
  return `${name}\t${flags}\tcreated_by=${record.created_by ?? '-'}\tuses=${record.use_count}\tpatches=${record.patch_count}\tcategory=${record.category ?? '-'}`;
}

try {
  switch (command) {
    case 'list': {
      const active = await listSkillNames(root);
      const records = await curator.listRecords();
      const archived = await curator.listArchived();
      const names = [...new Set([...active, ...archived, ...Object.keys(records)])].sort();
      for (const item of names) console.log(row(item, records[item] ?? { state: active.includes(item) ? 'active' : 'archived', use_count: 0, patch_count: 0 }));
      break;
    }
    case 'show':
    case 'usage': {
      if (!name) throw new Error(`${command} requires a skill name`);
      console.log(JSON.stringify(await curator.getRecord(name), null, 2));
      break;
    }
    case 'lock':
    case 'unlock':
    case 'pin':
    case 'unpin': {
      if (!name) throw new Error(`${command} requires a skill name`);
      if (command === 'lock' || command === 'unlock') await curator.setLocked(name, command === 'lock');
      else await curator.setPinned(name, command === 'pin');
      console.log(`${name}: ${command}ned`);
      break;
    }
    case 'archive': {
      if (!name) throw new Error('archive requires a skill name');
      await curator.assertNotPinnedDelete(name);
      await curator.assertNotLocked(name, 'archive');
      const dest = await curator.archive(name, rest.join(' ') || 'cli');
      console.log(`archived ${name} -> ${dest}`);
      break;
    }
    case 'restore': {
      if (!name) throw new Error('restore requires a skill name');
      console.log(`restored ${name} -> ${await curator.restore(name)}`);
      break;
    }
    case 'archive-list': {
      for (const item of await curator.listArchived()) console.log(item);
      break;
    }
    default:
      usage();
      process.exit(2);
  }
} catch (error) {
  console.error(`dsh-skills: ${error?.message ?? error}`);
  process.exit(1);
}
