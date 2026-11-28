"use strict";

/**
 * Node.js v24 標準 `node:sqlite` (DatabaseSync) を既存の `node-sqlite3` 互換 API で提供するラッパー。
 *
 * - 既存のコールバック型コード（db.run / db.get / db.all / db.each / db.exec / db.prepare / db.serialize /
 *   db.configure / db.close / this.lastID / this.changes）をそのまま無改修で動かせる。
 * - 緊急ロールバック安全弁: 環境変数 `USE_LEGACY_SQLITE3=1` を指定すると従来の `sqlite3` パッケージへ切替。
 * - `node:sqlite` の仕様差を吸収:
 *   1) バインド値: `undefined` -> `null`、`boolean` -> `1/0`、非有限数 -> `null`
 *   2) 戻り値の行: `Object.create(null)` 相当を通常のプレーンオブジェクト `{ ...row }` へ正規化
 *   3) コールバック未指定エラー: 例外でプロセスを落とさず `console.error` に記録（db-guard 相当）
 *   4) コンストラクタのコールバック: `queueMicrotask` で非同期通知（`const db = new Database(..., () => db.close())` 互換）
 */

if (process.env.USE_LEGACY_SQLITE3 === "1") {
  module.exports = require("sqlite3");
} else {
  const { DatabaseSync } = require("node:sqlite");

  const OPEN_READONLY = 1;
  const OPEN_READWRITE = 2;
  const OPEN_CREATE = 4;

  function normalizeParam(v) {
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (v instanceof Date) return v.toISOString();
    return v;
  }

  function normalizeRow(row) {
    if (!row || typeof row !== "object") return row;
    return { ...row };
  }

  function isPlainParamObject(v) {
    if (!v || typeof v !== "object") return false;
    if (Array.isArray(v) || Buffer.isBuffer(v) || ArrayBuffer.isView(v) || v instanceof Date) return false;
    return true;
  }

  /**
   * node-sqlite3 の可変長引数 (sql, [params...], [cb]) を { bindArgs, cb } に分解する。
   * bindArgs は stmt.run(...bindArgs) へそのまま渡せる配列（位置パラメータ配列または名前付きオブジェクト1要素）。
   */
  function parseArgs(args) {
    let cb = null;
    let rest = args;
    if (rest.length > 0 && typeof rest[rest.length - 1] === "function") {
      cb = rest[rest.length - 1];
      rest = rest.slice(0, -1);
    }
    if (rest.length === 0) return { bindArgs: [], cb };
    if (rest.length === 1) {
      const single = rest[0];
      if (Array.isArray(single)) return { bindArgs: single.map(normalizeParam), cb };
      if (isPlainParamObject(single)) {
        const obj = {};
        for (const [k, v] of Object.entries(single)) obj[k] = normalizeParam(v);
        return { bindArgs: [obj], cb };
      }
      if (single === undefined) return { bindArgs: [], cb };
      return { bindArgs: [normalizeParam(single)], cb };
    }
    return { bindArgs: rest.map(normalizeParam), cb };
  }

  function reportErr(method, err, cb) {
    if (typeof cb === "function") {
      cb(err);
    } else {
      console.error(`[db:node:sqlite] ${method} error:`, err && err.message ? err.message : err);
    }
  }

  class CompatStatement {
    constructor(compatDb, sql) {
      this._compatDb = compatDb;
      this._sql = sql;
      this._stmt = null;
      this._prepareErr = null;
      try {
        if (compatDb._openError) throw compatDb._openError;
        if (!compatDb._db) throw new Error("Database is closed");
        this._stmt = compatDb._db.prepare(sql);
      } catch (err) {
        this._prepareErr = err;
      }
    }

    run(...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        if (this._prepareErr) throw this._prepareErr;
        const res = this._stmt.run(...bindArgs);
        const ctx = {
          lastID: res && res.lastInsertRowid != null ? Number(res.lastInsertRowid) : 0,
          changes: res && res.changes != null ? Number(res.changes) : 0,
        };
        if (typeof cb === "function") cb.call(ctx, null);
      } catch (err) {
        reportErr("stmt.run", err, cb);
      }
      return this;
    }

    get(...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        if (this._prepareErr) throw this._prepareErr;
        const row = this._stmt.get(...bindArgs);
        if (typeof cb === "function") cb(null, row === undefined ? undefined : normalizeRow(row));
      } catch (err) {
        reportErr("stmt.get", err, cb);
      }
      return this;
    }

    all(...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        if (this._prepareErr) throw this._prepareErr;
        const rows = this._stmt.all(...bindArgs).map(normalizeRow);
        if (typeof cb === "function") cb(null, rows);
      } catch (err) {
        reportErr("stmt.all", err, cb);
      }
      return this;
    }

    finalize(cb) {
      this._stmt = null;
      if (typeof cb === "function") cb(null);
      return this;
    }
  }

  class CompatDatabase {
    constructor(filename, modeOrCb, maybeCb) {
      let mode = OPEN_READWRITE | OPEN_CREATE;
      let cb = null;
      if (typeof modeOrCb === "function") {
        cb = modeOrCb;
      } else {
        if (typeof modeOrCb === "number") mode = modeOrCb;
        if (typeof maybeCb === "function") cb = maybeCb;
      }

      this._filename = filename;
      this._db = null;
      this._openError = null;
      this._closed = false;

      const readOnly = (mode & OPEN_READONLY) !== 0 && (mode & OPEN_READWRITE) === 0;
      try {
        this._db = new DatabaseSync(filename, { readOnly, timeout: 5000 });
        if (typeof cb === "function") queueMicrotask(() => cb(null));
      } catch (err) {
        this._openError = err;
        if (typeof cb === "function") {
          queueMicrotask(() => cb(err));
        } else {
          console.error(`[db:node:sqlite] open error (${filename}):`, err.message);
        }
      }
    }

    /** 必要に応じてネイティブの DatabaseSync へアクセス可能にする */
    get native() {
      return this._db;
    }

    configure(option, value) {
      if (option === "busyTimeout" && this._db && Number.isFinite(Number(value))) {
        const ms = Math.max(0, Math.floor(Number(value)));
        try { this._db.exec(`PRAGMA busy_timeout = ${ms}`); } catch (err) {
          console.error("[db:node:sqlite] busyTimeout err:", err.message);
        }
      }
      return this;
    }

    serialize(fn) {
      if (typeof fn === "function") fn();
      return this;
    }

    parallelize(fn) {
      if (typeof fn === "function") fn();
      return this;
    }

    on() { return this; }
    once() { return this; }
    off() { return this; }
    removeListener() { return this; }

    _ensureOpen() {
      if (this._openError) throw this._openError;
      if (this._closed || !this._db) throw new Error("Database is closed");
      return this._db;
    }

    run(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        const db = this._ensureOpen();
        const stmt = db.prepare(sql);
        const res = stmt.run(...bindArgs);
        const ctx = {
          lastID: res && res.lastInsertRowid != null ? Number(res.lastInsertRowid) : 0,
          changes: res && res.changes != null ? Number(res.changes) : 0,
        };
        if (typeof cb === "function") cb.call(ctx, null);
      } catch (err) {
        reportErr("run", err, cb);
      }
      return this;
    }

    get(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        const db = this._ensureOpen();
        const stmt = db.prepare(sql);
        const row = stmt.get(...bindArgs);
        if (typeof cb === "function") cb(null, row === undefined ? undefined : normalizeRow(row));
      } catch (err) {
        reportErr("get", err, cb);
      }
      return this;
    }

    all(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      try {
        const db = this._ensureOpen();
        const stmt = db.prepare(sql);
        const rows = stmt.all(...bindArgs).map(normalizeRow);
        if (typeof cb === "function") cb(null, rows);
      } catch (err) {
        reportErr("all", err, cb);
      }
      return this;
    }

    each(sql, ...args) {
      let doneCb = null;
      let rest = args;
      if (rest.length >= 2 && typeof rest[rest.length - 1] === "function" && typeof rest[rest.length - 2] === "function") {
        doneCb = rest[rest.length - 1];
        rest = rest.slice(0, -1);
      }
      const { bindArgs, cb: rowCb } = parseArgs(rest);
      try {
        const db = this._ensureOpen();
        const rows = db.prepare(sql).all(...bindArgs).map(normalizeRow);
        if (typeof rowCb === "function") {
          for (const r of rows) rowCb(null, r);
        }
        if (typeof doneCb === "function") doneCb(null, rows.length);
      } catch (err) {
        reportErr("each", err, doneCb || rowCb);
      }
      return this;
    }

    exec(sql, cb) {
      try {
        const db = this._ensureOpen();
        db.exec(sql);
        if (typeof cb === "function") cb(null);
      } catch (err) {
        reportErr("exec", err, cb);
      }
      return this;
    }

    prepare(sql, ...args) {
      const { cb } = parseArgs(args);
      const stmt = new CompatStatement(this, sql);
      if (stmt._prepareErr) {
        reportErr("prepare", stmt._prepareErr, cb);
      } else if (typeof cb === "function") {
        cb(null);
      }
      return stmt;
    }

    close(cb) {
      try {
        if (!this._closed && this._db) {
          this._db.close();
        }
        this._closed = true;
        this._db = null;
        if (typeof cb === "function") cb(null);
      } catch (err) {
        reportErr("close", err, cb);
      }
      return this;
    }
  }

  const compat = {
    Database: CompatDatabase,
    Statement: CompatStatement,
    OPEN_READONLY,
    OPEN_READWRITE,
    OPEN_CREATE,
    DRIVER: "node:sqlite",
    verbose() { return compat; },
  };

  module.exports = compat;
}
