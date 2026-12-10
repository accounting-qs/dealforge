'use strict';
/**
 * Deal Forge — remote MCP server (Streamable HTTP, stateless).
 *
 * Lets an external agent (Grok, Claude, MCP Inspector, …) do exactly what a rep
 * can do in the browser: create jobs, edit the brief and ICP, set the rep-facing
 * overrides that the portal's edit mode writes, re-run pipeline stages, and hand
 * out the prospect-facing portal link.
 *
 * ── Design notes ────────────────────────────────────────────────────────────
 *
 * HAND-ROLLED JSON-RPC, NO DEPENDENCIES.
 *   @modelcontextprotocol/sdk was evaluated and rejected: it pulls 87 transitive
 *   packages (express 5, hono, jose, ajv, cors, express-rate-limit, zod) into an
 *   app that deliberately runs on three, and its Node transport is a wrapper over
 *   @hono/node-server which reads `req.rawHeaders` rather than `req.headers` —
 *   so the usual `req.headers.accept = …` interop fix is a silent no-op and the
 *   transport hard-406s any client that doesn't send both `application/json` and
 *   `text/event-stream` (webStandardStreamableHttp.js:471, no way to disable).
 *   A client only ever needs five methods here: initialize, notifications/*,
 *   ping, tools/list, tools/call. We own those and content-negotiate instead.
 *
 *   Escape hatch: the request surface is one function, handle(req, res, urlPath).
 *   Swap the internals for the SDK later and server.js barely changes. Do that
 *   if you ever need server-initiated messages (sampling, elicitation) or OAuth.
 *
 * TOKENS LIVE IN THE DATABASE, MANAGED FROM SETTINGS → INTEGRATIONS.
 *   server.js injects a loader via configure({ loadConfig, touchLastUsed }) so
 *   this module still imports nothing from it. Each connector is a row in
 *   sales_assets.mcp_connectors with its own name, token and permissions, so
 *   revoking one bot leaves the others alone. Only a sha256 of each token is
 *   stored — every /api/* route is unauthenticated, so a plaintext column would
 *   be world-readable and make the bearer check pointless. DEALFORGE_MCP_TOKEN
 *   still works as an extra always-on connector, for break-glass access.
 *
 * TOOLS CALL THE APP OVER LOOPBACK HTTP.
 *   Route logic lives inline inside the if-chain in server.js and is not
 *   callable as functions. Going over 127.0.0.1 guarantees MCP behaviour can
 *   never drift from what the dashboard gets — same validation, same side
 *   effects, same envelopes — for one sub-millisecond local hop.
 *
 * STATELESS.
 *   No Mcp-Session-Id is ever issued. Render overlaps instances during a deploy,
 *   so a session pinned to one instance would 404 mid-conversation with no
 *   recovery path for an agent. A session id sent by a client is ignored, not
 *   rejected.
 *
 * Wire-up in server.js is one require plus one line, above the blanket OPTIONS
 * handler (that handler answers 204 for every path with a CORS allow-list that
 * omits Authorization, so an MCP preflight has to be intercepted before it):
 *     const mcp = require('./mcp-server');
 *     if (await mcp.handle(req, res, urlPath)) return;
 */

const crypto = require('crypto');

// ── Config ───────────────────────────────────────────────────────────────────

const MCP_PATH = '/mcp';

// Same expression as server.js:67 so the loopback target always matches.
const PORT = process.env.PORT || 3000;

// server.listen(PORT, '0.0.0.0') is IPv4-only. 'localhost' can resolve to ::1
// on a dual-stack container and yield ECONNREFUSED with no useful error.
const API_BASE = `http://127.0.0.1:${PORT}`;

const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://deal-forge-angel.onrender.com')
  .replace(/\/+$/, '');

// Env token is the break-glass path: it wins when set, so the connector still
// works if the database is unreachable. The normal path is Settings →
// Connectors, which stores a hash in sales_assets.mcp_config.
const ENV_TOKEN     = String(process.env.DEALFORGE_MCP_TOKEN || '');
const ENV_TOKEN_OK  = ENV_TOKEN.length >= 32;

// Hard delete cascades to tasks and is unrecoverable, so it needs a second,
// deliberate switch on top of the per-call confirm flag.
const ENV_ALLOW_DELETE = String(process.env.DEALFORGE_MCP_ALLOW_DELETE || '') === '1';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const LATEST_PROTOCOL   = PROTOCOL_VERSIONS[0];

const MAX_BODY_BYTES    = 1024 * 1024;   // 1 MB
const MAX_RESULT_BYTES  = 90 * 1024;     // keep a single tool result out of context-blowout territory

if (ENV_TOKEN_OK) {
  console.log('[mcp] DEALFORGE_MCP_TOKEN set — available as an extra always-on connector alongside Settings → Integrations');
} else {
  console.log(`[mcp] no env token — ${MCP_PATH} uses the connectors in Settings → Integrations`);
}

// ── Config resolution ────────────────────────────────────────────────────────
// server.js injects a loader so this module stays dependency-free and imports
// nothing from server.js. Cached briefly: /mcp is polled by agents, and this
// would otherwise be a Supabase round-trip on every single JSON-RPC message.

let _loadConfig    = null;   // async () => row | null
let _touchLastUsed = null;   // async () => void
let _logCall       = null;   // (row) => void — one row per call into sales_assets.mcp_calls

function configure(opts) {
  if (opts && typeof opts.loadConfig === 'function')    _loadConfig    = opts.loadConfig;
  if (opts && typeof opts.touchLastUsed === 'function') _touchLastUsed = opts.touchLastUsed;
  if (opts && typeof opts.logCall === 'function')       _logCall       = opts.logCall;
}

const CONFIG_TTL_MS = 30 * 1000;
let _cfgCache = null;
let _cfgCacheAt = 0;

/** Call after any write to mcp_connectors so a change takes effect immediately. */
function invalidateConfigCache() { _cfgCache = null; _cfgCacheAt = 0; }

function sha256(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest(); }

/**
 * Every connector that could authenticate a request, newest config wins.
 * A DB failure is deliberately NOT cached — better to retry in a second than to
 * hold a fail-closed answer for the full TTL because of one blip.
 */
async function resolveConnectors() {
  if (_cfgCache && Date.now() - _cfgCacheAt < CONFIG_TTL_MS) return _cfgCache;

  const list = [];
  let loadFailed = false;

  // Break-glass: an env token behaves as an extra, always-enabled connector.
  if (ENV_TOKEN_OK) {
    list.push({
      id: null, name: 'DEALFORGE_MCP_TOKEN (env)', tokenHash: sha256(ENV_TOKEN),
      enabled: true, allowDelete: ENV_ALLOW_DELETE, source: 'env', toolProfile: 'full'
    });
  }

  if (_loadConfig) {
    try {
      const rows = await _loadConfig();
      for (const row of (Array.isArray(rows) ? rows : [])) {
        if (!row || !row.token_hash) continue;
        const buf = Buffer.from(String(row.token_hash), 'hex');
        if (buf.length !== 32) continue;   // a malformed hash must never match anything
        list.push({
          id: row.id,
          name: row.name || 'Unnamed connector',
          tokenHash: buf,
          enabled: !!row.enabled,
          allowDelete: !!row.allow_delete,
          // 'lean' = the short tool list in LEAN_TOOLS, with short descriptions.
          toolProfile: row.tool_profile === 'lean' ? 'lean' : 'full',
          source: 'settings'
        });
      }
    } catch (e) {
      loadFailed = true;
      console.error('[mcp] could not load connectors:', e.message);
    }
  }

  if (!loadFailed) { _cfgCache = list; _cfgCacheAt = Date.now(); }
  return list;
}

// Stamp last_used_at at most once a minute per connector — it answers "is this
// thing live?" on the settings screen, it is not an audit trail.
const _lastTouch = new Map();
function touchLastUsed(id) {
  if (!_touchLastUsed || id == null) return;   // the env connector has no row
  const now = Date.now();
  if (now - (_lastTouch.get(id) || 0) < 60 * 1000) return;
  _lastTouch.set(id, now);
  Promise.resolve(_touchLastUsed(id)).catch(() => {});
}

// ── HTTP plumbing ────────────────────────────────────────────────────────────

function mcpCors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers',
    'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID');
  // Expose is the one people forget: a browser fetch() cannot read a response
  // header cross-origin without it. We never emit a session id, but including it
  // means a future switch to sessions doesn't silently break browser clients.
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/**
 * Finds the connector whose token was presented.
 * Writes its own 401/503 and returns null when the caller is not authorised;
 * otherwise returns the matching connector, whose permissions apply to the call.
 */
async function requireBearer(req, res) {
  mcpCors(res, req.headers.origin);

  const connectors = await resolveConnectors();
  const usable = connectors.filter(c => c.enabled);

  // Fail closed. Every other route in this app is open; if /mcp degraded to
  // "open" when unconfigured, one missed setup step would expose job creation
  // and prospect PII. 503 rather than 401 so the operator looks at
  // configuration instead of hunting for a wrong token.
  if (!usable.length) {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0', id: null,
      error: {
        code: -32002,
        message: connectors.length
          ? 'Every MCP connector is switched off. Enable one in Deal Forge → Settings → Integrations.'
          : 'No MCP connector is set up. Add one in Deal Forge → Settings → Integrations.'
      }
    }));
    return null;
  }

  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || '').trim());
  let matched = null;
  if (m) {
    const presented = sha256(m[1].trim());
    // No early break: keep the work uniform across the (small) connector list.
    for (const c of usable) {
      if (crypto.timingSafeEqual(presented, c.tokenHash)) matched = c;
    }
  }

  if (!matched) {
    const ip = req.socket && req.socket.remoteAddress;
    console.warn(`[mcp] auth failed from ${ip || 'unknown'} (${m ? 'no connector matches that token' : 'no bearer header'})`);
    // No `resource_metadata` — these are static tokens, not OAuth. Advertising a
    // metadata URL we don't serve sends OAuth-capable clients into a discovery
    // dance that dead-ends.
    res.writeHead(401, {
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer realm="deal-forge-mcp", error="invalid_token"'
    });
    // Identical body whether the header was missing or wrong.
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } }));
    return null;
  }

  touchLastUsed(matched.id);
  return matched;
}

/**
 * Body reader with a size cap that throws on malformed JSON.
 * Deliberately not server.js's parseBody(), which resolves {} on a syntax error
 * (turning a parse failure into a confusing "Invalid Request") and has no size
 * limit — fine for same-origin UI traffic, wrong for an internet-facing endpoint.
 */
function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0, aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        req.destroy();
        return reject(new Error(`body exceeded ${maxBytes} bytes`));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return reject(new Error('empty body'));
      try { resolve(JSON.parse(text)); }
      catch (e) { reject(new Error(`invalid JSON: ${e.message}`)); }
    });
    req.on('error', reject);
  });
}

/**
 * Content-negotiated response. The MCP spec lets a server answer a POST with
 * either JSON or an SSE frame, so rather than demanding a particular Accept
 * header (the SDK's 406 trap) we just honour whatever the client asked for.
 * Works with `application/json`, `text/event-stream`, both, `*!/!*`, or nothing.
 */
