# GridArena design: top file

Date: 2026-12-14. Written by the integrator from `plan-review.md` (CONTRACT v0), `round1-check.md`, `fixture-check.md` and the five component files `01-judge.md`, `02-agents.md`, `03-orchestration.md`, `04-webapp.md`, `05-infra.md`. This file is the only one the integrator wrote. The five files are unchanged.

NEEDS: 74, matched: 74, conflicts: 55, ruled: 55

How to read that line: the five files list 74 NEEDS rows (01: 8, 02: 14, 03: 9, 04: 26, 05: 17). "Matched" means same owner and same shape. 25 rows matched as written. 49 rows had a different shape, a missing owner or a second owner; each of those is covered by a row of the conflict table (section 4), and all 55 conflict rows carry a ruling. After the rulings every NEEDS row has one owner and one shape.

## 1 How to read this folder

1. `DESIGN.md` is the top file. It wins over the five component files on every conflict. CONTRACT v0 in `plan-review.md` is replaced by CONTRACT v1 in section 2.
2. The five files hold the detail: full schemas, examples, flows, tests. This file does not repeat them. It links to their sections.
3. Before you use a schema, an example, a path or an env var name from a component file, look that file up in section 5.3. Every place where a component file is stale is listed there with the final shape. Final shapes that differ from both source files are written out in section 5.1.
4. Build in the order of section 7. Each task names its files, its done command and its expected output. Do not start a task before the tasks in its `depends_on` are done.
5. "RULED BY INTEGRATOR" marks a gap that no file settled. "default: X; change if Y" marks a choice that may be changed later without asking. There are no open questions in this file.
6. Decisions that are fixed and not reopened: models through the Claude API behind `MODEL_PROVIDER` (not Amazon Bedrock); no Bedrock Guardrails; generally available services only on the MVP path; region us-west-2; CDK in TypeScript; Python for sim, agents, orchestrator and api; React with Vite and TypeScript for web; one repo with `sim/`, `agents/`, `orchestrator/`, `api/`, `web/`, `infra/`; AWS cost under $100 a month; Claude API credit at most $60 a month; public knowledge only.
7. Reading order for an implementer: section 2, section 5.1, section 6, section 7, then the component file section each task points to.

Rules used to settle conflicts, in order: R1 the CONTRACT v0 owner's shape wins and the other file adapts; R2 one writer per item and per attribute, one minter per id; R3 anything created inside the generation loop is safe under a durable replay; R4 fewest moving parts for a solo builder's MVP.

Fixture note: the `tiny20` numbers in `01-judge.md` section 14.1 were re-derived by hand in `fixture-check.md` (every FIFO and Best-Fit score matched). They have not been checked by a machine yet. The first run of task J-06 (the sim golden test) is the machine check.

## 2 CONTRACT v1 (the final contract, in full)

Names are fixed. "F1" to "F11" point to the final shapes in section 5.1. "(later)" marks parts outside the MVP.

```text
CONTRACT v1 (CONTRACT v0 with every ruling of sections 3 and 4 applied)

C1 IDs.
   scenario_id  "scn_<ulid>"  minted by the api at POST /scenarios. The ingest command mints an id for the
                laptop folder only; the api replaces it when the scenario is validated.
   run_id       "run_<ulid>"  minted by the api at POST /runs.
   candidate_id "cand_<26 Crockford base32 chars>"  derived by the orchestrator, never random:
                derive_candidate_id(run_id, generation, index) (F6). Sent to the agents in the propose call.
   generation   int from 0.
   idea_id      "idea_<generation>_<index>"  set by agents code.
   record_id    "mem_<ulid>"  set by the memory_write handler (later).
   Every DynamoDB item, S3 key, log line and trace span about a candidate carries run_id, generation,
   candidate_id. Log and span keys are exactly run_id, generation, candidate_id (null when not about a candidate).

C2 Loop. The durable function (03) owns the generation loop, retries, budget stop, approval wait and cancel.
   One durable execution per run. Execution name = run_id. Input = RunStartEvent (F3).
   Steps per generation: check_cancel, budget_check, propose, register, sim, then (only when
   CRITIQUE_ENABLED=1) budget_check and critique.
   "propose" (Planner, then K Coders in parallel) returns up to K CandidateDrafts with status ok | partial | error.
   "critique" (Critic) returns one CriticReport. It is skipped when no candidate of the generation has a SimResult.
   The Strands graph inside each call has no cycle. Agents never call the Judge directly.
   Each Runtime call and each sandbox run is one durable step. A replay returns the checkpoint and calls nothing.
   smoke_sim uses the same sandbox envelope as a real run, on the scenario's "smoke" slice.
   After the last generation, 03 ranks the valid candidates of the run on their search results and scores the
   top min(3, number of valid) on the "holdout" slice. The leaderboard shows holdout scores for finished runs.
   Champion: the rank 1 candidate on holdout is proposed if its holdout status is "valid". The run then waits for
   a human decision: approve | reject | cancel. With no valid holdout result the run ends "succeeded" with no
   champion and no wait.
   Cancel: the api sets cancel_requested_at on the run item. 03 reads it in a check_cancel step before every
   other step and ends the run itself as "cancelled". A waiting run is woken by an ApprovalDecision with
   decision "cancel".
   (later) One final propose (final: true, k: 0) after the last critique. Forced stop of an execution.

C3 Policy code. A candidate is one Python source string, max 20480 bytes UTF-8, that defines
   schedule(state) -> list[Placement]. Python 3.13 grammar. Placement(job_id, task, node_id, gpu_ids, preempt=()).
   01 owns ClusterState, Placement, the SDK and the import allowlist, and publishes them as one file, sim/sdk.md,
   which 02 pastes into the Coder prompt unchanged. Pure functions owned by 01, package gridarena_sim:
     validate_policy(source) -> {ok, errors}               used by submit_policy (04), register (03), smoke_sim (03), CI
     validate_scenario(doc) -> {ok, errors}                used by the api validate route
     validate_slice(scenario, split, data) -> {ok, errors} used by the api validate route
     public_scenario(scenario) -> scenario                 used by get_scenario; holdout details removed
     rank(results, goals) -> [candidate_id]                results = [{candidate_id, result}]
     constructed_result(sim_job, status, code, message) -> SimResult    used by 03 for timeout and envelope errors

C4 Judge I/O (01 owns the full schemas: 01 sections 3.1 to 3.4, plus search_stats in F5).
   Scenario {schema_version, scenario_id, name, source, cluster, task_classes,
             slices: {search, smoke, holdout}, goals, search_stats}.
   Slice {uri, jobs, window_s, starvation_s, sha256, hidden}. A slice file is JSON Lines of JobRow, gzip when the
   name ends in ".gz". Fixed uris: slices/search.jsonl[.gz], slices/smoke.jsonl[.gz], holdout/holdout.jsonl[.gz].
   goals is structured only: {objective: <score key>, constraints: [{metric, op, value}]}.
   No free text reaches a prompt.
   SimJob {scenario_id, split: "search"|"smoke"|"holdout", policy_source, seed}. seed 0 = the trace as is.
   MVP callers send 0.
   SimResult {schema_version, scenario_id, split, seed, policy_sha256,
              status: "valid"|"invalid"|"timeout"|"error", scores, violations[], violation_counts,
              per_class[], counts, error, sim_seconds}.
   Per-job output: job_metrics.csv with the columns of 01 section 3.4. One format. No Parquet anywhere.
   score keys: gpu_util, wait_p50_s, wait_p99_s, jct_mean_s, jain_fairness, frag, preemptions.
   violation kinds: oversubscription, gang_partial, quota_exceeded, starvation.
   (A wrong GPU type is "oversubscription" with detail.reason "gpu_type".)
   03 owns only the envelope (F4): how a SimJob reaches the sandbox, the 120 s wall, retries, exit mapping.
   The envelope carries the SimResult unchanged and the text of job_metrics.csv next to it.

C5 States (03 owns the transitions; 04 stores and shows these strings as-is).
   Candidate, attribute "state":
     drafted -> static_rejected | queued -> running -> valid | invalid | timeout | error.
   Run, attribute "status":
     queued, running, waiting_approval, succeeded, cancelled, failed, budget_stopped.
   03's register step is the only creator of a candidate item. 03 is the only writer of a candidate's state.
   The api writes a run status in two cases only: "queued" at creation, and "failed" (code START_FAILED) when
   the start call fails and no execution exists. Every other run transition is written by 03.

C6 Tools (names fixed). Planner: get_scenario, get_leaderboard, memory_search, memory_write.
   Coder: submit_policy, smoke_sim. Critic: get_results, query_job_metrics.
   02 owns each tool's input and output schema (02 section 3.8) and its Cedar rule.
   On the wire every call is {ctx: ToolCtx, ...model input, ...wire fields} (F7). Handlers take ids only from ctx.
   Output is the tool's Out model, or {ok: false, error: {code, message}} with 02's six codes (F11).
   All eight tools sit behind one Gateway target named "gridarena". Cedar action ids are gridarena___<tool>.
   04 owns the Lambda handler for every tool except smoke_sim (03 owns it). All eight run in function "tools".
   submit_policy validates the source and stores it under the candidate_id in ctx. It creates no item.
   Caps, enforced in the agents' tool wrappers: 3 submits and 1 smoke per candidate; Planner 6 calls;
   Critic 1 get_results and 4 query_job_metrics. Backstop in the smoke handler: 2 x k x generations per run.
   No tool ever returns holdout-slice data.

C7 Ledger. One item per run in table "ledger", key run_id: tokens_in, tokens_out, usd_est, budget_usd, updated_at.
   Writers: the api creates the item and raises budget_usd in the approve transaction. The agents Runtime adds
   tokens_in, tokens_out and usd_est with one atomic ADD after every agent step (tokens_in = input + cache read
   + cache write, counted only from real model responses). 03 only reads.
   03 reads the item before each Runtime call and moves the run to waiting_approval (kind "budget") when
   usd_est >= budget_usd. budget_usd is stored nowhere else.

C8 Identity. Principals: api_user (Cognito user), orchestrator (durable function role), planner, coder, critic.
   The three agents each hold their own Cognito app client (client_credentials grant, scope
   "gridarena-tools/<role>"). The token is bound to the role in code. The agents process reads the three client
   secrets at start with cognito-idp:DescribeUserPoolClient. No copy of a client secret is stored.
   Cedar principal: AgentCore::OAuthUser::"<client id>".
   Runtime inbound auth: SigV4 from the orchestrator role.
   IAM roles: api, tools, orchestrator, agents, tools_gateway, sim_microvm, sim_microvm_build, ci_deploy,
   ci_eval, budget_action.

C9 Logical resource names (05 owns physical names and IAM).
   Tables: runs, candidates, ledger, idempotency. Buckets: data, web.
   Functions: api, tools, orchestrator. Sandbox: sim_microvm. Runtime: agents.
   Gateway: tools_gateway (one target: gridarena). Secret: model_api_key.
   User pool: users (app clients: web, planner, coder, critic). SSM pointer: sim_microvm_image_arn.
   Memory: agent_memory (later).
   Env var rule: TABLE_<NAME>, BUCKET_<NAME>, names ending _ARN hold ARNs. One name per value (section 10.2).

C10 Model config. MODEL_PROVIDER = anthropic | bedrock (no other value). MODEL_ID_PLANNER, MODEL_ID_CODER,
   MODEL_ID_CRITIC. The API key is read from model_api_key at start; never from code, a CDK literal, or a plain
   env var value. Local only: FAKE_MODEL_SCRIPT (scripted model), FAKE_GATEWAY=1 (fake Gateway),
   MODEL_API_KEY_FILE (path of a key file for live calls from a laptop). A CDK test rejects all three on any
   deployed compute.

C11 Metrics (later). Namespace GridArena/<env>, one dimension Env. RunCostUsd, SandboxTimeout, BudgetStop
   (emitted by 03). ModelSpendCapHit (emitted by 02).
```

## 3 Rulings on the 29 proposed contract changes

01 has 6, 02 has 6, 03 has 3, 04 has 7, 05 has 7. "Changed" means accepted in a different form; the form is in the reason. X-numbers point to section 4.

| Id | Change (short) | Ruling | Reason |
|---|---|---|---|
| 01 P1 | SimResult gains schema_version, scenario_id, split, seed, policy_sha256, violation_counts, counts, error | accepted | 01 owns SimResult (C4). Additive. 04 filters holdout by `split`. |
| 01 P2 | The sandbox run also returns `job_metrics.csv` | accepted | One per-job format, 01's (D1). 03's envelope carries it out (F4); 03 stores it; 04's handler reads it. X06. |
| 01 P3 | `Placement` gains optional `preempt` | accepted | `preemptions` is a C4 score; the policy needs a way to preempt. |
| 01 P4 | New violation kind `gpu_type_mismatch` | rejected | The four kinds are fixed names. 01's own design already files it under `oversubscription` with reason `gpu_type`; no file uses a fifth kind. |
| 01 P5 | Scenario store is the `data` bucket tree; no scenarios table | changed | The document store is the bucket tree (01 section 3.14). A small ScenarioItem (owner, status, goals copy, champion) also lives in table `runs` (04 D3). No fifth table. X27. |
| 01 P6 | `SimJob.seed`: 0 = trace as is, other values add jitter | accepted | Gives `seed` a meaning. MVP sends 0. |
| 02 P1 | Secret `agent_clients` with the three client secrets | rejected | 05 D6 reads the secrets live with `DescribeUserPoolClient`: no copy, no extra secret, nothing in a template (R4). X22. |
| 02 P2 | Memory `agent_memory` | accepted (later) | Same resource as 05 P1. Needed by the memory tools. |
| 02 P3 | One final `propose` with `final: true, k: 0` | accepted (later) | Lets the last generation's lessons reach memory. Becomes task INT-19 in 03. X42. |
| 02 P4 | The agents Runtime writes the ledger with atomic ADD | accepted | Spend in a call that later fails is still counted (C7). 03 stays read-only. X24. |
| 02 P5 | One Gateway target `gridarena`; action ids `gridarena___<tool>` | accepted | Stable Cedar ids. 05 names the target `gridarena`. |
| 02 P6 | `propose` may return fewer than K drafts (`partial`) | accepted | One failed Coder does not waste the others. 03's register step handles missing drafts (F10). |
| 03 1 | Holdout scores the top min(3, valid) | accepted | A run with fewer than 3 valid candidates must not block. |
| 03 2 | `smoke_sim` input adds `run_id` | changed | run_id already travels in 02's ToolCtx on the wire. The model's input stays `{}` (D5). X08. |
| 03 3 | 04 terminates MicroVMs on cancel | rejected | 03 owns cancel (C2, D6). Cancel is a flag that 03 reads; 03 ends its own sandboxes. X25. |
| 04 P1 | New table `scenarios` | rejected | ScenarioItem stays in table `runs` under `SCN#` keys (04 D3). Four tables are enough (R4). X27. |
| 04 P2 | The api may write a final run state when no execution can | changed | The api writes `failed` (START_FAILED) only. `cancelled` by forced stop is later (task INT-24). X25. |
| 04 P3 | `submit_policy` creates the candidate item | rejected | 03's register step is the only creator (D4, R2, R3). The handler stores the source only. X19. |
| 04 P4 | Per-job metrics as `jobs.parquet` | changed | The path out of the sandbox is accepted; the format is 01's `job_metrics.csv` (D1). X06. |
| 04 P5 | Logical names `memory`, `user_pool`, `web_client` | changed | The memory is named `agent_memory` (02 P2, 05 P1). User pool `users` and app client `web` are in C9. X43. |
| 04 P6 | Named approval shapes and the champion record | accepted | 04's `approval` map and ApprovalDecision win; 03 adapts and writes the champion (X03, X36). |
| 04 P7 | The api raises `budget_usd` on an approved budget decision | accepted | The ledger is the one place for `budget_usd` (D6). X26. |
| 05 P1 | Memory `agent_memory` | accepted (later) | Same as 02 P2. Task INF-19. |
| 05 P2 | IAM role names | accepted | Permission rows key on a role (C8, section 8). |
| 05 P3 | `MODEL_PROVIDER=fake` and `MODEL_API_KEY_FILE` | changed | `fake` is rejected: C10 keeps two values and 02's `FAKE_MODEL_SCRIPT` picks the scripted model. `MODEL_API_KEY_FILE` is accepted, local only. X34. |
| 05 P4 | C11 metrics | accepted (later) | Alarms need fixed names. Emission is tasks INT-22 (03) and INT-23 (02). X38. |
| 05 P5 | Exact log and span keys | accepted | One query across components (C1). |
| 05 P6 | Budget denials and the workspace-limit 400 move the run to `budget_stopped` | accepted (later) | Tasks INT-20 (02) and INT-21 (03). Until then such a run ends `failed`. X44. |
| 05 P7 | Env var rule `TABLE_*`, `BUCKET_*`, `*_ARN`, image pointer | accepted | One set of names (section 10.2). 02, 03 and 04 adapt. X31. |

Totals: 13 accepted, 5 accepted for later, 6 changed, 5 rejected.

## 4 Conflict table

55 rows. Each row: interface, version A, version B, ruling, reason. "r1c" gives the row of `round1-check.md` it comes from; "new" means the integrator found it. A gap filled without a source file is marked RULED BY INTEGRATOR. D1 to D7 are the conductor's default rulings; all seven are kept.

