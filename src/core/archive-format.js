import { deflateRawSync, inflateRawSync } from 'node:zlib'

/**
 * .dshk is this plugin's own container: a 5-byte magic header followed by a
 * deflate-compressed JSON document. Plain JSON is still accepted on import so
 * backups written by the previous build keep working.
 */
const MAGIC = Buffer.from('DSHK1')

export function encodeArchive(document) {
  const json = Buffer.from(JSON.stringify(document), 'utf8')
  return Buffer.concat([MAGIC, deflateRawSync(json, { level: 9 })])
}

export function decodeArchive(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (data.length >= MAGIC.length && data.subarray(0, MAGIC.length).equals(MAGIC)) {
    return JSON.parse(inflateRawSync(data.subarray(MAGIC.length)).toString('utf8'))
  }
  // Legacy plain-JSON backup.
  return JSON.parse(data.toString('utf8'))
}

export const ARCHIVE_EXTENSION = '.dshk'
