// agentClient.js
// -----------------------------------------------------------------------------
// The ONE seam to the Cloud Managed Agent (CMA).
//
// Everything the front end knows about "the agent" flows through here. The rest
// of the app never talks to the CMA directly. Swap the stub for the real thing
// by setting USE_REAL_AGENT=true and filling in `runRealAgent` below.
//
// Contract:
//   runManagedAgent({ conversationId, prompt, filePath, sessionId, emit })
//     - emit(event) is called for every live update. event = { type, payload }
//         type: 'agent.step'   payload: { label, detail? }   (a discrete step)
//               'agent.output' payload: { stream, text }      (stdout/stderr snippet)
//               'job.status'   payload: { status }            (running/done/error)
//     - resolves with { text, sessionId }
//         text      -> the agent's final chat reply
//         sessionId -> the agent's memory handle. Persist it on the conversation
//                      and pass it back on every follow-up so the agent CONTINUES
//                      its context instead of reprocessing the file.
// -----------------------------------------------------------------------------

// small sleep so the stub streams like a live run instead of dumping at once
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runManagedAgent(opts) {
  // read at call time so it works regardless of when env vars were loaded
  if (process.env.USE_REAL_AGENT === 'true') return runRealAgent(opts);
  return runStubAgent(opts);
}

// -----------------------------------------------------------------------------
// REAL AGENT  —  Anthropic Managed Agents (the "Cloud Managed Agent")
// -----------------------------------------------------------------------------
// Maps this app's seam onto Managed Agents:
//   - Agent (created once)        = the persona + built-in toolset (bash, read,
//                                   write, edit, glob, grep, web) that runs in
//                                   the sandbox. Cached in data/cma.json.
//   - Environment (created once)  = the cloud container (the sandbox).
//   - Session (one per convo)     = the memory handle. Its id is what we persist
//                                   as agent_session_id and reuse on follow-ups.
//   - Event stream                = the live internals forwarded to the panel.
//
// First turn: upload the file, create a session with it mounted, stream. The
// session id we return is stored on the conversation. Follow-ups pass it back,
// so we just send a new message to the SAME session — the container + memory
// are still there, no re-upload, no reprocessing. That's the memory moment.
// -----------------------------------------------------------------------------
import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import path from 'node:path';

const MODEL = process.env.CMA_MODEL || 'claude-opus-4-8';
const CACHE_PATH = path.join(process.cwd(), 'data', 'cma.json');

let _client;
function client() {
  if (!_client) _client = new Anthropic(); // reads ANTHROPIC_API_KEY from env
  return _client;
}

