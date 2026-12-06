#!/usr/bin/env node
/**
 * 禁用不可靠的公共搜索渠道
 * 运行：node scripts/disable-unreliable-channels.mjs
 */

import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';

const dbPath = resolve(process.cwd(), 'data/miyin.db');
const legacyDbPath = resolve(process.cwd(), 'data/yingchao.db');
const actualDbPath = existsSync(dbPath) || !existsSync(legacyDbPath) ? dbPath : legacyDbPath;
const db = new Database(actualDbPath);

const unreliableChannels = [
  'zhuyun-default',      // 竹云盘搜 - SafeLine 人机校验
  'yunso-default',       // 小云搜索 - 公共接口不稳定
  'panws-default',       // 盘万搜 - HTML 解析脆弱
  'quarkpanso-default',  // QuarkPanSo - 60s/次频控
  'l9-default',          // L9 网盘搜索 - 公共节点限流
];

console.log('🔍 检查当前渠道状态...\n');

const stmt = db.prepare('SELECT id, name, enabled FROM channels WHERE id IN (?,?,?,?,?)');
const rows = stmt.all(...unreliableChannels);

if (rows.length === 0) {
  console.log('✅ 数据库中没有这些渠道，无需操作');
  process.exit(0);
}

console.log('当前状态：');
rows.forEach(r => console.log(`  ${r.enabled ? '✅' : '❌'} ${r.name} (${r.id})`));

const update = db.prepare('UPDATE channels SET enabled = 0, updated_at = ? WHERE id = ?');
const now = Math.floor(Date.now() / 1000);

const tx = db.transaction(() => {
  unreliableChannels.forEach(id => {
    update.run(now, id);
  });
});

tx();

console.log('\n✅ 已禁用以下渠道：');
unreliableChannels.forEach(id => console.log(`  ❌ ${id}`));

console.log('\n💡 如需恢复，在设置页 → 渠道管理 中手动启用即可');