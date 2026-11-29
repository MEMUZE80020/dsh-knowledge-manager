import { createMysqlRemote, remotePrefixFor } from './remote.js'
import { syncLibrary } from './sync.js'
import { MAIN_LIBRARY } from './paths.js'

/**
 * Sync every saved connection: discover its databases, build local replicas,
 * snapshot before merging, then pull→push each replica.
 */
export async function syncAllLibraries({ store, credentials, remoteFactory = createMysqlRemote, onlyId } = {}) {
  const connections = onlyId ? [store.getConnection(onlyId)].filter(Boolean) : store.listConnections()
  const results = []
  for (const conn of connections) {
    const password = store.connectionPassword(conn.id)
    const remote = remoteFactory({
      host: conn.host,
      port: conn.port,
      user: conn.user,
      password,
      tls: conn.tls === 1,
    })
    try {
      // Only databases this plugin created for this account are touched; every
      // other database on the server (including another account's) is ignored.
      const prefix = remotePrefixFor(conn.user)
      const defaultRemote = `${prefix}main`
      let databases = (await remote.listDatabases()).filter((name) => String(name).startsWith(prefix))
      // The default remote always exists: it is where the local main library is
      // backed up, so an empty one must not be skipped.
      if (!databases.includes(defaultRemote)) {
        if (typeof remote.createDatabase === 'function') {
          try {
            await remote.createDatabase(defaultRemote)
          } catch (error) {
            throw new Error(
              `无法创建远程库 ${defaultRemote}：${String(error?.message ?? error)}。请给账号授权 \`${prefix}%\`（见部署手册 3.2），或让管理员预先建好这个库并授权`,
            )
          }
        }
        databases = [defaultRemote, ...databases]
      }
      for (const db of databases) {
        const suffix = String(db).slice(prefix.length)
        // dshkb_<account>_main is the cloud copy of the local main library;
        // other suffixes are mirrors of their own remote database.
        const library = suffix === 'main' ? MAIN_LIBRARY : suffix
        const isMain = library === MAIN_LIBRARY
        if (!isMain && !store.hasLibrary(library)) {
          // An empty remote database has nothing to mirror yet; creating a local
          // replica for it is what used to leave blank libraries in the panel.
          let remoteRows = 0
          try {
            remoteRows = typeof remote.countKnowledge === 'function' ? await remote.countKnowledge(db) : 1
          } catch {
            remoteRows = 0
          }
          if (!remoteRows) continue
        }
        await remote.ensureSchema(db)
        if (!isMain) {
          await store.ensureLibrary(library, { kind: 'remote', originHost: conn.host, remoteDb: db, createdBy: 'plugin' })
        }
        const ids = store.allIds(library)
        if (ids.length) await store.snapshotRows(library, ids, 'sync')
        results.push(
          await syncLibrary({
            store,
            remote,
            library,
            remoteDb: db,
            pushAttachments: conn.pushAttachments !== 0,
            syncSensitive: store.librarySetting(library, 'syncSensitive', false) === true,
          }),
        )
      }
      store.pruneEmptyLibraries()
      store.markConnection(conn.id, { error: '' })
    } catch (error) {
      let message = String(error?.message ?? error)
      if (!password) message += '（该连接没有保存的密码，请在「库与连接 → 编辑」重新填写并保存）'
      store.markConnection(conn.id, { error: message })
      results.push({ connection: conn.id, error: message })
    } finally {
      try {
        await remote.close?.()
      } catch {
        /* ignore */
      }
    }
  }
  return results
}