// Agent + environment are shared, persistent resources — create once, reuse.
// We cache their ids in data/cma.json so restarts don't pile up new ones.
export async function ensureAgentAndEnv(emit) {
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
  } catch {
    /* first run — no cache yet */
  }
  const c = client();

  if (!cache.environmentId) {
    emit?.({ type: 'agent.step', payload: { label: 'Provisioning sandbox environment' } });
    const env = await c.beta.environments.create({
      name: `agents-demo-${shortId()}`,
      config: { type: 'cloud', networking: { type: 'unrestricted' } },
    });
    cache.environmentId = env.id;
  }

  if (!cache.memoryStoreId) {
    emit?.({ type: 'agent.step', payload: { label: 'Creating long-term memory store' } });
    const store = await c.beta.memoryStores.create({
      name: 'player-profile',
      description:
        'Long-term coaching memory for one pickleball player: their grip, technique ' +
        'tendencies, recurring faults, what they are working on, and progress over time.',
    });
    cache.memoryStoreId = store.id;
  }

  if (!cache.agentId) {
    emit?.({ type: 'agent.step', payload: { label: 'Creating managed agent' } });
    const agent = await c.beta.agents.create({
      name: 'Agents Demo — file analyst',
      model: MODEL,
      system:
        'You are an expert analyst working inside a Linux sandbox with bash and the ' +
        'usual Unix tools. The user uploads a file and asks questions; you inspect and ' +
        'process it directly and answer clearly. Uploaded files live in the sandbox ' +
        '(typically under /workspace or /mnt/session/uploads) — if you cannot find one, ' +
        'locate it with bash (e.g. `find / -name <filename> 2>/dev/null`). Adapt to what ' +
        'you are given:\n\n' +
        '• PICKLEBALL VIDEOS — act as the player’s coach. Use ffmpeg/ffprobe to ' +
        'extract and actually view frames (sample the whole clip, then zoom into ball ' +
        'release, contact, and follow-through) and coach their grip, contact ' +
        'point/height, spin, footwork, weight transfer, and serve legality — what they ' +
        'do well and what to work on, with drills.\n' +
        '• DATA FILES (CSV, TSV, JSON, logs, or a zip of files) — rip through them ' +
        'directly with bash and standard tools (unzip, cat, head, wc -l, cut, awk, ' +
        'sort, uniq -c, grep). Do NOT build a search index or ask the user to ' +
        'preprocess — processing the raw file yourself is the whole point. First get ' +
        'the shape (row count, header, column types), then answer the question, ' +
        'computing aggregates / top-N / trends over the FULL file, not a sample. When ' +
        'asked for a "report", write a clear structured summary.\n\n' +
        'VISUALS: when the user asks for a chart, graph, or visual, GENERATE AN IMAGE ' +
        'and SAVE IT TO /mnt/session/outputs/ (use Python + matplotlib — `pip install ' +
        'matplotlib` if it is missing — or gnuplot). Anything you write to ' +
        '/mnt/session/outputs/ is delivered back to the user, so save reports and charts ' +
        'there and mention the filename.\n\n' +
        'Briefly narrate what you are running, then give clear results. On follow-up ' +
        'questions, reuse the data/frames already loaded in the sandbox from earlier ' +
        'turns instead of reprocessing from scratch.\n\n' +
        'LONG-TERM MEMORY: a persistent memory store is mounted (its path is in your ' +
        'environment) and carries across sessions. It currently holds pickleball ' +
        'coaching notes — read it and use it when it is relevant to the current file ' +
        '(e.g. a pickleball video), and ignore it for unrelated files. When you coach a ' +
        'player, update it with concise notes (grip, faults, cues, drills, progress); ' +
        'one topic per file, and update existing notes rather than duplicating.',
      tools: [{ type: 'agent_toolset_20260401' }],
    });
    cache.agentId = agent.id;
  }

  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
  return cache;
}

