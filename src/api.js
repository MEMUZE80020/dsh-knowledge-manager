import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMysqlRemote, remotePrefixFor } from './core/remote.js'
import { MAIN_LIBRARY } from './core/paths.js'
import { decodeArchive, encodeArchive } from './core/archive-format.js'
import { homedir } from 'node:os'
import { syncAllLibraries } from './core/sync-all.js'

// Read on every use, not once at import: `self-update` overwrites
// package.json in place, and a cached string kept the panel showing the old
// version until DSH restarted, with nothing in between to explain why.
function currentVersion() {
  return readOwnVersion()
}

// Both remotes carry the same releases and tags. The update check asks them in
// parallel and prefers Gitee: it is the faster of the two from inside mainland
// China, so a person updating gets the answer (and the tarball) sooner.
const SITES = [
  { id: 'gitee', kind: 'gitee', repo: 'memuze/dsh-knowledge-manager', api: 'https://gitee.com/api/v5' },
  { id: 'github', kind: 'github', repo: 'MEMUZE80020/dsh-knowledge-manager', api: 'https://api.github.com' },
]
const PREFERRED_SITE = 'gitee'

function readOwnVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return String(pkg.version || '')
  } catch {
    return ''
  }
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg'])
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', avif: 'image/avif', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8', csv: 'text/csv; charset=utf-8', log: 'text/plain; charset=utf-8',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function attachmentExt(name) {
  return String(name || '').split('.').pop().toLowerCase()
}

function attachmentKind(name) {
  return IMAGE_EXT.has(attachmentExt(name)) ? 'image' : 'file'
}

function attachmentMime(name) {
  return MIME[attachmentExt(name)] || 'application/octet-stream'
}


/** A summary of an archive for the preview tree (no attachment bytes). */
function summarizeArchive(archive) {
  const libraries = (archive?.libraries ?? []).map((lib) => {
    const entries = (lib.entries ?? []).map((entry) => ({
      id: entry.id,
      title: entry.title ?? '',
      body: entry.body ?? '',
      tags: entry.tags ?? '',
      tier: entry.tier ?? 'tentative',
      sensitivity: entry.sensitivity ?? 'safe',
      source: entry.source ?? '',
      version: entry.version ?? 1,
      deleted: Number(entry.deleted) === 1,
      createdAt: entry.created_at ?? entry.createdAt ?? '',
      updatedAt: entry.updated_at ?? entry.updatedAt ?? '',
      operatedAt: entry.operated_at ?? entry.operatedAt ?? '',
      attachments: (lib.attachments ?? [])
        .filter((att) => att.knowledgeId === entry.id)
        .map((att) => ({ name: att.name ?? '', bytes: Number(att.bytes) || 0, sha256: att.sha256 ?? '' })),
      revisions: (lib.revisions ?? []).filter((rev) => rev.knowledge_id === entry.id).length,
    }))
    return {
      name: lib.name,
      kind: lib.kind ?? 'remote',
      entries,
      counts: {
        entries: entries.length,
        attachments: (lib.attachments ?? []).length,
        revisions: (lib.revisions ?? []).length,
        tombstones: (lib.tombstones ?? []).length,
      },
    }
  })
  const total = libraries.reduce((n, lib) => n + lib.entries.length, 0)
  return { format: archive?.format, exportedAt: archive?.exportedAt ?? '', libraries, total }
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** Compare two release tags, tolerating a leading v and missing segments. */
function cmpTag(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map((n) => Number(n) || 0)
  const pb = String(b || '').replace(/^v/, '').split('.').map((n) => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d > 0 ? 1 : -1
  }
  return 0
}

/**
 * Fetch every URL at once and resolve with the first non-empty body.
 * Order in the list only breaks ties: a fast mirror wins over a slow one.
 */
async function firstBody(urls) {
  if (!urls.length) return null
  return new Promise((resolve) => {
    let pending = urls.length
    let settled = false
    for (const url of urls) {
      fetch(url)
        .then((resp) => (resp.ok ? resp.arrayBuffer() : null))
        .then((buf) => {
          if (settled) return
          if (buf && buf.byteLength > 0) {
            settled = true
            resolve(Buffer.from(buf))
            return
          }
          pending -= 1
          if (pending === 0) resolve(null)
        })
        .catch(() => {
          if (settled) return
          pending -= 1
          if (pending === 0) resolve(null)
        })
    }
  })
}

/**
 * Admission for the HTTP surface.
 *
 * The harness's web server leaves authentication to each route: a route
 * registered raw answers any local process and any page open in any browser.
 * The `connection` service is the host's own gate, so every request goes
 * through it before touching the store.
 *
 * Two shapes exist across releases: `admit(facts)` (DSH >= 0.2.3) answers
 * `{ peer }` or `{ rejection }`; `requestRejection(request)` (0.1.0-rc.8 ..
 * 0.2.2) answers 401 / 403 / `undefined`. A host that publishes neither, or
 * one whose check throws, is answered 503 - never with a fall-open.
 *
 * The last-resort fence is local: `Sec-Fetch-Site` / `Origin` are set by the
 * browser, so another page in the same browser cannot drive the knowledge
 * base even on a host without the gate.
 */
function admissionFacts(req) {
  const host = req?.headers?.host ?? 'localhost'
  const scheme = req?.socket?.encrypted === true ? 'https' : 'http'
  let url
  try {
    url = new URL(req.url ?? '/', `${scheme}://${host}`).href
  } catch {
    url = `${scheme}://localhost/`
  }
  return { method: req?.method ?? 'GET', headers: req?.headers ?? {}, socket: req?.socket, url }
}

function localFence(req) {
  const headers = req?.headers
  if (!headers || typeof headers !== 'object') return undefined
  const site = String(headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site') return 403
  const origin = headers.origin
  if (origin === 'null') return 403
  if (origin) {
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      return 403
    }
    const host = String(headers.host || '').toLowerCase()
    if (/^https?:$/.test(parsed.protocol) && host && parsed.host.toLowerCase() !== host) return 403
  }
  return undefined
}

export function requestRejection(req, connection) {
  if (connection) {
    if (typeof connection.admit === 'function') {
      let answer
      try {
        answer = connection.admit(admissionFacts(req))
      } catch {
        return 503
      }
      if (answer && typeof answer === 'object' && 'rejection' in answer) {
        const status = Number(answer.rejection)
        return Number.isInteger(status) && status >= 400 ? status : 403
      }
      if (answer && typeof answer === 'object' && 'peer' in answer) return localFence(req)
      // An answer we cannot read is not an admission.
      return 503
    }
    if (typeof connection.requestRejection === 'function') {
      let verdict
      try {
        verdict = connection.requestRejection(req)
      } catch {
        return 503
      }
      if (verdict !== undefined && verdict !== null) {
        const status = typeof verdict === 'number' ? verdict : Number(verdict?.status)
        return Number.isInteger(status) && status >= 400 ? status : 403
      }
      return localFence(req)
    }
  }
  return localFence(req)
}

function resolveConnection(source) {
  if (typeof source !== 'function') return source
  try {
    return source()
  } catch {
    return undefined
  }
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return {}
  }
}

