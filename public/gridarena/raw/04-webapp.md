# 04 Web app: HTTP API, data model, sign-in, tool handlers, React app

Component 04 of GridArena. Repo folders: `api/` and `web/`. Built on CONTRACT v0 (C1 to C10) in `design/plan-review.md`. A claim with a link was read on the official page on 2026-12-14. Everything named from memory is in section 17.

## 1 Scope and non-goals

In scope:
- The HTTP API behind API Gateway (HTTP API) and the `api` Lambda function.
- Key design and item shapes for the tables `runs`, `candidates`, `ledger`, `idempotency`.
- Key layout of the buckets `data` and `web`.
- Cognito sign-in for `api_user` and the JWT check on every route.
- The `tools` Lambda function: handlers for `get_scenario`, `get_leaderboard`, `get_results`, `query_job_metrics`, `submit_policy`, `memory_search`, `memory_write`.
- Scenario upload through pre-signed URLs and the check against the Scenario schema.
- The React app: five pages, the approve and cancel calls.
- A local run of the API and the app with no AWS account.

Non-goals: the simulator, its schemas and the ranking rule (01). Prompts, tool schemas and Cedar rules (02). The generation loop, state transitions, the sandbox and `smoke_sim` (03). CDK stacks, IAM documents, physical names, alarms and CI (05). Free-text goals. WebSockets. Sharing between users: a user sees only their own scenarios and runs. Cloud trace ingest.

## 2 Decisions

| Id | Options | Pick | Reason |
|---|---|---|---|
| D1 | One Lambda per route; Powertools resolver; FastAPI with Mangum | FastAPI with Mangum in the one `api` function | C9 names one function. The same app runs under uvicorn on a laptop. Its pydantic models produce `openapi.json` and the TypeScript types. |
| D2 | camelCase bodies from idea-a; snake_case from CONTRACT v0 | snake_case everywhere. `tokenBudget` becomes `budget_usd` (C7) | The contract wins over idea-a. |
| D3 | Scenario records in S3 only; in the `runs` table; in a new table | Items in `runs` under `SCN#` keys | v0 has four tables. A new table is proposed as P1. |
| D4 | Check uploads from an S3 event; check on an explicit API call | `POST /scenarios/{scenario_id}/validate` | Errors go straight back to the form. No extra trigger. Same path on a laptop. |
| D5 | Upload to the final key; upload to `uploads/` then copy | Stage in `uploads/`, copy after the check | The sandbox never reads an unchecked file. A pre-signed PUT replaces an existing key ([S3 guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)). |
| D6 | Separate writes for idempotency, run and ledger; one transaction | One `TransactWriteItems` over the three tables | No half-created run. |
| D7 | Hide holdout by code filter only; by keys, IAM and a guard | Three layers (section 11) | One bug must not leak holdout data to an agent. |
| D8 | `query_job_metrics` takes raw SQL; takes a structured query | Structured query, SQL built by the handler | Agent-written SQL could read other files. Allowlisted columns and bound values cannot. |
| D9 | DuckDB reads S3 through an extension; handler downloads to `/tmp` and loads tables | Download, load, then switch off external access | No extension install at cold start. Files are a few MB. |
| D10 | Cancel by flag that 03 reads; cancel by hard stop | Flag by default, hard stop with `force: true` | C2 gives cancel to 03. A stuck run still needs a kill switch for spend (P2). |
| D11 | No way to decline an approval; `decision: reject` in the approve body | Body field, no new route | A human must be able to say no without cancelling a finished run. |
| D12 | Amplify; `react-oidc-context` with Cognito managed login | `react-oidc-context`, code flow with PKCE | Small, standard OIDC, no Amplify backend config. |
| D13 | WebSocket; polling | TanStack Query polling every 3 s on the Run page | idea-a shortcut. No idle cost. |
| D14 | DynamoDB Local; moto in process; hand-written memory store | moto in process, optional shared endpoint | Real boto3 code path. No Docker or Java needed. |
| D15 | Store a rank per candidate; rank at read time with 01's `rank()` | Rank at read time | One ranking rule (C4). The leaderboard across runs needs a fresh order. |
| D16 | 03 keeps per-state counters; API counts at read time | Count at read time | At most 60 items per run. 03 writes less. |

## 3 Interfaces this component OWNS

### 3.1 HTTP API (O1 to O13)

Shorthand: `body: X` is an `application/json` request body with schema X. `201: X` is that status with schema X. A bare schema name stands for a `$ref`. Every route needs the bearer token and can also return 401, 403, 500 and 503 with `Error`. FastAPI generates the full `openapi.json` from `api/gridarena_api/schemas.py`. Routes marked `# added` are not in idea-a section 6. The five pages need them.

```yaml
openapi: 3.1.0
info: {title: GridArena API, version: 0.1.0}
security: [{cognitoJwt: []}]                     # every path; no path turns it off
paths:
  /scenarios:
    post: {operationId: createScenario, body: ScenarioCreateRequest, responses: {201: ScenarioCreateResponse, 400: Error}}
    get:  {operationId: listScenarios, query: [limit, cursor], responses: {200: ScenarioList}}                       # added
  /scenarios/{scenario_id}:
    get:  {operationId: getScenario, responses: {200: ScenarioView, 404: Error}}                                     # added
  /scenarios/{scenario_id}/validate:
    post: {operationId: validateScenario, responses: {200: ScenarioView, 404: Error, 409: Error, 413: Error, 422: Error}}  # added
  /scenarios/{scenario_id}/leaderboard:
    get:  {operationId: getLeaderboard, query: [split, run_id], responses: {200: Leaderboard, 400: Error, 404: Error}}  # added
  /runs:
    post: {operationId: createRun, headers: [Idempotency-Key], body: RunCreateRequest, responses: {202: RunView, 400: Error, 404: Error, 409: Error, 422: Error, 502: Error}}
    get:  {operationId: listRuns, query: [status, scenario_id, limit, cursor], responses: {200: RunList, 400: Error}}  # added
  /runs/{run_id}:
    get:  {operationId: getRun, responses: {200: RunView, 404: Error}}
  /runs/{run_id}/candidates:
    get:  {operationId: listCandidates, query: [generation, limit, cursor], responses: {200: CandidateList, 404: Error}}
  /runs/{run_id}/candidates/{candidate_id}:
    get:  {operationId: getCandidate, responses: {200: CandidateDetail, 404: Error}}                                 # added
  /runs/{run_id}/approve:
    post: {operationId: approveRun, body: ApproveRequest, responses: {202: RunView, 400: Error, 404: Error, 409: Error, 502: Error}}
  /runs/{run_id}/cancel:
    post: {operationId: cancelRun, body: CancelRequest, responses: {202: RunView, 404: Error, 409: Error, 502: Error}}
components:
  securitySchemes: {cognitoJwt: {type: http, scheme: bearer, bearerFormat: JWT}}
  parameters:
    limit: {in: query, schema: {type: integer, minimum: 1, maximum: 100, default: 50}}
    cursor: {in: query, schema: {type: string}}              # opaque: base64url of the DynamoDB LastEvaluatedKey
    status: {in: query, schema: RunStatus}
    scenario_id: {in: query, schema: ScenarioId}
    run_id: {in: query, schema: RunId}                       # required when split = search
    split: {in: query, schema: {enum: [holdout, search], default: holdout}}
    generation: {in: query, schema: {type: integer, minimum: 0}}
    Idempotency-Key: {in: header, required: true, schema: {type: string, pattern: '^[A-Za-z0-9_-]{8,64}$'}}
  schemas:
    ScenarioId: {type: string, pattern: '^scn_[0-9A-HJKMNP-TV-Z]{26}$'}
    RunId: {type: string, pattern: '^run_[0-9A-HJKMNP-TV-Z]{26}$'}
    CandidateId: {type: string, pattern: '^cand_[0-9A-HJKMNP-TV-Z]{26}$'}
    Timestamp: {type: string, format: date-time}             # UTC, like 2026-12-14T15:04:05Z
    RunStatus: {enum: [queued, running, waiting_approval, succeeded, cancelled, failed, budget_stopped]}   # C5, shown as-is
    CandidateState: {enum: [drafted, static_rejected, queued, running, valid, invalid, timeout, error]}  # C5, shown as-is
    Scores: {type: object, required: [gpu_util, wait_p50_s, wait_p99_s, jct_mean_s, jain_fairness, frag, preemptions]}  # C4 keys, numbers
    SimResult: {type: object, required: [status, scores, violations, per_class, sim_seconds]}            # C4, owned by 01, passed through unchanged
    Goals: {type: object, required: [objective, constraints]}                                             # C4, owned by 01
    ScenarioCreateRequest: {type: object, required: [name], additionalProperties: false, properties: {name: {type: string, pattern: '^[A-Za-z0-9 _.-]{1,80}$'}}}
    UploadTarget: {type: object, required: [part, method, url, headers], properties: {part: {enum: [scenario, search, smoke, holdout]}, method: {const: PUT}, url: {type: string}, headers: {type: object}}}
    ScenarioCreateResponse: {type: object, required: [scenario_id, status, uploads, expires_at], properties: {scenario_id: ScenarioId, status: {const: pending_upload}, uploads: {type: array, items: UploadTarget, minItems: 4, maxItems: 4}, expires_at: Timestamp}}
    Champion: {type: object, required: [candidate_id, run_id, scores, promoted_at, promoted_by], properties: {candidate_id: CandidateId, run_id: RunId, scores: Scores, promoted_at: Timestamp, promoted_by: {type: string}}}
    ScenarioView: {type: object, required: [scenario_id, name, status, errors, scenario, goals, champion, created_at, updated_at], properties: {scenario_id: ScenarioId, name: {type: string}, status: {enum: [pending_upload, ready, invalid]}, errors: {type: array, items: {type: string}}, scenario: {type: [object, 'null']}, goals: {oneOf: [Goals, {type: 'null'}]}, champion: {oneOf: [Champion, {type: 'null'}]}, created_at: Timestamp, updated_at: Timestamp}}
    ScenarioList: {type: object, required: [items, next_cursor], properties: {items: {type: array, items: ScenarioView}, next_cursor: {type: [string, 'null']}}}   # items carry scenario = null
    RunCreateRequest: {type: object, required: [scenario_id], additionalProperties: false, properties: {scenario_id: ScenarioId, generations: {type: integer, minimum: 1, maximum: 5, default: 3}, k: {type: integer, minimum: 1, maximum: 6, default: 4}, budget_usd: {type: number, minimum: 0.5, maximum: 20, default: 3}}}
    Ledger: {type: object, required: [tokens_in, tokens_out, usd_est, budget_usd]}                        # C7, numbers
    ApprovalView: {type: object, required: [kind, state, requested_at, candidate_id], properties: {kind: {enum: [champion, budget]}, state: {enum: [pending, decided]}, requested_at: Timestamp, candidate_id: {oneOf: [CandidateId, {type: 'null'}]}}}
    RunView: {type: object, required: [run_id, scenario_id, status, generations, k, generation_current, counts, ledger, approval, cancel_requested_at, error, created_at, started_at, ended_at, updated_at], properties: {run_id: RunId, scenario_id: ScenarioId, status: RunStatus, generations: {type: integer}, k: {type: integer}, generation_current: {type: integer}, counts: {type: object}, ledger: Ledger, approval: {oneOf: [ApprovalView, {type: 'null'}]}, cancel_requested_at: {type: [string, 'null']}, error: {type: [object, 'null']}, created_at: Timestamp, started_at: {type: [string, 'null']}, ended_at: {type: [string, 'null']}, updated_at: Timestamp}}   # counts has one integer per CandidateState
    RunList: {type: object, required: [items, next_cursor], properties: {items: {type: array, items: RunView}, next_cursor: {type: [string, 'null']}}}
    CandidateView: {type: object, required: [candidate_id, run_id, generation, parent_id, idea, state, rank, policy_bytes, static_errors, sim_result, created_at, updated_at], properties: {candidate_id: CandidateId, run_id: RunId, generation: {type: integer}, parent_id: {oneOf: [CandidateId, {type: 'null'}]}, idea: {type: string}, state: CandidateState, rank: {type: [integer, 'null']}, policy_bytes: {type: integer}, static_errors: {type: array, items: {type: string}}, sim_result: {oneOf: [SimResult, {type: 'null'}]}, created_at: Timestamp, updated_at: Timestamp}}   # sim_result is the search slice; rank is within the run
    CandidateList: {type: object, required: [items, next_cursor], properties: {items: {type: array, items: CandidateView}, next_cursor: {type: [string, 'null']}}}
    CandidateDetail: {allOf: [CandidateView, {type: object, required: [policy_source, parent_policy_source, critic_note, holdout_result], properties: {policy_source: {type: [string, 'null']}, parent_policy_source: {type: [string, 'null']}, critic_note: {type: [string, 'null']}, holdout_result: {oneOf: [SimResult, {type: 'null'}]}}}]}
    LeaderboardEntry: {type: object, required: [rank, candidate_id, run_id, generation, status, scores, violation_count, is_champion], properties: {rank: {type: integer}, candidate_id: CandidateId, run_id: RunId, generation: {type: integer}, status: {type: string}, scores: Scores, violation_count: {type: integer}, is_champion: {type: boolean}}}
    Leaderboard: {type: object, required: [scenario_id, split, run_id, goals, champion, entries], properties: {scenario_id: ScenarioId, split: {enum: [holdout, search]}, run_id: {oneOf: [RunId, {type: 'null'}]}, goals: Goals, champion: {oneOf: [Champion, {type: 'null'}]}, entries: {type: array, items: LeaderboardEntry}}}
    ApproveRequest: {type: object, additionalProperties: false, properties: {decision: {enum: [approve, reject], default: approve}, budget_usd: {type: number}}}   # budget_usd is required to approve a budget request
    CancelRequest: {type: object, additionalProperties: false, properties: {force: {type: boolean, default: false}}}
    Error: {type: object, required: [error], properties: {error: {type: object, required: [code, message, request_id], properties: {code: {type: string}, message: {type: string}, details: {type: object}, request_id: {type: string}}}}}
```

