// Mise en forme des résultats (commentaires MR, logs, artefacts) et masquage des secrets.

import { SUMMARY_MARKER } from './gitlab.mjs';

const T = {
  fr: {
    title: 'Code Review',
    result: (n) => (n === 0 ? 'Aucun problème significatif détecté.' : `Résultat : ${n} problème${n > 1 ? 's' : ''} détecté${n > 1 ? 's' : ''}.`),
    clean: 'Le code semble fonctionnel au regard des modifications analysées.',
    consequence: 'Conséquence',
    fix: 'Correction proposée',
    notAnalyzed: 'Non analysés',
    notes: 'Points non vérifiables (contexte insuffisant)',
    suggestions: 'Suggestions',
    other: 'Autres remarques',
    commit: 'Commit analysé',
    files: (n) => `${n} fichier${n > 1 ? 's' : ''} analysé${n > 1 ? 's' : ''}`,
    reasons: {
      ignored: 'ignoré (fichier généré, binaire ou dépendance)',
      binary: 'binaire',
      'file-too-large': 'trop volumineux (REVIEW_MAX_FILE_BYTES)',
      'diff-budget': 'budget de diff atteint (REVIEW_MAX_DIFF_BYTES)',
      'file-limit': 'nombre maximal de fichiers atteint (REVIEW_MAX_FILES)',
      sensitive: 'fichier sensible : contenu non transmis au modèle, non relu',
      partial: (d) => `partiellement analysé : jusqu'à la ligne ${d.analyzedUntilLine}, ${d.droppedHunks} bloc(s) non analysé(s)`,
    },
    overflow: (n) => `${n} remarque(s) de moindre gravité omise(s) (REVIEW_MAX_FINDINGS).`,
    dropped: (n) => `${n} remarque(s) incomplète(s) écartée(s).`,
    deleted: (n) => `${n} fichier(s) supprimé(s) : non relus ligne à ligne.`,
  },
  en: {
    title: 'Code Review',
    result: (n) => (n === 0 ? 'No significant issue detected.' : `Result: ${n} issue${n > 1 ? 's' : ''} found.`),
    clean: 'The code looks functional with respect to the analyzed changes.',
    consequence: 'Consequence',
    fix: 'Suggested fix',
    notAnalyzed: 'Not analyzed',
    notes: 'Could not be verified (insufficient context)',
    suggestions: 'Suggestions',
    other: 'Other findings',
    commit: 'Analyzed commit',
    files: (n) => `${n} file${n > 1 ? 's' : ''} analyzed`,
    reasons: {
      ignored: 'ignored (generated, binary or dependency)',
      binary: 'binary',
      'file-too-large': 'too large (REVIEW_MAX_FILE_BYTES)',
      'diff-budget': 'diff budget reached (REVIEW_MAX_DIFF_BYTES)',
      'file-limit': 'maximum number of files reached (REVIEW_MAX_FILES)',
      sensitive: 'sensitive file: content not sent to the model, not reviewed',
      partial: (d) => `partially analyzed: up to line ${d.analyzedUntilLine}, ${d.droppedHunks} hunk(s) not analyzed`,
    },
    overflow: (n) => `${n} lower-severity finding(s) omitted (REVIEW_MAX_FINDINGS).`,
    dropped: (n) => `${n} incomplete finding(s) discarded.`,
    deleted: (n) => `${n} deleted file(s): not reviewed line by line.`,
  },
};

