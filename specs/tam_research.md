# Task Spec: tam_estimate — `research` method (Market Research TAM)

**Extends:** `specs/tam_estimate.md` (same task, same task row, new fourth method)
**Pipeline stage:** 2 — parallel with `brand_scrape`, `webinar_titles`, `roi_model`; still one-at-a-time with `lead_list` (both hit Apollo)
**Depends on:** `extract` completed
**Model:** chosen in Settings → Pipeline (`sales_assets.pipeline_config.tam_research_model`): `claude-sonnet-5-5` (default since 2026-11-25) or `claude-opus-5-5`. Adaptive thinking, effort `medium`, with the server-side `web_search` + `web_fetch` tools
**Status:** SIGNED OFF 2026-11-25 (Gergo), built

---

## 1. What This Does

Gives the rep a TAM built the way our TAM-calculator skill builds one by hand: find the buyer, check geography, size **every** industry the prospect can sell to at its broadest audience that still applies, and give Apollo-ready filters for each.

**Why.** Every current method starts from a single 1–3 word `icp.apollo_keyword`. When a prospect names an umbrella ("we do wholesale distribution", "anyone in insurance"), the TAM is that one keyword's Apollo count. It never breaks the umbrella into its sub-industries (plastics distribution, aerospace parts, industrial MRO, …) and never looks at other industries the prospect could also serve. The number comes back far too small, and reps wrongly disqualify good prospects.

**What changes for the rep.**
- A new TAM method, **AI Research** (`tam_method: 'research'`), next to Apollo Exact / AI Grounded / AI Estimate.
- The headline TAM is the **ready-now** total: the industries the prospect said they can serve today, at their broadest still-applicable audience.
- A rep-only **Market breakdown** panel on the Lead List tab: one block per industry, ranked largest first, with its count, geography, unit, whether the prospect named it or we inferred it, readiness, the tight best-fit count, and the Apollo filters (industry tags, size, exclude keywords, core keywords, broad keywords), with copy buttons.
- Ready-soon and full-market totals shown under the headline (rep view only).
- Grokbot gets the whole breakdown through `get_job`, and can rerun TAM with `research`.

**Prospect view:** unchanged except for the headline number. No breakdown, no sources, no Apollo naming (see memory: prospect view hides data source).

**Not in scope:** the 25 sample leads (`lead_list`), and the ROI/outreach math (see §11).

---

## 2. Inputs

Everything the job already has. No new discovery capture.

| Input | Source | Use |
|---|---|---|
| `prospect.company`, `offer_description`, `offering_name`, `business_model`, `website` | `extracted_data.prospect` | who the prospect is, what they sell |
| `icp.*` (role, target_audience_type, apollo_titles, apollo_keyword, industry, company_size, apollo_employee_ranges, apollo_geography, company_revenue) | `extracted_data.icp` | the starting ICP; named industries |
| `angle.pain/result/proof`, `verbatim.*`, `situation.*`, `context.goals/why_webinar` | `extracted_data` | buyer clues, examples, exclusions, geography and readiness statements |
| Prospect website URL | `prospect.website` / `jobs.prospect_website` | given to Claude so `web_fetch` can read their site (who they serve, where) |
| Rep-supplied TAM per industry | `extracted_data.tam_hints` (optional, free text, set via Prospect Infos or Grokbot) | the skill's "if the user gives a TAM figure, use it and say it came from them" |

The raw transcript is not stored on the job, so the brief stands in for it.

---

## 3. Gates / Missing Data

- No ICP role, titles, industry **and** no offer description → `needs_input` ("Not enough about the buyer to research a TAM").
- B2C audience → **not** gated (unlike the Apollo path). Research can count consumers from public statistics; Apollo filters are left empty for B2C industries and the Apollo check (§4 step 4) is skipped.
- `ANTHROPIC_API_KEY` missing → `failed`.
- Web search disabled for the Anthropic org, or the research call fails / returns unparseable JSON → **graceful fallback** to the existing AI Grounded path (`handleTamEstimate` with `llm` semantics). Output carries `tam_source: 'llm_broadened_apollo'` plus `research_error` so the rep can see research did not run.

---

## 4. Processing Logic