One valid example per schema. Fields inside `cluster`, `slices` and `per_class` belong to 01. The values shown are placeholders of the shape assumed in N1 and N4. Real upload URLs also carry the signature in the query string.

```jsonc
// ScenarioCreateRequest
{"name": "tiny-20-jobs"}
// ScenarioCreateResponse
{"scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "status": "pending_upload", "expires_at": "2026-12-14T15:19:05Z", "uploads": [
 {"part": "scenario", "method": "PUT", "url": "https://data.example/uploads/scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC/scenario.json", "headers": {"Content-Type": "application/json"}},
 {"part": "search", "method": "PUT", "url": "https://data.example/uploads/scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC/search.parquet", "headers": {"Content-Type": "application/octet-stream"}},
 {"part": "smoke", "method": "PUT", "url": "https://data.example/uploads/scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC/smoke.parquet", "headers": {"Content-Type": "application/octet-stream"}},
 {"part": "holdout", "method": "PUT", "url": "https://data.example/uploads/scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC/holdout.parquet", "headers": {"Content-Type": "application/octet-stream"}}]}
// ScenarioView (list form: scenario is null; the detail route fills it with the Scenario document)
{"scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "name": "tiny-20-jobs", "status": "ready", "errors": [], "scenario": null, "goals": {"objective": "gpu_util", "constraints": [{"metric": "wait_p99_s", "op": "<=", "value": 1800}]}, "champion": null, "created_at": "2026-12-14T15:00:00Z", "updated_at": "2026-12-14T15:01:10Z"}
// RunCreateRequest
{"scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "generations": 3, "k": 4, "budget_usd": 3.0}
// RunView
{"run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "status": "waiting_approval", "generations": 3, "k": 4, "generation_current": 2, "counts": {"drafted": 0, "static_rejected": 1, "queued": 0, "running": 0, "valid": 9, "invalid": 2, "timeout": 0, "error": 0}, "ledger": {"tokens_in": 412000, "tokens_out": 58000, "usd_est": 2.11, "budget_usd": 3.0}, "approval": {"kind": "champion", "state": "pending", "requested_at": "2026-12-14T15:09:40Z", "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF"}, "cancel_requested_at": null, "error": null, "created_at": "2026-12-14T15:04:05Z", "started_at": "2026-12-14T15:04:07Z", "ended_at": null, "updated_at": "2026-12-14T15:09:40Z"}
// CandidateDetail (CandidateView is the same object without the last four fields)
{"candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "parent_id": "cand_01JF2M5B0M3P7W4Y6J2T8Z9QCE", "idea": "best-fit with aging for small jobs", "state": "valid", "rank": 1, "policy_bytes": 2310, "static_errors": [], "sim_result": {"status": "valid", "scores": {"gpu_util": 0.81, "wait_p50_s": 95, "wait_p99_s": 1410, "jct_mean_s": 5230, "jain_fairness": 0.93, "frag": 0.12, "preemptions": 3}, "violations": [], "per_class": [{"job_class": "small", "jobs": 12, "wait_p99_s": 900}], "sim_seconds": 41.2}, "created_at": "2026-12-14T15:06:00Z", "updated_at": "2026-12-14T15:07:02Z", "policy_source": "def schedule(state):\n    return []\n", "parent_policy_source": "def schedule(state):\n    return []\n", "critic_note": "Wins on utilization. Small jobs wait less than under the parent.", "holdout_result": null}
// Leaderboard
{"scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "split": "holdout", "run_id": null, "goals": {"objective": "gpu_util", "constraints": [{"metric": "wait_p99_s", "op": "<=", "value": 1800}]}, "champion": null, "entries": [{"rank": 1, "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "status": "valid", "scores": {"gpu_util": 0.79, "wait_p50_s": 101, "wait_p99_s": 1520, "jct_mean_s": 5400, "jain_fairness": 0.92, "frag": 0.13, "preemptions": 4}, "violation_count": 0, "is_champion": false}]}
// ScenarioList, RunList, CandidateList (same wrapper; items hold ScenarioView, RunView or CandidateView objects)
{"items": [], "next_cursor": null}
// ApproveRequest
{"decision": "approve", "budget_usd": 5.0}
// CancelRequest
{"force": false}
// Error
{"error": {"code": "RUN_NOT_WAITING", "message": "Run is not waiting for approval.", "details": {"status": "running"}, "request_id": "b1946ac9-2f4d-4c6e-9d3a-0a1b2c3d4e5f"}}
```

### 3.2 Idempotency-Key rule on POST /runs (part of O6)

1. The header is required and must match `^[A-Za-z0-9_-]{8,64}$`. If not: 400 `IDEMPOTENCY_KEY_REQUIRED`. The web app makes one UUID each time the start form opens.
2. Scope is one user. Stored key: `<owner_sub>#<Idempotency-Key>`. Kept 24 hours.
3. `request_hash` = sha256 hex of the validated body with defaults filled in, as JSON with sorted keys.
4. Look up the key first with a consistent read. Found and not expired: same hash returns the stored status with the current `RunView` of the stored `run_id` and the header `Idempotency-Replayed: true`. Different hash returns 422 `IDEMPOTENCY_KEY_REUSED`.
5. Not found: run the checks (400, 404, 409), then one `TransactWriteItems`: put IdempotencyItem if `attribute_not_exists(idem_key) OR expires_at < :now`, put RunItem (`queued`), put LedgerItem. If the key condition fails, a parallel request won: go to step 4.
6. Start the orchestrator (flow F3). Success stores `response_status` 202. Failure moves the run to `failed` with `START_FAILED`, stores 502 and returns 502. A new attempt needs a new key.

### 3.3 DynamoDB tables (O14 to O17)

