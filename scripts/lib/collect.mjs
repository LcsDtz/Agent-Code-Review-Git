// Récupération du diff fichier par fichier, limites appliquées AVANT de charger le contenu.
//
//  1. `git diff --name-status/--numstat` (quelques octets par fichier) : liste des fichiers, sans contenu ;
//  2. les fichiers ignorés / binaires / supprimés ne sont jamais chargés (un lockfile de 50 Mo coûte 0) ;
//  3. le contenu n'est demandé qu'aux fichiers retenus, dans l'ordre de priorité, avec un plafond
//     d'octets lus par fichier (git est interrompu au-delà) ; on s'arrête dès que le budget est atteint.
// Pas de streaming : un appel git borné par fichier suffit.

import { spawnSync } from 'node:child_process';
import { isLowPriority, makeIgnoreMatcher, parseDiff, selectHunks } from './diff.mjs';
import { SENSITIVE_GLOBS } from './sensitive.mjs';
import { scrubFile } from './secrets.mjs';

const MIN_FETCH_BYTES = 1500;

function git(cwd, args, maxBuffer) {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', maxBuffer, env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
  });
  if (r.error?.code === 'ENOBUFS') return { stdout: r.stdout ?? '', truncated: true };
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.slice(0, 3).join(' ')} a échoué : ${(r.stderr ?? '').trim().slice(0, 200)}`);
  return { stdout: r.stdout, truncated: false };
}

/** Liste des fichiers modifiés avec statut et volumes, sans aucun contenu. */
export function listChanges(cwd, base, head) {
  const common = ['diff', '--no-ext-diff', '--find-renames', '-z'];
  const names = git(cwd, [...common, '--name-status', base, head], 256 * 1024 * 1024).stdout.split('\0');
  const nums = git(cwd, [...common, '--numstat', base, head], 256 * 1024 * 1024).stdout.split('\0');

  const counts = new Map();
  for (let i = 0; i < nums.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(nums[i]);
    if (!m) continue;
    let path = m[3];
    if (path === '') { i += 2; path = nums[i]; } // renommage : old\0new
    counts.set(path, { added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) });
  }

  const changes = [];
  for (let i = 0; i < names.length; i++) {
    const st = names[i];
    if (!st) continue;
    const code = st[0];
    if (code === 'R' || code === 'C') {
      const oldPath = names[++i];
      const path = names[++i];
      changes.push({ path, oldPath, status: 'renamed', ...(counts.get(path) ?? {}) });
    } else {
      const path = names[++i];
      changes.push({ path, oldPath: null, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', ...(counts.get(path) ?? {}) });
    }
  }
  return changes.map((c) => ({ ...c, binary: c.added === null })); // numstat : « - » pour un binaire
}

/** Diff d'un seul fichier, lecture plafonnée à maxBytes (git est interrompu au-delà). */
export function fetchFileDiff(cwd, base, head, change, maxBytes, contextLines) {
  const paths = change.oldPath ? [change.oldPath, change.path] : [change.path];
  const r = git(cwd, ['diff', '--no-color', '--no-ext-diff', '--find-renames', `-U${contextLines}`, base, head, '--', ...paths], maxBytes);
  let text = r.stdout;
  if (r.truncated) {
    // git peut livrer un dernier bloc au-delà du plafond : on recoupe, sans jamais laisser une ligne coupée.
    text = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
    text = text.slice(0, text.lastIndexOf('\n') + 1);
  }
  return { text, truncated: r.truncated };
}

export function collectPlan({ cwd, base, head, cfg }) {
  const isIgnored = makeIgnoreMatcher(cfg.ignore);
  const isSensitive = makeIgnoreMatcher(SENSITIVE_GLOBS);
  const changes = listChanges(cwd, base, head);
  const skipped = [];
  const deleted = [];
  const secretFindings = [];
  const candidates = [];
  const stats = { changes: changes.length, fetched: 0, fetchedBytes: 0 };

  const fetchParsed = (c, cap) => {
    const raw = fetchFileDiff(cwd, base, head, c, cap * 2 + 4096, cfg.contextLines);
    stats.fetched++;
    stats.fetchedBytes += raw.text.length;
    return { file: parseDiff(raw.text)[0] ?? null, truncated: raw.truncated };
  };

  for (const c of changes) {
    if (c.status === 'deleted') { deleted.push(c.path); continue; }
    if (isIgnored(c.path)) { skipped.push({ path: c.path, reason: 'ignored' }); continue; }
    if (c.binary) { skipped.push({ path: c.path, reason: 'binary' }); continue; }
    if (c.added === 0 && c.deleted === 0) continue; // renommage pur, changement de mode
    if (isSensitive(c.path)) {
      // Contenu jamais transmis. On le parcourt localement (plafonné) pour signaler d'éventuels secrets.
      const { file } = fetchParsed(c, cfg.maxFileBytes);
      if (file) secretFindings.push(...scrubFile(file));
      skipped.push({ path: c.path, reason: 'sensitive' });
      continue;
    }
    candidates.push(c);
  }

  // Priorité : code source avant tests/docs ; ordre d'origine conservé à priorité égale.
  const ordered = [...candidates].sort((a, b) => Number(isLowPriority(a.path)) - Number(isLowPriority(b.path)));

  const included = [];
  let used = 0;
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    const remaining = cfg.maxDiffBytes - used;
    const stop = included.length >= cfg.maxFiles ? 'file-limit' : remaining < MIN_FETCH_BYTES ? 'diff-budget' : null;
    if (stop) { for (const r of ordered.slice(i)) skipped.push({ path: r.path, reason: stop }); break; }

    const cap = Math.min(cfg.maxFileBytes, remaining);
    const { file, truncated } = fetchParsed(c, cap);
    if (!file || file.hunks.length === 0) continue;
    secretFindings.push(...scrubFile(file));
    const sel = selectHunks(file, cap);
    if (!sel) { skipped.push({ path: c.path, reason: remaining <= cfg.maxFileBytes ? 'diff-budget' : 'file-too-large' }); continue; }
    used += sel.size;
    const dropped = sel.dropped + (truncated ? 1 : 0);
    if (dropped > 0) skipped.push({ path: c.path, reason: 'partial', detail: { analyzedUntilLine: sel.lastLine, droppedHunks: dropped } });
    included.push({ path: c.path, oldPath: c.oldPath, status: c.status, hunks: sel.kept, partial: dropped > 0 });
  }
  return { included, skipped, deleted, totalBytes: used, secretFindings, stats };
}
