import { createMysqlRemote } from './remote.js'
import { syncLibrary } from './sync.js'

async function readPassword(credentials, connectionId) {
  if (!credentials?.readRecord) return ''
  try {
    const record = await credentials.readRecord(`dsh-knowledge-manager/${connectionId}`)
    return record?.payload?.password ?? ''
  } catch {
    return ''
  }
}

/**
 * Sync every saved connection: discover its databases, build local replicas,
 * snapshot before merging, then pull→push each replica.
 */
export async function syncAllLibraries({ store, credentials, remoteFactory = createMysqlRemote, onlyId } = {}) {
  const connections = onlyId ? [store.getConnection(onlyId)].filter(Boolean) : store.listConnections()
  const results = []
  for (const conn of connections) {
    const password = await readPassword(credentials, conn.id)
    const remote = remoteFactory({
      host: conn.host,
      port: conn.port,
      user: conn.user,
      password,
      tls: conn.tls === 1,
    })
    try {
      const databases = await remote.listDatabases()
      for (const db of databases) {
        await store.ensureLibrary(db, { kind: 'remote', originHost: conn.host, remoteDb: db, createdBy: 'plugin' })
        const ids = store.allIds(db)
        if (ids.length) await store.snapshotRows(db, ids, 'sync')
        results.push(
          await syncLibrary({
            store,
            remote,
            library: db,
            remoteDb: db,
            pushAttachments: conn.pushAttachments !== 0,
          }),
        )
      }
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
