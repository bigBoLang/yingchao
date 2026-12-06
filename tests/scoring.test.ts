import './helpers/env.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isOtherPart, normalizeText, titleMatchScore } from '../server/channels/shared.js';

/**
 * 标题相关度是检索质量的核心：
 * - 片名命中要得高分
 * - 续集（流浪地球 → 流浪地球2）、不同季要降权
 * - 年份不符要降权，但标题没写年份时不能误杀
 * - 画质词（4K / 1080p / 2160p）不能被当成序号
 */

function score(query: string, title: string, year?: string): number {
  return titleMatchScore(query, title, year);
}

test('片名命中得高分', () => {
  assert.equal(score('流浪地球', '流浪地球'), 1);
  assert.equal(score('流浪地球', '流浪地球 2019 1080p 蓝光'), 1);
  assert.equal(score('流浪地球', '流浪地球 2160p HDR'), 1);
  assert.equal(score('奥本海默', '奥本海默 2023 4K 中字'), 1);
  assert.equal(score('奥本海默', '奥本海 默'), 1);
});

test('续集与不同季被降权到过滤线以下', () => {
  // 默认的入库阈值是 0.3，续集必须低于它才会被过滤掉。
  assert.ok(score('流浪地球', '流浪地球2 4K HDR', '2019') < 0.3);
  assert.ok(score('流浪地球', '流浪地球2 (2023) 4K', '2019') < 0.3);
  assert.ok(score('流浪地球', '《流浪地球2 1合集典藏版》【蓝光】', '2019') < 0.3);
  assert.ok(score('沙丘', '沙丘2', '2021') < 0.3);
  assert.ok(score('庆余年', '庆余年 第二季 4K', '2019') < 0.3);
  assert.ok(score('庆余年', '庆余年 第2季 4K', '2019') < 0.3);
});

test('百家讲坛是连续栏目，不把后续季当续作过滤', () => {
  assert.ok(score('百家讲坛', '百家讲坛 第二季') >= 0.9);
  assert.ok(score('百家讲坛', '百家讲坛 第2季') >= 0.9);
  assert.ok(score('百家讲坛', '百家讲坛 第十季') >= 0.9);
  assert.ok(score('百家讲坛', '百家讲坛 2024 高清', '2001') >= 0.3);
  assert.ok(score('庆余年', '庆余年 第二季') < 0.3);
});

test('剧集集数不会被当成续集', () => {
  assert.ok(score('庆余年', '庆余年 更新至12集', '2019') >= 0.9);
  assert.ok(score('庆余年', '庆余年 第12集', '2019') >= 0.9);
});

test('画质词不会被当成序号', () => {
  assert.ok(score('流浪地球', '流浪地球 4K', '2019') >= 0.9);
  assert.ok(score('流浪地球', '流浪地球 1080p', '2019') >= 0.9);
  assert.ok(score('流浪地球', '流浪地球 2160p', '2019') >= 0.9);
});

test('查询自带序号时不误判', () => {
  assert.equal(score('流浪地球2', '流浪地球2 4K HDR', '2023'), 1);
  assert.equal(score('流浪地球3(上)', '流浪地球3 上 4K', '2027'), 1);
  // 年份里的 2 不能被当成「第 2 部」命中。
  assert.ok(score('流浪地球2', '流浪地球 2019 4K', '2023') < 0.3);
});

test('年份不符时降权，但没写年份不受影响', () => {
  assert.ok(score('流浪地球', '流浪地球 飞跃2020特别版 4K', '2019') < 0.8);
  assert.equal(score('流浪地球', '流浪地球 4K', '2019'), 1);
});

test('无关标题得 0 分', () => {
  assert.equal(score('流浪地球', '沙丘 2160p', '2019'), 0);
  assert.equal(score('', '沙丘'), 0);
  assert.equal(score('流浪地球', ''), 0);
});

test('isOtherPart 只认片名开头的序号/第 N 部', () => {
  assert.equal(isOtherPart('流浪地球', '流浪地球2'), true);
  assert.equal(isOtherPart('流浪地球', '流浪地球 2'), true);
  assert.equal(isOtherPart('流浪地球', '《流浪地球2 1合集》'), true);
  assert.equal(isOtherPart('流浪地球', '流浪地球 (2019)'), false);
  assert.equal(isOtherPart('流浪地球', '流浪地球 1080p'), false);
  assert.equal(isOtherPart('流浪地球', '流浪地球 4K'), false);
  assert.equal(isOtherPart('沙丘2', '沙丘2'), false, '查询自带序号时不判断');
  assert.equal(isOtherPart('沙丘', '沙丘救世主'), false, '片名后不是数字');
});

test('normalizeText 去掉空白与标点', () => {
  assert.equal(normalizeText(' 流浪 地球 · 4K '), '流浪地球4k');
  assert.equal(normalizeText('流浪·地球：2019（重映）'), '流浪地球2019重映');
  assert.equal(normalizeText(''), '');
});
