# Agents Demo — Front End

A tiny front end + thin backend for demoing a **Cloud Managed Agent (CMA)** on screen.
Upload a file with a prompt, watch the agent's internals stream live, and keep an
ongoing chat that reuses the agent's memory for follow-ups.

This repo is **only** the UI + a plumbing backend. It does **not** contain the agent
or any per-task tools (ffmpeg, awk, etc.) — the agent owns all of that in its own
sandbox. This app just kicks off runs and streams the results.

## Run it

```bash
npm install && npm start
```

Then open **http://localhost:3000**.

Out of the box it runs a **stubbed agent** (no CMA needed) so the whole UI is
demoable immediately — attach a file, hit send, and fake agent steps stream into
the right-hand panel, ending with a result in the chat.

## The two demos

- **Video** — attach `pickleball.mp4`, prompt e.g. *"analyze my serve"*. The stub
  streams ffmpeg-flavored steps.
- **CSV** — attach a big CSV/zip, prompt e.g. *"top scorers by country"*. The stub
  streams awk/sort-flavored steps.

Any file type is accepted and passed straight through.

### The memory moment

After a run finishes, type a **follow-up with no file** (e.g. *"now compare that to
my backhand"*). The same conversation + agent session id is reused, so the agent
continues from memory instead of reprocessing the upload. The persisted
`session …` id is shown in the top-right and logged server-side.

## Layout

- **Left** — the ongoing chat (your messages, agent replies, file chips, composer).
- **Right** — live "Agent internals": tool calls, bash commands, stdout snippets,
  status pill (queued / running / done / error). Auto-scrolls as events stream.

Everything persists in SQLite (`./data/app.db`), so a refresh keeps the conversation
and even replays a run's internals if you reconnect mid-run.

## The real agent (Anthropic Managed Agents)

All CMA specifics live behind one seam: **`agentClient.js`**.

```js
runManagedAgent({ conversationId, prompt, filePath, fileName, sessionId, emit }) -> { text, sessionId }
```

`runRealAgent()` is wired to **Anthropic Managed Agents** (the Cloud Managed Agent):

- **Agent** — created once, with the built-in toolset (`bash`, `read`, `write`,
  `edit`, `glob`, `grep`, web). This is what runs in the sandbox and figures out
  `ffmpeg` / `awk` / `unzip` on its own.
- **Environment** — a cloud container = the sandbox.
- **Session** — one per conversation. Its id *is* the memory handle: the server
  stores it on the conversation and passes it back on every follow-up, so the
  agent continues from the same container + history (no re-upload, no
  reprocessing — that's the memory moment).
- **Event stream** — `agent.tool_use` / `agent.tool_result` / status events are
  forwarded straight to the internals panel as `agent.step` / `agent.output` /
  `job.status`.

The agent + environment ids are created once and cached in `data/cma.json`
(gitignored) so restarts reuse them.

### Setup

1. Put your key in `.env`:
   ```
   ANTHROPIC_API_KEY=sk-ant-...
   USE_REAL_AGENT=true
   CMA_MODEL=claude-opus-4-8      # optional; this is the default
   ```
   Requires an org/workspace with **Managed Agents (beta)** access.
2. Verify the wiring (creates/reuses the agent + environment — free, no inference):
   ```bash
   npm run cma:check
   ```
3. Run it:
   ```bash
   npm start
   ```

To go back to the fully-offline canned demo, set `USE_REAL_AGENT=false` (or remove it).

> **Video demo note:** the CSV demo uses tools always present in the container
> (`unzip`/`cat`/`awk`/`sort`). The pickleball demo needs `ffmpeg`/`ffprobe`; if
> the cloud container doesn't ship them, the agent will say so in-panel — verify
> with a quick run before recording, or have the agent `pip install`/locate an
> available alternative.

## Endpoints

- `POST /api/conversations` → `{ id }`
- `POST /api/messages` (multipart: `conversationId`, `text`, optional `file`) →
  returns immediately with `{ jobId }`; the run streams over the WebSocket.
- `GET /api/conversations/:id` → full history (messages, files, events) for refresh.
- `GET /` → the single-page app.
- WebSocket `/ws` → subscribe with `{ type: 'subscribe', conversationId }`; server
  pushes `agent.step`, `agent.output`, `job.status`, `message.final`.

## Stack

Node + Express, `ws`, `multer`, and Node's built-in `node:sqlite` (no native
compile step — needs Node 22.5+). One HTML page (vanilla JS + Tailwind CDN).
No build step, no framework, no auth, no cloud DB.