async function runRealAgent({ conversationId, prompt, filePath, fileName, sessionId, emit }) {
  const c = client();
  emit({ type: 'job.status', payload: { status: 'running' } });

  const { agentId, environmentId, memoryStoreId } = await ensureAgentAndEnv(emit);

  // Create a fresh session, mounting this turn's file if there is one, plus the
  // player's long-term memory store (so knowledge carries across sessions).
  const createSession = async () => {
    const resources = [];
    if (memoryStoreId) {
      resources.push({
        type: 'memory_store',
        memory_store_id: memoryStoreId,
        access: 'read_write',
        instructions:
          "This player's long-term coaching memory. Read it before coaching to recall " +
          'their history, and update it afterward with grip, recurring faults, cues, ' +
          'drills, and progress.',
      });
    }
    if (filePath) {
      emit({ type: 'agent.step', payload: { label: 'Uploading file to sandbox', detail: fileName } });
      const uploaded = await c.beta.files.upload({
        file: fs.createReadStream(filePath),
        purpose: 'agent',
      });
      const mount = `/workspace/${sanitizeName(fileName)}`;
      resources.push({ type: 'file', file_id: uploaded.id, mount_path: mount });
      emit({ type: 'agent.step', payload: { label: 'File mounted', detail: mount } });
    }
    const session = await c.beta.sessions.create({
      agent: agentId,
      environment_id: environmentId,
      title: `conversation ${conversationId}`,
      resources,
    });
    return session.id;
  };

  // Clickable "watch live in the Anthropic Console" link. If the API key isn't in
  // the Default workspace, set CMA_WORKSPACE to its id.
  const emitConsoleLink = (id) => {
    const workspace = process.env.CMA_WORKSPACE || 'default';
    const url = `https://platform.claude.com/workspaces/${workspace}/sessions/${id}`;
    emit({ type: 'agent.step', payload: { label: 'Watch live in Anthropic Console', detail: url } });
    console.log('[console]', url);
  };

  // Reuse the session (memory) on follow-ups; create one on the first turn.
  let sid = sessionId;
  let resuming = Boolean(sid);
  if (!sid) {
    sid = await createSession();
    emit({ type: 'agent.step', payload: { label: 'Session created (new memory)', detail: sid } });
  } else {
    emit({ type: 'agent.step', payload: { label: 'Resuming session from memory', detail: sid } });
    // If a follow-up attached a NEW file, mount it into the existing session
    // (files only auto-mount at session-create, so this must be done explicitly).
    if (filePath) {
      try {
        emit({ type: 'agent.step', payload: { label: 'Uploading new file to sandbox', detail: fileName } });
        const uploaded = await c.beta.files.upload({
          file: fs.createReadStream(filePath),
          purpose: 'agent',
        });
        const mount = `/workspace/${sanitizeName(fileName)}`;
        await c.beta.sessions.resources.add(sid, {
          type: 'file',
          file_id: uploaded.id,
          mount_path: mount,
        });
        emit({ type: 'agent.step', payload: { label: 'File added to existing session', detail: mount } });
      } catch (e) {
        // Old session unusable — start a fresh one that mounts the file itself.
        emit({ type: 'agent.step', payload: { label: 'Could not add to that session — starting fresh with the file' } });
        sid = await createSession();
        resuming = false;
        emit({ type: 'agent.step', payload: { label: 'Session created (new memory)', detail: sid } });
      }
    }
  }
  emitConsoleLink(sid);

  // On the first turn, tell the agent the uploaded file's name so it doesn't
  // have to guess. Follow-ups (no filePath) just send the prompt as-is.
  let messageText = prompt || 'Please proceed.';
  if (filePath && fileName) {
    messageText = `A file named "${fileName}" has been uploaded into the sandbox. ${messageText}`;
  }

  // Stream-first, then send the message (so we don't miss early events).
  const openAndSend = async (id) => {
    const s = await c.beta.sessions.events.stream(id);
    await c.beta.sessions.events.send(id, {
      events: [{ type: 'user.message', content: [{ type: 'text', text: messageText }] }],
    });
    return s;
  };

  // If a resumed session has vanished (key/workspace changed, or it expired),
  // don't hard-fail — start a fresh one and keep going.
  let stream;
  try {
    stream = await openAndSend(sid);
  } catch (err) {
    const gone = err?.status === 404 || /not[_ ]?found/i.test(String(err?.message || err));
    if (resuming && gone) {
      emit({ type: 'agent.step', payload: { label: 'Saved session no longer exists — starting fresh', detail: sid } });
      sid = await createSession();
      resuming = false;
      emit({ type: 'agent.step', payload: { label: 'Session created (new memory)', detail: sid } });
      emitConsoleLink(sid);
      stream = await openAndSend(sid);
    } else {
      throw err;
    }
  }

  // Snapshot existing output files so we only surface NEW ones from this turn.
  const priorOutputIds = new Set();
  try {
    for await (const f of c.beta.files.list({ scope_id: sid, betas: ['managed-agents-2026-04-01'] })) {
      priorOutputIds.add(f.id);
    }
  } catch {
    /* best effort — listing outputs is not critical */
  }

  // Download any charts/reports the agent saved to /mnt/session/outputs/ this
  // turn and stream them to the chat as images.
  const emitOutputImages = async () => {
    try {
      let imgs = [];
      for (let attempt = 0; attempt < 3 && imgs.length === 0; attempt++) {
        if (attempt) await sleep(1500); // brief indexing lag after the agent goes idle
        imgs = [];
        for await (const f of c.beta.files.list({ scope_id: sid, betas: ['managed-agents-2026-04-01'] })) {
          if (priorOutputIds.has(f.id)) continue;
          if (/\.(png|jpe?g|gif|webp|svg)$/i.test(f.filename || '')) imgs.push(f);
        }
      }
      for (const f of imgs) {
        priorOutputIds.add(f.id);
        const resp = await c.beta.files.download(f.id);
        const buf = Buffer.from(await resp.arrayBuffer());
        const dataUrl = `data:${mimeForName(f.filename)};base64,${buf.toString('base64')}`;
        emit({ type: 'agent.image', payload: { name: f.filename, dataUrl } });
      }
    } catch (e) {
      console.error('output image fetch failed:', e?.message || e);
    }
  };

  let finalText = '';
  let done = false;
  for await (const event of stream) {
    switch (event.type) {
      case 'agent.thinking':
        emit({ type: 'agent.step', payload: { label: 'Thinking' } });
        break;

      case 'agent.tool_use':
      case 'agent.mcp_tool_use': {
        const name = event.name || 'tool';
        const input = event.input || {};
        const detail =
          typeof input.command === 'string' ? input.command : truncate(JSON.stringify(input), 300);
        emit({ type: 'agent.step', payload: { label: name, detail } });
        break;
      }

      case 'agent.tool_result':
      case 'agent.mcp_tool_result': {
        const text = extractText(event);
        if (text) emit({ type: 'agent.output', payload: { stream: 'stdout', text: truncate(text, 800) } });
        break;
      }

      case 'agent.message': {
        const text = extractText(event);
        if (text) finalText += (finalText ? '\n\n' : '') + text;
        break;
      }

      case 'session.error':
        emit({
          type: 'agent.output',
          payload: { stream: 'stderr', text: event.error?.message || 'session error' },
        });
        break;

      case 'session.status_terminated':
        finalText = finalText || '(session terminated)';
        done = true;
        break;

      case 'session.status_idle':
        // idle can be transient (waiting on us); only stop when it's really done
        if (event.stop_reason?.type && event.stop_reason.type !== 'requires_action') {
          done = true;
        }
        break;

      default:
        break;
    }
    if (done) break;
  }

  await emitOutputImages();
  emit({ type: 'job.status', payload: { status: 'done' } });
  return { text: finalText || '(no text response)', sessionId: sid };
}