function respond(req, res, status, payload) {
  mcpCors(res, req.headers.origin);

  if (payload === null) { res.writeHead(202); res.end(); return; }   // notifications only

  const accept    = String(req.headers.accept || '');
  const wantsSse  = accept.includes('text/event-stream');
  const wantsJson = accept.includes('application/json') || accept.includes('*/*') || accept.trim() === '';
  const body      = JSON.stringify(payload);

  if (wantsSse && !wantsJson) {
    // X-Accel-Buffering:no — Render's proxy buffers text/event-stream otherwise.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.end(`event: message\ndata: ${body}\n\n`);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

// ── Loopback call into this same process ─────────────────────────────────────

/**
 * Normalises the four envelope shapes the app actually returns into one result:
 *   { ok, status, kind, data, error }
 *
 * The important case is (c): several routes answer HTTP 200 with an error in the
 * body. Passing those through as success would hand an agent a "result" that is
 * actually a failure.
 */
async function callApi(method, apiPath, body, { timeoutMs = 30000 } = {}) {
  const init = {
    method,
    headers: { 'X-Internal-Call': 'mcp' },   // so a future auth layer can allow-list us
    signal: AbortSignal.timeout(timeoutMs)   // a wedged route must never wedge the MCP request
  };
  if (body != null) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res, text;
  try {
    res  = await fetch(`${API_BASE}${apiPath}`, init);
    text = await res.text();
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return {
      ok: false, status: 0, kind: timedOut ? 'timeout' : 'transport',
      error: timedOut
        ? `${method} ${apiPath} timed out after ${timeoutMs}ms`
        : `${method} ${apiPath}: ${e.message}`,
      data: null
    };
  }

  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* leave null */ }

  // (a) HTTP-level failure — the dominant pattern, { error } with a 4xx/5xx.
  if (res.status >= 400) {
    const msg = (parsed && (parsed.error || parsed.message)) || text.slice(0, 300) || `HTTP ${res.status}`;
    return {
      ok: false, status: res.status,
      kind: res.status === 404 ? 'not_found' : res.status < 500 ? 'bad_request' : 'server_error',
      error: String(msg), data: parsed
    };
  }

  // (b) 2xx that isn't JSON — e.g. the static fallthrough's text/plain "Not found".
  if (parsed === null) {
    return {
      ok: false, status: res.status, kind: 'bad_response',
      error: `Non-JSON response from ${apiPath}: ${text.slice(0, 200)}`, data: null
    };
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    // (c) HTTP 200 carrying a failure. Real cases: GET /api/prefetch/:id and
    //     /api/extract-brief/:id return 200 with {status:'error'|'failed', error},
    //     and /api/zoom/test returns 200 with {connected:false, error}.
    if (parsed.error) {
      return { ok: false, status: res.status, kind: 'app_error', error: String(parsed.error), data: parsed };
    }
    if (parsed.ok === false) {
      return { ok: false, status: res.status, kind: 'app_error',
               error: String(parsed.message || 'operation failed'), data: parsed };
    }
    if (parsed.status === 'error' || parsed.status === 'failed') {
      return { ok: false, status: res.status, kind: 'app_error',
               error: String(parsed.error || `job ${parsed.status}`), data: parsed };
    }
    // (d) { ok:true, …payload } — strip the flag, keep the payload.
    if (parsed.ok === true) {
      const { ok, ...rest } = parsed;
      return { ok: true, status: res.status, data: rest };
    }
  }

  // (e) Bare array, or a plain object with no envelope.
  return { ok: true, status: res.status, data: parsed };
}

// ── Tool result helpers ──────────────────────────────────────────────────────

/**
 * Tool *execution* failures travel as isError:true inside a successful JSON-RPC
 * result. JSON-RPC error codes are reserved for protocol problems — a client
 * may abort the turn on those, but will show isError text to the model and let
 * it recover.
 */
function okResult(data) {
  // Compact, not pretty-printed: indentation was ~25% of every answer, and every
  // answer is re-sent to the model on each later step of the conversation.
  return { content: [{ type: 'text', text: cap(JSON.stringify({ ok: true, data })) }] };
}
function failResult(code, message, extra) {
  const payload = { ok: false, error: { code, message, ...(extra || {}) } };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
}
function fromApi(r) {
  return r.ok ? okResult(r.data) : failResult(String(r.kind || 'error').toUpperCase(), r.error, { http_status: r.status });
}

/** Truncate loudly rather than silently — everything here lands in the agent's context. */
function cap(text) {
  if (text.length <= MAX_RESULT_BYTES) return text;
  return text.slice(0, MAX_RESULT_BYTES) +
    `\n\n… [truncated at ${MAX_RESULT_BYTES} bytes — narrow the request, e.g. drop entries from "include" or lower "limit"]`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Several routes match on bare startsWith/endsWith, so a path fragment smuggled
 * into an id would be forwarded straight into a PostgREST filter. Validate the
 * shape before any concatenation.
 */
function jobId(args) {
  const id = String(args.job_id || '').trim();
  if (!UUID_RE.test(id)) throw new ToolError('INVALID_ARGUMENT', `job_id must be a UUID, got: ${id || '(empty)'}`);
  return id;
}

class ToolError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Money- or data-destroying tools refuse to act without an explicit flag. */
function needConfirm(args, what) {
  if (args.confirm !== true) {
    throw new ToolError('CONFIRMATION_REQUIRED', `${what} Re-call with confirm: true to proceed.`);
  }
}

function audit(tool, args, outcome, ms, cfg) {
  // Argument *keys* only — values carry prospect PII.
  const keys = Object.keys(args || {}).filter(k => k !== 'confirm').join(',') || '-';
  console.log(
    `[mcp] connector=${(cfg && cfg.name) || '-'} tool=${tool} ` +
    `job=${args && args.job_id ? args.job_id : '-'} ` +
    `args=${keys} confirm=${args && args.confirm === true} ok=${outcome.ok} ms=${ms}` +
    (outcome.code ? ` code=${outcome.code}` : '')
  );
}

// ── Shaping helpers ──────────────────────────────────────────────────────────

function portalLinks(id) {
  return {
    prospect_url: `${PUBLIC_BASE_URL}/${id}/how-it-works`,
    editor_url:   `${PUBLIC_BASE_URL}/${id}/how-it-works?edit=true`,
    roi_model_rep_url:      `${PUBLIC_BASE_URL}/api/jobs/${id}/assets/roi_model`,
    roi_model_prospect_url: `${PUBLIC_BASE_URL}/api/jobs/${id}/assets/roi_model?view=prospect`,
    calendar_visual_url:    `${PUBLIC_BASE_URL}/api/jobs/${id}/assets/calendar_visual`
  };
}

/** Task map minus the (potentially enormous) per-task output blobs. */
function taskStatuses(tasks) {
  const out = {};
  for (const [type, t] of Object.entries(tasks || {})) {
    out[type] = { status: t && t.status, asset_url: (t && t.asset_url) || null, error: (t && t.error) || null };
  }
  return out;
}

/**
 * Compact view of a job. A full record with 25 enriched leads plus extracted_data
 * runs well past 100 KB, so heavy sections are opt-in via `include`.
 */
function summariseJob(job, include) {
  const inc  = new Set(include || []);
  const ed   = job.extracted_data || {};
  const gen  = ed._generated || {};
  const ovr  = ed._overrides || {};
  const leads = Array.isArray(gen.leads) ? gen.leads : null;

  const tamTask = (job.tasks && job.tasks.tam_estimate && job.tasks.tam_estimate.output) || null;
  const out = {
    job_id:      job.job_id,
    status:      job.status,
    portal_version: job.portal_version || 'v1',
    prospect: {
      name:     job.prospect_name,
      company:  job.prospect_company,
      email:    job.prospect_email,
      website:  job.prospect_website,
      linkedin: job.prospect_linkedin_url
    },
    // The jobs.rep_name column is what assign_rep writes; the brief's copy can be stale.
    rep:         job.assigned_rep || ed.rep_name || null,
    tam_method:  ed.tam_method || 'apollo',
    created_at:  job.created_at,
    updated_at:  job.updated_at,
    tasks:       taskStatuses(job.tasks),
    headline: {
      // Same precedence as the portal: rep override, then the TAM estimate task
      // (AI methods), then the Apollo count.
      tam_total:            ovr.tam_total ?? (tamTask && tamTask.tam_total) ?? gen.tam_total ?? null,
      tam_source:           (tamTask && tamTask.tam_source) || gen.tam_source || null,
      recommended_outreach: ovr.recommended_outreach ?? (tamTask && tamTask.recommendedOutreach) ?? gen.recommendedOutreach ?? null,
      unique_companies:     gen.uniqueCompanies ?? null,
      lead_count:           leads ? leads.length : 0,
      lead_warning:         gen.lead_warning || null,
      // Market Research TAM: ready-now headline plus the bigger totals, so an
      // agent never reads a small headline as "market too small" on its own.
      tam_totals:           (tamTask && tamTask.research && tamTask.research.totals) || null,
      tam_research_error:   (tamTask && tamTask.research_error) || null
    },
    override_count: Object.keys(ovr).filter(k => k !== '_updated_at').length,
    links: portalLinks(job.job_id),
    available_include: ['brief', 'icp', 'overrides', 'leads', 'webinar', 'deck', 'roi', 'brand', 'research', 'tam_breakdown', 'apollo_diagnostics'],
    edit_hint: 'To change anything a rep can change, use get_editable_fields then edit_fields.'
  };

  if (inc.has('brief')) {
    const { _generated, _overrides, _meta, _uploads, _provenance, _extracted, _source, ...brief } = ed;
    out.brief = brief;
    // Empty fields are ones the call never covered — say so, so a gap is not
    // mistaken for a failed extraction.
    out.not_discussed = [];
    for (const [sec, v] of Object.entries(brief)) {
      if (!v || typeof v !== 'object' || Array.isArray(v) || sec === 'webinar' || sec === 'titles') continue;
      for (const [k, val] of Object.entries(v)) {
        if (k.startsWith('_')) continue;
        if (val == null || val === '' || (Array.isArray(val) && !val.length)) out.not_discussed.push(`${sec}.${k}`);
      }
    }
    out.not_discussed_note = 'The closer didn\'t talk about these on the call.';
  }
  if (inc.has('deck')) out.deck = job.webinar_slides || null;
  if (inc.has('icp'))       out.icp = ed.icp || null;
  if (inc.has('overrides')) out.overrides = ovr;
  if (inc.has('leads'))     out.leads = leads || [];
  // Task output first, as the portal reads it — the _generated copy goes stale after a regenerate.
  if (inc.has('webinar'))   out.webinar = (job.tasks && job.tasks.webinar_titles && job.tasks.webinar_titles.output) || gen.webinarTitles || null;
  if (inc.has('roi'))       out.roi = (job.tasks && job.tasks.roi_model && job.tasks.roi_model.output) || null;
  if (inc.has('brand'))     out.brand = job.brand_data || null;
  if (inc.has('research'))  out.research = job.research_data || null;
  // Industry-by-industry TAM with Apollo filters (tam_method 'research' only).
  if (inc.has('tam_breakdown')) out.tam_breakdown = (tamTask && tamTask.research) || null;
  if (inc.has('apollo_diagnostics')) out.apollo_diagnostics = gen.apollo_diagnostics || null;

  return out;
}

/** Poll an in-memory progress job (prefetch / extract-brief) to completion. */
async function pollProgress(path, id, waitSeconds) {
  const deadline = Date.now() + Math.max(1, waitSeconds) * 1000;
  let last = null;
  while (Date.now() < deadline) {
    const r = await callApi('GET', `${path}/${encodeURIComponent(id)}`);
    if (!r.ok) return r;
    last = r.data;
    if (last && (last.status === 'done' || last.status === 'complete' || last.status === 'completed')) return r;
    await new Promise(rs => setTimeout(rs, 1500));
  }
  return {
    ok: true, status: 200,
    data: { ...(last || {}), _timed_out: true,
      _note: `Still running after ${waitSeconds}s. Re-call this tool with the id to keep polling. ` +
             `Progress lives in memory and is lost on redeploy or after ~10 minutes.` }
  };
}

// ── Tool definitions ─────────────────────────────────────────────────────────
// Each entry: { name, title, description, inputSchema (JSON Schema), annotations, run }

const S = {
  jobId:   { type: 'string', description: 'Deal Forge job UUID.' },
  confirm: { type: 'boolean', description: 'Must be true. Guards an action that spends money or destroys data.' },
  strArr:  { type: 'array', items: { type: 'string' } }
};

const BRIEF_SECTIONS = {
  prospect:  { type: 'object', additionalProperties: true, description: 'company, contact_name, contact_title, offering_name, offer_description, website' },
  icp:       { type: 'object', additionalProperties: true, description: 'role, target_audience_type, apollo_titles[], apollo_keyword[], industry, company_size, apollo_employee_ranges[], geography, apollo_geography[], apollo_person_locations[], apollo_revenue_range{min,max}, person_seniorities[], kpis' },
  metrics:   { type: 'object', additionalProperties: true, description: 'ltv, close_rate, show_rate' },
  angle:     { type: 'object', additionalProperties: true, description: 'pain, result, methodology, proof' },
  verbatim:  { type: 'object', additionalProperties: true, description: 'pain_quote, result_quote, goal_quote' },
  situation: { type: 'object', additionalProperties: true, description: 'current_lead_gen, revenue_range, team_size, biggest_challenge' },
  context:   { type: 'object', additionalProperties: true, description: 'goals, why_webinar' },
  titles:    { type: 'object', additionalProperties: true, description: 'a, b — webinar title seeds' },
  webinar:   { type: 'object', additionalProperties: true, description: 'The nine extracted deck beats: bold_claim, problem, cost_of_waiting, good_looks_like, case_study, how_it_goes, risks, close — each {headline, sub, line}' }
};

const TOOLS = [
  // ── The lean path: build, wait, fix ────────────────────────────────────────
  // Three calls cover a normal job: build_job → wait_for_job → edit_fields (only
  // if the QA says so). Everything else is optional. Each Grokbot step re-sends
  // the whole conversation, so fewer, smaller calls is the whole point.
  {
    name: 'build_job',
    title: 'Get or build the job for a prospect',
    description:
      'The one call to get a Deal Forge job for a prospect. Deal Forge first looks for a job already made for ' +
      'them (the nightly run builds most jobs from the first call). If there is none, it finds their first call ' +
      'in GoHighLevel and the recording of that meeting, works out the rep, and starts the build. Answers at once ' +
      'with the job id and links; then call wait_for_job. Pass transcript_id only if the closer named a specific ' +
      'recording, and force_new:true only to build a new job when one already exists. Building spends Claude ' +
      'tokens and Apollo searches; reusing spends nothing.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['email'],
      properties: {
        email:             { type: 'string', description: 'Prospect email.' },
        rep:               { type: 'string', description: 'Rep slug, only if the closer said who. Otherwise Deal Forge works it out from GoHighLevel.' },
        transcript_id:     { type: 'string', description: 'A specific recording to build from.' },
        transcript_source: { type: 'string', enum: ['fireflies', 'zoom'], default: 'fireflies' },
        website:           { type: 'string' },
        linkedin_url:      { type: 'string' },
        brief:             { type: 'object', additionalProperties: true,
                             description: 'Facts the closer confirmed, by brief section, e.g. {"metrics":{"ltv":"$48,000"}}. They win over the transcript.' },
        force_new:         { type: 'boolean', default: false }
      }
    },
    async run(args) {
      const email = String(args.email || '').trim().toLowerCase();
      if (!email.includes('@')) throw new ToolError('INVALID_ARGUMENT', `email must be a valid address, got: ${email || '(empty)'}`);
      const rr = await callApi('POST', '/api/jobs/resolve-call', {
        email, transcript_id: args.transcript_id, transcript_source: args.transcript_source, force_new: args.force_new === true
      }, { timeoutMs: 90000 });
      if (!rr.ok) return fromApi(rr);
      const found = rr.data || {};
      const shortLinks = id => ({ prospect_url: `${PUBLIC_BASE_URL}/${id}/how-it-works`, editor_url: `${PUBLIC_BASE_URL}/${id}/how-it-works?edit=true` });

      if (found.existing_job && args.force_new !== true) {
        const j = found.existing_job;
        return okResult({
          job_id: j.job_id, reused: true, status: j.status, rep: j.rep, why: j.why, created_at: j.created_at,
          ...shortLinks(j.job_id),
          next: j.status === 'completed' || j.status === 'partial' ? 'Call wait_for_job for the QA check.' : 'Call wait_for_job.'
        });
      }

      const rep = String(args.rep || '').trim().toLowerCase() || found.rep_slug || null;
      const t = found.transcript;
      const r = await callApi('POST', '/api/jobs', {
        email,
        websiteUrl: args.website || (found.contact && found.contact.website) || undefined,
        linkedin_url: args.linkedin_url,
        repName: rep,
        tam_method: 'research',
        transcript_id: t ? t.id : undefined,
        transcript_source: t ? t.source : 'fireflies',
        // Shown in Prospect Infos as "picked by …".
        transcript_picked_by: t ? (found.transcript_pick === 'given' ? 'rep'
          : found.transcript_pick === 'first_call_appointment' ? 'first-call match' : 'best-guess match') : undefined,
        portal_version: 'v2',
        brief: args.brief || {}
      });
      if (!r.ok) return fromApi(r);
      const id = r.data && r.data.job_id;
      const out = {
        job_id: id, reused: false, rep, rep_from: args.rep ? 'given' : found.rep_from,
        call: t ? { title: t.title || null, date: t.date || null, minutes: t.minutes || null, picked: found.transcript_pick } : null,
        ...(id ? shortLinks(id) : {}),
        next: 'Call wait_for_job.'
      };
      if (found.transcript_pick === 'best_guess' && found.alternatives && found.alternatives.length) {
        out.call_check = 'No first-call appointment matched, so this is the best-looking recording. If the closer says it is the wrong call, rebuild with build_job force_new:true and one of these transcript_ids.';
        out.other_calls = found.alternatives;
      }
      if (found.notes && found.notes.length) out.notes = found.notes;
      return okResult(out);
    }
  },
  {
    name: 'wait_for_job',
    title: 'Wait for a job, then check it',
    description:
      'Waits on the server while a job builds or something regenerates, and answers as soon as it is done, with ' +
      'the links and a QA check: "fix" is what is wrong in front of the prospect, "look" is worth a glance; each ' +
      'item has the edit_fields path that fixes it. If the wait ends first, it returns message_for_rep (send it to ' +
      'the closer) and the time left; call it again. Use it instead of polling or re-reading the job, and instead ' +
      'of checking the live page in a browser.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        max_wait_seconds: { type: 'integer', minimum: 0, maximum: 110, default: 45, description: 'How long to wait before answering anyway. 0 = check once.' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const wait = Number.isInteger(args.max_wait_seconds) ? Math.min(Math.max(args.max_wait_seconds, 0), 110) : 45;
      const deadline = Date.now() + wait * 1000;
      for (;;) {
        const p = await callApi('GET', `/api/jobs/${id}/progress`);
        if (!p.ok) return fromApi(p);
        const prog = p.data || {};
        if (prog.state !== 'running') {
          const q = await callApi('GET', `/api/jobs/${id}/qa`);
          if (!q.ok) return fromApi(q);
          const qa = q.data || {};
          return okResult({
            job_id: id, state: prog.state, ready_to_send: qa.ready_to_send, summary: qa.summary,
            fix: qa.fix, look: qa.look, message_for_rep: prog.message_for_rep,
            prospect_url: `${PUBLIC_BASE_URL}/${id}/how-it-works`,
            editor_url: `${PUBLIC_BASE_URL}/${id}/how-it-works?edit=true`,
            pipeline_seconds: prog.pipeline_seconds || undefined
          });
        }
        const left = deadline - Date.now();
        if (left < 4000) {
          return okResult({
            job_id: id, state: 'running', percent: prog.percent, eta_text: prog.eta_text, eta_seconds: prog.eta_seconds,
            message_for_rep: prog.message_for_rep,
            attention: prog.attention && prog.attention.length ? prog.attention : undefined,
            next: 'Call wait_for_job again.'
          });
        }
        await new Promise(rs => setTimeout(rs, Math.min(WAIT_POLL_MS, left - 3000)));
      }
    }
  },
  {
    name: 'regenerate',
    title: 'Regenerate part of a job',
    description:
      'Rebuilds one part of a job, then call wait_for_job. what: "invite_copy" rewrites the three invite variants ' +
      '(prompt steers it; manual invite edits are cleared) · "leads" re-runs the Apollo lead search with the current ' +
      'ICP · "tam" re-sizes the market (tam_method, default research, 1-3 min) · "brand" re-scrapes the logo and ' +
      'colours (website corrects the URL) · "everything" rebuilds brand, host research, invite copy and the ' +
      'calendar page. It spends credits and replaces the old output, so confirm must be true.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'what', 'confirm'],
      properties: {
        job_id: S.jobId,
        what: { type: 'string', enum: ['invite_copy', 'leads', 'tam', 'brand', 'everything'] },
        prompt: { type: 'string', description: 'invite_copy only: what to change, up to 800 characters.' },
        tam_method: { type: 'string', enum: ['research', 'apollo', 'llm', 'llm_pure'], default: 'research', description: 'tam only.' },
        website: { type: 'string', description: 'brand only: the corrected website.' },
        confirm: S.confirm
      }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This spends credits and replaces the existing output.');
      let r;
      switch (args.what) {
        case 'invite_copy': r = await callApi('POST', `/api/jobs/${id}/regenerate/webinar-titles`, { prompt: args.prompt || '' }); break;
        case 'leads':       r = await callApi('POST', `/api/jobs/${id}/rerun-apollo`, {}); break;
        case 'tam':         r = await callApi('POST', `/api/jobs/${id}/rerun-tam`, { tam_method: args.tam_method || 'research' }, { timeoutMs: 60000 }); break;
        case 'brand':       r = await callApi('POST', `/api/jobs/${id}/rescan-brand-colors`, args.website ? { website: args.website } : {}, { timeoutMs: 90000 }); break;
        case 'everything':  r = await callApi('POST', `/api/jobs/${id}/regenerate`, {}); break;
        default: throw new ToolError('INVALID_ARGUMENT', 'what must be invite_copy, leads, tam, brand or everything.');
      }
      if (!r.ok) return fromApi(r);
      const d = r.data || {};
      // The invite-copy and lead-search reruns answer before they mark themselves
      // running, so a wait_for_job sent straight away would see the old, finished
      // job and return its QA. Hold until the rerun shows (a few seconds at most).
      if (args.what === 'invite_copy' || args.what === 'leads') {
        const kind = args.what === 'invite_copy' ? 'invite_copy' : 'lead_search';
        for (let i = 0; i < 8; i++) {
          await new Promise(rs => setTimeout(rs, REGEN_SETTLE_MS));
          const p = await callApi('GET', `/api/jobs/${id}/progress`);
          if (!p.ok || (p.data && (p.data.background || []).some(b => b.kind === kind))) break;
        }
      }
      return okResult({
        job_id: id, started: args.what,
        cleared_overrides: d.cleared_overrides || undefined,
        tam_total: d.output && d.output.tam_total != null ? d.output.tam_total : undefined,
        next: args.what === 'brand' ? 'Done. Brand colours are updated.' : 'Call wait_for_job.'
      });
    }
  },

  // ── Read ───────────────────────────────────────────────────────────────────
  {
    name: 'list_jobs',
    title: 'List jobs',
    description:
      'List Deal Forge jobs, newest first, with identity, status and the prospect portal link for each. ' +
      'Filters run in the database across every job, not just the newest 100.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'processing', 'completed', 'partial', 'failed', 'cancelled'],
                  description: 'Only jobs with this status.' },
        rep:    { type: 'string', description: 'Only jobs assigned to this rep slug (see list_sales_reps).' },
        query:  { type: 'string', description: 'Case-insensitive substring match on prospect email, company or name.' },
        limit:  { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      }
    },
    async run(args) {
      const qs = new URLSearchParams();
      if (args.status) qs.set('status', args.status);
      if (args.rep)    qs.set('rep', String(args.rep));
      if (args.query)  qs.set('q', String(args.query));
      qs.set('limit', String(args.limit || 25));
      const r = await callApi('GET', `/api/jobs?${qs.toString()}`);
      if (!r.ok) return fromApi(r);
      const rows = (Array.isArray(r.data) ? r.data : []).map(j => ({
        job_id: j.job_id, status: j.status, company: j.prospect_company, name: j.prospect_name,
        email: j.prospect_email, rep: j.assigned_rep, version: j.portal_version, auto: j.auto || undefined,
        created_at: j.created_at,
        prospect_url: `${PUBLIC_BASE_URL}/${j.job_id}/how-it-works`
      }));
      return okResult({ count: rows.length, jobs: rows });
    }
  },
  {
    name: 'get_job',
    title: 'Get job',
    description:
      'Full detail for one job: prospect identity, per-task pipeline status, headline TAM/outreach/lead numbers, ' +
      'override count and portal links. Heavy sections (brief, leads, webinar copy, ROI, brand, research) are ' +
      'omitted by default to keep the response small — request them explicitly via "include".',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: S.jobId,
        include: { type: 'array', description: 'Extra sections to embed. deck = the nine composed webinar slides. research = host research. tam_breakdown = the Market Research TAM: every industry with its count, unit, geography, readiness, sources and Apollo filters (industry tags, excludes, core and broad keywords, buyer titles).',
                   items: { type: 'string', enum: ['brief', 'icp', 'overrides', 'leads', 'webinar', 'deck', 'roi', 'brand', 'research', 'tam_breakdown', 'apollo_diagnostics'] } }
      }
    },
    async run(args) {
      const id = jobId(args);
      const r = await callApi('GET', `/api/jobs/${id}`);
      if (!r.ok) return fromApi(r);
      return okResult(summariseJob(r.data, args.include));
    }
  },
  {
    name: 'get_job_status',
    title: 'Get job status',
    description:
      'Raw task statuses, for debugging. To tell the closer where a job is and how long is left, use ' +
      'get_progress instead — it adds the time estimate and a ready-to-send message.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: S.jobId } },
    async run(args) {
      const id = jobId(args);
      const r = await callApi('GET', `/api/jobs/${id}`);
      if (!r.ok) return fromApi(r);
      const gen = (r.data.extracted_data || {})._generated || {};
      return okResult({
        job_id: r.data.job_id,
        status: r.data.status,
        tasks:  taskStatuses(r.data.tasks),
        async:  { apollo_rerun: gen.apollo_rerun || null, webinar_rerun: gen.webinar_rerun || null },
        updated_at: r.data.updated_at
      });
    }
  },
  {
    name: 'get_progress',
    title: 'Progress and time left',
    description:
      'Where a job is and how long is left, written so you can pass it straight to the closer. Covers a new job ' +
      'being built, a "Regenerate", a lead-search rerun and an invite-copy rewrite. Returns message_for_rep ' +
      '(one plain sentence: what is happening, steps done, time left, or the prospect link when finished), ' +
      'percent, eta_seconds / eta_text, each step\'s status, anything that needs attention (failed, stuck, needs ' +
      'input), and next_check_in_seconds — wait that long before checking again. The time left is estimated ' +
      'from how long each step really took on recent jobs, plus any other jobs queued ahead. Edits made with ' +
      'edit_fields are instant and never need this.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: S.jobId } },
    async run(args) {
      const id = jobId(args);
      return fromApi(await callApi('GET', `/api/jobs/${id}/progress`));
    }
  },
  {
    name: 'get_portal_links',
    title: 'Get shareable links',
    description:
      'Every URL for a job. prospect_url is the customer-facing portal — safe to send to the prospect. ' +
      'editor_url is the same page in rep edit mode (inline editing of TAM, ROI, calendar copy and brand colours); ' +
      'do not send that one to a prospect. Also returns the ROI calculator in both rep and prospect views, ' +
      'and the interactive calendar asset.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        tab: { type: 'string', description: 'Optional portal tab slug to deep-link to (default "how-it-works").' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const r = await callApi('GET', `/api/jobs/${id}`);
      if (!r.ok) return fromApi(r);
      const links = portalLinks(id);
      if (args.tab) {
        const tab = String(args.tab).replace(/[^a-z0-9-]/gi, '');
        links.prospect_url = `${PUBLIC_BASE_URL}/${id}/${tab}`;
        links.editor_url   = `${PUBLIC_BASE_URL}/${id}/${tab}?edit=true`;
      }
      const tasks = taskStatuses(r.data.tasks);
      return okResult({
        job_id: id,
        prospect_company: r.data.prospect_company,
        ...links,
        asset_readiness: {
          roi_model:       tasks.roi_model ? tasks.roi_model.status : 'not_created',
          calendar_visual: tasks.calendar_visual ? tasks.calendar_visual.status : 'not_created'
        },
        note: 'Send prospect_url to the customer. editor_url exposes rep-only editing controls.'
      });
    }
  },
  {
    name: 'list_sales_reps',
    title: 'List sales reps',
    description:
      'All Deal Forge sales reps with slug, display name, active flag and job count, plus the number of unassigned jobs. ' +
      'The slug is what create_job and assign_rep expect.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { include_inactive: { type: 'boolean', default: true, description: 'Include deactivated reps.' } }
    },
    async run(args) {
      const r = await callApi('GET', '/api/sales-reps?all=1');
      if (!r.ok) return fromApi(r);
      const data = r.data || {};
      let reps = Array.isArray(data.reps) ? data.reps : [];
      if (args.include_inactive === false) reps = reps.filter(x => x.active !== false);
      return okResult({ count: reps.length, reps, unassigned_jobs: data.unassigned_jobs ?? null });
    }
  },
  {
    name: 'list_case_studies',
    title: 'List case-study clients',
    description:
      'The Quantum Scaling case-study library, mirrored from Airtable. Use it to answer "which client should I show ' +
      'on this tab?". Pass `tab` to get only the clients cleared for that surface — that clearance is a hard gate, ' +
      'not a hint: a client with weak invite-to-registration never appears on Calendar Invite even when they are ' +
      'strong proof elsewhere. Pass `job_id` instead to get the two auto-matched clients for that job (one on ' +
      'market size, one on offering). ' +
      'NOTE: these are QS\'s OWN clients, used to prove OUR results to the prospect. The webinar deck\'s proof beat ' +
      'is the opposite direction — one of the PROSPECT\'S clients — and must never be filled from this library.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', enum: ['Lead List / TAM', 'Calendar Invite', 'Webinar Experience', 'ROI Model'],
               description: 'Only clients cleared for this surface.' },
        job_id: { type: 'string', description: 'Return the auto-matched clients for this job instead of the full list.' },
        include_below_floor: { type: 'boolean', default: false,
                               description: 'Also return clients under the booking-rate floor — the ROI picker offers them, flagged.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
      }
    },
    async run(args) {
      if (args.job_id) {
        const id = jobId({ job_id: args.job_id });
        return fromApi(await callApi('GET', `/api/case-studies?match=${encodeURIComponent(id)}`));
      }
      const qs = new URLSearchParams();
      if (args.tab) qs.set('tab', args.tab);
      if (args.include_below_floor) qs.set('floor', '0');
      qs.set('limit', String(args.limit || 50));
      const r = await callApi('GET', `/api/case-studies?${qs.toString()}`);
      if (!r.ok) return fromApi(r);
      // The full records carry long narrative fields; keep the list readable.
      const slim = (r.data.case_studies || []).map(c => ({
        // The id set_case_studies and the case-study pins take.
        id: c.airtable_record_id,
        client_name: c.client_name, company: c.company, tam: c.tam,
        webinar_title: c.webinar_title, has_invite_copy: !!c.event_description,
        recording_url: c.recording_url, key_quote: c.key_quote,
        cleared_for: c.use_on_tabs, stats_basis: c.stats_basis,
        total_attendees: c.total_attendees, total_booked_calls: c.total_booked_calls,
        invite_to_reg_pct: c.invite_to_reg_pct,
        below_booked_floor: c.below_booked_floor || undefined
      }));
      return okResult({ count: slim.length, case_studies: slim });
    }
  },
  {
    name: 'worker_status',
    title: 'Pipeline worker status',
    description:
      'Health of the background pipeline worker: current build, live instances, and whether a stale worker from an ' +
      'older deploy is still claiming tasks. Check this first if jobs are stuck in pending.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {} },
    async run() { return fromApi(await callApi('GET', '/api/admin/worker-status')); }
  },

  // ── Create / edit (no spend) ───────────────────────────────────────────────
  {
    name: 'create_job',
    title: 'Create job',
    description:
      'Create a job and start the pipeline. PREFER build_job: it does the lookup below on the server in one call ' +
      'and reuses a job that already exists. FOR PRODUCTION CREATES with this tool, call prefetch_prospect first and pass the ' +
      'transcript_id you picked plus the rep_name it resolved from GoHighLevel — auto-matching by email alone picks ' +
      'the wrong call often enough to matter (a later meeting instead of the Business Evaluation / Call 1). ' +
      'Creating with a bare email is the quick path for testing, not the recommended one: extract will search ' +
      'Fireflies/Zoom itself and take its best guess. ' +
      'Anything you pass in "brief" is treated as rep-confirmed and WINS over what extraction finds; blank fields get ' +
      'filled in. Returns immediately — follow it with get_progress. Spends Claude tokens and Apollo search on the pipeline.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['email'],
      properties: {
        email:        { type: 'string', description: 'Prospect email. Required.' },
        website:      { type: 'string', description: 'Prospect website. Defaults to the email domain unless it is free-mail.' },
        linkedin_url: { type: 'string' },
        rep_name:     { type: 'string', description: 'Sales rep slug from list_sales_reps.' },
        tam_method:   { type: 'string', enum: ['research', 'apollo', 'llm', 'llm_pure'], default: 'research',
                        description: 'research = Market Research (default): sizes every industry the prospect can sell to, including the sub-industries of an umbrella like "wholesale distribution", from public statistics, with Apollo filters per industry (1-3 min). apollo = exact Apollo count. llm = AI grounded in real Apollo probes. llm_pure = AI estimate, no probing.' },
        transcript_id:     { type: 'string', description: 'Specific transcript to use, instead of letting extract search.' },
        transcript_source: { type: 'string', enum: ['fireflies', 'zoom'], default: 'fireflies' },
        portal_version:    { type: 'string', enum: ['v1', 'v2'], default: 'v2',
                             description: 'v2 (default) = the nine-beat webinar deck and case-study surfaces (the version closers present). v1 = the older portal. Can be switched later with edit_fields job.portal_version.' },
        brief: { type: 'object', additionalProperties: true, properties: BRIEF_SECTIONS,
                 description: 'Optional rep-confirmed brief. Supplied non-empty values beat extracted ones.' }
      }
    },
    async run(args) {
      const email = String(args.email || '').trim();
      if (!email.includes('@')) throw new ToolError('INVALID_ARGUMENT', `email must be a valid address, got: ${email || '(empty)'}`);
      const r = await callApi('POST', '/api/jobs', {
        email,
        websiteUrl:        args.website,
        linkedin_url:      args.linkedin_url,
        repName:           args.rep_name,
        tam_method:        args.tam_method || 'research',
        transcript_id:     args.transcript_id,
        transcript_source: args.transcript_source || 'fireflies',
        transcript_picked_by: 'rep',
        portal_version:    args.portal_version || 'v2',
        brief:             args.brief || {}
      });
      if (!r.ok) return fromApi(r);
      const id = r.data && r.data.job_id;
      return okResult({
        job_id: id,
        ...(id ? portalLinks(id) : {}),
        pipeline: 'Started. Call get_progress now for the first time estimate to give the closer, then again after its next_check_in_seconds.'
      });
    }
  },
  {
    name: 'assign_rep',
    title: 'Assign sales rep',
    description: 'Assign or clear the sales rep on a job. Pass slug:null to unassign. Slugs come from list_sales_reps.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: { job_id: S.jobId, slug: { type: ['string', 'null'], description: 'Rep slug, or null to unassign.' } }
    },
    async run(args) {
      const id = jobId(args);
      return fromApi(await callApi('PATCH', `/api/jobs/${id}/rep`, { slug: args.slug ?? null }));
    }
  },
  {
    name: 'update_brief',
    title: 'Update prospect info and brief',
    description:
      'Edit the prospect record and any brief section — the same fields the portal\'s Prospect Infos tab saves. ' +
      'Merges field by field: only the fields you send change, and a field sent as null is cleared. ' +
      'Preserves overrides and generated output. Triggers no reruns; ' +
      'follow with start_or_continue_pipeline if you want the assets rebuilt from the new brief.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        prospect_email:        { type: 'string' },
        prospect_name:         { type: 'string' },
        prospect_company:      { type: 'string' },
        prospect_website:      { type: 'string' },
        prospect_linkedin_url: { type: 'string' },
        brief: { type: 'object', additionalProperties: true, properties: BRIEF_SECTIONS,
                 description: 'Brief sections to merge.' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const { job_id, ...rest } = args;
      if (!Object.keys(rest).length) throw new ToolError('INVALID_ARGUMENT', 'Provide at least one field to update.');
      const r = await callApi('PATCH', `/api/jobs/${id}/prospect-info`, rest);
      if (!r.ok) return fromApi(r);
      // The route echoes the raw Supabase row, which is a different shape from
      // GET /api/jobs/:id (no job_id, no tasks) — don't try to summarise it.
      const row = r.data && r.data.job ? r.data.job : {};
      return okResult({
        job_id: id,
        updated: Object.keys(rest),
        prospect: {
          name:     row.prospect_name,
          company:  row.prospect_company,
          email:    row.prospect_email,
          website:  row.prospect_website,
          linkedin: row.prospect_linkedin_url
        },
        note: 'No reruns were triggered. Call get_job for the full record, or start_or_continue_pipeline to rebuild assets from the new brief.'
      });
    }
  },
  {
    name: 'update_icp',
    title: 'Update Apollo ICP filters',
    description:
      'Set the Apollo targeting filters that drive the lead list and TAM. Changing these clears any manual TAM / ' +
      'recommended-outreach / full-market-cycle overrides, because they would no longer match. ' +
      'This only saves the filters — call rerun_apollo afterwards to actually re-fetch leads.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        apollo_titles:           { ...S.strArr, description: 'Job titles to target. Leads are balanced evenly across these.' },
        apollo_keyword:          { ...S.strArr, description: 'Industry keywords. Mirrored to icp.industry.' },
        apollo_geography:        { ...S.strArr, description: 'Company locations.' },
        apollo_person_locations: { ...S.strArr, description: 'Person-level locations (separate from company geo).' },
        apollo_employee_ranges:  { ...S.strArr, description: 'e.g. ["1,10","11,50"].' },
        person_seniorities:      { ...S.strArr, description: 'e.g. ["owner","founder","c_suite"].' },
        apollo_revenue_range:    { type: 'object', properties: { min: { type: 'number' }, max: { type: 'number' } }, additionalProperties: false },
        target_audience_type:    { type: 'string' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const { job_id, ...rest } = args;
      if (!Object.keys(rest).length) throw new ToolError('INVALID_ARGUMENT', 'Provide at least one ICP field to update.');
      return fromApi(await callApi('PATCH', `/api/jobs/${id}/icp`, rest));
    }
  },
  {
    name: 'set_overrides',
    title: 'Set rep overrides (portal edit mode)',
    description:
      'Write the manual overrides that the portal\'s edit mode sets — the rep-facing editor. These beat AI-generated ' +
      'values everywhere in the portal and survive pipeline reruns. Covers headline TAM numbers, the ROI calculator ' +
      'inputs, per-variant calendar copy (A/B/C), brand colours and the three image slots. ' +
      'Pass an empty string to clear a field back to the AI value. Setting tam_total or recommended_outreach ' +
      'automatically clears a now-stale full_market_cycle. slide_N_headline / slide_N_sub (N = 1-9) override the ' +
      'nine-beat webinar deck — use these to replace a beat that came back badged GENERIC. '  +
      'fig_* replace a computed number on a deck chart; proof_* fill the Proof beat, which stays hidden ' +
      'from the prospect until proof_client and proof_result are both set.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        tam_total:            { type: ['number', 'string'], description: 'Number, or a human form the rep might type such as "1.1M".' },
        recommended_outreach: { type: ['number', 'string'] },
        full_market_cycle:    { type: ['number', 'string'] },
        webinar_title:        { type: 'string', description: 'Headline webinar title override.' },
        roi_ltv:              { type: ['number', 'string'], description: 'Year 1 revenue per client. Field name is legacy — it is not lifetime value.' },
        roi_show_rate:        { type: ['number', 'string'] },
        roi_close_rate:       { type: ['number', 'string'] },
        webinar_title_0: { type: 'string' }, webinar_desc_0: { type: 'string' },
        webinar_title_1: { type: 'string' }, webinar_desc_1: { type: 'string' },
        webinar_title_2: { type: 'string' }, webinar_desc_2: { type: 'string' },
        webinar_primary_color:   { type: 'string', description: 'Hex, e.g. "#1a2b3c", or "" to clear.' },
        webinar_secondary_color: { type: 'string', description: 'Hex, or "" to clear.' },
        webinar_accent_color:    { type: 'string', description: 'Hex, or "" to clear.' },
        webinar_logo_url:        { type: 'string' },
        slide_1_headline: { type: 'string' }, slide_1_sub: { type: 'string' },
        slide_2_headline: { type: 'string' }, slide_2_sub: { type: 'string' },
        slide_3_headline: { type: 'string' }, slide_3_sub: { type: 'string' },
        slide_4_headline: { type: 'string' }, slide_4_sub: { type: 'string' },
        slide_5_headline: { type: 'string' }, slide_5_sub: { type: 'string' },
        slide_6_headline: { type: 'string' }, slide_6_sub: { type: 'string' },
        slide_7_headline: { type: 'string' }, slide_7_sub: { type: 'string' },
        slide_8_headline: { type: 'string' }, slide_8_sub: { type: 'string' },
        slide_9_headline: { type: 'string' }, slide_9_sub: { type: 'string' },
        webinar_hero_image_url:  { type: 'string' },
        webinar_headshot_url:    { type: 'string' },
        // Rep-corrected chart figures on the deck. Every number drawn on a beat
        // is computed from this job's ROI forecast or the case-study library
        // medians; these replace one when the rep disagrees. Empty string
        // restores the calculated value.
        fig_claim_value:      { type: 'string', description: 'Beat 1 hero, e.g. "1 in 10". Text, not a number.' },
        fig_claim_label:      { type: 'string', description: 'Caption under the beat 1 hero.' },
        fig_funnel_invites:   { type: ['number', 'string'] },
        fig_funnel_attendees: { type: ['number', 'string'] },
        fig_funnel_booked:    { type: ['number', 'string'] },
        fig_funnel_held:      { type: ['number', 'string'] },
        fig_funnel_clients:   { type: ['number', 'string'], description: 'The emphasised figure on beat 5.' },
        fig_year1_revenue:    { type: ['number', 'string'], description: 'Ramp-weighted year-one revenue. Shown on beats 4 and 9.' },
        fig_hours_steady:     { type: ['number', 'string'], description: 'Steady-state hours per week, beat 7.' },
        // The Proof beat. Hidden from the prospect until proof_client and
        // proof_result are both set — these were on the server allow-list but
        // missing here, so a bot could not fill the one beat that has no usable
        // fallback.
        proof_client: { type: 'string' }, proof_result: { type: 'string' },
        proof_before: { type: 'string' }, proof_after:  { type: 'string' },
        // Rep-chosen case studies per surface: arrays of airtable_record_id in
        // display order. "" = back to the automatic match; ["__none__"] = show
        // none. Prefer set_case_studies, which takes "auto" / "none" directly.
        cs_pin_lead_list: { type: ['array', 'string'], items: { type: 'string' } },
        cs_pin_invite:    { type: ['array', 'string'], items: { type: 'string' } },
        cs_pin_webinar:   { type: ['array', 'string'], items: { type: 'string' } },
        cs_pin_roi:       { type: ['array', 'string'], items: { type: 'string' } },
        cs_default_invite:  { type: 'string', description: '"yours" or an airtable_record_id.' },
        cs_default_webinar: { type: 'string', description: '"yours" or an airtable_record_id.' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const { job_id, ...rest } = args;
      if (!Object.keys(rest).length) throw new ToolError('INVALID_ARGUMENT', 'Provide at least one override to set.');
      // Mirror the portal's own coercion (mockup-portal.html:3145):
      //   isNaN(Number(v)) ? v : Number(v)
      // so "40000" is stored as a number while a human form like "1.1M" stays a
      // string, exactly as it would if a rep typed it into edit mode.
      for (const k of ['tam_total', 'recommended_outreach', 'full_market_cycle',
                       'roi_ltv', 'roi_show_rate', 'roi_close_rate']) {
        const v = rest[k];
        if (typeof v === 'string' && v !== '' && !isNaN(Number(v))) rest[k] = Number(v);
      }
      // Fail fast with a clearer message than the server's 400 — these get
      // inlined into onclick attributes in the portal, hence the strict check.
      for (const k of ['webinar_primary_color', 'webinar_secondary_color', 'webinar_accent_color']) {
        const v = rest[k];
        if (v !== undefined && v !== '' && !/^#[0-9a-f]{6}$/i.test(String(v))) {
          throw new ToolError('INVALID_ARGUMENT', `${k} must be a 6-digit hex colour like "#1a2b3c" (or "" to clear), got: ${v}`);
        }
      }
      return fromApi(await callApi('PATCH', `/api/jobs/${id}/overrides`, rest));
    }
  },

  {
    name: 'get_editable_fields',
    title: 'Read every editable field',
    description:
      'Everything a rep can change on a job, in one call: the brief (with not_discussed — fields the closer ' +
      'didn\'t cover on the call), invite titles A/B/C, the webinar headline title, the nine deck slides, TAM and ' +
      'ROI numbers, deck figures, the Proof beat, brand colours/images, case-study picks and the V1/V2 version. ' +
      'Each item shows the path that edits it — pass those paths to edit_fields. Use "sections" to fetch only ' +
      'what you need and keep the response small.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: S.jobId,
        sections: { type: 'array', description: 'Only these parts. Omit for everything.',
                    items: { type: 'string', enum: ['job', 'prospect', 'brief', 'not_discussed', 'headline_title', 'invite', 'deck',
                                                    'numbers', 'figures', 'proof', 'brand', 'case_studies', 'override_meanings'] } }
      }
    },
    async run(args) {
      const id = jobId(args);
      const r = await callApi('GET', `/api/jobs/${id}/fields`);
      if (!r.ok) return fromApi(r);
      if (!Array.isArray(args.sections) || !args.sections.length) return okResult(r.data);
      const keep = new Set(['job_id', 'how_to_write', ...args.sections]);
      if (keep.has('brief')) keep.add('transcript_found');
      return okResult(Object.fromEntries(Object.entries(r.data).filter(([k]) => keep.has(k))));
    }
  },
  {
    name: 'edit_fields',
    title: 'Edit any fields',
    description:
      'Change one or many fields in a single call — anything a rep can change in the Deal Forge UI. Pass ' +
      '"changes" as { path: value }. Paths come from get_editable_fields, e.g. ' +
      '{"invite.a.title": "…", "webinar.title": "…", "override.tam_total": "1.2M", "deck.3.headline": "…", ' +
      '"brief.angle.pain": "…", "icp.apollo_titles": ["CFO"], "case_studies.invite": ["rec…"], ' +
      '"job.portal_version": "v2", "job.rep": "ryan", "job.tam_notes": "Client says ~40K US plastics distributors; US + Canada only", "job.use_research_filters": false}. The same rules as the rep\'s editors apply; anything ' +
      'rejected comes back in "rejected" with the reason, and "before" holds previous override values for undo. ' +
      'Spends nothing and triggers no reruns — "next" says what to run if the change needs it (e.g. rerun_apollo ' +
      'after Apollo filters change). "" or null clears an override back to the AI value.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id', 'changes'],
      properties: {
        job_id: S.jobId,
        changes: { type: 'object', additionalProperties: true, description: '{ "<path>": value, … }' }
      }
    },
    async run(args) {
      const id = jobId(args);
      if (!args.changes || typeof args.changes !== 'object' || Array.isArray(args.changes) || !Object.keys(args.changes).length) {
        throw new ToolError('INVALID_ARGUMENT', 'changes must be an object of { "<path>": value } with at least one entry.');
      }
      const r = await callApi('PATCH', `/api/jobs/${id}/fields`, { changes: args.changes });
      // A full rejection carries the per-path reasons; keep them.
      if (!r.ok && r.data && r.data.rejected) return failResult('NOTHING_APPLIED', r.error, { rejected: r.data.rejected });
      return fromApi(r);
    }
  },
  {
    name: 'tweak_webinar_deck',
    title: 'Tweak the webinar deck in plain English',
    description:
      'The portal\'s "Tweak the slides" box: describe the change ("make slide 3 punchier", "say 4 new clients a ' +
      'month, not 2") and it rewrites only the affected slides. Guarded the same as for a rep — it will not invent ' +
      'statistics, clients or results, and refuses unfinished copy. Returns what it changed and the previous values ' +
      '(pass them to edit_fields to undo). For an exact wording you already have, edit_fields deck.N.headline is ' +
      'faster and free. Spends Claude tokens.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'instruction', 'confirm'],
      properties: {
        job_id: S.jobId,
        instruction: { type: 'string', description: 'What should change, in plain English. Max 1000 characters.' },
        slide: { type: 'integer', minimum: 1, maximum: 9, description: 'The slide "this slide" refers to, if any.' },
        confirm: S.confirm
      }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This spends Claude tokens to rewrite deck copy.');
      const instruction = String(args.instruction || '').trim();
      if (!instruction) throw new ToolError('INVALID_ARGUMENT', 'instruction is required.');
      return fromApi(await callApi('POST', `/api/jobs/${id}/webinar/tweak`,
        { instruction, slide_index: args.slide || null }, { timeoutMs: 90000 }));
    }
  },
  {
    name: 'set_case_studies',
    title: 'Choose case studies for a tab',
    description:
      'Choose which Quantum Scaling client examples a tab shows, exactly as a rep ticks them: a list of ids from ' +
      'list_case_studies (shown in that order), "none" to show no examples, or "auto" to go back to the automatic ' +
      'pick. The choice is saved and the automatic picks do not come back. For the invite and webinar tabs, ' +
      'opens_on sets which panel the tab opens on: "yours" (the prospect\'s own) or one of the chosen ids.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object', required: ['job_id', 'surface', 'choose'],
      properties: {
        job_id: S.jobId,
        surface: { type: 'string', enum: ['lead_list', 'invite', 'webinar', 'roi'],
                   description: 'lead_list = Lead List matches, invite = Calendar Invite, webinar = Webinar Experience recordings, roi = ROI Model.' },
        choose: { type: ['array', 'string'], items: { type: 'string' }, description: 'Ids in display order, "none" or "auto".' },
        opens_on: { type: 'string', description: 'invite / webinar only: "yours" or a chosen id.' }
      }
    },
    async run(args) {
      const id = jobId(args);
      const changes = { [`case_studies.${args.surface}`]: args.choose };
      if (args.opens_on !== undefined) {
        if (args.surface !== 'invite' && args.surface !== 'webinar') {
          throw new ToolError('INVALID_ARGUMENT', 'opens_on only applies to the invite and webinar surfaces.');
        }
        changes[`case_studies.${args.surface}.opens_on`] = args.opens_on;
      }
      return fromApi(await callApi('PATCH', `/api/jobs/${id}/fields`, { changes }));
    }
  },

  // ── Pipeline actions (spend money / discard output) ────────────────────────
  {
    name: 'start_or_continue_pipeline',
    title: 'Regenerate personalisation stage',
    description:
      'The portal\'s "Regenerate" action. Resets brand_scrape, prospect_research, webinar_titles and calendar_visual ' +
      'to pending so the worker rebuilds them, and clears the stored brand and research data. Leaves extract and ' +
      'lead_list alone. Note there is no per-task rerun in Deal Forge — this is the only stage-restart a rep has. ' +
      'Discards existing output for those four tasks and spends Claude + scraping credits.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: { type: 'object', required: ['job_id', 'confirm'], properties: { job_id: S.jobId, confirm: S.confirm } },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This discards existing brand, research, webinar and calendar output and re-runs them (Claude + scraping spend).');
      const r = await callApi('POST', `/api/jobs/${id}/regenerate`, {});
      if (!r.ok) return fromApi(r);
      return okResult({ ...r.data, poll_with: 'get_progress' });
    }
  },
  {
    name: 'rerun_apollo',
    title: 'Re-run Apollo lead search',
    description:
      'Re-run the Apollo lead search with the job\'s current ICP filters, refreshing the 25-lead list, TAM and ' +
      'recommended outreach. Requires at least one ICP filter to be set. Returns immediately; progress is stored on ' +
      'the job and survives a restart — follow it with get_progress. Spends Apollo enrichment credits.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: { type: 'object', required: ['job_id', 'confirm'], properties: { job_id: S.jobId, confirm: S.confirm } },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This spends Apollo credits and replaces the existing lead list.');
      const r = await callApi('POST', `/api/jobs/${id}/rerun-apollo`, {});
      if (!r.ok) return fromApi(r);
      return okResult({ ...r.data, poll_with: 'get_progress' });
    }
  },
  {
    name: 'rerun_tam',
    title: 'Re-run TAM estimate',
    description:
      'Recompute total addressable market with a chosen method and clear any manual TAM overrides. ' +
      'research = Market Research (default): web-researched, industry by industry, breaking umbrella industries ' +
      'into sub-industries and adding adjacent ones; reads job.tam_notes (set with edit_fields) for the rep\'s own ' +
      'figures. It is queued and takes 1-3 minutes: the call returns queued:true, then call wait_for_job (or ' +
      'get_progress) until it is done, and read get_job include:["tam_breakdown"]. The lead list search adds the research\'s ' +
      'ready-now keywords (job.use_research_filters, on by default), but a TAM rerun does not refresh the lead list: ' +
      'call rerun_apollo afterwards to use the new keywords (spends Apollo credits). ' +
      'apollo = exact Apollo count (no AI, no token spend). llm = AI planner grounded in real Apollo probes. ' +
      'llm_pure = AI estimate with no probing. llm and llm_pure run inline (10-20 seconds).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'confirm'],
      properties: { job_id: S.jobId, tam_method: { type: 'string', enum: ['research', 'apollo', 'llm', 'llm_pure'], default: 'research' }, confirm: S.confirm }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This clears manual TAM overrides and, for the AI methods, spends Claude tokens.');
      return fromApi(await callApi('POST', `/api/jobs/${id}/rerun-tam`,
        { tam_method: args.tam_method || 'research' }, { timeoutMs: 60000 }));
    }
  },
  {
    name: 'regenerate_webinar_titles',
    title: 'Regenerate calendar copy',
    description:
      'Re-run the webinar title / calendar copy generator against the current Copy Brain, optionally steered by a ' +
      'custom instruction. Overwrites the three A/B/C variants and resets calendar_visual so it rebuilds. ' +
      'Returns immediately; progress is stored on the job — follow it with get_progress. Spends Claude tokens.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'confirm'],
      properties: {
        job_id: S.jobId,
        prompt: { type: 'string', description: 'Optional steering instruction, truncated to 800 chars by the server.' },
        confirm: S.confirm
      }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This overwrites the existing calendar copy variants and spends Claude tokens.');
      const r = await callApi('POST', `/api/jobs/${id}/regenerate/webinar-titles`, { prompt: args.prompt || '' });
      if (!r.ok) return fromApi(r);
      return okResult({ ...r.data, poll_with: 'get_progress' });
    }
  },
  {
    name: 'rescan_brand_colors',
    title: 'Re-scrape brand colours',
    description:
      'Re-scrape the prospect website for logo and brand colours, optionally against a corrected URL (which is also ' +
      'saved to the job). Clears any manual colour overrides so the fresh scrape shows through. Runs inline.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'confirm'],
      properties: { job_id: S.jobId, website: { type: 'string', description: 'Optional corrected website URL.' }, confirm: S.confirm }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This clears manual brand-colour overrides and re-scrapes the website.');
      const body = args.website ? { website: args.website } : {};
      return fromApi(await callApi('POST', `/api/jobs/${id}/rescan-brand-colors`, body, { timeoutMs: 90000 }));
    }
  },
  {
    name: 'reveal_lead',
    title: 'Reveal a lead',
    description:
      'Enrich one lead from the job\'s lead list with name, work email, company size and website. ' +
      'COSTS EXACTLY ONE APOLLO CREDIT per newly revealed lead. Idempotent: a lead already revealed returns the ' +
      'cached record and spends nothing. Get apollo_id values from get_job with include:["leads"].',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object', required: ['job_id', 'apollo_id', 'confirm'],
      properties: { job_id: S.jobId, apollo_id: { type: 'string', description: 'Apollo person id from the lead list.' }, confirm: S.confirm }
    },
    async run(args) {
      const id = jobId(args);
      needConfirm(args, 'This spends 1 Apollo credit (unless the lead was already revealed).');
      const apolloId = String(args.apollo_id || '').trim();
      if (!apolloId) throw new ToolError('INVALID_ARGUMENT', 'apollo_id is required.');
      return fromApi(await callApi('POST', `/api/jobs/${id}/leads/reveal`, { apollo_id: apolloId }));
    }
  },

  // ── Two-phase intake (optional — create_job usually makes this unnecessary) ─
  {
    name: 'prefetch_prospect',
    title: 'Look up a prospect',
    description:
      'Phase 1 of the manual intake flow: look up a prospect in GoHighLevel, resolve the owning rep, and search ' +
      'Fireflies and Zoom for their Call 1 transcript. Returns contact details, the resolved rep and ranked ' +
      'transcript candidates. Pass prefetch_id to keep polling one already started. ' +
      'May spend an Apollo people/match credit when GoHighLevel data is sparse. ' +
      'THIS IS THE RECOMMENDED FIRST STEP for a real create. Pick the Business Evaluation / Call 1 transcript from ' +
      'the candidates and pass its id, plus the resolved rep slug, into create_job — that is what stops the pipeline ' +
      'binding to the wrong meeting. ' +
      'NOTE: progress lives in memory on a single instance — it is lost on redeploy and expires after ~10 minutes, ' +
      'so do not leave a long gap between prefetch_prospect and create_job.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['confirm'],
      properties: {
        email:        { type: 'string', description: 'Prospect email. Required unless polling with prefetch_id.' },
        name:         { type: 'string' }, company: { type: 'string' },
        website:      { type: 'string' }, linkedin_url: { type: 'string' },
        prefetch_id:  { type: 'string', description: 'Continue polling an existing prefetch instead of starting one.' },
        wait_seconds: { type: 'integer', minimum: 5, maximum: 120, default: 45 },
        confirm: S.confirm
      }
    },
    async run(args) {
      needConfirm(args, 'This may spend an Apollo people/match credit.');
      let id = args.prefetch_id;
      if (!id) {
        const email = String(args.email || '').trim();
        if (!email.includes('@')) throw new ToolError('INVALID_ARGUMENT', 'email (or prefetch_id) is required.');
        const start = await callApi('POST', '/api/prefetch', {
          email, name: args.name, company: args.company, website: args.website, linkedin_url: args.linkedin_url
        });
        if (!start.ok) return fromApi(start);
        id = start.data && start.data.prefetch_id;
        if (!id) return failResult('BAD_RESPONSE', 'No prefetch_id returned.');
      }
      const r = await pollProgress('/api/prefetch', id, args.wait_seconds || 45);
      if (!r.ok) return fromApi(r);
      return okResult({ prefetch_id: id, ...r.data });
    }
  },
  {
    name: 'extract_brief',
    title: 'Extract brief from transcript',
    description:
      'Phase 2 of the manual intake flow: scrape the confirmed website and run Claude extraction against a chosen ' +
      'transcript, returning the structured brief for review before you commit it with create_job. ' +
      'Requires a prefetch_id from prefetch_prospect that is still live on this instance. Spends Claude tokens. ' +
      'Pass extract_id to keep polling one already started.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['confirm'],
      properties: {
        prefetch_id:       { type: 'string', description: 'From prefetch_prospect. Required unless polling with extract_id.' },
        transcript_id:     { type: ['string', 'null'], description: 'Chosen transcript, or null for "no transcript".' },
        transcript_source: { type: 'string', enum: ['fireflies', 'zoom'], default: 'fireflies' },
        website_url:       { type: 'string' },
        extract_id:        { type: 'string', description: 'Continue polling an existing extraction.' },
        wait_seconds:      { type: 'integer', minimum: 5, maximum: 120, default: 60 },
        confirm: S.confirm
      }
    },
    async run(args) {
      needConfirm(args, 'This spends Claude tokens on brief extraction.');
      let id = args.extract_id;
      if (!id) {
        if (!args.prefetch_id) throw new ToolError('INVALID_ARGUMENT', 'prefetch_id (or extract_id) is required.');
        const start = await callApi('POST', '/api/extract-brief', {
          prefetch_id:       args.prefetch_id,
          transcript_id:     args.transcript_id ?? null,
          transcript_source: args.transcript_source || 'fireflies',
          website_url:       args.website_url
        });
        if (!start.ok) return fromApi(start);
        id = start.data && start.data.extract_id;
        if (!id) return failResult('BAD_RESPONSE', 'No extract_id returned.');
      }
      const r = await pollProgress('/api/extract-brief', id, args.wait_seconds || 60);
      if (!r.ok) return fromApi(r);
      return okResult({ extract_id: id, ...r.data });
    }
  },

  // ── Destructive ────────────────────────────────────────────────────────────
  {
    name: 'delete_job',
    title: 'Delete job',
    description:
      'Permanently delete a job and all its tasks. There is no soft delete and no undo. ' +
      'Generated assets remain in storage but become unreachable through the portal. ' +
      'Requires confirm:true AND "Allow deleting jobs" enabled for this connector in Settings → Integrations.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', required: ['job_id', 'confirm'], properties: { job_id: S.jobId, confirm: S.confirm } },
    async run(args, cfg) {
      const id = jobId(args);
      if (!cfg || !cfg.allowDelete) {
        throw new ToolError('DELETE_DISABLED',
          `Deletion is not allowed for the "${(cfg && cfg.name) || 'current'}" connector. ` +
          'Turn on "Allow deleting jobs" for it in Deal Forge → Settings → Integrations.');
      }
      needConfirm(args, 'This permanently deletes the job and all its tasks. There is no undo.');
      return fromApi(await callApi('DELETE', `/api/jobs/${id}`));
    }
  }
];

