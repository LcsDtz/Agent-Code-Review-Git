// Outils de test : dépôts git temporaires, faux serveur GitLab, exécution du script de review.
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const FAKE_CLAUDE = join(ROOT, 'tests/helpers/fake-claude.mjs');
export const REVIEW = join(ROOT, 'scripts/review.mjs');

export const tmp = (prefix = 'cra-') => mkdtempSync(join(tmpdir(), prefix));
// Nettoyage de dossiers temporaires : un verrou Windows passager (antivirus, git en fin de vie) ne doit pas faire échouer un test.
export const rm = (d) => { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* dossier temporaire résiduel */ } };

const G = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false'];
export const git = (cwd, ...args) => execFileSync('git', [...G, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function wipe(dir) {
  for (const e of readdirSync(dir)) if (e !== '.git') rm(join(dir, e));
}

/** Construit un dépôt avec 2 commits : base/ puis head/ (dossiers). Retourne { dir, base, head }. */
export function repoFromDirs(baseDir, headDir) {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  if (baseDir && existsSync(baseDir)) cpSync(baseDir, dir, { recursive: true });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  wipe(dir);
  cpSync(headDir, dir, { recursive: true });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'head');
  return { dir, base, head: git(dir, 'rev-parse', 'HEAD') };
}

/** Dépôt à partir de maps { chemin: contenu } (contenu Buffer ou string). */
export function repoFromMaps(baseFiles, headFiles) {
  const b = tmp('cra-b-');
  const h = tmp('cra-h-');
  const write = (root, files) => {
    for (const [p, c] of Object.entries(files)) {
      const full = join(root, p);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, c);
    }
  };
  write(b, baseFiles);
  write(h, headFiles);
  const r = repoFromDirs(b, h);
  rm(b);
  rm(h);
  return r;
}

/** Faux GitLab : enregistre les requêtes ; comportements ajustables via `state`. */
export async function startMockGitLab(state) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://x');
    requests.push({ method: req.method, path: url.pathname, token: req.headers['private-token'], body });
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const base = '/api/v4/projects/1/merge_requests/7';
    if (req.method === 'GET' && url.pathname === base) return send(200, state.mr);
    if (req.method === 'GET' && url.pathname === `${base}/discussions`) return send(200, state.discussions ?? []);
    if (req.method === 'POST' && url.pathname === `${base}/discussions`) {
      if (state.failInline) return send(400, { message: 'line_code is invalid' });
      return send(201, { id: 'd' + requests.length });
    }
    if (req.method === 'POST' && url.pathname === `${base}/notes`) {
      if (state.failNotes) return send(403, { message: 'forbidden' });
      return send(201, { id: 900 + requests.length });
    }
    if (req.method === 'PUT' && url.pathname.startsWith(`${base}/notes/`)) return send(200, { id: 1 });
    return send(404, { message: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { requests, url: `http://127.0.0.1:${port}/api/v4`, close: () => new Promise((r) => server.close(r)) };
}

export const TOKEN = 'glpat-TESTTOKENTESTTOKEN1234';

/** Lance scripts/review.mjs en sous-processus. */
export function runReview({ cwd, env = {}, args = [], timeoutMs = 60_000 }) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [REVIEW, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }); });
  });
}

export const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
