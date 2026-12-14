#!/usr/bin/env node
/**
 * 版本递增脚本（语义化版本纪元，2026-12-14 起）。
 *
 * 真源是 src/lib/app-release.ts：本脚本在 RELEASES 与 CHANGELOG 顶部各插入
 * 新版本条目，并同步 package.json / CHANGELOG.md / VERSION_HISTORY.json。
 * 上传本身走 GitHub Actions workflow「Upload WeChat Mini Program」
 * （见仓库 AGENTS.md 发布流程），本脚本只负责改版本号与记录。
 *
 * Usage:
 *   node scripts/bump-version.js            # patch+1
 *   node scripts/bump-version.js minor      # minor+1
 *   node scripts/bump-version.js major      # major+1
 *   node scripts/bump-version.js "改动说明"  # patch+1，说明作为条目标题
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const releasePath = path.join(root, 'src/lib/app-release.ts');
const pkgPath = path.join(root, 'package.json');
const changelogMdPath = path.join(root, 'CHANGELOG.md');
const historyPath = path.join(root, 'VERSION_HISTORY.json');

const src = fs.readFileSync(releasePath, 'utf8');
const topMatch = /export const CHANGELOG[^\n]*= \[[\s\S]*?version:\s*'(\d+)\.(\d+)\.(\d+)'/.exec(src);
if (!topMatch) {
  console.error('❌ app-release.ts CHANGELOG 顶部不是语义化版本，无法自动递增，请手工处理');
  process.exit(1);
}
const [major, minor, patch] = topMatch.slice(1).map(Number);
const oldVersion = `${major}.${minor}.${patch}`;

let bumpType = 'patch';
let note = 'Update';
const args = process.argv.slice(2);
if (args[0] === 'minor' || args[0] === 'major' || args[0] === 'patch') {
  bumpType = args[0];
  note = args[1] || note;
} else if (args[0]) {
  note = args[0];
}
const newVersion =
  bumpType === 'major'
    ? `${major + 1}.0.0`
    : bumpType === 'minor'
      ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`;
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
const esc = note.replace(/'/g, "\\'");

// 1) app-release.ts：RELEASES + CHANGELOG 顶部插入
let next = src.replace(
  /(export const RELEASES[^\n]*= \[)/,
  `$1\n  { version: '${newVersion}', date: '${today}' },`,
);
next = next.replace(
  /(export const CHANGELOG[^\n]*= \[)/,
  `$1\n  {\n    version: '${newVersion}',\n    date: '${today}',\n    title: '${esc}',\n    items: ['${esc}'],\n  },`,
);
if (next === src) {
  console.error('❌ app-release.ts 插入失败，结构可能已变更');
  process.exit(1);
}
fs.writeFileSync(releasePath, next);

// 2) package.json version 同步（构建期 config 也会自动对齐，这里保持仓库内一致）
const pkgRaw = fs.readFileSync(pkgPath, 'utf8');
fs.writeFileSync(pkgPath, pkgRaw.replace(/("version"\s*:\s*")[^"]+(")/, `$1${newVersion}$2`));

// 3) CHANGELOG.md 镜像：在首个 ## 条目前插入
const md = fs.readFileSync(changelogMdPath, 'utf8');
const entry = `## [${newVersion}] - ${today}\n\n### Changed\n- ${note}\n\n`;
fs.writeFileSync(changelogMdPath, md.replace(/^## \[/m, `${entry}## [`));

// 4) VERSION_HISTORY.json 镜像
let history = [];
try {
  history = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
} catch (e) { /* 损坏则重建 */ }
history.unshift({ version: newVersion, date: today, note, bumpType });
fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + '\n');

console.log(`✅ Version bumped: ${oldVersion} -> ${newVersion}（app-release / package.json / CHANGELOG.md / VERSION_HISTORY 已同步）`);
console.log('下一步：完善 app-release.ts 顶部条目的 items，推送 main 后触发 GitHub Actions 上传 workflow。');
