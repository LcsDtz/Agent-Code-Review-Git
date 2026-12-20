// Détection de secrets dans le diff AVANT envoi au modèle.
//
// Comportement (prudent et documenté dans le README) :
//  - la valeur détectée est remplacée par [SECRET MASQUÉ] dans le texte envoyé à Claude ;
//  - le contenu des fichiers sensibles (.env, clés, config/secrets/…) n'est jamais envoyé ;
//  - chaque secret détecté sur une ligne AJOUTÉE produit une remarque CRITICAL générée localement,
//    qui ne contient jamais la valeur (seulement le type, le fichier et la ligne).
// La détection est heuristique : elle réduit le risque, elle ne le supprime pas.

const MASK = '[SECRET MASQUÉ]';

const KNOWN = [
  ['clé privée', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['token GitLab', /\bglpat-[A-Za-z0-9_-]{15,}/g],
  ['clé API Anthropic', /\bsk-ant-[A-Za-z0-9_-]{10,}/g],
  ['clé API (sk-)', /\bsk-[A-Za-z0-9]{20,}/g],
  ['token GitHub', /\bgh[pousr]_[A-Za-z0-9]{30,}/g],
  ['clé d\'accès AWS', /\bAKIA[0-9A-Z]{16}\b/g],
  ['clé API Google', /\bAIza[0-9A-Za-z_-]{30,}/g],
  ['token Slack', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['jeton JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['identifiants dans une URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s:/@'"]{6,})@/gi],
];

// nom évocateur = « valeur » littérale de 12+ caractères (lettre ET chiffre), hors espaces réservés.
const ASSIGN = /\b([A-Za-z0-9_.-]*(?:pass(?:word|wd)?|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|token)[A-Za-z0-9_.-]*)(["']?\s*(?:=>|[:=])\s*)(["'])([^"'\s]{12,})\3/gi;
const PLACEHOLDER = /(\$\{|\{\{|<[^>]+>|%[a-z_]+%|your[_-]|example|changeme|placeholder|xxxx|\*\*\*\*|process\.env|getenv|env\(|%env\()/i;

const looksLikeSecret = (v) => /[A-Za-z]/.test(v) && /\d/.test(v) && !PLACEHOLDER.test(v);

/** Retourne { text, types } : texte masqué et types de secrets trouvés (sans valeurs). */
export function maskSecrets(text) {
  const types = [];
  let out = text;
  for (const [label, re] of KNOWN) {
    out = out.replace(re, (m, g1) => {
      types.push(label);
      if (label === 'identifiants dans une URL') return m.replace(g1, MASK);
      return MASK;
    });
  }
  out = out.replace(ASSIGN, (m, name, sep, q, value) => {
    if (value === MASK || !looksLikeSecret(value)) return m;
    types.push('identifiant en dur');
    return `${name}${sep}${q}${MASK}${q}`;
  });
  return { text: out, types };
}

const label = (types) => [...new Set(types)].join(', ');

/**
 * Parcourt les lignes d'un fichier du diff (parseDiff), masque en place et retourne les remarques CRITICAL.
 * Les lignes supprimées/contexte sont masquées mais ne génèrent pas de remarque (secret déjà historique).
 */
export function scrubFile(file) {
  const findings = [];
  for (const h of file.hunks) {
    let inKey = false; // corps d'une clé privée multi-lignes
    for (const l of h.lines) {
      if (inKey) {
        if (/-----END [A-Z ]*PRIVATE KEY-----/.test(l.text)) inKey = false;
        l.text = MASK;
        continue;
      }
      if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(l.text) && !/-----END [A-Z ]*PRIVATE KEY-----/.test(l.text)) inKey = true;
      const { text, types } = maskSecrets(l.text);
      if (!types.length) continue;
      l.text = text;
      if (l.type === '+') {
        findings.push({
          severity: 'CRITICAL', file: file.path, line: l.newLine, source: 'secret-scan',
          title: `Secret exposé dans le code (${label(types)})`,
          problem: `Un secret (${label(types)}) semble écrit en dur sur cette ligne. Sa valeur est masquée dans ce rapport.`,
          consequence: 'Toute personne ayant accès au dépôt peut l\'utiliser, et il reste dans l\'historique Git même après suppression.',
          fix: 'Révoquer et renouveler le secret, le retirer du code (et de l\'historique), puis le fournir via une variable d\'environnement ou un gestionnaire de secrets.',
        });
      }
    }
  }
  return findings;
}
