#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { LicenseServerService } = require('../src/services/license-server-service');

const DEFAULT_STORE = path.resolve(__dirname, '../license-server/activation-codes.json');

function usage() {
  console.log(`
search-boss 在线激活码管理工具

用法:
  node scripts/license-server-cli.js <命令> [参数]

命令:
  issue --customer <名称> [选项]       创建短激活码
  list [--store <路径>]              列出激活码记录
  revoke --code <激活码> [选项]      吊销激活码
  activate --code <激活码> --fingerprint <指纹> [选项]
                                     本地模拟激活并签发 license.key 内容

通用选项:
  --store <路径>                     激活码存储 JSON (默认: license-server/activation-codes.json)
  --json                             输出 JSON，便于自动化

issue 选项:
  --customer <名称>                  客户名称 (必填)
  --code <激活码>                    指定激活码 (默认自动生成 SB-ACT-*)
  --expires <日期>                   授权过期时间 YYYY-MM-DD 或 ISO (默认 365 天)
  --max-hr <数量>                    最大 HR 账号数 (默认不限)
  --features <列表>                  功能列表，逗号分隔
  --activation-limit <数量>          可激活机器数 (默认 1)

activate 选项:
  --private-key-file <路径>          授权签名私钥 (也可用 LICENSE_SERVER_PRIVATE_KEY_FILE)
`);
}

function parseArgs(args) {
  const opts = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--store' && args[i + 1]) opts.store = args[++i];
    else if (arg === '--customer' && args[i + 1]) opts.customer = args[++i];
    else if (arg === '--code' && args[i + 1]) opts.code = args[++i];
    else if (arg === '--expires' && args[i + 1]) opts.expires = args[++i];
    else if (arg === '--max-hr' && args[i + 1]) opts.maxHr = Number(args[++i]);
    else if (arg === '--features' && args[i + 1]) opts.features = args[++i];
    else if (arg === '--activation-limit' && args[i + 1]) opts.activationLimit = Number(args[++i]);
    else if (arg === '--fingerprint' && args[i + 1]) opts.fingerprint = args[++i];
    else if (arg === '--private-key-file' && args[i + 1]) opts.privateKeyFile = args[++i];
    else if (arg === '--reason' && args[i + 1]) opts.reason = args[++i];
    else opts._.push(arg);
  }
  return opts;
}

function createService(opts, { needsPrivateKey = false } = {}) {
  return new LicenseServerService({
    storePath: path.resolve(opts.store || process.env.LICENSE_SERVER_STORE_FILE || DEFAULT_STORE),
    privateKeyFile: needsPrivateKey ? opts.privateKeyFile : null,
    privateKey: needsPrivateKey ? process.env.LICENSE_SERVER_PRIVATE_KEY : 'unused-for-code-management'
  });
}

function print(opts, payload, human) {
  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(human(payload));
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const opts = parseArgs(rest);

  if (!command || command === 'help' || command === '--help') {
    usage();
    return;
  }

  if (command === 'issue') {
    const service = createService(opts);
    const code = service.createCode({
      customerName: opts.customer,
      code: opts.code,
      expiresAt: opts.expires,
      maxHrAccounts: opts.maxHr,
      features: opts.features,
      activationLimit: opts.activationLimit
    });
    print(opts, { code }, ({ code: record }) => [
      '激活码已创建:',
      `  激活码: ${record.code}`,
      `  客户: ${record.customerName}`,
      `  过期: ${record.expiresAt}`,
      `  激活上限: ${record.activationLimit}`
    ].join('\n'));
    return;
  }

  if (command === 'list') {
    const service = createService(opts);
    const codes = service.listCodes();
    print(opts, { codes }, ({ codes: records }) => records.length
      ? records.map((record) => `${record.code}\t${record.customerName}\t${record.revoked ? 'revoked' : 'active'}\t${record.activations.length}/${record.activationLimit}`).join('\n')
      : '暂无激活码');
    return;
  }

  if (command === 'revoke') {
    const service = createService(opts);
    const result = service.revokeCode(opts.code, { reason: opts.reason });
    if (!result.ok) {
      throw new Error(result.error);
    }
    print(opts, result, ({ code }) => `激活码已吊销: ${code.code}`);
    return;
  }

  if (command === 'activate') {
    const service = createService(opts, { needsPrivateKey: true });
    const result = service.activate({
      activationCode: opts.code,
      fingerprint: opts.fingerprint,
      productVersion: 'license-server-cli'
    });
    if (!result.ok) {
      throw new Error(result.error);
    }
    print(opts, result, ({ license }) => license);
    return;
  }

  usage();
  process.exitCode = 1;
}

try {
  main();
} catch (err) {
  console.error(`错误: ${err.message}`);
  process.exit(1);
}
