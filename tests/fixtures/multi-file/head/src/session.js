export function isExpired(session, now = Date.now()) {
  return session.expiresAt <= now;
}

export function remainingSeconds(session, now = Date.now()) {
  // expiresAt est exprimé en millisecondes
  return Math.max(0, session.expiresAt - now);
}
