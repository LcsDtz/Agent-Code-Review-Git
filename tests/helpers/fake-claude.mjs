// Faux « claude » pour les tests hors-ligne : enregistre ce qu'il reçoit, renvoie une réponse scriptée.
import { readFileSync, writeFileSync } from 'node:fs';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const stdin = Buffer.concat(chunks).toString('utf8');

if (process.env.FAKE_CLAUDE_RECORD) {
  writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({ args: process.argv.slice(2), env: process.env, stdin }));
}

const mode = process.env.FAKE_CLAUDE_MODE || 'ok';
if (mode === 'crash') { console.error('boom'); process.exit(2); }
if (mode === 'badjson') { console.log('not json at all'); process.exit(0); }
if (mode === 'hang') setTimeout(() => {}, 600_000);
else {
  const output = process.env.FAKE_CLAUDE_OUTPUT ? JSON.parse(readFileSync(process.env.FAKE_CLAUDE_OUTPUT, 'utf8')) : { findings: [], notes: [] };
  const envelope = mode === 'budget'
    ? { type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 1.01 }
    : {
        type: 'result', subtype: 'success', is_error: false, structured_output: output,
        total_cost_usd: 0.0123, duration_ms: 4321, num_turns: 2,
        usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 900 },
      };
  console.log(JSON.stringify(envelope));
}