/** The host HMR service when it can replace loaded modules, otherwise undefined. */
function asHmr(value) {
  return value && typeof value === 'object' && typeof value.runExclusive === 'function' && typeof value.reconcileProfile === 'function'
    ? value
    : undefined
}

export function createApiHandler(getStore, options = {}) {
  return async (req, res) => {
    const rejection = requestRejection(req, resolveConnection(options.getConnection))
    if (rejection !== undefined) {
      const error = rejection === 401 ? 'unauthorized' : rejection === 403 ? 'forbidden' : 'unavailable'
      return json(res, rejection, { error })
    }
    try {
      const store = await getStore()
      const url = new URL(req.url, 'http://local')
      const path = url.pathname.replace(/^\/kb-api\/?/, '')
      const q = url.searchParams

      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'cache-control': 'no-store' })
        return res.end()
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (path === '' || path === 'state') {
          // One unreadable library must not blank the whole panel: collect what
          // works, and report the rest instead of failing the request.
          const libraries = []
          const broken = []
          let uncertain = 0
          for (const lib of store.listLibraries()) {
            try {
              libraries.push({ library: lib.name, ...store.stats(lib.name) })
            } catch (error) {
              broken.push({ library: lib.name, error: String(error?.message ?? error) })
              continue
            }
            try {
              uncertain += store.listUncertain(lib.name).length
            } catch {
              /* a library that cannot be read already landed in `broken` */
            }
          }
          let queue = []
          try {
            queue = store.meta
              .prepare('SELECT lib, op, attempts, last_error AS lastError, created_at AS createdAt FROM kb_queue ORDER BY created_at DESC')
              .all()
          } catch {
            /* queue is best effort */
          }
          let backups = []
          try {
            backups = store.listBackups()
          } catch {
            /* backups are best effort */
          }
          return json(res, 200, { version: currentVersion(), libraries, broken, queue, backups, uncertain })
        }
        if (path === 'search') {
          const library = q.get('lib') || ''
          const libs = library ? [library] : store.listLibraries().map((l) => l.name)
          const groups = []
          let total = 0
          for (const lib of libs) {
            try {
              total += store.countSearch(lib, {
                q: q.get('q') || '',
                sessionId: q.get('sessionId') || '',
                tag: q.get('tag') || '',
                from: q.get('from') || '',
                to: q.get('to') || '',
                source: q.get('source') || '',
                sensitivity: q.get('sensitivity') || '',
              })
              const hits = store.search(lib, {
                q: q.get('q') || '',
                sessionId: q.get('sessionId') || '',
                tag: q.get('tag') || '',
                from: q.get('from') || '',
                to: q.get('to') || '',
                source: q.get('source') || '',
                sensitivity: q.get('sensitivity') || '',
                sort: q.get('sort') || 'relevance',
                limit: Number(q.get('limit') || 30),
                offset: Number(q.get('offset') || 0),
              })
              if (hits.length) groups.push({ library: lib, hits })
            } catch {
              /* skip unopened library */
            }
          }
          return json(res, 200, { groups, total })
        }
        if (path === 'entry') {
          const lib = q.get('lib')
          const id = q.get('id')
          return json(res, 200, {
            entry: store.getEntry(lib, id),
            revisions: store.listRevisions(lib, id),
            attachments: store.listAttachments(lib, id).map((row) => ({
              id: row.id,
              name: row.name,
              bytes: row.bytes,
              pushed: row.pushed,
              kind: attachmentKind(row.name),
            })),
          })
        }
        if (path === 'attachment') {
          const lib = q.get('lib')
          const id = q.get('id')
          const row = store.getAttachment(lib, id)
          if (!row) return json(res, 404, { error: 'attachment not found' })
          let data
          try {
            data = readFileSync(row.path)
          } catch {
            return json(res, 410, { error: 'attachment file missing locally' })
          }
          const inline = q.get('inline') === '1'
          const type = attachmentMime(row.name)
          res.writeHead(200, {
            'content-type': type,
            'content-length': String(data.length),
            'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name || 'attachment')}`,
            'cache-control': 'private, max-age=60',
          })
          return res.end(data)
        }
        if (path === 'uncertain') {
          const groups = []
          for (const lib of store.listLibraries()) {
            try {
              const items = store.listUncertain(lib.name)
              if (items.length) groups.push({ library: lib.name, items })
            } catch {
              /* an unreadable library is skipped, not fatal */
            }
          }
          return json(res, 200, { groups })
        }
        if (path === 'recent') {
          const since = q.get('since') || ''
          const groups = []
          for (const lib of store.listLibraries()) {
            try {
              const items = store.recent(lib.name, { since, limit: Number(q.get('limit') || 50) })
              if (items.length) groups.push({ library: lib.name, items })
            } catch {
              /* unreadable library */
            }
          }
          return json(res, 200, { groups })
        }
        if (path === 'trash') {
          const groups = []
          for (const lib of store.listLibraries()) {
            try {
              const items = store.listTombstones(lib.name)
              if (items.length) groups.push({ library: lib.name, items })
            } catch {
              /* unreadable library */
            }
          }
          return json(res, 200, { groups })
        }
        if (path === 'tool-schemas') {
          const { registerKnowledgeTools } = await import('./tools.js')
          const captured = []
          registerKnowledgeTools(
            { tools: { register: (definition) => (captured.push(definition), () => {}) } },
            async () => null,
          )
          const candidates = [
            `${process.resourcesPath}/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js`,
            `${process.resourcesPath}/app.asar/node_modules/@deepseek-ai/dsh-tools/lib/index.js`,
          ]
          let compiler
          let compilerPath = ''
          for (const candidate of candidates) {
            try {
              compiler = await import(`file:///${candidate.replace(/\\/g, '/')}`)
              compilerPath = candidate
              break
            } catch {
              /* try next */
            }
          }
          if (!compiler) return json(res, 500, { error: 'dsh-tools not resolvable', candidates })
          return json(
            res,
            200,
            {
              compilerPath,
              tools: captured.map((tool) => ({
                name: tool.name,
                parameters:
                  tool.parameters?.type === 'object'
                    ? tool.parameters
                    : compiler.parameterSchemaSpecToJsonSchema(tool.parameters),
              })),
            },
          )
        }
        if (path === 'connections') {
          return json(res, 200, { connections: store.listConnections() })
        }
        if (path === 'export') {
          const body = encodeArchive(store.exportArchive())
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`dsh-knowledge-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.dshk`)}`,
            'cache-control': 'no-store',
          })
          return res.end(body)
        }
        if (path === 'backup/download') {
          const file = q.get('path') || ''
          const base = join(store.root, 'backup')
          if (!file.startsWith(base)) return json(res, 403, { error: 'forbidden' })
          try {
            const data = readFileSync(file)
            res.writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.split(/[\\/]/).pop() || 'backup.dshk')}`,
              'cache-control': 'no-store',
            })
            return res.end(data)
          } catch {
            return json(res, 404, { error: 'backup not found' })
          }
        }
        if (path === 'cloud-libraries') {
          const connectionId = q.get('connectionId') || ''
          const conn = store.getConnection(connectionId)
          if (!conn) return json(res, 404, { error: 'connection not found' })
          const remote = createMysqlRemote({
            host: conn.host,
            port: conn.port,
            user: conn.user,
            password: store.connectionPassword(conn.id),
            tls: conn.tls === 1,
          })
          try {
            const prefix = remotePrefixFor(conn.user)
            const names = (await remote.listDatabases()).filter((name) => String(name).startsWith(prefix))
            const libraries = names
              .map((db) => ({
                db,
                library: db === `${prefix}main` ? MAIN_LIBRARY : String(db).slice(prefix.length),
                syncSensitive: store.librarySetting(db, 'syncSensitive', false) === true,
              }))
              .sort((a, b) => a.db.localeCompare(b.db))
            return json(res, 200, { libraries })
          } catch (error) {
            return json(res, 200, { libraries: [], error: String(error?.message ?? error) })
          } finally {
            try {
              await remote.close?.()
            } catch {
              /* ignore */
            }
          }
        }
        if (path === 'credential-status') {
          const id = q.get('id') || ''
          const row = store.getConnection(id)
          return json(res, 200, { available: true, saved: Boolean(row?.hasPassword), storage: 'file' })
        }
        if (path === 'backup/preview') {
          const file = q.get('path') || ''
          const base = join(store.root, 'backup')
          if (!file.startsWith(base)) return json(res, 403, { error: 'forbidden' })
          try {
            return json(res, 200, { ok: true, preview: summarizeArchive(store.readBackup(file)) })
          } catch (error) {
            return json(res, 200, { ok: false, error: `无法读取：${String(error?.message ?? error)}` })
          }
        }
        if (path === 'backups') {
          return json(res, 200, { backups: store.listBackups(q.get('lib') || undefined) })
        }
        if (path === 'session-knowledge') {
          const sessionId = q.get('sessionId') || ''
          const rows = sessionId
            ? store.meta.prepare('SELECT turn_id, created_ids, cited_ids FROM kb_turn WHERE session_id = ? ORDER BY created_at DESC').all(sessionId)
            : []
          const ids = []
          for (const row of rows) {
            for (const raw of [row.created_ids, row.cited_ids]) {
              try {
                for (const id of JSON.parse(raw || '[]')) if (!ids.includes(id)) ids.push(id)
              } catch {
                /* skip malformed */
              }
            }
          }
          const groups = []
          for (const lib of store.listLibraries()) {
            try {
              const items = []
              for (const id of ids) {
                const entry = store.getEntry(lib.name, id)
                if (entry) items.push({ id: entry.id, title: entry.title, tags: entry.tags, sensitivity: entry.sensitivity, updatedAt: entry.updatedAt, deleted: !!entry.deleted })
              }
              if (items.length) groups.push({ library: lib.name, items })
            } catch {
              /* unreadable library */
            }
          }
          return json(res, 200, { sessionId, groups })
        }
        if (path === 'update-check' || path === 'self-update') {
          // Ask every site at once: the slow one must not hold the other back.
          const getJson = async (url, headers) => {
            const resp = await fetch(url, { headers })
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
            return resp.json()
          }
          const ghHeaders = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-knowledge-manager' }
          const giteeHeaders = { accept: 'application/json', 'user-agent': 'dsh-knowledge-manager' }

          // Each probe resolves to a release description or null; a site being
          // down is a normal outcome, not an error worth surfacing.
          const probeRelease = async (site) => {
            const bases = site.kind === 'gitee' ? [site.api] : [site.api, 'https://api.kkgithub.com']
            const headers = site.kind === 'gitee' ? giteeHeaders : ghHeaders
            for (const base of bases) {
              try {
                const rel = await getJson(`${base}/repos/${site.repo}/releases/latest`, headers)
                if (rel && rel.tag_name) {
                  return {
                    site: site.id,
                    kind: site.kind,
                    repo: site.repo,
                    latest: String(rel.tag_name || ''),
                    url: String(rel.html_url || ''),
                    name: String(rel.name || rel.tag_name || ''),
                    body: String(rel.body || ''),
                  }
                }
              } catch {
                /* fall through to the tag list */
              }
              // A bare tag still tells us a newer build exists, even when nobody
              // wrote release notes for it.
              try {
                const tags = await getJson(`${base}/repos/${site.repo}/tags`, headers)
                const tag = Array.isArray(tags) && tags.length ? String(tags[0].name || '') : ''
                if (tag) {
                  const home = site.kind === 'gitee' ? 'https://gitee.com' : 'https://github.com'
                  return {
                    site: site.id,
                    kind: site.kind,
                    repo: site.repo,
                    latest: tag,
                    url: `${home}/${site.repo}/releases/tag/${tag}`,
                    name: tag,
                    body: '',
                  }
                }
              } catch {
                /* try the next base */
              }
            }
            return null
          }

          const probed = await Promise.all(SITES.map((site) => probeRelease(site).catch(() => null)))
          const found = probed.filter(Boolean)
          if (!found.length) {
            return json(res, 200, path === 'update-check' ? { latest: '', error: '无法访问 GitHub 或 Gitee' } : { ok: false, error: '无法访问 GitHub 或 Gitee' })
          }
          // Prefer Gitee when both answered, then the highest version.
          found.sort((a, b) => {
            if (a.site === PREFERRED_SITE && b.site !== PREFERRED_SITE) return -1
            if (b.site === PREFERRED_SITE && a.site !== PREFERRED_SITE) return 1
            return cmpTag(b.latest, a.latest)
          })
          const rel = found[0]
          const latest = rel.latest
          if (path === 'update-check') {
            return json(res, 200, {
              current: currentVersion(),
              latest,
              url: rel.url,
              name: rel.name,
              body: rel.body,
              site: rel.site,
              sites: found.map((r) => ({ site: r.site, latest: r.latest, url: r.url })),
            })
          }

          const root = dirname(dirname(fileURLToPath(import.meta.url)))
          // Build one download URL per site and race them; the first usable body
          // wins, so a slow mirror never blocks the update.
          const tarballUrls = []
          for (const r of found) {
            if (r.kind === 'gitee') {
              tarballUrls.push(`https://gitee.com/${r.repo}/repository/archive/${latest}.tar.gz`)
              tarballUrls.push(`https://gitee.com/${r.repo}/archive/${latest}.tar.gz`)
            } else {
              const raw = `https://github.com/${r.repo}/archive/refs/tags/${latest}.tar.gz`
              for (const prefix of ['', 'https://gh-proxy.com/', 'https://ghfast.top/', 'https://ghproxy.net/', 'https://hub.gitmirror.com/']) {
                tarballUrls.push(prefix + raw)
              }
            }
          }
          try {
            const buf = await firstBody(tarballUrls)
            if (!buf) return json(res, 200, { ok: false, error: '下载更新包失败' })
            const tmp = mkdtempSync(join(tmpdir(), 'kb-upd-'))
            const tgz = join(tmp, 'pkg.tar.gz')
            writeFileSync(tgz, buf)
            execFileSync('tar', ['-xzf', tgz, '-C', tmp], { windowsHide: true })
            // A GitHub tag archive unpacks into <repo>-<tag>/; a Gitee one into
            // <repo>/. accept either and fall back to the temp root.
            const dir = readdirSync(tmp).find((n) => {
              if (n === 'pkg.tar.gz') return false
              return statSync(join(tmp, n)).isDirectory()
            })
            const base = dir ? join(tmp, dir) : tmp
            for (const name of readdirSync(base)) cpSync(join(base, name), join(root, name), { recursive: true, force: true })
            rmSync(tmp, { recursive: true, force: true })

            // The files are on disk, but Node keeps running the module it already
            // imported. Ask the host's HMR service to swap them in, the same way
            // dsh-market updates itself: without it the new build only starts
            // after a restart, and nothing on screen said so.
            // The response object outlives this handler, so the swap result can
            // still be reported on the request that asked for it.
            const hmr = asHmr(options.getHmr?.())
            if (hmr) {
              try {
                const report = await hmr.runExclusive(() => hmr.reconcileProfile())
                const pending = Array.isArray(report?.pending) ? report.pending : []
                const restartReason = report?.restartReason
                if (restartReason === undefined && pending.length === 0) {
                  return json(res, 200, { ok: true, needsRestart: false, reloaded: true, version: latest, site: rel.site })
                }
                return json(res, 200, {
                  ok: true,
                  needsRestart: true,
                  reloaded: false,
                  version: latest,
                  site: rel.site,
                  pending: pending.slice(0, 5).map((item) => String(item?.url ?? item)),
                  ...(restartReason === undefined ? {} : { restartReason: String(restartReason) }),
                })
              } catch (error) {
                return json(res, 200, {
                  ok: true,
                  needsRestart: true,
                  reloaded: false,
                  version: latest,
                  site: rel.site,
                  error: `热替换失败：${String(error?.message ?? error)}`,
                })
              }
            }
            return json(res, 200, { ok: true, needsRestart: true, reloaded: false, version: latest, site: rel.site })
          } catch (error) {
            return json(res, 200, { ok: false, error: String(error?.message ?? error) })
          }
        }
        if (path === 'recent-updated') {
          const since = q.get('since') || new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
          const ids = []
          for (const row of store.meta.prepare('SELECT updated_ids FROM kb_turn WHERE created_at >= ?').all(since)) {
            try {
              for (const id of JSON.parse(row.updated_ids || '[]')) if (!ids.includes(id)) ids.push(id)
            } catch {
              /* ignore */
            }
          }
          const groups = []
          for (const lib of store.listLibraries()) {
            const items = []
            for (const id of ids) {
              const entry = store.getEntry(lib.name, id)
              if (entry) items.push(entry)
            }
            if (items.length) groups.push({ library: lib.name, items })
          }
          return json(res, 200, { groups })
        }
        if (path === 'snapshot-states') {
          const states = {}
          for (const row of store.meta.prepare('SELECT states FROM kb_turn ORDER BY created_at').all()) {
            try {
              for (const [id, value] of Object.entries(JSON.parse(row.states || '{}'))) if (!states[id]) states[id] = value
            } catch {
              /* ignore */
            }
          }
          return json(res, 200, { states })
        }
        if (path === 'settings') {
          const defaults = {
            syncIntervalSec: 60,
            startupBackup: true,
            backupRetentionDays: 30,
            cloudAccess: false,
            pushAttachments: true,
            defaultSensitiveKeywords: ['密码','口令','token','密钥','身份证','手机号','合同','营收','客户名单'].join(String.fromCharCode(10)),
            attachmentMaxMB: 20,
            attachmentMaxTotalMB: 1024,
            injectMaxEntries: 3,
            injectMaxChars: 600,
          }
          if (req.method === 'POST') {
            const body = await readJson(req)
            const saved = store.setSettings(body.settings || {})
            if (body.applyToConnections !== undefined) await store.setAllConnectionsAttachments(body.applyToConnections !== false)
            return json(res, 200, { ok: true, settings: { ...defaults, ...saved }, connections: store.listConnections() })
          }
          return json(res, 200, { settings: { ...defaults, ...store.listSettings() } })
        }
        if (path === 'entries-by-ids') {
          const body = q.get('ids') ? { ids: q.get('ids').split(',').filter(Boolean) } : await readJson(req)
          const ids = Array.isArray(body.ids) ? body.ids : []
          const entries = []
          const skipped = []
          for (const lib of store.listLibraries()) {
            try {
              for (const id of ids) {
                const entry = store.getEntry(lib.name, id)
                if (entry) entries.push({ library: lib.name, entry })
              }
            } catch (error) {
              skipped.push({ library: lib.name, error: String(error?.message ?? error) })
            }
          }
          return json(res, 200, { entries, skipped })
        }
        if (path === 'turn-window') {
          const sessionId = q.get('sessionId') || ''
          const from = q.get('from') || ''
          const to = q.get('to') || ''
          const rows = sessionId
            ? store.meta
                .prepare('SELECT turn_id, created_ids, cited_ids, updated_ids, states, created_at FROM kb_turn WHERE session_id = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at')
                .all(sessionId, from, to)
            : []
          const created = []
          const cited = []
          const updated = []
          const states = {}
          for (const row of rows) {
            try {
              for (const id of JSON.parse(row.created_ids || '[]')) if (!created.includes(id)) created.push(id)
            } catch {
              /* ignore */
            }
            try {
              for (const id of JSON.parse(row.cited_ids || '[]')) if (!cited.includes(id)) cited.push(id)
            } catch {
              /* ignore */
            }
            try {
              for (const id of JSON.parse(row.updated_ids || '[]')) if (!updated.includes(id)) updated.push(id)
            } catch {
              /* ignore */
            }
          }
          for (const row of rows) {
            try {
              Object.assign(states, JSON.parse(row.states || '{}'))
            } catch {
              /* ignore */
            }
          }
          return json(res, 200, { turns: rows, created, updated, states, cited: cited.filter((id) => !created.includes(id) && !updated.includes(id)) })
        }
        if (path === 'turn') {
          if (q.get('latest') === '1' && q.get('sessionId')) {
            const latest = store.latestTurn(q.get('sessionId'))
            const fresh = latest && Date.now() - Date.parse(latest.createdAt) < 10 * 60_000
            const ids = new Set([...(fresh ? latest.cited ?? [] : []), ...(fresh ? latest.created ?? [] : [])])
            const entries = []
            for (const lib of store.listLibraries()) {
              for (const id of ids) {
                const entry = store.getEntry(lib.name, id)
                if (entry) entries.push({ library: lib.name, entry })
              }
            }
            return json(res, 200, { turn: fresh ? latest : null, entries })
          }
          const turn = q.has('messageId')
            ? store.turnByMessage(q.get('messageId') || '')
            : q.has('turnId')
              ? store.getTurn(q.get('turnId') || '')
              : store.latestTurn(q.get('sessionId') || '')
          const entryIds = new Set([...(turn?.cited ?? []), ...(turn?.created ?? [])])
          const entries = []
          for (const lib of store.listLibraries()) {
            for (const id of entryIds) {
              const entry = store.getEntry(lib.name, id)
              if (entry) entries.push({ library: lib.name, entry })
            }
          }
          return json(res, 200, { turn, entries })
        }
        if (path === 'deploy') {
          const { readFileSync } = await import('node:fs')
          const { join } = await import('node:path')
          try {
            const text = readFileSync(join(import.meta.dirname, '..', 'docs', 'DEPLOY.md'), 'utf8')
            res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' })
            return res.end(text)
          } catch {
            return json(res, 404, { error: 'DEPLOY.md not found' })
          }
        }
        return json(res, 404, { error: `unknown endpoint: ${path}` })
      }

      if (req.method === 'POST') {
        const body = await readJson(req)
        if (path === 'wipe-all') {
          const result = await store.wipeAll()
          return json(res, 200, result)
        }
        if (path === 'clear-traces') {
          const turns = store.meta.prepare('DELETE FROM kb_turn').run()
          store.meta.prepare('DELETE FROM kb_attrib').run()
          try { store.meta.prepare('DELETE FROM kb_undo').run() } catch { /* optional */ }
          return json(res, 200, { ok: true, cleared: Number(turns.changes || 0) })
        }
        if (path === 'recent-updated') {
          const since = q.get('since') || new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
          const ids = []
          for (const row of store.meta.prepare('SELECT updated_ids FROM kb_turn WHERE created_at >= ?').all(since)) {
            try {
              for (const id of JSON.parse(row.updated_ids || '[]')) if (!ids.includes(id)) ids.push(id)
            } catch {
              /* ignore */
            }
          }
          const groups = []
          for (const lib of store.listLibraries()) {
            const items = []
            for (const id of ids) {
              const entry = store.getEntry(lib.name, id)
              if (entry) items.push(entry)
            }
            if (items.length) groups.push({ library: lib.name, items })
          }
          return json(res, 200, { groups })
        }
        if (path === 'snapshot-states') {
          const states = {}
          for (const row of store.meta.prepare('SELECT states FROM kb_turn ORDER BY created_at').all()) {
            try {
              for (const [id, value] of Object.entries(JSON.parse(row.states || '{}'))) if (!states[id]) states[id] = value
            } catch {
              /* ignore */
            }
          }
          return json(res, 200, { states })
        }
        if (path === 'settings') {
          const defaults = {
            syncIntervalSec: 60,
            startupBackup: true,
            backupRetentionDays: 30,
            cloudAccess: false,
            pushAttachments: true,
            defaultSensitiveKeywords: ['密码','口令','token','密钥','身份证','手机号','合同','营收','客户名单'].join(String.fromCharCode(10)),
            attachmentMaxMB: 20,
            attachmentMaxTotalMB: 1024,
            injectMaxEntries: 3,
            injectMaxChars: 600,
          }
          const saved = store.setSettings(body.settings || {})
          if (body.applyToConnections !== undefined) await store.setAllConnectionsAttachments(body.applyToConnections !== false)
          return json(res, 200, { ok: true, settings: { ...defaults, ...saved }, connections: store.listConnections() })
        }
        if (path === 'delete') {
          const ids = body.ids ?? []
          return json(res, 200, await store.deleteMany(body.lib, ids, 'user'))
        }
        if (path === 'classify') {
          return json(res, 200, await store.classify(body.lib, body.ids ?? [], body.to))
        }
        if (path === 'restore') {
          let restored = 0
          for (const id of body.ids ?? []) {
            const out = await store.restoreEntry(body.lib, id)
            if (out.restored) restored += 1
          }
          return json(res, 200, { restored })
        }
        if (path === 'modify') {
          const id = body.id
          if (!id) return json(res, 400, { error: '缺少条目 id' })
          const out = await store.modifyEntry(body.lib, id, {
            title: body.title,
            body: body.body,
            tags: body.tags,
            tier: body.tier,
            sensitivity: body.sensitivity,
          })
          if (!out.modified) return json(res, 404, { error: '条目不存在或已删除' })
          return json(res, 200, { ok: true, modified: true, id })
        }
        if (path === 'archive-preview') {
          const dataBase64 = String(body.dataBase64 || '')
          if (!dataBase64) return json(res, 200, { ok: false, error: '缺少文件内容' })
          try {
            const archive = decodeArchive(Buffer.from(dataBase64, 'base64'))
            return json(res, 200, { ok: true, preview: summarizeArchive(archive) })
          } catch (error) {
            return json(res, 200, { ok: false, error: `无法读取：${String(error?.message ?? error)}` })
          }
        }
        if (path === 'import') {
          let archive = body.archive
          if (!archive && body.dataBase64) {
            try {
              archive = decodeArchive(Buffer.from(String(body.dataBase64), 'base64'))
            } catch (error) {
              return json(res, 200, { ok: false, error: `无法解析导入文件：${String(error?.message ?? error)}` })
            }
          }
          const mode = String(body.mode || 'merge')
          if (!archive || archive.format !== 'dsh-knowledge-archive') return json(res, 200, { ok: false, error: '不是本插件导出的数据文件' })
          const label = String(body.filename || '导入').replace(/\.(dshk|dsht\.json|json)$/i, '').replace(/-备份$/, '')
          const backup = store.createBackup(label)
          const stats = await store.importArchive(archive, mode)
          return json(res, 200, { ok: true, backup, stats })
        }
        if (path === 'backup/create') {
          const backup = store.createBackup(body.label || '手动')
          return json(res, 200, { ok: true, backup })
        }
        if (path === 'backup/rename') {
          return json(res, 200, { ok: true, ...store.renameBackup(body.path, body.name) })
        }
        if (path === 'backup/delete') {
          return json(res, 200, store.deleteBackup(body.path))
        }
        if (path === 'restore-backup') {
          return json(res, 200, await store.restoreBackup(body.path))
        }
        if (path === 'test-connection') {
          let remote
          try {
            const stored = body.id ? store.connectionPassword(body.id) : ''
            remote = createMysqlRemote({
              ...body,
              password: body.password || stored,
              connectTimeout: Number(body.connectTimeoutSec) * 1000 || 8000,
            })
          } catch (error) {
            return json(res, 200, { ok: false, error: String(error?.message ?? error) })
          }
          const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 20000))
          try {
            const outcome = await Promise.race([remote.listDatabases().then((databases) => ({ databases })), timeout])
            if (outcome.timedOut) return json(res, 200, { ok: false, error: '连接超时（20 秒）：检查主机、端口、防火墙，或数据库是否允许远程登录' })
            return json(res, 200, { ok: true, databases: outcome.databases })
          } catch (error) {
            return json(res, 200, { ok: false, error: String(error?.message ?? error) })
          } finally {
            try {
              await Promise.race([remote.close(), new Promise((resolve) => setTimeout(resolve, 1500))])
            } catch {
              /* ignore */
            }
          }
        }
        if (path === 'connect/save') {
          const conn = await store.saveConnection({
            id: body.id || '',
            host: body.host,
            port: body.port,
            user: body.user,
            tls: body.tls,
            pushAttachments: body.pushAttachments,
            syncSensitive: body.syncSensitive,
            password: body.password,
          })
          const passwordSaved = Boolean(body.password) || Boolean(conn.hasPassword)
          return json(res, 200, { ok: true, connection: conn, passwordSaved, passwordStorage: 'local' })
        }
        if (path === 'connect/attachments') {
          const conn = await store.setConnectionAttachments(body.id, body.enabled !== false)
          return json(res, 200, { ok: true, connection: conn })
        }
        if (path === 'disconnect') {
          await store.removeConnection(body.id)
          return json(res, 200, { ok: true })
        }
        if (path === 'sync') {
          const results = await syncAllLibraries({
            store,
            onlyId: body.connectionId,
          })
          return json(res, 200, { results })
        }
        if (path === 'session-knowledge') {
          const sessionId = q.get('sessionId') || ''
          const rows = sessionId
            ? store.meta.prepare('SELECT turn_id, created_ids, cited_ids FROM kb_turn WHERE session_id = ? ORDER BY created_at DESC').all(sessionId)
            : []
          const ids = []
          for (const row of rows) {
            for (const raw of [row.created_ids, row.cited_ids]) {
              try {
                for (const id of JSON.parse(raw || '[]')) if (!ids.includes(id)) ids.push(id)
              } catch {
                /* skip malformed */
              }
            }
          }
          const groups = []
          for (const lib of store.listLibraries()) {
            try {
              const items = []
              for (const id of ids) {
                const entry = store.getEntry(lib.name, id)
                if (entry) items.push({ id: entry.id, title: entry.title, tags: entry.tags, sensitivity: entry.sensitivity, updatedAt: entry.updatedAt, deleted: !!entry.deleted })
              }
              if (items.length) groups.push({ library: lib.name, items })
            } catch {
              /* unreadable library */
            }
          }
          return json(res, 200, { sessionId, groups })
        }
        if (path === 'turn') {
          store.recordTurn(body)
          return json(res, 200, { ok: true })
        }
        return json(res, 404, { error: `unknown endpoint: ${path}` })
      }

      return json(res, 405, { error: 'method not allowed' })
    } catch (error) {
      return json(res, 500, { error: String(error?.message ?? error) })
    }
  }
}

