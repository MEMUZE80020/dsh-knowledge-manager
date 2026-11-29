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
      // Every local library (main + agent tables) is backed up to its own
      // database under the plugin prefix: dshkb_<account>_<library>, with the
      // main library using the short name "main". Prefixed databases without a
      // matching local library are left alone — they belong to another machine.
      const prefix = remotePrefixFor(conn.user)
      const existing = new Set(await remote.listDatabases())
      const locals = store.listLibraries().filter((lib) => lib.kind === 'main' || lib.kind === 'agent')
      if (!locals.length) {
        const main = store.listLibraries().find((lib) => lib.name === MAIN_LIBRARY)
        if (main) locals.push(main)
      }
      for (const lib of locals) {
        const remoteDb = lib.name === MAIN_LIBRARY ? `${prefix}main` : `${prefix}${lib.name}`
        if (!existing.has(remoteDb)) {
          if (typeof remote.createDatabase === 'function') {
            try {
              await remote.createDatabase(remoteDb)
            } catch (error) {
              throw new Error(
                `无法创建远程库 ${remoteDb}：${String(error?.message ?? error)}。请给账号授权 \`${prefix}%\`（见部署手册 3.2）`,
              )
            }
            existing.add(remoteDb)
          }
        }
        await remote.ensureSchema(remoteDb)
        results.push(
          await syncLibrary({
            store,
            remote,
            library: lib.name,
            remoteDb,
            pushAttachments: conn.pushAttachments !== 0,
            syncSensitive: store.librarySetting(remoteDb, 'syncSensitive', false) === true,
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
