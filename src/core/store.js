import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { loadSettingsFile, saveSettingsFile } from './settings-file.js'
import { ARCHIVE_EXTENSION, decodeArchive, encodeArchive } from './archive-format.js'
import { LIB_SCHEMA, META_SCHEMA } from './schema.js'
import {
  DEFAULT_ROOT,
  MAIN_LIBRARY,
  attachmentDir,
  ensureDirs,
  backupDir,
  libFile,
  validateLibraryName,
} from './paths.js'

const MAX_BODY = 32 * 1024

/** Matches one keyword against the three searchable columns. */
const TITLE_BODY_TAGS_LIKE = '(k.title LIKE ? OR k.body LIKE ? OR k.tags LIKE ?)'

/** LIKE arguments for one keyword, matching the three columns above. */
function likeParams(token) {
  const like = `%${token}%`
  return [like, like, like]
}

/**
 * Split a query into keywords. Agents pass a whole question as `query`, so
 * the spaces and punctuation between Chinese terms have to become separate
 * keywords — a single quoted phrase matches nothing unless the words happen
 * to be adjacent. Single CJK characters carry no signal on their own and are
 * dropped from a multi-keyword query.
 */
export function queryTokens(term) {
  const raw = String(term ?? '').trim()
  const parts = raw
    .split(/[\s,，、;；|/\\]+/)
    .map((part) => part.replace(/^["'“”‘’()（）[\]{}]+|["'“”‘’()（）[\]{}]+$/g, '').trim())
    .filter(Boolean)
  const tokens = parts.filter((part) => (parts.length > 1 ? part.length > 1 : true))
  // "a b c" filters down to nothing; searching the raw text beats listing
  // every entry as a match.
  if (!tokens.length) return raw ? [raw] : []
  return Array.from(new Set(tokens)).slice(0, 8)
}

function now() {
  return new Date().toISOString()
}

const created_at = now

export function contentHash(title, body, tags) {
  const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n').trim()
  const tagList = norm(tags)
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
    .sort()
    .join(',')
  return createHash('sha256').update(`${norm(title)}\n${norm(body)}\n${tagList}`).digest('hex')
}

export class KnowledgeStore {
  constructor({ root = DEFAULT_ROOT, home = homedir() } = {}) {
    this.root = root
    this.home = home
    this.meta = null
    this.libs = new Map()
    this.chain = Promise.resolve()
    this.settingsFile = null
    this.settings = { version: 1, connections: {}, libraries: {}, settings: {} }
  }

  /** Serialize every write so concurrent sessions cannot interleave. */
  run(fn) {
    const next = this.chain.then(fn, fn)
    this.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async init() {
    return this.run(() => {
      ensureDirs(this.root)
      if (!this.meta) {
        this.meta = new DatabaseSync(join(this.root, 'dsh-kb-meta.db'))
        this.meta.exec(META_SCHEMA)
        const columns = this.meta.prepare("PRAGMA table_info('kb_turn')").all().map((c) => c.name)
        if (!columns.includes('message_id')) {
          this.meta.exec("ALTER TABLE kb_turn ADD COLUMN message_id TEXT NOT NULL DEFAULT ''")
        }
        if (!columns.includes('updated_ids')) {
          this.meta.exec("ALTER TABLE kb_turn ADD COLUMN updated_ids TEXT NOT NULL DEFAULT '[]'")
        }
        if (!columns.includes('states')) {
          this.meta.exec("ALTER TABLE kb_turn ADD COLUMN states TEXT NOT NULL DEFAULT '{}'")
        }
        const connColumns = this.meta.prepare("PRAGMA table_info('kb_connection')").all().map((c) => c.name)
        if (!connColumns.includes('push_attachments')) {
          this.meta.exec('ALTER TABLE kb_connection ADD COLUMN push_attachments INTEGER NOT NULL DEFAULT 1')
        }
        if (!connColumns.includes('password')) {
          this.meta.exec("ALTER TABLE kb_connection ADD COLUMN password TEXT NOT NULL DEFAULT ''")
        }
      }
      this.#loadSettings()
      this.#migrateLegacySettings()
      this.#migrateConnectionConfig()
      const exists = this.meta.prepare('SELECT name FROM kb_library WHERE name = ?').get(MAIN_LIBRARY)
      if (!exists) {
        this.meta
          .prepare(
            'INSERT INTO kb_library(name, kind, created_by, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(MAIN_LIBRARY, 'main', 'plugin', now())
      }
      this.#openLib(MAIN_LIBRARY)
      this.pruneEmptyLibraries()
      this.pruneQueue()
      this.convertLegacyBackups()
      this.#sweepLibraryFiles()
      return this
    })
  }

  /**
   * Read the settings file fresh, apply a change and write it back. The
   * running process may not be the only writer (a plugin reload leaves an
   * older instance alive for a moment), and rewriting from stale memory is
   * how a saved password disappeared on the next start.
   */
  #mergeSettings(mutator) {
    const loaded = loadSettingsFile(this.home)
    const data = loaded.data
    mutator(data)
    this.settings = saveSettingsFile(loaded.file, data)
    return this.settings
  }

  #loadSettings() {
    const loaded = loadSettingsFile(this.home)
    this.settingsFile = loaded.file
    this.settings = loaded.data
    if (loaded.created) this.#persistSettings()
  }

  #persistSettings() {
    this.settings = saveSettingsFile(this.settingsFile, this.settings)
  }

  /**
   * Old builds kept the settings in kb_setting and the connection password in
   * a kb_connection column, and the one before that in the host credential
   * file. Move both into ~/.dsh/dsh-knowledge-manager.json and clear the old
   * copies so there is exactly one place left.
   */
  #migrateLegacySettings() {
    // One-shot: the old copies are read on the first start after the update,
    // then a marker in the file stops every later start from looking again.
    if (this.settings.migration?.legacySettingsDone) return
    try {
      const rows = this.meta.prepare('SELECT key, value FROM kb_setting').all()
      for (const row of rows) {
        if (Object.prototype.hasOwnProperty.call(this.settings.settings, row.key)) continue
        try {
          this.settings.settings[row.key] = JSON.parse(row.value)
        } catch {
          this.settings.settings[row.key] = row.value
        }
      }
      if (rows.length) this.meta.exec('DELETE FROM kb_setting')
    } catch {
      /* an older database without kb_setting */
    }
    try {
      const conns = this.meta.prepare("SELECT id, password FROM kb_connection WHERE password <> ''").all()
      for (const row of conns) {
        const entry = { ...(this.settings.connections[row.id] || {}) }
        if (!entry.password) entry.password = row.password
        this.settings.connections[row.id] = entry
      }
      if (conns.length) this.meta.exec("UPDATE kb_connection SET password = ''")
    } catch {
      /* no legacy password column */
    }
    this.settings.migration = {
      ...(this.settings.migration || {}),
      legacySettingsDone: true,
      at: new Date().toISOString(),
    }
    this.#persistSettings()
  }

  /** Move kb_connection rows (address + status) into the settings file, once. */
  #migrateConnectionConfig() {
    if (this.settings.migration?.connectionsInFile) return
    try {
      const rows = this.meta.prepare('SELECT * FROM kb_connection').all()
      for (const row of rows) {
        const entry = { ...(this.settings.connections[row.id] || {}) }
        entry.host = entry.host ?? row.host
        entry.port = entry.port ?? (Number(row.port) || 3306)
        entry.user = entry.user ?? row.user
        entry.tls = entry.tls ?? Boolean(row.tls)
        entry.pushAttachments = entry.pushAttachments ?? row.push_attachments !== 0
        entry.createdAt = entry.createdAt ?? row.created_at
        entry.lastSyncAt = entry.lastSyncAt ?? row.last_sync_at
        entry.lastError = entry.lastError ?? row.last_error
        if (!entry.password && row.password) entry.password = row.password
        this.settings.connections[row.id] = entry
      }
      if (rows.length) this.meta.exec('DELETE FROM kb_connection')
    } catch {
      /* no legacy table */
    }
    this.settings.migration = {
      ...(this.settings.migration || {}),
      connectionsInFile: true,
      connectionsAt: new Date().toISOString(),
    }
    this.#persistSettings()
  }

  #openLib(name) {
    const cached = this.libs.get(name)
    if (cached) return cached
    const file = libFile(this.root, name)
    mkdirSync(join(this.root, 'libraries'), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec(LIB_SCHEMA)
    // Upgrade older libraries: add the operation clock and backfill it from
    // updated_at so existing rows keep a sane sync cursor.
    const columns = db.prepare("PRAGMA table_info('knowledge')").all().map((c) => c.name)
    if (!columns.includes('operated_at')) {
      db.exec("ALTER TABLE knowledge ADD COLUMN operated_at TEXT NOT NULL DEFAULT ''")
      db.exec('UPDATE knowledge SET operated_at = updated_at WHERE operated_at = \'\'')
    } else {
      db.exec("UPDATE knowledge SET operated_at = updated_at WHERE operated_at = ''")
    }
    db.exec('CREATE INDEX IF NOT EXISTS knowledge_operated ON knowledge(operated_at)')
    const tcolumns = db.prepare("PRAGMA table_info('tombstones')").all().map((c) => c.name)
    if (!tcolumns.includes('operated_at')) {
      db.exec("ALTER TABLE tombstones ADD COLUMN operated_at TEXT NOT NULL DEFAULT ''")
      db.exec('UPDATE tombstones SET operated_at = deleted_at WHERE operated_at = \'\'')
    } else {
      db.exec("UPDATE tombstones SET operated_at = deleted_at WHERE operated_at = ''")
    }
    this.libs.set(name, db)
    return db
  }

  /**
   * Open a known library on first touch. Only the main library is opened at
   * init; every other row in kb_library was created by an earlier session, so
   * reading it must not fail with "library not open" (that used to blank the
   * turn card and every cross-library query after a restart).
   */
  #lib(name) {
    validateLibraryName(name)
    const db = this.libs.get(name)
    if (db) return db
    const known = this.meta ? this.meta.prepare('SELECT name FROM kb_library WHERE name = ?').get(name) : null
    if (known) return this.#openLib(name)
    throw new Error(`library not open: ${name}`)
  }

  // ------------------------------------------------------------------ libraries

  async ensureLibrary(name, { kind = 'remote', originHost = '', remoteDb = '', createdBy = 'plugin' } = {}) {
    validateLibraryName(name, kind === 'main' ? 'main' : kind === 'agent' ? 'agent' : undefined)
    return this.run(() => {
      const known = this.meta.prepare('SELECT name FROM kb_library WHERE name = ?').get(name)
      if (!known) {
        this.meta
          .prepare(
            `INSERT INTO kb_library(name, kind, origin_host, remote_db, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(name, kind, originHost, remoteDb, createdBy, now())
        this.#openLib(name)
        this.meta
          .prepare(
            `INSERT OR IGNORE INTO kb_global_entry(library, table_name, title, description, created_at)
             VALUES (?, 'knowledge', '知识条目', '标准知识点表', ?)`,
          )
          .run(name, now())
        this.meta
          .prepare(
            `INSERT OR IGNORE INTO kb_global_entry(library, table_name, title, description, created_at)
             VALUES (?, '_catalog', '本库目录', '本库表登记', ?)`,
          )
          .run(name, now())
      }
      this.#openLib(name)
      return this.getLibrary(name)
    })
  }

  getLibrary(name) {
    const row = this.meta
      .prepare(
        `SELECT name, kind, origin_host AS originHost, remote_db AS remoteDb, created_by AS createdBy,
                readonly, syncable, created_at AS createdAt
         FROM kb_library WHERE name = ?`,
      )
      .get(name)
    return row ?? null
  }

  listLibraries() {
    return this.meta
      .prepare(
        `SELECT name, kind, origin_host AS originHost, remote_db AS remoteDb, created_by AS createdBy,
                readonly, syncable, created_at AS createdAt
         FROM kb_library ORDER BY kind = 'main' DESC, name`,
      )
      .all()
  }

  // ------------------------------------------------------------------ knowledge

  async record(library, entry) {
    const {
      title = '',
      body = '',
      tags = '',
      sessionId = '',
      turnId = '',
      source = 'agent',
      createdBy = 'agent',
      tier = 'tentative',
      sensitivity = 'safe',
    } = entry ?? {}
    if (!String(title).trim()) throw new Error('title is required')
    if (Buffer.byteLength(String(body), 'utf8') > MAX_BODY) {
      throw new Error(`body exceeds ${MAX_BODY} bytes; split the knowledge point`)
    }
    const hash = contentHash(title, body, tags)
    const syncable = sensitivity === 'safe' ? 1 : 0

    return this.run(() => {
      const db = this.#lib(library)
      const same = db.prepare('SELECT id FROM knowledge WHERE hash = ? AND deleted = 0').get(hash)
      if (same) return { id: same.id, version: null, skipped: true, revision: false }

      const stamp = now()
      const existing = db
        .prepare('SELECT * FROM knowledge WHERE title = ? AND deleted = 0 ORDER BY updated_at DESC LIMIT 1')
        .get(String(title).trim())

      if (existing) {
        const nextVersion = existing.version + 1
        db.prepare(
          `INSERT OR REPLACE INTO revisions(knowledge_id, version, title, body, tags, updated_at, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(existing.id, existing.version, existing.title, existing.body, existing.tags, stamp, 'revised')
        const keep = Math.max(0, nextVersion - 11)
        db.prepare('DELETE FROM revisions WHERE knowledge_id = ? AND version <= ?').run(existing.id, keep)
        db.prepare(
          `UPDATE knowledge SET body = ?, tags = ?, hash = ?, version = ?, updated_at = ?, operated_at = ?,
             sensitivity = ?, syncable = ?, tier = ?, session_id = ?, turn_id = ?, flagged_modified = 0
           WHERE id = ?`,
        ).run(
          String(body),
          String(tags),
          hash,
          nextVersion,
          stamp,
          stamp,
          sensitivity,
          syncable,
          tier,
          sessionId,
          turnId,
          existing.id,
        )
        return { id: existing.id, version: nextVersion, skipped: false, revision: true }
      }

      const id = randomUUID()
      db.prepare(
        `INSERT INTO knowledge(id, title, body, tags, session_id, turn_id, source, created_by, tier,
             sensitivity, syncable, version, hash, created_at, updated_at, operated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        String(title).trim(),
        String(body),
        String(tags),
        sessionId,
        turnId,
        source,
        createdBy,
        tier,
        sensitivity,
        syncable,
        hash,
        stamp,
        stamp,
        stamp,
      )
      return { id, version: 1, skipped: false, revision: false }
    })
  }

  countSearch(library, { q = '', sessionId = '', tag = '', from = '', to = '', source = '', sensitivity = '' } = {}) {
    const db = this.#lib(library)
    const where = ['k.deleted = 0']
    const params = []
    if (sessionId) { where.push('k.session_id = ?'); params.push(sessionId) }
    if (tag) { where.push('k.tags LIKE ?'); params.push(`%${tag}%`) }
    if (from) { where.push('k.updated_at >= ?'); params.push(from) }
    if (to) { where.push('k.updated_at <= ?'); params.push(to) }
    if (source) { where.push('k.source = ?'); params.push(source) }
    if (sensitivity) { where.push('k.sensitivity = ?'); params.push(sensitivity) }
    const tokens = queryTokens(q)
    const term = tokens[0] ?? ''
    try {
      // Several keywords mean "any of them", ranked in search(): a single
      // quoted phrase made a multi-keyword question return nothing.
      if (tokens.length > 1) {
        const clause = tokens.map(() => TITLE_BODY_TAGS_LIKE).join(' OR ')
        const row = db
          .prepare(`SELECT COUNT(*) AS n FROM knowledge k WHERE ${where.join(' AND ')} AND (${clause})`)
          .get(...params, ...tokens.flatMap(likeParams))
        return row?.n ?? 0
      }
      if (term.length >= 3) {
        const escaped = term.replace(/"/g, '""')
        const row = db.prepare(`SELECT COUNT(*) AS n FROM knowledge_fts JOIN knowledge k ON k.rowid = knowledge_fts.rowid WHERE knowledge_fts MATCH ? AND ${where.join(' AND ')}`).get(`"${escaped}"`, ...params)
        return row?.n ?? 0
      }
      const like = `%${term}%`
      const row = db.prepare(`SELECT COUNT(*) AS n FROM knowledge k WHERE ${where.join(' AND ')} ${term ? 'AND (k.title LIKE ? OR k.body LIKE ? OR k.tags LIKE ?)' : ''}`).get(...params, ...(term ? [like, like, like] : []))
      return row?.n ?? 0
    } catch {
      return 0
    }
  }

  search(library, { q = '', sessionId = '', tag = '', from = '', to = '', source = '', sensitivity = '', sort = 'relevance', limit = 20, offset = 0 } = {}) {
    const db = this.#lib(library)
    const where = ['k.deleted = 0']
    const params = []
    if (sessionId) { where.push('k.session_id = ?'); params.push(sessionId) }
    if (tag) { where.push('k.tags LIKE ?'); params.push(`%${tag}%`) }
    if (from) { where.push('k.updated_at >= ?'); params.push(from) }
    if (to) { where.push('k.updated_at <= ?'); params.push(to) }
    if (source) { where.push('k.source = ?'); params.push(source) }
    if (sensitivity) { where.push('k.sensitivity = ?'); params.push(sensitivity) }

    const cap = Math.min(Math.max(Number(limit) || 20, 1), 1000)
    const skip = Math.max(Number(offset) || 0, 0)
    const tokens = queryTokens(q)
    const term = tokens[0] ?? ''

    // Multi-keyword queries match entries containing any keyword, ranked by
    // how many distinct keywords they cover. Treating the whole question as
    // one quoted phrase is why "华沿 TCP 协议 机械臂 连接 图漾 相机 标定"
    // came back empty while each word on its own did match.
    if (tokens.length > 1) {
      const clause = tokens.map(() => TITLE_BODY_TAGS_LIKE).join(' OR ')
      const hitExpr = tokens
        .map(() => `(CASE WHEN (${TITLE_BODY_TAGS_LIKE}) THEN 1 ELSE 0 END)`)
        .join(' + ')
      // Placeholders bind in statement order: the score expression sits in
      // the SELECT list, so its arguments come before the WHERE ones.
      const scoreParams = tokens.flatMap(likeParams)
      const clauseParams = tokens.flatMap(likeParams)
      const order = sort === 'time' ? 'k.updated_at DESC' : sort === 'created' ? 'k.created_at DESC' : 'score DESC, k.updated_at DESC'
      const rows = db
        .prepare(
          `SELECT k.id, k.title, k.tags, k.tier, k.sensitivity, k.source, k.session_id AS sessionId,
                  k.deleted AS deleted, k.updated_at AS updatedAt, substr(k.body, 1, 280) AS snippet,
                  ${hitExpr} AS score
           FROM knowledge k
           WHERE ${where.join(' AND ')} AND (${clause})
           ORDER BY ${order} LIMIT ? OFFSET ?`,
        )
        .all(...scoreParams, ...params, ...clauseParams, cap, skip)
      return rows.map(({ score, ...row }) => ({ ...row, score }))
    }

    if (term.length >= 3) {
      const escaped = term.replace(/"/g, '""')
      const order = sort === 'time' ? 'k.updated_at DESC' : sort === 'created' ? 'k.created_at DESC' : 'bm25(knowledge_fts)'

      const ftsCount = db
        .prepare(`SELECT COUNT(*) AS n FROM knowledge_fts JOIN knowledge k ON k.rowid = knowledge_fts.rowid WHERE knowledge_fts MATCH ? AND ${where.join(' AND ')}`)
        .get(`"${escaped}"`, ...params)?.n ?? 0

      const likeTerm = `%${term}%`
      const likeCount = db
        .prepare(`SELECT COUNT(*) AS n FROM knowledge k WHERE ${where.join(' AND ')} AND (k.title LIKE ? OR k.body LIKE ? OR k.tags LIKE ?)`)
        .get(likeTerm, likeTerm, likeTerm)?.n ?? 0

      if (ftsCount < likeCount) {
        const likeOrder = sort === 'time' ? 'k.updated_at DESC' : sort === 'created' ? 'k.created_at DESC' : 'k.updated_at DESC'
        const rows = db
          .prepare(
            `SELECT k.id, k.title, k.tags, k.tier, k.sensitivity, k.source, k.session_id AS sessionId,
                    k.deleted AS deleted, k.updated_at AS updatedAt, substr(k.body, 1, 280) AS snippet
             FROM knowledge k
             WHERE ${where.join(' AND ')} AND (k.title LIKE ? OR k.body LIKE ? OR k.tags LIKE ?)
             ORDER BY ${likeOrder} LIMIT ? OFFSET ?`,
          )
          .all(likeTerm, likeTerm, likeTerm, cap, skip)
        return rows
      }

      const rows = db
        .prepare(
          `SELECT k.id, k.title, k.tags, k.tier, k.sensitivity, k.source, k.session_id AS sessionId,
                  k.deleted AS deleted, k.updated_at AS updatedAt, substr(k.body, 1, 280) AS snippet
           FROM knowledge_fts
           JOIN knowledge k ON k.rowid = knowledge_fts.rowid
           WHERE knowledge_fts MATCH ? AND ${where.join(' AND ')}
           ORDER BY ${order} LIMIT ? OFFSET ?`,
        )
        .all(`"${escaped}"`, ...params, cap, skip)
      return rows
    }

    const like = `%${term}%`
    const likeOrder = sort === 'time' ? 'k.updated_at DESC' : sort === 'created' ? 'k.created_at DESC' : 'k.updated_at DESC'
    const rows = db
      .prepare(
        `SELECT k.id, k.title, k.tags, k.tier, k.sensitivity, k.source, k.session_id AS sessionId,
                k.deleted AS deleted, k.updated_at AS updatedAt, substr(k.body, 1, 280) AS snippet
         FROM knowledge k
         WHERE ${where.join(' AND ')} ${term ? 'AND (k.title LIKE ? OR k.body LIKE ? OR k.tags LIKE ?)' : ''}
         ORDER BY ${likeOrder} LIMIT ? OFFSET ?`,
      )
      .all(...params, ...(term ? [like, like, like] : []), cap, skip)
    return rows
  }

  getEntry(library, id) {
    const db = this.#lib(library)
    const row = db
      .prepare(
        `SELECT id, title, body, tags, session_id AS sessionId, turn_id AS turnId, source, created_by AS createdBy,
                tier, sensitivity, version, hash, created_at AS createdAt, updated_at AS updatedAt, operated_at AS operatedAt,
                flagged_modified AS flaggedModified, deleted
         FROM knowledge WHERE id = ?`,
      )
      .get(id)
    return row ?? null
  }

  listRevisions(library, id) {
    const db = this.#lib(library)
    return db
      .prepare(
        `SELECT version, title, body, tags, updated_at AS updatedAt, reason
         FROM revisions WHERE knowledge_id = ? ORDER BY version DESC`,
      )
      .all(id)
  }

  async deleteEntry(library, id, by = 'user') {
    return this.run(() => {
      const db = this.#lib(library)
      const row = db.prepare('SELECT * FROM knowledge WHERE id = ? AND deleted = 0').get(id)
      if (!row) return { deleted: false }

      // A row that superseded an older version on conflict reverts to that
      // version when deleted, instead of leaving a tombstone.
      const conflicted = row.flagged_modified === 1
      const revision = conflicted
        ? db
            .prepare('SELECT * FROM revisions WHERE knowledge_id = ? ORDER BY version DESC LIMIT 1')
            .get(id)
        : null
      if (revision) {
        const stamp = now()
        db.prepare(
          `UPDATE knowledge SET title = ?, body = ?, tags = ?, hash = ?, updated_at = ?, operated_at = ?,
             version = ?, flagged_modified = 0 WHERE id = ?`,
        ).run(revision.title, revision.body, revision.tags, contentHash(revision.title, revision.body, revision.tags), stamp, stamp, row.version + 1, id)
        return { deleted: false, reverted: true, id }
      }

      const stamp = now()
      db.prepare('UPDATE knowledge SET deleted = 1, updated_at = ?, operated_at = ? WHERE id = ?').run(stamp, stamp, id)
      db.prepare('INSERT OR REPLACE INTO tombstones(id, deleted_at, deleted_by, operated_at) VALUES (?, ?, ?, ?)').run(id, stamp, by, stamp)
      return { deleted: true, id }
    })
  }

  async restoreEntry(library, id) {
    return this.run(() => {
      const db = this.#lib(library)
      const row = db.prepare('SELECT id FROM knowledge WHERE id = ? AND deleted = 1').get(id)
      if (!row) return { restored: false }
      const stamp = now()
      db.prepare('UPDATE knowledge SET deleted = 0, updated_at = ?, operated_at = ? WHERE id = ?').run(stamp, stamp, id)
      db.prepare('DELETE FROM tombstones WHERE id = ?').run(id)
      return { restored: true, id }
    })
  }

  listTombstones(library) {
    const db = this.#lib(library)
    return db
      .prepare(
        `SELECT t.id, t.deleted_at AS deletedAt, t.deleted_by AS deletedBy, k.title, k.body, k.tags
         FROM tombstones t LEFT JOIN knowledge k ON k.id = t.id ORDER BY t.deleted_at DESC`,
      )
      .all()
  }

  // ------------------------------------------------------------------ attachments

  async addAttachment(library, knowledgeId, filePath, name) {
    if (!existsSync(filePath)) throw new Error(`attachment not found: ${filePath}`)
    const size = statSync(filePath).size
    const maxMB = Number(this.getSetting('attachmentMaxMB', 20))
    if (maxMB > 0 && size > maxMB * 1024 * 1024) {
      throw new Error(`附件 ${size} 字节超过单件上限 ${maxMB}MB（设置 → 附件）`)
    }
    const totalMB = Number(this.getSetting('attachmentMaxTotalMB', 1024))
    if (totalMB > 0) {
      const used = this.#lib(library).prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM attachments').get().n
      if (Number(used) + size > totalMB * 1024 * 1024) {
        throw new Error(`附件总量将超过单库上限 ${totalMB}MB（设置 → 附件）`)
      }
    }
    const id = randomUUID()
    const dir = join(attachmentDir(this.root, library), id)
    mkdirSync(dir, { recursive: true })
    const target = join(dir, name || `file-${id}`)
    copyFileSync(filePath, target)
    const hash = createHash('sha256').update(readFileSync(target)).digest('hex')
    return this.run(() => {
      const db = this.#lib(library)
      db.prepare(
        `INSERT INTO attachments(id, knowledge_id, name, path, bytes, sha256)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, knowledgeId, name || '', target, size, hash)
      return { id, path: target, bytes: size }
    })
  }

  listAttachments(library, knowledgeId) {
    const db = this.#lib(library)
    return db
      .prepare(
        `SELECT id, name, path, bytes, sha256, pushed FROM attachments WHERE knowledge_id = ?`,
      )
      .all(knowledgeId)
  }

  getAttachment(library, id) {
    const db = this.#lib(library)
    return (
      db
        .prepare('SELECT id, knowledge_id AS knowledgeId, name, path, bytes, sha256, pushed FROM attachments WHERE id = ?')
        .get(id) ?? null
    )
  }

  /** Files the remote has not received yet, belonging to the given entries. */
  exportAttachments(library, knowledgeIds = []) {
    const ids = Array.from(new Set((knowledgeIds || []).filter(Boolean)))
    if (!ids.length) return []
    const db = this.#lib(library)
    const marks = ids.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT id, knowledge_id AS knowledgeId, name, path, bytes, sha256
         FROM attachments WHERE pushed = 0 AND knowledge_id IN (${marks})`,
      )
      .all(...ids)
    const out = []
    for (const row of rows) {
      try {
        if (!existsSync(row.path)) continue
        out.push({ ...row, content: readFileSync(row.path), updatedAt: now() })
      } catch {
        /* a file that vanished is skipped, not fatal */
      }
    }
    return out
  }

  markAttachmentsPushed(library, ids = []) {
    if (!ids.length) return 0
    const db = this.#lib(library)
    const marks = ids.map(() => '?').join(',')
    return db.prepare(`UPDATE attachments SET pushed = 1 WHERE id IN (${marks})`).run(...ids).changes
  }

  /** Store attachments pulled from the remote and mark them as already sent. */
  async applyRemoteAttachments(library, list = []) {
    const dir = attachmentDir(this.root, library)
    let applied = 0
    for (const att of list) {
      const id = String(att?.id || '')
      if (!id) continue
      const db = this.#lib(library)
      if (att.deleted) {
        db.prepare('DELETE FROM attachments WHERE id = ?').run(id)
        try {
          rmSync(join(dir, id), { recursive: true, force: true })
        } catch {
          /* ignore */
        }
        applied += 1
        continue
      }
      if (!att.content) continue
      const known = db.prepare('SELECT id FROM knowledge WHERE id = ?').get(att.knowledgeId)
      if (!known) continue
      const safeName = String(att.name || `file-${id}`).replace(/[\/:*?"<>|]+/g, '_').slice(0, 120) || `file-${id}`
      const target = join(dir, id, safeName)
      mkdirSync(join(dir, id), { recursive: true })
      writeFileSync(target, att.content)
      db.prepare(
        `INSERT OR REPLACE INTO attachments(id, knowledge_id, name, path, bytes, sha256, pushed)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
      ).run(id, att.knowledgeId, att.name || '', target, Number(att.bytes) || 0, att.sha256 || '')
      applied += 1
    }
    return applied
  }

  // ------------------------------------------------------------------ catalog

  listCatalog(library) {
    const db = this.#lib(library)
    return db.prepare('SELECT * FROM _catalog ORDER BY kind, table_name').all()
  }

  async addCatalogEntry(library, { table, title = '', description = '', kind = 'agent', columns = [] }) {
    if (!/^[a-z_][a-z0-9_]{1,62}$/i.test(table)) throw new Error('invalid table name')
    return this.run(() => {
      const db = this.#lib(library)
      const stamp = now()
      db.prepare(
        `INSERT OR REPLACE INTO _catalog(table_name, title, description, kind, columns_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(table, title, description, kind, JSON.stringify(columns), stamp)
      this.meta
        .prepare(
          `INSERT OR REPLACE INTO kb_global_entry(library, table_name, title, description, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(library, table, title, description, stamp)
      return { table }
    })
  }

  async createTable(library, { table, title = '', description = '', columns = [] } = {}) {
    if (!/^[a-z][a-z0-9_]{1,48}$/.test(String(table ?? ''))) throw new Error('table must be lower-case snake_case')
    const extra = Array.isArray(columns) ? columns : []
    const defs = []
    for (const col of extra) {
      const name = String(col?.name ?? '')
      const type = String(col?.type ?? 'text').toLowerCase()
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw new Error(`invalid column name: ${name}`)
      if (!['text', 'integer', 'number', 'real'].includes(type)) throw new Error(`unsupported column type: ${type}`)
      defs.push(`${name} ${type === 'text' ? 'TEXT' : type === 'integer' ? 'INTEGER' : 'REAL'}`)
    }
    return this.run(() => {
      const db = this.#lib(library)
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${table} (
           id TEXT PRIMARY KEY,
           title TEXT NOT NULL DEFAULT '',
           body TEXT NOT NULL DEFAULT '',
           tags TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL${defs.length ? `,\n           ${defs.join(',\n           ')}` : ''}
         )`,
      )
      const stamp = now()
      db.prepare(
        `INSERT OR REPLACE INTO _catalog(table_name, title, description, kind, columns_json, created_at)
         VALUES (?, ?, ?, 'agent', ?, ?)`,
      ).run(table, title, description, JSON.stringify(extra), stamp)
      this.meta
        .prepare(
          `INSERT OR REPLACE INTO kb_global_entry(library, table_name, title, description, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(library, table, title, description, stamp)
      return { library, table, columns: extra }
    })
  }

  async wipeAll() {
    return this.run(() => {
      let removed = 0
      for (const lib of this.listLibraries()) {
        const db = this.#lib(lib.name)
        for (const table of ['knowledge_fts', 'attachments', 'revisions', 'tombstones', 'knowledge']) {
          try {
            removed += Number(db.prepare(`DELETE FROM ${table}`).run().changes || 0)
          } catch {
            /* table may not exist */
          }
        }
        try {
          rmSync(attachmentDir(this.root, lib.name), { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      for (const table of ['kb_turn', 'kb_attrib', 'kb_undo', 'kb_setting', 'kb_queue', 'kb_backup', 'kb_global_entry', 'kb_library', 'kb_connection', 'kb_cursor']) {
        try {
          this.meta.prepare(`DELETE FROM ${table}`).run()
        } catch {
          /* ignore */
        }
      }
      try {
        rmSync(backupDir(this.root), { recursive: true, force: true })
        mkdirSync(backupDir(this.root), { recursive: true })
      } catch {
        /* ignore */
      }
      return { ok: true, removed }
    })
  }

  // ------------------------------------------------------------------ connections

  #connectionView(id) {
    const entry = this.settings.connections[id] || {}
    return {
      id,
      host: entry.host ?? '',
      port: Number(entry.port) || 3306,
      user: entry.user ?? '',
      tls: entry.tls ? 1 : 0,
      pushAttachments: entry.pushAttachments === false ? 0 : 1,
      syncSensitive: entry.syncSensitive === true,
      hasPassword: Boolean(entry.password),
      createdAt: entry.createdAt ?? '',
      lastSyncAt: entry.lastSyncAt ?? '',
      lastError: entry.lastError ?? '',
    }
  }

  /**
   * Create or update a connection. Everything (address, TLS, attachment
   * switch and password) is written to ~/.dsh/dsh-knowledge-manager.json;
   * a changed address moves the entry instead of leaving a duplicate.
   */
  async saveConnection({ id = '', host, port = 3306, user, tls = false, pushAttachments, syncSensitive, password }) {
    if (!host || !user) throw new Error('host and user are required')
    const nextId = `${host}:${port}:${user}`.replace(/[^a-zA-Z0-9:._-]/g, '_')
    return this.run(() => {
      let conn
      this.#mergeSettings((data) => {
        data.connections = data.connections || {}
        const previous = id ? data.connections[id] : undefined
        const fallbackAttachments = data.settings?.pushAttachments === false ? false : true
        const attachments =
          pushAttachments === undefined || pushAttachments === null
            ? previous
              ? previous.pushAttachments !== false
              : fallbackAttachments
            : pushAttachments !== false
        const entry = {
          ...(data.connections[nextId] || {}),
          host,
          port: Number(port) || 3306,
          user,
          tls: Boolean(tls),
          pushAttachments: attachments,
          createdAt: previous?.createdAt ?? data.connections[nextId]?.createdAt ?? created_at(),
        }
        if (syncSensitive !== undefined && syncSensitive !== null) entry.syncSensitive = syncSensitive === true
        else if (previous?.syncSensitive !== undefined) entry.syncSensitive = previous.syncSensitive
        // An empty field means "leave the stored password alone"; only a typed
        // value replaces it. Saving the form with the password box blank used
        // to erase the saved password.
        if (password !== undefined && password !== null && String(password) !== '') entry.password = String(password)
        else if (previous?.password) entry.password = previous.password
        data.connections[nextId] = entry
        if (id && id !== nextId) delete data.connections[id]
        conn = entry
      })
      return this.getConnection(nextId)
    })
  }

  setConnectionAttachments(id, enabled) {
    return this.run(() => {
      this.#mergeSettings((data) => {
        const entry = data.connections?.[id]
        if (entry) entry.pushAttachments = enabled !== false
      })
      return this.getConnection(id)
    })
  }

  setAllConnectionsAttachments(enabled) {
    return this.run(() => {
      this.#mergeSettings((data) => {
        for (const entry of Object.values(data.connections || {})) entry.pushAttachments = enabled !== false
      })
      return this.listConnections()
    })
  }

  getConnection(id) {
    return this.settings.connections[id] ? this.#connectionView(id) : null
  }

  listConnections() {
    return Object.keys(this.settings.connections)
      .map((id) => this.#connectionView(id))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  }

  /** The password never leaves this method; callers must not ship it to the UI. */
  connectionPassword(id) {
    return String(this.settings.connections[id]?.password ?? '')
  }

  removeConnection(id) {
    return this.run(() => {
      this.#mergeSettings((data) => {
        delete data.connections?.[id]
      })
      return { ok: true }
    })
  }

  hasLibrary(name) {
    return Boolean(this.meta.prepare('SELECT name FROM kb_library WHERE name = ?').get(name))
  }

  /**
   * Remove mirror libraries that ended up with nothing in them. A remote
   * database that is still empty should not leave an empty row in the panel.
   * The main library is never touched.
   */
  pruneEmptyLibraries() {
    let removed = 0
    for (const lib of this.listLibraries()) {
      if (lib.kind === 'main') continue
      let stats
      try {
        stats = this.stats(lib.name)
      } catch {
        continue
      }
      if (stats.total || stats.revisions || stats.tombstones || (stats.attachments?.n ?? 0)) continue
      try {
        this.meta.prepare('DELETE FROM kb_library WHERE name = ?').run(lib.name)
        this.meta.prepare('DELETE FROM kb_global_entry WHERE library = ?').run(lib.name)
        this.meta.prepare('DELETE FROM kb_cursor WHERE lib = ?').run(lib.name)
      } catch {
        /* keep going: the files still get removed below */
      }
      const db = this.libs.get(lib.name)
      if (db) {
        try {
          db.close()
        } catch {
          /* ignore */
        }
        this.libs.delete(lib.name)
      }
      for (const path of [
        join(this.root, 'libraries', `${lib.name}.db`),
        join(this.root, 'libraries', `${lib.name}.db-shm`),
        join(this.root, 'libraries', `${lib.name}.db-wal`),
        attachmentDir(this.root, lib.name),
      ]) {
        try {
          rmSync(path, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
      removed += 1
    }
    return removed
  }

  /** Rows queued for a library that no longer exists are just noise. */
  pruneQueue() {
    try {
      return this.meta
        .prepare('DELETE FROM kb_queue WHERE lib NOT IN (SELECT name FROM kb_library)')
        .run().changes
    } catch {
      return 0
    }
  }

  /** A successful sync answers everything queued for that library. */
  clearQueue(library) {
    try {
      return this.meta.prepare('DELETE FROM kb_queue WHERE lib = ?').run(library).changes
    } catch {
      return 0
    }
  }

  /** Delete .db / -wal / -shm files whose library row no longer exists. */
  #sweepLibraryFiles() {
    let files = []
    try {
      files = readdirSync(join(this.root, 'libraries'))
    } catch {
      return 0
    }
    const known = new Set(this.listLibraries().map((lib) => lib.name))
    let removed = 0
    for (const file of files) {
      const match = /^(.+?)\.db(?:-(?:wal|shm))?$/.exec(file)
      if (!match) continue
      const name = match[1]
      if (known.has(name)) continue
      try {
        rmSync(join(this.root, 'libraries', file), { force: true })
        removed += 1
      } catch {
        /* still held by the running process; the next start will remove it */
      }
    }
    return removed
  }

  markConnection(id, { at = created_at(), error = '' } = {}) {
    this.#mergeSettings((data) => {
      const entry = data.connections?.[id]
      if (!entry) return
      entry.lastSyncAt = at
      entry.lastError = error
    })
  }

  allIds(library) {
    return this.#lib(library).prepare('SELECT id FROM knowledge WHERE deleted = 0').all().map((r) => r.id)
  }

  // ------------------------------------------------------------------ ui queries

  recent(library, { since = '', limit = 50 } = {}) {
    const db = this.#lib(library)
    return db
      .prepare(
        `SELECT id, title, tags, tier, sensitivity, source, session_id AS sessionId,
                substr(body, 1, 280) AS snippet, updated_at AS updatedAt
         FROM knowledge WHERE deleted = 0 AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(since, Math.min(Math.max(Number(limit) || 50, 1), 200))
  }

  listUncertain(library) {
    const db = this.#lib(library)
    return db
      .prepare(
        `SELECT id, title, tags, substr(body, 1, 280) AS snippet, updated_at AS updatedAt
         FROM knowledge WHERE deleted = 0 AND sensitivity = 'uncertain' ORDER BY updated_at DESC`,
      )
      .all()
  }

  async classify(library, ids = [], to = 'safe') {
    return this.run(() => {
      const db = this.#lib(library)
      let changed = 0
      for (const id of ids) {
        const row = db.prepare('SELECT id FROM knowledge WHERE id = ? AND deleted = 0').get(id)
        if (!row) continue
        const sensitivity = to === 'sensitive' ? 'sensitive' : 'safe'
        const syncable = sensitivity === 'safe' ? 1 : 0
        const stamp = now()
        db.prepare('UPDATE knowledge SET sensitivity = ?, syncable = ?, updated_at = ?, operated_at = ? WHERE id = ?').run(
          sensitivity,
          syncable,
          stamp,
          stamp,
          id,
        )
        changed += 1
      }
      return { changed }
    })
  }

  async deleteMany(library, ids = [], by = 'user') {
    const out = { deleted: 0, reverted: 0 }
    for (const id of ids) {
      const res = await this.deleteEntry(library, id, by)
      if (res.deleted) out.deleted += 1
      if (res.reverted) out.reverted += 1
    }
    return out
  }

  statsAll() {
    return this.listLibraries().map((lib) => ({ library: lib.name, ...this.stats(lib.name) }))
  }

  recordTurn({ turnId, messageId = '', sessionId = '', cited = [], created = [], updated = [], uncertain = [], states = {} }) {
    if (!turnId) return null
    this.meta
      .prepare(
        `INSERT OR REPLACE INTO kb_turn(turn_id, message_id, session_id, cited_ids, created_ids, updated_ids, uncertain_ids, states, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(turnId, messageId, sessionId, JSON.stringify(cited), JSON.stringify(created), JSON.stringify(updated), JSON.stringify(uncertain), JSON.stringify(states), now())
    return turnId
  }

  turnByMessage(messageId) {
    const row = this.meta.prepare('SELECT turn_id FROM kb_turn WHERE message_id = ? OR turn_id = ? ORDER BY created_at DESC LIMIT 1').get(messageId, messageId)
    return row ? this.getTurn(row.turn_id) : null
  }

  attributedIds() {
    const rows = this.meta.prepare('SELECT created_ids FROM kb_turn').all()
    const set = new Set()
    for (const row of rows) {
      try {
        for (const id of JSON.parse(row.created_ids || '[]')) set.add(id)
      } catch {
        /* ignore malformed row */
      }
    }
    return set
  }

  attribCursor(sessionId) {
    const row = this.meta.prepare('SELECT last_at FROM kb_attrib WHERE session_id = ?').get(sessionId)
    return row?.last_at ?? ''
  }

  setAttribCursor(sessionId, atIso) {
    this.meta
      .prepare('INSERT OR REPLACE INTO kb_attrib(session_id, last_at) VALUES (?, ?)')
      .run(sessionId, atIso)
  }

  idsCreatedSinceAllLibraries(sinceIso) {
    const out = []
    for (const lib of this.listLibraries()) {
      try {
        out.push(...this.idsCreatedSince(lib.name, sinceIso))
      } catch {
        /* skip unopened */
      }
    }
    return out
  }

  /**
   * Rows this machine's agent wrote after `sinceIso`. Pulled rows keep the
   * remote `created_at`, which is usually recent, so without the created_by
   * guard the next turn would claim them as knowledge created in that turn.
   */
  idsCreatedSince(library, sinceIso) {
    return this.#lib(library)
      .prepare("SELECT id FROM knowledge WHERE created_at >= ? AND deleted = 0 AND created_by = 'agent'")
      .all(sinceIso)
      .map((row) => row.id)
  }

  getTurn(turnId) {
    const row = this.meta.prepare('SELECT * FROM kb_turn WHERE turn_id = ?').get(turnId)
    if (!row) return null
    return {
      turnId: row.turn_id,
      sessionId: row.session_id,
      cited: JSON.parse(row.cited_ids || '[]'),
      created: JSON.parse(row.created_ids || '[]'),
      updated: JSON.parse(row.updated_ids || '[]'),
      states: JSON.parse(row.states || '{}'),
      uncertain: JSON.parse(row.uncertain_ids || '[]'),
      createdAt: row.created_at,
    }
  }

  latestTurn(sessionId = '') {
    const row = sessionId
      ? this.meta.prepare('SELECT turn_id FROM kb_turn WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sessionId)
      : this.meta.prepare('SELECT turn_id FROM kb_turn ORDER BY created_at DESC LIMIT 1').get()
    return row ? this.getTurn(row.turn_id) : null
  }

  // ------------------------------------------------------------------ sync

  /** Rows a remote should receive: syncable only, newer than the cursor. */
  exportChanges(library, sinceIso = '', { includeSensitive = false } = {}) {
    const db = this.#lib(library)
    const rows = includeSensitive
      ? db
          .prepare(
            `SELECT id, title, body, tags, tier, sensitivity, version, hash, created_at AS createdAt,
                    updated_at AS updatedAt, operated_at AS operatedAt, deleted
             FROM knowledge
             WHERE operated_at > ? AND deleted = 0
             ORDER BY operated_at`,
          )
          .all(sinceIso)
      : db
          .prepare(
            `SELECT id, title, body, tags, tier, sensitivity, version, hash, created_at AS createdAt,
                    updated_at AS updatedAt, operated_at AS operatedAt, deleted
             FROM knowledge
             WHERE syncable = 1 AND deleted = 0 AND operated_at > ? AND sensitivity IN ('safe')
             ORDER BY operated_at`,
          )
          .all(sinceIso)
    const tombstones = db
      .prepare('SELECT id, deleted_at AS deletedAt, operated_at AS operatedAt FROM tombstones WHERE operated_at > ?')
      .all(sinceIso)
    if (includeSensitive) return { knowledge: rows, tombstones }
    // Sensitive rows that were removed here must not leave a copy in the cloud.
    const hidden = db
      .prepare("SELECT id, updated_at AS deletedAt, operated_at AS operatedAt FROM knowledge WHERE syncable = 1 AND sensitivity = 'sensitive' AND operated_at > ?")
      .all(sinceIso)
    return { knowledge: rows, tombstones: [...tombstones, ...hidden] }
  }

  /**
   * Apply remote rows locally.
   * - sensitive local rows are never overwritten or deleted;
   * - a newer remote row replaces the local one and the old body is kept as a
   *   conflict revision, marking the row flagged_modified so deleting it later
   *   restores that version;
   * - remote tombstones only delete rows the remote actually owns.
   */
  async applyRemoteChanges(library, { knowledge = [], tombstones = [] } = {}, { acceptSensitive = false } = {}) {
    return this.run(() => {
      const db = this.#lib(library)
      let applied = 0
      let conflicts = 0
      let skipped = 0

      for (const remote of knowledge) {
        if (!acceptSensitive && remote.sensitivity === 'sensitive') {
          skipped += 1
          continue
        }
        const local = db.prepare('SELECT * FROM knowledge WHERE id = ?').get(remote.id)
        if (!acceptSensitive && local && local.sensitivity === 'sensitive') {
          skipped += 1
          continue
        }
        const stamp = now()
        const remoteAt = String(remote.operatedAt ?? remote.updatedAt ?? '')
        if (!local) {
          // created_by='remote' keeps pulled rows out of the "new in this turn"
          // set: they keep the remote created_at, which is usually recent.
          db.prepare(
            `INSERT OR REPLACE INTO knowledge(id, title, body, tags, tier, sensitivity, syncable, version,
               hash, created_at, updated_at, operated_at, created_by)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'remote')`,
          ).run(
            remote.id,
            remote.title ?? '',
            remote.body ?? '',
            remote.tags ?? '',
            remote.tier ?? 'tentative',
            remote.sensitivity ?? 'safe',
            remote.version ?? 1,
            remote.hash ?? contentHash(remote.title, remote.body, remote.tags),
            remote.createdAt ?? stamp,
            remote.updatedAt ?? stamp,
            remoteAt || stamp,
          )
          applied += 1
          continue
        }
        const localAt = String(local.operated_at || local.updated_at || '')
        if (remoteAt > localAt) {
          db.prepare(
            `INSERT OR REPLACE INTO revisions(knowledge_id, version, title, body, tags, updated_at, reason)
             VALUES (?, ?, ?, ?, ?, ?, 'conflict')`,
          ).run(local.id, local.version, local.title, local.body, local.tags, stamp)
          db.prepare(
            `UPDATE knowledge SET title = ?, body = ?, tags = ?, hash = ?, updated_at = ?, operated_at = ?, version = ?,
               sensitivity = ?, syncable = 1, flagged_modified = 1
             WHERE id = ?`,
          ).run(
            remote.title ?? local.title,
            remote.body ?? local.body,
            remote.tags ?? local.tags,
            remote.hash ?? contentHash(remote.title, remote.body, remote.tags),
            remote.updatedAt ?? stamp,
            remoteAt || stamp,
            local.version + 1,
            remote.sensitivity ?? 'safe',
            local.id,
          )
          applied += 1
          conflicts += 1
        }
      }

      for (const stone of tombstones) {
        const stamp = now()
        const local = db.prepare('SELECT * FROM knowledge WHERE id = ?').get(stone.id)
        if (!local) continue
        if (local.sensitivity === 'sensitive') {
          skipped += 1
          continue
        }
        const stoneAt = String(stone.operatedAt ?? stone.deletedAt ?? '')
        const localAt = String(local.operated_at || local.updated_at || '')
        if (localAt > stoneAt) continue
        db.prepare('UPDATE knowledge SET deleted = 1, updated_at = ?, operated_at = ? WHERE id = ?').run(
          stone.deletedAt ?? stamp,
          stoneAt || stamp,
          stone.id,
        )
        db.prepare('INSERT OR REPLACE INTO tombstones(id, deleted_at, deleted_by, operated_at) VALUES (?, ?, ?, ?)').run(
          stone.id,
          stone.deletedAt ?? stamp,
          'remote',
          stoneAt || stamp,
        )
      }

      return { applied, conflicts, skipped }
    })
  }

  // ------------------------------------------------------------------ archive

  /** One JSON document with every library, its entries, revisions, tombstones,
   *  catalog and attachment bytes. Backups use the same format. */
  exportArchive() {
    const libraries = []
    for (const lib of this.listLibraries()) {
      const db = this.#lib(lib.name)
      const schema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'")
        .all()
        .map((row) => row.sql)
      const attachments = db
        .prepare('SELECT id, knowledge_id AS knowledgeId, name, bytes, sha256, path FROM attachments')
        .all()
        .map((row) => {
          let content = ''
          try {
            content = existsSync(row.path) ? readFileSync(row.path).toString('base64') : ''
          } catch {
            /* missing file: keep metadata only */
          }
          const { path, ...meta } = row
          return { ...meta, content }
        })
      libraries.push({
        name: lib.name,
        kind: lib.kind,
        originHost: lib.originHost ?? '',
        remoteDb: lib.remoteDb ?? '',
        schema,
        entries: db.prepare('SELECT * FROM knowledge').all(),
        revisions: db.prepare('SELECT * FROM revisions').all(),
        tombstones: db.prepare('SELECT * FROM tombstones').all(),
        catalog: db.prepare('SELECT * FROM _catalog').all(),
        attachments,
      })
    }
    return { format: 'dsh-knowledge-archive', version: 1, exportedAt: now(), libraries }
  }

  /** Import an archive. mode: replace | overwrite | merge. */
  async importArchive(archive, mode = 'merge') {
    if (!archive || archive.format !== 'dsh-knowledge-archive' || !Array.isArray(archive.libraries)) {
      throw new Error('不是本插件导出的数据文件')
    }
    const applyMode = ['replace', 'overwrite', 'merge'].includes(mode) ? mode : 'merge'
    const stats = { mode: applyMode, libraries: 0, entries: 0, attachments: 0, skipped: 0 }

    if (applyMode === 'replace') {
      for (const lib of this.listLibraries()) {
        const db = this.#lib(lib.name)
        for (const table of ['knowledge_fts', 'attachments', 'revisions', 'tombstones', 'knowledge']) {
          try {
            db.prepare(`DELETE FROM ${table}`).run()
          } catch {
            /* table may not exist in very old files */
          }
        }
        try {
          rmSync(attachmentDir(this.root, lib.name), { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
    }

    for (const lib of archive.libraries) {
      const kind = lib.kind === 'main' ? 'main' : lib.kind === 'agent' ? 'agent' : 'remote'
      await this.ensureLibrary(lib.name, {
        kind,
        originHost: lib.originHost ?? '',
        remoteDb: lib.remoteDb ?? '',
        createdBy: 'import',
      })
      const db = this.#lib(lib.name)
      stats.libraries += 1

      for (const entry of lib.entries ?? []) {
        const local = db.prepare('SELECT updated_at FROM knowledge WHERE id = ?').get(entry.id)
        if (applyMode === 'merge' && local && String(entry.updated_at ?? '') <= String(local.updated_at ?? '')) {
          stats.skipped += 1
          continue
        }
        db.prepare(
          `INSERT OR REPLACE INTO knowledge(id, title, body, tags, tier, sensitivity, syncable, version, hash,
             created_at, updated_at, operated_at, deleted, source, session_id, turn_id, flagged_modified, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import')`,
        ).run(
          entry.id,
          entry.title ?? '',
          entry.body ?? '',
          entry.tags ?? '',
          entry.tier ?? 'tentative',
          entry.sensitivity ?? 'safe',
          entry.syncable ?? (entry.sensitivity === 'safe' ? 1 : 0),
          entry.version ?? 1,
          entry.hash ?? contentHash(entry.title, entry.body, entry.tags),
          entry.created_at ?? now(),
          entry.updated_at ?? now(),
          now(),
          entry.deleted ?? 0,
          entry.source ?? 'import',
          entry.session_id ?? '',
          entry.turn_id ?? '',
          entry.flagged_modified ?? 0,
        )
        stats.entries += 1
      }

      for (const revision of lib.revisions ?? []) {
        try {
          db.prepare(
            'INSERT OR REPLACE INTO revisions(knowledge_id, version, title, body, tags, updated_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).run(
            revision.knowledge_id,
            revision.version,
            revision.title ?? '',
            revision.body ?? '',
            revision.tags ?? '',
            revision.updated_at ?? now(),
            revision.reason ?? 'import',
          )
        } catch {
          /* skip malformed revision */
        }
      }

      for (const tombstone of lib.tombstones ?? []) {
        db.prepare('INSERT OR REPLACE INTO tombstones(id, deleted_at, deleted_by, operated_at) VALUES (?, ?, ?, ?)').run(
          tombstone.id,
          tombstone.deleted_at ?? now(),
          tombstone.deleted_by ?? 'import',
          now(),
        )
        db.prepare('UPDATE knowledge SET deleted = 1 WHERE id = ?').run(tombstone.id)
      }

      for (const catalog of lib.catalog ?? []) {
        try {
          db.prepare(
            'INSERT OR REPLACE INTO _catalog(table_name, title, description, kind, columns_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(
            catalog.table_name,
            catalog.title ?? '',
            catalog.description ?? '',
            catalog.kind ?? 'base',
            catalog.columns_json ?? '[]',
            catalog.created_at ?? now(),
          )
        } catch {
          /* ignore */
        }
      }

      for (const attachment of lib.attachments ?? []) {
        if (!attachment.content) continue
        const dir = join(attachmentDir(this.root, lib.name), attachment.id)
        mkdirSync(dir, { recursive: true })
        const safeName = String(attachment.name || `file-${attachment.id}`).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || `file-${attachment.id}`
        const target = join(dir, safeName)
        writeFileSync(target, Buffer.from(attachment.content, 'base64'))
        db.prepare(
          `INSERT OR REPLACE INTO attachments(id, knowledge_id, name, path, bytes, sha256, pushed)
           VALUES (?, ?, ?, ?, ?, ?, 0)`,
        ).run(
          attachment.id,
          attachment.knowledgeId,
          attachment.name ?? '',
          target,
          Number(attachment.bytes) || 0,
          attachment.sha256 ?? '',
        )
        stats.attachments += 1
      }
    }
    return stats
  }

  // ------------------------------------------------------------------ backups

  /** A backup is the same JSON document as an export, kept under backup/. */
  createBackup(label = '手动') {
    const archive = this.exportArchive()
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    const safe = String(label || '手动').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40)
    const name = `${stamp}-${safe}-备份`
    const dir = backupDir(this.root)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, `${name}${ARCHIVE_EXTENSION}`)
    writeFileSync(path, encodeArchive(archive))
    const created = now()
    const expires = new Date(Date.now() + 3650 * 24 * 3600 * 1000).toISOString()
    this.meta.prepare('INSERT OR REPLACE INTO kb_backup(path, covers_lib, created_at, expires_at) VALUES (?, ?, ?, ?)').run(path, 'all', created, expires)
    return { name, path, createdAt: created, bytes: archive ? JSON.stringify(archive).length : 0 }
  }

  readBackup(path) {
    return decodeArchive(readFileSync(path))
  }

  /**
   * Housekeeping for backups written by older builds: archive-shaped .json
   * files become .dshk, while the old per-row diff snapshots (which the
   * automatic backup used to produce and nothing can restore any more) are
   * removed. Backups are manual-only now.
   */
  convertLegacyBackups() {
    let converted = 0
    let removed = 0
    let rows = []
    try {
      rows = this.meta.prepare('SELECT path FROM kb_backup').all()
    } catch {
      return 0
    }
    for (const row of rows) {
      const path = String(row.path)
      if (path.endsWith('.dshk')) {
        // A .dshk wrapped around an old diff snapshot is not restorable either.
        try {
          const doc = decodeArchive(readFileSync(path))
          if (!doc || doc.format !== 'dsh-knowledge-archive') {
            rmSync(path, { force: true })
            this.meta.prepare('DELETE FROM kb_backup WHERE path = ?').run(path)
            removed += 1
          }
        } catch {
          /* ignore */
        }
        continue
      }
      if (!path.endsWith('.json')) continue
      try {
        const doc = JSON.parse(readFileSync(path, 'utf8'))
        if (doc && doc.format === 'dsh-knowledge-archive') {
          const next = path.replace(/\.json$/, ARCHIVE_EXTENSION)
          writeFileSync(next, encodeArchive(doc))
          rmSync(path, { force: true })
          this.meta.prepare('UPDATE kb_backup SET path = ? WHERE path = ?').run(next, path)
          converted += 1
        } else {
          rmSync(path, { force: true })
          this.meta.prepare('DELETE FROM kb_backup WHERE path = ?').run(path)
          removed += 1
        }
      } catch {
        /* leave unreadable files alone */
      }
    }
    return { converted, removed }
  }

  async restoreBackup(path) {
    return this.importArchive(this.readBackup(path), 'replace')
  }

  renameBackup(path, nextName) {
    const clean = String(nextName || '').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60)
    if (!clean) throw new Error('备份名不能为空')
    const nextPath = join(backupDir(this.root), `${clean}${ARCHIVE_EXTENSION}`)
    renameSync(path, nextPath)
    this.meta.prepare('UPDATE kb_backup SET path = ? WHERE path = ?').run(nextPath, path)
    return { path: nextPath, name: clean }
  }

  deleteBackup(path) {
    try {
      rmSync(path, { force: true })
    } catch {
      /* ignore */
    }
    this.meta.prepare('DELETE FROM kb_backup WHERE path = ?').run(path)
    return { ok: true }
  }

  // ------------------------------------------------------------------ backup

  /** Write a diff snapshot of the given rows before a destructive change. */
  async snapshotRows(library, ids = [], op = 'delete') {
    return this.run(() => {
      const db = this.#lib(library)
      const rows = []
      for (const id of ids) {
        const row = db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id)
        if (row) rows.push(row)
        const revs = db.prepare('SELECT * FROM revisions WHERE knowledge_id = ?').all(id)
        rows.push(...revs.map((r) => ({ ...r, __kind: 'revision' })))
      }
      const stamp = now()
      const name = `${stamp.replace(/[:.]/g, '-')}-${library}.diff.json`
      const dir = backupDir(this.root)
      mkdirSync(dir, { recursive: true })
      const file = join(dir, name)
      writeFileSync(file, JSON.stringify({ version: 1, library, op, createdAt: stamp, rows }, null, 2))
      const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString()
      this.meta
        .prepare('INSERT OR REPLACE INTO kb_backup(path, covers_lib, created_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(file, library, stamp, expires)
      return { path: file, rows: rows.length }
    })
  }

  listBackups(library) {
    const rows = this.meta.prepare('SELECT path, covers_lib AS library, created_at AS createdAt, expires_at AS expiresAt FROM kb_backup ORDER BY created_at DESC').all()
    return library ? rows.filter((r) => r.library === library) : rows
  }

  /** Per-library switches live in the same file, under `libraries`. */
  librarySetting(library, key, fallback = null) {
    const entry = this.settings.libraries?.[library]
    return entry && Object.prototype.hasOwnProperty.call(entry, key) ? entry[key] : fallback
  }

  setLibrarySetting(library, key, value) {
    this.#mergeSettings((data) => {
      data.libraries = data.libraries || {}
      data.libraries[library] = { ...(data.libraries[library] || {}), [key]: value }
    })
    return this.listLibrarySettings(library)
  }

  listLibrarySettings(library) {
    return { ...(this.settings.libraries?.[library] || {}) }
  }

  getSetting(key, fallback = null) {
    return Object.prototype.hasOwnProperty.call(this.settings.settings, key) ? this.settings.settings[key] : fallback
  }

  setSettings(values) {
    this.#mergeSettings((data) => {
      data.settings = data.settings || {}
      for (const [key, value] of Object.entries(values || {})) data.settings[key] = value
    })
    return this.listSettings()
  }

  listSettings() {
    return { ...this.settings.settings }
  }

  async pruneBackups(days = 30) {
    return this.run(() => {
      const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString()
      const rows = this.meta.prepare('SELECT path FROM kb_backup WHERE created_at < ?').all(cutoff)
      for (const row of rows) {
        try {
          if (existsSync(row.path)) rmSync(row.path, { force: true })
        } catch {
          /* ignore */
        }
        this.meta.prepare('DELETE FROM kb_backup WHERE path = ?').run(row.path)
      }
      return rows.length
    })
  }

  // ------------------------------------------------------------------ stats

  stats(library) {
    const db = this.#lib(library)
    const total = db.prepare('SELECT COUNT(*) AS n FROM knowledge WHERE deleted = 0').get().n
    const bySensitivity = db
      .prepare('SELECT sensitivity, COUNT(*) AS n FROM knowledge WHERE deleted = 0 GROUP BY sensitivity')
      .all()
    const byTier = db.prepare('SELECT tier, COUNT(*) AS n FROM knowledge WHERE deleted = 0 GROUP BY tier').all()
    const revisions = db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n
    const tombstones = db.prepare('SELECT COUNT(*) AS n FROM tombstones').get().n
    const attachments = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM attachments').get()
    return { total, bySensitivity, byTier, revisions, tombstones, attachments }
  }

  close() {
    for (const db of this.libs.values()) db.close()
    this.libs.clear()
    if (this.meta) {
      this.meta.close()
      this.meta = null
    }
  }
}