| X | Interface | Version A (file, section) | Version B (file, section) | Ruling | Reason |
|---|---|---|---|---|---|
| X01 | RunItem shape (r1c A1-1, A3-2) | 03 §3 OWN-3: `state`, `generation`, `phase`, `config`, `progress`, `live_microvms`, `smoke_count`, approval{scope, callback_id, proposed_champion_id} | 04 §3.3: `status`, `generations`, `k`, `generation_current`, approval{kind, state, callback_id, candidate_id, ...}, `cancel_requested_at`, `durable_execution_arn` | One merged shape, F1. Keys and attribute names are 04's; 03 adds `phase`, `champion_id`, `smoke_count`, `seed`. `config`, `progress`, `live_microvms` are dropped. | D3. 04 owns storage, 03 owns states. One writer per attribute (R2). |
| X02 | CandidateItem shape (A1-2, A3-3) | 03 §3 OWN-4: `validation`, `sim{search,holdout}`, `microvm_id`, `attempts`, `critic_note`, `idea` | 04 §3.3: `policy_key`, `policy_bytes`, `policy_sha256`, `static_errors`, `sim_result`, `result_key`; holdout in HoldoutItem | One merged shape, F2. 04's names; adds `idea_id`, `family`, `title`, `change`, `metrics_key`, `attempts`, `error`, `critic_note`. | D3. The tools need `idea_id`, `family`, `title` (02 §3.8). |
| X03 | Approval payload and approval map (A1-3, A4-8) | 03 §3 OWN-6: {action, scope, new_budget_usd, champion_id} | 04 §3.5 O20 and §3.3: {run_id, kind, decision: approve\|reject\|cancel, budget_usd, decided_by, decided_at}; map {kind, state, callback_id, requested_at, candidate_id} | 04's shapes win unchanged. No champion override: approve means the proposed candidate. `budget_usd` in the decision is information only; 03 re-reads the ledger. | 04 P6. The names match the stored map (D3). A waiting run needs the `cancel` decision to wake up (D6). |
| X04 | Run start payload (A1-4) | 03 §3 OWN-1: {run_id, scenario_id, idempotency_key, config{generations, k, seed, budget_usd}} | 04 §4 N9: `{"run_id"}` only | F3: {run_id, scenario_id, config{generations, k, seed}}. No budget, no idempotency key. The api builds it from the RunItem it just wrote. | 03 owns the execution input (C2). `budget_usd` lives only on the ledger (D6). Same payload on a retried start. |
| X05 | Slice schema and slice file format (A1-5) | 01 §3.1, §3.14: Slice{uri, jobs, window_s, starvation_s, sha256, hidden}; JSON Lines, gzip; holdout under `holdout/` | 04 §4 N1, §3.4: slice = {key}; Parquet at `slices/<split>/jobs.parquet` | 01's shape and format win. 04 adapts (F9, X48). | D1, C4. |
| X06 | Per-job metrics format and path (A1-6, A2-2, A4-2) | 01 §3.4, P2: `job_metrics.csv`, fixed columns | 04 §3.4, P4: `jobs.parquet`; 03 §3 OWN-5: no per-job output at all | `job_metrics.csv` (01). The envelope returns its text (F4). 03 stores it at `results/<run_id>/<generation>/<candidate_id>/<split>/job_metrics.csv`. | D1. One format. |
| X07 | Sandbox envelope form (new) | 01 §4 row 1: files in a folder, then `python -m gridarena_sim.run` | 03 §3 OWN-5: POST body {sim_job, scenario with the jobs inline, limits}; response = SimResult | F4: POST body {sim_job, scenario, slice_b64, limits}; response {result, job_metrics_csv}. A small server inside the image writes the folder and runs 01's command. RULED BY INTEGRATOR. | 03 owns the envelope, 01 owns the run command (C4). The slice file stays byte-identical so its sha256 check holds. |
| X08 | smoke_sim input and output (A1-7) | 02 §3.8: model input `{}`; wire adds ctx and `source_key`; out {ok, result} | 03 §3 OWN-7: {run_id, scenario_id, policy_source, seed}; out raw SimResult or ad hoc error objects | 02's shapes win. The handler checks that `source_key` is the canonical key for ctx and loads the last valid source from it (F7). | D5, C6. The model cannot choose the source. |
| X09 | get_scenario (A1-8) | 02 §3.8: `{}` -> {scenario_id, cluster, goals, search_stats} | 04 §4 N14, §7 F8: {run_id} -> {ok, scenario}; cannot compute stats | 02's shape wins. `search_stats` is computed once by 01's ingest and stored in the scenario document (F5). The handler calls `public_scenario`. | D2. The owner of the data produces it. |
| X10 | get_leaderboard (A1-9) | 02 §3.8: {top_n} -> entries[{candidate_id, generation, idea_id, family, title, status, scores, rank}] | 04 §4 N15: {run_id, limit} -> entries[{rank, candidate_id, generation, idea, scores, violation_count}] | 02's shape wins (F7). | D2, C6. |
| X11 | get_results (A1-10) | 02 §3.8: {candidate_ids or null} -> results[{candidate_id, idea_id, family, title, rank, result}] | 04 §4 N16: {run_id, generation} -> results[{candidate_id, parent_id, idea, state, static_errors, sim_result}] | 02's shape wins (F7). Candidates without a SimResult are left out. | D2, C6. |
| X12 | query_job_metrics (A1-11) | 02 §3.8: {candidate_id, metric, stat, group_by} -> rows[{group, value, jobs}] | 04 §4 N17, D8, D9: structured SQL-like query over DuckDB and Parquet | 02's shape wins. The handler reads `job_metrics.csv` with the standard `csv` module; no DuckDB (F7). | D2. One metric, one stat, one group on at most 5000 rows needs no query engine (R4). |
| X13 | submit_policy (A1-12) | 02 §3.8: {source} -> {valid, errors, source_key, source_sha256, bytes, attempt} | 04 §4 N18: {run_id, generation, parent_id, idea, policy_source} -> {ok, candidate_id, state, errors} | 02's shape wins. Wire adds `attempt`. The handler stores a source only when it is valid, under the ctx candidate_id (F7). | D2, D4. |
| X14 | memory_search (A1-13) | 02 §3.8: {family, top_k} -> {shape_key, records[MemoryRecord]} | 04 §4 N19: {scenario_id, query, top_k} -> {records[{text}]} | 02's shape wins (later). In the MVP the handler returns `UNAVAILABLE`. | D2. |
| X15 | memory_write and the Memory mapping (A1-14) | 02 §3.8, §3.9: {candidate_id, lesson, note} -> {record_id}; one event per record, actor = shape_key, session = run_id | 04 §4 N20, §7 F8: {scenario_id, run_id, text} -> {ok}; actor = scenario_id, long-term search | 02's shape and mapping win (later). | D2. 02 D8 chose plain events with no model-based extraction. |
| X16 | CriticReport shape (A1-15) | 02 §3.6: {run_id, generation, best_candidate_id, verdicts, mutations, dropped_claims} | 04 §4 N21: {generation, notes[{candidate_id, note}]} | 02's shape wins. `critic_note` on the candidate is derived from the verdict (F2). | 02 owns agent message shapes (plan-review point 3). |
| X17 | CriticReport storage (A1-16, A3-5) | 03 §6: S3 `runs/{run_id}/g{generation}_critique.json` | 04 §3.3: CriticItem, pk `RUN#`, sk `CRIT#<gg>` | CriticItem (04). 03 writes it. | 04 owns the storage layout (D3). |
| X18 | candidate_id minting (A1-17) | 02 §3.5: random ULID in agents code | 03 §2 D11: from (run seed, generation, index); 04 §4 N18: minted by the submit handler | 03 derives it from (run_id, generation, index) and sends it in the propose call (F6, F8). | D4, R2, R3. Changed from "run seed" to run_id: every MVP run has seed 0, so seeds would collide across runs. |
| X19 | Candidate creation write (A1-18, A3-4, A4-4) | 03 §7 Flow A register step | 04 §6 writer table, P3: submit_policy creates the item; 02 §3.5 produces drafts | 03's register step is the only creator (F10). | D4. A replayed propose must not create a second item (R3). |
| X20 | Policy source S3 key (A1-19) | 02 §3.2 example: `runs/<run_id>/<candidate_id>/policy.py` | 04 §3.4 O18: `policies/<run_id>/<generation>/<candidate_id>.py` | 04's key wins. | 04 owns the bucket layout outside `scenarios/`. |
| X21 | Agent token scope (A1-20) | 02 §3.11: `gridarena/<role>` | 05 §3 I-07: `gridarena-tools/<role>` | 05's wins. | 05 creates the resource server (C8). |
| X22 | Agent client secret source (A1-21, A4-3) | 02 §3.11, P1: secret `agent_clients` | 05 §2 D6, I-07: `DescribeUserPoolClient` at start | 05's wins. | R4. No stored copy of a secret. |
| X23 | Python version (A1-22) | 01 §3.7, §16 and 02 §16: 3.12 | 03 §16, 04 §16, 05 §7.1: 3.13 | 3.13 for every Python package, the sim image and the policy grammar. | D7. Durable functions need 3.13 or newer (03 §16). 01 §16 already allows "use that minor version everywhere". |
| X24 | Ledger writers (A1-23, A4-7) | 02 §2 D9, P4: agents Runtime adds per step | 04 §6: counters by "02 and 03"; 03 §12: read only | Counters: agents Runtime only. Creation and `budget_usd`: api. 03: read only. | C7, D6, R2. |
| X25 | Cancel semantics (A1-24, A4-5) | 03 §7 Flow D: the api stops the execution, writes `cancelled`, terminates MicroVMs | 04 §2 D10, §7 F6: flag by default; `force: true` stops | Flag only in the MVP. 03 ends the run itself. `force: true` returns 400 `FORCE_NOT_AVAILABLE` until task INT-24. | D6. 03 owns cancel (C2). |
| X26 | Budget raise writer (A1-25, A4-9) | 03 §6: 03 raises `config.budget_usd` on the run item | 04 §18 P7, §7 F5: the api raises `ledger.budget_usd` | The api, on the ledger. 03 re-reads the ledger after the decision. | D6, C7. |
| X27 | Scenario record location (A1-26, A4-1) | 01 §6, P5: bucket tree only | 04 §2 D3: ScenarioItem in table `runs`; P1: new table | Both, no new table: the document is in the bucket (01); the ScenarioItem index record is in `runs` (04 D3). | 01 owns the document, 04 owns ownership, status and listing. R4. |
| X28 | Holdout result storage (A1-27) | 03 §3 OWN-4: `sim.holdout` on the CandidateItem | 04 §3.3: separate HoldoutItem, pk `HOLD#<run_id>`, gsi1 by scenario | HoldoutItem (04). 03 writes it. | 04 owns storage. The separate key is one layer of the holdout wall (04 §11). |
| X29 | Tool call caps (A1-28) | 02 §10.1: 3 submits and 1 smoke per candidate, in the wrappers | 04 §6 A15: 3 x k submits per generation (CounterItem); 03 §8: 10 smokes per run | 02's caps, in the wrappers. One server-side backstop: `smoke_count` on the RunItem, limit 2 x k x generations. CounterItem and A15 are dropped. | 02 owns the tool rules (C6). A table counter on submits would refuse a replayed propose (R3). The backstop leaves room for one replay. |
| X30 | Progress data (A1-29) | 03 §2 D6: progress blob on the run item | 04 §2 D16: the api counts at read time | Count at read time. No blob. | 04 owns the views. Fewer writes for 03 (R4). |
| X31 | Env var names (A1-30, A4-13) | 02 §8, 03 §8, 04 §8: `LEDGER_TABLE`, `GATEWAY_URL`, `MODEL_API_KEY_SECRET_ID`, `SIM_IMAGE_ARN`, `AGENTS_RUNTIME_ENDPOINT`, `APP_ENV` | 05 §3 I-03, P7: `TABLE_LEDGER`, `TOOLS_GATEWAY_URL`, `MODEL_API_KEY_SECRET_ARN`, `SIM_MICROVM_IMAGE_PARAM`, `AGENTS_RUNTIME_ARN`, `GRIDARENA_ENV` | 05's names. The one final table is section 10.2. | 05 P7. Infra sets them, so infra's names are the truth. |
| X32 | Code and handler paths (A1-31) | 05 §4 N-02, N-03, N-04, N-08, N-09 defaults: `api.app.handler`, `api.tools.handler`, `orchestrator.main.handler`, `agents.runtime_app`, `agents/policy/*.cedar`, `agents/tools/schemas.json` | 02 §5, 03 §5, 04 §5: the owners' real paths | The owners' paths win (section 6.3). The orchestrator package is named `gridarena_orchestrator` instead of `app`. RULED BY INTEGRATOR for that rename. | Each owner names its own modules. `app` is too generic for a package that is bundled into two functions. |
| X33 | Runtime call payloads (A1-32) | 03 §4 NEEDS 4: propose {scenario_id, generation, k, seed, leaderboard_summary}; critique {run_id, generation, results_summary} | 02 §3.2, §3.3: ProposeRequest, CritiqueRequest | 02's shapes win, plus `candidate_ids` in ProposeRequest (F8). | 02 owns the entry points (C2). D4 needs the ids in the call. |
| X34 | Fake model selection (A1-33, A4-11) | 05 §3 I-13, I-15, P3: `MODEL_PROVIDER=fake` | 02 §3.14: `FAKE_MODEL_SCRIPT` picks the scripted model | 02's wins. `MODEL_PROVIDER` keeps two values. | C10. With `fake`, 02's `build_model` would fall through to Bedrock. |
| X35 | `validate_scenario`, `set_slice_key` (A2-1) | 04 §4 N1, §5: needs both from 01 | 01 §19: neither exists | 01 adds `validate_scenario(doc)` and `validate_slice(scenario, split, data)` (task INT-01). `set_slice_key` is dropped: slices keep 01's relative `uri`. RULED BY INTEGRATOR. | 01 owns the schemas (C4). |
| X36 | Champion record on the ScenarioItem (A2-3) | 04 §4 N11: 03 sets `champion` | 03 §19: no such write | 03 writes ScenarioItem `champion` and RunItem `champion_id` in its final step after an approved decision (task INT-11). | 04 P6. One writer for the attribute (R2). |
| X37 | Sim image contents, sim server, egress probe (A2-4) | 05 §4 N-06: 03 gives the image source dir and a probe command | 03 §19: needs the image from 05; 01: only a command line | The server is `gridarena_sim/server.py`; image files are in `sim/image/`; routes `POST /run` and `POST /probe-egress` (F4, task INT-04). 1 vCPU, 2 GB. RULED BY INTEGRATOR. | The same server runs on a laptop as the fake sandbox (03 §13), so one piece of code serves both. |
| X38 | Metric emission (A2-5, A2-6, A4-12) | 05 §3 I-11, P4: 03 and 02 emit four metrics | 02 §19, 03 §19: no emission | Accepted as C11, later: tasks INT-22 (03) and INT-23 (02). Alarms treat missing data as not breaching. | 05 P4. Not on the demo path. |
| X39 | `uploads/` lifecycle and data-bucket CORS (A2-7) | 04 §4 N25: 05 sets a 1-day lifecycle on `uploads/` and CORS on `data` | 05 §6: no such rule | 05's Data stack adds both (task INT-16). RULED BY INTEGRATOR. | The browser PUTs to `data`; stale uploads must expire. |
| X40 | Data bucket layout (A3-1) | 01 §3.14: `scenarios/<id>/...` tree | 04 §3.4 O18: `uploads/`, `scenarios/.../slices/<split>/jobs.parquet`, `policies/`, `results/` | F9: `scenarios/` is 01's tree; `uploads/`, `policies/`, `results/` are 04's; `artifacts/`, `tmp/` are 05's. | Each owner keeps its prefix. |
| X41 | Contents of the `tools` function package (A3-6) | 03 §5: `smoke.py` lives in the orchestrator folder but deploys in `tools` | 04 §5: handlers in `api/gridarena_tools/`; 05 §7.3: builds three bundles | Bundle table in section 6.2. `gridarena_tools.handler.dispatch` routes `smoke_sim` to `gridarena_orchestrator.smoke.handle`. RULED BY INTEGRATOR. | C9 has one `tools` function. |
| X42 | Final propose step (A4-6) | 02 §18 P3: 03 sends a final propose | 03 §7 Flow A: no such step | Accepted, later: task INT-19 adds the step, gated by `FINAL_PROPOSE_ENABLED`. | Memory is not on the demo path. |
| X43 | Memory logical name (A4-10) | 04 §18 P5: `memory` | 02 §18 P2, 05 §18 P1: `agent_memory` | `agent_memory`. | Two of three files agree and 05 creates it. |
| X44 | `budget_stopped` mapping (A4-12) | 05 §18 P6, §7.6: AccessDenied and the workspace-limit 400 end in `budget_stopped` | 02 §9, 03 §9: no such mapping | Accepted, later: tasks INT-20 (02 adds error code `MODEL_SPEND_CAP`) and INT-21 (03 maps both). | 05 P6. Until then the run ends `failed`; the caps still stop the spend. |
| X45 | `rank` input shape (new) | 01 §3.5: list of {candidate_id, result} | 04 §4 N3: dict from candidate_id to SimResult | 01's list. | 01 owns `rank` (C4). |
| X46 | Web `config.json` keys (new) | 04 §3.4: api_base_url, auth_mode, cognito_authority, cognito_client_id, cognito_domain, redirect_uri | 05 §7.3: apiUrl, cognitoDomain, webClientId, region, env | 04's keys. 05's Site stack writes them. | 04 owns the web bucket layout and the app that reads it. |
| X47 | CI commands (new) | 05 §3 I-13: `pytest sim -m golden`, `MODEL_PROVIDER=fake pytest agents -m transcript`, `python -m agents.evals.live_gate` | 01 §15, 02 §13 to §15: no such markers or module | Section 6.4 lists the final commands. RULED BY INTEGRATOR. | The commands must exist in the owners' designs. |
| X48 | Scenario upload path and scenario_id minter (new) | 01 §3.6, §7.3: ingest mints the id and `--upload` copies the tree to the bucket | 04 §7 F2, N26: browser upload of four files; the api mints the id | The web form is the upload path. The api mints the cloud id and rewrites it in the document. Ingest writes a local folder; `--upload` is later (task J-15) and then calls the api. RULED BY INTEGRATOR. | The demo path starts with "upload scenario" in the app. One minter per stored id (R2). No AWS keys needed for ingest. |
| X49 | Tool error codes (new) | 02 §3.8 ToolError: DENIED, INVALID_INPUT, NOT_FOUND, LIMIT, UNAVAILABLE, INTERNAL | 04 §3.6: BAD_INPUT, RUN_NOT_ACCEPTING, POLICY_TOO_LARGE, SUBMIT_LIMIT, HOLDOUT_FORBIDDEN, METRICS_NOT_AVAILABLE, ... | 02's six codes. 04's code becomes the start of the message (F11). | 02 owns tool outputs (C6). |
| X50 | `tools` function timeout against the smoke wall (new) | 04 §8: `tools` 1024 MB, 30 s | 03 §7 Flow C: smoke uses the 120 s wall and retries | `tools`: 512 MB, 60 s. Smoke: wall 30 s, server limit 25 s, one attempt. RULED BY INTEGRATOR. | A smoke slice has 60 jobs. A 120 s tool call would outlive the function. |
| X51 | Run start flow (new) | 03 §7 Flow E: idempotency put, then start; start API unknown | 04 §3.2, §7 F3: one transaction over three tables; `Invoke` with `DurableExecutionName` | 04's flow wins. 03 does not build `start_run`. | 04 owns the route and the idempotency table. |
| X52 | Tool schema registered at the Gateway (new) | 02 §3.8: the model-input schema is registered | 04 §3.6: handlers get the input properties as `event` and need ctx | `schemas.json` holds the wire schema (ctx, model input, wire fields). The model sees only the model input through the wrapper. RULED BY INTEGRATOR. | A Gateway that checks inputs against a model-only schema could drop ctx. |
| X53 | Candidates with no source; candidates sent to critique (new) | 02 §3.5: coder_status `no_valid_source` or `agent_error` | 03 §6: every draft becomes `drafted`, then `queued` or `static_rejected` | No stored source: `drafted` then `static_rejected` with one `V000` error. Critique gets only candidates in `valid`, `invalid`, `timeout`, `error`. RULED BY INTEGRATOR. | Keeps the C5 strings. 02's Verdict has no outcome for a candidate without a result. |
| X54 | `MAX_SLICE_BYTES` used for two limits (new) | 03 §8: 33554432, envelope size | 04 §8: 52428800, upload size | Envelope: `MAX_ENVELOPE_BYTES` 33554432. Upload: `MAX_SLICE_BYTES` 16777216. RULED BY INTEGRATOR. | One name per value. Any accepted slice then fits the envelope after base64. |
| X55 | Ledger write failure inside a Runtime call (new; added after `review.md` finding 4) | 02 §10.1: on a failed ledger write the agents return `usage.ledger_written: false` and "03 then stops the run" | 03 §9, §10: no handling of `ledger_written` and no error code for it | 03 ends the run `failed` with error code `LEDGER_UNAVAILABLE` when a propose or critique response has `usage.ledger_written: false`. No retry. Task INT-10. RULED BY INTEGRATOR. | The ledger is the only live cost source (C7). A run whose spend is unknown must not go on. |

## 5 Overrides

### 5.1 Final shapes that differ from both source files

Shapes that are taken unchanged from one file are not repeated here; section 5.3 names the winning file and section. Unchanged winners: 04's `approval` map, ApprovalDecision, HoldoutItem, CriticItem, LedgerItem, IdempotencyItem, ScenarioItem and all HTTP schemas (04 §3.1 to §3.5); 02's tool models, CandidateDraft, CriticReport, CritiqueRequest and MemoryRecord (02 §3.3 to §3.9); 01's Slice, JobRow, SimJob, SimResult and JobMetricRow (01 §3.1 to §3.4).

**F1 RunItem** (table `runs`, pk `RUN#<run_id>`, sk `META`, gsi1pk `USER#<owner_sub>`, gsi1sk `RUN#<run_id>`)

```text
attribute                                   type             writer and when
type ("run"), run_id, scenario_id, owner_sub,
  generations, k, seed (0 in MVP), created_at   S, N         api, POST /runs
status                                      S (C5 string)    api: "queued" at creation, "failed" on START_FAILED
                                                             03: every other transition
generation_current                          N                03, at the start of each generation (0 at init)
phase                                       S                03: starting | propose | sim | critique | holdout |
                                                             awaiting_approval | done
approval                                    M or absent      03 creates {kind, state: "pending", callback_id,
                                                             requested_at, candidate_id (champion only)}
                                                             api adds state "decided", decision, decided_by,
                                                             decided_at, callback_sent
champion_id                                 S or absent      03, after an approved champion decision
smoke_count                                 N                tools (smoke_sim handler only), atomic ADD
cancel_requested_at, cancel_requested_by    S                api, POST /cancel
durable_execution_arn                       S                api, after the start call
error                                       M {code, message} 03; api for START_FAILED
started_at                                  S                03, init step
ended_at                                    S                03, last write of the run; api for START_FAILED
updated_at                                  S                every writer, on every write
```

Dropped from 03 OWN-3: `state` (now `status`), `generation` (now `generation_current`), `config` (now `generations`, `k`, `seed`; the budget is on the ledger only), `reason` (use `approval.kind`), `progress`, `live_microvms`.

```json
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "META", "gsi1pk": "USER#3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "gsi1sk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "type": "run", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "owner_sub": "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "status": "waiting_approval", "generations": 3, "k": 4, "seed": 0, "generation_current": 2, "phase": "awaiting_approval", "approval": {"kind": "champion", "state": "pending", "callback_id": "Y2FsbGJhY2stZXhhbXBsZQ==", "requested_at": "2026-12-14T15:09:40Z", "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF"}, "smoke_count": 9, "durable_execution_arn": "arn:aws:lambda:us-west-2:123456789012:function:gridarena-dev-orchestrator:live/durable-execution/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/a1b2c3", "created_at": "2026-12-14T15:04:05Z", "started_at": "2026-12-14T15:04:07Z", "updated_at": "2026-12-14T15:09:40Z"}
```

