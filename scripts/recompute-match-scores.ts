#!/usr/bin/env node
/**
 * 用当前的标题匹配规则重算已缓存资源的 match_score。
 *
 * 旧版本里「片名命中即 1 分」，导致《流浪地球2》这类续集和正片同分，
 * 排序时混在一起。规则改进后需要把历史数据重算一遍，否则老条目仍然按旧分数排序。
 *
 * 用法：
 *   npx tsx scripts/recompute-match-scores.ts                 # 默认数据库
 *   npx tsx scripts/recompute-match-scores.ts /path/to.db
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { titleMatchScore } from '../server/channels/shared.js';

const newDbPath = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'miyin',
  'data',
  'miyin.db',
);
const legacyDbPath = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'yingchao',
  'data',
  'yingchao.db',
);
const dbPath =
  process.argv[2] ||
  (fs.existsSync(newDbPath) || !fs.existsSync(legacyDbPath) ? newDbPath : legacyDbPath);

const db = new Database(dbPath);

const rows = db
  .prepare(
    `SELECT r.id, r.title, r.match_score, s.title AS subject_title, s.year AS subject_year
     FROM resources r JOIN subjects s ON s.id = r.subject_id
     WHERE r.subject_id IS NOT NULL`,
  )
  .all() as Array<{
  id: string;
  title: string;
  match_score: number;
  subject_title: string;
  subject_year: string;
}>;

const update = db.prepare('UPDATE resources SET match_score = ? WHERE id = ?');
const apply = db.transaction((items: typeof rows) => {
  let changed = 0;
  for (const row of items) {
    const score = Math.round(titleMatchScore(row.subject_title, row.title, row.subject_year) * 1000) / 1000;
    if (Math.abs(score - row.match_score) > 0.0005) {
      update.run(score, row.id);
      changed += 1;
    }
  }
  return changed;
});

const changed = apply(rows);
console.log(`共 ${rows.length} 条资源，重算后更新 ${changed} 条（${dbPath}）`);
const low = db
  .prepare("SELECT COUNT(*) AS c FROM resources WHERE subject_id IS NOT NULL AND match_score < 0.3")
  .get() as { c: number };
console.log(`其中相关度低于 0.3 的 ${low.c} 条，会排在列表末尾。`);
db.close();
