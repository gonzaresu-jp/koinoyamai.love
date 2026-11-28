"use strict";

/**
 * Node.js v24 標準 `node:sqlite` (DatabaseSync) を既存の `node-sqlite3` 互換 API で提供するラッパー。
 *
 * - 既存のコールバック型コード（db.run / db.get / db.all / db.each / db.exec / db.prepare / db.serialize /
 *   db.configure / db.close / this.lastID / this.changes）をそのまま無改修で動かせる。
 * - 緊急ロールバック安全弁: 環境変数 `USE_LEGACY_SQLITE3=1` を指定すると従来の `sqlite3` パッケージへ切替。
 * - `node:sqlite` の仕様差を吸収:
 *   1) バインド値: `undefined` -> `null`、`boolean` -> `1/0`、非有限数 -> `null`、`Date` -> ISO 文字列
 *   2) 戻り値の行: `Object.create(null)` 相当を通常のプレーンオブジェクト `{ ...row }` へ正規化
 *   3) コールバック未指定エラー: 例外でプロセスを落とさず `console.error` に記録（db-guard 相当）
 *   4) コンストラクタのコールバック: `queueMicrotask` で非同期通知（`const db = new Database(..., () => db.close())` 互換）
 *   5) コールバック呼び出しは `try / catch` の外側で行い、コールバック内例外による二重コールバックを防止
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
      this._finalized = false;
      try {
        if (compatDb._openError) throw compatDb._openError;
        if (!compatDb._db) throw new Error("Database is closed");
        this._stmt = compatDb._db.prepare(sql);
      } catch (err) {
        this._prepareErr = err;
      }
    }

    _ensureStmt() {
      if (this._prepareErr) throw this._prepareErr;
      if (this._finalized || !this._stmt) throw new Error("Statement is finalized");
      return this._stmt;
    }

    run(...args) {
      const { bindArgs, cb } = parseArgs(args);
      let ctx;
      try {
        const res = this._ensureStmt().run(...bindArgs);
        ctx = {
          lastID: res && res.lastInsertRowid != null ? Number(res.lastInsertRowid) : 0,
          changes: res && res.changes != null ? Number(res.changes) : 0,
        };
      } catch (err) {
        reportErr("stmt.run", err, cb);
        return this;
      }
      if (typeof cb === "function") cb.call(ctx, null);
      return this;
    }

    get(...args) {
      const { bindArgs, cb } = parseArgs(args);
      let row;
      try {
        const raw = this._ensureStmt().get(...bindArgs);
        row = raw === undefined ? undefined : normalizeRow(raw);
      } catch (err) {
        reportErr("stmt.get", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null, row);
      return this;
    }

    all(...args) {
      const { bindArgs, cb } = parseArgs(args);
      let rows;
      try {
        rows = this._ensureStmt().all(...bindArgs).map(normalizeRow);
      } catch (err) {
        reportErr("stmt.all", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null, rows);
      return this;
    }

    finalize(cb = undefined) {
      this._finalized = true;
      this._stmt = null;
      if (typeof cb === "function") cb(null);
      return this;
    }
  }

  class CompatDatabase {
    constructor(filename, modeOrCb = undefined, maybeCb = undefined) {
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
      const validVal = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
      if (option === "busyTimeout" && this._db && validVal && Number.isFinite(Number(value))) {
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

    on(..._args) { return this; }
    once(..._args) { return this; }
    off(..._args) { return this; }
    removeListener(..._args) { return this; }

    _ensureOpen() {
      if (this._openError) throw this._openError;
      if (this._closed || !this._db) throw new Error("Database is closed");
      return this._db;
    }

    run(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      let ctx;
      try {
        const db = this._ensureOpen();
        const res = db.prepare(sql).run(...bindArgs);
        ctx = {
          lastID: res && res.lastInsertRowid != null ? Number(res.lastInsertRowid) : 0,
          changes: res && res.changes != null ? Number(res.changes) : 0,
        };
      } catch (err) {
        reportErr("run", err, cb);
        return this;
      }
      if (typeof cb === "function") cb.call(ctx, null);
      return this;
    }

    get(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      let row;
      try {
        const db = this._ensureOpen();
        const raw = db.prepare(sql).get(...bindArgs);
        row = raw === undefined ? undefined : normalizeRow(raw);
      } catch (err) {
        reportErr("get", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null, row);
      return this;
    }

    all(sql, ...args) {
      const { bindArgs, cb } = parseArgs(args);
      let rows;
      try {
        const db = this._ensureOpen();
        rows = db.prepare(sql).all(...bindArgs).map(normalizeRow);
      } catch (err) {
        reportErr("all", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null, rows);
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
      let rows;
      try {
        const db = this._ensureOpen();
        rows = db.prepare(sql).all(...bindArgs).map(normalizeRow);
      } catch (err) {
        reportErr("each", err, doneCb || rowCb);
        return this;
      }
      if (typeof rowCb === "function") {
        for (const r of rows) rowCb(null, r);
      }
      if (typeof doneCb === "function") doneCb(null, rows.length);
      return this;
    }

    exec(sql, cb = undefined) {
      try {
        const db = this._ensureOpen();
        db.exec(sql);
      } catch (err) {
        reportErr("exec", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null);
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

    close(cb = undefined) {
      try {
        if (!this._closed && this._db) {
          this._db.close();
        }
        this._closed = true;
        this._db = null;
      } catch (err) {
        reportErr("close", err, cb);
        return this;
      }
      if (typeof cb === "function") cb(null);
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
