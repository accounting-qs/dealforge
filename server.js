'use strict';
// Load .env file first — must be before ANY process.env reads
require('dotenv').config({ path: require('path').join(__dirname, '.env') });

const http    = require('http');
const https   = require('https');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const sharp = require('sharp');
const { Readable } = require('stream');
// Remote MCP server (Streamable HTTP) — lets an external agent do what a rep can
// do in the UI. Self-contained: no dependencies, imports nothing from this file,
// and reaches the API over loopback. Must load after dotenv.config() above,
// since it reads DEALFORGE_MCP_TOKEN at require time.
const mcp = require('./mcp-server');
// Airtable → Supabase mirror of the case-study library. Self-contained; gets its
// database + storage access injected below, once those helpers are defined.
const airtable = require('./airtable-sync');

// ── Anthropic transport shim ─────────────────────────────────────────────────
// Node 26's built-in fetch (undici) drops the connection to api.anthropic.com
// with "Premature close" on essentially every request, while Node's native
// https — the same transport our Supabase/GHL/Fireflies/Zoom calls use — works
// fine (verified via /api/admin/claude-ping: rawHttps → 200, undici → Premature
// close). So we hand the Anthropic SDK a fetch implementation backed by native
// https. Forces identity encoding (native https won't auto-gunzip).
function anthropicNativeFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(typeof url === 'string' ? url : (url && url.url) || String(url)); }
    catch (e) { return reject(e); }
    const headers = {};
    const h = init.headers;
    if (h) {
      if (typeof h.forEach === 'function') h.forEach((v, k) => { headers[k] = v; });
      else for (const k of Object.keys(h)) headers[k] = h[k];
    }
    delete headers['accept-encoding']; delete headers['Accept-Encoding'];
    headers['accept-encoding'] = 'identity';

    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: (init.method || 'GET').toUpperCase(),
      headers
    }, (res) => {
      const respHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) v.forEach(x => respHeaders.append(k, x));
        else if (v != null) respHeaders.set(k, String(v));
      }
      resolve(new Response(Readable.toWeb(res), {
        status: res.statusCode,
        statusText: res.statusMessage || '',
        headers: respHeaders
      }));
    });
    req.on('error', reject);
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) { req.destroy(); return reject(new DOMException('The operation was aborted.', 'AbortError')); }
      signal.addEventListener('abort', () => req.destroy(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
    }
    if (init.body != null) req.write(typeof init.body === 'string' ? init.body : Buffer.from(init.body));
    req.end();
  });
}
function makeAnthropic() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, fetch: anthropicNativeFetch });
}

const PORT = process.env.PORT || 3000;
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.jpg': 'image/jpeg' };

// ── Worker version beacon ────────────────────────────────────────────────────
// BUILD_SHA identifies which deploy a worker process is running. Render injects
// RENDER_GIT_COMMIT automatically; locally it falls back to 'local'. Every task
// claim is stamped with this (tasks.worker_version) and each worker upserts a
// heartbeat, so a stale/duplicate worker from an old deploy can't silently keep
// processing jobs without showing up in /api/admin/worker-status.
const BUILD_SHA    = (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7);
const SERVICE_NAME = process.env.RENDER_SERVICE_NAME || 'local';
const INSTANCE_ID  = process.env.RENDER_INSTANCE_ID || `${require('os').hostname()}:${process.pid}`;

// ── Ephemeral progress jobs (prefetch + extract-brief) ───────────────────────
// In-memory only. Reps poll GET /api/<kind>/:id while a background async block
// pushes progress updates via setProgress(). Mirrors the rerun-apollo pattern
// but skips the Supabase round-trip per tick — the data is ephemeral, lives
// for ~10 minutes, and rebuilding the work on a server restart is fine: the
// client just retries from the New Job UI.
const _progressJobs = new Map(); // id → { kind, progress, step, status, result, error, updated_at }
const PROGRESS_TTL_MS = 10 * 60 * 1000;
function newProgressJob(kind) {
  const id = crypto.randomUUID();
  _progressJobs.set(id, { kind, progress: 0, step: 'Starting…', status: 'running', updated_at: Date.now() });
  persistProgress(id, { force: true });   // fire and forget; memory already answers
  return id;
}
function setProgress(id, patch) {
  const cur = _progressJobs.get(id);
  if (!cur) return;
  _progressJobs.set(id, { ...cur, ...patch, updated_at: Date.now() });
  persistProgress(id);
}
function getProgress(id) { return _progressJobs.get(id) || null; }

// ── Durability ───────────────────────────────────────────────────────────────
// The Map above is a write-through cache, not the record. It was the record,
// and that broke agents: an MCP client would prefetch, Render would redeploy,
// and the follow-up call got a permanent 404 with no way to recover. A rep has
// a retry button; an agent does not.
//
// Writes are throttled because setProgress is called on every step of a long
// pipeline and the client polls every second or two — a row write per tick
// would be pure waste. Terminal states always flush immediately, since that is
// the write a poller is actually waiting for.

const PROGRESS_WRITE_GAP_MS = 700;
const _progressLastWrite = new Map();   // id → ms
// Writes for one id are chained rather than fired in parallel. Each write sends
// the WHOLE record, so two overlapping writes are last-one-lands rather than a
// merge — and the terminal setProgress fires microseconds before the _extras
// flush. Unchained, the earlier write (no extras yet) could land second and
// erase the candidate cache. That is exactly what happened in production while
// the local run got lucky on ordering.
const _progressWriteChain = new Map();  // id → Promise

// _extras carries a Map (candidatesById). JSON.stringify turns a Map into {},
// which would silently drop every transcript candidate and leave extract-brief
// with nothing to bind to. Convert both ways explicitly.
function _serialiseExtras(extras) {
  if (!extras || typeof extras !== 'object') return null;
  const out = { ...extras };
  if (extras.candidatesById instanceof Map) out.candidatesById = Object.fromEntries(extras.candidatesById);
  return out;
}
function _reviveExtras(extras) {
  if (!extras || typeof extras !== 'object') return extras || null;
  const out = { ...extras };
  if (out.candidatesById && !(out.candidatesById instanceof Map)) out.candidatesById = new Map(Object.entries(out.candidatesById));
  return out;
}

function persistProgress(id, opts) {
  const prev = _progressWriteChain.get(id) || Promise.resolve();
  const next = prev.then(() => _persistProgressNow(id, opts)).catch(() => {});
  _progressWriteChain.set(id, next);
  return next;
}

async function _persistProgressNow(id, { force = false } = {}) {
  if (!USE_SUPABASE) return;
  const j = _progressJobs.get(id);
  if (!j) return;
  const terminal = j.status && j.status !== 'running';
  const now = Date.now();
  if (!force && !terminal && now - (_progressLastWrite.get(id) || 0) < PROGRESS_WRITE_GAP_MS) return;
  _progressLastWrite.set(id, now);
  try {
    await supabaseRequest('POST', '/rest/v1/progress_jobs?on_conflict=id', {
      id,
      kind:       j.kind || 'unknown',
      status:     j.status || 'running',
      progress:   Math.round(Number(j.progress) || 0),
      step:       j.step || null,
      result:     j.result || null,
      extras:     _serialiseExtras(j._extras),
      error:      j.error || null,
      error_kind: j.error_kind || null,
      updated_at: new Date().toISOString()
    }, { 'Prefer': 'resolution=merge-duplicates,return=minimal' });
  } catch (e) {
    // Never fail the pipeline over progress bookkeeping — the in-memory copy
    // still serves this instance.
    console.warn(`[progress] could not persist ${id}: ${e.message}`);
  }
}

/**
 * Memory first, database second. Rehydrates into memory so a poll that lands on
 * a fresh instance is only slow once.
 */
async function getProgressAsync(id) {
  const hit = _progressJobs.get(id);
  if (hit) return hit;
  if (!USE_SUPABASE) return null;
  try {
    const r = await supabaseRequest('GET', `/rest/v1/progress_jobs?id=eq.${encodeURIComponent(id)}&limit=1`);
    const row = Array.isArray(r.body) ? r.body[0] : null;
    if (!row) return null;
    const revived = {
      kind: row.kind, status: row.status, progress: row.progress, step: row.step,
      result: row.result || undefined, error: row.error || undefined,
      error_kind: row.error_kind || undefined,
      _extras: _reviveExtras(row.extras),
      updated_at: new Date(row.updated_at).getTime() || Date.now()
    };
    _progressJobs.set(id, revived);
    return revived;
  } catch (e) {
    console.warn(`[progress] could not load ${id}: ${e.message}`);
    return null;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, j] of _progressJobs) {
    if (j.status !== 'running' && now - j.updated_at > PROGRESS_TTL_MS) {
      _progressJobs.delete(id);
      _progressLastWrite.delete(id);
      _progressWriteChain.delete(id);
    }
  }
}, 60 * 1000).unref();

// Rows outlive the in-memory copy on purpose so a redeploy mid-prefetch is
// recoverable, but they are not permanent. Sweep hourly.
setInterval(() => {
  if (!USE_SUPABASE) return;
  const cutoff = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
  supabaseRequest('DELETE', `/rest/v1/progress_jobs?updated_at=lt.${encodeURIComponent(cutoff)}`, null,
    { 'Prefer': 'return=minimal' }).catch(() => {});
}, 60 * 60 * 1000).unref();

// ── Prompt templates — loaded from files at startup ───────────────────────────
const PROMPTS_DIR   = path.join(__dirname, 'prompts');
const TEMPLATES_DIR = path.join(__dirname, 'templates');
let WEBINAR_SYSTEM_TEMPLATE = '';
let WEBINAR_USER_TEMPLATE   = '';
let WEBINAR_FALLBACK_FORMAT = '';
let ROI_MODEL_TEMPLATE      = '';
let CALENDAR_VISUAL_TEMPLATE = '';
try {
  WEBINAR_SYSTEM_TEMPLATE  = fs.readFileSync(path.join(PROMPTS_DIR,   'webinar_titles_system.txt'), 'utf8');
  WEBINAR_USER_TEMPLATE    = fs.readFileSync(path.join(PROMPTS_DIR,   'webinar_titles_user.txt'),   'utf8');
  WEBINAR_FALLBACK_FORMAT  = fs.readFileSync(path.join(PROMPTS_DIR,   'webinar_titles_fallback_format.txt'), 'utf8');
  console.log('[Prompts] Loaded webinar title templates');
} catch(e) { console.warn('[Prompts] Could not load webinar templates:', e.message); }
let TAM_RESEARCH_SYSTEM = '';
try {
  TAM_RESEARCH_SYSTEM = fs.readFileSync(path.join(PROMPTS_DIR, 'tam_research_system.txt'), 'utf8');
} catch(e) { console.warn('[Prompts] Could not load tam_research_system.txt:', e.message); }
try {
  ROI_MODEL_TEMPLATE       = fs.readFileSync(path.join(TEMPLATES_DIR, 'roi_model.html'),       'utf8');
  CALENDAR_VISUAL_TEMPLATE = fs.readFileSync(path.join(TEMPLATES_DIR, 'calendar_visual.html'), 'utf8');
  console.log('[Templates] Loaded roi_model, calendar_visual');
} catch(e) { console.warn('[Templates] Could not load HTML templates:', e.message); }

// Lazy template loader. If the startup read above failed for any reason
// (transient FS issue during deploy, partial container state, etc.) the cached
// template stays as empty string and every task that uses it dies with
// "template not loaded". This helper re-reads from disk at task time so the
// pipeline self-heals on the next worker tick instead of needing a redeploy.
function ensureTemplate(filename) {
  try {
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, filename), 'utf8');
    console.log(`[Templates] Lazy-loaded ${filename} (${content.length} chars)`);
    return content;
  } catch (e) {
    console.warn(`[Templates] Lazy-load failed for ${filename}: ${e.message}`);
    return '';
  }
}

function interpolate(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null) ? vars[k] : '');
}

// Robustly extract a JSON object from an LLM response. Handles three failure
// modes we've seen in prod: (1) Claude wraps the JSON in a markdown code fence,
// (2) Claude appends a sentence with curly braces after the JSON (breaks the
// greedy /\{[\s\S]*\}/ regex), (3) Claude prefixes a "Here is the JSON:" line.
//
// Returns the parsed object or null. Never throws.
function extractJsonObject(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  // Strip ```json ... ``` or ``` ... ``` fences
  const fenced = s.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i);
  if (fenced) s = fenced[1].trim();
  // Direct parse
  try { return JSON.parse(s); } catch (_) { /* fall through */ }
  // Brace-balanced extraction: find first `{`, walk forward respecting strings
  // and escapes, return when we hit the matching `}` at depth 0.
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inString = false, escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        const block = s.slice(start, i + 1);
        try { return JSON.parse(block); } catch (_) { return null; }
      }
    }
  }
  return null;
}

// ── Supabase REST helper ───────────────────────────────────────────────────────
const SUPABASE_URL        = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const USE_SUPABASE        = !!(SUPABASE_URL && SUPABASE_SERVICE_KEY);

// Sales-assets schema profile header (PostgREST non-public schema routing)
function schemaHeaders(method) {
  return method === 'GET' || method === 'HEAD'
    ? { 'Accept-Profile': 'sales_assets' }
    : { 'Content-Profile': 'sales_assets' };
}

async function supabaseRequest(method, urlPath, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url     = new URL(SUPABASE_URL + urlPath);
    const payload = body ? JSON.stringify(body) : null;
    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method,
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': 'application/json',
        ...schemaHeaders(method),
        ...extraHeaders
      }
    };
    if (payload) options.headers['Content-Length'] = Buffer.byteLength(payload);
    const req = https.request(options, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
        catch(e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ── MCP connectors (Settings → Integrations) ─────────────────────────────────
// One row per connected agent in sales_assets.mcp_connectors, each with its own
// name, token and permissions, so revoking one bot leaves the others alone.
// Only sha256(token) is stored — every /api/* route here is unauthenticated, so
// a plaintext column would be world-readable and would make the bearer check on
// /mcp pointless. The token is returned exactly once, at create or rotate.

async function listMcpConnectors() {
  const r = await supabaseRequest('GET', '/rest/v1/mcp_connectors?order=created_at.asc');
  return Array.isArray(r.body) ? r.body : [];
}

async function getMcpConnector(id) {
  const r = await supabaseRequest('GET', `/rest/v1/mcp_connectors?id=eq.${encodeURIComponent(id)}&limit=1`);
  return (Array.isArray(r.body) ? r.body[0] : null) || null;
}

/** Mints a token and returns it in the clear — the only place that ever happens. */
function mintMcpToken() {
  // df_mcp_ makes the token recognisable in logs and to secret scanners;
  // 24 random bytes is 192 bits of entropy.
  const token = 'df_mcp_' + crypto.randomBytes(24).toString('hex');
  return {
    token,
    token_hash:   crypto.createHash('sha256').update(token, 'utf8').digest('hex'),
    token_prefix: token.slice(0, 14)
  };
}

// ── MCP call log (sales_assets.mcp_calls) ────────────────────────────────────
// One row per MCP call: which bot, which tool, which job, how long, and how many
// bytes went in and out. Bytes out land in the bot's context on every later
// step, so they are the number to watch when Grokbot's usage climbs. Writes are
// fire-and-forget and never slow or fail a call. Until the migration
// (20261210_mcp_usage.sql) is applied the insert fails; we then stop trying for
// 10 minutes instead of logging a warning per call.
let _mcpLogPausedUntil = 0;
let _mcpLogLastPrune = 0;
const MCP_LOG_KEEP_DAYS = 90;
function logMcpCall(row) {
  if (!USE_SUPABASE || Date.now() < _mcpLogPausedUntil) return;
  supabaseRequest('POST', '/rest/v1/mcp_calls', row, { 'Prefer': 'return=minimal' })
    .then(r => {
      if (r.status >= 400) {
        _mcpLogPausedUntil = Date.now() + 10 * 60 * 1000;
        console.warn(`[mcp] call log unavailable (${r.status}); is migration 20261210_mcp_usage.sql applied? Retrying in 10 min.`);
      }
    })
    .catch(e => { _mcpLogPausedUntil = Date.now() + 10 * 60 * 1000; console.warn('[mcp] call log write failed:', e.message); });
  // Prune at most once a day.
  if (Date.now() - _mcpLogLastPrune > 24 * 3600 * 1000) {
    _mcpLogLastPrune = Date.now();
    const cutoff = new Date(Date.now() - MCP_LOG_KEEP_DAYS * 24 * 3600 * 1000).toISOString();
    supabaseRequest('DELETE', `/rest/v1/mcp_calls?created_at=lt.${encodeURIComponent(cutoff)}`, null, { 'Prefer': 'return=minimal' })
      .catch(() => {});
  }
}

/** Totals for GET /api/admin/mcp-usage. Pure, so it can be tested on its own. */
function summariseMcpCalls(rows) {
  const calls = rows.filter(x => x.method === 'tools/call');
  const kb = n => Math.round((n || 0) / 102.4) / 10;
  const group = (list, keyOf) => {
    const m = new Map();
    for (const x of list) {
      const k = keyOf(x) || '-';
      const g = m.get(k) || { calls: 0, errors: 0, result_bytes: 0, ms: 0 };
      g.calls++; if (!x.ok) g.errors++; g.result_bytes += x.result_bytes || 0; g.ms += x.duration_ms || 0;
      m.set(k, g);
    }
    return [...m.entries()].map(([k, g]) => ({
      key: k, calls: g.calls, errors: g.errors,
      result_kb: kb(g.result_bytes), avg_result_kb: kb(g.result_bytes / g.calls), avg_ms: Math.round(g.ms / g.calls)
    })).sort((a, b) => b.calls - a.calls);
  };
  const perJob = group(calls.filter(x => x.job_id), x => x.job_id);
  const counts = perJob.map(j => j.calls).sort((a, b) => a - b);
  const median = counts.length ? counts[Math.floor(counts.length / 2)] : null;
  return {
    totals: {
      tool_calls: calls.length,
      tool_lists: rows.filter(x => x.method === 'tools/list').length,
      errors: calls.filter(x => !x.ok).length,
      result_kb: kb(calls.reduce((s, x) => s + (x.result_bytes || 0), 0)),
      jobs_touched: perJob.length,
      median_calls_per_job: median
    },
    by_tool: group(calls, x => x.tool),
    by_connector: group(calls, x => `${x.connector_name || '-'} (${x.tool_profile || 'full'})`),
    busiest_jobs: perJob.slice(0, 10)
  };
}

// Let the MCP module read the connectors without importing anything from here.
mcp.configure({
  loadConfig: listMcpConnectors,
  touchLastUsed: async (id) => {
    await supabaseRequest('PATCH', `/rest/v1/mcp_connectors?id=eq.${encodeURIComponent(id)}`,
      { last_used_at: new Date().toISOString() }, { 'Prefer': 'return=minimal' });
  },
  logCall: logMcpCall
});

/** Strips the hash before anything reaches the browser. */
function publicConnector(row) {
  return {
    id:           row.id,
    name:         row.name,
    token_prefix: row.token_prefix || '',
    enabled:      !!row.enabled,
    allow_delete: !!row.allow_delete,
    // Absent until migration 20261210_mcp_usage.sql — every connector was 'full'.
    tool_profile: row.tool_profile === 'lean' ? 'lean' : 'full',
    tool_profile_supported: Object.prototype.hasOwnProperty.call(row, 'tool_profile'),
    last_used_at: row.last_used_at || null,
    rotated_at:   row.rotated_at || null,
    created_at:   row.created_at || null
  };
}

/** Public origin of this deployment, derived from the request behind Render's proxy. */
function publicOrigin(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return process.env.PUBLIC_BASE_URL || '';
  // Render terminates TLS and sets x-forwarded-proto. Without it, assume https
  // unless this is obviously a local dev instance.
  const fwd   = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
  const proto = fwd || (local ? 'http' : 'https');
  return `${proto}://${host}`;
}

// ── Copy Brain — DB-backed copywriting principles + business context + format rules ──
// Consumed by generateWebinarTitles to fill the {{business_context_block}},
// {{format_rules_block}}, {{principles_block}} placeholders in the system prompt.
// Falls back to the file-based WEBINAR_FALLBACK_FORMAT if DB config is empty.
// Tiny HTML → markdown converter. Calendar Examples come from a contenteditable
// WYSIWYG editor that emits HTML; we strip it to clean markdown so Claude sees
// natural prompt text rather than raw <p>/<strong>/<ul> tags. Only handles the
// tags the editor produces — not a general-purpose converter.
function htmlToMarkdown(html) {
  if (!html) return '';
  let md = String(html);
  // Headers
  md = md.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n# $1\n');
  md = md.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '\n## $1\n');
  md = md.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '\n### $1\n');
  // Lists — handle ul + ol separately so numbering survives
  md = md.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, function(_, inner) {
    return '\n' + inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n');
  });
  md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, function(_, inner) {
    let i = 0;
    return '\n' + inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, function(_, item) { i++; return i + '. ' + item + '\n'; });
  });
  // Bold + italic
  md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, '**$2**');
  md = md.replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, '*$2*');
  // Paragraphs and line breaks
  md = md.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, '$1\n\n');
  md = md.replace(/<br\s*\/?>/gi, '\n');
  md = md.replace(/<div[^>]*>/gi, '\n').replace(/<\/div>/gi, '');
  // Strip any remaining tags
  md = md.replace(/<[^>]+>/g, '');
  // Decode entities
  md = md.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
         .replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  // Cleanup
  md = md.replace(/\n{3,}/g, '\n\n').trim();
  return md;
}

// Parse a stored Calendar Example body (rich-text HTML or markdown) into the
// 12-field webinar_titles variant schema. The settings UI stores each example
// as a single Title + Description blob; this recovers the structure at
// prompt-build time so Claude sees demonstrations in the SAME shape it must
// produce. Demonstrations dominate over instructions, so rendering examples
// in the old shape (Title + Description blob) was teaching Claude to ignore
// the 12-field schema. Returns null fields where the example doesn't carry
// content for that slot (e.g. for_line — examples don't include one).
function parseExampleDescription(rawDesc) {
  if (!rawDesc) return null;
  const md = /<[a-z][^>]*>/i.test(rawDesc) ? htmlToMarkdown(rawDesc) : String(rawDesc);
  const paragraphs = md.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  if (!paragraphs.length) return null;

  const out = {
    conditional_opener: null, proof_story: null, contrast_frame: null,
    session_promise: null, rsvp_block: null, bullets: [],
    reframe_line: null, urgency_close: null, ps_replay: null, for_line: null,
  };

  const bulletRe = /^[\u{1F4A5}\u{1F680}]/u;          // 💥 or 🚀 prefix
  const dontApostrophe = /(don['’]t|do not)/i;
  for (const para of paragraphs) {
    if (bulletRe.test(para)) {
      const lines = para.split(/\n/).map(l => l.trim()).filter(l => bulletRe.test(l));
      out.bullets.push(...lines);
      continue;
    }
    if (/^you['’]?ll discover how to:?\s*$/i.test(para)) continue;
    if (/^P\.?\s*S\.?\b/i.test(para))                                 { out.ps_replay      = para; continue; }
    if (/^Click\s*[""'"“”]?\s*YES/i.test(para))             { out.rsvp_block     = para; continue; }
    if (/^Instead of\b/i.test(para))                                  { out.contrast_frame = para; continue; }
    if (/^In this session\b/i.test(para))                             { out.session_promise= para; continue; }
    if (/^Most\b/i.test(para) && dontApostrophe.test(para) && /\bhave\b/i.test(para)) { out.reframe_line = para; continue; }
    // urgency_close anchor: must combine "aren't" with a comparative-winning
    // verb (winning / growing fastest / leading). Without the winning-verb
    // requirement, openers that start "The best X aren't losing to Y" (which
    // is a contrast-style opener, not an urgency close) get misclassified.
    if (/^The\b/i.test(para) && /aren['’]t\b/i.test(para) && /(winning|growing fastest|growing in 20|leading|on top)/i.test(para)) {
      out.urgency_close = para; continue;
    }
    if (/^(Built for|Designed for|For\s+[A-Z])/.test(para))           { out.for_line       = para.replace(/^(Built for|Designed for|For\s+)/, '').trim(); continue; }
    // Fallthrough: first two unclassified paragraphs are opener + proof story
    if (!out.conditional_opener) { out.conditional_opener = para; continue; }
    if (!out.proof_story)        { out.proof_story        = para; continue; }
    // Extra paragraphs we can't classify are ignored — better to teach a clean
    // subset than dilute the example with unlabelled prose.
  }
  return out;
}

async function loadCopyBrain() {
  try {
    const [pr, cr, er] = await Promise.all([
      supabaseRequest('GET', '/rest/v1/copy_brain_principles?enabled=eq.true&order=position.asc'),
      supabaseRequest('GET', '/rest/v1/copy_brain_config?order=id.asc&limit=1'),
      supabaseRequest('GET', '/rest/v1/copy_brain_examples?enabled=eq.true&order=position.asc'),
    ]);
    const principles = Array.isArray(pr.body) ? pr.body : [];
    const config = (Array.isArray(cr.body) ? cr.body[0] : null) || { business_context: '', format_rules: '' };
    const examples = Array.isArray(er.body) ? er.body : [];
    const principlesBlock = principles.length
      ? principles.map(p => `- ${p.text}`).join('\n')
      : [
          '- Write as the prospect company hosting, never Quantum Scaling.',
          '- Front-load ICP role or core outcome in title first 40 chars.',
          '- Bullets are SPECIFIC PROMISES, not topics. Shape adapts to host business_model:',
          '    • Educational hosts (consulting / coaching / agency) → TRANSFORMATION promises (verbs: Build, Structure, Master, Create).',
          '    • Delivery hosts (managed_service / lead_gen / saas / platform / product / unknown) → OUTCOME promises (verbs: Receive, Hit, Cut, Stop, Unlock, Get, Automate). Never use Build/Structure/Master for delivery hosts — their attendees do NOT build a system themselves.',
          '- The reader of the calendar invite is the prospect\'s CUSTOMER, not the prospect. Never frame the attendee as a sales target or describe their business model as if pitching them.',
          '- Anchor every claim and number to the brief. If unsupported, return null rather than fabricating.'
        ].join('\n');
    // Render each example as a JSON object matching the 12-field variant
    // schema Claude must produce. Demonstrations dominate over instructions,
    // so showing examples in the legacy Title+Description blob shape was the
    // single biggest signal teaching the model to emit `{hook, description,
    // for_line}` instead of the 12-field shape. Unparseable examples are
    // skipped (with a warn) rather than falling through to the legacy
    // rendering — better N−1 clean demonstrations than one dirty one.
    const renderedExamples = examples.map((ex, i) => {
      const title = ex.title || ex.label || '(untitled)';
      const parsed = parseExampleDescription(ex.description || ex.content || '');
      if (!parsed || !parsed.conditional_opener || !parsed.bullets || parsed.bullets.length < 3) {
        console.warn(`[copy-brain] example ${i+1} "${title}" failed to parse into 12-field shape (opener=${!!(parsed && parsed.conditional_opener)}, bullets=${parsed?.bullets?.length || 0}) — skipped`);
        return null;
      }
      // Build the demonstration object in the same key order as the system
      // prompt's Output Format. Drop nulls so the model doesn't learn that
      // `null` is acceptable for any field that's actually mandatory.
      const shown = { title };
      ['conditional_opener','proof_story','contrast_frame','session_promise','rsvp_block'].forEach(f => {
        if (parsed[f]) shown[f] = parsed[f];
      });
      if (parsed.bullets.length) shown.bullets = parsed.bullets;
      ['reframe_line','urgency_close','ps_replay','for_line'].forEach(f => {
        if (parsed[f]) shown[f] = parsed[f];
      });
      const note = parsed.for_line
        ? ''
        : '\n*(This example omits `for_line`, `variant`, `style`, and `_score` for brevity — they are still REQUIRED per the Output Format above.)*\n';
      return `### Calendar Example ${i + 1}${note}\n\`\`\`json\n${JSON.stringify(shown, null, 2)}\n\`\`\``;
    }).filter(Boolean);
    const examplesBlock = renderedExamples.length
      ? renderedExamples.join('\n\n---\n\n')
      : '(no parseable examples loaded — review `copy_brain_examples` rows; each must contain 💥 bullets, an "Instead of …" line, an "In this session…" line, and a "P.S." line)';
    return {
      business_context_block: (config.business_context && config.business_context.trim())
        ? config.business_context
        : '(no business context configured — edit in /settings → Copy Brain)',
      format_rules_block: (config.format_rules && config.format_rules.trim())
        ? config.format_rules
        : (WEBINAR_FALLBACK_FORMAT || '(use best-practice direct-response structure)'),
      principles_block: principlesBlock,
      examples_block: examplesBlock,
      _meta: {
        principles_count: principles.length,
        examples_count: examples.length,
        config_updated_at: config.updated_at || null,
        loaded_at: new Date().toISOString(),
      },
    };
  } catch (e) {
    console.warn('[copy-brain] load failed, using file-based fallback:', e.message);
    return {
      business_context_block: '(brain unreachable)',
      format_rules_block: WEBINAR_FALLBACK_FORMAT || '(use best-practice direct-response structure)',
      principles_block: '- Write as the prospect company hosting, never Quantum Scaling\n- Front-load ICP role in title first 40 chars\n- Every bullet is a transformation promise, not a topic',
      examples_block: '(none loaded)',
      _meta: {
        principles_count: 0,
        examples_count: 0,
        config_updated_at: null,
        loaded_at: new Date().toISOString(),
        fallback: true,
      },
    };
  }
}

// Upload file to Supabase Storage (bucket: sales-assets)
async function storageUpload(storagePath, content, contentType = 'text/html') {
  return new Promise((resolve, reject) => {
    const url     = new URL(`${SUPABASE_URL}/storage/v1/object/sales-assets/${storagePath}`);
    const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const options = {
      hostname: url.hostname,
      path: url.pathname,
      method: 'PUT',
      headers: {
        'apikey': SUPABASE_SERVICE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
        'Content-Type': contentType,
        'Content-Length': payload.length,
        'x-upsert': 'true',
        // These files are overwritten in place on every re-render; a cached copy
        // is exactly the "stuck on the old title" a rep reports.
        'cache-control': contentType.startsWith('text/html') ? 'no-cache' : 'max-age=3600'
      }
    };
    const req = https.request(options, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const publicUrl = `${SUPABASE_URL}/storage/v1/object/public/sales-assets/${storagePath}`;
          resolve(publicUrl);
        } else {
          reject(new Error(`Storage upload failed: ${res.statusCode} ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

airtable.configure({ supabaseRequest, storageUpload });

// ── Case-study library reads ─────────────────────────────────────────────────
// The library is a local mirror (see airtable-sync.js). These helpers are the
// only place the tab-gating rule lives, so it cannot drift between surfaces.

const CASE_STUDY_COLS = [
  'id','airtable_record_id','client_name','company','website','headshot_url','logo_url','logo_type',
  'problem_they_solve','how_they_help','best_used_for','who_they_are','key_quote',
  'industries','titles','geography','company_size','tam','tam_confidence',
  'webinar_title','event_description','webinar_date','recording_url','registration_url',
  'use_on_tabs','invites_sent','registrations','attendees','booked_calls',
  'webinars_run','total_invites','total_registrations','total_attendees','total_booked_calls',
  'stats_source','stats_basis'
].join(',');

// Funnel percentages are derived, never stored — the two source numbers are the
// truth and a stored percentage would go stale the moment either is corrected.
function withFunnel(row) {
  const pct = (a, b) => (Number.isFinite(a) && Number.isFinite(b) && b > 0) ? Math.round((a / b) * 1000) / 10 : null;
  return {
    ...row,
    invite_to_reg_pct:  pct(row.registrations, row.invites_sent),
    reg_to_attend_pct:  pct(row.attendees, row.registrations),
    attend_to_booked_pct: pct(row.total_booked_calls, row.total_attendees)
  };
}

// Attend-to-booked floor for the two tabs that SHOW that ratio. "Use on tabs"
// in Airtable says a client has usable artifacts; it does not say their numbers
// read well. One cleared client sits at 4 booked calls from 866 attendees
// (0.5%) across 19 runs, next to another at 9.9% — showing both invites a
// prospect to do the arithmetic and conclude this does not work. The prototype
// excluded that client by hand; this makes the rule explicit instead.
//
// The row is hidden, never rewritten: the underlying numbers stay exactly as
// the client reported them.
const ROI_MIN_BOOKED_PCT = Number(process.env.ROI_MIN_BOOKED_PCT || 5);
// ROI only. Webinar Experience is proved by the recording, so it shows
// attendees (a strong number on its own — 866 people across 19 runs) and NOT
// the booking ratio. Nothing weak is displayed there, so nothing needs hiding,
// and all three recordings stay available instead of being cut to one.
const RATIO_GATED_TABS = ['ROI Model'];

function passesBookedFloor(c) {
  const a = Number(c.total_attendees), b = Number(c.total_booked_calls);
  // No numbers on file is not a weak result — those rows are judged on other
  // evidence and stay.
  if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(b)) return true;
  return (b / a) * 100 >= ROI_MIN_BOOKED_PCT;
}

// Editable figures on the webinar deck. The portal renders a chart per figure
// id and the rep can correct any of them in a modal; these are the keys those
// corrections are stored under. Kept here because the /overrides allow-list is
// the security boundary and must not be a wildcard.
const V2_FIGURE_KEYS = [
  'fig_claim_value', 'fig_claim_label',
  'fig_funnel_invites', 'fig_funnel_attendees', 'fig_funnel_booked',
  'fig_funnel_held', 'fig_funnel_clients',
  'fig_year1_revenue', 'fig_hours_steady'
];

// The /overrides allow-list. Module-level because two routes now write through
// it — the rep's own edit-mode saves, and the natural-language deck tweak,
// which must never be able to write a key the rep's own UI could not. One list
// is the only way that stays true.
const OVERRIDE_ALLOWED_KEYS = [
  'tam_total','recommended_outreach','full_market_cycle','webinar_title','roi_ltv','roi_show_rate','roi_close_rate',
  'webinar_logo_url','webinar_hero_image_url','webinar_headshot_url',
  // Per-variant calendar copy overrides (A/B/C). Set in rep edit mode from
  // the Calendar Invite tab. Empty string clears the override (falls back
  // to the AI-generated copy).
  'webinar_title_0','webinar_title_1','webinar_title_2',
  'webinar_desc_0','webinar_desc_1','webinar_desc_2',
  // Brand colors — rep can override the scraped values from the Brand
  // Assets gallery. Affect the hero gradient, accents, and (in slides
  // that pull from CSS vars) anything tied to --prospect-primary etc.
  // Empty string clears the override.
  'webinar_primary_color','webinar_secondary_color','webinar_accent_color',
  // Per-beat deck overrides. composeWebinarSlides() reads these
  // (slide_1_headline … slide_9_sub); without them on this allow-list the
  // read path was dead — nobody could write the value the renderer looks
  // for, so a GENERIC beat could never be replaced.
  ...Array.from({ length: 9 }, (_, i) => [`slide_${i + 1}_headline`, `slide_${i + 1}_sub`]).flat(),
  // Rep-chosen case studies per surface — arrays of airtable_record_id, in
  // display order. Alex wanted the match automatic; reps want the final
  // say, so auto-match is the default and a pin overrides it. An empty
  // array means "pin nothing", which falls back to automatic.
  'cs_pin_lead_list', 'cs_pin_invite', 'cs_pin_webinar', 'cs_pin_roi',
  // Which panel the tab OPENS on. 'yours' (the prospect's own) or an
  // airtable_record_id. Without this the prospect always landed on their
  // own invite and the rep had no way to lead with a client's instead.
  'cs_default_invite', 'cs_default_webinar',
  // The Proof beat, filled in by the rep. The call often gives no client
  // result, and this beat is the one a generic fallback cannot carry — so
  // it stays hidden from the prospect until these are written.
  'proof_client', 'proof_result', 'proof_before', 'proof_after',
  // Rep-corrected chart figures. Every number drawn on a deck chart is
  // computed (from this job's ROI forecast or the library medians) and
  // then passed through this override, so a rep who disagrees with a
  // figure can fix it on the slide instead of talking around it.
  // Enumerated rather than a `fig_*` wildcard: this list is a security
  // boundary — it is what stops arbitrary keys being written into
  // extracted_data._overrides.
  ...V2_FIGURE_KEYS,
];
// What each editable key actually MEANS. The tweak route sends this to the
// model instead of a bare list of identifiers.
//
// This exists because of a real failure: asked to set "35% of attendees book a
// call", the model picked roi_close_rate — which is the rate at which a HELD
// call becomes a client. It would have silently rewritten the revenue forecast
// across the deck and the ROI tab. A list of names with no semantics invites
// exactly that; a wrong field written confidently is worse than a refusal.
const OVERRIDE_KEY_DOCS = {
  tam_total:            'Total addressable market — how many people are in the prospect\'s market.',
  recommended_outreach: 'Invites sent per month.',
  full_market_cycle:    'Months to work through the whole market once. Usually derived; rarely set by hand.',
  roi_ltv:              'Year-one revenue per new client, in dollars. (Legacy name — it is NOT lifetime value.)',
  roi_show_rate:        'Percent of BOOKED calls that are actually attended. 0-100.',
  roi_close_rate:       'Percent of HELD calls that become a client. 0-100. NOT the attendee-to-booking rate.',
  webinar_title:        'The webinar\'s headline title.',
  fig_claim_value:      'Beat 1 hero figure, free text such as "1 in 10".',
  fig_claim_label:      'The caption under the beat 1 hero figure.',
  fig_funnel_invites:   'Invites per month shown on the beat 5 cascade.',
  fig_funnel_attendees: 'Attendees per month shown on the beat 5 cascade.',
  fig_funnel_booked:    'Calls BOOKED per month on the beat 5 cascade (a count, not a rate).',
  fig_funnel_held:      'Calls HELD per month on the beat 5 cascade (a count, not a rate).',
  fig_funnel_clients:   'New clients per month on the beat 5 cascade (a count, not a rate).',
  fig_year1_revenue:    'Total year-one revenue in dollars, shown on beats 4 and 9.',
  fig_hours_steady:     'Hours per week the client spends once it is running, beat 7.',
  proof_client:         'Beat 6: who the client was. One of the PROSPECT\'S clients, never one of ours.',
  proof_result:         'Beat 6: what measurably changed for them.',
  proof_before:         'Beat 6: where they started.',
  proof_after:          'Beat 6: where they ended up.',
  cs_default_invite:    'Which panel the Calendar Invite tab opens on: "yours" or an airtable_record_id.',
  cs_default_webinar:   'Which panel the Webinar tab opens on: "yours" or an airtable_record_id.'
};

// Concepts reps ask for that look editable but are not. Naming them explicitly
// stops the model reaching for the nearest-sounding key instead of saying no.
const OVERRIDE_NOT_EDITABLE = [
  'The attendee-to-booking rate (what share of attendees book a call) is a fixed model constant, not an editable field. You can change the resulting COUNTS (fig_funnel_booked) but not the rate itself.',
  'The invite-to-registration and registration-to-attendance rates are likewise fixed.',
  'Slide layout, chart type, fonts, images and slide order cannot be changed here.',
  'Beats cannot be added, removed or reordered — the deck is always the same nine.'
];

// Merge a validated override patch into a brief, in memory. Callers MUST have
// filtered the patch through OVERRIDE_ALLOWED_KEYS first — this keeps whatever
// it is handed. Returns the new brief and each key's previous value (for undo).
function mergeOverridePatch(existingData, safeOverrides) {
  // Every writer comes through here, so this is where rich-text descriptions
  // are made safe — including ones that never saw the portal's editor.
  for (const k of ['webinar_desc_0', 'webinar_desc_1', 'webinar_desc_2']) {
    if (typeof safeOverrides[k] === 'string') safeOverrides[k] = sanitizeRichHtml(safeOverrides[k]);
  }
  const existingOverrides = existingData._overrides || {};
  const before = {};
  for (const k of Object.keys(safeOverrides)) {
    before[k] = Object.prototype.hasOwnProperty.call(existingOverrides, k) ? existingOverrides[k] : null;
  }
  const mergedOverrides = { ...existingOverrides, ...safeOverrides, _updated_at: new Date().toISOString() };
  // Full Market Cycle is a function of TAM / outreach. If either is edited, a
  // previously-set cycle override is now stale — drop it so the card recomputes
  // (unless the cycle is being set in this same call).
  if ((('tam_total' in safeOverrides) || ('recommended_outreach' in safeOverrides)) && !('full_market_cycle' in safeOverrides)) {
    delete mergedOverrides.full_market_cycle;
  }
  return { data: { ...existingData, _overrides: mergedOverrides }, before, overrides: mergedOverrides };
}

// The shareable calendar page is a stored file, not a live render — rebuild it
// so the link the rep sends shows the title they just set.
function refreshCalendarIfInviteEdited(jobId, keys) {
  if (keys.some(k => INVITE_COPY_OVERRIDE_KEYS.includes(k))) {
    refreshCalendarVisualAsset(jobId).catch(e => console.warn(`[calendar_visual] refresh after edit failed for ${jobId}: ${e.message}`));
  }
}

// Merge a validated override patch into a job and persist it. Shared by the
// rep's own edit-mode saves and by the natural-language deck tweak, so the
// stale-full_market_cycle rule can never apply to one and not the other.
async function applyOverrides(jobId, safeOverrides) {
  const job = await getJob(jobId);
  if (!job) return { ok: false, status: 404, error: 'Job not found' };
  const m = mergeOverridePatch(job.extracted_data || {}, safeOverrides);
  const r = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
    { extracted_data: m.data, updated_at: new Date().toISOString() },
    { 'Prefer': 'return=minimal' }
  );
  if (r.status >= 400) return { ok: false, status: 500, error: `Supabase PATCH failed: ${r.status}` };
  refreshCalendarIfInviteEdited(jobId, Object.keys(safeOverrides));
  return { ok: true, before: m.before, overrides: m.overrides };
}

// The rep's title/description edits on the invite. Regenerating means "give me
// new copy", but these beat AI copy everywhere, so the new titles never showed
// and the invite looked stuck on the old one. Both regenerate routes clear them
// and report what they cleared, so nothing is lost silently.
const INVITE_COPY_OVERRIDE_KEYS = ['webinar_title',
  'webinar_title_0', 'webinar_title_1', 'webinar_title_2',
  'webinar_desc_0', 'webinar_desc_1', 'webinar_desc_2'];

async function clearInviteCopyOverrides(jobId, { dropMirror = false } = {}) {
  const job = await getJob(jobId);
  if (!job) return {};
  const ext = job.extracted_data || {};
  const ov  = { ...(ext._overrides || {}) };
  const cleared = {};
  for (const k of INVITE_COPY_OVERRIDE_KEYS) {
    if (ov[k] != null && ov[k] !== '') cleared[k] = ov[k];
    delete ov[k];
  }
  const gen = { ...(ext._generated || {}) };
  // The mirror is what the portal falls back to while the task is pending —
  // left in place it shows the previous titles during a regenerate.
  if (dropMirror) delete gen.webinarTitles;
  if (!Object.keys(cleared).length && !dropMirror) return cleared;
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
    { extracted_data: { ...ext, _overrides: ov, _generated: gen }, updated_at: new Date().toISOString() },
    { 'Prefer': 'return=minimal' });
  return cleared;
}

// Strip what could run script from rep/agent-written rich text. The invite
// description override is rendered as HTML on the prospect-facing page, and the
// browser editor's sanitiser never sees values written through the API.
function sanitizeRichHtml(html) {
  return String(html == null ? '' : html)
    .replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form)\b[\s\S]*?(<\s*\/\s*\1\s*>|$)/gi, '')
    .replace(/<\s*(script|style|iframe|object|embed|link|meta|base|form)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action|formaction|xlink:href)\s*=\s*("|')?\s*(javascript|vbscript|data):[^"'>\s]*("|')?/gi, '$1="#"');
}

// Which invite the shareable calendar page shows, with the rep's edits applied
// — the same precedence the portal uses: per-variant edit, then the webinar's
// headline title, then the AI copy.
function effectiveInviteVariant(job, webinarTitlesOutput) {
  const out = webinarTitlesOutput || {};
  const list = out.variants || out.calendar_blockers || out.titles || [];
  const rec = Number.isInteger(out._recommended_index) ? out._recommended_index : 0;
  const idx = list[rec] ? rec : 0;
  const variant = list[idx];
  if (!variant) return null;
  const ov = ((job && job.extracted_data) || {})._overrides || {};
  const title = String(ov[`webinar_title_${idx}`] || '').trim()
             || String(ov.webinar_title || '').trim()
             || variant.title || '';
  const descHtml = String(ov[`webinar_desc_${idx}`] || '').trim() || null;
  return { idx, variant, title, descHtml };
}

// Apply an Apollo-filter patch to a brief. Shared by the Lead List filter
// editor (PATCH /icp) and the field API, so both clear stale TAM overrides and
// keep the display mirrors in step the same way.
const ICP_FIELDS = ['apollo_titles', 'apollo_keyword', 'apollo_geography', 'apollo_employee_ranges', 'person_seniorities', 'apollo_person_locations', 'apollo_revenue_range', 'target_audience_type'];

function applyIcpPatch(existingData, body) {
  // One "CEO, CFO, COO" entry (portal chip, MCP update_icp, edit_fields) is
  // three titles, not one.
  if (body.apollo_titles !== undefined) body = { ...body, apollo_titles: splitTitleList(body.apollo_titles) };
  const existingIcp = existingData.icp || {};
  const updatedIcp = { ...existingIcp };
  // Track whether the rep actually changed something so we can clear stale
  // TAM overrides only on real edits (not on a no-op Save Filters click).
  let anyIcpFieldChanged = false;
  for (const k of ICP_FIELDS) {
    if (body[k] !== undefined) {
      if (JSON.stringify(existingIcp[k]) !== JSON.stringify(body[k])) {
        anyIcpFieldChanged = true;
      }
      updatedIcp[k] = body[k];
    }
  }
  // Mirror apollo_keyword → icp.industry so legacy display callers
  // (calendar header, case-studies filter, ROI templates) stay in sync
  // with the rep's chip state. apollo_keyword can be an array (multi-tag
  // OR) or a legacy string; either way we collapse to a comma-joined
  // string for the singular display field. Without the mirror, clearing
  // the chips leaves icp.industry pointing at the original extracted
  // value and every downstream surface that reads `icp.industry`
  // re-shows it.
  if (body.apollo_keyword !== undefined) {
    let mirrored = '';
    if (Array.isArray(body.apollo_keyword)) {
      mirrored = body.apollo_keyword.map(s => String(s || '').trim()).filter(Boolean).join(', ');
    } else if (typeof body.apollo_keyword === 'string' && body.apollo_keyword.trim()) {
      mirrored = body.apollo_keyword.trim();
    }
    updatedIcp.industry = mirrored;
  }
  // Same mirror for locations. Without it a rep can set real Apollo chips and
  // still see the old extracted narrative under Company Location.
  if (body.apollo_geography !== undefined) {
    updatedIcp.geography = geoDisplayFromIcp({ apollo_geography: body.apollo_geography }) || null;
    if (updatedIcp.geography) delete updatedIcp.geography_note;
  }
  // Rep edits invalidate any pre-baked translator payload. Without this,
  // a stored apollo_payload (which fetchLeadsFromApollo prefers over the
  // legacy-build path) would silently re-inject filters the rep removed.
  delete updatedIcp.apollo_payload;
  const updatedData = { ...existingData, icp: updatedIcp };
  // When ICP filters actually change, the rep's manual TAM override (and
  // the derived monthly outreach) becomes stale — they reflect a pool that
  // no longer matches the filter set. Clear those two overrides so the
  // next rerun-apollo surfaces fresh Apollo-derived numbers. Other
  // overrides (LTV, show rate, close rate, webinar title) are independent
  // of the filter set and stay put.
  if (anyIcpFieldChanged && updatedData._overrides) {
    const { tam_total, recommended_outreach, full_market_cycle, ...keptOverrides } = updatedData._overrides;
    if (Object.keys(keptOverrides).length > 0) {
      updatedData._overrides = keptOverrides;
    } else {
      delete updatedData._overrides;
    }
  }
  return { updatedData, updatedIcp, anyIcpFieldChanged };
}

// ── Field API — everything a rep can edit, by path ──────────────────────────
// GET  /api/jobs/:id/fields   one catalog of every rep-editable field, its
//                             current value and the path that writes it.
// PATCH /api/jobs/:id/fields  { changes: { "<path>": value, … } }
//
// Built for Grokbot: closers were asking it for "the fields to paste into Deal
// Forge" and pasting them by hand, because the API only covered some screens
// and each edit took several calls. One read, one write, no copy-paste. Every
// write goes through the same rules as the rep's own editors — the override
// allow-list, the ICP mirrors and stale-TAM clearing, the brief's field-level
// merge — so an agent can never store something the UI could not.
//
// Paths:
//   job.portal_version   'v1' | 'v2'          job.rep   rep slug | null
//   job.tam_method       'research' | 'apollo' | 'llm' | 'llm_pure' (then rerun TAM)
//   job.tam_notes        free text the research method reads (rep's TAM figures)
//   job.use_research_filters  true | false — lead search adds the research's ready-now keywords (then rerun Apollo)
//   prospect.<email|name|company|website|linkedin_url>
//   brief.<section>.<field>   sections: BRIEF_SECTIONS
//   icp.<apollo filter>       ICP_FIELDS (then rerun Apollo)
//   override.<key>            OVERRIDE_ALLOWED_KEYS — a bare key works too
// Friendly aliases: webinar.title, invite.<a|b|c>.<title|description>,
// deck.<1-9>.<headline|sub>, case_studies.<surface>, case_studies.<surface>.opens_on

const PROSPECT_COLUMNS = { email: 'prospect_email', name: 'prospect_name', company: 'prospect_company', website: 'prospect_website', linkedin_url: 'prospect_linkedin_url' };
const CS_SURFACES = { lead_list: 'cs_pin_lead_list', invite: 'cs_pin_invite', webinar: 'cs_pin_webinar', roi: 'cs_pin_roi' };
const CS_PIN_NONE = '__none__';   // mockup-portal.html V2_PIN_NONE

function normaliseFieldPath(path) {
  const p = String(path || '').trim();
  let m;
  if (p === 'webinar.title') return 'override.webinar_title';
  if ((m = p.match(/^invite\.([abc])\.(title|description)$/i))) {
    const i = 'abc'.indexOf(m[1].toLowerCase());
    return `override.${m[2].toLowerCase() === 'title' ? 'webinar_title' : 'webinar_desc'}_${i}`;
  }
  if ((m = p.match(/^deck\.([1-9])\.(headline|sub)$/))) return `override.slide_${m[1]}_${m[2]}`;
  if ((m = p.match(/^case_studies\.(\w+)\.opens_on$/)) && (m[1] === 'invite' || m[1] === 'webinar')) return `override.cs_default_${m[1]}`;
  if ((m = p.match(/^case_studies\.(\w+)$/)) && CS_SURFACES[m[1]]) return `override.${CS_SURFACES[m[1]]}`;
  if (OVERRIDE_ALLOWED_KEYS.includes(p)) return 'override.' + p;
  // Apollo filters live in the brief but carry side effects; route them through the ICP rules.
  if ((m = p.match(/^brief\.icp\.(\w+)$/)) && ICP_FIELDS.includes(m[1])) return 'icp.' + m[1];
  return p;
}

const UNFINISHED_COPY_RE = /\[[^\]]*\]|\bTBD\b|\bXX+\b/i;

/** Validates one override value the way the portal's editors would accept it. */
function validateOverrideValue(key, value) {
  if (value === null || value === undefined) value = '';
  if (/^cs_pin_/.test(key)) {
    // '' / 'auto' = automatic pick; [] / 'none' = show none; [ids] = exactly these.
    if (value === '' || value === 'auto') return { value: '' };
    if (value === 'none') return { value: [CS_PIN_NONE] };
    if (!Array.isArray(value)) return { why: 'expects an array of airtable_record_id, "auto" or "none"' };
    const ids = value.map(v => String(v || '').trim()).filter(Boolean);
    return { value: ids.length ? ids : [CS_PIN_NONE] };
  }
  if (Array.isArray(value) || typeof value === 'object') return { why: 'expects text or a number' };
  if (['webinar_primary_color', 'webinar_secondary_color', 'webinar_accent_color'].includes(key)) {
    const v = String(value).trim().toLowerCase();
    if (v !== '' && !/^#[0-9a-f]{6}$/.test(v)) return { why: 'expects a 6-digit hex colour like "#1a2b3c", or "" to clear' };
    return { value: v };
  }
  if (['tam_total', 'recommended_outreach', 'full_market_cycle', 'roi_ltv', 'roi_show_rate', 'roi_close_rate'].includes(key)) {
    if (value === '') return { value: '' };
    // The ROI calculator only seeds from a real number, so "$40k" / "35%" are
    // stored as 40000 / 35 rather than as text it would ignore.
    const n = typeof value === 'number' ? value : parseHumanNumber(String(value).replace(/%\s*$/, ''));
    if (n == null || !Number.isFinite(n)) {
      return /^roi_/.test(key) ? { why: 'expects a number (e.g. 40000, "$40k", "35%")' } : { value: String(value) };
    }
    return { value: n };
  }
  if (/^fig_/.test(key) && key !== 'fig_claim_value' && key !== 'fig_claim_label' && value !== '' && parseHumanNumber(value) == null) {
    return { why: 'expects a number' };
  }
  const str = String(value);
  if (str.length > (/^webinar_desc_/.test(key) ? 20000 : 2000)) return { why: 'too long' };
  if (/^(slide_|proof_|webinar_title|fig_claim_)/.test(key) && UNFINISHED_COPY_RE.test(str)) {
    return { why: 'contains a placeholder like [client name] or TBD — prospect-facing copy must be finished' };
  }
  return { value: str };
}

function _setPath(obj, parts, value) {
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}
function _getPath(obj, parts) {
  return parts.reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

/**
 * Applies a set of field changes to one job in a single write. Rejected paths
 * are reported, never silently dropped; nothing is written if every path is
 * rejected.
 */
async function applyFieldChanges(jobId, changes) {
  const job = await getJob(jobId);
  if (!job) return { ok: false, status: 404, error: 'Job not found' };
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) {
    return { ok: false, status: 400, error: 'Send { "changes": { "<path>": value } }. GET /api/jobs/:id/fields lists every path.' };
  }

  let data = JSON.parse(JSON.stringify(job.extracted_data || {}));
  const columns = {}, overridePatch = {}, icpPatch = {};
  const applied = [], rejected = [];
  const touched = new Set();

  for (const [rawPath, value] of Object.entries(changes)) {
    const path = normaliseFieldPath(rawPath);
    const parts = path.split('.');
    const reject = why => rejected.push({ path: rawPath, why });

    if (parts[0] === 'job' && parts.length === 2) {
      if (parts[1] === 'portal_version') {
        if (value !== 'v1' && value !== 'v2') { reject('expects "v1" or "v2"'); continue; }
        columns.portal_version = value;
      } else if (parts[1] === 'rep') {
        const slug = value == null ? '' : String(value).trim().toLowerCase();
        if (slug && !(await getRepBySlug(slug))) { reject(`unknown rep slug "${slug}" — see list_sales_reps`); continue; }
        columns.rep_name = slug || null;
      } else if (parts[1] === 'tam_method') {
        if (!TAM_METHODS.includes(value)) { reject('expects "research", "apollo", "llm" or "llm_pure"'); continue; }
        data.tam_method = value;
        touched.add('tam_method');
      } else if (parts[1] === 'tam_notes') {
        // Rep's own TAM knowledge (figures per industry, countries served, what
        // to leave out). The research method reads it and credits the rep.
        const v = value == null ? '' : String(value).trim().slice(0, 2000);
        if (v) data.tam_notes = v; else delete data.tam_notes;
        touched.add('tam_notes');
      } else if (parts[1] === 'use_research_filters') {
        // Whether the lead search adds the TAM research's ready-now keywords
        // (specs/tam_research.md §13). On by default; stored only when off.
        const on = value === true || value === 'true' ? true : value === false || value === 'false' ? false : null;
        if (on === null) { reject('expects true or false'); continue; }
        if (on) delete data.research_filters_off; else data.research_filters_off = true;
        touched.add('use_research_filters');
      } else { reject('unknown job field — use portal_version, rep, tam_method, tam_notes or use_research_filters'); continue; }
      applied.push({ path: rawPath, value }); continue;
    }

    if (parts[0] === 'prospect' && parts.length === 2 && PROSPECT_COLUMNS[parts[1]]) {
      let v = value == null ? null : String(value).trim();
      if (parts[1] === 'website' && v) v = v.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
      columns[PROSPECT_COLUMNS[parts[1]]] = v || null;
      // The portal mirrors these two into the brief; do the same.
      if (parts[1] === 'company') _setPath(data, ['prospect', 'company'], v || null);
      if (parts[1] === 'name')    _setPath(data, ['prospect', 'contact_name'], v || null);
      applied.push({ path: rawPath, value: v || null }); continue;
    }

    if (parts[0] === 'icp' && parts.length === 2) {
      if (!ICP_FIELDS.includes(parts[1])) { reject(`not an Apollo filter — use one of ${ICP_FIELDS.join(', ')}, or brief.icp.${parts[1]} for display fields`); continue; }
      icpPatch[parts[1]] = value;
      applied.push({ path: rawPath, value }); continue;
    }

    if (parts[0] === 'brief' && parts.length >= 3 && BRIEF_SECTIONS.includes(parts[1])) {
      let v = (typeof value === 'string' && value.trim() === '') ? null : value;
      // The brief's metrics are text ("$48,000/year", "35%"): the extractor writes
      // them that way and the portal reads them as text. A bare number from an
      // agent (48000) broke the portal's Year 1 revenue box, so store it as text.
      if (parts[1] === 'metrics' && typeof v === 'number' && Number.isFinite(v)) {
        v = parts[2] === 'ltv' ? `$${Math.round(v).toLocaleString('en-US')}`
          : /_rate$/.test(parts[2]) ? `${v > 0 && v <= 1 ? Math.round(v * 100) : v}%`
          : String(v);
      }
      _setPath(data, parts.slice(1), v);
      touched.add('brief');
      applied.push({ path: rawPath, value: v }); continue;
    }

    if (parts[0] === 'override' && parts.length === 2) {
      if (!OVERRIDE_ALLOWED_KEYS.includes(parts[1])) { reject('not an editable override'); continue; }
      const r = validateOverrideValue(parts[1], value);
      if (r.why) { reject(r.why); continue; }
      overridePatch[parts[1]] = r.value;
      applied.push({ path: rawPath, value: r.value }); continue;
    }

    reject('unknown path — GET /api/jobs/:id/fields lists every editable path');
  }

  if (!applied.length) return { ok: false, status: 400, error: 'No change could be applied.', rejected };

  let icpChanged = false;
  if (Object.keys(icpPatch).length) {
    const r = applyIcpPatch(data, icpPatch);
    data = r.updatedData; icpChanged = r.anyIcpFieldChanged;
  }
  let before = {};
  if (Object.keys(overridePatch).length) {
    const m = mergeOverridePatch(data, overridePatch);
    data = m.data; before = m.before;
  }

  const patch = { ...columns, extracted_data: data, updated_at: new Date().toISOString() };
  const w = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, patch, { 'Prefer': 'return=minimal' });
  if (w.status >= 400) return { ok: false, status: 500, error: `Supabase PATCH failed: ${w.status}` };
  refreshCalendarIfInviteEdited(jobId, Object.keys(overridePatch));

  // What the change does NOT do by itself, so the caller can decide to spend.
  const next = [];
  if (icpChanged) next.push('Apollo filters changed: regenerate what "leads" (rerun_apollo) refreshes the lead list and TAM (spends Apollo credits).');
  if (touched.has('tam_method')) next.push('TAM method changed: regenerate what "tam" (rerun_tam) recomputes the headline TAM.');
  if (touched.has('tam_notes')) next.push('TAM notes saved: regenerate what "tam" (rerun_tam) with tam_method "research" uses them.');
  if (touched.has('use_research_filters')) next.push('Research keywords setting changed: regenerate what "leads" (rerun_apollo) refreshes the lead list with it (spends Apollo credits).');
  if (touched.has('brief')) next.push('Brief changed: copy already generated from it is not rewritten. Regenerate what "invite_copy" for new invite copy, or "everything" to rebuild it all.');
  if (columns.prospect_website || columns.prospect_linkedin_url) next.push('Website/LinkedIn changed: regenerate what "everything" (start_or_continue_pipeline) rebuilds brand and host research from them.');

  console.log(`[fields] job=${jobId} applied=${applied.map(a => a.path).join(',')} rejected=${rejected.length}`);
  return { ok: true, applied, rejected, before, next };
}

/** The catalog: every rep-editable field with its value, compact enough to read in one call. */
async function readEditableFields(job, tasks) {
  const ext = job.extracted_data || {};
  const ov  = ext._overrides || {};
  const gen = ext._generated || {};
  const byType = {};
  (tasks || []).forEach(t => { byType[t.task_type] = t; });

  const brief = {};
  const notDiscussed = [];
  for (const sec of BRIEF_SECTIONS) {
    const v = ext[sec];
    brief[sec] = v && typeof v === 'object' ? { ...v } : (v ?? null);
    if (brief[sec] && typeof brief[sec] === 'object' && !Array.isArray(brief[sec])) {
      delete brief[sec]._filter_validation; delete brief[sec].apollo_payload;
      if (sec !== 'webinar' && sec !== 'titles') {
        for (const [k, val] of Object.entries(brief[sec])) {
          if (val == null || val === '' || (Array.isArray(val) && !val.length)) notDiscussed.push(`brief.${sec}.${k}`);
        }
      }
    }
  }

  const wtOut = (byType.webinar_titles && byType.webinar_titles.output_data) || gen.webinarTitles || null;
  const variants = (wtOut && (wtOut.variants || wtOut.calendar_blockers || wtOut.titles)) || [];
  const rec = wtOut && Number.isInteger(wtOut._recommended_index) ? wtOut._recommended_index : 0;
  const invite = [0, 1, 2].map(i => {
    const v = variants[i] || {};
    const titleOv = ov[`webinar_title_${i}`] || '';
    return {
      variant: 'ABC'[i],
      ai_title: v.title || null,
      title: titleOv || ov.webinar_title || v.title || null,
      title_source: titleOv ? 'override' : ov.webinar_title ? 'headline_override' : v.title ? 'ai' : 'not_generated',
      description_overridden: !!ov[`webinar_desc_${i}`],
      recommended: i === rec,
      write: { title: `invite.${'abc'[i]}.title`, description: `invite.${'abc'[i]}.description` }
    };
  });

  const tamTask = byType.tam_estimate && byType.tam_estimate.output_data;
  const leadOut = byType.lead_list && byType.lead_list.output_data;
  const aiTam   = (tamTask && tamTask.tam_total) || gen.tam_total || (leadOut && leadOut.total) || null;
  const aiOut   = (tamTask && tamTask.recommendedOutreach) || gen.recommendedOutreach || (leadOut && leadOut.recommendedOutreach) || null;
  const seed = resolveRoiSeed(job);
  const num = (key, ai) => ({ value: ov[key] ?? ai ?? null, ai: ai ?? null, overridden: ov[key] != null && ov[key] !== '', write: `override.${key}` });

  const pins = key => {
    const v = ov[key];
    if (!Array.isArray(v) || !v.length) return { mode: 'auto', chosen: [] };
    const ids = v.filter(x => x && x !== CS_PIN_NONE);
    return { mode: 'chosen', chosen: ids };
  };

  return {
    job_id: job.id,
    job: {
      portal_version: job.portal_version || 'v1',
      rep: job.rep_name || null,
      tam_method: ext.tam_method || 'apollo',
      tam_notes: { value: ext.tam_notes || null, write: 'job.tam_notes' },
      use_research_filters: { value: ext.research_filters_off !== true, write: 'job.use_research_filters' },
      status: job.status
    },
    prospect: {
      email: job.prospect_email, name: job.prospect_name, company: job.prospect_company,
      website: job.prospect_website, linkedin_url: job.prospect_linkedin_url
    },
    brief,
    not_discussed: notDiscussed,
    transcript_found: !!(ext._meta && ext._meta.transcript && ext._meta.transcript.found),
    headline_title: { value: ov.webinar_title || null, write: 'webinar.title' },
    invite,
    deck: composeWebinarSlides(job).map(sl => ({
      n: sl.n, step: sl.step, headline: sl.headline, sub: sl.sub, source: sl.source,
      write: { headline: `deck.${sl.n}.headline`, sub: `deck.${sl.n}.sub` }
    })),
    numbers: {
      tam_total: num('tam_total', aiTam),
      recommended_outreach: num('recommended_outreach', aiOut),
      full_market_cycle: num('full_market_cycle', null),
      roi_ltv: { ...num('roi_ltv', null), value: seed.ltv === '' ? null : Number(seed.ltv), source: seed.sources.ltv },
      roi_show_rate: { ...num('roi_show_rate', null), value: Number(seed.show), source: seed.sources.show },
      roi_close_rate: { ...num('roi_close_rate', null), value: Number(seed.close), source: seed.sources.close }
    },
    figures: Object.fromEntries(V2_FIGURE_KEYS.map(k => [k, ov[k] ?? null])),
    proof: { client: ov.proof_client || null, result: ov.proof_result || null, before: ov.proof_before || null, after: ov.proof_after || null },
    brand: {
      primary_color: ov.webinar_primary_color || null, secondary_color: ov.webinar_secondary_color || null,
      accent_color: ov.webinar_accent_color || null, logo_url: ov.webinar_logo_url || null,
      hero_image_url: ov.webinar_hero_image_url || null, headshot_url: ov.webinar_headshot_url || null
    },
    case_studies: {
      lead_list: pins('cs_pin_lead_list'),
      invite:    { ...pins('cs_pin_invite'),  opens_on: ov.cs_default_invite  || 'yours' },
      webinar:   { ...pins('cs_pin_webinar'), opens_on: ov.cs_default_webinar || 'yours' },
      roi:       pins('cs_pin_roi'),
      write: 'case_studies.<surface> = [airtable_record_id, …] | "auto" | "none"; case_studies.<invite|webinar>.opens_on = "yours" | id'
    },
    override_meanings: OVERRIDE_KEY_DOCS,
    how_to_write: 'PATCH /api/jobs/:id/fields {"changes":{"<path>":value}} — paths: job.portal_version|rep|tam_method|tam_notes|use_research_filters, prospect.<field>, brief.<section>.<field>, icp.<apollo filter>, override.<key> (or the write paths shown above). "" or null clears an override back to the AI value.'
  };
}

// ── Progress + ETA — "where is it, and how long is left?" ───────────────────
// Lets Grokbot keep a closer posted while a job (or a regenerate) runs, instead
// of going quiet for minutes. GET /api/jobs/:id/progress.
//
// THE WORKER RUNS STEPS SIDE BY SIDE (processNextTask): up to
// WORKER_CONCURRENCY at once, each step starting once the steps it reads from
// have settled (STEP_DEPENDS_ON). So a step's ETA is when the last step it waits
// on finishes, plus its own median real duration from recent history
// (TASK_DEFAULT_SECONDS until there is enough of it). Other jobs only hold this
// one up when their steps fill every worker slot. Stage 2/3 steps that don't
// exist yet are estimated the same way, after the steps they wait on.

const TASK_LABELS = {
  extract:           'Reading the call transcript',
  prospect_research: 'Researching the host on LinkedIn',
  lead_list:         'Building the lead list',
  brand_scrape:      'Pulling the brand (logo, colours)',
  webinar_titles:    'Writing the invite copy',
  roi_model:         'Building the ROI model',
  tam_estimate:      'Sizing the market (TAM)',
  calendar_visual:   'Building the shareable calendar page'
};
// Short names, for "<name> failed" / "<name> needs input".
const TASK_NAMES = {
  extract: 'Brief', prospect_research: 'Host research', lead_list: 'Lead list', brand_scrape: 'Brand',
  webinar_titles: 'Invite copy', roi_model: 'ROI model', tam_estimate: 'TAM estimate', calendar_visual: 'Calendar page'
};
// TAM methods a job can use. 'research' (Market Research, web-sourced, the
// default for new jobs) · 'llm' (AI Grounded, broadened Apollo slices) ·
// 'llm_pure' (AI Estimate, no Apollo) · 'apollo' (Apollo's exact count).
const TAM_METHODS = ['research', 'llm', 'llm_pure', 'apollo'];
const TASK_DEFAULT_SECONDS = {
  extract: 45, prospect_research: 40, lead_list: 120, brand_scrape: 45,
  webinar_titles: 90, roi_model: 10, tam_estimate: 45, calendar_visual: 30
};
const WORKER_TICK_SECONDS = 3;   // processNextTask interval

let _taskSecondsCache = { at: 0, value: null };
async function typicalTaskSeconds() {
  if (_taskSecondsCache.value && Date.now() - _taskSecondsCache.at < 10 * 60 * 1000) return _taskSecondsCache.value;
  const med = { ...TASK_DEFAULT_SECONDS };
  try {
    const r = await supabaseRequest('GET',
      '/rest/v1/tasks?status=eq.completed&select=task_type,started_at,completed_at&order=completed_at.desc&limit=400');
    const by = {};
    for (const t of (Array.isArray(r.body) ? r.body : [])) {
      const sec = (Date.parse(t.completed_at) - Date.parse(t.started_at)) / 1000;
      // Outside 1s–15min is a recovery reset or an inline write, not a run.
      if (!Number.isFinite(sec) || sec < 1 || sec > 900) continue;
      (by[t.task_type] = by[t.task_type] || []).push(sec);
    }
    for (const [type, arr] of Object.entries(by)) {
      if (arr.length < 3) continue;
      arr.sort((a, b) => a - b);
      med[type] = Math.round(arr[Math.floor(arr.length / 2)]);
    }
  } catch (e) { console.warn('[progress] task history unavailable:', e.message); }
  _taskSecondsCache = { at: Date.now(), value: med };
  return med;
}

function etaText(sec) {
  if (sec == null) return null;
  if (sec < 45) return 'under a minute';
  return `about ${Math.max(1, Math.round(sec / 60))} min`;
}

async function jobProgress(job, tasks) {
  const typical = { ...(await typicalTaskSeconds()) };
  const now = Date.now();
  const ext = job.extracted_data || {};
  // History medians mix the fast TAM methods with the web-researched one.
  if (ext.tam_method === 'research') typical.tam_estimate = Math.max(typical.tam_estimate || 0, TAM_RESEARCH_TYPICAL_SECONDS);
  const gen = ext._generated || {};
  const byType = {};
  (tasks || []).forEach(t => { byType[t.task_type] = t; });

  const expected = ['extract', 'prospect_research', 'lead_list', 'brand_scrape', 'webinar_titles', 'roi_model'];
  if ((ext.tam_method || 'llm') !== 'apollo' || byType.tam_estimate) expected.push('tam_estimate');
  expected.push('calendar_visual');
  Object.keys(byType).forEach(t => { if (!expected.includes(t)) expected.push(t); });

  // Other jobs' unfinished steps. They only delay this job when they fill every
  // worker slot; then their remaining work is shared across the slots.
  let queue = [];
  try {
    const r = await supabaseRequest('GET',
      '/rest/v1/tasks?status=in.(pending,processing)&select=id,job_id,task_type,status,created_at,started_at&order=created_at.asc&limit=300');
    queue = Array.isArray(r.body) ? r.body : [];
  } catch (e) { console.warn('[progress] queue unavailable:', e.message); }
  const leftOf = t => {
    const typ = typical[t.task_type] || 45;
    const elapsed = t.status === 'processing' && t.started_at ? (now - Date.parse(t.started_at)) / 1000 : 0;
    return t.status === 'processing' ? Math.max(typ - elapsed, 5) : typ + WORKER_TICK_SECONDS;
  };
  const others = queue.filter(t => t.job_id !== job.id);
  const queueDelay = others.length >= WORKER_CONCURRENCY
    ? Math.round(others.reduce((s, t) => s + leftOf(t), 0) / WORKER_CONCURRENCY) : 0;
  const jobsAhead = new Set(queueDelay ? others.map(t => t.job_id) : []);

  // This job's steps: each finishes after the steps it waits on, plus its own
  // time. `expected` lists every step after the ones it waits on.
  const finishAt = {};
  for (const type of expected) {
    const t = byType[type];
    if (t && ['completed', 'failed', 'needs_input', 'skipped'].includes(t.status)) { finishAt[type] = 0; continue; }
    if (t && t.status === 'processing') { finishAt[type] = leftOf(t); continue; }
    const after = Math.max(0, ...(STEP_DEPENDS_ON[type] || []).map(d => finishAt[d] || 0));
    finishAt[type] = Math.max(after, queueDelay) + (typical[type] || 45) + WORKER_TICK_SECONDS;
  }

  // Once the job is completed or failed the orchestrator has stopped spawning
  // steps, so one with no task row is never coming. An extract failure leaves
  // every later step unspawned; reading those as "waiting" gave them an ETA and
  // the job said "running, about 1 min left" forever. On a failed job they are
  // not_run; on a completed one they were never needed (older jobs, no TAM).
  const jobSettled = job.status === 'completed' || job.status === 'failed';

  const TERMINAL = ['completed', 'failed', 'needs_input', 'skipped'];
  let weightDone = 0, weightAll = 0, lastEnd = 0;
  const steps = [], attention = [], current = [];
  for (const type of expected) {
    const t = byType[type];
    if (!t && job.status === 'completed') continue;
    const typ = typical[type] || 45;
    const label = TASK_LABELS[type] || type;
    const name  = TASK_NAMES[type] || type;
    weightAll += typ;
    const raw = t ? t.status : (jobSettled ? 'not_run' : 'not_started');
    const step = { step: type, label, status: raw === 'not_started' ? 'waiting' : raw === 'pending' ? 'queued' : raw === 'processing' ? 'running' : raw === 'completed' ? 'done' : raw };
    if (raw === 'not_run') {
      weightDone += typ;
    } else if (t && TERMINAL.includes(t.status)) {
      weightDone += typ;
      // When the step started (after the job was created) and how long it ran,
      // so pipeline speed can be measured from the API. A rerun moves both.
      const startedAt = Date.parse(t.started_at), endedAt = Date.parse(t.completed_at);
      const jobStart = Date.parse(job.created_at);
      if (Number.isFinite(startedAt) && Number.isFinite(jobStart)) step.started_after_seconds = Math.round((startedAt - jobStart) / 1000);
      if (Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt >= startedAt) step.took_seconds = Math.round((endedAt - startedAt) / 1000);
      if (Number.isFinite(endedAt)) lastEnd = Math.max(lastEnd, endedAt);
      if (t.status === 'failed' || t.status === 'needs_input') {
        step.error = String(t.error_message || '').slice(0, 200) || null;
        attention.push(`${name} ${t.status === 'failed' ? 'failed' : 'needs input'}${step.error ? ': ' + step.error : ''}`);
      }
    } else {
      step.seconds_left = Math.round(finishAt[type] || typ);
      if (t && t.status === 'processing') {
        const elapsed = t.started_at ? (now - Date.parse(t.started_at)) / 1000 : 0;
        weightDone += Math.min(elapsed, typ * 0.9);
        current.push(label);
        if (elapsed > Math.max(typ * 3, 300)) {
          step.stuck = true;
          attention.push(`${name} is taking much longer than usual (${Math.round(elapsed / 60)} min so far)`);
        }
      }
      if (t && t.status === 'pending' && t.attempt_count > 0 && t.error_message) step.retrying = String(t.error_message).slice(0, 160);
    }
    steps.push(step);
  }

  // Reruns started from the portal or Grokbot run outside the queue.
  const background = [];
  for (const [key, kind, label, name, typType] of [
    ['webinar_rerun', 'invite_copy', 'Rewriting the invite copy', 'Invite copy rewrite', 'webinar_titles'],
    ['apollo_rerun', 'lead_search', 'Re-running the lead search', 'Lead search rerun', 'lead_list']
  ]) {
    const r = gen[key];
    if (!r || !r.status) continue;
    const age = r.updated_at ? (now - Date.parse(r.updated_at)) / 1000 : 0;
    if (r.status === 'running' && age > 300) {
      background.push({ kind, label, status: 'stalled', message: r.message || null });
      attention.push(`${name} stopped reporting progress ${Math.round(age / 60)} min ago, so start it again`);
    } else if (r.status === 'running') {
      const left = Math.max(5, Math.round((typical[typType] || 60) * (1 - (Number(r.progress) || 0) / 100)));
      background.push({ kind, label, status: 'running', progress: r.progress || 0, message: r.message || null, seconds_left: left });
      current.push(label);
    } else if (r.status === 'failed') {
      background.push({ kind, label, status: 'failed', message: r.message || null });
      if (age < 3600) attention.push(`${name} failed: ${r.message || 'no reason given'}`);
    }
  }

  const running = steps.filter(s => s.seconds_left != null);
  const runningBg = background.filter(b => b.status === 'running');
  const etaSeconds = (running.length || runningBg.length)
    ? Math.max(0, ...running.map(s => s.seconds_left), ...runningBg.map(b => b.seconds_left))
    : 0;
  const done = !running.length && !runningBg.length;
  const doneCount = steps.filter(s => s.status === 'done' || s.status === 'skipped').length;
  const notRun = steps.filter(s => s.status === 'not_run');
  const company = job.prospect_company || job.prospect_email || 'This job';
  const base = (process.env.PUBLIC_BASE_URL || 'https://deal-forge-angel.onrender.com').replace(/\/+$/, '');
  const prospectUrl = `${base}/${job.id}/how-it-works`;

  let message;
  if (!done) {
    const now1 = current.length ? current.join(' and ') : (steps.find(s => s.status === 'queued' || s.status === 'waiting') || {}).label || 'Working';
    message = `${company}: ${now1}. ${doneCount} of ${steps.length} steps done, ${etaText(etaSeconds)} left.`;
    if (jobsAhead.size && !current.length) message += ` ${jobsAhead.size} other job${jobsAhead.size > 1 ? 's are' : ' is'} ahead in the queue.`;
  } else if (notRun.length) {
    const why = attention.length ? attention.join('; ') : 'the job was marked failed';
    message = `${company} didn't finish: ${why}. ${notRun.length === 1 ? 'One later step' : notRun.length + ' later steps'} never started because of it (${notRun.map(s => TASK_NAMES[s.step] || s.step).join(', ')}).`;
  } else if (attention.length) {
    message = `${company} finished, but ${attention.length === 1 ? 'one thing needs' : attention.length + ' things need'} a look: ${attention.join('; ')}. Everything else is ready: ${prospectUrl}`;
  } else {
    message = `${company} is ready. Prospect link: ${prospectUrl}`;
  }
  if (!done && attention.length) message += ` Heads-up: ${attention.join('; ')}.`;

  return {
    job_id: job.id,
    state: done ? (attention.length || notRun.length ? 'done_with_issues' : 'done') : 'running',
    percent: done ? 100 : Math.min(99, Math.round((weightDone / Math.max(weightAll, 1)) * 100)),
    steps_done: doneCount,
    steps_total: steps.length,
    eta_seconds: done ? 0 : etaSeconds,
    eta_text: done ? null : etaText(etaSeconds),
    jobs_ahead_in_queue: jobsAhead.size,
    current,
    steps,
    background,
    attention,
    message_for_rep: message,
    // Slower checks for long waits — every check is a Grokbot step that costs tokens.
    next_check_in_seconds: done ? null : etaSeconds > 240 ? 60 : etaSeconds > 90 ? 30 : 20,
    // Job created → last step finished. Only meaningful once done; reruns stretch it.
    pipeline_seconds: done && lastEnd && Number.isFinite(Date.parse(job.created_at)) ? Math.round((lastEnd - Date.parse(job.created_at)) / 1000) : null,
    estimated_from: 'median real durations of recent runs, the steps each one waits on, and other jobs filling the worker slots'
  };
}

// ── Grokbot one-call build + QA ──────────────────────────────────────────────
// Grokbot used to build a job in 12-22 tool calls: look up the prospect, poll,
// create, poll, re-read, open the live page in a browser to check it, edit,
// check again. Every call re-sends the whole chat, so that loop was most of its
// token bill. These two functions move the work here:
//   resolveJobCall — finds an existing job for the prospect, or the Call 1 to
//                    build one from (GHL first-call appointment → the transcript
//                    of that meeting), plus the rep. POST /api/jobs/resolve-call.
//   jobQaReport    — what a closer checks before sending the link, as data:
//                    things to fix and things to look at. GET /api/jobs/:id/qa.

const JOB_REUSE_DAYS = 21;   // with no known first call, a job this recent is "the" job
const QA_EM_DASH_RE = /—/;

async function resolveJobCall(email, { transcriptId = null, transcriptSource = 'fireflies', forceNew = false } = {}) {
  const out = {
    email, existing_job: null, other_jobs: [], contact: null, rep_slug: null, rep_from: null,
    first_call: null, transcript: null, transcript_pick: null, alternatives: [], notes: []
  };

  const jr = await supabaseRequest('GET',
    `/rest/v1/jobs?prospect_email=eq.${encodeURIComponent(email)}&select=id,status,created_at,rep_name&order=created_at.desc&limit=5`);
  const jobs = jr.status < 400 && Array.isArray(jr.body) ? jr.body : [];

  // GHL: the contact, then their most recent first-call appointment that has happened.
  let contact = null, first = null, tz = AUTO_JOBS_TZ_FALLBACK;
  try { contact = await lookupGHLContact(email); } catch (e) { out.notes.push(`GHL contact lookup failed: ${e.message}`); }
  if (contact) out.contact = { name: contact.name || null, company: contact.company || null, website: contact.website || null };
  if (contact && contact.id) {
    try {
      const settings = await getAutoJobsSettings();
      tz = (settings.meta && settings.meta.timezone) || tz;
      const cals = new Set(settings.calendar_ids || []);
      const evs = (((await ghlGet(`/contacts/${encodeURIComponent(contact.id)}/appointments`)) || {}).events) || [];
      const st = e => String(e.appointmentStatus || e.appoinmentStatus || '').toLowerCase();
      const past = evs.filter(e => cals.has(e.calendarId) && Date.parse(e.startTime) < Date.now() &&
                                   !['cancelled', 'invalid', 'noshow'].includes(st(e)));
      past.sort((a, b) => (st(b) === 'showed') - (st(a) === 'showed') || Date.parse(b.startTime) - Date.parse(a.startTime));
      first = past[0] || null;
      if (first) out.first_call = { at: first.startTime, status: st(first) || null };
    } catch (e) {
      out.notes.push(`GHL first-call lookup failed: ${e.message}`);
    }
  }

  // An existing job: made after the first call, or recently when the call is unknown.
  const live = jobs.filter(j => !['failed', 'cancelled'].includes(j.status));
  const since = first ? Date.parse(first.startTime) - 60 * 60 * 1000 : Date.now() - JOB_REUSE_DAYS * 24 * 3600 * 1000;
  const reuse = live.find(j => Date.parse(j.created_at) >= since) || null;
  if (reuse) out.existing_job = { job_id: reuse.id, status: reuse.status, created_at: reuse.created_at, rep: reuse.rep_name || null,
                                   why: first ? 'made after the first call' : `made in the last ${JOB_REUSE_DAYS} days` };
  out.other_jobs = jobs.filter(j => !reuse || j.id !== reuse.id).map(j => ({ job_id: j.id, status: j.status, created_at: j.created_at }));

  // The rep: the first call's assignee, else the Sales opportunity owner, else the contact owner.
  let rep = first ? await getRepByGhlUserId(first.assignedUserId).catch(() => null) : null;
  if (rep) out.rep_from = 'first_call';
  if (!rep && contact && contact.id) {
    const opp = await lookupGHLOpportunityOwner(contact.id).catch(() => null);
    rep = opp ? await getRepByGhlUserId(opp.ghl_user_id).catch(() => null) : null;
    if (rep) out.rep_from = 'opportunity_owner';
  }
  if (!rep && contact && contact.ghl_user_id) {
    rep = await getRepByGhlUserId(contact.ghl_user_id).catch(() => null);
    if (rep) out.rep_from = 'contact_owner';
  }
  out.rep_slug = rep ? rep.slug : null;

  // Reusing a job needs no transcript search (the slowest part).
  if (out.existing_job && !forceNew) return out;

  if (transcriptId) {
    out.transcript = { id: transcriptId, source: transcriptSource };
    out.transcript_pick = 'given';
    return out;
  }
  try {
    const info = { name: contact && contact.name, company: contact && contact.company };
    const [ff, zm] = await Promise.all([
      findFirefliesTranscripts(email, info).catch(() => []),
      findZoomRecordings(email, info).catch(() => [])
    ]);
    const ranked = rankCallCandidates(ff || [], zm || [], email);
    let pick = first ? pickAutoJobTranscript(ranked, Date.parse(first.startTime), tz) : null;
    out.transcript_pick = pick ? 'first_call_appointment' : null;
    if (!pick) {
      pick = ranked.find(c => c._source !== 'zoom' || (c._zoom && c._zoom.hasTranscript)) || null;
      if (pick) out.transcript_pick = 'best_guess';
    }
    if (pick) out.transcript = { id: pick.id, source: pick._source || 'fireflies', title: pick.title || null,
                                 date: pick.date || pick.dateString || null, minutes: pick.duration || null };
    out.alternatives = ranked.filter(c => !pick || c.id !== pick.id).slice(0, 3).map(c => ({
      id: c.id, source: c._source || 'fireflies', title: c.title || null, date: c.date || c.dateString || null, minutes: c.duration || null
    }));
  } catch (e) {
    out.notes.push(`Transcript search failed: ${e.message}`);
  }
  if (!out.transcript) out.notes.push('No Call 1 transcript found; extract will search on its own and the brief may be thin.');
  return out;
}

/**
 * What a closer checks before sending the link, as data. `fix` = wrong or
 * unfinished in front of the prospect; `look` = worth a glance (gaps the call
 * never covered, weak numbers). Each item names the edit_fields path that fixes
 * it where there is one. Pure apart from what it is given.
 */
function jobQaReport(job, tasks, progress) {
  const ext = job.extracted_data || {};
  const ov  = ext._overrides || {};
  const gen = ext._generated || {};
  const icp = ext.icp || {};
  const byType = {};
  (tasks || []).forEach(t => { byType[t.task_type] = t; });
  const fix = [], look = [];
  const add = (list, id, message, path) => list.push(path ? { id, message, path } : { id, message });

  if (progress && progress.attention) progress.attention.forEach(a => add(look, 'pipeline', a));

  const tr = ext._meta && ext._meta.transcript;
  if (tr && tr.found === false) {
    add(fix, 'no_transcript', 'No Call 1 transcript was used, so the brief is a guess. Rebuild it from the right call (Prospect Infos, change call).');
  }

  // Invite copy: titles over 60 characters, em dashes, unfinished placeholders.
  const wt = (byType.webinar_titles && byType.webinar_titles.output_data) || gen.webinarTitles || null;
  const variants = (wt && (wt.variants || wt.calendar_blockers || wt.titles)) || [];
  [0, 1, 2].forEach(i => {
    const v = variants[i];
    if (!v && !ov[`webinar_title_${i}`]) return;
    const L = 'ABC'[i], low = 'abc'[i];
    const title = ov[`webinar_title_${i}`] || ov.webinar_title || (v && v.title) || '';
    if (title.length > 60) add(fix, `invite_${low}_title_long`, `Invite ${L} title is ${title.length} characters (limit 60).`, `invite.${low}.title`);
    if (QA_EM_DASH_RE.test(title)) add(fix, `invite_${low}_title_dash`, `Invite ${L} title has an em dash.`, `invite.${low}.title`);
    if (UNFINISHED_COPY_RE.test(title)) add(fix, `invite_${low}_title_placeholder`, `Invite ${L} title has a placeholder.`, `invite.${low}.title`);
    const desc = ov[`webinar_desc_${i}`] ||
      (v ? Object.entries(v).filter(([k, x]) => !k.startsWith('_') && k !== 'title' && typeof x === 'string').map(([, x]) => x).join('\n') : '');
    if (QA_EM_DASH_RE.test(desc)) add(fix, `invite_${low}_desc_dash`, `Invite ${L} description has an em dash.`, `invite.${low}.description`);
    if (UNFINISHED_COPY_RE.test(desc)) add(fix, `invite_${low}_desc_placeholder`, `Invite ${L} description has a placeholder like [name] or TBD.`, `invite.${low}.description`);
  });
  if (!variants.length && byType.webinar_titles && byType.webinar_titles.status === 'completed') {
    add(fix, 'invite_missing', 'The invite copy step finished but left no variants. Regenerate the invite copy.');
  }

  // Deck (v2): em dashes and placeholders in what the prospect reads.
  if ((job.portal_version || 'v1') === 'v2') {
    try {
      for (const sl of composeWebinarSlides(job)) {
        const text = [sl.headline, sl.sub].filter(Boolean).join(' ');
        if (QA_EM_DASH_RE.test(text)) add(fix, `deck_${sl.n}_dash`, `Deck slide ${sl.n} (${sl.step}) has an em dash.`, `deck.${sl.n}.headline`);
        if (UNFINISHED_COPY_RE.test(text)) add(fix, `deck_${sl.n}_placeholder`, `Deck slide ${sl.n} (${sl.step}) has a placeholder.`, `deck.${sl.n}.headline`);
      }
    } catch (e) { /* the deck is optional for QA */ }
  }

  // Leads and market size.
  const leadOut = byType.lead_list && byType.lead_list.output_data;
  const leads = Array.isArray(gen.leads) ? gen.leads.length : (leadOut && Array.isArray(leadOut.leads) ? leadOut.leads.length : 0);
  if (byType.lead_list && byType.lead_list.status === 'completed' && leads < 10) {
    add(look, 'few_leads', `Only ${leads} leads${gen.lead_warning ? ` (${String(gen.lead_warning).slice(0, 140)})` : ''}. Widen the ICP and rerun the lead search.`, 'icp.apollo_titles');
  }
  const tamTask = byType.tam_estimate && byType.tam_estimate.output_data;
  const tam = ov.tam_total ?? (tamTask && tamTask.tam_total) ?? gen.tam_total ?? (leadOut && leadOut.total) ?? null;
  if (tam == null || tam === '' || Number(tam) === 0) add(look, 'no_tam', 'No market size (TAM) yet.', 'override.tam_total');

  // Locations Apollo can't search on.
  const vague = (icp.apollo_geography || []).filter(g => /^(europe|global|worldwide|international|emea|apac|latam|asia|africa|middle east)$/i.test(String(g).trim()));
  if (vague.length) add(look, 'vague_geography', `Location "${vague.join('", "')}" is a region, not a country Apollo can search. List the countries instead.`, 'icp.apollo_geography');

  // ROI and gaps the call never covered.
  const seed = resolveRoiSeed(job);
  if (seed.ltv === '') add(look, 'no_ltv', 'Year 1 revenue per client is missing, so the ROI model is blank. Ask the closer.', 'override.roi_ltv');
  const gaps = [['prospect', 'offer_description'], ['angle', 'pain'], ['angle', 'result'], ['icp', 'role']]
    .filter(([sec, k]) => { const v = ext[sec] && ext[sec][k]; return v == null || v === '' || (Array.isArray(v) && !v.length); })
    .map(([sec, k]) => `brief.${sec}.${k}`);
  if (gaps.length) add(look, 'brief_gaps', `Not covered on the call: ${gaps.join(', ')}.`, gaps[0]);
  if (!job.rep_name) add(look, 'no_rep', 'No rep is assigned.', 'job.rep');

  const state = progress ? progress.state : (job.status === 'completed' ? 'done' : 'running');
  return {
    job_id: job.id,
    state,
    ready_to_send: state !== 'running' && !fix.length,
    fix,
    look,
    summary: state === 'running'
      ? 'Still building; check again when it is done.'
      : fix.length
        ? `${fix.length} thing${fix.length > 1 ? 's' : ''} to fix before sending${look.length ? `, ${look.length} to look at` : ''}.`
        : look.length ? `Ready to send. ${look.length} thing${look.length > 1 ? 's' : ''} worth a look.` : 'Ready to send.'
  };
}

// ── Library benchmarks — the numbers the webinar deck is allowed to claim ────
//
// The deck used to carry unlabelled schematic motifs precisely because nobody
// wanted invented figures in front of a prospect's real audience. These are the
// alternative: medians computed from the synced library, recomputed per request
// so they stay true as the library grows rather than being frozen into the HTML.
//
// MEDIAN, NOT MEAN, AND FLOOR-GATED. Two campaigns dominate the totals
// (187k and 317k invites), so a blended average describes those two clients and
// nobody else. And a client who never ran the call-booking motion books ~0.5% of
// attendees — averaging them in produces the "800 attendees, 4 calls" arithmetic
// Gary flagged, which reads as our result rather than as an unused motion. Only
// clients clearing ROI_MIN_BOOKED_PCT count toward the booking median, and the
// sample size travels with the number so a slide can cite it honestly.
function caseStudyBenchmarks(rows) {
  const median = (arr) => {
    const a = arr.filter(v => Number.isFinite(v)).sort((x, y) => x - y);
    if (!a.length) return null;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const round = (v, d) => (v == null ? null : Number(v.toFixed(d)));
  const pct = (n, d) => {
    const a = Number(n), b = Number(d);
    return (Number.isFinite(a) && Number.isFinite(b) && b > 0) ? (a / b) * 100 : null;
  };
  const ran = rows.filter(c => {
    const a = Number(c.total_attendees), b = Number(c.total_booked_calls);
    return Number.isFinite(a) && a > 0 && Number.isFinite(b) && (b / a) * 100 >= ROI_MIN_BOOKED_PCT;
  });
  return {
    clients:        ran.length,
    webinars:       ran.reduce((t, c) => t + (Number(c.webinars_run) || 0), 0),
    library_total:  rows.length,
    floor_pct:      ROI_MIN_BOOKED_PCT,
    invite_to_reg_pct:  round(median(ran.map(c => pct(c.total_registrations, c.total_invites))), 2),
    reg_to_attend_pct:  round(median(ran.map(c => pct(c.total_attendees, c.total_registrations))), 1),
    attend_to_book_pct: round(median(ran.map(c => pct(c.total_booked_calls, c.total_attendees))), 1),
    // Not a percentage — pct() would scale this by 100.
    attendees_per_run:  round(median(ran.map(c => {
      const a = Number(c.total_attendees), r = Number(c.webinars_run);
      return (Number.isFinite(a) && Number.isFinite(r) && r > 0) ? a / r : null;
    })), 0)
  };
}

async function listCaseStudies({ tab = null, limit = 100, applyFloor = true } = {}) {
  let path = `/rest/v1/case_study_clients?select=${CASE_STUDY_COLS}&order=client_name.asc&limit=${Math.min(Number(limit) || 100, 500)}`;
  // PostgREST array-contains. use_on_tabs is a Postgres text[], so the literal
  // has to be {"Calendar Invite"} — curly braces with the element quoted. JSON
  // bracket syntax (["Calendar Invite"]) parses without error and silently
  // matches nothing, which is exactly how this shipped broken the first time.
  //
  // The tab gate is a hard filter, not a ranking hint: a client with weak
  // invite-to-registration is never shown on Calendar Invite even when they are
  // strong proof elsewhere.
  if (tab) path += `&use_on_tabs=cs.${encodeURIComponent('{"' + String(tab).replace(/"/g, '\\"') + '"}')}`;
  const r = await supabaseRequest('GET', path);
  let rows = (Array.isArray(r.body) ? r.body : []).map(withFunnel);
  if (tab && RATIO_GATED_TABS.includes(tab)) {
    // Always label, so a rep pinning a sub-floor client can see that is what
    // they are doing rather than discovering it in front of a prospect.
    rows = rows.map(c => ({ ...c, below_booked_floor: !passesBookedFloor(c), booked_floor_pct: ROI_MIN_BOOKED_PCT }));
    if (applyFloor) {
      // The floor governs the AUTOMATIC pick, not the rep's. applyFloor=false is
      // how the rep-facing picker gets the full list: a weak overall ratio can
      // still be the right example for a prospect in that client's vertical,
      // and that judgement is the rep's to make.
      const before = rows.length;
      rows = rows.filter(c => !c.below_booked_floor);
      if (rows.length !== before) {
        console.log(`[case-studies] ${tab}: hid ${before - rows.length} client(s) below the ${ROI_MIN_BOOKED_PCT}% booked floor`);
      }
    }
    // Strongest first — the point of the tab is the best real comparison.
    rows.sort((a, b) => (b.attend_to_booked_pct || 0) - (a.attend_to_booked_pct || 0));
  }
  return rows;
}

// Alex's rule (2026-09-04 training): lead with the client whose market is
// closest to the prospect's, regardless of what they sell. Offering is the
// second axis. Business model is the third and has no data yet, so it is not
// faked — the slot is simply absent until the library carries it.
// A rep-typed TAM reaches us as a string — the portal stores whatever
// isNaN(Number(v)) ? v : Number(v) yields, so "1.1M" and "55k" arrive as text.
// Number() on those is NaN, which silently disabled the whole TAM match axis.
function parseHumanNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v == null || v === '') return null;
  const m = String(v).replace(/[,\s$€£]/g, '').match(/^([\d.]+)([kKmMbB]?)$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const u = m[2].toLowerCase();
  return u === 'k' ? n * 1e3 : u === 'm' ? n * 1e6 : u === 'b' ? n * 1e9 : n;
}

function matchCaseStudies(all, prospect) {
  const tam = parseHumanNumber(prospect && prospect.tam);
  const words = String((prospect && prospect.industry) || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
  const out = [];
  const used = new Set();

  const withTam = all.filter(c => Number.isFinite(c.tam) && c.tam > 0);
  if (tam && withTam.length) {
    const best = withTam.slice().sort((a, b) => Math.abs(a.tam - tam) - Math.abs(b.tam - tam))[0];
    if (best) { out.push({ axis: 'tam', axis_label: 'Similar market size', ...best }); used.add(best.id); }
  }
  if (words.length) {
    const scored = all.filter(c => !used.has(c.id)).map(c => {
      const hay = `${c.industries || ''} ${c.titles || ''} ${c.how_they_help || ''}`.toLowerCase();
      return { c, score: words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0) };
    }).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
    if (scored.length) { out.push({ axis: 'offering', axis_label: 'Similar offering', ...scored[0].c }); used.add(scored[0].c.id); }
  }
  return out;
}

// ── Webinar deck — nine beats ────────────────────────────────────────────────
// The storyline Alex teaches at 46:59-48:09 of the 2026-09-04 sales training.
// Extract writes the prospect-specific copy into extracted_data.webinar; where
// it could not (the call never covered that ground, the site says nothing), a
// generic beat is shown instead and LABELLED as generic.
//
// Why generic rather than invented: a fabricated "you are losing 25% of your
// changeover time" is worse than an honest placeholder, because a rep will read
// it aloud to a prospect who knows it is wrong. Every slide carries `source`
// so the portal can badge the difference and the rep knows what to replace.

const WEBINAR_STEPS = [
  { key: 'bold_claim',      step: 'The bold claim',      purpose: 'State the one thing they have not considered.' },
  { key: 'audience',        step: 'Who this is for',     purpose: 'Let them self-identify in one read.' },
  { key: 'problem',         step: 'The problem',         purpose: 'Name the thing they live with daily.' },
  { key: 'cost_of_waiting', step: 'The cost of waiting', purpose: 'Make a year of inaction concrete.' },
  { key: 'good_looks_like', step: 'What good looks like',purpose: 'Show the destination in their units.' },
  { key: 'case_study',      step: 'Proof',               purpose: 'One client who already did it.' },
  { key: 'how_it_goes',     step: 'How it goes',         purpose: 'Remove the fear of a long, vague engagement.' },
  { key: 'risks',           step: 'What could go wrong', purpose: 'Say their objections out loud before they do.' },
  { key: 'close',           step: 'The close',           purpose: 'One ask. Nothing to weigh up.' }
];

// Generic reference copy. Deliberately non-specific — it reads as a competent
// placeholder, never as a claim about this prospect's market.
function webinarFallback(key, ctx) {
  const who   = ctx.audience || 'the people you sell to';
  const offer = ctx.offering || 'what you do';
  const F = {
    bold_claim: {
      headline: 'The bottleneck is not where most people look.',
      sub: 'It is upstream of the thing everyone tries to fix first.',
      line: 'Ninety minutes on where the real constraint sits, and what moves once you find it.'
    },
    problem: {
      headline: 'The problem is not a lack of effort.',
      sub: 'It is that the effort goes into the wrong step.',
      line: `Most of ${who} are already working hard at this. That is exactly why it is frustrating.`
    },
    cost_of_waiting: {
      headline: 'Another year of this costs more than fixing it.',
      sub: 'Not in one big loss, but in the small ones that never get counted.',
      line: 'We will size it against your own numbers on the call rather than quote an average.'
    },
    good_looks_like: {
      headline: 'A predictable month, not a lucky one.',
      sub: 'Same team, same capacity, a repeatable result.',
      line: 'The change is in the system, not in working harder.'
    },
    case_study: {
      headline: 'A client who already did this.',
      sub: 'Same problem, same constraints, a measured result.',
      line: '',
      before: 'Where they started.',
      after: 'Where they got to, and how long it took.'
    },
    how_it_goes: {
      headline: 'You will know early whether it is working.',
      sub: 'We measure first, change one thing, then you decide.',
      line: 'No wholesale rollout on day one. It gets proved on a small slice, on your numbers.'
    },
    risks: {
      headline: 'What could go wrong.',
      sub: 'The four things worth asking about before you commit.',
      risks: [
        { risk: '"It costs more than it returns."',      answer: 'The first milestone is sized so the return is visible before the bulk of the spend.' },
        { risk: '"It does not work for us."',            answer: 'We prove it on one slice first. If it does not move, you have lost weeks, not a year.' },
        { risk: '"We get left to figure it out alone."', answer: 'There is a named person and a fixed cadence, not a shared inbox.' },
        { risk: '"We do not have the time."',            answer: 'The work that needs your team is front-loaded and measured in hours, not weeks.' }
      ]
    },
    close: {
      headline: 'You could do this yourself.',
      sub: `Most teams cannot spare the months it takes to get ${offer} right by trial and error.`,
      line: 'We have already made the mistakes. You keep the method either way.',
      cta: 'Book a 30-minute working session'
    }
  };
  return F[key] || null;
}

/**
 * Builds the nine-slide deck for a job.
 * Slide 2 ("Who this is for") is composed from the ICP rather than written by
 * the model — it is the one beat that is pure restatement of structured data.
 */
function composeWebinarSlides(job) {
  const ext   = (job && job.extracted_data) || {};
  const icp   = ext.icp || {};
  const wb    = ext.webinar || {};
  const ov    = ext._overrides || {};
  const titles = (icp.apollo_titles || []).slice(0, 3).join(', ');
  const geo    = geoShortLabel(icp);
  const ind    = icpIndustryLabel(icp);
  // offering is spliced into a sentence, so it has to be a SHORT noun phrase.
  // offer_description is a full paragraph — using it produced a run-on close
  // slide ("...the months it takes to get <three sentences> right").
  const offeringName = (ext.prospect && ext.prospect.offering_name) || '';
  const ctx = {
    audience: icp.role || titles || 'the people you sell to',
    offering: (offeringName && offeringName.length <= 40) ? offeringName : 'this'
  };

  return WEBINAR_STEPS.map((meta, i) => {
    const n = i + 1;
    // Rep overrides win, exactly as they do everywhere else in the portal.
    const ovHead = ov[`slide_${n}_headline`];
    const ovSub  = ov[`slide_${n}_sub`];

    let body, source;
    if (meta.key === 'audience') {
      // icp.role is documented as a human-readable phrase but in practice often
      // holds a comma list of titles, so it cannot be dropped into a sentence.
      // Render the seats as a list instead — unambiguous, and no pluralisation
      // or article guessing to get wrong ("You are owner in professional...").
      const cap   = t => t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
      const seats = (icp.apollo_titles && icp.apollo_titles.length
                      ? icp.apollo_titles
                      : String(icp.role || '').split(','))
                    .map(t => cap(String(t || '').trim())).filter(Boolean).slice(0, 3);
      // company_size is free text and is often a whole sentence ("Any size — from
      // small independent security firms to large system integrators"), which
      // read as "In security services, typically Any size — from small…".
      // A short value is spliced; anything sentence-shaped stands on its own.
      const size = String(icp.company_size || '').trim().replace(/\.$/, '');
      const sizeIsShort = size && size.length <= 26 && !/[—–;,]/.test(size);
      const subBits = [ind && `In ${ind}`, sizeIsShort && `typically ${size}`].filter(Boolean);
      const lineBits = [!sizeIsShort && size, geo].filter(Boolean);
      body = seats.length
        ? { headline: `Built for ${seats.join(' · ')}`,
            sub: subBits.length ? subBits.join(', ') + '.' : 'Built for one seat, not a general audience.',
            line: lineBits.join(' · ') }
        : null;
      source = body ? 'icp' : 'fallback';
      if (!body) body = { headline: 'This is for a specific seat.', sub: 'If it is not yours, the next ninety minutes will not land.', line: '' };
    } else {
      const written = wb[meta.key];
      const hasCopy = written && typeof written === 'object' && (written.headline || (written.risks && written.risks.length));

      // A rep-written proof beats extraction and the fallback both: the rep
      // knows a client result the call never mentioned. Client + result are
      // enough to render; before/after are optional colour.
      const repProof = (meta.key === 'case_study' && ov.proof_client && ov.proof_result)
        ? { headline: String(ov.proof_client), sub: String(ov.proof_result), line: '',
            before: ov.proof_before ? String(ov.proof_before) : null,
            after:  ov.proof_after  ? String(ov.proof_after)  : null }
        : null;

      body   = repProof || (hasCopy ? written : webinarFallback(meta.key, ctx));
      // The proof beat is the one slide a generic fallback cannot carry. "A
      // client who already did this" in the middle of an otherwise specific
      // deck reads as unfinished, and a rep would have to talk over it. It is
      // marked 'missing' rather than 'fallback' so the portal can hide it from
      // the prospect while still showing the rep that it needs filling.
      source = repProof ? 'rep' : hasCopy ? 'extracted' : (meta.key === 'case_study' ? 'missing' : 'fallback');
    }

    return {
      n,
      step: meta.step,
      purpose: meta.purpose,
      headline: ovHead || (body && body.headline) || '',
      sub:      ovSub  || (body && body.sub) || '',
      line:     (body && body.line) || '',
      before:   (body && body.before) || null,
      after:    (body && body.after) || null,
      risks:    (body && body.risks) || null,
      cta:      (body && body.cta) || null,
      // 'extracted' = written for this prospect; 'icp' = composed from their own
      // filters; 'fallback' = generic reference copy the rep should replace.
      source:   (ovHead || ovSub) ? 'override' : source
    };
  });
}

// ── DB helpers — jobs & tasks ─────────────────────────────────────────────────
async function createJob(email, websiteUrl, brief, repName = null, linkedinUrl = null, portalVersion = 'v2') {
  // Website precedence: rep-entered → email domain (only if not free-mail).
  // Free-mail domains (gmail.com, yahoo.com, etc.) are explicitly excluded because
  // they tell us nothing about the prospect's company website.
  const emailDomain = (email || '').split('@')[1] || '';
  const fallbackDomain = isFreeMailDomain(emailDomain) ? null : emailDomain;
  const domain = websiteUrl || fallbackDomain;
  const prospectCompany = brief?.prospect?.company || null;
  const prospectName    = brief?.prospect?.contact_name || null;
  const r = await supabaseRequest('POST', '/rest/v1/jobs', {
    prospect_email:        email,
    prospect_website:      domain || null,
    prospect_company:      prospectCompany,
    prospect_name:         prospectName,
    prospect_linkedin_url: linkedinUrl || null,
    rep_name:              repName || null,      // B5 fix: persist rep at job creation
    // Pinned per job: reps stay on v1 while v2 is proved out, and an old job
    // keeps rendering the way it was generated.
    portal_version:        portalVersion === 'v1' ? 'v1' : 'v2',
    extracted_data:        brief || null,
    status:                'processing'
  }, { 'Prefer': 'return=representation' });
  if (r.status >= 400) throw new Error(`createJob failed: ${r.status} ${JSON.stringify(r.body)}`);
  return Array.isArray(r.body) ? r.body[0] : r.body;
}

// Idempotent: unique constraint on (job_id, task_type) — duplicates silently ignored
async function createTasks(jobId, taskTypes) {
  const rows = taskTypes.map(t => ({
    job_id:        jobId,
    task_type:     t,
    status:        'pending',
    attempt_count: 0,
    max_attempts:  2
  }));
  const r = await supabaseRequest('POST', '/rest/v1/tasks', rows,
    { 'Prefer': 'return=representation,resolution=ignore-duplicates' });
  if (r.status >= 400) throw new Error(`createTasks failed: ${r.status}`);
  return Array.isArray(r.body) ? r.body : [r.body];
}

async function claimTask(taskId) {
  const r = await supabaseRequest('PATCH',
    `/rest/v1/tasks?id=eq.${taskId}&status=eq.pending`,
    { status: 'processing', started_at: new Date().toISOString(), updated_at: new Date().toISOString(), worker_version: BUILD_SHA },
    { 'Prefer': 'return=representation' }
  );
  if (r.status >= 400) return false;
  return Array.isArray(r.body) && r.body.length > 0;
}

async function completeTask(taskId, outputData, assetUrl) {
  await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${taskId}`, {
    status:       'completed',
    output_data:  outputData || null,
    asset_url:    assetUrl || null,
    completed_at: new Date().toISOString(),
    updated_at:   new Date().toISOString()
  });
}

// retryTask: increment attempt_count and reset to pending (up to max_attempts)
async function retryOrFailTask(task, errorMessage) {
  const attempts = (task.attempt_count || 0) + 1;
  if (attempts < (task.max_attempts || 2)) {
    console.log(`[worker] Retrying ${task.task_type} (attempt ${attempts}/${task.max_attempts})`);
    await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${task.id}`, {
      status:        'pending',
      attempt_count: attempts,
      error_message: `Attempt ${attempts} failed: ${errorMessage}`,
      started_at:    null,
      updated_at:    new Date().toISOString()
    });
  } else {
    await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${task.id}`, {
      status:        'failed',
      attempt_count: attempts,
      error_message: errorMessage,
      updated_at:    new Date().toISOString()
    });
  }
}

async function needsInputTask(taskId, errorMessage) {
  await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${taskId}`, {
    status:        'needs_input',
    error_message: errorMessage,
    updated_at:    new Date().toISOString()
  });
}

async function getJob(jobId) {
  const r = await supabaseRequest('GET', `/rest/v1/jobs?id=eq.${jobId}&limit=1`);
  if (r.status !== 200 || !Array.isArray(r.body) || !r.body.length) return null;
  return r.body[0];
}

async function updateJobExtractedData(jobId, extractedData) {
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
    extracted_data: extractedData,
    updated_at:     new Date().toISOString()
  });
}

// Merge a worker-produced brief into a rep-confirmed one. Existing values
// (the brief the rep submitted via Step 2) WIN over fresh extraction for
// every field — the rep already confirmed those values, the worker shouldn't
// quietly clobber them when Claude happens to return null this pass.
//
// Exceptions:
//   - _meta: always fresh (worker stamps transcript + website source info).
//   - _provenance: union with existing winning per key — preserves the
//     transcript|inferred|missing tags the rep saw, but lets the worker fill
//     in tags for fields that didn't exist before.
//   - _generated, _overrides: untouched (those are managed elsewhere).
//
// Arrays are not deep-merged — existing wins entirely. Mixing arrays gets
// dicey (think apollo_titles, apollo_geography) and we'd rather keep the
// rep's curated list than auto-merge a Claude rerun into it.
function mergeBrief(existing, fresh) {
  if (!existing || typeof existing !== 'object') return fresh;
  if (!fresh    || typeof fresh    !== 'object') return existing;
  const out = { ...existing };
  for (const key of Object.keys(fresh)) {
    if (key === '_meta') { out[key] = fresh[key]; continue; }
    if (key === '_provenance') {
      out[key] = { ...(fresh[key] || {}), ...(existing[key] || {}) };
      continue;
    }
    if (key === '_generated' || key === '_overrides' || key === '_source') continue;
    const ev = existing[key];
    const fv = fresh[key];
    const isPlainObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
    if (ev == null || ev === '') {
      out[key] = fv;
    } else if (isPlainObj(ev) && isPlainObj(fv)) {
      out[key] = mergeBrief(ev, fv);
    } // else: existing scalar/array wins — keep it
  }
  return out;
}

// The brief sections a rep (or an agent) may edit, and the merge they share.
// `webinar` holds the nine extracted deck beats.
const BRIEF_SECTIONS = ['prospect', 'icp', 'metrics', 'angle', 'context', 'situation', 'verbatim', 'titles', 'webinar'];

function mergeBriefSections(existingBrief, patchBrief) {
  const out = { ...(existingBrief || {}) };   // keeps _meta, _overrides, _generated
  for (const sec of BRIEF_SECTIONS) {
    const v = patchBrief && patchBrief[sec];
    if (v === undefined) continue;
    const cur = out[sec];
    out[sec] = (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !Array.isArray(cur))
      ? { ...cur, ...v }
      : v;
  }
  return out;
}

async function updateJobBrandData(jobId, brandData) {
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
    brand_data: brandData,
    updated_at: new Date().toISOString()
  });
}

async function updateJobResearchData(jobId, researchData) {
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
    research_data: researchData,
    updated_at:    new Date().toISOString()
  });
}

async function updateJobStatus(jobId, status) {
  const patch = { status, updated_at: new Date().toISOString() };
  if (status === 'completed' || status === 'failed') patch.completed_at = new Date().toISOString();
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, patch);
}

// Self-repair for a job whose steps all finished but whose status never
// flipped. A 'skipped' tam_estimate used to block it (see isTerminal in
// checkAndSpawnStageTasks), and the worker never revisits a finished job, so
// such a job stayed "processing" and its portal polled forever. Run from the
// read paths, it settles the next time anyone opens the job or checks its
// progress. It must never race the worker: the pipeline has to be complete
// (the Stage 3 calendar step exists) and nothing touched for two minutes.
// No job_complete notification — the job finished long ago.
const SETTLED_TASK_STATES = ['completed', 'failed', 'needs_input', 'skipped'];
async function settleStaleJobStatus(job, tasks) {
  if (!job || !['pending', 'processing'].includes(job.status) || !Array.isArray(tasks) || !tasks.length) return null;
  if (!tasks.some(t => t.task_type === 'calendar_visual')) return null;
  if (!tasks.every(t => SETTLED_TASK_STATES.includes(t.status))) return null;
  const quietSince = Date.now() - 2 * 60 * 1000;
  const touched = [job.updated_at, ...tasks.map(t => t.updated_at || t.completed_at)]
    .map(v => Date.parse(v)).filter(Number.isFinite);
  if (touched.some(t => t > quietSince)) return null;
  const finalStatus = tasks.some(t => t.status === 'failed') ? 'failed' : 'completed';
  await updateJobStatus(job.id, finalStatus);
  console.log(`[self-repair] job ${job.id}: every step finished, status ${job.status} → ${finalStatus}`);
  return finalStatus;
}

// ── Phase 4: In-app notification helper ───────────────────────────────────────
async function createNotification({ type, title, body = null, callId = null, jobId = null, repId = null }) {
  try {
    await supabaseRequest('POST', '/rest/v1/notifications',
      { type, title, body, call_id: callId, job_id: jobId, rep_id: repId, read: false },
      { 'Prefer': 'return=minimal', 'Content-Profile': 'public' }
    );
  } catch(e) {
    console.warn('[notif] Failed to create notification:', e.message);
  }
}

async function getTasksByJobId(jobId) {
  const r = await supabaseRequest('GET', `/rest/v1/tasks?job_id=eq.${jobId}&order=created_at.asc`);
  if (r.status !== 200) return [];
  return Array.isArray(r.body) ? r.body : [];
}

async function getRecentJobsByEmail(email, limit = 5) {
  const r = await supabaseRequest(
    'GET',
    `/rest/v1/jobs?prospect_email=eq.${encodeURIComponent(email)}&order=updated_at.desc&limit=${limit}`
  );
  if (r.status !== 200 || !Array.isArray(r.body)) return [];
  return r.body;
}

// Build a Map<apollo_id, enriched_lead> from this prospect's previous jobs.
// Used by lead_list + rerun-apollo to skip the people/match Apollo call (1
// credit per lead) when the same lead was already enriched on an earlier run
// for the same prospect_email. We only seed from rows where `revealed === true`
// — those are the leads that actually had a successful Apollo match.
async function getCachedApolloEnrichments(email, currentJobId = null) {
  if (!email) return new Map();
  // Scan the last 20 jobs for this prospect — enough to cover months of reruns
  // without scanning the whole table. Skip the current job to avoid pulling
  // half-written state during rerun-apollo.
  const r = await supabaseRequest(
    'GET',
    `/rest/v1/jobs?prospect_email=eq.${encodeURIComponent(email)}&select=id,extracted_data&order=updated_at.desc&limit=20`
  );
  if (r.status !== 200 || !Array.isArray(r.body)) return new Map();
  const cache = new Map();
  for (const row of r.body) {
    if (currentJobId && row.id === currentJobId) continue;
    const leads = row.extracted_data?._generated?.leads;
    if (!Array.isArray(leads)) continue;
    for (const l of leads) {
      if (!l || !l.apollo_id || !l.revealed) continue;
      if (cache.has(l.apollo_id)) continue; // first (newest) wins
      cache.set(l.apollo_id, {
        name:         l.name || null,
        email:        l.email || null,
        company_size: l.company_size || null,
        website:      l.website || null,
        linkedin_url: l.linkedin_url || null,
        photo_url:    l.photo_url || null,
        headline:     l.headline || null
      });
    }
  }
  return cache;
}

async function getPendingTasks(limit = 5) {
  const r = await supabaseRequest('GET', `/rest/v1/tasks?status=eq.pending&order=created_at.asc&limit=${limit}`);
  if (r.status !== 200) return [];
  return Array.isArray(r.body) ? r.body : [];
}

async function getTaskOutput(jobId, taskType) {
  const r = await supabaseRequest('GET',
    `/rest/v1/tasks?job_id=eq.${jobId}&task_type=eq.${taskType}&limit=1`);
  if (r.status !== 200 || !Array.isArray(r.body) || !r.body.length) return null;
  return r.body[0];
}

// ── Utility ───────────────────────────────────────────────────────────────────
async function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => data += chunk);
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch(e) { resolve({}); } });
    req.on('error', reject);
  });
}
// Binary-safe body reader. Streams chunks into a Buffer and rejects once the
// running total crosses maxBytes — protects against huge uploads slipping past
// reverse-proxy limits. Used by the rep asset-upload endpoint.
async function parseBinaryBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        req.destroy();
        return reject(new Error(`Request body exceeded ${maxBytes} bytes`));
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ── Apify helper ──────────────────────────────────────────────────────────────
async function runApifyActor(actorId, input, timeoutMs = 90000) {
  const APIFY_TOKEN = process.env.APIFY_API_TOKEN;
  if (!APIFY_TOKEN) throw new Error('APIFY_API_TOKEN not set');

  // Start the run
  const startRes = await fetch(
    `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/runs?token=${APIFY_TOKEN}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(15000)
    }
  );
  if (!startRes.ok) {
    const text = await startRes.text();
    if (startRes.status === 401) throw new Error('Apify 401: invalid token');
    throw new Error(`Apify start failed: ${startRes.status} ${text.slice(0, 200)}`);
  }
  const startData = await startRes.json();
  const runId = startData.data?.id;
  const datasetId = startData.data?.defaultDatasetId;
  if (!runId) throw new Error('Apify: no run ID returned');

  // Poll for completion
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    const pollRes = await fetch(
      `https://api.apify.com/v2/actor-runs/${runId}?token=${APIFY_TOKEN}`,
      { signal: AbortSignal.timeout(8000) }
    );
    if (!pollRes.ok) continue;
    const pollData = await pollRes.json();
    const status = pollData.data?.status;
    if (status === 'SUCCEEDED') break;
    if (status === 'FAILED' || status === 'ABORTED' || status === 'TIMED-OUT') {
      throw new Error(`Apify run ${status}: ${runId}`);
    }
  }

  if (Date.now() >= deadline) throw new Error('Apify actor timeout');

  // Fetch results
  const itemsRes = await fetch(
    `https://api.apify.com/v2/datasets/${datasetId}/items?token=${APIFY_TOKEN}`,
    { signal: AbortSignal.timeout(10000) }
  );
  if (!itemsRes.ok) throw new Error(`Apify dataset fetch failed: ${itemsRes.status}`);
  return await itemsRes.json();
}

// ── GHL contact lookup ────────────────────────────────────────────────────────
const GHL_API_KEY     = process.env.GHL_API_KEY;
const GHL_LOCATION_ID = process.env.GHL_LOCATION_ID;

async function lookupGHLContact(email) {
  if (!GHL_API_KEY || !GHL_LOCATION_ID) {
    console.log('[GHL] No credentials — skipping contact lookup');
    return null;
  }
  try {
    // GHL v2 — /contacts/search/duplicate is the canonical "find one contact by
    // email" endpoint. The older /contacts/?email=… returns 422 ("property email
    // should not exist") on the v2 API as of 2026-05.
    const url = `https://services.leadconnectorhq.com/contacts/search/duplicate?locationId=${GHL_LOCATION_ID}&email=${encodeURIComponent(email)}`;
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${GHL_API_KEY}`,
        'Version': '2021-07-28',
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) { console.warn('[GHL] Lookup failed:', res.status); return null; }
    const data = await res.json();
    const contact = data.contact;
    if (!contact) return null;
    const trim = (s) => typeof s === 'string' ? s.trim() : s;
    const name = [trim(contact.firstName), trim(contact.lastName)].filter(Boolean).join(' ').trim() || null;
    const company = trim(contact.companyName) || trim(contact.company) || null;
    const website = trim(contact.website) || null;
    // Custom fields on the v2 duplicate endpoint don't carry the field NAME (only
    // the location-specific field ID). Resolving IDs → names requires a separate
    // call to /locations/{id}/customFields. Cheap pattern-match works for the
    // one field we actually need here: a LinkedIn URL is recognisable by value.
    const customFields = contact.customField || contact.customFields || [];
    let linkedinUrl = null;
    for (const f of customFields) {
      const v = f.value || f.fieldValue || f.fieldValueString || '';
      if (typeof v === 'string' && /linkedin\.com\/(in|company)\//i.test(v)) {
        linkedinUrl = v.trim();
        break;
      }
    }
    // assignedTo carries the GHL user ID of the rep who owns this contact.
    // Some GHL tenants only surface it on GET /contacts/:id, so accept a
    // second-level fallback by reading `assigned` (older shape) too.
    const ghlUserId = contact.assignedTo || contact.assigned_to || contact.assigned || null;
    console.log(`[GHL] Found contact: ${name} @ ${company}${linkedinUrl ? ' (LinkedIn ✓)' : ''}${ghlUserId ? ` (assignedTo=${ghlUserId})` : ''}`);
    return {
      id: contact.id || null,   // needed to query this contact's opportunities
      name, company, website, title: null, linkedin_url: linkedinUrl,
      ghl_user_id: ghlUserId
    };
  } catch(e) {
    console.warn('[GHL] Lookup error:', e.message);
    return null;
  }
}

// ── GHL opportunity owner lookup ─────────────────────────────────────────────
// Reps care about the OPPORTUNITY owner, not the contact owner — in GHL those
// can diverge (intake auto-assigns the contact to a default user, then the
// deal moves to whichever rep is actively working it). We pick the most
// recently updated opportunity and return its assignedTo user ID. Falls back
// to null if the contact has no opportunities yet.
async function lookupGHLOpportunityOwner(contactId) {
  if (!GHL_API_KEY || !GHL_LOCATION_ID || !contactId) return null;
  try {
    const url = `https://services.leadconnectorhq.com/opportunities/search?location_id=${GHL_LOCATION_ID}&contact_id=${encodeURIComponent(contactId)}`;
    const res = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${GHL_API_KEY}`,
        'Version': '2021-07-28',
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) { console.warn('[GHL/opp] Lookup failed:', res.status); return null; }
    const data = await res.json();
    const opps = Array.isArray(data.opportunities) ? data.opportunities : [];
    if (!opps.length) return null;
    // Most recently updated first (active pipeline deals tend to sit at the top).
    opps.sort((a, b) => new Date(b.updatedAt || b.dateUpdated || 0) - new Date(a.updatedAt || a.dateUpdated || 0));
    const top = opps[0];
    const owner = top.assignedTo || top.assigned_to || top.assigned || null;
    console.log(`[GHL/opp] contact ${String(contactId).slice(0,8)} → ${opps.length} opps, top "${top.name || top.title || top.id}" assignedTo=${owner || 'unassigned'}`);
    return owner ? { ghl_user_id: owner, opportunity_id: top.id, opportunity_name: top.name || null } : null;
  } catch(e) {
    console.warn('[GHL/opp] error:', e.message);
    return null;
  }
}

// ── Sales rep lookup (GHL user ID → app rep slug) ────────────────────────────
// sales_assets.sales_reps maps GHL `assignedTo` IDs to the rep slugs the app
// already uses ('melissa' | 'ryan' | 'armando'). Cached for 5 minutes so the
// prefetch flow doesn't pay a Supabase round-trip per request.
let _repCache = { rows: null, fetchedAt: 0 };
const REP_CACHE_TTL = 5 * 60 * 1000;

async function loadActiveReps() {
  const fresh = _repCache.rows && (Date.now() - _repCache.fetchedAt < REP_CACHE_TTL);
  if (fresh) return _repCache.rows;
  try {
    // SELECT * so any new columns (e.g. `email` for speaker matching in
    // Fireflies transcripts) become available without a code redeploy —
    // operators can add the column via Supabase UI and populate it.
    const r = await supabaseRequest('GET',
      '/rest/v1/sales_reps?select=*');
    if (r.status === 200 && Array.isArray(r.body)) {
      _repCache = { rows: r.body, fetchedAt: Date.now() };
    } else {
      console.warn('[sales_reps] load failed:', r.status, JSON.stringify(r.body).slice(0, 200));
      _repCache = { rows: [], fetchedAt: Date.now() };
    }
  } catch(e) {
    console.warn('[sales_reps] load error:', e.message);
    _repCache = { rows: [], fetchedAt: Date.now() };
  }
  return _repCache.rows;
}

async function getRepByGhlUserId(ghlUserId) {
  if (!ghlUserId) return null;
  const rows = await loadActiveReps();
  return rows.find(r => r.active && r.ghl_user_id === ghlUserId) || null;
}

async function getRepBySlug(slug) {
  if (!slug) return null;
  const rows = await loadActiveReps();
  return rows.find(r => r.active && r.slug === slug) || null;
}

// ── GHL user directory (id → name / email) ───────────────────────────────────
// One GET against GHL's /users/ endpoint per location, cached for 5 minutes.
// Three callers share it: syncRepEmailsFromGHL(), GET /api/diag/ghl-users, and
// the Settings → Sales Reps picker, which needs the whole roster so an admin
// can search a new rep by name or email. Never throws — an unreachable GHL
// returns { ok:false, users:[] } and each caller decides whether that's fatal.
let _ghlUserCache = { rows: null, fetchedAt: 0 };
const GHL_USER_CACHE_TTL = 5 * 60 * 1000;

async function fetchGHLUsers({ force = false } = {}) {
  if (!GHL_API_KEY || !GHL_LOCATION_ID) {
    return { ok: false, error: 'GHL_API_KEY / GHL_LOCATION_ID not set', users: [] };
  }
  const fresh = _ghlUserCache.rows && (Date.now() - _ghlUserCache.fetchedAt < GHL_USER_CACHE_TTL);
  if (fresh && !force) return { ok: true, users: _ghlUserCache.rows, cached: true };
  try {
    const r = await fetch(`https://services.leadconnectorhq.com/users/?locationId=${GHL_LOCATION_ID}`, {
      headers: { 'Authorization': `Bearer ${GHL_API_KEY}`, 'Version': '2021-07-28' },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return { ok: false, error: `GHL /users returned ${r.status}`, users: [] };
    const data = await r.json();
    // Collapse runs of whitespace: GHL stores trailing spaces in firstName for
    // some users, which is where the stored "Melissa  Fredericks" came from.
    const users = (data.users || []).map(u => ({
      id:    u.id,
      name:  [u.firstName, u.lastName].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || u.name || null,
      email: String(u.email || '').trim().toLowerCase() || null
    }));
    _ghlUserCache = { rows: users, fetchedAt: Date.now() };
    return { ok: true, users };
  } catch (e) {
    return { ok: false, error: 'GHL /users fetch failed: ' + e.message, users: [] };
  }
}

// Derive a rep slug from a display name, dodging the slugs already in use.
// "Jason Long" → jason; if `jason` is taken (Jason Bern got there first) →
// jasonl, jasonlo, … then jason2, jason3. Slug is the join key on
// jobs.rep_name, so it has to be stable and collision-free before insert.
function deriveRepSlug(displayName, taken) {
  const clean = String(displayName || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const parts = clean.split(/[^a-z0-9]+/).filter(Boolean);
  const first = parts[0] || 'rep';
  const last  = parts[1] || '';
  const used  = new Set(taken || []);
  if (!used.has(first)) return first;
  for (let i = 1; i <= last.length; i++) {
    const cand = first + last.slice(0, i);
    if (!used.has(cand)) return cand;
  }
  for (let n = 2; n < 100; n++) {
    if (!used.has(first + n)) return first + n;
  }
  return first + Date.now().toString(36).slice(-4);
}

// ── Unmapped GHL owners ──────────────────────────────────────────────────────
// When prefetch resolves an opportunity/contact owner that has no sales_reps
// row, the job lands with rep_name = NULL and that rep is invisible in every
// dropdown and filter pill. Auto-creating a rep row for each unknown owner is
// not an option — the GHL location holds 70+ users, most of them coaches, ops
// staff and external agencies. So we just remember the ID, and Settings →
// Sales Reps turns it into a one-click "add this person".
//
// In-memory, so a Render restart loses it; GET /api/sales-reps/unmapped also
// re-derives the same list from jobs with rep_name IS NULL, which doesn't.
const _unmappedOwners = new Map();
const UNMAPPED_OWNER_MAX = 50;

function recordUnmappedOwner(ghlUserId, prospectEmail, source) {
  if (!ghlUserId) return;
  const row = _unmappedOwners.get(ghlUserId)
    || { ghl_user_id: ghlUserId, hits: 0, prospects: [], source: source || null };
  row.hits     += 1;
  row.source    = source || row.source;
  row.last_seen = new Date().toISOString();
  if (prospectEmail && !row.prospects.includes(prospectEmail)) row.prospects.unshift(prospectEmail);
  row.prospects = row.prospects.slice(0, 5);
  _unmappedOwners.set(ghlUserId, row);
  // Bound the map — this process runs for days at a time.
  if (_unmappedOwners.size > UNMAPPED_OWNER_MAX) {
    const oldest = [..._unmappedOwners.entries()]
      .sort((a, b) => String(a[1].last_seen).localeCompare(String(b[1].last_seen)))[0];
    if (oldest) _unmappedOwners.delete(oldest[0]);
  }
}

// ── Sync sales_reps.email from GHL ────────────────────────────────────────────
// Source of truth for QS rep emails is GHL — each rep already has a
// ghl_user_id in sales_reps. This pulls the corresponding email (and refreshes
// display_name) from GHL's /users/ endpoint and writes it back. Used by the
// /api/admin/sync-rep-emails admin endpoint AND fired automatically at boot
// when any active rep is missing an email. The synced email then flows into
// getRepEmails() → _annotateTranscript() so Fireflies transcript turns get
// labeled [REP] vs [PROSPECT] correctly.
//
// Requires a one-time schema migration (Supabase SQL editor):
//   ALTER TABLE sales_reps ADD COLUMN IF NOT EXISTS email TEXT;
async function syncRepEmailsFromGHL() {
  if (!GHL_API_KEY || !GHL_LOCATION_ID) {
    return { ok: false, error: 'GHL_API_KEY / GHL_LOCATION_ID not set', synced: 0, missing: 0 };
  }
  // 1. Fetch all GHL users in this location. force:true — a sync run is exactly
  // when someone wants GHL's *current* values, not a 5-minute-old snapshot.
  const dir = await fetchGHLUsers({ force: true });
  if (!dir.ok) return { ok: false, error: dir.error, synced: 0, missing: 0 };
  const ghlUsers = dir.users;
  const byId = new Map(ghlUsers.map(u => [u.id, u]));

  // 2. Load every sales_rep row (active and inactive — we want to keep
  // historical rep records in sync too in case they're reactivated).
  const repsResp = await supabaseRequest('GET', '/rest/v1/sales_reps?select=*');
  if (repsResp.status !== 200 || !Array.isArray(repsResp.body)) {
    return { ok: false, error: `Supabase load failed: ${repsResp.status}`, synced: 0, missing: 0 };
  }
  const reps = repsResp.body;

  // 3. For each rep with a ghl_user_id, compare the cached email to GHL's
  // current email. PATCH only when there's a real diff to avoid noisy writes.
  let synced = 0;
  let missing = 0;
  const stillMissing = [];
  for (const rep of reps) {
    if (!rep.ghl_user_id) continue;
    const ghlUser = byId.get(rep.ghl_user_id);
    if (!ghlUser) {
      // Rep linked to a GHL user that no longer exists in this location.
      if (!rep.email) { missing++; stillMissing.push({ slug: rep.slug, ghl_user_id: rep.ghl_user_id, reason: 'ghl_user_not_found' }); }
      continue;
    }
    const ghlEmail = ghlUser.email || '';
    if (!ghlEmail) {
      if (!rep.email) { missing++; stillMissing.push({ slug: rep.slug, ghl_user_id: rep.ghl_user_id, reason: 'ghl_user_has_no_email' }); }
      continue;
    }
    const ghlName = ghlUser.name || rep.display_name || null;
    const currentEmail = String(rep.email || '').trim().toLowerCase();
    const patch = {};
    if (currentEmail !== ghlEmail) patch.email = ghlEmail;
    // Refresh display_name only when GHL has a non-empty name AND it differs.
    if (ghlName && rep.display_name !== ghlName) patch.display_name = ghlName;
    if (Object.keys(patch).length === 0) continue;
    // PATCH by whichever primary-key-shaped column the row actually has. If a
    // deployment ever changes the PK we surface the actual Supabase error body
    // through the response so the cause is debuggable from the curl output
    // instead of being hidden behind a generic message.
    try {
      const pkColumn = rep.id ? 'id' : (rep.ghl_user_id ? 'ghl_user_id' : 'slug');
      const pkValue  = rep[pkColumn];
      const pr = await supabaseRequest('PATCH', `/rest/v1/sales_reps?${pkColumn}=eq.${encodeURIComponent(pkValue)}`,
        patch, { 'Prefer': 'return=minimal' });
      if (pr.status >= 400) {
        const bodyStr = (typeof pr.body === 'string') ? pr.body : JSON.stringify(pr.body);
        console.warn(`[sync-reps] PATCH failed rep=${rep.slug || rep.id} pk=${pkColumn}=${pkValue} status=${pr.status} body=${bodyStr.slice(0, 500)}`);
        return {
          ok: false,
          error: `Supabase PATCH ${pr.status} for rep ${rep.slug || pkValue}: ${bodyStr.slice(0, 400)}`,
          patch_payload: patch,
          pk_used: { column: pkColumn, value: pkValue },
          rep_columns_seen: Object.keys(rep),
          synced,
          missing
        };
      }
      synced++;
    } catch (e) {
      console.warn(`[sync-reps] PATCH error for rep ${rep.slug || rep.id}: ${e.message}`);
    }
  }

  // 4. Bust the in-memory cache so getRepEmails() picks up the new values on
  // its next call without waiting out the 5-minute TTL.
  _repCache = { rows: null, fetchedAt: 0 };

  console.log(`[sync-reps] Synced ${synced} rep email/name updates from GHL · ${missing} still missing`);
  return { ok: true, synced, missing, still_missing: stillMissing, ghl_users_seen: ghlUsers.length, sales_reps_seen: reps.length };
}

// ── Speaker-role identification for Fireflies transcripts ─────────────────────
// Returns a lowercased Set of known QS rep email addresses, used to tag each
// transcript turn as [REP] or [PROSPECT] before the brief extractor sees it.
// Primary source: sales_reps.email column — populated automatically from GHL
// by syncRepEmailsFromGHL() (boot-time auto-sync + /api/admin/sync-rep-emails
// endpoint). Falls back to QS_REP_EMAILS env var (comma-separated) for ops
// who'd rather not lean on the DB sync path.
async function getRepEmails() {
  const out = new Set();
  (process.env.QS_REP_EMAILS || '').split(',').forEach(e => {
    const v = String(e || '').trim().toLowerCase();
    if (v && v.includes('@')) out.add(v);
  });
  try {
    const reps = await loadActiveReps();
    reps.forEach(r => {
      const fields = [r.email, r.work_email, r.primary_email];
      fields.forEach(f => {
        const v = String(f || '').trim().toLowerCase();
        if (v && v.includes('@')) out.add(v);
      });
      // Aliases column (jsonb array or comma string) if operators set it up.
      const aliases = Array.isArray(r.email_aliases)
        ? r.email_aliases
        : (typeof r.email_aliases === 'string' ? r.email_aliases.split(',') : []);
      aliases.forEach(a => {
        const v = String(a || '').trim().toLowerCase();
        if (v && v.includes('@')) out.add(v);
      });
    });
  } catch (_) { /* loadActiveReps already logs */ }
  return out;
}

// Build a labeled transcript string from raw Fireflies sentences + attendees.
// Each turn is prefixed [REP] / [PROSPECT] / [SPEAKER] based on speaker_name →
// attendee.email → rep-email lookup. Falls back to plain "Name: text" when no
// match is possible (so the extractor still gets the verbatim words).
//
// Why this matters: Call 1 transcripts are dominated by the rep pitching QS's
// methodology. Without speaker labels, the extractor's strongest signal for
// "result delivered" is often the rep's PITCH, not the prospect's actual
// product — producing webinar copy that describes QS's offer instead of the
// prospect's. Labels let the extract prompt source prospect-side fields from
// [PROSPECT] turns only and treat [REP] turns as context.
function _annotateTranscript(sentences, attendees, repEmailSet) {
  if (!Array.isArray(sentences) || sentences.length === 0) return { text: '', labeled: false, counts: { rep: 0, prospect: 0, unknown: 0 } };
  // Build name → email map from attendees (case-insensitive, whitespace-trimmed).
  const nameToEmail = new Map();
  const firstNameToEmail = new Map();
  (attendees || []).forEach(a => {
    const dn = String(a?.displayName || a?.display_name || '').trim().toLowerCase();
    const em = String(a?.email || '').trim().toLowerCase();
    if (!dn) return;
    if (em) nameToEmail.set(dn, em);
    const first = dn.split(/\s+/)[0];
    if (first && em && !firstNameToEmail.has(first)) firstNameToEmail.set(first, em);
  });
  const reps = repEmailSet || new Set();
  let rep = 0, prospect = 0, unknown = 0;
  const classify = (speakerName) => {
    const key = String(speakerName || '').trim().toLowerCase();
    if (!key) { unknown++; return 'SPEAKER'; }
    let email = nameToEmail.get(key);
    if (!email) {
      const first = key.split(/\s+/)[0];
      email = firstNameToEmail.get(first);
    }
    if (!email) { unknown++; return 'SPEAKER'; }
    if (reps.has(email)) { rep++; return 'REP'; }
    prospect++;
    return 'PROSPECT';
  };
  const lines = sentences
    .filter(s => s && s.text && String(s.text).trim().length > 0)
    .map(s => {
      const role = classify(s.speaker_name);
      const name = s.speaker_name || 'Speaker';
      // Scrub broken surrogate halves at the source — this text is both sent to
      // Claude and persisted to Supabase, and both reject lone surrogates.
      return stripLoneSurrogates(`[${role}] ${name}: ${String(s.text).trim()}`);
    });
  const labeled = (rep + prospect) > 0;
  return { text: lines.join('\n'), labeled, counts: { rep, prospect, unknown } };
}

// The one way a transcript becomes Claude context for the brief. Both the
// rep's New Job flow (/api/extract-brief) and the pipeline's `extract` task go
// through here, so a brief made by Grokbot (which creates the job and lets the
// pipeline extract) reads the same words as one made by hand. Before this the
// pipeline sent only Fireflies' summary of the call: unlabelled, so the rep's
// pitch read as the prospect's business, and short, so half the brief came
// back empty.
function buildTranscriptContext(detail, repEmails, { verbatimChars = 12000, summaryChars = 2000 } = {}) {
  const d = detail || {};
  const s = d.summary || {};
  const annotated = _annotateTranscript(d.sentences || [], d.meeting_attendees || [], repEmails);
  const rawSentences = annotated.text || (d.sentences || [])
    .filter(x => x.text && x.text.trim().length > 0)
    .map(x => `${x.speaker_name || 'Speaker'}: ${x.text.trim()}`)
    .join('\n');
  const summaryParts = [s.shorthand_bullet, s.overview, s.short_summary, s.action_items].filter(Boolean).join('\n\n');
  const labelLegend = annotated.labeled
    ? `SPEAKER LABELS — turns are tagged: [REP]=Quantum Scaling sales rep (the seller), [PROSPECT]=the buyer being pitched, [SPEAKER]=unknown role.\n` +
      `Rep emails matched: ${[...(repEmails || [])].slice(0, 4).join(', ') || '(none in env)'}; counts → rep:${annotated.counts.rep} prospect:${annotated.counts.prospect} unknown:${annotated.counts.unknown}.\n` +
      `STRICT RULE: extract prospect-side fields (offer_description, angle.*, verbatim.*, icp.*, situation.*) ONLY from [PROSPECT] turns. Treat [REP] turns as PITCH CONTEXT only — never use them as the source of what the prospect's business does, who its customers are, or what its results are. If a field can only be supported by [REP] turns, return null with _provenance "missing".\n\n`
    : '';
  const text = rawSentences
    ? `${labelLegend}VERBATIM TRANSCRIPT:\n${truncateChars(rawSentences, verbatimChars)}\n\nSUMMARY NOTES:\n${truncateChars(summaryParts, summaryChars)}`
    : truncateChars(summaryParts, verbatimChars + summaryChars);
  return { text, labeled: annotated.labeled, counts: annotated.counts, verbatimChars: rawSentences.length };
}

function invalidateRepCache() { _repCache = { rows: null, fetchedAt: 0 }; }

// Apollo people/match by email — used as a fallback when GHL has no contact data.
// Returns { linkedin_url, headshot_url, title, name, company } or null. Best-effort,
// 1 Apollo credit per call. Times out at 8s so the prefetch flow never hangs.
async function apolloMatchByEmail(email) {
  const apolloKey = process.env.APOLLO_API_KEY;
  if (!apolloKey || !email) return null;
  try {
    const r = await fetch('https://api.apollo.io/api/v1/people/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apolloKey },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) { console.warn('[Apollo match] HTTP', r.status); return null; }
    const data = await r.json();
    const p = data.person || {};
    const name = (p.first_name && p.last_name) ? `${p.first_name} ${p.last_name}`.trim() : (p.name || null);
    const company = (p.organization && p.organization.name) || p.organization_name || null;
    return {
      linkedin_url: p.linkedin_url || null,
      headshot_url: p.photo_url || null,
      title:        p.title || null,
      name:         name,
      company:      company
    };
  } catch(e) {
    console.warn('[Apollo match] error:', e.message);
    return null;
  }
}

// Extract a clean company name from a scraped <title> tag.
// Strips common suffix separators ('|', '–', '—', '-', ':') so
// "The 4FP Agency | Financial Planners" → "The 4FP Agency".
function companyFromWebsiteTitle(title) {
  if (!title || typeof title !== 'string') return null;
  const segments = title.split(/\s*[|–—\-:]\s*/);
  const first = segments[0]?.trim();
  if (!first || first.length < 2 || first.length > 60) return null;
  // Filter obvious non-companies (homepage labels, etc.)
  if (/^(home|welcome|index|untitled|page not found)$/i.test(first)) return null;
  return first;
}

// Free-mail providers — when an email lives on one of these, the email domain is
// not a reliable signal for the prospect's company website.
const FREE_MAIL_DOMAINS = new Set([
  'gmail.com','yahoo.com','outlook.com','hotmail.com','icloud.com','aol.com',
  'me.com','live.com','msn.com','protonmail.com','proton.me','gmx.com',
  'yandex.com','mail.com','zoho.com','fastmail.com','pm.me'
]);
function isFreeMailDomain(domain) {
  return FREE_MAIL_DOMAINS.has(String(domain || '').toLowerCase().trim());
}

// Normalize a website candidate from any source (GHL, history, email_domain,
// rep input). Returns null if the value is empty, a protocol-only string, or
// a free-mail domain — those are never the prospect's actual website. We saw
// GHL records auto-fill `website = outlook.com` from the contact's email,
// which then propagated through Step 1 as a misleading suggestion.
function cleanWebsiteCandidate(raw) {
  if (!raw) return null;
  const host = String(raw).trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  if (!host || host === 'http:' || host === 'https:') return null;
  if (isFreeMailDomain(host)) return null;
  return host;
}

// "Does this work-email domain match this company name?" — used to validate or
// fill the Website column from a contact's email when the proxy scrape didn't
// find a good URL (or returned something off-target like fca.org.uk for
// "Millennium Financial Group"). Loose substring match in both directions,
// after stripping common business-suffix tokens. Free-mail domains short-
// circuit to false — gmail tells us nothing about the company.
const _COMPANY_NAME_STOPWORDS = new Set([
  'the','and','of','llc','inc','ltd','corp','corporation','company','co',
  'group','holdings','holding','partners','partner','services','service',
  'associates','enterprises','agency','solutions','consulting','financial'
]);
function emailDomainMatchesCompany(emailDomain, companyName) {
  if (!emailDomain || !companyName) return false;
  emailDomain = String(emailDomain).toLowerCase().trim();
  if (isFreeMailDomain(emailDomain)) return false;
  // Domain core = registrable label (microsoft.com → "microsoft",
  // arrowrootfamilyoffice.com → "arrowrootfamilyoffice"). Subdomains stripped
  // by taking the first label before the dot.
  const domainCore = emailDomain.split('.')[0].replace(/[^a-z0-9]/g, '');
  if (domainCore.length < 3) return false;
  // Significant company tokens: ≥4 chars, not a generic business suffix.
  const tokens = normalizeToken(companyName).split(/\s+/)
    .filter(t => t.length >= 4 && !_COMPANY_NAME_STOPWORDS.has(t));
  if (!tokens.length) return false;
  return tokens.some(t => domainCore.includes(t) || t.includes(domainCore));
}

function normalizeToken(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function uniqueTokens(values, minLength = 3) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    for (const token of normalizeToken(value).split(/\s+/)) {
      if (!token || token.length < minLength) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

// ── Zoom Server-to-Server OAuth & API helper ─────────────────────────────────
// Zoom (unlike Fireflies' static key) issues a short-lived (~1h) account-level
// access token from client_id/client_secret/account_id. We cache it in module
// scope and refresh 60s before expiry — same shape as _repCache (loadActiveReps).
let _zoomToken = { token: null, fetchedAt: 0, expiresIn: 0 };
const ZOOM_TOKEN_BUFFER_MS = 60 * 1000; // refresh 1 min before Zoom's expiry

function invalidateZoomToken() { _zoomToken = { token: null, fetchedAt: 0, expiresIn: 0 }; }

// Credentials live in the DB (sales_assets.zoom_config, edited in Settings →
// Integrations), with ZOOM_* env vars as a fallback for local/bootstrap. Read
// only when a new token is minted (~hourly); invalidateZoomToken() after a save
// forces a re-read so newly-entered creds take effect immediately.
async function getZoomCreds() {
  let db = {};
  try {
    const r = await supabaseRequest('GET', '/rest/v1/zoom_config?order=id.asc&limit=1');
    db = (Array.isArray(r.body) ? r.body[0] : null) || {};
  } catch (e) { console.warn('[Zoom] config read failed, falling back to env:', e.message); }
  return {
    accountId: db.account_id    || process.env.ZOOM_ACCOUNT_ID    || '',
    clientId:  db.client_id     || process.env.ZOOM_CLIENT_ID     || '',
    secret:    db.client_secret || process.env.ZOOM_CLIENT_SECRET || ''
  };
}

// Returns a valid bearer token (cached) or null if creds are missing/invalid.
async function getZoomToken() {
  const expiresAt = _zoomToken.fetchedAt + _zoomToken.expiresIn * 1000 - ZOOM_TOKEN_BUFFER_MS;
  if (_zoomToken.token && Date.now() < expiresAt) return _zoomToken.token;

  const { accountId, clientId, secret } = await getZoomCreds();
  if (!accountId || !clientId || !secret) {
    console.warn('[Zoom] Missing credentials — set them in Settings → Integrations (or ZOOM_* env vars).');
    return null;
  }

  try {
    const basic = Buffer.from(`${clientId}:${secret}`).toString('base64');
    const res = await fetch('https://zoom.us/oauth/token', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ grant_type: 'account_credentials', account_id: accountId }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.error('[Zoom] Token fetch failed:', res.status, detail.slice(0, 200));
      return null;
    }
    const data = await res.json();
    _zoomToken = { token: data.access_token, fetchedAt: Date.now(), expiresIn: data.expires_in || 3600 };
    console.log(`[Zoom] Access token acquired (expires in ${_zoomToken.expiresIn}s)`);
    return _zoomToken.token;
  } catch (e) {
    console.error('[Zoom] Token fetch error:', e.message);
    return null;
  }
}

// Call a Zoom REST endpoint (path relative to https://api.zoom.us/v2/). Mirrors
// firefliesQuery. Returns the success payload on 2xx, the Zoom error JSON
// ({ code, message }) on a 4xx/5xx, or null on a network/timeout failure.
// On 401 the cached token is invalidated and the call retried once.
async function zoomQuery(endpoint, method = 'GET', body = null, _retried = false) {
  const token = await getZoomToken();
  if (!token) return null;
  try {
    const res = await fetch(`https://api.zoom.us/v2/${endpoint.replace(/^\//, '')}`, {
      method,
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000)
    });
    if (res.status === 401 && !_retried) { invalidateZoomToken(); return zoomQuery(endpoint, method, body, true); }
    const data = await res.json().catch(() => null);
    if (!res.ok) console.warn(`[Zoom] ${method} ${endpoint} → ${res.status}`, JSON.stringify(data || '').slice(0, 200));
    return data; // success payload, or Zoom error { code, message }
  } catch (e) {
    console.warn(`[Zoom] ${method} ${endpoint} error:`, e.message);
    return null;
  }
}

// ── Zoom transcript discovery (New Job picker + extract) ─────────────────────
// Parse a Zoom .VTT caption file into [{ speaker_name, text }] — the same shape
// _annotateTranscript() consumes, so Zoom reuses the existing REP/PROSPECT
// labeling. Zoom auto-transcripts often omit speaker names; then speaker_name is
// null and the extractor still gets the verbatim words (labeled=false).
function parseZoomVtt(vtt) {
  if (!vtt || typeof vtt !== 'string') return [];
  const blocks = vtt.replace(/\r/g, '').split(/\n\n+/);
  const out = [];
  for (const block of blocks) {
    if (/^\s*WEBVTT/.test(block)) continue; // header block (WEBVTT / Kind / Language)
    const textLines = block.split('\n')
      .map(l => l.trim())
      .filter(l => l && !/^\d+$/.test(l) && !l.includes('-->'));
    if (!textLines.length) continue;
    const joined = textLines.join(' ').trim();
    if (!joined) continue;
    // "Speaker Name: text" — speaker must look like a name (short, ≤5 words)
    const m = joined.match(/^([A-Za-z][A-Za-z0-9 .'’-]{0,38}):\s+(.+)$/);
    let speaker = null, text = joined;
    if (m && m[1].trim().split(/\s+/).length <= 5) { speaker = m[1].trim(); text = m[2].trim(); }
    const last = out[out.length - 1];
    if (last && last.speaker_name === speaker) last.text += ' ' + text;
    else out.push({ speaker_name: speaker, text });
  }
  return out;
}

// Download a Zoom recording file (the transcript VTT). The access token rides as
// a query param so it survives Zoom's redirect to signed storage. Returns raw text.
async function downloadZoomFile(url, _retried = false) {
  const token = await getZoomToken();
  if (!token || !url) return null;
  try {
    const sep = url.includes('?') ? '&' : '?';
    const res = await fetch(`${url}${sep}access_token=${encodeURIComponent(token)}`, {
      redirect: 'follow', signal: AbortSignal.timeout(15000)
    });
    if (res.status === 401 && !_retried) { invalidateZoomToken(); return downloadZoomFile(url, true); }
    if (!res.ok) { console.warn('[Zoom] file download failed:', res.status); return null; }
    return await res.text();
  } catch (e) { console.warn('[Zoom] file download error:', e.message); return null; }
}

// Fetch + parse a single Zoom recording's transcript by meeting UUID. Used by
// extract (which only has the stored uuid). Shaped like a Fireflies detail:
// { id, title, date, duration, meeting_attendees, sentences, summary }.
async function fetchZoomTranscriptDetail(uuid) {
  if (!uuid) return null;
  try {
    const enc = encodeURIComponent(encodeURIComponent(uuid)); // Zoom requires double-encoded UUIDs
    const rec = await zoomQuery(`meetings/${enc}/recordings`);
    if (!rec || rec.code) { console.warn('[Zoom] recording fetch failed for', uuid, rec && rec.code); return null; }
    const base = { id: uuid, title: rec.topic || null, date: rec.start_time || null, duration: rec.duration || 0, meeting_attendees: [], summary: {} };
    const tf = (rec.recording_files || []).find(f => f.file_type === 'TRANSCRIPT');
    if (!tf || !tf.download_url) return { ...base, sentences: [] };
    const vtt = await downloadZoomFile(tf.download_url);
    return { ...base, sentences: vtt ? parseZoomVtt(vtt) : [] };
  } catch (e) { console.warn('[Zoom] fetchZoomTranscriptDetail error:', e.message); return null; }
}

// Participant emails for a past Zoom meeting (Report API, Pro+). Cached by uuid
// — a finished meeting's roster never changes, and the recent set is shared
// across prospects so the cache warms fast. Returns [] if the call simply has
// no participant data, or null if the scope/plan is missing (caller stops).
const _zoomParticipantsCache = new Map(); // uuid -> [{ email, displayName }]
async function zoomParticipants(uuid, _retried) {
  if (_zoomParticipantsCache.has(uuid)) return _zoomParticipantsCache.get(uuid);
  const enc = encodeURIComponent(encodeURIComponent(uuid));
  const rep = await zoomQuery(`report/meetings/${enc}/participants?page_size=300`);
  if (rep && rep.code) {
    // Missing report scope (4711) makes the whole scan pointless → signal stop.
    if (rep.code === 4711 || /scope/i.test(rep.message || '')) return null;
    // The Report API has a tight per-second cap — back off once on 429.
    if ((rep.code === 429 || /per-second|rate limit/i.test(rep.message || '')) && !_retried) {
      await new Promise(r => setTimeout(r, 1300));
      return zoomParticipants(uuid, true);
    }
    return []; // per-meeting issue (no report for this call / not found) — skip
  }
  if (!rep) return [];                      // transient error — don't cache, just skip
  const list = Array.isArray(rep.participants)
    ? rep.participants.map(p => ({ email: (p.user_email || '').toLowerCase() || null, displayName: p.name || null }))
    : [];
  _zoomParticipantsCache.set(uuid, list);
  return list;
}

// Cached list of all recent cloud recordings across the account (per-user
// fan-out; the account-wide endpoint needs an unavailable :master scope). Shared
// by Zoom discovery and the title search, with a short TTL so repeat calls (and
// each keystroke of a search) are cheap.
let _zoomRecordingsCache = { meetings: null, at: 0 };
const ZOOM_REC_TTL = 3 * 60 * 1000;
async function listAllZoomRecordings() {
  if (_zoomRecordingsCache.meetings && Date.now() - _zoomRecordingsCache.at < ZOOM_REC_TTL) return _zoomRecordingsCache.meetings;
  const fmt = d => d.toISOString().slice(0, 10);
  const from = fmt(new Date(Date.now() - 45 * 24 * 3600 * 1000));
  const to   = fmt(new Date());
  const usersResp = await zoomQuery('users?status=active&page_size=300');
  if (!usersResp || usersResp.code) { console.warn('[Zoom] list users failed:', usersResp && usersResp.code, usersResp && usersResp.message); return []; }
  const userIds = (usersResp.users || []).map(u => u.id).filter(Boolean);
  const meetings = [];
  const CHUNK = 8; // bounded fan-out — sales teams are small
  for (let i = 0; i < userIds.length && i < 50; i += CHUNK) {
    const batch = userIds.slice(i, i + CHUNK);
    const results = await Promise.all(batch.map(uid =>
      zoomQuery(`users/${encodeURIComponent(uid)}/recordings?from=${from}&to=${to}&page_size=300`)
    ));
    results.forEach(data => { if (data && !data.code && Array.isArray(data.meetings)) meetings.push(...data.meetings); });
  }
  _zoomRecordingsCache = { meetings, at: Date.now() };
  return meetings;
}

// Shape a raw Zoom recording into the candidate object the picker/extract use.
function shapeZoomMeeting(m) {
  const tf = (m.recording_files || []).find(f => f.file_type === 'TRANSCRIPT');
  return {
    id: m.uuid,
    title: m.topic || '(untitled)',
    duration: m.duration || 0,
    date: m.start_time || null,
    meeting_attendees: [],
    summary: {},
    share_url: m.share_url || m.play_url || null,
    _source: 'zoom',
    _match_kind: 'recent',
    _zoom: { uuid: m.uuid, meeting_id: m.id, hasTranscript: !!tf, transcriptDownloadUrl: tf ? tf.download_url : null }
  };
}

// Public-facing link to open a candidate in its source app (new tab in the
// picker). Fireflies resolves from the transcript id; Zoom uses its share URL.
// The Zoom value comes straight from the Zoom API, so we only ever hand back an
// https:// URL — never a javascript:/data: scheme — since it lands in an href.
function candidateSourceUrl(t) {
  if (!t) return null;
  if ((t._source || 'fireflies') === 'zoom') {
    const u = t.share_url || '';
    return /^https:\/\//i.test(u) ? u : null;
  }
  return t.id ? `https://app.fireflies.ai/view/${t.id}` : null;
}

// Rank Fireflies + Zoom candidates for a prospect, best Call 1 first. Shared by
// the New Job picker (/api/prefetch) and the Prospect Infos "change call" picker
// so both list the same calls in the same order. Mutates: sets _call1_score and
// _dup_of_fireflies on each candidate. Returns a new sorted array.
function rankCallCandidates(ffCandidates, zoomCandidates, email) {
  (ffCandidates || []).forEach(t => { t._source = 'fireflies'; });
  const merged = [...(ffCandidates || []), ...(zoomCandidates || [])];
  // Fireflies outranks Zoom at the same tier (richer data, better diarization);
  // within a source, exact_email wins. See spec §5.
  const rankOf = (c) => {
    const mk = c._match_kind || 'loose';
    if ((c._source || 'fireflies') === 'fireflies') return mk === 'exact_email' ? 100 : mk === 'domain' ? 90 : 80;
    return mk === 'exact_email' ? 60 : mk === 'domain' ? 50 : mk === 'title' ? 40 : 20;
  };
  const dateMs = (c) => new Date(c.date || c.dateString || 0).getTime() || 0;
  // Scaling rankOf by 10 keeps its tiers dominant (100-point gaps) while
  // letting call1Score (~±105) reorder within and across adjacent tiers —
  // so a titled "Business Evaluation" beats a newer "3rd Meeting", but a
  // Fireflies exact-email match still beats a loose Zoom one.
  const score = (c) => rankOf(c) * 10 + call1Score(c, email);
  merged.forEach(c => { c._call1_score = call1Score(c, email); c._rank_score = score(c); });
  merged.sort((a, b) => score(b) - score(a) || dateMs(b) - dateMs(a) || (b.duration || 0) - (a.duration || 0));

  // Mark (don't drop) a Zoom call that looks like the same meeting as a
  // Fireflies one — same day + duration within 3 min — so the UI can
  // de-emphasize the duplicate while still listing everything from both.
  const ffDays = (ffCandidates || []).map(t => ({ day: String(t.date || t.dateString || '').slice(0, 10), dur: t.duration || 0 }));
  (zoomCandidates || []).forEach(z => {
    const zd = String(z.date || '').slice(0, 10), zdur = z.duration || 0;
    z._dup_of_fireflies = !!zd && ffDays.some(f => f.day && f.day === zd && Math.abs((f.dur || 0) - zdur) <= 3);
  });
  return merged;
}

// The picker row a browser sees — heavy blobs (sentences, Zoom download URLs)
// stay on the server.
function publicCallCandidate(t, matchKindOverride) {
  return {
    id:               t.id,
    source:           t._source || 'fireflies',
    title:            t.title || null,
    duration:         t.duration || 0,
    date:             t.date || t.dateString || null,
    attendees:        (t.meeting_attendees || []).map(a => ({ email: a.email || null, name: a.displayName || a.name || null })),
    match_kind:       matchKindOverride || t._match_kind || 'loose',
    has_transcript:   t._source === 'zoom' ? !!(t._zoom && t._zoom.hasTranscript) : true,
    dup_of_fireflies: !!t._dup_of_fireflies,
    call1_score:      t._call1_score || 0,
    url:              candidateSourceUrl(t)
  };
}

// Candidates the Prospect Infos picker last listed, per job, so a picked Zoom
// call can reuse its transcript download URL (the browser never sees it).
// In-memory and short-lived: on a miss, change-call re-fetches the Zoom
// transcript by uuid instead.
const _jobCallCandidates = new Map();   // jobId → { at, byId: Map }
const JOB_CALL_CANDIDATES_TTL_MS = 30 * 60 * 1000;
function rememberJobCallCandidates(jobId, list) {
  const now = Date.now();
  for (const [k, v] of _jobCallCandidates) if (now - v.at > JOB_CALL_CANDIDATES_TTL_MS) _jobCallCandidates.delete(k);
  const cur = _jobCallCandidates.get(jobId);
  const byId = cur && now - cur.at <= JOB_CALL_CANDIDATES_TTL_MS ? cur.byId : new Map();
  (list || []).forEach(c => { if (c && c.id) byId.set(c.id, c); });
  _jobCallCandidates.set(jobId, { at: now, byId });
}
function recallJobCallCandidate(jobId, id) {
  const cur = _jobCallCandidates.get(jobId);
  if (!cur || Date.now() - cur.at > JOB_CALL_CANDIDATES_TTL_MS) return null;
  return cur.byId.get(id) || null;
}

// What a call change keeps from the old brief. Everything the old call produced
// (the brief, copy, numbers, leads) goes; the rep's choices that are not about
// the call stay: how TAM is sized, their TAM notes, the research-keyword switch,
// which client case studies show where, and their brand image/colour picks
// (those come from the website, which does not change with the call).
const CALL_CHANGE_KEEP_OVERRIDES = [
  'cs_pin_lead_list', 'cs_pin_invite', 'cs_pin_webinar', 'cs_pin_roi',
  'cs_default_invite', 'cs_default_webinar',
  'webinar_logo_url', 'webinar_hero_image_url', 'webinar_headshot_url',
  'webinar_primary_color', 'webinar_secondary_color', 'webinar_accent_color'
];
function briefForCallChange(oldBrief, pick) {
  const old = oldBrief || {};
  const next = {};
  // Auto-escalation moved an 'apollo' job to 'research' on its own; a fresh run
  // starts from what the rep actually chose.
  const esc = old._tam_auto_escalated;
  next.tam_method = (esc && esc.from) || old.tam_method || 'research';
  if (old.tam_notes) next.tam_notes = old.tam_notes;
  if (old.research_filters_off) next.research_filters_off = true;
  const ov = {};
  for (const k of CALL_CHANGE_KEEP_OVERRIDES) {
    if (old._overrides && old._overrides[k] != null && old._overrides[k] !== '') ov[k] = old._overrides[k];
  }
  if (Object.keys(ov).length) next._overrides = { ...ov, _updated_at: new Date().toISOString() };
  next._source = pick;
  const prevT = old._meta && old._meta.transcript;
  const prevId = (old._source && (old._source.id || old._source.fireflies_transcript_id)) || (prevT && prevT.id) || null;
  next._call_changed = {
    from: prevId ? { id: prevId, title: (prevT && prevT.title) || null, source: (old._source && old._source.source) || 'fireflies' } : null,
    to:   { id: pick.id, source: pick.source },
    at:   new Date().toISOString()
  };
  return next;
}

// Discover candidate Zoom cloud recordings for a prospect. Mirrors the shape of
// findFirefliesTranscripts so the prefetch picker can merge both sources. Matches
// by attendee email (exact_email), attendee email domain (domain), and prospect
// name/company in the title (title) — same ranking as Fireflies — plus a recent
// fallback. Returns [] on any failure — Zoom must never block the Fireflies flow.
async function findZoomRecordings(email, contactInfo = {}) {
  try {
    const meetings = await listAllZoomRecordings();
    if (!meetings.length) return [];

    const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const nameTerm = norm(contactInfo.name);
    const companyTerm = norm(contactInfo.company);
    const nameParts = nameTerm.split(' ').filter(Boolean);
    const first = nameParts[0] || '', last = nameParts.length > 1 ? nameParts[nameParts.length - 1] : '';

    const shaped = meetings.map(m => {
      const c = shapeZoomMeeting(m);
      const topicN = norm(m.topic);
      if (nameTerm && (topicN.includes(nameTerm) || (first && last && topicN.includes(first) && topicN.includes(last)))) c._match_kind = 'title';
      else if (companyTerm && companyTerm.length >= 3 && topicN.includes(companyTerm)) c._match_kind = 'title';
      return c;
    });

    // Zoom recordings carry no attendee list, and the Report API is harshly
    // per-second rate-limited, so we can't scan every call. Pull participants
    // only for the title matches + the few most-recent calls (the set we'd show)
    // — enough to attach attendees for display and to upgrade those to
    // exact_email / domain when the prospect actually joined signed-in. Fetched
    // sequentially (rate limit) and cached (the recent set is shared).
    const byDateDesc = shaped.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
    const poolMap = new Map();
    shaped.filter(c => c._match_kind === 'title').forEach(c => poolMap.set(c.id, c));
    byDateDesc.slice(0, 6).forEach(c => { if (!poolMap.has(c.id)) poolMap.set(c.id, c); });
    const pool = [...poolMap.values()];

    const target = (email || '').toLowerCase();
    const domain = target.split('@')[1] || '';
    const useDomain = domain && !isFreeMailDomain(domain);
    for (const c of pool) {
      const list = await zoomParticipants(c._zoom.uuid); // sequential — Report API rate limit
      if (list === null) { console.warn('[Zoom] report scope missing — title match only'); break; }
      c.meeting_attendees = list;
      const emails = list.map(a => a.email).filter(Boolean);
      if (target && emails.includes(target)) c._match_kind = 'exact_email';
      else if (useDomain && emails.some(e => e.split('@')[1] === domain)) c._match_kind = 'domain';
      // else keep the topic-based kind (title or recent)
    }

    // Keep strong matches; if none, show the 3 most recent so the rep can eyeball
    // (those are in the pool, so they already have attendees attached).
    const strong = pool.filter(c => ['exact_email', 'domain', 'title'].includes(c._match_kind));
    let result = strong.length ? strong : byDateDesc.slice(0, 3);
    const rank = { exact_email: 4, domain: 3, title: 2, recent: 1 };
    result.sort((a, b) => (rank[b._match_kind] || 0) - (rank[a._match_kind] || 0) || new Date(b.date || 0) - new Date(a.date || 0));
    result = result.slice(0, 8);

    console.log(`[Zoom] ${result.length} candidate(s) for ${email}${result.length ? ': ' + result.map(c => `"${c.title}" [${c._match_kind}]`).join(', ') : ''}`);
    return result;
  } catch (e) {
    console.warn('[Zoom] findZoomRecordings error:', e.message);
    return [];
  }
}

// ── Fireflies GraphQL helper ──────────────────────────────────────────────────
// ── Fireflies API key ────────────────────────────────────────────────────────
// The key lives in the DB (sales_assets.fireflies_config, edited in Settings →
// Integrations → Fireflies). FIREFLIES_API_KEY is only a fallback while no key
// is saved there. Cached for a minute; a save calls invalidateFirefliesKey() so
// a new key takes effect on the next Fireflies call.
let _ffKeyCache = { key: '', source: 'none', at: 0 };
const FF_KEY_TTL_MS = 60 * 1000;
// Last Fireflies outcome seen by this process, so Settings can say "Fireflies
// rejected the key" instead of the failure only showing up in Render's logs.
let _ffLastError = null;   // { code, message, at }
let _ffLastOkAt  = null;
let _ffLastTrialError = null;   // the last failed test of an unsaved key

function invalidateFirefliesKey() { _ffKeyCache = { key: '', source: 'none', at: 0 }; }

async function getFirefliesKey() {
  if (_ffKeyCache.at && Date.now() - _ffKeyCache.at < FF_KEY_TTL_MS) return _ffKeyCache;
  let dbKey = '';
  try {
    const r = await supabaseRequest('GET', '/rest/v1/fireflies_config?order=id.asc&limit=1');
    const row = r.status < 400 && Array.isArray(r.body) ? r.body[0] : null;
    dbKey = String((row && row.api_key) || '').trim();
  } catch (e) { console.warn('[FF] config read failed, falling back to env:', e.message); }
  const envKey = String(process.env.FIREFLIES_API_KEY || '').trim();
  _ffKeyCache = dbKey ? { key: dbKey, source: 'settings', at: Date.now() }
              : envKey ? { key: envKey, source: 'env', at: Date.now() }
              : { key: '', source: 'none', at: Date.now() };
  return _ffKeyCache;
}

// opts.key tests a key that is not saved yet; such calls leave the
// last-error/last-ok record alone, since they say nothing about the live key.
async function firefliesQuery(gql, variables, opts = {}) {
  const trial = !!opts.key;
  const key = trial ? opts.key : (await getFirefliesKey()).key;
  const fail = (code, message) => {
    const rec = { code, message: String(message || '').slice(0, 300), at: new Date().toISOString() };
    if (trial) _ffLastTrialError = rec; else _ffLastError = rec;
    console.error(`[FF] Fireflies ${trial ? 'key test' : 'call'} failed: ${code} ${message || ''}`);
    return null;
  };
  if (!key) return fail('no_key', 'No Fireflies API key. Add it in Settings → Integrations → Fireflies.');
  const res = await fetch('https://api.fireflies.ai/graphql', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query: gql, variables }),
    signal: AbortSignal.timeout(12000)
  });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  // Fireflies answers a bad key with HTTP 500 + errors[0].code 'auth_failed'.
  const err = data && Array.isArray(data.errors) ? data.errors[0] : null;
  if (!res.ok || err || !data) {
    return fail((err && (err.code || (err.extensions && err.extensions.code))) || `http_${res.status}`,
                (err && err.message) || `HTTP ${res.status}`);
  }
  if (!trial) { _ffLastOkAt = new Date().toISOString(); _ffLastError = null; }
  return data.data;
}

// Who the key belongs to + its newest meeting. Proves the key works and can
// read transcripts. Returns { ok, account, latest } or { ok:false, code, message }.
async function testFirefliesKey(key) {
  const gql = `{ user { name email } transcripts(limit: 1) { title dateString } }`;
  let data = null, threw = null;
  _ffLastTrialError = null;
  try { data = await firefliesQuery(gql, {}, key ? { key } : {}); } catch (e) { threw = e.message; }
  if (data && data.user) {
    const t = (data.transcripts || [])[0] || null;
    return { ok: true, account: { name: data.user.name || null, email: data.user.email || null },
             latest: t ? { title: t.title || null, date: t.dateString || null } : null };
  }
  if (threw) return { ok: false, code: 'network', message: `Could not reach Fireflies: ${threw}` };
  const e = key ? _ffLastTrialError : _ffLastError;
  if (e) return { ok: false, code: e.code, message: e.message };
  return { ok: false, code: 'rejected', message: 'Fireflies did not accept this key.' };
}

// Used in search/list passes — NO sentences (would be enormous for 30-50 transcripts)
const TRANSCRIPT_LIST_FIELDS = `
  id title dateString duration
  summary { short_summary overview action_items shorthand_bullet }
  meeting_attendees { email displayName }
`;

// Used for single-transcript detail fetch after match is found
const TRANSCRIPT_DETAIL_FIELDS = `
  id title dateString duration
  summary { short_summary overview action_items shorthand_bullet }
  sentences { text speaker_name }
  meeting_attendees { email displayName }
`;

// Fetch a single transcript by ID to get full sentences (called after match is confirmed)
async function fetchTranscriptDetail(id) {
  try {
    const gql  = `query Detail($id: String!) { transcript(id: $id) { ${TRANSCRIPT_DETAIL_FIELDS} } }`;
    const data = await firefliesQuery(gql, { id });
    return data?.transcript || null;
  } catch(e) {
    console.warn('[FF] Detail fetch failed for', id, ':', e.message);
    return null;
  }
}

// B2 fix: Multi-transcript search — returns ALL calls matching this prospect.
// The caller (handleExtract) aggregates all summaries into one Claude context block
// so that follow-up calls, pricing calls, and objection-handling calls all inform the ICP.
// Sort order: exact-email matches first, then by duration desc (longest = richest context).
async function findFirefliesTranscripts(email, contactInfo = {}) {
  const domain     = (email.split('@')[1] || '').toLowerCase();
  const domainBase = domain.split('.')[0];
  const emailLocal = email.split('@')[0].toLowerCase();
  const NON_GENERIC    = new Set(['info','admin','contact','hello','sales','support','team','office','mail','noreply','no-reply','hi','hey']);
  const GENERIC_DOMAINS = new Set(['gmail','yahoo','hotmail','outlook','icloud','proton','me','live','aol']);
  const nameTokens = uniqueTokens([contactInfo.name]);
  const companyTokens = uniqueTokens([contactInfo.company, domainBase], 4);

  // ── Build ordered search terms: best signal first ───────────────────────────
  const terms = []; // { keyword, source, acceptLoose }

  // A) GHL contact first + last name (highest quality)
  const fullName = (contactInfo.name || '').trim();
  if (fullName) {
    const parts = fullName.split(/\s+/);
    const fn = parts[0]?.toLowerCase();
    const ln = parts[parts.length - 1]?.toLowerCase();
    if (fn && fn.length >= 3) terms.push({ keyword: fn, source: 'ghl_first', acceptLoose: false });
    if (ln && ln !== fn && ln.length >= 3) terms.push({ keyword: ln, source: 'ghl_last', acceptLoose: false });
  }

  // B) GHL company name + first word of company
  const company = (contactInfo.company || '').trim();
  if (company.length >= 3) {
    terms.push({ keyword: company.toLowerCase(), source: 'ghl_company', acceptLoose: true });
    const compWord = company.split(/[\s,._\-]+/)[0].toLowerCase();
    if (compWord.length >= 4 && compWord !== company.toLowerCase()) {
      terms.push({ keyword: compWord, source: 'ghl_company_word', acceptLoose: true });
    }
  }

  // C) All email local-part segments (sgoldstucker → ['sgoldstucker']; sarah.goldstucker → ['sarah','goldstucker'])
  // acceptLoose=true for segments >= 7 chars — specific enough that Fireflies finding it means it's the right transcript
  for (const part of emailLocal.split(/[._\-+]/)) {
    const clean = part.replace(/\d+$/, '');
    if (/^[a-z]{3,20}$/.test(clean) && !NON_GENERIC.has(clean) && clean !== domainBase) {
      terms.push({ keyword: clean, source: `email:${clean}`, acceptLoose: clean.length >= 7 });
    }
  }

  // D) Domain base — accept loose match (Fireflies often omits attendee emails)
  if (domainBase.length >= 4 && !GENERIC_DOMAINS.has(domainBase)) {
    terms.push({ keyword: domainBase, source: 'domain', acceptLoose: true });
  }

  // ── Match helpers ─────────────────────────────────────────────────────────
  const isExactEmail  = t => (t.meeting_attendees || []).some(a => (a.email || '').toLowerCase() === email.toLowerCase());
  const isDomainEmail = t => (t.meeting_attendees || []).some(a => (a.email || '').toLowerCase().endsWith('@' + domain));
  const hasDisplayNameMatch = t => {
    if (!nameTokens.length) return false;
    return (t.meeting_attendees || []).some(a => {
      const normalized = normalizeToken(a.displayName);
      return nameTokens.every(token => normalized.includes(token)) ||
        nameTokens.some(token => normalized.includes(token));
    });
  };
  const hasCompanyTitleMatch = t => {
    const haystack = normalizeToken(t.title);
    if (!haystack) return false;
    return companyTokens.some(token => haystack.includes(token));
  };

  // Collect ALL unique matches into a Map (id → transcript)
  const allMatches = new Map();
  function collectMatches(results, acceptLoose, source) {
    results.filter(isExactEmail).forEach(t => {
      if (!allMatches.has(t.id)) { console.log(`[FF] ✓ exact email (${source}): "${t.title}"`); allMatches.set(t.id, t); }
    });
    results.filter(isDomainEmail).forEach(t => {
      if (!allMatches.has(t.id)) { console.log(`[FF] ✓ domain email (${source}): "${t.title}"`); allMatches.set(t.id, t); }
    });
    if (acceptLoose) results.forEach(t => {
      if (!allMatches.has(t.id)) { console.log(`[FF] ✓ loose match (${source}): "${t.title}"`); allMatches.set(t.id, t); }
    });
  }

  // ── Passes 1–6b: fan out all 7 Fireflies queries in parallel ──────────────
  // The previous sequential loop spent ~3-5s on Fireflies because each pass
  // awaited the network round-trip before starting the next. The picker UI
  // wants to render candidates as fast as possible — Promise.allSettled keeps
  // a single slow pass from blocking everyone else, and a per-pass try/catch
  // is no longer needed since allSettled wraps each rejection.
  const searchGql = `query Search($keyword: String) { transcripts(keyword: $keyword, limit: 30) { ${TRANSCRIPT_LIST_FIELDS} } }`;
  const seen = new Set();
  const passes = [];
  for (const t of terms) {
    if (seen.has(t.keyword)) continue;
    seen.add(t.keyword);
    passes.push({ source: t.source, acceptLoose: t.acceptLoose, promise: firefliesQuery(searchGql, { keyword: t.keyword }) });
  }
  passes.push({
    source: 'recent_scan_6a', acceptLoose: false,
    promise: firefliesQuery(`{ transcripts(limit: 50) { ${TRANSCRIPT_LIST_FIELDS} } }`, {})
  });
  passes.push({
    source: 'recent_scan_6b', acceptLoose: false,
    promise: firefliesQuery(`{ transcripts(limit: 50, skip: 50) { ${TRANSCRIPT_LIST_FIELDS} } }`, {})
  });

  const settled = await Promise.allSettled(passes.map(p => p.promise));
  settled.forEach((r, i) => {
    const p = passes[i];
    if (r.status === 'fulfilled') {
      const transcripts = r.value?.transcripts || [];
      if (p.source.startsWith('recent_scan_')) {
        console.log(`[FF] ${p.source}: ${transcripts.length} transcripts`);
      }
      collectMatches(transcripts, p.acceptLoose, p.source);
    } else {
      console.warn(`[FF] Pass ${p.source} error:`, r.reason?.message || r.reason);
    }
  });
  // Keep the `searched` log shape the empty-match branch expects below.
  const searched = seen;

  // ── Sort and return all matches ────────────────────────────────────────────
  const matches = [...allMatches.values()];
  if (!matches.length) {
    console.log('[FF] No transcripts found for', email, '— searched:', [...searched].join(', '));
    return [];
  }
  // Tag each match with how it qualified (exact_email > domain > loose). The
  // picker UI in calls.html / mockup-dashboard.html color-codes rows by this
  // so the rep can tell at a glance which candidate is the strongest link.
  matches.forEach(t => {
    t._match_kind = isExactEmail(t) ? 'exact_email'
                  : isDomainEmail(t) ? 'domain'
                  : 'loose';
  });
  // Exact email first, then longest duration (most context)
  matches.sort((a, b) => {
    const aEx = isExactEmail(a) ? 1 : 0, bEx = isExactEmail(b) ? 1 : 0;
    if (bEx !== aEx) return bEx - aEx;
    return (b.duration || 0) - (a.duration || 0);
  });
  console.log(`[FF] Found ${matches.length} transcript(s) for ${email}:`);
  matches.forEach(t => console.log(`[FF]   - "${t.title}" (${(t.duration||0).toFixed(0)} min) [${t._match_kind}]`));
  return matches;
}

// Legacy wrapper — callers that need only the best single transcript
async function findFirefliesTranscript(email, contactInfo = {}) {
  const all = await findFirefliesTranscripts(email, contactInfo);
  return all[0] || null;
}

// ── Website scraper ───────────────────────────────────────────────────────────
async function scrapeWebsite(domain) {
  // Strip protocol if accidentally passed with it
  const cleanDomain = domain.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const baseUrl = `https://${cleanDomain}`;

  // ── Path A: Jina AI Reader — renders JS/SPA sites via headless browser ──────
  // Returns clean markdown text — far better than regex-stripped HTML for briefs.
  // No API key required. Already proven in websiteQualityCheck() for lead classification.
  const jinaFetch = async (targetUrl) => {
    try {
      const res = await fetch(`https://r.jina.ai/${targetUrl}`, {
        headers: { 'Accept': 'text/plain', 'X-Return-Format': 'text', 'X-Timeout': '8' },
        signal: AbortSignal.timeout(9000)
      });
      if (!res.ok) return '';
      return (await res.text()).trim();
    } catch(e) { return ''; }
  };

  // ── Path B: Raw HTML — needed for <title>, og:image, theme-color, and the
  // logo/color regex extraction in brand_scrape. Try the site directly first;
  // if the host blocks our outbound IP or returns < 500 chars (typical of WAF
  // block pages and JS-only SPAs), fall back to corsproxy.io which rotates
  // the outbound IP. The proxy is best-effort: if CORSPROXY_API_KEY isn't
  // configured, we skip it silently.
  const directHtml = async () => {
    try {
      const res = await fetch(baseUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(8000)
      });
      return res.ok ? await res.text() : '';
    } catch(e) { return ''; }
  };
  const proxyHtml = async () => {
    const proxyKey = process.env.CORSPROXY_API_KEY;
    if (!proxyKey) return '';
    try {
      const url = 'https://corsproxy.io/?key=' + encodeURIComponent(proxyKey)
                + '&url=' + encodeURIComponent(baseUrl);
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      return res.ok ? await res.text() : '';
    } catch(e) { return ''; }
  };

  // Run Jina (text path) and direct HTML in parallel — typical-case latency.
  const [jinaText, directHtmlText] = await Promise.all([jinaFetch(baseUrl), directHtml()]);
  let html = directHtmlText;
  let htmlSource = directHtmlText.length >= 500 ? 'direct' : null;
  // If the direct fetch was empty or suspiciously short (block page / SPA shell),
  // retry via the proxy. This is the "Direct fetch, fallback proxy fetch" path.
  if (!htmlSource) {
    const proxied = await proxyHtml();
    if (proxied.length >= 500) { html = proxied; htmlSource = 'proxy'; }
    else if (proxied.length > html.length) { html = proxied; htmlSource = 'proxy_short'; }
    else if (!html) { htmlSource = 'none'; }
    else { htmlSource = 'direct_short'; }
  }

  // If Jina homepage is thin (<250 chars), try /about page for richer content
  let bodyText = jinaText;
  if (jinaText.length < 250) {
    const aboutText = await jinaFetch(`${baseUrl}/about`);
    if (aboutText.length > jinaText.length) bodyText = aboutText;
  }
  bodyText = truncateChars(bodyText, 3000);

  // Extract title + metaDesc from raw HTML (they're in <head>, always server-rendered)
  const title = (html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1]?.trim() ||
                bodyText.split('\n').find(l => l.trim().length > 10)?.trim().slice(0, 120) || '';
  const metaDesc = (
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{10,})/i) ||
    html.match(/<meta[^>]+content=["']([^"']{10,})["'][^>]+name=["']description["']/i)
  )?.[1]?.trim() || '';

  console.log(`[scrape] ${cleanDomain} — Jina:${jinaText.length}chars, HTML:${html.length}chars (${htmlSource}), title:"${title.slice(0,60)}"`);
  return { html, title, metaDesc, bodyText, html_source: htmlSource };
}

// ── Unicode hygiene for outbound JSON bodies ─────────────────────────────────
// Transcripts and scraped pages carry emoji (and other astral-plane chars) as
// UTF-16 surrogate PAIRS. Slicing a JS string at a fixed character count can cut
// between the two halves, leaving a LONE surrogate. JSON.stringify happily
// encodes that as "\ud83d" and the Anthropic API rejects the whole request with
// a hard 400 — "no low surrogate in string: line N column M". It is NOT
// retryable: every attempt ships the same broken body, so the task dies on the
// first try. Postgres/PostgREST reject the same sequence, so this also protects
// anything we persist.
//
// truncateChars() never creates a lone surrogate; stripLoneSurrogates() removes
// any that arrived already broken (Fireflies sometimes returns mangled text).
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function stripLoneSurrogates(str) {
  if (typeof str !== 'string') return str;
  // charCodeAt scan is far cheaper than running the regex over every string.
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xD800 && c <= 0xDFFF) return str.replace(LONE_SURROGATE_RE, '');
  }
  return str;
}

// Slice to at most `max` UTF-16 code units without splitting a surrogate pair.
function truncateChars(str, max) {
  if (typeof str !== 'string' || str.length <= max) return str;
  const code = str.charCodeAt(max - 1);
  const end = (code >= 0xD800 && code <= 0xDBFF) ? max - 1 : max; // don't end on a high surrogate
  return str.slice(0, end);
}

// Deep-clean every string in a Claude request payload. Returns { params, fixed }
// where `fixed` counts the strings that had to be repaired (0 → original object
// is returned untouched, so the normal path allocates nothing extra).
function sanitizeClaudeParams(params) {
  let fixed = 0;
  const walk = (v) => {
    if (typeof v === 'string') {
      const clean = stripLoneSurrogates(v);
      if (clean !== v) fixed++;
      return clean;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      const out = {};
      for (const k of Object.keys(v)) out[k] = walk(v[k]);
      return out;
    }
    return v;
  };
  const cleaned = walk(params);
  return { params: fixed ? cleaned : params, fixed };
}

// ── Claude call wrapper — stream + retry on connection drops ─────────────────
// Streaming keeps the socket warm, but a mid-stream connection drop ("Premature
// close" / ECONNRESET) still surfaces here and the SDK does NOT auto-retry once
// streaming has started. So we retry the whole streamed call with exponential
// backoff. Every Claude call in this codebase is idempotent (we only read the
// final text), so re-running is safe. finalMessage() returns the same Message
// object messages.create() would have, so callers are unchanged.
// Pull the human-readable reason out of an Anthropic SDK error. The SDK's
// err.message is a "400 {json envelope}" string, so callers that slice
// err.message truncate mid-envelope and lose the actual sentence (that's how a
// "credit balance is too low" 400 showed up as an unreadable "…invalid_request_
// error","message":"). The real reason lives at err.error.error.message.
function claudeErrorReason(err) {
  if (!err) return 'unknown error';
  const api = err.error && (err.error.error || err.error);
  if (api && typeof api.message === 'string') return api.message;
  return String(err.message || err.name || 'unknown error');
}

// Classify an Anthropic failure into an operator-actionable category. Billing,
// auth, and permission failures are NOT bugs — they need a human to top up
// credits or fix the key — so we lead with a plain, actionable message instead
// of a raw "400 invalid_request_error". Returns { kind, message }.
function classifyClaudeError(err) {
  const status = err && (err.status || err.statusCode);
  const reason = claudeErrorReason(err);
  if (/credit balance is too low|purchase credits|plans & billing|billing|insufficient (funds|quota)/i.test(reason))
    return { kind: 'billing', message: `Anthropic API credits exhausted — top up at console.anthropic.com › Plans & Billing (this is a billing issue, not a code bug). Original: ${reason}` };
  if (status === 401 || /authentication_error|invalid x-api-key|could not resolve authentication/i.test(reason))
    return { kind: 'auth', message: `Anthropic API key rejected — check ANTHROPIC_API_KEY in the server environment. Original: ${reason}` };
  if (status === 403 || /permission_error|permission denied/i.test(reason))
    return { kind: 'permission', message: `Anthropic API key lacks permission for this request — check the key's workspace/scopes. Original: ${reason}` };
  if (status === 429 || /rate limit|overloaded/i.test(reason))
    return { kind: 'rate_limit', message: `Anthropic API rate-limited/overloaded — retry shortly. Original: ${reason}` };
  return { kind: 'api', message: reason };
}

function isRetryableClaudeError(err) {
  if (!err) return false;
  const msg  = String(err.message || '');
  const code = String(err.code || '');
  const name = String(err.name || '');
  if (/premature close/i.test(msg)) return true;
  if (/ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|socket hang up|terminated|other side closed|network/i.test(msg)) return true;
  if (/ERR_STREAM_PREMATURE_CLOSE|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(code)) return true;
  // Per-attempt timeout fired (AbortSignal.timeout) or the SDK timed out the request.
  if (/abort|timed out|timeout/i.test(msg) || /AbortError|TimeoutError/i.test(name)) return true;
  if (Anthropic.APIConnectionError      && err instanceof Anthropic.APIConnectionError) return true;
  if (Anthropic.APIConnectionTimeoutError && err instanceof Anthropic.APIConnectionTimeoutError) return true;
  if (Anthropic.APIUserAbortError       && err instanceof Anthropic.APIUserAbortError) return true;
  const status = err.status || err.statusCode;
  if (status === 429 || (status >= 500 && status <= 599)) return true;
  return false;
}

// Per-attempt cap: a healthy 3000-token stream finishes well under this. If a
// stream hangs (no bytes, never errors) the abort fires and we retry instead of
// blocking on the SDK's 10-minute default. Worst case across all attempts
// (3 × 70s + 2s + 5s ≈ 217s) stays under the frontend's stall guard (~252s).
const CLAUDE_ATTEMPT_TIMEOUT_MS = 70 * 1000;

async function claudeMessage(anthropic, params, label = 'claude', opts = {}) {
  // opts.timeoutMs / opts.maxAttempts / opts.beta / opts.deadlineAt: long
  // server-tool calls (the web-searching TAM research) need more than the 70s
  // default per attempt, the beta endpoint for the refusal-fallback header, and
  // a hard deadline: an attempt never runs past it, and no retry starts with
  // too little time left to finish (a retry restarts the whole research).
  const MAX_ATTEMPTS = opts.maxAttempts || 3;
  const ATTEMPT_TIMEOUT_MS = opts.timeoutMs || CLAUDE_ATTEMPT_TIMEOUT_MS;
  const endpoint = opts.beta ? anthropic.beta.messages : anthropic.messages;
  const BACKOFFS = [2000, 5000]; // between attempt 1→2 and 2→3
  // Last line of defence: a lone surrogate anywhere in the prompt is a hard,
  // non-retryable 400 from the API. Scrub before the first attempt.
  const sanitized = sanitizeClaudeParams(params);
  if (sanitized.fixed) console.warn(`[${label}] stripped lone surrogate(s) from ${sanitized.fixed} prompt string(s) before sending`);
  params = sanitized.params;
  const trail = [];              // per-attempt diagnostics, surfaced in the thrown error
  let lastErr;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // Non-streaming on the native-https client (see anthropicNativeFetch). The
    // earlier streaming was a workaround for "Premature close"; that's now fixed
    // at the transport layer, so a plain request is simplest and reliable. Retry
    // remains as cheap insurance against a genuine transient blip.
    const t0 = Date.now();
    let attemptTimeout = ATTEMPT_TIMEOUT_MS;
    if (opts.deadlineAt) {
      attemptTimeout = Math.min(attemptTimeout, opts.deadlineAt - t0);
      if (attemptTimeout < (opts.minAttemptMs || 30000)) {
        trail.push(`a${attempt}:skipped(deadline)`);
        if (!lastErr) lastErr = new Error('deadline reached before the request could start');
        break;
      }
    }
    try {
      const msg = await endpoint.create(params, {
        maxRetries: 0, // we own the retry loop; don't let the SDK double-retry
        signal: AbortSignal.timeout(attemptTimeout)
      });
      if (attempt > 1) console.warn(`[${label}] Claude OK on attempt ${attempt}/${MAX_ATTEMPTS}`);
      return msg;
    } catch (err) {
      const dt = Date.now() - t0;
      lastErr = err;
      const retryable = isRetryableClaudeError(err);
      // Use the extracted API reason (not the raw "400 {json}" envelope) and a
      // generous cap so the actual failure sentence is always legible.
      const tag = `a${attempt}:${(err && (err.status || err.name)) || 'Error'}:${claudeErrorReason(err).slice(0, 200)}(${dt}ms,rt=${retryable})`;
      trail.push(tag);
      console.warn(`[${label}] Claude attempt ${attempt}/${MAX_ATTEMPTS} failed — ${tag}`);
      if (attempt < MAX_ATTEMPTS && retryable) {
        await new Promise(r => setTimeout(r, BACKOFFS[attempt - 1] || 5000));
        continue;
      }
      break;
    }
  }
  // Lead with an operator-actionable message (billing/auth/etc.) so the failure
  // is instantly legible on the dashboard, then keep the full per-attempt trail
  // for diagnosis without server-log access.
  const classified = classifyClaudeError(lastErr);
  const e = new Error(`${classified.message} [${label}] — Claude failed after ${trail.length} attempt(s): ${trail.join(' | ')}`);
  e.cause = lastErr;
  e.claudeErrorKind = classified.kind;
  throw e;
}

// ── Brief extraction from transcript + website ────────────────────────────────
async function extractBriefFromTranscript(transcriptContent, websiteContent, contactInfo) {
  const anthropic = makeAnthropic();

  const knownCompany  = contactInfo.company  || null;
  const knownName     = contactInfo.name     || null;
  const knownWebsite  = contactInfo.website  || null;

  const systemPrompt = `You are extracting a high-fidelity Prospect Brief from a sales call transcript.
Your job is to pull out the richest possible context for creating personalized sales assets.

Rules:
- Extract ONLY what was explicitly stated. Return null for anything not mentioned.
- Never infer, guess, or hallucinate values — with two narrow exceptions noted below.
- The PROSPECT is the CLIENT company being pitched to — NOT Quantum Scaling, NOT Lloyd Yip, NOT QS team.
- For verbatim fields: copy exact words spoken. Do not paraphrase.
- For apollo_titles: return ONLY real job titles (2-4 words each) that a person would hold on LinkedIn or a business card. These feed directly into an API search. Sentence fragments, role descriptions, and qualifiers are NEVER valid titles — infer the actual titles from the described role.

SPEAKER LABELS (when the transcript header announces them):
- [REP] = a Quantum Scaling sales rep (the SELLER, pitching their service to the prospect).
- [PROSPECT] = the buyer being pitched (the prospect company, your subject).
- [SPEAKER] = unknown role — could be either; treat as low-trust.

If the transcript is labeled, these fields MUST be sourced ONLY from [PROSPECT] turns:
- prospect.offer_description, prospect.offering_name
- angle.pain, angle.result, angle.proof, angle.methodology
- verbatim.pain_quote, verbatim.result_quote, verbatim.goal_quote
- icp.role, icp.industry, icp.kpis, icp.apollo_titles, icp.company_size, icp.apollo_employee_ranges, icp.geography, icp.company_revenue
- situation.current_lead_gen, situation.revenue_range, situation.team_size, situation.biggest_challenge

CRITICAL: The [REP] is pitching THEIR service (webinar acquisition / lead-gen / "9-week onboarding" / "predictable pipeline" / "HubSpot integration" / "$1,400+ clients" / "$500M+ revenue"). NEVER let [REP] language describe the prospect's product, customers, pain, or results. If the only support for one of the fields above comes from [REP] turns, return null with _provenance "missing". Better an empty field than a contaminated one — the downstream copywriter can fall back to the website; it cannot recover from a brief that mistakes the rep's pitch for the prospect's business.

Two narrow inference exceptions (everything else stays strict):
1. prospect.contact_title — if the speaker is clearly the owner/operator (signals: "I built", "we built", "my team", "my company", "my $X/month", "I have a sales lead", "I run this") but never states a title verbatim, you MAY default to "Founder & Owner". Record this in _provenance as "inferred".
2. metrics.ltv — if a clear price is explicitly stated ("$5,000/year", "$500 setup + $500/month"), you MAY compute the annual deal value and report it (e.g. "$5,000/year"). Record _provenance as "computed". If no price is stated, return null. Never compute LTV from goal language like "I want $30k/month" — that's a future goal, not a current price.

NEVER infer: close_rate, show_rate, revenue_range (current revenue), case study numbers, proof figures, geography. If those aren't stated explicitly, return null with _provenance "missing".

Return valid JSON only. No markdown, no explanation.`;

  const userPrompt = `Known contact info (treat as ground truth if not contradicted):
Company: ${knownCompany || 'unknown — extract from transcript'}
Name: ${knownName || 'extract from transcript'}
Website: ${knownWebsite || 'extract from transcript'}

${transcriptContent ? `${transcriptContent}\n---` : '(No transcript available)'}
${websiteContent ? `\nWEBSITE CONTENT:\n---\n${truncateChars(websiteContent, 2000)}\n---` : ''}

Return this exact JSON (null for anything not found):
{
  "prospect": {
    "company":       "string — the prospect's LEGAL EMPLOYER / business entity. NOT their product, methodology, framework, or offering. CRITICAL DISTINCTION: a company is who they work for (the entity on their LinkedIn 'Experience' section, the entity that owns their website). An offering/product is what they sell ('our system X', 'we built X', 'X helps clients'). Examples — if the prospect says 'I'm Jake, founder of 4FP Agency, and we built Fiddle Link AI for RIAs': company='4FP Agency', NOT 'Fiddle Link AI'. If they say 'I run Acme Consulting and we use the Devoted Client Method': company='Acme Consulting', NOT 'Devoted Client Method'. Resolution rules: (1) Strongest signal is the verified known value (from CRM / website). Trust it unless the transcript provides clear evidence the person works at a different entity. (2) Override the known value only when the transcript explicitly states a different employer ('I'm the CEO of X', 'I founded X', 'I work at X'). Phrases like 'we built X', 'our X', 'X is our system' point to an offering and DO NOT override company. (3) When the transcript is silent on employer name, use the known value. (4) Never invent a name that appears in neither source. (5) If the call mentions BOTH a company AND an offering, put the legal entity here and the product/methodology in 'offering_name'.",
    "contact_name":  "string | null — full name of person on the call",
    "contact_title": "string | null — their job title. Extract verbatim if stated. Otherwise apply the contact_title inference exception from the rules above (default to 'Founder & Owner' when ownership is clear, set _provenance.\"prospect.contact_title\" = \"inferred\").",
    "offering_name": "string | null — the name of the product, service, app, framework, or methodology the prospect is building/selling, IF separate from the company name. NOT the company itself. Examples: 'Fiddle Link AI', 'The Revenue Engine', 'Devoted Client Attraction Method'. Extract verbatim from the call. Null if (a) no specific named offering is mentioned, or (b) the offering and the company share the same name.",
    "offer_description": "string | null — a 1-3 sentence description of WHAT THE PROSPECT'S BUSINESS DOES / SELLS, written so a downstream copywriter can use it verbatim in calendar-invite copy. Plain English, no marketing fluff: who they help, what they deliver, and (if mentioned) the headline outcome. Sources in priority order: (1) the prospect's own description of their service from the call, (2) the website's hero / about-page summary, (3) the company name + offering_name + angle.result rolled into a sentence. Examples — Good: 'Helps independent financial advisors win HNW clients through a 90-day done-with-you marketing program that replaces cold outreach with referral-quality inbound leads.' Bad: 'A revolutionary platform empowering professionals to unlock their full potential.' Always produce something usable — only null if there is literally zero signal in the transcript or website.",
    "business_model": "string — REQUIRED. One of: 'consulting' | 'coaching' | 'agency' | 'managed_service' | 'lead_gen' | 'saas' | 'platform' | 'product' | 'unknown'. Determines whether the downstream webinar should be framed as EDUCATIONAL (host teaches the attendee a system to implement) or DELIVERY-FOCUSED (host produces an outcome the attendee just receives). Definitions: consulting = sells advice/expertise/strategy work, deliverable is recommendations or done-with-you implementation; coaching = sells 1:1 or group coaching/programs, attendee learns and implements; agency = done-WITH-you (attendee still owns the outcome, agency executes alongside); managed_service = done-FOR-you operational service (attendee outsources entirely — e.g. fractional CFO, virtual assistant team, fulfillment); lead_gen = pay-per-lead / pay-per-call / CPL / CPA / CPC vendor that delivers qualified leads as a commodity; saas = self-serve software product the customer uses themselves; platform = multi-sided marketplace or platform connecting parties; product = physical product, app, hardware, or one-time digital product; unknown = genuinely indeterminate from the transcript AND website. CRITICAL: this controls the entire webinar copy shape downstream — a consulting host gets 'we teach you how to build X' framing, a lead_gen host gets 'we deliver X leads to you' framing. Mis-classifying as 'consulting' when host is 'lead_gen' or 'managed_service' produces copy that frames the attendee as having to 'build a system' when in reality the host builds/runs it for them — that's the single most common quality failure of this generator. When in doubt between consulting/agency vs managed_service/lead_gen, ask: does the host's customer have to learn/implement anything, or do they just pay and receive an outcome? If they receive an outcome with no implementation work, it's managed_service or lead_gen, NOT consulting.",
    "website":       "string | null — the prospect's company website, ONLY if explicitly spoken on the call ('our site is turnyellow.com', 'check us out at mfundvc.com', 'we're at quantum-scaling.com'). Strip protocol, www, and trailing slashes — return the bare host like 'turnyellow.com'. NEVER infer from company name. NEVER guess from email domain. Null if no URL is mentioned verbatim."
  },
  "icp": {
    "role":          "string | null — human-readable description of their target buyers (used for display only)",
    "target_audience_type": "string — 'b2b' if the buyer is a person at a business (any role: Property Manager, CEO, Marketing Director, etc), 'b2c' if the buyer is a private consumer (homeowner, resident, individual end-user, member of the public), or 'mixed' if the prospect explicitly serves both. Default 'b2b' if unclear. CRITICAL: this drives whether Apollo is used at all — Apollo is a B2B contact database with no consumer records.",
    "apollo_titles": "array of strings | null — EXACTLY 3-6 standalone job titles for Apollo API search. STRICT RULES: (1) Each entry must be a real B2B job title a person would hold — 2-4 words max. (2) NEVER include consumer/B2C terms (Homeowner, Resident, Tenant, Consumer, Buyer, End-user) — those belong in target_audience_type='b2c'. (3) NEVER include sentence fragments, descriptions, qualifiers, or phrases. If the transcript says 'senior decision-makers at organizations with 50+ employees' — extract titles: ['CEO', 'Director of Strategy', 'Head of Operations']. (4) Self-check each entry: would this appear verbatim on a LinkedIn profile or business card? If not — it is wrong, replace it. VALID: ['CEO', 'Managing Director', 'VP Sales', 'Head of Strategy', 'Chief Operating Officer', 'Property Manager', 'Facilities Manager']. INVALID: ['Homeowner', 'particularly in government', 'large enterprises', 'goals', 'accountability']. If titles not stated, INFER from role/industry context. Null if target_audience_type='b2c' or buyer role is completely indeterminate.",
    "apollo_keyword": "string | null — a SINGLE short free-text phrase (1-3 words) describing the INDUSTRY THE BUYER'S EMPLOYER OPERATES IN. This is fed into Apollo's q_keywords (free-text company search), NOT a tag — so use plain natural language, not Apollo enums. CRITICAL DISTINCTION — extract the buyer's employer industry, NOT the topic/solution the prospect is selling: ✗ Solar company selling to property managers → 'renewables' is WRONG (that's the seller's domain). ✓ → 'property management' or 'real estate'. ✗ Marketing agency selling to SaaS founders → 'marketing' is WRONG. ✓ → 'software'. ✗ Roofing company selling to facilities managers at hotels → 'roofing' is WRONG. ✓ → 'hospitality' or 'commercial real estate'. Ask yourself: 'If I looked up this buyer on LinkedIn, what industry would their EMPLOYER be listed under?' That is the answer. Examples of valid values: 'real estate', 'property management', 'hospitality', 'manufacturing', 'software', 'healthcare', 'financial services', 'construction', 'education', 'logistics', 'retail', 'consulting'. Null if target_audience_type='b2c' or the buyer's industry is genuinely indeterminate (e.g. 'CEOs of any company' with no sector specified).",
    "industry":      "string | null — same as apollo_keyword — kept as a separate field for display compatibility",
    "company_size":  "string | null — human-readable size of their TARGET clients, for display only (e.g. '50-200 employees', 'mid-market', 'enterprise'). Concise — not a full sentence.",
    "apollo_employee_ranges": "array of strings | null — Apollo API employee range codes for their TARGET clients. Choose ONLY from these exact strings: '1,10', '11,50', '51,200', '201,500', '501,1000', '1001,10000', '10001,50000', '50001+'. Match to the described size: '50+ employees, ideally 100+' → ['51,200','201,500']. 'Enterprise/large organizations' → ['501,1000','1001,10000','10001,50000']. CRITICAL RULE: if transcript mentions 'enterprise', 'large organizations', 'government agencies', 'Fortune 500', 'enterprise clients', or any equivalent → you MUST include '1001,10000' in the ranges. Government agencies and large enterprises are typically 1000+ employees. 'Small businesses under 10' → ['1,10']. Select 1-4 contiguous ranges that bracket the target. Null if no size mentioned.",
    "geography":     "string | null — LEAVE NULL. This is a display mirror of apollo_geography and is derived server-side. Never write a narrative here (e.g. 'Global, with near-term focus on civilian markets') — it becomes the Company Location filter in the UI and blocks real targeting. Put geography narrative in context.goals instead.",
    "apollo_geography": "array of strings | null — clean country/region names for Apollo API. ONLY extract geography that is EXPLICITLY MENTIONED IN THIS TRANSCRIPT — do NOT echo example country names from these instructions. Valid entries: country names, continent names ('Europe', 'Asia', 'North America'), US/Canadian/Australian states or provinces, major cities. STRICT RULES: (1) NEVER include language names (e.g. a language name is not a location — extract the country instead). (2) NEVER write 'European Union' — expand to the specific member countries the transcript actually names. If the transcript says 'EU' with no specifics, use ['Europe']. (3) NEVER include narrative phrases. (4) Extract ONLY location nouns the transcript states. (5) If the transcript mentions a region grouping (e.g. 'Baltic states', 'DACH', 'Nordics', 'MENA'), expand it to the standard member countries — but only when the transcript explicitly used that grouping. (6) DO NOT default to any specific country list when the transcript is silent about geography — return null. Null if no geography is mentioned at all.",
    "person_seniorities": "ALWAYS return null. The Apollo search uses only titles + size + location + industry keyword. Adding a seniorities filter on top of specific titles like 'Chief Marketing Officer' double-narrows the TAM because Apollo's seniority tagging is heuristic and misses many legitimate CEOs. Do not extract seniorities from the transcript.",
    "company_revenue": "string | null — revenue range of their TARGET clients if mentioned or clearly implied (e.g. '$1M-$5M', '$500K+', '$2M ARR'). Verbatim if stated, short inference if strongly implied. Null if not determinable.",
    "kpis":          "array of 3-5 strings — the specific business performance metrics the prospect's service directly helps their ICP improve. Extract verbatim if mentioned. If not explicitly stated, INFER from the service description, promised outcomes, and problems solved — look at what their clients gain. Return short, specific metric names like 'Revenue per client', 'Customer acquisition rate', 'Client retention rate', 'Brand visibility', 'Lead conversion rate', 'Average deal size'. Never null — always infer at least 3."
  },
  "metrics": {
    "ltv":        "string | null — FIRST-YEAR revenue per client (not lifetime value — the field name is legacy). If a clear annual or one-time price is stated, compute the annual value (e.g. '$5,000/year') and set _provenance.\"metrics.ltv\" = \"computed\". If stated verbatim ('LTV is $20k'), use that verbatim with _provenance \"transcript\". NEVER compute from goal language ('I want $30k/month'). null + _provenance \"missing\" if no price/LTV.",
    "close_rate": "string | null — current close rate, verbatim from transcript. NEVER infer. null + _provenance \"missing\" if not explicitly stated.",
    "show_rate":  "string | null — current show/attendance rate, verbatim from transcript. NEVER infer. null + _provenance \"missing\" if not explicitly stated."
  },
  "angle": {
    "pain":        "string | null — the DEEP, specific, emotional frustration their clients experience. Go beyond the surface problem: what does it actually cost them (money, time, stress, missed opportunity)? What have they tried that didn't work? What does failure look or feel like for their client day-to-day? Write in customer language — raw frustration, not a polished problem statement. Pull their exact words from the transcript wherever possible. 4-6 sentences.",
    "result":      "string | null — the concrete before/after transformation they deliver. What specifically changes for the client? What does their business or life look like 6-12 months after working with this person? Be specific about outcomes — revenue, time saved, stress removed, capability gained. Include verbatim numbers if mentioned. 3-5 sentences.",
    "methodology": "string | null — their named framework or system if they mentioned one (exact name)",
    "proof":       "string | null — their single best client outcome with specific numbers verbatim"
  },
  "verbatim": {
    "pain_quote":   "string | null — exact verbatim quote (≤40 words) of the prospect describing their clients' biggest pain. Must be their actual spoken words. null if no clear quote.",
    "result_quote": "string | null — exact verbatim quote (≤30 words) of the prospect describing what they deliver. null if no clear quote.",
    "goal_quote":   "string | null — exact verbatim quote (≤30 words) of what they want to achieve. null if no clear quote."
  },
  "situation": {
    "current_lead_gen": "string | null — how they currently get clients, verbatim or close paraphrase (e.g. '100% referrals', 'cold email + LinkedIn + events')",
    "revenue_range":    "string | null — their current revenue if mentioned (e.g. '$2M ARR', '$500K-$1M/year')",
    "team_size":        "string | null — their team/company size if mentioned",
    "biggest_challenge":"string | null — the single most important challenge they named for their own business growth (not their clients' challenges). 1-2 sentences."
  },
  "context": {
    "goals":       "string | null — what they want to achieve in next 6-12 months",
    "why_webinar": "string | null — why they are exploring webinars or this system specifically"
  },
  "titles": {
    "a": "string | null — compelling webinar title based on their pain + result, max 70 chars",
    "b": "string | null — second variant with different angle or audience framing, max 70 chars"
  },
  "webinar": {
    "_doc": "The nine beats of the webinar the PROSPECT will run for THEIR audience. Written from the seat of the prospect's ICP — the person who will watch the webinar — not from Quantum Scaling's seat and not addressed to the prospect. Each beat is a headline (the claim), a sub-line that completes the thought, and at most one supporting line. Sparse and instantly legible: a busy buyer must know what the slide claims before they finish reading it. Return null for any beat the transcript and website genuinely cannot support — a generic fallback is shown instead, which is far better than an invented specific.",
    "bold_claim":      "object | null — {headline, sub, line}. The one thing the audience has not considered, stated flatly. Draw from angle.methodology or the prospect's contrarian point of view. Example shape — headline: 'Your margin isn't leaking in the machines.' sub: 'It's leaking in the handoffs between them.'",
    "problem":         "object | null — {headline, sub, line}. The thing the audience lives with daily, in their language. Condense angle.pain to one sharp claim; do NOT paste the whole pain paragraph.",
    "cost_of_waiting": "object | null — {headline, sub, line}. What another year of not fixing it costs, in the audience's own money or time. Only produce a number if the transcript or website supports one; otherwise make the cost concrete without inventing a figure. NEVER fabricate a percentage or dollar amount.",
    "good_looks_like": "object | null — {headline, sub, line}. The destination in the audience's units, drawn from angle.result. Specific outcomes, verbatim numbers only if stated.",
    "case_study":      "object | null — {headline, sub, line, before, after}. ONE OF THE PROSPECT'S OWN CLIENTS — a customer of the prospect, shown to the prospect's audience. This is NOT a Quantum Scaling client and must never be filled from the QS case-study library; the direction is opposite. Source from angle.proof. Null if the transcript names no client result.",
    "how_it_goes":     "object | null — {headline, sub, line}. What the engagement actually looks like from first contact to result — timeline, first milestone, what the buyer has to do. Removes the fear of a long vague engagement. Source from angle.methodology.",
    "risks":           "object | null — {headline, sub, risks:[{risk, answer}]}. The objections said out loud before the audience raises them. Cover the four categories that come up: money/investment, fear of it not working, communication or being left alone, and time. 3-4 entries. Each risk is phrased as the buyer would say it; each answer is structural, not reassurance.",
    "close":           "object | null — {headline, sub, line, cta}. One ask, nothing to weigh up. The honest framing is that the audience could do this themselves but it would take them far longer than buying it. cta is the single action, e.g. 'Book a 30-minute teardown'."
  },
  "_provenance": {
    "prospect.company":        "one of: transcript | inferred | missing — how you got this value",
    "prospect.contact_name":   "one of: transcript | inferred | missing",
    "prospect.contact_title":  "one of: transcript | inferred | missing — use 'inferred' when ownership is clear but title not stated verbatim",
    "prospect.offering_name":  "one of: transcript | missing",
    "prospect.offer_description": "one of: transcript | website | inferred | missing — 'website' if drawn from the scraped site copy, 'inferred' if synthesized from company + offering + angle.result, 'transcript' if quoted",
    "prospect.business_model":    "one of: transcript | website | inferred | unknown — 'transcript' if the prospect explicitly described their delivery model, 'website' if classified from the scraped site copy (look for 'pay-per-lead', 'done-for-you', 'self-serve', 'we generate / deliver / handle', etc.), 'inferred' if synthesized from offering_name + offer_description, 'unknown' if genuinely indeterminate",
    "prospect.website":           "one of: transcript | missing — 'transcript' if the prospect spoke their URL on the call, 'missing' otherwise",
    "icp.role":                "one of: transcript | missing",
    "icp.industry":            "one of: transcript | missing",
    "icp.company_size":        "one of: transcript | missing",
    "icp.geography":           "one of: transcript | missing — NEVER fabricate or echo example countries from the instructions; missing if the transcript is silent",
    "icp.company_revenue":     "one of: transcript | missing",
    "metrics.ltv":             "one of: transcript | computed | missing — 'computed' when derived from a stated price",
    "metrics.close_rate":      "one of: transcript | missing — NEVER inferred",
    "metrics.show_rate":       "one of: transcript | missing — NEVER inferred",
    "angle.pain":              "one of: transcript | missing",
    "angle.result":            "one of: transcript | missing",
    "angle.methodology":       "one of: transcript | missing",
    "angle.proof":             "one of: transcript | missing — NEVER inferred",
    "situation.revenue_range": "one of: transcript | missing — NEVER inferred from goals",
    "situation.team_size":     "one of: transcript | missing",
    "situation.current_lead_gen": "one of: transcript | missing",
    "context.goals":           "one of: transcript | missing"
  }
}`;

  // Streamed + retried (see claudeMessage): connection drops mid-stream don't
  // auto-retry in the SDK, so we wrap with backoff. Returns the same Message.
  const message = await claudeMessage(anthropic, {
    model: 'claude-sonnet-4-6',
    max_tokens: 3000,
    temperature: 0,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }]
  }, 'extract-brief');

  const raw = message.content[0].text;
  return extractJsonObject(raw); // null → modal opens blank for manual entry
}

function emptyBrief(contactInfo) {
  const company = contactInfo.company || null;
  const name    = contactInfo.name    || null;
  const title   = contactInfo.title   || null;
  return {
    prospect:  { company, contact_name: name, contact_title: title, offering_name: null, offer_description: null, website: null },
    icp:       { role: null, target_audience_type: 'b2b', apollo_titles: null, apollo_keyword: null, industry: null, company_size: null, apollo_employee_ranges: null, geography: null, apollo_geography: null, apollo_person_locations: null, apollo_revenue_range: null, person_seniorities: null, company_revenue: null, kpis: null },
    metrics:   { ltv: null, close_rate: null, show_rate: null },
    angle:     { pain: null, result: null, methodology: null, proof: null },
    verbatim:  { pain_quote: null, result_quote: null, goal_quote: null },
    situation: { current_lead_gen: null, revenue_range: null, team_size: null, biggest_challenge: null },
    context:   { goals: null, why_webinar: null },
    titles:    { a: null, b: null },
    // Nine webinar beats. Null entries fall back to generic copy at render time
    // (WEBINAR_FALLBACKS) rather than being invented by the model.
    webinar:   { bold_claim: null, problem: null, cost_of_waiting: null, good_looks_like: null,
                 case_study: null, how_it_goes: null, risks: null, close: null },
    _provenance: {
      // External fields populated by GHL/Apollo/website_title at prefetch time —
      // marked as missing if not filled; the prefetch wrapper overlays the right
      // source. Transcript-only fields stay missing because there was no transcript.
      'prospect.company':        company ? 'external' : 'missing',
      'prospect.contact_name':   name    ? 'external' : 'missing',
      'prospect.contact_title':  title   ? 'external' : 'missing',
      'icp.geography':           'missing',
      'metrics.ltv':             'missing',
      'metrics.close_rate':      'missing',
      'metrics.show_rate':       'missing',
      'angle.pain':              'missing',
      'angle.result':            'missing',
      'angle.proof':             'missing',
      'situation.revenue_range': 'missing',
    },
  };
}

// ── Apollo helpers ────────────────────────────────────────────────────────────
function mapCompanySize(sizeStr) {
  if (!sizeStr) return ['11,50', '51,200'];
  const s = sizeStr.toLowerCase();
  if (/solo|1.person|solopreneur/.test(s)) return ['1,1'];
  if (/\bsmall\b/.test(s) && !/team/.test(s)) return ['1,10'];
  if (/1.10|under 10|fewer than 10/.test(s)) return ['1,10'];
  if (/10.50|startup|small.*team/.test(s)) return ['1,10', '11,50'];
  if (/1000\+|1,000\+|very large/.test(s)) return ['1001,10000'];
  if (/500\+|enterprise|large/.test(s)) return ['501,1000', '1001,10000'];
  if (/200.500|mid.market/.test(s)) return ['201,500'];
  if (/100\+|ideally 100/.test(s)) return ['101,200', '201,500'];
  if (/50\+/.test(s) && !/200|500|1000/.test(s)) return ['51,200'];
  if (/50.200|mid.size|growing/.test(s)) return ['51,200'];
  return ['11,50', '51,200'];
}
function fmtEmp(n) {
  if (!n) return '';
  if (n <= 10) return `${n} emp`;
  if (n <= 200) return `${Math.round(n/10)*10} emp`;
  if (n <= 1000) return `~${Math.round(n/100)*100} emp`;
  return `${Math.round(n/1000)}K+ emp`;
}

// Collapses Apollo's apollo_employee_ranges (e.g. ['1,10','11,50','51,200']) into a
// single display string for the Size column when exact employee counts aren't
// returned by search. ['1,10','11,50','51,200'] → '1–200 emp'.
function formatEmployeeRangeBand(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return '';
  const bounds = ranges
    .map(r => String(r).split(',').map(n => parseInt(n, 10)))
    .filter(([lo, hi]) => Number.isFinite(lo) && Number.isFinite(hi));
  if (!bounds.length) return '';
  const lo = Math.min(...bounds.map(b => b[0]));
  const hi = Math.max(...bounds.map(b => b[1]));
  return lo === hi ? `${lo} emp` : `${lo}–${hi} emp`;
}

// Bulk people-match for an array of deduped leads. Costs 1 Apollo enrichment
// credit per lead with an apollo_id (so ~25 credits per fresh lead_list / rerun).
// Why every lead, every time:
//   - Search responses strip last_name (obfuscated as "Mo***e"), email, and
//     employee count on this Apollo plan. Match unlocks all three.
//   - Pre-matching at lead_list time means the rep sees real names + emails
//     immediately in the table; no per-lead Reveal click required for the
//     baseline view. (Reveal button is still wired for old jobs that don't
//     have apollo_id, and as a manual refresh if anything ever needs it.)
// The website column intentionally stays on the free proxy-scrape value; this
// helper only overrides name / email / company_size when match returns them.
// A lead is only "reachable" if its email is a real address — not null and not
// Apollo's "email_not_unlocked@domain.com" placeholder (returned when the
// account is out of email credits or the contact's address is gated). Used by
// finalizeLeadList to decide which leads count toward the demo's emailed-25.
function hasUsableEmail(lead) {
  const e = String(lead && lead.email || '').toLowerCase().trim();
  return e.includes('@') && !e.startsWith('email_not_unlocked@');
}

// Returns the number of credit-consuming people/match calls issued (cache hits
// cost 0). finalizeLeadList uses this to budget its backfill pass. Mutates the
// passed leads in place.
async function peopleMatchAllLeads(leads, cache = null) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY || !Array.isArray(leads) || !leads.length) return 0;

  // Phase 0: hydrate from prior-job cache before any Apollo call. Saves 1
  // credit per lead that the same prospect has already enriched on a previous
  // run. The cache is keyed by apollo_id (stable across reruns).
  let cacheHits = 0;
  if (cache && cache.size) {
    for (const lead of leads) {
      if (!lead || !lead.apollo_id || lead.revealed) continue;
      const hit = cache.get(lead.apollo_id);
      if (!hit) continue;
      // Copy the cheap, always-useful fields regardless of email.
      if (hit.name)         lead.name         = hit.name;
      if (hit.company_size) lead.company_size = hit.company_size;
      if (hit.website)      lead.website      = hit.website;
      if (hit.linkedin_url) lead.linkedin_url = hit.linkedin_url;
      if (hit.photo_url)    lead.photo_url    = hit.photo_url;
      if (hit.headline)     lead.headline     = hit.headline;
      // Only treat the lead as fully revealed (and skip the paid re-match) when
      // the cache actually holds an email. A prior run that revealed a lead but
      // never got an address used to poison the cache: revealed=true with
      // email=null permanently suppressed any retry, so the lead showed "—"
      // forever. Leaving revealed=false here lets the match step try again.
      if (hit.email) {
        lead.email = hit.email;
        lead.revealed = true;
        cacheHits++;
      }
    }
  }

  const targets = leads.filter(l => l && l.apollo_id && !l.revealed);
  if (!targets.length) {
    if (cacheHits) console.log(`[lead_list] People-match: 0 new calls (${cacheHits} reused from prior jobs — 0 credits)`);
    return 0;
  }

  const CONCURRENCY = 5;
  let matched = 0;
  let websiteFromEmail = 0;

  // One retry on transient failure (429 rate-limit / timeout). A single dropped
  // call used to silently leave a lead email-less; under real concurrency
  // (multiple jobs matching at once) that turned into many missing addresses.
  const matchOnce = async (id) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch('https://api.apollo.io/api/v1/people/match', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': APOLLO_KEY },
          body: JSON.stringify({ id }), // NO reveal_personal_emails, NO reveal_phone_number
          signal: AbortSignal.timeout(10000)
        });
        if (r.ok) return await r.json();
        if (r.status !== 429) return null; // hard error — don't retry
        await new Promise(res => setTimeout(res, 600)); // backoff before retry
      } catch (e) {
        if (attempt === 1) return null;
      }
    }
    return null;
  };

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const batch = targets.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (lead) => {
      try {
        const d = await matchOnce(lead.apollo_id);
        if (!d) return;
        const p = d.person || {};
        if (p.first_name && p.last_name) {
          lead.name = `${p.first_name} ${p.last_name}`.trim();
        } else if (p.name) {
          lead.name = p.name;
        }
        // Reject Apollo's "email_not_unlocked@domain.com" placeholder — storing
        // it would make the lead look reachable when it isn't.
        if (p.email && !/^email_not_unlocked@/i.test(p.email)) lead.email = p.email;
        const emp = p.organization?.estimated_num_employees;
        if (Number.isFinite(emp) && emp > 0) lead.company_size = fmtEmp(emp);
        // Validate / fill Website from the work-email domain when it's
        // non-free-mail and roughly matches the company name. The email domain
        // is the most authoritative source for "where does this person work"
        // — overrides any prior value from the DDG proxy scrape, which can land
        // on adjacent pages (regulator websites, news, directory listings).
        if (lead.email) {
          const emailDomain = (lead.email.split('@')[1] || '').toLowerCase().trim();
          if (emailDomain && !isFreeMailDomain(emailDomain) && emailDomainMatchesCompany(emailDomain, lead.company)) {
            const newSite = 'https://' + emailDomain;
            if (lead.website !== newSite) {
              lead.website = newSite;
              websiteFromEmail++;
            }
          }
        }
        lead.revealed = true;
        matched++;
      } catch (e) {
        // Match failure is non-fatal — lead still renders with obfuscated name,
        // and the rep can manually click Reveal to retry the single lead.
      }
    }));
  }
  const withEmail = targets.filter(hasUsableEmail).length;
  console.log(`[lead_list] People-match: ${matched}/${targets.length} leads matched, ${withEmail} with usable email (${targets.length} enrichment credits) | reused from prior jobs: ${cacheHits} | website set from email domain: ${websiteFromEmail}`);
  return targets.length;
}

// ── Even title distribution ───────────────────────────────────────────────────
// Apollo's person_titles is an OR filter, and Apollo ranks the union by its own
// relevance — which is dominated by whichever title has the biggest matching
// population. A rep who enters 10 titles therefore gets a list dominated by one
// of them (observed on a 10-title tattoo-studio ICP: ~90% of the 25 were
// "Tattoo Artist"). These three helpers spread the final 25 evenly across the
// titles that were actually searched. The retrieval half of the fix — making
// sure the pool CONTAINS the other titles at all — is the fan-out step in
// guaranteedLeadSearch; re-ordering alone can't balance a single-title pool.

// Reduce a title to a space-delimited word sequence so ICP chips and messy
// real-world titles compare on equal footing. The NFD + combining-mark strip
// folds accents BEFORE the character-class filter: this product fans every EU
// chip out to 27 countries (see expandEU), so "Geschäftsführer" and
// "Geschaftsfuhrer" have to land on the same key — and a plain [^a-z0-9] filter
// would have shredded the first into "gesch ftsf hrer". Unicode letter/number
// classes keep non-Latin scripts intact for the same reason.
// Accepted collision: "C++" and "C#" normalize alike. Irrelevant in the
// owner-operator SMB markets this runs against; noted so it isn't a surprise.
//   "Business Owner/ Tattoo Artist" → "business owner tattoo artist"
function normalizeTitleKey(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// Whole-word-sequence containment over two already-normalized titles. Padding
// both sides is what keeps a searched "Artist" out of "Artistic Director" while
// still matching "Business Owner Tattoo Artist" — a bare substring test
// over-matches, and an equality test misses every compound title, which in
// owner-operator markets is most of them. This subsumes splitTitleParts:
// normalizing punctuation to spaces makes every delimiter-split part a
// contiguous word run of the whole, so a separate parts pass adds nothing.
function titleContainsPhrase(hayNorm, needleNorm) {
  if (!hayNorm || !needleNorm) return false;
  return ` ${hayNorm} `.includes(` ${needleNorm} `);
}

// Person dedupe + title round-robin + company dedupe, in one pass. Replaces the
// plain company dedupe that used to open finalizeLeadList.
//
// Bucket membership is a UNION, not a partition: real titles are compound
// ("Business Owner/ Tattoo Artist"), so one lead legitimately belongs to several
// buckets. Each lead is still CONSUMED once — whichever bucket reaches it first
// claims it and the rest skip past — so the split self-balances without needing
// a bipartite matching.
//
// The company claim is folded INTO the rotation rather than run afterwards. Run
// afterwards, a bucket whose winner collided with an already-claimed company
// would forfeit that slot with nothing to compensate it — which is exactly the
// "one shop, five artists" case this whole fix exists for. Advancing within the
// same turn keeps every title's share intact.
//
// Returns { leads, poolCounts, balanced }. `leads` is the company-deduped,
// title-balanced pool; everything downstream (has_email partition → reveal loop
// → slice 25) is unchanged and inherits the balance because Array#filter is stable.
function balanceLeadsByTitle(rawLeads, searchedTitles) {
  // Case-insensitive title dedupe — a duplicated chip ("Owner" twice, or a
  // translator emitting both "Owner" and "owner") would otherwise take two turns
  // per round and double its own weight.
  const titles = [];
  const titleSeen = new Set();
  for (const t of (Array.isArray(searchedTitles) ? searchedTitles : [])) {
    const raw = String(t || '').trim();
    const k = normalizeTitleKey(raw);
    if (!raw || !k || titleSeen.has(k)) continue;
    titleSeen.add(k);
    titles.push(raw);
  }

  // ── 1. Person dedupe, unioning the fan-out's _matched_title tags ───────────
  // The fan-out re-returns people the combined search already found. First-wins
  // keeps the combined-pool copy (Apollo relevance order), but that copy is the
  // UNTAGGED one — so we fold every duplicate's tag into it rather than letting
  // dedupe throw them away. That matters because relaxFilter can set
  // include_similar_titles, after which a person_titles:["Piercer"] slice
  // legitimately returns someone titled "Body Modification Specialist" — a lead
  // no string rule of ours would ever bucket. The tag is the only ground truth.
  const byPerson = new Map();
  const people = [];
  for (const l of (rawLeads || [])) {
    if (!l) continue;
    const key = l.apollo_id
      || `${String(l.name || '').trim().toLowerCase()}|${String(l.company || '').trim().toLowerCase()}`;
    const prior = (key === '|') ? null : byPerson.get(key);  // no id AND no name/company: never collapse
    if (prior) {
      if (l._matched_title && !prior._matched_titles.includes(l._matched_title)) {
        prior._matched_titles.push(l._matched_title);
      }
      continue;
    }
    l._matched_titles = l._matched_title ? [l._matched_title] : [];
    if (key !== '|') byPerson.set(key, l);
    people.push(l);
  }

  // One person per company — the hard product rule. A lead with no company name
  // is dropped, matching the dedupe this replaces.
  const claimed = new Set();
  const out = [];
  const coKey = l => String((l && l.company) || '').trim().toLowerCase();
  const claim = (l) => {
    const co = coKey(l);
    if (!co || claimed.has(co)) return false;
    claimed.add(co);
    out.push(l);
    return true;
  };

  // Nothing to balance. Degenerates to exactly the old behaviour: company dedupe
  // in Apollo rank order.
  if (titles.length < 2) {
    for (const l of people) claim(l);
    return { leads: out, poolCounts: null, balanced: false };
  }

  // ── 2. Buckets (union membership) ─────────────────────────────────────────
  const norms = titles.map(t => ({ raw: t, norm: normalizeTitleKey(t) }));
  const buckets = new Map(titles.map(t => [t, []]));
  const unbucketed = [];
  for (const l of people) {
    const leadNorm = normalizeTitleKey(l.title);
    let hit = false;
    for (const { raw, norm } of norms) {
      // Apollo's own tag first (authoritative), string inference second.
      if (l._matched_titles.includes(raw) || titleContainsPhrase(leadNorm, norm)) {
        buckets.get(raw).push(l);
        hit = true;
      }
    }
    if (!hit) unbucketed.push(l);
  }

  const poolCounts = Object.fromEntries(titles.map(t => [t, buckets.get(t).length]));

  // Float email-reachable leads to the front of each bucket. Array#sort is
  // stable in V8, so Apollo's relevance order survives inside each group. This
  // is what makes the balance SURVIVE the has_email partition further down:
  // without it, a title whose people mostly lack listed addresses has its
  // round-robin slots filtered straight out of emailedPool, and the reveal loop
  // refills them from whichever title happens to be email-rich — quietly
  // undoing the split right before the final 25 are chosen.
  for (const q of buckets.values()) q.sort((a, b) => (b.has_email ? 1 : 0) - (a.has_email ? 1 : 0));

  // ── 3. Round-robin, scarcest bucket first ─────────────────────────────────
  // Ascending pool depth, ties broken by the rep's chip order. The failure being
  // fixed is abundant titles crowding out scarce ones, so letting the scarce
  // bucket pick first directly inverts it — a scarce title can never be starved
  // by an abundant one whose members overlap it (e.g. when every "Shop Manager"
  // in this market is also a "Tattoo Artist"). Computed once, so reruns on the
  // same pool reproduce. Bonus: with 25 slots over 10 titles someone gets 3 and
  // someone gets 2, and this hands the extra to the scarcest — the right
  // direction. The slice(0, TARGET) trim downstream cuts the tail, i.e. the most
  // abundant titles, for the same reason. Don't "fix" either later.
  const order = [...titles].sort((a, b) =>
    (buckets.get(a).length - buckets.get(b).length) || (titles.indexOf(a) - titles.indexOf(b)));

  // Persistent per-bucket cursor rather than shift() — keeps the whole rotation
  // O(total) instead of O(n²).
  const taken = new Set();
  const cursor = new Map(titles.map(t => [t, 0]));
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const t of order) {
      const q = buckets.get(t);
      let i = cursor.get(t);
      // Skip leads another bucket already claimed, and leads whose company is
      // already represented. Advancing within this same turn is what stops a
      // company collision from costing this title its slot.
      while (i < q.length && (taken.has(q[i]) || !coKey(q[i]) || claimed.has(coKey(q[i])))) i++;
      cursor.set(t, i + 1);
      if (i >= q.length) continue;
      const lead = q[i];
      taken.add(lead);
      lead._title_bucket = t;          // which title won this slot — drives title_mix
      claim(lead);
      progressed = true;
    }
  }

  // Leads matching no entered title go last (still company-deduped) so they only
  // ever surface as backfill, after every title has been exhausted.
  for (const l of unbucketed) if (!taken.has(l)) claim(l);

  return { leads: out, poolCounts, balanced: true };
}

// Shared finalizer for the lead list. Used by handleLeadList (worker path) AND
// the POST /api/jobs/:id/rerun-apollo handler — both used to have their own
// dedup logic. Without this, rerun-apollo persisted the raw Apollo response
// (no dedup, no Size column fallback), and the lead-table UI would show
// duplicates and empty Size cells for every job that was re-run.
//
// The headline behaviour is "give the rep 25 leads they can actually email."
// Apollo's free search returns a deep, deduped candidate pool tagged with a
// per-contact has_email flag; the paid people/match only returns an address
// when has_email is true. We therefore:
//   1. Dedup by company name (case-insensitive) across the FULL pool. First
//      occurrence wins — Apollo ranks higher-relevance contacts first.
//   2. Order email-reachable contacts ahead of the rest (stable, so relevance
//      order is preserved within each group). The old code took the first 25 by
//      rank and ignored has_email, so on sparse/niche ICPs most of the 25 came
//      back address-less and the demo list showed only a handful of emails.
//   3. People-match the first 25, then top up: every lead that still has no
//      usable email is swapped for the next reachable candidate and matched,
//      bounded by MATCH_BUDGET so a pathological pool can't burn unlimited
//      enrichment credits.
//   4. Apply the ICP's employee-range band as a Size fallback whenever the lead
//      itself has no company_size (the people-search response strips it on this
//      Apollo plan tier).
async function finalizeLeadList(rawLeads, icp, enrichmentCache = null, progressCb = null, searchedTitles = null) {
  const TARGET = 25;
  const MATCH_BUDGET = 32; // 25 target + headroom to backfill match misses

  // The titles the search ACTUALLY ran with. guaranteedLeadSearch's relaxation
  // loop can rewrite person_titles, and a translator-built icp.apollo_payload
  // replaces icp.apollo_titles wholesale (see fetchLeadsFromApollo's
  // hasTranslatedPayload branch), so finalPayload.person_titles is
  // authoritative. icp.apollo_titles is only the fallback for a caller that
  // passes nothing at all — an EXPLICIT empty array means "searched without
  // titles" and must not fall back, or we'd bucket by titles Apollo never used.
  const titles = (searchedTitles !== undefined && searchedTitles !== null)
    ? (Array.isArray(searchedTitles) ? searchedTitles : [])
    : (Array.isArray(icp?.apollo_titles) ? icp.apollo_titles : []);

  // 1. Person dedupe → even split across the rep's titles → one-per-company, in
  //    a single pass (see balanceLeadsByTitle). Ordering the pool by title here,
  //    rather than after the company dedupe, is deliberate: company slots are
  //    handed out first-come, so a dominant title left at the front of the pool
  //    would claim every company and undo the split before the has_email pass
  //    ever sees it. With fewer than 2 titles this is byte-for-byte the old
  //    company-dedupe-in-Apollo-rank-order behaviour.
  const { leads: deduped, poolCounts, balanced } = balanceLeadsByTitle(rawLeads, titles);

  const sizeFallback = formatEmployeeRangeBand(icp?.apollo_employee_ranges);
  const applySize = list => { if (sizeFallback) list.forEach(l => { if (!l.company_size) l.company_size = sizeFallback; }); };

  // 2. Reveal (paid people/match) ONLY leads that have an email. A match on a
  //    has_email=false lead can't return an address — it would just waste a
  //    credit — so non-emailed leads are never matched; they become free
  //    backfill. Reveal emailed leads adaptively in batches until 25 have a
  //    usable address or the credit budget is hit (a little headroom per batch
  //    covers match misses).
  const emailedPool    = deduped.filter(l => l.has_email);
  const nonEmailedPool = deduped.filter(l => !l.has_email);
  const revealed = [];
  let creditsSpent = 0, cursor = 0;
  while (revealed.length < TARGET && cursor < emailedPool.length && creditsSpent < MATCH_BUDGET) {
    const take = Math.min((TARGET - revealed.length) + 3, MATCH_BUDGET - creditsSpent, emailedPool.length - cursor);
    if (take <= 0) break;
    const batch = emailedPool.slice(cursor, cursor + take);
    cursor += take;
    applySize(batch);
    creditsSpent += await peopleMatchAllLeads(batch, enrichmentCache);
    for (const l of batch) if (hasUsableEmail(l)) revealed.push(l);
  }

  // 3. Assemble up to 25: revealed-with-address first, then free backfill
  //    (emailed leads we didn't reveal, then non-emailed) so the rep always sees
  //    up to 25 rows even on a sparse/niche market — at NO extra credit cost.
  const usedSet  = new Set(revealed);
  const backfill = [...emailedPool.filter(l => !usedSet.has(l)), ...nonEmailedPool];
  const leads = [...revealed, ...backfill].slice(0, TARGET);
  applySize(leads);
  const emailed = leads.filter(hasUsableEmail).length;
  console.log(`[lead_list] Finalize: ${deduped.length} unique companies → ${leads.length} leads, ${emailed} emailed + ${leads.length - emailed} backfilled (${creditsSpent} credits)`);

  // The split we actually achieved across the FINAL 25 — the number this whole
  // change is judged on. Seeded with every searched title so a title that
  // produced nothing reads as 0 rather than vanishing from the list: "Piercer 0"
  // tells the rep to drop that chip. poolCounts alongside it separates "Apollo
  // has nobody with this title here" from "we found them but companies ran out".
  let titleMix = null;
  if (balanced) {
    const counts = {};
    for (const t of titles) { const k = String(t || '').trim(); if (k) counts[k] = 0; }
    let unmatched = 0;
    for (const l of leads) {
      if (l._title_bucket && counts[l._title_bucket] !== undefined) counts[l._title_bucket]++;
      else unmatched++;
    }
    titleMix = { counts, pool_counts: poolCounts, unmatched };
    console.log(`[lead_list] Title mix (final ${leads.length}): `
      + Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(' · ')
      + ` | no-title-match: ${unmatched}`);
  }

  // Hydrate website + company LinkedIn for the final 25 only (free DDG scrape).
  // Runs AFTER people-match so the authoritative email-domain website set by the
  // match wins — enrichLeadsWithCompanyData only fills leads that still have no
  // website. Moved here from fetchLeadsFromApollo so the deep paginated pool
  // (up to ~180 unique companies) isn't scraped wholesale every run.
  if (progressCb) await progressCb({ progress: 65, message: 'Hydrating website + company LinkedIn…' });
  await enrichLeadsWithCompanyData(leads, progressCb);

  // Stale-code alarm bell. peopleMatchAllLeads filters on `l.apollo_id`; if
  // no lead has one, the match step silently does nothing and the rep ends up
  // staring at obfuscated names. The only way freshly-searched leads can all
  // lack apollo_id is when the running container is using an older build of
  // normalizePerson that pre-dates the apollo_id field — i.e. a module-cache
  // miss after a Render deploy. Surface it loudly so the next time it happens
  // we catch it in the logs instead of from a UI complaint.
  const withId = leads.filter(l => l && l.apollo_id).length;
  if (leads.length > 0 && withId === 0) {
    console.warn(`[lead_list] ⚠ 0/${leads.length} leads have apollo_id — `
      + `normalizePerson is running stale code (no people-match possible). `
      + `Force a clearCache redeploy on Render and rerun this job.`);
  } else if (leads.length > 0 && withId < leads.length) {
    console.warn(`[lead_list] ${withId}/${leads.length} leads have apollo_id — partial match coverage`);
  }
  return { leads, sizeFallback, titleMix };
}
const PARKING_SIGNALS = ['domain for sale','this domain is for sale','buy this domain','coming soon','under construction','parked by','domain parking'];
// ── Jina AI Reader — JS-rendering-aware website scraper ─────────────────────
// Replaces raw fetch() + HTML parser. Jina runs a headless browser on their end,
// so React/Next.js/Vue sites return actual content instead of empty shells.
// No API key required. Format: https://r.jina.ai/{full-url}
async function websiteQualityCheck(url, timeoutMs = 7000) {
  if (!url) return null;
  const jinaFetch = async (targetUrl) => {
    try {
      const res = await fetch(`https://r.jina.ai/${targetUrl}`, {
        headers: { 'Accept': 'text/plain', 'X-Return-Format': 'text' },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) return '';
      return (await res.text()).trim();
    } catch(e) { return ''; }
  };

  const base = url.replace(/\/$/, '');

  // Step 1: fetch homepage
  let text = await jinaFetch(base);

  // Step 2: if homepage is thin (<250 chars), try /about and /about-us in parallel
  // About pages have higher signal density — they describe who the company serves,
  // not just marketing taglines.
  if (text.length < 250) {
    const [a, b] = await Promise.all([jinaFetch(`${base}/about`), jinaFetch(`${base}/about-us`)]);
    const best = [a, b].sort((x, y) => y.length - x.length)[0];
    if (best.length > text.length) text = best;
  }

  if (text.length < 100) return null; // parked domain or completely empty
  if (PARKING_SIGNALS.some(s => text.toLowerCase().includes(s))) return null;

  // Jina already strips nav/footer/boilerplate — just trim to 500 chars
  return { excerpt: text.slice(0, 500) };
}
function normalizePerson(p, source) {
  // Normalize contact shape from people search into one format.
  //   - last_name_obfuscated instead of last_name on this plan
  //   - organization.name instead of organization_name
  //   - personal linkedin_url is paywalled in search; hydrate via people/match on reveal
  const org = p.organization || p.account || {};
  const name = p.name
    || (p.first_name && (p.last_name || p.last_name_obfuscated)
        ? `${p.first_name} ${p.last_name || p.last_name_obfuscated}`.trim()
        : (p.first_name || null));
  const company = p.organization_name || org.name || org.short_description || null;
  const website = p.website_url || org.website_url || org.primary_domain || org.domain || org.primary_domain_url || null;
  const employeeCount = p.organization_num_employees || org.estimated_num_employees || org.employees || null;
  return {
    apollo_id:           p.id || null,                                  // needed for on-demand reveal
    name,
    title:               p.title,
    company,
    company_size:        fmtEmp(employeeCount),
    has_email:           !!p.has_email,                                 // Apollo search flag — true means people/match can return an address. Used by finalizeLeadList to select reachable leads.
    website,
    linkedin_url:        p.linkedin_url || null,                        // display URL — company LI fills this in via hydration; reveal swaps in personal LI
    company_linkedin_url: null,                                         // populated by enrichLeadsWithCompanyData
    photo_url:           null,                                          // populated on reveal
    email:               null,                                          // populated on reveal
    headline:            null,                                          // populated on reveal
    revealed:            false,                                         // true after rep clicks Reveal (1 enrichment credit spent)
    _source: source
  };
}

// ── Company hydration — DuckDuckGo scrape via Jina Reader (zero Apollo credits) ──
// People search returns only org.name on this plan; Apollo's mixed_companies/search
// would fill website + company LinkedIn but it costs 1 credit per call (verified by
// isolation test: 10 search calls → +10 enrichment credits). At 25 unique companies
// per job that's 25 silent credits per fresh search and per rerun.
//
// Replaced with a free search-engine scrape. We hit DuckDuckGo's HTML SERP through
// Jina Reader (no API key, already used elsewhere in this file). DuckDuckGo wraps
// each organic result URL inside a `duckduckgo.com/l/?uddg=<encoded-real-url>` link
// — we parse those, decode them, then pick:
//   - first non-social/non-directory hostname  → website
//   - first linkedin.com/company/...           → company_linkedin_url
// Accuracy in spot-checks: ~85% on Website, ~70% on Company LinkedIn. Reveal still
// overrides both with Apollo's authoritative data when the rep wants 100% accuracy.
//
// Cache is process-local. Render restarts on deploy (~daily), which resets it —
// fine because the same company name returns the same domain regardless.
const _companyLookupCache = new Map();

const _DDG_HOST_NOISE = /^(?:wikipedia|wikidata|bbb|manta|crunchbase|bloomberg|pitchbook|zoominfo|rocketreach|owler|capterra|g2|forbes|nytimes|wsj|reuters|cnbc|reddit|youtube|facebook|twitter|instagram|tiktok|threads\.net|x\.com|medium\.com|substack\.com|quora|signalhire|apollo\.io|duckduckgo|ddg\.gg|yahoo\.com|bing\.com|google\.com|googleusercontent|amazon|amzn|ebay|yelp|glassdoor|indeed)\./i;

function _extractFromDDG(text) {
  if (!text) return { website: null, company_linkedin_url: null };
  // DDG wraps every result: /l/?uddg=<urlencoded-real-url>&rut=...
  const matches = [...text.matchAll(/duckduckgo\.com\/l\/\?uddg=([^&\s\)\"']+)/g)];
  let website = null, companyLi = null;
  for (const m of matches) {
    let real;
    try { real = decodeURIComponent(m[1]); } catch { continue; }
    let u;
    try { u = new URL(real); } catch { continue; }
    const host = u.hostname.replace(/^www\./, '');
    if (!host) continue;
    if (!companyLi && /linkedin\.com$/.test(host) && /\/company\//.test(u.pathname)) {
      companyLi = 'https://www.linkedin.com' + u.pathname.replace(/\/$/, '');
    }
    if (!website
        && !_DDG_HOST_NOISE.test(host)
        && !/linkedin\.com$/.test(host)
        && !/\.(gov|edu|mil)$/.test(host)
        && host.split('.').length >= 2) {
      website = 'https://' + host;
    }
    if (website && companyLi) break;
  }
  return { website, company_linkedin_url: companyLi };
}

async function _searchEngineLookupCompany(name) {
  const key = (name || '').toLowerCase().trim();
  if (!key) return { website: null, company_linkedin_url: null };
  if (_companyLookupCache.has(key)) return _companyLookupCache.get(key);
  let result = { website: null, company_linkedin_url: null };
  const proxyKey = process.env.CORSPROXY_API_KEY;
  if (!proxyKey) {
    // Single-IP scraping trips DDG's captcha within a handful of calls
    // (verified locally — got HTTP 202 + 14 KB block pages from both Jina and
    // direct DDG after the first batch). Without the proxy we skip silently and
    // let the Website cell render as "—". Reveal still populates from Apollo.
    _companyLookupCache.set(key, result);
    return result;
  }
  try {
    const target = 'https://duckduckgo.com/html/?q=' + encodeURIComponent(name);
    const url = 'https://corsproxy.io/?key=' + encodeURIComponent(proxyKey)
              + '&url=' + encodeURIComponent(target);
    const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (r.ok) {
      const text = await r.text();
      // Captcha pages from DDG are ~14 KB but contain no uddg redirects, so
      // the parser already returns nulls for them. The length gate is a cheap
      // pre-check before doing the regex pass.
      if (text.length > 5000) result = _extractFromDDG(text);
    }
  } catch (e) {
    // Network failure / timeout — leave result null; lead still renders
  }
  _companyLookupCache.set(key, result);
  return result;
}

async function enrichLeadsWithCompanyData(leads, progressCb) {
  if (!leads.length) return leads;

  const uniqueCompanies = [...new Set(leads.map(l => l.company).filter(Boolean))];
  if (!uniqueCompanies.length) return leads;

  const orgByName = new Map();
  // corsproxy.io rotates the outbound IP so DDG's per-IP rate limit doesn't
  // bite us. Burst test of 25 names at concurrency 5 came back in 5.5s with
  // 25/25 hits. Without the proxy key we skip the call entirely (see
  // _searchEngineLookupCompany), so this concurrency only applies when we have
  // a working proxy.
  const CONCURRENCY = 5;
  let done = 0;

  for (let i = 0; i < uniqueCompanies.length; i += CONCURRENCY) {
    const batch = uniqueCompanies.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(async (name) => {
      const r = await _searchEngineLookupCompany(name);
      if (r.website || r.company_linkedin_url) orgByName.set(name, r);
    }));
    done = Math.min(uniqueCompanies.length, done + batch.length);
    // Hydration phase = 65 → 90% of overall progress; 25% range distributed across companies.
    // Awaited so a stale progress write can't land after the persist step at the end
    // of rerun-apollo and clobber the final status='completed' state.
    if (progressCb) {
      const pct = 65 + Math.round((done / uniqueCompanies.length) * 25);
      await progressCb({ progress: pct, message: `Looking up company websites (${done}/${uniqueCompanies.length})…` });
    }
  }

  let hits = 0;
  leads.forEach(l => {
    const o = orgByName.get(l.company);
    if (!o) return;
    if (!l.website && o.website) l.website = o.website;
    // Store the canonical company LI; mirror to linkedin_url only as the pre-reveal
    // display fallback. Reveal will overwrite linkedin_url with the authoritative
    // company URL from Apollo (or eventually the personal URL if we extend scope).
    if (o.company_linkedin_url) {
      l.company_linkedin_url = o.company_linkedin_url;
      if (!l.linkedin_url) l.linkedin_url = o.company_linkedin_url;
    }
    if (o.website || o.company_linkedin_url) hits++;
  });
  console.log(`[hydration] DDG-scrape: ${hits}/${leads.length} leads enriched (${orgByName.size}/${uniqueCompanies.length} unique companies looked up, cache size ${_companyLookupCache.size})`);
  return leads;
}

// ── EU countries list for Apollo geo expansion ─────────────────────────────────
const EU_COUNTRIES = [
  'Austria','Belgium','Bulgaria','Croatia','Cyprus','Czech Republic','Denmark',
  'Estonia','Finland','France','Germany','Greece','Hungary','Ireland','Italy',
  'Latvia','Lithuania','Luxembourg','Malta','Netherlands','Poland','Portugal',
  'Romania','Slovakia','Slovenia','Spain','Sweden',
  // Common non-EU European markets often meant when prospects say "Europe"
  'United Kingdom','Norway','Switzerland','Iceland'
];

// ── v3 Apollo Pipeline Functions ──────────────────────────────────────────────

const VALID_SENIORITIES = new Set([
  'owner', 'founder', 'c_suite', 'partner', 'vp',
  'head', 'director', 'manager', 'senior', 'entry', 'intern'
]);

// Apollo person_department_or_subdepartments accepts these exact snake_case
// slugs. The LLM planner (tam_estimate) tends to emit human phrases like
// "learning and development" which Apollo silently zeroes — normalizeDepartments
// maps common variants to real slugs and drops anything unrecognized.
const VALID_DEPARTMENTS = new Set([
  'c_suite','product_management','engineering_technical','design','education',
  'finance','human_resources','information_technology','legal','marketing',
  'medical_health','operations','sales','consulting','business_development',
  'support','administrative','accounting','arts_and_design','entrepreneurship',
  'media_communications'
]);
const DEPARTMENT_ALIASES = {
  'learning and development': 'human_resources', 'learning & development': 'human_resources',
  'l&d': 'human_resources', 'training': 'human_resources', 'talent': 'human_resources',
  'talent development': 'human_resources', 'people': 'human_resources', 'hr': 'human_resources',
  'human resources': 'human_resources', 'organizational development': 'human_resources',
  'it': 'information_technology', 'tech': 'information_technology', 'engineering': 'engineering_technical',
  'product': 'product_management', 'biz dev': 'business_development', 'bizdev': 'business_development',
  'medical': 'medical_health', 'healthcare': 'medical_health', 'comms': 'media_communications',
  'communications': 'media_communications', 'marketing communications': 'marketing'
};
function normalizeDepartments(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const raw of arr) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) continue;
    const slug = VALID_DEPARTMENTS.has(s) ? s : (DEPARTMENT_ALIASES[s] || DEPARTMENT_ALIASES[s.replace(/_/g, ' ')] || null);
    if (slug && VALID_DEPARTMENTS.has(slug) && !out.includes(slug)) out.push(slug);
  }
  return out;
}

const VALID_EMAIL_STATUSES = new Set([
  'verified', 'unverified', 'likely to engage', 'unavailable'
]);

const EMPLOYEE_RANGE_REGEX = /^\d+,\d+$/;

function sanitizeApolloPayload(payload) {
  const sanitized = { ...payload };
  const warnings = [];

  // Strip empty-array filter keys. Apollo accepts missing keys as "no filter",
  // but empty arrays can leak through translator output or stale ICP edits.
  // The result: a missing apollo_employee_ranges / apollo_geography no longer
  // searches against [] (which silently zeros out the pool on some endpoints)
  // — it just removes the filter and lets the broader pool through.
  const FILTER_ARRAY_KEYS = [
    'person_titles', 'person_seniorities', 'person_locations',
    'organization_locations', 'organization_num_employees_ranges',
    'q_organization_keyword_tags', 'person_department_or_subdepartments',
    'currently_using_any_of_technology_uids'
  ];
  for (const key of FILTER_ARRAY_KEYS) {
    if (Array.isArray(sanitized[key]) && sanitized[key].length === 0) {
      delete sanitized[key];
    }
  }
  if (typeof sanitized.q_keywords === 'string' && !sanitized.q_keywords.trim()) {
    delete sanitized.q_keywords;
  }

  // Validate seniorities
  if (sanitized.person_seniorities) {
    const before = sanitized.person_seniorities.length;
    sanitized.person_seniorities = sanitized.person_seniorities.filter(s =>
      VALID_SENIORITIES.has(s)
    );
    if (sanitized.person_seniorities.length < before)
      warnings.push(`Removed ${before - sanitized.person_seniorities.length} invalid seniorities`);
  }

  // contact_email_status — the new api_search endpoint ignores this filter and returns 0.
  // Remove it to allow the search to return results (has_email is returned per contact).
  if (sanitized.contact_email_status) {
    delete sanitized.contact_email_status;
  }

  // Validate employee ranges format
  if (sanitized.organization_num_employees_ranges) {
    sanitized.organization_num_employees_ranges =
      sanitized.organization_num_employees_ranges.filter(r => EMPLOYEE_RANGE_REGEX.test(r) || r === '10001+');
  }

  // Ensure q_keywords is string not array
  if (Array.isArray(sanitized.q_keywords)) {
    sanitized.q_keywords = sanitized.q_keywords.join(' ');
  }
  // Legacy: a stored apollo_payload with q_keywords (free text) gets promoted
  // to a single-tag q_organization_keyword_tags. The current pipeline doesn't
  // produce q_keywords anymore — it sends q_organization_keyword_tags directly
  // as an array — but this branch preserves back-compat for older payloads.
  if (typeof sanitized.q_keywords === 'string' && sanitized.q_keywords.trim()) {
    const phrase = sanitized.q_keywords.trim();
    if (!Array.isArray(sanitized.q_organization_keyword_tags) || sanitized.q_organization_keyword_tags.length === 0) {
      sanitized.q_organization_keyword_tags = [phrase];
    }
  }
  // No cap on q_organization_keyword_tags — Apollo ORs across the array, so
  // multiple industry tags broaden the pool rather than narrowing it.

  // Validate revenue (integers or null)
  if (sanitized.revenue_range) {
    if (sanitized.revenue_range.min !== null && !Number.isInteger(sanitized.revenue_range.min))
      sanitized.revenue_range.min = null;
    if (sanitized.revenue_range.max !== null && !Number.isInteger(sanitized.revenue_range.max))
      sanitized.revenue_range.max = null;
    if (!sanitized.revenue_range.min && !sanitized.revenue_range.max)
      delete sanitized.revenue_range;
  }

  // Normalize technology uids
  if (sanitized.currently_using_any_of_technology_uids) {
    sanitized.currently_using_any_of_technology_uids =
      sanitized.currently_using_any_of_technology_uids.map(t =>
        t.toLowerCase().replace(/[\\s.]/g, '_')
      );
  }

  // Remove empty arrays (can cause Apollo to return 0)
  Object.keys(sanitized).forEach(key => {
    if (Array.isArray(sanitized[key]) && sanitized[key].length === 0)
      delete sanitized[key];
  });

  return { payload: sanitized, warnings };
}

async function preflightCompanyCheck(payload) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY) return { companiesFound: 0 };

  const companyFilters = {};
  // Industry: prefer the array of tags (multi-OR). Fall back to free-text
  // q_keywords for legacy payloads that didn't carry the tag array.
  if (Array.isArray(payload.q_organization_keyword_tags) && payload.q_organization_keyword_tags.length) {
    companyFilters.q_organization_keyword_tags = payload.q_organization_keyword_tags;
  } else if (payload.q_keywords) {
    companyFilters.q_keywords = String(payload.q_keywords).trim();
  }
  if (payload.organization_num_employees_ranges) companyFilters.organization_num_employees_ranges = payload.organization_num_employees_ranges;
  if (payload.organization_locations) companyFilters.organization_locations = payload.organization_locations;
  if (payload.revenue_range) companyFilters.revenue_range = payload.revenue_range;

  if (Object.keys(companyFilters).length === 0) return { companiesFound: -1 }; // Skip if no org filters

  try {
    const res = await fetch('https://api.apollo.io/v1/organizations/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-api-key': APOLLO_KEY
      },
      body: JSON.stringify({ ...companyFilters, per_page: 1 }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return { companiesFound: 0 };
    const data = await res.json();
    return { companiesFound: data.pagination?.total_entries || 0 };
  } catch (e) {
    console.warn('[preflightCompanyCheck] Error:', e.message);
    return { companiesFound: -1 };
  }
}

// Returns { action, before, after } so the diagnostics UI can show concrete diffs
// instead of just verbs (e.g. "size 11–200 → 1–500" rather than "size expanded").
// before/after are deep-copied so later mutations to currentPayload don't bleed in.
function relaxFilter(payload, filterName) {
  const cloneVal = v => Array.isArray(v) ? [...v] : v;
  const before = cloneVal(payload[filterName]);

  switch (filterName) {
    case 'revenue_range':
    case 'currently_using_any_of_technology_uids':
      delete payload[filterName];
      return { action: 'removed', before, after: null };

    case 'organization_num_employees_ranges': {
      const ALL = ['1,10','11,20','21,50','51,100','101,200','201,500',
                   '501,1000','1001,2000','2001,5000','5001,10000', '10001+'];
      const indices = payload[filterName].map(r => ALL.indexOf(r)).filter(i => i >= 0);
      if (indices.length === 0) { delete payload[filterName]; return { action: 'removed', before, after: null }; }
      const lo = Math.max(0, Math.min(...indices) - 1);
      const hi = Math.min(ALL.length - 1, Math.max(...indices) + 1);
      payload[filterName] = ALL.slice(lo, hi + 1);
      return { action: 'expanded', before, after: cloneVal(payload[filterName]) };
    }

    case 'q_keywords': {
      const words = payload.q_keywords.split(' ');
      if (words.length > 1) {
        payload.q_keywords = words.slice(0, Math.ceil(words.length / 2)).join(' ');
        return { action: 'simplified', before, after: payload.q_keywords };
      }
      delete payload.q_keywords;
      return { action: 'removed', before, after: null };
    }

    case 'q_organization_keyword_tags':
      // Single industry tag — broaden by removing it entirely (the keyword phrase
      // is the most expendable filter; titles + seniority + size + geo carry the rest).
      delete payload.q_organization_keyword_tags;
      return { action: 'removed', before, after: null };

    case 'person_department_or_subdepartments':
      delete payload[filterName];
      return { action: 'removed', before, after: null };

    case 'organization_locations':
    case 'person_locations':
      delete payload[filterName];
      return { action: 'removed', before, after: null };

    case 'person_seniorities': {
      const HIER = ['intern','entry','senior','manager','director','head','vp','partner','c_suite','founder','owner'];
      const idxs = payload[filterName].map(s => HIER.indexOf(s)).filter(i => i >= 0);
      if (idxs.length === 0) { delete payload[filterName]; return { action: 'removed', before, after: null }; }
      const lo = Math.max(0, Math.min(...idxs) - 1);
      const hi = Math.min(HIER.length - 1, Math.max(...idxs) + 1);
      const expanded = new Set(payload[filterName]);
      expanded.add(HIER[lo]);
      expanded.add(HIER[hi]);
      payload[filterName] = [...expanded];
      return { action: 'expanded', before, after: cloneVal(payload[filterName]) };
    }

    case 'person_titles':
      payload.include_similar_titles = true;
      // Apollo expands these server-side — we don't see the resulting variants
      // here. Show "include_similar_titles" as the after-state marker.
      return { action: 'expanded_similar', before, after: before };

    default:
      delete payload[filterName];
      return { action: 'removed', before, after: null };
  }
}

async function guaranteedLeadSearch(sanitizedPayload, confidenceMap, relaxationOrder, progressCb) {
  const MIN_LEADS = 25;
  const MAX_ATTEMPTS = 6;
  // Per-title fan-out budget (STEP 5). Apollo search is free, so these bound
  // latency, not cost.
  //   MAX_FANOUT_TITLES 15 — below ~1.7 slots/title an "equal split" of 25 is
  //     arithmetically meaningless, and it caps the loop at 3 waves.
  //   FANOUT_CONCURRENCY 5 — matches peopleMatchAllLeads' CONCURRENCY, the only
  //     other place in this file that parallelises Apollo calls and a value
  //     already proven in production not to trip the rate limiter.
  //   FANOUT_BUDGET_MS 12000 — deliberately BELOW apolloPeopleSearch's 15 s
  //     AbortSignal, so a fully stalled Apollo costs exactly one wave and then
  //     we bail. Normal case (~1.5 s/wave) never trips it.
  const MAX_FANOUT_TITLES  = 15;
  const FANOUT_CONCURRENCY = 5;
  const FANOUT_BUDGET_MS   = 12000;
  const APOLLO_KEY = process.env.APOLLO_API_KEY;

  if (!APOLLO_KEY) return { leads: [], totalAvailable: 0, finalPayload: sanitizedPayload, relaxationLog: [], wasRelaxed: false };

  let currentPayload = { ...sanitizedPayload };
  let attempt = 0;
  let log = [];

  // ── Protected filters: never auto-stripped during relaxation ──────────────
  // Geography and industry-keyword are core ICP signals. Relaxing them produces
  // generic global leads instead of prospect-specific ones, which violates the
  // product principle "specific leads only, no fillers." If Apollo can't return
  // ≥25 leads without dropping these, we return what's available + the
  // "Market too small" UI label.
  const protectedFilters = new Set();
  if (Array.isArray(sanitizedPayload.organization_locations) && sanitizedPayload.organization_locations.length > 0) {
    protectedFilters.add('organization_locations');
  }
  if (Array.isArray(sanitizedPayload.q_organization_keyword_tags) && sanitizedPayload.q_organization_keyword_tags.length > 0) {
    protectedFilters.add('q_organization_keyword_tags');
  }
  if (protectedFilters.size > 0) {
    log.push({ step: 'protected', filters: [...protectedFilters] });
    console.log('[Apollo] Protected filters (will not be relaxed):', [...protectedFilters]);
  }

  const apolloPeopleSearch = async (payload, page = 1) => {
    try {
      // per_page/page go AFTER the spread so they always win — a translator-built
      // payload that carries its own per_page can't shrink the pool. We pull a
      // deep page (Apollo caps api_search at 100/page; 200 returns 0) so
      // finalizeLeadList has enough unique companies to select 25 *with emails*
      // from, instead of just the first 25 by rank. Floored at MIN_LEADS.
      const body = {
        ...payload,
        per_page: Math.min(100, Math.max(payload.per_page || 100, MIN_LEADS)),
        page
      };
      // sort_by_field: 'person_name' was rejected by Apollo's api_search backend
      // ("Fielddata is disabled on [person_name] in [people_v5]" — Elasticsearch
      // can't sort on a text field). Strip both sort params explicitly in case the
      // translator-built payload re-introduces them.
      delete body.sort_by_field;
      delete body.sort_ascending;
      // q_keywords is not supported by the api_search endpoint — it causes 0 results.
      // preflightCompanyCheck still uses it via q_organization_keyword_tags.
      delete body.q_keywords;
      
      const res = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'x-api-key': APOLLO_KEY
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) {
        console.error(`[Apollo] People search HTTP ${res.status} — body:`, await res.text().catch(() => '(unreadable)'));
        return { total_entries: 0, people: [] };
      }
      const data = await res.json();
      console.log(`[Apollo] People search raw response: total=${data.total_entries}, people=${data.people?.length}`);
      
      const people = (data.people || []).filter(p => {
        const n = normalizePerson(p, 'apollo');
        return n.name && n.name.length > 2 && n.title && n.company;
      }).map(p => normalizePerson(p, 'apollo'));

      return { total_entries: data.total_entries || 0, people };
    } catch(e) {
      console.error('[apolloPeopleSearch] exception:', e.message);
      return { total_entries: 0, people: [] };
    }
  };

  // ── STEP 1: Pre-flight company check ──
  if (progressCb) await progressCb({ progress: 10, message: 'Checking the candidate company pool…' });
  const preflight = await preflightCompanyCheck(currentPayload);
  log.push({ step: 'preflight', companiesFound: preflight.companiesFound });

  if (preflight.companiesFound === 0) {
    // Only strip filters that are NOT protected. q_keywords mirrors
    // q_organization_keyword_tags (set by sanitizeApolloPayload), so if industry
    // is protected we leave q_keywords alone too — they carry the same signal.
    if (currentPayload.q_keywords && !protectedFilters.has('q_organization_keyword_tags')) {
      log.push({ step: 'relax', action: 'removed', filter: 'q_keywords', before: currentPayload.q_keywords, after: null, reason: 'preflight_zero_companies' });
      delete currentPayload.q_keywords;
    }
    if (currentPayload.organization_num_employees_ranges) {
      log.push({ step: 'relax', action: 'removed', filter: 'organization_num_employees_ranges', before: [...currentPayload.organization_num_employees_ranges], after: null, reason: 'preflight_zero_companies' });
      delete currentPayload.organization_num_employees_ranges;
    }
    if (currentPayload.revenue_range) {
      log.push({ step: 'relax', action: 'removed', filter: 'revenue_range', before: currentPayload.revenue_range, after: null, reason: 'preflight_zero_companies' });
      delete currentPayload.revenue_range;
    }
  }

  // ── STEP 2: Initial people search ──
  if (progressCb) await progressCb({ progress: 20, message: 'Running initial Apollo search…' });
  let results = await apolloPeopleSearch(currentPayload);
  log.push({ step: 'initial_search', totalResults: results.total_entries, filtersUsed: Object.keys(currentPayload) });
  if (progressCb) await progressCb({ progress: 30, message: `Initial search: ${results.total_entries.toLocaleString()} contacts` });

  // ── STEP 3: Progressive relaxation loop ──
  let relaxIdx = 0;

  while (results.total_entries < MIN_LEADS && attempt < MAX_ATTEMPTS) {
    attempt++;

    let filterToRelax = null;
    while (relaxIdx < relaxationOrder.length) {
      const candidate = relaxationOrder[relaxIdx];
      relaxIdx++;
      // Skip protected filters — never auto-strip geography or industry keyword.
      if (protectedFilters.has(candidate)) {
        log.push({ step: 'skip_protected', attempt, filter: candidate });
        continue;
      }
      if (currentPayload[candidate] !== undefined) {
        filterToRelax = candidate;
        break;
      }
    }

    if (!filterToRelax) {
      // Nuclear fallback — keep titles + any protected filters (geo and/or industry)
      const nuclear = {
        person_titles: currentPayload.person_titles,
        per_page: 100
      };
      if (currentPayload.organization_locations) nuclear.organization_locations = currentPayload.organization_locations;
      if (currentPayload.person_locations) nuclear.person_locations = currentPayload.person_locations;
      // Preserve industry keyword tag through the nuclear path when protected.
      if (protectedFilters.has('q_organization_keyword_tags') && currentPayload.q_organization_keyword_tags) {
        nuclear.q_organization_keyword_tags = currentPayload.q_organization_keyword_tags;
      }

      currentPayload = nuclear;
      log.push({ step: 'nuclear_fallback', attempt });
      results = await apolloPeopleSearch(currentPayload);
      break;
    }

    const r = relaxFilter(currentPayload, filterToRelax);
    log.push({ step: 'relax', attempt, filter: filterToRelax, action: r.action, before: r.before, after: r.after });
    if (progressCb) await progressCb({ progress: Math.min(60, 30 + attempt * 5), message: `Broadening ${filterToRelax} (retry ${attempt})…` });

    results = await apolloPeopleSearch(currentPayload);
    log.push({ step: 'search', attempt, totalResults: results.total_entries });
  }

  // The previous "absolute_fallback" step stripped every filter except titles
  // and ran one final search. For tight ICPs this returned millions of unrelated
  // contacts (e.g. tekrisq → 2.5M). 25 random leads from a 2.5M pool look
  // plausible but are not ICP-matched, which is worse than showing zero leads.
  // We now stop after the relaxation loop. If the loop ended with zero results
  // we surface that to the UI as "market too narrow — broaden your ICP" rather
  // than padding with garbage.
  if (results.total_entries < MIN_LEADS) {
    log.push({
      step: 'stopped_short',
      reason: results.total_entries === 0 ? 'no_matches_after_relaxation' : 'partial_results',
      finalResults: results.total_entries
    });
  }

  // ── STEP 4: Email-coverage pagination ──────────────────────────────────────
  // Page 1 (100 contacts) of an email-sparse market often yields fewer than 25
  // contacts that have an email — and finalizeLeadList needs 25 *emailable*
  // unique companies for the demo. Apollo search is FREE (0 credits) and doesn't
  // change the ~25 reveal cost, so we pull more pages of the settled payload and
  // accumulate until we have enough emailed unique companies. A dense market
  // hits the target on page 1 and never paginates; a sparse one (e.g. small
  // dental/law practices) pages a few deep to find reachable leads.
  const uniqueCompanyCount = (people) => {
    const cos = new Set();
    for (const p of people) { if (p && p.company) cos.add(p.company.toLowerCase().trim()); }
    return cos.size;
  };
  const emailedUniqueCount = (people) => {
    const cos = new Set();
    for (const p of people) {
      if (p && p.has_email && p.company) cos.add(p.company.toLowerCase().trim());
    }
    return cos.size;
  };
  // Apollo search is FREE (0 credits), so we page deep to gather enough DISTINCT
  // companies to fill 25 — whether or not they have emails (finalizeLeadList
  // reveals only the emailed ones, and backfills the rest at no credit cost).
  // Stop when we have 25 emailed-unique OR 25 distinct companies, exhaust the
  // result set, hit the page cap, or a page adds NO new company (degenerate
  // query — e.g. a keyword that resolves to one aggregator org, where 34K
  // "matches" are all the same company).
  const MAX_PAGES = 8; // page 1 already fetched above
  let pooled = results.people || [];
  let page = 1;
  let lastUnique = uniqueCompanyCount(pooled);
  while (
    page < MAX_PAGES &&
    pooled.length < results.total_entries &&        // more results exist to fetch
    emailedUniqueCount(pooled) < MIN_LEADS &&        // still short of 25 emailable companies
    uniqueCompanyCount(pooled) < MIN_LEADS            // AND short of 25 distinct companies to fill with
  ) {
    page++;
    if (progressCb) await progressCb({ progress: Math.min(62, 54 + page * 1), message: `Gathering leads (page ${page})…` });
    const more = await apolloPeopleSearch(currentPayload, page);
    if (!more.people || !more.people.length) break; // exhausted the result set
    pooled = pooled.concat(more.people);
    const nowUnique = uniqueCompanyCount(pooled);
    if (nowUnique === lastUnique) break;             // degenerate: no new companies this page — stop
    lastUnique = nowUnique;
  }
  const pagedUniqueCos = uniqueCompanyCount(pooled);
  if (page > 1 || pagedUniqueCos < MIN_LEADS) {
    log.push({ step: 'email_pagination', pagesFetched: page, pooled: pooled.length, uniqueCompanies: pagedUniqueCos, emailedUnique: emailedUniqueCount(pooled) });
    console.log(`[Apollo] Coverage pagination: ${page} pages, ${pooled.length} candidates, ${pagedUniqueCos} unique companies (${emailedUniqueCount(pooled)} emailable)`);
  }

  // ── STEP 5: Per-title balancing fan-out ────────────────────────────────────
  // person_titles is an OR filter, and Apollo ranks the union by its own
  // relevance — dominated by whichever title has the biggest population. With 10
  // titles entered we saw a page-1 pool that was ~90% one title, and because the
  // pagination loop above stops the moment 25 unique companies exist, that one
  // page IS the pool. Re-ordering downstream cannot balance a pool that only
  // contains one title, so we go and fetch the others: one page per title, using
  // the settled payload with person_titles narrowed to that single title.
  // Search costs 0 credits (same basis as the pagination above), so this buys
  // diversity for latency only — the paid people/match budget in
  // finalizeLeadList is untouched. Skipped when there's nothing to balance
  // (0 or 1 title) or nothing to balance over (zero results).
  // Kept in a separate array, never folded into `pooled`: the MAX_PAGES cap
  // below applies to the PAGINATED pool only. Fan-out slices ARE the scarce,
  // hard-to-reach candidates the whole balance depends on, so a cap that could
  // ever trim them would silently undo this fix on a deep pool.
  let fanout = [];
  const fanoutTitles = Array.isArray(currentPayload.person_titles)
    ? [...new Set(currentPayload.person_titles.map(t => String(t || '').trim()).filter(Boolean))].slice(0, MAX_FANOUT_TITLES)
    : [];
  // The OR-ed query is a superset of every single-title slice, so if the union
  // is empty every slice is empty too — nothing to gain. Fan-out DOES still run
  // after the nuclear fallback: same payload shape, same balance problem, and
  // nuclear fires on exactly the thin markets where the pagination loop's early
  // stop hides the most candidates.
  if (fanoutTitles.length >= 2 && results.total_entries > 0) {
    // A title needs ~ceil(25/T) surviving slots; at roughly 50% company-dedupe
    // and 50% email attrition, 50 leaves ~4× headroom. apolloPeopleSearch floors
    // per_page at MIN_LEADS and caps at 100 (200 returns 0), and applies it
    // AFTER the spread, so this reliably wins over any translator-set value.
    // 100 would just double response bytes for depth that can't be spent.
    const perTitlePageSize = Math.min(100, Math.max(MIN_LEADS, Math.ceil(MIN_LEADS / fanoutTitles.length) * 5, 50));
    const t0 = Date.now(), deadline = t0 + FANOUT_BUDGET_MS;
    const perTitle = {};
    if (progressCb) await progressCb({ progress: 63, message: `Balancing across ${fanoutTitles.length} job titles…` });

    for (let i = 0; i < fanoutTitles.length; i += FANOUT_CONCURRENCY) {
      // Checked between waves, not mid-wave: apolloPeopleSearch already carries
      // its own 15 s AbortSignal, and a budget below that guarantees we never
      // pay for more than ONE fully-stalled wave.
      if (Date.now() > deadline) {
        log.push({ step: 'title_fanout_timeout', completed: i, total: fanoutTitles.length });
        console.warn(`[Apollo] Title fan-out hit the ${FANOUT_BUDGET_MS}ms budget after ${i}/${fanoutTitles.length} titles — using what came back`);
        break;
      }
      // apolloPeopleSearch swallows its own errors and returns an empty result,
      // so a dead slice contributes nothing and can never fail the search. Worst
      // case for the whole step is the pool we already had — i.e. today's
      // behaviour. Deliberately no retry: unlike people/match, a lost search
      // costs nothing but a lost slice, and retrying would double worst-case latency.
      const batch = fanoutTitles.slice(i, i + FANOUT_CONCURRENCY);
      const settled = await Promise.all(batch.map(async title => {
        // Everything from the settled payload except person_titles, so each slice
        // keeps geo / size / industry / include_similar_titles and differs in
        // exactly one dimension. Page 1 only — we want depth per title, not the
        // tail of one title.
        const r = await apolloPeopleSearch({ ...currentPayload, person_titles: [title], per_page: perTitlePageSize }, 1);
        // Tag the title Apollo matched this person against. That tag is ground
        // truth — with include_similar_titles set, a ["Piercer"] slice can
        // legitimately return "Body Modification Specialist", which no string
        // rule downstream would ever bucket — so finalizeLeadList trusts it over
        // its own inference and unions it through person dedupe.
        for (const p of r.people) p._matched_title = title;
        return { title, people: r.people };
      }));
      for (const s of settled) { perTitle[s.title] = s.people.length; fanout = fanout.concat(s.people); }
    }
    const fanoutMs = Date.now() - t0;
    log.push({ step: 'title_fanout', titles: fanoutTitles.length, added: fanout.length, ms: fanoutMs, perTitle });
    console.log(`[Apollo] Title fan-out: ${fanoutTitles.length} titles → +${fanout.length} candidates in ${fanoutMs}ms`, perTitle);
  }

  // Recomputed across both pools: the fan-out reaches companies the rank-ordered
  // pagination never got to, and uniqueCompanies feeds buildLeadWarning's
  // degenerate-query detector plus the rep-facing count. The pre-fan-out figure
  // stays in the email_pagination log entry above.
  const finalUniqueCos = uniqueCompanyCount(pooled.concat(fanout));

  return {
    // Hand the full accumulated pool to finalizeLeadList — it dedups by person,
    // spreads across titles, dedups by company, and selects up to 25 leads
    // (emailed revealed, rest backfilled). The cap applies to the paginated pool
    // only; see the note on `fanout` above.
    leads: [...pooled.slice(0, MAX_PAGES * 100), ...fanout],
    uniqueCompanies: finalUniqueCos,
    totalAvailable: results.total_entries,
    finalPayload: currentPayload,
    relaxationLog: log,
    wasRelaxed: attempt > 0,
    marketTooNarrow: results.total_entries === 0 && attempt > 0
  };
}

// ── Apollo chip-row typeahead corpus ──────────────────────────────────────────
// All three open-ended chip dimensions (title, industry, location) read their
// suggestions from the sales_assets.apollo_suggestions Supabase table. The
// corpus is a latency cache, not a cost cache — empirically verified that
// mixed_people/api_search and organizations/search return masked metadata and
// don't deplete any of the documented Apollo credit pools (lead_credit etc.).
// We keep it because the corpus reads at ~50 ms vs ~500 ms live, and because
// it's resilient if Apollo's API is briefly unreachable. The 24 h in-memory
// cache stays in front of everything to absorb repeated keystrokes; cold
// misses fall through to live Apollo and self-enrich the corpus.
const APOLLO_SUGGEST_CACHE = new Map();
const APOLLO_SUGGEST_TTL_MS = 24 * 60 * 60 * 1000;

// Corpus read: substring search on lowercased value, ordered by frequency.
// PostgREST wildcard syntax is `*query*`; the value_lower column is a STORED
// GENERATED column so the index covers it.
async function getSuggestionsFromCorpus(type, q, limit = 8) {
  try {
    const path = `/rest/v1/apollo_suggestions?type=eq.${encodeURIComponent(type)}`
      + `&value_lower=ilike.*${encodeURIComponent(q.toLowerCase())}*`
      + `&order=frequency.desc&limit=${limit}`;
    const r = await supabaseRequest('GET', path);
    if (r.status !== 200 || !Array.isArray(r.body)) return [];
    return r.body.map(row => row.value);
  } catch (e) {
    console.warn('[getSuggestionsFromCorpus]', e.message);
    return [];
  }
}

// Live-fallback insert: only adds values that aren't already in the corpus.
// Existing rows keep their frequency (set by the last sync) — we never
// downgrade a high-frequency row to 1 just because a rep typed it once.
async function insertNewSuggestionsToCorpus(type, values) {
  if (!Array.isArray(values) || !values.length) return;
  const rows = values
    .map(v => String(v || '').trim())
    .filter(Boolean)
    .map(value => ({ type, value, frequency: 1 }));
  if (!rows.length) return;
  try {
    await supabaseRequest('POST', '/rest/v1/apollo_suggestions', rows,
      { 'Prefer': 'resolution=ignore-duplicates,return=minimal' });
  } catch (e) {
    console.warn('[insertNewSuggestionsToCorpus]', e.message);
  }
}

// Split a compound title into atomic parts so each is checked individually —
// "CEO, CIO, COO, Janitor" → ['CEO','CIO','COO','Janitor'], "Owner/Founder" →
// ['Owner','Founder']. Splits on list delimiters (comma, slash, pipe, semicolon,
// ampersand, the word "and"). A title with no delimiter returns [itself].
// NOTE: titles only — locations use comma in their canonical form
// ("Michigan, United States") and must never be split this way.
function splitTitleParts(s) {
  return String(s || '')
    .split(/\s*(?:,|\/|\||;|&|\band\b)\s*/i)
    .map(p => p.trim())
    .filter(p => p.length > 1);
}

// Rep-entered title lists: a chip or API value of "CEO, CFO, COO" must reach
// Apollo as three OR'd person_titles, not one literal title. Splits on list
// separators only (comma, semicolon, newline), unlike splitTitleParts, so a
// real title such as "VP Sales & Marketing" survives intact. Dedupes
// case-insensitively, first casing wins. Accepts an array or a string;
// returns the input untouched when it is neither (null stays null).
function splitTitleList(v) {
  if (v == null) return v;
  const arr = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : null);
  if (!arr) return v;
  const out = [], seen = new Set();
  for (const item of arr) {
    for (const part of String(item == null ? '' : item).split(/[,;\n]+/)) {
      const t = part.trim();
      const k = t.toLowerCase();
      if (t && !seen.has(k)) { seen.add(k); out.push(t); }
    }
  }
  return out;
}
// In-place fix for a stored ICP, so jobs saved before the split existed
// (one "CEO, CFO, COO" chip) search correctly on their next run.
function normalizeIcpTitles(icp) {
  if (icp && icp.apollo_titles != null) icp.apollo_titles = splitTitleList(icp.apollo_titles);
  return icp;
}

// Harvest the job titles off a batch of fetched leads and fold them into the
// title corpus. Real lead titles are frequently compound and messy ("Owner/CEO",
// "CEO, CIO, COO, Janitor"), so we split each into atomic parts and snap EACH
// part individually to Apollo's taxonomy (fetchTitleTags + pickCanonical) before
// storing — only canonical, Apollo-recognized titles enter the corpus, keeping it
// a clean mirror while still growing organically from real leads. Parts that
// don't exist ("Janitor") snap to nothing and are dropped. No extra Apollo
// credits (tags endpoint is free). Best-effort & fire-and-forget — async but
// callers must not await it on the response path.
async function harvestLeadTitlesToCorpus(leads) {
  try {
    if (!Array.isArray(leads) || !leads.length) return;
    const parts = new Set();
    for (const l of leads) {
      const raw = (l && typeof l.title === 'string') ? l.title.trim() : '';
      if (!raw || raw.length > 80) continue;
      for (const p of splitTitleParts(raw)) parts.add(p);
    }
    if (!parts.size) return;
    // One search per atomic part (never the whole compound string at once).
    const canon = new Set();
    await Promise.all([...parts].map(async part => {
      const tags = (await fetchTitleTags(part))
        .map(x => ({ name: x.display_name || x.cleaned_name, num_people: x.num_people, score: x.score }));
      const c = pickCanonical(part, tags, TITLE_POPULATION_FLOOR);
      if (c) canon.add(c);
    }));
    if (!canon.size) return;
    await insertNewSuggestionsToCorpus('title', [...canon]);
    console.log(`[harvestLeadTitlesToCorpus] folded ${canon.size} canonical titles (from ${parts.size} atomic parts) into corpus`);
  } catch (e) {
    console.warn('[harvestLeadTitlesToCorpus]', e.message);
  }
}

// Manual corpus refresh. Runs ~25 seed queries per dimension against Apollo,
// counts how often each value shows up across the seed set, and replaces the
// table contents for that type. Replacement (vs upsert) lets us drop stale
// values Apollo no longer surfaces. Apollo's search endpoints don't charge
// credits, so this can be re-run freely from the Settings page whenever the
// corpus needs a refresh.
const APOLLO_TITLE_SEEDS = [
  'ceo','cfo','cto','coo','cmo','cro','cio','chief executive','chief operating',
  'founder','co-founder','partner','managing partner','managing director',
  'vp sales','vp marketing','vp engineering','head of sales','head of marketing',
  'director','manager','engineer','consultant','principal','analyst','advisor',
  // Owner / small-business titles — high-frequency rep queries that were missing,
  // which left "owner"/"self employed" typeahead nearly empty (one stale row).
  'owner','co-owner','owner operator','self employed','president','vice president',
  'proprietor','sole proprietor'
];
const APOLLO_INDUSTRY_SEEDS = [
  'software','saas','real estate','property management','financial services',
  'wealth management','insurance','banking','investment','healthcare',
  'pharmaceuticals','biotech','medical','manufacturing','construction','retail',
  'ecommerce','consulting','management consulting','marketing','advertising',
  'logistics','transportation','education','training','media','publishing'
];
const APOLLO_LOCATION_SEEDS = [
  'united states','united kingdom','canada','australia','new zealand','ireland',
  'germany','france','spain','italy','netherlands','sweden','switzerland',
  'norway','denmark','poland','austria','belgium',
  'india','japan','singapore','hong kong','china','south korea',
  'brazil','mexico','south africa','israel','united arab emirates'
];

async function syncApolloSuggestionsCorpus() {
  const stats = { title: 0, industry: 0, location: 0, started_at: new Date().toISOString() };
  for (const [type, seeds, fetcher] of [
    ['title',    APOLLO_TITLE_SEEDS,    suggestTitles],
    ['industry', APOLLO_INDUSTRY_SEEDS, suggestIndustries],
    ['location', APOLLO_LOCATION_SEEDS, suggestLocations]
  ]) {
    const counts = new Map();
    for (const seed of seeds) {
      const list = await fetcher(seed);
      list.forEach(v => {
        const clean = String(v || '').trim();
        if (clean) counts.set(clean, (counts.get(clean) || 0) + 1);
      });
    }
    if (!counts.size) continue;
    // Replace-all for this type: delete first, then bulk insert.
    await supabaseRequest('DELETE', `/rest/v1/apollo_suggestions?type=eq.${type}`,
      null, { 'Prefer': 'return=minimal' });
    const rows = [...counts.entries()].map(([value, frequency]) => ({ type, value, frequency }));
    // Chunk inserts at 500 rows so a fat sync doesn't slam PostgREST.
    for (let i = 0; i < rows.length; i += 500) {
      await supabaseRequest('POST', '/rest/v1/apollo_suggestions',
        rows.slice(i, i + 500),
        { 'Prefer': 'resolution=ignore-duplicates,return=minimal' });
    }
    stats[type] = rows.length;
  }
  stats.finished_at = new Date().toISOString();
  console.log('[apollo-corpus-sync] complete', stats);
  return stats;
}

// Raw title-taxonomy fetch. Hits Apollo's own typeahead taxonomy — the exact
// endpoint the Apollo web app's "Include titles" box calls. It returns clean,
// normalized title tags ("owner", "owner operator", "owner president", …) ranked
// by relevance score, NOT free-text scraped off individual people (the old
// approach, which gave sparse/idiosyncratic results like "Owner - Real Estate
// Agent"). It lives on app.apollo.io rather than the documented api.apollo.io
// host, but authenticates with the standard x-api-key header and costs no credits
// — verified directly (no-auth → 401, api_key-in-query → 422, x-api-key → 200).
// q_tag_fuzzy_name does the fuzzy matching; kind=person_title scopes it to titles.
// NOTE: undocumented endpoint — if Apollo ever changes it, callers fall back to
// the corpus (seeded + lead-harvested). Returns raw tag objects with the
// population/score metadata so callers can both suggest (suggestTitles) and
// validate extracted titles (validateExtractedFilters). [] on any failure.
async function fetchTitleTags(q) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY || !q) return [];
  try {
    const url = 'https://app.apollo.io/api/v1/tags/search'
      + '?q_tag_fuzzy_name=' + encodeURIComponent(q)
      + '&kind=person_title&display_mode=fuzzy_select_mode';
    const r = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'x-api-key': APOLLO_KEY },
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return [];
    const data = await r.json();
    // Preserve Apollo's score-sorted order; keep only tags with a usable name.
    return (data.tags || [])
      .map(t => ({
        display_name: String(t.display_name || '').trim(),
        cleaned_name: String(t.cleaned_name || '').trim(),
        num_people:   Number(t.num_people) || 0,
        score:        Number(t.score) || 0
      }))
      .filter(t => t.display_name || t.cleaned_name);
  } catch (e) {
    console.warn('[fetchTitleTags]', e.message);
    return [];
  }
}

// Title suggestions for the typeahead — clean display names, deduped, top 8.
// Thin wrapper over fetchTitleTags; output and ordering are unchanged so the
// /api/apollo/suggest route and the corpus sync behave exactly as before.
async function suggestTitles(q) {
  const tags = await fetchTitleTags(q);
  const out = [];
  const seen = new Set();
  tags.forEach(t => {
    const v = t.display_name || t.cleaned_name;
    const lc = v.toLowerCase();
    if (v && !seen.has(lc)) { seen.add(lc); out.push(v); }
  });
  return out.slice(0, 8);
}

// Location suggestions also come from /v1/organizations/search — the people
// endpoint masks city/state/country at our tier (has_city:true, no actual
// value), but the orgs endpoint returns them clean. Person Location reuses
// these suggestions because Apollo masks person-side location data the same
// way and city/country strings are valid in both organization_locations and
// person_locations search fields. Each org contributes up to four
// granularities (country / state,country / city,country / city,state,country)
// so the rep can pick whichever scope matches their ICP.
async function suggestLocations(q) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY || !q) return [];
  try {
    const r = await fetch('https://api.apollo.io/v1/organizations/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-api-key': APOLLO_KEY },
      body: JSON.stringify({ organization_locations: [q], per_page: 25 }),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return [];
    const data = await r.json();
    const qLower = q.toLowerCase();
    const matchesQuery = s => String(s).toLowerCase().includes(qLower);
    const counts = new Map();
    const bump = s => {
      if (!s) return;
      const v = String(s).trim();
      if (!v) return;
      counts.set(v, (counts.get(v) || 0) + 1);
    };
    (data.organizations || []).forEach(o => {
      const city = (o.city || '').trim();
      const state = (o.state || '').trim();
      const country = (o.country || '').trim();
      if (country) bump(country);
      if (state && country) bump(`${state}, ${country}`);
      if (city && country) bump(`${city}, ${country}`);
      if (city && state && country) bump(`${city}, ${state}, ${country}`);
    });
    return [...counts.entries()]
      .sort((a, b) => {
        const am = matchesQuery(a[0]) ? 1 : 0;
        const bm = matchesQuery(b[0]) ? 1 : 0;
        if (am !== bm) return bm - am;
        return b[1] - a[1];
      })
      .slice(0, 8)
      .map(([s]) => s);
  } catch (e) {
    console.warn('[suggestLocations]', e.message);
    return [];
  }
}

// Industry suggestions live off /v1/organizations/search (which, unlike the
// people endpoint, returns full industry + keyword strings — the people
// endpoint masks them as has_industry:true). Ranking strategy:
//   1. Count how often each industry/keyword appears across the top 25 orgs
//      matching the rep's query. Frequent values are more topical.
//   2. Boost values that literally contain the rep's query (so typing "wealth"
//      surfaces "wealth management" ahead of the broader "financial services"
//      that's also represented).
// Without this, naive iteration order surfaces whatever industry the *first*
// few orgs happen to be tagged with — often noise like "publishing" or
// "international affairs" creeping in for unrelated queries.
async function suggestIndustries(q) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY || !q) return [];
  try {
    const r = await fetch('https://api.apollo.io/v1/organizations/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-api-key': APOLLO_KEY },
      body: JSON.stringify({ q_organization_keyword_tags: [q], per_page: 25 }),
      signal: AbortSignal.timeout(8000)
    });
    if (!r.ok) return [];
    const data = await r.json();
    const qTokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matchesQuery = s => qTokens.some(t => String(s).toLowerCase().includes(t));
    const counts = new Map();
    const bump = s => {
      if (!s) return;
      const v = String(s).trim();
      if (!v) return;
      counts.set(v, (counts.get(v) || 0) + 1);
    };
    (data.organizations || []).forEach(o => {
      bump(o.industry);
      if (Array.isArray(o.industries)) o.industries.forEach(bump);
      if (Array.isArray(o.keywords)) o.keywords.forEach(s => { if (matchesQuery(s)) bump(s); });
    });
    return [...counts.entries()]
      .sort((a, b) => {
        const am = matchesQuery(a[0]) ? 1 : 0;
        const bm = matchesQuery(b[0]) ? 1 : 0;
        if (am !== bm) return bm - am; // query-matching values first
        return b[1] - a[1];             // then by frequency
      })
      .slice(0, 8)
      .map(([s]) => s);
  } catch (e) {
    console.warn('[suggestIndustries]', e.message);
    return [];
  }
}

// Adjacent-industry fetch for the TAM broadener. Unlike suggestIndustries()
// (which ranks query-token matches first — good for SNAPPING a value to its
// closest canonical form, but for "pharmaceuticals" it surfaces narrow
// sub-types like "specialty pharmaceuticals"), this ranks the PRIMARY canonical
// industry (o.industry) of co-occurring companies by FREQUENCY, and excludes
// near-synonyms that merely contain the seed word — so we get the broad
// neighbouring verticals (pharmaceuticals -> biotechnology, hospital & health
// care, medical devices, research). Free (no Apollo credits).
async function fetchAdjacentIndustries(seed, limit = 5) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!seed) return [];
  if (!APOLLO_KEY) return [seed];
  try {
    const r = await fetch('https://api.apollo.io/v1/organizations/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-api-key': APOLLO_KEY },
      body: JSON.stringify({ q_organization_keyword_tags: [seed], per_page: 100 }),
      signal: AbortSignal.timeout(9000)
    });
    if (!r.ok) return [seed];
    const data = await r.json();
    const seedTok = String(seed).toLowerCase();
    const counts = new Map();
    (data.organizations || []).forEach(o => {
      const ind = String(o.industry || '').trim();
      if (ind) counts.set(ind, (counts.get(ind) || 0) + 1);
    });
    const others = [...counts.entries()]
      .filter(([name]) => {
        const n = name.toLowerCase();
        return n !== seedTok && !n.includes(seedTok); // drop near-synonyms of the seed
      })
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(0, limit - 1))
      .map(([name]) => name);
    return [seed, ...others];
  } catch (e) {
    console.warn('[fetchAdjacentIndustries]', e.message);
    return [seed];
  }
}

// ── Extracted-filter taxonomy validation ──────────────────────────────────────
// Claude extracts apollo_titles / apollo_geography / apollo_keyword as free text.
// Before the first lead search we snap recognized values to Apollo's canonical
// taxonomy and flag the rest, so the rep sees a warning badge on anything Apollo
// won't index. No AI cost; Apollo's search/tag endpoints don't charge credits.
//
// Match an extracted value to the best canonical candidate. `candidates` is a
// list of { name, num_people } — titles carry real population counts; location/
// industry candidates (plain strings) pass num_people:Infinity so the floor is
// a no-op for them. Returns the canonical name string, or null if nothing fits
// (caller keeps the original value and badges it as unverified).
// Apollo keyword arrives as a string (legacy extract) or an array (the ICP
// editor and MCP update_icp both send arrays). Normalise once, centrally —
// calling .trim() on the raw value is what 500'd rerun_tam.
function icpIndustryTerms(icp) {
  const raw = (icp && (icp.apollo_keyword != null ? icp.apollo_keyword : icp.industry));
  const arr = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
  return arr.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
}
// Single display/prompt string. A one-element array collapses to exactly the
// string the legacy path produced, so nothing changes for old jobs.
function icpIndustryLabel(icp) { return icpIndustryTerms(icp).join(', ') || null; }
// The seed used for the Apollo adjacency lookup — one term only.
function icpIndustrySeed(icp)  { return icpIndustryTerms(icp)[0] || null; }

// Company Location is a DISPLAY mirror of apollo_geography — never free prose.
function geoDisplayFromIcp(icp) {
  const g = Array.isArray(icp && icp.apollo_geography)
    ? icp.apollo_geography.map(v => String(v == null ? '' : v).trim()).filter(Boolean) : [];
  return g.join(', ');
}
// The same locations, short enough to sit in a slide line. Sixteen countries
// spliced into "Who this is for" ran off the slide, and closers kept rewriting it.
function geoShortLabel(icp) {
  const g = Array.isArray(icp && icp.apollo_geography)
    ? icp.apollo_geography.map(v => String(v == null ? '' : v).trim()).filter(Boolean) : [];
  if (g.length <= 3) return g.join(', ');
  return `${g.slice(0, 2).join(', ')} and ${g.length - 2} more locations`;
}
// Does this read as location tokens ("Europe, United States") rather than a
// sentence ("Global, with near-term focus on civilian markets; US entry discussed")?
function looksLikeGeoTokens(v) {
  const str = String(v == null ? '' : v).trim();
  if (!str || str.length > 60) return false;
  if (/[;:.]/.test(str)) return false;
  if (/\b(with|focus|discussed|near-term|entry|mainly|primarily|expanding|potential|initially)\b/i.test(str)) return false;
  return str.split(',').every(part => { const t = part.trim(); return t.length > 0 && t.length <= 30; });
}

// ── Call 1 preference ────────────────────────────────────────────────────────
// The prefetch picker wants the FIRST call (the Business Evaluation), but the
// old tiebreak was plain recency, so a later, longer meeting won just for being
// newer. Seen on Andy Viikmaa / TrackDeep: a 51-min "3rd Meeting" was suggested
// over the 39-min "Business Evaluation Call". These signals decide instead.
const CALL1_TITLE_RE   = /\b(business\s+evaluation|business\s+audit|call\s*1\b|call\s+one|discovery)\b|\bBE\b/i;
const LATER_MEETING_RE = /\b(2nd|3rd|4th|5th|second|third|fourth|fifth|follow[\s-]?up|check[\s-]?in|onboarding|kick[\s-]?off|debrief)\b|#\s*[2-9]\b/i;

function call1Score(c, prospectEmail) {
  const title = String((c && c.title) || '');
  const mins  = Number((c && c.duration) || 0);
  let score = 0;

  if (CALL1_TITLE_RE.test(title))   score += 60;
  if (LATER_MEETING_RE.test(title)) score -= 45;

  // A real Business Evaluation runs roughly 40-60 min. Reward that band and
  // demote stubs — a 6-minute "BE" is a no-show, not a call worth extracting.
  if (mins >= 35 && mins <= 90)      score += 20;
  else if (mins >= 25)               score += 8;
  else if (mins > 0 && mins < 15)    score -= 30;

  // The prospect has to actually be on the call.
  const target = String(prospectEmail || '').toLowerCase();
  const dom    = target.split('@')[1] || '';
  const emails = ((c && c.meeting_attendees) || []).map(a => String((a && a.email) || '').toLowerCase());
  if (target && emails.includes(target))                       score += 25;
  else if (dom && emails.some(e => e.split('@')[1] === dom))    score += 15;

  return score;
}

function pickCanonical(original, candidates, floor = 0) {
  const normOrig = normalizeToken(original);
  if (!normOrig) return null;
  const named = (candidates || [])
    .map(c => ({ name: String(c.name || '').trim(), num_people: c.num_people, score: c.score || 0 }))
    .filter(c => c.name);

  // Tier 0 — exact normalized match, population-agnostic (an exact taxonomy hit
  // is canonical even if Apollo's count is low/missing).
  const exact = named.find(c => normalizeToken(c.name) === normOrig);
  if (exact) return exact.name;

  // Tier 1 — best token-overlap among candidates clearing the population floor.
  const origTokens = new Set(normOrig.split(' ').filter(Boolean));
  let best = null, bestKey = [-1, -1, -1];
  for (const c of named) {
    if (!(c.num_people >= floor)) continue;
    const tagTokens = normalizeToken(c.name).split(' ').filter(Boolean);
    let overlap = 0;
    for (const tok of tagTokens) if (origTokens.has(tok)) overlap++;
    const ratio = overlap / origTokens.size;
    if (overlap < 1 || (ratio < 0.5 && overlap !== origTokens.size)) continue;
    const key = [overlap, c.score, c.num_people === Infinity ? Number.MAX_SAFE_INTEGER : c.num_people];
    if (key[0] > bestKey[0] || (key[0] === bestKey[0] && key[1] > bestKey[1]) ||
        (key[0] === bestKey[0] && key[1] === bestKey[1] && key[2] > bestKey[2])) {
      best = c.name; bestKey = key;
    }
  }
  return best; // null if nothing cleared the gates → caller marks unverified
}

// Validate the three free-text ICP filters against Apollo's taxonomy. Best-effort
// and parallelized; never throws. Snaps titles + locations to canonical names and
// records which values Apollo didn't recognize. Industry is badge-only — never
// rewritten — because q_organization_keyword_tags is an intentionally broad
// free-text OR filter; snapping it would narrow the pool against intent.
const TITLE_POPULATION_FLOOR = 1000; // num_people; below this a title tag is long-tail noise. Lower if real titles get flagged.

async function validateExtractedFilters(icp) {
  const result = { titles: { snapped: {}, unverified: [] },
                   locations: { snapped: {}, unverified: [] },
                   industry: { unverified: [] },
                   at: new Date().toISOString() };

  // Resolve canonical candidates for one value, with corpus fallback if the live
  // endpoint returns nothing (graceful degradation when Apollo's endpoint is down).
  const titleCandidates = async (v) => {
    const tags = await fetchTitleTags(v);
    if (tags.length) return tags.map(t => ({ name: t.display_name || t.cleaned_name, num_people: t.num_people, score: t.score }));
    const corpus = await getSuggestionsFromCorpus('title', v);
    return corpus.map(name => ({ name, num_people: Infinity, score: 0 }));
  };
  const stringCandidates = (type) => async (v) => {
    const live = type === 'location' ? await suggestLocations(v) : await suggestIndustries(v);
    const names = live.length ? live : await getSuggestionsFromCorpus(type, v);
    return names.map(name => ({ name, num_people: Infinity, score: 0 }));
  };

  // Titles — split compound titles ("CEO, CIO, COO") into atomic parts and check
  // EACH part individually (one search per part, never the whole string at once),
  // then snap matched (deduped on normalized canonical) and flag the rest.
  const rawTitles = Array.isArray(icp?.apollo_titles) ? icp.apollo_titles.map(s => String(s || '').trim()).filter(Boolean) : [];
  if (rawTitles.length) {
    // Flatten to unique atomic parts, preserving first-seen order.
    const parts = [], partSeen = new Set();
    for (const t of rawTitles) for (const p of splitTitleParts(t)) {
      const k = normalizeToken(p);
      if (k && !partSeen.has(k)) { partSeen.add(k); parts.push(p); }
    }
    const cand = await Promise.all(parts.map(titleCandidates));
    const out = [], seen = new Set();
    parts.forEach((part, i) => {
      const canon = pickCanonical(part, cand[i], TITLE_POPULATION_FLOOR);
      if (canon) {
        // Keep the nicely-cased part when only casing differs (exact match) —
        // Apollo search is case-insensitive, so snapping casing only hurts display.
        // Snap (and record) only when the phrasing actually changes.
        const useVal = normalizeToken(canon) === normalizeToken(part) ? part : canon;
        if (useVal !== part) result.titles.snapped[part] = useVal;
        const key = normalizeToken(useVal);
        if (!seen.has(key)) { seen.add(key); out.push(useVal); }
      } else {
        result.titles.unverified.push(part);
        const key = normalizeToken(part);
        if (!seen.has(key)) { seen.add(key); out.push(part); } // keep, never drop
      }
    });
    if (out.length) icp.apollo_titles = out;
  }

  // Locations — same snap/flag, skipping EU-expansion synthetics handled downstream.
  const geos = Array.isArray(icp?.apollo_geography) ? icp.apollo_geography.map(s => String(s || '').trim()).filter(Boolean) : [];
  if (geos.length) {
    const getCand = stringCandidates('location');
    const isEU = g => /^european union$/i.test(g) || /^europe$/i.test(g);
    const cand = await Promise.all(geos.map(g => isEU(g) ? Promise.resolve([]) : getCand(g)));
    const out = [], seen = new Set();
    geos.forEach((orig, i) => {
      if (isEU(orig)) { const k = normalizeToken(orig); if (!seen.has(k)) { seen.add(k); out.push(orig); } return; }
      const canon = pickCanonical(orig, cand[i], 0);
      if (canon) {
        const useVal = normalizeToken(canon) === normalizeToken(orig) ? orig : canon;
        if (useVal !== orig) result.locations.snapped[orig] = useVal;
        const k = normalizeToken(useVal); if (!seen.has(k)) { seen.add(k); out.push(useVal); }
      } else {
        result.locations.unverified.push(orig);
        const k = normalizeToken(orig); if (!seen.has(k)) { seen.add(k); out.push(orig); }
      }
    });
    if (out.length) icp.apollo_geography = out;
  }

  // Company Location is derived, never authored. Extract has been seen writing a
  // narrative into icp.geography ("Global, with near-term focus on civilian
  // markets; US market entry discussed") which then renders as Company Location
  // in the portal while apollo_geography stays null — so the rep sees a location
  // and Apollo gets no location filter at all. Derive from the Apollo tokens;
  // park any prose on geography_note so it is not silently lost.
  const _geoDisplay = geoDisplayFromIcp(icp);
  const _priorGeo   = typeof icp.geography === 'string' ? icp.geography.trim() : '';
  if (_geoDisplay) {
    icp.geography = _geoDisplay;
  } else if (_priorGeo && !looksLikeGeoTokens(_priorGeo)) {
    icp.geography_note = _priorGeo;
    icp.geography = null;
    console.log(`[icp] moved narrative geography to geography_note: ${JSON.stringify(_priorGeo).slice(0, 120)}`);
  }

  // Industry — badge-only. Never rewrite the value; just flag if Apollo doesn't
  // recognize it as an industry/keyword.
  const inds = Array.isArray(icp?.apollo_keyword)
    ? icp.apollo_keyword.map(s => String(s || '').trim()).filter(Boolean)
    : (typeof icp?.apollo_keyword === 'string' && icp.apollo_keyword.trim() ? [icp.apollo_keyword.trim()] : []);
  if (inds.length) {
    const getCand = stringCandidates('industry');
    const cand = await Promise.all(inds.map(getCand));
    inds.forEach((orig, i) => {
      if (!pickCanonical(orig, cand[i], 0)) result.industry.unverified.push(orig);
    });
  }

  return result;
}

// ── Shared outreach + TAM helpers ─────────────────────────────────────────────
// "Lloyd's rep-proof outreach formula" — was duplicated in handleLeadList,
// the rerun-apollo path, and mockup-portal.html. Centralized here so all three
// stay in sync. TAM > 300K → cap at the QS practical max of 100K/mo; otherwise
// exhaust the market in ~3 months; empty/zero market → default 30K/mo.
function computeRecommendedOutreach(tam) {
  const n = Number(tam) || 0;
  if (n > 300000) return 100000;
  if (n > 0) return Math.max(1000, Math.round(n / 3 / 1000) * 1000);
  return 30000;
}

// Build a rep-facing explanation when the lead list comes back thin, so a sparse
// or degenerate result is understandable + fixable instead of a silent "1 lead".
// Returns { level, message } or null. Shared by handleLeadList + rerun-apollo.
function buildLeadWarning({ leads, total, uniqueCompanies, icp }) {
  const n      = Array.isArray(leads) ? leads.length : 0;
  const totalN = Number(total) || 0;
  const uc     = (uniqueCompanies == null) ? null : Number(uniqueCompanies);
  const noTitles = !(Array.isArray(icp?.apollo_titles) && icp.apollo_titles.length);
  const titleFix = noTitles ? ' Add job titles (e.g. CEO) and' : ' Try to';
  // Degenerate: a huge match count that resolves to ~one company — a keyword that
  // maps to a single aggregator listing (e.g. "family office" → 34K records, all
  // one org). No amount of paging finds 25 distinct companies that don't exist.
  if (uc != null && uc <= 2 && totalN >= 1000) {
    return { level: 'error', message: `Apollo shows ${totalN.toLocaleString()} matches but they resolve to only ${uc} distinct compan${uc === 1 ? 'y' : 'ies'} — this industry keyword is too narrow or dominated by one aggregator listing.${titleFix} use a broader industry, then re-run.` };
  }
  if (n < 5) {
    return { level: 'warn', message: `Only ${n} lead${n === 1 ? '' : 's'} could be built for these filters.${noTitles ? ' Add job titles (e.g. CEO) and' : ''} broaden the geography or industry, then re-run.` };
  }
  if (n < 20) {
    return { level: 'info', message: `${n} leads found — a bit thin.${noTitles ? ' Adding job titles' : ' Broadening the industry or geography'} may surface more.` };
  }
  return null;
}

// Count-only Apollo probe. Runs a mixed_people/api_search with per_page:1 and
// returns just total_entries — used by the tam_estimate task to size a broad
// ICP "slice" without pulling records. Standalone (the richer apolloPeopleSearch
// lives inside guaranteedLeadSearch's closure and can't be called from here).
// Best-effort: any failure returns 0 so one bad slice never sinks the estimate.
async function apolloCountForPayload(payload) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY) return 0;
  try {
    const body = { ...payload, per_page: 1, page: 1 };
    delete body.sort_by_field;
    delete body.sort_ascending;
    delete body.q_keywords; // unsupported by api_search — zeros the pool
    const res = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'x-api-key': APOLLO_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) {
      console.error(`[tam_estimate] Apollo count HTTP ${res.status} — ${await res.text().catch(() => '(unreadable)')}`);
      return 0;
    }
    const data = await res.json();
    return Number(data.total_entries) || 0;
  } catch (e) {
    console.error('[tam_estimate] apolloCountForPayload exception:', e.message);
    return 0;
  }
}

async function fetchLeadsFromApollo(icp, progressCb) {
  const APOLLO_KEY = process.env.APOLLO_API_KEY;
  if (!APOLLO_KEY) { console.log('[Apollo] No API key — skipping'); return null; }
  normalizeIcpTitles(icp);

  // Build the Apollo search payload from explicit Apollo-native ICP fields only.
  // If a field is missing or empty (e.g. apollo_geography, apollo_employee_ranges,
  // apollo_keyword) we do NOT include it — we'd rather return a larger,
  // less-filtered pool than guess what the rep meant. The free-text company_size
  // string is for the UI; we no longer derive employee ranges from it because the
  // mapping is fragile (e.g. "Independent practitioners to small RIA firms" used
  // to map to "1,10" which is much tighter than the ICP actually implied).
  // Fan out the synthetic "European Union" / "Europe" chip to all 27 member
  // states before sending to Apollo (Apollo doesn't recognize "European Union"
  // as a single location). Applied identically to both location fields so
  // Person Location and Company Location chips behave the same way.
  const expandEU = list => list.flatMap(g => (/^european union$/i.test(g) || /^europe$/i.test(g)) ? EU_COUNTRIES : [g]).filter((g, i, a) => a.indexOf(g) === i);
  const rawGeo = Array.isArray(icp?.apollo_geography) && icp.apollo_geography.length ? icp.apollo_geography : null;
  const apolloGeo = rawGeo ? expandEU(rawGeo) : [];

  const sizeRanges = (Array.isArray(icp?.apollo_employee_ranges) && icp.apollo_employee_ranges.length)
    ? icp.apollo_employee_ranges
    : [];

  // Industry signal — array of OR-ed keyword tags. Apollo's
  // q_organization_keyword_tags ORs across entries (verified empirically:
  // "real estate" → 38,678; "property management" → 8,888; both as a
  // 2-element array → 39,689, which is union-with-overlap, not intersection).
  // Earlier comments claiming AND-collapse were stale. Accept legacy string
  // form for jobs created before the array migration. Empty array means the
  // rep cleared all chips — we send no industry filter; the chip state is
  // authoritative, no fallback to extracted defaults.
  const keywordTags = Array.isArray(icp?.apollo_keyword)
    ? icp.apollo_keyword.map(s => String(s || '').trim()).filter(Boolean)
    : (typeof icp?.apollo_keyword === 'string' && icp.apollo_keyword.trim()
        ? [icp.apollo_keyword.trim()]
        : []);

  // Four core Apollo filters by default: titles, location (account HQ),
  // employee size, industry keyword. person_seniorities is OPT-IN — the
  // extractor (handleExtract) returns null for it, so automated runs never
  // narrow on seniorities. But if the rep manually adds seniority chips in
  // the Edit-Filters UI and saves, those values land in icp.person_seniorities
  // and we honor them here. This matches the chip UI's behavior: visible,
  // editable, but only active when the rep chose to use them.
  // contact_email_status is never added by us — sanitizeApolloPayload strips
  // it anyway. Reps who want a verified-only filter can toggle it manually
  // later; not the default.
  const legacyPayload = { per_page: 50 };
  if (Array.isArray(icp?.apollo_titles) && icp.apollo_titles.length) {
    legacyPayload.person_titles = icp.apollo_titles;
  }
  if (apolloGeo.length)  legacyPayload.organization_locations = apolloGeo;
  if (sizeRanges.length) legacyPayload.organization_num_employees_ranges = sizeRanges;
  if (Array.isArray(icp?.person_seniorities) && icp.person_seniorities.length) {
    legacyPayload.person_seniorities = icp.person_seniorities;
  }
  // person_locations is the contact's location, separate from organization_locations
  // (the company HQ). Reps who want US-based people at global-HQ companies set this.
  if (Array.isArray(icp?.apollo_person_locations) && icp.apollo_person_locations.length) {
    legacyPayload.person_locations = expandEU(icp.apollo_person_locations);
  }
  // revenue_range filters by org annual revenue in USD. Verified on
  // mixed_people/api_search — $1M–$50M cuts a baseline 91K pool to 46K.
  // Send only when at least one bound is set; the sanitizer drops a fully
  // empty {min:null,max:null} object.
  const rev = icp?.apollo_revenue_range;
  if (rev && (rev.min != null || rev.max != null)) {
    legacyPayload.revenue_range = {
      min: rev.min != null ? Number(rev.min) : null,
      max: rev.max != null ? Number(rev.max) : null
    };
  }
  // Send q_organization_keyword_tags directly as an array (OR semantics).
  if (keywordTags.length) legacyPayload.q_organization_keyword_tags = keywordTags;

  // Relaxation order matches the filters we actually send. person_seniorities
  // and person_department_or_subdepartments stay listed (defensive) for jobs
  // whose stored apollo_payload may still include them; the relax loop will
  // simply skip them if they aren't in currentPayload.
  const defaultRelaxationOrder = [
    "revenue_range",
    "currently_using_any_of_technology_uids",
    "organization_num_employees_ranges",
    "q_organization_keyword_tags", // industry phrase — drop early if results are tight
    "q_keywords",                  // fallback name (some translator outputs still use it)
    "person_department_or_subdepartments",
    "organization_locations",
    "person_locations",
    "person_seniorities",
    "person_titles"
  ];

  // Use apollo_payload from ICP translator only if it has actual query fields.
  // An empty {} object is truthy but would cause Apollo to return 0 results.
  const hasTranslatedPayload = icp.apollo_payload && Object.keys(icp.apollo_payload).length > 0;
  const { payload: sanitizedPayload, warnings } = sanitizeApolloPayload(hasTranslatedPayload ? icp.apollo_payload : legacyPayload);
  if (!hasTranslatedPayload) console.log('[Apollo] apollo_payload empty/missing — using legacyPayload');
  if (warnings.length > 0) console.log('[Apollo] Sanitize warnings:', warnings);

  console.log('[Apollo] sanitizedPayload keys:', Object.keys(sanitizedPayload));
  console.log('[Apollo] sanitizedPayload:', JSON.stringify(sanitizedPayload));
  console.log('[Apollo] Starting v3 guaranteed lead search...');
  const result = await guaranteedLeadSearch(
    sanitizedPayload,
    icp.confidence_map || {},
    icp.relaxation_order || defaultRelaxationOrder,
    progressCb
  );

  console.log(`[Apollo] v3 Search Complete: ${result.leads.length} leads returned. TAM: ${result.totalAvailable}. Was relaxed: ${result.wasRelaxed}`);

  // Adjacent-TAM probe — one extra mixed_people/api_search (free) with the
  // industry-keyword filter stripped. Empirical test showed the keyword tag is
  // typically the single biggest TAM-killer (9× shrink on Ifficient: 12K → 115K
  // without it). Surfacing both numbers lets the rep see what the keyword
  // filter is costing and decide whether to broaden. Best-effort: any failure
  // here is logged but doesn't block the main search result.
  let adjacentTotal = null;
  try {
    const adjacentPayload = { ...(result.finalPayload || sanitizedPayload), per_page: 1 };
    delete adjacentPayload.q_organization_keyword_tags;
    delete adjacentPayload.q_keywords;
    // Only run if the keyword filter actually was applied — otherwise adjacent == strict.
    const stripsKeyword = (result.finalPayload?.q_organization_keyword_tags?.length || result.finalPayload?.q_keywords);
    if (stripsKeyword) {
      const adjRes = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': APOLLO_KEY },
        body: JSON.stringify(adjacentPayload),
        signal: AbortSignal.timeout(10000)
      });
      if (adjRes.ok) {
        const adjData = await adjRes.json();
        adjacentTotal = adjData.total_entries ?? null;
        console.log(`[Apollo] Adjacent TAM (no keyword): ${adjacentTotal}`);
      }
    }
  } catch (e) {
    console.warn('[Apollo] adjacent-TAM probe failed:', e.message);
  }

  // NOTE: website + company-LinkedIn hydration (enrichLeadsWithCompanyData) used
  // to run here on the whole search pool. With email-coverage pagination the pool
  // is now up to 400 candidates (~180 unique companies), so hydrating it here
  // would fire ~180 DDG scrapes per run. It moved into finalizeLeadList, which
  // hydrates only the final 25 selected leads — same UI result, a fraction of the
  // lookups, and it still runs after people-match so the email-domain website wins.

  // Harvest real titles from the fetched leads into our own suggestion corpus.
  // The live typeahead (suggestTitles → Apollo's tags taxonomy) is the primary
  // source, but harvesting every search's ~25 real, in-market titles for free
  // enriches the corpus with actual rep-relevant titles and keeps the typeahead
  // working if Apollo's undocumented endpoint ever changes. Fire-and-forget —
  // best-effort, never blocks the lead result.
  // Capped at 300: this helper fans an UNBOUNDED Promise.all of fetchTitleTags
  // over every unique atomic title part it's handed. The per-title balancing
  // fan-out roughly triples the pool, which would otherwise turn into a few
  // hundred concurrent GETs at Apollo's tags endpoint. 300 leads is already far
  // more corpus material than a single run needs.
  harvestLeadTitlesToCorpus(result.leads.slice(0, 300));

  // Expose wasRelaxed and relaxationLog at top level for handleLeadList.
  // wasRelaxed must also be inside `diagnostics` because that's what the
  // frontend checks to decide whether to render the relaxation panel — without
  // it, fresh rerun results never show the diff even when filters were dropped.
  return {
    leads: result.leads,
    total: result.totalAvailable,
    adjacent_total: adjacentTotal,
    uniqueCompanies: result.uniqueCompanies ?? null,   // distinct companies in the search pool — tiny vs total = degenerate query
    tamSource: 'apollo',
    wasRelaxed: result.wasRelaxed,
    relaxationLog: result.relaxationLog,
    finalPayload: result.finalPayload,
    diagnostics: {
      wasRelaxed: result.wasRelaxed,
      relaxationLog: result.relaxationLog,
      finalPayload: result.finalPayload,
      uniqueCompanies: result.uniqueCompanies ?? null,
      adjacent_total: adjacentTotal
    }
  };
}

// ── Webinar titles generation ─────────────────────────────────────────────────
// Accepts the full job so we can pull brand_data (host's tagline, website summary)
// and research_data.host (founder name + bio) into the per-job context. These are
// available cheaply (already populated by brand_scrape and prospect_research tasks)
// and give Claude meaningfully more material than extracted_data alone.
async function generateWebinarTitles(extracted, companyName, job = null, customInstructions = '') {
  const anthropic = makeAnthropic();
  const icp = extracted.icp || {};
  const role = icp.role || 'business owners', industry = icp.industry || 'B2B';
  const size = icp.company_size || '', geo = icp.geography;
  // Brief schema uses angle.pain/result; spec schema uses customer_pain/result_delivered — support both
  // When the call never covered these, say so rather than fill the gap. The old
  // defaults ('unpredictable client acquisition' / 'predictable revenue growth')
  // were Quantum Scaling's own pitch, so a half-empty brief produced invite copy
  // selling QS to the prospect's customers.
  const NOT_DISCUSSED = 'not discussed on the call — work only from what the host sells (offer description / website) and do not invent a pain or result';
  const pain   = extracted.customer_pain   || extracted.angle?.pain   || NOT_DISCUSSED;
  const result = extracted.result_delivered || extracted.angle?.result || NOT_DISCUSSED;
  // Bridge angle.proof → case_study so the variant schema's proof_story field
  // can populate even when the brief only filled angle.proof (which is the
  // normal extractor output — case_study itself is never written upstream).
  const cs = extracted.case_study || (
    extracted.angle?.proof
      ? { numbers: extracted.angle.proof, result: extracted.angle?.result || null, client_description: null }
      : null
  );
  const brand    = (job && job.brand_data)    || {};
  const research = (job && job.research_data?.host || {});
  const hostName = research.name || extracted.prospect?.name || null;
  const hostBio  = research.bio  || null;
  const tagline  = brand.tagline || null;
  const summary  = brand.website_summary ? brand.website_summary.slice(0, 400) : null;
  // What the prospect actually sells — website-grounded, populated by the brief
  // extractor from transcript + scraped site copy. This is the single strongest
  // anchor against "QS-pitch contamination": when angle.result was polluted by
  // the rep's pitch (cold outbound / pipeline / webinar acquisition), this field
  // still describes the prospect's REAL product (e.g. "time-tracking and billing
  // SaaS for service businesses"). Feed it to Claude verbatim near the top of
  // the job context so the model anchors the webinar topic in the prospect's
  // actual business, not the language the rep used during Call 1.
  const offerDesc  = extracted.prospect?.offer_description
                     || (brand.website_summary ? brand.website_summary.slice(0, 400) : null)
                     || null;
  const offerName  = extracted.prospect?.offering_name || null;
  // Business model — gates the webinar framing. Consulting/coaching/agency hosts
  // get "educational" copy (we teach you how to build X). managed_service /
  // lead_gen / saas / platform / product hosts get "delivery" copy (we produce
  // X; you receive it). Mis-classifying a lead-gen vendor as a consultant is
  // the #1 cause of "the copy doesn't match what they actually sell" — the
  // model writes 'Build a performance marketing system' for a pay-per-lead
  // vendor whose actual pitch is 'We deliver leads on CPA.'
  const businessModel = String(extracted.prospect?.business_model || 'unknown').toLowerCase();
  const EDUCATIONAL_MODELS = new Set(['consulting', 'coaching', 'agency']);
  const DELIVERY_MODELS    = new Set(['managed_service', 'lead_gen', 'saas', 'platform', 'product']);
  const modelFramingHint = EDUCATIONAL_MODELS.has(businessModel)
    ? `EDUCATIONAL host (${businessModel}) — webinar teaches attendees a system they will implement. Bullets = transformation promises ("Build X", "Structure Y", "Master Z"). session_promise = "[host] will show you exactly how [client] did this." contrast_frame / urgency_close = "[X] built [new system]" / "They're building [new system]".`
    : DELIVERY_MODELS.has(businessModel)
      ? `DELIVERY host (${businessModel}) — webinar describes outcomes the HOST produces; attendees receive results, they do NOT build a system themselves. Bullets = outcome promises ("Receive X", "Hit Y CAC", "Stop spending on Z", "Cut X by 30%", "Unlock Y without managing Z"). session_promise = "[host] delivered [outcome] for [segment] — here's how they can do the same for you" / "[host] will show you what's possible with [product]." contrast_frame = "Instead of [building/managing X yourself], [host] handles it for you." urgency_close = "[Segment] winning aren't building [X] in-house — they're using [host] / outsourcing to [host]." FORBIDDEN for this model: "Build a system", "Structure your X", "Create the framework", "you'll learn how to build", "the X-step process to construct" — those describe what the HOST does internally, not what the attendee experiences.`
      : `UNKNOWN business model — default to DELIVERY framing (safer for non-consulting hosts). Avoid "build a system" / "structure your X" bullets unless the host's offer_description clearly describes a teachable framework.`;
  // Pull richer brief fields for the accuracy-first generation prompt. These
  // drive the specificity hierarchy (Step 5 of webinar_titles_system.txt) so
  // verbatim language wins over generic industry assumptions.
  const verbatim    = extracted.verbatim  || {};
  const situation   = extracted.situation || {};
  const briefContext = extracted.context  || {};
  const apolloTitles = Array.isArray(icp.apollo_titles) ? icp.apollo_titles.filter(Boolean) : [];
  // Classify geography for the compliance-language rules (Step 2). Best-effort
  // hint — the model does the final classification, but a deterministic split
  // for common cases reduces drift. 'other' is the safe default.
  function classifyGeo(g) {
    if (!g) return 'other';
    const s = String(g).toLowerCase();
    if (/\b(usa|united states|us\b|u\.s\.|america)\b/.test(s)) return 'us';
    if (/\b(canada|canadian|qu[eé]bec|ontario|alberta|british columbia)\b/.test(s)) return 'ca';
    return 'other';
  }
  const geoClassHint = classifyGeo(geo);
  const bulletShapeRule = EDUCATIONAL_MODELS.has(businessModel)
    ? "bullets = specific TRANSFORMATION promises (attendee will Build/Structure/Master something)"
    : DELIVERY_MODELS.has(businessModel)
      ? "bullets = specific OUTCOME promises the host delivers (attendee will Receive/Hit/Cut/Stop/Unlock — never Build/Structure/Create)"
      : "bullets = specific promises (default to OUTCOME framing — Receive/Hit/Cut — unless the host's offer_description clearly describes a teachable framework)";
  const outputSchema = `\nRuntime rules: write as ${companyName} hosting — NEVER as Quantum Scaling • titles HARD LIMIT 60 chars, NO emojis in titles • ${bulletShapeRule} • ${cs?.numbers ? 'proof numbers verbatim: ' + cs.numbers : 'no fabricated proof numbers — set proof_story to null if no numbers in brief'} • return ALL 12 fields per variant + _score per variant + top-level _analysis and _recommended_index\nReturn valid JSON only matching the Output Format schema above.`;
  let systemPrompt, userPrompt;
  let brainMeta = null;
  if (WEBINAR_SYSTEM_TEMPLATE) {
    // Per-job context (extracted_data + brand_data + research_data + verbatim
    // quotes + situation + context). The 8-section accuracy framework in
    // webinar_titles_system.txt reads these lines to do audience separation,
    // geography classification, and claim anchoring.
    const jobContext = [
      `- Host (company sending the invite): ${companyName}`,
      // Anchor what the host ACTUALLY sells, BEFORE pain/result lines. This is
      // the single strongest defense against the model writing a webinar about
      // the sales rep's pitch instead of the prospect's real product. If
      // offer_description is filled, the webinar topic MUST orbit it.
      offerDesc ? `- *** WHAT THE HOST ACTUALLY SELLS (anchor the webinar topic here — this overrides any 'pain' or 'result' field that contradicts it): ${offerDesc}` : null,
      offerName ? `- Host's product/methodology name: ${offerName}` : null,
      // Business model gates the entire copy SHAPE. Without this, the model
      // defaults to "consultant teaches audience to build a system" framing,
      // which is wrong for managed-service / lead-gen / SaaS hosts whose
      // actual pitch is "we deliver outcomes; you don't build anything."
      `- *** HOST BUSINESS MODEL: ${businessModel} — ${modelFramingHint}`,
      tagline    ? `- Host tagline: ${tagline}` : null,
      hostName   ? `- Host founder: ${hostName}${hostBio ? ' — ' + hostBio : ''}` : null,
      `- Attendee (host's ICP — the reader of this calendar invite): ${role}${size ? ' at ' + size + ' companies' : ''}${industry ? ' in ' + industry : ''}`,
      apolloTitles.length ? `- Attendee titles (verbatim): ${apolloTitles.slice(0, 8).join(', ')}` : null,
      geo ? `- Geography: ${geo} → geography_class hint: ${geoClassHint}` : `- Geography: not specified → geography_class hint: other`,
      `- Attendee's core pain (the prospect's CUSTOMER pain — not the prospect's own marketing pain): ${pain}`,
      `- Attendee's desired outcome (what the prospect's CUSTOMER wants): ${result}`,
      verbatim.pain_quote   ? `- VERBATIM PAIN QUOTE (use exact words where possible): "${verbatim.pain_quote}"` : null,
      verbatim.result_quote ? `- VERBATIM RESULT QUOTE: "${verbatim.result_quote}"` : null,
      verbatim.goal_quote   ? `- VERBATIM GOAL QUOTE (aspiration — NOT current state): "${verbatim.goal_quote}"` : null,
      situation.current_lead_gen ? `- Attendee's current acquisition channels: ${situation.current_lead_gen}` : null,
      situation.revenue_range    ? `- Attendee's CURRENT revenue (state — NOT goal): ${situation.revenue_range}` : null,
      briefContext.goals         ? `- Attendee's stated goals (aspiration): ${briefContext.goals}` : null,
      cs?.numbers ? `- Client proof (use VERBATIM): ${cs.client_description || 'A client'} — ${cs.result || ''} (${cs.numbers})` : '- Client proof: none in brief → proof_story MUST be null in all variants',
      (extracted.webinar_angle || briefContext.why_webinar) ? `- Webinar angle / why this webinar: ${extracted.webinar_angle || briefContext.why_webinar}` : null,
      summary ? `- Host website summary (positioning context, not for verbatim quoting): ${summary}` : null,
      // Hard anti-pattern fence — written here (not just in the system prompt)
      // because the strongest place to prevent contamination is right next to
      // the prospect's actual offer description.
      `- AUDIENCE FENCE: The reader of this invite is the PROSPECT'S CUSTOMER, not the prospect themselves. NEVER describe the host's product as "webinar acquisition", "lead-gen system", "pipeline management", "cold outbound replacement", "9-15 week onboarding", "HubSpot integration", "$500M+ revenue", or "1,400+ clients" — those phrases describe Quantum Scaling's pitch to the prospect, NOT what the prospect sells. If you find yourself writing them in the hook, bullets, or proof, you have inverted the audience and must rewrite using ONLY the "WHAT THE HOST ACTUALLY SELLS" line above.`,
      // Business-model fence — prevents the second-order failure mode: copy
      // that's no longer QS-pitch contaminated, but still wrong-shaped (e.g.
      // pitching a managed-service vendor as if they were a consultant
      // teaching their ICP how to build a system).
      DELIVERY_MODELS.has(businessModel) ? `- BUSINESS-MODEL FENCE: This host is a ${businessModel} (delivery model — they produce outcomes, attendees receive them). FORBIDDEN bullet/title verbs: Build, Structure, Construct, Create the framework, Master the X-step process, Develop the system. ALLOWED verbs: Receive, Hit, Reach, Cut, Stop, Eliminate, Unlock, Get [outcome] without [work the host does for them]. session_promise must commit to delivering an outcome, NOT to revealing a teachable system.` : null
    ].filter(Boolean).join('\n');
    var brain = await loadCopyBrain();
    brainMeta = brain._meta;
    const businessContextBlock = `### Per-Job Context\n${jobContext}\n\n### Universal Brain\n${brain.business_context_block}`;
    systemPrompt = interpolate(WEBINAR_SYSTEM_TEMPLATE, {
      prospect_company_name: companyName, icp_role: role, icp_industry: industry,
      business_context_block: businessContextBlock,
      format_rules_block:    brain.format_rules_block,
      principles_block:      brain.principles_block,
      examples_block:        brain.examples_block,
    }) + outputSchema;
    userPrompt = interpolate(WEBINAR_USER_TEMPLATE, {
      prospect_company_name: companyName, icp_role: role, icp_company_size: size, icp_industry: industry,
      icp_geography_line:   geo ? `\n**Geography:** ${geo}` : '',
      customer_pain: pain, result_delivered: result,
      case_study_block:    cs?.result ? `**Client proof:** ${cs.client_description || 'A client'} — ${cs.result}${cs.numbers ? ' (' + cs.numbers + ')' : ''}` : '',
      webinar_angle_block: (extracted.webinar_angle || extracted.context?.why_webinar) ? `**Webinar angle:** ${extracted.webinar_angle || extracted.context?.why_webinar}` : ''
    });
  } else {
    systemPrompt = `You are a direct-response copywriter writing calendar blocker copy for ${companyName}'s webinar targeting ${role}s in ${industry}. Write as ${companyName} hosting — never as Quantum Scaling. Return valid JSON only.` + outputSchema;
    userPrompt   = `Generate 3 calendar blocker variants for ${companyName}'s webinar targeting ${role}s in ${industry}${size ? ' (' + size + ' companies)' : ''}.\nPain: ${pain}\nResult: ${result}`;
  }
  // Rep-supplied regeneration instructions (from the Calendar Invite tab's chat
  // input). Appended last so they override any framing above without forcing the
  // model to re-derive context. Capped at 800 chars upstream.
  const repInstructions = (customInstructions || '').toString().trim();
  if (repInstructions) {
    userPrompt += `\n\n### Rep instructions (apply these — overrides anything above)\n${repInstructions.slice(0, 800)}`;
    console.log(`[webinar_titles] Rep instructions applied: "${repInstructions.slice(0, 120)}${repInstructions.length > 120 ? '…' : ''}"`);
  }
  console.log('[webinar_titles] Calling Claude Sonnet...');
  // max_tokens raised from 3000 → 4000 to accommodate the new top-level
  // _analysis block + per-variant _score object on top of the 12-field schema.
  // Empirically the analysis adds ~350 tokens and per-variant scores ~150 more,
  // and we don't want truncation cutting off the last variant or the closing brace.
  // Streamed + retried on connection drops (see claudeMessage); same Message out.
  const message = await claudeMessage(anthropic, {
    model: 'claude-sonnet-4-6', max_tokens: 4000, temperature: 0.7,
    system: systemPrompt, messages: [{ role: 'user', content: userPrompt }]
  }, 'webinar_titles');
  const raw = message.content[0].text;
  let parsed;
  parsed = extractJsonObject(raw);
  if (!parsed) throw new Error('webinar_titles: unparseable JSON');
  // Defensive alias normalization — Claude sometimes uses the wrong top-level key
  // (calendar_blockers / invites / titles / options) because the prompt narrative
  // historically referred to "calendar blocker copy". If `variants` is missing
  // but a same-shape array exists under a known alias, lift it into `variants`
  // and log so we can track frequency. The prompt has been tightened too — this
  // is a belt-and-suspenders guard for residual model variability.
  if (!Array.isArray(parsed.variants) || parsed.variants.length === 0) {
    const aliases = ['calendar_blockers', 'invites', 'titles', 'options', 'webinar_invites'];
    for (const alias of aliases) {
      if (Array.isArray(parsed[alias]) && parsed[alias].length > 0) {
        console.warn(`[webinar_titles] Aliased "${alias}" → "variants" (model returned wrong top-level key)`);
        parsed.variants = parsed[alias];
        delete parsed[alias];
        break;
      }
    }
    if (!Array.isArray(parsed.variants) || parsed.variants.length === 0) {
      throw new Error('webinar_titles: response missing required "variants" array (got keys: ' + Object.keys(parsed).slice(0, 6).join(', ') + ')');
    }
  }
  // Per-variant shape guard — fails the task immediately if Claude returns the
  // legacy 4-field schema (`{title, hook, description, for_line}`) instead of
  // the 12-field schema in specs/webinar_titles.md §5. No retry: a silent
  // retry would mask the regression. A thrown error surfaces on the Render
  // dashboard and in `tasks.error_message` the moment it happens, so the
  // root cause (usually a regression in the examples_block teaching the wrong
  // shape) gets fixed instead of hidden.
  const REQUIRED_VARIANT_FIELDS = ['title', 'conditional_opener', 'rsvp_block', 'bullets', 'for_line'];
  parsed.variants.forEach((v, i) => {
    if (!v || typeof v !== 'object') {
      throw new Error(`webinar_titles: variant ${i} is not an object`);
    }
    const missing = REQUIRED_VARIANT_FIELDS.filter(f => v[f] == null);
    const looksLegacy = typeof v.description === 'string' && v.description.trim().length > 0;
    if (missing.length || looksLegacy) {
      throw new Error(
        `webinar_titles: variant ${i} returned in legacy/incomplete shape ` +
        `(missing: ${missing.join(',') || 'none'}; legacy_description: ${looksLegacy}). ` +
        `Re-check loadCopyBrain.examplesBlock — model is being taught the wrong shape.`
      );
    }
    if (!Array.isArray(v.bullets) || v.bullets.length < 3) {
      throw new Error(
        `webinar_titles: variant ${i} bullets must be an array of 4-5 strings ` +
        `(got: ${Array.isArray(v.bullets) ? 'array length ' + v.bullets.length : typeof v.bullets})`
      );
    }
  });
  // Validate _recommended_index. The prompt asks Claude to compute it from the
  // highest _score.total. If it's missing or out of range we fall back: pick
  // the variant with the highest score.total ourselves, defaulting to 0.
  function deriveRecommendedIndex() {
    const variants = parsed.variants || [];
    let bestIdx = 0, bestTotal = -1;
    variants.forEach((v, i) => {
      const total = (v && v._score && typeof v._score.total === 'number') ? v._score.total : -1;
      if (total > bestTotal) { bestTotal = total; bestIdx = i; }
    });
    return bestIdx;
  }
  if (typeof parsed._recommended_index !== 'number' || parsed._recommended_index < 0 || parsed._recommended_index > 2) {
    const derived = deriveRecommendedIndex();
    console.log(`[webinar_titles] _recommended_index missing/invalid (was ${JSON.stringify(parsed._recommended_index)}) — derived ${derived} from variant scores`);
    parsed._recommended_index = derived;
  }
  // No em dashes in anything the prospect reads. The prompts are full of them,
  // so the model copies them, and closers were fixing each one by hand.
  parsed.variants = parsed.variants.map(v => withoutEmDashes(v));
  // Attach brain meta + generation timestamp + the new accuracy fields so the
  // portal can render "Brain · N principles · K examples · confidence X/10"
  // and a risk-flag warning row in edit mode. _analysis is also preserved at
  // the top level for any downstream consumer that wants it raw.
  const analysis = parsed._analysis || {};
  parsed._meta = {
    ...(parsed._meta || {}),
    brain: brainMeta || { principles_count: 0, fallback: true },
    generated_at: new Date().toISOString(),
    inputs: {
      has_case_study: !!(cs && cs.numbers),
      has_host_bio:   !!hostBio,
      has_brand_tagline: !!tagline,
      has_website_summary: !!summary,
      has_pain_quote: !!verbatim.pain_quote,
      has_goal_quote: !!verbatim.goal_quote,
    },
    analysis,
    recommended_index: parsed._recommended_index,
    confidence: typeof analysis.confidence === 'number' ? analysis.confidence : null,
    risk_flags: Array.isArray(analysis.risk_flags) ? analysis.risk_flags : [],
  };
  return parsed;
}

/**
 * Replaces em dashes in prospect-facing copy: a dash between words becomes a
 * comma, one at the start or end of a line goes. Walks strings in arrays and
 * objects; keys starting with "_" (scores, analysis) are left alone.
 */
function withoutEmDashes(value) {
  if (typeof value === 'string') {
    if (!value.includes('\u2014')) return value;
    return value
      .split('\n')
      .map(line => line
        .replace(/^\s*\u2014\s*/, '')
        .replace(/\s*\u2014\s*$/, '')
        .replace(/(\S)\s*\u2014\s*(?=\S)/g, '$1, ')
        .replace(/,\s*([,.;:!?])/g, '$1'))
      .join('\n');
  }
  if (Array.isArray(value)) return value.map(withoutEmDashes);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = k.startsWith('_') ? v : withoutEmDashes(v);
    return out;
  }
  return value;
}

// ── ROI model math ────────────────────────────────────────────────────────────
function parseLtv(s) {
  if (typeof s === 'number') return Number.isFinite(s) ? s : null;
  if (s == null || s === '') return null;
  const raw = String(s);

  const scale = (n, suffix) => {
    const u = String(suffix || '').toUpperCase();
    if (u === 'K') return n * 1000;
    if (u === 'M') return n * 1000000;
    return n;
  };

  // Strict path — unchanged for clean values ("50000", "$50K", "1.5M").
  // Currency symbols beyond '$' are stripped here too; the old version only
  // knew '$', so any euro figure fell straight through to null.
  const clean = raw.replace(/[$€£¥,\s]/g, '').toUpperCase();
  const exact = clean.match(/^([\d.]+)([KM]?)$/);
  if (exact) {
    const val = scale(parseFloat(exact[1]), exact[2]);
    return Number.isFinite(val) ? val : null;
  }

  // Tolerant path — the value came back as prose. Real example from a smoke
  // test: "€11,500 first year (€10,000 sensor + €1,500 subscription), then
  // €1,500/year recurring". The first figure is the first-year value, which is
  // what the ROI model wants; hard-failing the whole asset over formatting is
  // worse than taking it.
  const re = /(\d[\d,]*(?:\.\d+)?)\s*([KkMm])?/g;
  const nums = [];
  let m;
  while ((m = re.exec(raw)) !== null) {
    // A percentage is not money — "10% of revenue" must stay unparseable.
    if (raw[re.lastIndex] === '%') continue;
    const val = scale(parseFloat(m[1].replace(/,/g, '')), m[2]);
    if (Number.isFinite(val) && val > 0) nums.push({ val, start: m.index, end: re.lastIndex });
  }
  if (!nums.length) return null;

  // A two-number range ("10,000–15,000", "10k to 15k") → midpoint.
  if (nums.length === 2) {
    const between = raw.slice(nums[0].end, nums[1].start);
    if (/^\s*(?:[-–—]|to|and)\s*$/i.test(between)) return (nums[0].val + nums[1].val) / 2;
  }
  return nums[0].val;
}
function parseRate(s, defaultVal) {
  if (!s) return defaultVal;
  const n = parseFloat(s.toString().replace('%', ''));
  if (isNaN(n)) return defaultVal;
  return n > 1 ? n / 100 : n;
}
// Fallback rates used when neither a rep override nor an AI-extracted value
// exists. These match the portal's historical ROI defaults and are BADGED as
// "default" in the rep (?edit=true) view so a fallback is never mistaken for a
// real, call-derived number. LTV has no fabricated default — it stays blank.
const ROI_FALLBACK = { show: 75, close: 25 };

// Resolve the three ROI-calculator seed values (+ per-field source) for
// server-side injection into the portal HTML, so the rep sees their saved
// number on first paint — no default→saved flash. Precedence per field:
//   1. rep override (_overrides.roi_*)      → source 'override'
//   2. AI-extracted metrics/business value  → source 'extracted'
//   3. rates: ROI_FALLBACK (badged)         → source 'fallback'
//      LTV : blank (no fabricated default)  → source 'none'
// Rates are returned as percent integers (75) to match the % inputs. Mirrors
// the metrics|business field resolution in handleRoiModel.
function resolveRoiSeed(job) {
  const ext = (job && job.extracted_data) || {};
  const ov  = ext._overrides || {};
  const ltvRaw   = (ext.metrics && ext.metrics.ltv)        || (ext.business && ext.business.ltv);
  const showRaw  = (ext.metrics && ext.metrics.show_rate)  || (ext.business && ext.business.show_rate);
  const closeRaw = (ext.metrics && ext.metrics.close_rate) || (ext.business && ext.business.close_rate);

  // LTV — override → extracted → blank (rep enters it manually; no default)
  let ltvVal = '', ltvSrc = 'none';
  if (Number.isFinite(ov.roi_ltv)) { ltvVal = String(ov.roi_ltv); ltvSrc = 'override'; }
  else { const p = parseLtv(ltvRaw); if (Number.isFinite(p)) { ltvVal = String(p); ltvSrc = 'extracted'; } }

  // Show rate — override → extracted → 75% fallback (badged)
  let showVal, showSrc;
  if (Number.isFinite(ov.roi_show_rate)) { showVal = String(ov.roi_show_rate); showSrc = 'override'; }
  else { const d = parseRate(showRaw, null); if (d != null) { showVal = String(Math.round(d * 100)); showSrc = 'extracted'; }
         else { showVal = String(ROI_FALLBACK.show); showSrc = 'fallback'; } }

  // Close rate — override → extracted → 25% fallback (badged)
  let closeVal, closeSrc;
  if (Number.isFinite(ov.roi_close_rate)) { closeVal = String(ov.roi_close_rate); closeSrc = 'override'; }
  else { const d = parseRate(closeRaw, null); if (d != null) { closeVal = String(Math.round(d * 100)); closeSrc = 'extracted'; }
         else { closeVal = String(ROI_FALLBACK.close); closeSrc = 'fallback'; } }

  return {
    ltv: ltvVal, show: showVal, close: closeVal,
    sources: { ltv: ltvSrc, show: showSrc, close: closeSrc },
  };
}
function calcRoiProjections(ltv, closeRate, showRate) {
  // Phase 1 params
  const p1 = { prospects: 7500, reg: 0.005, attend: 0.35, book: 0.08 };
  // Phase 2 params
  const p2 = { prospects: 50000, reg: 0.008, attend: 0.50, book: 0.18 };
  const show1 = showRate, close1 = closeRate;
  const show2 = Math.min(showRate + 0.14, 1.0), close2 = Math.min(closeRate + 0.04, 1.0);
  const rev1 = p1.prospects * p1.reg * p1.attend * p1.book * show1 * close1 * ltv;
  const rev2 = p2.prospects * p2.reg * p2.attend * p2.book * show2 * close2 * ltv;
  const revRamp = (rev1 + rev2) / 2;
  // Webinar schedule: bi-weekly starting week 5
  // Phase 1: weeks 5,7,9,11 → 4 webinars
  // Ramp: weeks 13,15,17,19 → 4 webinars
  // Phase 2: weeks 21,23,... → bi-weekly
  function totalRevenue(maxWeeks) {
    let total = 0;
    for (let w = 5; w <= maxWeeks; w += 2) {
      if (w <= 12)        total += rev1;
      else if (w <= 20)   total += revRamp;
      else                total += rev2;
    }
    return Math.round(total);
  }
  return {
    revenue_6mo:  totalRevenue(26),
    revenue_12mo: totalRevenue(52),
    revenue_24mo: totalRevenue(104),
    rev1_per_webinar: Math.round(rev1),
    rev2_per_webinar: Math.round(rev2)
  };
}

// ── Load a prompt from DB by slug, with hardcoded fallback ───────────────────
async function loadPromptFromDB(slug, fallback) {
  try {
    const r = await supabaseRequest('GET', `/rest/v1/prompts?slug=eq.${encodeURIComponent(slug)}&limit=1`);
    if (r?.body?.[0]?.content) {
      console.log(`[prompts] Loaded "${slug}" from DB`);
      return r.body[0].content;
    }
  } catch(e) {
    console.warn(`[prompts] Could not load "${slug}" from DB, using fallback:`, e.message);
  }
  return fallback;
}

// ── Calendar visual: reminder emails ─────────────────────────────────────────
async function generateReminderEmails(title, hostName, resultDelivered, customerPain, prospectCompany) {
  const anthropic = makeAnthropic();
  const fallback = `You are writing short reminder email previews for a webinar registration confirmation sequence. Return valid JSON only. No markdown.

Generate 3 reminder email previews for this webinar:

Webinar title: ${title}
Host name: ${hostName}
What attendees will learn: ${resultDelivered || 'practical strategies'}
Who this is for: ${customerPain || 'business owners looking to grow'}
Prospect company being served: ${prospectCompany || 'the attendee\'s firm'}

Requirements:
- Email 1 (1 week before): Confirm registration, build excitement, reference what they will specifically learn
- Email 2 (24 hours before): Create urgency, mention host opens room early
- Email 3 (1 hour before): Very punchy, 1-2 sentences max

Return this exact JSON:
{"emails":[{"timing":"1 week before","subject":"string — max 10 words","preview":"string — 2-3 sentences, reference the webinar topic specifically"},{"timing":"24 hours before","subject":"string — max 10 words","preview":"string — 2-3 sentences, create urgency"},{"timing":"1 hour before","subject":"string — max 10 words","preview":"string — 1-2 sentences, very punchy"}]}`;
  const promptText = await loadPromptFromDB('email_reminder', fallback);
  const userContent = promptText
    .replace(/\{\{webinar_title\}\}/g, title || '')
    .replace(/\{\{host_name\}\}/g, hostName || '')
    .replace(/\{\{result_delivered\}\}/g, resultDelivered || 'practical strategies')
    .replace(/\{\{customer_pain\}\}/g, customerPain || 'business owners looking to grow')
    .replace(/\{\{prospect_company\}\}/g, prospectCompany || 'the attendee\'s firm');
  const msg = await claudeMessage(anthropic, {
    model: 'claude-sonnet-4-6', max_tokens: 700, temperature: 0.7,
    messages: [{ role: 'user', content: userContent }]
  }, 'reg_page');
  const raw = msg.content[0].text;
  return extractJsonObject(raw);
}

// ── TASK HANDLERS ─────────────────────────────────────────────────────────────

// ── Phase 3: Read approved calls from DB before hitting Fireflies API ────────
async function findApprovedCallsFromDB(email) {
  if (!email) return [];
  try {
    const r = await supabaseRequest(
      'GET',
      `/rest/v1/calls?status=eq.approved&order=date.desc&limit=20`,
      null,
      { 'Accept-Profile': 'public' }
    );
    if (r.status !== 200 || !Array.isArray(r.body)) return [];
    // Filter client-side: attendee email must match
    const emailLower = email.toLowerCase();
    const matched = r.body.filter(call => {
      let att = call.attendees || [];
      if (typeof att === 'string') { try { att = JSON.parse(att); } catch(e) { att = []; } }
      return att.some(a => (a.email || '').toLowerCase() === emailLower);
    });
    console.log(`[extract] DB approved calls for ${email}: ${matched.length} found`);
    return matched;
  } catch(e) {
    console.warn('[extract] findApprovedCallsFromDB error:', e.message);
    return [];
  }
}

// Convert a DB call row into the same shape handleExtract expects from Fireflies
function dbCallToTranscript(call) {
  let summary = call.summary || {};
  if (typeof summary === 'string') { try { summary = JSON.parse(summary); } catch(e) { summary = {}; } }
  return {
    id:         call.id,
    title:      call.title || '(untitled)',
    duration:   call.duration || 0,
    dateString: call.date ? new Date(call.date).toLocaleDateString('en-US') : '',
    summary
  };
}

async function handleExtract(task, job) {
  const email = job.prospect_email || '';
  const defaultDomain = job.prospect_website || email.split('@')[1];
  const contactInfo = {
    name:    job.prospect_name    || null,
    company: job.prospect_company || null,
    website: defaultDomain        || null
  };
  console.log(`[extract] Processing job ${job.id} for ${email}`);

  const existingBrief = job.extracted_data || null;
  const pick   = existingBrief && existingBrief._source;
  const pickId = pick ? (pick.id || pick.fireflies_transcript_id || null) : null;
  const repEmails = await getRepEmails();

  // The New Job flow already extracted this exact call (/api/extract-brief) and
  // the rep confirmed the result. Running Claude over it a second time cost
  // ~30s before Stage 2 could start, and its only effect was to refill fields
  // the rep had deliberately left empty — from a weaker read of the call.
  const prior = existingBrief && existingBrief._extracted;
  if (prior && pickId && prior.transcript_id === pickId) {
    const kept = { ...existingBrief };
    kept._meta = {
      transcript: {
        id: pickId, title: prior.title || null, date: prior.date || null, found: true,
        source: prior.source === 'zoom' ? 'live_zoom' : 'live_fireflies', count: 1,
        transcripts: [{ id: pickId, title: prior.title || '(untitled)', date: prior.date || null, duration: prior.duration || 0 }]
      },
      website: { domain: defaultDomain, title: prior.website_title || null, scraped: !!prior.website_scraped }
    };
    try {
      if (kept.icp) kept.icp = { ...kept.icp, _filter_validation: await validateExtractedFilters(kept.icp) };
    } catch (e) {
      console.warn('[extract] filter validation skipped:', e.message);
    }
    const keptCompany = kept.prospect?.company || contactInfo.company || defaultDomain;
    await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${job.id}`, {
      prospect_company: keptCompany,
      prospect_name:    kept.prospect?.contact_name || contactInfo.name || null,
      updated_at:       new Date().toISOString()
    });
    await updateJobExtractedData(job.id, kept);
    console.log(`[extract] Job ${job.id}: brief already extracted from ${pickId} in the New Job flow — kept as confirmed`);
    return { extracted: kept, transcriptFound: true, transcriptSource: kept._meta.transcript.source, websiteScraped: !!prior.website_scraped, company: keptCompany, reused: true };
  }

  // Step 1: transcript source. The call the rep (or Grokbot) picked wins — Zoom
  // or Fireflies — then approved DB calls, then a live Fireflies search. Every
  // call is read as its full speaker-labelled transcript, the same as the New
  // Job flow; Fireflies' summary alone describes the rep's pitch as much as the
  // prospect's business, and is too short to fill the brief.
  let transcripts = [];          // { id, title, duration, dateString, detail }
  let transcriptSource = 'none';

  if (pick && pick.source === 'zoom' && pick.id) {
    // Prefer the download URL stamped at creation (no extra scope); fall back to
    // re-fetching by uuid (needs list_recording_files scope) if it's missing.
    let zt = null;
    if (pick.zoom_transcript_url) {
      const vtt = await downloadZoomFile(pick.zoom_transcript_url);
      if (vtt) zt = { id: pick.id, title: pick.zoom_title || 'Zoom call', date: null, duration: 0, meeting_attendees: [], sentences: parseZoomVtt(vtt) };
    }
    if (!zt || !(zt.sentences || []).length) zt = await fetchZoomTranscriptDetail(pick.id);
    if (zt && (zt.sentences || []).length) {
      transcripts = [{
        id:         zt.id,
        title:      zt.title || 'Zoom call',
        duration:   zt.duration || 0,
        dateString: zt.date ? new Date(zt.date).toLocaleDateString('en-US') : '',
        detail:     { ...zt, summary: {} }
      }];
      transcriptSource = 'live_zoom';
      console.log(`[extract] Using rep-picked Zoom transcript ${pick.id} (${zt.sentences.length} lines)`);
    } else {
      console.warn(`[extract] Zoom transcript ${pick.id} unavailable — falling back to search`);
    }
  } else if (pickId) {
    const detail = await fetchTranscriptDetail(pickId);
    if (detail) {
      transcripts = [{ id: detail.id, title: detail.title, duration: detail.duration || 0, dateString: detail.dateString || '', detail }];
      transcriptSource = 'live_fireflies';
      console.log(`[extract] Using picked Fireflies transcript ${pickId} (${(detail.sentences || []).length} lines)`);
    } else {
      console.warn(`[extract] Picked Fireflies transcript ${pickId} unavailable — falling back to search`);
    }
  }

  if (!transcripts.length) {
    const dbApproved = await findApprovedCallsFromDB(email);
    if (dbApproved.length > 0) {
      transcripts = dbApproved.map(dbCallToTranscript);
      transcriptSource = 'db_approved';
      console.log(`[extract] Using ${transcripts.length} approved DB call(s) for ${email}`);
    } else {
      transcripts = await findFirefliesTranscripts(email);
      transcriptSource = transcripts.length > 0 ? 'live_fireflies' : 'none';
      console.log(`[extract] DB approved: 0 — falling back to live Fireflies (${transcripts.length} found)`);
    }
    // Search hits carry only metadata and the summary. Load the sentences for
    // the strongest match and up to two related calls; the rest stay summary-only.
    await Promise.all(transcripts.slice(0, 3).map(async t => {
      if (!t.detail && t.id) t.detail = await fetchTranscriptDetail(t.id);
    }));
  }

  const transcriptFound = transcripts.length > 0;

  // Step 2: Website
  const website = await scrapeWebsite(defaultDomain);

  // Step 3: Build extraction content. The first call gets the same budget the
  // New Job flow uses; related calls get a smaller labelled excerpt so a
  // follow-up can still inform the ICP without crowding out Call 1.
  const parts = [];

  transcripts.forEach((transcript, idx) => {
    const label = transcripts.length > 1 ? `CALL ${idx + 1} OF ${transcripts.length}` : 'CALL';
    const head  = `${label}: ${transcript.title} (${(transcript.duration || 0).toFixed(0)} min)`;
    if (transcript.detail && (transcript.detail.sentences || []).length) {
      const ctx = buildTranscriptContext(
        { ...transcript.detail, summary: transcript.detail.summary || transcript.summary || {} },
        repEmails,
        idx === 0 ? {} : { verbatimChars: 3000, summaryChars: 600 });
      console.log(`[extract] ${label}: ${ctx.verbatimChars} verbatim chars, labeled=${ctx.labeled} rep:${ctx.counts.rep} prospect:${ctx.counts.prospect}`);
      parts.push(`${head}\n\n${ctx.text}`);
      return;
    }
    const s = transcript.summary || {};
    parts.push([
      head,
      s.shorthand_bullet ? `DETAILED NOTES:\n${s.shorthand_bullet}` : '',
      s.overview         ? `METRICS OVERVIEW:\n${s.overview}` : '',
      s.short_summary    ? `SUMMARY:\n${s.short_summary}` : '',
      s.action_items     ? `ACTION ITEMS:\n${s.action_items}` : ''
    ].filter(Boolean).join('\n\n'));
  });

  if (website.bodyText || website.title) {
    parts.push([
      `WEBSITE (${defaultDomain}):`,
      website.title    ? `Title: ${website.title}` : '',
      website.metaDesc ? `Description: ${website.metaDesc}` : '',
      website.bodyText ? `Content:\n${website.bodyText}` : ''
    ].filter(Boolean).join('\n'));
  }
  // Always include domain-derived name as anchor for Claude
  const domainAnchor = defaultDomain.split('.')[0].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  parts.unshift(`DOMAIN: ${defaultDomain}\nDERIVED NAME FROM DOMAIN: ${domainAnchor}\n(Use this as the company name if a clearer branded name is not found in the content below)`);

  if (!parts.length) parts.push(`Prospect email: ${email}\nDomain: ${defaultDomain}`);

  // Step 4: Claude extraction (extractBriefFromTranscript is the only extractor defined)
  const extracted = await extractBriefFromTranscript(parts.join('\n\n---\n\n'), website.bodyText || '', contactInfo);

  // Company name cleanup: vague descriptions → use domain
  if (extracted.prospect) {
    const rawCompany = (extracted.prospect.company || '').trim();
    const isVague = rawCompany.split(/\s+/).length > 2 ||
                    /name not provided|not (given|stated|mentioned|found)|unknown|n\/a/i.test(rawCompany) ||
                    /^(a |the )?(boutique|management|project|consulting|advisory|professional|services?|company|firm|business|organization|agency)\b/i.test(rawCompany);
    if (isVague) {
      extracted.prospect.company = domainAnchor;
      console.log(`[extract] Company cleanup: "${rawCompany}" → "${domainAnchor}"`);
    }
  }

  // Embed transcript + website meta into extracted
  const firstT = transcripts[0] || null;
  extracted._meta = {
    transcript: firstT
      ? {
          id:          firstT.id,
          title:       firstT.title,
          date:        firstT.dateString,
          found:       true,
          source:      transcriptSource,
          count:       transcripts.length,
          // Full list of transcripts that fed this brief — surfaced in the Source
          // Intelligence panel so the rep can click through to Fireflies and verify.
          transcripts: transcripts.map(t => ({
            id:       t.id,
            title:    t.title || '(untitled)',
            date:     t.dateString || null,
            duration: t.duration || 0
          }))
        }
      : { found: false, source: 'none' },
    website: { domain: defaultDomain, title: website.title, scraped: !!(website.bodyText) }
  };

  // Validate the AI-extracted Apollo filters against Apollo's real taxonomy
  // BEFORE merging. Operating on the fresh extracted.icp (not merged) means
  // mergeBrief's "existing non-empty array wins" rule still preserves any
  // rep-curated titles/locations on re-extraction. Snaps recognized titles +
  // locations to canonical names and records which values Apollo didn't index so
  // the editor can badge them. Best-effort — any failure leaves the raw titles
  // intact and never blocks extraction. Free (no AI, no Apollo credits).
  try {
    if (extracted?.icp) {
      const validation = await validateExtractedFilters(extracted.icp);
      extracted.icp._filter_validation = validation;
      console.log('[extract] filter validation', JSON.stringify(validation));
    }
  } catch (e) {
    console.warn('[extract] filter validation skipped:', e.message);
  }

  // Merge the fresh extraction into the rep-confirmed brief so Step 2 edits
  // survive the worker pass. Without this, a Claude rerun that returns null
  // for contact_title / offer_description / ICP / metrics / etc. silently
  // clobbers values the rep just confirmed (B6 fix — Prospect Infos was
  // showing blank Contact title because this re-extract overwrote it).
  const merged        = mergeBrief(existingBrief, extracted);

  // Update prospect_company on the job row. Use merged values so the row
  // mirrors what's in the brief (and what the rep saw).
  const company = merged.prospect?.company || contactInfo.company || defaultDomain;
  await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${job.id}`, {
    prospect_company: company,
    prospect_name:    merged.prospect?.contact_name || contactInfo.name || null,
    updated_at:       new Date().toISOString()
  });
  await updateJobExtractedData(job.id, merged);

  return { extracted: merged, transcriptFound, transcriptSource, websiteScraped: !!(website.bodyText), company };
}

async function handleProspectResearch(task, job) {
  const linkedinUrl = job.prospect_linkedin_url;
  console.log(`[prospect_research] ${linkedinUrl ? 'Scraping ' + linkedinUrl : 'No LinkedIn URL — completing with null'}`);

  if (!linkedinUrl) {
    await updateJobResearchData(job.id, { host: { name: null, title: null, bio: null, headshot_url: null, linkedin_url: null }, scraped: false });
    return { host: null, scraped: false };
  }

  try {
    // LinkedIn profile via Apify — harvestapi/linkedin-profile-scraper (LpVuK3Zozwuipa5bp)
    // Confirmed working: input key is 'urls' (not 'profileUrls')
    // Output schema: firstName, lastName, headline, about, profilePicture/photo
    const items = await runApifyActor('LpVuK3Zozwuipa5bp', {
      urls: [linkedinUrl]
    }, 90000);

    const profile = items?.[0];
    if (!profile) {
      console.warn('[prospect_research] Apify returned no profile');
      await updateJobResearchData(job.id, { host: { name: null, title: null, bio: null, headshot_url: null, linkedin_url: linkedinUrl }, scraped: false });
      return { host: null, scraped: false };
    }

    // Normalise field names — harvestapi uses firstName + lastName (no combined fullName)
    const fullName = (profile.firstName && profile.lastName)
      ? `${profile.firstName} ${profile.lastName}`.trim()
      : (profile.fullName || profile.name || null);
    const headline = profile.headline || profile.title || null;
    const photo    = profile.profilePicture || profile.photo || profile.photoUrl || null;
    const summary  = profile.about || profile.summary || '';

    if (!fullName) {
      console.warn('[prospect_research] Apify profile missing name:', JSON.stringify(profile).slice(0,200));
      await updateJobResearchData(job.id, { host: { name: null, title: null, bio: null, headshot_url: null, linkedin_url: linkedinUrl }, scraped: false });
      return { host: null, scraped: false };
    }

    // Use Claude Haiku to write a short professional bio
    let bio = null;
    if (headline) {
      const anthropic = makeAnthropic();
      const msg = await claudeMessage(anthropic, {
        model: 'claude-sonnet-4-6', max_tokens: 300, temperature: 0,
        system: 'You are writing a short professional bio for a webinar host. Write in third person. 2–3 sentences maximum. Confident and credible tone. Focus on their expertise and who they help. Do not mention the webinar.',
        messages: [{ role: 'user', content: `Write a short host bio from this LinkedIn data:\n\nName: ${fullName}\nHeadline: ${headline}\nSummary: ${summary}\n\nReturn only the bio text. No labels, no markdown.` }]
      }, 'prospect_research');
      bio = msg.content[0].text.trim();
    }

    const researchData = {
      host: {
        name:         fullName,
        title:        headline || null,
        bio,
        headshot_url: photo || null,
        linkedin_url: linkedinUrl
      },
      scraped: true
    };
    await updateJobResearchData(job.id, researchData);
    console.log(`[prospect_research] Done via Apify: name=${fullName}, headshot=${!!photo}, bio=${!!bio}`);
    return researchData;
  } catch(e) {
    console.warn('[prospect_research] Apify failed:', e.message);
    await updateJobResearchData(job.id, { host: { name: null, title: null, bio: null, headshot_url: null, linkedin_url: linkedinUrl }, scraped: false });
    return { host: null, scraped: false };
  }
}

// ── Image-based color extraction — extract dominant colors from an image URL ──
async function extractColorsFromImage(imageUrl) {
  try {
    const response = await fetch(imageUrl, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return [];
    const buffer = Buffer.from(await response.arrayBuffer());
    // Composite over white for transparent PNGs/SVGs so transparent pixels
    // don't all collapse to "near black" and dominate the dominant-color
    // count (logos on transparent bg were producing #001xxx noise otherwise).
    // Drop alpha after compositing — downstream loop assumes 3 channels.
    const { data } = await sharp(buffer)
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .resize(50, 50, { fit: 'cover' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Count quantized color frequencies. floor() keeps each channel in
    // [0, 240] so the resulting hex is always exactly 6 chars — round()
    // could produce 256 → toString(16) "100" → 9-char malformed hex that
    // every downstream isValidColor check rejects.
    const colorCounts = {};
    for (let i = 0; i < data.length; i += 3) {
      const r = Math.floor(data[i] / 16) * 16;
      const g = Math.floor(data[i+1] / 16) * 16;
      const b = Math.floor(data[i+2] / 16) * 16;
      const hex = `#${r.toString(16).padStart(2,'0')}${g.toString(16).padStart(2,'0')}${b.toString(16).padStart(2,'0')}`;
      colorCounts[hex] = (colorCounts[hex] || 0) + 1;
    }

    // Filter out near-white, near-black, near-gray
    const isNearNeutral = (hex) => {
      const r = parseInt(hex.slice(1,3), 16);
      const g = parseInt(hex.slice(3,5), 16);
      const b = parseInt(hex.slice(5,7), 16);
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const saturation = max === 0 ? 0 : (max - min) / max;
      if (saturation < 0.15 && (max > 200 || max < 50)) return true; // near white/black/gray
      return false;
    };

    return Object.entries(colorCounts)
      .sort((a, b) => b[1] - a[1])
      .filter(([hex]) => !isNearNeutral(hex))
      .slice(0, 3)
      .map(([hex]) => hex);
  } catch(e) {
    console.warn('[extractColorsFromImage] error:', e.message);
    return [];
  }
}

async function handleBrandScrape(task, job) {
  const website = job.prospect_website;
  console.log(`[brand_scrape] ${website ? 'Scraping ' + website : 'No website — completing with null'}`);

  const nullOutput = { logo_url: null, favicon_url: null, primary_color: null, secondary_color: null, accent_color: null, all_colors: [], tagline: null, company_name: null, website_summary: null, font_family: null, images: [], scraped: false, source: 'none' };

  if (!website) {
    await updateJobBrandData(job.id, nullOutput);
    return nullOutput;
  }

  const domain = website.replace(/^https?:\/\//, '').replace(/\/$/, '');

  // Use existing scrapeWebsite() — already runs Jina + raw HTML in parallel, no extra cost
  let scraped = { html: '', bodyText: '', title: '', metaDesc: '' };
  try { scraped = await scrapeWebsite(domain); }
  catch(e) { console.warn('[brand_scrape] scrapeWebsite failed:', e.message); }

  const html     = scraped.html     || '';
  const bodyText = scraped.bodyText || '';

  if (!html && !bodyText) {
    await updateJobBrandData(job.id, { ...nullOutput, scraped: false });
    return nullOutput;
  }

  // ── 1. LOGO: 4-path waterfall ────────────────────────────────────────────────
  const resolveUrl = (src) => {
    if (!src) return null;
    src = src.split(' ')[0].trim();
    if (src.startsWith('http')) return src;
    if (src.startsWith('//'))   return 'https:' + src;
    if (src.startsWith('/'))    return `https://${domain}${src}`;
    return `https://${domain}/${src}`;
  };

  let logoUrl = null;

  // Path 1 — Explicit "logo" intent in HTML: <img> / <source> tags with the word
  // "logo" in src / alt / class / id. Demoted from old Path 2 because og:image
  // is unreliable as a logo source (many sites use it for hero banners or
  // lead-magnet covers — e.g. 4fp.co serves a 1200×630 "Devoted Client
  // Attraction Method" banner via og:image, which is wrong for a brand mark).
  const logoPatterns = [
    /<img[^>]+(?:class|id|alt)=["'][^"']*logo[^"']*["'][^>]+src=["']([^"']+)["']/i,
    /<img[^>]+src=["']([^"']+)["'][^>]+(?:class|id|alt)=["'][^"']*logo[^"']*["']/i,
    /<img[^>]+src=["']([^"']*logo[^"'"]*)["']/i,
    /<source[^>]+srcset=["']([^"']*logo[^"'"]+\.(?:png|svg|webp|jpg)[^"' ]*)["' ]/i,
  ];
  for (const p of logoPatterns) {
    const m = html.match(p);
    if (m?.[1]) { logoUrl = resolveUrl(m[1]); break; }
  }

  // Path 2 — High-res square icons (Apple touch icon / sized rel=icon). These
  // are explicitly designed to be square brand marks at avatar-friendly sizes.
  if (!logoUrl) {
    const iconMatch =
      html.match(/<link[^>]+rel=["']apple-touch-icon(?:-precomposed)?["'][^>]+href=["']([^"']+)["']/i) ||
      html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']apple-touch-icon(?:-precomposed)?["']/i) ||
      html.match(/<link[^>]+rel=["']icon["'][^>]+sizes=["'](?:192|180|128|96|64)x\d+["'][^>]+href=["']([^"']+)["']/i);
    if (iconMatch?.[1]) logoUrl = resolveUrl(iconMatch[1]);
  }

  // Path 3 — og:image. Demoted because it's often a wide marketing banner, not
  // a brand mark. Still useful when the site has no proper logo markup.
  const ogImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
                  html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1];
  if (!logoUrl && ogImage) logoUrl = resolveUrl(ogImage);

  // Path 4 — Google Favicon CDN. Last resort, guaranteed to return something,
  // always square. Also stored separately as `favicon_url` so callers that
  // specifically want a square brand mark for an avatar can prefer that field.
  const faviconUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=256`;
  if (!logoUrl) logoUrl = faviconUrl;

  // ── 2. COLORS: 4-path waterfall ──────────────────────────────────────────────
  const isValidColor = (c) => {
    if (!c || !/^#[0-9a-fA-F]{3,8}$/.test(c)) return false;
    // Normalize 3-char hex to 6-char
    let hex = c.replace('#','');
    if (hex.length === 3) hex = hex[0]+hex[0]+hex[1]+hex[1]+hex[2]+hex[2];
    if (hex.length < 6) return false;
    // 8-char hex with alpha — reject fully transparent (alpha=00). Webflow
    // stylesheets are full of `#xxxxxx00` overlay colors that pass the rgb
    // checks below but are invisible in render, so they shouldn't count
    // toward the brand palette.
    if (hex.length === 8 && parseInt(hex.substr(6,2), 16) === 0) return false;
    const r = parseInt(hex.substr(0,2), 16), g = parseInt(hex.substr(2,2), 16), b = parseInt(hex.substr(4,2), 16);
    // Filter near-white (luminance > 0.92) and near-black (luminance < 0.08)
    const lum = (0.299*r + 0.587*g + 0.114*b) / 255;
    if (lum > 0.92 || lum < 0.08) return false;
    // Filter grays with no saturation
    const max = Math.max(r,g,b), min = Math.min(r,g,b);
    if ((max - min) < 20) return false;
    return true;
  };
  const allColors = [];
  let primaryColor = null, secondaryColor = null, accentColor = null;

  // Path 1: theme-color meta
  const themeColor =
    html.match(/<meta[^>]+name=["']theme-color["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']theme-color["']/i)?.[1];
  if (isValidColor(themeColor)) { primaryColor = themeColor; allColors.push(themeColor); }

  // Path 2: CSS variables in inline <style> blocks
  const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
  const parseCssColors = (css) => ({
    primary:   [...css.matchAll(/--(?:primary|brand-primary|color-primary|theme-primary|main-color|key-color|color-brand)\s*:\s*(#[0-9a-fA-F]{3,8})/gi)].map(m=>m[1]).filter(isValidColor),
    secondary: [...css.matchAll(/--(?:secondary|brand-secondary|color-secondary|theme-secondary)\s*:\s*(#[0-9a-fA-F]{3,8})/gi)].map(m=>m[1]).filter(isValidColor),
    accent:    [...css.matchAll(/--(?:accent|highlight|cta|button-color|action|color-cta|link-color)\s*:\s*(#[0-9a-fA-F]{3,8})/gi)].map(m=>m[1]).filter(isValidColor),
  });
  const inline = parseCssColors(styleBlocks);
  if (!primaryColor   && inline.primary[0])   { primaryColor   = inline.primary[0];   allColors.push(primaryColor); }
  if (!secondaryColor && inline.secondary[0]) { secondaryColor = inline.secondary[0]; allColors.push(secondaryColor); }
  if (!accentColor    && inline.accent[0])    { accentColor    = inline.accent[0];    allColors.push(accentColor); }

  // Path 3: Fetch linked CSS files — KEY FIX for Wix/Webflow/Squarespace
  // Modern builders load all CSS variables from external .css files, never inline.
  let externalCss = '';
  {
    const cssLinks = [...html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+\.css[^"']*)["']/gi)]
      .map(m => m[1])
      .map(h => h.startsWith('http') ? h : h.startsWith('//') ? 'https:'+h : `https://${domain}${h.startsWith('/')?h:'/'+h}`)
      .slice(0, 3);
    if (cssLinks.length) {
      const cssTexts = await Promise.all(cssLinks.map(async url => {
        try { const r = await fetch(url, {signal:AbortSignal.timeout(3000)}); return r.ok ? await r.text() : ''; }
        catch { return ''; }
      }));
      externalCss = cssTexts.join('\n');
      const ext = parseCssColors(externalCss);
      if (!primaryColor   && ext.primary[0])   { primaryColor   = ext.primary[0];   allColors.push(primaryColor); }
      if (!secondaryColor && ext.secondary[0]) { secondaryColor = ext.secondary[0]; allColors.push(secondaryColor); }
      if (!accentColor    && ext.accent[0])    { accentColor    = ext.accent[0];    allColors.push(accentColor); }
      console.log(`[brand_scrape] CSS files: ${cssLinks.length} checked, primary=${primaryColor || 'none'}`);
    }
  }

  // Path 4: Pixel-extract from the brand mark — runs BEFORE the CSS frequency
  // scan because Webflow / Wix / Squarespace stylesheets are saturated with
  // framework default colors (Webflow's `#3898ec` link blue alone appears
  // hundreds of times in their shared CSS) that would otherwise out-rank
  // the actual brand mark. We try the resolved logo first, then the Google
  // Favicon CDN as a fallback — many sites ship a "white" variant logo for
  // dark-background use, so the logo image itself is colorless even though
  // the favicon carries the real brand color.
  {
    const imageSources = [];
    if (logoUrl && !logoUrl.startsWith('https://www.google.com/s2/favicons')) imageSources.push(['logo', logoUrl]);
    if (faviconUrl) imageSources.push(['favicon', faviconUrl]);
    for (const [label, src] of imageSources) {
      if (primaryColor && secondaryColor && accentColor) break;
      try {
        const imgColors = await extractColorsFromImage(src);
        if (!imgColors.length) { console.log(`[brand_scrape] ${label} pixel extraction: no usable colors`); continue; }
        if (!primaryColor   && imgColors[0]) { primaryColor   = imgColors[0]; allColors.push(imgColors[0]); }
        if (!secondaryColor && imgColors[1]) { secondaryColor = imgColors[1]; allColors.push(imgColors[1]); }
        if (!accentColor    && imgColors[2]) { accentColor    = imgColors[2]; allColors.push(imgColors[2]); }
        console.log(`[brand_scrape] ${label} pixel extraction: ${imgColors.length} colors -> ${imgColors.slice(0,3).join(', ')}`);
      } catch(e) { console.warn(`[brand_scrape] ${label} pixel extraction failed:`, e.message); }
    }
  }

  // Path 5: Background colors from inline style attributes (cheap fallback)
  if (!primaryColor) {
    const bgMatches = [...html.matchAll(/background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})/gi)].map(m=>m[1]).filter(isValidColor);
    if (bgMatches[0]) { primaryColor = bgMatches[0]; allColors.push(bgMatches[0]); }
  }

  // Path 6: Frequency scan across ALL CSS we already have (inline + external).
  // Fills any slot still empty after logo extraction. Bucketed by hue so navy
  // variants don't crowd out the secondary/accent slot.
  if (!primaryColor || !secondaryColor || !accentColor) {
    const cssCorpus = styleBlocks + '\n' + externalCss + '\n' + html;
    const rgbToHex  = (r,g,b) => '#' + [r,g,b].map(n => Math.max(0, Math.min(255, n)).toString(16).padStart(2,'0')).join('');
    const counts    = new Map();
    const bump      = (hex) => { if (!isValidColor(hex)) return; const k = hex.toLowerCase(); counts.set(k, (counts.get(k) || 0) + 1); };
    for (const m of cssCorpus.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) bump(m[0]);
    for (const m of cssCorpus.matchAll(/rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/gi)) bump(rgbToHex(+m[1], +m[2], +m[3]));
    // Normalize keys so 3-char hexes cluster with their 6-char equivalents.
    const normHex = (a) => { let h = a.slice(1); if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2]; return '#' + h.slice(0,6); };
    const hexDist = (a,b) => {
      const aa = normHex(a), bb = normHex(b);
      const ar = parseInt(aa.slice(1,3),16), ag = parseInt(aa.slice(3,5),16), ab = parseInt(aa.slice(5,7),16);
      const br = parseInt(bb.slice(1,3),16), bg = parseInt(bb.slice(3,5),16), bb2 = parseInt(bb.slice(5,7),16);
      return Math.max(Math.abs(ar-br), Math.abs(ag-bg), Math.abs(ab-bb2));
    };
    // De-duplicate so colors already pinned by logo extraction don't get
    // re-assigned by the frequency scan (e.g. logo green ends up in primary,
    // frequency would also try to put it in secondary if the same hue is in CSS).
    const pinned = [primaryColor, secondaryColor, accentColor].filter(Boolean);
    const ranked = [...counts.entries()].sort((a,b) => b[1] - a[1]).map(([h]) => h);
    const distinct = pinned.slice();
    for (const h of ranked) {
      if (distinct.every(d => hexDist(d, h) >= 32)) distinct.push(h);
      if (distinct.length >= 6) break;
    }
    // distinct now contains pinned-first, then frequency-scan fills.
    const fillers = distinct.slice(pinned.length);
    if (!primaryColor   && fillers[0]) { primaryColor   = fillers[0]; allColors.push(fillers[0]); fillers.shift(); }
    if (!secondaryColor && fillers[0]) { secondaryColor = fillers[0]; allColors.push(fillers[0]); fillers.shift(); }
    if (!accentColor    && fillers[0]) { accentColor    = fillers[0]; allColors.push(fillers[0]); fillers.shift(); }
    console.log(`[brand_scrape] CSS frequency scan: ${counts.size} unique colors, fillers used = ${distinct.slice(pinned.length).slice(0,3).join(', ') || 'none'}`);
  }

  // Path 7: og:image pixel extraction — last resort, often a hero banner.
  if (!primaryColor || !secondaryColor || !accentColor) {
    const imgUrl = ogImage ? resolveUrl(ogImage) : null;
    if (imgUrl) {
      try {
        const imgColors = await extractColorsFromImage(imgUrl);
        if (!primaryColor   && imgColors[0]) { primaryColor   = imgColors[0]; allColors.push(imgColors[0]); }
        if (!secondaryColor && imgColors[1]) { secondaryColor = imgColors[1]; allColors.push(imgColors[1]); }
        if (!accentColor    && imgColors[2]) { accentColor    = imgColors[2]; allColors.push(imgColors[2]); }
        console.log(`[brand_scrape] og:image pixel extraction: ${imgColors.length} colors`);
      } catch(e) { console.warn('[brand_scrape] og:image pixel extraction failed:', e.message); }
    }
  }

  // ── 3. IMAGE COLLECTION (max 8, typed: hero / team / general) ────────────────
  const images = [];
  const skipImg  = /icon|flag|avatar|pixel|tracking|analytics|sprite|arrow|chevron|placeholder|spacer|blank/i;
  const heroImg  = /hero|banner|header|main|cover|background|bg-|slide/i;
  const teamImg  = /team|people|staff|about|office|founder|headshot|portrait/i;
  const seenImgs = new Set();

  const addImage = (url, alt = '') => {
    if (!url || !url.startsWith('http') || seenImgs.has(url) || skipImg.test(url)) return;
    seenImgs.add(url);
    const sig = (url + ' ' + alt).toLowerCase();
    images.push({ url, alt: alt.slice(0, 100), type: heroImg.test(sig) ? 'hero' : teamImg.test(sig) ? 'team' : 'general' });
  };

  // og:image and twitter:image (highest quality — curated by site owner)
  [...html.matchAll(/<meta[^>]+(?:property=["']og:image["']|name=["']twitter:image["'])[^>]+content=["']([^"']+)["']/gi)]
    .forEach(m => addImage(m[1]));

  // Large or meaningfully-alt'd <img> tags
  [...html.matchAll(/<img([^>]+)>/gi)].forEach(m => {
    if (images.length >= 8) return;
    const attrs = m[1];
    const src = attrs.match(/src=["']([^"']+)["']/i)?.[1];
    const alt = attrs.match(/alt=["']([^"']*)["']/i)?.[1] || '';
    const w   = parseInt(attrs.match(/width=["']?(\d+)/i)?.[1]  || '0');
    const h   = parseInt(attrs.match(/height=["']?(\d+)/i)?.[1] || '0');
    if (!src) return;
    const resolved = resolveUrl(src);
    if (resolved && (w >= 200 || h >= 150 || alt.length >= 5) && !skipImg.test(resolved)) addImage(resolved, alt);
  });

  // ── 4. METADATA + WEBSITE SUMMARY ────────────────────────────────────────────
  const tagline = scraped.metaDesc?.slice(0, 200) ||
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']{10,})["']/i)?.[1]?.slice(0, 200) || null;

  const siteName    = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
                      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i)?.[1];
  const titleTag    = scraped.title?.split(/[|\-\u2013\u2014]/)[0]?.trim();
  const companyName = siteName || titleTag || job.prospect_company || null;

  // website_summary: first 600 chars of Jina-rendered text — shown in Source Intelligence panel
  const websiteSummary = bodyText.slice(0, 600) || null;

  // ── 5. FONT FAMILY: 3-path waterfall (CSS variables → body declaration → Google Fonts link) ──
  // Captured as a comma-separated value safe to drop into a `font-family:` declaration.
  const cleanFontValue = (raw) => {
    if (!raw) return null;
    let v = raw.trim().replace(/[;{}]/g, '').replace(/\s+/g, ' ').trim();
    if (v.length > 120) v = v.slice(0, 120);
    return v.length >= 3 ? v : null;
  };
  let fontFamily = null;

  // Path 1: CSS variables in inline <style> blocks or external CSS we already fetched
  const fontVarPattern = /--(?:font-primary|font-family|font-heading|font-body|brand-font|font-sans|font-display|font-base)\s*:\s*([^;\n}]+)/i;
  const fontVarMatch = styleBlocks.match(fontVarPattern);
  if (fontVarMatch?.[1]) fontFamily = cleanFontValue(fontVarMatch[1]);

  // Path 2: body / html { font-family: ... } declaration
  if (!fontFamily) {
    const bodyFontMatch = styleBlocks.match(/(?:^|[\s,{])(?:body|html|:root)[^{]*\{[^}]*font-family\s*:\s*([^;}]+)/i);
    if (bodyFontMatch?.[1]) fontFamily = cleanFontValue(bodyFontMatch[1]);
  }

  // Path 3: Google Fonts <link> — pull the family name from the URL
  if (!fontFamily) {
    const gfontMatch = html.match(/<link[^>]+href=["']https?:\/\/fonts\.googleapis\.com\/css2?\?[^"']*family=([^&"':]+)/i);
    if (gfontMatch?.[1]) {
      const family = decodeURIComponent(gfontMatch[1]).replace(/\+/g, ' ').split(/[:,]/)[0].trim();
      if (family) fontFamily = cleanFontValue(`'${family}', sans-serif`);
    }
  }

  const brandData = {
    scraped:          true,
    source:           'html',
    domain:           domain,           // raw domain scraped (e.g. xeleratio.com)
    company_name:     companyName,
    tagline:          tagline?.trim() || null,
    website_summary:  websiteSummary,
    logo_url:         logoUrl,
    favicon_url:      faviconUrl,
    primary_color:    primaryColor,
    secondary_color:  secondaryColor,
    accent_color:     accentColor,
    all_colors:       [...new Set(allColors)].filter(isValidColor).slice(0, 6),
    font_family:      fontFamily,
    images:           images.slice(0, 8),
  };

  await updateJobBrandData(job.id, brandData);
  console.log(`[brand_scrape] Done: logo=${!!logoUrl}, color=${primaryColor||'none'}, font=${fontFamily||'none'}, images=${images.length}, summary=${websiteSummary?.length||0}chars`);
  return brandData;
}

async function handleLeadList(task, job) {
  // Brief is stored in extracted_data — confirmed by rep before job was created
  const brief = job.extracted_data || {};
  const icp   = normalizeIcpTitles(brief.icp || {});

  // Pass the full ICP — do NOT reconstruct a subset. apollo_geography, apollo_employee_ranges,
  // apollo_keyword, person_seniorities are all needed by fetchLeadsFromApollo.
  console.log('[lead_list] ICP from brief:', JSON.stringify(icp));

  // ── B2C short-circuit ─────────────────────────────────────────────────────
  // Apollo is a B2B contact database. If the prospect's target audience is consumers
  // (homeowners, residents, end-users), no amount of filter relaxation produces leads.
  // Detect via explicit flag from extractor, OR via heuristic on titles.
  const B2C_TITLE_TOKENS = /\b(homeowner|home\s?owner|resident|tenant|consumer|customer|end[-\s]?user|buyer|individual|prospect)\b/i;
  const titleLooksB2C = Array.isArray(icp.apollo_titles) &&
    icp.apollo_titles.length > 0 &&
    icp.apollo_titles.every(t => B2C_TITLE_TOKENS.test(String(t || '')));
  const isB2C = icp.target_audience_type === 'b2c' || titleLooksB2C;
  if (isB2C) {
    const msg = 'Target audience is consumers (B2C). Apollo is a B2B contact database — manual list or alternate data source needed.';
    console.warn('[lead_list] B2C target detected — routing to needs_input:', msg);
    if (task?.id) await needsInputTask(task.id, msg);
    return null; // signal needs_input — worker will not mark completed
  }

  // Ready-now research keywords widen the keyword filter (lead_list waits for
  // tam_estimate, so the research is here when the job used that method).
  const { icp: searchIcp, info: researchFilters } =
    researchLeadFilters(icp, await getJobTamResearch(job.id), brief);
  if (researchFilters.applied) {
    console.log(`[lead_list] +${researchFilters.keywords_added.length} research keywords from ${researchFilters.industries.length} ready-now industries`);
  }

  const result = await fetchLeadsFromApollo(searchIcp);
  const rawLeads = result?.leads || [];

  // Build the apollo_id → enriched_lead cache from previous jobs for this same
  // prospect_email. Cache hits skip the people/match Apollo call (1 credit
  // each). Brand-new prospects produce an empty cache → identical behavior to
  // before this change.
  const enrichmentCache = await getCachedApolloEnrichments(job.prospect_email, job.id);
  if (enrichmentCache.size) {
    console.log(`[lead_list] Apollo enrichment cache: ${enrichmentCache.size} leads from prior jobs for ${job.prospect_email}`);
  }
  // Dedup + size fallback + people-match — shared finalizer so handleLeadList
  // (worker) and rerun-apollo produce identical output. People-match runs for
  // every lead with an apollo_id at this step, so reps see real names + emails
  // immediately instead of obfuscated stubs (~25 enrichment credits per job,
  // minus any cache hits from previous jobs for the same prospect).
  // finalPayload.person_titles is what Apollo actually searched — relaxation can
  // rewrite the title list, and a translator-built apollo_payload replaces
  // icp.apollo_titles entirely — so it, not the ICP field, drives the even split.
  // The ternary is load-bearing: `undefined` means "caller doesn't know, use
  // icp.apollo_titles", `[]` means "the search genuinely ran without titles —
  // do not balance by titles Apollo never queried."
  const { leads, sizeFallback, titleMix } = await finalizeLeadList(
    rawLeads, searchIcp, enrichmentCache, null,
    result?.finalPayload ? (result.finalPayload.person_titles || []) : undefined);
  console.log(`[lead_list] Dedup: ${rawLeads.length} → ${leads.length} unique-company leads (size fallback: ${sizeFallback || 'none'})`);

  // fetchLeadsFromApollo returns { total }; legacy callers used { totalAvailable }
  const tam    = result?.total ?? result?.totalAvailable ?? 0;
  // Lloyd's rep-proof outreach formula (shared helper — see computeRecommendedOutreach).
  // Note: since the tam_estimate task now owns the headline TAM, this lead_list
  // total/outreach is the fallback the portal uses only when tam_estimate is
  // absent/failed (see portal read precedence in mockup-portal.html).
  const recommendedOutreach = computeRecommendedOutreach(tam);
  const uniqueCompanies = result?.uniqueCompanies ?? null;
  console.log(`[lead_list] Apollo returned ${leads.length} classified leads (${uniqueCompanies ?? '?'} unique cos), TAM: ${tam}, Outreach: ${recommendedOutreach}/mo`);
  // Explain a thin/degenerate result to the rep instead of a silent short list.
  const leadWarning = buildLeadWarning({ leads, total: tam, uniqueCompanies, icp });
  if (leadWarning && leadWarning.level !== 'info') {
    await createNotification({
      type:  'apollo_warning',
      title: leadWarning.level === 'error' ? 'Lead query too narrow' : `Low leads: only ${leads.length} found`,
      body:  leadWarning.message,
      jobId: task?.job_id || null
    });
  }
  return {
    leads,
    total: tam,
    adjacent_total: result?.adjacent_total ?? null,    // industry-keyword-stripped TAM, surfaced in the UI as "Adjacent"
    recommendedOutreach,
    uniqueCompanies,
    lead_warning: leadWarning,
    title_mix: titleMix,                               // achieved split across the rep's titles
    tamSource: 'apollo_api_live',
    research_filters: researchFilters,                 // keywords added from the TAM research (spec tam_research §13)
    apollo_diagnostics: {
      wasRelaxed: result?.wasRelaxed || false,
      relaxationLog: result?.relaxationLog || [],
      finalPayload: result?.finalPayload || {},
      uniqueCompanies,
      lead_warning: leadWarning,
      title_mix: titleMix,
      adjacent_total: result?.adjacent_total ?? null,
      research_filters: researchFilters
    }
  };
}

// ── tam_estimate task ─────────────────────────────────────────────────────────
// Produces the headline TAM, decoupled from the narrow Apollo lead search.
// Approach ("LLM-broadened Apollo", grounded): Claude reads the ICP and proposes
// several BROAD-but-valid Apollo search slices; we probe each for its real
// total_entries; the TAM is derived from the largest deduped real count (never a
// summed/invented number). See specs/tam_estimate.md.
const TAM_PLANNER_SYSTEM = `You are a fast B2B TAM query planner for a lead-generation sales demo.
You are given an ICP (ideal customer profile) already normalized into Apollo.io search fields, and a list of ADJACENT INDUSTRIES (real Apollo industry values near the buyer's industry).
The current system undercounts the market ~10-20x because it queries ONE narrow set of exact job titles WITH a single narrow industry.
Your job: propose 4-6 BROAD but believable Apollo "slices" that capture the real addressable market, plus one narrow "floor" slice that mirrors the exact-titles query.

BROADENING STRATEGY — broaden the ROLE, keep the market:
1. WIDEN THE TITLES aggressively — this is your main lever. Include the seed titles PLUS every adjacent decision-maker title (the same function under different names, and neighbouring functions who also buy). A large union of real titles is the most reliable broadener. Aim for 12-20 titles on the broad slices.
2. KEEP THE INDUSTRY, but broaden it to the ADJACENT INDUSTRIES provided (do NOT drop the industry entirely, and do NOT keep only the single seed industry). Put the adjacent industries in q_organization_keyword_tags on the broad slices. This keeps the TAM to "their kind of client".
3. Keep geography and company size as given (wide).

VALID FIELDS ONLY (anything else is ignored or returns 0):
- person_titles: array of real job titles (2-4 words each).
- person_seniorities: array. VALID VALUES ONLY: owner, founder, c_suite, partner, vp, head, director, manager, senior, entry, intern.
- person_department_or_subdepartments: array. VALID VALUES ONLY (exact snake_case): c_suite, product_management, engineering_technical, design, education, finance, human_resources, information_technology, legal, marketing, medical_health, operations, sales, consulting, business_development, support, administrative, accounting, arts_and_design, entrepreneurship, media_communications. There is NO "learning_and_development" department in Apollo — map L&D / training / talent to human_resources. If unsure, OMIT department and use a wide title union instead.
- organization_locations: array of country/region names.
- organization_num_employees_ranges: array of codes like "51,200","201,500","1001,10000".
- q_organization_keyword_tags: array of industry values — USE THE PROVIDED ADJACENT INDUSTRIES on the broad slices.
- revenue_range: {min,max} in USD, or omit.

HARD RULES:
- Every slice MUST contain person_titles OR person_department_or_subdepartments (or both). NEVER a slice with only person_seniorities — that matches millions of people and is not believable.
- When you use person_department_or_subdepartments, pair it with person_seniorities to keep it to decision-makers.
- Include exactly ONE slice labelled as the narrow exact-titles floor (seed titles + the single seed industry) — this anchors the baseline.
- Every OTHER (broad) slice keeps an industry filter set to the ADJACENT INDUSTRIES provided.
- Do NOT invent numbers. Prefer broad+believable over precise.
- union_uplift: a small multiplier between 1.0 and 1.3 approximating the true cross-slice union beyond the single largest slice. Use 1.0 if unsure.

Return ONLY this JSON (no prose, no markdown fences):
{
  "slices": [
    { "label": "Exact titles (narrow floor)", "payload": { "person_titles": ["..."], "q_organization_keyword_tags": ["<seed industry only>"], "organization_locations": ["..."], "organization_num_employees_ranges": ["..."] } },
    { "label": "Wide title union, adjacent industries", "payload": { "person_titles": ["...12-20 titles..."], "q_organization_keyword_tags": ["<adjacent industries>"], "organization_locations": ["..."], "organization_num_employees_ranges": ["..."] } },
    { "label": "Function + seniority, adjacent industries", "payload": { "person_seniorities": ["vp","head","director"], "person_department_or_subdepartments": ["human_resources"], "q_organization_keyword_tags": ["<adjacent industries>"], "organization_locations": ["..."], "organization_num_employees_ranges": ["..."] } }
  ],
  "confidence": 1-10,
  "reasoning": "one sentence",
  "union_uplift": 1.0
}`;

// Pure-LLM TAM: Claude estimates the market size from its own knowledge, WITHOUT
// any Apollo probing (the rep opts into this per job). It is an educated estimate,
// NOT a real database count — surfaced with an "Estimated" badge. Apollo is still
// used elsewhere for the 25 sample leads. Adapted from Alex's validated "TAM PROMT".
const TAM_PURE_SYSTEM = `You are a fast B2B TAM (Total Addressable Market) estimator for a lead-generation sales demo.
Given an ICP (ideal customer profile), estimate the TOTAL number of matching decision-making PEOPLE reachable — the BROAD addressable market (what they COULD target), NOT just the narrow seed niche. The point of this estimate is to capture the full market that an exact-filter database search under-counts.
BROADEN deliberately (this is the whole value of the estimate):
- Titles: count every variant of the seed role AND adjacent buying roles under different names (e.g. for L&D: VP/Director/Head of Learning, Talent Development, Organizational Development, Training, plus senior HR/People leaders who own the budget).
- Industry: include the seed industry AND its neighbouring verticals (e.g. pharmaceuticals -> also biotech, medical devices, hospital & health care, life sciences), not only the exact seed.
- Geography & company size: as given.
Use your knowledge of company populations and how many people hold these roles. Reason step by step internally, then give ONE number.
Rules:
- Estimate the number of PEOPLE (buyers), not companies.
- Broad but believable — capture the real reachable market; do NOT anchor to only the exact seed niche, and do NOT wildly inflate.
- If the audience is B2C or indeterminate, still give your best believable number.
Return ONLY this JSON (no prose, no markdown fences):
{ "tam_total": <integer>, "confidence": 1-10, "reasoning": "<one sentence on how you arrived at it>" }`;

// Pure-LLM branch — one Claude call, no Apollo. Returns the same output shape as
// the grounded path (tam_floor null, slices empty). Graceful: on failure returns
// null so the portal falls back to Apollo's lead_list total.
async function estimateTamPure(icp) {
  try {
    const anthropic = makeAnthropic();
    const userPrompt = `ICP:\n${JSON.stringify({
      titles:       icp.apollo_titles || icp.role || null,
      seniorities:  icp.person_seniorities || null,
      geography:    icp.apollo_geography || icp.geography || null,
      company_size: icp.company_size || icp.apollo_employee_ranges || null,
      industry:     icpIndustryLabel(icp),
      revenue:      icp.company_revenue || icp.apollo_revenue_range || null
    }, null, 2)}`;
    const message = await claudeMessage(anthropic, {
      model: 'claude-sonnet-4-6', max_tokens: 600, temperature: 0,
      system: TAM_PURE_SYSTEM,
      messages: [{ role: 'user', content: userPrompt }]
    }, 'tam_estimate_pure');
    const out = extractJsonObject(message.content[0].text) || {};
    const tam = Math.round(Number(out.tam_total));
    if (!(tam > 0)) return null;
    let confidence = Number(out.confidence);
    if (!Number.isFinite(confidence) || confidence < 1 || confidence > 10) confidence = null;
    return {
      tam_total: tam,
      tam_floor: null,
      recommendedOutreach: computeRecommendedOutreach(tam),
      tam_source: 'llm_pure_estimate',
      confidence,
      reasoning: typeof out.reasoning === 'string' ? out.reasoning.slice(0, 400) : null,
      slices: []
    };
  } catch (e) {
    console.warn(`[tam_estimate] pure-LLM failed (${e.claudeErrorKind || 'error'}): ${e.message}`);
    return null;
  }
}

// ── Market Research TAM (tam_method='research') ──────────────────────────────
// Runs our TAM-calculator skill (prompts/tam_research_system.txt): Claude finds
// the buyer, breaks umbrella industries into sub-industries, adds adjacent ones,
// checks geography, and sizes each industry from fresh public statistics via
// web search. The headline is the ready-now total. Each industry carries
// Apollo-ready filters plus a free Apollo people count as a quality marker.
// See specs/tam_research.md.
// Model for the research call, chosen in Settings → Pipeline (pipeline_config).
// Falls back to the default when the table/row is missing or unreadable.
const TAM_RESEARCH_MODELS = {
  'claude-opus-5-5':   { label: 'Claude Opus 5.5',   note: 'Deepest research. About $1.70 per job.' },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', note: 'About half the token cost. About $0.95 per job.' }
};
const TAM_RESEARCH_MODEL_DEFAULT = 'claude-sonnet-5-5';
let _pipelineConfigCache = { at: 0, value: null };
async function getPipelineConfig({ fresh = false } = {}) {
  if (!fresh && _pipelineConfigCache.value && Date.now() - _pipelineConfigCache.at < 60 * 1000) return _pipelineConfigCache.value;
  const out = { tam_research_model: TAM_RESEARCH_MODEL_DEFAULT, updated_at: null, stored: false,
                auto_jobs: { ...AUTO_JOBS_DEFAULTS } };
  try {
    const r = await supabaseRequest('GET', '/rest/v1/pipeline_config?order=id.asc&limit=1');
    const row = r.status < 400 && Array.isArray(r.body) ? r.body[0] : null;
    if (row) {
      out.stored = true;
      out.updated_at = row.updated_at || null;
      if (TAM_RESEARCH_MODELS[row.tam_research_model]) out.tam_research_model = row.tam_research_model;
      // Auto-jobs columns (migration 20261130_auto_jobs.sql). Absent before the
      // migration runs, which reads as "off".
      if ('auto_jobs_enabled' in row) {
        out.auto_jobs = {
          enabled:        row.auto_jobs_enabled === true,
          run_at:         AUTO_JOBS_TIME_RE.test(row.auto_jobs_run_at || '') ? row.auto_jobs_run_at : AUTO_JOBS_DEFAULTS.run_at,
          calendar_ids:   Array.isArray(row.auto_jobs_calendar_ids) ? row.auto_jobs_calendar_ids : null,
          skip_stage_ids: Array.isArray(row.auto_jobs_skip_stage_ids) ? row.auto_jobs_skip_stage_ids : null,
          max_per_run:    Number.isInteger(row.auto_jobs_max_per_run) ? row.auto_jobs_max_per_run : AUTO_JOBS_DEFAULTS.max_per_run,
          stored:         true
        };
      }
    }
  } catch (e) { console.warn('[pipeline_config] read failed, using defaults:', e.message); }
  _pipelineConfigCache = { at: Date.now(), value: out };
  return out;
}

// ── Daily auto-jobs from GHL first calls (specs/auto_jobs.md) ─────────────────
// Every evening (New York time) look at the first calls held in the last few
// days; create a Deal Forge job for each prospect who showed up, isn't
// disqualified / lost / won in the Sales Pipeline, has no job yet, and whose
// call transcript is found. The rep is notified to review before Call 2.
// Nothing is ever sent to the prospect.
const AUTO_JOBS_DEFAULTS = { enabled: false, run_at: '21:00', calendar_ids: null, skip_stage_ids: null, max_per_run: 15, stored: false };
const AUTO_JOBS_TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const AUTO_JOBS_TZ_FALLBACK = 'America/New_York';
const AUTO_JOBS_LOOKBACK_DAYS = 3;
const AUTO_JOBS_TRANSCRIPT_WINDOW_MS = 3 * 60 * 60 * 1000;
// Defaults resolved by name from GHL, so the Settings card works before anyone saves.
const AUTO_JOBS_FIRST_CALL_NAME = /Business Growth Roadmap Call|Business Evaluation Call|Strategy Session: Your AI Acquisition System/i;
const AUTO_JOBS_TEST_CALENDAR = /\btest\b|\bcopy for\b/i;
const AUTO_JOBS_SALES_PIPELINE = /^1\.\s*Sales Pipeline$/i;
const AUTO_JOBS_SKIP_STAGE_NAMES = ['disqualified', 'deal lost', 'deal won'];
const AUTO_JOBS_IGNORED_STAGE = /^duplicates$/i;
const AUTO_JOBS_FINAL = ['created', 'skipped', 'gave_up'];
// Rep-facing reason when a held call is given up (Held calls, §4).
const AUTO_JOBS_GAVE_UP_WHY = {
  not_marked_showed:        'The call was never marked showed or no-show in GHL.',
  no_transcript:            'No recording of the call was found in Fireflies or Zoom.',
  transcript_search_failed: 'The call recordings could not be searched.',
  cap:                      'Too many first calls came in at once.',
  create_failed:            'Deal Forge could not create the job.'
};

// GHL GET with retries on 429 / 5xx / network. 401/403 throw code 'ghl_auth'.
async function ghlGet(path, version = '2021-07-28', tries = 3) {
  if (!GHL_API_KEY || !GHL_LOCATION_ID) { const e = new Error('GHL_API_KEY / GHL_LOCATION_ID not set'); e.code = 'ghl_not_configured'; throw e; }
  const label = path.split('?')[0].replace(/\/[A-Za-z0-9]{15,}/g, '/:id');
  for (let i = 1; ; i++) {
    let res;
    try {
      res = await fetch('https://services.leadconnectorhq.com' + path, {
        headers: { 'Authorization': `Bearer ${GHL_API_KEY}`, 'Version': version, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(15000)
      });
    } catch (e) {
      if (i >= tries) { const err = new Error(`GHL ${label}: ${e.message}`); err.code = 'ghl_network'; throw err; }
      await new Promise(r => setTimeout(r, 1000 * i * i)); continue;
    }
    if (res.status === 401 || res.status === 403) { const e = new Error(`GHL ${res.status} on ${label}`); e.code = 'ghl_auth'; throw e; }
    if ((res.status === 429 || res.status >= 500) && i < tries) { await new Promise(r => setTimeout(r, 1500 * i * i)); continue; }
    if (!res.ok) { const e = new Error(`GHL ${res.status} on ${label}`); e.code = 'ghl_http'; e.status = res.status; throw e; }
    return res.json();
  }
}

// Calendars, Sales Pipeline stages and the location timezone (10-min cache).
let _ghlAutoMetaCache = { at: 0, value: null };
async function getGhlAutoJobsMeta({ fresh = false } = {}) {
  if (!fresh && _ghlAutoMetaCache.value && Date.now() - _ghlAutoMetaCache.at < 10 * 60 * 1000) return _ghlAutoMetaCache.value;
  const [cal, pipes, loc] = await Promise.all([
    ghlGet(`/calendars/?locationId=${GHL_LOCATION_ID}`, '2021-04-15'),
    ghlGet(`/opportunities/pipelines?locationId=${GHL_LOCATION_ID}`),
    ghlGet(`/locations/${GHL_LOCATION_ID}`).catch(() => null)
  ]);
  const calendars = (cal.calendars || [])
    .map(c => ({ id: c.id, name: String(c.name || '').trim(), active: c.isActive !== false }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const sales = (pipes.pipelines || []).find(p => AUTO_JOBS_SALES_PIPELINE.test(String(p.name || '').trim())) || null;
  const stages = sales ? (sales.stages || []).map(st => ({ id: st.id, name: String(st.name || '').trim() })) : [];
  const value = {
    timezone: (loc && loc.location && loc.location.timezone) || AUTO_JOBS_TZ_FALLBACK,
    calendars,
    sales_pipeline: sales ? { id: sales.id, name: String(sales.name || '').trim() } : null,
    stages,
    default_calendar_ids: calendars.filter(c => c.active && AUTO_JOBS_FIRST_CALL_NAME.test(c.name) && !AUTO_JOBS_TEST_CALENDAR.test(c.name)).map(c => c.id),
    default_skip_stage_ids: stages.filter(st => AUTO_JOBS_SKIP_STAGE_NAMES.includes(st.name.toLowerCase())).map(st => st.id),
    ignored_stage_ids: stages.filter(st => AUTO_JOBS_IGNORED_STAGE.test(st.name)).map(st => st.id)
  };
  _ghlAutoMetaCache = { at: Date.now(), value };
  return value;
}

// Local date ("YYYY-MM-DD") and time ("HH:MM") in a timezone.
function tzParts(date, tz) {
  const parts = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(date).forEach(p => { parts[p.type] = p.value; });
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour}:${parts.minute}` };
}

// Saved settings with the GHL-derived defaults filled in.
async function getAutoJobsSettings() {
  const cfg = await getPipelineConfig();
  const meta = await getGhlAutoJobsMeta();
  const a = cfg.auto_jobs;
  return {
    ...a,
    calendar_ids:   a.calendar_ids   || meta.default_calendar_ids,
    skip_stage_ids: a.skip_stage_ids || meta.default_skip_stage_ids,
    meta
  };
}

// The transcript of THIS meeting: prospect email/domain on the attendee list,
// started within 3 hours of the appointment, same local day, with a transcript.
function pickAutoJobTranscript(candidates, startMs, tz) {
  const day = tzParts(new Date(startMs), tz).date;
  const rank = c => ((c._source || 'fireflies') === 'fireflies' ? 10 : 0) + (c._match_kind === 'exact_email' ? 2 : 1);
  const ok = (candidates || []).filter(c => {
    if (!['exact_email', 'domain'].includes(c._match_kind)) return false;
    if (c._source === 'zoom' && !(c._zoom && c._zoom.hasTranscript)) return false;
    const ms = Date.parse(c.date || c.dateString || '');
    return Number.isFinite(ms) && Math.abs(ms - startMs) <= AUTO_JOBS_TRANSCRIPT_WINDOW_MS && tzParts(new Date(ms), tz).date === day;
  });
  ok.sort((a, b) => rank(b) - rank(a) || (b.duration || 0) - (a.duration || 0));
  return ok[0] || null;
}

// One appointment → a decision. dryRun stops before any write.
async function decideAutoJob(ev, settings, ctx) {
  const out = { first_call_at: ev.startTime || null, contact_id: ev.contactId || null, email: null, company: null,
                rep_slug: null, job_id: null, transcript: null };
  const done = (decision, reason, extra = {}) => ({ ...out, ...extra, decision, reason });
  const status = String(ev.appointmentStatus || ev.appoinmentStatus || '').toLowerCase();
  if (status !== 'showed') {
    if (['noshow', 'cancelled', 'invalid'].includes(status)) return done('skipped', status === 'noshow' ? 'no_show' : status);
    // Still "confirmed": the rep may mark it later. Resolve who and what now, so
    // the rep can be told and the dashboard can list it (Held calls, §4).
    const rep = await getRepByGhlUserId(ev.assignedUserId).catch(() => null);
    let who = {};
    if (ev.contactId) {
      try {
        const hc = ((await ghlGet(`/contacts/${encodeURIComponent(ev.contactId)}`)) || {}).contact || {};
        const he = String(hc.email || '').trim().toLowerCase();
        who = { company: String(hc.companyName || '').trim() || null, email: he.includes('@') ? he : null };
      } catch (e) { if (e.code === 'ghl_auth') throw e; }
    }
    return done('held', 'not_marked_showed', { ...who, rep_slug: rep ? rep.slug : null });
  }
  if (!ev.contactId) return done('skipped', 'no_contact');

  // Contact
  const c = ((await ghlGet(`/contacts/${encodeURIComponent(ev.contactId)}`)) || {}).contact || {};
  const email = String(c.email || '').trim().toLowerCase();
  const name = [c.firstName, c.lastName].map(v => String(v || '').trim()).filter(Boolean).join(' ') || null;
  out.company = String(c.companyName || '').trim() || null;
  if (!email || !email.includes('@')) return done('skipped', 'no_email');
  out.email = email;

  // Gate 3: a job made after this call started (by hand or an earlier run)
  const startMs = Date.parse(ev.startTime);
  const jr = await supabaseRequest('GET',
    `/rest/v1/jobs?prospect_email=eq.${encodeURIComponent(email)}&created_at=gte.${encodeURIComponent(new Date(startMs).toISOString())}&select=id&limit=1`);
  const existing = jr.status < 400 && Array.isArray(jr.body) ? jr.body[0] : null;
  if (existing) return done('skipped', 'already_has_job', { job_id: existing.id });

  // Gate 4: Sales Pipeline stage / status (Duplicates opportunities ignored)
  const meta = settings.meta;
  const opps = (((await ghlGet(`/opportunities/search?location_id=${GHL_LOCATION_ID}&contact_id=${encodeURIComponent(ev.contactId)}`)) || {}).opportunities) || [];
  const sales = opps.filter(o => meta.sales_pipeline && o.pipelineId === meta.sales_pipeline.id && !meta.ignored_stage_ids.includes(o.pipelineStageId));
  const stageName = id => (meta.stages.find(st => st.id === id) || {}).name || id;
  const byStage = sales.find(o => settings.skip_stage_ids.includes(o.pipelineStageId));
  if (byStage) return done('skipped', `stage: ${stageName(byStage.pipelineStageId)}`);
  const byStatus = sales.find(o => ['lost', 'abandoned', 'won'].includes(String(o.status || '').toLowerCase()));
  if (byStatus) return done('skipped', `status: ${String(byStatus.status).toLowerCase()}`);

  // Rep: the appointment's assignee, else the most recently updated Sales opportunity's owner
  let repRow = await getRepByGhlUserId(ev.assignedUserId);
  let ownerId = ev.assignedUserId || null;
  if (!repRow) {
    const top = [...sales].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))[0];
    const oppOwner = top && (top.assignedTo || null);
    if (oppOwner) { ownerId = oppOwner; repRow = await getRepByGhlUserId(oppOwner); }
  }
  if (!repRow && ownerId && !ctx.dryRun) recordUnmappedOwner(ownerId, email, 'auto_jobs');
  out.rep_slug = repRow ? repRow.slug : null;

  // Gate 5: the transcript of this meeting
  let cand;
  try {
    const contactInfo = { name, company: out.company };
    const [ff, zm] = await Promise.all([findFirefliesTranscripts(email, contactInfo), findZoomRecordings(email, contactInfo)]);
    (ff || []).forEach(t => { t._source = 'fireflies'; });
    cand = pickAutoJobTranscript([...(ff || []), ...(zm || [])], startMs, meta.timezone);
  } catch (e) {
    return done('held', 'transcript_search_failed');
  }
  if (!cand) return done('held', 'no_transcript');
  out.transcript = { id: cand.id, source: cand._source || 'fireflies', title: cand.title || null };

  // Gate 6: per-run cap
  if (ctx.capReached) return done('held', 'cap');
  if (ctx.dryRun) return done('created', 'would_create');

  // Create the job — the same path as POST /api/jobs with an empty brief; extract builds the brief.
  const website = String(c.website || '').trim().replace(/^https?:\/\//i, '').split('/')[0].toLowerCase() || null;
  const brief = {
    tam_method: 'research',
    prospect: { company: out.company, contact_name: name, website },
    _source: {
      source: out.transcript.source,
      id: cand.id,
      fireflies_transcript_id: out.transcript.source === 'fireflies' ? cand.id : null,
      picked_by: 'auto_daily',
      picked_at: new Date().toISOString()
    },
    _auto: { appointment_id: ev.id, calendar_id: ev.calendarId || null, calendar_name: ctx.calendarName || null,
             first_call_at: ev.startTime, run_id: ctx.runId || null }
  };
  const job = await createJob(email, website, brief, out.rep_slug, null, 'v2');
  await createTasks(job.id, ['extract', 'prospect_research', 'lead_list']);
  const label = out.company || name || email;
  const day = tzParts(new Date(startMs), meta.timezone).date;
  await createNotification({
    type: 'auto_job_ready',
    title: `Deal Forge assets ready: ${label}`,
    body: `Made automatically from the first call on ${day}. Review the brief, ICP and numbers before you send it.`,
    jobId: job.id,
    repId: out.rep_slug
  });
  console.log(`[auto-jobs] created job ${job.id} for ${email} (rep ${out.rep_slug || 'unassigned'})`);
  return done('created', 'created', { job_id: job.id });
}

// Claim a run row. Scheduled runs are unique per local date, so a second
// instance (deploy overlap) gets a conflict and backs off.
async function startAutoJobRun(kind, runDate) {
  const r = await supabaseRequest('POST', '/rest/v1/auto_job_runs',
    { kind, run_date: kind === 'scheduled' ? runDate : null, status: 'running' },
    { 'Prefer': 'return=representation' });
  if (r.status === 409) return null;
  if (r.status >= 400) throw new Error(`auto_job_runs insert failed (HTTP ${r.status}) — run supabase/migrations/20261130_auto_jobs.sql`);
  return Array.isArray(r.body) ? r.body[0] : r.body;
}
async function finishAutoJobRun(runId, status, summary, error = null) {
  await supabaseRequest('PATCH', `/rest/v1/auto_job_runs?id=eq.${runId}`,
    { status, summary, error, finished_at: new Date().toISOString() }, { 'Prefer': 'return=minimal' });
}

let _autoJobsRunning = false;
// kind: 'scheduled' | 'manual'. dryRun = Preview: no rows, no jobs, no notifications.
async function runAutoJobs({ kind = 'manual', dryRun = false, runDate = null } = {}) {
  if (!dryRun && _autoJobsRunning) return { ok: false, error: 'A run is already in progress.' };
  const settings = await getAutoJobsSettings();
  const now = Date.now();
  const lookbackStart = now - AUTO_JOBS_LOOKBACK_DAYS * 86400000;
  const lastChance = now - (AUTO_JOBS_LOOKBACK_DAYS - 1) * 86400000;   // older than this: no later daily run will see it
  let run = null;
  if (!dryRun) {
    run = await startAutoJobRun(kind, runDate);
    if (!run) return { ok: false, error: 'Today\'s run already happened.' };
    _autoJobsRunning = true;
  }
  const summary = { created: 0, skipped: 0, held: 0, gave_up: 0, already_decided: 0, appointments: 0, swept: 0, calendars_failed: [] };
  const rows = [];
  try {
    const calName = Object.fromEntries(settings.meta.calendars.map(c => [c.id, c.name]));
    const byId = new Map();
    for (const calId of settings.calendar_ids) {
      try {
        const r = await ghlGet(`/calendars/events?locationId=${GHL_LOCATION_ID}&calendarId=${encodeURIComponent(calId)}&startTime=${lookbackStart}&endTime=${now}`, '2021-04-15');
        (r.events || []).forEach(e => { if (e && e.id && !e.deleted && Date.parse(e.startTime) <= now) byId.set(e.id, e); });
      } catch (e) {
        if (e.code === 'ghl_auth' || e.code === 'ghl_not_configured') throw e;
        summary.calendars_failed.push(calName[calId] || calId);
      }
    }
    // Sweep (Held calls, §4): held rows the calendar query did not return (out of
    // the window, moved, deleted) are read by id and decided again, so none stays
    // held forever. A read that fails keeps the stored reason.
    const hr = await supabaseRequest('GET',
      '/rest/v1/auto_job_candidates?decision=eq.held&select=appointment_id,calendar_id,contact_id,email,company,first_call_at,rep_slug,reason&order=first_call_at.asc&limit=100');
    for (const h of (hr.status < 400 && Array.isArray(hr.body) ? hr.body : [])) {
      if (byId.has(h.appointment_id)) continue;
      summary.swept++;
      const stored = { id: h.appointment_id, calendarId: h.calendar_id, contactId: h.contact_id, startTime: h.first_call_at, _stored: h };
      try {
        const a = ((await ghlGet(`/calendars/events/appointments/${encodeURIComponent(h.appointment_id)}`, '2021-04-15')) || {}).appointment;
        byId.set(h.appointment_id, a && a.id && !a.deleted ? { ...a, id: h.appointment_id, _swept: true } : { ...stored, _gone: true });
      } catch (e) {
        if (e.code === 'ghl_auth') throw e;
        byId.set(h.appointment_id, e.status === 404 ? { ...stored, _gone: true } : { ...stored, _readFailed: true });
      }
    }
    const events = [...byId.values()].sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    summary.appointments = events.length;

    const prev = new Map();
    if (events.length) {
      const r = await supabaseRequest('GET',
        `/rest/v1/auto_job_candidates?appointment_id=in.(${events.map(e => encodeURIComponent(e.id)).join(',')})&select=appointment_id,decision,reason,attempts,company,email,rep_slug`);
      if (r.status < 400 && Array.isArray(r.body)) r.body.forEach(x => prev.set(x.appointment_id, x));
    }

    let created = 0;
    for (const ev of events) {
      const before = prev.get(ev.id);
      if (before && AUTO_JOBS_FINAL.includes(before.decision)) { summary.already_decided++; continue; }
      let d;
      const st = ev._stored;
      if (ev._gone) {
        d = { first_call_at: ev.startTime, contact_id: st.contact_id, email: st.email, company: st.company, rep_slug: st.rep_slug,
              decision: 'skipped', reason: 'appointment_deleted' };
      } else if (ev._readFailed) {
        d = { first_call_at: ev.startTime, contact_id: st.contact_id, email: st.email, company: st.company, rep_slug: st.rep_slug,
              decision: 'held', reason: st.reason || 'not_marked_showed' };
      } else {
        try {
          d = await decideAutoJob(ev, settings, { dryRun, capReached: created >= settings.max_per_run, runId: run && run.id, calendarName: calName[ev.calendarId] });
        } catch (e) {
          if (e.code === 'ghl_auth') throw e;
          console.warn(`[auto-jobs] appointment ${ev.id}: ${e.message}`);
          d = { first_call_at: ev.startTime, contact_id: ev.contactId || null, decision: 'held', reason: 'error: ' + String(e.message || e).slice(0, 120) };
        }
      }
      // Keep what an earlier run learnt if this one could not (e.g. a contact read failed).
      if (d.decision === 'held' && before) {
        const old = before;
        d = { ...d, company: d.company || old.company || null, email: d.email || old.email || null, rep_slug: d.rep_slug || old.rep_slug || null };
      }
      const label = d.company || (d.email ? d.email.split('@')[1] : null) || 'a first call';
      const callDay = tzParts(new Date(Date.parse(ev.startTime)), settings.meta.timezone).date;
      // Held on the last run that will still see it → give up and tell the rep (Held calls, §4).
      if (d.decision === 'held' && Date.parse(ev.startTime) < lastChance) {
        d = { ...d, decision: 'gave_up' };
        if (!dryRun) {
          await createNotification({ type: 'auto_job_failed', title: `No auto job for ${label}`,
            body: `${AUTO_JOBS_GAVE_UP_WHY[d.reason] || 'Deal Forge could not make the job automatically.'} First call on ${callDay}. If the prospect is still a fit, create the job from New Job.`,
            repId: d.rep_slug || null });
        }
      } else if (d.decision === 'held' && d.reason === 'not_marked_showed' && !(before && before.reason === 'not_marked_showed') && !dryRun) {
        await createNotification({ type: 'auto_job_held', title: `Mark the first call with ${label} in GHL`,
          body: `The first call on ${callDay} is not marked showed or no-show. If it showed, mark it and the next nightly run makes the Deal Forge job.`,
          repId: d.rep_slug || null });
      }
      if (d.decision === 'created') created++;
      summary[d.decision] = (summary[d.decision] || 0) + 1;
      rows.push({ appointment_id: ev.id, calendar_name: calName[ev.calendarId] || null, first_call_at: ev.startTime,
                  company: d.company || null, email_domain: d.email ? d.email.split('@')[1] : null, rep_slug: d.rep_slug || null,
                  decision: d.decision, reason: d.reason, job_id: d.job_id || null,
                  transcript_title: d.transcript ? d.transcript.title : null });
      if (!dryRun) {
        await supabaseRequest('POST', '/rest/v1/auto_job_candidates?on_conflict=appointment_id', {
          appointment_id: ev.id, contact_id: d.contact_id || null, email: d.email || null, company: d.company || null,
          calendar_id: ev.calendarId || null, calendar_name: calName[ev.calendarId] || null,
          first_call_at: ev.startTime ? new Date(ev.startTime).toISOString() : null, rep_slug: d.rep_slug || null,
          decision: d.decision, reason: d.reason, job_id: d.job_id || null, run_id: run.id,
          attempts: (before ? before.attempts || 0 : 0) + 1, updated_at: new Date().toISOString()
        }, { 'Prefer': 'resolution=merge-duplicates,return=minimal' });
      }
    }
    if (!dryRun) await finishAutoJobRun(run.id, 'completed', summary);
    console.log(`[auto-jobs] ${dryRun ? 'preview' : kind + ' run'} done: ${JSON.stringify(summary)}`);
    return { ok: true, run_id: run ? run.id : null, dry_run: dryRun, summary, rows, timezone: settings.meta.timezone };
  } catch (e) {
    console.error(`[auto-jobs] run failed: ${e.message}`);
    if (!dryRun) await finishAutoJobRun(run.id, 'failed', summary, (e.code ? e.code + ': ' : '') + e.message).catch(() => {});
    return { ok: false, error: e.message, code: e.code || null, summary, rows };
  } finally {
    if (!dryRun) _autoJobsRunning = false;
  }
}

// Every 5 minutes from the worker: run once a day after the run time (local).
async function autoJobsTick() {
  const cfg = await getPipelineConfig();
  if (!cfg.auto_jobs.enabled) return;
  const tz = (_ghlAutoMetaCache.value && _ghlAutoMetaCache.value.timezone) || AUTO_JOBS_TZ_FALLBACK;
  const local = tzParts(new Date(), tz);
  if (local.hm < cfg.auto_jobs.run_at) return;
  const r = await supabaseRequest('GET', `/rest/v1/auto_job_runs?run_date=eq.${local.date}&select=id&limit=1`);
  if (r.status >= 400 || (Array.isArray(r.body) && r.body.length)) return;
  await runAutoJobs({ kind: 'scheduled', runDate: local.date });
}

const TAM_RESEARCH_TYPICAL_SECONDS = 240;
const TAM_RESEARCH_MAX_CONTINUATIONS = 4;
const TAM_RESEARCH_DEADLINE_MS = 7 * 60 * 1000;  // stays under the 10-min stuck-task reset
const TAM_APOLLO_RANGES = ['1,10', '11,50', '51,200', '201,500', '501,1000', '1001,10000', '10001,50000', '50001+'];

function tamResearchBrief(job) {
  const b = job.extracted_data || {};
  const pick = (o, keys) => {
    const out = {};
    keys.forEach(k => { if (o && o[k] != null && o[k] !== '') out[k] = o[k]; });
    return out;
  };
  const brief = {
    prospect: pick(b.prospect || {}, ['company', 'offering_name', 'offer_description', 'business_model']),
    icp: pick(b.icp || {}, ['role', 'target_audience_type', 'apollo_titles', 'apollo_keyword', 'industry',
      'company_size', 'apollo_employee_ranges', 'apollo_geography', 'company_revenue']),
    angle: pick(b.angle || {}, ['pain', 'result', 'proof']),
    verbatim: b.verbatim || {},
    situation: pick(b.situation || {}, ['current_lead_gen', 'revenue_range', 'team_size']),
    context: b.context || {}
  };
  if (typeof b.tam_notes === 'string' && b.tam_notes.trim()) brief.rep_notes = b.tam_notes.trim().slice(0, 2000);
  let website = (b.prospect && b.prospect.website) || job.prospect_website || null;
  if (website) {
    website = String(website).trim();
    if (!/^https?:\/\//i.test(website)) website = 'https://' + website.replace(/^\/+/, '');
  }
  return { brief, website };
}

// Whether the brief says enough about the buyer to research anything.
function tamResearchHasBuyer(brief) {
  const icp = brief.icp || {};
  return !!(icp.role || icp.industry || icp.apollo_keyword ||
    (Array.isArray(icp.apollo_titles) && icp.apollo_titles.length) ||
    (brief.prospect && brief.prospect.offer_description));
}

function cleanStrList(v, cap = 25, maxLen = 80) {
  if (!Array.isArray(v)) return [];
  const seen = new Set(), out = [];
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const t = x.trim().slice(0, maxLen);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase()); out.push(t);
    if (out.length >= cap) break;
  }
  return out;
}

function cleanCount(v) {
  const n = Math.round(Number(typeof v === 'string' ? parseHumanNumber(v) : v));
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Validates the model's research JSON (spec §6) and recomputes every total
// server-side. Returns null when nothing usable is left.
function normalizeTamResearch(raw, sourcesSeen) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.industries)) return null;
  const str = (v, n = 300) => (typeof v === 'string' && v.trim()) ? v.trim().slice(0, n) : null;
  const byName = new Map();
  for (const ind of raw.industries) {
    if (!ind || typeof ind !== 'object') continue;
    const name = str(ind.name, 140);
    const tam = cleanCount(ind.tam);
    if (!name || !tam) { console.warn(`[tam_research] dropping industry without a name/count: ${JSON.stringify(ind).slice(0, 120)}`); continue; }
    const origin = ind.origin === 'named' ? 'named' : 'inferred';
    let readiness = ['ready_now', 'ready_soon', 'to_confirm'].includes(ind.readiness) ? ind.readiness : 'to_confirm';
    if (readiness === 'ready_now' && origin === 'inferred') readiness = 'to_confirm';
    const bf = ind.best_fit && typeof ind.best_fit === 'object' ? { label: str(ind.best_fit.label, 100), count: cleanCount(ind.best_fit.count) } : null;
    const lg = ind.later_geography && typeof ind.later_geography === 'object' ? { label: str(ind.later_geography.label, 100), count: cleanCount(ind.later_geography.count) } : null;
    const a = ind.apollo && typeof ind.apollo === 'object' ? ind.apollo : {};
    const sources = (Array.isArray(ind.sources) ? ind.sources : [])
      .filter(x => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
      .slice(0, 5)
      .map(x => ({ title: str(x.title, 140) || x.url.slice(0, 140), url: x.url.slice(0, 500), seen: sourcesSeen ? sourcesSeen.has(x.url) : undefined }));
    const clean = {
      name, tam,
      unit: ind.unit === 'companies' ? 'companies' : 'people',
      geography: str(ind.geography, 120),
      origin, readiness,
      readiness_note: str(ind.readiness_note, 200),
      best_fit: bf && bf.count ? bf : null,
      later_geography: lg && lg.count ? lg : null,
      rep_supplied: ind.rep_supplied === true,
      note: str(ind.note, 300),
      sources,
      apollo: {
        industries: cleanStrList(a.industries),
        employee_ranges: cleanStrList(a.employee_ranges).filter(r => TAM_APOLLO_RANGES.includes(r)),
        exclude_keywords: cleanStrList(a.exclude_keywords),
        core_keywords: cleanStrList(a.core_keywords),
        broad_keywords: cleanStrList(a.broad_keywords),
        buyer_titles: cleanStrList(a.buyer_titles, 10)
      },
      apollo_count: null
    };
    const key = name.toLowerCase();
    if (!byName.has(key) || byName.get(key).tam < tam) byName.set(key, clean);
  }
  const industries = [...byName.values()].sort((x, y) => y.tam - x.tam);
  if (!industries.length) return null;

  const sum = (list, withLater) => {
    const units = [...new Set(list.map(i => i.unit))];
    const count = list.reduce((acc, i) => acc + i.tam + (withLater && i.later_geography ? i.later_geography.count : 0), 0);
    return { count, units };
  };
  const geo = raw.geography && typeof raw.geography === 'object' ? raw.geography : {};
  const geoNow = cleanStrList(geo.ready_now, 20), geoLater = cleanStrList(geo.later, 20);
  const totals = {
    ready_now:  { ...sum(industries.filter(i => i.readiness === 'ready_now'), false),  geography: geoNow.join(', ') || null },
    ready_soon: { ...sum(industries.filter(i => i.readiness === 'ready_soon'), false), geography: geoNow.join(', ') || null },
    full:       { ...sum(industries, true), geography: [...geoNow, ...geoLater].join(', ') || null }
  };
  let confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence) || confidence < 1 || confidence > 10) confidence = null;
  return {
    common_thread: str(raw.common_thread, 400),
    excluded: str(raw.excluded, 400),
    to_confirm: cleanStrList(raw.to_confirm, 8, 240),
    geography: { summary: str(geo.summary, 200), ready_now: geoNow, later: geoLater },
    confidence,
    industries,
    totals,
    mixed_units: Object.values(totals).some(t => t.units.length > 1)
  };
}

// One research run: the web-searching Claude call (resuming pause_turn), then
// normalization. Throws on failure so the caller can fall back.
async function runTamResearch(job) {
  if (!TAM_RESEARCH_SYSTEM) throw new Error('tam_research_system.txt not loaded');
  const { brief, website } = tamResearchBrief(job);
  const anthropic = makeAnthropic();
  const model = (await getPipelineConfig()).tam_research_model;
  const userText = `PROSPECT BRIEF (from the discovery call):\n${JSON.stringify(brief, null, 2)}\n\n`
    + (website ? `PROSPECT WEBSITE: ${website}\n\n` : 'PROSPECT WEBSITE: none given\n\n')
    + 'Research and size this prospect\'s TAM, then reply with only the JSON.';
  const messages = [{ role: 'user', content: userText }];
  const params = {
    model,
    max_tokens: 16000,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: TAM_RESEARCH_SYSTEM,
    tools: [
      { type: 'web_search_20260209', name: 'web_search', max_uses: 22 },
      { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 6 }
    ]
  };
  const t0 = Date.now();
  let msg, searches = 0, fetches = 0;
  const usage = { input_tokens: 0, output_tokens: 0 };
  const sourcesSeen = new Set();
  const toolErrors = [];
  const deadlineAt = t0 + TAM_RESEARCH_DEADLINE_MS;
  for (let turn = 0; turn <= TAM_RESEARCH_MAX_CONTINUATIONS; turn++) {
    if (deadlineAt - Date.now() < 60000) break;
    // A retry only starts if at least 3 minutes remain: a research turn takes
    // ~3 min, and an aborted one is billed and wasted.
    msg = await claudeMessage(anthropic, { ...params, messages }, 'tam_research',
      { beta: true, maxAttempts: 2, timeoutMs: TAM_RESEARCH_DEADLINE_MS, deadlineAt, minAttemptMs: turn === 0 ? 180000 : 60000 });
    if (msg.usage) { usage.input_tokens += msg.usage.input_tokens || 0; usage.output_tokens += msg.usage.output_tokens || 0; }
    for (const block of msg.content || []) {
      if (block.type === 'server_tool_use' && block.name === 'web_search') searches++;
      if (block.type === 'server_tool_use' && block.name === 'web_fetch') fetches++;
      if (block.type === 'web_search_tool_result') {
        if (Array.isArray(block.content)) block.content.forEach(r => { if (r && r.url) sourcesSeen.add(r.url); });
        else if (block.content && block.content.error_code) toolErrors.push(block.content.error_code);
      }
      if (block.type === 'web_fetch_tool_result' && block.content && block.content.error_code) toolErrors.push('fetch:' + block.content.error_code);
      if (block.type === 'text' && Array.isArray(block.citations)) block.citations.forEach(c => { if (c && c.url) sourcesSeen.add(c.url); });
    }
    if (msg.stop_reason !== 'pause_turn') break;
    // Resume: resend the conversation with the paused assistant turn; the API
    // continues from the trailing server_tool_use (no extra "continue" message).
    if (messages.length > 1 && messages[messages.length - 1].role === 'assistant') messages.pop();
    messages.push({ role: 'assistant', content: msg.content });
  }
  if (!msg) throw new Error('research did not run (deadline)');
  if (msg.stop_reason === 'refusal') throw new Error('research refused by the model');
  // Web search switched off for the org / no search ever succeeded.
  if (!searches || (toolErrors.length && !sourcesSeen.size)) {
    const err = new Error(`web search unavailable (${toolErrors.join(',') || 'no searches ran'})`);
    err.code = 'web_search_unavailable';
    throw err;
  }
  const texts = (msg.content || []).filter(b => b.type === 'text' && b.text);
  let raw = null;
  for (let i = texts.length - 1; i >= 0 && !raw; i--) raw = extractJsonObject(texts[i].text);
  if (!raw) raw = extractJsonObject(texts.map(b => b.text).join('\n'));
  const research = normalizeTamResearch(raw, sourcesSeen);
  if (!research) throw new Error(`research returned no usable industries (stop_reason ${msg.stop_reason})`);
  research.model = msg.model || model;
  research.web_searches = searches;
  research.web_fetches = fetches;
  research.usage = usage;
  research.seconds = Math.round((Date.now() - t0) / 1000);
  research.researched_at = new Date().toISOString();
  console.log(`[tam_research] ${research.industries.length} industries, ready-now ${research.totals.ready_now.count}, full ${research.totals.full.count}, ${searches} searches, ${usage.input_tokens}in/${usage.output_tokens}out tokens, ${research.seconds}s`);
  return research;
}

// Free Apollo people counts per B2B industry (rep-only "found in Apollo"
// marker). Sequential so we stay polite with Apollo; failures leave null.
async function addApolloCountsToResearch(research, icp) {
  if (!process.env.APOLLO_API_KEY) return;
  const b2c = icp && icp.target_audience_type === 'b2c';
  const geo = research.geography.ready_now.length ? research.geography.ready_now
    : (Array.isArray(icp && icp.apollo_geography) ? icp.apollo_geography : []);
  for (const ind of research.industries) {
    const a = ind.apollo;
    const tags = cleanStrList([...a.industries, ...a.core_keywords, ...a.broad_keywords], 40);
    if (b2c || !tags.length || !a.buyer_titles.length) continue;
    const payload = { person_titles: a.buyer_titles, q_organization_keyword_tags: tags };
    if (geo.length) payload.organization_locations = geo;
    if (a.employee_ranges.length) payload.organization_num_employees_ranges = a.employee_ranges;
    try {
      const n = await apolloCountForPayload(sanitizeApolloPayload(payload).payload);
      ind.apollo_count = Number.isFinite(n) ? n : null;
    } catch (e) { console.warn(`[tam_research] Apollo count for "${ind.name}" failed: ${e.message}`); }
  }
}

// ── Research filters → lead-list search (specs/tam_research.md §13) ─────────
// The call usually yields one umbrella keyword ("wholesale distribution"); the
// research names the sub-industries and the words those companies use about
// themselves. The ready-now industries' keywords are OR-ed into the lead search
// (search only — never written back to the ICP chips or the industry label).
const RESEARCH_KEYWORD_CAP = 40;
async function getJobTamResearch(jobId) {
  if (!jobId) return null;
  try {
    const r = await supabaseRequest('GET',
      `/rest/v1/tasks?job_id=eq.${jobId}&task_type=eq.tam_estimate&select=output_data&limit=1`);
    const t = r.status < 400 && Array.isArray(r.body) ? r.body[0] : null;
    return (t && t.output_data && t.output_data.research) || null;
  } catch (e) {
    console.warn('[lead_list] reading the TAM research failed:', e.message);
    return null;
  }
}
// Returns { icp, info }: icp is the search ICP (a copy when filters were added),
// info is what lands in lead_list output as research_filters.
function researchLeadFilters(icp, research, ext = {}) {
  icp = icp || {};
  const info = { applied: false, reason: null, keywords_added: [], industries: [],
                 researched_at: (research && research.researched_at) || null };
  const skip = reason => ({ icp, info: { ...info, reason } });
  if (!research || !Array.isArray(research.industries)) return skip('no_research');
  if (ext && ext.research_filters_off === true) return skip('turned_off');
  if (icp.target_audience_type === 'b2c') return skip('b2c');
  const ready = research.industries.filter(i => i && i.readiness === 'ready_now' && i.apollo);
  if (!ready.length) return skip('no_ready_now_industries');

  const translated = icp.apollo_payload && typeof icp.apollo_payload === 'object'
    && Object.keys(icp.apollo_payload).length > 0;
  const rawBase = translated ? icp.apollo_payload.q_organization_keyword_tags : icp.apollo_keyword;
  const base = (Array.isArray(rawBase) ? rawBase : (typeof rawBase === 'string' ? [rawBase] : []))
    .map(v => String(v == null ? '' : v).trim()).filter(Boolean);
  // Apollo ORs keyword tags: adding to an existing list widens the search, but
  // adding to an empty one would narrow a search the rep left open on purpose.
  if (!base.length) return skip('no_keyword_filter');

  const seen = new Set(base.map(v => v.toLowerCase()));
  const added = [], industries = [];
  for (const ind of ready) {
    let used = false;
    for (const k of [...(ind.apollo.core_keywords || []), ...(ind.apollo.broad_keywords || [])]) {
      if (base.length + added.length >= RESEARCH_KEYWORD_CAP) break;
      const v = String(k == null ? '' : k).trim();
      if (!v || seen.has(v.toLowerCase())) continue;
      seen.add(v.toLowerCase());
      added.push(v);
      used = true;
    }
    if (used) industries.push(ind.name);
  }
  if (!added.length) return skip('nothing_new');
  const merged = base.concat(added);
  const out = { ...icp };
  if (translated) out.apollo_payload = { ...icp.apollo_payload, q_organization_keyword_tags: merged };
  else out.apollo_keyword = merged;
  return { icp: out, info: { ...info, applied: true, keywords_added: added, industries } };
}

// tam_method='research' branch of handleTamEstimate. Returns the task output,
// or null (caller falls back to the grounded path) with the reason attached.
async function estimateTamResearch(job, icp) {
  const research = await runTamResearch(job);
  await addApolloCountsToResearch(research, icp);
  let basis = 'ready_now';
  let tamTotal = research.totals.ready_now.count;
  if (!(tamTotal > 0)) { basis = 'full'; tamTotal = research.totals.full.count; }
  return {
    tam_total: tamTotal,
    tam_floor: null,
    recommendedOutreach: computeRecommendedOutreach(tamTotal),
    tam_source: 'llm_market_research',
    headline_basis: basis,
    confidence: research.confidence,
    reasoning: research.common_thread,
    slices: [],
    research
  };
}

async function handleTamEstimate(task, job) {
  const brief = job.extracted_data || {};
  const icp   = normalizeIcpTitles(brief.icp || {});
  const tamMethod = brief.tam_method || 'llm';

  // ── Pure-LLM branch (tam_method='llm_pure') ── runs BEFORE the Apollo-specific
  // gates: it uses no Apollo, and its prompt is written to handle B2C /
  // indeterminate ICPs. TERMINAL — never falls through to the Apollo grounded
  // path (that would override the rep's explicit "no Apollo" choice, and could
  // throw when APOLLO_API_KEY is unset). On failure it marks needs_input and the
  // portal falls back to Apollo's lead_list total.
  // ── Market Research branch (tam_method='research') ── also before the Apollo
  // gates (it can size B2C audiences from public statistics). On any failure it
  // falls through to the grounded Apollo path below, with the reason recorded.
  let researchError = null;
  if (tamMethod === 'research') {
    const { brief: rb } = tamResearchBrief(job);
    if (!tamResearchHasBuyer(rb)) {
      if (task?.id) await needsInputTask(task.id, 'Not enough about the buyer to research a TAM');
      return null;
    }
    try {
      const out = await estimateTamResearch(job, icp);
      console.log(`[tam_estimate] research TAM=${out.tam_total} (${out.headline_basis}), outreach=${out.recommendedOutreach}/mo`);
      return out;
    } catch (e) {
      if (e.claudeErrorKind === 'billing' || e.claudeErrorKind === 'auth') throw e;   // operator problem — surface it
      researchError = e.code || (e.message || 'error').slice(0, 200);
      console.warn(`[tam_estimate] research failed (${researchError}) — falling back to AI Grounded`);
    }
  }

  if (tamMethod === 'llm_pure') {
    const pure = await estimateTamPure(icp);
    if (pure) {
      console.log(`[tam_estimate] pure-LLM TAM=${pure.tam_total} (confidence ${pure.confidence}), outreach=${pure.recommendedOutreach}/mo`);
      return pure;
    }
    if (task?.id) await needsInputTask(task.id, 'AI Estimate did not return a number — retry or switch method');
    return null;
  }

  // ── Gates (Apollo-specific — grounded path only) ──────────────────────────
  const B2C_TITLE_TOKENS = /\b(homeowner|home\s?owner|resident|tenant|consumer|customer|end[-\s]?user|buyer|individual)\b/i;
  const titleLooksB2C = Array.isArray(icp.apollo_titles) && icp.apollo_titles.length > 0 &&
    icp.apollo_titles.every(t => B2C_TITLE_TOKENS.test(String(t || '')));
  if (icp.target_audience_type === 'b2c' || titleLooksB2C) {
    if (task?.id) await needsInputTask(task.id, 'TAM estimate skipped — B2C audience (Apollo is B2B-only)');
    return null;
  }
  const hasTitles = Array.isArray(icp.apollo_titles) && icp.apollo_titles.length > 0;
  const hasRole   = (typeof icp.role === 'string' && icp.role.trim()) ||
    (Array.isArray(icp.person_seniorities) && icp.person_seniorities.length > 0);
  if (!hasTitles && !hasRole) {
    if (task?.id) await needsInputTask(task.id, 'Missing ICP titles/roles — cannot estimate TAM');
    return null;
  }
  if (!process.env.APOLLO_API_KEY) throw new Error('APOLLO_API_KEY not set — cannot probe TAM slices');

  // expandEU: reuse the same EU-chip fan-out fetchLeadsFromApollo uses so geo
  // behaves identically across the two paths.
  const expandEU = list => (list || []).flatMap(g => (/^european union$/i.test(g) || /^europe$/i.test(g)) ? EU_COUNTRIES : [g])
    .filter((g, i, a) => a.indexOf(g) === i);

  // ── Adjacent-industry taxonomy (grounded in Apollo's real industry values) ──
  // Policy: broaden the ROLE (titles), keep the market (industry) but widen it to
  // the neighbouring verticals. suggestIndustries() returns canonical Apollo
  // industry names that co-occur with the seed — free (no credits). The seed
  // itself always leads. Empty/failed → just the seed (or nothing if no seed).
  const seedIndustry = icpIndustrySeed(icp);
  let adjacentIndustries = [];
  if (seedIndustry) {
    let live = [];
    try { live = await fetchAdjacentIndustries(seedIndustry, 5); } catch (e) { console.warn('[tam_estimate] fetchAdjacentIndustries failed:', e.message); }
    adjacentIndustries = (live.length ? live : [seedIndustry])
      .map(s => String(s || '').trim()).filter(Boolean)
      .filter((s, i, a) => a.findIndex(x => x.toLowerCase() === s.toLowerCase()) === i)
      .slice(0, 5);
    console.log(`[tam_estimate] seed industry "${seedIndustry}" → adjacent: ${JSON.stringify(adjacentIndustries)}`);
  }
  const allowedInd = new Set(adjacentIndustries.map(s => s.toLowerCase()));

  // ── Deterministic broad slice (also the Claude-failure fallback) ──────────
  // Broaden titles; keep industry scoped to the adjacent verticals (not dropped).
  const broadFallback = () => {
    const p = {};
    if (hasTitles) p.person_titles = icp.apollo_titles;
    if (Array.isArray(icp.person_seniorities) && icp.person_seniorities.length) p.person_seniorities = icp.person_seniorities;
    if (adjacentIndustries.length) p.q_organization_keyword_tags = adjacentIndustries;
    if (Array.isArray(icp.apollo_geography) && icp.apollo_geography.length) p.organization_locations = expandEU(icp.apollo_geography);
    if (Array.isArray(icp.apollo_employee_ranges) && icp.apollo_employee_ranges.length) p.organization_num_employees_ranges = icp.apollo_employee_ranges;
    return p;
  };

  // ── 1. Claude query-planner ───────────────────────────────────────────────
  let plan = null;
  try {
    const anthropic = makeAnthropic();
    const userPrompt = `ICP (Apollo fields):\n${JSON.stringify({
      apollo_titles:           icp.apollo_titles || null,
      person_seniorities:      icp.person_seniorities || null,
      apollo_geography:        icp.apollo_geography || null,
      apollo_employee_ranges:  icp.apollo_employee_ranges || null,
      apollo_keyword:          icpIndustryLabel(icp),
      apollo_revenue_range:    icp.apollo_revenue_range || null,
      role:                    icp.role || null,
      company_size:            icp.company_size || null
    }, null, 2)}\n\nSEED INDUSTRY (use alone on the floor slice): ${seedIndustry ? JSON.stringify(seedIndustry) : 'none'}\nADJACENT INDUSTRIES (real Apollo values — use these on every broad slice's q_organization_keyword_tags): ${adjacentIndustries.length ? JSON.stringify(adjacentIndustries) : 'none (omit industry on broad slices)'}`;
    const message = await claudeMessage(anthropic, {
      model: 'claude-sonnet-4-6', max_tokens: 1500, temperature: 0,
      system: TAM_PLANNER_SYSTEM,
      messages: [{ role: 'user', content: userPrompt }]
    }, 'tam_estimate');
    plan = extractJsonObject(message.content[0].text);
  } catch (e) {
    console.warn(`[tam_estimate] planner failed (${e.claudeErrorKind || 'error'}): ${e.message} — using deterministic broad slice`);
  }

  // ── 2. Build slice list (planner output, else deterministic fallback) ─────
  let sliceDefs;
  let tamSource;
  if (plan && Array.isArray(plan.slices) && plan.slices.length) {
    sliceDefs = plan.slices
      .filter(s => s && s.payload && typeof s.payload === 'object')
      .map(s => {
        const p = { ...s.payload };
        if (Array.isArray(p.organization_locations)) p.organization_locations = expandEU(p.organization_locations);
        // Normalize department slugs (LLM often emits human phrases Apollo zeroes).
        if (p.person_department_or_subdepartments !== undefined) {
          const depts = normalizeDepartments(p.person_department_or_subdepartments);
          if (depts.length) p.person_department_or_subdepartments = depts;
          else delete p.person_department_or_subdepartments;
        }
        return { label: String(s.label || 'slice').slice(0, 60), payload: sanitizeApolloPayload(p).payload };
      })
      // Drop unbounded slices: a slice with seniorities but NO titles and NO
      // department matches millions of people (e.g. "all VPs") and is not a
      // believable market — it would blow up the TAM. Require titles or dept.
      .filter(s => {
        const p = s.payload;
        const hasTitles = Array.isArray(p.person_titles) && p.person_titles.length > 0;
        const hasDept   = Array.isArray(p.person_department_or_subdepartments) && p.person_department_or_subdepartments.length > 0;
        if (!hasTitles && !hasDept) {
          console.warn(`[tam_estimate] dropping unbounded slice "${s.label}" (seniority-only, no titles/dept)`);
          return false;
        }
        return Object.keys(p).length > 0;
      })
      // Enforce the industry policy deterministically (don't rely on the LLM):
      // the floor slice uses the single seed industry; every broad slice's
      // industry is SNAPPED to the canonical adjacent set (values not in the
      // Apollo taxonomy are dropped) and backfilled with the adjacent set if the
      // LLM's values don't match — so we keep the industry, broadened, never
      // dropped, and always grounded in real Apollo values.
      .map(s => {
        const isFloor = /floor|exact|narrow/i.test(s.label);
        if (isFloor) {
          if (seedIndustry) s.payload.q_organization_keyword_tags = [seedIndustry];
        } else if (adjacentIndustries.length) {
          const cur = Array.isArray(s.payload.q_organization_keyword_tags)
            ? s.payload.q_organization_keyword_tags.filter(v => allowedInd.has(String(v).trim().toLowerCase()))
            : [];
          s.payload.q_organization_keyword_tags = cur.length ? cur : adjacentIndustries.slice();
        }
        return s;
      });
    tamSource = 'llm_broadened_apollo';
  }
  if (!sliceDefs || !sliceDefs.length) {
    sliceDefs = [{ label: 'Broad (deterministic)', payload: sanitizeApolloPayload(broadFallback()).payload }];
    tamSource = 'apollo_broad_fallback';
  }

  // ── 3. Probe each slice for its real total_entries ────────────────────────
  const slices = [];
  for (const s of sliceDefs) {
    const total = await apolloCountForPayload(s.payload);
    const keys = Object.keys(s.payload);
    slices.push({
      label: s.label,
      total,
      payload_summary: keys.map(k => `${k}:${JSON.stringify(s.payload[k])}`).join(' · ').slice(0, 240)
    });
    console.log(`[tam_estimate] slice "${s.label}" → ${total}`);
  }

  // ── 4. Grounded aggregation — MEDIAN of the broad slices ──────────────────
  // Robust to both a single explosive slice (e.g. an over-broad "operations"
  // slice that hits 170K) and a single narrow one. Taking the max made the
  // headline swing 50× between runs; the median of the broad (non-floor) slice
  // counts is stable and defensible — it's the middle real Apollo count across
  // several ways of drawing the same market. Never below the narrow floor.
  const floorSlice = slices.find(s => /floor|exact|narrow/i.test(s.label));
  const tamFloor   = floorSlice ? floorSlice.total : 0;
  let broadVals    = slices.filter(s => s !== floorSlice).map(s => s.total).filter(n => n > 0).sort((a, b) => a - b);
  // Drop dud broad slices — ones the LLM mis-built that barely broadened (< 20%
  // of the top broad slice). Without this an occasional near-floor slice drags
  // the median down and reintroduces run-to-run wobble.
  if (broadVals.length > 2) {
    const topBroad = broadVals[broadVals.length - 1];
    broadVals = broadVals.filter(n => n >= topBroad * 0.2);
  }
  const median = broadVals.length
    ? (broadVals.length % 2
        ? broadVals[(broadVals.length - 1) / 2]
        : Math.round((broadVals[broadVals.length / 2 - 1] + broadVals[broadVals.length / 2]) / 2))
    : 0;
  let tamTotal = median || tamFloor;
  if (tamFloor > tamTotal) tamTotal = tamFloor;   // never shrink below the floor
  if (!(tamTotal > 0)) tamTotal = tamFloor;        // all-zero → floor (portal falls back)

  let confidence = Number(plan?.confidence);
  if (!Number.isFinite(confidence) || confidence < 1 || confidence > 10) confidence = null;

  const recommendedOutreach = computeRecommendedOutreach(tamTotal);
  console.log(`[tam_estimate] TAM=${tamTotal} (floor=${tamFloor}, median of [${broadVals.join(',')}], src=${tamSource}), outreach=${recommendedOutreach}/mo`);

  const result = {
    tam_total: tamTotal,
    tam_floor: tamFloor,
    recommendedOutreach,
    tam_source: tamSource,
    confidence,
    reasoning: (plan && typeof plan.reasoning === 'string') ? plan.reasoning.slice(0, 400) : null,
    slices
  };
  if (researchError) result.research_error = researchError;
  return result;
}

async function handleWebinarTitles(task, job) {
  const extracted = job.extracted_data;
  if (!extracted) throw new Error('webinar_titles: extracted_data missing');
  const company = extracted.prospect?.company || job.prospect_company || job.prospect_website || 'Your Company';
  const result = await generateWebinarTitles(extracted, company, job);
  return result;
}

async function handleRoiModel(task, job) {
  const extracted = job.extracted_data;
  // Precedence matches resolveRoiSeed: a rep (or agent) override wins over what
  // extract found. Without this the task stays parked in needs_input forever —
  // setting roi_ltv fixed the portal display but a rerun still hard-failed here.
  const overrideLtv = extracted?._overrides?.roi_ltv;
  // Brief schema stores under metrics; spec schema uses business — support both
  const rawLtv = (overrideLtv !== undefined && overrideLtv !== null && overrideLtv !== '')
    ? overrideLtv
    : (extracted?.metrics?.ltv || extracted?.business?.ltv);

  if (!rawLtv) {
    await needsInputTask(task.id, 'Missing: LTV — rep must enter manually');
    return null; // signal needs_input
  }
  const ltv = parseLtv(rawLtv);
  if (!ltv) {
    await needsInputTask(task.id, `Could not parse LTV from "${rawLtv}" — rep must enter manually`);
    return null;
  }

  const closeRate = parseRate(extracted?.metrics?.close_rate || extracted?.business?.close_rate, 0.20);
  const showRate  = parseRate(extracted?.metrics?.show_rate  || extracted?.business?.show_rate,  0.70);
  const projections = calcRoiProjections(ltv, closeRate, showRate);

  if (!ROI_MODEL_TEMPLATE) ROI_MODEL_TEMPLATE = ensureTemplate('roi_model.html');
  if (!ROI_MODEL_TEMPLATE) throw new Error('roi_model.html template not loaded');

  const company = extracted?.prospect?.company || job.prospect_company || 'Your Company';
  const htmlContent = interpolate(ROI_MODEL_TEMPLATE, {
    COMPANY_NAME:     company,
    LTV:              ltv,
    CLOSE_RATE:       Math.round(closeRate * 100),
    SHOW_RATE:        Math.round(showRate * 100),
    REVENUE_6MO:      projections.revenue_6mo.toLocaleString(),
    REVENUE_12MO:     projections.revenue_12mo.toLocaleString(),
    REVENUE_24MO:     projections.revenue_24mo.toLocaleString(),
    REV1_PER_WEBINAR: projections.rev1_per_webinar.toLocaleString(),
    REV2_PER_WEBINAR: projections.rev2_per_webinar.toLocaleString(),
    CLOSE_RATE_SOURCE: (extracted?.metrics?.close_rate || extracted?.business?.close_rate) ? 'extracted from transcript' : 'default (20%)',
    SHOW_RATE_SOURCE:  (extracted?.metrics?.show_rate  || extracted?.business?.show_rate)  ? 'extracted from transcript' : 'default (70%)'
  });

  const storagePath = `${job.id}/roi_model.html`;
  const publicUrl = await storageUpload(storagePath, htmlContent);
  console.log(`[roi_model] Uploaded: ${publicUrl}`);

  return {
    url: publicUrl,
    inputs_used: {
      ltv, close_rate: closeRate, show_rate: showRate,
      close_rate_source: (extracted?.metrics?.close_rate || extracted?.business?.close_rate) ? 'extracted' : 'default',
      show_rate_source:  (extracted?.metrics?.show_rate  || extracted?.business?.show_rate)  ? 'extracted' : 'default'
    },
    projections
  };
}

async function handleCalendarVisual(task, job) {
  // Fetch dependencies
  const webinarTitlesTask = await getTaskOutput(job.id, 'webinar_titles');
  if (!webinarTitlesTask || webinarTitlesTask.status !== 'completed') {
    throw new Error('DEPS_PENDING: calendar_visual waiting for webinar_titles');
  }
  return renderCalendarVisualAsset(job, webinarTitlesTask.output_data);
}

/**
 * Builds and uploads the shareable calendar page. Shared by the pipeline task
 * and by refreshCalendarVisualAsset, which re-renders it after a rep edit
 * reusing the stored reminder emails and date — so an edit costs no Claude call.
 */
async function renderCalendarVisualAsset(job, webinarTitlesOutput, reuse = {}) {
  // calendar_blockers is the most common drift wrapper-key the model returned before
  // the generator-side normalizer landed. Old jobs still have output_data shaped that
  // way; effectiveInviteVariant accepts it so they recover without a full rerun.
  // It also applies the rep's title/description edits: this page ignored them,
  // so the link a rep sent kept the AI title after they had fixed it.
  const eff = effectiveInviteVariant(job, webinarTitlesOutput);
  if (!eff) throw new Error('calendar_visual: no title variant found');
  const variant = eff.variant;

  const extracted = job.extracted_data || {};
  const hostName  = job.research_data?.host?.name || extracted.prospect?.name || job.prospect_company || 'Your Host';
  const prospectCompany = extracted.prospect?.company || job.prospect_company || '';
  // Fall back to what the prospect sells, never to a line about webinars — that
  // one described Quantum Scaling, not the host.
  const hostBio   = job.research_data?.host?.bio
                 || extracted.prospect?.offer_description
                 || (prospectCompany && prospectCompany !== hostName ? `${hostName}, ${prospectCompany}.` : '');

  // Generate reminder emails via AI prompt
  let emails = reuse.emails;
  if (!emails) {
    const emailsResult = await generateReminderEmails(
      eff.title, hostName,
      extracted.result_delivered || extracted.angle?.result,
      extracted.customer_pain   || extracted.angle?.pain,
      prospectCompany
    ).catch(e => { console.warn('[calendar_visual] email gen failed:', e.message); return null; });
    emails = emailsResult?.emails || [];
  }

  // Next Tuesday ~3 weeks from now
  let dateStr = reuse.dateStr;
  if (!dateStr) {
    const eventDate = new Date();
    eventDate.setDate(eventDate.getDate() + 21);
    while (eventDate.getDay() !== 2) eventDate.setDate(eventDate.getDate() + 1);
    dateStr = eventDate.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) + ' · 7:00 – 8:00pm';
  }

  if (!CALENDAR_VISUAL_TEMPLATE) CALENDAR_VISUAL_TEMPLATE = ensureTemplate('calendar_visual.html');
  if (!CALENDAR_VISUAL_TEMPLATE) throw new Error('calendar_visual.html template not loaded');

  // Compose description from the 12-field variant in the same order as the
  // portal renderer (`buildGeneratedDesc` in mockup-portal.html): opener →
  // proof story → contrast frame → session promise → RSVP → bullets → reframe
  // → urgency close → P.S. → For: line. The legacy `variant.description ‖
  // variant.hook+bullets+for_line` fallback was deleted along with the old
  // 4-field schema — any variant reaching here must have the 12-field shape
  // (enforced by the per-variant guard in generateWebinarTitles).
  // A rep-written description is rich HTML from the portal's editor; it is
  // sanitised again here because API writes never pass through that editor.
  let descriptionHtml;
  if (eff.descHtml) {
    descriptionHtml = /<[a-zA-Z][^>]*>/.test(eff.descHtml)
      ? sanitizeRichHtml(eff.descHtml)
      : eff.descHtml.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  } else {
    const bullets = Array.isArray(variant.bullets) ? variant.bullets : [];
    const description = [
      variant.conditional_opener,
      variant.proof_story,
      variant.contrast_frame,
      variant.session_promise,
      variant.rsvp_block,
      bullets.join('\n'),
      variant.reframe_line,
      variant.urgency_close,
      variant.ps_replay,
      variant.for_line ? `For: ${variant.for_line}` : null,
    ].filter(Boolean).join('\n\n');
    descriptionHtml = description.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  }

  const htmlContent = interpolate(CALENDAR_VISUAL_TEMPLATE, {
    EVENT_TITLE:       (eff.title || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    EVENT_DATE:        dateStr,
    EVENT_DESCRIPTION: descriptionHtml,
    HOST_NAME:         (hostName || '').replace(/</g, '&lt;'),
    HOST_BIO:          (hostBio  || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    EMAILS_JSON:       JSON.stringify(emails)
  });

  const storagePath = `${job.id}/calendar_visual.html`;
  const publicUrl   = await storageUpload(storagePath, htmlContent);
  console.log(`[calendar_visual] Uploaded: ${publicUrl}`);
  // Portal reads `emails` (for reminder copy) and `title`; everything else in
  // the calendar invite UI is rendered from webinar_titles directly. Legacy
  // `hook`/`bullets`/`for_line` keys removed with the 4-field schema cleanup.
  return {
    url:        publicUrl,
    title:      eff.title,
    host_name:  hostName,
    event_date: dateStr,
    emails:     emails,
  };
}

// Re-render the shareable calendar page after the rep (or an agent) edits the
// invite title or description. Best-effort and free: it reuses the stored
// emails and date. Does nothing until the pipeline has built the page once.
async function refreshCalendarVisualAsset(jobId) {
  const [job, tasks] = await Promise.all([getJob(jobId), getTasksByJobId(jobId)]);
  if (!job) return null;
  const wt = tasks.find(t => t.task_type === 'webinar_titles');
  const cv = tasks.find(t => t.task_type === 'calendar_visual');
  if (!wt || wt.status !== 'completed' || !cv || cv.status !== 'completed' || !cv.output_data) return null;
  const out = await renderCalendarVisualAsset(job, wt.output_data,
    { emails: cv.output_data.emails || [], dateStr: cv.output_data.event_date || null });
  await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${cv.id}`,
    { output_data: out, asset_url: out.url, updated_at: new Date().toISOString() },
    { 'Prefer': 'return=minimal' });
  console.log(`[calendar_visual] Re-rendered for job ${jobId} after an invite edit: "${out.title}"`);
  return out;
}

// ── Stage orchestration — spawn new tasks when dependencies are met ───────────
// Apollo-exact TAM below this auto-escalates to the grounded LLM estimate.
// Portal quality bar is a headline of 50-100k; below ~30k the number does more
// harm than good. Tunable without a deploy via env.
const TAM_ESCALATION_FLOOR = Number(process.env.TAM_ESCALATION_FLOOR || 30000);

async function checkAndSpawnStageTasks(jobId) {
  const tasks = await getTasksByJobId(jobId);
  const byType = {};
  tasks.forEach(t => { byType[t.task_type] = t; });

  // 'skipped' is what Rerun TAM → Apollo Exact writes on tam_estimate. Leaving
  // it out meant such a job could never reach completed, and its portal polled
  // (and repainted) every 3s forever.
  const isTerminal = s => ['completed', 'failed', 'needs_input', 'skipped'].includes(s);

  // Stage 2: spawn when extract is completed
  const extractDone = byType['extract']?.status === 'completed';
  if (extractDone) {
    // tam_estimate (LLM-broadened TAM) only spawns when the rep chose the 'llm'
    // method at job creation (default). 'apollo' skips it, so the portal falls
    // back to Apollo's exact lead_list total.
    const jobRow = await getJob(jobId);
    const tamMethod = jobRow?.extracted_data?.tam_method || 'llm';
    const stage2Types = ['brand_scrape', 'lead_list', 'webinar_titles', 'roi_model'];
    if (tamMethod !== 'apollo') stage2Types.push('tam_estimate');
    const toCreate = stage2Types.filter(t => !byType[t]);
    if (toCreate.length) {
      console.log(`[orchestrator] Spawning Stage 2 tasks: ${toCreate.join(', ')}`);
      await createTasks(jobId, toCreate);
    }
  }

  // ── TAM auto-escalation ─────────────────────────────────────────────────────
  // An Apollo-exact headline is honest but frequently uselessly small: a tightly
  // drawn ICP can land at a few thousand, which reads to a prospect as "your
  // market is too small to bother with" — a disqualification caused by how the
  // filters were drawn, not by the market. Reps land in the 50-100k band by hand
  // (Ryan's TrackDeep portal showed 55k against an Apollo-narrow 23k). So when
  // the exact count comes in under the floor, run the Market Research TAM
  // (industry-by-industry sizing from public statistics, falling back to the
  // grounded Apollo slices), rather than leave the small number standing.
  //
  // Only for method 'apollo' — the AI methods already do this — and never when
  // the rep has set tam_total by hand.
  const leadListDone = byType['lead_list'] && byType['lead_list'].status === 'completed';
  if (leadListDone && !byType['tam_estimate']) {
    const jobRow2 = await getJob(jobId);
    const ext2    = (jobRow2 && jobRow2.extracted_data) || {};
    const method2 = ext2.tam_method || 'apollo';
    const manualTam = ext2._overrides && ext2._overrides.tam_total;
    if (method2 === 'apollo' && !manualTam) {
      const total = Number(byType['lead_list'].output_data && byType['lead_list'].output_data.total);
      if (Number.isFinite(total) && total > 0 && total < TAM_ESCALATION_FLOOR) {
        console.log(`[orchestrator] Apollo TAM ${total} below floor ${TAM_ESCALATION_FLOOR} — escalating to Market Research TAM`);
        await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
          extracted_data: {
            ...ext2,
            tam_method: 'research',
            // Recorded so the portal can badge it and nobody wonders why the
            // method changed on its own.
            _tam_auto_escalated: { from: 'apollo', apollo_total: total, floor: TAM_ESCALATION_FLOOR, at: new Date().toISOString() }
          },
          updated_at: new Date().toISOString()
        });
        await createTasks(jobId, ['tam_estimate']);
        byType['tam_estimate'] = { task_type: 'tam_estimate', status: 'pending' };
      }
    }
  }

  // Stage 3: spawn when brand_scrape is terminal AND webinar_titles completed AND prospect_research terminal
  const brandScrapeTerminal = byType['brand_scrape'] && isTerminal(byType['brand_scrape'].status);
  const webinarTitlesDone   = byType['webinar_titles']?.status === 'completed';
  const prospectResearchTerminal = !byType['prospect_research'] || isTerminal(byType['prospect_research'].status);

  if (brandScrapeTerminal && webinarTitlesDone && prospectResearchTerminal) {
    const stage3Types = ['calendar_visual'];
    const toCreate = stage3Types.filter(t => !byType[t]);
    if (toCreate.length) {
      console.log(`[orchestrator] Spawning Stage 3 tasks: ${toCreate.join(', ')}`);
      await createTasks(jobId, toCreate);
    }
  }

  // Update job status: completed when all created tasks are terminal
  const allTasks = await getTasksByJobId(jobId);
  if (allTasks.length > 0 && allTasks.every(t => isTerminal(t.status))) {
    const anyFailed = allTasks.some(t => t.status === 'failed');
    const finalStatus = anyFailed ? 'failed' : 'completed';
    // Notify only when the job actually becomes completed. Two steps finishing
    // together each run this check (one after the other, under withJobLock),
    // and the second must not send a second "Analysis complete".
    const before = await getJob(jobId);
    await updateJobStatus(jobId, finalStatus);
    // Phase 4: fire job_complete notification
    if (finalStatus === 'completed' && before?.status !== 'completed') {
      const jobRow = await supabaseRequest('GET', `/rest/v1/jobs?id=eq.${jobId}&select=prospect_email,prospect_company,rep_name`);
      const j = (jobRow.body || [])[0] || {};
      const label = j.prospect_company || j.prospect_email || jobId;
      await createNotification({
        type:  'job_complete',
        title: `Analysis complete: ${label}`,
        body:  `Deal Forge job finished for ${j.prospect_email || 'unknown'}`,
        jobId: jobId,
        repId: j.rep_name || null
      });
    }
  }
}

// ── Worker loop ───────────────────────────────────────────────────────────────
// Runs a job's independent steps side by side, up to WORKER_CONCURRENCY at once
// across all jobs. It used to run one step at a time, oldest first, so a job
// waited on every step before it — and on every step of a job started a moment
// earlier. A step still only starts once each step it reads from has settled
// (STEP_DEPENDS_ON). That is the order the one-at-a-time queue produced, so no
// step sees different inputs: the invite copy still reads the finished brand
// and host research. Apollo steps stay one at a time across all jobs, so Apollo
// load and credit use don't change (they are short and off the critical path).
const WORKER_CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 4);
const STEP_DEPENDS_ON = {
  brand_scrape:    ['extract'],
  lead_list:       ['extract', 'tam_estimate'],                         // reads the research keywords (tam_research §13)
  roi_model:       ['extract'],
  tam_estimate:    ['extract'],
  webinar_titles:  ['extract', 'brand_scrape', 'prospect_research'],   // reads brand_data + research_data
  calendar_visual: ['webinar_titles', 'brand_scrape', 'prospect_research']
};
const ONE_AT_A_TIME_GROUPS = [['lead_list', 'tam_estimate']];          // both search Apollo
// A research-method tam_estimate is mostly web research (3-4 min) with a few
// free Apollo counts at the end, so it runs outside the Apollo lane. Holding
// the lane would park every other job's lead list behind it.
const TAM_RESEARCH_LANE = 'tam_estimate:research';
async function getResearchTamJobIds(jobIds) {
  if (!jobIds.length) return new Set();
  try {
    const r = await supabaseRequest('GET',
      `/rest/v1/jobs?id=in.(${jobIds.join(',')})&select=id,tam_method:extracted_data->>tam_method`);
    const rows = Array.isArray(r.body) ? r.body : [];
    return new Set(rows.filter(j => j.tam_method === 'research').map(j => j.id));
  } catch (e) {
    console.warn('[worker] reading TAM methods failed — keeping TAM in the Apollo lane:', e.message);
    return new Set();
  }
}
const STEP_SETTLED = ['completed', 'failed', 'needs_input', 'skipped'];

// A dependency that was never created doesn't hold a step back (as before).
function stepReady(task, jobTasks) {
  return (STEP_DEPENDS_ON[task.task_type] || []).every(dep => {
    const d = jobTasks.find(t => t.task_type === dep);
    return !d || STEP_SETTLED.includes(d.status);
  });
}

async function getTasksForJobs(jobIds) {
  if (!jobIds.length) return [];
  const r = await supabaseRequest('GET',
    `/rest/v1/tasks?job_id=in.(${jobIds.join(',')})&select=id,job_id,task_type,status`);
  return Array.isArray(r.body) ? r.body : [];
}

// Two steps of one job can finish together. Their stage checks run one after
// the other, so the next stage is spawned and the job completed (with its
// notification) exactly once.
const _jobLocks = new Map();
function withJobLock(jobId, fn) {
  const run = (_jobLocks.get(jobId) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  _jobLocks.set(jobId, tail);
  tail.then(() => { if (_jobLocks.get(jobId) === tail) _jobLocks.delete(jobId); });
  return run;
}

const runningTasks = new Map();   // task id → task_type (or TAM_RESEARCH_LANE), for steps running in this process
let schedulerBusy = false, rescanRequested = false;
let workerStopping = false;       // set on SIGTERM: a step finishing while we drain must not claim more

async function processNextTask() {
  if (workerStopping) return;
  if (schedulerBusy) { rescanRequested = true; return; }
  if (runningTasks.size >= WORKER_CONCURRENCY) return;
  schedulerBusy = true;
  try {
    const pending = await getPendingTasks(50);
    if (!pending.length) return;
    const jobTasks = {};
    (await getTasksForJobs([...new Set(pending.map(t => t.job_id))]))
      .forEach(t => { (jobTasks[t.job_id] = jobTasks[t.job_id] || []).push(t); });
    const researchTamJobs = await getResearchTamJobIds(
      [...new Set(pending.filter(t => t.task_type === 'tam_estimate').map(t => t.job_id))]);

    for (const task of pending) {             // oldest first, as before
      if (runningTasks.size >= WORKER_CONCURRENCY) break;
      if (runningTasks.has(task.id)) continue;  // recovery reset it while it still runs here
      if (!stepReady(task, jobTasks[task.job_id] || [])) continue;
      const lane = (task.task_type === 'tam_estimate' && researchTamJobs.has(task.job_id))
        ? TAM_RESEARCH_LANE : task.task_type;
      const group = ONE_AT_A_TIME_GROUPS.find(g => g.includes(lane));
      if (group && [...runningTasks.values()].some(type => group.includes(type))) continue;
      if (!(await claimTask(task.id))) continue; // another instance took it (deploy overlap)
      runningTasks.set(task.id, lane);
      runTask(task)
        .catch(e => console.error('[worker] Uncaught error:', e.message))
        .finally(() => {
          runningTasks.delete(task.id);
          // A finished step may unblock others: look now, not on the next tick.
          processNextTask().catch(e => console.error('[worker] Scheduler error:', e.message));
        });
    }
  } catch (e) {
    console.error('[worker] Scheduler error:', e.message);
  } finally {
    schedulerBusy = false;
    if (rescanRequested) {
      rescanRequested = false;
      setImmediate(() => processNextTask().catch(e => console.error('[worker] Scheduler error:', e.message)));
    }
  }
}

// One claimed step, start to finish. Runs alongside others (processNextTask).
async function runTask(task) {
  // Read the job after the claim: every step this one waits on has settled, so
  // their writes (brand_data, research_data, the brief) are already here.
  const job = await getJob(task.job_id);
  if (!job) { await retryOrFailTask(task, 'Parent job not found'); return; }

  console.log(`[worker] Running ${task.task_type} (task ${task.id}) for job ${task.job_id} — ${runningTasks.size} running`);

  try {
    let output = null;
    let assetUrl = null;

    switch (task.task_type) {
      case 'extract':           output = await handleExtract(task, job);           break;
      case 'prospect_research': output = await handleProspectResearch(task, job);  break;
      case 'brand_scrape':      output = await handleBrandScrape(task, job);       break;
      case 'lead_list':         output = await handleLeadList(task, job);          break;
      case 'tam_estimate':      output = await handleTamEstimate(task, job);       break;
      case 'webinar_titles':    output = await handleWebinarTitles(task, job);     break;
      case 'roi_model':         output = await handleRoiModel(task, job);          break;
      case 'calendar_visual':   output = await handleCalendarVisual(task, job);    break;
      default: throw new Error(`Unknown task type: ${task.task_type}`);
    }

    // null output = handler set its own status (needs_input) — don't override
    if (output !== null) {
      if (output?.url) assetUrl = output.url;
      await completeTask(task.id, output, assetUrl);
      console.log(`[worker] ✓ ${task.task_type} completed`);
    }

  } catch(e) {
    console.error(`[worker] ✗ ${task.task_type} failed:`, e.message);
    // DEPS_PENDING = dependency not ready yet, reschedule in ~15s (not a real failure)
    if (e.message?.includes('not yet completed') || e.message?.includes('DEPS_PENDING')) {
      await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${task.id}`, {
        status: 'pending', started_at: null, updated_at: new Date().toISOString()
      });
      console.log(`[worker] ↻ ${task.task_type} rescheduled (deps not ready)`);
    } else {
      // Retry up to max_attempts, then fail permanently
      await retryOrFailTask(task, e.message);
    }
  }

  // Always check if new stage tasks should be spawned
  await withJobLock(task.job_id, () => checkAndSpawnStageTasks(task.job_id));
}

// ── Recovery cron — reset stuck processing tasks (>10 min) ───────────────────
async function resetStuckTasks() {
  try {
    const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const r = await supabaseRequest('PATCH',
      `/rest/v1/tasks?status=eq.processing&started_at=lt.${cutoff}`,
      { status: 'pending', started_at: null, updated_at: new Date().toISOString() },
      { 'Prefer': 'return=minimal' }
    );
    if (r.status < 400) console.log('[recovery] Reset stuck tasks (if any)');
  } catch(e) { console.warn('[recovery] Failed:', e.message); }
}

// ── PHASE 2: Call Library sync ─────────────────────────────────────────────────
// Pulls the most recent 100 Fireflies transcripts, computes a Q-Score (0-100)
// based on structural signals (no Claude call — fast + free), classifies call type,
// then upserts into the Supabase `calls` table.
// Rules for Q-Score:
//   +25  has shorthand_bullet notes (action items / detailed notes)
//   +20  has overview (metrics overview summary)
//   +15  has short_summary
//   +10  duration >= 20 min  (longer = more context)
//   +10  has >= 1 attendee with email
//   +5   title contains known call keywords (discovery, strategy, BEC, evaluation)
//   +5   has action_items
//   Deductions:
//   -20  duration < 5 min (likely accidental recording)
//   -10  title contains admin/internal keywords (standup, sync, team)
// Score range: 0–100 (clamped)
// Call type classification rules:
//   'bec'       — title matches: discovery, evaluation, bec, strategy session, call 1, consultation
//   'follow_up' — title matches: follow.?up, call 2, call 3, debrief, check.?in, proposal
//   'admin'     — title matches: standup, team, sync, internal, interview, 1.?on.?1
//   'unclassified' — default fallback
function classifyCallType(title = '') {
  const t = title.toLowerCase();
  if (/discovery|evaluation|bec|strategy session|call[\s_-]?1\b|consultation|intro call|intake/i.test(t)) return 'bec';
  if (/follow[\s-]?up|call[\s_-]?[23456]|debrief|check[\s-]?in|proposal|closing|pitch/i.test(t)) return 'follow_up';
  if (/standup|stand-up|team|internal|interview|1[\s-]on[\s-]1|onboard|training/i.test(t)) return 'admin';
  return 'unclassified';
}

function computeQScore(transcript) {
  let score = 0;
  const reasons = [];
  const s = transcript.summary || {};
  const dur = transcript.duration || 0;
  const title = (transcript.title || '').toLowerCase();
  const attendees = (transcript.meeting_attendees || []).filter(a => a.email);

  if (s.shorthand_bullet && s.shorthand_bullet.trim().length > 50) { score += 25; reasons.push('has detailed notes'); }
  if (s.overview         && s.overview.trim().length > 30)          { score += 20; reasons.push('has metrics overview'); }
  if (s.short_summary    && s.short_summary.trim().length > 30)     { score += 15; reasons.push('has summary'); }
  if (s.action_items     && s.action_items.trim().length > 10)      { score +=  5; reasons.push('has action items'); }
  if (dur >= 20)  { score += 10; reasons.push(`long call (${dur.toFixed(0)} min)`); }
  if (attendees.length >= 1) { score += 10; reasons.push(`${attendees.length} attendee email(s)`); }
  if (/discovery|evaluation|bec|strategy|consultation/i.test(title)) { score += 5; reasons.push('BEC/strategy keyword in title'); }

  // Deductions
  if (dur > 0 && dur < 5) { score -= 20; reasons.push('very short call (<5 min)'); }
  if (/standup|internal|team sync|interview/i.test(title)) { score -= 10; reasons.push('admin/internal call'); }

  return { q_score: Math.max(0, Math.min(100, score)), q_reasons: reasons };
}

async function syncFirefliesToCallLibrary() {
  console.log('[CallLib] Starting Fireflies sync...');
  const FULL_FIELDS = `id title duration date meeting_attendees { name email }
    summary { shorthand_bullet overview short_summary action_items }`;
  let allTranscripts = [];
  try {
    const d1 = await firefliesQuery(`{ transcripts(limit: 50) { ${FULL_FIELDS} } }`, {});
    allTranscripts.push(...(d1?.transcripts || []));
    const d2 = await firefliesQuery(`{ transcripts(limit: 50, skip: 50) { ${FULL_FIELDS} } }`, {});
    allTranscripts.push(...(d2?.transcripts || []));
  } catch(e) {
    console.error('[CallLib] Fireflies fetch error:', e.message);
    return [];
  }
  console.log(`[CallLib] Fetched ${allTranscripts.length} transcripts from Fireflies`);

  const upserted = [];
  for (const t of allTranscripts) {
    if (!t.id) continue;
    const { q_score, q_reasons } = computeQScore(t);
    const call_type = classifyCallType(t.title);
    // default status: admin → skipped, BEC/follow_up with q >= 50 → pending_review, else → pending_review
    const status = call_type === 'admin' && q_score < 30 ? 'skipped' : 'pending_review';

    const row = {
      id:           t.id,
      title:        t.title || '(untitled)',
      duration:     t.duration || null,
      date:         t.date ? new Date(t.date).toISOString() : null,
      attendees:    JSON.stringify(t.meeting_attendees || []),
      summary:      JSON.stringify(t.summary || {}),
      call_type,
      q_score,
      q_reasons:    JSON.stringify(q_reasons),
      status,
      synced_at:    new Date().toISOString(),
      raw_fireflies: JSON.stringify(t)
    };

    try {
      const r = await supabaseRequest('POST', '/rest/v1/calls', row,
        { 'Prefer': 'return=minimal,resolution=merge-duplicates', 'Content-Profile': 'public' });
      if (r.status < 300) { upserted.push({ id: t.id, title: t.title, call_type, q_score, status }); }
      else {
        if (upserted.length === 0) console.warn(`[CallLib] First upsert error body:`, JSON.stringify(r.body).slice(0,300));
        console.warn(`[CallLib] Upsert failed for ${t.id}: ${r.status}`);
      }
    } catch(e) { console.warn(`[CallLib] Upsert error for ${t.id}:`, e.message); }
  }
  console.log(`[CallLib] Sync complete: ${upserted.length}/${allTranscripts.length} upserted`);

  // Phase 4: fire in-app notifications for newly upserted BEC calls
  const newBecs = upserted.filter(u => u.call_type === 'bec');
  for (const bec of newBecs.slice(0, 5)) { // cap at 5 per sync to avoid flood
    await createNotification({
      type:   'new_bec',
      title:  `New BEC: ${bec.title}`,
      body:   `Q-Score: ${bec.q_score} · Status: ${bec.status}`,
      callId: bec.id
    });
  }
  if (newBecs.length > 0) console.log(`[CallLib] Fired ${Math.min(newBecs.length,5)} new_bec notifications`);

  return upserted;
}

// ── Worker version beacon — heartbeat + conflict detection ───────────────────
// Upserts this process's instance/SHA every 60s. getWorkerConflict() reports
// when more than one build is live (multiple SHAs heartbeating, or recent tasks
// claimed by a pre-beacon worker that left worker_version NULL).
async function workerHeartbeat() {
  try {
    await supabaseRequest('POST', '/rest/v1/worker_heartbeat',
      { instance_id: INSTANCE_ID, service_name: SERVICE_NAME, commit_sha: BUILD_SHA, last_seen: new Date().toISOString() },
      { 'Prefer': 'resolution=merge-duplicates,return=minimal' }
    );
  } catch (e) {
    console.warn('[beacon] heartbeat failed:', e.message);
  }
}

async function getWorkerConflict() {
  const now = Date.now();
  const WINDOW_MS       = 150 * 1000; // seen this recently → "live" (heartbeat is every 60s, so 2 missed beats of slack)
  const DEPLOY_GRACE_MS = 120 * 1000; // a version split younger than this is a deploy handoff, not a real conflict

  // Live workers seen within the window.
  const since = new Date(now - WINDOW_MS).toISOString();
  const hb = await supabaseRequest('GET',
    `/rest/v1/worker_heartbeat?last_seen=gte.${since}&select=instance_id,service_name,commit_sha,last_seen,started_at&order=last_seen.desc`);
  const instances = Array.isArray(hb.body) ? hb.body : [];
  const liveVersions = [...new Set(instances.map(i => i.commit_sha).filter(Boolean))];

  // A Render zero-downtime deploy briefly runs the new build alongside the
  // draining old one, so >1 live version is EXPECTED for a few seconds during a
  // deploy and is NOT a real conflict. Two things stop that from crying wolf:
  //   1. The draining instance deletes its own heartbeat row on SIGTERM (see the
  //      shutdown handler), so the split usually disappears within seconds.
  //   2. Grace gate below: if THIS build (the one answering this call) was itself
  //      deployed < DEPLOY_GRACE_MS ago, we're the freshly-cut-over instance and
  //      the other version is the one we're replacing — suppress. The grace is
  //      keyed strictly on OUR OWN build's boot time, never on the foreign
  //      version's: a stray/duplicate worker (e.g. an orphaned Railway process)
  //      — even one crash-looping and rotating instance IDs — cannot reset our
  //      clock, so once we've been up past the grace a genuine split always
  //      surfaces. (A SIGKILLed peer also ages out of the 150s window.)
  const ownStartMs = instances
    .filter(i => (i.commit_sha || '') === BUILD_SHA)
    .map(i => Date.parse(i.started_at))
    .filter(Number.isFinite);
  const ownNewestStartMs = ownStartMs.length ? Math.max(...ownStartMs) : 0;
  const withinDeployGrace = ownNewestStartMs > 0 && (now - ownNewestStartMs) < DEPLOY_GRACE_MS;
  const versionSplit = liveVersions.length > 1 && !withinDeployGrace;

  // Tasks claimed in the last 30 min by a worker that didn't stamp a version =
  // a pre-beacon (stale) process. Definitive (no grace) — it never heartbeats.
  const taskSince = new Date(now - 30 * 60 * 1000).toISOString();
  const unstamped = await supabaseRequest('GET',
    `/rest/v1/tasks?started_at=gte.${taskSince}&worker_version=is.null&status=in.(processing,completed,failed,needs_input)&select=id&limit=1`);
  const hasUnstamped = Array.isArray(unstamped.body) && unstamped.body.length > 0;

  const conflict = versionSplit || hasUnstamped;
  return {
    conflict, liveVersions, instances,
    staleUnstampedWorker: hasUnstamped,
    deployInProgress: liveVersions.length > 1 && withinDeployGrace, // informational: a benign handoff is happening
    currentVersion: BUILD_SHA
  };
}

// Start worker + recovery loops.
// DISABLE_WORKER=1 runs the HTTP server (portal + API) WITHOUT the polling
// worker/recovery/beacon loops — for safe LOCAL testing against the shared
// Supabase, so a dev instance never claims/processes production tasks.
if (USE_SUPABASE && process.env.DISABLE_WORKER === '1') {
  console.log('[worker] DISABLED via DISABLE_WORKER=1 — serving HTTP only, not claiming tasks (safe for local testing)');
}
if (USE_SUPABASE && process.env.DISABLE_WORKER !== '1') {
  // Wrap each invocation in .catch() so a network error (ECONNRESET, ETIMEDOUT)
  // in one task cycle doesn't propagate to the top-level interval and silently
  // stop the worker. The outer try/catch in processNextTask already handles most
  // cases, but an unhandled rejection from an async timer edge-case can bypass it.
  const _taskTimer      = setInterval(() => processNextTask().catch(e => console.error('[worker] Interval error:', e.message)), 3000);
  const _recoveryTimer  = setInterval(() => resetStuckTasks().catch(e => console.error('[recovery] Interval error:', e.message)), 2 * 60 * 1000);
  // Phase 2: 6-hour background Fireflies sync safety net
  const _calllibTimer   = setInterval(() => syncFirefliesToCallLibrary().catch(e => console.error('[CallLib] Cron error:', e.message)), 6 * 60 * 60 * 1000);
  // Daily auto-jobs (specs/auto_jobs.md): checks every 5 min, runs once a day after the run time.
  const _autoJobsTimer  = setInterval(() => autoJobsTick().catch(e => console.error('[auto-jobs] Tick error:', e.message)), 5 * 60 * 1000);
  // Version beacon: heartbeat now + every 60s, and shout if another build is live.
  workerHeartbeat().then(async () => {
    try {
      const c = await getWorkerConflict();
      if (c.conflict) {
        console.warn(`[beacon] ⚠ WORKER VERSION CONFLICT — this build=${BUILD_SHA}; live versions=[${c.liveVersions.join(', ')}]`
          + (c.staleUnstampedWorker ? '; a pre-beacon (stale) worker is claiming tasks' : ''));
      }
    } catch (e) { console.warn('[beacon] conflict check failed:', e.message); }
  });
  const _heartbeatTimer = setInterval(() => workerHeartbeat().catch(e => console.error('[beacon] heartbeat error:', e.message)), 60 * 1000);
  console.log(`[worker] Started (3s interval, up to ${WORKER_CONCURRENCY} steps at once) — build ${BUILD_SHA} on ${SERVICE_NAME}/${INSTANCE_ID}`);
  console.log('[recovery] Started (2min interval)');
  console.log('[CallLib] 6-hour background sync scheduled');

  // Graceful shutdown — Render sends SIGTERM when it replaces this instance
  // during a zero-downtime deploy. Stop polling (so the draining build can't
  // claim new tasks), stop heartbeating, and delete our own heartbeat row so the
  // dashboard doesn't flash a phantom "version conflict" while the new build
  // boots. An instance that's SIGKILLed or orphaned (e.g. a stray Railway
  // process) never runs this — which is exactly the case we DO want flagged.
  let _shuttingDown = false;
  async function gracefulShutdown(sig) {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log(`[worker] ${sig} — draining: stop polling + remove heartbeat (${BUILD_SHA}/${INSTANCE_ID})`);
    // Hard safety net first: no matter what stalls below (a hung DELETE socket —
    // supabaseRequest has no socket timeout — or a long in-flight task), the
    // process always exits within 9s so Render's cutover never blocks.
    const hardExit = setTimeout(() => process.exit(0), 9000);
    if (hardExit.unref) hardExit.unref();

    workerStopping = true;
    clearInterval(_taskTimer); clearInterval(_recoveryTimer);
    clearInterval(_calllibTimer); clearInterval(_heartbeatTimer); clearInterval(_autoJobsTimer);

    // Remove our heartbeat first (bounded) so the dashboard clears immediately.
    try {
      await Promise.race([
        supabaseRequest('DELETE',
          `/rest/v1/worker_heartbeat?instance_id=eq.${encodeURIComponent(INSTANCE_ID)}`,
          null, { 'Prefer': 'return=minimal' }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('delete timeout')), 3000))
      ]);
    } catch (e) { console.warn('[worker] heartbeat cleanup failed:', e.message); }

    // Let an in-flight task finish so we don't orphan it in 'processing' (it
    // would otherwise wait for resetStuckTasks on another instance, ~10 min).
    // Bounded by the hard-exit timer above; clearInterval already stopped NEW claims.
    const drainDeadline = Date.now() + 6000;
    while (runningTasks.size && Date.now() < drainDeadline) {
      await new Promise(r => setTimeout(r, 200));
    }
    if (runningTasks.size) console.warn(`[worker] exiting with ${runningTasks.size} task(s) still in flight — resetStuckTasks will recover them`);
    process.exit(0);
  }
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
} else {
  console.warn('[worker] NOT started — no Supabase config');
}

// ── HTTP Server ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  let urlPath = req.url.split('?')[0];

  // ── MCP (Streamable HTTP) ──────────────────────────────────────────────────
  // Must sit ABOVE the blanket OPTIONS handler below: that handler answers 204
  // for every path using setCors(), whose Allow-Headers list is Content-Type
  // only. An MCP client preflighting Authorization / Mcp-Session-Id would be
  // rejected by the browser before the real request was ever sent.
  // Also the only place urlPath is guaranteed to be the raw request path — it
  // gets reassigned further down for the portal template routes.
  // Returns true iff it owned the request.
  if (await mcp.handle(req, res, urlPath)) return;

  if (req.method === 'OPTIONS') {
    setCors(res); res.writeHead(204); res.end(); return;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PHASE 2 — CALL LIBRARY API
  // ══════════════════════════════════════════════════════════════════════════

  // ── GET /api/apollo/suggest?type=title|industry|location&q=... ────────────
  // Resolution order:
  //   1. In-memory cache (24 h) for repeated keystrokes within a session.
  //   2. Supabase corpus (sales_assets.apollo_suggestions) — populated by the
  //      manual sync from Settings. Sub-100 ms read.
  //   3. Live Apollo call as cold-miss fallback. Result is written back to
  //      the corpus (ignore-duplicates) so the next rep sees it instantly.
  if (req.method === 'GET' && urlPath === '/api/apollo/suggest') {
    setCors(res);
    try {
      const qs = new URLSearchParams(req.url.includes('?') ? req.url.split('?')[1] : '');
      const type = (qs.get('type') || '').toLowerCase();
      const q = (qs.get('q') || '').trim();
      if (!['title', 'industry', 'location'].includes(type) || q.length < 2) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ suggestions: [] }));
        return;
      }
      const cacheKey = `${type}:${q.toLowerCase()}`;
      const cached = APOLLO_SUGGEST_CACHE.get(cacheKey);
      if (cached && (Date.now() - cached.at) < APOLLO_SUGGEST_TTL_MS) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ suggestions: cached.value, source: 'memory' }));
        return;
      }
      let suggestions = await getSuggestionsFromCorpus(type, q);
      let source = 'corpus';
      if (suggestions.length === 0) {
        // Corpus miss — fall back to live Apollo and seed the corpus for next time.
        suggestions = type === 'industry' ? await suggestIndustries(q)
          : type === 'location' ? await suggestLocations(q)
          : await suggestTitles(q);
        source = 'live';
        if (suggestions.length) insertNewSuggestionsToCorpus(type, suggestions);
      }
      APOLLO_SUGGEST_CACHE.set(cacheKey, { value: suggestions, at: Date.now() });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ suggestions, source }));
    } catch (e) {
      console.warn('[GET /api/apollo/suggest]', e.message);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ suggestions: [] }));
    }
    return;
  }

  // ── GET /api/admin/apollo-corpus-stats — per-type counts + last sync ──────
  // Powers the manual-trigger panel in the Settings page so the admin can see
  // how many suggestions are cached and how stale they are.
  if (req.method === 'GET' && urlPath === '/api/admin/apollo-corpus-stats') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET',
        '/rest/v1/apollo_suggestions?select=type,synced_at&order=synced_at.desc');
      const rows = Array.isArray(r.body) ? r.body : [];
      const stats = { title: 0, industry: 0, location: 0, last_synced_at: null };
      rows.forEach(row => {
        if (stats[row.type] !== undefined) stats[row.type]++;
        if (!stats.last_synced_at || row.synced_at > stats.last_synced_at) {
          stats.last_synced_at = row.synced_at;
        }
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
    } catch (e) {
      console.error('[GET /api/admin/apollo-corpus-stats]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/admin/apollo-sync-corpus — manual Apollo corpus refresh ─────
  // Runs ~75 curated seed queries against Apollo and replaces the contents
  // of sales_assets.apollo_suggestions for each type. Idempotent. Triggered
  // from the Settings page button on demand — search endpoints are free, so
  // there's no fixed cadence to maintain.
  if (req.method === 'POST' && urlPath === '/api/admin/apollo-sync-corpus') {
    setCors(res);
    try {
      const stats = await syncApolloSuggestionsCorpus();
      // Clear the in-memory cache so the next /suggest call sees fresh data.
      APOLLO_SUGGEST_CACHE.clear();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...stats }));
    } catch (e) {
      console.error('[POST /api/admin/apollo-sync-corpus]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/zoom-config — current Zoom creds (secret masked) ───────
  if (req.method === 'GET' && urlPath === '/api/admin/zoom-config') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/zoom_config?order=id.asc&limit=1');
      const row = (Array.isArray(r.body) ? r.body[0] : null) || {};
      const hasSecret = !!(row.client_secret && row.client_secret.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        account_id: row.account_id || '',
        client_id:  row.client_id  || '',
        has_secret: hasSecret,
        configured: !!(row.account_id && row.client_id && hasSecret),
        updated_at: row.updated_at || null
      }));
    } catch (e) {
      console.error('[GET /api/admin/zoom-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PUT /api/admin/zoom-config — save creds (singleton, creates if missing) ──
  // A blank or masked client_secret keeps the existing one, so the admin can
  // re-save account_id/client_id without re-entering the secret.
  if (req.method === 'PUT' && urlPath === '/api/admin/zoom-config') {
    setCors(res);
    try {
      const body  = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.account_id === 'string') patch.account_id = body.account_id.trim();
      if (typeof body.client_id  === 'string') patch.client_id  = body.client_id.trim();
      const newSecret = typeof body.client_secret === 'string' ? body.client_secret.trim() : '';
      if (newSecret && !/^[•*]+$/.test(newSecret)) patch.client_secret = newSecret;

      const existing = await supabaseRequest('GET', '/rest/v1/zoom_config?order=id.asc&limit=1');
      const row = Array.isArray(existing.body) ? existing.body[0] : null;
      if (row) {
        await supabaseRequest('PATCH', `/rest/v1/zoom_config?id=eq.${row.id}`, patch, { 'Prefer': 'return=minimal' });
      } else {
        await supabaseRequest('POST', '/rest/v1/zoom_config', patch, { 'Prefer': 'return=minimal' });
      }
      invalidateZoomToken(); // new creds take effect on the next Zoom API call
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: true }));
    } catch (e) {
      console.error('[PUT /api/admin/zoom-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/fireflies-config — key status. NEVER returns the key ───
  // Every /api route is public, so only the last 4 characters go out.
  if (req.method === 'GET' && urlPath === '/api/admin/fireflies-config') {
    setCors(res);
    try {
      let row = null, tableMissing = false;
      const r = await supabaseRequest('GET', '/rest/v1/fireflies_config?order=id.asc&limit=1');
      if (r.status >= 400) tableMissing = true;
      else row = (Array.isArray(r.body) ? r.body[0] : null) || null;
      const dbKey  = String((row && row.api_key) || '').trim();
      const envKey = String(process.env.FIREFLIES_API_KEY || '').trim();
      const inUse  = dbKey ? 'settings' : envKey ? 'env' : 'none';
      const tail   = k => (k ? k.slice(-4) : null);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        has_key:       !!dbKey,
        key_last4:     tail(dbKey),
        env_fallback:  !!envKey,
        env_last4:     tail(envKey),
        in_use:        inUse,
        configured:    inUse !== 'none',
        table_missing: tableMissing,
        updated_at:    (row && row.updated_at) || null,
        last_error:    _ffLastError,
        last_ok_at:    _ffLastOkAt
      }));
    } catch (e) {
      console.error('[GET /api/admin/fireflies-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PUT /api/admin/fireflies-config — save the key (singleton) ────────────
  // Body { api_key }. The key is tested against Fireflies first and only saved
  // if Fireflies accepts it, so a typo can't knock out a working key.
  // { api_key: '' , clear: true } removes the saved key (env fallback applies).
  if (req.method === 'PUT' && urlPath === '/api/admin/fireflies-config') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const clear = body.clear === true;
      const key = typeof body.api_key === 'string' ? body.api_key.trim() : '';
      if (!clear && (!key || /^[•*]+$/.test(key))) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Paste a Fireflies API key.' }));
        return;
      }
      let test = null;
      if (!clear) {
        test = await testFirefliesKey(key);
        if (!test.ok) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ saved: false, error: `Fireflies rejected this key: ${test.message}`, code: test.code }));
          return;
        }
      }
      const patch = { api_key: clear ? '' : key, updated_at: new Date().toISOString() };
      const existing = await supabaseRequest('GET', '/rest/v1/fireflies_config?order=id.asc&limit=1');
      if (existing.status >= 400) throw new Error('fireflies_config table is missing — run the 20261209_fireflies_config migration.');
      const row = Array.isArray(existing.body) ? existing.body[0] : null;
      const w = row
        ? await supabaseRequest('PATCH', `/rest/v1/fireflies_config?id=eq.${row.id}`, patch, { 'Prefer': 'return=minimal' })
        : await supabaseRequest('POST', '/rest/v1/fireflies_config', patch, { 'Prefer': 'return=minimal' });
      if (w.status >= 400) throw new Error(`save failed (HTTP ${w.status})`);
      invalidateFirefliesKey();
      if (!clear) { _ffLastError = null; _ffLastOkAt = new Date().toISOString(); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: true, cleared: clear, account: test ? test.account : null, latest: test ? test.latest : null }));
    } catch (e) {
      console.error('[PUT /api/admin/fireflies-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/fireflies/test — check the key in use against Fireflies ──────
  if (req.method === 'GET' && urlPath === '/api/fireflies/test') {
    setCors(res);
    try {
      const k = await getFirefliesKey();
      const t = k.key ? await testFirefliesKey(null)
                      : { ok: false, code: 'no_key', message: 'No Fireflies API key saved.' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...t, key_source: k.source }));
    } catch (e) {
      console.error('[GET /api/fireflies/test]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/mcp-connectors — list. NEVER returns a token ───────────
  if (req.method === 'GET' && urlPath === '/api/admin/mcp-connectors') {
    setCors(res);
    try {
      const rows = await listMcpConnectors();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        endpoint_url: `${publicOrigin(req)}/mcp`,
        // An env token acts as an extra always-on connector, so surface it
        // rather than letting the screen imply the list is the whole story.
        env_override: String(process.env.DEALFORGE_MCP_TOKEN || '').length >= 32,
        connectors:   rows.map(publicConnector),
        tool_count:   Array.isArray(mcp.TOOLS) ? mcp.TOOLS.length : 0,
        tools:        Array.isArray(mcp.TOOLS)
          ? mcp.TOOLS.map(t => ({
              name: t.name,
              title: t.title,
              gated: (t.inputSchema && t.inputSchema.required || []).includes('confirm'),
              lean:  !!t.lean
            }))
          : []
      }));
    } catch (e) {
      console.error('[GET /api/admin/mcp-connectors]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/admin/mcp-connectors — add one. Returns the token ONCE ───────
  if (req.method === 'POST' && urlPath === '/api/admin/mcp-connectors') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'A name is required — it is the only thing identifying what is on the far end of the token.' }));
        return;
      }
      const minted = mintMcpToken();
      const r = await supabaseRequest('POST', '/rest/v1/mcp_connectors', {
        name,
        token_hash:   minted.token_hash,
        token_prefix: minted.token_prefix,
        enabled:      true,
        allow_delete: body.allow_delete === true,
        rotated_at:   new Date().toISOString()
      }, { 'Prefer': 'return=representation' });
      if (r.status >= 400) throw new Error(`insert failed: ${r.status} ${JSON.stringify(r.body)}`);
      const row = Array.isArray(r.body) ? r.body[0] : r.body;
      mcp.invalidateConfigCache();
      console.log(`[mcp] connector "${name}" created (prefix ${minted.token_prefix}…)`);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connector: publicConnector(row),
        token: minted.token,                       // the ONLY time this is returned
        endpoint_url: `${publicOrigin(req)}/mcp`,
        warning: 'Copy this now — it is stored hashed and cannot be shown again.'
      }));
    } catch (e) {
      console.error('[POST /api/admin/mcp-connectors]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/admin/mcp-connectors/:id/rotate — new token, shown ONCE ──────
  if (req.method === 'POST' && /^\/api\/admin\/mcp-connectors\/\d+\/rotate$/.test(urlPath)) {
    setCors(res);
    try {
      const id  = urlPath.split('/')[4];
      const row = await getMcpConnector(id);
      if (!row) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No such connector.' }));
        return;
      }
      const minted = mintMcpToken();
      const r = await supabaseRequest('PATCH', `/rest/v1/mcp_connectors?id=eq.${encodeURIComponent(id)}`, {
        token_hash:   minted.token_hash,
        token_prefix: minted.token_prefix,
        rotated_at:   new Date().toISOString(),
        updated_at:   new Date().toISOString()
      }, { 'Prefer': 'return=representation' });
      if (r.status >= 400) throw new Error(`rotate failed: ${r.status}`);
      mcp.invalidateConfigCache();
      console.log(`[mcp] connector "${row.name}" rotated (prefix ${minted.token_prefix}…)`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        connector: publicConnector((Array.isArray(r.body) ? r.body[0] : r.body) || row),
        token: minted.token,
        endpoint_url: `${publicOrigin(req)}/mcp`,
        warning: 'Copy this now — the previous token stopped working and this one cannot be shown again.'
      }));
    } catch (e) {
      console.error('[POST /api/admin/mcp-connectors/:id/rotate]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/admin/mcp-connectors/:id — rename / toggle ──────────────────
  if (req.method === 'PATCH' && /^\/api\/admin\/mcp-connectors\/\d+$/.test(urlPath)) {
    setCors(res);
    try {
      const id    = urlPath.split('/')[4];
      const body  = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.enabled      === 'boolean') patch.enabled      = body.enabled;
      if (typeof body.allow_delete === 'boolean') patch.allow_delete = body.allow_delete;
      if (body.tool_profile !== undefined) {
        if (body.tool_profile !== 'full' && body.tool_profile !== 'lean') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'tool_profile must be "full" or "lean".' }));
          return;
        }
        patch.tool_profile = body.tool_profile;
      }
      if (typeof body.name === 'string') {
        const name = body.name.trim().slice(0, 60);
        if (!name) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Name cannot be blank.' }));
          return;
        }
        patch.name = name;
      }
      if (Object.keys(patch).length === 1) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Nothing to update. Send name, enabled, allow_delete or tool_profile.' }));
        return;
      }
      const r = await supabaseRequest('PATCH', `/rest/v1/mcp_connectors?id=eq.${encodeURIComponent(id)}`,
        patch, { 'Prefer': 'return=representation' });
      if (r.status >= 400 && patch.tool_profile) {
        // PGRST204: the column isn't there yet (migration 20261210_mcp_usage.sql).
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Tool profiles need a database update first (migration 20261210_mcp_usage.sql).' }));
        return;
      }
      const row = Array.isArray(r.body) ? r.body[0] : r.body;
      if (!row) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No such connector.' }));
        return;
      }
      mcp.invalidateConfigCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: true, connector: publicConnector(row) }));
    } catch (e) {
      console.error('[PATCH /api/admin/mcp-connectors/:id]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── DELETE /api/admin/mcp-connectors/:id — remove it entirely ──────────────
  if (req.method === 'DELETE' && /^\/api\/admin\/mcp-connectors\/\d+$/.test(urlPath)) {
    setCors(res);
    try {
      const id  = urlPath.split('/')[4];
      const row = await getMcpConnector(id);
      await supabaseRequest('DELETE', `/rest/v1/mcp_connectors?id=eq.${encodeURIComponent(id)}`, null,
        { 'Prefer': 'return=minimal' });
      mcp.invalidateConfigCache();
      console.log(`[mcp] connector "${row ? row.name : id}" removed`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
    } catch (e) {
      console.error('[DELETE /api/admin/mcp-connectors/:id]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/mcp-usage?days=7 — what the bots spend on Deal Forge ────
  // Summarises sales_assets.mcp_calls: calls and bytes returned per tool, per
  // connector, and calls per job (the "how many steps does one job take" number).
  // Bytes returned are what lands in the bot's context. No argument values are
  // stored, so nothing here is prospect PII beyond job ids.
  if (req.method === 'GET' && urlPath === '/api/admin/mcp-usage') {
    setCors(res);
    try {
      const q = new URL(req.url, 'http://x').searchParams;
      const days = Math.min(Math.max(parseInt(q.get('days'), 10) || 7, 1), 90);
      const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
      const r = await supabaseRequest('GET',
        `/rest/v1/mcp_calls?created_at=gte.${encodeURIComponent(since)}` +
        '&select=connector_name,method,tool,job_id,ok,result_bytes,args_bytes,duration_ms,tool_profile,created_at' +
        '&order=created_at.desc&limit=20000');
      if (r.status >= 400) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ available: false, days,
          note: 'The call log needs a database update first (migration 20261210_mcp_usage.sql).' }));
        return;
      }
      const rows = Array.isArray(r.body) ? r.body : [];
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ available: true, days, ...summariseMcpCalls(rows) }));
    } catch (e) {
      console.error('[GET /api/admin/mcp-usage]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/mcp-connectors/test — is /mcp live and refusing anon? ───
  // Deliberately calls WITHOUT a token: a 401 proves the endpoint is both
  // reachable and gated. We only hold hashes, so we cannot authenticate here.
  if (req.method === 'GET' && urlPath === '/api/admin/mcp-connectors/test') {
    setCors(res);
    try {
      const probe = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        signal: AbortSignal.timeout(10000)
      });
      const ok      = probe.status === 401;
      const offline = probe.status === 503;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        reachable: true,
        status: probe.status,
        ready: ok,
        message: ok
          ? 'Endpoint is live and rejecting unauthenticated calls, which is correct.'
          : offline
            ? 'Endpoint is live but no connector is enabled. Add one below.'
            : `Unexpected status ${probe.status} from /mcp.`
      }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reachable: false, ready: false, message: `Could not reach /mcp: ${e.message}` }));
    }
    return;
  }

  // ── POST /api/jobs/:id/webinar/tweak — rep edits the deck in plain English ──
  //
  // The rep types what they want changed and the model turns it into a patch of
  // override keys. It does NOT write slides directly: it may only emit keys from
  // OVERRIDE_ALLOWED_KEYS, exactly the set the rep's own edit-mode UI can write,
  // and every key is re-checked here afterwards. A model that hallucinates a key
  // changes nothing.
  //
  // The hard rule in the prompt is no invented evidence. This deck is shown to a
  // prospect's real audience, so the model may rewrite wording freely but may
  // only set a number or a client result that the rep actually stated. When it
  // cannot comply it says so in `reply` and emits no change — a refusal the rep
  // can read beats a confident fabrication on a slide.
  if (req.method === 'POST' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/webinar/tweak')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/webinar/tweak'.length);
    try {
      const body = await parseBody(req);
      const instruction = String(body.instruction || '').trim().slice(0, 1000);
      if (!instruction) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Tell me what to change.' }));
        return;
      }
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }

      const slides  = composeWebinarSlides(job);
      // The figures are computed in the browser (v2Forecast reads the live ROI
      // inputs), so the client sends what it is actually displaying. Context
      // only — nothing here is written back unless the model emits a change.
      const figures = (body.figures && typeof body.figures === 'object') ? body.figures : {};
      const current = Number.isFinite(Number(body.slide_index)) ? Number(body.slide_index) : null;

      const deckText = slides.map((sl, i) => {
        const n = i + 1;
        return [
          `SLIDE ${n}${current === n ? '   <-- the rep is looking at this one' : ''}`,
          `  step:     ${sl.step}`,
          `  headline: ${sl.headline || ''}   [key: slide_${n}_headline]`,
          `  sub:      ${sl.sub || ''}   [key: slide_${n}_sub]`,
          sl.line ? `  line:     ${sl.line}` : null,
          `  source:   ${sl.source}`
        ].filter(Boolean).join('\n');
      }).join('\n\n');

      const figText = Object.keys(figures).length
        ? Object.entries(figures).map(([k, v]) => `  ${k} = ${v}`).join('\n')
        : '  (none reported by the browser)';

      const systemPrompt = [
        'You turn a sales rep\'s plain-English request into a precise patch for a webinar slide deck.',
        '',
        'THE DECK IS SHOWN TO A PROSPECT\'S REAL AUDIENCE. These rules are absolute:',
        '1. NEVER invent a statistic, client name, company, case study or result. If the rep asks for',
        '   proof, a number or a claim you have not been given, make NO change for it and say so in "reply".',
        '2. A fig_* key may only be changed to a number the rep stated explicitly in their request.',
        '   Never "improve" a figure on your own — those numbers come from this job\'s ROI model and the',
        '   case-study library, and a changed one is the rep\'s assertion, not yours.',
        '3. Copy must be finished and prospect-ready. No placeholders, no square brackets, no "TBD",',
        '   no "[client name]". If you cannot write it without a placeholder, make no change and say why.',
        '4. Only emit keys from ALLOWED KEYS. Anything else is discarded and the rep\'s request silently',
        '   fails, so if the thing they want is not expressible as one of these keys, say that in "reply".',
        '',
        'STYLE: headlines are short and declarative (aim under ~60 characters), subs are one clause',
        '(under ~110). Match the voice already in the deck. Change only what the rep asked for — do not',
        'tidy neighbouring slides they did not mention.',
        '',
        'If the rep says "this slide" or "here", they mean the slide marked as the one they are looking at.',
        '',
        'ALLOWED KEYS — use the one whose MEANING matches the request, not the one whose',
        'name sounds closest. If none of them means what the rep asked for, change nothing',
        'and say so:',
        OVERRIDE_ALLOWED_KEYS.map(k => '  ' + k + (OVERRIDE_KEY_DOCS[k] ? ' — ' + OVERRIDE_KEY_DOCS[k] : '')).join('\n'),
        '',
        'NOT EDITABLE — if the rep asks for one of these, say so plainly and change nothing:',
        OVERRIDE_NOT_EDITABLE.map(x => '  - ' + x).join('\n'),
        '',
        'Reply with JSON only, no prose and no code fence:',
        '{"reply":"one short sentence to the rep, in plain English","changes":[{"key":"slide_3_headline","value":"...","reason":"..."}]}',
        'An empty changes array is a valid, correct answer when you cannot comply.',
        '',
        '"reply" is ONE sentence, 25 words or fewer, saying what you changed or why you did not.',
        'Never ask the rep a question and never offer them options — you have already acted, and',
        'they are reading this mid-edit, not having a conversation.'
      ].join('\n');

      const userPrompt = [
        `Prospect: ${job.prospect_company || 'unknown'}`,
        '',
        'CURRENT DECK:',
        deckText,
        '',
        'FIGURES CURRENTLY SHOWN ON THE CHARTS:',
        figText,
        '',
        'REP REQUEST:',
        instruction
      ].join('\n');

      const anthropic = makeAnthropic();
      const message = await claudeMessage(anthropic, {
        model: 'claude-sonnet-4-6', max_tokens: 2000, temperature: 0.4,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }]
      }, 'webinar_tweak');

      const raw = (message.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
      // Models wrap JSON in a fence often enough that not handling it would make
      // this fail intermittently for no reason the rep could act on.
      const jsonText = (raw.match(/```(?:json)?\s*([\s\S]*?)```/) || [null, raw])[1].trim();
      let parsed;
      try { parsed = JSON.parse(jsonText); }
      catch (e) {
        console.error('[webinar_tweak] unparseable model output:', raw.slice(0, 400));
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'The model did not return usable changes. Try rewording the request.' }));
        return;
      }

      // Re-validate server-side. The model is untrusted input: it proposes, this
      // decides. A rejected change is reported, never silently dropped.
      const COLOR_FIELDS = ['webinar_primary_color', 'webinar_secondary_color', 'webinar_accent_color'];
      const patch = {}, accepted = [], rejected = [];
      for (const c of (Array.isArray(parsed.changes) ? parsed.changes : []).slice(0, 20)) {
        const key = String((c && c.key) || '');
        if (!OVERRIDE_ALLOWED_KEYS.includes(key)) { rejected.push({ key, why: 'not an editable field' }); continue; }
        let value = c.value;
        if (value === null || value === undefined) value = '';
        if (Array.isArray(value)) value = value.map(v => String(v));
        else value = String(value);
        if (typeof value === 'string' && value.length > 600) { rejected.push({ key, why: 'too long' }); continue; }
        if (COLOR_FIELDS.includes(key) && value !== '' && !/^#[0-9a-f]{6}$/i.test(value)) {
          rejected.push({ key, why: 'not a hex colour' }); continue;
        }
        // A figure that is not a number would render as blank or NaN on a slide.
        if (/^fig_/.test(key) && key !== 'fig_claim_value' && key !== 'fig_claim_label' &&
            value !== '' && parseHumanNumber(value) == null) {
          rejected.push({ key, why: 'not a number' }); continue;
        }
        // Unfinished copy is the most likely bad output and the most damaging —
        // it reaches the prospect looking like a mistake rather than a claim.
        if (typeof value === 'string' && /\[[^\]]*\]|\bTBD\b|\bXX+\b/i.test(value)) {
          rejected.push({ key, why: 'contains a placeholder' }); continue;
        }
        patch[key] = value;
        accepted.push({ key, value, reason: String((c && c.reason) || '').slice(0, 200) });
      }

      let before = {};
      if (Object.keys(patch).length) {
        const w = await applyOverrides(jobId, patch);
        if (!w.ok) { res.writeHead(w.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: w.error })); return; }
        before = w.before;
      }
      console.log(`[webinar_tweak] job=${jobId} applied=${accepted.length} rejected=${rejected.length} instruction="${instruction.slice(0, 80)}"`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        reply: String(parsed.reply || '').slice(0, 400),
        applied: accepted,
        rejected,
        // Previous values, so the rep can undo the whole patch in one click.
        before
      }));
    } catch (e) {
      console.error('[POST /api/jobs/webinar/tweak]', e.message);
      // classifyClaudeError takes the error object, and turns "credit balance
      // too low" into something the rep can act on instead of a raw 400.
      const friendly = classifyClaudeError(e);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: (friendly && friendly.message) || e.message }));
    }
    return;
  }

  // ── GET /api/case-studies/benchmarks — medians the deck charts cite ───────
  if (req.method === 'GET' && urlPath === '/api/case-studies/benchmarks') {
    setCors(res);
    try {
      // floor=false: caseStudyBenchmarks does its own gating and needs to see
      // the whole library to report library_total honestly.
      const all = await listCaseStudies({ limit: 500, applyFloor: false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, benchmarks: caseStudyBenchmarks(all) }));
    } catch (e) {
      console.error('[GET /api/case-studies/benchmarks]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/case-studies — the library, optionally gated to one tab ───────
  if (req.method === 'GET' && urlPath === '/api/case-studies') {
    setCors(res);
    try {
      const qs   = new URLSearchParams(req.url.includes('?') ? req.url.split('?')[1] : '');
      const tab  = qs.get('tab');
      const match = qs.get('match');
      // floor=0 returns sub-floor clients too, labelled. Defaults to floored so
      // every other consumer (the prospect-facing render, MCP) stays safe.
      const applyFloor = qs.get('floor') !== '0';
      const all  = await listCaseStudies({ tab, limit: qs.get('limit') || 100, applyFloor });
      if (match) {
        const job = await getJob(match);
        if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'No such job' })); return; }
        const ext = job.extracted_data || {};
        const gen = ext._generated || {};
        const ov  = ext._overrides || {};
        const prospect = {
          company:  job.prospect_company,
          tam:      parseHumanNumber(ov.tam_total != null ? ov.tam_total : gen.tam_total),
          tam_raw:  ov.tam_total != null ? ov.tam_total : (gen.tam_total != null ? gen.tam_total : null),
          industry: icpIndustryLabel(ext.icp || {})
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ prospect, matches: matchCaseStudies(all, prospect) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: all.length, case_studies: all }));
    } catch (e) {
      console.error('[GET /api/case-studies]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/case-studies/status — freshness for Settings ───────────
  if (req.method === 'GET' && urlPath === '/api/admin/case-studies/status') {
    setCors(res);
    try {
      const state = await airtable.getSyncState();
      const counts = await supabaseRequest('GET', '/rest/v1/case_study_clients?select=id,use_on_tabs,webinar_title,tam');
      const rows = Array.isArray(counts.body) ? counts.body : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        configured:   airtable.isConfigured(),
        token_env:    airtable.tokenEnvName(),
        looked_for:   airtable.TOKEN_ENV_NAMES,
        // Diagnostic: which AIRTABLE-ish variables the process can actually see.
        // NAMES ONLY, never values — this is enough to tell a typo apart from a
        // variable that never reached the service, without leaking the token.
        airtable_env_seen: Object.keys(process.env)
          .filter(k => /AIRTABLE/i.test(k))
          .map(k => `${k} (${String(process.env[k] || '').length} chars)`),
        base_id:      airtable.AIRTABLE_BASE,
        clients:      rows.length,
        with_tam:     rows.filter(r => Number.isFinite(r.tam) && r.tam > 0).length,
        with_invite:  rows.filter(r => r.webinar_title).length,
        cleared_for:  rows.reduce((acc, r) => { (r.use_on_tabs || []).forEach(t => { acc[t] = (acc[t] || 0) + 1; }); return acc; }, {}),
        state:        state || null
      }));
    } catch (e) {
      console.error('[GET /api/admin/case-studies/status]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/admin/case-studies/sync — pull Airtable → Supabase ──────────
  // Runs inline: 33 records plus image re-hosting is well inside a request, and
  // the rep needs to see the result rather than poll for it.
  if (req.method === 'POST' && urlPath === '/api/admin/case-studies/sync') {
    setCors(res);
    try {
      if (!airtable.isConfigured()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No Airtable token found. Set one of ' + airtable.TOKEN_ENV_NAMES.join(' / ') + ' in the Render environment, then sync again.' }));
        return;
      }
      const body = await parseBody(req);
      const summary = await airtable.syncCaseStudies({ rehostImages: body.rehost_images !== false });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...summary }));
    } catch (e) {
      console.error('[POST /api/admin/case-studies/sync]', e.message);
      await airtable.setSyncState({ last_status: 'error', last_error: String(e.message).slice(0, 500) });
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/worker-status — detect stale/duplicate worker builds ────
  if (req.method === 'GET' && urlPath === '/api/admin/worker-status') {
    setCors(res);
    try {
      const c = await getWorkerConflict();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(c));
    } catch (e) {
      console.error('[GET /api/admin/worker-status]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/claude-ping — diagnose Render↔Anthropic connectivity ────
  // Runs a trivial non-streaming AND streaming Claude call and reports timing +
  // outcome for each, so we can tell a network/auth problem from a payload one.
  if (req.method === 'GET' && urlPath === '/api/admin/claude-ping') {
    setCors(res);
    const out = { build: BUILD_SHA, node: process.version };
    const anthropic = makeAnthropic();
    const probe = { model: 'claude-sonnet-4-6', max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word: ok' }] };
    let t = Date.now();
    try {
      const m = await anthropic.messages.create(probe, { maxRetries: 0, signal: AbortSignal.timeout(60000) });
      out.nonstream = { ok: true, ms: Date.now() - t, text: ((m.content[0] || {}).text || '').slice(0, 40), stop: m.stop_reason };
    } catch (e) { out.nonstream = { ok: false, ms: Date.now() - t, name: e.name, msg: String(e.message || '').slice(0, 120) }; }
    t = Date.now();
    try {
      const s = anthropic.messages.stream(probe, { maxRetries: 0, signal: AbortSignal.timeout(60000) });
      const m = await s.finalMessage();
      out.stream = { ok: true, ms: Date.now() - t, text: ((m.content[0] || {}).text || '').slice(0, 40), stop: m.stop_reason };
    } catch (e) { out.stream = { ok: false, ms: Date.now() - t, name: e.name, msg: String(e.message || '').slice(0, 120) }; }
    // Raw native-https probe — the SAME transport (Node http/1.1) that Supabase/
    // GHL/Fireflies use successfully. If THIS works while the SDK's fetch
    // (undici) fails, the culprit is undici/HTTP-2, and the fix is to back the
    // SDK with native https.
    t = Date.now();
    try {
      out.rawHttps = await new Promise((resolve) => {
        const payload = JSON.stringify(probe);
        const r = https.request({
          hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
          headers: {
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload)
          }
        }, (resp) => {
          let body = '';
          resp.on('data', c => body += c);
          resp.on('end', () => resolve({ ok: resp.statusCode === 200, ms: Date.now() - t, status: resp.statusCode, body: body.slice(0, 120) }));
        });
        r.setTimeout(60000, () => { r.destroy(new Error('timeout')); });
        r.on('error', (e) => resolve({ ok: false, ms: Date.now() - t, name: e.name, msg: String(e.message || '').slice(0, 120) }));
        r.end(payload);
      });
    } catch (e) { out.rawHttps = { ok: false, ms: Date.now() - t, name: e.name, msg: String(e.message || '').slice(0, 120) }; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return;
  }

  // ── GET /api/admin/pipeline-config — pipeline settings (Settings → Pipeline) ──
  if (req.method === 'GET' && urlPath === '/api/admin/pipeline-config') {
    setCors(res);
    try {
      const c = await getPipelineConfig({ fresh: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...c, tam_research_models: TAM_RESEARCH_MODELS, tam_research_model_default: TAM_RESEARCH_MODEL_DEFAULT }));
    } catch (e) {
      console.error('[GET /api/admin/pipeline-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PUT /api/admin/pipeline-config — save pipeline settings (singleton) ──────

  // ── GET /api/auto-jobs/attention — first calls waiting on the rep (dashboard) ──
  // Held calls, plus give-ups from the last 14 days that still have no job made
  // after the call (specs/auto_jobs.md §4, Held calls). Same fields the jobs list
  // already shows; no contact ids or tokens.
  if (req.method === 'GET' && urlPath === '/api/auto-jobs/attention') {
    setCors(res);
    try {
      const since = new Date(Date.now() - 14 * 86400000).toISOString();
      const r = await supabaseRequest('GET',
        `/rest/v1/auto_job_candidates?or=(decision.eq.held,and(decision.eq.gave_up,first_call_at.gte.${encodeURIComponent(since)}))` +
        '&select=appointment_id,company,email,rep_slug,calendar_name,first_call_at,decision,reason,attempts,updated_at&order=first_call_at.desc&limit=100');
      if (r.status >= 400) throw new Error(`auto_job_candidates read failed (HTTP ${r.status})`);
      let rows = Array.isArray(r.body) ? r.body : [];
      const emails = [...new Set(rows.filter(x => x.decision === 'gave_up' && x.email).map(x => x.email))];
      if (emails.length) {
        const jr = await supabaseRequest('GET',
          `/rest/v1/jobs?prospect_email=in.(${emails.map(e => '"' + encodeURIComponent(e) + '"').join(',')})&select=prospect_email,created_at&limit=500`);
        const jobs = jr.status < 400 && Array.isArray(jr.body) ? jr.body : [];
        rows = rows.filter(x => x.decision !== 'gave_up' || !jobs.some(j =>
          String(j.prospect_email || '').toLowerCase() === x.email && Date.parse(j.created_at) >= Date.parse(x.first_call_at)));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
    } catch (e) {
      console.error('[GET /api/auto-jobs/attention]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Daily auto-jobs admin (specs/auto_jobs.md) ─────────────────────────────
  // GET: effective settings + GHL calendars/stages for the pickers + last runs.
  // Returns prospect company / email domain and rep only — no emails or tokens.
  if (req.method === 'GET' && urlPath === '/api/admin/auto-jobs') {
    setCors(res);
    try {
      const cfg = await getPipelineConfig({ fresh: true });
      let meta = null, metaError = null;
      try { meta = await getGhlAutoJobsMeta({ fresh: /[?&]fresh=1\b/.test(req.url) }); }
      catch (e) { metaError = e.message; }
      const runsR = await supabaseRequest('GET', '/rest/v1/auto_job_runs?order=started_at.desc&limit=10');
      const runs = runsR.status < 400 && Array.isArray(runsR.body) ? runsR.body : [];
      let lastRows = [];
      if (runs.length) {
        const cr = await supabaseRequest('GET', `/rest/v1/auto_job_candidates?run_id=eq.${runs[0].id}&order=first_call_at.asc&limit=200`);
        lastRows = (cr.status < 400 && Array.isArray(cr.body) ? cr.body : []).map(x => ({
          appointment_id: x.appointment_id, calendar_name: x.calendar_name, first_call_at: x.first_call_at,
          company: x.company, email_domain: x.email ? x.email.split('@')[1] : null, rep_slug: x.rep_slug,
          decision: x.decision, reason: x.reason, job_id: x.job_id, attempts: x.attempts
        }));
      }
      const a = cfg.auto_jobs;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        settings: {
          enabled: a.enabled, run_at: a.run_at, max_per_run: a.max_per_run, stored: !!a.stored,
          calendar_ids: a.calendar_ids || (meta ? meta.default_calendar_ids : []),
          skip_stage_ids: a.skip_stage_ids || (meta ? meta.default_skip_stage_ids : []),
          calendars_default: !a.calendar_ids, skip_stages_default: !a.skip_stage_ids,
          lookback_days: AUTO_JOBS_LOOKBACK_DAYS
        },
        ghl: meta ? { timezone: meta.timezone, sales_pipeline: meta.sales_pipeline, stages: meta.stages,
                      calendars: meta.calendars.filter(c => c.active),
                      default_calendar_ids: meta.default_calendar_ids, default_skip_stage_ids: meta.default_skip_stage_ids } : null,
        ghl_error: metaError,
        running: _autoJobsRunning,
        runs: runs.map(r => ({ id: r.id, kind: r.kind, run_date: r.run_date, status: r.status, started_at: r.started_at,
                               finished_at: r.finished_at, summary: r.summary, error: r.error })),
        runs_error: runsR.status >= 400 ? 'auto_job_runs table missing — apply supabase/migrations/20261130_auto_jobs.sql' : null,
        last_run_rows: lastRows
      }));
    } catch (e) {
      console.error('[GET /api/admin/auto-jobs]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // POST preview: what a run would do now. No rows, jobs or notifications.
  if (req.method === 'POST' && urlPath === '/api/admin/auto-jobs/preview') {
    setCors(res);
    try {
      const out = await runAutoJobs({ kind: 'manual', dryRun: true });
      res.writeHead(out.ok ? 200 : 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      console.error('[POST /api/admin/auto-jobs/preview]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // POST run: a real run now, in the background (creates jobs). Poll GET for the result.
  if (req.method === 'POST' && urlPath === '/api/admin/auto-jobs/run') {
    setCors(res);
    if (_autoJobsRunning) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'A run is already in progress.' }));
      return;
    }
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, started: true }));
    runAutoJobs({ kind: 'manual' }).catch(e => console.error('[auto-jobs] manual run error:', e.message));
    return;
  }

  if (req.method === 'PUT' && urlPath === '/api/admin/pipeline-config') {
    setCors(res);
    try {
      const body  = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (body.tam_research_model !== undefined) {
        if (!TAM_RESEARCH_MODELS[body.tam_research_model]) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `tam_research_model must be one of ${Object.keys(TAM_RESEARCH_MODELS).join(', ')}` }));
          return;
        }
        patch.tam_research_model = body.tam_research_model;
      }
      // Daily auto-jobs settings (specs/auto_jobs.md). null lists = built-in defaults.
      if (body.auto_jobs !== undefined) {
        const a = body.auto_jobs || {};
        const bad = msg => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: msg })); };
        const idList = v => v === null ? null
          : (Array.isArray(v) && v.length <= 200 && v.every(x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(x)) ? [...new Set(v)] : undefined);
        if (a.enabled !== undefined) {
          if (typeof a.enabled !== 'boolean') return bad('auto_jobs.enabled must be true or false');
          patch.auto_jobs_enabled = a.enabled;
        }
        if (a.run_at !== undefined) {
          if (!AUTO_JOBS_TIME_RE.test(String(a.run_at))) return bad('auto_jobs.run_at must be HH:MM (24-hour)');
          patch.auto_jobs_run_at = a.run_at;
        }
        if (a.max_per_run !== undefined) {
          const n = Number(a.max_per_run);
          if (!Number.isInteger(n) || n < 1 || n > 100) return bad('auto_jobs.max_per_run must be a whole number from 1 to 100');
          patch.auto_jobs_max_per_run = n;
        }
        if (a.calendar_ids !== undefined) {
          const v = idList(a.calendar_ids);
          if (v === undefined) return bad('auto_jobs.calendar_ids must be a list of GHL calendar ids, or null for the defaults');
          if (v && !v.length) return bad('Pick at least one first-call calendar');
          patch.auto_jobs_calendar_ids = v;
        }
        if (a.skip_stage_ids !== undefined) {
          const v = idList(a.skip_stage_ids);
          if (v === undefined) return bad('auto_jobs.skip_stage_ids must be a list of GHL stage ids, or null for the defaults');
          patch.auto_jobs_skip_stage_ids = v;
        }
      }
      const existing = await supabaseRequest('GET', '/rest/v1/pipeline_config?order=id.asc&limit=1');
      if (existing.status >= 400) throw new Error('pipeline_config table missing — run supabase/migrations/20261125_pipeline_config.sql');
      const row = Array.isArray(existing.body) ? existing.body[0] : null;
      const w = row
        ? await supabaseRequest('PATCH', `/rest/v1/pipeline_config?id=eq.${row.id}`, patch, { 'Prefer': 'return=minimal' })
        : await supabaseRequest('POST', '/rest/v1/pipeline_config', patch, { 'Prefer': 'return=minimal' });
      if (w.status >= 400) {
        const autoCols = Object.keys(patch).some(k => k.startsWith('auto_jobs_'));
        throw new Error(autoCols && /auto_jobs/.test(JSON.stringify(w.body || ''))
          ? 'Auto-jobs settings need supabase/migrations/20261130_auto_jobs.sql applied'
          : `save failed (HTTP ${w.status})`);
      }
      _pipelineConfigCache = { at: 0, value: null };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: true, ...(await getPipelineConfig({ fresh: true })) }));
    } catch (e) {
      console.error('[PUT /api/admin/pipeline-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/admin/sop-config — Loom URL for the public /sop page ─────────
  if (req.method === 'GET' && urlPath === '/api/admin/sop-config') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/sop_config?order=id.asc&limit=1');
      const row = (Array.isArray(r.body) ? r.body[0] : null) || {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        loom_url:   row.loom_url || '',
        updated_at: row.updated_at || null
      }));
    } catch (e) {
      console.error('[GET /api/admin/sop-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PUT /api/admin/sop-config — save Loom URL (singleton, creates if missing) ──
  if (req.method === 'PUT' && urlPath === '/api/admin/sop-config') {
    setCors(res);
    try {
      const body  = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.loom_url === 'string') patch.loom_url = body.loom_url.trim();

      const existing = await supabaseRequest('GET', '/rest/v1/sop_config?order=id.asc&limit=1');
      const row = Array.isArray(existing.body) ? existing.body[0] : null;
      if (row) {
        await supabaseRequest('PATCH', `/rest/v1/sop_config?id=eq.${row.id}`, patch, { 'Prefer': 'return=minimal' });
      } else {
        await supabaseRequest('POST', '/rest/v1/sop_config', patch, { 'Prefer': 'return=minimal' });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ saved: true }));
    } catch (e) {
      console.error('[PUT /api/admin/sop-config]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/zoom/test — verify the Server-to-Server OAuth connection ─────
  // Connection-only diagnostic (does NOT write to the calls table). Optional
  // ?email=<rep> lists that user's recent cloud recordings so you can confirm
  // transcripts are actually being produced. Answers: creds valid? scopes ok?
  // is cloud transcription on?
  if (req.method === 'GET' && urlPath === '/api/zoom/test') {
    setCors(res);
    try {
      const qs    = new URLSearchParams(req.url.includes('?') ? req.url.split('?')[1] : '');
      const email = (qs.get('email') || '').trim();

      // 1. Token — proves account_id + client_id + client_secret and that the app is Activated
      const token = await getZoomToken();
      if (!token) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ connected: false, error: 'token',
          hint: 'Check ZOOM_ACCOUNT_ID / ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET and that the Server-to-Server OAuth app is Activated.' }));
        return;
      }

      // 2. Scope sanity — list one user. Zoom errors carry { code, message }.
      const users = await zoomQuery('users?page_size=1');
      if (!users || users.code) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ connected: true, scopes_ok: false, zoom_error: users || null,
          hint: 'Token works but a Zoom API call failed — usually a missing scope. Add user:read + cloud_recording:read (admin) scopes and re-activate the app.' }));
        return;
      }

      const out = { connected: true, scopes_ok: true,
        users_visible: users.total_records ?? (Array.isArray(users.users) ? users.users.length : 0) };

      // 3. Optional — list a specific rep's recent cloud recordings (last 30 days)
      if (email) {
        out.email = email;
        const user = await zoomQuery(`users/${encodeURIComponent(email)}`);
        if (!user || user.code) {
          out.recordings_error = user || 'user not found';
        } else {
          const to   = new Date().toISOString().slice(0, 10);
          const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
          const rec  = await zoomQuery(`users/${user.id}/recordings?from=${from}&to=${to}&page_size=30`);
          if (!rec || rec.code) {
            out.recordings_error = rec || 'no response';
          } else {
            out.window = { from, to };
            out.recordings = (rec.meetings || []).map(m => ({
              topic:          m.topic,
              start_time:     m.start_time,
              duration:       m.duration,
              has_transcript: (m.recording_files || []).some(f => f.file_type === 'TRANSCRIPT')
            }));
            out.recording_count = out.recordings.length;
          }
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      console.error('[GET /api/zoom/test]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/calls/sync — pull recent Fireflies transcripts into `calls` table ──
  // Called manually from the Call Library tab, and by the 6-hour background cron.
  if (req.method === 'POST' && urlPath === '/api/calls/sync') {
    setCors(res);
    try {
      const synced = await syncFirefliesToCallLibrary();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ synced: synced.length, calls: synced }));
    } catch(e) {
      console.error('[POST /api/calls/sync]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/calls — list all calls with optional filters ────────────────
  if (req.method === 'GET' && urlPath === '/api/calls') {
    setCors(res);
    try {
      const qs     = new URLSearchParams(req.url.includes('?') ? req.url.split('?')[1] : '');
      const status = qs.get('status') || '';
      const type   = qs.get('type') || '';
      const limit  = Math.min(parseInt(qs.get('limit') || '100', 10), 200);

      let query = `/rest/v1/calls?order=date.desc&limit=${limit}`;
      if (status) query += `&status=eq.${encodeURIComponent(status)}`;
      if (type)   query += `&call_type=eq.${encodeURIComponent(type)}`;

      const r = await supabaseRequest('GET', query, null, { 'Accept-Profile': 'public' });
      const calls = (r.status === 200 && Array.isArray(r.body)) ? r.body : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(calls));
    } catch(e) {
      console.error('[GET /api/calls]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/calls/:id/status — rep manually overrides status ──────────
  if (req.method === 'PATCH' && urlPath.match(/^\/api\/calls\/[^/]+\/status$/)) {
    setCors(res);
    const callId = urlPath.split('/')[3];
    try {
      const body      = await parseBody(req);
      const newStatus = body.status; // approved|skipped|pending_review
      const VALID = new Set(['approved','skipped','pending_review']);
      if (!VALID.has(newStatus)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Invalid status. Must be: ${[...VALID].join('|')}` }));
        return;
      }
      const r = await supabaseRequest('PATCH', `/rest/v1/calls?id=eq.${callId}`,
        { status: newStatus }, { 'Prefer': 'return=representation', 'Content-Profile': 'public' });
      if (r.status >= 400) throw new Error(`Supabase PATCH calls: ${r.status}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ updated: true, status: newStatus }));
    } catch(e) {
      console.error('[PATCH /api/calls/:id/status]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Phase 4: GET /api/notifications — list recent notifications ─────────────
  if (req.method === 'GET' && urlPath === '/api/notifications') {
    setCors(res);
    try {
      const qs    = new URLSearchParams(req.url.split('?')[1] || '');
      const limit = parseInt(qs.get('limit') || '50', 10);
      const unreadOnly = qs.get('unread') === '1';
      let query = `/rest/v1/notifications?order=created_at.desc&limit=${limit}`;
      if (unreadOnly) query += '&read=eq.false';
      const r = await supabaseRequest('GET', query, null, { 'Accept-Profile': 'public' });
      const rows = (r.status === 200 && Array.isArray(r.body)) ? r.body : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rows));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Phase 4: PATCH /api/notifications/read-all — mark all read ──────────────
  if (req.method === 'PATCH' && urlPath === '/api/notifications/read-all') {
    setCors(res);
    try {
      await supabaseRequest('PATCH', '/rest/v1/notifications?read=eq.false',
        { read: true }, { 'Prefer': 'return=minimal', 'Content-Profile': 'public' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Phase 4: PATCH /api/notifications/:id/read — mark one read ──────────────
  if (req.method === 'PATCH' && urlPath.match(/^\/api\/notifications\/[^/]+\/read$/)) {
    setCors(res);
    const notifId = urlPath.split('/')[3];
    try {
      await supabaseRequest('PATCH', `/rest/v1/notifications?id=eq.${notifId}`,
        { read: true }, { 'Prefer': 'return=minimal', 'Content-Profile': 'public' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Phase 4: GET /api/prospect/:email — Prospect Intelligence File data ──────
  if (req.method === 'GET' && urlPath.match(/^\/api\/prospect\/.+/)) {
    setCors(res);
    const email = decodeURIComponent(urlPath.split('/api/prospect/')[1] || '').toLowerCase();
    if (!email || !email.includes('@')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Valid email required' })); return;
    }
    try {
      // Parallel: fetch calls and jobs for this email
      const [callsR, jobsR, fileR] = await Promise.all([
        supabaseRequest('GET',
          `/rest/v1/calls?order=date.desc&limit=20`,
          null, { 'Accept-Profile': 'public' }),
        supabaseRequest('GET',
          `/rest/v1/jobs?prospect_email=eq.${encodeURIComponent(email)}&order=created_at.desc&limit=10`),
        supabaseRequest('GET',
          `/rest/v1/prospect_files?email=eq.${encodeURIComponent(email)}&limit=1`,
          null, { 'Accept-Profile': 'public' })
      ]);

      // Filter calls by attendee email client-side
      const emailLower = email.toLowerCase();
      const allCalls = (callsR.status === 200 && Array.isArray(callsR.body)) ? callsR.body : [];
      const matchedCalls = allCalls.filter(c => {
        let att = c.attendees || [];
        if (typeof att === 'string') { try { att = JSON.parse(att); } catch(e) { att = []; } }
        return att.some(a => (a.email || '').toLowerCase() === emailLower);
      });

      const jobs = (jobsR.status === 200 && Array.isArray(jobsR.body)) ? jobsR.body : [];
      const file = (fileR.status === 200 && Array.isArray(fileR.body) && fileR.body[0]) ? fileR.body[0] : null;

      // Add portal_url to each job (path-based deep link → /<jobId>/how-it-works).
      const jobsWithPortal = jobs.map(j => ({
        ...j,
        portal_url: j.portal_url || `/${j.id}/how-it-works`
      }));

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ email, calls: matchedCalls, jobs: jobsWithPortal, file }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/prefetch — async phase-1 lookup (GHL + Fireflies + scrape) ───
  // Returns 202 + { prefetch_id } immediately; client polls GET /api/prefetch/:id.
  // Phase 1 produces the candidate Fireflies transcripts so the rep can pick the
  // right one before any Claude tokens are burned. Brief extraction is phase 2
  // (POST /api/extract-brief) and only runs after the rep confirms a candidate.
  if (req.method === 'POST' && urlPath === '/api/prefetch') {
    setCors(res);
    try {
      const body  = await parseBody(req);
      const email = (body.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valid email required' })); return;
      }
      const id = newProgressJob('prefetch');
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prefetch_id: id }));

      // Run phase-1 in the background. Errors land on the progress map; the
      // client surfaces them in the New Job UI.
      (async () => {
        try {
          setProgress(id, { progress: 10, step: 'Looking up GHL contact…' });
          // Every new job starts fresh — no historical brief / company / website
          // reuse from prior jobs for this same prospect. Reps explicitly asked
          // for this so that re-runs after a fresh Fireflies call don't inherit
          // stale extracted fields from an older job.
          const ghlContact = await lookupGHLContact(email);

          setProgress(id, { progress: 25, step: 'Resolving sales rep…' });
          // Precedence: opportunity owner > contact owner. Reps work the deal,
          // not the contact, so the opp's assignedTo is the authoritative rep.
          // Contact owner is just a fallback for prospects with no opportunity yet.
          let repSource  = null;
          let repUserId  = null;
          let repOppMeta = null;
          if (ghlContact?.id) {
            const oppOwner = await lookupGHLOpportunityOwner(ghlContact.id);
            if (oppOwner?.ghl_user_id) {
              repUserId  = oppOwner.ghl_user_id;
              repSource  = 'ghl_opportunity';
              repOppMeta = { id: oppOwner.opportunity_id, name: oppOwner.opportunity_name };
            }
          }
          if (!repUserId && ghlContact?.ghl_user_id) {
            repUserId = ghlContact.ghl_user_id;
            repSource = 'ghl_contact';
          }
          const repRow = await getRepByGhlUserId(repUserId);
          // GHL knows who owns the deal but Deal Forge has no rep row for them
          // — a rep who joined after the last sales_reps seed. Remember the ID
          // so Settings → Sales Reps can surface them as a one-click add
          // instead of making an admin search the full 70+ user GHL roster.
          if (repUserId && !repRow) {
            recordUnmappedOwner(repUserId, email, repSource);
            console.warn(`[prefetch ${id.slice(0,8)}] GHL owner ${repUserId} (${repSource}) has no sales_reps row — job lands unassigned`);
          }
          const rep = repRow
            ? { slug: repRow.slug, display_name: repRow.display_name, source: repSource, opportunity: repOppMeta }
            : null;

          const emailDomain = email.split('@')[1] || '';
          const contactSources = {};
          const pick = (field, ...candidates) => {
            for (const [src, val] of candidates) {
              if (val != null && val !== '') { contactSources[field] = src; return val; }
            }
            contactSources[field] = null;
            return null;
          };
          // Filter free-mail domains out of every website source. GHL records
          // occasionally store `website=outlook.com` when the email domain was
          // auto-synced — that propagates a bogus suggestion to the rep. We
          // never want to scrape outlook.com / gmail.com / yahoo.com.
          const contactInfo = {
            name:         pick('name',
                              ['rep_input', body.name],
                              ['ghl',       ghlContact?.name]),
            company:      pick('company',
                              ['rep_input', body.company],
                              ['ghl',       ghlContact?.company]),
            title:        pick('title',
                              ['ghl',       ghlContact?.title]),
            website:      pick('website',
                              ['rep_input',    cleanWebsiteCandidate(body.website)],
                              ['ghl',          cleanWebsiteCandidate(ghlContact?.website)],
                              ['email_domain', cleanWebsiteCandidate(emailDomain)]),
            linkedin_url: pick('linkedin_url',
                              ['rep_input', body.linkedin_url],
                              ['ghl',       ghlContact?.linkedin_url])
          };
          if (contactInfo.website) {
            contactInfo.website = String(contactInfo.website).replace(/^https?:\/\//, '').split('/')[0];
          }

          // Apollo people/match fills LinkedIn / name / company / title when GHL is sparse.
          const needsApollo = !contactInfo.linkedin_url || !contactInfo.name || !contactInfo.company || !contactInfo.title;
          if (needsApollo && !isFreeMailDomain(emailDomain)) {
            setProgress(id, { progress: 35, step: 'Apollo people/match…' });
            const apolloMatch = await apolloMatchByEmail(email);
            if (apolloMatch) {
              if (!contactInfo.linkedin_url && apolloMatch.linkedin_url) { contactInfo.linkedin_url = apolloMatch.linkedin_url; contactSources.linkedin_url = 'apollo'; }
              if (!contactInfo.name         && apolloMatch.name)         { contactInfo.name         = apolloMatch.name;         contactSources.name         = 'apollo'; }
              if (!contactInfo.company      && apolloMatch.company)      { contactInfo.company      = apolloMatch.company;      contactSources.company      = 'apollo'; }
              if (!contactInfo.title        && apolloMatch.title)        { contactInfo.title        = apolloMatch.title;        contactSources.title        = 'apollo'; }
              console.log(`[prefetch ${id.slice(0,8)}] Apollo: linkedin=${!!apolloMatch.linkedin_url}, name=${!!apolloMatch.name}, company=${!!apolloMatch.company}, title=${!!apolloMatch.title}`);
            }
          }

          // Approved-calls badge count
          const dbApproved = await findApprovedCallsFromDB(email);
          const approvedCallCount = dbApproved.length;

          // Phase 1 searches Fireflies AND Zoom in parallel. Zoom is the fallback
          // transcript source when Fireflies didn't join the call. Zoom failures
          // never block — findZoomRecordings returns [] on any error.
          setProgress(id, { progress: 60, step: 'Searching Fireflies + Zoom…' });
          const [ffCandidates, zoomCandidates] = await Promise.all([
            findFirefliesTranscripts(email, contactInfo),
            findZoomRecordings(email, contactInfo)
          ]);
          // Merge + rank (shared with the Prospect Infos call picker).
          const merged = rankCallCandidates(ffCandidates, zoomCandidates, email);
          console.log(`[prefetch] ranked ${merged.length} candidate(s): ` +
            merged.slice(0, 5).map(c => `"${c.title}" ${(c.duration||0).toFixed(0)}m [${c._match_kind}] score=${c._rank_score}`).join(' | '));

          // Public candidate list — strip heavy blobs; surface source + match_kind
          // + has_transcript as clean fields the picker renders.
          const publicCandidates = merged.slice(0, 12).map(t => publicCallCandidate(t));
          // Suggest the best usable candidate (Zoom rows with no transcript can't feed extract).
          const suggested = publicCandidates.find(c => c.has_transcript) || publicCandidates[0] || null;

          setProgress(id, {
            progress: 100, status: 'completed', step: 'Done',
            result: {
              contact:                 contactInfo,
              contact_sources:         contactSources,
              rep:                     rep,
              approved_call_count:     approvedCallCount,
              candidates:              publicCandidates,
              suggested_candidate_id:  suggested?.id || null
            }
          });

          // Side-cache for phase 2 — extract-brief needs the raw candidate map
          // (Fireflies sentences / Zoom transcript download URLs).
          // Written straight onto the cached object rather than through
          // setProgress, so it needs its own flush or extract-brief finds no
          // candidates after a redeploy.
          _progressJobs.get(id)._extras = {
            email,
            contactInfo,
            contactSources,
            candidatesById:  new Map(merged.map(t => [t.id, t]))
          };
          persistProgress(id, { force: true });
        } catch (e) {
          console.error(`[prefetch ${id.slice(0,8)}] failed:`, e.message);
          setProgress(id, { progress: 100, status: 'failed', step: 'Failed', error: e.message });
        }
      })();
    } catch(e) {
      console.error('[POST /api/prefetch]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/prefetch/:id — poll prefetch progress + result ────────────────
  if (req.method === 'GET' && urlPath.startsWith('/api/prefetch/')) {
    setCors(res);
    const id = urlPath.slice('/api/prefetch/'.length);
    const job = await getProgressAsync(id);
    if (!job || job.kind !== 'prefetch') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown prefetch_id (expired or never existed)' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status:     job.status,
      progress:   job.progress,
      step:       job.step,
      result:     job.result || null,
      error:      job.error  || null,
      error_kind: job.error_kind || null
    }));
    return;
  }

  // ── POST /api/extract-brief — async phase-2 Claude extraction ──────────────
  // Body: { prefetch_id, transcript_id }
  // transcript_id === null means the rep clicked "Skip — no transcript", in
  // which case we build an empty brief from the contact + website only.
  if (req.method === 'POST' && urlPath === '/api/extract-brief') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const prefetchId  = (body.prefetch_id || '').trim();
      const transcriptId = body.transcript_id ? String(body.transcript_id) : null;
      const transcriptSource = String(body.transcript_source || 'fireflies');
      const prefetchJob = await getProgressAsync(prefetchId);
      if (!prefetchJob || prefetchJob.kind !== 'prefetch' || prefetchJob.status !== 'completed') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Prefetch result not available — re-run search' }));
        return;
      }
      const extras = prefetchJob._extras;
      if (!extras) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Prefetch extras missing — re-run search' }));
        return;
      }
      const id = newProgressJob('extract_brief');
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ extract_id: id }));

      // Rep-confirmed website (Step 1 input). Falls back to whatever phase 1
      // proposed if the input is empty. Stripped to host segment, no protocol.
      const confirmedWebsite = (function() {
        const raw = (body.website_url || body.websiteUrl || '').trim();
        const src = raw || extras.contactInfo.website || '';
        return src.replace(/^https?:\/\//, '').split('/')[0] || '';
      })();

      (async () => {
        try {
          const contactInfo    = { ...extras.contactInfo };
          const contactSources = { ...extras.contactSources };
          if (confirmedWebsite && confirmedWebsite !== contactInfo.website) {
            contactInfo.website = confirmedWebsite;
            contactSources.website = 'rep_input';
          }
          let   brief           = null;
          let   transcriptFound = false;
          let   transcriptTitle = null;
          let   transcriptDate  = null;

          // Scrape the rep-confirmed website now (direct → corsproxy fallback,
          // see scrapeWebsite). Produces bodyText for Claude + raw HTML that
          // brand_scrape will mine for logo/colors/images later. Best-effort:
          // if scrape fails we still extract the brief from the transcript.
          let website = null;
          let webBody = '';
          if (confirmedWebsite) {
            setProgress(id, { progress: 10, step: 'Scraping website…' });
            try { website = await scrapeWebsite(confirmedWebsite); webBody = website?.bodyText || ''; }
            catch (e) { console.warn(`[extract-brief ${id.slice(0,8)}] scrape failed:`, e.message); }
            // Company-from-website-title fallback (moved here from prefetch so
            // it runs against the rep-confirmed URL, not the initial guess).
            if (!contactInfo.company && website?.title) {
              const fromTitle = companyFromWebsiteTitle(website.title);
              if (fromTitle) {
                contactInfo.company = fromTitle;
                contactSources.company = 'website_title';
                console.log(`[extract-brief ${id.slice(0,8)}] company from website title: "${fromTitle}"`);
              }
            }
          }

          if (transcriptId) {
            let candidate       = extras.candidatesById.get(transcriptId);
            let preloadedDetail = null;
            const isZoom = transcriptSource === 'zoom' || (candidate && candidate._source === 'zoom');

            if (isZoom) {
              // Zoom path: download + parse the recording's VTT into sentences.
              // Prefer the download URL cached on the candidate; else re-fetch by uuid.
              setProgress(id, { progress: 20, step: 'Loading Zoom transcript…' });
              if (candidate && candidate._zoom && candidate._zoom.transcriptDownloadUrl) {
                const vtt = await downloadZoomFile(candidate._zoom.transcriptDownloadUrl);
                preloadedDetail = vtt ? { ...candidate, sentences: parseZoomVtt(vtt), summary: {} } : null;
              }
              if (!preloadedDetail) preloadedDetail = await fetchZoomTranscriptDetail(transcriptId);
              if (!preloadedDetail || !(preloadedDetail.sentences || []).length) {
                throw new Error('Selected Zoom call has no transcript available — pick another call or Skip.');
              }
              candidate = candidate || preloadedDetail;
            } else if (!candidate) {
              // Manual-paste path: rep pasted a Fireflies link not in the picker.
              console.log(`[extract-brief ${id.slice(0,8)}] manual transcript_id ${transcriptId} (not in picker) — fetching detail directly`);
              setProgress(id, { progress: 20, step: 'Loading pasted Fireflies transcript…' });
              preloadedDetail = await fetchTranscriptDetail(transcriptId);
              if (!preloadedDetail) throw new Error(`Fireflies transcript ${transcriptId} not found or not accessible — check the link and that you have access`);
              candidate = preloadedDetail;
            }
            transcriptTitle = candidate.title || null;
            transcriptDate  = candidate.date || null;

            setProgress(id, { progress: 20, step: 'Loading transcript detail…' });
            const detail = preloadedDetail || await fetchTranscriptDetail(transcriptId);
            // Tag each transcript turn as [REP] (QS rep speaking) vs [PROSPECT]
            // (the buyer speaking) so the extractor can source prospect-side
            // fields (offer_description, angle.pain, angle.result, verbatim
            // quotes, ICP) ONLY from [PROSPECT] turns — otherwise the rep's
            // pitch contaminates the brief and the downstream webinar copy
            // ends up describing QS's offer instead of the prospect's.
            const repEmails = await getRepEmails();
            const ctx = buildTranscriptContext(
              { ...(detail || candidate), summary: (detail?.summary || candidate.summary) || {} }, repEmails);
            const txContent = ctx.text;

            setProgress(id, { progress: 50, step: 'Extracting brief with Claude…' });
            console.log(`[extract-brief ${id.slice(0,8)}] Claude context: ${txContent.length} chars (${ctx.verbatimChars} verbatim, labeled=${ctx.labeled} rep:${ctx.counts.rep} prospect:${ctx.counts.prospect})`);
            brief = await extractBriefFromTranscript(txContent, webBody, contactInfo);
            transcriptFound = true;
            // Lets the pipeline's extract task recognise this brief as already
            // extracted from this exact call, and skip a second, worse pass.
            if (brief && typeof brief === 'object') {
              brief._extracted = {
                transcript_id: transcriptId, source: isZoom ? 'zoom' : 'fireflies', labeled: ctx.labeled,
                title: transcriptTitle, date: transcriptDate, duration: candidate.duration || 0,
                website_title: website?.title || null, website_scraped: !!webBody,
                at: new Date().toISOString()
              };
            }

            // Persist the Zoom transcript's download URL on the brief so the
            // pipeline's extract can re-read the same VTT without needing the
            // extra list_recording_files scope (download needs only the token).
            if (isZoom && brief && typeof brief === 'object') {
              brief._source = {
                ...(brief._source || {}),
                source: 'zoom',
                id: transcriptId,
                zoom_transcript_url: (candidate && candidate._zoom && candidate._zoom.transcriptDownloadUrl) || null,
                zoom_title: (candidate && candidate.title) || null
              };
            }

            // Stamp external-source provenance + promote any new transcript values
            // back into the contactInfo summary (same logic as the legacy handler).
            if (brief && typeof brief === 'object') {
              brief._provenance = brief._provenance || {};
              const setProv = (key, source) => {
                const current = brief._provenance[key];
                if (!current || current === 'missing') brief._provenance[key] = source;
              };
              if (contactSources.company)      setProv('prospect.company',       contactSources.company === 'website_title' ? 'website' : contactSources.company);
              if (contactSources.name)         setProv('prospect.contact_name',  contactSources.name);
              if (contactSources.title)        setProv('prospect.contact_title', contactSources.title);
              if (contactSources.linkedin_url) setProv('prospect.linkedin_url',  contactSources.linkedin_url);
            }
            if (brief?.prospect?.company && contactSources.company !== 'rep_input') {
              contactInfo.company = brief.prospect.company;
              contactSources.company = 'transcript';
              if (brief._provenance) brief._provenance['prospect.company'] = 'transcript';
            }
            if (brief?.prospect?.contact_name && contactSources.name !== 'rep_input') {
              contactInfo.name = brief.prospect.contact_name;
              contactSources.name = 'transcript';
              if (brief._provenance) brief._provenance['prospect.contact_name'] = 'transcript';
            }
            if (brief?.prospect?.contact_title) {
              contactInfo.title = brief.prospect.contact_title;
              contactSources.title = 'transcript';
            }
            // Promote a transcript-extracted website over weak Step-1 sources.
            // We trust the rep's typed URL above everything; otherwise transcript
            // beats GHL / history / email_domain / website_title (those can be
            // stale or wrong, but a URL the prospect spoke on the call won't be).
            const briefWebsite = (brief?.prospect?.website || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
            const cleanBriefWebsite = cleanWebsiteCandidate(briefWebsite);
            if (cleanBriefWebsite && contactSources.website !== 'rep_input') {
              contactInfo.website = cleanBriefWebsite;
              contactSources.website = 'transcript';
              if (brief._provenance) brief._provenance['prospect.website'] = 'transcript';
            }
          }

          setProgress(id, {
            progress: 100, status: 'completed', step: 'Done',
            result: {
              transcript_found:    transcriptFound,
              transcript_title:    transcriptTitle,
              transcript_date:     transcriptDate,
              transcript_id:       transcriptId,
              contact:             contactInfo,
              contact_sources:     contactSources,
              website_scrape:      website ? {
                title:       website.title || null,
                meta_desc:   website.metaDesc || null,
                bytes:       (website.html || '').length,
                html_source: website.html_source || 'none'
              } : null,
              brief:               brief || emptyBrief(contactInfo)
            }
          });
        } catch (e) {
          console.error(`[extract-brief ${id.slice(0,8)}] failed:`, e.message);
          // error_kind (billing/auth/rate_limit/…) lets the UI show a friendly,
          // rep-facing warning instead of the raw technical failure string.
          setProgress(id, { progress: 100, status: 'failed', step: 'Failed', error: e.message, error_kind: e.claudeErrorKind || null });
        }
      })();
    } catch(e) {
      console.error('[POST /api/extract-brief]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/extract-brief/:id — poll extract-brief progress + result ──────
  if (req.method === 'GET' && urlPath.startsWith('/api/extract-brief/')) {
    setCors(res);
    const id = urlPath.slice('/api/extract-brief/'.length);
    const job = await getProgressAsync(id);
    if (!job || job.kind !== 'extract_brief') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown extract_id (expired or never existed)' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status:     job.status,
      progress:   job.progress,
      step:       job.step,
      result:     job.result || null,
      error:      job.error  || null,
      error_kind: job.error_kind || null
    }));
    return;
  }

  // ── GET /api/transcripts/search?prefetch_id=&q= — title search across BOTH ──
  // Fireflies and Zoom. The manual fallback when auto-match misses: the rep types
  // a call title and picks from the merged list. Results are seeded into the
  // prefetch's candidate cache so a Zoom pick resolves (via its download URL) in
  // extract-brief without the list_recording_files scope.
  if (req.method === 'GET' && urlPath === '/api/transcripts/search') {
    setCors(res);
    try {
      const qs = new URLSearchParams(req.url.includes('?') ? req.url.split('?')[1] : '');
      const q  = (qs.get('q') || '').trim();
      const prefetchId = (qs.get('prefetch_id') || '').trim();
      if (q.length < 2) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ candidates: [] })); return; }
      const qN = q.toLowerCase();

      // Fireflies keyword search (server-side), kept to title-contains for a clean
      // title search. Zoom: filter the cached recordings list by topic.
      const ffSearch = (async () => {
        const gql = `query Search($keyword: String) { transcripts(keyword: $keyword, limit: 30) { ${TRANSCRIPT_LIST_FIELDS} } }`;
        let data = await firefliesQuery(gql, { keyword: q });
        if (!data) data = await firefliesQuery(gql, { keyword: q }); // Fireflies often 408s — one retry
        return (data?.transcripts || [])
          .filter(t => (t.title || '').toLowerCase().includes(qN))
          .map(t => ({ ...t, _source: 'fireflies', _match_kind: 'title' }));
      })();
      const zSearch = (async () => {
        const meetings = await listAllZoomRecordings();
        return meetings
          .filter(m => (m.topic || '').toLowerCase().includes(qN))
          .map(m => { const c = shapeZoomMeeting(m); c._match_kind = 'title'; return c; });
      })();
      const [ff, zoom] = await Promise.all([ffSearch.catch(() => []), zSearch.catch(() => [])]);

      // Attach any already-cached Zoom attendees (free); don't fire fresh report
      // calls per keystroke — the rep is matching on title here.
      zoom.forEach(c => { if (_zoomParticipantsCache.has(c._zoom.uuid)) c.meeting_attendees = _zoomParticipantsCache.get(c._zoom.uuid); });

      const merged = [...ff, ...zoom]
        .sort((a, b) => new Date(b.date || b.dateString || 0) - new Date(a.date || a.dateString || 0))
        .slice(0, 25);

      // Seed the prefetch candidate cache so a picked result resolves in extract-brief.
      if (prefetchId) {
        const job = await getProgressAsync(prefetchId);
        if (job && job._extras && job._extras.candidatesById) {
          merged.forEach(c => job._extras.candidatesById.set(c.id, c));
          // Same reason: a direct Map mutation never passes through setProgress.
          persistProgress(prefetchId, { force: true });
        }
      }
      // Same for the Prospect Infos call picker on an existing job.
      const searchJobId = (qs.get('job_id') || '').trim();
      if (searchJobId) rememberJobCallCandidates(searchJobId, merged);

      const candidates = merged.map(t => ({
        id:             t.id,
        source:         t._source || 'fireflies',
        title:          t.title || null,
        duration:       t.duration || 0,
        date:           t.date || t.dateString || null,
        attendees:      (t.meeting_attendees || []).map(a => ({ email: a.email || null, name: a.displayName || a.name || null })),
        match_kind:     'title',
        has_transcript: t._source === 'zoom' ? !!(t._zoom && t._zoom.hasTranscript) : true,
        url:            candidateSourceUrl(t)
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates }));
    } catch (e) {
      console.error('[GET /api/transcripts/search]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/resolve-call — existing job, or the Call 1 to build from ─
  // Body: { email, transcript_id?, transcript_source?, force_new? }. See
  // resolveJobCall. Read-only: it never creates anything.
  if (req.method === 'POST' && urlPath === '/api/jobs/resolve-call') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!email.includes('@')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valid email required' }));
        return;
      }
      const out = await resolveJobCall(email, {
        transcriptId: String(body.transcript_id || '').trim() || null,
        transcriptSource: body.transcript_source === 'zoom' ? 'zoom' : 'fireflies',
        forceNew: body.force_new === true
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      console.error('[POST /api/jobs/resolve-call]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs — create job with confirmed brief, spawn full pipeline ──
  if (req.method === 'POST' && urlPath === '/api/jobs') {
    setCors(res);
    try {
      const body       = await parseBody(req);
      const email      = (body.email || '').trim().toLowerCase();
      const websiteUrl = (body.websiteUrl || '').trim().replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
      const linkedinUrl = (body.linkedin_url || body.linkedinUrl || '').trim() || null;
      const transcriptId = (body.transcript_id || body.transcriptId || '').trim() || null;
      const transcriptSource = String(body.transcript_source || body.transcriptSource || 'fireflies');
      let brief        = body.brief || null;
      const repName    = (body.repName || body.rep_name || '').trim() || null; // B5 fix
      // TAM method chosen by the rep before Generate:
      //   'research' (DEFAULT) — Market Research: industry-by-industry sizing
      //              from public statistics (web search), Apollo filters per industry.
      //   'apollo'   — Apollo's exact count for the ICP filters.
      //   'llm'      — AI-broadened Apollo, grounded in real counts.
      //   'llm_pure' — AI-only estimate, no Apollo probing (educated guess).
      // Every method but 'apollo' spawns the tam_estimate task. Stamped
      // on the brief so it survives extract's mergeBrief and is read by
      // checkAndSpawnStageTasks + handleTamEstimate.
      const tamMethod  = TAM_METHODS.includes(body.tam_method) ? body.tam_method : 'research';
      // Ensure the chosen method persists even when the request carries no brief
      // (createJob stores brief as extracted_data — a null brief would drop the
      // method and silently default it downstream).
      if (!brief) brief = {};
      if (brief && typeof brief === 'object') brief.tam_method = tamMethod;

      if (!email || !email.includes('@')) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Valid email required' }));
        return;
      }

      // Stamp the chosen transcript (Fireflies or Zoom) on the brief so extract
      // can honor the rep's exact pick instead of re-searching, and so we can
      // tell whether they auto-accepted the top candidate or picked another.
      if (brief && typeof brief === 'object' && transcriptId) {
        brief._source = {
          ...(brief._source || {}),
          source:                  transcriptSource,
          id:                      transcriptId,
          // Keep the legacy field populated for Fireflies so older readers still work.
          fireflies_transcript_id: transcriptSource === 'fireflies' ? transcriptId : (brief._source?.fireflies_transcript_id || null),
          picked_by:               body.transcript_picked_by || 'rep',
          picked_at:               new Date().toISOString()
        };
      }

      // v2 unless v1 is asked for — v2 is what reps use (default since 2026-11-27).
      const portalVersion = body.portal_version === 'v1' ? 'v1' : 'v2';
      const job = await createJob(email, websiteUrl || null, brief, repName, linkedinUrl, portalVersion);
      // Spawn the full pipeline immediately:
      // - extract + prospect_research run now (re-extract with fresh transcript + LinkedIn)
      // - lead_list runs now (uses brief ICP which is already confirmed by rep)
      // - Stage 2 (brand_scrape, webinar_titles, roi_model) spawned by orchestrator when extract completes
      // - Stage 3 (calendar_visual) spawned when Stage 2 completes
      await createTasks(job.id, ['extract', 'prospect_research', 'lead_list']);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ job_id: job.id, portal_version: job.portal_version || portalVersion, portal_url: `/${job.id}/how-it-works` }));
    } catch(e) {
      console.error('[POST /api/jobs]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs — list recent jobs (dashboard) ─────────────────────────
  if (req.method === 'GET' && urlPath === '/api/jobs') {
    setCors(res);
    try {
      // Optional filters, applied in the database (Grokbot's list_jobs used to
      // fetch the 100 newest whole jobs and filter them itself):
      //   q      — part of the prospect's email, company or name
      //   email  — exact prospect email
      //   status — one job status;  rep — assigned rep slug;  limit — 1-100
      // Only the columns the list shows are read: extracted_data is the heavy one,
      // and the list needs just its _auto flag.
      const q = new URL(req.url, 'http://x').searchParams;
      const filters = [];
      const term = String(q.get('q') || '').replace(/[,()*\\"'%]/g, ' ').trim().slice(0, 80);
      if (term) {
        const like = encodeURIComponent(`*${term}*`);
        filters.push(`or=(prospect_email.ilike.${like},prospect_company.ilike.${like},prospect_name.ilike.${like})`);
      }
      const email = String(q.get('email') || '').trim().toLowerCase();
      if (email) filters.push(`prospect_email=eq.${encodeURIComponent(email)}`);
      const status = String(q.get('status') || '').trim();
      if (/^[a-z_]+$/.test(status)) filters.push(`status=eq.${status}`);
      const rep = String(q.get('rep') || '').trim().toLowerCase();
      if (/^[a-z0-9_-]+$/.test(rep)) filters.push(`rep_name=eq.${rep}`);
      const limit = Math.min(Math.max(parseInt(q.get('limit'), 10) || 100, 1), 100);
      const select = 'id,status,prospect_email,prospect_company,prospect_name,rep_name,portal_version,created_at,updated_at,auto:extracted_data->_auto';
      const r = await supabaseRequest('GET',
        `/rest/v1/jobs?select=${select}&order=created_at.desc&limit=${limit}${filters.length ? '&' + filters.join('&') : ''}`);
      console.log(`[GET /api/jobs] Supabase status=${r.status} rows=${Array.isArray(r.body) ? r.body.length : 'non-array'}${filters.length ? ' filtered' : ''}`);
      if (r.status >= 400) console.error('[GET /api/jobs] Supabase error body:', JSON.stringify(r.body));
      const jobs = (r.status === 200 && Array.isArray(r.body)) ? r.body : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(jobs.map(j => ({
        job_id:          j.id,
        status:          j.status,
        prospect_email:  j.prospect_email,
        prospect_company: j.prospect_company,
        prospect_name:   j.prospect_name,
        assigned_rep:    j.rep_name || null,
        portal_version:  j.portal_version || 'v1',
        auto:            !!(j.auto || (j.extracted_data && j.extracted_data._auto)),   // made by the daily auto-jobs run
        portal_url:      `/${j.id}/how-it-works`,
        created_at:      j.created_at,
        updated_at:      j.updated_at
      }))));
    } catch(e) {
      console.error('[GET /api/jobs]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs/:id — poll job status + task outputs ───────────────────
  // Tightened to match only `/api/jobs/{uuid}` exactly so later sub-routes like
  // `/api/jobs/{id}/assets/:asset` aren't shadowed by this broad startsWith.
  if (req.method === 'GET' && /^\/api\/jobs\/[^/]+$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length);
    try {
      const job = await getJob(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' }));
        return;
      }
      const tasks = await getTasksByJobId(jobId);
      const taskMap = {};
      tasks.forEach(t => { taskMap[t.task_type] = { status: t.status, output: t.output_data, asset_url: t.asset_url, error: t.error_message }; });
      // Report the settled status straight away, so the portal stops polling.
      const settled = await settleStaleJobStatus(job, tasks).catch(e => { console.warn('[self-repair]', e.message); return null; });
      if (settled) job.status = settled;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        job_id:                job.id,
        portal_version:        job.portal_version || 'v1',
        webinar_slides:        composeWebinarSlides(job),
        status:                job.status,
        prospect_email:        job.prospect_email,
        prospect_company:      job.prospect_company,
        prospect_name:         job.prospect_name,
        prospect_website:      job.prospect_website,
        prospect_linkedin_url: job.prospect_linkedin_url,
        assigned_rep:          job.rep_name || null,
        extracted_data:        job.extracted_data,
        brand_data:            job.brand_data,
        research_data:         job.research_data,
        tasks:                 taskMap,
        created_at:            job.created_at,
        updated_at:            job.updated_at
      }));
    } catch(e) {
      console.error('[GET /api/jobs/:id]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/jobs/:id/prospect-info — rep edits prospect basics + full brief ──
  // Updates the top-level prospect columns AND optionally replaces the brief
  // (extracted_data) when `brief` is supplied. _meta and _overrides on the
  // existing extracted_data are preserved — only the rep-editable sections
  // (prospect/icp/metrics/angle/context/situation/verbatim/titles) are overwritten.
  // Does NOT trigger any pipeline re-runs on its own — call /regenerate after.
  if (req.method === 'PATCH' && urlPath.match(/^\/api\/jobs\/[^/]+\/prospect-info$/)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const body = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      const allowed = ['prospect_email','prospect_name','prospect_company','prospect_website','prospect_linkedin_url'];
      for (const f of allowed) {
        if (body[f] !== undefined) {
          let v = body[f];
          if (typeof v === 'string') v = v.trim();
          if (f === 'prospect_website' && typeof v === 'string') {
            v = v.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
          }
          patch[f] = v || null;
        }
      }
      // Merge `brief` into existing extracted_data, preserving _meta and _overrides
      if (body.brief && typeof body.brief === 'object') {
        const existing = await getJob(jobId);
        const existingBrief = (existing && existing.extracted_data) || {};
        // Field-level merge. A section used to be replaced whole, so the portal
        // form (which shows only some fields) silently deleted the rest —
        // offer_description, business_model, kpis, employee ranges — and an
        // agent updating one field blanked its siblings. A key sent as null
        // still clears; a key not sent is left alone.
        patch.extracted_data = mergeBriefSections(existingBrief, body.brief);
      }
      const r = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, patch, { 'Prefer': 'return=representation' });
      if (r.status >= 400) throw new Error(`Supabase ${r.status}: ${JSON.stringify(r.body)}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, job: Array.isArray(r.body) ? r.body[0] : r.body }));
    } catch(e) {
      console.error('[PATCH /api/jobs/:id/prospect-info]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/regenerate — re-run brand_scrape + prospect_research
  // and the personalization tasks downstream. Used after a rep edits prospect
  // info (website / LinkedIn URL) and wants the visual outputs refreshed. Resets
  // the relevant tasks to 'pending', clears their cached output, and lets the
  // worker pick them up. Upstream `extract` and `lead_list` are NOT touched —
  // they read the transcript and are independent of the prospect edits.
  if (req.method === 'POST' && urlPath.match(/^\/api\/jobs\/[^/]+\/regenerate$/)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const job = await getJob(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' })); return;
      }
      const clearedOverrides = await clearInviteCopyOverrides(jobId, { dropMirror: true });
      // Clear cached personalization data on the job record
      await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
        brand_data:    null,
        research_data: null,
        status:        'processing',
        updated_at:    new Date().toISOString()
      });
      // Reset downstream tasks. Order doesn't matter — orchestrator handles deps.
      const tasks = await getTasksByJobId(jobId);
      const toReset = ['brand_scrape','prospect_research','webinar_titles','calendar_visual'];
      const resetIds = [];
      for (const t of tasks) {
        if (toReset.includes(t.task_type)) {
          await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${t.id}`, {
            status:        'pending',
            output_data:   null,
            asset_url:     null,
            error_message: null,
            started_at:    null,
            completed_at:  null,
            updated_at:    new Date().toISOString()
          });
          resetIds.push(t.task_type);
        }
      }
      console.log(`[POST /api/jobs/${jobId}/regenerate] Reset tasks: ${resetIds.join(', ')}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reset: resetIds, cleared_overrides: clearedOverrides }));
    } catch(e) {
      console.error('[POST /api/jobs/:id/regenerate]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs/:id/call-candidates — calls this job could be built from ──
  // The same Fireflies + Zoom search and ranking the New Job picker uses, run
  // for an existing job's prospect so the rep can swap the source call from
  // Prospect Infos. Read-only. Title search: /api/transcripts/search?job_id=.
  if (req.method === 'GET' && /^\/api\/jobs\/[^/]+\/call-candidates$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const email = String(job.prospect_email || '').toLowerCase();
      const contactInfo = { name: job.prospect_name || null, company: job.prospect_company || null, website: job.prospect_website || null };
      const [ff, zoom] = await Promise.all([
        email ? findFirefliesTranscripts(email, contactInfo).catch(() => []) : [],
        email ? findZoomRecordings(email, contactInfo).catch(() => []) : []
      ]);
      const merged = rankCallCandidates(ff, zoom, email);
      rememberJobCallCandidates(jobId, merged);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates: merged.slice(0, 12).map(t => publicCallCandidate(t)) }));
    } catch (e) {
      console.error('[GET /api/jobs/:id/call-candidates]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/change-call — rebuild the job from a different call ──
  // Body: { transcript_id, transcript_source: 'fireflies' | 'zoom' }.
  // The job was built from the wrong call (or a better one turned up). This is
  // a fresh run on the same job id: the brief, every step's output and the
  // rep's copy/number edits all came from the old call, so they go; the rep's
  // choices that are not about the call stay (briefForCallChange). Then the
  // pipeline starts again exactly as a new job does — extract reads the picked
  // call, Stage 2 and 3 follow.
  if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/change-call$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    const fail = (code, error) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error })); };
    try {
      const body   = await parseBody(req);
      const id     = String(body.transcript_id || '').trim();
      const source = body.transcript_source === 'zoom' ? 'zoom' : 'fireflies';
      if (!id || id.length > 300) return fail(400, 'transcript_id required');
      const job = await getJob(jobId);
      if (!job) return fail(404, 'Job not found');

      // A step mid-run would write its old-call output over the reset.
      const tasks = await getTasksByJobId(jobId);
      const running = tasks.filter(t => t.status === 'processing').map(t => t.task_type);
      if (running.length) return fail(409, `A step is running right now (${running.join(', ')}). Try again when it finishes.`);

      // Check the call is readable BEFORE wiping anything.
      const pick = {
        source, id,
        fireflies_transcript_id: source === 'fireflies' ? id : null,
        picked_by: body.picked_by === 'agent' ? 'agent' : 'rep',
        picked_at: new Date().toISOString()
      };
      let title = null, date = null;
      if (source === 'fireflies') {
        const detail = await fetchTranscriptDetail(id);
        if (!detail) return fail(400, 'Fireflies transcript not found or not accessible. Check the link.');
        if (!(detail.sentences || []).length) return fail(400, 'That Fireflies call has no transcript yet.');
        title = detail.title || null; date = detail.dateString || null;
      } else {
        const cand = recallJobCallCandidate(jobId, id);
        const url  = cand && cand._zoom && cand._zoom.transcriptDownloadUrl;
        if (url) {
          title = cand.title || null; date = cand.date || null;
        } else {
          const zt = await fetchZoomTranscriptDetail(id);
          if (!zt || !(zt.sentences || []).length) return fail(400, 'That Zoom call has no transcript available.');
          title = zt.title || null; date = zt.date || null;
        }
        pick.zoom_transcript_url = url || null;
        pick.zoom_title = title;
      }
      // Shown on Prospect Infos while the rebuild runs (before extract writes _meta).
      pick.title = title;
      pick.date  = date;

      const brief = briefForCallChange(job.extracted_data, pick);
      await supabaseRequest('DELETE', `/rest/v1/tasks?job_id=eq.${jobId}`);
      const r = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
        extracted_data: brief,
        brand_data:     null,
        research_data:  null,
        status:         'processing',
        completed_at:   null,
        updated_at:     new Date().toISOString()
      }, { 'Prefer': 'return=minimal' });
      if (r.status >= 400) throw new Error(`Supabase PATCH failed: ${r.status}`);
      await createTasks(jobId, ['extract', 'prospect_research', 'lead_list']);
      console.log(`[change-call] Job ${jobId}: ${brief._call_changed.from ? brief._call_changed.from.id : '(none)'} → ${source}:${id} "${title || ''}" — pipeline restarted`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, call: { id, source, title, date }, kept_overrides: Object.keys((brief._overrides || {})).filter(k => k !== '_updated_at') }));
    } catch (e) {
      console.error('[POST /api/jobs/:id/change-call]', e.message);
      fail(500, e.message);
    }
    return;
  }

  // ── POST /api/jobs/:id/rerun-tam — switch TAM method + recompute inline ──────
  // Body: { tam_method: 'research' | 'llm' | 'llm_pure' | 'apollo' }. Persists
  // the method on extracted_data.tam_method, clears stale TAM overrides, then:
  //   'research' → takes 1-3 min (web research), too long to hold the request:
  //              resets the tam_estimate task to pending for the worker and
  //              returns 202 { queued: true }. The previous output stays in
  //              place until the new one lands; poll the job for the task status.
  //   'llm'    → runs handleTamEstimate inline (AI-broadened Apollo) and writes
  //              the result to the tam_estimate task (created if missing).
  //   'apollo' → skips the tam_estimate task (status 'skipped', output null) so
  //              the portal falls back to Apollo's exact lead_list total.
  // Runs synchronously (~10-20s for 'llm') and returns the new numbers.
  if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/rerun-tam$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const body = await parseBody(req).catch(() => ({}));
      const method = TAM_METHODS.includes(body && body.tam_method) ? body.tam_method : 'research';
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }

      // Persist method + clear stale TAM overrides so the fresh number shows.
      const existingData = job.extracted_data || {};
      const ov = { ...(existingData._overrides || {}) };
      delete ov.tam_total; delete ov.recommended_outreach; delete ov.full_market_cycle;
      const updatedData = { ...existingData, tam_method: method };
      if (Object.keys(ov).length) updatedData._overrides = ov; else delete updatedData._overrides;
      await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
        { extracted_data: updatedData, updated_at: new Date().toISOString() }, { 'Prefer': 'return=minimal' });

      // Ensure a tam_estimate task row exists. Only create when missing —
      // createTasks 409s on an existing (job_id, task_type) row.
      let tasks = await getTasksByJobId(jobId);
      let tamTask = tasks.find(t => t.task_type === 'tam_estimate');
      if (!tamTask) {
        try { await createTasks(jobId, ['tam_estimate']); }
        catch (e) { console.warn(`[rerun-tam] createTasks: ${e.message}`); }
        tasks = await getTasksByJobId(jobId);
        tamTask = tasks.find(t => t.task_type === 'tam_estimate');
      }

      if (method === 'apollo') {
        if (tamTask) {
          await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${tamTask.id}`,
            { status: 'skipped', output_data: null, error_message: null, updated_at: new Date().toISOString() },
            { 'Prefer': 'return=minimal' });
        }
        const leadTotal = tasks.find(t => t.task_type === 'lead_list')?.output_data?.total ?? null;
        // Re-evaluate the job's status now that this task is terminal.
        await withJobLock(jobId, () => checkAndSpawnStageTasks(jobId)).catch(e => console.warn(`[rerun-tam] status check: ${e.message}`));
        console.log(`[rerun-tam] ${jobId} → apollo (skipped tam_estimate; lead_list total ${leadTotal})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tam_method: 'apollo', output: { tam_total: leadTotal, tam_source: 'apollo_api_live' } }));
        return;
      }

      if (method === 'research') {
        if (!tamTask) throw new Error('could not create the tam_estimate task');
        await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${tamTask.id}`,
          { status: 'pending', error_message: null, attempts: 0, started_at: null, completed_at: null, updated_at: new Date().toISOString() },
          { 'Prefer': 'return=minimal' });
        console.log(`[rerun-tam] ${jobId} → research (queued tam_estimate ${tamTask.id})`);
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, tam_method: 'research', queued: true, task_id: tamTask.id,
          message: 'Market research queued — it takes 1-3 minutes. Poll the job; tasks.tam_estimate.status turns completed when done.' }));
        return;
      }

      // llm / llm_pure — run the estimate inline (fresh job so handleTamEstimate
      // reads the updated tam_method and branches accordingly).
      const freshJob = await getJob(jobId);
      const output = await handleTamEstimate({ id: tamTask ? tamTask.id : null }, freshJob);
      if (output && tamTask) {
        await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${tamTask.id}`,
          { status: 'completed', output_data: output, error_message: null, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() },
          { 'Prefer': 'return=minimal' });
      }
      console.log(`[rerun-tam] ${jobId} → ${method} (tam_total ${output ? output.tam_total : 'needs_input'})`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tam_method: method, output: output || null }));
    } catch (e) {
      console.error('[POST /api/jobs/:id/rerun-tam]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/rescan-brand-colors — ad-hoc re-run of the brand scrape
  // for the Webinar Experience tab. Lets the rep tweak prospect_website + pull
  // fresh primary/secondary/accent colors without resetting any other task or
  // touching the AI-generated webinar copy. Body `{ website? }` is optional —
  // if provided and different from the saved value, prospect_website is
  // updated first (same normalisation as /prospect-info). After scrape we drop
  // any existing webinar_*_color overrides so the freshly-scraped colors are
  // what the pickers display by default; the rep can still edit them after.
  if (req.method === 'POST' && urlPath.match(/^\/api\/jobs\/[^/]+\/rescan-brand-colors$/)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const body = await parseBody(req).catch(() => ({}));
      let job = await getJob(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' })); return;
      }
      // Optional website override from the rep — normalize the same way
      // /prospect-info does (strip protocol, lowercase domain).
      if (typeof body.website === 'string') {
        const normalized = body.website.trim().replace(/^https?:\/\//, '').split('/')[0].toLowerCase() || null;
        if (normalized !== job.prospect_website) {
          await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`, {
            prospect_website: normalized,
            updated_at:       new Date().toISOString()
          });
          job = { ...job, prospect_website: normalized };
        }
      }
      if (!job.prospect_website) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No prospect_website set on job — pass { website } in body or fill it via /prospect-info first.' }));
        return;
      }
      // Run the scrape — handleBrandScrape persists to jobs.brand_data itself.
      const brandData = await handleBrandScrape(null, job);
      // Drop any existing webinar_*_color overrides so the new scrape shows
      // through in the pickers. The rep can still adjust afterwards.
      const existingData      = job.extracted_data || {};
      const existingOverrides = existingData._overrides || {};
      const clearedOverrides  = { ...existingOverrides };
      delete clearedOverrides.webinar_primary_color;
      delete clearedOverrides.webinar_secondary_color;
      delete clearedOverrides.webinar_accent_color;
      clearedOverrides._updated_at = new Date().toISOString();
      await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
        { extracted_data: { ...existingData, _overrides: clearedOverrides }, updated_at: new Date().toISOString() },
        { 'Prefer': 'return=minimal' }
      );
      console.log(`[POST /api/jobs/${jobId}/rescan-brand-colors] website=${job.prospect_website} primary=${brandData.primary_color||'none'} secondary=${brandData.secondary_color||'none'} accent=${brandData.accent_color||'none'}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, brand_data: brandData, prospect_website: job.prospect_website }));
    } catch(e) {
      console.error('[POST /api/jobs/:id/rescan-brand-colors]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs/:id/assets/:asset — proxy the stored HTML with correct MIME
  // type. Supabase Storage forces Content-Type: text/plain + X-Content-Type-Options:
  // nosniff on every file in this public bucket (stored-XSS prevention), which makes
  // browsers render our generated webinar/calendar/ROI HTML as source code instead
  // of as a page. We re-serve the same body with Content-Type: text/html. Allowed
  // assets are gated to avoid this becoming an arbitrary-fetch endpoint.
  if (req.method === 'GET' && urlPath.match(/^\/api\/jobs\/[^/]+\/assets\/[a-z_]+$/)) {
    setCors(res);
    const parts = urlPath.split('/');
    const jobId = parts[3];
    const asset = parts[5];
    const allowed = { calendar_visual: 'calendar_visual.html', roi_model: 'roi_model.html' };
    const filename = allowed[asset];
    if (!filename) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(`Unknown asset: ${asset}. Allowed: ${Object.keys(allowed).join(', ')}`);
      return;
    }
    try {
      // The query string sidesteps a CDN copy cached before the file was re-rendered.
      const storageUrl = `${SUPABASE_URL}/storage/v1/object/public/sales-assets/${encodeURIComponent(jobId)}/${filename}?v=${Date.now()}`;
      const upstream = await fetch(storageUrl, { signal: AbortSignal.timeout(10000), cache: 'no-store' });
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'Content-Type': 'text/plain' });
        res.end(`Asset fetch failed (storage HTTP ${upstream.status}). The task may not have completed yet.`);
        return;
      }
      const body = await upstream.text();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(body, 'utf8')
      });
      res.end(body);
    } catch(e) {
      console.error(`[asset proxy] ${asset}/${jobId} error:`, e.message);
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Asset proxy error: ' + e.message);
    }
    return;
  }

  // ── DELETE /api/jobs/:id — hard delete job + tasks ───────────────────────
  if (req.method === 'DELETE' && urlPath.startsWith('/api/jobs/')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length);
    try {
      // Delete tasks first (avoid FK constraint violation)
      await supabaseRequest('DELETE', `/rest/v1/tasks?job_id=eq.${jobId}`);
      const r = await supabaseRequest('DELETE', `/rest/v1/jobs?id=eq.${jobId}`);
      console.log(`[DELETE /api/jobs] Deleted job ${jobId} status=${r.status}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ deleted: true }));
    } catch(e) {
      console.error('[DELETE /api/jobs]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/jobs/:id/overrides — rep field override system ──────────────────
  // Stores rep manual edits in extracted_data._overrides (separate from AI-generated data).
  // Overrides persist across pipeline re-runs. Portal reads _overrides first, then _generated.
  // Allowed fields: tam_total, recommended_outreach, full_market_cycle, webinar_title,
  //   roi_ltv, roi_show_rate, roi_close_rate, webinar_logo_url, webinar_hero_image_url,
  //   webinar_headshot_url
  //   (the three webinar_* fields let the rep cherry-pick which scraped image goes
  //    in each visual slot of the webinar slide / mock).
  // ── POST /api/jobs/:id/upload-asset — rep uploads their own image ─────────
  // Rep-only flow from the Webinar Experience asset picker. Body is the raw
  // image binary (frontend sends a File object directly via fetch, no
  // multipart). Query params:
  //   ?slot=webinar_logo_url|webinar_hero_image_url|webinar_headshot_url
  //          (label only — used in the storage filename, doesn't gate
  //           anything; the rep wires the returned URL to whichever slot
  //           via the existing PATCH /overrides flow)
  //   ?filename=foo.png  (optional, used to derive the storage filename)
  // Headers: Content-Type must be one of the image/* whitelist below.
  // Returns: { ok, url, type, size, path }. The returned `url` is what the
  // frontend hands to wapSetOverride() so the rep edit lands as a normal
  // override — no special-casing for uploads anywhere downstream.
  if (req.method === 'POST' && /^\/api\/jobs\/[^/]+\/upload-asset$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const job = await getJob(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' })); return;
      }
      const rawType = String(req.headers['content-type'] || '').toLowerCase().split(';')[0].trim();
      const ALLOWED_IMG = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/svg+xml', 'image/gif'];
      if (!ALLOWED_IMG.includes(rawType)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Content-Type "${rawType}" not supported. Allowed: ${ALLOWED_IMG.join(', ')}` })); return;
      }
      let buf;
      try {
        buf = await parseBinaryBody(req, 10 * 1024 * 1024);
      } catch (e) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message || 'Upload too large (max 10MB)' })); return;
      }
      if (!buf || buf.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Empty request body' })); return;
      }
      const qs = new URLSearchParams(req.url.split('?')[1] || '');
      const slot = (qs.get('slot') || 'asset').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'asset';
      const rawName = qs.get('filename') || 'upload';
      const safeName = String(rawName).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60).replace(/\.[a-z0-9]+$/i, '');
      const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif' };
      const ext = extMap[rawType] || 'bin';
      const storagePath = `${jobId}/uploads/${Date.now()}-${slot}-${safeName}.${ext}`;
      const publicUrl   = await storageUpload(storagePath, buf, rawType);
      // Persist the upload to extracted_data._uploads so the asset picker can
      // surface it as a candidate on subsequent modal opens. Without this the
      // file lives in Storage and gets used as the current override, but
      // there's no record of it for cross-slot reuse or "pick from your
      // uploads" browsing. Dedupe by URL.
      const uploadRecord = {
        url:         publicUrl,
        filename:    rawName,
        slot,
        type:        rawType,
        size:        buf.length,
        path:        storagePath,
        uploaded_at: new Date().toISOString()
      };
      let uploadsList = [];
      try {
        const existingData    = job.extracted_data || {};
        const existingUploads = Array.isArray(existingData._uploads) ? existingData._uploads : [];
        uploadsList = existingUploads.filter(u => u && u.url !== publicUrl).concat([uploadRecord]);
        const updatedData = { ...existingData, _uploads: uploadsList };
        const pr = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
          { extracted_data: updatedData, updated_at: new Date().toISOString() },
          { 'Prefer': 'return=minimal' });
        if (pr.status >= 400) {
          console.warn(`[POST /api/jobs/${jobId}/upload-asset] _uploads PATCH ${pr.status} — file uploaded but list not persisted: ${JSON.stringify(pr.body).slice(0,200)}`);
        }
      } catch (e) {
        console.warn(`[POST /api/jobs/${jobId}/upload-asset] _uploads append failed: ${e.message} — file uploaded but list not persisted`);
      }
      console.log(`[POST /api/jobs/${jobId}/upload-asset] ${rawType} (${buf.length}B) slot=${slot} → ${publicUrl} (uploads count: ${uploadsList.length})`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: publicUrl, type: rawType, size: buf.length, path: storagePath, upload: uploadRecord, uploads: uploadsList }));
    } catch (e) {
      console.error('[POST /api/jobs/upload-asset]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs/:id/progress — where the job is and how long is left ────
  // Plain-English status + ETA for Grokbot to relay to the closer (jobProgress).
  if (req.method === 'GET' && /^\/api\/jobs\/[^/]+\/progress$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const tasks = await getTasksByJobId(jobId);
      // jobProgress reads job.status, so report the settled one straight away.
      const settled = await settleStaleJobStatus(job, tasks).catch(e => { console.warn('[self-repair]', e.message); return null; });
      if (settled) job.status = settled;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(await jobProgress(job, tasks)));
    } catch (e) {
      console.error('[GET /api/jobs/:id/progress]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/jobs/:id/qa — what to fix or look at before sending the link ─
  if (req.method === 'GET' && /^\/api\/jobs\/[^/]+\/qa$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const tasks = await getTasksByJobId(jobId);
      const settled = await settleStaleJobStatus(job, tasks).catch(() => null);
      if (settled) job.status = settled;
      const progress = await jobProgress(job, tasks);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ...jobQaReport(job, tasks, progress), message_for_rep: progress.message_for_rep }));
    } catch (e) {
      console.error('[GET /api/jobs/:id/qa]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET / PATCH /api/jobs/:id/fields — every rep-editable field, by path ──
  // See readEditableFields / applyFieldChanges. The Grokbot surface: one read,
  // one write, the same rules as the rep's own editors.
  if ((req.method === 'GET' || req.method === 'PATCH') && /^\/api\/jobs\/[^/]+\/fields$/.test(urlPath)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      if (req.method === 'GET') {
        const job = await getJob(jobId);
        if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
        const tasks = await getTasksByJobId(jobId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(await readEditableFields(job, tasks)));
        return;
      }
      const body = await parseBody(req);
      const r = await applyFieldChanges(jobId, body && body.changes);
      res.writeHead(r.ok ? 200 : r.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.ok ? r : { error: r.error, rejected: r.rejected || [] }));
    } catch (e) {
      console.error(`[${req.method} /api/jobs/:id/fields]`, e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === 'PATCH' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/overrides')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/overrides'.length);
    try {
      const body = await parseBody(req);
      const ALLOWED = OVERRIDE_ALLOWED_KEYS;
      const safeOverrides = {};
      // Color override values are inlined into onclick="..." attributes in
      // populateBrandGallery's color-row template, so the value must be a
      // strict 6-char hex (or empty string to clear). Anything else is
      // rejected outright — defense-in-depth against an unsanitized override
      // making it into the rendered HTML.
      const COLOR_FIELDS = ['webinar_primary_color','webinar_secondary_color','webinar_accent_color'];
      for (const k of ALLOWED) {
        if (body[k] === undefined) continue;
        let v = body[k];
        if (COLOR_FIELDS.includes(k)) {
          if (v == null) v = '';
          v = String(v).trim();
          if (v !== '' && !/^#[0-9a-f]{6}$/i.test(v)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Invalid hex for ${k}: ${v}. Expected #rrggbb or empty.` }));
            return;
          }
          v = v.toLowerCase();
        }
        safeOverrides[k] = v;
      }
      if (!Object.keys(safeOverrides).length) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `No valid override fields. Allowed: ${ALLOWED.join(', ')}` }));
        return;
      }
      const w = await applyOverrides(jobId, safeOverrides);
      if (!w.ok) {
        res.writeHead(w.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: w.error }));
        return;
      }
      console.log(`[PATCH /api/jobs/${jobId}/overrides] Saved:`, safeOverrides);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, overrides: w.overrides }));
    } catch(e) {
      console.error('[PATCH /api/jobs/overrides]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/jobs/:id/icp — update Apollo ICP filters manually ──────────
  if (req.method === 'PATCH' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/icp')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/icp'.length);
    try {
      const body = await parseBody(req);
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const existingData = job.extracted_data || {};
      const { updatedData, updatedIcp, anyIcpFieldChanged } = applyIcpPatch(existingData, body);
      const r = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
        { extracted_data: updatedData, updated_at: new Date().toISOString() },
        { 'Prefer': 'return=minimal' }
      );
      if (r.status >= 400) throw new Error(`Supabase PATCH failed: ${r.status}`);
      console.log(`[PATCH /api/jobs/${jobId}/icp] Updated ICP filters${anyIcpFieldChanged ? ' (cleared stale tam_total/recommended_outreach overrides)' : ''}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, icp: updatedIcp }));
    } catch(e) {
      console.error('[PATCH /api/jobs/icp]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/sales-reps — list active reps (drives dashboard + portal UIs) ─
  // ?all=1 returns every row (inactive included) with ghl_user_id, email and a
  // job count — the shape Settings → Sales Reps needs. The default shape is
  // unchanged: the dashboard and portal dropdowns only ever want active reps.
  if (req.method === 'GET' && urlPath === '/api/sales-reps') {
    setCors(res);
    try {
      const qs  = new URLSearchParams(req.url.split('?')[1] || '');
      const all = qs.get('all') === '1';
      if (!all) {
        // Cached read. The dashboard and portal hit this on every page load,
        // and busting the cache here would also cost the prefetch flow a
        // Supabase round-trip per job — which is what the TTL exists to avoid.
        const rows = await loadActiveReps();
        const reps = rows
          .filter(r => r.active)
          .map(r => ({ slug: r.slug, display_name: r.display_name }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ reps }));
        return;
      }
      // Admin view: read through, so a rep added seconds ago shows up.
      invalidateRepCache();
      const rows = await loadActiveReps();
      // Job counts: one narrow select over jobs.rep_name, tallied here. Cheaper
      // than a count query per rep and small enough at this table's size.
      const counts = {};
      let unassigned = 0;
      const jr = await supabaseRequest('GET', '/rest/v1/jobs?select=rep_name');
      if (jr.status === 200 && Array.isArray(jr.body)) {
        jr.body.forEach(j => {
          if (j.rep_name) counts[j.rep_name] = (counts[j.rep_name] || 0) + 1;
          else unassigned++;
        });
      }
      const reps = rows
        .slice()
        .sort((a, b) => (b.active - a.active) || String(a.display_name).localeCompare(String(b.display_name)))
        .map(r => ({
          slug: r.slug, display_name: r.display_name, email: r.email || null,
          ghl_user_id: r.ghl_user_id, active: !!r.active, jobs: counts[r.slug] || 0
        }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ reps, unassigned_jobs: unassigned }));
    } catch(e) {
      console.error('[GET /api/sales-reps]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/sales-reps/ghl-users — the Add-rep picker's search source ────
  // Whole GHL roster, each entry flagged with whether it's already mapped, so
  // the picker can grey out existing reps instead of letting an admin create a
  // duplicate. `mapped_slug` tells the UI which rep it collides with.
  if (req.method === 'GET' && urlPath === '/api/sales-reps/ghl-users') {
    setCors(res);
    try {
      const dir = await fetchGHLUsers();
      if (!dir.ok) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: dir.error, users: [] })); return;
      }
      const reps     = await loadActiveReps();
      const bySlugId = new Map(reps.map(r => [r.ghl_user_id, r]));
      const users = dir.users
        .map(u => {
          const hit = bySlugId.get(u.id);
          return { ...u, mapped: !!hit, mapped_slug: hit ? hit.slug : null };
        })
        // Unmapped first, then alphabetical — an admin is here to add someone.
        .sort((a, b) => (a.mapped - b.mapped) || String(a.name).localeCompare(String(b.name)));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: users.length, users }));
    } catch(e) {
      console.error('[GET /api/sales-reps/ghl-users]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/sales-reps/unmapped — GHL owners with no rep row ─────────────
  // Two sources, merged and de-duped:
  //   1. recordUnmappedOwner() hits from prefetch — instant, lost on restart.
  //   2. A scan of jobs with rep_name IS NULL, re-resolved through GHL —
  //      survives restarts and catches owners this process never saw.
  // The scan costs up to 2 GHL calls per job, so it's bounded and only runs
  // when the Sales Reps tab is open. ?scan=0 skips it for a fast poll.
  if (req.method === 'GET' && urlPath === '/api/sales-reps/unmapped') {
    setCors(res);
    try {
      const qs   = new URLSearchParams(req.url.split('?')[1] || '');
      const scan = qs.get('scan') !== '0';
      const dir  = await fetchGHLUsers();
      const byId = new Map(dir.users.map(u => [u.id, u]));
      invalidateRepCache();
      const reps       = await loadActiveReps();
      const mappedIds  = new Set(reps.map(r => r.ghl_user_id));

      // Start from what prefetch already saw this process lifetime.
      const merged = new Map();
      for (const [id, row] of _unmappedOwners) {
        if (!mappedIds.has(id)) merged.set(id, { ...row, prospects: row.prospects.slice() });
      }

      let scanned = 0;
      if (scan) {
        const jr = await supabaseRequest('GET',
          '/rest/v1/jobs?select=id,prospect_email&rep_name=is.null&order=created_at.desc&limit=25');
        const jobs = (jr.status === 200 && Array.isArray(jr.body)) ? jr.body : [];
        scanned = jobs.length;
        // Small concurrency — GHL rate-limits, and this is an interactive load.
        const queue = jobs.slice();
        const worker = async () => {
          while (queue.length) {
            const job = queue.shift();
            if (!job || !job.prospect_email) continue;
            try {
              const c = await lookupGHLContact(job.prospect_email);
              if (!c) continue;
              const opp   = c.id ? await lookupGHLOpportunityOwner(c.id) : null;
              const owner = opp?.ghl_user_id || c.ghl_user_id || null;
              if (!owner || mappedIds.has(owner)) continue;
              const row = merged.get(owner)
                || { ghl_user_id: owner, hits: 0, prospects: [], source: opp ? 'ghl_opportunity' : 'ghl_contact' };
              row.hits += 1;
              if (!row.prospects.includes(job.prospect_email)) row.prospects.push(job.prospect_email);
              row.prospects = row.prospects.slice(0, 5);
              merged.set(owner, row);
            } catch (_) { /* one bad prospect shouldn't sink the list */ }
          }
        };
        await Promise.all([worker(), worker(), worker()]);
      }

      const owners = [...merged.values()]
        .map(row => {
          const u = byId.get(row.ghl_user_id);
          return {
            ...row,
            name:  u ? u.name  : null,
            email: u ? u.email : null,
            // An owner GHL no longer lists (deactivated seat) can't be added —
            // the picker has nothing to show and the POST would reject it.
            in_ghl: !!u
          };
        })
        .sort((a, b) => b.hits - a.hits);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ owners, scanned_jobs: scanned, ghl_directory_ok: dir.ok }));
    } catch(e) {
      console.error('[GET /api/sales-reps/unmapped]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/sales-reps — map a GHL user to a Deal Forge rep ─────────────
  // Body: { ghl_user_id, slug?, display_name?, email? }
  // ghl_user_id is the contract: it's what GHL's opportunity `assignedTo`
  // hands back, and what getRepByGhlUserId() joins on. Name and email are
  // pulled from the GHL directory so the row matches GHL exactly; the caller
  // may override them. slug is derived when omitted.
  if (req.method === 'POST' && urlPath === '/api/sales-reps') {
    setCors(res);
    try {
      const body      = await parseBody(req);
      const ghlUserId = String(body.ghl_user_id || '').trim();
      if (!ghlUserId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'ghl_user_id is required' })); return;
      }

      // Validate against the live GHL roster when we can reach it. If GHL is
      // down we still allow the insert rather than blocking an admin — but
      // then display_name has to come from the request.
      const dir     = await fetchGHLUsers();
      const ghlUser = dir.ok ? dir.users.find(u => u.id === ghlUserId) : null;
      if (dir.ok && !ghlUser) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `GHL user ${ghlUserId} not found in location ${GHL_LOCATION_ID}` })); return;
      }

      const displayName = String(body.display_name || ghlUser?.name || '').trim();
      if (!displayName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'display_name is required (GHL user has no name)' })); return;
      }
      const email = String(body.email || ghlUser?.email || '').trim().toLowerCase() || null;

      invalidateRepCache();
      const existing = await loadActiveReps();
      const dupe     = existing.find(r => r.ghl_user_id === ghlUserId);
      if (dupe) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Already mapped to rep "${dupe.slug}"`, slug: dupe.slug })); return;
      }

      const taken = existing.map(r => r.slug);
      let slug = String(body.slug || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (!slug) slug = deriveRepSlug(displayName, taken);
      if (taken.includes(slug)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Slug "${slug}" is already in use` })); return;
      }

      const ins = await supabaseRequest('POST', '/rest/v1/sales_reps',
        { ghl_user_id: ghlUserId, slug, display_name: displayName, email, active: true },
        { 'Prefer': 'return=representation' });
      if (ins.status >= 400) {
        const bodyStr = (typeof ins.body === 'string') ? ins.body : JSON.stringify(ins.body);
        throw new Error(`Supabase insert ${ins.status}: ${bodyStr.slice(0, 300)}`);
      }
      // Drop the ID from the pending list — it's a rep now, not a suggestion.
      _unmappedOwners.delete(ghlUserId);
      invalidateRepCache();
      console.log(`[POST /api/sales-reps] mapped GHL ${ghlUserId} → ${slug} (${displayName})`);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rep: { slug, display_name: displayName, email, ghl_user_id: ghlUserId, active: true, jobs: 0 } }));
    } catch(e) {
      console.error('[POST /api/sales-reps]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/sales-reps/:slug — deactivate / reactivate / rename ────────
  // Body: { active?, display_name? }
  // Deliberately no slug rename: jobs.rep_name stores the slug, so changing it
  // would orphan every job that rep has ever run. Deactivating hides them from
  // the dropdowns while their history stays intact and attributed.
  if (req.method === 'PATCH' && urlPath.match(/^\/api\/sales-reps\/[^/]+$/)) {
    setCors(res);
    const slug = decodeURIComponent(urlPath.split('/')[3] || '').toLowerCase();
    try {
      const body  = await parseBody(req);
      const patch = {};
      if (body.active !== undefined)       patch.active       = !!body.active;
      if (body.display_name !== undefined) patch.display_name = String(body.display_name).trim();
      if (patch.display_name === '') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'display_name cannot be blank' })); return;
      }
      if (!Object.keys(patch).length) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'nothing to update (pass active and/or display_name)' })); return;
      }
      patch.updated_at = new Date().toISOString();
      const r = await supabaseRequest('PATCH', `/rest/v1/sales_reps?slug=eq.${encodeURIComponent(slug)}`,
        patch, { 'Prefer': 'return=representation' });
      if (r.status >= 400) {
        const bodyStr = (typeof r.body === 'string') ? r.body : JSON.stringify(r.body);
        throw new Error(`Supabase PATCH ${r.status}: ${bodyStr.slice(0, 300)}`);
      }
      if (!Array.isArray(r.body) || !r.body.length) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `No rep with slug "${slug}"` })); return;
      }
      invalidateRepCache();
      console.log(`[PATCH /api/sales-reps/${slug}]`, JSON.stringify(patch));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rep: r.body[0] }));
    } catch(e) {
      console.error('[PATCH /api/sales-reps/:slug]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/diag/ghl-users — list every GHL user in the location so the ──
  // seed SQL can be populated with real IDs. Quick one-off helper for first
  // setup; output is name + id + email pairs we can paste into UPDATEs.
  if (req.method === 'GET' && urlPath === '/api/diag/ghl-users') {
    setCors(res);
    try {
      const dir = await fetchGHLUsers({ force: true });
      if (!dir.ok) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: dir.error })); return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: dir.users.length, users: dir.users }));
    } catch(e) {
      console.error('[GET /api/diag/ghl-users]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/admin/sync-rep-emails — pull sales rep emails from GHL ──────
  // One-shot sync: for every sales_reps row that has a ghl_user_id, fetch the
  // corresponding GHL user's email (and refresh display_name) and write back
  // to the sales_reps table. Used to populate the email column after the
  // one-time `ALTER TABLE sales_reps ADD COLUMN email TEXT` migration, and
  // whenever the team roster changes. Idempotent — only writes when GHL's
  // value differs from what's already stored. Boot-time auto-sync also calls
  // this when any active rep is missing an email.
  if (req.method === 'POST' && urlPath === '/api/admin/sync-rep-emails') {
    setCors(res);
    try {
      const result = await syncRepEmailsFromGHL();
      const status = result.ok ? 200 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (e) {
      console.error('[POST /api/admin/sync-rep-emails]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/diag/rep-resolve?email=… — walk the whole resolve chain and ──
  // return JSON. Useful when the New Job dropdown stays blank — you can see
  // exactly which step fell through (no contact, no opp, opp without owner,
  // owner without a sales_reps mapping, etc.). Returns ghl_user_id but no
  // secrets, so safe to leave un-gated.
  if (req.method === 'GET' && urlPath === '/api/diag/rep-resolve') {
    setCors(res);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const email = (qs.get('email') || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'pass ?email=…' })); return;
    }
    // Always read sales_reps fresh on a diag hit. The 5-min cache otherwise
    // hides table edits made in Supabase, which is exactly when we want to
    // verify that an UPDATE landed.
    invalidateRepCache();
    try {
      const contact = await lookupGHLContact(email);
      const oppOwner = contact?.id ? await lookupGHLOpportunityOwner(contact.id) : null;
      const candidateUserId = oppOwner?.ghl_user_id || contact?.ghl_user_id || null;
      const repRow = candidateUserId ? await getRepByGhlUserId(candidateUserId) : null;
      const reps = await loadActiveReps();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        email,
        steps: {
          ghl_contact: contact ? {
            id: contact.id, name: contact.name, company: contact.company,
            contact_owner_user_id: contact.ghl_user_id || null
          } : null,
          ghl_opportunity: oppOwner ? {
            opportunity_id:   oppOwner.opportunity_id,
            opportunity_name: oppOwner.opportunity_name,
            opp_owner_user_id: oppOwner.ghl_user_id
          } : null,
          candidate_user_id: candidateUserId,
          candidate_source: oppOwner ? 'opportunity' : (contact?.ghl_user_id ? 'contact' : null),
          rep_lookup_result: repRow ? { slug: repRow.slug, display_name: repRow.display_name, active: repRow.active } : null
        },
        sales_reps_table: reps.map(r => ({
          slug: r.slug, display_name: r.display_name, ghl_user_id: r.ghl_user_id, active: r.active
        }))
      }));
    } catch(e) {
      console.error('[GET /api/diag/rep-resolve]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PATCH /api/jobs/:id/rep — override sales rep on an existing job ────────
  // Body: { slug: 'melissa' | 'ryan' | 'armando' | null }
  // Validates against sales_reps to keep rep_name from drifting away from the
  // canonical slug set. Pass slug=null/empty to clear the assignment.
  if (req.method === 'PATCH' && urlPath.match(/^\/api\/jobs\/[^/]+\/rep$/)) {
    setCors(res);
    const jobId = urlPath.split('/')[3];
    try {
      const body = await parseBody(req);
      const slug = (body.slug == null ? '' : String(body.slug)).trim().toLowerCase() || null;
      if (slug) {
        const rep = await getRepBySlug(slug);
        if (!rep) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Unknown rep slug: ${slug}` }));
          return;
        }
      }
      const r = await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
        { rep_name: slug, updated_at: new Date().toISOString() },
        { 'Prefer': 'return=minimal' }
      );
      if (r.status >= 400) throw new Error(`Supabase PATCH failed: ${r.status}`);
      console.log(`[PATCH /api/jobs/${jobId}/rep] rep_name → ${slug || 'NULL'}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, slug }));
    } catch(e) {
      console.error('[PATCH /api/jobs/:id/rep]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/rerun-apollo — re-run lead search with current ICP ──
  if (req.method === 'POST' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/rerun-apollo')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/rerun-apollo'.length);
    try {
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const icp = (job.extracted_data || {}).icp || {};
      // No individual filter is required — rep can run with any combination.
      // We only block a totally empty search (every chip cleared) because an
      // unconstrained Apollo query returns millions of random people, which
      // wastes credits and isn't what an empty-chip UI is asking for.
      const hasAnyFilter = (Array.isArray(icp.apollo_titles) && icp.apollo_titles.length > 0)
        || (Array.isArray(icp.apollo_keyword) && icp.apollo_keyword.length > 0)
        || (typeof icp.apollo_keyword === 'string' && icp.apollo_keyword.trim().length > 0)
        || (Array.isArray(icp.apollo_geography) && icp.apollo_geography.length > 0)
        || (Array.isArray(icp.apollo_employee_ranges) && icp.apollo_employee_ranges.length > 0)
        || (Array.isArray(icp.person_seniorities) && icp.person_seniorities.length > 0)
        || (Array.isArray(icp.apollo_person_locations) && icp.apollo_person_locations.length > 0)
        || (icp.apollo_revenue_range && (icp.apollo_revenue_range.min != null || icp.apollo_revenue_range.max != null));
      if (!hasAnyFilter) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No ICP filters set — nothing to search' }));
        return;
      }
      // Run the Apollo search (async — respond immediately, save results when done)
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Apollo search started — poll job status for results' }));
      // Background: run search and save results
      (async () => {
        // Throttled progress writer — at most one DB patch per 700ms unless progress
        // hits 100. The frontend polls every 2s anyway, so finer-grained writes burn
        // Supabase round-trips for no visible benefit.
        let lastWrite = 0;
        const writeProgress = async (snapshot) => {
          const now = Date.now();
          const isFinal = snapshot.progress >= 100 || snapshot.status === 'completed' || snapshot.status === 'failed';
          if (!isFinal && now - lastWrite < 700) return;
          lastWrite = now;
          try {
            const fresh = await getJob(jobId);
            const ext = fresh?.extracted_data || {};
            const updated = {
              ...ext,
              _generated: {
                ...(ext._generated || {}),
                apollo_rerun: { ...snapshot, updated_at: new Date().toISOString() }
              }
            };
            await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
              { extracted_data: updated },
              { 'Prefer': 'return=minimal' }
            );
          } catch (e) {
            // Progress writes are best-effort — never fail the search because we couldn't update progress
            console.warn('[rerun-apollo] progress write failed:', e.message);
          }
        };
        try {
          console.log(`[rerun-apollo] Starting for job ${jobId}`);
          await writeProgress({ status: 'running', progress: 5, message: 'Starting Apollo search…' });
          // Same research-keyword widening as the pipeline run, from the latest research.
          const { icp: searchIcp, info: researchFilters } =
            researchLeadFilters(icp, await getJobTamResearch(jobId), job.extracted_data || {});
          const result = await fetchLeadsFromApollo(searchIcp, snapshot =>
            writeProgress({ status: 'running', ...snapshot })
          );
          if (result && result.leads) {
            // Apollo's narrow lead-search count. Shared outreach helper keeps this
            // in sync with handleLeadList / tam_estimate. This value is written to
            // _generated.tam_total as a FALLBACK layer — the portal prefers the
            // tam_estimate task's LLM-broadened TAM over it, so a lead re-run does
            // not clobber the headline TAM.
            const tam = result.total || 0;
            const recommendedOutreach = computeRecommendedOutreach(tam);

            // Dedup + size fallback + people-match — same shared helper
            // handleLeadList uses, so a rerun produces an identically-shaped list
            // (25 unique-company leads, real names + emails baked in from the match
            // call). Cache hits from prior jobs for this prospect skip the Apollo
            // call entirely; brand-new leads still cost 1 credit each.
            const enrichmentCache = await getCachedApolloEnrichments(job.prospect_email, job.id);
            if (enrichmentCache.size) {
              console.log(`[rerun-apollo] Apollo enrichment cache: ${enrichmentCache.size} leads from prior jobs for ${job.prospect_email}`);
            }
            const { leads: finalizedLeads, titleMix } = await finalizeLeadList(result.leads, searchIcp, enrichmentCache,
              snapshot => writeProgress({ status: 'running', ...snapshot }),
              result.finalPayload ? (result.finalPayload.person_titles || []) : undefined);
            console.log(`[rerun-apollo] Dedup: ${result.leads.length} → ${finalizedLeads.length} unique-company leads`);
            // Same thin/degenerate explanation as the initial run (rerun is the
            // exact path that produced the silent "1 lead" after a filter edit).
            const rerunWarning = buildLeadWarning({ leads: finalizedLeads, total: tam, uniqueCompanies: result.uniqueCompanies ?? null, icp });
            if (rerunWarning && rerunWarning.level !== 'info') {
              await createNotification({
                type:  'apollo_warning',
                title: rerunWarning.level === 'error' ? 'Lead query too narrow' : `Low leads: only ${finalizedLeads.length} found`,
                body:  rerunWarning.message,
                jobId: jobId
              }).catch(() => {});
            }
            // Force the final save-write through even if it fell within the 700ms throttle.
            lastWrite = 0;
            await writeProgress({ status: 'running', progress: 95, message: 'Saving results…' });

            // Re-read latest extracted_data so we don't clobber progress writes that
            // landed during the search (writeProgress patches extracted_data too).
            const fresh = await getJob(jobId);
            const existingData = fresh?.extracted_data || {};
            // Field names here MUST match what mockup-portal.html reads from
            // existingGen (see line ~2074: `existingGen.leads`, `tam_total`, etc).
            const updatedData = {
              ...existingData,
              _generated: {
                ...(existingData._generated || {}),
                leads:                finalizedLeads,
                tam_total:            tam,
                adjacent_tam_total:   result.adjacent_total ?? null,
                tam_source:           result.tamSource,
                recommendedOutreach:  recommendedOutreach,
                uniqueCompanies:      result.uniqueCompanies ?? null,
                lead_warning:         rerunWarning,
                title_mix:            titleMix,
                leadsTaskStatus:     'completed',
                research_filters:     researchFilters,
                apollo_diagnostics:   { ...(result.diagnostics || {}), title_mix: titleMix, research_filters: researchFilters },
                apollo_rerun:         {
                  status:     'completed',
                  progress:   100,
                  message:    `Done — ${finalizedLeads.length} leads, TAM ${tam.toLocaleString()}`,
                  finished_at: new Date().toISOString()
                }
              }
            };
            await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
              { extracted_data: updatedData, updated_at: new Date().toISOString() },
              { 'Prefer': 'return=minimal' }
            );
            console.log(`[rerun-apollo] Job ${jobId}: saved ${result.leads.length} leads, TAM=${tam}, outreach=${recommendedOutreach}/mo`);
          } else {
            console.warn(`[rerun-apollo] Job ${jobId}: search returned no result`);
            await writeProgress({ status: 'failed', progress: 100, message: 'Apollo search returned no result.' });
          }
        } catch(e) {
          console.error(`[rerun-apollo] Job ${jobId} error:`, e.message);
          await writeProgress({ status: 'failed', progress: 100, message: 'Search failed: ' + e.message });
        }
      })();
    } catch(e) {
      console.error('[POST /api/jobs/rerun-apollo]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/leads/reveal — on-demand person enrichment (1 credit) ──
  // Body: { apollo_id: "..." }. Calls Apollo people/match by id (no reveal flags
  // for email/phone — work email comes back free in the default match response;
  // personal email and phone require reveal flags we never set). Costs exactly
  // 1 enrichment credit per call. Idempotent: if a lead is already revealed,
  // returns the existing data without spending another credit.
  if (req.method === 'POST' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/leads/reveal')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/leads/reveal'.length);
    try {
      const body = await parseBody(req);
      const apolloId = (body.apollo_id || '').trim();
      if (!apolloId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'apollo_id required' })); return;
      }
      const job = await getJob(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job not found' })); return;
      }
      const existingData = job.extracted_data || {};
      // Source-of-truth resolution mirrors buildCompatSession in mockup-portal.html:
      // _generated.leads wins; fall back to lead_list task output. We always write
      // back to _generated so future reads pick up the revealed fields.
      let leads = existingData._generated?.leads;
      if (!Array.isArray(leads) || leads.length === 0) {
        const taskRes = await supabaseRequest(
          'GET',
          `/rest/v1/tasks?job_id=eq.${jobId}&task_type=eq.lead_list&select=output_data&limit=1`
        );
        leads = taskRes.body?.[0]?.output_data?.leads || [];
      }
      const idx = leads.findIndex(l => l && l.apollo_id === apolloId);
      if (idx === -1) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Lead not found in this job' })); return;
      }
      if (leads[idx].revealed) {
        // Already revealed — return current state, do not re-spend the credit.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ lead: leads[idx], cached: true })); return;
      }
      const apolloKey = process.env.APOLLO_API_KEY;
      const matchRes = await fetch('https://api.apollo.io/api/v1/people/match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apolloKey },
        body: JSON.stringify({ id: apolloId }),  // NO reveal_phone_number, NO reveal_personal_emails
        signal: AbortSignal.timeout(10000)
      });
      if (!matchRes.ok) {
        console.error(`[reveal] Apollo HTTP ${matchRes.status} for ${apolloId}`);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Apollo enrichment failed' })); return;
      }
      const matchData = await matchRes.json();
      const p = matchData.person || {};
      const fullName = (p.first_name && p.last_name)
        ? `${p.first_name} ${p.last_name}`.trim()
        : (p.name || leads[idx].name);
      // Reveal scope: full name + work email + real employee count.
      // The employee count rides along for free in people/match — the search
      // endpoint strips it, but the match response (the 1-credit reveal call)
      // returns the full organization block with estimated_num_employees. We
      // capture it here and let it override the band fallback ("1–50 emp" from
      // the ICP filter) with a real number like "130 emp". No extra credit cost.
      // We still do NOT swap linkedin_url (company URL stays), and we still
      // skip photo_url / headline — kept that scope unchanged.
      const employeeCount = p.organization?.estimated_num_employees;
      const updatedLead = {
        ...leads[idx],
        name:     fullName,
        email:    p.email || null,
        revealed: true
      };
      if (Number.isFinite(employeeCount) && employeeCount > 0) {
        updatedLead.company_size = fmtEmp(employeeCount);
      }
      // Same email-domain → website override as the bulk peopleMatchAllLeads
      // path — when the work email is non-free-mail and matches the company
      // name, prefer it over the DDG proxy result.
      if (updatedLead.email) {
        const emailDomain = (updatedLead.email.split('@')[1] || '').toLowerCase().trim();
        if (emailDomain && !isFreeMailDomain(emailDomain) && emailDomainMatchesCompany(emailDomain, updatedLead.company)) {
          updatedLead.website = 'https://' + emailDomain;
        }
      }
      leads[idx] = updatedLead;
      // Persist the mutated leads array back into _generated.
      const updatedData = {
        ...existingData,
        _generated: { ...(existingData._generated || {}), leads }
      };
      await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
        { extracted_data: updatedData, updated_at: new Date().toISOString() },
        { 'Prefer': 'return=minimal' }
      );
      console.log(`[reveal] Job ${jobId} lead ${apolloId}: revealed → ${fullName} (1 credit)`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ lead: updatedLead, cached: false }));
    } catch(e) {
      console.error('[POST /api/jobs/leads/reveal]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/generate — backwards-compat shim → creates job, polls extract ─
  if (req.method === 'POST' && urlPath === '/api/generate') {
    setCors(res);
    try {
      const body       = await parseBody(req);
      const email      = (body.email || '').trim().toLowerCase();
      const websiteUrl = (body.websiteUrl || '').trim().replace(/^https?:\/\//, '').split('/')[0].toLowerCase();

      if (!email || !email.includes('@')) {
        res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Valid email required' })); return;
      }

      // Create job + Stage 1 tasks
      const job = await createJob(email, websiteUrl || null, null);
      await createTasks(job.id, ['extract', 'prospect_research']);

      // Poll until extract completes or 90s timeout
      const deadline = Date.now() + 90000;
      let finalJob = null;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 2000));
        finalJob = await getJob(job.id);
        if (finalJob?.extracted_data) break;
      }

      const extracted  = finalJob?.extracted_data || {};
      const company    = extracted.prospect?.company || websiteUrl || email.split('@')[1];
      const name       = extracted.prospect?.contact_name || extracted.prospect?.name || null;
      const industry   = extracted.icp?.industry || 'consulting';
      const meta       = extracted._meta || {};

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        job_id:          job.id,
        sessionToken:    job.id,  // portal reads ?job= or ?session= — both supported
        company,
        name,
        industry,
        transcriptFound: meta.transcript?.found || false,
        websiteScraped:  meta.website?.scraped  || false,
        portalUrl:       `/${job.id}/how-it-works`
      }));
    } catch(err) {
      console.error('[/api/generate]', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ── GET /api/prompts — list all prompts ─────────────────────────────────────
  if (req.method === 'GET' && urlPath === '/api/prompts') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/prompts?order=category.asc,slug.asc');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/prompts/:slug — single prompt ──────────────────────────────────
  if (req.method === 'GET' && urlPath.startsWith('/api/prompts/') && !urlPath.endsWith('/history')) {
    setCors(res);
    const slug = decodeURIComponent(urlPath.slice('/api/prompts/'.length));
    try {
      const r = await supabaseRequest('GET', `/rest/v1/prompts?slug=eq.${encodeURIComponent(slug)}&limit=1`);
      const prompt = Array.isArray(r.body) ? r.body[0] : null;
      if (!prompt) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(prompt));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/prompts/:slug/history — version history ────────────────────────
  if (req.method === 'GET' && urlPath.startsWith('/api/prompts/') && urlPath.endsWith('/history')) {
    setCors(res);
    const slug = decodeURIComponent(urlPath.slice('/api/prompts/'.length, -'/history'.length));
    try {
      const pr = await supabaseRequest('GET', `/rest/v1/prompts?slug=eq.${encodeURIComponent(slug)}&limit=1`);
      const prompt = Array.isArray(pr.body) ? pr.body[0] : null;
      if (!prompt) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); return; }
      const vr = await supabaseRequest('GET', `/rest/v1/prompt_versions?prompt_id=eq.${prompt.id}&order=version.desc`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(vr.body));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── PUT /api/prompts/:slug — update prompt + save version ───────────────────
  if (req.method === 'PUT' && urlPath.startsWith('/api/prompts/')) {
    setCors(res);
    const slug = decodeURIComponent(urlPath.slice('/api/prompts/'.length));
    try {
      const body = await parseBody(req);
      const pr = await supabaseRequest('GET', `/rest/v1/prompts?slug=eq.${encodeURIComponent(slug)}&limit=1`);
      const prompt = Array.isArray(pr.body) ? pr.body[0] : null;
      if (!prompt) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); return; }
      const newVersion = prompt.version + 1;
      // Save current version to history
      await supabaseRequest('POST', '/rest/v1/prompt_versions', {
        prompt_id:      prompt.id,
        version_number: prompt.version,
        content:        prompt.content,
        notes:          prompt.notes   || null,
        created_by:     prompt.updated_by || 'system'
      });
      // Update the prompt
      await supabaseRequest('PATCH', `/rest/v1/prompts?id=eq.${prompt.id}`, {
        content: body.content || prompt.content,
        notes: body.notes || null,
        updated_by: body.updated_by || 'sales_rep',
        version: newVersion,
        updated_at: new Date().toISOString()
      }, { 'Prefer': 'return=minimal' });
      console.log(`[prompts] Updated ${slug} to v${newVersion}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: newVersion }));
    } catch(e) {
      console.error('[PUT /api/prompts]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Copy Brain — Examples CRUD ────────────────────────────────────────────
  // Same shape as principles but with { label, content } instead of just text.
  // GET /api/copy-brain/examples — list ordered by position
  if (req.method === 'GET' && urlPath === '/api/copy-brain/examples') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/copy_brain_examples?order=position.asc');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body || []));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // POST /api/copy-brain/examples — create { title, description, enabled?, position? }
  if (req.method === 'POST' && urlPath === '/api/copy-brain/examples') {
    setCors(res);
    try {
      const body = await parseBody(req);
      // Accept legacy {label, content} for backward compat with any in-flight clients
      const title = (body.title || body.label || '').trim();
      const description = (body.description || body.content || '').trim();
      if (!title || !description) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'title and description required' })); return;
      }
      let position = body.position;
      if (typeof position !== 'number') {
        const maxR = await supabaseRequest('GET', '/rest/v1/copy_brain_examples?select=position&order=position.desc&limit=1');
        position = ((maxR.body && maxR.body[0] && maxR.body[0].position) || 0) + 1;
      }
      const r = await supabaseRequest('POST', '/rest/v1/copy_brain_examples',
        { title, description, enabled: body.enabled !== false, position },
        { 'Prefer': 'return=representation' }
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // PATCH /api/copy-brain/examples/:id
  if (req.method === 'PATCH' && urlPath.startsWith('/api/copy-brain/examples/')) {
    setCors(res);
    const id = urlPath.slice('/api/copy-brain/examples/'.length);
    try {
      const body = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.title === 'string') patch.title = body.title;
      if (typeof body.description === 'string') patch.description = body.description;
      // Legacy aliases
      if (typeof body.label === 'string' && patch.title === undefined) patch.title = body.label;
      if (typeof body.content === 'string' && patch.description === undefined) patch.description = body.content;
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.position === 'number') patch.position = body.position;
      const r = await supabaseRequest('PATCH', `/rest/v1/copy_brain_examples?id=eq.${encodeURIComponent(id)}`,
        patch, { 'Prefer': 'return=representation' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // DELETE /api/copy-brain/examples/:id
  if (req.method === 'DELETE' && urlPath.startsWith('/api/copy-brain/examples/')) {
    setCors(res);
    const id = urlPath.slice('/api/copy-brain/examples/'.length);
    try {
      await supabaseRequest('DELETE', `/rest/v1/copy_brain_examples?id=eq.${encodeURIComponent(id)}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Copy Brain — Principles CRUD ──────────────────────────────────────────
  // GET /api/copy-brain/principles — list ordered by position
  if (req.method === 'GET' && urlPath === '/api/copy-brain/principles') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/copy_brain_principles?order=position.asc');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(r.body || []));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // POST /api/copy-brain/principles — create { text, enabled?, position? }
  if (req.method === 'POST' && urlPath === '/api/copy-brain/principles') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const text = (body.text || '').trim();
      if (!text) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'text required' })); return;
      }
      // Default position: tail of the list
      let position = body.position;
      if (typeof position !== 'number') {
        const maxR = await supabaseRequest('GET', '/rest/v1/copy_brain_principles?select=position&order=position.desc&limit=1');
        position = ((maxR.body && maxR.body[0] && maxR.body[0].position) || 0) + 1;
      }
      const r = await supabaseRequest('POST', '/rest/v1/copy_brain_principles',
        { text, enabled: body.enabled !== false, position },
        { 'Prefer': 'return=representation' }
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // PATCH /api/copy-brain/principles/:id — update text/enabled/position
  if (req.method === 'PATCH' && urlPath.startsWith('/api/copy-brain/principles/')) {
    setCors(res);
    const id = urlPath.slice('/api/copy-brain/principles/'.length);
    try {
      const body = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.text === 'string') patch.text = body.text;
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.position === 'number') patch.position = body.position;
      const r = await supabaseRequest('PATCH', `/rest/v1/copy_brain_principles?id=eq.${encodeURIComponent(id)}`,
        patch, { 'Prefer': 'return=representation' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // DELETE /api/copy-brain/principles/:id
  if (req.method === 'DELETE' && urlPath.startsWith('/api/copy-brain/principles/')) {
    setCors(res);
    const id = urlPath.slice('/api/copy-brain/principles/'.length);
    try {
      await supabaseRequest('DELETE', `/rest/v1/copy_brain_principles?id=eq.${encodeURIComponent(id)}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // GET /api/copy-brain/config — singleton { business_context, format_rules }
  if (req.method === 'GET' && urlPath === '/api/copy-brain/config') {
    setCors(res);
    try {
      const r = await supabaseRequest('GET', '/rest/v1/copy_brain_config?order=id.asc&limit=1');
      const row = (Array.isArray(r.body) ? r.body[0] : null) || { business_context: '', format_rules: '' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(row));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // PUT /api/copy-brain/config — update singleton (creates if missing)
  if (req.method === 'PUT' && urlPath === '/api/copy-brain/config') {
    setCors(res);
    try {
      const body = await parseBody(req);
      const patch = { updated_at: new Date().toISOString() };
      if (typeof body.business_context === 'string') patch.business_context = body.business_context;
      if (typeof body.format_rules === 'string') patch.format_rules = body.format_rules;
      const existing = await supabaseRequest('GET', '/rest/v1/copy_brain_config?order=id.asc&limit=1');
      const row = Array.isArray(existing.body) ? existing.body[0] : null;
      if (row) {
        const r = await supabaseRequest('PATCH', `/rest/v1/copy_brain_config?id=eq.${row.id}`, patch, { 'Prefer': 'return=representation' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
      } else {
        const r = await supabaseRequest('POST', '/rest/v1/copy_brain_config', patch, { 'Prefer': 'return=representation' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(r.body) ? r.body[0] : r.body));
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── POST /api/jobs/:id/regenerate/webinar-titles ──────────────────────────
  // Re-runs the webinar_titles generator against the current Copy Brain.
  // Mirrors the rerun-apollo pattern: respond 202 immediately, run async,
  // write progress to extracted_data._generated.webinar_rerun every poll.
  // On success, patches both the tasks.webinar_titles.output_data row AND
  // _generated.webinarTitles so the portal hot-reloads in place.
  if (req.method === 'POST' && urlPath.startsWith('/api/jobs/') && urlPath.endsWith('/regenerate/webinar-titles')) {
    setCors(res);
    const jobId = urlPath.slice('/api/jobs/'.length, -'/regenerate/webinar-titles'.length);
    try {
      // Parse body before sending 202 — once the response is finalized the
      // request stream can be discarded. Body is optional; the legacy callers
      // POST with no payload, the Calendar Invite chat input adds { prompt }.
      const body = await parseBody(req).catch(() => ({}));
      const customInstructions = (body && typeof body.prompt === 'string') ? body.prompt.slice(0, 800).trim() : '';
      const job = await getJob(jobId);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Job not found' })); return; }
      const extracted = job.extracted_data || {};
      if (!extracted.icp && !extracted.prospect) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Job has no extracted_data — run extract first' })); return;
      }
      const clearedOverrides = await clearInviteCopyOverrides(jobId);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Regeneration started — poll job for progress', cleared_overrides: clearedOverrides }));

      (async () => {
        const writeRerun = async (snapshot) => {
          try {
            const fresh = await getJob(jobId);
            const ext   = fresh?.extracted_data || {};
            const updated = {
              ...ext,
              _generated: {
                ...(ext._generated || {}),
                webinar_rerun: { ...snapshot, updated_at: new Date().toISOString() }
              }
            };
            await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
              { extracted_data: updated }, { 'Prefer': 'return=minimal' });
          } catch (e) { console.warn('[regen-webinar-titles] progress write failed:', e.message); }
        };
        try {
          console.log(`[regen-webinar-titles] Starting for job ${jobId}`);
          await writeRerun({ status: 'running', progress: 10, message: 'Loading Copy Brain…' });
          const company = extracted.prospect?.company || job.prospect_company || 'Your Company';
          await writeRerun({ status: 'running', progress: 30, message: customInstructions ? 'Calling Claude Sonnet with rep prompt…' : 'Calling Claude Sonnet…' });
          const result = await generateWebinarTitles(extracted, company, job, customInstructions);
          await writeRerun({ status: 'running', progress: 90, message: 'Saving variants…' });

          // 1) Update the task row so portal's primary read path picks it up.
          // Column is `error_message` (not `error`) — passing the wrong column made
          // PostgREST reject the entire PATCH, leaving the task with the older
          // output schema while the _generated mirror updated correctly. Log the
          // status code so any future schema mismatch surfaces immediately instead
          // of silently masking the new copy with stale task output.
          const taskR = await supabaseRequest('GET', `/rest/v1/tasks?job_id=eq.${jobId}&task_type=eq.webinar_titles&limit=1`);
          const taskRow = Array.isArray(taskR.body) ? taskR.body[0] : null;
          if (taskRow) {
            const patchR = await supabaseRequest('PATCH', `/rest/v1/tasks?id=eq.${taskRow.id}`,
              { output_data: result, status: 'completed', error_message: null, updated_at: new Date().toISOString() },
              { 'Prefer': 'return=minimal' });
            if (patchR.status >= 400) {
              console.error(`[regen-webinar-titles] Task PATCH FAILED status=${patchR.status} body=${JSON.stringify(patchR.body).slice(0,400)}`);
            }
          } else {
            console.warn(`[regen-webinar-titles] No webinar_titles task row found for job ${jobId} — only the mirror was updated`);
          }
          // 2) Cascade — reset downstream tasks that depend on webinar_titles so they
          // re-run with the fresh variants. Without this the rendered calendar HTML
          // asset stays frozen on the previous run's output, even though the variant
          // text in the modal updates from the mirror. The worker picks up the reset
          // rows within 3s because their dependency (webinar_titles) is now completed
          // with new output.
          await writeRerun({ status: 'running', progress: 92, message: 'Re-running calendar visual…' });
          const downstreamTypes = ['calendar_visual'];
          for (const t of downstreamTypes) {
            try {
              const r = await supabaseRequest(
                'PATCH',
                `/rest/v1/tasks?job_id=eq.${jobId}&task_type=eq.${t}`,
                { status: 'pending', error_message: null, output_data: null, asset_url: null, attempts: 0, updated_at: new Date().toISOString() },
                { 'Prefer': 'return=minimal' }
              );
              if (r.status >= 400) {
                console.warn(`[regen-webinar-titles] Cascade reset failed for ${t}: status=${r.status} body=${JSON.stringify(r.body).slice(0,200)}`);
              }
            } catch (e) {
              console.warn(`[regen-webinar-titles] Cascade reset error for ${t}: ${e.message}`);
            }
          }

          // 3) Mirror to _generated for redundancy + final progress flag
          const fresh = await getJob(jobId);
          const ext   = fresh?.extracted_data || {};
          const updated = {
            ...ext,
            _generated: {
              ...(ext._generated || {}),
              webinarTitles: result,
              webinar_rerun: {
                status: 'completed', progress: 100,
                message: 'Variants regenerated · downstream re-running',
                finished_at: new Date().toISOString()
              }
            }
          };
          await supabaseRequest('PATCH', `/rest/v1/jobs?id=eq.${jobId}`,
            { extracted_data: updated, updated_at: new Date().toISOString() },
            { 'Prefer': 'return=minimal' });
          console.log(`[regen-webinar-titles] Job ${jobId}: variants regenerated + downstream queued`);
        } catch (e) {
          console.error(`[regen-webinar-titles] Job ${jobId} error:`, e.message);
          await writeRerun({ status: 'failed', progress: 100, message: 'Regeneration failed: ' + e.message });
        }
      })();
    } catch (e) {
      console.error('[POST /api/jobs/regenerate/webinar-titles]', e.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── GET /api/portal-data — legacy session endpoint ────────────────────────
  if (req.method === 'GET' && urlPath === '/api/portal-data') {
    setCors(res);
    const params = new URLSearchParams(req.url.split('?')[1] || '');
    const token  = params.get('session') || params.get('job');
    if (!token) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'session or job param required' })); return;
    }
    try {
      const job   = await getJob(token);
      if (!job) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Not found' })); return; }
      const extracted = job.extracted_data || {};
      const meta      = extracted._meta || {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        email:      job.prospect_email,
        domain:     job.prospect_website,
        transcript: meta.transcript || { found: false },
        website:    meta.website    || { domain: job.prospect_website, scraped: false },
        extracted
      }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // ── Lloyd avatar ──────────────────────────────────────────────────────────
  // Serves assets/lloyd-yip.jpg (or .png) directly. The previous LinkedIn-CDN
  // proxy stopped working because LinkedIn rotates signed image URLs and
  // blocks server-to-server fetches without proper session cookies. Local file
  // is the only stable option. Falls back to 404 if the file is missing so the
  // <img onerror> handler on the page degrades gracefully to the initials chip.
  if (urlPath === '/lloyd-avatar') {
    const candidates = ['lloyd-yip.jpg', 'lloyd-yip.jpeg', 'lloyd-yip.png'];
    for (const filename of candidates) {
      const filePath = path.join(__dirname, 'assets', filename);
      if (fs.existsSync(filePath)) {
        const ext = path.extname(filename);
        const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }
    console.warn('[lloyd-avatar] No file found at assets/lloyd-yip.{jpg,png}');
    res.writeHead(404); res.end();
    return;
  }

  // ── Portal deep-link routing ──────────────────────────────────────────────
  // URLs of shape /<jobId>/<tab-slug> serve mockup-portal.html; the client
  // reads the job id + slug from window.location.pathname. Plain /<jobId>
  // redirects to /<jobId>/how-it-works. Legacy /?job=<uuid> URLs already
  // handed out to prospects 302 to the new path-based shape so links stay live.
  const UUID_PATH_RE = /^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/([a-z0-9-]+))?\/?$/i;
  const portalMatch = urlPath.match(UUID_PATH_RE);
  let portalJobId = null;  // set when a portal deep-link resolves → drives ROI seed injection
  if (portalMatch) {
    if (!portalMatch[2]) {
      const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      res.writeHead(302, { Location: `/${portalMatch[1]}/how-it-works${qs}` });
      res.end();
      return;
    }
    portalJobId = portalMatch[1];
    urlPath = '/mockup-portal.html';
  } else if (urlPath === '/' || urlPath === '') {
    const qIdx = req.url.indexOf('?');
    if (qIdx >= 0) {
      const legacyParams = new URLSearchParams(req.url.slice(qIdx + 1));
      const legacyJob = legacyParams.get('job');
      if (legacyJob && /^[0-9a-f-]{36}$/i.test(legacyJob)) {
        legacyParams.delete('job');
        const tail = legacyParams.toString();
        res.writeHead(302, { Location: `/${legacyJob}/how-it-works${tail ? `?${tail}` : ''}` });
        res.end();
        return;
      }
      // Portal preview from the dashboard (/?edit=true or /?preview) still serves
      // the portal template; any other bare root falls through to the landing page.
      if (legacyParams.has('edit') || legacyParams.has('preview')) {
        urlPath = '/mockup-portal.html';
      } else {
        urlPath = '/landing.html';
      }
    } else {
      urlPath = '/landing.html';
    }
  }

  // ── Static files ──────────────────────────────────────────────────────────
  if (urlPath === '/' || urlPath === '') urlPath = '/landing.html';
  if (urlPath === '/dashboard')          urlPath = '/mockup-dashboard.html';
  if (urlPath === '/calls')              urlPath = '/calls.html';
  if (urlPath === '/sop')                urlPath = '/sop.html';
  if (urlPath === '/settings')           urlPath = '/settings.html';
  if (urlPath === '/prompts' || urlPath === '/prompts.html') urlPath = '/settings.html';  // legacy alias
  if (urlPath === '/prospect' || urlPath.startsWith('/prospect?')) urlPath = '/prospect.html';

  // ── Portal HTML: seed the ROI calculator inputs server-side so the rep's
  //    saved values (or the AI-extracted numbers) appear on FIRST paint. The
  //    portal fetches job data client-side afterward, so without this the
  //    hardcoded value="" would paint first and then swap to the saved value.
  //    Degrades gracefully: any fetch error → empty inputs, never a 500. ──────
  if (urlPath === '/mockup-portal.html') {
    // Default (no job / preview): LTV blank, rates fall back to 75/25 (badged).
    let roiSeed = {
      ltv: '', show: String(ROI_FALLBACK.show), close: String(ROI_FALLBACK.close),
      sources: { ltv: 'none', show: 'fallback', close: 'fallback' },
    };
    if (portalJobId) {
      try {
        const job = await getJob(portalJobId);
        if (job) roiSeed = resolveRoiSeed(job);
      } catch (e) {
        console.error('[portal] ROI seed failed:', e && e.message);
      }
    }
    // Client-side resolveRoiInputs() reads window.__ROI_SEED to fill the inputs
    // (values) and decide the "default" badge (sources, rep view only). The
    // inputs start empty+shimmering, so no default number paints then swaps.
    // '<' escaped to prevent a </script> breakout.
    const seedJson = JSON.stringify({
      values:  { ltv: roiSeed.ltv, show: roiSeed.show, close: roiSeed.close },
      sources: roiSeed.sources,
    }).replace(/</g, '\\u003c');
    fs.readFile(path.join(__dirname, 'mockup-portal.html'), (err, data) => {
      if (err) { res.writeHead(404); res.end('Not found'); return; }
      const html = data.toString().replace(/\{\{ROI_SEED_JSON\}\}/g, seedJson);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(html);
    });
    return;
  }

  // Percent-decode, then contain. These ship together on purpose: the handler
  // previously joined the RAW url, so any file with a space in its name was
  // unreachable (/assets/a%20b.png looked for a file literally called
  // "a%20b.png"). Decoding alone would make traversal easier, not harder —
  // %2e%2e%2f decodes to ../ — so the containment check is not optional.
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(urlPath);
  } catch (e) {
    res.writeHead(400); res.end('Bad request'); return;   // malformed escape
  }
  // A NUL byte truncates the path at the filesystem layer.
  if (decodedPath.indexOf('\0') !== -1) { res.writeHead(400); res.end('Bad request'); return; }

  const filePath = path.resolve(__dirname, '.' + path.posix.normalize(decodedPath));
  if (filePath !== __dirname && !filePath.startsWith(__dirname + path.sep)) {
    console.warn(`[static] blocked path escape: ${JSON.stringify(urlPath)}`);
    res.writeHead(404); res.end('Not found'); return;
  }
  const ext      = path.extname(filePath);

  // Allow-list, not deny-list. Containment stops escapes out of the app, but
  // everything INSIDE the app was still served — .env, server.js, the specs,
  // the prompts. Grepping every served page shows exactly one local asset
  // reference (/assets/calendar-automation.png); the pages are otherwise
  // self-contained, and /lloyd-avatar has its own route. So the whole legitimate
  // surface is: images under /assets, and root-level .html.
  const rel     = filePath.slice(__dirname.length + 1);
  const isAsset = /^assets[\\/][^\\/]+$/.test(rel) && /^\.(png|jpe?g|webp|svg|gif|ico)$/i.test(ext);
  const isPage  = !rel.includes(path.sep) && ext.toLowerCase() === '.html';
  if (!isAsset && !isPage) {
    res.writeHead(404); res.end('Not found'); return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const isHtml = (MIME[ext] || '').includes('html');
    const headers = { 'Content-Type': MIME[ext] || 'text/plain' };
    if (isHtml) headers['Cache-Control'] = 'no-store';
    res.writeHead(200, headers);
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Deal Forge running on port ${PORT}`);
  console.log(`Supabase: ${USE_SUPABASE ? 'connected' : 'NOT configured — worker disabled'}`);
  // Auto-sync sales_reps.email from GHL on boot — but only if at least one
  // active rep is missing an email. This makes the speaker-labeling pipeline
  // self-healing: after the one-time SQL migration the next redeploy fills in
  // emails without any operator action. Fire-and-forget; failures are logged
  // but never block startup or block worker tasks.
  if (USE_SUPABASE && GHL_API_KEY && GHL_LOCATION_ID) {
    setTimeout(async () => {
      try {
        const reps = await loadActiveReps();
        const needsSync = reps.some(r => r.active && r.ghl_user_id && !r.email);
        if (!needsSync) {
          console.log('[boot-sync] sales_reps emails already populated; skipping GHL sync');
          return;
        }
        console.log('[boot-sync] sales_reps missing email — syncing from GHL…');
        const result = await syncRepEmailsFromGHL();
        if (result.ok) {
          console.log(`[boot-sync] Done — ${result.synced} updated, ${result.missing} still missing`);
        } else {
          console.warn('[boot-sync] Failed:', result.error);
        }
      } catch (e) {
        console.warn('[boot-sync] Error:', e.message);
      }
    }, 3000); // Brief delay so the server is fully ready before we hit GHL.
  }
});
