import { runManagedAgent } from '../agentClient.js';
import fs from 'node:fs';
const emit = (e) => {
  let line = '';
  if (e.type === 'agent.step') line = '▸ ' + e.payload.label + (e.payload.detail ? ' — ' + e.payload.detail.slice(0,140) : '');
  else if (e.type === 'agent.output') line = '   stdout: ' + e.payload.text.slice(0,200).replace(/\n/g,' ');
  else if (e.type === 'job.status') line = '   [status] ' + e.payload.status;
  fs.appendFileSync('/tmp/serve_run.log', line + '\n');
};
try {
  const res = await runManagedAgent({
    conversationId: 2001,
    prompt: "Here's me practicing my pickleball serve. Analyze my serve technique and give me 2-3 specific tips.",
    filePath: 'videos/demo/serve-demo.mp4', fileName: 'serve-demo.mp4', sessionId: null, emit,
  });
  fs.appendFileSync('/tmp/serve_run.log', '\n===== FINAL REPLY =====\n' + res.text + '\n\nsession: ' + res.sessionId + '\nDONE\n');
} catch (err) {
  fs.appendFileSync('/tmp/serve_run.log', '\nERROR: ' + (err.message||err) + '\nDONE\n');
}
