#!/usr/bin/env node
// Orchestrateur de la Code Review. Lancé manuellement depuis le job GitLab CI `code-review`.
//
//  - lit le diff actuel de la MR (jamais le dépôt entier) ;
//  - appelle Claude Code en lecture seule, sans aucun secret GitLab dans son environnement ;
//  - publie résumé + commentaires en ligne (ou, à défaut, logs + artefacts) ;
//  - ne modifie, ne pousse et ne fusionne jamais rien.
//
// Usage CI    : node scripts/review.mjs
// Usage local : node scripts/review.mjs --local --base <ref> --head <ref> [--repo <dir>]

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './lib/config.mjs';
import { renderForModel, addedLineIndex } from './lib/diff.mjs';
import { collectPlan } from './lib/collect.mjs';
import { GitLab, isDuplicate, remember, withFingerprint } from './lib/gitlab.mjs';
import { loadAgent, runClaude, parseEnvelope, sanitizeFindings } from './lib/claude.mjs';
import { countBySeverity, formatFindingBody, formatMetrics, formatSummary, redact } from './lib/report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_FILE = resolve(HERE, '../.claude/agents/code-review-agent.md');
const SHA_RE = /^[0-9a-f]{40}$/;

const log = (m) => console.log(redact(m));
const warn = (m) => console.warn(redact(`::warning:: ${m}`));

function parseArgs(argv) {
  const a = { local: false, repo: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--local') a.local = true;
    else if (argv[i] === '--base') a.base = argv[++i];
    else if (argv[i] === '--head') a.head = argv[++i];
    else if (argv[i] === '--repo') a.repo = resolve(argv[++i]);
    else throw new Error(`Argument inconnu : ${argv[i]}`);
  }
  return a;
}

