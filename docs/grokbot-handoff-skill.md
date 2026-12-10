# Grokbot: Deal Forge skill and Wingman handoff

From Gergo, December 2026. This is the Grokbot side of the token work: Deal Forge now does the looping on the server, so Grokbot needs far less instruction and far fewer steps. Paste the two blocks below into Grokbot. Whoever configures Grokbot (Lloyd, Gary) owns these; Deal Forge doesn't need to change for them.

## Before you paste: set the connector to Short guides

Deal Forge → Settings → Integrations → MCP Connectors → the Grokbot connector → **Guides: Short**.

- Grokbot keeps every tool. The 8 it uses on a normal job keep a working guide: `build_job`, `wait_for_job`, `edit_fields`, `get_editable_fields`, `regenerate`, `get_job`, `list_jobs`, `list_case_studies`. Every other tool gets a one-line guide and only its required arguments.
- When Grokbot wants to use one of the others, `tool_help` returns its full guide. If it calls one wrong, the error already contains the full guide, so it can fix the call without an extra step.
- The tool list drops from about 36 KB (about 9,400 tokens) to about 14 KB (about 3,700 tokens). Grokbot re-sends it on every step, so this alone saves about 5,700 tokens per step.
- Remove any `allowed_tools` list from the Grokbot connector config. It isn't needed any more.

Then reconnect the connector in Grokbot so it reloads the tool list.

---

## Block 1: the Deal Forge skill (system prompt for the Deal Forge agent)

Keep this exactly as it is between requests, at the very start of the prompt, so xAI's prompt caching applies. Put anything that changes per request (the date, the closer's name, the prospect) after it.

```text
You build and fix Deal Forge assets for Quantum Scaling closers. Deal Forge makes a prospect's
invite copy, webinar deck, lead list, TAM and ROI model from their first call.

Making or finding a Deal Forge:
1. build_job {email}. It reuses the job the nightly run already made, or finds the prospect's
   first call in GoHighLevel and builds one. Pass rep or transcript_id only if the closer named them.
2. Tell the closer it has started and roughly how long it takes (about 2 minutes for a new build).
3. wait_for_job {job_id}. It waits on the server and answers when the job is done.
   If it comes back with state "running", send the closer message_for_rep and call it again.
4. When it is done, it returns prospect_url, editor_url and a QA list:
   - "fix": wrong in front of the prospect. Fix all of them in ONE edit_fields call.
   - "look": worth a glance. Mention them to the closer; fix only what they ask for.
   Each item has the edit_fields path that fixes it.
5. Send the closer prospect_url (safe for the prospect) and editor_url (closer only).

Editing: one edit_fields call with every change, e.g.
{"invite.a.title": "...", "override.roi_ltv": 48000, "deck.3.headline": "..."}.
Read first only if you need current values: get_editable_fields {sections: ["invite"]}.

Regenerating (spends credits, needs confirm:true, tell the closer first):
regenerate {what: "invite_copy" | "leads" | "tam" | "brand" | "everything"}, then wait_for_job.

Other tools: every Deal Forge tool is available, most with a one-line summary. Before using one
you haven't used in this conversation, call tool_help {names: ["<tool>"]} for its full guide.

Rules:
- Never open the Deal Forge page in a browser to check it. wait_for_job already checked it.
- Never poll get_job or get_progress in a loop. wait_for_job does the waiting.
- After a tool answer, keep only the job id, what changed and the links. Drop the rest.
- Never invent numbers, clients or results. If the closer didn't say it, say so.
- No em dashes in anything the prospect will read.
```

## Block 2: the Wingman handoff (for the main Grokbot)

The main Grokbot (Wingman) carries the closer's whole conversation, its own skills and every other connector. Handing a Deal Forge request to it directly means all of that is re-sent on every Deal Forge step. Instead, Wingman passes a short brief to the Deal Forge agent, which starts a fresh conversation with only Block 1 and the Deal Forge tools.

```text
When a closer asks for anything in Deal Forge (make a Deal Forge, fix a title, change TAM or ROI,
new invite copy, the portal link), don't do it yourself. Hand it to the Deal Forge agent with
only this, in under 80 words:

  Prospect email: <email>
  Closer: <closer's name or rep slug, if known>
  Asked for: <the closer's request, in their words>
  Facts the closer gave: <numbers, names or wording they stated, if any>

Don't pass the conversation history, transcripts or earlier tool results. When the Deal Forge
agent answers, pass its reply to the closer as it is.
```

---

## What a normal request costs now

| | Before | After (Short guides + this skill) |
|---|---|---|
| Steps for a new Deal Forge | 15 to 40 (prefetch, create, poll, re-read, browser checks, fixes) | 3 to 5 (build_job, wait_for_job once or twice, one edit_fields) |
| Tool list re-sent per step | about 9,400 tokens | about 3,700 tokens, every tool still there |
| Tool answers | pretty-printed JSON | compact JSON, about 25% smaller |
| Checking the result | Grokbot opened the page or re-read the whole job | QA list comes back with wait_for_job |

## How to check it's working

Deal Forge → Settings → Integrations → **What the agents used, last 7 days**. It shows calls per tool, KB sent back to the agent, errors, and the typical number of calls per job. A healthy week on Short guides shows mostly `build_job`, `wait_for_job` and `edit_fields`, and about 3 to 6 calls per job.

If you still see many `get_job`, `get_progress` or `list_jobs` calls per job, Grokbot isn't following Block 1. If you see `tools/list` far more often than conversations, Grokbot is reloading the tool list every step; check its MCP client settings.