// ── Lean profile ─────────────────────────────────────────────────────────────
// A connector set to "lean" in Settings → Integrations sees every tool, but
// with short guides: the tools a normal job needs (this map) keep a working
// description, the rest get one line (SHORT below), and tool_help returns any
// tool's full guide. The full list is ~35 KB of JSON (~9K tokens) and an agent
// re-sends it on every step. Gergo's rule: never take a tool away from the bot.
const LEAN = {
  build_job: {},
  wait_for_job: {},
  regenerate: {},
  edit_fields: {
    leanDescription:
      'Change any number of fields in one call: changes = {path: value}. Paths come from a wait_for_job "fix" or ' +
      '"look" item or from get_editable_fields, e.g. {"invite.a.title": "...", "deck.3.headline": "...", ' +
      '"override.roi_ltv": 48000, "brief.angle.pain": "...", "icp.apollo_titles": ["CFO"], "job.rep": "ryan"}. ' +
      'Instant, spends nothing. "rejected" says why a path failed; "next" says if a regenerate is needed.'
  },
  get_editable_fields: {
    leanDescription:
      'Every rep-editable field with its value and the path that edits it. Pass sections to read only what you ' +
      'need: ["invite"] is about 2 KB, everything about 11 KB.'
  },
  get_job: {
    leanDescription:
      'Compact view of one job: prospect, rep, each step\'s status, TAM and lead numbers, links. include adds ' +
      'heavy sections; ask only for the one you need.',
    leanInputSchema: {
      type: 'object', required: ['job_id'],
      properties: {
        job_id: { type: 'string' },
        include: { type: 'array', items: { type: 'string', enum: ['brief', 'icp', 'overrides', 'leads', 'webinar', 'deck', 'roi', 'brand', 'research', 'tam_breakdown', 'apollo_diagnostics'] } }
      }
    }
  },
  list_jobs: {
    leanDescription: 'Find jobs, newest first. query matches email, company or name.'
  },
  list_case_studies: {
    leanDescription:
      'Quantum Scaling\'s own case-study clients (never the prospect\'s). tab = only those cleared for that tab; ' +
      'job_id = the two picked automatically for a job. Put the ids in edit_fields case_studies.<surface>.'
  }
};
for (const t of TOOLS) if (LEAN[t.name]) Object.assign(t, { lean: true }, LEAN[t.name]);