1. Build the user prompt from §2 (JSON, plus the website URL and any `tam_hints`).
2. **Research call.** `client.beta.messages.create` on the Settings model (default `claude-sonnet-5-5`), `thinking: {type:'adaptive'}`, `output_config.effort: 'medium'`, `max_tokens: 16000`, tools:
   - `{type:'web_search_20260209', name:'web_search', max_uses: 22}`
   - `{type:'web_fetch_20260209', name:'web_fetch', max_uses: 6}`
   - refusal fallback (`server-side-fallback-2026-07-01`, `fallbacks: 'default'`).
   The system prompt is our TAM-calculator skill adapted for a pipeline (stored as `prompts/tam_research_system.txt`). Steps it must follow:
   1. **Find the buyer:** who they sell to in their own words. If the description is broad or an umbrella, name the common thread in one line, use the given examples and exclusions to find the edges, and go sub-industry by sub-industry (for an umbrella like "wholesale distribution": each distribution vertical) and across adjacent high-fit industries. Mark each industry `named` (the prospect named it, or it is a sub-industry of an umbrella they named) or `inferred`.
   2. **Readiness:** `ready_now` only if the prospect said they serve it today (sub-industries of a named umbrella count). `ready_soon` with a note only if the prospect gave a when. Everything else: `to_confirm`.
   3. **Geography before counting:** countries served today vs open later. Ready-now figures use today's countries; other countries become a separate `later` figure. Unclear → add "Which countries can you serve today?" to `to_confirm`.
   4. **Size each industry at its broadest still-applicable audience**, with the tight best-fit count beside it. Only cut for a reason the prospect gave. Count the right unit (`people` for individual professionals, `companies` for business buyers) and label it. **Every count looked up fresh** with web search from a current public source (BLS, Census/SUSB, ONS, ABS, StatCan, IBISWorld business counts, associations, regulators). One sanity-check search for a bigger official total. Round. Never reuse a remembered figure. Industries must not overlap (an umbrella split into sub-industries is not also counted whole).
   5. **Apollo filters per industry:** standard LinkedIn industry tags, employee ranges if the prospect gave a size, exclude keywords (software, saas, platform, consulting, staffing, recruiting, marketing agency, lead generation, plus the industry's own vendors and intermediaries), core keywords and broad keywords per the skill's keyword rules, and 3–8 buyer titles.
   6. Return **only** the JSON in §5's `research` shape (no prose, no "how to use Apollo" text).
3. **Time budget:** one 7-minute deadline for the whole research (under the 10-minute stuck-task reset). An attempt never runs past it, and a retry only starts with 3+ minutes left (a retry restarts the research and the aborted one is still billed). A per-attempt timeout of 240s made a 22-search run abort and retry in testing, so there is none.
   **`pause_turn` handling:** resend `[user, assistant(response.content)]` and continue, at most 4 continuations. Take the JSON from the **last** `text` block (`extractJsonObject`). Collect cited source URLs from the `web_search_tool_result` / citation blocks into each industry's `sources` where the model referenced them.
4. **Apollo check (best-effort, free).** For each B2B industry with Apollo filters, one `mixed_people/api_search` count probe (`apolloCountForPayload`, `per_page:1`) with its industry tags + core keywords + buyer titles + ready-now geography. Stored as `apollo_count`, a rep-only "found in Apollo" marker. It never replaces the researched count (Apollo undercounts; that is the whole problem). Probes run one at a time; a failure leaves `apollo_count: null`.
5. **Server-side validation and totals** (§6). The server recomputes all totals itself and does not trust the model's sums.
6. `tam_total = totals.ready_now.count`. If ready-now is 0 (nothing confirmed), fall back to `totals.full.count` and set `headline_basis: 'full'` so the rep sees why.
7. `recommendedOutreach = computeRecommendedOutreach(tam_total)` (unchanged formula).

---

## 5. Output Schema (`tasks.output_data`)

Same top-level keys the portal and MCP already read, plus `research`:

```json
{
  "tam_total": 232000,
  "tam_floor": null,
  "recommendedOutreach": 77000,
  "tam_source": "llm_market_research",
  "headline_basis": "ready_now",
  "confidence": 7,
  "reasoning": "One-line common thread.",
  "slices": [],
  "research": {
    "common_thread": "A person sells themselves, the sale is big, and the buyer looks them up first.",
    "excluded": "Low-stakes home services (pool, gardening).",
    "to_confirm": ["Which countries can you serve today?"],
    "geography": { "summary": "US today; UK and Canada later", "ready_now": ["United States"], "later": ["United Kingdom", "Canada"] },
    "industries": [
      {
        "name": "Insurance agents",
        "tam": 232000,
        "unit": "people",
        "geography": "US only",
        "origin": "named",
        "readiness": "ready_now",
        "readiness_note": null,
        "best_fit": { "label": "Independent annuity agents", "count": 150000 },
        "later_geography": { "label": "UK + Canada", "count": 61000 },
        "rep_supplied": false,
        "sources": [{ "title": "BLS OES 41-3021", "url": "https://www.bls.gov/..." }],
        "apollo": {
          "industries": ["Insurance"],
          "employee_ranges": [],
          "exclude_keywords": ["software", "saas", "insurtech", "lead generation"],
          "core_keywords": ["insurance agency", "independent agency"],
          "broad_keywords": ["insurance", "insurance broker"],
          "buyer_titles": ["Insurance Agent", "Agency Owner", "Producer"]
        },
        "apollo_count": 41000
      }
    ],
    "totals": {
      "ready_now":  { "count": 232000, "geography": "US only", "units": ["people"] },
      "ready_soon": { "count": 0,      "geography": null,      "units": [] },
      "full":       { "count": 610000, "geography": "US + UK + Canada", "units": ["people"] }
    },
    "mixed_units": false,
    "model": "claude-sonnet-5-5",
    "web_searches": 12,
    "researched_at": "2026-11-24T10:00:00Z"
  }
}
```

`full` = every industry (any readiness) + every `later_geography` figure.

---

## 6. Output Validation

| Check | Behavior |
|---|---|
| `industries` empty or not an array | treat as research failure → §3 fallback |
| industry `tam` not a positive finite number | drop the industry, log it |
| `unit` not `people`/`companies` | set `people` |
| `origin` / `readiness` not in the enum | `inferred` / `to_confirm` (never upgrade to ready) |
| `readiness: ready_now` with `origin: inferred` | downgrade to `to_confirm` (the skill: nothing is ready unless the prospect said so) |
| duplicate industry names (case-insensitive) | keep the larger, drop the other |
| keyword arrays | trim, dedupe, cap at 25 each; strings only |
| totals | recomputed server-side; `mixed_units: true` when a total adds people and companies (rep view flags it) |
| `confidence` outside 1–10 | `null` |
| industries ranked | server sorts by `tam` descending |

---

## 7. State Machine and Method Wiring

- **New-job default:** `research` (dashboard toggle and the `POST /api/jobs` fallback). Apollo Exact stays one click away.
- **Auto-escalation** (`TAM_ESCALATION_FLOOR`, today it escalates Apollo Exact → `llm` when Apollo's count is < 30K): the target becomes `research`.
- **Spawn:** unchanged; `tam_estimate` spawns for any method except `apollo`.
- **Rerun (`POST /api/jobs/:id/rerun-tam`):** `research` takes 3–4 minutes, too long to run inline (the MCP call times out at 60s). For `research` the route persists the method, clears TAM overrides, resets the `tam_estimate` task to `pending` (the previous output stays until the new one lands) and returns `202 {queued:true}`. The worker picks it up. The portal shows "Researching the market… (1–3 min)" and polls the job until the task is terminal. `llm` / `llm_pure` / `apollo` keep today's inline behavior.
- **Progress:** `tam_estimate` expected duration is at least 240s when the method is `research`.
- **Rep notes:** `job.tam_notes` (field API, and a box under the TAM method in Prospect Infos) holds the rep's own figures and limits; it reaches the prompt as `rep_notes`.
- **Portal read precedence:** unchanged (`_overrides > _generated > tam_estimate.output > lead_list.output`). `llm_market_research` joins the "Estimated" badge sources; the badge tooltip says "researched from public statistics".

---

## 8. Error Handling

| Scenario | Behavior |
|---|---|
| Web search not enabled on the Anthropic org (tool error block / 400) | fallback to AI Grounded, `research_error: 'web_search_unavailable'` |
| Out of Anthropic credits (400, see memory) | task `failed` with the classified message, same as other Claude tasks |
| `pause_turn` beyond 4 continuations | use the last parseable JSON; if none, fall back |
| Unparseable JSON | fall back |
| Apollo probe fails | that industry's `apollo_count: null`, continue |
| Refusal | server-side fallback model reruns; final refusal → fall back |

No path throws unhandled; the job always ends with a TAM (research, grounded, or Apollo's lead-list total).

---

## 9. Schema Change Required

One additive table, `supabase/migrations/20261125_pipeline_config.sql`: singleton `sales_assets.pipeline_config (tam_research_model TEXT CHECK IN (opus-5-5, sonnet-5-5))`, same pattern as `sop_config`. Read through `getPipelineConfig()` (60s cache); a missing table or row falls back to Sonnet 5.5 (the default since 2026-11-25; the migration seeds Sonnet 5.5), so the code is safe to deploy before the migration. API: `GET/PUT /api/admin/pipeline-config`.

`tam_method` lives in `jobs.extracted_data` (JSON); the output lives in `tasks.output_data` (JSONB). The `task_type` check already includes `tam_estimate`.

---

## 10. Idempotency

Re-running overwrites `tasks.output_data`. A rep's `_overrides.tam_total` always wins and rerun clears it explicitly (today's behavior). Research results vary a little between runs (fresh searches); the breakdown records `researched_at` and its sources so the rep can see what it used.

---

## 11. Cost and Time

Measured on a demo "wholesale distribution" brief (2026-11-25, 22 searches): **285K input + 16K output tokens, 193s**.
- Claude Opus 5.5: 285K × $4/M + 16K × $20/M ≈ **$1.47**
- Web search: 22 × $0.01 ≈ **$0.22**
- Apollo probes: free count endpoint, one per industry
- **≈ $1.70 per job** on Opus 5.5.
- Sonnet 5.5, same brief, tightened prompt: 311K input + 14K output tokens, 22 searches, 150s ≈ **$0.98 per job**. Input tokens dominate because search results are re-read on every search step; fewer searches cut cost roughly in proportion. Run time **3–4 minutes**, in parallel with the other Stage 2 tasks. `research.usage` records the tokens of every run.

**Run-to-run variance seen in testing:** the same brief gave a ready-now TAM of 38K (size-filtered companies, one source split by shares) and 523K (establishments, leftover buckets). The prompt now forbids leftover buckets, asks for firms not locations, and keeps size preferences as best fit. The Sonnet 5.5 run after that change gave 212K: 18 separate sub-industries, employer firms, size kept broad with a to-confirm question. Its per-sub-industry figures were rough allocations of one firm total with weaker sources (a stats aggregator), and best_fit stayed empty. Opus used BLS / IBISWorld / ISED sources. Looking up each sub-industry individually is the remaining weak point on both models.

**Outreach / ROI:** unchanged. `computeRecommendedOutreach` (TAM ÷ 3, capped at 100K/mo) still drives the portal. The skill's "TAM ÷ 6 over a 6-month program" and its funnel rates are not adopted here; changing the ROI math is a separate decision.

---

## 12. What's Not in v1

- No editing of individual industry blocks in the portal (the rep overrides the headline as today; Grokbot can set `tam_hints` and rerun).
- No per-industry lead pulls. `lead_list` keeps its single search; §13 widens its keyword filter with the ready-now industries' keywords.
- No people↔companies conversion; mixed units are flagged, not converted.

---

## 13. Research filters extend the lead-list search (signed off 2026-11-27, Gergo: "Automatic, ready-now only")

**Why:** the call usually yields one umbrella keyword ("wholesale distribution"), so the lead list only reaches companies that describe themselves with those words. The research names the sub-industries and the words those companies use about themselves. Feeding them into the Apollo search makes the 25 sample leads and Apollo's total cover the whole market the prospect serves today.

**Order:** `lead_list` now waits for `tam_estimate` to settle (`STEP_DEPENDS_ON.lead_list = ['extract', 'tam_estimate']`). A job whose `tam_estimate` was never created (method `apollo`) is not held back. The lead list therefore finishes about 2–3 minutes later on research jobs.

**Apollo lane:** a `tam_estimate` running the `research` method no longer holds the one-at-a-time Apollo lane (`ONE_AT_A_TIME_GROUPS`). It makes only a handful of free count calls at the very end. Before, its 3-minute web research held up every other job's lead list. Other methods still hold the lane.

**Merge rules** (`researchLeadFilters(icp, research, ext)`, applied in `handleLeadList` and in `POST /api/jobs/:id/rerun-apollo`):
- Source: the job's `tam_estimate.output_data.research`, from the latest finished run. A rerun keeps the previous output until the new one lands.
- Only industries with `readiness: 'ready_now'`. The server already downgrades inferred industries to `to_confirm`, so only industries the prospect said they serve today count.
- Keywords added: each ready-now industry's `core_keywords` + `broad_keywords`. LinkedIn industry tags and `exclude_keywords` are not added.
- Added only when the search already has a keyword filter. Apollo ORs keyword tags, so adding to an existing list widens the search. Adding to an empty list would narrow a search the rep left open on purpose.
- Case-insensitive dedupe. The rep's own chips come first. Total capped at 40 tags.
- Titles are not added: the lead list balances its 25 leads across the searched titles and runs one Apollo search per title. Research titles would dilute the rep's titles and cost extra searches.
- Geography, size, revenue and seniority are unchanged.
- The merged list is used for the search only and is **not written back** to the ICP. The chips and the industry label shown elsewhere stay as the rep set them.
- Applies to the translated `apollo_payload` when present, otherwise to `icp.apollo_keyword`.
- Skipped for B2C, when the research has no ready-now industries, or when the rep turned it off (`extracted_data.research_filters_off = true`, set through the field API `job.use_research_filters` or the toggle in the Market breakdown panel).

**Output:** `lead_list.output_data.research_filters` (and `_generated.apollo_diagnostics.research_filters` on a rerun) = `{ applied: bool, reason: string|null, keywords_added: [..], industries: [names], researched_at }`.

**Rep view:** the Market breakdown panel says how many keywords the lead list search used from this research, and has a toggle to turn that off. When the research is newer than the one the lead list used, it says to rerun the lead list. A TAM rerun does not rerun the lead list by itself, because that spends Apollo enrichment credits.

**Unchanged:** the TAM headline (still the research total), keyword relaxation (keyword tags can still be dropped when results are tight), and Apollo Exact jobs that escalate to research after their lead list has run (rerun the lead list to pick the filters up).
