/**
 * Library-level sync runner: pull remote changes, apply them locally, push
 * local changes, then advance the cursor. Failures are queued in kb_queue so
 * the UI can show pending work and retry later.
 *
 * Attachments travel with the entries they belong to when `pushAttachments`
 * is on (the default): pending files are uploaded before the cursor moves,
 * and files that came from the remote are written next to the local copy.
 */
export async function syncLibrary({
  store,
  remote,
  library,
  remoteDb,
  manual = false,
  pushAttachments = true,
  syncSensitive = false,
}) {
  const cursor =
    store.meta.prepare('SELECT pulled_at AS pulledAt, pushed_at AS pushedAt FROM kb_cursor WHERE lib = ?').get(library) ?? {}
  const stamp = () => new Date().toISOString()

  const run = async () => {
    // Snapshot local changes before pulling so rows just received from the
    // remote are not echoed straight back.
    const outgoing = store.exportChanges(library, cursor.pushedAt ?? '', { includeSensitive: syncSensitive })
    const files = pushAttachments ? store.exportAttachments(library, outgoing.knowledge.map((row) => row.id)) : []
    const pulled = await remote.pull(remoteDb, cursor.pulledAt ?? '')
    // Snapshot only when something actually arrives, instead of on every poll.
    if ((pulled.knowledge ?? []).length || (pulled.tombstones ?? []).length) {
      const ids = store.allIds(library)
      if (ids.length) await store.snapshotRows(library, ids, 'sync')
    }
    const applied = await store.applyRemoteChanges(library, pulled, { acceptSensitive: syncSensitive })
    const pushedResult = await remote.push(remoteDb, { ...outgoing, attachments: files })
    const pushed = typeof pushedResult === 'object' && pushedResult !== null ? Number(pushedResult.pushed) || 0 : Number(pushedResult) || 0
    const attachmentsPushed =
      typeof pushedResult === 'object' && pushedResult !== null ? Number(pushedResult.attachments) || 0 : 0
    if (files.length) store.markAttachmentsPushed(library, files.map((file) => file.id))
    const attachmentsApplied = await store.applyRemoteAttachments(library, pulled.attachments ?? [])
    const nowIso = stamp()
    store.meta
      .prepare('INSERT OR REPLACE INTO kb_cursor(lib, pulled_at, pushed_at) VALUES (?, ?, ?)')
      .run(library, nowIso, nowIso)
    store.clearQueue?.(library)
    const appliedCount = typeof applied === 'object' && applied !== null ? Number(applied.applied) || 0 : Number(applied) || 0
    return { library, applied, appliedCount, pushed, attachmentsApplied, attachmentsPushed, manual }
  }

  try {
    return await run()
  } catch (error) {
    store.meta
      .prepare('INSERT INTO kb_queue(id, lib, op, row_id, attempts, last_error, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run(`${Date.now()}-${library}`, library, 'sync', '', String(error?.message ?? error), stamp())
    return { library, error: String(error?.message ?? error), manual }
  }
}
