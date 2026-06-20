const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function normalizeSqliteDatabasePath(input) {
  const value = String(input || '').trim();
  if (!value) {
    throw new Error('SQLite database URL/path is required');
  }
  if (value === 'sqlite::memory:' || value === ':memory:') {
    return ':memory:';
  }
  if (value.startsWith('sqlite:///')) {
    return decodeURIComponent(value.slice('sqlite://'.length));
  }
  if (value.startsWith('sqlite://')) {
    return decodeURIComponent(value.slice('sqlite://'.length));
  }
  if (value.startsWith('sqlite:')) {
    return decodeURIComponent(value.slice('sqlite:'.length));
  }
  return value;
}

function isSqliteUrl(value) {
  return typeof value === 'string'
    && (value === ':memory:' || value.startsWith('sqlite:') || value.endsWith('.db') || value.endsWith('.sqlite'));
}

function isSqlitePool(value) {
  return value instanceof SqlitePool || value?.db?.constructor?.name === 'DatabaseSync';
}

function createSqlitePool(databaseUrl, options = {}) {
  return new SqlitePool(databaseUrl, options);
}

class SqlitePool {
  constructor(databaseUrl, options = {}) {
    this.databasePath = normalizeSqliteDatabasePath(databaseUrl);
    // node:sqlite 的 DatabaseSync 只建库文件、不建父目录;父目录缺失会报
    // ERR_SQLITE_ERROR(unable to open database file)。这里对非 :memory: 路径
    // 自动建父目录,使裸跑 toc:server / 测试 / 任意直连无需先手动 mkdir data/。
    if (this.databasePath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(this.databasePath);
    this.closed = false;

    this.db.exec('pragma foreign_keys = on');
    if (this.databasePath !== ':memory:' && options.wal !== false) {
      this.db.exec('pragma journal_mode = wal');
      this.db.exec('pragma synchronous = normal');
    }
  }

  async query(sql, params = []) {
    this._assertOpen();
    const text = String(sql || '').trim();
    if (!text) {
      return { rows: [], rowCount: 0 };
    }

    const normalized = normalizeQuery(text, params);
    const statement = this.db.prepare(normalized.sql);
    if (returnsRows(normalized.sql)) {
      return {
        rows: statement.all(...normalized.params).map(toPlainRow),
        rowCount: 0
      };
    }

    const result = statement.run(...normalized.params);
    return {
      rows: [],
      rowCount: Number(result.changes || 0),
      lastInsertRowid: result.lastInsertRowid
    };
  }

  async exec(sql) {
    this._assertOpen();
    this.db.exec(String(sql || ''));
    return { rows: [], rowCount: 0 };
  }

  async end() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  _assertOpen() {
    if (this.closed) {
      throw new Error('SQLite pool is already closed');
    }
  }
}

function normalizeQuery(sql, params = []) {
  const normalizedParams = [];
  const normalizedSql = sql.replace(/\$(\d+)/g, (_match, indexText) => {
    const index = Number(indexText) - 1;
    normalizedParams.push(normalizeParam(params[index]));
    return '?';
  });
  return {
    sql: normalizedSql,
    params: normalizedParams.length > 0
      ? normalizedParams
      : params.map(normalizeParam)
  };
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (Array.isArray(value) || (value && typeof value === 'object')) {
    return JSON.stringify(value);
  }
  return value;
}

function returnsRows(sql) {
  return /^(select|with|pragma)\b/i.test(sql) || /\breturning\b/i.test(sql);
}

function toPlainRow(row) {
  return Object.assign({}, row);
}

function resolveDefaultTocSqliteUrl(rootDir) {
  return `sqlite:${path.join(rootDir, 'data', 'search-boss-toc.sqlite')}`;
}

module.exports = {
  SqlitePool,
  createSqlitePool,
  isSqliteUrl,
  isSqlitePool,
  normalizeSqliteDatabasePath,
  resolveDefaultTocSqliteUrl,
  // 纯方言翻译原语(导出供 golden 单测固化 PG→SQLite 行为契约)
  normalizeQuery,
  normalizeParam,
  returnsRows,
  toPlainRow
};
