// Client GitLab minimal (API v4). Droits requis : lecture MR + création/mise à jour de notes.

import { createHash } from 'node:crypto';

export const SUMMARY_MARKER = '<!-- code-review-agent:summary -->';
// Déduplication des commentaires de ligne, sans stockage externe : une signature cachée est ajoutée
// à chaque commentaire publié, puis relue dans la MR à la relance.
//   signature = gravité + fichier + TEXTE de la ligne commentée (stable d'une exécution à l'autre, et si
//               la ligne se déplace sans changer, GitLab suit le fil lui-même) + mots-clés du problème.
// Même signature de ligne ET problème proche (mots-clés communs) => doublon. Problème différent sur la
// même ligne => nouveau commentaire. Ligne modifiée => nouvelle signature (l'ancien fil devient obsolète).
const FP_RE = /<!-- code-review-agent:fp=([0-9a-f]{12});kw=([a-z0-9,]*) -->/g;
const STOP = new Set(['dans', 'pour', 'avec', 'cette', 'sans', 'plus', 'vers', 'sont', 'peut', 'sera', 'alors', 'mais', 'lorsque', 'quand', 'comme', 'that', 'this', 'with', 'from', 'will', 'when', 'which']);

const normalize = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Mots-clés (racines de 5 lettres) du titre puis du problème, 8 maximum. */
export function keywords(f) {
  const out = [];
  for (const w of normalize(`${f.title} ${f.problem}`).match(/[a-z]{4,}/g) ?? []) {
    const stem = w.slice(0, 5);
    if (!STOP.has(w) && !out.includes(stem)) out.push(stem);
    if (out.length >= 8) break;
  }
  return out;
}

export function fingerprint(f, lineText = '') {
  const line = String(lineText).replace(/\s+/g, ' ').trim();
  return createHash('sha1').update(`${f.severity}|${f.file}|${line}`).digest('hex').slice(0, 12);
}
export const withFingerprint = (body, f, lineText) => `${body}\n\n<!-- code-review-agent:fp=${fingerprint(f, lineText)};kw=${keywords(f).join(',')} -->`;

export function isDuplicate(known, f, lineText) {
  const hex = fingerprint(f, lineText);
  const kw = keywords(f);
  return known.some((k) => {
    if (k.hex !== hex) return false;
    const shared = kw.filter((w) => k.kw.has(w)).length;
    return shared >= 2 || shared / Math.max(1, Math.min(kw.length, k.kw.size)) >= 0.4;
  });
}
export const remember = (known, f, lineText) => known.push({ hex: fingerprint(f, lineText), kw: new Set(keywords(f)) });

export class GitLabError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class GitLab {
  constructor({ apiUrl, projectId, token, fetchImpl = fetch, retries = 2, timeoutMs = 30_000 }) {
    this.apiUrl = apiUrl;
    this.projectId = encodeURIComponent(projectId);
    this.token = token;
    this.fetch = fetchImpl;
    this.retries = retries;
    this.timeoutMs = timeoutMs;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(`${this.apiUrl}/projects/${this.projectId}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    let lastErr;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        const res = await this.fetch(url, {
          method,
          headers: { 'PRIVATE-TOKEN': this.token, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < this.retries) {
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        const text = await res.text();
        if (!res.ok) throw new GitLabError(res.status, `${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
        return text ? JSON.parse(text) : null;
      } catch (e) {
        if (e instanceof GitLabError) throw e;
        lastErr = e;
        if (attempt < this.retries) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    throw new GitLabError(0, `${method} ${path} -> erreur réseau: ${lastErr?.message}`);
  }

  getMergeRequest(iid) {
    return this.request('GET', `/merge_requests/${iid}`);
  }

  async listDiscussions(iid) {
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.request('GET', `/merge_requests/${iid}/discussions`, { query: { per_page: 100, page } });
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  /** Retourne { summaryNoteId, fingerprints } d'après les notes existantes de l'agent. */
  async findPrevious(iid) {
    const discussions = await this.listDiscussions(iid);
    let summaryNoteId = null;
    const fingerprints = [];
    for (const d of discussions) {
      for (const n of d.notes ?? []) {
        if (typeof n.body !== 'string' || n.system) continue;
        if (n.body.includes(SUMMARY_MARKER)) summaryNoteId = n.id;
        for (const m of n.body.matchAll(FP_RE)) fingerprints.push({ hex: m[1], kw: new Set(m[2].split(',').filter(Boolean)) });
      }
    }
    return { summaryNoteId, fingerprints };
  }

  createNote(iid, body) {
    return this.request('POST', `/merge_requests/${iid}/notes`, { body: { body } });
  }
  updateNote(iid, noteId, body) {
    return this.request('PUT', `/merge_requests/${iid}/notes/${noteId}`, { body: { body } });
  }
  createInlineDiscussion(iid, body, position) {
    return this.request('POST', `/merge_requests/${iid}/discussions`, { body: { body, position } });
  }
}
