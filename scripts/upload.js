#!/usr/bin/env node
/**
 * ⚠️ 已废弃（2026-12-14）：本地上传路线停用。
 *
 * 原因：旧脚本构建时不带 selfhost env（会打出连旧后端的包），且版本号
 * 只改 package.json，与 src/lib/app-release.ts 真源脱节。
 *
 * 现行发版流程（见仓库 AGENTS.md「发布流程」）：
 *   1. node scripts/bump-version.js "本轮要点"   # 递增语义化版本并同步记录
 *   2. 推送 main
 *   3. GitHub Actions 触发 workflow「Upload WeChat Mini Program」，
 *      version 填新版本号，下载 preview-qr artifact 扫码验收
 */
console.error('❌ scripts/upload.js 已废弃：请按 AGENTS.md 发布流程走 GitHub Actions 上传 workflow。');
process.exit(1);
