// Parsing du diff unifié, filtrage, budget et rendu compact pour le modèle.

const MAX_LINE_CHARS = 400;

export function parseDiff(text) {
  const files = [];
  let file = null;
  let hunk = null;
  let inHeader = false;
  let oldNo = 0;
  let newNo = 0;

  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      file = {
        path: m ? m[2] : line.slice(11),
        oldPath: m ? m[1] : null,
        status: 'modified',
        binary: false,
        hunks: [],
      };
      files.push(file);
      hunk = null;
      inHeader = true;
      continue;
    }
    if (!file) continue;

    if (inHeader) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = line.slice(12); }
      else if (line.startsWith('rename to ')) file.path = line.slice(10);
      else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) file.binary = true;
      else if (line.startsWith('+++ ')) {
        const p = line.slice(4);
        if (p !== '/dev/null') file.path = p.replace(/^"?b\//, '').replace(/"$/, '');
      } else if (line.startsWith('--- ')) {
        const p = line.slice(4);
        if (p !== '/dev/null') file.oldPath = p.replace(/^"?a\//, '').replace(/"$/, '');
      }
    }

    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (h) {
      inHeader = false;
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (inHeader || !hunk) continue;

    const c = line[0];
    if (c === '+') hunk.lines.push({ type: '+', text: line.slice(1), newLine: newNo++ });
    else if (c === '-') hunk.lines.push({ type: '-', text: line.slice(1), oldLine: oldNo++ });
    else if (c === ' ') hunk.lines.push({ type: ' ', text: line.slice(1), newLine: newNo++, oldLine: oldNo++ });
    // '\ No newline at end of file' : ignoré
  }
  return files;
}

// Glob -> RegExp : **, *, ?, {a,b}
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (ch === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) re += '\\{';
      else {
        const alts = glob.slice(i + 1, end).split(',').map((a) => a.replace(/[.+^$()|[\]\\]/g, '\\$&'));
        re += `(?:${alts.join('|')})`;
        i = end;
      }
    } else re += ch.replace(/[.+^$()|[\]\\}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

export function makeIgnoreMatcher(patterns) {
  const res = patterns.map(globToRegExp);
  return (path) => res.some((r) => r.test(path));
}

const LOW_PRIORITY = [/(^|\/)(tests?|spec|specs|__tests__|e2e|docs?)\//i, /\.(md|rst|txt)$/i, /\.(test|spec)\.[a-z]+$/i];
const isLowPriority = (p) => LOW_PRIORITY.some((r) => r.test(p));

function truncate(text) {
  return text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)} …[tronqué]` : text;
}

export function renderHunk(hunk) {
  const out = [hunk.header];
  for (const l of hunk.lines) {
    if (l.type === '-') out.push(`     - ${truncate(l.text)}`);
    else out.push(`${String(l.newLine).padStart(5)} ${l.type} ${truncate(l.text)}`);
  }
  return out.join('\n');
}

const byteLen = (s) => Buffer.byteLength(s, 'utf8');
const MIN_PARTIAL_BYTES = 1500;

function truncateHunk(h, room) {
  const lines = [];
  let size = byteLen(h.header) + 1;
  for (const l of h.lines) {
    const ls = byteLen(renderHunk({ header: '', lines: [l] })) ;
    if (size + ls > room) break;
    lines.push(l);
    size += ls;
  }
  return lines.length ? { header: h.header, lines } : null;
}

/**
 * Applique filtres et budgets.
 * Retourne { included, skipped, deleted, totalBytes } :
 *  - included : [{ path, oldPath, status, hunks (sélection), partial, droppedHunks }]
 *  - skipped  : [{ path, reason }]  fichiers NON analysés (à signaler)
 *  - deleted  : chemins supprimés (simple mention, sans contenu)
 */
export function planAnalysis(files, cfg) {
  const isIgnored = makeIgnoreMatcher(cfg.ignore);
  const skipped = [];
  const deleted = [];
  const candidates = [];

  for (const f of files) {
    if (isIgnored(f.path)) { skipped.push({ path: f.path, reason: 'ignored' }); continue; }
    if (f.binary) { skipped.push({ path: f.path, reason: 'binary' }); continue; }
    if (f.status === 'deleted') { deleted.push(f.path); continue; }
    if (f.hunks.length === 0) continue; // renommage pur, changement de mode : rien à relire
    candidates.push(f);
  }

  // Priorité : code source d'abord, tests/docs ensuite. Ordre d'origine conservé à priorité égale.
  const ordered = [...candidates].sort((a, b) => Number(isLowPriority(a.path)) - Number(isLowPriority(b.path)));

  const included = [];
  let used = 0;
  for (const f of ordered) {
    const remainingTotal = cfg.maxDiffBytes - used;
    const sel = selectHunks(f, Math.min(cfg.maxFileBytes, remainingTotal));
    if (!sel) {
      skipped.push({ path: f.path, reason: remainingTotal <= cfg.maxFileBytes ? 'diff-budget' : 'file-too-large' });
      continue;
    }
    used += sel.size;
    if (sel.dropped > 0) skipped.push({ path: f.path, reason: 'partial', detail: { analyzedUntilLine: sel.lastLine, droppedHunks: sel.dropped } });
    included.push({ path: f.path, oldPath: f.oldPath, status: f.status, hunks: sel.kept, partial: sel.dropped > 0 });
  }
  return { included, skipped, deleted, totalBytes: used };
}

/**
 * Garde les premiers blocs d'un fichier qui tiennent dans `cap` octets (le dernier peut être coupé).
 * Retourne null si rien ne tient. Jamais de trou au milieu : on s'arrête au premier bloc refusé.
 */
export function selectHunks(f, cap) {
  const kept = [];
  let size = byteLen(f.path) + 40;
  let truncated = 0;
  for (const h of f.hunks) {
    const hs = byteLen(renderHunk(h)) + 1;
    if (size + hs > cap) {
      const cut = cap - size >= MIN_PARTIAL_BYTES ? truncateHunk(h, cap - size) : null;
      if (cut) { kept.push(cut); size += byteLen(renderHunk(cut)) + 1; truncated = 1; }
      break;
    }
    kept.push(h);
    size += hs;
  }
  if (kept.length === 0) return null;
  const lastLine = kept[kept.length - 1].lines.filter((l) => l.newLine).pop()?.newLine ?? 0;
  return { kept, size, dropped: f.hunks.length - (kept.length - truncated), lastLine };
}

export { isLowPriority };

export function renderForModel(plan) {
  const parts = [];
  for (const f of plan.included) {
    const tag = f.status === 'added' ? 'nouveau' : f.status === 'renamed' ? `renommé depuis ${f.oldPath}` : 'modifié';
    parts.push(`### ${f.path} (${tag})${f.partial ? ' [PARTIEL : fin du diff non fournie]' : ''}`);
    for (const h of f.hunks) parts.push(renderHunk(h));
  }
  return parts.join('\n');
}

/** Lignes ajoutées par fichier : seules ces lignes acceptent un commentaire en ligne fiable. */
export function addedLineIndex(plan) {
  const idx = new Map();
  for (const f of plan.included) {
    const set = new Set();
    const text = new Map();
    for (const h of f.hunks) for (const l of h.lines) if (l.type === '+') { set.add(l.newLine); text.set(l.newLine, l.text); }
    idx.set(f.path, { added: set, text, oldPath: f.oldPath ?? f.path });
  }
  return idx;
}
