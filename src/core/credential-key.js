import { createHash } from 'node:crypto'

/**
 * The credential store accepts `<scope>/<id>` where each segment matches
 * /^[a-z][a-z0-9-]*$/. A connection id is host:port:user (dots, colons,
 * digits) and cannot be used raw: the credentials provider validates keys
 * when it loads the document, so a bad key written today stops the whole
 * harness from starting tomorrow.
 *
 * The id is hashed instead. It is stable for a given connection id, and every
 * possible input yields a valid segment.
 */
export const CREDENTIAL_SCOPE = 'dsh-knowledge-manager'

export function credentialKeyFor(connectionId) {
  const digest = createHash('sha256').update(String(connectionId ?? '')).digest('hex').slice(0, 24)
  return `${CREDENTIAL_SCOPE}/c-${digest}`
}

/** Same grammar the credentials provider enforces, used by tests and guards. */
export const CREDENTIAL_SEGMENT = /^[a-z][a-z0-9-]*$/
