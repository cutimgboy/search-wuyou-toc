#!/usr/bin/env node
// npm version 的 `version` 生命周期钩子:在 package.json 版本号 bump 之后、git commit 之前运行。
// 作用:在 public/toc-app/changelog.json 顶部插入本次版本的骨架条目(版本号 + 当天日期 + 占位),
// 你随后只需把占位换成真实更新内容。该文件会被钩子里的 `git add` 并入同一个版本提交。
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const changelogPath = path.join(root, 'public', 'toc-app', 'changelog.json');

// `version` 钩子运行时 npm_package_version 已是新版本号;回退到 package.json 以便手动/测试调用。
function resolveVersion() {
  if (process.env.npm_package_version) return process.env.npm_package_version;
  return require(path.join(root, 'package.json')).version;
}

function todayLocalDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function main() {
  const version = resolveVersion();
  if (!version) {
    console.error('[stamp-changelog] 无法解析版本号,跳过');
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(changelogPath, 'utf8'));
  } catch (_error) {
    data = { releases: [] };
  }
  if (!Array.isArray(data.releases)) data.releases = [];

  if (data.releases.some((r) => r && r.version === version)) {
    console.log(`[stamp-changelog] ${version} 已存在于 changelog.json,跳过(直接编辑其 items 即可)`);
    return;
  }

  data.releases.unshift({
    version,
    date: todayLocalDate(),
    items: ['（待填写本次更新内容)']
  });

  fs.writeFileSync(changelogPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  console.log(`[stamp-changelog] 已在 changelog.json 顶部插入 ${version} 骨架,请把占位换成真实更新内容`);
}

main();