const SECRET_PATTERNS = [
  /\bglpat-[A-Za-z0-9_-]{15,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-[A-Za-z0-9]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

/** Dernier rempart : aucun secret reconnaissable ne sort dans un commentaire, un log ou un artefact. */
export function redact(text) {
  let out = String(text);
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => `${m.slice(0, 4)}****[masqué]`);
  return out;
}

export function countBySeverity(findings) {
  const c = { CRITICAL: 0, WARNING: 0, SUGGESTION: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

const loc = (f) => (f.line ? `${f.file}:${f.line}` : f.file);
const fence = (s) => (s.includes('\n') || /[;{}()=]/.test(s) ? `\n\`\`\`\n${s.replace(/```/g, "'''")}\n\`\`\`` : ` ${s}`);

export function formatFindingBody(f, lang = 'fr') {
  const t = T[lang];
  const lines = [`**${f.severity}** – ${f.title}`, '', f.problem];
  if (f.consequence) lines.push('', `**${t.consequence} :** ${f.consequence}`);
  if (f.fix) lines.push('', `**${t.fix} :**${fence(f.fix)}`);
  return redact(lines.join('\n'));
}

function formatFindingBlock(f, lang) {
  const t = T[lang];
  const out = [`### ${f.severity} – \`${loc(f)}\``, `**${f.title}.** ${f.problem}`];
  if (f.consequence) out.push('', `${t.consequence} : ${f.consequence}`);
  if (f.fix) out.push('', `${t.fix} :${fence(f.fix)}`);
  return out.join('\n');
}

/**
 * @param model  { findings, notes, dropped, overflow }
 * @param ctx    { plan, headSha, inlinePosted:Set<finding>, lang }
 */
export function formatSummary(model, ctx) {
  const lang = ctx.lang ?? 'fr';
  const t = T[lang];
  const { findings, notes, dropped, overflow } = model;
  const counts = countBySeverity(findings);
  const posted = ctx.inlinePosted ?? new Set();
  const out = [SUMMARY_MARKER, `## ${t.title}`, ''];

  out.push(`**${t.result(findings.length)}**`);
  if (findings.length === 0) out.push(t.clean);
  else {
    out.push('', `- CRITICAL : ${counts.CRITICAL}`, `- WARNING : ${counts.WARNING}`, `- SUGGESTION : ${counts.SUGGESTION}`);
    const rest = findings.filter((f) => !posted.has(f) && f.severity !== 'SUGGESTION');
    const sugg = findings.filter((f) => !posted.has(f) && f.severity === 'SUGGESTION');
    const inline = findings.filter((f) => posted.has(f));
    if (inline.length) out.push('', ...inline.map((f) => `- ${f.severity} \`${loc(f)}\` – ${f.title} _(commentaire en ligne)_`));
    if (rest.length) out.push('', ...rest.map((f) => formatFindingBlock(f, lang)).flatMap((b, i) => (i ? ['', b] : [b])));
    if (sugg.length) out.push('', `<details><summary>${t.suggestions} (${sugg.length})</summary>`, '', ...sugg.map((f) => formatFindingBlock(f, lang)).flatMap((b, i) => (i ? ['', b] : [b])), '', '</details>');
  }
  if (notes.length) out.push('', `**${t.notes} :**`, ...notes.map((n) => `- ${n}`));

  const ns = ctx.plan.skipped.filter((s) => s.reason !== 'ignored' && s.reason !== 'binary');
  const extra = [];
  if (ns.length) {
    extra.push(`**${t.notAnalyzed} (${ns.length}) :**`);
    for (const s of ns.slice(0, 15)) {
      const r = s.reason === 'partial' ? t.reasons.partial(s.detail) : t.reasons[s.reason];
      extra.push(`- \`${s.path}\` – ${r}`);
    }
    if (ns.length > 15) extra.push(`- … +${ns.length - 15}`);
  }
  if (ctx.plan.deleted.length) extra.push(t.deleted(ctx.plan.deleted.length));
  if (overflow) extra.push(t.overflow(overflow));
  if (dropped) extra.push(t.dropped(dropped));
  if (extra.length) out.push('', ...extra);

  const sha = ctx.headSha ? ctx.headSha.slice(0, 8) : 'local';
  out.push('', `<sub>${t.commit} : ${sha} · ${t.files(ctx.plan.included.length)}</sub>`);
  return redact(out.join('\n'));
}

export function formatMetrics(metrics, plan) {
  const m = metrics ?? {};
  const fmt = (v, s = '') => (v === null || v === undefined ? 'n/d' : `${v}${s}`);
  return [
    `fichiers analysés: ${plan.included.length}`,
    `fichiers non analysés: ${plan.skipped.filter((s) => s.reason !== 'ignored' && s.reason !== 'binary').length} (+${plan.skipped.filter((s) => s.reason === 'ignored' || s.reason === 'binary').length} ignorés)`,
    `taille du diff envoyé: ${plan.totalBytes} octets`,
    `tokens entrée/sortie: ${fmt(m.inputTokens)}/${fmt(m.outputTokens)} (cache lu ${fmt(m.cacheReadTokens)}, écrit ${fmt(m.cacheWriteTokens)})`,
    `tours: ${fmt(m.turns)} · durée: ${m.durationMs == null ? 'n/d' : (m.durationMs / 1000).toFixed(1) + ' s'} · coût: ${m.costUsd == null ? 'n/d' : '$' + Number(m.costUsd).toFixed(4)}`,
  ].join('\n');
}
