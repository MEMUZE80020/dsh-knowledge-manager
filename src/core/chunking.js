/**
 * Splitting one file into row-sized pieces for a MySQL / MariaDB remote.
 *
 * The server caps a single packet (`max_allowed_packet`), so a 20 MB file does
 * not fit in one INSERT on a default server. We split at half the server's
 * cap: a 16 MB cap yields 8 MB pieces, which leaves room for the statement and
 * the protocol overhead. The split is only used on the wire; the local copy is
 * always one complete file.
 */

/** Never go below half a megabyte, even if the server reports something tiny. */
export const MIN_CHUNK = 512 * 1024
/** Cap the piece size so a huge `max_allowed_packet` does not build giant buffers. */
export const MAX_CHUNK = 32 * 1024 * 1024

/** Piece size for a server cap: half of it, clamped to [MIN_CHUNK, MAX_CHUNK]. */
export function chunkSizeFor(maxAllowedPacket) {
  const packet = Number(maxAllowedPacket) || 0
  if (!(packet > 0)) return 4 * 1024 * 1024
  return Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, Math.floor(packet / 2)))
}

/** Split a buffer into ordered pieces; an empty file is one empty piece. */
export function splitIntoChunks(buffer, chunkSize) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '')
  const size = Math.max(1, Math.floor(Number(chunkSize) || MIN_CHUNK))
  const parts = []
  for (let offset = 0; offset < data.length; offset += size) {
    parts.push(data.subarray(offset, Math.min(offset + size, data.length)))
  }
  if (!parts.length) parts.push(Buffer.alloc(0))
  return parts
}

/** Reverse of splitIntoChunks: concatenate pieces in order. */
export function joinChunks(parts) {
  const list = (parts || []).filter(Boolean)
  if (!list.length) return Buffer.alloc(0)
  return Buffer.concat(list.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))))
}