export function registerApi(ctx, getStore) {
  const webServer = ctx.get?.('webServer') ?? ctx.webServer
  if (!webServer) return () => {}

  // `admit` checks the browser login through `connection.authentication`, and
  // cordis only allows that read from a context that declares both. Hosts
  // without the registry leave this scope cold, and `requestRejection` (read
  // from `ctx` as before) needs no declaration.
  let gateScope
  let gateCtx
  try {
    gateScope = ctx.inject?.(['connection', 'connection.authentication'], (scoped) => {
      gateCtx = scoped
      return () => {
        if (gateCtx === scoped) gateCtx = undefined
      }
    })
  } catch {
    gateScope = undefined
  }

  const handler = createApiHandler(getStore, {
    // Resolved per request: the connection service may mount after the routes do.
    getConnection: () => (gateCtx ?? ctx).get?.('connection') ?? (gateCtx ?? ctx).connection,
    // Same reason: hmr mounts with the rest of the profile, and a host without
    // it simply cannot hot-swap (the caller falls back to "restart needed").
    getHmr: () => ctx.get?.('hmr') ?? ctx.hmr,
  })
  let dispose
  try {
    dispose = webServer.register({ kind: 'prefix', path: '/kb-api', handler })
  } catch {
    return () => {}
  }
  return () => {
    try {
      dispose()
    } catch {
      /* ignore */
    }
    try {
      gateScope?.dispose?.()
    } catch {
      /* ignore */
    }
  }
}