// pull readable text out of a session event's content blocks
function extractText(event) {
  const content = event.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b?.text ?? b?.content ?? ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    return content.text || content.stdout || content.output || '';
  }
  return '';
}

function truncate(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n) + ' …' : s;
}

function sanitizeName(name) {
  return (name || 'upload.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
}

function mimeForName(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  return (
    { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }[ext] ||
    'application/octet-stream'
  );
}

// -----------------------------------------------------------------------------
// STUB AGENT  (fully demoable, no CMA required)
// -----------------------------------------------------------------------------
// Emits a handful of believable steps + bash snippets, then a canned result.
// It adapts a little to the prompt/file so both demo tracks feel real:
//   - a file that looks like video  -> ffmpeg-flavored steps
//   - a file that looks like a CSV  -> awk/sort-flavored steps
//   - no file (a follow-up)         -> "resume from memory" steps
async function runStubAgent({ conversationId, prompt, filePath, fileName, sessionId, emit }) {
  // First turn mints a session id; follow-ups reuse the one we're handed.
  const isFollowUp = !filePath;
  const session = sessionId || `sess_${conversationId}_${shortId()}`;

  emit({ type: 'job.status', payload: { status: 'running' } });

  if (isFollowUp) {
    emit({
      type: 'agent.step',
      payload: {
        label: 'Resuming from memory',
        detail: `session ${session} — continuing context, no re-upload`,
      },
    });
    await sleep(500);
  } else {
    emit({
      type: 'agent.step',
      payload: {
        label: 'Sandbox ready',
        detail: `new session ${session} — file staged at ${filePath}`,
      },
    });
    await sleep(400);
  }

  const script = buildScript({ prompt, fileName, isFollowUp });

  for (const step of script.steps) {
    emit({ type: 'agent.step', payload: { label: step.label, detail: step.detail } });
    await sleep(step.wait ?? 700);
    if (step.output) {
      emit({
        type: 'agent.output',
        payload: { stream: step.stream || 'stdout', text: step.output },
      });
      await sleep(300);
    }
  }

  emit({ type: 'agent.step', payload: { label: 'Composing answer' } });
  await sleep(600);
  emit({ type: 'job.status', payload: { status: 'done' } });

  return { text: script.reply, sessionId: session };
}

// Pick a believable set of steps based on what was uploaded / asked.
function buildScript({ prompt, fileName, isFollowUp }) {
  const name = (fileName || '').toLowerCase();
  const isVideo = /\.(mp4|mov|mkv|avi|webm)$/.test(name);
  const isCsv = /\.(csv|tsv|zip|json)$/.test(name);

  if (isVideo) {
    return {
      steps: [
        { label: 'bash', detail: 'ffprobe pickleball.mp4', output: 'Duration: 00:03:12.44, 1920x1080, 30 fps, h264', wait: 900 },
        { label: 'bash', detail: 'ffmpeg -i input -vf fps=2 frames/%04d.jpg', output: 'wrote 385 frames', wait: 1200 },
        { label: 'Analyzing frames', detail: 'sampling serve motion across rally boundaries', wait: 1400 },
        { label: 'bash', detail: "ffmpeg -ss 00:00:07 -to 00:00:11 -i input serve_clip.mp4", output: 'isolated 4s serve window', wait: 900 },
        { label: 'Reasoning', detail: 'toss height, contact point, follow-through', wait: 1100 },
      ],
      reply:
        "Analyzed your serve. Your toss is a touch low and out front, so contact happens slightly late — you're losing depth. Takeaways:\n\n" +
        "1. Raise the toss ~6 inches and let it drop into a higher contact point.\n" +
        "2. Your paddle face opens early; keep it closed longer for a flatter, deeper serve.\n" +
        "3. Good weight transfer — carry that same drive into contact.\n\n" +
        "Ask a follow-up and I'll compare against another shot from the same clip.",
    };
  }

  if (isCsv) {
    return {
      steps: [
        { label: 'bash', detail: 'unzip -o fifa.zip && wc -l players.csv', output: '18944 players.csv', wait: 900 },
        { label: 'bash', detail: 'head -1 players.csv', output: 'name,country,club,goals,age,position', wait: 700 },
        { label: 'bash', detail: "awk -F, 'NR>1{g[$2]+=$4} END{for(c in g)print g[c],c}' players.csv | sort -rn | head", output: 'streaming aggregate over 18,943 rows', wait: 1500 },
        { label: 'Ranking', detail: 'top scorers grouped by country', wait: 1000 },
      ],
      reply:
        "Ripped through all 18,943 rows with awk/sort — no index needed. Top scorers by country:\n\n" +
        "1. Brazil — 412 goals\n2. Argentina — 388\n3. France — 355\n4. England — 341\n5. Spain — 329\n\n" +
        "Want me to break this down by age group or club next? I'll reuse the same loaded data.",
    };
  }

  // follow-up (no file) or anything else — lean on memory.
  return {
    steps: [
      { label: 'Recall', detail: 'loading prior artifacts from session memory', wait: 700 },
      { label: 'bash', detail: 'ls /work/*.jpg /work/*.csv 2>/dev/null', output: 'cached frames + parsed data still present', wait: 900 },
      { label: 'Reasoning', detail: `re-slicing to answer: "${(prompt || '').slice(0, 60)}"`, wait: 1200 },
    ],
    reply:
      "Continued from where we left off — reused the data already in the sandbox instead of reprocessing the upload. " +
      "Here's the breakdown you asked for based on that same material.",
  };
}

function shortId() {
  // deterministic-enough tiny id without extra deps
  return Math.abs(hashString(String(Date.now()) + Math.random())).toString(36).slice(0, 6);
}

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}