// The rest of the tools stay on the lean list too, with one line each and only
// their required arguments. An agent can still call any of them; tool_help
// returns the full guide, and a call with a wrong or missing argument gets the
// full guide back in the error. Most of the ~35 KB a
// full tools/list costs is those long descriptions, re-sent on every step.
const SHORT = {
  get_job_status:             'Raw status of each pipeline step, for debugging. wait_for_job is the normal way to follow a job.',
  get_progress:               'Where a running job is, a sentence for the closer and the time left. wait_for_job does this and waits for you.',
  get_portal_links:           'Every link for a job: prospect_url (safe for the prospect), editor_url (rep only), ROI calculator and calendar.',
  list_sales_reps:            'Sales reps and their slugs (what build_job rep and edit_fields job.rep take).',
  worker_status:              'Health of the pipeline worker. Check it if jobs sit in pending.',
  create_job:                 'Create a job with full control over every input. build_job is the normal way: it reuses jobs and finds the call for you.',
  assign_rep:                 'Set or clear the rep on a job. edit_fields job.rep does the same.',
  update_brief:               'Older brief editor. edit_fields brief.<section>.<field> does the same in the same call as other edits.',
  update_icp:                 'Older Apollo filter editor. edit_fields icp.<filter> does the same.',
  set_overrides:              'Older rep override editor. edit_fields override.<key> does the same.',
  tweak_webinar_deck:         'Rewrite deck slides from a plain-English instruction (spends Claude tokens). For exact wording use edit_fields deck.N.headline.',
  set_case_studies:           'Choose which QS case studies a tab shows: ids from list_case_studies, "none" or "auto". edit_fields case_studies.<surface> does the same.',
  start_or_continue_pipeline: 'Rebuild brand, host research, invite copy and the calendar page. Same as regenerate what "everything".',
  rerun_apollo:               'Re-run the Apollo lead search with the current filters. Same as regenerate what "leads".',
  rerun_tam:                  'Re-size the market (TAM). Same as regenerate what "tam".',
  regenerate_webinar_titles:  'Rewrite the three invite variants. Same as regenerate what "invite_copy".',
  rescan_brand_colors:        'Re-scrape the logo and colours from the website. Same as regenerate what "brand".',
  reveal_lead:                'Reveal one lead\'s name, work email and company details (one Apollo credit; free if already revealed).',
  prefetch_prospect:          'Manual intake step 1: look up a prospect in GoHighLevel and rank their call recordings. build_job does this for you.',
  extract_brief:              'Manual intake step 2: build a brief from a chosen recording for review before create_job.',
  delete_job:                 'Permanently delete a job. No undo; only if this connector is allowed to delete.'
};

