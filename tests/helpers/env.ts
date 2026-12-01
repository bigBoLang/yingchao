/**
 * 测试环境准备：必须在导入任何会加载 config/db 的模块之前执行。
 *
 * 影巢的服务端模块在导入时就会打开 SQLite 并可能初始化数据，
 * 所以测试统一指向一个临时数据目录，避免碰到真实的
 * `~/Library/Application Support/yingchao/data`。
 *
 * 用法：在测试文件的第一行 import 这个模块：
 *   import { tempDataDir } from './helpers/env.js';
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yingchao-test-'));
process.env.DATA_DIR = dir;
// 测试不启动常驻服务，也不允许拉起 PanSou 进程。
process.env.PANSOU_AUTOSTART = 'false';
process.env.SCHEDULER_ENABLED = 'false';

export const tempDataDir = dir;

// node:test 退出时清理临时目录（WAL/SHM 也一起删）。
process.on('exit', () => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响测试结果
  }
});
