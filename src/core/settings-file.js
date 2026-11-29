import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * One JSON file under ~/.dsh holds everything this plugin needs to remember:
 * connection passwords and the settings the panel exposes. Keeping it out of
 * the knowledge database means a password never rides along with a library
 * copy, and keeping it out of the host's credential file means a malformed
 * entry cannot stop DSH from starting.
 */
export function settingsFilePath(homeDir) {
  return join(homeDir, '.dsh', 'dsh-knowledge-manager.json')
}

const EMPTY = () => ({ version: 1, updatedAt: new Date().toISOString(), connections: {}, libraries: {}, settings: {} })

function normalize(raw) {
  const base = EMPTY()
  if (!raw || typeof raw !== 'object') return base
  return {
    version: Number(raw.version) || 1,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    connections: raw.connections && typeof raw.connections === 'object' ? { ...raw.connections } : {},
    libraries: raw.libraries && typeof raw.libraries === 'object' ? { ...raw.libraries } : {},
    settings: raw.settings && typeof raw.settings === 'object' ? { ...raw.settings } : {},
    ...(raw.migration && typeof raw.migration === 'object' ? { migration: { ...raw.migration } } : {}),
  }
}

export function loadSettingsFile(homeDir) {
  const file = settingsFilePath(homeDir)
  try {
    if (!existsSync(file)) return { file, data: EMPTY(), created: true }
    const data = normalize(JSON.parse(readFileSync(file, 'utf8')))
    return { file, data, created: false }
  } catch {
    // A corrupt file must not stop the plugin; start clean and rewrite it.
    return { file, data: EMPTY(), created: true, corrupt: true }
  }
}

export function saveSettingsFile(file, data) {
  const payload = { ...normalize(data), updatedAt: new Date().toISOString() }
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {
    /* the directory normally exists */
  }
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  return payload
}