/** Argument names, types, enums and nesting, without the prose. */
function compactSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  if (schema.type) out.type = schema.type;
  if (schema.enum) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;
  if (schema.items) out.items = compactSchema(schema.items);
  if (schema.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = compactSchema(v);
  }
  return out;
}

for (const t of TOOLS) {
  if (t.lean) continue;
  t.leanDescription = SHORT[t.name] || String(t.description).split(/(?<=\.)\s/)[0];
  // Only the required arguments; the optional ones come from tool_help (or back
  // in the error if a call gets them wrong).
  const full = compactSchema(t.inputSchema) || { type: 'object' };
  const req = full.required || [];
  t.leanInputSchema = { type: 'object', required: req.length ? req : undefined,
    properties: Object.fromEntries(req.filter(k => full.properties && full.properties[k]).map(k => [k, full.properties[k]])),
    additionalProperties: true };
}

// Full guide on demand. Listed on every profile; on lean it is how an agent
// reads the long description of a tool it rarely uses.
TOOLS.push({
  name: 'tool_help',
  title: 'Full guide for a tool',
  description: 'The full description and arguments of one or more tools. Use it before a tool you have not used in this conversation, when its one-line summary is not enough.',
  lean: true,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: 'object', required: ['names'],
    properties: { names: { type: 'array', items: { type: 'string' }, description: 'Tool names.' } }
  },
  async run(args) {
    const names = Array.isArray(args.names) ? args.names : [];
    if (!names.length) throw new ToolError('INVALID_ARGUMENT', 'names must list at least one tool.');
    return okResult({ tools: names.map(n => {
      const t = TOOLS_BY_NAME.get(String(n));
      return t ? fullGuide(t) : { name: n, error: 'No such tool.' };
    }) });
  }
});

