import { createMysqlRemote, remotePrefixFor } from './remote.js'
import { syncLibrary } from './sync.js'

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
      let databases = (await remote.listDatabases()).filter((name) => String(name).startsWith(prefix))
      if (!databases.length) {
        const fresh = `${prefix}main`
        if (typeof remote.createDatabase === 'function') {
          try {
            await remote.createDatabase(fresh)
          } catch (error) {
            throw new Error(
              `无法创建远程库 ${fresh}：${String(error?.message ?? error)}。请给账号授权 \`${prefix}%\`（见部署手册 3.2），或让管理员预先建好这个库并授权`,
            )
          }
        }
        databases = [fresh]
      }
      for (const db of databases) {
        const library = String(db).slice(prefix.length)
        // An empty remote database has nothing to mirror yet; creating a local
        // replica for it is what used to leave blank libraries in the panel.
        if (!store.hasLibrary(library)) {
          let remoteRows = 0
          try {
            remoteRows = typeof remote.countKnowledge === 'function' ? await remote.countKnowledge(db) : 1
          } catch {
            remoteRows = 0
          }
          if (!remoteRows) continue
        }
        await remote.ensureSchema(db)
        await store.ensureLibrary(library, { kind: 'remote', originHost: conn.host, remoteDb: db, createdBy: 'plugin' })
        const ids = store.allIds(library)
        if (ids.length) await store.snapshotRows(library, ids, 'sync')
        results.push(
          await syncLibrary({
            store,
            remote,
            library,
            remoteDb: db,
            pushAttachments: conn.pushAttachments !== 0,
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
