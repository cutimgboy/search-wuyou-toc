#!/usr/bin/env node
'use strict';

// 清理 tmp/diag/ 目录里超过 N 天的诊断截图。
//
// 用法：
//   node scripts/cleanup-diag-screenshots.js              # 清 14 天前的
//   node scripts/cleanup-diag-screenshots.js --days 7     # 自定义保留天数
//   node scripts/cleanup-diag-screenshots.js --dry-run    # 只打印不删
//
// 推荐 cron：每天凌晨 3 点
//   0 3 * * * cd /path/to/search-boss && node scripts/cleanup-diag-screenshots.js >> /var/log/search-boss-cleanup.log 2>&1

const fs = require('node:fs/promises');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIAG_DIR = path.resolve(PROJECT_ROOT, 'tmp', 'diag');

function parseArgs(argv) {
  const opts = { days: 14, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--days' || arg === '-d') {
      const v = Number(argv[i + 1]);
      if (Number.isFinite(v) && v > 0) opts.days = v;
      i += 1;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: cleanup-diag-screenshots.js [--days N] [--dry-run]');
      process.exit(0);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cutoff = Date.now() - opts.days * 24 * 60 * 60 * 1000;

  let entries;
  try {
    entries = await fs.readdir(DIAG_DIR);
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.log(`[cleanup] ${DIAG_DIR} 不存在，跳过`);
      return;
    }
    throw err;
  }

  let scanned = 0;
  let removed = 0;
  let kept = 0;
  let bytesRemoved = 0;

  for (const name of entries) {
    if (!/\.(jpe?g|png)$/i.test(name)) continue;
    const fullPath = path.join(DIAG_DIR, name);
    let stat;
    try {
      stat = await fs.stat(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    scanned += 1;

    if (stat.mtimeMs < cutoff) {
      if (opts.dryRun) {
        console.log(`[cleanup] [dry-run] would delete ${fullPath} (mtime=${new Date(stat.mtimeMs).toISOString()}, ${stat.size}B)`);
      } else {
        try {
          await fs.unlink(fullPath);
          bytesRemoved += stat.size;
          removed += 1;
        } catch (err) {
          console.warn(`[cleanup] failed to delete ${fullPath}: ${err.message}`);
        }
      }
    } else {
      kept += 1;
    }
  }

  console.log(`[cleanup] dir=${DIAG_DIR} cutoffDays=${opts.days} scanned=${scanned} removed=${removed} kept=${kept} bytesFreed=${bytesRemoved} dryRun=${opts.dryRun}`);
}

main().catch((err) => {
  console.error(`[cleanup] error: ${err.stack || err.message}`);
  process.exit(1);
});
