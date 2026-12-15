#!/usr/bin/env node
/**
 * WXSS 产物守门：扫描 dist 全部 .wxss，拦截微信 WXSS 解析器不支持的语法。
 *
 * 背景：2.4.0 升 tailwind 4.3.5 后产物含 `page:not(#\#)` 特异性 hack，
 * 微信上传报 `app-origin.wxss: unexpected \` 直接拒绝（2.4.1 已回退锁定
 * tailwind 4.1.18）。构建绿 ≠ WXSS 合法，故构建后必须过本守门再上传。
 *
 * 检测项（均为 WXSS 不支持、且当前产物零命中的语法）：
 * - `:not(#`：tailwind 4.3 特异性 hack（:not(#\#)）
 * - 选择器反斜杠转义（\# \. \: \/ \[ 等）：WXSS 选择器不支持 CSS 转义，
 *   tailwind 任意值类名在 web 端靠转义，weapp 产物应已被 weapp-tw 改写
 * - `:has(` / `:is(` / `:where(`：WXSS 不支持的伪类函数
 * 字符串字面量（content:"..." 等）内的反斜杠不算，先剥离字符串再查转义。
 *
 * 用法：node scripts/check-wxss.mjs [distDir]（默认 dist）
 * dist 不存在 → exit 1（守门不能静默放行）；命中 → 打印文件/位置/片段 exit 1。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const distDir = process.argv[2] || 'dist';

if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
  console.error(`[check-wxss] ✗ ${distDir} 不存在：请先构建 weapp 再跑守门`);
  process.exit(1);
}

function collectWxss(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) collectWxss(p, out);
    else if (name.endsWith('.wxss')) out.push(p);
  }
  return out;
}

const RULES = [
  { name: ':not(# 特异性 hack', re: /:not\(#/g },
  { name: ':has() 伪类', re: /:has\(/g },
  { name: ':is() 伪类', re: /:is\(/g },
  { name: ':where() 伪类', re: /:where\(/g },
  // 反斜杠转义：剥离字符串字面量后查，避免 content:"\201C" 类误报
  { name: '选择器反斜杠转义', re: /\\[#.:/[\]()%!,]/g, stripStrings: true },
];

const files = collectWxss(distDir);
if (files.length === 0) {
  console.error(`[check-wxss] ✗ ${distDir} 下无 .wxss 文件，构建产物异常`);
  process.exit(1);
}

let hits = 0;
for (const file of files) {
  const raw = readFileSync(file, 'utf8');
  const noStrings = raw.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, (m) => ' '.repeat(m.length));
  for (const rule of RULES) {
    const text = rule.stripStrings ? noStrings : raw;
    for (const m of text.matchAll(rule.re)) {
      hits += 1;
      const at = m.index;
      const snippet = raw.slice(Math.max(0, at - 40), at + 40).replace(/\n/g, ' ');
      console.error(
        `[check-wxss] ✗ ${relative(process.cwd(), file)} @${at} ${rule.name}: …${snippet}…`,
      );
      if (hits >= 20) {
        console.error('[check-wxss] 命中过多，仅显示前 20 处');
        process.exit(1);
      }
    }
  }
}

if (hits > 0) {
  console.error(`[check-wxss] ✗ 共 ${hits} 处 WXSS 不兼容语法，禁止上传`);
  process.exit(1);
}
console.log(`[check-wxss] ✓ ${files.length} 个 wxss 文件无不兼容语法`);