```text
Table runs         key: pk (S), sk (S).  GSI gsi1: gsi1pk (S), gsi1sk (S), projection ALL.
  ScenarioItem     pk "SCN#<scenario_id>"  sk "META"  gsi1pk "USER#<owner_sub>"  gsi1sk "SCN#<scenario_id>"
                   type "scenario", scenario_id, owner_sub, name, status (pending_upload|ready|invalid), errors [S],
                   goals (map, copy of Scenario.goals), champion (map as in Champion, or absent), created_at, updated_at
  RunItem          pk "RUN#<run_id>"  sk "META"  gsi1pk "USER#<owner_sub>"  gsi1sk "RUN#<run_id>"
                   type "run", run_id, scenario_id, owner_sub, status (C5), generations N, k N, generation_current N,
                   approval (map or absent): kind (champion|budget), state (pending|decided), callback_id, requested_at,
                     candidate_id (champion only), decision, decided_by, decided_at, callback_sent BOOL
                   cancel_requested_at, cancel_requested_by, durable_execution_arn, error (map: code, message),
                   created_at, started_at, ended_at, updated_at
Table candidates   key: pk (S), sk (S).  GSI gsi1: gsi1pk (S), gsi1sk (S), projection ALL. Only HoldoutItem sets the gsi1 keys.
  CandidateItem    pk "RUN#<run_id>"  sk "CAND#<candidate_id>"
                   type "candidate", run_id, generation N, candidate_id, scenario_id, parent_id (absent for generation 0),
                   idea (S, max 120 chars), state (C5), policy_key, policy_bytes N, policy_sha256, static_errors [S],
                   sim_result (map: SimResult on the search slice, violations cut to the first 50), result_key, created_at, updated_at
  HoldoutItem      pk "HOLD#<run_id>"  sk "CAND#<candidate_id>"  gsi1pk "SCN#<scenario_id>"  gsi1sk "<run_id>#<candidate_id>"
                   type "holdout", run_id, generation N, candidate_id, scenario_id, sim_result (SimResult on holdout), result_key, created_at
  CriticItem       pk "RUN#<run_id>"  sk "CRIT#<generation as 2 digits>"   type "critic", run_id, generation N, report (map: CriticReport), created_at
  CounterItem      pk "RUN#<run_id>"  sk "COUNT#<generation as 2 digits>"  type "counter", run_id, generation N, submits N
Table ledger       key: run_id (S). No sort key. One item per run (C7).
  LedgerItem       run_id, tokens_in N, tokens_out N, usd_est N, budget_usd N, updated_at
Table idempotency  key: idem_key (S). No sort key. TTL attribute: expires_at.
  IdempotencyItem  idem_key "<owner_sub>#<Idempotency-Key>", request_hash, run_id, response_status N, created_at, expires_at N (epoch seconds)
```

Timestamps are UTC strings like `2026-12-14T15:04:05Z`. Numbers are DynamoDB N. Python code uses `Decimal`, never `float`. Examples, one per item:

```jsonc
// ScenarioItem
{"pk": "SCN#scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "sk": "META", "gsi1pk": "USER#3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "gsi1sk": "SCN#scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "type": "scenario", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "owner_sub": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "name": "tiny-20-jobs", "status": "ready", "errors": [], "goals": {"objective": "gpu_util", "constraints": [{"metric": "wait_p99_s", "op": "<=", "value": 1800}]}, "created_at": "2026-12-14T15:00:00Z", "updated_at": "2026-12-14T15:01:10Z"}
// RunItem
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "META", "gsi1pk": "USER#3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "gsi1sk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "type": "run", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "owner_sub": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "status": "waiting_approval", "generations": 3, "k": 4, "generation_current": 2, "approval": {"kind": "champion", "state": "pending", "callback_id": "Y2FsbGJhY2stZXhhbXBsZQ==", "requested_at": "2026-12-14T15:09:40Z", "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF"}, "durable_execution_arn": "arn:aws:lambda:us-west-2:123456789012:function:orchestrator:1/durable-execution/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/a1b2c3", "created_at": "2026-12-14T15:04:05Z", "started_at": "2026-12-14T15:04:07Z", "updated_at": "2026-12-14T15:09:40Z"}
// CandidateItem
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "CAND#cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "type": "candidate", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "parent_id": "cand_01JF2M5B0M3P7W4Y6J2T8Z9QCE", "idea": "best-fit with aging for small jobs", "state": "valid", "policy_key": "policies/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF.py", "policy_bytes": 2310, "policy_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "static_errors": [], "sim_result": {"status": "valid", "scores": {"gpu_util": 0.81, "wait_p50_s": 95, "wait_p99_s": 1410, "jct_mean_s": 5230, "jain_fairness": 0.93, "frag": 0.12, "preemptions": 3}, "violations": [], "per_class": [], "sim_seconds": 41.2}, "result_key": "results/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF/search/result.json", "created_at": "2026-12-14T15:06:00Z", "updated_at": "2026-12-14T15:07:02Z"}
// HoldoutItem
{"pk": "HOLD#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "CAND#cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "gsi1pk": "SCN#scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "gsi1sk": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE#cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "type": "holdout", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "sim_result": {"status": "valid", "scores": {"gpu_util": 0.79, "wait_p50_s": 101, "wait_p99_s": 1520, "jct_mean_s": 5400, "jain_fairness": 0.92, "frag": 0.13, "preemptions": 4}, "violations": [], "per_class": [], "sim_seconds": 44.0}, "result_key": "results/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF/holdout/result.json", "created_at": "2026-12-14T15:09:30Z"}
// CriticItem
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "CRIT#01", "type": "critic", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "report": {"generation": 1, "notes": [{"candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "note": "Wins on utilization."}]}, "created_at": "2026-12-14T15:07:30Z"}
// CounterItem
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "COUNT#01", "type": "counter", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "submits": 5}
// LedgerItem
{"run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "tokens_in": 412000, "tokens_out": 58000, "usd_est": 2.11, "budget_usd": 3.0, "updated_at": "2026-12-14T15:09:12Z"}
// IdempotencyItem
{"idem_key": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f#7b0e6c0a-2f7e-4d55-9a61-1c2d3e4f5a6b", "request_hash": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "response_status": 202, "created_at": "2026-12-14T15:04:05Z", "expires_at": 1797347045}
```

### 3.4 S3 key layout (O18, O19)

```text
Bucket data
  uploads/<scenario_id>/scenario.json                              browser PUT, unchecked; deleted by validate or after 1 day
  uploads/<scenario_id>/<split>.parquet                            split = search | smoke | holdout
  scenarios/<scenario_id>/scenario.json                            checked Scenario document (01 schema)
  scenarios/<scenario_id>/slices/<split>/jobs.parquet              the three trace slices
  policies/<run_id>/<generation>/<candidate_id>.py                 policy source, written by submit_policy
  results/<run_id>/<generation>/<candidate_id>/<split>/result.json full SimResult, written by 03
  results/<run_id>/<generation>/<candidate_id>/<split>/jobs.parquet per-job metrics, written by 03 (N5, P4)
Bucket web
  index.html, config.json                                          Cache-Control: no-cache
  assets/<hashed files from Vite>                                  Cache-Control: public, max-age=31536000, immutable
```

`<generation>` is the plain integer. Example keys: `scenarios/scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC/slices/holdout/jobs.parquet`, `policies/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF.py`. `config.json` (written at deploy by 05, read by the app at start):

```json
{"api_base_url": "https://abc123.execute-api.us-west-2.amazonaws.com", "auth_mode": "cognito", "cognito_authority": "https://cognito-idp.us-west-2.amazonaws.com/us-west-2_EXAMPLE", "cognito_client_id": "1example23456789", "cognito_domain": "https://gridarena-dev.auth.us-west-2.amazoncognito.com", "redirect_uri": "https://d111111abcdef8.cloudfront.net/auth/callback"}
```

### 3.5 ApprovalDecision, the callback result sent to the orchestrator (O20)

```yaml
ApprovalDecision: {type: object, required: [run_id, kind, decision, budget_usd, decided_by, decided_at], properties: {run_id: RunId, kind: {enum: [champion, budget]}, decision: {enum: [approve, reject, cancel]}, budget_usd: {type: [number, 'null']}, decided_by: {type: string}, decided_at: Timestamp}}
```

```json
{"run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "kind": "champion", "decision": "approve", "budget_usd": null, "decided_by": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "decided_at": "2026-12-14T15:12:00Z"}
```

