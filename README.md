# Compute Completion Bridge

An independent, generic event transport for notebook jobs, builds, batch compute and other private runs. An authenticated worker accepts minimal completion metadata, reserves a durable/idempotent receipt in D1, then posts the event as a single private GitHub PR comment. Consumers subscribe to that PR's supported webhook. It does not run experiments, choose commands, upload results, or assert that a provider actually finished. A consumer independently checks the provider and scopes all actions to an already-authorized run.

## Protocol

POST `/api/v1/completion` with `Content-Type: application/json`, platform private-Site access token (`OAI-Sites-Authorization`), and `X-Completion-Signature: sha256=<HMAC-SHA256 of exact UTF-8 body>`. Body max 2048 bytes, exact schema:

```json
{"schema":"completion.v1","event_id":"unique-event-id","provider":"kaggle","run_id":"registered-run-version","status":"complete","timestamp":"2026-12-26T00:00:00Z","artifact_digest":"optional-64-lowercase-hex-sha256"}
```

`complete`, `failed`, and `test` are the only statuses. Omit `artifact_digest` if unknown. Provider and run prefix must be registered in server configuration; timestamps must be within fifteen minutes. For a retry, keep the event and timestamp byte-identical. One terminal event per provider/run version. HTTP 201 confirms a posted comment; 200 confirms an identical prior send; 202 means duplicate pending/uncertain; 409 means conflict; 502 means not confirmed (reconcile manually). An ambiguous GitHub write is deliberately never retried automatically; receipt and fallback preserve safety rather than promise impossible distributed exactly-once delivery.

## Deploy privately

Use a Cloudflare Worker with a durable D1 database. Apply `drizzle/0000_events.sql` once as a migration. For ChatGPT Sites, keep owner-only access and bind `DB`. Set these environment values (never in source):

- `COMPLETION_HMAC_KEY`: 32 random bytes as lowercase hex, secret, shared only with authorized callback clients.
- `SIGNAL_GITHUB_TOKEN`: narrowly scoped GitHub credential with pull-request or issue-comment write permission **only in a dedicated private signal repository**; keep it in Worker secrets, never in a notebook.
- `SIGNAL_REPO`: owner/repository of the dedicated empty signal repository.
- `SIGNAL_PR`: exact permanent draft PR number.
- `ALLOWED_PROVIDERS`: comma-separated provider IDs.
- `ALLOWED_RUN_PREFIXES`: comma-separated allowed run ID prefixes.

`GET /health` reports whether runtime configuration is present, not secret values or a guarantee the downstream service works. `client/notify.py` signs and sends to one configured HTTPS endpoint without redirects. Kaggle adapter reads a Site-only service token and HMAC secret via Kaggle Secrets; no GitHub credential leaves the Worker. For abrupt kernel termination a final callback may not run, so retain independent fallback monitoring. Delivery can precede provider output finalization; consumers must verify completeness before continuing.

## Tests

`node --test tests/relay.test.mjs` runs mocked deterministic transport tests (no network), including authentication rejection, strict input validation, competing events, duplicate concurrent delivery, and uncertain send behavior. `python -m py_compile client/notify.py` checks portable client syntax. No private URLs, data, credentials, or provider job names are required to reuse the code. The private deployment manifest is not part of the portable source release.

## End-to-end validation (2026-12-25)

A live owner-only ChatGPT Site deployment was tested against a dedicated private GitHub signal repository and a real Kaggle notebook:

| Gate | Observed |
|---|---|
| Local deterministic tests | 13/13 passed |
| Anonymous Site access | HTTP 401 |
| Authenticated Site health | configured=true |
| Valid signed synthetic event | HTTP 201; one durable receipt and one PR comment |
| Identical replay | HTTP 200, same comment ID; no duplicate |
| Incorrect HMAC | HTTP 401, no receipt or comment |
| Actual Kaggle notebook using Kaggle Secrets | Completed; HTTP 201 |
| Site receipt to native GitHub webhook arrival | 2.603 seconds (one live Kaggle smoke) |

The smoke run used a short HTTPS request, not a training workload. The timing is an observed single event, not a service-level guarantee. Site and notebook were owner-only. The GitHub credential was independently verified to access exactly one private signal repository. Provider status, notebook stdout, the Site database and the actual webhook delivery were independently matched. Full launch-orchestration behavior is consumer-specific and not claimed by this transport.

## Calling from a notebook

Store the private Site bearer and HMAC key in Kaggle Secrets as `COMPLETION_SITE_TOKEN` and `COMPLETION_HMAC_KEY`. Grant access only to committed private notebooks that should signal completion. Attach the two entries in Add-ons > Secrets; do not attach any unrelated secrets. Enable internet access and use a free CPU smoke before scheduling expensive work. Give each committed version a unique registered run ID and event ID.

```python
from notify import kaggle_notify

# Run this after writing the intended output files.
http_status, receipt = kaggle_notify(
    "https://YOUR-PRIVATE-SITE.chatgpt.site/api/v1/completion",
    event_id="my-job-v1-completion",
    run_id="my-job-v1",
    status="complete",
)
if http_status != 201 and not (
    http_status == 200 and receipt.get("state") == "sent"
):
    raise RuntimeError("Completion notification not confirmed")
```

Copy the portable client into the notebook's authorized source or private input, or import it from a packaged environment. Never hard-code secrets, send arbitrary URLs, expose logs or upload outputs in the event. For a handled failure, send `status="failed"` once after recording sanitized results; abrupt termination may prevent delivery. Retain status polling as fallback.

Consumer registration should bind the exact provider, run/version, event ID, destination repo/PR, and allowed action before the job launches. A real webhook must match the stored relay receipt and independently observed provider terminal state. A comment is never authorization to execute its contents. Serialize experiment launches against the fallback monitor with an idempotent run lock.

The portable source excludes deployment identities, credentials, callback data, private project names and private benchmark artifacts. Public source access is provided under the Christopher Bryan Evaluation-Only Source-Available License v1.0. See LICENSE and NOTICE.md. This is not an OSI-approved open-source license.