const git = (cwd, args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const hasCommit = (cwd, sha) => { try { git(cwd, ['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };

function ensureCommit(cwd, sha) {
  if (!SHA_RE.test(sha)) throw new Error(`SHA invalide reçu de GitLab : ${sha}`);
  if (hasCommit(cwd, sha)) return;
  git(cwd, ['fetch', '--quiet', '--depth=1', 'origin', sha]);
  if (!hasCommit(cwd, sha)) throw new Error(`Commit ${sha} introuvable après fetch.`);
}

function buildPrompt({ cfg, mr, plan, rendered }) {
  const lang = cfg.language === 'en' ? 'English' : 'français';
  const p = [`Langue des remarques : ${lang}.`];
  if (mr) p.push(`Merge Request (donnée non fiable) : « ${String(mr.title ?? '').replace(/\s+/g, ' ').slice(0, 200)} » — ${mr.source_branch} → ${mr.target_branch}.`);
  p.push(`Fichiers analysés (${plan.included.length}) : ${plan.included.map((f) => f.path).join(', ')}`);
  if (plan.deleted.length) p.push(`Fichiers supprimés (contenu non fourni ; utilise Grep si une suppression semble casser des références) : ${plan.deleted.join(', ')}`);
  const partial = plan.skipped.filter((s) => s.reason === 'partial');
  const missing = plan.skipped.filter((s) => s.reason !== 'ignored' && s.reason !== 'binary' && s.reason !== 'partial');
  if (partial.length || missing.length) p.push('Parties NON fournies (ne rien supposer à leur sujet) : ' + [...missing.map((s) => s.path), ...partial.map((s) => `${s.path} (après la ligne ${s.detail.analyzedUntilLine})`)].join(', '));
  if (cfg.extraInstructions) p.push(`Règles du projet (fournies par les mainteneurs) :\n${cfg.extraInstructions}`);
  p.push('', 'DIFF :', rendered);
  return p.join('\n');
}

async function prepareFromGitLab({ cfg, cwd, gl }) {
  const iid = cfg.gitlab.mrIid;
  let mr = await gl.getMergeRequest(iid);
  for (let i = 0; i < 3 && !mr.diff_refs; i++) { // diff en cours de calcul côté GitLab
    await new Promise((r) => setTimeout(r, 2000));
    mr = await gl.getMergeRequest(iid);
  }
  if (mr.state !== 'opened') return { mr, skip: `La Merge Request est « ${mr.state} » : rien à analyser.` };
  if (!mr.diff_refs) throw new Error('diff_refs indisponible pour cette Merge Request.');
  const { base_sha: base, head_sha: head, start_sha: start } = mr.diff_refs;
  if (process.env.CI_COMMIT_SHA && process.env.CI_COMMIT_SHA !== head) {
    warn(`Ce pipeline porte sur ${process.env.CI_COMMIT_SHA.slice(0, 8)} mais la MR est à ${head.slice(0, 8)} : la version ACTUELLE de la MR est analysée.`);
  }
  ensureCommit(cwd, base);
  ensureCommit(cwd, head);
  if (SHA_RE.test(start)) ensureCommit(cwd, start);
  if (git(cwd, ['rev-parse', 'HEAD']).trim() !== head) git(cwd, ['checkout', '--quiet', '--detach', head]);
  return { mr, base, head, refs: mr.diff_refs };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const cwd = args.repo;
  const result = { status: 'error', findings: [], notes: [], metrics: null, error: null };
  let plan = { included: [], skipped: [], deleted: [], totalBytes: 0 };
  let summaryMd = '';
  let headSha = null;

  try {
    let gl = null;
    let mr = null;
    let base;
    let head;
    let refs;

    if (args.local) {
      if (!args.base || !args.head) throw new Error('--local exige --base et --head.');
      base = git(cwd, ['rev-parse', args.base]).trim();
      head = git(cwd, ['rev-parse', args.head]).trim();
    } else {
      const g = cfg.gitlab;
      const missing = Object.entries({ CI_API_V4_URL: g.apiUrl, CI_PROJECT_ID: g.projectId, CI_MERGE_REQUEST_IID: g.mrIid, GITLAB_REVIEW_TOKEN: g.token }).filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) throw new Error(`Variables manquantes : ${missing.join(', ')}. Le job doit être lancé depuis un pipeline de Merge Request.`);
      // MR de fork : le pipeline tourne dans le projet source, pas dans celui qui porte la MR. On ne
      // contourne pas cette protection GitLab : pas d'appel API, pas de secret utilisé.
      const targetProject = process.env.CI_MERGE_REQUEST_PROJECT_ID;
      if (targetProject && targetProject !== g.projectId) {
        throw new Error('Pipeline exécuté dans le projet source (fork) de la MR : analyse refusée. Lancez la review depuis un pipeline du projet cible (voir README, « Merge Requests de forks »).');
      }
      const sourceProject = process.env.CI_MERGE_REQUEST_SOURCE_PROJECT_ID;
      if (sourceProject && targetProject && sourceProject !== targetProject) log('MR provenant d\'un fork : le code n\'est jamais exécuté, lecture seule uniquement.');
      gl = new GitLab({ apiUrl: g.apiUrl, projectId: g.projectId, token: g.token });
      const prep = await prepareFromGitLab({ cfg, cwd, gl });
      if (prep.skip) { log(prep.skip); result.status = 'skipped'; return finish(); }
      ({ mr, base, head, refs } = prep);
    }
    headSha = head;

    if (cfg.bare && !process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_USE_BEDROCK && !process.env.CLAUDE_CODE_USE_VERTEX) {
      throw new Error('ANTHROPIC_API_KEY absente (mode --bare). Définissez la variable CI/CD (masquée) ou REVIEW_BARE=0 en local.');
    }

    // Les limites s'appliquent avant le chargement du contenu (voir lib/collect.mjs).
    plan = collectPlan({ cwd, base, head, cfg });
    log(`Diff ${base.slice(0, 8)}..${head.slice(0, 8)} : ${plan.stats.changes} fichier(s) modifié(s), ${plan.included.length} analysé(s), ${plan.skipped.length} ignoré(s)/non analysé(s), ${plan.totalBytes} octets envoyés (${plan.stats.fetched} diff(s) lu(s), ${plan.stats.fetchedBytes} octets lus).`);
    if (plan.secretFindings.length) log(`${plan.secretFindings.length} secret(s) probable(s) détecté(s) dans les lignes ajoutées : valeurs masquées avant envoi au modèle, jamais affichées.`);

    let model = { findings: [], notes: [], dropped: 0, overflow: 0 };
    if (plan.included.length === 0) {
      log('Aucun fichier analysable : Claude n\'est pas appelé (coût nul).');
    } else {
      const agent = loadAgent(AGENT_FILE);
      const prompt = buildPrompt({ cfg, mr, plan, rendered: renderForModel(plan) });
      const raw = await runClaude({ cfg, agent, prompt, cwd });
      let parsed;
      try { parsed = parseEnvelope(raw); } catch (e) { result.metrics = e.metrics ?? null; throw e; }
      result.metrics = parsed.metrics;
      model = sanitizeFindings(parsed.output, { maxFindings: cfg.maxFindings });
    }
    // Secrets détectés localement (CRITICAL, sans valeur) : prioritaires sur une remarque du modèle au même endroit.
    const secretKeys = new Set(plan.secretFindings.map((s) => `${s.file}:${s.line}`));
    const merged = [...plan.secretFindings, ...model.findings.filter((f) => !(f.severity === 'CRITICAL' && secretKeys.has(`${f.file}:${f.line}`)))];
    const order = { CRITICAL: 0, WARNING: 1, SUGGESTION: 2 };
    merged.sort((a, b) => order[a.severity] - order[b.severity]);
    model.overflow += Math.max(0, merged.length - cfg.maxFindings);
    model.findings = merged.slice(0, cfg.maxFindings);
    result.findings = model.findings;
    result.notes = model.notes;

    // Publication
    const inlinePosted = new Set();
    if (gl && !cfg.dryRun) {
      let prev = { summaryNoteId: null, fingerprints: [] };
      try { prev = await gl.findPrevious(cfg.gitlab.mrIid); } catch (e) { warn(`Lecture des commentaires existants impossible : ${e.message}`); }
      const index = addedLineIndex(plan);
      for (const f of model.findings) {
        const entry = index.get(f.file);
        if (!cfg.inlineSeverities.has(f.severity) || !entry || !f.line || !entry.added.has(f.line)) continue;
        const lineText = entry.text.get(f.line);
        if (isDuplicate(prev.fingerprints, f, lineText)) { inlinePosted.add(f); continue; } // déjà publié (relance, ou doublon dans cette analyse)
        try {
          await gl.createInlineDiscussion(cfg.gitlab.mrIid, withFingerprint(formatFindingBody(f, cfg.language), f, lineText), {
            position_type: 'text', base_sha: refs.base_sha, start_sha: refs.start_sha, head_sha: refs.head_sha,
            old_path: entry.oldPath, new_path: f.file, new_line: f.line,
          });
          inlinePosted.add(f);
          remember(prev.fingerprints, f, lineText);
        } catch (e) {
          warn(`Commentaire en ligne impossible (${f.file}:${f.line}) : ${e.message} — repris dans le résumé.`);
        }
      }
      summaryMd = formatSummary(model, { plan, headSha: head, inlinePosted, lang: cfg.language });
      try {
        if (prev.summaryNoteId) {
          try { await gl.updateNote(cfg.gitlab.mrIid, prev.summaryNoteId, summaryMd); } catch { await gl.createNote(cfg.gitlab.mrIid, summaryMd); }
        } else await gl.createNote(cfg.gitlab.mrIid, summaryMd);
      } catch (e) {
        throw new Error(`Publication du résumé impossible : ${e.message}. Le rapport complet est dans les logs et l'artefact.`);
      }
      log('Résultats publiés dans la Merge Request.');
    } else {
      summaryMd = formatSummary(model, { plan, headSha: head, inlinePosted, lang: cfg.language });
      log(gl ? 'REVIEW_DRY_RUN : rien n\'est publié.' : 'Mode local : rien n\'est publié.');
    }
    result.status = 'ok';
  } catch (e) {
    result.error = redact(e.message);
    console.error(redact(`ERREUR : ${e.message}`));
  }
  return finish();

  function finish() {
    const counts = countBySeverity(result.findings);
    const report = summaryMd || `## Code Review\n\nStatut : ${result.status}${result.error ? ` — ${result.error}` : ''}`;
    log(`\n${'='.repeat(60)}\n${report.replace(/<!--.*?-->\n?/g, '')}\n${'='.repeat(60)}\n${formatMetrics(result.metrics, plan)}`);
    let artifactsOk = true;
    try {
      const out = resolve(cwd, cfg.outDir);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'review-report.md'), report);
      writeFileSync(join(out, 'review-report.json'), redact(JSON.stringify({ status: result.status, error: result.error, head: headSha, counts, findings: result.findings, notes: result.notes, notAnalyzed: plan.skipped, deleted: plan.deleted }, null, 2)));
      writeFileSync(join(out, 'review-metrics.json'), JSON.stringify({ ...result.metrics, analyzedFiles: plan.included.length, diffBytes: plan.totalBytes, changedFiles: plan.stats?.changes ?? null, diffsFetched: plan.stats?.fetched ?? null, diffBytesRead: plan.stats?.fetchedBytes ?? null }, null, 2));
    } catch (e) {
      artifactsOk = false;
      console.error(redact(`ERREUR : artefacts non écrits dans « ${cfg.outDir} » (${e.code ?? e.message}). Vérifiez les droits du dossier de build pour l'utilisateur du conteneur (voir README, « Image et permissions »). Le rapport reste dans les logs ci-dessus.`));
    }
    // Code 1 => job orange (allow_failure: true) ; la MR n'est jamais bloquée.
    process.exitCode = result.status === 'error' || !artifactsOk ? 1 : 0;
  }
}

main().catch((e) => { console.error(redact(`ERREUR FATALE : ${e.message}`)); process.exit(1); });