Sent as UTF-8 JSON bytes in `Result` of `SendDurableExecutionCallbackSuccess`, which takes a `CallbackId` and up to 1 MB ([API page](https://docs.aws.amazon.com/lambda/latest/api/API_SendDurableExecutionCallbackSuccess.html)). `cancel` is sent when a waiting run is cancelled without force.

### 3.6 `tools` function entry and result envelope (O21)

```python
# api/gridarena_tools/handler.py
def lambda_handler(event: dict, context) -> dict: ...   # event = the tool's input properties
def dispatch(tool_name: str, args: dict) -> dict: ...   # same logic; used by tests and by local fakes of the Gateway
# Result envelope of every tool: {"ok": true, ...tool fields} or {"ok": false, "error": {"code": str, "message": str}}
```

```json
{"ok": false, "error": {"code": "RUN_NOT_ACCEPTING", "message": "Run is not running or the generation is closed."}}
```

The Gateway passes the input properties as `event` and the tool name in `context.client_context.custom["bedrockAgentCoreToolName"]`, with the target name as a prefix ([Gateway guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-add-target-lambda.html)). The handler picks the C6 tool name that the value ends with. It never raises to the Gateway: every failure is an `ok: false` result. Tool codes: `BAD_INPUT`, `NOT_FOUND`, `RUN_NOT_ACCEPTING`, `POLICY_TOO_LARGE`, `SUBMIT_LIMIT`, `HOLDOUT_FORBIDDEN`, `METRICS_NOT_AVAILABLE`, `RESPONSE_TOO_LARGE`, `MEMORY_UNAVAILABLE`, `INTERNAL`.

### 3.7 Principal (O22)

```python
# api/gridarena_api/auth.py
class Principal(BaseModel):
    sub: str        # Cognito user id; stored as owner_sub
    username: str
def current_principal(request) -> Principal: ...   # FastAPI dependency on every router
```

```json
{"sub": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "username": "alice"}
```

## 4 Interfaces it NEEDS

| Id | Need | Owner | CONTRACT v0 name | Shape assumed here |
|---|---|---|---|---|
| N1 | Scenario schema and `validate_scenario(doc) -> {ok, errors}` | 01 | C4 Scenario | `{scenario_id, cluster, slices: {search, smoke, holdout}, goals}`. Each slice is an object with a string field `key` (S3 key in `data`). Slice files are Parquet. |
| N2 | `validate_policy(source) -> {ok, errors}`, pure, never runs the source | 01 | C3 | as in C3 |
| N3 | `rank(results, goals) -> ordered candidate_ids` | 01 | C4 rank | `results` is a dict from candidate_id to SimResult |
| N4 | SimResult | 01 | C4 SimResult | `violations[]` items have `kind` (C4 kinds). `per_class[]` items are flat objects. The app shows other fields as generic columns. |
| N5 | Per-job metrics file `jobs.parquet` | 01 columns, 03 writer | not in v0 (P4) | flat table, one row per job, snake_case column names |
| N6 | Run transitions written on RunItem: `status`, `generation_current`, `started_at`, `ended_at`, `error`, `updated_at` | 03 | C5 Run | attribute names of section 3.3 |
| N7 | Candidate transitions after creation, `sim_result`, `result_key`, result files in S3 | 03 | C5 Candidate, C4 | section 3.3 and 3.4 |
| N8 | `approval` map with `kind`, `state: pending`, `callback_id`, `requested_at`, `candidate_id`, written when the run enters `waiting_approval` | 03 | C2 approval wait | section 3.3 |
| N9 | Orchestrator start: invoked with payload `{"run_id": "<run_id>"}` and execution name `<run_id>` | 03 | C2, C9 `orchestrator` | reads everything else from RunItem and LedgerItem |
| N10 | HoldoutItem for each of the top 3 valid candidates | 03 | C2 holdout | section 3.3 |
| N11 | `champion` set on ScenarioItem after an approved champion decision | 03 | not in v0 (P6) | Champion schema |
| N12 | Reads `cancel_requested_at` before each step and moves the run to `cancelled`; handles `decision: cancel` and `reject` | 03 | C2 cancel | section 7 F6 |
| N13 | Ledger increments with `ADD tokens_in :i, tokens_out :o, usd_est :u SET updated_at = :t` | 02 counts, 03 checks | C7 | section 3.3 |
| N14 | `get_scenario` schema | 02 | C6 | in `{run_id}`; out `{ok, scenario}` where `scenario` is the Scenario document without `slices.holdout` |
| N15 | `get_leaderboard` schema | 02 | C6 | in `{run_id, limit: 1 to 20, default 10}`; out `{ok, entries: [{rank, candidate_id, generation, idea, scores, violation_count}]}` |
| N16 | `get_results` schema | 02 | C6 | in `{run_id, generation}`; out `{ok, results: [{candidate_id, parent_id, idea, state, static_errors, sim_result}]}` with at most 10 violations and 20 per_class rows each |
| N17 | `query_job_metrics` schema | 02 | C6 | in `{run_id, candidate_ids: 1 to 6, table: jobs or per_class, select: [{col, agg}], group_by: [col], where: [{col, op, value}], limit: 1 to 200, default 50}`; `agg` in none, count, sum, mean, min, max, p50, p90, p99; `op` in =, !=, <, <=, >, >=; out `{ok, columns, rows, truncated}` |
| N18 | `submit_policy` schema | 02 | C6 | in `{run_id, generation, parent_id (optional), idea, policy_source}`; out `{ok, candidate_id, state, errors}` |
| N19 | `memory_search` schema | 02 | C6 | in `{scenario_id, query, top_k: 1 to 10, default 5}`; out `{ok, records: [{text}]}` |
| N20 | `memory_write` schema | 02 | C6 | in `{scenario_id, run_id, text: max 1000 chars}`; out `{ok}` |
| N21 | CriticReport | 02 | C2 CriticReport | `{generation, notes: [{candidate_id, note}]}` plus any other fields |
| N22 | Gateway Lambda target on the `tools` function; only the Gateway role may invoke it | 02 design, 05 build | C9 `tools_gateway` | section 3.6 |
| N23 | AgentCore Memory resource id and namespace | 02 design, 05 build | not in v0 (P5) | env `MEMORY_ID`, namespace prefix `/strategies/` |
| N24 | Cognito user pool, web app client (code flow, PKCE, no secret), managed login domain, self sign-up off | 05 | C8 `api_user` | issuer and client id in env and in `config.json` |
| N25 | JWT authorizer as the default authorizer of the HTTP API; CORS on the API and on `data`; 1-day lifecycle on `uploads/`; TTL on `idempotency.expires_at`; CloudFront returns `index.html` for unknown paths | 05 | C9 | section 8 and 11 |
| N26 | Ingest CLI is a client of `POST /scenarios`, the four PUTs and `validate` | 01 | plan-review point 3 | default: uses the API; change if the integrator lets the CLI write to `uploads/` directly: it then calls only `validate` |

## 5 Files and folders

```text
api/
  pyproject.toml                   one Python project; extras: dev
  gridarena_store/                 shared by api and tools; 03 may import it to write items
    ids.py                         new_id(prefix) -> "<prefix>_<ulid>"; ID regexes
    keys.py                        the only place that formats table keys and S3 keys
    models.py                      pydantic models of every item in 3.3
    tables.py                      access patterns A1 to A15 (section 6)
    blobs.py                       S3 get, put, head, copy, delete, presign_put
    judge_port.py                  the only import site of sim: validate_scenario, validate_policy, rank, set_slice_key
  gridarena_api/
    app.py                         FastAPI app, routers, error handlers, request_id
    main.py                        Lambda entry: handler = Mangum(app)
    settings.py                    env vars of section 8
    auth.py                        Principal, cognito and local modes
    schemas.py                     request and response models (source of openapi.json)
    views.py                       item to view mapping; drops callback_id and durable_execution_arn
    idempotency.py                 rule of 3.2
    orchestrator_port.py           OrchestratorPort: start, send_decision, stop; LambdaOrchestrator
    export_openapi.py              prints openapi.json
    routes/scenarios.py  routes/runs.py  routes/candidates.py  routes/leaderboard.py  routes/approvals.py
    dev/__main__.py                local server: moto, seed, uvicorn
    dev/seed.py  dev/scripted_orchestrator.py  dev/local_upload.py
  gridarena_tools/
    handler.py  guard.py           entry, dispatch, assert_no_holdout
    get_scenario.py  get_leaderboard.py  get_results.py  query_job_metrics.py  submit_policy.py
    memory_search.py  memory_write.py  memory_port.py   MemoryPort: AgentCoreMemory, FileMemory
  seed/seed.json  seed/files/      example scenario, runs, candidates, result files
  tests/                           test_*.py as named in section 15
web/
  package.json  vite.config.ts  tsconfig.json  index.html  openapi.json  playwright.config.ts
  public/config.json               local values; the deploy overwrites it in the bucket
  src/main.tsx  src/App.tsx  src/config.ts
  src/auth/AuthProvider.tsx        cognito and local modes
  src/api/client.ts  src/api/types.gen.ts  src/api/hooks.ts
  src/pages/ScenariosPage.tsx  RunPage.tsx  LeaderboardPage.tsx  CandidatePage.tsx  ApprovalsPage.tsx
  src/components/StatePanel.tsx  StateBadge.tsx  ViolationBadges.tsx  ScoreTable.tsx  SpendBar.tsx  CodeDiff.tsx  ParetoChart.tsx  GoalsEditor.tsx
  src/pages/*.test.tsx             vitest
  e2e/click-through.spec.ts        Playwright
```

## 6 Data and state

Access patterns. Each list call pages with `Limit` and `ExclusiveStartKey`.

| Id | Pattern | Query |
|---|---|---|
| A1 | Get scenario | `GetItem runs` pk `SCN#<id>`, sk `META` |
| A2 | List my scenarios, newest first | `Query runs.gsi1` gsi1pk = `USER#<sub>` AND begins_with(gsi1sk, `SCN#`), ScanIndexForward false |
| A3 | Get run | `GetItem runs` pk `RUN#<id>`, sk `META`, consistent read |
| A4 | List my runs, newest first, filter by status or scenario | `Query runs.gsi1` gsi1pk = `USER#<sub>` AND begins_with(gsi1sk, `RUN#`), ScanIndexForward false, FilterExpression on `status`, `scenario_id` |
| A5 | Pending approvals | A4 with `status = waiting_approval` |
| A6 | Count my active runs | A4 with `status IN (queued, running, waiting_approval)`, Select COUNT |
| A7 | Candidates of a run | `Query candidates` pk = `RUN#<run_id>` AND begins_with(sk, `CAND#`); optional FilterExpression `generation = :g` |
| A8 | One candidate | `GetItem candidates` pk `RUN#<run_id>`, sk `CAND#<candidate_id>` |
| A9 | Holdout result of a candidate | `GetItem candidates` pk `HOLD#<run_id>`, sk `CAND#<candidate_id>` |
| A10 | Holdout results of a scenario | `Query candidates.gsi1` gsi1pk = `SCN#<scenario_id>` |
| A11 | Critic report of a generation | `GetItem candidates` pk `RUN#<run_id>`, sk `CRIT#<gg>` |
| A12 | Read ledger | `GetItem ledger` run_id, consistent read |
| A13 | Add to ledger | `UpdateItem ledger` with the expression in N13 |
| A14 | Create run | `TransactWriteItems` of 3.2 step 5 |
| A15 | Count a submit | `UpdateItem candidates` COUNT item: `ADD submits :one` if `attribute_not_exists(submits) OR submits < :max` |

Who writes what. An attribute has one writer.

| Item or attribute | Writer | When |
|---|---|---|
| ScenarioItem except `champion` | api | create, validate |
| ScenarioItem `champion` | 03 | after an approved champion decision (N11) |
| RunItem creation; `approval.state`, `decision`, `decided_by`, `decided_at`, `callback_sent`; `cancel_requested_*`; `durable_execution_arn` | api | POST /runs, approve, cancel |
| RunItem `status` and the fields in N6; `approval` creation | 03 | every transition |
| RunItem `status` to `failed` (start failure) or `cancelled` (force, or never started) | api | only when no durable execution can write it (P2) |
| CandidateItem creation as `drafted` or `static_rejected`; CounterItem | tools, `submit_policy` | each submit (P3) |
| CandidateItem later states, `sim_result`, `result_key`; HoldoutItem; CriticItem | 03 | N7, N10 |
| LedgerItem creation; `budget_usd` raise | api | POST /runs; approved budget decision |
| LedgerItem counters | 02 and 03 | N13 |
| IdempotencyItem | api | POST /runs |

State strings: run and candidate states are the C5 strings, stored and shown unchanged. Scenario status is owned here: `pending_upload` to `ready` or `invalid`. An invalid scenario is final: upload again as a new scenario. `gsi1` is eventually consistent, so a new run can be missing from a list for a moment. The app goes straight to the run page, which uses A3.

## 7 Flows

**F1 Sign-in.** The app loads `config.json`. With `auth_mode: cognito` it redirects to Cognito managed login (code flow with PKCE, scope `openid email`). It keeps the tokens in session storage and sends the access token as `Authorization: Bearer <token>`. A 401 from the API starts sign-in again.

**F2 Scenario upload.** (1) The page reads `scenario.json` in the browser, writes the goals from the goals editor into it, and calls `POST /scenarios`. (2) api writes ScenarioItem (`pending_upload`) and returns four pre-signed PUT URLs for `uploads/<scenario_id>/...`, valid 15 minutes, each signed for one key and one Content-Type. The upload must send that same Content-Type ([S3 guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html)). (3) The browser PUTs the four files. (4) The page calls `validate`. api checks: all four objects exist (409 `UPLOAD_INCOMPLETE` with the missing parts), sizes (413 `UPLOAD_TOO_LARGE`), JSON parses, `scenario_id` is set to the server id, `validate_scenario` passes (422 `SCENARIO_INVALID`, first 20 errors, status `invalid`). (5) api sets each `slices.<split>.key` to the final key, copies the three slices, writes the final `scenario.json`, deletes the uploads, stores `goals` on the item and sets `ready`.

**F3 Start a run.** (1) `POST /runs` with `Idempotency-Key`. (2) Rule 3.2. Checks in order: body (400), scenario exists and is mine (404), scenario `ready` (409 `SCENARIO_NOT_READY`), active runs below `MAX_ACTIVE_RUNS` (409 `ACTIVE_RUN_LIMIT`). (3) api calls Lambda `Invoke` on `orchestrator` with `InvocationType` `Event`, `DurableExecutionName` = run_id and payload `{"run_id": ...}`. The same name with the same payload returns the existing execution, so a repeat is safe ([Invoke API](https://docs.aws.amazon.com/lambda/latest/api/API_Invoke.html)). (4) api stores `DurableExecutionArn` from the response on RunItem and returns 202 with the RunView. (5) The app opens `/runs/<run_id>`.

**F4 Watch a run.** The Run page calls `GET /runs/{run_id}` and `GET /runs/{run_id}/candidates` every 3 seconds while the status is `queued`, `running` or `waiting_approval`. It stops at a final status after one last fetch. It pauses while the tab is hidden. On an error it keeps the last data, shows a small banner, and waits 3, 6, 12, 24, then 30 seconds between tries. `getRun` reads A3, A12 and A7 and computes `counts`. `listCandidates` reads A7 and A1 and calls `rank` over the valid candidates.

**F5 Approve.** (1) `POST /runs/{run_id}/approve`. (2) 409 `RUN_NOT_WAITING` unless status is `waiting_approval` and `approval.state` is `pending`. A repeat with the same decision is allowed while `callback_sent` is not true. (3) For kind `budget` with `approve`: `budget_usd` is required, above the current budget and at most `MAX_BUDGET_USD`, else 400. (4) One transaction: set `approval.state = decided` with decision, user and time, on the condition that `callback_id` is unchanged; for an approved budget also set `ledger.budget_usd`. (5) Send ApprovalDecision with `SendDurableExecutionCallbackSuccess`. `CallbackTimeoutException` means the callback expired or is closed: 409 `APPROVAL_EXPIRED`. Other failures: 502, and a repeat sends it again. (6) Set `callback_sent = true`, return 202. 03 resumes: approved champion sets the champion and `succeeded`; rejected champion goes to `succeeded` with no champion change; approved budget goes back to `running`; rejected budget goes to `budget_stopped`.

**F6 Cancel.** `POST /runs/{run_id}/cancel`. 409 `RUN_NOT_ACTIVE` unless status is `queued`, `running` or `waiting_approval`. Without force: api sets `cancel_requested_at` and `cancel_requested_by`. If an approval is pending it also sends ApprovalDecision with `decision: cancel`. 03 sees the flag before its next step and writes `cancelled` (N12). With `force: true`, or when the run has no `durable_execution_arn`: api calls `StopDurableExecution`, after which the execution is stopped and cannot resume ([API page](https://docs.aws.amazon.com/lambda/latest/api/API_StopDurableExecution.html)), then writes `cancelled` and `ended_at` on the condition that the status is still active. The Run page shows "Force stop" when a cancel request is older than 180 seconds.

**F7 Leaderboard.** `split=holdout` (default): A10, then `rank` with the scenario goals over all holdout results of finished runs. `split=search` with `run_id`: A7, then `rank` over the valid candidates of that run. `is_champion` compares with ScenarioItem `champion`.

**F8 Tool calls.** The Gateway invokes `tools`. Each handler checks its input, does the steps below, runs `assert_no_holdout` on the result and cuts it to `TOOL_MAX_RESPONSE_BYTES`.

| Tool | Steps | How it keeps holdout data out |
|---|---|---|
| `get_scenario` | A3 for the run, read `scenarios/<id>/scenario.json`, delete `slices.holdout`, return it | Never opens a slice file. The scenario name is not returned. |
| `get_leaderboard` | A7, keep `valid`, `rank` with the goals, return the top `limit` | Reads only pk `RUN#...` with sk `CAND#...`. Holdout items live under pk `HOLD#...`. |
| `get_results` | A7 with the generation filter, return state, static errors and `sim_result` | Same key range. CandidateItem holds only the search-slice result. |
| `query_job_metrics` | Download `results/<run>/<gen>/<cand>/search/jobs.parquet` for each candidate to `/tmp`, load into DuckDB tables `jobs` and `per_class` (from `sim_result.per_class`) with a `candidate_id` column, switch off external access, build one SELECT from the structured input, return rows | The segment `search` is a literal in `keys.py`. No input names a split or a key. Column names must match `^[a-z][a-z0-9_]{0,40}$` and exist in the table. Values are bound parameters. |
| `submit_policy` | Size at most 20 KB (C3), run is `running` and the generation is the current one, A15 with max 3 x k, `validate_policy`, new candidate_id, put the source to S3, put CandidateItem as `drafted` or `static_rejected` | Writes only. |
| `memory_search` | `MemorySessionManager(memory_id, region_name)`, `create_memory_session(actor_id=scenario_id, session_id="search")`, `search_long_term_memories(namespace_path=MEMORY_NAMESPACE_PREFIX, query, top_k)` | Touches no table or bucket. |
| `memory_write` | Same manager with `session_id=run_id`, `add_turns` with one assistant message: the text plus `[scenario_id=... run_id=...]` | Same. |

The memory calls and their names are from the [AgentCore Memory guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/long-term-saving-and-retrieving-insights.html). Long-term records appear a minute or more after the event is saved, so a write is not searchable at once.

**F9 Pages.** Every page uses `StatePanel` for its three states. Model-written text (`idea`, `critic_note`, policy source) is rendered as plain text.

| Page and path | Shows | Calls | Loading | Empty | Error |
|---|---|---|---|---|---|
| Scenarios `/scenarios` | List with status and champion. Upload form: name, `scenario.json`, three slice files, goals editor (objective from the 7 score keys; constraint rows of metric, op, value). Start form: generations, k, budget. | `listScenarios`, `createScenario`, 4 PUTs, `validateScenario`, `createRun` | Skeleton rows; progress per file | "No scenarios yet. Upload one." | Banner with the error code; validation errors listed under the form |
| Run `/runs/:runId` | Status, generation n of G, spend bar, cards grouped by generation: state badge, `gpu_util`, `wait_p99_s`, violation badges, parent link. Buttons: Cancel, Force stop. Banner linking to Approvals when waiting. | `getRun`, `listCandidates` (3 s), `cancelRun` | Skeleton header and cards | "Waiting for the first candidates." | Banner; last data stays; 404 shows "Run not found" |
| Leaderboard `/scenarios/:scenarioId/leaderboard` | Sortable table of rank and the 7 scores, champion badge, run picker for the search view. Chart of `gpu_util` against `wait_p99_s` with the same data as a table. | `getScenario`, `getLeaderboard`, `listRuns` | Skeleton table | "No finished run yet." with a link to the search view of the newest run | Banner with retry |
| Candidate `/runs/:runId/candidates/:candidateId` | Line diff against the parent, scores, violations, per-class table, holdout result, Critic note, trace link | `getCandidate` | Skeleton | "No parent: first generation" in place of the diff; "Not scored yet" | Banner; 404 page |
| Approvals `/approvals` | One card per waiting run: kind, scenario, time. Champion: holdout scores next to the current champion. Budget: spend against budget and a field for the new budget. Buttons: Approve, Reject, Cancel run. | `listRuns` with `status=waiting_approval`, `getCandidate`, `getScenario`, `approveRun`, `cancelRun` | Skeleton cards | "Nothing to approve." | Banner; 409 refreshes the list and says the request is gone |

Accessibility: real buttons and labels, table headers with scope, state shown as text and colour, focus moves to the page heading on navigation.

## 8 Config and env vars

| Name | Type | Default | Set by | Used by |
|---|---|---|---|---|
| `APP_ENV` | local, dev, prod | local | 05 | api, tools |
| `AUTH_MODE` | cognito, local | cognito | 05 | api. `local` refuses to start when `AWS_LAMBDA_FUNCTION_NAME` is set. |
| `TABLE_RUNS`, `TABLE_CANDIDATES`, `TABLE_LEDGER`, `TABLE_IDEMPOTENCY` | string | logical names | 05 | api; tools uses the first two |
| `BUCKET_DATA` | string | `data` | 05 | api, tools |
| `ORCHESTRATOR_FUNCTION_ARN` | string, qualified ARN | none | 05 | api |
| `COGNITO_CLIENT_ID` | string | none | 05 | api: compared with the token's `client_id` |
| `CORS_ALLOW_ORIGINS` | comma list | `http://localhost:5173` | 05 | api in local mode; in AWS the HTTP API does CORS |
| `MAX_ACTIVE_RUNS` | int | 1 (5 in local) | 05 | api |
| `DEFAULT_BUDGET_USD`, `MAX_BUDGET_USD` | number | 3, 20 | 05 | api |
| `UPLOAD_URL_TTL_S` | int | 900 | 05 | api |
| `MAX_SCENARIO_JSON_BYTES`, `MAX_SLICE_BYTES` | int | 262144, 52428800 | 05 | api |
| `IDEMPOTENCY_TTL_S` | int | 86400 | 05 | api |
| `MEMORY_ID`, `MEMORY_NAMESPACE_PREFIX` | string | none, `/strategies/` | 05 | tools |
| `MAX_POLICY_BYTES` | int | 20480 | 05 | tools |
| `MAX_SUBMITS_FACTOR` | int | 3 (limit = factor x k) | 05 | tools |
| `TOOL_MAX_RESPONSE_BYTES`, `MAX_METRICS_FILE_BYTES` | int | 32768, 20971520 | 05 | tools |
| `AWS_ENDPOINT_URL` | URL | unset | developer | api, tools: passed to every boto3 client when set |
| `TRACE_URL_TEMPLATE` | string with `{run_id}` and `{candidate_id}` | empty: the link is hidden | 05 | api |
| `LOG_LEVEL` | string | INFO | 05 | api, tools |

Function settings needed from 05: `api` 512 MB and 29 s; `tools` 1024 MB and 30 s; Python 3.13; boto3 bundled in the package. Web config is the `config.json` of 3.4.

## 9 Error model

All API errors use the `Error` body. Codes are stable strings. API Gateway itself answers a missing or bad token with 401 and its own small body, so the app treats any 401 as "sign in again".

| Status | Code | Routes | Meaning |
|---|---|---|---|
| 400 | `VALIDATION_ERROR` | all | Body, path or query fails the schema. `details.fields` lists them. |
| 400 | `IDEMPOTENCY_KEY_REQUIRED` | createRun | Header missing or malformed |
| 400 | `BUDGET_INVALID` | approveRun | New budget missing, not above the current one, or above the cap |
| 401 | `UNAUTHENTICATED` | all | No valid token (local mode; API Gateway in AWS) |
| 403 | `FORBIDDEN` | all | Token is not an access token of the web client |
| 404 | `NOT_FOUND` | all with an id | No such item, or it belongs to another user |
| 409 | `UPLOAD_INCOMPLETE`, `SCENARIO_STATE` | validateScenario | A part is missing; the scenario is not `pending_upload` |
| 409 | `SCENARIO_NOT_READY`, `ACTIVE_RUN_LIMIT` | createRun | Scenario not `ready`; too many active runs |
| 409 | `RUN_NOT_WAITING`, `APPROVAL_EXPIRED` | approveRun | Nothing to approve; the callback is closed |
| 409 | `RUN_NOT_ACTIVE` | cancelRun | Run already ended |
| 413 | `UPLOAD_TOO_LARGE` | validateScenario | A file is over its size limit |
| 422 | `SCENARIO_INVALID` | validateScenario | Not JSON or fails the Scenario schema; `details.errors` |
| 422 | `IDEMPOTENCY_KEY_REUSED` | createRun | Same key, different body |
| 500 | `INTERNAL` | all | Unexpected; logged with `request_id` |
| 502 | `ORCHESTRATOR_UNAVAILABLE` | createRun, approveRun, cancelRun | Invoke, callback or stop failed |
| 503 | `STORE_UNAVAILABLE` | all | DynamoDB or S3 throttled or down; `Retry-After: 2` |

Tool errors use the envelope and codes of 3.6.

## 10 Failure handling and limits

| Failure | Handling |
|---|---|
| DynamoDB or S3 throttle or 5xx | boto3 standard retry mode, 3 attempts, then 503. Tools return `INTERNAL`. |
| Orchestrator invoke fails | Run goes to `failed` with `START_FAILED`; 502; the idempotency item replays the 502. |
| Callback send fails | 502; the decision is kept; a repeat sends it again. |
| Callback expired or closed | 409 `APPROVAL_EXPIRED`; the Approvals list refreshes. |
| Pre-signed URL expired | S3 refuses the PUT; the page says "Upload link expired" and offers to start again. |
| Policy or result object missing in S3 | The field is `null`; the page says "Not available". |
| Tool handler exception | `ok: false` with `INTERNAL`; logged with run_id, generation, candidate_id (C1). |
| Tool result over 32 KB | Lists are cut and `truncated: true` is set; if still too large, `RESPONSE_TOO_LARGE`. |
| Polling errors | Backoff of F4; no data loss. |
| TTL deletes late | Code compares `expires_at` itself; TTL is only cleanup. |
| Stale `running` candidates under an ended run | Shown as-is with a grey "run ended" tag. |

Limits: generations 1 to 5; k 1 to 6; budget 0.50 to 20.00 USD per run; 1 active run per user; policy source 20 KB; `scenario.json` 256 KB; slice file 50 MB; list pages 100 items; submits per generation 3 x k; `static_errors` 10 strings of 300 chars; stored violations 50 per result; metrics files 20 MB each, 6 candidates per query, 200 rows out.

## 11 Security

- **JWT on every route.** The HTTP API has one JWT authorizer as the default for all routes. It checks signature, `iss`, `aud` or `client_id`, and `exp`, and passes the claims to Lambda in `requestContext.authorizer.jwt.claims` ([API Gateway guide](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html)). Issuer: the Cognito user pool. Audience: the web client id only, so tokens of the three agent clients (C8) are refused. In the app, `current_principal` is a dependency on every router. It needs `sub`, `token_use = access` and `client_id = COGNITO_CLIENT_ID`. A test walks all routes and fails if one has no dependency.
- **Ownership.** Every read and write compares `owner_sub` with the caller. A mismatch is 404.
- **No capability leaks.** `callback_id` and `durable_execution_arn` never leave the API. Pre-signed URLs last 15 minutes and cover one staging key.
- **Uploads are untrusted.** They land in `uploads/`, are size-checked and schema-checked, and only then copied. Slice content is not parsed by api.
- **Holdout wall, three layers.** (1) Keys: holdout results sit under pk `HOLD#...` and S3 paths with a `holdout` segment. (2) IAM: the `tools` role has an explicit deny on those S3 paths, no right on `candidates.gsi1`, and a leading-key condition that allows only pk `RUN#*` (section 12). (3) Code: tools read through `keys.py` builders that take no split argument, and `guard.assert_no_holdout` fails the call if any key or string value in the result contains `holdout`. Humans may see holdout scores through the HTTP API.
- **No free text to prompts.** Goals are structured (C4). The scenario name stays in DynamoDB and is never returned by a tool.
- **Policy source is data.** api and tools store and show it. They never import or run it. `validate_policy` only parses it.
- **DuckDB.** In-memory database, tables loaded by the handler, external access off before the query, one SELECT built from allowlisted names with bound values.
- **Browser.** React escapes text; no raw HTML rendering. Tokens in session storage. CORS allows only the web origin, with headers `Authorization`, `Content-Type`, `Idempotency-Key`. `config.json` holds no secret.
- **Logs.** JSON lines with `request_id`, `sub`, run_id, generation, candidate_id. Never tokens, pre-signed URLs or policy source.
- **Local mode** accepts the fixed token `local-dev` and cannot start inside Lambda.

## 12 AWS permissions needed

| Principal | Actions | Logical resource (C9) |
|---|---|---|
| `api` role | dynamodb: GetItem, PutItem, UpdateItem, Query, ConditionCheckItem | table `runs` and its `gsi1` |
| `api` role | dynamodb: GetItem, Query | table `candidates` and its `gsi1` |
| `api` role | dynamodb: GetItem, PutItem, UpdateItem | tables `ledger`, `idempotency` |
| `api` role | s3: PutObject, GetObject, DeleteObject | bucket `data`, prefix `uploads/` |
| `api` role | s3: PutObject, GetObject | bucket `data`, prefix `scenarios/` |
| `api` role | s3: GetObject | bucket `data`, prefixes `policies/`, `results/` |
| `api` role | s3: ListBucket, limited to prefix `uploads/` | bucket `data` |
| `api` role | lambda: InvokeFunction, SendDurableExecutionCallbackSuccess, StopDurableExecution | function `orchestrator` |
| `tools` role | dynamodb: GetItem, Query | table `runs` (base table only) |
| `tools` role | dynamodb: GetItem, Query, PutItem, UpdateItem with condition `dynamodb:LeadingKeys` like `RUN#*` | table `candidates` (base table only) |
| `tools` role | s3: GetObject | bucket `data`, `scenarios/*/scenario.json` and `results/` |
| `tools` role | s3: PutObject | bucket `data`, prefix `policies/` |
| `tools` role | explicit Deny s3: GetObject | bucket `data`, `scenarios/*/slices/holdout/*` and `results/*/holdout/*` |
| `tools` role | AgentCore Memory: create event, retrieve memory records | the Memory resource (P5) |
| `tools_gateway` role | lambda: InvokeFunction | function `tools` |
| deploy role (05) | s3: PutObject, DeleteObject | bucket `web` |

## 13 Local run without AWS

- **API.** `cd api && python -m venv .venv && . .venv/bin/activate && pip install -e ".[dev]" && python -m gridarena_api.dev`. This starts moto in process, creates the four tables and the `data` bucket, loads `seed/seed.json` and `seed/files/`, and serves on `http://localhost:8000` with `APP_ENV=local`, `AUTH_MODE=local`, `MAX_ACTIVE_RUNS=5`. `python -m gridarena_api.dev --check` seeds, prints one summary line and exits.
- **App.** `cd web && npm ci && npm run dev` serves `http://localhost:5173`. `public/config.json` has `auth_mode: local` and `api_base_url: http://localhost:8000`. The app sends `Bearer local-dev`.
- **Uploads.** In local mode `presign_put` returns `http://localhost:8000/_local/upload/<key>`. `dev/local_upload.py` serves that PUT and stores the bytes with `put_object`. The route exists only when `APP_ENV=local`.
- **Orchestrator.** `ScriptedOrchestrator` implements `OrchestratorPort`. On `start` it plays a fixed script through `gridarena_store`: after 2 s `running`; per generation it calls `dispatch("submit_policy", ...)` k times with canned sources, moves each candidate `queued`, `running`, final state at 1 s steps, and adds to the ledger; after the last generation it writes three HoldoutItems and sets `waiting_approval` with kind `champion` and callback id `local-<run_id>`. `send_decision` and the cancel flag follow F5 and F6. A default run takes about 30 seconds. It is also a working example of the writes in N6 to N12. default: scripted; change if 03 ships a local runner: wrap it in the same port.
- **Judge.** `judge_port.py` imports `sim`. If `sim` is not installed it uses built-in stand-ins: schema check of the top-level Scenario keys, a policy check for size and a `schedule` function by AST parse, and a rank by the goal objective with constraint failures last. Stand-ins are refused when `APP_ENV` is not local.
- **Memory.** `FileMemory` keeps notes in `api/.local/memory.json` and searches by words.
- **Shared fake AWS.** To share data with other components, run `moto_server -p 5000` and set `AWS_ENDPOINT_URL=http://localhost:5000` for every process. `gridarena_api.dev` then skips the in-process mock and only seeds.
- **Seed.** One scenario `tiny-20-jobs` (`ready`, 01's small fixture). Run 1 `succeeded`: 2 generations x 4 candidates (6 valid, 1 invalid with `gang_partial`, 1 static_rejected), 3 holdout results, champion set. Run 2 `waiting_approval`, kind `champion`: 4 candidates, 3 holdout results. Run 3 `waiting_approval`, kind `budget`: 4 candidates, ledger 3.02 of 3.00. One holdout score is the marker value 0.987654 for the guard test.

## 14 Test plan

- **Store** (pytest with moto): every access pattern A1 to A15; the create-run transaction; conditional writes; paging cursors.
- **API** (FastAPI TestClient): each route once for success and once for each status in section 9. Idempotency: same key and body gives the same run_id; a different body gives 422; an expired key makes a new run. Auth: no token 401, wrong `token_use` 403, another user's ids 404. Views never contain `callback_id` or `durable_execution_arn`.
- **Orchestrator port**: botocore Stubber for `invoke`, `send_durable_execution_callback_success`, `stop_durable_execution`, including the expired-callback error.
- **Tools**: each handler through `dispatch` on seeded data. Holdout test: call every tool with every seeded id and assert the marker 0.987654 and the word `holdout` never appear. `submit_policy`: too large, wrong generation, submit limit, static reject. `query_job_metrics`: a Parquet fixture written by DuckDB; aggregates; unknown column refused; injection strings in names and values refused or bound.
- **Contract**: `openapi.json` and `types.gen.ts` are regenerated in CI and must match the committed files.
- **Web** (vitest, Testing Library, fetch mocked): each page in loading, empty, error and data states; polling stops at a final status; the Idempotency-Key is reused on a retry of the same form.
- **End to end** (Playwright against the local run): upload the seed scenario files, start a run, watch it reach `waiting_approval`, open the leaderboard, approve on the Approvals page, see the champion badge.

## 15 Build tasks

Each task is at most half a day. Done commands run from the repo root. Expected output for pytest, vitest and Playwright: exit code 0 and a summary line with no failures.

| Id | Depends on | Files touched | Steps | Done command | Expected output | Phase |
|---|---|---|---|---|---|---|
| W01 | none | `api/pyproject.toml`, `gridarena_store/ids.py`, `keys.py`, `tests/test_keys.py` | Project file with pinned deps. ULID ids, regexes, every key builder of 3.3 and 3.4. | `pytest api/tests/test_keys.py -q` | all passed | MVP |
| W02 | W01 | `gridarena_store/models.py`, `tables.py`, `tests/conftest.py`, `tests/test_tables.py` | Item models. moto fixture that creates the four tables with `gsi1`. Patterns A1 to A15. | `pytest api/tests/test_tables.py -q` | all passed | MVP |
| W03 | W01 | `gridarena_store/blobs.py`, `judge_port.py`, `tests/test_blobs.py`, `tests/test_judge_port.py` | S3 helpers and `presign_put`. Judge port with local stand-ins. | `pytest api/tests/test_blobs.py api/tests/test_judge_port.py -q` | all passed | MVP |
| W04 | W02 | `gridarena_api/app.py`, `main.py`, `settings.py`, `auth.py`, `schemas.py`, `views.py`, `tests/test_auth.py` | App, error handlers of section 9, Principal in both modes, all schemas of 3.1, route-coverage test. | `pytest api/tests/test_auth.py -q` | all passed | MVP |
| W05 | W03, W04 | `routes/scenarios.py`, `tests/test_scenarios.py` | Create, list, get, validate (F2). | `pytest api/tests/test_scenarios.py -q` | all passed | MVP |
| W06 | W04 | `routes/runs.py`, `idempotency.py`, `orchestrator_port.py`, `tests/test_runs.py`, `tests/test_idempotency.py`, `tests/test_orchestrator_port.py` | Rule 3.2, F3, `listRuns`, `getRun`, the Lambda port. | `pytest api/tests/test_runs.py api/tests/test_idempotency.py api/tests/test_orchestrator_port.py -q` | all passed | MVP |
| W07 | W06 | `routes/candidates.py`, `routes/leaderboard.py`, `tests/test_candidates.py`, `tests/test_leaderboard.py` | List and detail of candidates, F7. | `pytest api/tests/test_candidates.py api/tests/test_leaderboard.py -q` | all passed | MVP |
| W08 | W06 | `routes/approvals.py` (cancel), `tests/test_cancel.py` | F6, both paths. | `pytest api/tests/test_cancel.py -q` | all passed | MVP |
| W09 | W08 | `routes/approvals.py` (approve), `tests/test_approve.py` | F5, both kinds, repeat send. | `pytest api/tests/test_approve.py -q` | all passed | later (week 5) |
| W10 | W02, W03 | `gridarena_tools/handler.py`, `guard.py`, `get_scenario.py`, `get_leaderboard.py`, `get_results.py`, `tests/test_tools_read.py`, `tests/test_holdout_guard.py` | Entry, dispatch, envelope, guard, three read tools. | `pytest api/tests/test_tools_read.py api/tests/test_holdout_guard.py -q` | all passed | MVP |
| W11 | W10 | `gridarena_tools/submit_policy.py`, `tests/test_submit_policy.py` | Steps of F8. | `pytest api/tests/test_submit_policy.py -q` | all passed | MVP |
| W12 | W10 | `gridarena_tools/query_job_metrics.py`, `tests/test_query_job_metrics.py` | DuckDB load, lock, query builder. | `pytest api/tests/test_query_job_metrics.py -q` | all passed | later (week 5) |
| W13 | W10 | `gridarena_tools/memory_port.py`, `memory_search.py`, `memory_write.py`, `tests/test_memory_tools.py` | Port, FileMemory, AgentCoreMemory. | `pytest api/tests/test_memory_tools.py -q` | all passed | later (week 5) |
| W14 | W05, W07, W08, W11 | `gridarena_api/dev/*`, `seed/seed.json`, `seed/files/*`, `tests/test_seed.py` | Local server, seed, local upload, scripted orchestrator. | `python -m gridarena_api.dev --check` (in `api/`) | `seeded: 1 scenario, 3 runs, 16 candidates, 6 holdout results` | MVP |
| W15 | W07 | `gridarena_api/export_openapi.py`, `web/package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`, `openapi.json`, `src/main.tsx`, `App.tsx`, `config.ts`, `auth/AuthProvider.tsx`, `api/*`, `components/StatePanel.tsx` | Scaffold, routes, auth in both modes, typed client from `openapi.json`. | `cd web && npm run gen:types && npm run build` | `built in` line from Vite, exit 0 | MVP |
| W16 | W15 | `pages/ScenariosPage.tsx`, `components/GoalsEditor.tsx`, `pages/ScenariosPage.test.tsx` | F2 and the start form. | `cd web && npx vitest run src/pages/ScenariosPage.test.tsx` | all passed | MVP |
| W17 | W15 | `pages/RunPage.tsx`, `components/StateBadge.tsx`, `ViolationBadges.tsx`, `SpendBar.tsx`, `pages/RunPage.test.tsx` | F4 with polling and cancel. | `cd web && npx vitest run src/pages/RunPage.test.tsx` | all passed | MVP |
| W18 | W15 | `pages/LeaderboardPage.tsx`, `components/ScoreTable.tsx`, `pages/LeaderboardPage.test.tsx` | Sortable table, both splits. | `cd web && npx vitest run src/pages/LeaderboardPage.test.tsx` | all passed | MVP |
| W19 | W14, W16, W17, W18 | `web/playwright.config.ts`, `e2e/click-through.spec.ts` | Starts both local servers; scenario to run to leaderboard. | `cd web && npx playwright test` | `1 passed` | MVP |
| W20 | W15 | `pages/CandidatePage.tsx`, `components/CodeDiff.tsx`, `pages/CandidatePage.test.tsx` | Diff, results, Critic note. | `cd web && npx vitest run src/pages/CandidatePage.test.tsx` | all passed | later (week 5) |
| W21 | W09, W15 | `pages/ApprovalsPage.tsx`, `pages/ApprovalsPage.test.tsx`, `e2e/click-through.spec.ts` | Cards, approve, reject; extend the end-to-end test to the approval. | `cd web && npx vitest run src/pages/ApprovalsPage.test.tsx && npx playwright test` | all passed | later (week 5) |
| W22 | W18 | `components/ParetoChart.tsx`, `pages/LeaderboardPage.test.tsx` | Scatter chart with table fallback. | `cd web && npx vitest run src/pages/LeaderboardPage.test.tsx` | all passed | later (week 7) |

## 16 Versions to pin

All are UNVERIFIED defaults named from memory. Check: read the latest stable release on PyPI or npm at build time, pin the exact version in `pyproject.toml` or `package-lock.json`. Fallback: the newest version that passes the tests.

| Part | Default major |
|---|---|
| Python, Lambda runtime | 3.13 |
| Node.js | 22 |
| fastapi, mangum, pydantic | latest stable, pydantic 2 |
| boto3 | a release that has the three Lambda durable calls of section 14 |
| moto, pytest, jsonschema, python-ulid, duckdb, bedrock-agentcore | latest stable |
| react, react-dom, react-router-dom, typescript, vite | latest stable |
| @tanstack/react-query, react-oidc-context, oidc-client-ts, recharts, diff | latest stable |
| openapi-typescript, vitest, @testing-library/react, @playwright/test | latest stable |

## 17 UNVERIFIED

| Id | What to check | How to check | Fallback if wrong |
|---|---|---|---|
| U1 | Cognito access tokens carry `sub`, `client_id` and `token_use: access` | Sign in to the dev pool and decode one token | Check `aud` and drop the `token_use` test |
| U2 | `Invoke` with type `Event` on a durable function returns `DurableExecutionArn`; the function must be called by a qualified ARN | One CLI `aws lambda invoke` with `--invocation-type Event` on the dev function | 03 writes `durable_execution_arn` on RunItem in its first step |
| U3 | IAM action names `lambda:SendDurableExecutionCallbackSuccess` and `lambda:StopDurableExecution`, and their resource type | Service Authorization Reference page for Lambda | Grant them on the function ARN with a `:*` suffix |
| U4 | The pinned boto3 has `send_durable_execution_callback_success`, `stop_durable_execution` and `DurableExecutionName` on `invoke` | `python -c "import boto3;print(hasattr(boto3.client('lambda','us-west-2'),'stop_durable_execution'))"` | Use a newer boto3; it is bundled, so the runtime copy does not matter |
| U5 | moto supports `TransactWriteItems` with conditions, GSI queries and consistent reads | Run W02 | DynamoDB Local in Docker with `AWS_ENDPOINT_URL` |
| U6 | The DuckDB wheel fits a Lambda zip on the chosen architecture; setting `enable_external_access` to false works after tables are loaded; the quantile aggregate is `quantile_cont` | DuckDB docs pages on securing DuckDB and on aggregates; run W12 | Package `tools` as a container image; compute aggregates with pyarrow |
| U7 | AgentCore Memory: the namespace form of the strategy, the cost of extraction after an event, the IAM action names | AgentCore Memory strategy and pricing pages | Keep notes as items in `runs` under pk `MEM#<scenario_id>` and search by words |
| U8 | `dynamodb:LeadingKeys` works with `ForAllValues:StringLike` and a `RUN#*` pattern | DynamoDB fine-grained access control page; one denied test call | Rely on layers 1 and 3 of the holdout wall and the guard test |
| U9 | HTTP API integration timeout is at most 30 s | API Gateway quotas page | Lower `MAX_SLICE_BYTES` so the copy stays fast |
| U10 | `HeadObject` on a missing key returns 404 only when the role has `s3:ListBucket` | S3 HeadObject API page | Treat 403 under `uploads/` as missing |
| U11 | Mangum exposes the Lambda event as `request.scope["aws.event"]` | Mangum docs; W04 test | Read the claims in a wrapper before Mangum and pass them in a context variable |
| U12 | `react-oidc-context` works with Cognito managed login: code flow with PKCE, tokens in session storage, sign-out through the Cognito `/logout` endpoint | Cognito user pool docs for app clients; try it on the dev pool | Use `aws-amplify` Auth |
| U13 | The Gateway tool name prefix and delimiter | Log one real call in dev | None needed: the handler matches by suffix |

## 18 Proposed contract changes

| Id | Change | Reason | Design on v0 until ruled |
|---|---|---|---|
| P1 | C9: add table `scenarios` | Scenario records and the champion pointer have no table in v0 | They live in `runs` under pk `SCN#...` |
| P2 | C5 and C2: api may write a final run state when no durable execution can: `failed` on start failure, `cancelled` on force stop or when the run never started | A stopped or never-started execution runs no code | api writes these two states only; all others stay with 03 |
| P3 | C5: `submit_policy` does the creation write (`drafted` or `static_rejected`); 03 owns every later transition | C3 has the tool call `validate_policy`, so it knows the first state | As written in 7 F8 |
| P4 | C4: the sim writes a per-job metrics table; 03 stores it at `results/.../<split>/jobs.parquet`; 01 owns the columns | `query_job_metrics` needs job rows; SimResult has only `per_class` | The handler serves table `per_class`; `jobs` returns `METRICS_NOT_AVAILABLE` when the file is absent |
| P5 | C9: add logical names `memory`, `user_pool`, `web_client` | Needed for env vars and IAM; missing in v0 | Passed by env vars |
| P6 | C2: name the approval shapes (`approval` map, ApprovalDecision, kinds `champion` and `budget`, decisions `approve`, `reject`, `cancel`) and the champion record with 03 as its writer | 03 and 04 must agree on them; v0 is silent | Shapes of 3.3 and 3.5 |
| P7 | C7: api raises `budget_usd` on an approved budget decision | v0 does not say who writes it | api writes it in the approve transaction |

## 19 Interface index

| Name | Kind | Owner | One-line signature |
|---|---|---|---|
| O1 createScenario | OWNS | 04 | `POST /scenarios` ScenarioCreateRequest -> 201 ScenarioCreateResponse |
| O2 validateScenario | OWNS | 04 | `POST /scenarios/{scenario_id}/validate` -> 200 ScenarioView |
| O3 listScenarios | OWNS | 04 | `GET /scenarios` -> 200 ScenarioList |
| O4 getScenario | OWNS | 04 | `GET /scenarios/{scenario_id}` -> 200 ScenarioView |
| O5 getLeaderboard | OWNS | 04 | `GET /scenarios/{scenario_id}/leaderboard` (split, run_id) -> 200 Leaderboard |
| O6 createRun | OWNS | 04 | `POST /runs` + Idempotency-Key, RunCreateRequest -> 202 RunView |
| O7 listRuns | OWNS | 04 | `GET /runs` (status, scenario_id) -> 200 RunList |
| O8 getRun | OWNS | 04 | `GET /runs/{run_id}` -> 200 RunView |
| O9 listCandidates | OWNS | 04 | `GET /runs/{run_id}/candidates` (generation) -> 200 CandidateList |
| O10 getCandidate | OWNS | 04 | `GET /runs/{run_id}/candidates/{candidate_id}` -> 200 CandidateDetail |
| O11 approveRun | OWNS | 04 | `POST /runs/{run_id}/approve` ApproveRequest -> 202 RunView |
| O12 cancelRun | OWNS | 04 | `POST /runs/{run_id}/cancel` CancelRequest -> 202 RunView |
| O13 Error | OWNS | 04 | `{error: {code, message, details, request_id}}` with the codes of section 9 |
| O14 runs table | OWNS | 04 | pk, sk, gsi1; ScenarioItem, RunItem |
| O15 candidates table | OWNS | 04 | pk, sk, gsi1; CandidateItem, HoldoutItem, CriticItem, CounterItem |
| O16 ledger table | OWNS | 04 | key run_id; LedgerItem `{tokens_in, tokens_out, usd_est, budget_usd}` |
| O17 idempotency table | OWNS | 04 | key idem_key; IdempotencyItem with TTL `expires_at` |
| O18 data bucket layout | OWNS | 04 | `uploads/`, `scenarios/`, `policies/`, `results/` keys of 3.4 |
| O19 web bucket layout | OWNS | 04 | `index.html`, `config.json`, `assets/` |
| O20 ApprovalDecision | OWNS | 04 | `{run_id, kind, decision, budget_usd, decided_by, decided_at}` as callback result |
| O21 tools entry | OWNS | 04 | `lambda_handler(event, context) -> dict`; `dispatch(tool_name, args) -> dict`; `{ok, error}` envelope |
| O22 Principal | OWNS | 04 | `current_principal(request) -> Principal{sub, username}` |
| N1 Scenario, validate_scenario | NEEDS | 01 | `validate_scenario(doc) -> {ok, errors}` |
| N2 validate_policy | NEEDS | 01 | `validate_policy(source) -> {ok, errors}` |
| N3 rank | NEEDS | 01 | `rank(results, goals) -> [candidate_id]` |
| N4 SimResult | NEEDS | 01 | `{status, scores, violations[], per_class[], sim_seconds}` |
| N5 jobs.parquet | NEEDS | 01, 03 | one row per job at `results/.../<split>/jobs.parquet` |
| N6 run transitions | NEEDS | 03 | writes `status`, `generation_current`, times, `error` on RunItem |
| N7 candidate transitions | NEEDS | 03 | writes later states, `sim_result`, `result_key`, result files |
| N8 approval request | NEEDS | 03 | writes `approval {kind, state, callback_id, requested_at, candidate_id}` |
| N9 orchestrator start | NEEDS | 03 | `Invoke(orchestrator, name=run_id, payload={run_id})` |
| N10 holdout results | NEEDS | 03 | writes HoldoutItem for the top 3 |
| N11 champion | NEEDS | 03 | sets ScenarioItem `champion` after approval |
| N12 cancel handling | NEEDS | 03 | reads `cancel_requested_at`; handles `cancel` and `reject` decisions |
| N13 ledger increments | NEEDS | 02, 03 | `ADD tokens_in, tokens_out, usd_est` on LedgerItem |
| N14 get_scenario schema | NEEDS | 02 | `{run_id} -> {ok, scenario}` |
| N15 get_leaderboard schema | NEEDS | 02 | `{run_id, limit} -> {ok, entries[]}` |
| N16 get_results schema | NEEDS | 02 | `{run_id, generation} -> {ok, results[]}` |
| N17 query_job_metrics schema | NEEDS | 02 | `{run_id, candidate_ids, table, select, group_by, where, limit} -> {ok, columns, rows, truncated}` |
| N18 submit_policy schema | NEEDS | 02 | `{run_id, generation, parent_id, idea, policy_source} -> {ok, candidate_id, state, errors}` |
| N19 memory_search schema | NEEDS | 02 | `{scenario_id, query, top_k} -> {ok, records[]}` |
| N20 memory_write schema | NEEDS | 02 | `{scenario_id, run_id, text} -> {ok}` |
| N21 CriticReport | NEEDS | 02 | `{generation, notes: [{candidate_id, note}]}` |
| N22 Gateway target | NEEDS | 02, 05 | `tools_gateway` invokes `tools` with the tool name in client context |
| N23 Memory resource | NEEDS | 02, 05 | `MEMORY_ID`, namespace prefix |
| N24 Cognito | NEEDS | 05 | user pool, web client, managed login domain |
| N25 Edge and storage settings | NEEDS | 05 | default JWT authorizer, CORS, lifecycle, TTL, SPA fallback |
| N26 Ingest CLI path | NEEDS | 01 | CLI calls createScenario, PUTs, validateScenario |
