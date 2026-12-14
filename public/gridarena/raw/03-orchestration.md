# 03 Orchestration: the search loop and the sandbox

Component: `orchestrator/`. One Lambda durable function runs the multi-generation search loop. This file also designs the sandbox envelope to `sim_microvm`, the `smoke_sim` tool handler, the budget stop, the human approval wait, cancel, idempotent run start, and progress writes.

Names come from CONTRACT v0 (C1 to C10) in `design/plan-review.md`, used exactly. Needed changes are listed in section 18 only.

Opened sources used below (all opened 2026-12-14): [Lambda MicroVMs launch blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/), [Lambda MicroVMs developer guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms.html), [Lambda durable functions developer guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html), [durable functions region expansion](https://aws.amazon.com/about-aws/whats-new/2025/12/lambda-durable-functions-14-additional-regions/), [AWS Durable Execution SDK guide](https://docs.aws.amazon.com/durable-execution/), [aws-durable-execution-sdk-python on GitHub](https://github.com/aws/aws-durable-execution-sdk-python).

## 1 Scope and non-goals

In scope:
- The generation loop as one durable execution: ordered steps, checkpoint content per step, replay behavior.
- Run and candidate state machines with full transition tables. State names are fixed by C5.
- The sandbox envelope: how a SimJob reaches `sim_microvm`, the 120 s timeout, retries with backoff, exit mapping, no network egress. SimResult passes through unchanged; 01 owns its fields.
- New-candidate check order: `validate_policy` first, then the queue, then the sandbox.
- K candidates in parallel and the limit on parallel sandboxes.
- The `smoke_sim` tool handler on the smoke slice (C6 assigns this handler to 03).
- Holdout scoring of the top 3 valid candidates after the last generation (C2).
- The budget stop: read the ledger (C7) before each Runtime call and move the run to `waiting_approval` at the limit.
- The approval wait and its callback: champion promotion, budget raise, cancel, and cleanup.
- Idempotent run start and duplicate start behavior.
- Progress writes so a page polling every 3 s can render.

Non-goals (owner in brackets): SimJob, SimResult, Scenario, `rank`, `validate_policy` internals [01]; prompts, Runtime entry internals, tool schemas, CandidateDraft, CriticReport [02]; API routes and all tool handlers except `smoke_sim` [04]; physical names, IAM, image build pipeline [05]. The durable plus MicroVM preview extension is not on the MVP path; the durable function calls the MicroVM API directly from a step.

## 2 Decisions

D1 One durable execution per run. Options: one execution per run, one per generation, Step Functions. Pick: one per run. Checkpoints give resume, waits cost nothing, approval state stays in one place. idea-a avoids Step Functions on purpose.

D2 K parallel candidates via the SDK map operation. Options: map, child contexts, K separate executions. Pick: map. It is built for collections with per-item failure isolation ([SDK guide](https://docs.aws.amazon.com/durable-execution/)). Concurrency is capped by MAX_PARALLEL_SANDBOXES.

D3 Sandbox call is a plain HTTPS POST from a durable step to the MicroVM endpoint. The preview durable plus MicroVM extension is not used (idea-a section 7 lists it as developer preview). Fallback already chosen there: call the MicroVM API by hand.

D4 A fresh MicroVM per candidate attempt, terminated right after. Options: fresh per attempt, warm pool. Pick: fresh. Untrusted code must not share state across candidates. Snapshot resume keeps launch near-instant ([MicroVM blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)).

D5 Timeout enforced by the orchestrator wall clock at 120 s, then terminate. The sim server also self-limits at 110 s so it can return a clean error first. default: 120 s wall, 110 s server; change if the search slice needs longer sims.

D6 Progress lives on the run item and candidate items in DynamoDB. The page polls `GET /runs/{id}` every 3 s (idea-a shortcut). No WebSockets in the MVP.

D7 Sandbox retries only for envelope failures (launch failure, connection error, 5xx, no response). A returned SimResult is final in all statuses, including timeout. idea-a: a candidate that times out scores as timeout, never as zero.

D8 The budget check guards model spend only. The ledger (C7) is the only live cost source because Claude API tokens never appear on the AWS bill (plan-review point 5). Sim AWS cost is bounded separately: k x G x 120 s of MicroVM time per run.

D9 Approval uses the SDK callback primitive. The SDK README names `wait_for_callback` ([GitHub](https://github.com/aws/aws-durable-execution-sdk-python)). The callback token is written to the run item so the API can answer. default wait: 7 days; change if demo runs sit open longer. Durable executions may run up to one year ([durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)).

D10 Champion gate is mandatory. Every run that finishes holdout scoring waits for a champion decision. Approve promotes a champion, reject closes the run without one. This keeps one code path and matches the "human-approved champion" output in idea-a section 2.

D11 Candidate ids are deterministic: `cand_` plus a ULID derived from (run seed, generation, index). Replays and retries reproduce the same ids, and conditional puts make registration idempotent. Format stays within C1.

D12 All side effects live inside named steps. The SDK checkpoints a finished step and returns its stored result on replay instead of re-running it ([durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)). No wall clock and no unseeded random outside steps.

## 3 Interfaces this component OWNS

### OWN-1 RunStartEvent. Input event of the durable execution, written by the API function when it starts the run.

```json
{
  "type": "object",
  "required": ["run_id", "scenario_id", "idempotency_key", "config"],
  "properties": {
    "run_id": {"type": "string", "pattern": "^run_"},
    "scenario_id": {"type": "string", "pattern": "^scn_"},
    "idempotency_key": {"type": "string"},
    "config": {"type": "object", "required": ["generations", "k", "seed", "budget_usd"],
      "properties": {
        "generations": {"type": "integer", "minimum": 1, "maximum": 5},
        "k": {"type": "integer", "minimum": 1, "maximum": 6},
        "seed": {"type": "integer"}, "budget_usd": {"type": "number", "exclusiveMinimum": 0}}}}
}
```

Example:

```json
{"run_id": "run_01JZK4Q8", "scenario_id": "scn_01JZK3A1", "idempotency_key": "web-9f2c", "config": {"generations": 2, "k": 4, "seed": 42, "budget_usd": 5.0}}
```

### OWN-2 RunOutcome. Final return value of the execution, mirrored onto the run item.

```json
{
  "type": "object",
  "required": ["run_id", "final_state", "generations_completed", "candidates_total", "valid_total"],
  "properties": {
    "run_id": {"type": "string"},
    "final_state": {"enum": ["succeeded", "cancelled", "failed", "budget_stopped"]},
    "champion_id": {"type": ["string", "null"]},
    "generations_completed": {"type": "integer"},
    "candidates_total": {"type": "integer"}, "valid_total": {"type": "integer"}
  }
}
```

Example:

```json
{"run_id": "run_01JZK4Q8", "final_state": "succeeded", "champion_id": "cand_01JZK71X", "generations_completed": 2, "candidates_total": 8, "valid_total": 5}
```

### OWN-3 RunItem. Item in table `runs` (C9). Read by 04 for the status pages.

```json
{
  "type": "object",
  "required": ["run_id", "scenario_id", "state", "generation", "phase", "config", "progress", "live_microvms", "smoke_count", "created_at", "updated_at"],
  "properties": {
    "run_id": {"type": "string"}, "scenario_id": {"type": "string"},
    "state": {"enum": ["queued", "running", "waiting_approval", "succeeded", "cancelled", "failed", "budget_stopped"]},
    "generation": {"type": "integer"},
    "phase": {"enum": ["starting", "propose", "sim", "critique", "holdout", "awaiting_approval", "done"]},
    "reason": {"type": ["string", "null"], "enum": ["budget", "champion", null]},
    "config": {"type": "object"}, "champion_id": {"type": ["string", "null"]},
    "approval": {"type": ["object", "null"], "properties": {"scope": {"enum": ["budget", "champion"]}, "callback_id": {"type": "string"}, "proposed_champion_id": {"type": ["string", "null"]}, "opened_at": {"type": "string"}}},
    "progress": {"type": "object"},
    "live_microvms": {"type": "array", "items": {"type": "string"}},
    "smoke_count": {"type": "integer"}, "error": {"type": ["string", "null"]},
    "created_at": {"type": "string"}, "updated_at": {"type": "string"}
  }
}
```

Example:

```json
{"run_id": "run_01JZK4Q8", "scenario_id": "scn_01JZK3A1", "state": "running", "generation": 1, "phase": "sim", "reason": null, "config": {"generations": 2, "k": 4, "seed": 42, "budget_usd": 5.0}, "champion_id": null, "approval": null, "progress": {"candidates": {"cand_01JZK6A0": "valid", "cand_01JZK6A1": "running"}, "spend_usd_est": 1.42}, "live_microvms": ["mvm-7f3a"], "smoke_count": 3, "error": null, "created_at": "2026-12-14T14:00:00Z", "updated_at": "2026-12-14T14:11:03Z"}
```

### OWN-4 CandidateItem. Item in table `candidates` (C9). SimResult is stored opaquely; 01 owns its fields (C4).

```json
{
  "type": "object",
  "required": ["candidate_id", "run_id", "generation", "state", "created_at", "updated_at"],
  "properties": {
    "candidate_id": {"type": "string"}, "run_id": {"type": "string"},
    "generation": {"type": "integer"}, "parent_id": {"type": ["string", "null"]},
    "idea": {"type": "string"},
    "state": {"enum": ["drafted", "static_rejected", "queued", "running", "valid", "invalid", "timeout", "error"]},
    "validation": {"type": "object", "properties": {"ok": {"type": "boolean"}, "errors": {"type": "array", "items": {"type": "string"}}}},
    "sim": {"type": "object", "properties": {"search": {"type": "object"}, "holdout": {"type": "object"}}},
    "rank": {"type": ["integer", "null"]}, "critic_note": {"type": ["string", "null"]},
    "microvm_id": {"type": ["string", "null"]}, "attempts": {"type": "integer"},
    "error": {"type": ["string", "null"]},
    "created_at": {"type": "string"}, "updated_at": {"type": "string"}
  }
}
```

Example:

```json
{"candidate_id": "cand_01JZK6A0", "run_id": "run_01JZK4Q8", "generation": 0, "parent_id": null, "idea": "topology-aware best-fit with aging", "state": "valid", "validation": {"ok": true, "errors": []}, "sim": {"search": {"status": "valid", "scores": {"gpu_util": 0.71}}, "holdout": null}, "rank": null, "critic_note": null, "microvm_id": null, "attempts": 1, "error": null, "created_at": "2026-12-14T14:02:11Z", "updated_at": "2026-12-14T14:03:40Z"}
```

### OWN-5 SandboxEnvelope. One POST to the MicroVM endpoint runs one candidate. Response 200 body is the SimResult, passed through byte-identical.

Request: `POST {microvm_endpoint}/run` with header `X-aws-proxy-auth: <short-lived token>` (token flow named in the [MicroVM blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/); per-endpoint JWE auth in the [guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms.html)).

```json
{
  "type": "object",
  "required": ["sim_job", "scenario", "limits"],
  "properties": {
    "sim_job": {"type": "object", "comment": "SimJob from C4: scenario_id, split, policy_source, seed"},
    "scenario": {"type": "object", "comment": "Scenario from C4: cluster, slices, goals"},
    "limits": {"type": "object", "required": ["wall_s"], "properties": {"wall_s": {"type": "integer"}}}}
}
```

Example:

```json
{"sim_job": {"scenario_id": "scn_01JZK3A1", "split": "search", "policy_source": "def schedule(state):\n    return []\n", "seed": 42}, "scenario": {"scenario_id": "scn_01JZK3A1", "cluster": {"nodes": 4}, "slices": {"search": {"jobs": []}, "smoke": {"jobs": []}, "holdout": {"jobs": []}}, "goals": {"objective": "gpu_util", "constraints": [{"metric": "wait_p99_s", "op": "<", "value": 1800}]}}, "limits": {"wall_s": 110}}
```

Exit mapping (condition to SimResult.status): 200 with body: passthrough. No response in 120 s: `timeout`, constructed with empty scores. Connection error, 5xx, or dead MicroVM after retries: `error`, constructed with empty scores. Payload over MAX_SLICE_BYTES: `error`, no launch happens.

### OWN-6 ApprovalCallback. Payload the API function sends into the waiting execution.

```json
{
  "type": "object",
  "required": ["action", "scope"],
  "properties": {
    "action": {"enum": ["approve", "reject"]}, "scope": {"enum": ["budget", "champion"]},
    "new_budget_usd": {"type": "number"}, "champion_id": {"type": "string"}
  }
}
```

Example:

```json
{"action": "approve", "scope": "champion", "champion_id": "cand_01JZK71X"}
```

Rules: scope budget requires new_budget_usd on approve. scope champion: omitted champion_id means the proposed one.

### OWN-7 smoke_sim handler. Lambda handler behind `tools_gateway` (C6); packaged by 05, code lives in `orchestrator/app/smoke.py`.

Signature: `def handler(event: SmokeSimEvent, context) -> dict`

```json
{
  "type": "object",
  "required": ["run_id", "scenario_id", "policy_source"],
  "properties": {
    "run_id": {"type": "string"}, "scenario_id": {"type": "string"},
    "policy_source": {"type": "string", "maxLength": 20480}, "seed": {"type": "integer"}
  }
}
```

Example input:

```json
{"run_id": "run_01JZK4Q8", "scenario_id": "scn_01JZK3A1", "policy_source": "def schedule(state):\n    return []\n", "seed": 7}
```

Output: the SimResult unchanged, or `{"ok": false, "errors": ["..."]}` when validation fails, or `{"error": "smoke_limit_reached"}` over the per-run cap.

## 4 Interfaces it NEEDS

1. SimJob, SimResult, Scenario, Cluster, owner 01, C4. Used in the envelope and stored on items; never redefined here.
2. `validate_policy(source) -> {ok: bool, errors: [str]}`, owner 01, C3. Imported from the sim package; called in the register step and in the smoke handler.
3. `rank(results, goals) -> [candidate_id]`, owner 01, C4. Used for the holdout pick and the champion proposal.
4. Runtime entries `propose` and `critique` plus CandidateDraft and CriticReport, owner 02, C2. This design sends `propose {scenario_id, generation, k, seed, leaderboard_summary}` and `critique {run_id, generation, results_summary}`; exact fields are 02's.
5. `smoke_sim` tool input schema, owner 02, C6. Must carry run_id; see section 18 change 2.
6. Ledger item with C7 fields `tokens_in, tokens_out, usd_est, budget_usd`, table key owner 04, counting rules owner 02. Read-only here.
7. API integration, owner 04: start the execution on POST /runs, send ApprovalCallback on POST /runs/{id}/approve, stop the execution on POST /runs/{id}/cancel, terminate leftover MicroVMs on cancel (section 18 change 3), serve GET reads from the runs and candidates items.
8. Physical names and wiring, owner 05, C9: tables runs/candidates/ledger/idempotency, bucket data, functions api/tools/orchestrator, `sim_microvm` image ARN, agents Runtime endpoint, env vars from section 8.
9. The orchestrator principal credential, owner 05, C8: the durable function role, SigV4 caller identity to the agents Runtime per plan-review point 4.

## 5 Files and folders

```
orchestrator/
  app/
    handler.py      durable entry (@durable_execution), the generation loop
    steps.py        named steps: budget_check, propose, register, sim map, critique, holdout, approvals
    sandbox.py      MicroVM envelope client: launch, POST /run, timeout, retries, terminate
    state.py        RunItem and CandidateItem writes, transition guard, Store protocol
    ledger.py       ledger read and budget verdict
    progress.py     progress blob writer
    smoke.py        smoke_sim tool handler (OWN-7)
    config.py       env var loading
  tests/
    fake_runtime.py     canned propose and critique responses from fixtures
    fake_sim_server.py  runs the sim server (01 package) as a localhost subprocess
    fixtures/           scenario.json, propose_g0.json, critique_g0.json, sim results
    test_states.py  test_sandbox.py  test_loop.py  test_replay.py
    test_budget.py  test_smoke.py  test_approval_cancel.py
```

The smoke handler is deployed inside the `tools` function package (default; change if 05 wants it isolated for cold starts).

## 6 Data and state

Stores: items in tables `runs`, `candidates`, `ledger`, `idempotency` (C9). CriticReports go to bucket `data` at `runs/{run_id}/g{generation}_critique.json`; the run item holds the key. default: reports in S3, short per-candidate critic_note on the candidate item; change if reports stay under 100 KB.

Candidate ids: `cand_` plus ULID from (seed, generation, index) (D11). All item writes are conditional puts or guarded updates inside steps, so replayed steps are no-ops.

Candidate transitions (C5 names; every write is a single item update):

| from | to | trigger | write |
|---|---|---|---|
| none | drafted | propose step returned draft at index i | put item: ids, generation, idea, parent_id, state |
| drafted | static_rejected | validate_policy ok=false | state, validation.errors |
| drafted | queued | validate_policy ok=true | state, validation.ok |
| queued | running | MicroVM launched, POST /run sent | state, microvm_id, attempts+1, id added to runs.live_microvms |
| running | valid | SimResult.status valid | state, sim.search, microvm removed from live list |
| running | invalid | SimResult.status invalid | state, sim.search, microvm removed |
| running | timeout | no response in 120 s after retries | state, constructed timeout SimResult, microvm removed |
| running | error | launch or 5xx failure after retries | state, error detail, microvm removed |
| valid | valid | holdout sim done (no state change; C5 has no holdout state) | sim.holdout, rank |

Terminal candidate states: static_rejected, valid, invalid, timeout, error.

Run transitions (C5 names):

| from | to | trigger | write |
|---|---|---|---|
| none | queued | start accepted, idempotency put succeeded | put RunItem: state, config, created_at |
| queued | running | durable handler first step runs | state, started_at |
| running | waiting_approval | budget check failed, or holdout scored | state, reason (budget or champion), approval object, phase awaiting_approval |
| waiting_approval | running | ApprovalCallback approve scope=budget | state, config.budget_usd raised, approval cleared |
| waiting_approval | budget_stopped | reject scope=budget, or approval timeout | state, phase done |
| waiting_approval | succeeded | approve or reject scope=champion | state, champion_id (proposed, override, or null), phase done |
| running | failed | step failure after retries, cleanup done | state, error, phase done |
| queued | cancelled | POST /cancel before first step | state (written by 04 after stop) |
| running | cancelled | POST /cancel stops the execution | state (written by 04), cleanup per section 10 |
| waiting_approval | cancelled | POST /cancel while waiting | state (written by 04) |

A stopped execution cannot write, so the cancel rows are written by the API cancel handler (04). A failed run still runs its own cleanup step first, see section 10.

## 7 Flows

### Flow A: the generation loop (one durable execution)

| step name | does | checkpointed result |
|---|---|---|
| init | read RunStartEvent, mark run running, seed RNG | run state write |
| budget_check_g{g} | read ledger; if usd_est >= budget_usd open approval wait scope=budget | ledger snapshot, verdict |
| propose_g{g} | Runtime call propose (02 entry) | K CandidateDrafts |
| register_g{g} | validate_policy per draft, write candidate items | candidate ids and states |
| sim_g{g} | map over queued candidates, concurrency min(k, MAX_PARALLEL_SANDBOXES), Flow B per item | one SimResult per candidate |
| budget_check_critique_g{g} | same ledger read before the critique call | verdict |
| critique_g{g} | Runtime call critique, search-slice results only | CriticReport, saved to bucket `data` |
| holdout_pick | rank valid candidates via 01, take top 3 (section 18 change 1) | picked ids |
| holdout_sim | map over picked ids, Flow B with split=holdout | SimResult each, written to sim.holdout |
| propose_champion | rank over holdout results, open approval wait scope=champion | proposed id, callback id |
| final | write RunOutcome, phase done | outcome |

Why a replay never repeats work: every model call and every sandbox run is inside a named step. A completed step is checkpointed and replay returns its stored result ([durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)). Steps offer at-least-once or at-most-once semantics ([SDK guide](https://docs.aws.amazon.com/durable-execution/)); all steps here use at-least-once with idempotent bodies: deterministic seeded sim, conditional puts, seeded candidate ids.

### Flow B: one candidate in the sandbox

1. Launch: `aws lambda-microvms run-microvm --image-identifier <SIM_IMAGE_ARN> --execution-role-arn <role> --idle-policy '{"maxIdleDurationSeconds":130}'` (command shape from the [MicroVM blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)). Returns the endpoint URL and MicroVM id. Write candidate running and add the id to runs.live_microvms.
2. POST `{endpoint}/run` with `X-aws-proxy-auth` and the SandboxEnvelope body. Client read timeout 125 s, orchestrator wall limit 120 s (D5).
3. Map the outcome per OWN-5 exit mapping. Retries: up to SIM_MAX_RETRIES=2, backoff 5 s then 30 s, each attempt on a fresh MicroVM. defaults; change if launch latency makes the first backoff useless.
4. Terminate the MicroVM after each attempt (the [guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms.html) says terminate releases resources). Best effort; a leftover suspends at its idle window and dies at the 8 h total runtime cap (blog).
5. No network egress: inputs arrive in the POST body only, no S3 and no internet at runtime (plan-review point 6). Egress is configurable per the [guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms.html); the exact disable knob is UNVERIFIED row 4. Belt: validate_policy bans I/O imports (01, C3).

Timeout versus crash: the 120 s wall produces status `timeout` and nothing else does. Every other failure shape produces `error` after retries. A timeout is a result, not a retry trigger beyond the envelope retries in step 3.

### Flow C: smoke_sim

1. Event OWN-7 arrives from the Gateway (only the coder principal may call, Cedar by 02 and 05).
2. `validate_policy(policy_source)`; on failure return `{ok: false, errors}`.
3. Read run item; if smoke_count >= SMOKE_MAX_PER_RUN return `{error: "smoke_limit_reached"}`. Else increment smoke_count.
4. Load the scenario (bucket layout owned by 04), build the envelope with SimJob split=smoke, run Flow B with the same 120 s cap.
5. Return the SimResult unchanged.

### Flow D: approval wait and cancel

Open: the step writes the approval object (scope, callback_id, proposed_champion_id) to the run item, then calls `wait_for_callback` (name from the [SDK README](https://github.com/aws/aws-durable-execution-sdk-python); exact signature UNVERIFIED row 3). The execution suspends and waits cost no compute ([durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)). Timeout APPROVAL_WAIT_DAYS=7; a timeout acts as reject.

Wake: POST /runs/{id}/approve (04) reads approval.callback_id and sends the ApprovalCallback payload, which becomes the step result. budget approve resumes the loop with the raised budget; budget reject ends in budget_stopped. champion approve promotes the override or proposed id and ends succeeded; champion reject ends succeeded with champion_id null.

Cancel: POST /cancel (04) stops the execution (stop API UNVERIFIED row 2), writes state cancelled, then terminates every id in runs.live_microvms (section 18 change 3). Backstops for a missed MicroVM: idle suspend at 130 s and the 8 h cap (blog).

### Flow E: idempotent start

1. API (04) generates run_id as `run_` plus ULID and puts the idempotency item `{key, run_id}` with a not-exists condition. If the key exists, return the stored run_id and start nothing.
2. API puts the RunItem state=queued and starts the durable execution with execution name = run_id and the RunStartEvent payload. Start API name UNVERIFIED row 1.
3. If the start call throws, mark the run failed with error `start_execution_failed`. The idempotency item stays, so a caller retry returns the same run_id and sees the failure instead of starting twice.

Same start request twice: one run item, one execution, same run_id in both responses. A duplicate start with the same execution name relies on service dedup, UNVERIFIED row 1; the table guard already prevents a second start from this path.

## 8 Config and env vars

| name | type | default | set by |
|---|---|---|---|
| SIM_IMAGE_ARN | string | none, required | CDK (05) |
| SIM_WALL_TIMEOUT_S | int | 120 | CDK |
| SIM_SERVER_SOFT_TIMEOUT_S | int | 110 | CDK |
| SIM_MAX_RETRIES | int | 2 | CDK |
| SIM_RETRY_BACKOFF_S | string | "5,30" | CDK |
| MAX_PARALLEL_SANDBOXES | int | 6; change if the account quota is lower | CDK |
| APPROVAL_WAIT_DAYS | int | 7 | CDK |
| SMOKE_MAX_PER_RUN | int | 10 | CDK |
| MAX_SLICE_BYTES | int | 33554432 | CDK |
| TABLE_RUNS / TABLE_CANDIDATES / TABLE_LEDGER | string | physical names | CDK (05) |
| BUCKET_DATA | string | physical name | CDK (05) |
| AGENTS_RUNTIME_ENDPOINT | string | none, required | CDK (05) |
| STORE_MODE / SANDBOX_MODE / RUNTIME_MODE | string | memory/dynamodb, local/microvm, fake/agentcore; cloud defaults are the second of each pair | local env |
| LOG_LEVEL | string | INFO | CDK |

Region is us-west-2 by deploy decision; MicroVMs and durable functions both include it ([blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/), [What's New](https://aws.amazon.com/about-aws/whats-new/2025/12/lambda-durable-functions-14-additional-regions/)).

## 9 Error model

| code | meaning | surfaced where |
|---|---|---|
| validation_failed | validate_policy returned ok=false | candidate static_rejected; smoke returns {ok: false, errors} |
| envelope_launch_failed | run-microvm failed after retries | candidate error |
| envelope_timeout | 120 s wall hit after retries | candidate timeout |
| envelope_crashed | 5xx or connection failure after retries | candidate error |
| payload_too_large | envelope over MAX_SLICE_BYTES | candidate error, no launch |
| smoke_limit_reached | smoke_count over cap | smoke_sim error object |
| budget_exceeded | ledger usd_est >= budget_usd | run waiting_approval reason=budget |
| approval_rejected | human rejected | run budget_stopped, or succeeded without champion |
| approval_timeout | no answer in APPROVAL_WAIT_DAYS | treated as reject |
| runtime_call_failed | propose or critique failed after retries | run failed |
| start_execution_failed | durable start call threw | run failed |
| cancel_requested | POST /cancel | run cancelled |

## 10 Failure handling and limits

Replay rules (D12): side effects only inside named steps, no wall clock or unseeded random in handler code, step names never renamed once deployed. default: deploy only with zero active runs; change if executions become long-lived.

Step retry policy: propose and critique get 2 SDK retries with backoff 10 s then 60 s, only on throttling or 5xx. Provider 429 handling lives in 02's provider layer; a persistent 429 surfaces here as throttling and retries once before failing the run. Sim steps use no SDK retry; Flow B manages attempts so each attempt gets a fresh MicroVM and the checkpoint is the final SimResult.

Crash mid-step: the step re-runs on replay. A sim re-run launches a fresh MicroVM with the same seed; the sim is deterministic (idea-a) and item writes are conditional, so no duplicate effects. A model call can repeat only if the crash lands inside that one step; bounded to one call per crash.

Orphaned MicroVMs: live_microvms is written inside steps, so a crash can lose an id. Backstops: idle suspend at 130 s and the 8 h total runtime cap ([blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)). default: rely on the backstops; add sweeper task 03-T8 if costs show orphans.

Limits: generations at most 5, k at most 6, MAX_PARALLEL_SANDBOXES 6, sim wall 120 s, approval 7 days. Worst run compute: 5 x (1 propose + 6 parallel sims of 120 s + 1 critique) + 3 holdout sims, under one hour plus approval waits. The one-year execution ceiling ([durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html)) is never approached.

MicroVM shape: 1 vCPU and 2 GB per candidate per idea-a section 9. The image must be ARM64; MicroVMs launch on ARM64 with up to 16 vCPU, 32 GB memory, 32 GB disk ([blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)).

## 11 Security

- Untrusted policy code runs only inside `sim_microvm`: Firecracker VM-level isolation, no shared kernel ([blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)). Never in the orchestrator or tools functions.
- The sandbox has no network egress (Flow B step 5). Inputs arrive in the POST body. The MicroVM execution role has no data-plane permissions (default; change if the image build needs one).
- Envelope auth: per-endpoint JWE ([guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms.html)) with a short-lived token in `X-aws-proxy-auth` per POST ([blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/)).
- The orchestrator never sees the model API key (C10). Model calls happen inside the agents Runtime.
- The orchestrator principal is distinct from the three agent principals (C8) and holds only section 12 permissions.
- No free text reaches a prompt from this component (plan-review point 6). Goals are structured (C4).

## 12 AWS permissions needed (action by logical resource name from C9)

| principal | resource (C9) | actions (logical) | note |
|---|---|---|---|
| orchestrator | sim_microvm | run MicroVM, terminate MicroVM, suspend MicroVM | exact action names UNVERIFIED row 6 |
| orchestrator | runs, candidates tables | GetItem, PutItem, UpdateItem with conditions | |
| orchestrator | ledger table | GetItem only | C7 |
| orchestrator | data bucket | PutObject, GetObject under runs/* | critique reports |
| orchestrator | agents runtime | invoke entries propose and critique | API name UNVERIFIED row 8; SigV4 from the role |
| api (04) | orchestrator function | start execution, send callback, stop execution | names UNVERIFIED rows 1 and 2 |
| api (04) | idempotency, runs tables | conditional PutItem, GetItem | Flow E |
| tools (smoke handler) | sim_microvm | same sandbox set as orchestrator | Flow C |
| tools (smoke handler) | data bucket | GetObject under scenarios/* | scenario load; layout owned by 04 |
| tools (smoke handler) | runs table | UpdateItem smoke_count | Flow C |

## 13 Local run without AWS

- Durable execution locally: `aws-durable-execution-sdk-python-testing` provides the local runner and pytest helpers ([GitHub](https://github.com/aws/aws-durable-execution-sdk-python)).
- STORE_MODE=memory: state.py Store backed by dicts, same transition guard. Env switches change client construction only, never step logic.
- SANDBOX_MODE=local: sandbox.py starts the sim server (01 package) as a localhost subprocess and posts the same envelope with the same 120 s wall. Dev only; policies are the builder's own.
- RUNTIME_MODE=fake: propose and critique steps read canned responses from tests/fixtures.
- Crash test: force an exception between steps, resume with the same store, fixture counters prove no step re-ran (test_replay.py).

## 14 Test plan

| test file | covers | key asserts |
|---|---|---|
| test_states.py | every transition row in section 6 | legal trigger writes expected fields; illegal transitions rejected by the guard |
| test_sandbox.py | Flow B against a fake HTTP sim server | 200 passthrough byte-identical; slow reply gives timeout plus terminate; 5xx twice gives error after 2 fresh launches; launch failure retries then error |
| test_loop.py | two-generation run, k=2, fake Runtime, subprocess sim | candidates written, final states per fixture, critique called once per generation, holdout scored for the picked top candidates, run ends succeeded after champion approve |
| test_replay.py | crash after generation 0 sims, then resume | propose_g0 and sim_g0 not re-executed (fixture counters stay 1), run completes |
| test_budget.py | ledger at the limit | run waits; approve with new budget resumes; reject ends budget_stopped |
| test_smoke.py | Flow C | validation failure returns ok:false; valid policy returns smoke-slice SimResult; 11th call returns smoke_limit_reached |
| test_approval_cancel.py | Flow D and Flow E | callback payload drives each branch; cancel writes cancelled and terminates live_microvms; same idempotency key twice yields one execution |

## 15 Build tasks

| id | depends_on | files | done command | expected output | MVP |
|---|---|---|---|---|---|
| 03-T1 | none | state.py, test_states.py | `pytest orchestrator/tests/test_states.py -q` | all pass | MVP |
| 03-T2 | none | sandbox.py, fake_sim_server.py, test_sandbox.py | `pytest orchestrator/tests/test_sandbox.py -q` | all pass | MVP |
| 03-T3 | 03-T1, 03-T2, sim package importable (01) | handler.py, steps.py, ledger.py, progress.py, fake_runtime.py, fixtures, test_loop.py | `pytest orchestrator/tests/test_loop.py -q` | all pass; two-generation local run completes | MVP |
| 03-T4 | 03-T3 | test_replay.py | `pytest orchestrator/tests/test_replay.py -q` | all pass; no step re-ran after crash | MVP |
| 03-T5 | 03-T2, validate_policy (01) | smoke.py, test_smoke.py | `pytest orchestrator/tests/test_smoke.py -q` | all pass | MVP |
| 03-T6 | 03-T3 | ledger.py budget check, steps.py wait branch, test_budget.py | `pytest orchestrator/tests/test_budget.py -q` | all pass | MVP |
| 03-T7 | 03-T6 | approval wait, cancel cleanup, start hardening, test_approval_cancel.py | `pytest orchestrator/tests/test_approval_cancel.py -q` | all pass | later (week 5 HITL) |
| 03-T8 | 03-T7 | sweeper for orphaned MicroVMs, test_sweeper.py | `pytest orchestrator/tests/test_sweeper.py -q` | all pass | later |

Steps per task: T1 writes the two item models, the guard, the in-memory store. T2 writes the envelope client and the fake server harness. T3 wires the durable handler, the step set, and the fakes, and lands start_run with the idempotency flow. T4 adds the crash harness. T5 adds the smoke handler. T6 adds the ledger read and the budget branch. T7 adds the callback wait, the cancel contract with 04, and the duplicate-start test. T8 lists MicroVMs by tag and terminates leftovers.

## 16 Versions to pin

All rows are UNVERIFIED until build time; check the named page once and pin.

- Python 3.13: durable functions support Python 3.13 and 3.14 ([What's New](https://aws.amazon.com/about-aws/whats-new/2025/12/lambda-durable-functions-14-additional-regions/)).
- aws-durable-execution-sdk-python and its testing package: same 3.x line, pin from PyPI at build ([GitHub](https://github.com/aws/aws-durable-execution-sdk-python)).
- boto3 and botocore: first release carrying lambda-microvms and durable execution APIs; check the boto3 changelog.
- httpx 0.28.x for the envelope client (default; change if the repo standardizes on requests).
- pytest 8.x.
- sim package from 01, local path dependency.

## 17 UNVERIFIED

| row | what to check | how to check | fallback if wrong |
|---|---|---|---|
| 1 | durable execution start API name and execution-name dedup | "Invoking durable functions" page linked from the [durable guide](https://docs.aws.amazon.com/lambda/latest/dg/durable-functions.html); boto3 Lambda docs | idempotency table already prevents duplicate starts; rely on it |
| 2 | callback-send and stop-execution API names (used by 04) | same docs | 04 takes the names from the SDK guide callbacks chapter; this design needs only send-payload and stop |
| 3 | `wait_for_callback` Python signature (token access, timeout) | SDK Python docs callbacks chapter | match the README pattern and adjust in 03-T7 |
| 4 | exact config that disables MicroVM egress | MicroVMs guide Networking chapter (microvms-networking) | image with no DNS or routes, plus the validate_policy import ban |
| 5 | programmatic generation of the X-aws-proxy-auth token | MicroVMs guide security chapter (microvms-security) | call the CLI token command in a subprocess at first, replace later |
| 6 | MicroVM IAM action names and ARN formats | microvms-security page and the IAM service authorization reference | lambda-microvms wildcard scoped to the image ARN, tighten after |
| 7 | terminate API spelling (assumed terminate-microvm) | MicroVMs guide "Running MicroVMs" chapter (microvms-launching) | suspend plus idle expiry; cost capped by the 8 h limit |
| 8 | agents Runtime invoke API and how entries propose and critique are addressed | 02's design and the AgentCore Runtime docs | one entry with a mode field; C2 names kept in payloads |
| 9 | MicroVM concurrency quota for the account | Service Quotas console or CLI at deploy | MAX_PARALLEL_SANDBOXES stays 6; lower it if launches throttle |
| 10 | MicroVM POST body size limit | MicroVMs guide; not stated on the opened pages | MAX_SLICE_BYTES client cap at 32 MB; split scenarios smaller if hit |

## 18 Proposed contract changes

1. C2 "top 3 valid candidates" becomes "top min(3, number of valid candidates)". Reason: a run can finish with fewer than 3 valid candidates and the holdout step must not block.
2. C6 `smoke_sim` input adds `run_id` beside scenario_id, policy_source, seed. Reason: the per-run smoke cap and progress attribution need it; 02 owns the schema.
3. Cancel cleanup duty for 04: on POST /runs/{id}/cancel, after stopping the execution, terminate every MicroVM id in runs.live_microvms. Reason: a stopped execution cannot run cleanup code; without this, sandboxes leak until idle suspension.

## 19 Interface index

| name | kind | owner | one-line signature |
|---|---|---|---|
| RunStartEvent | OWNS | 03 | execution input {run_id, scenario_id, idempotency_key, config{generations, k, seed, budget_usd}} |
| RunOutcome | OWNS | 03 | execution result {run_id, final_state, champion_id, counts} |
| RunItem | OWNS | 03 | runs table item {run_id, state, generation, phase, approval, progress, live_microvms, ...} |
| CandidateItem | OWNS | 03 | candidates table item {candidate_id, state, validation, sim{search, holdout}, ...} |
| SandboxEnvelope | OWNS | 03 | POST {endpoint}/run {sim_job, scenario, limits} -> SimResult |
| ApprovalCallback | OWNS | 03 | {action: approve or reject, scope: budget or champion, new_budget_usd, champion_id} |
| smoke_sim handler | OWNS | 03 | handler({run_id, scenario_id, policy_source, seed}) -> SimResult or error object |
| SimJob, SimResult, Scenario, Cluster | NEEDS | 01 (C4) | Judge I/O schemas, used and stored unchanged |
| validate_policy | NEEDS | 01 (C3) | validate_policy(source) -> {ok, errors} |
| rank | NEEDS | 01 (C4) | rank(results, goals) -> [candidate_id] |
| propose and critique entries | NEEDS | 02 (C2) | Runtime calls returning K CandidateDrafts and one CriticReport |
| smoke_sim tool schema | NEEDS | 02 (C6) | tool input including run_id (change 2) |
| Ledger item | NEEDS | 04 key, 02 counting (C7) | {tokens_in, tokens_out, usd_est, budget_usd} |
| API integration | NEEDS | 04 | start, approve callback, cancel, GET reads, scenario storage layout |
| Physical names and wiring | NEEDS | 05 (C9) | tables, bucket, functions, sim_microvm image, Runtime endpoint, env vars |
| orchestrator principal | NEEDS | 05 (C8) | durable function role, SigV4 to the agents Runtime |