function fullGuide(t) {
  return { name: t.name, description: t.description, inputSchema: t.inputSchema,
           needs_confirm: !!(t.inputSchema && (t.inputSchema.required || []).includes('confirm')) || undefined };
}

const LEAN_INSTRUCTIONS =
  'Deal Forge builds a prospect\'s sales assets after their first call. For a prospect: build_job with their ' +
  'email (it reuses the job the nightly run made, or builds one), then wait_for_job, which waits on the server ' +
  'and returns the links and a QA list. If "fix" has items, correct them with ONE edit_fields call. Send the ' +
  'closer prospect_url (safe for the prospect) or editor_url (rep only). Don\'t poll, re-read the job or open ' +
  'the page in a browser: wait_for_job already checked it. After a tool answer, keep only the job id, what ' +
  'changed and the links. Tools that spend credits need confirm:true. Every other tool is listed with a ' +
  'one-line summary; call tool_help with its name for the full guide before using one you are unsure of.';

// Poll interval inside wait_for_job: loopback calls, so cheap; no model step.
const WAIT_POLL_MS = 5000;
const REGEN_SETTLE_MS = 750;

const TOOLS_BY_NAME = new Map(TOOLS.map(t => [t.name, t]));

// ── Minimal argument validation ──────────────────────────────────────────────
// Enough to give a useful message instead of a confusing downstream 400.

