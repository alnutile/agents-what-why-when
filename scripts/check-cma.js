// scripts/check-cma.js
// Smoke test for the Cloud Managed Agent wiring.
//
// Confirms the API key works and this org has Managed Agents (beta) access by
// creating (or reusing) the shared agent + environment. This does NOT start a
// session or run any inference, so it costs no tokens — it just proves the seam
// is connected before you burn a real demo run.
//
//   npm run cma:check
//
import { ensureAgentAndEnv } from '../agentClient.js';

if (!process.env.ANTHROPIC_API_KEY) {
  console.error('✗ ANTHROPIC_API_KEY is not set. Put it in .env (see README).');
  process.exit(1);
}

const log = (event) =>
  console.log(`  · ${event.payload.label}${event.payload.detail ? ' — ' + event.payload.detail : ''}`);

try {
  console.log('Checking Cloud Managed Agent setup…');
  const { agentId, environmentId, memoryStoreId } = await ensureAgentAndEnv(log);
  console.log('\n✓ Managed Agents reachable and configured:');
  console.log(`    environment:  ${environmentId}`);
  console.log(`    agent:        ${agentId}`);
  console.log(`    memory store: ${memoryStoreId}`);
  console.log('    (cached in data/cma.json — reused on every run)\n');
  console.log('Start the app with `npm start`, then run a real demo from the UI.');
} catch (err) {
  console.error('\n✗ Setup failed:', err?.message || err);
  if (String(err?.status) === '403' || String(err?.status) === '404') {
    console.error(
      '  This usually means the API key/org does not have Managed Agents (beta) access,\n' +
      '  or the beta is not enabled for this workspace.'
    );
  }
  process.exit(1);
}
