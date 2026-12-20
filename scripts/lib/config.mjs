// Configuration issue des variables d'environnement. Aucune dépendance.

const posInt = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const nonNegInt = (v, d) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const posNum = (v, d) => {
  const n = Number.parseFloat(v ?? '');
  return Number.isFinite(n) && n > 0 ? n : d;
};
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const list = (v) =>
  String(v ?? '')
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);

// Fichiers sans valeur de relecture : lockfiles, générés, binaires, dépendances.
export const DEFAULT_IGNORE = [
  '**/package-lock.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/composer.lock',
  '**/Gemfile.lock', '**/poetry.lock', '**/Pipfile.lock', '**/go.sum', '**/Cargo.lock',
  '**/*.min.js', '**/*.min.css', '**/*.map', '**/*.snap',
  '**/node_modules/**', '**/vendor/**', '**/dist/**', '**/build/**', '**/.next/**',
  '**/*.generated.*', '**/*.pb.go', '**/*_pb2.py',
  '**/*.{png,jpg,jpeg,gif,webp,ico,svg,pdf,zip,gz,tar,woff,woff2,ttf,eot,mp3,mp4,mov,jar,exe,dll,so,bin}',
];

export function loadConfig(env = process.env) {
  // Absente => défaut ; définie (même vide, ou « none ») => exactement ce qui est écrit.
  // Les noms inconnus sont ignorés : une faute de frappe ne réactive jamais les commentaires en ligne.
  const rawSeverities = env.REVIEW_INLINE_SEVERITIES === undefined ? 'CRITICAL,WARNING' : env.REVIEW_INLINE_SEVERITIES;
  const severities = list(rawSeverities).map((s) => s.toUpperCase()).filter((s) => ['CRITICAL', 'WARNING', 'SUGGESTION'].includes(s));
  return {
    maxDiffBytes: posInt(env.REVIEW_MAX_DIFF_BYTES, 150_000),
    maxFileBytes: posInt(env.REVIEW_MAX_FILE_BYTES, 40_000),
    maxFiles: posInt(env.REVIEW_MAX_FILES, 200),
    contextLines: nonNegInt(env.REVIEW_CONTEXT_LINES, 4),
    maxBudgetUsd: posNum(env.REVIEW_MAX_BUDGET_USD, 1.0),
    timeoutSec: posInt(env.REVIEW_TIMEOUT_SEC, 600),
    maxFindings: posInt(env.REVIEW_MAX_FINDINGS, 20),
    model: env.REVIEW_MODEL || null, // null => le modèle par défaut de Claude Code (« inherit »)
    language: env.REVIEW_LANGUAGE === 'en' ? 'en' : 'fr',
    ignore: [...DEFAULT_IGNORE, ...list(env.REVIEW_IGNORE)],
    inlineSeverities: new Set(severities),
    dryRun: truthy(env.REVIEW_DRY_RUN),
    bare: env.REVIEW_BARE === undefined ? true : truthy(env.REVIEW_BARE),
    extraInstructions: String(env.REVIEW_EXTRA_INSTRUCTIONS ?? '').slice(0, 2000),
    envPassthrough: list(env.REVIEW_CLAUDE_ENV_PASSTHROUGH).filter((n) => /^[A-Z_][A-Z0-9_]*$/i.test(n) && !/TOKEN|SECRET|PASSWORD/i.test(n)),
    claudeBin: env.CLAUDE_BIN || 'claude',
    outDir: env.REVIEW_OUT_DIR || 'review-output',
    gitlab: {
      apiUrl: (env.CI_API_V4_URL || '').replace(/\/+$/, ''),
      projectId: env.CI_PROJECT_ID || '',
      mrIid: env.CI_MERGE_REQUEST_IID || '',
      token: env.GITLAB_REVIEW_TOKEN || '',
    },
  };
}
