import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { chunkSizeFor, joinChunks, splitIntoChunks } from './chunking.js'

const SYSTEM_DBS = new Set(['mysql', 'information_schema', 'performance_schema', 'sys'])

/** Every database this plugin owns on a shared server starts with this. */
export const REMOTE_PREFIX = 'dshkb_'

/** The database-name fragment that keeps two accounts on one server apart. */
export function accountScope(user) {
  const clean = String(user || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24)
  return clean || 'user'
}

/** Databases for this account: dshkb_<account>_<library>. */
export function remotePrefixFor(user) {
  return `${REMOTE_PREFIX}${accountScope(user)}_`
}

function ident(name) {
  if (!/^[a-z0-9_-]{1,64}$/i.test(String(name))) throw new Error(`invalid identifier: ${name}`)
  return `\`${name}\``
}

/**
 * Minimal MariaDB / MySQL remote used by the sync engine.
 * mysql2 ships with the plugin, so no separate driver install is needed.
 */
export function createMysqlRemote(options) {
  const {
    host,
    port = 3306,
    user,
    password,
    tls = false,
    prefix = 'dsh_kb_',
    connectTimeout = 8000,
    database,
  } = options ?? {}

  let connectionPromise = null
  // Tests (and embedders) can hand in their own connection object.
  const injected = options?.driver

  async function connection() {
    if (!connectionPromise) {
      connectionPromise = (async () => {
        if (injected) return injected
        const require = createRequire(import.meta.url)
        const mysql = require('mysql2/promise')
        return mysql.createConnection({
          host,
          port,
          user,
          password,
          database: database || undefined,
          ssl: tls ? { rejectUnauthorized: false } : undefined,
          connectTimeout,
          charset: 'utf8mb4_unicode_ci',
        })
      })()
    }
    return connectionPromise
  }

  async function close() {
    if (!connectionPromise) return
    try {
      const conn = await connectionPromise
      await conn.end()
    } finally {
      connectionPromise = null
    }
  }

  async function listDatabases() {
    const conn = await connection()
    const [rows] = await conn.query('SHOW DATABASES')
    return rows
      .map((row) => Object.values(row)[0])
      .filter((name) => !SYSTEM_DBS.has(String(name).toLowerCase()))
  }

  async function createDatabase(name) {
    const conn = await connection()
    await conn.query(`CREATE DATABASE IF NOT EXISTS ${ident(name)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
    return name
  }

  /** Rows already in a remote library; 0 when the tables are not there yet. */
  async function countKnowledge(db) {
    const conn = await connection()
    try {
      const [rows] = await conn.query(`SELECT COUNT(*) AS n FROM ${ident(db)}.${ident(`${prefix}knowledge`)}`)
      const row = (rows && rows[0]) || {}
      return Number(row.n ?? Object.values(row)[0]) || 0
    } catch {
      return 0
    }
  }

  async function ensureSchema(db) {
    const conn = await connection()
    await conn.query(`USE ${ident(db)}`)
    const k = ident(`${prefix}knowledge`)
    const r = ident(`${prefix}revisions`)
    const t = ident(`${prefix}tombstones`)
    const c = ident(`${prefix}catalog`)
    const m = ident(`${prefix}meta`)
    await conn.query(`CREATE TABLE IF NOT EXISTS ${k} (
      id VARCHAR(64) PRIMARY KEY,
      title TEXT NOT NULL,
      body MEDIUMTEXT NOT NULL,
      tags VARCHAR(1024) NOT NULL DEFAULT '',
      tier VARCHAR(16) NOT NULL DEFAULT 'tentative',
      sensitivity VARCHAR(16) NOT NULL DEFAULT 'safe',
      version INT NOT NULL DEFAULT 1,
      hash VARCHAR(64) NOT NULL DEFAULT '',
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      operated_at DATETIME(3) NULL,
      deleted TINYINT NOT NULL DEFAULT 0,
      INDEX updated_at (updated_at)
    )`)
    await conn.query(`CREATE TABLE IF NOT EXISTS ${r} (
      knowledge_id VARCHAR(64) NOT NULL,
      version INT NOT NULL,
      title TEXT NOT NULL,
      body MEDIUMTEXT NOT NULL,
      tags VARCHAR(1024) NOT NULL DEFAULT '',
      updated_at DATETIME(3) NOT NULL,
      reason VARCHAR(32) NOT NULL DEFAULT '',
      PRIMARY KEY (knowledge_id, version)
    )`)
    await conn.query(`CREATE TABLE IF NOT EXISTS ${t} (
      id VARCHAR(64) PRIMARY KEY,
      deleted_at DATETIME(3) NOT NULL,
      deleted_by VARCHAR(64) NOT NULL DEFAULT '',
      operated_at DATETIME(3) NULL
    )`)
    await conn.query(`CREATE TABLE IF NOT EXISTS ${c} (
      table_name VARCHAR(64) PRIMARY KEY,
      title VARCHAR(255) NOT NULL DEFAULT '',
      description TEXT NOT NULL,
      kind VARCHAR(16) NOT NULL DEFAULT 'base',
      columns_json TEXT NOT NULL,
      created_at DATETIME(3) NOT NULL
    )`)
    await conn.query(`CREATE TABLE IF NOT EXISTS ${m} (
      name VARCHAR(64) PRIMARY KEY,
      value TEXT NOT NULL
    )`)
    // Stamp which library this database holds, so a renamed or copied database
    // is refused instead of silently mixing two libraries' rows.
    await conn.query(`INSERT INTO ${m}(name, value) VALUES ('library', ?)
      ON DUPLICATE KEY UPDATE value = VALUES(value)`, [db])
    await conn.query(`CREATE TABLE IF NOT EXISTS ${ident(`${prefix}attachments`)} (
      id VARCHAR(64) PRIMARY KEY,
      knowledge_id VARCHAR(64) NOT NULL,
      name VARCHAR(255) NOT NULL DEFAULT '',
      bytes INT NOT NULL DEFAULT 0,
      sha256 VARCHAR(64) NOT NULL DEFAULT '',
      content LONGBLOB NULL,
      updated_at DATETIME(3) NOT NULL,
      deleted TINYINT NOT NULL DEFAULT 0,
      part INT NOT NULL DEFAULT 0,
      next_part INT NULL,
      INDEX updated_at (updated_at)
    )`)
    // A remote created by an older build has the table without the chain columns.
    const table = `${prefix}attachments`
    for (const [column, ddl] of [
      ['part', 'part INT NOT NULL DEFAULT 0'],
      ['next_part', 'next_part INT NULL'],
    ]) {
      const [info] = await conn.query(
        'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        [table, column],
      )
      const count = Number((info && info[0] && (info[0].n ?? Object.values(info[0])[0])) || 0)
      if (!count) await conn.query(`ALTER TABLE ${ident(table)} ADD COLUMN ${ddl}`)
    }
    for (const [columnTable, column] of [
      [`${prefix}knowledge`, 'operated_at'],
      [`${prefix}tombstones`, 'operated_at'],
    ]) {
      const [info] = await conn.query(
        'SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
        [columnTable, column],
      )
      const count = Number((info && info[0] && (info[0].n ?? Object.values(info[0])[0])) || 0)
      if (!count) await conn.query(`ALTER TABLE ${ident(columnTable)} ADD COLUMN ${column} DATETIME(3) NULL`)
    }
    // Rows written before the operation clock existed fall back to the times
    // they already had, so the new cursor can still see them.
    try {
      await conn.query(`UPDATE ${ident(`${prefix}knowledge`)} SET operated_at = updated_at WHERE operated_at IS NULL`)
      await conn.query(`UPDATE ${ident(`${prefix}tombstones`)} SET operated_at = deleted_at WHERE operated_at IS NULL`)
    } catch {
      /* a fresh server has no rows yet */
    }
  }

  /** The server's per-packet cap, read once per connection. */
  let maxPacket = 0
  async function maxAllowedPacket(conn) {
    if (maxPacket) return maxPacket
    try {
      const [rows] = await conn.query("SHOW VARIABLES LIKE 'max_allowed_packet'")
      const row = (rows && rows[0]) || {}
      maxPacket = Number(row.Value ?? row.value ?? 0) || 0
    } catch {
      maxPacket = 0
    }
    return maxPacket
  }

  /**
   * Write one attachment: the head row keeps the metadata and, when the file
   * fits in a single piece, the content. Larger files leave the head as a
   * placeholder pointing at part 1, and every part points at the next one, so
   * a reader walks the chain to rebuild the file.
   */
  async function writeAttachment(conn, file, chunkSize) {
    const table = ident(`${prefix}attachments`)
    const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content ?? '')
    const parts = splitIntoChunks(content, chunkSize)
    const multi = parts.length > 1
    const at = new Date(file.updatedAt || Date.now())
    // Clear leftovers from an interrupted earlier attempt.
    await conn.query(`DELETE FROM ${table} WHERE id = ? OR id LIKE ?`, [file.id, `${file.id}#%`])
    await conn.query(
      `INSERT INTO ${table}(id, knowledge_id, name, bytes, sha256, content, updated_at, deleted, part, next_part)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
      [
        file.id,
        file.knowledgeId,
        file.name || '',
        Number(file.bytes) || content.length,
        file.sha256 || '',
        multi ? null : content,
        at,
        multi ? 1 : null,
      ],
    )
    if (!multi) return
    for (let index = 0; index < parts.length; index += 1) {
      const part = index + 1
      const next = part < parts.length ? part + 1 : null
      await conn.query(
        `INSERT INTO ${table}(id, knowledge_id, name, bytes, sha256, content, updated_at, deleted, part, next_part)
         VALUES (?, ?, '', ?, '', ?, ?, 0, ?, ?)`,
        [`${file.id}#${part}`, file.knowledgeId, parts[index].length, parts[index], at, part, next],
      )
    }
  }

  /** Follow the head → part 1 → part 2 chain and return one complete buffer. */
  async function readAttachment(conn, head) {
    const table = ident(`${prefix}attachments`)
    if (head.nextPart === null || head.nextPart === undefined) return head.content ? Buffer.from(head.content) : Buffer.alloc(0)
    const pieces = []
    let part = Number(head.nextPart)
    let guard = 0
    while (part !== null && part !== undefined && guard < 10000) {
      const [rows] = await conn.query(`SELECT content, next_part AS nextPart FROM ${table} WHERE id = ?`, [`${head.id}#${part}`])
      const row = rows && rows[0]
      if (!row) throw new Error(`attachment ${head.id} is missing part ${part}`)
      pieces.push(row.content)
      part = row.nextPart === null || row.nextPart === undefined ? null : Number(row.nextPart)
      guard += 1
    }
    return joinChunks(pieces)
  }


  async function pull(db, sinceIso = '') {
    const conn = await connection()
    let marker = null
    try {
      const [meta] = await conn.query(`SELECT value FROM ${ident(db)}.${ident(`${prefix}meta`)} WHERE name = 'library'`)
      marker = meta && meta[0] ? String(meta[0].value) : null
    } catch {
      marker = null
    }
    if (marker && marker !== db) {
      throw new Error(`远程库 ${db} 里的数据属于 ${marker}，已跳过`)
    }
    await conn.query(`USE ${ident(db)}`)
    const [rows] = sinceIso
      ? await conn.query(`SELECT id, title, body, tags, tier, sensitivity, version, hash, created_at AS createdAt, updated_at AS updatedAt, operated_at AS operatedAt FROM ${ident(`${prefix}knowledge`)} WHERE COALESCE(operated_at, updated_at) > ?`, [new Date(sinceIso)])
      : await conn.query(`SELECT id, title, body, tags, tier, sensitivity, version, hash, created_at AS createdAt, updated_at AS updatedAt, operated_at AS operatedAt FROM ${ident(`${prefix}knowledge`)}`)
    const [stones] = sinceIso
      ? await conn.query(`SELECT id, deleted_at AS deletedAt, operated_at AS operatedAt FROM ${ident(`${prefix}tombstones`)} WHERE COALESCE(operated_at, deleted_at) > ?`, [new Date(sinceIso)])
      : await conn.query(`SELECT id, deleted_at AS deletedAt, operated_at AS operatedAt FROM ${ident(`${prefix}tombstones`)}`)
    let attachments = []
    try {
      const table = ident(`${prefix}attachments`)
      const headSql = `SELECT id, knowledge_id AS knowledgeId, name, bytes, sha256, content,
                        updated_at AS updatedAt, deleted, part, next_part AS nextPart
                 FROM ${table} WHERE part = 0`
      const [heads] = sinceIso
        ? await conn.query(`${headSql} AND updated_at > ?`, [new Date(sinceIso)])
        : await conn.query(headSql)
      for (const row of heads) {
        const deleted = Number(row.deleted) === 1
        let content = null
        if (!deleted) {
          try {
            content = await readAttachment(conn, row)
          } catch {
            // A broken chain is skipped rather than failing the whole sync.
            continue
          }
          if (row.sha256) {
            const digest = createHash('sha256').update(content).digest('hex')
            if (digest !== row.sha256) continue
          }
        }
        attachments.push({
          id: row.id,
          knowledgeId: row.knowledgeId,
          name: row.name,
          bytes: Number(row.bytes) || (content ? content.length : 0),
          sha256: row.sha256,
          content: deleted ? null : content,
          updatedAt: new Date(row.updatedAt).toISOString(),
          deleted,
        })
      }
    } catch {
      /* a remote created before attachments existed simply has none */
    }
    return {
      knowledge: rows.map((row) => ({
        ...row,
        createdAt: new Date(row.createdAt).toISOString(),
        updatedAt: new Date(row.updatedAt).toISOString(),
        operatedAt: row.operatedAt ? new Date(row.operatedAt).toISOString() : new Date(row.updatedAt).toISOString(),
      })),
      tombstones: stones.map((row) => ({
        id: row.id,
        deletedAt: new Date(row.deletedAt).toISOString(),
        operatedAt: row.operatedAt ? new Date(row.operatedAt).toISOString() : new Date(row.deletedAt).toISOString(),
      })),
      attachments,
    }
  }

  async function push(db, changes) {
    const conn = await connection()
    await conn.query(`USE ${ident(db)}`)
    let pushed = 0
    for (const row of changes.knowledge ?? []) {
      await conn.query(
        `INSERT INTO ${ident(`${prefix}knowledge`)}(id, title, body, tags, tier, sensitivity, version, hash, created_at, updated_at, operated_at, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE title = VALUES(title), body = VALUES(body), tags = VALUES(tags), tier = VALUES(tier),
           sensitivity = VALUES(sensitivity), version = VALUES(version), hash = VALUES(hash), updated_at = VALUES(updated_at),
           operated_at = VALUES(operated_at)`,
        [
          row.id,
          row.title,
          row.body,
          row.tags,
          row.tier,
          row.sensitivity,
          row.version,
          row.hash,
          new Date(row.createdAt),
          new Date(row.updatedAt),
          new Date(row.operatedAt || row.updatedAt),
          0,
        ],
      )
      pushed += 1
    }
    for (const stone of changes.tombstones ?? []) {
      await conn.query(
        `INSERT INTO ${ident(`${prefix}tombstones`)}(id, deleted_at, deleted_by, operated_at) VALUES (?, ?, 'local', ?)
         ON DUPLICATE KEY UPDATE deleted_at = VALUES(deleted_at), operated_at = VALUES(operated_at)`,
        [stone.id, new Date(stone.deletedAt), new Date(stone.operatedAt || stone.deletedAt)],
      )
      await conn.query(`UPDATE ${ident(`${prefix}knowledge`)} SET deleted = 1 WHERE id = ?`, [stone.id])
    }
    let filesPushed = 0
    const files = changes.attachments ?? []
    if (files.length) {
      const chunkSize = chunkSizeFor(await maxAllowedPacket(conn))
      for (const file of files) {
        await writeAttachment(conn, file, chunkSize)
        filesPushed += 1
      }
    }
    return { pushed, attachments: filesPushed }
  }

  return { listDatabases, createDatabase, ensureSchema, countKnowledge, pull, push, close }
}