**F2 CandidateItem** (table `candidates`, pk `RUN#<run_id>`, sk `CAND#<candidate_id>`). Creator and only writer: 03.

```text
attribute                                          type          written in
type ("candidate"), run_id, generation,
  candidate_id, scenario_id, created_at            S, N          register step, conditional put (attribute_not_exists(pk))
idea_id, family, title, change                     S             register step, from the Plan idea with the same index
parent_id                                          S or absent   register step, Idea.parent_candidate_id
state                                              S (C5 string) register, sim
policy_key, policy_bytes, policy_sha256            S, N, S       register step, from the stored object; absent when no source
static_errors                                      L of S        register step; at most 10 strings of 300 chars
sim_result                                         M             sim step: the SimResult on the search slice
result_key, metrics_key                            S             sim step: S3 keys of result.json and job_metrics.csv (F9)
attempts                                           N             sim step: envelope attempts used
error                                              M {code, message}  sim step, on an envelope failure (03 §9 codes)
critic_note                                        S or absent   critique step (later): the verdict's claim texts joined
                                                                 with "; ", cut to 600 chars
updated_at                                         S             every write
```

Dropped from 03 OWN-4: `validation` (now `static_errors`), `sim{search, holdout}` (now `sim_result`; holdout is a HoldoutItem), `rank` (computed at read time with 01's `rank`), `microvm_id`, `idea` (now `idea_id`, `family`, `title`, `change`). Dropped from 04: CounterItem. View mapping in the api: `CandidateView.idea` = `title`; `CandidateDetail.holdout_result` = the HoldoutItem's `sim_result`.

```json
{"pk": "RUN#run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "sk": "CAND#cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "type": "candidate", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "generation": 1, "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "idea_id": "idea_1_0", "family": "priority_aging", "title": "best fit with aging for small jobs", "change": "add wait time aging to the best fit score", "parent_id": "cand_01JF2M5B0M3P7W4Y6J2T8Z9QCE", "state": "valid", "policy_key": "policies/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF.py", "policy_bytes": 2310, "policy_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "static_errors": [], "sim_result": {"schema_version": 1, "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "split": "search", "seed": 0, "policy_sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "status": "valid", "scores": {"gpu_util": 0.81, "wait_p50_s": 95, "wait_p99_s": 1410, "jct_mean_s": 5230.0, "jain_fairness": 0.93, "frag": 0.12, "preemptions": 3}, "violations": [], "violation_counts": {"oversubscription": 0, "gang_partial": 0, "quota_exceeded": 0, "starvation": 0}, "per_class": [], "counts": {"jobs_total": 1000, "jobs_finished": 1000, "schedule_calls": 1840, "end_s": 90000}, "error": null, "sim_seconds": 41.2}, "result_key": "results/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF/search/result.json", "metrics_key": "results/run_01JF2M4R7Y8P3D6G9H2S5T0WBE/1/cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF/search/job_metrics.csv", "attempts": 1, "created_at": "2026-12-14T15:06:00Z", "updated_at": "2026-12-14T15:07:02Z"}
```

**F3 RunStartEvent** (input of the durable execution; built by the api from the RunItem; execution name = run_id)

```json
{"type": "object", "required": ["run_id", "scenario_id", "config"], "additionalProperties": false,
 "properties": {
  "run_id": {"type": "string", "pattern": "^run_[0-9A-HJKMNP-TV-Z]{26}$"},
  "scenario_id": {"type": "string", "pattern": "^scn_[0-9A-HJKMNP-TV-Z]{26}$"},
  "config": {"type": "object", "required": ["generations", "k", "seed"], "additionalProperties": false,
   "properties": {"generations": {"type": "integer", "minimum": 1, "maximum": 5},
                  "k": {"type": "integer", "minimum": 1, "maximum": 6},
                  "seed": {"type": "integer", "minimum": 0}}}}}
```

```json
{"run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "config": {"generations": 3, "k": 4, "seed": 0}}
```

`seed` is the `SimJob.seed` of every sim in the run. default: 0, and `RunCreateRequest` has no seed field; change if task J-16 (seed jitter) lands: then add an optional `seed` to `RunCreateRequest`.

**F4 SandboxEnvelope** (one call runs one candidate). The image runs `python -m gridarena_sim.server --host 0.0.0.0 --port 8080` (standard library `http.server`, file `sim/gridarena_sim/server.py`). The same module is the local fake sandbox.

Request: `POST {microvm_endpoint}/run`, header `X-aws-proxy-auth: <short-lived token>`.

```json
{"type": "object", "required": ["sim_job", "scenario", "slice_b64", "limits"], "additionalProperties": false,
 "properties": {
  "sim_job": {"type": "object", "description": "SimJob, 01 section 3.2"},
  "scenario": {"type": "object", "description": "the stored scenario.json, unchanged"},
  "slice_b64": {"type": "string", "description": "base64 of the one slice file named by scenario.slices[sim_job.split].uri, bytes as stored"},
  "limits": {"type": "object", "required": ["wall_s"], "properties": {"wall_s": {"type": "integer", "minimum": 5}}}}}
```

Response 200:

```json
{"type": "object", "required": ["result", "job_metrics_csv"], "additionalProperties": false,
 "properties": {"result": {"type": "object", "description": "SimResult, 01 section 3.3, unchanged"},
                "job_metrics_csv": {"type": ["string", "null"], "description": "text of job_metrics.csv, null when the run wrote none"}}}
```

```json
{"sim_job": {"scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "split": "search", "policy_source": "def schedule(state):\n    return []\n", "seed": 0}, "scenario": {"schema_version": 1, "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "name": "tiny20"}, "slice_b64": "H4sIAAAAAAAAA6tWyk7NTFGyUqoFAGxOhZoNAAAA", "limits": {"wall_s": 110}}
```

(The example `scenario` is cut short; a real call sends the whole document.)

Server steps for `POST /run`: (1) make a temp folder; write `scenario.json`; write the decoded slice bytes to `<folder>/<uri>`; write the SimJob to `job.json`. (2) Run `python -m gridarena_sim.run --scenario-dir <folder> --job job.json --out <folder>/out` as a subprocess with `GRIDARENA_SIM_WALL_BUDGET_S = wall_s - 10`. (3) Kill the subprocess at `wall_s`. (4) If `out/result.json` exists, answer 200 with it and the text of `out/job_metrics.csv`. If the subprocess was killed, answer 200 with `constructed_result(sim_job, "timeout", "SIM_TIMEOUT", "server wall limit")` and `job_metrics_csv: null`. Any other failure: 500 with `{"error": "<text>"}`. `POST /probe-egress` (no body) answers `{"egress": "blocked"}` or `{"egress": "open"}` after one TCP connect try to `1.1.1.1:443` with a 3 s timeout.

Orchestrator side (03 §7 Flow B stays, with these exits): 200 means pass `result` through unchanged, then put `result.json` and `job_metrics.csv` at the F9 keys. No answer in `SIM_WALL_TIMEOUT_S` (120): `constructed_result(sim_job, "timeout", "SIM_TIMEOUT", "envelope_timeout")`. Launch failure, connection error or 5xx after `SIM_MAX_RETRIES`: `constructed_result(sim_job, "error", "INTERNAL", "<03 code>")`. The three time limits nest: simulator budget 100 s, server kill 110 s, orchestrator wall 120 s. A normal run sends `limits.wall_s = SIM_SERVER_SOFT_TIMEOUT_S` (110). A smoke run sends `limits.wall_s = SMOKE_WALL_TIMEOUT_S - 5` (25), so its three limits are 15, 25 and 30 s; it makes one attempt and stores nothing in S3.

`constructed_result` (01, in `gridarena_sim/schema.py`) returns a schema-valid SimResult: `scores` null, `violations` [], all `violation_counts` 0, `per_class` [], all `counts` 0, `error {code, message}`, `policy_sha256` of the source, `sim_seconds` 0.0.

**F5 Scenario v1: `search_stats`** (the only change to 01 §3.1; extra fields are still rejected)

```text
Scenario = { ...all fields of 01 section 3.1...,
  search_stats: {jobs: int >= 1, gpu_hours: number >= 0,
                 gang_size_hist: {"<num_tasks>": int}, priority_hist: {"<priority>": int},
                 duration_p50_s: number, duration_p99_s: number} }
```

Computed over the search slice by `compute_search_stats(jobs) -> dict` in `gridarena_sim/slices.py`, called by ingest (new step between 9 and 10 of 01 §7.3): `jobs` = row count; `gpu_hours` = `round(sum(num_tasks * gpus_per_task * gpu_milli * duration_s) / 1000 / 3600, 6)`; histogram keys are `str(int)`; the two percentiles use 01's `pct` (nearest rank) and are floats. `validate_scenario` checks `search_stats.jobs == slices.search.jobs`. Value for the `tiny20` fixture (worked by hand from the job table in 01 §14.1; "53 GPU x 100 s" = 5300 GPU seconds):

```json
{"jobs": 20, "gpu_hours": 1.472222, "gang_size_hist": {"1": 18, "2": 2}, "priority_hist": {"1": 20}, "duration_p50_s": 100.0, "duration_p99_s": 300.0}
```

New functions of 01 that go with it:

```python
def validate_scenario(doc: dict) -> dict:
    """Pure. {"ok": bool, "errors": [str]}. Schema check of 3.1 plus search_stats, the fixed slice uris,
    and every rule of 01 section 3.1 that needs no slice file. Max 20 errors."""
def validate_slice(scenario: dict, split: str, data: bytes) -> dict:
    """Pure. {"ok": bool, "errors": [str]}. sha256(data) equals slices[split].sha256; gunzip when the uri ends
    in .gz; every line is a JobRow with this split; sorted by (submit_s, job_id); line count == slices[split].jobs."""
```

**F6 derive_candidate_id** (file `api/gridarena_store/ids.py`; the orchestrator is the only caller)

```python
import hashlib
_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

def derive_candidate_id(run_id: str, generation: int, index: int) -> str:
    """Same inputs give the same id. 26 Crockford base32 chars from the first 128 bits of a SHA-256."""
    n = int.from_bytes(hashlib.sha256(f"{run_id}:{generation}:{index}".encode()).digest()[:16], "big")
    chars = []
    for _ in range(26):
        chars.append(_CROCKFORD[n & 31])
        n >>= 5
    return "cand_" + "".join(reversed(chars))
```

Example call: `derive_candidate_id("run_01JF2M4R7Y8P3D6G9H2S5T0WBE", 1, 0)` returns a string that matches `^cand_[0-7][0-9A-HJKMNP-TV-Z]{25}$`, for example `cand_3KQ8Z1M5T7X0B2D4F6H8J9N1PR` (shape only; the test asserts the pattern, that two calls agree, and that index 0 and 1 differ).

**F7 Tool wire inputs and handler steps.** `ToolCtx = {run_id, scenario_id, generation, candidate_id | null}` (02 §3.8). Every wire input is `{"ctx": ToolCtx, ...}`. Outputs are 02's Out models, unchanged. Every handler first reads the RunItem of `ctx.run_id`, and returns `INVALID_INPUT` when it is missing, when `ctx.scenario_id` differs from the item, or (for the two Coder tools) when the status is not `running` or `ctx.generation != generation_current`.

| Tool | Wire input after ctx | Handler steps |
|---|---|---|
| get_scenario | none | Read `scenarios/<scenario_id>/scenario.json`; apply `public_scenario`; return `scenario_id`, `cluster`, `goals`, `search_stats`. |
| get_leaderboard | `top_n` (1 to 10, default 5) | Query the run's candidates; keep those with `sim_result`; `rank` them with the scenario goals; return the first `top_n` as LeaderEntry (`status` = `state`, `scores` = `sim_result.scores`). |
| get_results | `candidate_ids` (at most 10) or null | null means every candidate of `ctx.generation`. Keep those with `sim_result`; `rank` them; return ResultEntry rows with the stored SimResult. |
| query_job_metrics (later) | `candidate_id`, `metric`, `stat`, `group_by` | Read the candidate's `metrics_key` (search split only) with the `csv` module. Group column: `job_class`, `priority`, `tenant`, or `num_tasks` for `gang_size`. Value column: `wait_s`, `jct_s` or `preemptions`; empty cells are skipped. `p50`, `p90`, `p99` use nearest rank (5.2 E3). Rows sorted by group, at most 50, values rounded to 6 places. |
| submit_policy | `source`, `attempt` (1 to 3, set by the wrapper) | `attempt > 3`: `LIMIT`. `validate_policy(source)`. If ok: put the source at `policies/<run_id>/<generation>/<candidate_id>.py`. If not ok: store nothing (an earlier valid source stays). Return `valid`, `errors`, `source_key` (always the canonical key), `source_sha256` and `bytes` of this submit, `attempt`. |
| smoke_sim | `source_key` (set by the wrapper from the last valid submit) | `source_key` must equal the canonical key for ctx, else `INVALID_INPUT`. Atomic `ADD smoke_count 1` with condition `smoke_count < SMOKE_CAP_FACTOR * k * generations`, else `LIMIT`. Read the source (`NOT_FOUND` if absent). Read the scenario and the smoke slice. One envelope call (F4) with split `smoke`, seed 0. Return `{ok: true, result}`; an envelope failure returns `UNAVAILABLE`. |
| memory_search (later) | `family` or null, `top_k` (1 to 5, default 3) | MVP: return `UNAVAILABLE`. Later: 02 §3.9 mapping; list the events of actor `shape_key`, filter by family, newest first. |
| memory_write (later) | `candidate_id`, `lesson`, `note` | MVP: return `UNAVAILABLE`. Later: build the MemoryRecord from the CandidateItem (family, title, scores, status) and store one event; return `record_id`. |

Example wire input of `submit_policy`:

```json
{"ctx": {"run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "generation": 1, "candidate_id": "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF"}, "source": "def schedule(state):\n    return []\n", "attempt": 1}
```

`CandidateDraft` reading that follows from this (02 §3.5 keeps its fields): `source_key` and `source_sha256` are those of the last VALID submit, or null; `coder_status` is `submitted` when at least one submit was valid.

**F8 ProposeRequest v1** (02 §3.2 plus `candidate_ids`; `ProposeResponse` is unchanged)

```python
class ProposeRequest(BaseModel):
    entry: Literal["propose"]; run_id: str; scenario_id: str; generation: int   # >= 0
    k: int                       # 0..6; 0 only when final is true
    final: bool
    prior_report: CriticReport | None
    candidate_ids: list[str]     # len == k; candidate_ids[i] is the id of coder i; [] when final
```

```json
{"entry": "propose", "run_id": "run_01JF2M4R7Y8P3D6G9H2S5T0WBE", "scenario_id": "scn_01JF2K8Q9Z6W4T0V3N5B7M1XAC", "generation": 1, "k": 2, "final": false, "prior_report": null, "candidate_ids": ["cand_01JF2M6C1N4Q8X5Z7K3V9A0RDF", "cand_01JF2M6C1N4Q8X5Z7K3V9A0RDG"]}
```

`run_coder(i)` takes `candidate_ids[i]`. Agents code mints no candidate id. A coder that fails still returns a draft with that id and `coder_status: "agent_error"`.

**F9 Data bucket layout** (replaces 04 §3.4 for bucket `data`; the `web` bucket layout of 04 §3.4 stays)

```text
uploads/<scenario_id>/scenario | search | smoke | holdout     staged browser PUTs; the api deletes them at validate;
                                                              lifecycle rule: expire after 1 day (05)
scenarios/<scenario_id>/scenario.json                         01 section 3.14; written by the api validate route
scenarios/<scenario_id>/slices/search.jsonl[.gz]
scenarios/<scenario_id>/slices/smoke.jsonl[.gz]
scenarios/<scenario_id>/holdout/holdout.jsonl[.gz]            never readable by role "tools"
policies/<run_id>/<generation>/<candidate_id>.py              last valid submit; written by submit_policy only
results/<run_id>/<generation>/<candidate_id>/<split>/result.json       written by 03
results/<run_id>/<generation>/<candidate_id>/<split>/job_metrics.csv   written by 03
artifacts/, tmp/                                              05 (05 section 6)
```

`<split>` is `search` or `holdout`. `baselines.json`, `holdout/baselines.json` and `ingest_report.json` of 01 §3.14 stay in the local ingest folder in the MVP. default: not uploaded; change if the leaderboard should show baseline rows: then add them as two more upload parts.

**F10 Register step** (03 §7 Flow A `register_g{g}`, final form). For index i in 0..k-1, with `cid = candidate_ids[i]` and the Plan idea at index i (absent when the Planner failed):

1. Put the CandidateItem with `state: "drafted"` and the idea fields, condition `attribute_not_exists(pk)`. A failed condition means a replay; go on.
2. Read the object at `policies/<run_id>/<generation>/<cid>.py`.
3. Object present: compute `policy_bytes` and `policy_sha256`; call `validate_policy`. ok: update to `queued`. Not ok: update to `static_rejected` with `static_errors`.
4. Object absent: update to `static_rejected` with `static_errors: ["V000: no valid source (coder_status=<value or missing>)"]`.
5. Every update has the condition `state = drafted`, so a replay changes nothing.

A propose response with `status: "error"` and no drafts still registers k items, all `static_rejected`. The run goes on to the next generation; it fails only when the propose step itself fails after its retries (03 §10).

**F11 Tool error codes** (02's ToolError; 04's handler code is kept as the first word of `message`)

| 04 code (04 §3.6) | ToolError.code |
|---|---|
| BAD_INPUT, POLICY_TOO_LARGE, RUN_NOT_ACCEPTING | INVALID_INPUT |
| NOT_FOUND, METRICS_NOT_AVAILABLE | NOT_FOUND |
| SUBMIT_LIMIT, RESPONSE_TOO_LARGE, smoke_limit_reached (03 §9) | LIMIT |
| HOLDOUT_FORBIDDEN | DENIED |
| MEMORY_UNAVAILABLE, envelope failure in smoke_sim | UNAVAILABLE |
| INTERNAL | INTERNAL |

```json
{"ok": false, "error": {"code": "INVALID_INPUT", "message": "RUN_NOT_ACCEPTING: run is not running or the generation is closed"}}
```

### 5.2 Simulator readings pinned

Source: `fixture-check.md` section 3. It lists 8 places where 01's simulator rules allow two readings. The numbers are that file's item numbers. `tiny20` does not tell the two readings apart for items 2, 4, 5, 6 and 7, so this section pins them and task INT-02 adds one golden case for each. Items 1, 3 and 8 are pinned by `tiny20` already and are listed as traps.

Pinned readings (the reading 01's text intends):

| Item | Pinned reading | 01 section |
|---|---|---|
| P2 Gang node order | The `nodes` list passed to `Plan.place` is used in the given order for every task of the job. It is sorted once per job by the caller and is never re-sorted between tasks. | §3.13 ("The node order of a gang is computed once per job"), §3.10 `Plan.place` |
| P4 `free_whole` | The number of GPUs on the node whose free value is exactly 1000. It is not `free_milli // 1000`: two half-free GPUs count as 0. | §3.10 Node fields and `fits` |
| P5 Shared-task GPU pick | Among the GPUs with `free >= gpu_milli`, take the one with the smallest `free`, then the lowest id. It is not the lowest id that fits. | §3.10 `pick_gpus` |
| P6 `frag` denominator | Always divide the integral by the slice's `window_s` (W), also when the run ends before W. Nothing is added after the last event. | §3.8 `frag`, §7.1 step 4d |
| P7 `frag` at an event time with no `schedule` call | Step 4d runs at every event time, using the state after the FINISH events (and after the scheduling pass when there is one). | §7.1 step 4d |

Golden cases for task INT-02 (file `sim/tests/test_golden_readings.py`). The expected values were worked by hand by the integrator from 01 §3.8, §3.10 and §7.1; the first run of INT-02 is their machine check.

| Case | Setup | Expected | The other reading would give |
|---|---|---|---|
| P2 | Nodes n1 with 2 free GPUs and n2 with 3. One job with 2 tasks of 1 GPU each. The policy sorts nodes once by `(-free_milli, node_id)` and calls `plan.place(job, nodes)`. | Both tasks on n2. | Task 1 on n1 (after task 0 both nodes have 2 free, and n1 sorts first). |
| P4 | One node with free milli per GPU `(500, 500, 1000, 0)`. A job with one task of 2 whole GPUs. | `free_whole == 1`; `fits` is False. | `free_whole == 2`; `fits` is True. |
| P5 | One node with free milli per GPU `(1000, 500, 700)`. A shared task with `gpu_milli` 500. | `pick_gpus` returns `(1,)`. | `(0,)`. |
| P6 | Cluster: one node with 2 GPUs. Task classes: one class of 2 whole GPUs, weight 1.0. `window_s` 400. One job: 1 task, 1 GPU, submit 0, duration 100. FIFO policy. | `frag == 0.125` (0.5 for 100 s, divided by 400). | 0.5 (divided by 100). |
| P7 | Same cluster, class and window as P6. Two jobs at submit 0, each 1 task of 1 GPU: jA duration 100, jB duration 300. FIFO policy. | `frag == 0.25` (0 until 100, then 0.5 from 100 to 300, divided by 400). `schedule_calls == 1`. | 0.0. |

Easy to get wrong (pinned by `tiny20`, so the J-06 golden test already fails on the wrong reading):

- E1 Gang fit check in `Plan.place` (01 §3.10, §3.13): task k checks fit on the live plan state, after tasks 0 to k-1 of the same job were placed. It does not check the snapshot that the caller's list holds.
- E3 Percentile (01 §3.8 `pct`): nearest rank, with the rank computed in integers: `rank = (p * n + 99) // 100`, value `sorted(xs)[rank - 1]`, and 0 when `n == 0`. Do not use `statistics.median`, a linear-interpolation percentile, or `math.ceil(p / 100 * n)` (float error). The `query_job_metrics` handler uses the same formula.
- E8 A run that starts exactly at W (01 §3.8 `overlap`): the overlap of `[700, 800]` with `[0, 700]` has length 0, so the run adds nothing to `gpu_util`.
- Also pinned by `tiny20`: FINISH events before ARRIVAL events at the same time, then one `schedule` call (01 §7.1 step 4); FIFO stops at the first job that does not fit (01 §3.13); Best-Fit sorts the nodes again for each job (01 §3.13); a gang is all or nothing (01 §3.10).

The `tiny20` numbers of 01 §14.1 stay as they are. They were re-derived by hand in `fixture-check.md` and not yet by a machine; the first run of task J-06 is the machine check.

### 5.3 Overrides table: where each component file is stale

One row per place where a component file's text is overturned. If you open a component file, read its rows here first. "X" points to the conflict row, "F" to the final shape in 5.1.

**01-judge.md**

| Section | Old text or shape | New shape |
|---|---|---|
| §3.1 Scenario | No `search_stats` field | Add `search_stats` (F5). X09. |
| §3.5, §5, §19 exports | `validate_policy`, `run_sim`, `rank`, `public_scenario` | Add `validate_scenario`, `validate_slice`, `constructed_result`, `compute_search_stats`, and the module `gridarena_sim/server.py` (F4, F5). X35, X37. |
| §3.6, §7.3 step 11, §8 | `ingest --upload` copies the tree to `GRIDARENA_DATA_BUCKET` with boto3; the id made by ingest is the scenario id | MVP ingest writes a local folder only. The web form uploads it and the api mints the stored id. `--upload` is later (J-15) and calls the api. `GRIDARENA_DATA_BUCKET` is dropped. X48. |
| §3.6, §7.3 slice names | Any uri relative to the scenario folder | The three uris are fixed (C4): `slices/search.jsonl[.gz]`, `slices/smoke.jsonl[.gz]`, `holdout/holdout.jsonl[.gz]`. |
| §3.7 V002, §3.10 `sdk.md` ("Python 3.12"), §4 row 4, §16, §19 (image line) | Python 3.12 | Python 3.13 in the grammar check, in the `sdk.md` text and in the image. X23. |
| §4 row 6, §19 (holdout line) | Holdout scoring of the "top 3 valid candidates" | Top min(3, number of valid) (03 change 1, accepted in section 3; C2). |
| §3.14 | `baselines.json`, `holdout/baselines.json`, `ingest_report.json` in the bucket | Local folder only in the MVP (F9). |
| §4 row 1 | 03 puts files in a folder and runs the command | The sim server inside the image does that; 03 sends one POST (F4). X07. |
| §7.3 | Steps 1 to 11 | New step after 9: compute `search_stats` (F5). |
| §8 | `GRIDARENA_SIM_WALL_BUDGET_S` set by 03 in the sandbox environment | Set by the sim server to `wall_s - 10` (F4). |
| §12 | Rows for the person's profile, orchestrator, tools and api | Section 8. The upload row is dropped; the holdout deny path is `scenarios/*/holdout/*`. |
| §15 J-14, J-15 | J-14 depends on J-13; J-15 is MVP | J-14 depends on INT-05. J-15 is later and changed (section 7). |
| §18 P4 | New violation kind | Rejected (section 3). |

**02-agents.md**

| Section | Old text or shape | New shape |
|---|---|---|
| §3.2 ProposeRequest | No `candidate_ids` | F8. X18, X33. |
| §3.2 examples, §3.8 example | `source_key` `runs/<run_id>/<candidate_id>/policy.py` | `policies/<run_id>/<generation>/<candidate_id>.py`. X20. |
| §3.5, §7 step 3, §6 | "candidate_id minted by code at coder start"; "orphan S3 objects expire by a bucket rule" | The id comes from `candidate_ids[i]`. Ids are stable across a retried call, so there are no orphans and no bucket rule. X18. |
| §3.5 CandidateDraft | `source_key`, `source_sha256` "from the last submit_policy reply" | From the last VALID submit, else null (F7). |
| §3.3 CritiqueRequest | `candidate_ids`: candidates in a final C5 state | Only candidates in `valid`, `invalid`, `timeout`, `error`. X53. |
| §3.8 last paragraph | `schemas.json` = model-input schemas | `schemas.json` = wire schemas: ctx, model input, wire fields (F7). X52. |
| §3.8 submit_policy, smoke_sim | Wire fields not fully named | submit_policy wire adds `attempt`; smoke_sim wire carries `source_key` (F7). A not-valid submit stores nothing. |
| §3.11 TokenProvider | scope `gridarena/<role>`; `AgentClients` read from secret `agent_clients` | scope `gridarena-tools/<role>`; client secrets read with `cognito-idp:DescribeUserPoolClient` for `AGENT_CLIENT_ID_*` in `COGNITO_USER_POOL_ID`. X21, X22. |
| §3.14 `cfg.model_api_key` | Read from Secrets Manager only | Deployed: from `MODEL_API_KEY_SECRET_ARN`. Local live calls: from the file named by `MODEL_API_KEY_FILE`. X34. |
| §4 rows 11 and 14 | scopes `gridarena/<role>`; `MODEL_*` names | As above; env names of section 10.2. |
| §5 | `agents/pyproject.toml` only | Unchanged. 05's default paths lose (section 6.3). |
| §8 | `MODEL_API_KEY_SECRET_ID`, `AGENT_CLIENTS_SECRET_ID`, `GATEWAY_URL`, `LEDGER_TABLE` | `MODEL_API_KEY_SECRET_ARN`, `AGENT_CLIENT_ID_PLANNER/_CODER/_CRITIC` with `COGNITO_USER_POOL_ID`, `TOOLS_GATEWAY_URL`, `TABLE_LEDGER`. Add `MODEL_API_KEY_FILE`. X31. |
| §10.1 | "Ledger write failure ... 03 then stops the run" | 03 ends the run `failed` with code `LEDGER_UNAVAILABLE` when `usage.ledger_written` is false. Ruled in section 4 row X55. |
| §12 | `GetSecretValue` on `agent_clients` | Removed. Add `cognito-idp:DescribeUserPoolClient` (section 8). |
| §13 | Fake Gateway: submit_policy "calls validate_policy when sim/ is importable" | `sim` is always installed as a path dependency in dev; the fake follows F7 (stores nothing, returns the canonical key). |
| §15 A2, A10, A11 to A14 | A2 depends on A1; A10 depends on "05 deploy"; tags | A2 depends on A1 and INT-03. A10 depends on A8, A9, INF-16. A11 to A14 stay later (section 7). A13 also depends on INF-14, because it adds the harness command to `pr.yml` (section 6.4). |
| §16 | Python 3.12 | Python 3.13 for the agents package and the agents Runtime. X23. |
| §17 U2 fallback | scope pattern `*gridarena/critic*` | `*gridarena-tools/critic*`. |
| §18 P1 | Secret `agent_clients` | Rejected (section 3). |
| §3.1 ErrorCode (later) | Ten codes | Task INT-20 adds `MODEL_SPEND_CAP`, not retryable. X44. |

**03-orchestration.md**

| Section | Old text or shape | New shape |
|---|---|---|
| §2 D6 | Progress blob on the run item | Dropped; the api counts at read time. X30. |
| §2 D11 | Ids from (run seed, generation, index) | `derive_candidate_id(run_id, generation, index)` (F6). X18. |
| §3 OWN-1 | RunStartEvent with `idempotency_key` and `config.budget_usd` | F3. X04. |
| §3 OWN-3 | RunItem | F1. X01. |
| §3 OWN-4 | CandidateItem | F2; holdout in HoldoutItem (04 §3.3). X02, X28. |
| §3 OWN-5 | Body {sim_job, scenario, limits}; response = SimResult | F4. X06, X07. |
| §3 OWN-6 | ApprovalCallback {action, scope, new_budget_usd, champion_id} | 04 §3.5 ApprovalDecision; the `approval` map of 04 §3.3. X03. |
| §3 OWN-7, §7 Flow C | smoke event {run_id, scenario_id, policy_source, seed}; raw outputs; cap 10 per run; 120 s wall | F7: wire {ctx, source_key}; 02's SmokeSimOut and ToolError; cap `SMOKE_CAP_FACTOR * k * generations`; 30 s wall, one attempt. X08, X29, X50. |
| §4 NEEDS 4 | propose and critique payload fields | 02 §3.2 with F8, and 02 §3.3. X33. |
| §4 NEEDS 7, §7 Flow D cancel, §6 cancel rows | The api stops the execution, writes `cancelled`, terminates MicroVMs | The api sets a flag (and sends decision `cancel` to a waiting run). 03 reads the flag in `check_cancel`, writes `cancelled` and `ended_at`. X25. |
| §5 | Folder `orchestrator/app/`; `progress.py`; item models in `state.py` | Package `orchestrator/gridarena_orchestrator/`; no `progress.py`; `state.py` imports the item models and key builders from `gridarena_store` (04) and keeps the transition guard. X32. |
| §6 first paragraph | CriticReports in S3 at `runs/{run_id}/g{generation}_critique.json` | CriticItem (04 §3.3) with 02's CriticReport. X17. |
| §6 candidate table | Writes `validation`, `sim.search`, `sim.holdout`, `runs.live_microvms` | Writes per F2; holdout results go to HoldoutItems; no `live_microvms`. The sandbox step terminates its MicroVM in a `finally`. |
| §6 run table | "none to queued" put by the start flow; `config.budget_usd` raised; cancel rows written by 04 | The api puts the item; 03 never writes a budget; 03 writes `cancelled`. X26. |
| §7 Flow A | Steps init to final | Add `check_cancel` before every step. `register` per F10. `critique` only when `CRITIQUE_ENABLED=1` and at least one candidate has a SimResult; it writes the CriticItem and `critic_note`. `holdout_sim` writes HoldoutItems. `propose_champion` opens the wait only when a holdout result is valid. `final` writes `champion_id` and ScenarioItem `champion` (04 §3.1 Champion). |
| §7 Flow D wake | budget approve "resumes with the raised budget" | 03 re-reads the ledger; if `usd_est >= budget_usd` still holds, it opens a new budget approval. Decision `cancel` ends the run `cancelled`. |
| §7 Flow E, §15 T3 "lands start_run" | 03 describes and builds the start flow | 04 §3.2 and §7 F3 own it (task W06). X51. |
| §7 Flow A (later) | No final propose step after the last critique | Later task INT-19 adds the step `final_propose`: one propose call with `final: true`, `k: 0`, `candidate_ids: []`, run only when `FINAL_PROPOSE_ENABLED=1`. 02 P3, X42. |
| §9, §10 | No handling of `usage.ledger_written: false` | The run ends `failed` with error code `LEDGER_UNAVAILABLE`, with no retry (task INT-10). X55. |
| §8 | `SIM_IMAGE_ARN`, `AGENTS_RUNTIME_ENDPOINT`, `SMOKE_MAX_PER_RUN`, `MAX_SLICE_BYTES` | `SIM_MICROVM_IMAGE_PARAM` with `SIM_MICROVM_ROLE_ARN`, `AGENTS_RUNTIME_ARN`, `SMOKE_CAP_FACTOR`, `MAX_ENVELOPE_BYTES`. New: `CRITIQUE_ENABLED`, `FINAL_PROPOSE_ENABLED`, `SMOKE_WALL_TIMEOUT_S`. X31, X54. |
| §9 | smoke returns `{ok: false, errors}` or `{error: "smoke_limit_reached"}` | ToolError (F11). |
| §12 | Logical action names | Section 8. |
| §15 03-T1, 03-T3, 03-T7 | T1 depends on nothing; T3 on "sim package importable (01)"; T7 later | T1 depends on W02. T3 depends on 03-T1, INT-07, J-09. T7 is MVP. |
| §18 changes 2 and 3 | run_id in the smoke input; 04 terminates MicroVMs | Changed and rejected (section 3). |

**04-webapp.md**

| Section | Old text or shape | New shape |
|---|---|---|
| §2 D8, D9, §7 F8 row, §17 U6 | DuckDB over Parquet, structured SQL | Standard `csv` module over `job_metrics.csv` (F7). DuckDB is not used; U6 is closed. X12. |
| §2 D10, §7 F6, §3.1 CancelRequest | `force: true` stops the execution and the api writes `cancelled` | MVP: `force: true` returns 400 `FORCE_NOT_AVAILABLE`; the Run page has no "Force stop" button. Later: task INT-24. X25. |
| §3.1 ScenarioCreateResponse example | Upload keys `uploads/<id>/<split>.parquet` | Staging keys `uploads/<scenario_id>/scenario`, `/search`, `/smoke`, `/holdout` (F9). X05. |
| §3.1 CandidateView | `idea` from the item | `idea` = the item's `title` (F2). |
| §3.3 RunItem, CandidateItem | Shapes of 04 | F1 and F2. X01, X02. |
| §3.3 CriticItem example | `report: {generation, notes: [...]}` | `report` = 02's CriticReport (02 §3.6). X16. |
| §3.3 CounterItem, §6 A15, §8 `MAX_SUBMITS_FACTOR` | Submit counter per generation | Dropped. X29. |
| §3.4 bucket `data` | Parquet slices, `jobs.parquet` | F9. X40. |
| §3.6 | Handler gets the tool's input properties; ten tool codes | The event is the wire input with `ctx` (F7); codes per F11. `dispatch` routes `smoke_sim` to `gridarena_orchestrator.smoke.handle`. X41, X49, X52. |
| §4 N1 | Slice = {key}; Parquet; `validate_scenario` assumed | 01's Slice and JSON Lines; `validate_scenario` and `validate_slice` exist after INT-01. X05, X35. |
| §4 N3 | `results` is a dict | List of {candidate_id, result}. X45. |
| §4 N5, §18 P4 | `jobs.parquet` | `job_metrics.csv`. X06. |
| §4 N9, §7 F3 step 3 | Payload `{"run_id"}` | F3. X04. |
| §4 N13, §6 writer table "LedgerItem counters: 02 and 03" | Two writers | The agents Runtime only. X24. |
| §4 N14 to N20, §7 F8 table | 04's assumed tool shapes and steps | 02 §3.8 and F7. X09 to X15. |
| §4 N21 | CriticReport {generation, notes} | 02 §3.6. X16. |
| §4 N23, §18 P5 | Logical name `memory`; namespace prefix | `agent_memory`; 02 §3.9 mapping; `MEMORY_NAMESPACE_PREFIX` is dropped. X15, X43. |
| §4 N26, §7 F2 steps 1 to 5 | Four Parquet-era parts; api "sets each `slices.<split>.key`" | Parts: `scenario.json` and the three slice files of the ingest folder. Validate: all four staged, sizes, JSON parse, set `scenario_id` to the server id, `validate_scenario`, `validate_slice` for each split, copy each slice to `scenarios/<id>/<uri>`, write `scenario.json`, delete the uploads, set `ready`. X48. |
| §5 `judge_port.py` | Imports `validate_scenario`, `validate_policy`, `rank`, `set_slice_key` | Imports `validate_scenario`, `validate_slice`, `validate_policy`, `rank`, `public_scenario`. No `set_slice_key`. |
| §6 writer table | CandidateItem created by tools; RunItem `cancelled` by api | CandidateItem created by 03 only; the api never writes `cancelled` in the MVP. X19, X25. |
| §8 | `APP_ENV`; `MAX_SLICE_BYTES` 52428800; `tools` 1024 MB and 30 s | `GRIDARENA_ENV`; `MAX_SLICE_BYTES` 16777216; `tools` 512 MB and 60 s. X31, X50, X54. |
| §11 holdout wall, §12 deny row | Deny on `scenarios/*/slices/holdout/*` | Deny on `scenarios/*/holdout/*` and `results/*/holdout/*`. |
| §12 | `tools` may Put and Update candidates | `tools` reads candidates only (section 8). |
| §13 Judge, Orchestrator | Built-in stand-ins when `sim` is missing; ScriptedOrchestrator calls `dispatch("submit_policy")` to create candidates | No stand-ins: `sim` is a path dependency. ScriptedOrchestrator writes the F1 and F2 items through `gridarena_store`, as 03 does. |
| §15 W09, W21, W12, W14 | W09 and W21 later; W12 with DuckDB; W14 depends on W08 | W09 and W21 are MVP; W12 is later, without DuckDB; W14 depends on W09 (section 7). |
| §18 P1, P3 | Table `scenarios`; submit_policy creates the item | Rejected (section 3). |

**05-infra.md**

| Section | Old text or shape | New shape |
|---|---|---|
| §3 I-02 example | Model ids `claude-haiku-4-5`, `claude-sonnet-4-5` | 02 §2 D7: `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`. |
| §3 I-03 table | agents get no `TABLE_*`; no `AUTH_MODE`, `COGNITO_CLIENT_ID` | Section 10.2: agents get `TABLE_LEDGER`; api gets `AUTH_MODE`, `COGNITO_CLIENT_ID`. X24, X31. |
| §3 I-05 | PermissionRow has no effect field; "the integrator pastes them unchanged" | PermissionRow gains `effect?: "Allow" \| "Deny"` (default Allow). The rows are translated in section 8. RULED BY INTEGRATOR. |
| §3 I-13 | CI commands | Section 6.4. X47. |
| §3 I-14 | Workspace limits dev $20, prod $40 | default: one workspace `gridarena-dev` with limit $60 while no prod stage exists; change when task DEP-06 creates prod: dev $20, prod $40. |
| §3 I-15, §13 | `MODEL_PROVIDER=fake`, `AUTH_TEST_BYPASS` | `MODEL_PROVIDER=anthropic` with `FAKE_MODEL_SCRIPT` and `FAKE_GATEWAY=1`; `AUTH_MODE=local`. No `AUTH_TEST_BYPASS`. X34. |
| §4 N-02, N-03, N-04, N-08, N-09 | Default handler and file paths | Section 6.3. No `agents/requirements.txt`: the build installs `./agents`. X32. |
| §4 N-06 | 03 gives the image source dir and probe | `sim/image/`, `gridarena_sim.server`, `POST /probe-egress` (F4). X37. |
| §6 data bucket | No `uploads/` rule, no CORS | Lifecycle: expire `uploads/` after 1 day. CORS: `PUT` from the web origin and `localDevOrigin`, header `Content-Type`. X39. |
| §7.1 | All Lambdas with default settings | api 512 MB, 29 s; tools 512 MB, 60 s; orchestrator 512 MB, 900 s per invocation, durable execution timeout 8 days, alias `live`. RULED BY INTEGRATOR for the orchestrator values. |
| §7.3 step 2 | `build/lambda/{api,tools,orchestrator}` without contents | Section 6.2. X41. |
| §7.3 `config.json` | Keys apiUrl, cognitoDomain, webClientId, region, env | 04 §3.4 keys. X46. |
| §7.7 | Bootstrap and deploy dev and prod | MVP: dev only (task DEP-01). Prod is task DEP-06. |
| §12 | "The integrator appends the rows" | Section 8 is the full table. |
| §14.1 `secrets.test.ts` | Rejects `MODEL_API_KEY_FILE`, `AUTH_TEST_BYPASS`, `MODEL_PROVIDER=fake` | Rejects `MODEL_API_KEY_FILE`, `FAKE_MODEL_SCRIPT`, `FAKE_GATEWAY`, `AUTH_MODE=local` on any deployed compute. |
| §15 | depends_on with N-xx labels; INF-15 done by "a push to main" | Task ids only; INF-15 is done by `actionlint`; the push is task INF-16 (section 7). |
| §18 P3 | `MODEL_PROVIDER=fake` | Rejected part (section 3). |

## 6 Repo tree, module names, handler paths

### 6.1 Repo tree

One repo, `gridarena`. File lists inside each folder are in the component file's section 5; the differences are in 5.3.

```text
gridarena/
  README.md
  .env.example                      one name per value (section 10.2); local fakes on
  .github/workflows/pr.yml  deploy.yml      .github/dependabot.yml          (05 section 5)
  design/                           this folder; DESIGN.md wins
  sim/                              01. Python packages gridarena_sim and gridarena_sdk; standard library only
    pyproject.toml  sdk.md  schemas/
    gridarena_sdk/                  types.py helpers.py plan.py
    gridarena_sim/                  schema.py validate.py loader.py engine.py apply.py metrics.py rank.py run.py
                                    ingest.py slices.py ulid.py server.py baselines/
    image/entrypoint.sh             starts: python -m gridarena_sim.server --host 0.0.0.0 --port 8080
    tests/                          fixtures/tiny20, tiny20_quota, policies, v2023_mini, readings
  agents/                           02. Python package gridarena_agents
    pyproject.toml
    gridarena_agents/               app.py local.py config.py contracts.py graphs.py steps.py prompts.py record.py
                                    prompts/ tools/ models/
    policies/gridarena.cedar  policies/tests.json
    fakes/  evals/  tests/
  orchestrator/                     03. Python package gridarena_orchestrator
    pyproject.toml                  path dependencies: ../api (gridarena_store), ../sim
    gridarena_orchestrator/         handler.py steps.py sandbox.py state.py ledger.py smoke.py config.py
    tests/
  api/                              04. Python packages gridarena_store, gridarena_api, gridarena_tools
    pyproject.toml                  path dependency: ../sim
    gridarena_store/  gridarena_api/  gridarena_tools/  seed/  tests/
  web/                              04. React, Vite, TypeScript
  infra/                            05. CDK in TypeScript: bin/ config/ lib/ scripts/ test/
```

Import rules: `gridarena_sim` and `gridarena_sdk` import nothing from the repo. `gridarena_store` imports `gridarena_sim` only in `judge_port.py`. `gridarena_orchestrator` imports `gridarena_store` and `gridarena_sim`. `gridarena_tools` imports `gridarena_store`, and `gridarena_orchestrator.smoke` for the one tool. `gridarena_agents` imports none of the others at run time: it treats SimResult, cluster and goals as plain dicts; its tests copy `sim/sdk.md` and may call `validate_policy`.

### 6.2 Deploy bundles (built by `infra/scripts/build-artifacts.sh`)

| Bundle | Contains | Entry |
|---|---|---|
| `build/lambda/api/` | `gridarena_api`, `gridarena_store`, `gridarena_sim`, `gridarena_sdk`, pip dependencies | `gridarena_api.main.handler` |
| `build/lambda/tools/` | `gridarena_tools`, `gridarena_store`, `gridarena_orchestrator` (only `smoke.py`, `sandbox.py`, `config.py` are used), `gridarena_sim`, `gridarena_sdk`, pip dependencies | `gridarena_tools.handler.lambda_handler` |
| `build/lambda/orchestrator/` | `gridarena_orchestrator`, `gridarena_store`, `gridarena_sim`, `gridarena_sdk`, the durable execution SDK, pip dependencies | `gridarena_orchestrator.handler.handler` |
| `build/agents/` | `gridarena_agents` with `prompts/` and `tools/schemas.json`, pip dependencies (`pip install ./agents --target build/agents`) | Runtime entry module `gridarena_agents.app` |
| `build/sim-image.zip` | `gridarena_sim`, `gridarena_sdk`, `image/entrypoint.sh` | `entrypoint.sh` |
| `web/dist/` | Vite build output | `index.html` |

### 6.3 One path per function and file

| Thing | Path | Owner |
|---|---|---|
| Function `api` handler | `api/gridarena_api/main.py` : `handler` | 04 |
| Function `tools` handler | `api/gridarena_tools/handler.py` : `lambda_handler`. It reads the tool name from the client context and calls `dispatch(tool_name, args)` in the same module; `dispatch` holds the routing of all eight tools (04 §3.6). | 04 |
| `smoke_sim` handler (inside `tools`) | `orchestrator/gridarena_orchestrator/smoke.py` : `handle(wire_args: dict) -> dict` | 03 |
| Function `orchestrator` handler | `orchestrator/gridarena_orchestrator/handler.py` : `handler` | 03 |
| Runtime `agents` entry | `agents/gridarena_agents/app.py` | 02 |
| Cedar policy and its tests | `agents/policies/gridarena.cedar`, `agents/policies/tests.json` | 02 |
| Tool schemas for the Gateway target `gridarena` | `agents/gridarena_agents/tools/schemas.json` (wire schemas) | 02 |
| Sim server and image entry | `sim/gridarena_sim/server.py`, `sim/image/entrypoint.sh` | 01 code, 03 contract (F4) |
| Table specs for CDK | `infra/lib/specs/tables.ts`, copied from 04 §3.3 | 05 |
| IAM rows | `infra/lib/iam-template.ts` `IAM_ROWS`, from section 8 | 05 |
| Key and id builders | `api/gridarena_store/keys.py`, `ids.py` (the only place that formats table keys, S3 keys and ids) | 04 |

Function settings: Python 3.13, arm64. `api` 512 MB, 29 s. `tools` 512 MB, 60 s. `orchestrator` 512 MB, 900 s per invocation, durable execution timeout 8 days (7 days of approval wait plus 1), alias `live`. Sandbox: 1 vCPU, 2 GB.

### 6.4 CI commands (replaces 05 §3 I-13; all run from the repo root)

| Job | Command | AWS | When |
|---|---|---|---|
| `lint` | `ruff check . && npm --prefix web run lint && npm --prefix infra run lint && actionlint` | no | pull request |
| `sim-golden` | `pytest sim/tests -q` | no | pull request |
| `unit` | `pytest api/tests orchestrator/tests -q && npm --prefix web test && npm --prefix infra test` | no | pull request |
| `agents-fake` | `FAKE_GATEWAY=1 pytest agents/tests -q` | no | pull request |
| `cdk-diff` | `infra/scripts/pr-diff.sh dev` | no | pull request |
| `live-gate-dev` (later, INF-17) | `cd agents && python -m gridarena_agents.local live-policy-check && python -m evals.harness evals/dataset/cases.jsonl` | role `ci_eval` | deploy to dev |

`npm --prefix web test` runs `vitest run`. The `agents-fake` job sets `FAKE_MODEL_SCRIPT` inside each test. The MVP `pr.yml` that task INF-14 writes must not include the eval harness command: `agents/evals/` does not exist until the later task A13. Task A13 itself adds `&& (cd agents && python -m evals.harness evals/dataset/cases.jsonl)` to the `agents-fake` command in `pr.yml`.

## 7 Build plan (one ordered list across all five components)

How to use the plan:

- Do the tasks in table order. The order respects `depends_on`; no task depends on a later one. `depends_on` holds task ids only.
- Task ids `J-`, `A`, `03-T`, `W`, `INF-` are the component files' own tasks; their steps are in that file's section 15, read together with 5.3. `INT-` tasks were added by the integrator: each is an accepted change or a ruling that edits a component, tagged with the file it changes. `DEP-` tasks are deploy stages.
- Stage 1 and stage 3 need no AWS account. Stage 2 and stage 4 need a deploy and name the exact human action.
- "passed" means: exit code 0 and a pytest, vitest or jest summary line with no failed and no error.
- The MVP line comes from one demo path: upload a scenario, start a run, watch the generations, open the leaderboard, approve the champion. A task is MVP when that path needs it. So approval (03-T7, W09, W21) is MVP here although three files tagged it later, and the Critic, memory, the eval gate and the prod stage are later. In the MVP the loop runs with `CRITIQUE_ENABLED=0`.
- Every done command runs from the repo root unless it starts with `cd`. Python tasks need `pip install -e "sim[dev]" -e "api[dev]" -e "orchestrator[dev]" -e "agents[dev]"` once.

**Stage 1: local, no AWS, MVP**

| # | Id | depends_on | Files touched | Done command | Expected output | Tag |
|---|---|---|---|---|---|---|
| 1 | J-01 | none | `sim/pyproject.toml`, `sim/schemas/*`, `sim/gridarena_sim/schema.py`, `sim/tests/test_schema.py`, `sim/tests/fixtures/tiny20/*` | `pytest sim/tests/test_schema.py -q` | passed | MVP |
| 2 | INT-01 (edits 01 §3.1, §3.5: `search_stats`, `validate_scenario`, `validate_slice`, `constructed_result`; F4, F5) | J-01 | `sim/schemas/scenario.schema.json`, `sim/gridarena_sim/schema.py`, `slices.py`, `__init__.py`, `sim/tests/test_schema.py`, `sim/tests/fixtures/tiny20/scenario.json` | `pytest sim/tests/test_schema.py -q -k "search_stats or validate_scenario or validate_slice or constructed_result"` | passed, at least 4 tests; `tiny20` `search_stats` equals the F5 example | MVP |
| 3 | J-02 | J-01 | `sim/gridarena_sdk/types.py`, `helpers.py`, `__init__.py`, `sim/tests/test_sdk.py` | `pytest sim/tests/test_sdk.py -q` | passed | MVP |
| 4 | J-03 | J-02 | `sim/gridarena_sdk/plan.py`, `sim/tests/test_plan.py` | `pytest sim/tests/test_plan.py -q` | passed | MVP |
| 5 | J-04 | J-01 | `sim/gridarena_sim/validate.py`, `loader.py`, `sim/tests/test_validate.py`, `sim/tests/fixtures/policies/import_os.py`, `mutate.py` | `pytest sim/tests/test_validate.py -q` | passed | MVP |
| 6 | J-05 | J-03, J-04 | `sim/gridarena_sim/engine.py`, `apply.py`, `baselines/fifo.py`, `bestfit.py`, `sim/tests/test_engine.py` | `pytest sim/tests/test_engine.py -q` | passed | MVP |
| 7 | J-06 | J-05 | `sim/gridarena_sim/metrics.py`, `sim/tests/test_golden_tiny20.py`, `expected_fifo.json`, `expected_bestfit.json` | `pytest sim/tests/test_golden_tiny20.py -q` | passed; FIFO `gpu_util` 0.875, Best-Fit 0.946429. This is the first machine check of the `tiny20` numbers. | MVP |
| 8 | INT-02 (edits 01 §14: golden cases for the readings P2, P4, P5, P6, P7 of 5.2) | J-06 | `sim/tests/test_golden_readings.py`, `sim/tests/fixtures/readings/*` | `pytest sim/tests/test_golden_readings.py -q` | `5 passed` | MVP |
| 9 | J-07 | J-06 | `sim/gridarena_sim/apply.py`, `sim/tests/test_violations.py`, `sim/tests/fixtures/policies/drop_large.py`, `oversub.py`, `gang_half.py`, `quota.py`, `sim/tests/fixtures/tiny20_quota/*` | `pytest sim/tests/test_violations.py -q` | passed | MVP |
| 10 | J-08 | J-07 | `sim/gridarena_sim/apply.py`, `engine.py`, `sim/gridarena_sdk/plan.py`, `sim/tests/test_preempt.py`, `sim/tests/fixtures/policies/churn.py` | `pytest sim/tests/test_preempt.py -q` | passed | MVP |
| 11 | J-09 | J-06 | `sim/gridarena_sim/rank.py`, `sim/tests/test_rank.py` | `pytest sim/tests/test_rank.py -q` | passed | MVP |
| 12 | J-10 | J-07 | `sim/gridarena_sim/run.py`, `sim/tests/test_run_cli.py`, `sim/tests/fixtures/policies/slow.py` | `pytest sim/tests/test_run_cli.py -q` | passed | MVP |
| 13 | J-11 | J-06 | `sim/gridarena_sim/baselines/fgd.py`, `sim/sdk.md`, `sim/tests/test_baselines.py` | `pytest sim/tests/test_baselines.py -q` | passed | MVP |
| 14 | INT-03 (edits 01 §3.7, §3.10, §16: Python 3.13; X23) | J-04, J-11 | `sim/gridarena_sim/validate.py`, `sim/sdk.md`, `sim/pyproject.toml`, `sim/tests/test_validate.py` | `pytest sim/tests/test_validate.py sim/tests/test_baselines.py -q && grep -c "Python 3.13" sim/sdk.md` | passed; grep prints `1` | MVP |
| 15 | INT-04 (edits 01 §4 row 1 and 03 OWN-5: sim server, F4; X07, X37) | J-10, INT-01 | `sim/gridarena_sim/server.py`, `sim/image/entrypoint.sh`, `sim/tests/test_server.py` | `pytest sim/tests/test_server.py -q` | passed: `POST /run` with FIFO on `tiny20` gives status `valid` and a CSV of 21 lines; `slow.py` with `wall_s` 5 gives status `timeout`; `/probe-egress` answers | MVP |
| 16 | J-12 | J-10, J-11 | `sim/gridarena_sim/ingest.py`, `slices.py`, `ulid.py`, `sim/tests/test_ingest.py`, `sim/tests/fixtures/v2023_mini/*` | `pytest sim/tests/test_ingest.py -q` | passed | MVP |
| 17 | J-13 | J-12 | `sim/gridarena_sim/slices.py`, `sim/tests/test_ingest.py` | `pytest sim/tests/test_ingest.py -q` | passed | MVP |
| 18 | INT-05 (edits 01 §7.3: ingest writes `search_stats` and the fixed uris; F5, X48) | J-13, INT-01 | `sim/gridarena_sim/ingest.py`, `slices.py`, `sim/tests/test_ingest.py` | `pytest sim/tests/test_ingest.py -q -k "search_stats or fixed_uris"` | passed | MVP |
| 19 | J-14 | INT-05 | none (run only; first `git clone https://github.com/alibaba/clusterdata`) | `python -m gridarena_sim.ingest --trace-dir clusterdata/cluster-trace-gpu-v2023/csv --name v2023-default --out ./scenarios` | exit 0; prints `scenario_id scn_...`; `ingest_report.json` shows all three baselines `valid` and the slowest search wall time at most 20 s | MVP |
| 20 | W01 | none | `api/pyproject.toml`, `api/gridarena_store/ids.py` (with F6), `keys.py` (F9 keys), `api/tests/test_keys.py` | `pytest api/tests/test_keys.py -q` | passed | MVP |
| 21 | W02 | W01 | `api/gridarena_store/models.py` (F1, F2), `tables.py` (A1 to A14), `api/tests/conftest.py`, `api/tests/test_tables.py` | `pytest api/tests/test_tables.py -q` | passed | MVP |
| 22 | W03 | W01, INT-01 | `api/gridarena_store/blobs.py`, `judge_port.py`, `api/tests/test_blobs.py`, `api/tests/test_judge_port.py` | `pytest api/tests/test_blobs.py api/tests/test_judge_port.py -q` | passed | MVP |
| 23 | W04 | W02 | `api/gridarena_api/app.py`, `main.py`, `settings.py`, `auth.py`, `schemas.py`, `views.py`, `api/tests/test_auth.py` | `pytest api/tests/test_auth.py -q` | passed | MVP |
| 24 | INT-06 (edits 04 §8: env names and limits of 10.2; X31, X54) | W04 | `api/gridarena_api/settings.py`, `api/tests/test_settings.py` | `pytest api/tests/test_settings.py -q` | passed: reads `GRIDARENA_ENV`; `AUTH_MODE=local` refuses to start inside Lambda; `MAX_SLICE_BYTES` default 16777216 | MVP |
| 25 | W05 | W03, W04 | `api/gridarena_api/routes/scenarios.py`, `api/tests/test_scenarios.py` | `pytest api/tests/test_scenarios.py -q` | passed (validate follows the N26 row of 5.3) | MVP |
| 26 | W06 | W04 | `api/gridarena_api/routes/runs.py`, `idempotency.py`, `orchestrator_port.py`, `api/tests/test_runs.py`, `test_idempotency.py`, `test_orchestrator_port.py` | `pytest api/tests/test_runs.py api/tests/test_idempotency.py api/tests/test_orchestrator_port.py -q` | passed (start payload is F3) | MVP |
| 27 | W07 | W06 | `api/gridarena_api/routes/candidates.py`, `routes/leaderboard.py`, `api/tests/test_candidates.py`, `test_leaderboard.py` | `pytest api/tests/test_candidates.py api/tests/test_leaderboard.py -q` | passed | MVP |
| 28 | W08 | W06 | `api/gridarena_api/routes/approvals.py` (cancel), `api/tests/test_cancel.py` | `pytest api/tests/test_cancel.py -q` | passed (flag only; `force: true` gives 400 `FORCE_NOT_AVAILABLE`) | MVP |
| 29 | W09 | W08 | `api/gridarena_api/routes/approvals.py` (approve), `api/tests/test_approve.py` | `pytest api/tests/test_approve.py -q` | passed | MVP |
| 30 | W10 | W02, W03 | `api/gridarena_tools/handler.py`, `guard.py`, `get_scenario.py`, `get_leaderboard.py`, `get_results.py`, `memory_search.py`, `memory_write.py` (both return `UNAVAILABLE`), `api/tests/test_tools_read.py`, `test_holdout_guard.py` | `pytest api/tests/test_tools_read.py api/tests/test_holdout_guard.py -q` | passed (shapes per F7, codes per F11) | MVP |
| 31 | W11 | W10 | `api/gridarena_tools/submit_policy.py`, `api/tests/test_submit_policy.py` | `pytest api/tests/test_submit_policy.py -q` | passed (stores only a valid source; creates no item) | MVP |
| 32 | 03-T1 | W02 | `orchestrator/pyproject.toml`, `orchestrator/gridarena_orchestrator/state.py`, `config.py`, `orchestrator/tests/test_states.py` | `pytest orchestrator/tests/test_states.py -q` | passed | MVP |
| 33 | 03-T2 | INT-04 | `orchestrator/gridarena_orchestrator/sandbox.py`, `orchestrator/tests/fake_sim_server.py`, `test_sandbox.py` | `pytest orchestrator/tests/test_sandbox.py -q` | passed | MVP |
| 34 | INT-07 (edits 03 §3 OWN-5, §7 Flow B: store `result.json` and `job_metrics.csv` at the F9 keys, constructed results; 01 P2, X06) | 03-T2, W01 | `orchestrator/gridarena_orchestrator/sandbox.py`, `orchestrator/tests/test_sandbox.py` | `pytest orchestrator/tests/test_sandbox.py -q -k "metrics or constructed"` | passed | MVP |
| 35 | 03-T3 | 03-T1, INT-07, J-09 | `orchestrator/gridarena_orchestrator/handler.py`, `steps.py`, `ledger.py`, `orchestrator/tests/fake_runtime.py`, `fixtures/*`, `test_loop.py` | `pytest orchestrator/tests/test_loop.py -q` | passed; a two-generation local run with the fake Runtime and the subprocess sandbox scores holdout and ends | MVP |
| 36 | INT-08 (edits 03 §8: env names of 10.2; X31, X54) | 03-T3 | `orchestrator/gridarena_orchestrator/config.py`, `orchestrator/tests/test_config.py` | `pytest orchestrator/tests/test_config.py -q` | passed | MVP |
| 37 | INT-09 (edits 03 §7 Flow A register: F10, partial and missing drafts; 02 P6, X19, X53) | 03-T3 | `orchestrator/gridarena_orchestrator/steps.py`, `orchestrator/tests/test_loop.py` | `pytest orchestrator/tests/test_loop.py -q -k "partial or no_source or replay_register"` | passed | MVP |
| 38 | 03-T4 | 03-T3 | `orchestrator/tests/test_replay.py` | `pytest orchestrator/tests/test_replay.py -q` | passed; no step ran twice after the crash | MVP |
| 39 | 03-T5 | 03-T2, W10 | `orchestrator/gridarena_orchestrator/smoke.py`, `orchestrator/tests/test_smoke.py`, `api/gridarena_tools/handler.py` (route `smoke_sim`) | `pytest orchestrator/tests/test_smoke.py -q` | passed (F7: wrong `source_key` gives `INVALID_INPUT`; over the cap gives `LIMIT`) | MVP |
| 40 | 03-T6 | 03-T3 | `orchestrator/gridarena_orchestrator/ledger.py`, `steps.py`, `orchestrator/tests/test_budget.py` | `pytest orchestrator/tests/test_budget.py -q` | passed | MVP |
| 41 | INT-10 (edits 03 §6, §7 Flow D, §9: after a budget decision re-read the ledger; never write a budget; a propose or critique response with `usage.ledger_written: false` ends the run `failed` with `LEDGER_UNAVAILABLE`; 04 P7, X26, X55) | 03-T6 | `orchestrator/gridarena_orchestrator/steps.py`, `orchestrator/tests/test_budget.py` | `pytest orchestrator/tests/test_budget.py -q -k "reread or ledger_unavailable"` | passed | MVP |
| 42 | 03-T7 | 03-T6 | `orchestrator/gridarena_orchestrator/steps.py` (approval wait, `check_cancel`), `orchestrator/tests/test_approval_cancel.py` | `pytest orchestrator/tests/test_approval_cancel.py -q` | passed | MVP |
| 43 | INT-11 (edits 03 §3, §6, §7: 04's approval map and ApprovalDecision, the `cancel` decision, HoldoutItem and CriticItem writes, champion writes; 04 P6, X03, X28, X36) | 03-T7 | `orchestrator/gridarena_orchestrator/steps.py`, `state.py`, `orchestrator/tests/test_approval_cancel.py`, `test_loop.py` | `pytest orchestrator/tests/test_approval_cancel.py orchestrator/tests/test_loop.py -q -k "decision or cancel_flag or champion or holdout_item"` | passed | MVP |
| 44 | A1 | none | `agents/pyproject.toml`, `agents/gridarena_agents/contracts.py`, `agents/tests/test_contracts.py` | `cd agents && pytest tests/test_contracts.py -q` | passed | MVP |
| 45 | A2 | A1, INT-03 | `agents/gridarena_agents/prompts.py`, `prompts/*.md`, `agents/tests/test_prompts.py` | `cd agents && pytest tests/test_prompts.py -q` | passed, including the `sdk.md` bytes check | MVP |
| 46 | A3 | none | `agents/policies/gridarena.cedar`, `tests.json`, `agents/tests/test_cedar.py` | `cd agents && pytest tests/test_cedar.py -q` | `7 passed` | MVP |
| 47 | A4 | A1 | `agents/gridarena_agents/tools/schemas.json`, `wrappers.py`, `transport.py`, `record.py`, `agents/tests/test_wrappers.py` | `cd agents && pytest tests/test_wrappers.py -q` | passed | MVP |
| 48 | INT-12 (edits 02 §3.8: `schemas.json` holds the wire schemas; wrappers add `attempt` and `source_key`; X52) | A4 | `agents/gridarena_agents/tools/schemas.json`, `wrappers.py`, `agents/tests/test_wrappers.py` | `cd agents && pytest tests/test_wrappers.py -q -k wire` | passed | MVP |
| 49 | A5 | A3, A4 | `agents/fakes/fake_gateway.py`, `fakes/fixtures/*`, `agents/gridarena_agents/local.py` (deny-demo) | `cd agents && FAKE_GATEWAY=1 python -m gridarena_agents.local deny-demo` | prints `critic -> submit_policy: DENIED` and `critic -> query_job_metrics: ALLOWED` | MVP |
| 50 | A6 | A1 | `agents/gridarena_agents/models/*`, `agents/fakes/scripted_model.py`, `agents/tests/test_provider.py` | `cd agents && pytest tests/test_provider.py -q` | passed | MVP |
| 51 | INT-13 (edits 02 §3.11, §3.14, §8, §12: env names of 10.2, client secrets by `DescribeUserPoolClient`, scope `gridarena-tools/<role>`, `MODEL_API_KEY_FILE`; 05 P7, 05 P3, X21, X22, X31, X34) | A6 | `agents/gridarena_agents/config.py`, `agents/tests/test_config.py` | `cd agents && pytest tests/test_config.py -q` | passed | MVP |
| 52 | A7 | A2, A4, A6 | `agents/gridarena_agents/steps.py` (`run_planner`, `run_coder`), `agents/tests/test_steps_propose.py` | `cd agents && pytest tests/test_steps_propose.py -q` | passed | MVP |
| 53 | INT-14 (edits 02 §3.2, §3.5, §7: `ProposeRequest.candidate_ids`, F8; X18) | A7 | `agents/gridarena_agents/contracts.py`, `steps.py`, `agents/fakes/fixtures/propose_request.json`, `agents/tests/test_steps_propose.py` | `cd agents && pytest tests/test_steps_propose.py -q -k candidate_ids` | passed | MVP |
| 54 | A8 | INT-14 | `agents/gridarena_agents/graphs.py` (propose), `app.py`, `local.py`, `agents/fakes/scripts/propose_k2.json` | `cd agents && FAKE_GATEWAY=1 FAKE_MODEL_SCRIPT=fakes/scripts/propose_k2.json python -m gridarena_agents.local propose fakes/fixtures/propose_request.json` | JSON with `"status": "ok"` and 2 drafts whose ids equal the request's `candidate_ids` | MVP |
| 55 | A9 | A3, A4, INT-13 | `agents/gridarena_agents/tools/auth.py`, `transport.py` (MCP), `agents/tests/test_auth.py` | `cd agents && pytest tests/test_auth.py -q` | passed | MVP |
| 56 | INT-15 (contract test between 02's tool schemas and 04's handlers; D2, X09 to X13, X49) | W11, INT-12 | `api/tests/test_tool_contract.py` | `pytest api/tests/test_tool_contract.py -q` | passed: each handler accepts an input that is valid against `agents/gridarena_agents/tools/schemas.json`, and its output validates against 02's Out model. The test carries its own fixture: it builds the items and S3 objects it needs inside `api/tests/test_tool_contract.py` with the moto fixture of W02, and does not use the W14 seed | MVP |
| 57 | W14 | W05, W07, W09, W11 | `api/gridarena_api/dev/*`, `api/seed/seed.json`, `api/seed/files/*`, `api/tests/test_seed.py` | `cd api && python -m gridarena_api.dev --check` | `seeded: 1 scenario, 3 runs, 16 candidates, 6 holdout results` | MVP |
| 58 | W15 | W07 | `api/gridarena_api/export_openapi.py`, `web/package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`, `openapi.json`, `web/src/main.tsx`, `App.tsx`, `config.ts`, `auth/AuthProvider.tsx`, `api/*`, `components/StatePanel.tsx` | `cd web && npm run gen:types && npm run build` | a Vite `built in` line, exit 0 | MVP |
| 59 | W16 | W15 | `web/src/pages/ScenariosPage.tsx`, `components/GoalsEditor.tsx`, `pages/ScenariosPage.test.tsx` | `cd web && npx vitest run src/pages/ScenariosPage.test.tsx` | passed | MVP |
| 60 | W17 | W15 | `web/src/pages/RunPage.tsx`, `components/StateBadge.tsx`, `ViolationBadges.tsx`, `SpendBar.tsx`, `pages/RunPage.test.tsx` | `cd web && npx vitest run src/pages/RunPage.test.tsx` | passed | MVP |
| 61 | W18 | W15 | `web/src/pages/LeaderboardPage.tsx`, `components/ScoreTable.tsx`, `pages/LeaderboardPage.test.tsx` | `cd web && npx vitest run src/pages/LeaderboardPage.test.tsx` | passed | MVP |
| 62 | W21 | W09, W15 | `web/src/pages/ApprovalsPage.tsx`, `pages/ApprovalsPage.test.tsx` | `cd web && npx vitest run src/pages/ApprovalsPage.test.tsx` | passed | MVP |
| 63 | W19 | W14, W16, W17, W18, W21 | `web/playwright.config.ts`, `web/e2e/click-through.spec.ts` | `cd web && npx playwright test` | `1 passed`: upload the seed scenario files, start a run, see `waiting_approval`, open the leaderboard, approve, see the champion badge | MVP |
| 64 | INF-01 | none | `infra/package.json`, `tsconfig.json`, `cdk.json`, `jest.config.js`, `eslint.config.mjs`, `infra/bin/gridarena.ts` | `npm --prefix infra run build` | exit 0 | MVP |
| 65 | INF-02 | INF-01 | `infra/lib/config.ts`, `naming.ts`, `infra/config/dev.json`, `prod.json`, `infra/test/config.test.ts`, `naming.test.ts` | `npm --prefix infra test -- naming config` | passed | MVP |
| 66 | INF-03 | INF-02 | `infra/lib/stacks/ci-stack.ts`, `infra/test/ci.test.ts` | `npm --prefix infra test -- ci` | passed: trust `sub` ends with `:environment:dev` or `:environment:prod` | MVP |
| 67 | INF-04 | INF-02, W02 | `infra/lib/stacks/data-stack.ts`, `infra/lib/specs/tables.ts`, `infra/test/data.test.ts` | `npm --prefix infra test -- data` | passed: 4 tables, PAY_PER_REQUEST | MVP |
| 68 | INT-16 (edits 05 §6: `uploads/` lifecycle and CORS on bucket `data`; X39) | INF-04 | `infra/lib/stacks/data-stack.ts`, `infra/test/data.test.ts` | `npm --prefix infra test -- data` | passed: a 1-day expiry rule on prefix `uploads/` and a CORS rule that allows `PUT` | MVP |
| 69 | INF-05 | INF-02 | `infra/lib/stacks/edge-stack.ts`, `infra/test/edge.test.ts` | `npm --prefix infra test -- edge` | passed: OAC present, bucket not public | MVP |
| 70 | INF-06 | INF-05 | `infra/lib/stacks/identity-stack.ts`, `infra/test/identity.test.ts` | `npm --prefix infra test -- identity` | passed: 4 app clients, 3 with client_credentials only; the secret has no literal | MVP |
| 71 | INF-07 | INF-06 | `infra/lib/iam-template.ts` (rows of section 8, with `effect`), `infra/lib/stacks/iam-stack.ts`, `infra/test/iam.test.ts` | `npm --prefix infra test -- iam` | passed | MVP |
| 72 | INF-08 | INF-02 | `infra/lib/py-function.ts`, `infra/test/py-function.test.ts` | `npm --prefix infra test -- py-function` | passed: arm64, python3.13, JSON logs, tracing | MVP |
| 73 | INF-09 | INF-07, INF-08, W10, A8, INT-12 | `infra/lib/stacks/agents-stack.ts`, `infra/test/agents.test.ts` | `npm --prefix infra test -- agents` | passed: runtime PUBLIC; Gateway target named `gridarena`; `tools` 512 MB and 60 s | MVP |
| 74 | INF-10 | INF-09, W06, 03-T3 | `infra/lib/stacks/app-stack.ts`, `infra/test/app.test.ts` | `npm --prefix infra test -- app` | passed: proxy route with the JWT authorizer, throttling, alias `live`, orchestrator timeout 900 s | MVP |
| 75 | INF-11 | INF-10, W15 | `infra/lib/stacks/site-stack.ts`, `infra/test/site.test.ts` | `npm --prefix infra test -- site` | passed: `config.json` has the keys of 04 §3.4 | MVP |
| 76 | INF-12 | INF-10 | `infra/lib/stacks/ops-stack.ts`, `infra/test/ops.test.ts` | `npm --prefix infra test -- ops` | passed: dev has 2 alarms, prod 8 (switched by `alarmsFull`); the budget action targets the orchestrator role at 100 % | MVP |
| 77 | INF-13 | INF-10, INT-04 | `infra/scripts/build-artifacts.sh` (bundles of 6.2), `build-sim-image.sh`, `set-model-key.sh`, `pr-diff.sh`, `smoke.sh`, `drill-budget-deny.sh` | `shellcheck infra/scripts/*.sh` | no findings, exit 0 | MVP |
| 78 | INF-14 | INF-13 | `.github/workflows/pr.yml` (commands of 6.4), `.github/dependabot.yml` | `actionlint` | no output, exit 0 | MVP |
| 79 | INT-17 (edits 05 §3 I-03, I-15, §14.1: env map of 10.2 with `TABLE_LEDGER` for agents, `.env.example`, the secrets test; 05 P7, 05 P3 as changed, 02 P4, X31, X34) | INF-10, INF-14 | `infra/lib/env-vars.ts`, `.env.example`, `infra/test/env.test.ts`, `infra/test/secrets.test.ts` | `npm --prefix infra test -- env secrets` | passed | MVP |
| 80 | INF-15 | INF-14, INT-17 | `.github/workflows/deploy.yml` | `actionlint` | no output, exit 0 | MVP |

**Stage 2: needs a deploy, MVP.** Each row names the human action. An agent cannot do these alone: they need the person's AWS, GitHub and Claude Console sign-ins.

| # | Id | depends_on | Files touched | Human action, then done command | Expected output | Tag |
|---|---|---|---|---|---|---|
| 81 | DEP-01 account bootstrap (dev only) | INF-15 | `infra/config/dev.json` | Human: 05 §7.7 steps 1 to 9 for dev: install Node 22, Python 3.13, AWS CLI v2, GitHub CLI; create the GitHub repo and push; fill `infra/config/dev.json`; `cd infra && npm ci && npx cdk bootstrap aws://<account>/us-west-2 --qualifier gadev --toolkit-stack-name CDKToolkit-gadev`; turn on CloudWatch Transaction Search; `npx cdk deploy GridArena-Ci -c env=dev`; in the Claude Console create workspace `gridarena-dev` with a $60 monthly spend limit and its keys; `npx cdk deploy GridArena-Dev-Data GridArena-Dev-Edge GridArena-Dev-Identity -c env=dev`; `infra/scripts/set-model-key.sh dev`; in GitHub create environment `dev`, the variables `AWS_ACCOUNT_ID` and `LIVE_GATE_BUDGET_USD=0.50`, and branch protection. Done: `aws secretsmanager describe-secret --secret-id gridarena/dev/model_api_key --query "length(VersionIdsToStages)"` | `2` or more | MVP |
| 82 | INF-16 first dev deploy | DEP-01 | `infra/README.md` | Human: push to `main` and wait for `deploy.yml` (it deploys the other dev stacks, builds the sim image and runs smoke). Done: `infra/scripts/smoke.sh dev` | `smoke: all checks passed` | MVP |
| 83 | INF-18 budget drill | INF-12, INF-16 | none | Human: run once with admin credentials. Done: `infra/scripts/drill-budget-deny.sh dev` | `explicitDeny`, then `allowed` | MVP |
| 84 | DEP-02 sandbox check on dev | INT-07, J-14, INF-16 | `orchestrator/gridarena_orchestrator/sandbox.py` (adds the `--check` command line) | Human: run with dev credentials. It launches MicroVMs and runs FIFO on `tiny20`, `slow.py` with a 10 s wall, the egress probe, and FGD on the search slice of the J-14 scenario. Done: `python -m gridarena_orchestrator.sandbox --check --env dev --scenario-dir scenarios/<scenario_id>` | `sandbox_check: fifo=valid slow=timeout egress=blocked fgd_search_seconds=<n>` with n at most 100 | MVP |
| 85 | A10 | A8, A9, INF-16 | none | Human: run with dev credentials. Done: `cd agents && python -m gridarena_agents.local live-policy-check` | `7 of 7 match` | MVP |
| 86 | DEP-03 first cloud run | DEP-02, A10, W19, INT-11 | none | Human: `aws cognito-idp admin-create-user --user-pool-id <id> --username <email> --user-attributes Name=email,Value=<email>`; open the URL stored in SSM `/gridarena/dev/web_url`; sign in; on Scenarios upload `scenario.json` and the three slice files of the J-14 folder; start a run with generations 1, k 2, budget 0.50; approve the champion on Approvals; note the run id. Done: `aws dynamodb get-item --table-name gridarena-dev-runs --key '{"pk":{"S":"RUN#<run_id>"},"sk":{"S":"META"}}' --query "Item.[status.S, champion_id.S]" --output text` | `succeeded` and a `cand_...` id | MVP |
| 87 | DEP-04 MVP demo run | DEP-03 | none | Human: start a run with generations 3, k 4, budget 3.00; watch the Run page; open the leaderboard; approve the champion. Done: the DEP-03 command with this run id | `succeeded` and a `cand_...` id. This is the MVP line: one scenario, K=4, G=3, leaderboard, auth on, budget ledger, sim gate in CI. | MVP |

**Stage 3: local, no AWS, later**

| # | Id | depends_on | Files touched | Done command | Expected output | Tag |
|---|---|---|---|---|---|---|
| 88 | J-15 (changed: `--upload` calls the api: `POST /scenarios`, four PUTs, `validate`; bearer token from `GRIDARENA_API_TOKEN`; X48) | INT-05, W05 | `sim/gridarena_sim/ingest.py`, `sim/tests/test_ingest.py` | `pytest sim/tests/test_ingest.py -q -k upload` | passed, against a stub HTTP server | later |
| 89 | J-16 | J-10 | `sim/gridarena_sim/engine.py`, `sim/tests/test_engine.py` | `pytest sim/tests/test_engine.py -q -k seed` | passed | later |
| 90 | J-17 | J-13 | `sim/gridarena_sim/ingest_v2020.py`, `sim/tests/test_ingest.py` | `pytest sim/tests/test_ingest.py -q -k v2020` | passed | later |
| 91 | J-18 | J-13 | `sim/gridarena_sim/ingest_v2026.py`, `sim/tests/test_ingest.py` | `pytest sim/tests/test_ingest.py -q -k v2026` | passed | later |
| 92 | A11 | A8 | `agents/gridarena_agents/steps.py` (`run_critic`, `check_citations`), `graphs.py` (critique), `agents/fakes/scripts/critique.json` | `cd agents && FAKE_GATEWAY=1 FAKE_MODEL_SCRIPT=fakes/scripts/critique.json python -m gridarena_agents.local critique fakes/fixtures/critique_request.json` | JSON with `"status": "ok"` and a `dropped_claims` field | later |
| 93 | W12 (changed: `csv` module, no DuckDB; X12) | W10, INT-07 | `api/gridarena_tools/query_job_metrics.py`, `api/tests/test_query_job_metrics.py` | `pytest api/tests/test_query_job_metrics.py -q` | passed, on a `job_metrics.csv` fixture | later |
| 94 | INT-18 (edits 03 §7 Flow A and 05 I-02: critique on; CriticItem and `critic_note` writes; X16, X17) | A11, W12, INT-11 | `orchestrator/gridarena_orchestrator/steps.py`, `orchestrator/tests/test_loop.py`, `infra/lib/config.ts`, `infra/config/dev.json` (`critiqueEnabled`) | `pytest orchestrator/tests/test_loop.py -q -k critique && npm --prefix infra test -- config` | passed | later |
| 95 | W20 | W15 | `web/src/pages/CandidatePage.tsx`, `components/CodeDiff.tsx`, `pages/CandidatePage.test.tsx` | `cd web && npx vitest run src/pages/CandidatePage.test.tsx` | passed | later |
| 96 | INF-19 | INF-09 | `infra/lib/stacks/agents-stack.ts`, `infra/test/agents.test.ts` | `npm --prefix infra test -- agents` | passed: memory named `gridarena_{env}_agent_memory` | later |
| 97 | W13 (changed: 02 §3.9 mapping; X14, X15) | W10 | `api/gridarena_tools/memory_port.py`, `memory_search.py`, `memory_write.py`, `api/tests/test_memory_tools.py` | `pytest api/tests/test_memory_tools.py -q` | passed | later |
| 98 | A12 | A7 | `agents/gridarena_agents/steps.py` (memory parts of the planner flow), `agents/tests/test_memory_flow.py` | `cd agents && pytest tests/test_memory_flow.py -q` | passed | later |
| 99 | INT-19 (edits 03 §7 Flow A and 05 I-02: the final propose step; 02 P3, X42) | A12, INT-18 | `orchestrator/gridarena_orchestrator/steps.py`, `config.py`, `orchestrator/tests/test_loop.py`, `infra/lib/config.ts` (`finalProposeEnabled`) | `pytest orchestrator/tests/test_loop.py -q -k final_propose` | passed | later |
| 100 | A13 | A1, INF-14 | `agents/evals/rules.py`, `harness.py`, `agents/evals/dataset/cases.jsonl`, `.github/workflows/pr.yml` (adds the harness to `agents-fake`, section 6.4) | `cd agents && python -m evals.harness evals/dataset/cases.jsonl` | `5/5 cases pass` | later |
| 101 | A14 | A13 | `agents/evals/dataset/cases.jsonl` | `cd agents && python -m evals.harness evals/dataset/cases.jsonl` | `40/40 cases pass` | later |
| 102 | INT-20 (edits 02 §3.1, §3.14, §9: error code `MODEL_SPEND_CAP`, not retryable, on the workspace-limit 400; 05 P6, X44) | A6 | `agents/gridarena_agents/contracts.py`, `models/provider.py`, `agents/tests/test_provider.py` | `cd agents && pytest tests/test_provider.py -q -k spend_cap` | passed | later |
| 103 | INT-21 (edits 03 §9, §10: AccessDenied from the Runtime or MicroVMs and `MODEL_SPEND_CAP` end the run `budget_stopped`, no retry; 05 P6, X44) | 03-T6, INT-20 | `orchestrator/gridarena_orchestrator/steps.py`, `orchestrator/tests/test_budget.py` | `pytest orchestrator/tests/test_budget.py -q -k denied` | passed | later |
| 104 | INT-22 (edits 03: emit `RunCostUsd`, `SandboxTimeout`, `BudgetStop`; 05 P4, X38) | 03-T3 | `orchestrator/gridarena_orchestrator/steps.py`, `sandbox.py`, `orchestrator/tests/test_metrics.py` | `pytest orchestrator/tests/test_metrics.py -q` | passed | later |
| 105 | INT-23 (edits 02: emit `ModelSpendCapHit`; 05 P4, X38) | INT-20 | `agents/gridarena_agents/models/provider.py`, `agents/tests/test_provider.py` | `cd agents && pytest tests/test_provider.py -q -k metric` | passed | later |
| 106 | INT-24 (edits 04 §7 F6 and section 8: forced stop with `StopDurableExecution`; the api then writes `cancelled`; 04 P2, X25) | W08, 03-T7 | `api/gridarena_api/routes/approvals.py`, `orchestrator_port.py`, `api/tests/test_cancel.py`, `infra/lib/iam-template.ts` | `pytest api/tests/test_cancel.py -q -k force && npm --prefix infra test -- iam` | passed | later |
| 107 | 03-T8 | 03-T7 | `orchestrator/gridarena_orchestrator/sweeper.py`, `orchestrator/tests/test_sweeper.py` | `pytest orchestrator/tests/test_sweeper.py -q` | passed | later |
| 108 | W22 | W18 | `web/src/components/ParetoChart.tsx`, `pages/LeaderboardPage.test.tsx` | `cd web && npx vitest run src/pages/LeaderboardPage.test.tsx` | passed | later |

**Stage 4: needs a deploy, later**

| # | Id | depends_on | Files touched | Human action, then done command | Expected output | Tag |
|---|---|---|---|---|---|---|
| 109 | INF-17 live gate stage | INF-16, A14 | `.github/workflows/deploy.yml` | Human: push to `main`. Done: `gh run list --workflow deploy.yml --limit 1 --json conclusion --jq ".[0].conclusion"` | `success`, with the job `live-gate-dev` green | later |
| 110 | DEP-05 Critic and memory on dev | INT-18, INT-19, INF-19, W13, INF-16 | `infra/config/dev.json` | Human: set `critiqueEnabled` and `finalProposeEnabled` to true, push to `main`, start one run (generations 2, k 2, budget 1.00) and approve it. Done: `aws dynamodb get-item --table-name gridarena-dev-candidates --key '{"pk":{"S":"RUN#<run_id>"},"sk":{"S":"CRIT#00"}}' --query "Item.type.S" --output text` | `critic` | later |
| 111 | DEP-06 prod stage | DEP-04, INF-12 | `infra/config/prod.json` | Human: `npx cdk bootstrap aws://<account>/us-west-2 --qualifier gaprod --toolkit-stack-name CDKToolkit-gaprod`; in the Claude Console create workspace `gridarena-prod` with a $40 limit and lower `gridarena-dev` to $20; `npx cdk deploy GridArena-Prod-Data GridArena-Prod-Edge GridArena-Prod-Identity -c env=prod`; `infra/scripts/set-model-key.sh prod`; create GitHub environment `prod` with a required reviewer; approve the `deploy-prod` job. Done: `infra/scripts/smoke.sh prod` | `smoke: all checks passed` | later |

Counts: 111 tasks. 87 are MVP (80 local, 7 with a deploy). 24 are later (21 local, 3 with a deploy). 24 are `INT-` tasks and 6 are `DEP-` tasks.

## 8 Final IAM table

Built from the "AWS permissions needed" sections: 01 §12, 02 §12, 03 §12, 04 §12, 05 §12. Every row is in 05's PermissionRow form (05 §3 I-05) with one added field, `effect` (default Allow). `resource` is `<kind>:<C9 logical name>`. Task INF-07 copies these rows into `IAM_ROWS`. A row whose exact action name is not known is kept and marked UNVERIFIED with the row of section 9 that settles it. Baseline on roles api, tools, orchestrator and agents (05 §12): `logs:CreateLogStream`, `logs:PutLogEvents` on `log_group:<own name>`; `xray:PutTraceSegments`, `xray:PutTelemetryRecords` on `*`; `cloudwatch:PutMetricData` on `*` with condition `cloudwatch:namespace = GridArena/<env>`.

| # | role | effect | actions | resource | scope | condition | why | owner |
|---|---|---|---|---|---|---|---|---|
| 1 | api | Allow | `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:Query`, `dynamodb:ConditionCheckItem` | `table:runs` | table and `index/*` | none | ScenarioItem and RunItem; lists by user; the create and approve transactions | 04 |
| 2 | api | Allow | `dynamodb:GetItem`, `dynamodb:Query` | `table:candidates` | table and `index/*` | none | candidate pages; holdout leaderboard through gsi1 | 04 |
| 3 | api | Allow | `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem` | `table:ledger` | none | none | create the item; raise `budget_usd` (C7) | 04 |
| 4 | api | Allow | `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem` | `table:idempotency` | none | none | Idempotency-Key rule (04 §3.2) | 04 |
| 5 | api | Allow | `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` | `bucket:data` | `uploads/*` | none | staged uploads: presign, read, delete | 04 |
| 6 | api | Allow | `s3:PutObject`, `s3:GetObject` | `bucket:data` | `scenarios/*` | none | write the checked scenario tree; read it for views | 04, 01 |
| 7 | api | Allow | `s3:GetObject` | `bucket:data` | `policies/*`, `results/*` | none | candidate page shows the source and results | 04 |
| 8 | api | Allow | `s3:ListBucket` | `bucket:data` | none | `s3:prefix` like `uploads/*` | a missing staged part answers 404, not 403 | 04 |
| 9 | api | Allow | `lambda:InvokeFunction` | `function:orchestrator` | `alias:live` | none | start the durable execution | 04 |
| 10 | api | Allow | `lambda:SendDurableExecutionCallbackSuccess` | `function:orchestrator` | `alias:live` | none | send the ApprovalDecision. UNVERIFIED action name and resource type (V10) | 04 |
| 11 | tools | Allow | `dynamodb:GetItem`, `dynamodb:Query` | `table:runs` | table only | none | read the RunItem and ScenarioItem for every tool | 04 |
| 12 | tools | Allow | `dynamodb:UpdateItem` | `table:runs` | table only | `dynamodb:Attributes` limited to `pk`, `sk`, `smoke_count`, `updated_at`. UNVERIFIED (V42) | `smoke_count` backstop (F7) | 03 |
| 13 | tools | Allow | `dynamodb:GetItem`, `dynamodb:Query` | `table:candidates` | table only, no index | `dynamodb:LeadingKeys` like `RUN#*`. UNVERIFIED (V42) | leaderboard, results, memory_write read; never `HOLD#` keys | 04 |
| 14 | tools | Allow | `s3:GetObject` | `bucket:data` | `scenarios/*/scenario.json`, `scenarios/*/slices/*` | none | get_scenario; the smoke slice for smoke_sim | 04, 03, 01 |
| 15 | tools | Allow | `s3:GetObject` | `bucket:data` | `policies/*`, `results/*` | none | smoke_sim reads the source; query_job_metrics reads `job_metrics.csv` | 03, 04 |
| 16 | tools | Allow | `s3:PutObject` | `bucket:data` | `policies/*` | none | submit_policy stores a valid source | 04 |
| 17 | tools | Deny | `s3:GetObject` | `bucket:data` | `scenarios/*/holdout/*`, `results/*/holdout/*` | none | holdout wall, IAM layer (04 §11) | 04, 01 |
| 18 | tools | Allow | MicroVM run and terminate actions | `microvm_image:sim_microvm` | none | none | smoke_sim sandbox. UNVERIFIED action names (V01) | 03 |
| 19 | tools | Allow | `iam:PassRole` | `role:sim_microvm` | none | `iam:PassedToService` = the MicroVMs service principal. UNVERIFIED (V01) | launch with the no-grant role | 03 |
| 20 | tools | Allow | `ssm:GetParameter` | `ssm:sim_microvm_image_arn` | none | none | image pointer (05 I-04) | 05 |
| 21 | tools | Allow | AgentCore Memory create-event and list-events actions | `memory:agent_memory` | none | none | memory tools (later, INF-19). UNVERIFIED action names (V35) | 04 |
| 22 | orchestrator | Allow | `dynamodb:GetItem`, `dynamodb:UpdateItem` | `table:runs` | table only | none | run transitions, cancel flag read, ScenarioItem `champion` | 03 |
| 23 | orchestrator | Allow | `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:Query` | `table:candidates` | table only | none | CandidateItem, HoldoutItem, CriticItem; rank input | 03 |
| 24 | orchestrator | Allow | `dynamodb:GetItem` | `table:ledger` | none | none | budget check before each Runtime call (C7) | 03 |
| 25 | orchestrator | Allow | `s3:GetObject` | `bucket:data` | `scenarios/*`, `policies/*` | none | sandbox inputs, holdout included; register reads the source | 03, 01 |
| 26 | orchestrator | Allow | `s3:PutObject` | `bucket:data` | `results/*` | none | `result.json` and `job_metrics.csv` | 03 |
| 27 | orchestrator | Allow | `bedrock-agentcore:InvokeAgentRuntime` | `runtime:agents` | none | none | propose and critique calls, SigV4 | 02, 03 |
| 28 | orchestrator | Allow | MicroVM run and terminate actions | `microvm_image:sim_microvm` | none | none | candidate and holdout sims. UNVERIFIED action names (V01) | 03 |
| 29 | orchestrator | Allow | `iam:PassRole` | `role:sim_microvm` | none | `iam:PassedToService` = the MicroVMs service principal. UNVERIFIED (V01) | launch with the no-grant role | 03 |
| 30 | orchestrator | Allow | `ssm:GetParameter` | `ssm:sim_microvm_image_arn` | none | none | image pointer | 05 |
| 31 | orchestrator | Allow | durable execution checkpoint actions (the managed policy for durable functions) | `function:orchestrator` | none | none | checkpoints and waits. UNVERIFIED (V12) | 05 |
| 32 | agents | Allow | `secretsmanager:GetSecretValue` | `secret:model_api_key` | none | none | key read at start (C10) | 02, 05 |
| 33 | agents | Allow | `cognito-idp:DescribeUserPoolClient` | `user_pool:users` | none | none | the three agent client secrets (C8) | 05 |
| 34 | agents | Allow | `dynamodb:UpdateItem` | `table:ledger` | none | none | atomic ADD after each agent step (C7) | 02 |
| 35 | agents | Allow | AgentCore Runtime execution-role actions (code fetch, workload identity, telemetry) | `runtime:agents` | none | none | UNVERIFIED list (V17) | 05 |
| 36 | tools_gateway | Allow | `lambda:InvokeFunction` | `function:tools` | none | none | the one Gateway target | 04, 05 |
| 37 | sim_microvm | Deny | `*` | `*` | none | none | untrusted policy code gets no grant | 05 |
| 38 | sim_microvm_build | Allow | `s3:GetObject` | `bucket:data` | `artifacts/sim/*` | none | the image build reads the zip | 05 |
| 39 | ci_deploy | Allow | `sts:AssumeRole` | `role:cdk-<qualifier>-*` | none | none | CDK deploy | 05 |
| 40 | ci_deploy | Allow | `s3:PutObject` | `bucket:data` | `artifacts/sim/*` | none | image zip upload | 05 |
| 41 | ci_deploy | Allow | MicroVM image create, describe, list and delete actions | `microvm_image:sim_microvm` | none | none | `build-sim-image.sh`. UNVERIFIED action names (V01) | 05 |
| 42 | ci_deploy | Allow | `iam:PassRole` | `role:sim_microvm_build` | none | `iam:PassedToService` = the MicroVMs service principal. UNVERIFIED (V01) | image build | 05 |
| 43 | ci_deploy | Allow | `ssm:PutParameter`, `ssm:GetParameter` | `ssm:*` | `/gridarena/<env>/*` | none | image pointer and smoke | 05 |
| 44 | ci_deploy | Allow | `logs:PutRetentionPolicy` | `log_group:/aws/lambda/microvms/gridarena-<env>-*`, `log_group:/aws/bedrock-agentcore/runtimes/gridarena_<env>_*` | none | none | retention on AWS-named groups | 05 |
| 45 | ci_deploy | Allow | `secretsmanager:DescribeSecret` | `secret:model_api_key` | none | none | smoke check `GA_SECRET_UNSET` | 05 |
| 46 | ci_deploy | Allow | `iam:SimulatePrincipalPolicy` | `role:*` of the env | none | none | smoke checks | 05 |
| 47 | ci_eval | Allow | `bedrock-agentcore:InvokeAgentRuntime` | `runtime:agents` | none | none | live gate (later, INF-17); dev only | 02 |
| 48 | ci_eval | Allow | `cognito-idp:DescribeUserPoolClient` | `user_pool:users` | none | none | `live-policy-check` reads the three client secrets (later, INF-17); dev only | 02 |
| 49 | budget_action | Allow | `iam:AttachRolePolicy`, `iam:DetachRolePolicy` | `role:orchestrator`, `role:ci_eval` | none | `iam:PolicyARN` = the deny policy ARN | budget action (05 I-12) | 05 |
| 50 | api | Allow | `lambda:StopDurableExecution` | `function:orchestrator` | `alias:live` | none | forced stop (later, INT-24). UNVERIFIED action name (V10) | 04 |

Not granted, on purpose:

- `tools` has no write right on table `candidates` (04 §12 gave PutItem and UpdateItem; D4 removed the need).
- `agents` has no Bedrock model right in the MVP. default: none; change if `MODEL_PROVIDER=bedrock` is ever set: then add `bedrock:InvokeModelWithResponseStream` on the three model ids (02 §12).
- No row for "the person's own profile" (01 §12): ingest no longer writes to the bucket (X48).
- The web bucket is written only by the CDK deploy roles that `ci_deploy` assumes (04 §12 last row).
- Roles `api` and `tools` cannot call `bedrock-agentcore:InvokeAgentRuntime`; smoke checks this (05 §14.3).
- The human who runs DEP-02 and A10 uses admin credentials, not a project role.

Resource policies that go with the table: the Runtime inbound policy (05 §3 I-08) and the secret's deny policy (05 §3 I-09), both unchanged.

## 9 UNVERIFIED (merged, one row per fact)

The five files hold 68 UNVERIFIED rows (01: 9, 02: 19, 03: 10, 04: 13, 05: 17). 67 of them are merged into 53 rows; 1 is closed (04 U6, DuckDB is no longer used); 6 rows are new: 4 from the integrator's rulings (V13, V16, V24, V57) and 2 from `review.md` (V58, V59). 59 rows in total. "From" names the source rows. "Task" is the build task that resolves the row: check the fact when you start that task.

| V | What to check | From | How | Fallback if wrong | Task |
|---|---|---|---|---|---|
| V01 | Lambda MicroVMs: IAM action names, service principal, ARN formats | 03 row 6; 05 U3 | Service Authorization Reference for Lambda MicroVMs; MicroVMs guide security chapter | `lambda-microvms:*` scoped to the image ARN, then tighten | INF-07 |
| V02 | The launch option that turns MicroVM egress off | 03 row 4; 05 U3 | MicroVMs guide, networking chapter | A firewall rule in the image that drops all non-loopback output, plus the no-grant role; smoke fails the deploy on `GA_EGRESS_OPEN` | INF-13, DEP-02 |
| V03 | How to make the `X-aws-proxy-auth` token in code | 03 row 5 | MicroVMs guide, security chapter | Call the CLI token command in a subprocess | 03-T2, DEP-02 |
| V04 | The terminate API name (assumed `terminate-microvm`) | 03 row 7 | MicroVMs guide, "Running MicroVMs" | Suspend plus idle expiry; cost is capped by the 8 h limit | 03-T2, DEP-02 |
| V05 | MicroVM concurrency quota of the account | 03 row 9 | Service Quotas console or CLI | Lower `MAX_PARALLEL_SANDBOXES` | DEP-02 |
| V06 | MicroVM POST body size limit | 03 row 10 | MicroVMs guide | Keep `MAX_ENVELOPE_BYTES`; make slices smaller | DEP-02 |
| V07 | MicroVM image format (zip contents and entry), the us-west-2 base image ARN, CloudFormation support, whether names can be reused | 05 U3, D9 | MicroVMs guide and launch blog | Script build with a hash suffix (already the default) | INF-13 |
| V08 | In the sandbox: 1000 jobs finish well under 100 s, and `signal.setitimer` works | 01 U6, U7 | DEP-02 prints `fgd_search_seconds` and the `slow.py` result | Ingest step 10 shrinks the slice; the between-call wall check and the 120 s kill stay | DEP-02 |
| V09 | `Invoke` with type `Event` and `DurableExecutionName` on a qualified ARN starts one execution, returns `DurableExecutionArn`, and dedups by name | 03 row 1; 04 U2 | One `aws lambda invoke --invocation-type Event` on dev | The idempotency table already stops a second start; 03 writes `durable_execution_arn` in its init step | W06, DEP-03 |
| V10 | `SendDurableExecutionCallbackSuccess` and `StopDurableExecution`: API names, IAM action names and resource type, present in the pinned boto3 | 03 row 2; 04 U3, U4 | Service Authorization Reference for Lambda; `hasattr` check on the boto3 client | Grant on the function ARN with `:*`; bundle a newer boto3 | W06, W09, INF-07 |
| V11 | Python signature of `wait_for_callback` (token access, timeout) | 03 row 3 | Durable execution SDK docs, callbacks chapter | Follow the README pattern | 03-T7 |
| V12 | Durable functions in CDK (`DurableConfig`), the managed policy for checkpoints, Python 3.13 support, waits not holding reserved concurrency | 05 U4 | Lambda durable functions guide | L1 property override; drop reserved concurrency and cap runs in the api (`MAX_ACTIVE_RUNS`) | INF-10 |
| V13 | Size limit of a durable step result (a propose result holds K drafts; a critique result holds one report). New. | integrator | Durable execution SDK guide | Store the Plan and the report in table `candidates` and checkpoint only their keys | 03-T3 |
| V14 | Runtime service contract (`BedrockAgentCoreApp`, `@app.entrypoint`, port 8080, `POST /invocations`, async entry) and the invoke API with its payload field | 02 U4; 03 row 8 | AgentCore Runtime service contract page | Sync entry that runs `asyncio.run`; one entry with the `entry` field (already the design) | A8, A10 |
| V15 | A synchronous Runtime invoke may run 600 s | 02 U13 | Runtime lifecycle page | Lower `PROPOSE_TIMEOUT_S` or K | A10 |
| V16 | The Runtime's direct code deploy supports Python 3.13. New (D7). | integrator | AgentCore Runtime docs | Run only `agents/` on 3.12; it imports no other package at run time | INF-09 |
| V17 | CloudFormation types for Runtime, Gateway, GatewayTarget, Memory; PUBLIC network mode; CUSTOM_JWT authorizer; the Runtime execution-role actions | 05 U1 | CloudFormation resource reference; Runtime permissions page | `AwsCustomResource` on the control-plane API; container artifact | INF-09 |
| V18 | Runtime id format `{name}-{suffix}`; names allow only letters, digits and `_` | 05 U5, U6 | `list-agent-runtimes` after deploy; API reference | Use the exact exported ARN; adjust the naming rule | INF-09 |
| V19 | Longest Runtime session, for the key rotation wait | 05 U12 | Runtime quotas page | Keep the 8 hour wait | DEP-06 |
| V20 | Gateway tool name and Cedar action id are `<target>___<tool>`; the tool name reaches the Lambda in the client context | 02 U1; 04 U13 | List the tools on the dev Gateway; log one real call | Change the ids in `gridarena.cedar`; the handler matches by suffix | A10 |
| V21 | A client-credentials token has `sub` = client id; how the Gateway maps a claim to a Cedar principal; CUSTOM_JWT fields | 02 U2; 05 U7 | Decode one dev token; Gateway inbound auth docs | Cedar rule on the scope: `like "*gridarena-tools/critic*"` | A10 |
| V22 | Shape of a Gateway denial | 02 U3 | Call a denied tool on dev | The transport maps both shapes to `DENIED` | A10 |
| V23 | CloudFormation support for the Policy (Cedar) engine and its link to the Gateway | 05 U2 | CloudFormation reference; Policy docs | A script step after `cdk deploy` | INF-09 |
| V24 | The Gateway accepts the wire schema (with `ctx`) as the tool schema; the Gateway to Lambda call allows 60 s. New (X50, X52). | integrator | Gateway Lambda target docs; one smoke_sim call on dev | Send ctx as one JSON string property; lower `SMOKE_WALL_TIMEOUT_S` | INF-09, A10 |
| V25 | `cedarpy` parses this policy syntax | 02 U12 | Run A3 | A 30-line evaluator for `principal ==` and `action in` | A3 |
| V26 | Strands Graph: `MultiAgentBase.invoke_async`, `NodeResult`, parallel batches | 02 U5 | Strands Graph page; a timing test | `asyncio.gather` in one node over the same step functions | A8 |
| V27 | Strands `Model` methods and stream events for `ScriptedModel` | 02 U6 | Strands custom model provider page | A fake Anthropic HTTP server through `base_url` | A6 |
| V28 | `accumulated_usage` key names; whether input tokens include cache tokens | 02 U7 | One real call against the raw API usage | Read usage in a provider subclass | A6, A10 |
| V29 | `CacheConfig(ttl="5m")` is accepted; minimum cacheable prompt length per model | 02 U8, U10 | Construct it and make one call; Anthropic prompt caching page | `"1h"` (about $0.02 more per Coder); no change needed for Haiku | A6, A10 |
| V30 | `AsyncAnthropic(max_retries=...)` honours retry-after; whether Strands adds its own throttle retry | 02 U9 | SDK README; Strands event loop docs | Own retry loop in a provider subclass | A6 |
| V31 | Effort setting for the Coder model through `params` | 02 U16 | Anthropic effort page | Leave the model default | A6 |
| V32 | Strands `trace_attributes` on Agent for span ids | 02 U17 | Strands observability page | Set the attributes on a manual OpenTelemetry span | A8 |
| V33 | MCP client names `streamablehttp_client(url, headers=...)`, `ClientSession.call_tool` | 02 U19 | mcp SDK README | Strands `MCPClient` | A9 |
| V34 | AgentCore Evaluations: judge model and payer; reads Strands spans from a non-Bedrock model | 02 U15 | Evaluations docs | Keep only the deterministic gate | A14 |
| V35 | AgentCore Memory: one event per record, listing across sessions of one actor, namespace form, cost after an event, IAM action names | 02 U11; 04 U7 | Memory API reference and pricing page | Keep notes as items in table `runs` under pk `MEM#<shape_key>` | W13, INF-19 |
| V36 | Cognito access tokens carry `sub`, `client_id` and `token_use: access` | 04 U1 | Sign in to the dev pool and decode one token | Check `aud` and drop the `token_use` test | DEP-03 |
| V37 | Cognito machine-to-machine token price; a domain is required for the token endpoint | 02 U14; 05 U8 | Cognito pricing page | Tokens are cached for 55 minutes already; cost stays under $1 | INF-06 |
| V38 | `react-oidc-context` with Cognito managed login: code flow with PKCE, session storage, sign-out | 04 U12 | Try it on the dev pool | `aws-amplify` Auth | DEP-03 |
| V39 | HTTP API: CORS preflight is answered before the JWT authorizer on `ANY /{proxy+}`; the authorizer accepts access tokens by `client_id`; integration timeout at most 30 s | 05 U9; 04 U9 | API Gateway HTTP API pages on CORS, JWT authorizers and quotas | Add `OPTIONS /{proxy+}` with no authorizer; send the ID token; lower `MAX_SLICE_BYTES` so validate stays fast | INF-10, DEP-03 |
| V40 | moto supports `TransactWriteItems` with conditions, GSI queries, consistent reads | 04 U5 | Run W02 | DynamoDB Local in Docker with `AWS_ENDPOINT_URL` | W02 |
| V41 | `HeadObject` on a missing key answers 404 only with `s3:ListBucket` | 04 U10 | S3 HeadObject API page | Treat 403 under `uploads/` as missing | W05 |
| V42 | `dynamodb:LeadingKeys` with `ForAllValues:StringLike` and `RUN#*`; `dynamodb:Attributes` on UpdateItem for the smoke counter (the second part is new) | 04 U8; integrator | DynamoDB fine-grained access control page; one denied test call | Drop the condition; layers 1 and 3 of the holdout wall and the guard test remain | INF-07 |
| V43 | Mangum exposes the Lambda event as `request.scope["aws.event"]` | 04 U11 | Mangum docs; W04 test | Read the claims in a wrapper before Mangum | W04 |
| V44 | `AWS::Budgets::BudgetsAction` in CloudFormation; free action budgets; Budgets data lag; `REVERSE_BUDGET_ACTION` | 05 U10 | Budgets docs and pricing page | Create the action once in the console and record it in `infra/README.md` | INF-12, INF-18 |
| V45 | GitHub environment required reviewers on his plan | 05 U11 | GitHub environments docs | Keep the repo public, or make prod a `workflow_dispatch` job | DEP-06 |
| V46 | Transaction Search is needed for AgentCore spans; 10 free CloudWatch alarms | 05 U13 | AgentCore Observability setup; CloudWatch pricing | Enable it in the console; accept $0.10 per alarm a month | DEP-01 |
| V47 | Secrets Manager API call price; SSM standard parameters are free | 05 U14 | Pricing pages | Both are cents a month at this volume | INF-06 |
| V48 | `cdk diff --template` compares a local template with a stack of the app | 05 U15 | `npx cdk diff --help` | Plain `diff` of the two synthesized JSON files | INF-13 |
| V49 | CloudFront free plan or free tier covers a small distribution | 05 U16 | CloudFront pricing page | Pay as you go; cents at demo traffic | INF-05 |
| V50 | CDK props for a custom Lambda log group and JSON log format; Powertools Logger outside Lambda | 05 U17 | aws-lambda CDK docs; Powertools docs | L1 `LoggingConfig` override; a `logging` JSON formatter with the same keys | INF-08 |
| V51 | `F_n(m)` in 01 §3.8 matches the fragmentation measure of the FGD paper | 01 U1 | Sections 3 and 4 of the paper | Keep 01 §3.8 and call it "FGD-style" | J-11 |
| V52 | Values of `qos` and `pod_phase`; how missing times are written; what `gpu_milli` holds when `num_gpu > 1` | 01 U2, U3 | `ingest_report.json` value counts | Unknown `qos` maps to priority 1; other rows are dropped by the existing rules | J-14 |
| V53 | Same-second grouping gives at least 20 gang jobs in the search slice | 01 U4 | `ingest_report.json` field `gang_jobs` | Flag `--synth-gang-pct 5`, or task J-17 | J-14 |
| V54 | At least `skip + 2000` GPU jobs survive the filters | 01 U5 | `ingest_report.json` field `jobs_kept` | Ingest lowers both slices to `floor(0.4 x jobs_kept)` | J-14 |
| V55 | Field names of the v2026 tables | 01 U8 | `cluster-trace-gpu-v2026/docs/schema.md` | Skip J-18 | J-18 |
| V56 | Package versions (section 10.1) | 01 U9; 02 U18; 03 §16; 04 §16; 05 §16 | Release pages; `pip index versions <pkg>`; `npm view <pkg> version` | Newest stable that passes the tests | J-01, A1, 03-T1, W01, INF-01 |
| V57 | Hand-worked expected values: `tiny20` scores (01 §14.1, re-derived in `fixture-check.md`), the five reading cases of 5.2, the `tiny20` `search_stats` of F5. New. | integrator; fixture-check.md | The first run of the tests | Fix the expected value only after re-deriving it by hand from 01 §3.8 and §7.1; never to make a test pass | J-06, INT-01, INT-02 |
| V58 | General availability, in us-west-2, of the services on the MVP path: Lambda durable functions, Lambda MicroVMs, AgentCore Runtime, AgentCore Gateway, AgentCore Policy. idea-a §7 states GA for MicroVMs, durable functions and Policy; nothing in the folder states it for Runtime and Gateway. New (`review.md` finding 9). | review.md; section 10.3 | The AWS "What's New" post and the documentation page of each service; the regional services list | default: keep the design and write the exception in `infra/README.md`; change if a preview service must go: host the agents app in a Lambda function (02 §2 D1 option) and call the `tools` function directly, with the Cedar check done by `cedarpy` in the handler | DEP-01 |
| V59 | A fresh clone of `github.com/alibaba/clusterdata` holds `cluster-trace-gpu-v2023/csv/openb_pod_list_default.csv` and `openb_node_list_gpu_node.csv`, the path in J-14's done command. New (`review.md` finding 10; it needs a web check). | review.md; 01 §7.3, §13 | Open the repo page, or list the folder after the clone | Follow the download steps in the v2023 README and pass the folder that holds the two CSV files as `--trace-dir` | J-14 |

Closed: 04 U6 (DuckDB wheel size, external access, quantile function). `query_job_metrics` uses the `csv` module (X12).

## 10 Versions, config and env vars, cost

### 10.1 Versions to pin

Every version below is UNVERIFIED (V56): at the first task of each component, read the newest stable release and pin the exact version in `pyproject.toml` or `package-lock.json`.

| Part | Pin | Source |
|---|---|---|
| Python | 3.13 for every package, the Lambda runtime (`python3.13`, arm64), the sim image, the agents Runtime and the laptop | D7, X23; 03 §16 |
| Node.js, TypeScript | 22 LTS, 5.x | 04 §16, 05 §16 |
| CDK | `aws-cdk-lib` and the `aws-cdk` CLI 2.x, same version, new enough for the `AWS::BedrockAgentCore::*` types; `constructs` 10.x; Jest 29 with `ts-jest` | 05 §16 |
| sim | no run-time packages; dev: `pytest` 8.x, `jsonschema` 4.x, `ruff` 0.8 or newer | 01 §16 |
| agents | `strands-agents[anthropic]`, `anthropic` 2.x, `bedrock-agentcore`, `mcp`, `pydantic` 2.x, `cedarpy`, `boto3`, `python-ulid`, `pytest`, `moto` | 02 §16 |
| orchestrator | `aws-durable-execution-sdk-python` and its testing package (same line), `boto3` and `botocore` with the MicroVMs and durable execution APIs, `httpx` 0.28.x, `pytest` 8.x | 03 §16 |
| api, tools | `fastapi`, `mangum`, `pydantic` 2.x, `boto3` (bundled), `moto`, `pytest`, `jsonschema`, `python-ulid`, Powertools for AWS Lambda (Python) v3. `duckdb` is removed (X12). | 04 §16, 05 §16 |
| web | `react`, `react-dom`, `react-router-dom`, `vite`, `@tanstack/react-query`, `react-oidc-context`, `oidc-client-ts`, `recharts`, `diff`, `openapi-typescript`, `vitest`, `@testing-library/react`, `@playwright/test` | 04 §16 |
| CI | `actions/checkout` v4, `actions/setup-node` v4, `actions/setup-python` v5, `aws-actions/configure-aws-credentials` v4, each pinned by commit SHA; `actionlint` 1.7.x; `shellcheck` 0.10.x | 05 §16 |
| Models | Planner `claude-haiku-5-5`, Coder `claude-sonnet-5-5`, Critic `claude-haiku-5-5` | 02 §2 D7 |

### 10.2 Config and env vars (one name per value)

"Set by CDK" means `infra/lib/env-vars.ts` (task INT-17). Code defaults live in each component's config module. Local values are in `.env.example`.

| Name | Type | Default | Set by | Used by |
|---|---|---|---|---|
| `GRIDARENA_ENV` | local, dev, prod | local | CDK; `.env` | api, tools, orchestrator, agents |
| `LOG_LEVEL` | string | INFO | CDK | all |
| `POWERTOOLS_SERVICE_NAME`, `POWERTOOLS_METRICS_NAMESPACE` | string | the logical name; `GridArena/<env>` | CDK | api, tools, orchestrator, agents |
| `AWS_REGION` | string | us-west-2 | AWS | all |
| `TABLE_RUNS`, `TABLE_CANDIDATES` | string | physical names | CDK | api, tools, orchestrator |
| `TABLE_LEDGER` | string | physical name | CDK | api, orchestrator, agents |
| `TABLE_IDEMPOTENCY` | string | physical name | CDK | api |
| `BUCKET_DATA` | string | physical name | CDK | api, tools, orchestrator |
| `AUTH_MODE` | cognito, local | cognito | CDK (always cognito) | api |
| `COGNITO_CLIENT_ID` | string | the web client id | CDK | api |
| `ORCHESTRATOR_FUNCTION_ARN` | qualified ARN, alias `live` | none | CDK | api |
| `CORS_ALLOW_ORIGINS` | comma list | `http://localhost:5173` | local | api in local mode |
| `MAX_ACTIVE_RUNS` | int | 1 (5 local) | CDK | api |
| `DEFAULT_BUDGET_USD`, `MAX_BUDGET_USD` | number | 3, 20 | CDK | api |
| `UPLOAD_URL_TTL_S` | int | 900 | CDK | api |
| `MAX_SCENARIO_JSON_BYTES`, `MAX_SLICE_BYTES` | int | 262144, 16777216 | CDK | api |
| `IDEMPOTENCY_TTL_S` | int | 86400 | CDK | api |
| `TRACE_URL_TEMPLATE` | string | empty (link hidden) | CDK | api |
| `MAX_POLICY_BYTES` | int | 20480 | CDK | tools |
| `TOOL_MAX_RESPONSE_BYTES`, `MAX_METRICS_FILE_BYTES` | int | 32768, 20971520 | CDK | tools |
| `MEMORY_ID` | string | unset in the MVP (memory tools answer `UNAVAILABLE`) | CDK, after INF-19 | tools |
| `SIM_MICROVM_IMAGE_PARAM` | SSM parameter name | none | CDK | tools, orchestrator |
| `SIM_MICROVM_ROLE_ARN` | ARN | none | CDK | tools, orchestrator |
| `MAX_ENVELOPE_BYTES` | int | 33554432 | CDK | tools, orchestrator |
| `SMOKE_WALL_TIMEOUT_S`, `SMOKE_CAP_FACTOR` | int | 30, 2 | CDK | tools |
| `AGENTS_RUNTIME_ARN` | ARN | none | CDK | orchestrator |
| `SIM_WALL_TIMEOUT_S`, `SIM_SERVER_SOFT_TIMEOUT_S` | int | 120, 110 | CDK | orchestrator |
| `SIM_MAX_RETRIES`, `SIM_RETRY_BACKOFF_S` | int, string | 2, `5,30` | CDK | orchestrator |
| `MAX_PARALLEL_SANDBOXES` | int | 6; change if the account quota is lower (V05) | CDK | orchestrator |
| `APPROVAL_WAIT_DAYS` | int | 7 | CDK | orchestrator |
| `CRITIQUE_ENABLED` | 0, 1 | 0; set to 1 by task INT-18 (`critiqueEnabled` in `infra/config/<env>.json`) | CDK | orchestrator |
| `FINAL_PROPOSE_ENABLED` | 0, 1 | 0; set to 1 by task INT-19 (`finalProposeEnabled`) | CDK | orchestrator |
| `STORE_MODE`, `SANDBOX_MODE`, `RUNTIME_MODE` | memory or dynamodb; local or microvm; fake or agentcore | dynamodb, microvm, agentcore | local env for the first values | orchestrator |
| `MODEL_PROVIDER` | anthropic, bedrock | anthropic | CDK | agents |
| `MODEL_ID_PLANNER`, `MODEL_ID_CODER`, `MODEL_ID_CRITIC` | string | `claude-haiku-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` | CDK, from `infra/config/<env>.json` | agents |
| `MODEL_API_KEY_SECRET_ARN` | ARN | none | CDK | agents |
| `TOOLS_GATEWAY_URL`, `GATEWAY_TARGET` | URL, string | none, `gridarena` | CDK | agents |
| `COGNITO_USER_POOL_ID`, `COGNITO_TOKEN_URL` | string, URL | none | CDK | agents |
| `AGENT_CLIENT_ID_PLANNER`, `AGENT_CLIENT_ID_CODER`, `AGENT_CLIENT_ID_CRITIC` | string | none | CDK | agents |
| `MAX_TOKENS_PLANNER`, `MAX_TOKENS_CODER`, `MAX_TOKENS_CRITIC` | int | 4096, 8192, 4096 | code default | agents |
| `MODEL_MAX_RETRIES`, `CACHE_TTL`, `MAX_PARALLEL_CODERS` | int, string, int | 4, `5m`, 4 | code default | agents |
| `PROPOSE_TIMEOUT_S`, `CRITIQUE_TIMEOUT_S` | int | 600, 300 | code default | agents |
| `FAKE_MODEL_SCRIPT` | path | unset | local only | agents |
| `FAKE_GATEWAY` | 0, 1 | 0 | local only | agents |
| `MODEL_API_KEY_FILE` | path | unset | local only | agents |
| `AWS_ENDPOINT_URL` | URL | unset | local only | api, tools, orchestrator |
| `GRIDARENA_SIM_WALL_BUDGET_S` | float | 100 | the sim server, as `wall_s - 10` | sim |
| `GRIDARENA_MAX_VIOLATIONS` | int | 200 | tests only | sim |
| `PYTHONHASHSEED` | string | 0 | the `run` command | sim |
| `GRIDARENA_API_TOKEN` | string | unset | the person, for `ingest --upload` (later, J-15) | sim |

Other config, unchanged: `infra/config/<env>.json` keys of 05 §3 I-02 plus `critiqueEnabled` and `finalProposeEnabled` (both false); GitHub variables `AWS_ACCOUNT_ID` and `LIVE_GATE_BUDGET_USD` (05 §8); web `config.json` keys of 04 §3.4; ingest flags of 01 §3.6. A CDK test rejects `FAKE_MODEL_SCRIPT`, `FAKE_GATEWAY`, `MODEL_API_KEY_FILE`, `AWS_ENDPOINT_URL` and `AUTH_MODE=local` on any deployed compute.

Names that no longer exist (old name: final name): `APP_ENV`: `GRIDARENA_ENV`. `LEDGER_TABLE`: `TABLE_LEDGER`. `GATEWAY_URL`: `TOOLS_GATEWAY_URL`. `MODEL_API_KEY_SECRET_ID`: `MODEL_API_KEY_SECRET_ARN`. `AGENT_CLIENTS_SECRET_ID`: `AGENT_CLIENT_ID_*` with `COGNITO_USER_POOL_ID`. `SIM_IMAGE_ARN`: `SIM_MICROVM_IMAGE_PARAM`. `AGENTS_RUNTIME_ENDPOINT`: `AGENTS_RUNTIME_ARN`. `SMOKE_MAX_PER_RUN`: `SMOKE_CAP_FACTOR`. 03's `MAX_SLICE_BYTES`: `MAX_ENVELOPE_BYTES`. `AUTH_TEST_BYPASS`: `AUTH_MODE=local`. `MODEL_PROVIDER=fake`: `FAKE_MODEL_SCRIPT`. Dropped: `MAX_SUBMITS_FACTOR`, `MEMORY_NAMESPACE_PREFIX`, `GRIDARENA_DATA_BUCKET`.

### 10.3 Cost summary

The numbers are the designers' own; the integrator did not recompute them or open a pricing page.

| Line | Idle $ a month | Demo month $ | Source |
|---|---|---|---|
| AWS, dev and prod stages | about 2.9 | about 16 (about 21 with AgentCore Evaluations on) | 05 §10.2 |
| AWS, MVP with the dev stage only | about 2.5 (one secret fewer, $0.40) | at most the line above | 05 §10.2, Secrets Manager row |
| AWS hard stop | Budgets action at $100 actual spend: denies new Runtime and MicroVM calls | same | 05 §3 I-12, §10.1 |
| Claude API | 0 | 51.35: 20 runs at K=4 and G=4 with a final propose 31.80; live gate 1.60; dev and debugging 10.00; overrun margin 7.95 | 02 §10.2 |
| Claude API hard stop | workspace spend limit $60 (dev only), later $20 dev plus $40 prod | same | 05 §3 I-14 as changed in 5.3 |
| Claude API, per run | about 1.59 at K=4 and G=4; the run stops for approval at `budget_usd` (default 3, max 20) | same | 02 §10.2; 04 §3.1 RunCreateRequest; C7 |

Checks on the two limits: AWS demo month about 16 to 21 dollars, under the $100 limit, with about $79 of headroom. Claude API demo month 51.35 dollars, under the $60 limit. The MVP runs without the Critic, which lowers the Claude line by about $0.02 a run (02 §10.2 Critic row).

No preview service is on the MVP path, going by what the five files and idea-a state. The GA status itself was not checked; it is row V58 of section 9. The MVP uses: CloudFront, S3, Cognito, API Gateway HTTP API, Lambda functions, Lambda durable functions, Lambda MicroVMs, AgentCore Runtime, AgentCore Gateway with Policy (Cedar), DynamoDB, CloudWatch, Secrets Manager, SSM Parameter Store, AWS Budgets. The preview items named in idea-a §7 (the durable plus MicroVM extension, AgentCore cost views, Bedrock Gateway, Greenlight) are not used. AgentCore Memory and AgentCore Evaluations are later and optional.

## 11 What the integrator did not check

- No web page was opened. Every outside fact (AWS, Strands, Anthropic, Cognito, GitHub) is as the five files state it; the open ones are in section 9.
- Cost numbers and token estimates were copied, not recomputed.
- The JSON examples in this file were not run through a schema validator. The id in F6 and the base64 string in F4 are shape examples.
- The hand-worked values in F5 and 5.2 were done by the integrator alone; no second reader checked them (V57).
- The last rows of the Interface index of `05-infra.md` (after I-10) were not read; sections 1 to 18 of that file were.
- No code exists yet, so no done command in section 7 has been run.