function validateArgs(tool, args) {
  const schema = tool.inputSchema || {};
  const props  = schema.properties || {};
  for (const req of schema.required || []) {
    if (args[req] === undefined || args[req] === null) {
      if (req === 'confirm') continue;   // needConfirm produces a better message
      throw new ToolError('INVALID_ARGUMENT', `Missing required argument: ${req}`);
    }
  }
  for (const [k, v] of Object.entries(args)) {
    const spec = props[k];
    if (!spec) throw new ToolError('INVALID_ARGUMENT', `Unknown argument: ${k}. Allowed: ${Object.keys(props).join(', ') || '(none)'}`);
    if (v === null || v === undefined) continue;
    const types = Array.isArray(spec.type) ? spec.type : [spec.type];
    const actual = Array.isArray(v) ? 'array' : typeof v;
    const matches = types.some(t =>
      t === undefined || t === 'null' ||
      (t === 'integer' && actual === 'number' && Number.isInteger(v)) ||
      (t === 'number'  && actual === 'number') ||
      (t === 'array'   && actual === 'array')  ||
      (t === 'object'  && actual === 'object' && !Array.isArray(v)) ||
      t === actual);
    if (!matches) throw new ToolError('INVALID_ARGUMENT', `Argument "${k}" must be ${types.join(' or ')}, got ${actual}.`);
    if (spec.enum && !spec.enum.includes(v)) {
      throw new ToolError('INVALID_ARGUMENT', `Argument "${k}" must be one of: ${spec.enum.join(', ')}. Got: ${v}`);
    }
  }
}

