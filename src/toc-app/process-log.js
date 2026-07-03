const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
const DEFAULT_BACKUPS = 3;

const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

function ensureParentDirSync(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function rotateLogFileSync(logPath, {
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  backups = DEFAULT_BACKUPS
} = {}) {
  if (!logPath || backups <= 0) return;
  ensureParentDirSync(logPath);
  let stat = null;
  try {
    stat = fs.statSync(logPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!stat || stat.size < maxBytes) return;

  for (let i = backups - 1; i >= 1; i -= 1) {
    const from = `${logPath}.${i}`;
    const to = `${logPath}.${i + 1}`;
    try { fs.renameSync(from, to); } catch (_) { /* ignore missing backups */ }
  }
  try { fs.renameSync(logPath, `${logPath}.1`); } catch (_) { /* ignore */ }
}

function normalizeChunk(chunk, encoding) {
  if (chunk == null) return '';
  if (Buffer.isBuffer(chunk)) return chunk.toString(typeof encoding === 'string' ? encoding : 'utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8');
  return String(chunk);
}

function prefixChunk(channel, chunk, encoding) {
  const text = normalizeChunk(chunk, encoding);
  if (!text) return '';
  const prefix = `[${new Date().toISOString()}] [${channel}] `;
  const normalized = text.replace(/\r\n/g, '\n');
  const endsWithNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (endsWithNewline) lines.pop();
  const body = lines.map((line) => `${prefix}${line}`).join('\n');
  return endsWithNewline ? `${body}\n` : body;
}

function createFileLogWriter({
  logPath,
  title = 'toc log',
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  backups = DEFAULT_BACKUPS
} = {}) {
  if (!logPath) {
    return {
      logPath: '',
      write: () => {},
      close: () => {}
    };
  }

  rotateLogFileSync(logPath, { maxBytes, backups });
  const stream = fs.createWriteStream(logPath, { flags: 'a' });
  let closed = false;
  stream.write(`\n===== ${title} start ${new Date().toISOString()} pid=${process.pid} =====\n`);

  return {
    logPath,
    write(channel, chunk, encoding) {
      if (closed || !stream.writable) return;
      const text = prefixChunk(channel, chunk, encoding);
      if (text) stream.write(text);
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        stream.write(`===== ${title} end ${new Date().toISOString()} pid=${process.pid} =====\n`);
        stream.end();
      } catch (_) { /* ignore */ }
    }
  };
}

function installProcessLogTee({
  logPath,
  title = 'toc electron main',
  enabled = true
} = {}) {
  if (!enabled || !logPath) {
    return { logPath: '', close: () => {} };
  }

  const writer = createFileLogWriter({ logPath, title });
  const previousStdoutWrite = process.stdout.write;
  const previousStderrWrite = process.stderr.write;

  const writeStdout = function writeStdout(chunk, encoding, callback) {
    writer.write('stdout', chunk, typeof encoding === 'string' ? encoding : undefined);
    return previousStdoutWrite.apply(this, arguments);
  };

  const writeStderr = function writeStderr(chunk, encoding, callback) {
    writer.write('stderr', chunk, typeof encoding === 'string' ? encoding : undefined);
    return previousStderrWrite.apply(this, arguments);
  };

  process.stdout.write = writeStdout;
  process.stderr.write = writeStderr;

  return {
    logPath,
    close() {
      if (process.stdout.write === writeStdout) process.stdout.write = previousStdoutWrite;
      if (process.stderr.write === writeStderr) process.stderr.write = previousStderrWrite;
      writer.close();
    }
  };
}

function pipeChildProcessLogs({
  child,
  logPath,
  title = 'toc backend',
  mirrorStdout = true,
  mirrorStderr = true
} = {}) {
  const writer = createFileLogWriter({ logPath, title });

  if (child?.stdout && typeof child.stdout.on === 'function') {
    child.stdout.on('data', (chunk) => {
      writer.write('stdout', chunk);
      if (mirrorStdout) originalStdoutWrite(chunk);
    });
  }
  if (child?.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      writer.write('stderr', chunk);
      if (mirrorStderr) originalStderrWrite(chunk);
    });
  }
  child?.on?.('error', (error) => {
    writer.write('event', `process error: ${error.message}\n`);
  });
  child?.on?.('exit', (code, signal) => {
    writer.write('event', `process exit code=${code} signal=${signal || ''}\n`);
    writer.close();
  });

  return writer;
}

module.exports = {
  DEFAULT_MAX_LOG_BYTES,
  createFileLogWriter,
  installProcessLogTee,
  pipeChildProcessLogs,
  rotateLogFileSync
};
