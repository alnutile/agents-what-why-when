// server.js
// -----------------------------------------------------------------------------
// Thin backend for the agents demo:
//   - serves the single-page UI
//   - accepts an upload + prompt, creates a job, kicks off the CMA (via
//     agentClient.js), returns immediately
//   - forwards the agent's live internals to the browser over a WebSocket
//   - persists everything in SQLite so a refresh keeps the conversation
//
// All CMA specifics live behind agentClient.js. This file just plumbs events.
// -----------------------------------------------------------------------------

import express from 'express';
import multer from 'multer';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runManagedAgent } from './agentClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

// --- storage on disk ---------------------------------------------------------
const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT,
    agent_session_id TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    role TEXT NOT NULL,            -- 'user' | 'agent'
    text TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL,
    original_name TEXT,
    stored_path TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    status TEXT NOT NULL,          -- queued | running | done | error
    created_at TEXT DEFAULT (datetime('now')),
    finished_at TEXT
  );
  CREATE TABLE IF NOT EXISTS agent_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    job_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  );
`);

// --- WebSocket fan-out --------------------------------------------------------
// conversationId -> Set<ws>. Clients subscribe by sending { conversationId }.
const rooms = new Map();

function subscribe(conversationId, ws) {
  const key = String(conversationId);
  if (!rooms.has(key)) rooms.set(key, new Set());
  rooms.get(key).add(ws);
}
function unsubscribeAll(ws) {
  for (const set of rooms.values()) set.delete(ws);
}
function broadcast(conversationId, event) {
  const set = rooms.get(String(conversationId));
  if (!set) return;
  const msg = JSON.stringify(event);
  for (const ws of set) {
    if (ws.readyState === ws.OPEN) ws.send(msg);
  }
}

// Persist an agent event, then push it live to any subscribers.
function emitEvent(conversationId, jobId, event) {
  db.prepare(
    'INSERT INTO agent_events (conversation_id, job_id, type, payload_json) VALUES (?, ?, ?, ?)'
  ).run(conversationId, jobId, event.type, JSON.stringify(event.payload ?? {}));
  broadcast(conversationId, { ...event, conversationId, jobId });
}

// --- HTTP --------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Anthropic's Files API caps uploads at 500 MB, so reject bigger files up front
// with a clear message instead of failing deep in the agent call.
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: MAX_UPLOAD_BYTES } });

// Tells the UI whether it's talking to the real Managed Agent or the stub.
app.get('/api/mode', (req, res) => {
  res.json({
    real: process.env.USE_REAL_AGENT === 'true',
    model: process.env.CMA_MODEL || 'claude-opus-4-8',
  });
});

// Create a conversation.
app.post('/api/conversations', (req, res) => {
  const title = (req.body && req.body.title) || 'New conversation';
  const info = db
    .prepare('INSERT INTO conversations (title) VALUES (?)')
    .run(title);
  res.json({ id: info.lastInsertRowid, title });
});

// Load a conversation's history (so a refresh restores chat + internals).
app.get('/api/conversations/:id', (req, res) => {
  const id = Number(req.params.id);
  const conversation = db
    .prepare('SELECT * FROM conversations WHERE id = ?')
    .get(id);
  if (!conversation) return res.status(404).json({ error: 'not found' });

  const messages = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id')
    .all(id);
  const files = db
    .prepare(
      `SELECT f.*, m.conversation_id FROM files f
       JOIN messages m ON m.id = f.message_id
       WHERE m.conversation_id = ? ORDER BY f.id`
    )
    .all(id);
  const events = db
    .prepare('SELECT * FROM agent_events WHERE conversation_id = ? ORDER BY id')
    .all(id)
    .map((e) => ({ type: e.type, payload: JSON.parse(e.payload_json || '{}'), jobId: e.job_id }));

  res.json({ conversation, messages, files, events });
});

// Send a message (optionally with a file). Kicks off a job, returns immediately.
app.post('/api/messages', upload.single('file'), (req, res) => {
  const conversationId = Number(req.body.conversationId);
  const text = (req.body.text || '').trim();

  const conversation = db
    .prepare('SELECT * FROM conversations WHERE id = ?')
    .get(conversationId);
  if (!conversation) return res.status(404).json({ error: 'conversation not found' });

  // Save the user message.
  const msgInfo = db
    .prepare('INSERT INTO messages (conversation_id, role, text) VALUES (?, ?, ?)')
    .run(conversationId, 'user', text);
  const messageId = msgInfo.lastInsertRowid;

  // Save the file (if any).
  let filePath = null;
  let fileName = null;
  let fileMeta = null;
  if (req.file) {
    filePath = req.file.path;
    fileName = req.file.originalname;
    db.prepare(
      'INSERT INTO files (message_id, original_name, stored_path) VALUES (?, ?, ?)'
    ).run(messageId, fileName, filePath);
    fileMeta = { original_name: fileName };
  }

  // Create the job.
  const jobInfo = db
    .prepare('INSERT INTO jobs (conversation_id, message_id, status) VALUES (?, ?, ?)')
    .run(conversationId, messageId, 'queued');
  const jobId = jobInfo.lastInsertRowid;

  // Respond right away — the run happens in the background.
  res.json({
    jobId,
    messageId,
    message: { id: messageId, role: 'user', text, file: fileMeta },
  });

  // Fire off the agent (do not await).
  startRun({ conversation, jobId, prompt: text, filePath, fileName }).catch((err) => {
    console.error('run failed:', err);
    db.prepare('UPDATE jobs SET status = ?, finished_at = datetime(\'now\') WHERE id = ?')
      .run('error', jobId);
    emitEvent(conversation.id, jobId, {
      type: 'job.status',
      payload: { status: 'error', message: String(err.message || err) },
    });
    emitEvent(conversation.id, jobId, {
      type: 'message.final',
      payload: { role: 'agent', text: `Run failed: ${err.message || err}` },
    });
  });
});

// Drive one CMA run and forward its events.
async function startRun({ conversation, jobId, prompt, filePath, fileName }) {
  db.prepare('UPDATE jobs SET status = ? WHERE id = ?').run('running', jobId);
  emitEvent(conversation.id, jobId, { type: 'job.status', payload: { status: 'running' } });

  const emit = (event) => emitEvent(conversation.id, jobId, event);

  const result = await runManagedAgent({
    conversationId: conversation.id,
    prompt,
    filePath,
    fileName, // original upload name (multer stores under a random name)
    sessionId: conversation.agent_session_id || null, // reuse memory on follow-ups
    emit,
  });

  // Persist the session id on the FIRST run so follow-ups continue the memory.
  if (result.sessionId && result.sessionId !== conversation.agent_session_id) {
    db.prepare('UPDATE conversations SET agent_session_id = ? WHERE id = ?')
      .run(result.sessionId, conversation.id);
    console.log(`[session] conversation ${conversation.id} -> ${result.sessionId}`);
  } else if (result.sessionId) {
    console.log(`[session] conversation ${conversation.id} reused ${result.sessionId}`);
  }

  // Save + broadcast the agent's final reply.
  db.prepare('INSERT INTO messages (conversation_id, role, text) VALUES (?, ?, ?)')
    .run(conversation.id, 'agent', result.text);
  db.prepare('UPDATE jobs SET status = ?, finished_at = datetime(\'now\') WHERE id = ?')
    .run('done', jobId);

  emitEvent(conversation.id, jobId, { type: 'job.status', payload: { status: 'done' } });
  emitEvent(conversation.id, jobId, {
    type: 'message.final',
    payload: { role: 'agent', text: result.text },
  });
}

// Friendly error for oversized uploads (multer LIMIT_FILE_SIZE) etc.
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error:
        'File is larger than 500 MB, the Managed Agents upload limit. ' +
        'Use a shorter clip (e.g. trim a 20–30s segment with ffmpeg).',
    });
  }
  console.error(err);
  res.status(500).json({ error: String(err?.message || err) });
});

// --- boot server + WS --------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'subscribe' && msg.conversationId != null) {
      unsubscribeAll(ws);
      subscribe(msg.conversationId, ws);
    }
  });
  ws.on('close', () => unsubscribeAll(ws));
});

server.listen(PORT, () => {
  const mode =
    process.env.USE_REAL_AGENT === 'true'
      ? `REAL agent (Managed Agents, ${process.env.CMA_MODEL || 'claude-opus-4-8'})`
      : 'STUB agent (canned demo)';
  console.log(`\n  Agents demo running -> http://localhost:${PORT}`);
  console.log(`  Mode: ${mode}\n`);
});