// ── JSON-RPC dispatch ────────────────────────────────────────────────────────

const rpcOk    = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// Every tool stays callable on every profile — the lean profile only shortens
// what tools/list advertises, it is not a permission. An agent that remembers an
// old tool name keeps working.
async function callTool(name, rawArgs, cfg) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) {
    return { rpcError: [-32602, `Unknown tool: ${name}. Call tools/list for the available tools.`] };
  }
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  const started = Date.now();
  let result, outcome;
  try {
    validateArgs(tool, args);
    result = await tool.run(args, cfg);
    outcome = { ok: !result.isError };
  } catch (e) {
    const code = e instanceof ToolError ? e.code : 'INTERNAL_ERROR';
    if (!(e instanceof ToolError)) console.error(`[mcp] tool ${name} threw:`, e);
    // On lean the agent only saw a one-line summary, so a wrong call gets the
    // full guide back: it can fix the call without a separate tool_help step.
    const help = code === 'INVALID_ARGUMENT' && cfg && cfg.toolProfile === 'lean' && tool.leanDescription !== undefined
      ? { help: fullGuide(tool) } : undefined;
    result = failResult(code, e.message, help);
    outcome = { ok: false, code };
  }
  const ms = Date.now() - started;
  audit(name, args, outcome, ms, cfg);
  const text = (result.content || []).map(c => c.text || '').join('');
  if (!outcome.code && result.isError) {
    const m = /"code":"([A-Z_]+)"/.exec(text);
    if (m) outcome.code = m[1];
  }
  // The job a call was about: its argument, or the one a build created.
  let job = UUID_RE.test(String(args.job_id || '').trim()) ? String(args.job_id).trim() : null;
  if (!job) { const m = /"job_id":"([0-9a-f-]{36})"/i.exec(text); if (m) job = m[1]; }
  logCall(cfg, {
    method: 'tools/call', tool: name, job_id: job, ok: outcome.ok, error_code: outcome.code || null,
    arg_keys: Object.keys(args).join(',').slice(0, 300) || null,
    args_bytes: Buffer.byteLength(JSON.stringify(args)), result_bytes: Buffer.byteLength(text), duration_ms: ms
  });
  return { result };
}

function logCall(cfg, row) {
  if (!_logCall) return;
  try {
    _logCall({
      connector_id: cfg && cfg.id != null ? cfg.id : null,
      connector_name: (cfg && cfg.name) || '',
      tool_profile: (cfg && cfg.toolProfile) || 'full',
      tool: null, job_id: null, ok: true, error_code: null, arg_keys: null,
      args_bytes: 0, result_bytes: 0, duration_ms: 0,
      ...row
    });
  } catch (e) { /* logging must never break a call */ }
}

/** The tools a connector sees, shaped for tools/list. */
function listedTools(profile) {
  const lean = profile === 'lean';
  return TOOLS.map(t => ({
    name: t.name, title: t.title,
    description: lean && t.leanDescription ? t.leanDescription : t.description,
    inputSchema: lean && t.leanInputSchema ? t.leanInputSchema : t.inputSchema,
    // xAI shows no approval prompt, so on lean only the destructive flag is kept.
    annotations: lean ? (t.annotations && t.annotations.destructiveHint ? { destructiveHint: true } : undefined) : t.annotations
  }));
}

async function dispatch(msg, cfg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request');
  }
  const { method, id } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case 'initialize': {
      const asked = msg.params && msg.params.protocolVersion;
      // Spec puts the decision on the client: if we don't speak their version,
      // answer with ours rather than erroring.
      const version = PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL;
      return rpcOk(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: 'deal-forge',
          version: process.env.RENDER_GIT_COMMIT ? String(process.env.RENDER_GIT_COMMIT).slice(0, 7) : 'dev'
        },
        instructions: cfg && cfg.toolProfile === 'lean' ? LEAN_INSTRUCTIONS :
          'Deal Forge sales-asset pipeline. Start with list_jobs or get_job. To change anything a rep can change ' +
          '(invite titles, webinar title, deck slides, TAM, ROI inputs, brief fields, case studies, V1/V2), call ' +
          'get_editable_fields once, then edit_fields with every change in one call — no copy-paste. ' +
          'While a job builds or copy regenerates, keep the closer posted with get_progress (send its ' +
          'message_for_rep; wait next_check_in_seconds between checks). ' +
          'To get a job for a prospect, call build_job with their email: it reuses the job the nightly run already ' +
          'made, or finds their Call 1 and builds one. Then wait_for_job, which waits on the server and returns the ' +
          'links plus a QA list of what to fix (each with its edit_fields path). Fix those with one edit_fields call. ' +
          'Use get_portal_links to get the prospect-facing link to share with a customer (prospect_url) versus the ' +
          'rep editor link (editor_url). Tools that spend Apollo credits or Claude tokens, or that discard existing ' +
          'output, require confirm:true.'
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/progress':
      return null;
    case 'ping':
      return isNotification ? null : rpcOk(id, {});
    case 'tools/list': {
      const out = rpcOk(id, { tools: listedTools(cfg && cfg.toolProfile) });
      logCall(cfg, { method: 'tools/list', result_bytes: Buffer.byteLength(JSON.stringify(out.result)) });
      return out;
    }
    case 'tools/call': {
      const params = msg.params || {};
      const outcome = await callTool(params.name, params.arguments, cfg);
      if (outcome.rpcError) return rpcError(id, outcome.rpcError[0], outcome.rpcError[1]);
      return rpcOk(id, outcome.result);
    }
    // Not declared in capabilities, but sloppy clients probe anyway; empty
    // lists are cheaper than a -32601 they may treat as fatal.
    case 'resources/list':           return rpcOk(id, { resources: [] });
    case 'resources/templates/list': return rpcOk(id, { resourceTemplates: [] });
    case 'prompts/list':             return rpcOk(id, { prompts: [] });
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * @param   {import('http').IncomingMessage} req
 * @param   {import('http').ServerResponse}  res
 * @param   {string} urlPath  request path with the query string already stripped
 * @returns {Promise<boolean>} true iff this module owned and finished the request
 */
async function handle(req, res, urlPath) {
  if (urlPath !== MCP_PATH && urlPath !== MCP_PATH + '/') return false;

  if (req.method === 'OPTIONS') {
    mcpCors(res, req.headers.origin);
    res.writeHead(204); res.end();
    return true;
  }

  // Auth before the body is read, so a rejected request never buffers a payload.
  const cfg = await requireBearer(req, res);
  if (!cfg) return true;

  if (req.method !== 'POST') {
    // Spec-legal: the server MAY answer 405 to indicate it offers no SSE stream
    // at this endpoint. We are stateless, so there is nothing to stream.
    mcpCors(res, req.headers.origin);
    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST, OPTIONS' });
    res.end(JSON.stringify(rpcError(null, -32000, 'Method not allowed. This server is stateless — use POST.')));
    return true;
  }

  let msg;
  try {
    msg = await readJson(req);
  } catch (e) {
    respond(req, res, 400, rpcError(null, -32700, `Parse error: ${e.message}`));
    return true;
  }

  try {
    const batch   = Array.isArray(msg) ? msg : [msg];
    const results = [];
    for (const m of batch) {
      const out = await dispatch(m, cfg);
      if (out) results.push(out);
    }
    // All-notification batch: nothing to send back.
    if (!results.length) { respond(req, res, 202, null); return true; }
    respond(req, res, 200, Array.isArray(msg) ? results : results[0]);
  } catch (e) {
    console.error('[mcp] dispatch failed:', e);
    respond(req, res, 500, rpcError(null, -32603, `Internal error: ${e.message}`));
  }
  return true;
}

module.exports = { handle, configure, invalidateConfigCache, MCP_PATH, TOOLS };
