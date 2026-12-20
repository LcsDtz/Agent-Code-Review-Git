// Exécution de Claude Code en mode non interactif, isolé et en lecture seule.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { READ_DENY_RULES } from './sensitive.mjs';

export const SEVERITIES = ['CRITICAL', 'WARNING', 'SUGGESTION'];

export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: SEVERITIES },
          file: { type: 'string' },
          line: { type: ['integer', 'null'] },
          title: { type: 'string' },
          problem: { type: 'string' },
          consequence: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'file', 'line', 'title', 'problem', 'consequence', 'fix'],
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['findings', 'notes'],
};

const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

// Jamais de lecture de secrets, même si le modèle est manipulé par le contenu du diff.
// Les règles Read(...) sont appliquées par Claude Code à Read, Grep et Glob (vérifié par tests réels).
const DENY = [
  'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task',
  ...READ_DENY_RULES,
];

// Seules ces variables sont transmises au processus Claude. Notamment PAS GITLAB_REVIEW_TOKEN,
// ni CI_JOB_TOKEN, ni aucune variable CI/CD du projet.
const ENV_ALLOW = [
  /^PATH$/i, /^HOME$/, /^USERPROFILE$/, /^APPDATA$/, /^LOCALAPPDATA$/, /^TEMP$/i, /^TMP$/i, /^TMPDIR$/,
  /^SystemRoot$/i, /^ComSpec$/i, /^LANG$/, /^LC_/, /^TERM$/, /^SHELL$/,
  /^ANTHROPIC_/, /^CLAUDE_CODE_/, /^AWS_/, /^GOOGLE_/, /^GCLOUD_/, /^CLOUD_ML_/, /^VERTEX_/,
  /^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/, /^SSL_CERT_/,
];

// `extra` : noms de variables supplémentaires (REVIEW_CLAUDE_ENV_PASSTHROUGH), fixés par les mainteneurs.
export function scrubEnv(env = process.env, extra = []) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (ENV_ALLOW.some((r) => r.test(k)) || extra.includes(k)) out[k] = v;
  out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return out;
}

export function loadAgent(file) {
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  if (!m) throw new Error(`Agent invalide (frontmatter manquant): ${file}`);
  const meta = {};
  for (const l of m[1].split('\n')) {
    const i = l.indexOf(':');
    if (i > 0) meta[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return {
    name: meta.name,
    description: meta.description,
    tools: (meta.tools ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    model: meta.model,
    prompt: m[2].trim(),
  };
}

export function buildArgs(cfg, agent) {
  const args = ['-p'];
  if (cfg.bare) args.push('--bare');
  else args.push('--strict-mcp-config', '--disable-slash-commands');
  args.push(
    '--agents', JSON.stringify({ [agent.name]: { description: agent.description, prompt: agent.prompt, tools: agent.tools, model: agent.model } }),
    '--agent', agent.name,
    '--tools', READ_ONLY_TOOLS.join(','),
    '--allowedTools', READ_ONLY_TOOLS.join(','),
    '--disallowedTools', DENY.join(','),
    '--permission-mode', 'dontAsk',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(OUTPUT_SCHEMA),
    '--max-budget-usd', String(cfg.maxBudgetUsd),
    '--no-session-persistence',
  );
  if (cfg.model) args.push('--model', cfg.model); // sinon : modèle par défaut (inherit)
  return args;
}

/** Lance Claude ; le prompt passe par stdin (pas de limite de taille d'arguments). */
export function runClaude({ cfg, agent, prompt, cwd, env = process.env }) {
  return new Promise((resolve, reject) => {
    const args = buildArgs(cfg, agent);
    // CLAUDE_BIN peut être un script .js/.mjs (utile pour les tests avec un faux Claude).
    const viaNode = /\.(c|m)?js$/i.test(cfg.claudeBin);
    const child = spawn(viaNode ? process.execPath : cfg.claudeBin, viaNode ? [cfg.claudeBin, ...args] : args, { cwd, env: scrubEnv(env, cfg.envPassthrough), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, cfg.timeoutSec * 1000);
    child.stdout.on('data', (d) => { if (stdout.length < 20_000_000) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 100_000) stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Impossible de lancer « ${cfg.claudeBin} » : ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`Délai dépassé (${cfg.timeoutSec}s) : review interrompue.`));
      resolve({ code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

/** Normalise l'enveloppe JSON de `claude -p --output-format json`. */
export function parseEnvelope({ code, stdout, stderr }) {
  let env;
  try {
    env = JSON.parse(stdout);
  } catch {
    throw new Error(`Sortie Claude illisible (code ${code}). ${stderr.trim().slice(0, 300)}`);
  }
  if (Array.isArray(env)) env = env.findLast((e) => e?.type === 'result') ?? {};
  const metrics = {
    costUsd: env.total_cost_usd ?? null,
    durationMs: env.duration_ms ?? null,
    turns: env.num_turns ?? null,
    inputTokens: env.usage?.input_tokens ?? null,
    outputTokens: env.usage?.output_tokens ?? null,
    cacheReadTokens: env.usage?.cache_read_input_tokens ?? null,
    cacheWriteTokens: env.usage?.cache_creation_input_tokens ?? null,
  };
  if (env.is_error || (env.subtype && env.subtype !== 'success')) {
    const why = env.subtype === 'error_max_budget_usd' ? 'budget maximal atteint (REVIEW_MAX_BUDGET_USD)' : env.result || env.subtype || 'erreur Claude';
    throw Object.assign(new Error(`Claude a échoué : ${String(why).slice(0, 300)}`), { metrics });
  }
  let out = env.structured_output;
  if (!out && typeof env.result === 'string') {
    const t = env.result.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    try { out = JSON.parse(t); } catch { /* traité plus bas */ }
  }
  if (!out || typeof out !== 'object') throw Object.assign(new Error('Réponse sans JSON structuré exploitable.'), { metrics });
  return { output: out, metrics };
}

const SEV_ORDER = { CRITICAL: 0, WARNING: 1, SUGGESTION: 2 };

/** Valide et nettoie les remarques : tout ce qui est incomplet est écarté (et compté). */
export function sanitizeFindings(output, { maxFindings = 20 } = {}) {
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const valid = [];
  let dropped = 0;
  for (const f of Array.isArray(output.findings) ? output.findings : []) {
    const sev = str(f?.severity).toUpperCase();
    const item = {
      severity: sev,
      file: str(f?.file).replace(/^\.?\//, ''),
      line: Number.isInteger(f?.line) && f.line > 0 ? f.line : null,
      title: str(f?.title).slice(0, 120),
      problem: str(f?.problem).slice(0, 700),
      consequence: str(f?.consequence).slice(0, 400),
      fix: str(f?.fix).slice(0, 900),
    };
    if (!SEV_ORDER.hasOwnProperty(sev) || !item.file || !item.title || !item.problem) { dropped++; continue; }
    valid.push(item);
  }
  valid.sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  const overflow = Math.max(0, valid.length - maxFindings);
  const notes = (Array.isArray(output.notes) ? output.notes : []).map(str).filter(Boolean).slice(0, 3);
  return { findings: valid.slice(0, maxFindings), dropped, overflow, notes };
}
