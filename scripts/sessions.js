// scripts/sessions.js
// Lists your recent Managed Agents sessions with a Console link for each, so you
// can open a run in the Anthropic Console (Sessions view) and screen-share it.
//
//   npm run cma:sessions
//
// If your API key is not in the Default workspace, the links won't resolve with
// "default" — set CMA_WORKSPACE=<your workspace id> in .env (the id is in the
// Console URL bar), or use the Console's "Search workspaces" button.
import Anthropic from '@anthropic-ai/sdk';

if (!process.env.ANTHROPIC_API_KEY) {
  console.error('✗ ANTHROPIC_API_KEY is not set (see .env).');
  process.exit(1);
}

const workspace = process.env.CMA_WORKSPACE || 'default';
const client = new Anthropic();

let n = 0;
console.log('Recent Managed Agents sessions:\n');
for await (const s of client.beta.sessions.list()) {
  console.log(`  ${s.status.padEnd(10)} ${s.id}  ${s.title || ''}`);
  console.log(`             https://platform.claude.com/workspaces/${workspace}/sessions/${s.id}`);
  if (++n >= 20) break;
}
if (n === 0) console.log('  (none yet — run a demo first)');
else console.log(`\nWorkspace in links: "${workspace}" (override with CMA_WORKSPACE in .env if wrong).`);
