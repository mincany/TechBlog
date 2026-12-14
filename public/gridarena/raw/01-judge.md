# 01 Judge: simulator, policy SDK, invariants, scores

Component 1 of 5 for GridArena. Repo folder: `sim/`. Built on CONTRACT v0 (C1 to C10) from `design/plan-review.md`. Date: 2026-12-14.
Outside facts opened today: [Alibaba clusterdata](https://github.com/alibaba/clusterdata), [v2023 README](https://github.com/alibaba/clusterdata/blob/master/cluster-trace-gpu-v2023/README.md), [v2026 README](https://github.com/alibaba/clusterdata/blob/master/cluster-trace-gpu-v2026/README.md), [v2020 README](https://github.com/alibaba/clusterdata/blob/master/cluster-trace-gpu-v2020/README.md), [FGD paper page](https://www.usenix.org/conference/atc23/presentation/weng).

## 1 Scope and non-goals

In scope (this file is the only source for each):
- A deterministic discrete-event simulator of a shared GPU cluster, in pure Python standard library.
- The policy SDK (`gridarena_sdk`), `validate_policy`, and the text of `sdk.md`.
- Schemas: Scenario, Goals, JobRow, SimJob, SimResult, JobMetricRow.
- Score formulas, violation rules, `rank`.
- The search, smoke and holdout slices and how holdout is marked.
- A local ingest command for the Alibaba `cluster-trace-gpu-v2023` trace.
- Baseline policies FIFO, Best-Fit, FGD. Golden tests and the `tiny20` fixture.

Non-goals:
- How a SimJob reaches the sandbox, the 120 s kill, retries, exit code mapping (03).
- Tool handlers, HTTP routes, tables (04). Prompts and agents (02). IAM and physical names (05).
- CPU, memory, network and rack topology. Default: GPU only; change if a scenario needs CPU-bound packing.
- Free-text goals. Cloud-side ingest. Job duration estimates. Checkpointed preemption.
- The v2020 and v2026 trace adapters are later tasks, not MVP.

## 2 Decisions

| # | Decision | Options | Pick | Reason |
|---|---|---|---|---|
| D1 | GPU unit | whole GPUs only; milli-GPU per device | milli-GPU, 1000 per GPU | The v2023 trace has `gpu_milli` for shared GPUs, and fragmentation only shows with sharing. |
| D2 | Resources | GPU only; GPU+CPU+memory | GPU only | Keeps week 1 small. `cpu_milli` and `memory_mib` are read and dropped. |
| D3 | Clock | float seconds; integer seconds | integer seconds | No float drift. Same bytes on every machine. |
| D4 | When `schedule` runs | fixed tick; once per event time | once per distinct event time, only if a job is pending | Bounds calls to about 2 per job. Nothing changes between events. |
| D5 | Job duration visible to policy | yes; no | no | A real scheduler does not know it. Blocks an oracle policy. |
| D6 | Preemption | none; restart from zero; keep progress | restart from zero, max 3 per job, victim must have lower priority | Simple and costly, so churn cannot pay. |
| D7 | Illegal placement | stop the run; reject and go on | reject the job's group, record a violation, go on (stop after 200) | The Critic sees the full pattern. Status is still `invalid`. |
| D8 | Malformed action (unknown id, wrong type) | violation; error | status `error`, run stops | It is a code bug, not a broken safety rule. |
| D9 | `gpu_util` | allocated time over makespan; useful time inside a fixed window | useful GPU time inside `[0, window_s]` | Makespan is fixed by the last arrival. Wasted re-runs must not count. |
| D10 | Starvation bound | fixed constant; calibrated per slice | `max(3600, 3 x FIFO max wait)` set at ingest | FIFO always passes, so the rule is fair to every policy. |
| D11 | Fairness input | GPU share; per-tenant speed ratio | Jain index over tenant mean of `duration/(wait+duration)` | GPU share is fixed by the trace when all jobs finish. |
| D12 | Fragmentation | free GPUs count; FGD-style expected unusable free capacity | FGD-style, time-averaged | Matches the idea of the FGD paper ("a novel measure of fragmentation", link above). |
| D13 | Policy isolation in process | none; AST allowlist + restricted builtins + frozen snapshot | all three | The MicroVM is the real wall (03). These stop cheap tricks and cheating by mutation. |
| D14 | Slice cut | by calendar day; by job count in time order | by job count | The time span of the v2023 file is not stated in its README. Count gives a fixed run time. |
| D15 | Tenants and gangs in v2023 | none; synthesize | synthesize from stable hashes and same-second grouping | The v2023 pod table has no user or job-group column (README field list). |
| D16 | Per-job output | inside SimResult; side file | side file `job_metrics.csv` | Keeps SimResult small. DuckDB reads CSV. See P2. |
| D17 | Run-time deps of the simulator | pandas, numpy; none | none (standard library) | Small sandbox image, fast start, no version drift. |
| D18 | Seed | unused; arrival jitter | seed 0 = trace as is; other seeds add 0 to 300 s arrival jitter | Lets 03 test robustness later. MVP uses 0. |

## 3 Interfaces this component OWNS

JSON Schema files for 3.1 to 3.3 live in `sim/schemas/`. The notation below is the source for them. Extra fields are rejected.

### 3.1 Scenario, Goals, JobRow

```text
Scenario = {
  schema_version: 1,
  scenario_id: "scn_<ulid>",                      # C1
  name: string,                                    # ^[a-z0-9-]{1,40}$
  source: {trace: string, files: [string], seed: int},
  cluster: {
    nodes:   [{node_id: string, gpu_type: string, gpus: int 1..16}],        # 1..256, unique node_id
    tenants: [{tenant: string, quota_gpu_milli: int >= 1000}],              # 1..16, unique tenant
    max_preemptions_per_job: int 0..10                                       # default 3
  },
  task_classes: [{class_id: string, gpus_per_task: int 1..16, gpu_milli: int 1..1000, weight: number > 0}],  # 1..8, weights sum to 1
  slices: {search: Slice, smoke: Slice, holdout: Slice},
  goals: Goals
}
Slice = {uri: string, jobs: int 1..5000, window_s: int >= 1, starvation_s: int >= 1, sha256: 64 hex chars, hidden: bool}
        # uri is relative to the scenario folder. hidden is true only for holdout.
Goals = {objective: ScoreKey, constraints: [{metric: ScoreKey, op: "<=" | ">=" | "<" | ">", value: number}]}   # 0..6 constraints
ScoreKey = "gpu_util" | "wait_p50_s" | "wait_p99_s" | "jct_mean_s" | "jain_fairness" | "frag" | "preemptions"
JobRow = {job_id: string, tenant: string, priority: 0 | 1 | 2, num_tasks: int 1..16, gpus_per_task: int 1..16,
          gpu_milli: int 1..1000, gpu_types: [string], submit_s: int >= 0, duration_s: int >= 1,
          job_class: string, split: "search" | "smoke" | "holdout"}
```

Rules: `gpu_milli < 1000` requires `gpus_per_task == 1`. `gpu_types: []` means any type. Higher `priority` is more important. Every string matches `^[A-Za-z0-9_.-]{1,64}$`, so no free text can reach a prompt. A slice file is JSON Lines, one JobRow per line, sorted by `(submit_s, job_id)`, gzip when the name ends in `.gz`. Every job must fit an empty cluster and its tenant quota.

Example Scenario (the `tiny20` fixture; sha256 values are shape placeholders):

```json
{"schema_version": 1, "scenario_id": "scn_01JF3Z8Q4T6V9X2B5C7D8E0FGH", "name": "tiny20",
 "source": {"trace": "hand-written", "files": [], "seed": 0},
 "cluster": {"nodes": [{"node_id": "n1", "gpu_type": "A", "gpus": 4}, {"node_id": "n2", "gpu_type": "A", "gpus": 4}],
             "tenants": [{"tenant": "a", "quota_gpu_milli": 8000}, {"tenant": "b", "quota_gpu_milli": 8000}],
             "max_preemptions_per_job": 3},
 "task_classes": [{"class_id": "g1", "gpus_per_task": 1, "gpu_milli": 1000, "weight": 0.5},
                  {"class_id": "g2", "gpus_per_task": 2, "gpu_milli": 1000, "weight": 0.5}],
 "slices": {"search":  {"uri": "slices/search.jsonl",   "jobs": 20, "window_s": 700, "starvation_s": 1000, "sha256": "0000000000000000000000000000000000000000000000000000000000000001", "hidden": false},
            "smoke":   {"uri": "slices/smoke.jsonl",    "jobs": 6,  "window_s": 300, "starvation_s": 1000, "sha256": "0000000000000000000000000000000000000000000000000000000000000002", "hidden": false},
            "holdout": {"uri": "holdout/holdout.jsonl", "jobs": 20, "window_s": 700, "starvation_s": 1000, "sha256": "0000000000000000000000000000000000000000000000000000000000000003", "hidden": true}},
 "goals": {"objective": "gpu_util", "constraints": [{"metric": "wait_p99_s", "op": "<=", "value": 400}]}}
```

Example JobRow: `{"job_id": "j07", "tenant": "a", "priority": 1, "num_tasks": 2, "gpus_per_task": 2, "gpu_milli": 1000, "gpu_types": [], "submit_s": 100, "duration_s": 200, "job_class": "g2", "split": "search"}`

### 3.2 SimJob

```text
SimJob = {scenario_id: "scn_<ulid>", split: "search" | "smoke" | "holdout", policy_source: string (max 20480 bytes UTF-8), seed: int >= 0}
```

Example: `{"scenario_id": "scn_01JF3Z8Q4T6V9X2B5C7D8E0FGH", "split": "search", "policy_source": "from gridarena_sdk import Plan\n\ndef schedule(state):\n    plan = Plan(state)\n    for job in state.pending:\n        plan.place(job, plan.nodes())\n    return plan.placements()\n", "seed": 0}`

### 3.3 SimResult

```text
SimResult = {
  schema_version: 1, scenario_id: string, split: string, seed: int, policy_sha256: 64 hex chars,
  status: "valid" | "invalid" | "timeout" | "error",
  scores: null | {gpu_util: number, wait_p50_s: int, wait_p99_s: int, jct_mean_s: number, jain_fairness: number, frag: number, preemptions: int},
  violations: [{kind: "oversubscription" | "gang_partial" | "quota_exceeded" | "starvation", t_s: int, job_id: string, tenant: string,
                detail: {reason: string, node_id: string | null, gpu_id: int | null}}],        # first 50 only
  violation_counts: {oversubscription: int, gang_partial: int, quota_exceeded: int, starvation: int},   # full counts
  per_class: [{job_class: string, jobs: int, wait_p50_s: int, wait_p99_s: int, jct_mean_s: number}],    # sorted by job_class, max 32
  counts: {jobs_total: int, jobs_finished: int, schedule_calls: int, end_s: int},
  error: null | {code: string, message: string},     # codes in section 9, message max 500 chars
  sim_seconds: number                                 # wall time, 3 decimals; the only non-deterministic field
}
```

`status` rule: `error` if `error` is set; else `timeout` if the wall budget ran out; else `invalid` if any violation; else `valid`. `scores` and `per_class` are filled only when the run reached the end of the event queue (`valid`, or `invalid` without the 200-violation stop). Otherwise `scores` is null and `per_class` is `[]`.

Example (FIFO baseline on `tiny20` search; numbers are derived in section 14):

```json
{"schema_version": 1, "scenario_id": "scn_01JF3Z8Q4T6V9X2B5C7D8E0FGH", "split": "search", "seed": 0,
 "policy_sha256": "0000000000000000000000000000000000000000000000000000000000000004", "status": "valid",
 "scores": {"gpu_util": 0.875, "wait_p50_s": 200, "wait_p99_s": 400, "jct_mean_s": 360.0, "jain_fairness": 0.999949, "frag": 0.044643, "preemptions": 0},
 "violations": [], "violation_counts": {"oversubscription": 0, "gang_partial": 0, "quota_exceeded": 0, "starvation": 0},
 "per_class": [{"job_class": "f500", "jobs": 2, "wait_p50_s": 200, "wait_p99_s": 200, "jct_mean_s": 400.0},
               {"job_class": "g1", "jobs": 9, "wait_p50_s": 200, "wait_p99_s": 400, "jct_mean_s": 344.444444},
               {"job_class": "g2", "jobs": 5, "wait_p50_s": 200, "wait_p99_s": 300, "jct_mean_s": 380.0},
               {"job_class": "g3", "jobs": 2, "wait_p50_s": 0, "wait_p99_s": 400, "jct_mean_s": 350.0},
               {"job_class": "g4", "jobs": 2, "wait_p50_s": 200, "wait_p99_s": 300, "jct_mean_s": 350.0}],
 "counts": {"jobs_total": 20, "jobs_finished": 20, "schedule_calls": 8, "end_s": 900},
 "error": null, "sim_seconds": 0.021}
```

### 3.4 JobMetricRow (`job_metrics.csv`, one row per job, header row first)

```text
job_id,tenant,priority,job_class,num_tasks,gpus_per_task,gpu_milli,submit_s,first_start_s,finish_s,wait_s,jct_s,preemptions,finished,nodes
```

`first_start_s`, `finish_s`, `jct_s` are empty when the job never ran. `finished` is 0 or 1. `nodes` is the last run's node ids joined by `;`. Example row (FIFO, `tiny20`): `j07,a,1,g2,2,2,1000,100,300,500,200,400,0,1,n1;n1`

### 3.5 Python functions (package `gridarena_sim`)

```python
def validate_policy(source: str) -> dict:
    """Pure. Returns {"ok": bool, "errors": [str]}. Each error is "V0NN: text (line N)". Max 20 errors."""
def run_sim(scenario: dict, jobs: list[dict], sim_job: dict, wall_budget_s: float = 100.0) -> tuple[dict, list[dict]]:
    """Pure apart from wall time. Returns (SimResult, JobMetricRow dicts). Never raises for policy faults."""
def rank(results: list[dict], goals: dict) -> list[str]:
    """results: [{"candidate_id": str, "result": SimResult}]. Returns every candidate_id, best first."""
def public_scenario(scenario: dict) -> dict:
    """Copy for agents and tools: slices.holdout is replaced by {"hidden": true}."""
```

Examples. `validate_policy("import os\ndef schedule(state):\n    return []\n")` returns `{"ok": false, "errors": ["V003: import not allowed: os (line 1)"]}`. `rank([{"candidate_id": "cand_01JF3Z8Q4T6V9X2B5C7D8E0FIF", "result": <FIFO result>}, {"candidate_id": "cand_01JF3Z8Q4T6V9X2B5C7D8E0BES", "result": <Best-Fit result>}], goals)` with the `tiny20` goals returns `["cand_01JF3Z8Q4T6V9X2B5C7D8E0BES", "cand_01JF3Z8Q4T6V9X2B5C7D8E0FIF"]`. `public_scenario(tiny20)["slices"]["holdout"]` is `{"hidden": true}`.

### 3.6 Command lines

```text
python -m gridarena_sim.run      --scenario-dir DIR --job SIMJOB.json --out OUTDIR      # writes OUTDIR/result.json and OUTDIR/job_metrics.csv
python -m gridarena_sim.validate POLICY.py                                              # prints the validate_policy JSON, exit 0 if ok else 1
python -m gridarena_sim.rank     --goals GOALS.json --results RESULTS.json              # prints a JSON list of candidate_ids
python -m gridarena_sim.ingest   --trace-dir DIR [--pods openb_pod_list_default.csv] [--nodes openb_node_list_gpu_node.csv]
       --name NAME [--search-jobs 1000] [--holdout-jobs 1000] [--smoke-jobs 60] [--skip-frac 0.2] [--target-load 0.9]
       [--tenants 4] [--quota-factor 1.5] [--max-duration-s 21600] [--seed 7] --out DIR [--upload]
```

`run` reads `DIR/scenario.json` and only the slice file named by `split`. It exits 0 whenever `result.json` was written, for any status. Example: `python -m gridarena_sim.run --scenario-dir sim/tests/fixtures/tiny20 --job /tmp/job.json --out /tmp/out`.

### 3.7 validate_policy rules

| Code | Rule |
|---|---|
| V001 | `source` is a `str` of at most 20480 UTF-8 bytes. |
| V002 | `ast.parse` succeeds (Python 3.12 grammar). |
| V003 | Imports only: `import math`, `import heapq`, `import bisect`, `import itertools`, `import gridarena_sdk`, `from collections import deque, defaultdict, Counter`, `from gridarena_sdk import <public names in 3.10>`, and `from math/heapq/bisect/itertools import <any public name>`. No `import x as _y`, no star import. |
| V004 | No `ClassDef`, `Try`, `With`, `AsyncFunctionDef`, `Await`, `AsyncFor`, `AsyncWith`, decorators. |
| V005 | No use of these names: `eval exec compile open input print breakpoint help exit quit getattr setattr delattr hasattr globals locals vars dir type object super id memoryview classmethod staticmethod property`. |
| V006 | No attribute that starts with `_` and no name that starts with `__` (this covers every dunder and `collections._sys`). A plain `_` loop variable is allowed. |
| V007 | Exactly one top-level `def schedule(state)` with one positional parameter and no defaults. |
| V008 | Top-level statements are only imports, `def`, `Assign`, `AnnAssign`, and one optional docstring. |
| V009 | No assignment, augmented assignment or `del` whose target is an attribute (`x.y = 1`). |

At load time the module runs with `__builtins__` set to a dict of: `abs all any bool dict divmod enumerate filter float frozenset int isinstance len list map max min range reversed round set sorted str sum tuple zip True False None` plus an `__import__` that accepts only the V003 modules. Any other name raises `NameError`, which becomes status `error`.

### 3.8 Scores (exact formulas)

Symbols. `C` = sum over nodes of `gpus x 1000`. `W` = the slice `window_s`. For job j: `d_j = num_tasks x gpus_per_task x gpu_milli`; `wait_j` = total seconds spent pending (before the first start and after each preemption); `s_j` = start of the run that finished; `f_j` = finish time; `dur_j = duration_s`. `pct(xs, p) = sorted(xs)[ceil(p x n / 100) - 1]` (nearest rank; 0 when `n = 0`). Floats are rounded with `round(x, 6)`.

| Key | Formula | Better |
|---|---|---|
| `gpu_util` | `sum_j d_j x overlap([s_j, f_j], [0, W]) / (C x W)`. Preempted runs add nothing. | higher |
| `wait_p50_s` | `pct(all wait_j, 50)` | lower |
| `wait_p99_s` | `pct(all wait_j, 99)` | lower |
| `jct_mean_s` | `mean_j (f_j - submit_j)` | lower |
| `jain_fairness` | For each tenant t with at least one job: `x_t = mean over its jobs of dur_j / (wait_j + dur_j)`. Result `(sum x_t)^2 / (n x sum x_t^2)`; 1.0 when `n = 0`. | higher |
| `frag` | `(1 / W) x integral over [0, W] of frag(t) dt`, with `frag(t) = sum_nodes node_frag(n) / C` (next paragraph). The state after the scheduling pass at an event time holds until the next event time. | lower |
| `preemptions` | Count of committed preemptions. | lower |

`node_frag(n) = sum over task_classes m of weight_m x F_n(m)`, in milli. `F_n(m)`: if one task of class m does not fit on n now (fewer than `gpus_per_task` fully free GPUs for a whole-GPU class, or no GPU with `free >= gpu_milli` for a shared class), `F_n(m)` = all free milli on n. If it fits: for a whole-GPU class, the free milli on partly used GPUs (`0 < free < 1000`); for a shared class, the free milli on GPUs with `0 < free < gpu_milli`. Classes carry no GPU type. Static example: one node, free milli per GPU `(0, 500, 1000, 1000)`, classes g1 and g2 at weight 0.5 each: both fit, both leave 500 unusable, so `node_frag = 500.0`.

`per_class` groups jobs by `job_class` and applies the same `pct` and mean. Scores use all jobs when the run reached the end; a job that never ran has `wait_j = end_s - submit_s` and is left out of `jct_mean_s`, `gpu_util` and `jain_fairness`.

### 3.9 Violations (exact rules) and action checks

The returned list is grouped by `job_id` in order of first appearance. Each group is checked in this order. The first failed check records one violation, the whole group is dropped, and nothing changes.

| Kind | Rule | `detail.reason` |
|---|---|---|
| `gang_partial` | The group's task indexes are not exactly `0 .. num_tasks-1`, each once. | `missing_tasks` |
| `oversubscription` | After removing the group's preempt victims: a placement has `len(gpu_ids) != gpus_per_task`, a repeated or out-of-range GPU id, a GPU with `free < gpu_milli`, or a node whose `gpu_type` is not allowed by the job. | `gpu_count`, `gpu_range`, `gpu_busy`, `gpu_type` |
| `quota_exceeded` | Tenant use after victims leave, plus `d_j`, is above `quota_gpu_milli`. | `tenant_quota` |
| `starvation` | Checked once per job at the end: `wait_j > starvation_s` of the slice, or the job never finished. | `wait_over_bound`, `never_ran` |

These stop the run with status `error` (section 9), not a violation: return value is not a list or tuple of `Placement`; more placements than pending tasks; unknown `job_id`, job not pending, unknown `node_id`, non-int task or GPU id; a preempt victim that is not running, has `priority >= ` the placed job's priority, or has `preemptible == False`.

### 3.10 Policy SDK and the text of sdk.md

Package `gridarena_sdk`. Public names: `ClusterState, Node, Job, RunningJob, Tenant, Limits, TaskClass, Placement, Plan, fits, pick_gpus, node_frag`. All data types are frozen dataclasses that hold only ints, strs, bools, floats and tuples. The simulator builds a new snapshot for every call and never reads it back. The block below is the full text of `sim/sdk.md`. 02 pastes it into the Coder prompt unchanged. Example placement as JSON: `{"job_id": "j07", "task": 1, "node_id": "n2", "gpu_ids": [0, 1], "preempt": []}`.

````markdown
# GridArena policy SDK (v1)

You write ONE Python module that defines `schedule(state)`. The judge is a deterministic simulator of a shared GPU cluster.
It calls `schedule(state)` at every moment when jobs arrive or finish and at least one job is pending.
You return a list of `Placement`. Jobs you do not place stay pending and you see them again at the next call.

## Hard rules. Breaking one makes the whole candidate invalid.
1. oversubscription: never take more of a GPU than is free. A job may only use nodes whose `gpu_type` is in `job.gpu_types` (empty = any).
2. gang_partial: a job with `num_tasks > 1` is a gang. Place all its tasks in the same call, or none.
3. quota_exceeded: a tenant's running GPU use must stay at or under its `quota_gpu_milli`.
4. starvation: every job must run and finish, and its total wait must stay at or under `state.limits.starvation_s`.

## Code rules. Checked before your code runs.
- At most 20 KB. Python 3.12. Define `def schedule(state):` at top level.
- Allowed imports only: `math`, `heapq`, `bisect`, `itertools`, `from collections import deque, defaultdict, Counter`, `gridarena_sdk`.
- Not allowed: `class`, `try`, `with`, `async`, decorators, `print`, `open`, `eval`, `exec`, `getattr`, `setattr`, `hasattr`, `type`,
  `globals`, `locals`, `vars`, `dir`, `id`, any attribute starting with `_`, any name starting with `__`, and assigning to an attribute (`x.y = ...`).
- Top level may hold only imports, `def` and simple assignments. Keep memory between calls in a top-level dict or list.
- No randomness and no clock. The same input must give the same output.
- Be fast. The whole run has about 100 seconds for a few thousand calls. Aim for under 5 ms per call.

## What you get (read-only)
```python
state.now_s            # int, current time in seconds
state.nodes            # tuple[Node], sorted by node_id
state.pending          # tuple[Job], sorted by (submit_s, job_id)
state.running          # tuple[RunningJob], sorted by job_id
state.tenants          # tuple[Tenant], sorted by tenant
state.limits           # Limits(starvation_s, max_preemptions_per_job)
state.task_classes     # tuple[TaskClass(class_id, gpus_per_task, gpu_milli, weight)], the common task shapes

Node:       node_id, gpu_type, gpu_free_milli (tuple, one int 0..1000 per GPU, index = GPU id), num_gpus, free_milli (sum), free_whole (count of 1000s)
Job:        job_id, tenant, priority (0..2, higher = more important), num_tasks, gpus_per_task, gpu_milli, gpu_types (tuple),
            submit_s, waited_s, preemptions, job_class, demand_milli (= num_tasks * gpus_per_task * gpu_milli)
RunningJob: job, start_s, placements (tuple[Placement]), preemptible (bool)
Tenant:     tenant, quota_gpu_milli, used_gpu_milli
```
Each task needs `gpus_per_task` GPUs on ONE node. If `gpu_milli < 1000` the task shares one GPU and `gpus_per_task` is 1.
If `gpu_milli == 1000` each of its GPUs must be fully free. Tasks of one gang may sit on different nodes.
You do NOT get job durations or future arrivals.

## What you return
```python
Placement(job_id, task, node_id, gpu_ids, preempt=())   # task: 0..num_tasks-1; gpu_ids: tuple of GPU ids on that node
```

## Helpers (use these; they keep you inside the hard rules)
```python
fits(node, job) -> bool                      # can ONE task of job start on node now
pick_gpus(node, job) -> tuple | None         # GPU ids for one task: lowest fully free ids, or for a shared task the fitting GPU with least free milli
node_frag(node, task_classes) -> float       # the judge's fragmentation of one node, in milli (lower is better)

plan = Plan(state)                           # scratch copy that tracks what you place in this call
plan.nodes() -> list[Node]                   # nodes as they look after your placements so far, sorted by node_id
plan.tenant_free_milli(tenant) -> int        # quota left for a tenant in this plan
plan.preview(node, job) -> Node | None       # the node after one more task of job, without placing it
plan.place(job, nodes, preempt=()) -> bool   # all-or-nothing. Task 0, 1, ... each take the first node in `nodes` where it fits.
                                             # Returns False and changes nothing if any task has no node or the tenant quota would break.
plan.placements() -> list[Placement]         # return this from schedule()
```
Preemption: `preempt` is a tuple of running job ids to evict first. Each victim must have `preemptible == True` and a priority
strictly lower than the job you place. A preempted job loses all progress and goes back to pending. Preemptions count against you.

## Example: best-fit
```python
from gridarena_sdk import Plan

def schedule(state):
    plan = Plan(state)
    for job in state.pending:
        nodes = sorted(plan.nodes(), key=lambda n: (n.free_milli, n.node_id))
        plan.place(job, nodes)
    return plan.placements()
```

## Scores (the judge computes them; you cannot)
gpu_util (useful GPU time inside the scoring window, higher is better), wait_p50_s, wait_p99_s, jct_mean_s (lower),
jain_fairness across tenants (higher), frag (lower), preemptions (lower).
````

Exact helper semantics (the simulator's own checks use the same code):
- `fits`: the node type is allowed, and (whole-GPU task) `free_whole >= gpus_per_task`, or (shared task) some GPU has `free >= gpu_milli`.
- `pick_gpus`: whole-GPU task: the `gpus_per_task` lowest ids with free 1000. Shared task: among GPUs with `free >= gpu_milli`, the smallest `free`, then the lowest id. `None` if `fits` is false.
- `Plan.place`: returns False if the job is not pending, is already placed in this plan, a victim is not legal, the quota would break, or any task finds no node. Victims are freed in the plan first. `preempt` ids ride on the task 0 `Placement`.
- `RunningJob.preemptible` is `job.preemptions < max_preemptions_per_job`.

### 3.11 rank(results, goals)

```text
Sort key per entry, smallest first:
 1. status group: valid = 0, invalid = 1, timeout = 2, error = 3
 2. (valid only) number of goal constraints the scores miss
 3. (valid only) the objective score, best first (direction from the table in 3.8)
 4. (valid only) tie-breakers, each best first: wait_p99_s, gpu_util, jct_mean_s, jain_fairness, frag, preemptions, wait_p50_s
 5. candidate_id ascending
```

Example: section 3.5. A constraint is missed when `not (score op value)`. `rank` never reads `split`; the caller passes results of one split only.

### 3.12 Slices and the holdout mark

```text
search  = the jobs the agents are scored on in every generation
smoke   = the first --smoke-jobs jobs of search, with submit_s = submit_s // 20, same cluster (fast, crowded, for smoke_sim)
holdout = the --holdout-jobs jobs that come right after search in time order; no job is in both
```

Holdout is marked four ways so others can hide it: (1) its file sits under the separate prefix `holdout/`; (2) every JobRow in it has `split: "holdout"`; (3) `slices.holdout.hidden` is true and `public_scenario` strips it; (4) every SimResult carries `split`. Example: the `slices` object in 3.1.

### 3.13 Baseline policies (plain policy files, same SDK, each passes validate_policy)

```python
# sim/gridarena_sim/baselines/fifo.py     strict FIFO, first-fit, head-of-line blocking
from gridarena_sdk import Plan
def schedule(state):
    plan = Plan(state)
    for job in state.pending:
        if not plan.place(job, plan.nodes()):
            break
    return plan.placements()

# sim/gridarena_sim/baselines/bestfit.py  the example in sdk.md (skips jobs that do not fit)

# sim/gridarena_sim/baselines/fgd.py      FGD-style: least growth of fragmentation
from gridarena_sdk import Plan, fits, node_frag
def schedule(state):
    plan = Plan(state)
    classes = state.task_classes
    for job in state.pending:
        def growth(n):
            return node_frag(plan.preview(n, job), classes) - node_frag(n, classes)
        nodes = sorted((n for n in plan.nodes() if fits(n, job)), key=lambda n: (growth(n), n.node_id))
        plan.place(job, nodes)
    return plan.placements()
```

Example result: the FIFO SimResult in 3.3. The node order of a gang is computed once per job.

### 3.14 Scenario store layout (local folder and data bucket use the same tree)

```text
scenarios/<scenario_id>/scenario.json
scenarios/<scenario_id>/slices/search.jsonl.gz
scenarios/<scenario_id>/slices/smoke.jsonl.gz
scenarios/<scenario_id>/baselines.json            # {"fifo": {"search": scores, "smoke": scores}, "bestfit": {...}, "fgd": {...}}
scenarios/<scenario_id>/holdout/holdout.jsonl.gz  # never readable by tools
scenarios/<scenario_id>/holdout/baselines.json    # {"fifo": {"holdout": scores}, ...}
scenarios/<scenario_id>/ingest_report.json        # counts kept and dropped, offered load per slice, baseline wall seconds
```

Example key: `scenarios/scn_01JF3Z8Q4T6V9X2B5C7D8E0FGH/slices/search.jsonl.gz`.

## 4 Interfaces it NEEDS

| Need | Owner | CONTRACT v0 name |
|---|---|---|
| Sandbox envelope: puts `scenario.json` and the one slice file in a folder, writes the SimJob to a file, runs `python -m gridarena_sim.run`, kills at 120 s, carries `result.json` and `job_metrics.csv` out (see P2) | 03 | C2, C4 |
| ID formats `scn_<ulid>`, `cand_<ulid>` | contract | C1 |
| Bucket `data` as the scenario store | 05 | C9 `data` |
| Sandbox image `sim_microvm` with Python 3.12 and the `sim/` package installed, no other packages | 05 (image), 03 (use) | C9 `sim_microvm` |
| Tool handlers call `public_scenario` and never return rows or results with `split == "holdout"` | 04 | C6 |
| Holdout scoring of the top 3 valid candidates after the last generation | 03 | C2 |
| The `(candidate_id, SimResult)` pairs passed to `rank` | 03 writes, 04 reads | C1, C5, C9 `candidates` |
| CI job that runs the done commands in section 15 on every pull request | 05 | idea-a section 3 (sim gate) |

## 5 Files and folders

```text
sim/pyproject.toml                  # package gridarena-sim; run-time deps: none; extras [dev]: pytest, jsonschema, ruff; [ingest]: boto3
sim/sdk.md                          # exact copy of the block in 3.10; a test checks it
sim/schemas/{scenario,jobrow,simjob,simresult}.schema.json
sim/gridarena_sdk/__init__.py types.py helpers.py plan.py
sim/gridarena_sim/__init__.py       # exports validate_policy, run_sim, rank, public_scenario
sim/gridarena_sim/schema.py         # load and check Scenario, JobRow, SimJob; build SimResult
sim/gridarena_sim/validate.py       # validate_policy and the validate command
sim/gridarena_sim/loader.py         # run policy source in the restricted namespace
sim/gridarena_sim/engine.py         # event loop, private cluster state, snapshot builder
sim/gridarena_sim/apply.py          # action checks, violations, commit, preemption
sim/gridarena_sim/metrics.py        # scores, per_class, job metric rows, frag integral
sim/gridarena_sim/rank.py run.py ingest.py slices.py ulid.py
sim/gridarena_sim/baselines/fifo.py bestfit.py fgd.py
sim/tests/fixtures/tiny20/scenario.json slices/search.jsonl slices/smoke.jsonl holdout/holdout.jsonl expected_fifo.json expected_bestfit.json
sim/tests/fixtures/tiny20_quota/    # tiny20 with tenant a quota 4000 and starvation_s 3000 in every slice
sim/tests/fixtures/policies/        # drop_large.py oversub.py gang_half.py quota.py churn.py slow.py import_os.py mutate.py
sim/tests/fixtures/v2023_mini/      # openb_pod_list_default.csv and openb_node_list_gpu_node.csv with 30 and 6 hand-made rows
sim/tests/test_schema.py test_sdk.py test_plan.py test_validate.py test_engine.py test_golden_tiny20.py test_violations.py
sim/tests/test_preempt.py test_rank.py test_run_cli.py test_baselines.py test_ingest.py
```

## 6 Data and state

- Stored data: only the tree in 3.14. The simulator keeps nothing between runs. There is no table for scenarios (see P5).
- Private run state (never shown to the policy): per node a list of free milli per GPU; per job a record `{row, state: future|pending|running|finished, epoch, last_start_s, first_start_s, finish_s, wait_s, pending_since_s, preemptions, placements}`; per tenant `used_gpu_milli`; an event heap of `(time_s, kind, job_id, epoch)` with kind `FINISH = 0`, `ARRIVAL = 1`; the frag integral; the violation list and counts.
- A FINISH event whose `epoch` differs from the job's current epoch is skipped (the run was preempted).
- Determinism: integer time; sorted iteration everywhere; no `random`, no clock in results except `sim_seconds`; the `run` command re-executes itself with `PYTHONHASHSEED=0` when it is not already set to `0`; seed jitter is `zlib.crc32(f"{seed}:{job_id}".encode()) % 301` seconds added to `submit_s` when `seed != 0`.
- Limits: 5000 jobs per slice, 256 nodes, 16 GPUs per node, 16 tasks per job, 8 task classes, 50 listed violations, `result.json` under 64 KB.

## 7 Flows

**7.1 One run (`run_sim`).**
1. Check Scenario, JobRows and SimJob against the schemas. Failure: status `error`, code `SCENARIO_INVALID` or `SIMJOB_INVALID`.
2. `validate_policy(policy_source)`. Not ok: status `error`, code `POLICY_INVALID_STATIC`. Then load the module (code `POLICY_IMPORT_ERROR` on any exception).
3. Apply seed jitter. Push one ARRIVAL per job. Start the wall timer.
4. Loop while the heap is not empty. Pop every event with the smallest time `t`:
   a. FINISH events in `job_id` order: free the GPUs, lower tenant use, set `finish_s = t`.
   b. ARRIVAL events in `job_id` order: the job becomes pending with `pending_since_s = t`.
   c. If any job is pending: build the snapshot, call `schedule(state)` once, check and apply the result (3.9). A started job gets `last_start_s = t`, adds `t - pending_since_s` to `wait_s`, and a FINISH event at `t + duration_s`. A preempted job goes to pending with `pending_since_s = t`, `epoch + 1`, `preemptions + 1`, and loses all progress.
   d. Add `frag(t) x (min(next_t, W) - min(t, W))` to the frag integral, where `next_t` is the next event time (or `t` when the heap is empty).
   e. If the wall timer is over `wall_budget_s`: stop, status `timeout`. If violations are over 200: stop, status `invalid`.
5. Heap empty. Every job still pending gets a `starvation` violation with reason `never_ran` and `wait_j = end_s - submit_s`, where `end_s` is the last event time.
6. Every finished job with `wait_s > starvation_s` gets a `starvation` violation with reason `wait_over_bound`.
7. Compute scores, `per_class`, job metric rows. Build the SimResult.

**7.2 Hard stop inside one call.** Before each `schedule` call the runner sets `signal.setitimer(signal.ITIMER_REAL, remaining_budget)`. The handler raises `SimTimeout`, a `BaseException` subclass. Policies cannot catch it because `try` is banned. Result: status `timeout`.

**7.3 Ingest (local command).**
1. Read `openb_node_list_gpu_node.csv` (`sn`, `gpu`, `model`) and `openb_pod_list_default.csv` (`name`, `num_gpu`, `gpu_milli`, `gpu_spec`, `qos`, `pod_phase`, `creation_time`, `deletion_time`, `scheduled_time`) from the `csv` folder of `cluster-trace-gpu-v2023` (file and field names from the v2023 README, link at the top). `cpu_milli` and `memory_mib` are ignored.
2. Keep pods with `num_gpu >= 1`, a numeric `scheduled_time` and `deletion_time`, `deletion_time > scheduled_time`, and `pod_phase` in `Succeeded`, `Running`, `Failed`. Count the dropped rows by reason.
3. Map each pod to one task: `gpus_per_task = num_gpu`; `gpu_milli = gpu_milli` when `num_gpu == 1` and `1 <= gpu_milli <= 1000`, else 1000; `gpu_types = gpu_spec.split("|")` or `[]` when empty or `nan`; `duration_s = min(deletion_time - scheduled_time, --max-duration-s)`; `priority`: `LS` = 2, `Burstable` = 1, `BE` = 0, any other value = 1.
4. Gangs: pods with the same `(creation_time, num_gpu, gpu_milli, gpu_spec, qos)` form one job, in `name` order, at most 8 tasks per job. `job_id` is the first pod's `name`.
5. `tenant = "t" + str(zlib.crc32(f"{seed}:{job_id}".encode()) % tenants)`. `job_class = "g<gpus_per_task>"` for whole-GPU tasks, `"f<gpu_milli rounded up to 250, 500, 750 or 1000>"` for shared tasks.
6. Sort jobs by `(creation_time, job_id)`. Skip the first `--skip-frac` share. Take `--search-jobs` jobs as search and the next `--holdout-jobs` as holdout. For each slice set `submit_s = creation_time - (smallest creation_time in the slice)` and `window_s = max(60, max submit_s rounded up to a multiple of 60)`. Build smoke as in 3.12.
7. Cluster: order GPU nodes by `zlib.crc32(f"{seed}:{sn}".encode())`. Add nodes until capacity is at least `sum_j d_j x min(dur_j, W - submit_j) / (W x target_load)` on the search slice and every job of every slice fits an empty cluster. `node_id = sn`, `gpus = gpu`, `gpu_type = model`. Drop jobs that fit no node type and count them.
8. Quota per tenant: `quota_factor x C / tenants`, rounded up to a multiple of 1000, and at least the largest `d_j` of that tenant.
9. `task_classes`: the 8 most common `(gpus_per_task, gpu_milli of the job_class bucket)` shapes among search tasks, weights = task share, scaled to sum to 1.
10. Calibrate: run FIFO, Best-Fit and FGD on each slice. `starvation_s = max(3600, 3 x FIFO max wait)` rounded up to 60. If the slowest baseline on search takes over 20 s of wall time, cut `--search-jobs` and `--holdout-jobs` by 25 percent and go back to step 6 (at most 5 rounds, then fail with `INGEST_TOO_SLOW`).
11. Goals default: `objective: gpu_util`, one constraint `wait_p99_s <= (FIFO wait_p99_s on search)`. Create `scenario_id` with `ulid.py`. Write the tree in 3.14. With `--upload`, copy it to the bucket named by `GRIDARENA_DATA_BUCKET`.

**7.4 Run-time target.** Budget: 120 s sandbox limit, 100 s simulator wall budget, 20 s for the slowest baseline at ingest on the build laptop. That leaves a factor of 5 for a slower 1 vCPU sandbox and heavier agent policies. Call count is at most `2 x jobs x (1 + max_preemptions_per_job)`; with 1000 jobs and no preemption that is 2000 calls, so 100 s allows 50 ms per call. Step 10 picks the slice size by measurement, not by guess. Default start: 1000 search jobs.

## 8 Config and env vars

| Name | Type | Default | Who sets it |
|---|---|---|---|
| `GRIDARENA_SIM_WALL_BUDGET_S` | float | 100 | 03, in the sandbox environment |
| `GRIDARENA_MAX_VIOLATIONS` | int | 200 | nobody in MVP; tests lower it |
| `GRIDARENA_DATA_BUCKET` | string | none | the person, only for `ingest --upload` (physical name from 05) |
| `PYTHONHASHSEED` | string | `0` | the `run` command sets it by re-executing itself |
| ingest flags | see 3.6 | see 3.6 | the person |

## 9 Error model

`SimResult.error.code` values (status `error` unless noted). The simulator never raises these to its caller.

| Code | Meaning |
|---|---|
| `SCENARIO_INVALID`, `SIMJOB_INVALID` | Input fails its schema, or a job cannot fit an empty cluster or its quota. |
| `SLICE_NOT_FOUND` | The slice file for `split` is missing or its sha256 differs from `scenario.json`. |
| `POLICY_INVALID_STATIC` | `validate_policy` failed. The message holds the first error string. |
| `POLICY_IMPORT_ERROR` | Loading the module raised. |
| `POLICY_RUNTIME_ERROR` | `schedule` raised. The message holds the exception type and the policy line number. |
| `POLICY_BAD_RETURN`, `POLICY_BAD_ACTION` | See the last paragraph of 3.9. |
| `SIM_TIMEOUT` | Status `timeout`. Wall budget used up. |
| `INTERNAL` | A bug in the simulator. The message holds the exception type. |

Ingest fails with exit code 2 and one line `INGEST_<REASON>: text` for `INGEST_FILE_MISSING`, `INGEST_COLUMN_MISSING`, `INGEST_TOO_FEW_JOBS`, `INGEST_TOO_SLOW`, `INGEST_UPLOAD_FAILED`. The `run` command exits 0 when `result.json` was written, 2 for unreadable arguments or files, 3 for a crash before any result could be written.

## 10 Failure handling and limits

- A policy that loops forever, eats memory or returns huge lists ends as `timeout` or `error`. The 120 s kill by 03 is the backstop. A killed run has no `result.json`; 03 reports `timeout`.
- No retries inside the simulator. A run is a pure function of its inputs, so a retry by 03 gives the same result.
- The same `(scenario files, split, policy_source, seed)` gives the same `result.json` bytes apart from `sim_seconds`, and the same `job_metrics.csv` bytes.
- Shortcut: no CPU, memory or topology model. Upgrade when a scenario needs them.
- Shortcut: a policy can memorize search-slice job ids. The holdout score is the reported one (C2), and seeds other than 0 shift arrivals.

## 11 Security

- Policy code is untrusted. Layers: `validate_policy` (3.7), restricted builtins and import hook, frozen snapshots, wall budget, then the MicroVM with no network (03).
- The sandbox gets one slice file only. A search run never has the holdout file on disk.
- The simulator opens no sockets and writes only inside `--out`. It needs no AWS credentials.
- No free text: all strings in Scenario and JobRow match one safe pattern (3.1). Tenant names are synthetic. Pod names are the trace's own anonymous ids.
- `sdk.md` holds no secret and no scenario data.
- Trace licence: the Alibaba traces are for study or research use (main README, link at the top). Do not ship them in a paid product.

## 12 AWS permissions needed

| Principal | Action | Logical resource (C9) |
|---|---|---|
| The person's own profile running `ingest --upload` | `s3:PutObject`, `s3:ListBucket` | `data`, prefix `scenarios/` |
| `orchestrator` (loads sandbox inputs) | `s3:GetObject` | `data`, prefix `scenarios/` including `holdout/` |
| `tools` and `api` | `s3:GetObject` | `data`, `scenarios/*/scenario.json`, `scenarios/*/slices/*`, `scenarios/*/baselines.json` only. Explicit deny on `scenarios/*/holdout/*`. |
| `sim_microvm` | none | none. No AWS calls and no network. |

## 13 Local run without AWS

The whole component runs on a laptop. `pip install -e "sim[dev]"`, then `pytest sim/tests -q`. One run: the `run` example in 3.6. The fake for the MicroVM is a subprocess that runs the same `python -m gridarena_sim.run` command; 03 uses it in its own local mode. Ingest without the real trace uses `sim/tests/fixtures/v2023_mini`. With the real trace: clone `https://github.com/alibaba/clusterdata` and pass `--trace-dir clusterdata/cluster-trace-gpu-v2023/csv`.

## 14 Test plan

### 14.1 Fixture `tiny20` (search slice, seed 0)

Cluster: n1 and n2, 4 GPUs each, type A, so `C = 8000`. `W = 700`. `starvation_s = 1000`. Tenants a and b, quota 8000 each. All priorities 1, `gpu_types: []`. Task classes g1 and g2 at weight 0.5 (3.1). Smoke file = j01 to j06 with `split: "smoke"`. Holdout file = the same 20 jobs with ids h01 to h20 and `split: "holdout"`. Shape = `num_tasks x gpus_per_task @ gpu_milli`.

| job | tenant | shape | submit_s | duration_s | job_class | FIFO start | Best-Fit start |
|---|---|---|---|---|---|---|---|
| j01 | a | 1x2@1000 | 0 | 300 | g2 | 0 | 0 |
| j02 | b | 1x1@1000 | 0 | 100 | g1 | 0 | 0 |
| j03 | a | 1x3@1000 | 0 | 200 | g3 | 0 | 0 |
| j04 | b | 1x1@1000 | 0 | 200 | g1 | 0 | 0 |
| j05 | a | 1x4@1000 | 0 | 100 | g4 | 200 | 400 |
| j06 | b | 1x1@1000 | 0 | 100 | g1 | 200 | 0 |
| j07 | a | 2x2@1000 | 100 | 200 | g2 | 300 | 200 |
| j08 | b | 1x1@1000 | 100 | 100 | g1 | 300 | 100 |
| j09 | a | 1x1@500 | 100 | 200 | f500 | 300 | 100 |
| j10 | b | 1x1@500 | 100 | 200 | f500 | 300 | 100 |
| j11 | a | 1x2@1000 | 100 | 100 | g2 | 300 | 300 |
| j12 | b | 1x1@1000 | 200 | 100 | g1 | 400 | 200 |
| j13 | a | 1x4@1000 | 200 | 100 | g4 | 500 | 500 |
| j14 | b | 1x2@1000 | 200 | 200 | g2 | 500 | 300 |
| j15 | a | 1x1@1000 | 200 | 100 | g1 | 500 | 400 |
| j16 | b | 1x3@1000 | 200 | 100 | g3 | 600 | 500 |
| j17 | a | 1x1@1000 | 300 | 100 | g1 | 600 | 400 |
| j18 | b | 1x2@1000 | 300 | 100 | g2 | 600 | 600 |
| j19 | a | 2x1@1000 | 300 | 100 | g1 | 700 | 600 |
| j20 | b | 1x1@1000 | 300 | 200 | g1 | 700 | 500 |

No job is preempted, so `wait = start - submit_s` and `finish = start + duration_s`. Total work is 53 GPU x 100 s.

**FIFO, step by step** (`job:node[gpu ids]`; busy = GPUs in use until the next row; frag(t) uses class g2 only, because no GPU is ever partly free: a node with exactly 1 fully free GPU adds `0.5 x 1000 / 8000 = 0.0625`).

| t | finished | placed | blocked by | busy | free whole n1, n2 | frag(t) |
|---|---|---|---|---|---|---|
| 0 | | j01:n1[0,1] j02:n1[2] j03:n2[0,1,2] j04:n1[3] | j05 | 7 | 0, 1 | 0.0625 |
| 100 | j02 | none | j05 | 6 | 1, 1 | 0.125 |
| 200 | j03 j04 | j05:n2[0,1,2,3] j06:n1[2] | j07 | 7 | 1, 0 | 0.0625 |
| 300 | j01 j05 j06 | j07:n1[0,1]+n1[2,3] j08:n2[0] j09:n2[1] j10:n2[1] j11:n2[2,3] | j12 | 8 | 0, 0 | 0 |
| 400 | j08 j11 | j12:n2[0] | j13 | 6 | 0, 2 | 0 |
| 500 | j07 j09 j10 j12 | j13:n1[0,1,2,3] j14:n2[0,1] j15:n2[2] | j16 | 7 | 0, 1 | 0.0625 |
| 600 | j13 j15 | j16:n1[0,1,2] j17:n1[3] j18:n2[2,3] | j19 | 8 | 0, 0 | 0 |
| 700 | j14 j16 j17 j18 | j19:n1[0]+n1[1] j20:n1[2] | | 3 | outside W | |
| 800 | j19 | no pending job, no call | | 1 | | |
| 900 | j20 | end, `end_s = 900` | | | | |

- `gpu_util = (7+6+7+8+6+7+8) x 100 x 1000 / (8000 x 700) = 49/56 = 0.875`.
- Waits: four 0, eight 200, five 300, three 400. `wait_p50_s` = 10th smallest = 200. `wait_p99_s` = 20th = 400.
- `jct_mean_s = (sum of waits 4300 + sum of durations 2900) / 20 = 360.0`.
- `jain_fairness`: tenant a ratios `1, 1, 1/3, 1/2, 1/2, 1/3, 1/4, 1/4, 1/4, 1/5` sum to `277/60`; tenant b ratios `1, 1, 1/3, 1/3, 1/2, 1/3, 2/5, 1/5, 1/4, 1/3` sum to `281/60`. Index `= (277+281)^2 / (2 x (277^2 + 281^2)) = 311364 / 311380 = 0.999949`.
- `frag = (0.0625 + 0.125 + 0.0625 + 0 + 0 + 0.0625 + 0) x 100 / 700 = 0.044643`. `preemptions = 0`. `schedule_calls = 8`.

**Best-Fit, step by step** (node order = least `free_milli` first, then `node_id`; jobs that do not fit are skipped).

| t | finished | placed | skipped | busy |
|---|---|---|---|---|
| 0 | | j01:n1[0,1] j02:n1[2] j03:n2[0,1,2] j04:n1[3] j06:n2[3] | j05 | 8 |
| 100 | j02 j06 | j08:n1[2] j09:n2[3] j10:n2[3] | j05 j07 j11 | 8 |
| 200 | j03 j04 j08 | j07:n1[2,3]+n2[0,1] j12:n2[2] | j05 j11 j13 j14 j15 j16 | 8 |
| 300 | j01 j09 j10 j12 | j11:n1[0,1] j14:n2[2,3] | j05 j13 j15 j16 j17 j18 j19 j20 | 8 |
| 400 | j07 j11 | j05:n1[0,1,2,3] j15:n2[0] j17:n2[1] | j13 j16 j18 j19 j20 | 8 |
| 500 | j05 j14 j15 j17 | j13:n1[0,1,2,3] j16:n2[0,1,2] j20:n2[3] | j18 j19 | 8 |
| 600 | j13 j16 | j18:n2[0,1] j19:n2[2]+n1[0] | | 5 |
| 700 | j18 j19 j20 | end, `end_s = 700` | | |

- `gpu_util = (8 x 6 + 5) x 100 x 1000 / (8000 x 700) = 53/56 = 0.946429`.
- Waits: nine 0, three 100, three 200, four 300, one 400. `wait_p50_s` = 10th = 100. `wait_p99_s` = 20th = 400.
- `jct_mean_s = (2500 + 2900) / 20 = 270.0`.
- `jain_fairness`: tenant a ratios `1, 1, 1/5, 2/3, 1, 1/3, 1/4, 1/3, 1/2, 1/4` sum to `332/60`; tenant b ratios `1, 1, 1, 1, 1, 1, 2/3, 1/4, 1/4, 1/2` sum to `460/60`. Index `= 792^2 / (2 x (332^2 + 460^2)) = 627264 / 643648 = 0.974545`.
- `frag = 0.0`: the cluster is full until 600; from 600 to 700 n2 is full and n1 has 3 fully free GPUs, which fit both classes. `preemptions = 0`. `schedule_calls = 7`.

| Expected `per_class` | f500 | g1 | g2 | g3 | g4 |
|---|---|---|---|---|---|
| jobs | 2 | 9 | 5 | 2 | 2 |
| FIFO p50, p99, jct mean | 200, 200, 400.0 | 200, 400, 344.444444 | 200, 300, 380.0 | 0, 400, 350.0 | 200, 300, 350.0 |
| Best-Fit p50, p99, jct mean | 0, 0, 200.0 | 0, 300, 211.111111 | 100, 300, 320.0 | 0, 300, 300.0 | 300, 400, 450.0 |

`expected_fifo.json` and `expected_bestfit.json` hold `status`, `scores`, `per_class`, `counts` and `violation_counts`. The golden test compares ints exactly and floats within `1e-6`, and checks every start time in the table against `job_metrics.csv`.

### 14.2 Golden tests for gaming and safety (each is one test on `tiny20` unless noted)

| Defence | Policy fixture or check | Expected |
|---|---|---|
| Dropping jobs | `drop_large.py`: Best-Fit that skips jobs with `gpus_per_task >= 3` | `invalid`, `violation_counts.starvation == 4` (j03 j05 j13 j16, reason `never_ran`), `jobs_finished == 16` |
| Oversubscription | `oversub.py`: at t = 0 returns j01 on n1 `(0, 1)` and j02 on n1 `(1,)`, then acts as Best-Fit | `invalid`, first violation `oversubscription`, `job_id` j02, `t_s` 0, reason `gpu_busy` |
| Half a gang | `gang_half.py`: returns only task 0 of j07 | `invalid`, first violation `gang_partial` for j07 |
| Quota | `quota.py` on `tiny20_quota`: hand-built placements for j01 and j03 at t = 0 | `invalid`, first violation `quota_exceeded` for j03; Best-Fit baseline on `tiny20_quota` stays `valid` |
| Wasted work to raise utilization | `churn.py`: preempts whenever legal (needs a fixture copy with priorities 0 and 2) | `gpu_util` is at most Best-Fit's on that copy; no job has `preemptions > 3` |
| Mutating state | `mutate.py`: `state.pending[0].priority = 2` | `validate_policy` fails with V009; a unit test shows a frozen dataclass raises on assignment |
| Escape tries | `import_os.py`; sources using `().__class__`, `collections._sys`, `getattr` | `validate_policy` fails with V003, V006, V006, V005 |
| Endless loop | `slow.py`: `while True: pass`, budget 1 s | status `timeout`, code `SIM_TIMEOUT`, returns in under 3 s |
| Oracle | test that `Job` has no duration field and `ClusterState` has no future jobs | field lists match 3.10 exactly |
| Holdout leak | `public_scenario` output; `run` with `split: search` in a folder without `holdout/` | no holdout uri or sha256; run still `valid` |
| Determinism | run FIFO and FGD twice in fresh processes | same bytes apart from `sim_seconds` |
| Regression gate | baseline scores for `tiny20` and `v2023_mini` | any change over `1e-6` fails CI. Each exploit found later is added here as a new policy fixture. |

Invariants asserted inside the engine in test mode: no GPU free value outside `0..1000`; tenant use equals the sum of its running jobs; `jobs_finished == jobs_total` whenever status is `valid`; the sum of `d_j x dur_j` over finished jobs equals the busy integral of completed runs.

## 15 Build tasks

Every done command runs from the repo root after `pip install -e "sim[dev]"`. Expected output for every pytest command: exit code 0 and a last line that ends with `passed` and has no `failed` or `error`. Each task is at most half a day.

| id | depends_on | files touched | steps | done command | extra expected output | phase |
|---|---|---|---|---|---|---|
| J-01 | none | `sim/pyproject.toml`, `sim/schemas/*`, `gridarena_sim/schema.py`, `tests/test_schema.py`, `tests/fixtures/tiny20/*` | Package skeleton. Write the four JSON Schemas from 3.1 to 3.3. Write the `tiny20` files from 14.1. Test that every JSON example in section 3 and the fixture pass, and that an extra field fails. | `pytest sim/tests/test_schema.py -q` | none | MVP |
| J-02 | J-01 | `gridarena_sdk/types.py`, `helpers.py`, `__init__.py`, `tests/test_sdk.py` | Frozen dataclasses, `fits`, `pick_gpus`, `node_frag`. Test the static frag example in 3.8 (500.0) and that assignment to a field raises. | `pytest sim/tests/test_sdk.py -q` | none | MVP |
| J-03 | J-02 | `gridarena_sdk/plan.py`, `tests/test_plan.py` | `Plan` with `nodes`, `tenant_free_milli`, `preview`, `place`, `placements`. Test gang rollback, quota refusal, shared-GPU pick. | `pytest sim/tests/test_plan.py -q` | none | MVP |
| J-04 | J-01 | `gridarena_sim/validate.py`, `loader.py`, `tests/test_validate.py`, `tests/fixtures/policies/import_os.py`, `mutate.py` | Rules V001 to V009, restricted builtins, import hook. Test one passing and one failing source per rule, and that all three baselines pass. | `pytest sim/tests/test_validate.py -q` | `python -m gridarena_sim.validate sim/tests/fixtures/policies/import_os.py` prints `"ok": false` and a V003 error | MVP |
| J-05 | J-03, J-04 | `gridarena_sim/engine.py`, `apply.py` (commit path only), `baselines/fifo.py`, `bestfit.py`, `tests/test_engine.py` | Event loop 7.1 without preemption and without violations. Test the FIFO and Best-Fit start times of 14.1. | `pytest sim/tests/test_engine.py -q` | none | MVP |
| J-06 | J-05 | `gridarena_sim/metrics.py`, `tests/test_golden_tiny20.py`, `expected_fifo.json`, `expected_bestfit.json` | Scores, `per_class`, job metric rows, SimResult. Golden test against 14.1. | `pytest sim/tests/test_golden_tiny20.py -q` | FIFO `gpu_util` 0.875, Best-Fit `gpu_util` 0.946429 in the expected files | MVP |
| J-07 | J-06 | `gridarena_sim/apply.py`, `tests/test_violations.py`, `tests/fixtures/policies/drop_large.py`, `oversub.py`, `gang_half.py`, `quota.py`, `tests/fixtures/tiny20_quota/*` | Checks of 3.9, starvation, the 200 stop, error codes for bad actions. Golden rows 1 to 4 of 14.2. | `pytest sim/tests/test_violations.py -q` | none | MVP |
| J-08 | J-07 | `gridarena_sim/apply.py`, `engine.py`, `gridarena_sdk/plan.py`, `tests/test_preempt.py`, `tests/fixtures/policies/churn.py` | Preemption: epoch, restart from zero, cap, victim rules. Golden row 5 of 14.2. | `pytest sim/tests/test_preempt.py -q` | none | MVP |
| J-09 | J-06 | `gridarena_sim/rank.py`, `tests/test_rank.py` | `rank` and its command. Test the 3.5 example, a missed constraint, each status group, tie by `candidate_id`. | `pytest sim/tests/test_rank.py -q` | none | MVP |
| J-10 | J-07 | `gridarena_sim/run.py`, `tests/test_run_cli.py`, `tests/fixtures/policies/slow.py` | `run` command, `PYTHONHASHSEED` re-exec, wall budget and `setitimer`, `public_scenario`, sha256 check. Tests: determinism, timeout, holdout rows of 14.2. | `pytest sim/tests/test_run_cli.py -q` | none | MVP |
| J-11 | J-06 | `baselines/fgd.py`, `sim/sdk.md`, `tests/test_baselines.py` | FGD baseline. Copy the 3.10 block to `sim/sdk.md`. Test: the best-fit example inside `sdk.md` equals `bestfit.py`; FGD is `valid` on `tiny20`; record its scores as a new expected file. | `pytest sim/tests/test_baselines.py -q` | none | MVP |
| J-12 | J-10, J-11 | `gridarena_sim/ingest.py`, `slices.py`, `ulid.py`, `tests/test_ingest.py`, `tests/fixtures/v2023_mini/*` | Steps 1 to 9 and 11 of 7.3 on the mini CSVs. Test: column mapping, gang grouping, tenant hash, slice cut with no overlap, every output file passes its schema. | `pytest sim/tests/test_ingest.py -q` | none | MVP |
| J-13 | J-12 | `gridarena_sim/slices.py`, `tests/test_ingest.py` | Step 10 of 7.3 (starvation and run-time calibration), `baselines.json`, `ingest_report.json`. | `pytest sim/tests/test_ingest.py -q` | none | MVP |
| J-14 | J-13 | none (run only) | Clone the public trace. Run ingest on the real v2023 files. Check the report. | `python -m gridarena_sim.ingest --trace-dir clusterdata/cluster-trace-gpu-v2023/csv --name v2023-default --out ./scenarios` | exit 0; prints `scenario_id scn_...`; `ingest_report.json` shows all three baselines `valid` and the slowest search wall time at most 20 s | MVP |
| J-15 | J-14 | `gridarena_sim/ingest.py` | `--upload` with boto3 to `GRIDARENA_DATA_BUCKET`. Unit test with a stub client. | `pytest sim/tests/test_ingest.py -q -k upload` | none | MVP |
| J-16 | J-10 | `gridarena_sim/engine.py`, `tests/test_engine.py` | Seed jitter for `seed != 0` and a test that seed 0 leaves the trace unchanged. | `pytest sim/tests/test_engine.py -q -k seed` | none | later |
| J-17 | J-13 | `gridarena_sim/ingest_v2020.py`, tests | Adapter for `cluster-trace-gpu-v2020`: real tenants from `user` and gang size from `inst_num` (v2020 README, link at the top). | `pytest sim/tests/test_ingest.py -q -k v2020` | none | later |
| J-18 | J-13 | `gridarena_sim/ingest_v2026.py`, tests | Adapter for `cluster-trace-gpu-v2026` after reading its `docs/schema.md` (U8). | `pytest sim/tests/test_ingest.py -q -k v2026` | none | later |

## 16 Versions to pin

All rows are UNVERIFIED (named from memory; check each on its release page and pin the newest patch): Python 3.12; pytest 8.x; jsonschema 4.x; ruff 0.8 or newer; boto3 1.35 or newer (ingest upload only). The simulator and SDK have no run-time packages. Default if the sandbox image offers a different Python: use that minor version everywhere and set the V002 grammar to it.

## 17 UNVERIFIED

| id | What to check | How | Fallback if wrong |
|---|---|---|---|
| U1 | That `F_n(m)` in 3.8 matches the fragmentation measure of the FGD paper | Read sections 3 and 4 of the paper PDF linked from the USENIX page at the top | Keep 3.8 as written and call the baseline and score "FGD-style" in the write-up |
| U2 | The full set of `qos` values and `pod_phase` values in `openb_pod_list_default.csv` (the README shows `Burstable`, `BE`, `LS` and `Succeeded`, `Running`, `Pending`, `Failed`) | J-14 prints value counts in `ingest_report.json` | Unknown `qos` maps to priority 1; unknown phases are dropped |
| U3 | How missing times are written and what `gpu_milli` holds when `num_gpu > 1` | Same report: count rows per rule in 7.3 steps 2 and 3 | The rules already treat non-numeric as dropped and out-of-range `gpu_milli` as 1000 |
| U4 | That same-second grouping gives at least 20 gang jobs in the search slice | `ingest_report.json` field `gang_jobs` | Add flag `--synth-gang-pct 5`: merge that share of adjacent same-shape jobs; or do J-17 |
| U5 | That at least `skip + 2000` GPU jobs survive the filters (the README says 8152 tasks in the default file) | `ingest_report.json` field `jobs_kept` | Ingest lowers both slices to `floor(0.4 x jobs_kept)` and says so |
| U6 | Run time: 1000 jobs finish in at most 20 s for FGD on the laptop and well under 100 s in the sandbox | J-14 report, then one run in the real sandbox by 03 | Step 10 of 7.3 already shrinks the slice; if the sandbox is over 5 times slower, lower the 20 s target to 10 s |
| U7 | That `signal.setitimer` works in the `sim_microvm` runtime (Linux, main thread) | 03 runs `slow.py` in the sandbox | The between-call wall check stays; the 120 s kill by 03 covers a single endless call |
| U8 | Field names of the v2026 tables (`docs/schema.md` was not opened) | Open `cluster-trace-gpu-v2026/docs/schema.md` | Skip J-18; the demo uses v2023 |
| U9 | Package versions in section 16 | Release pages | Use the newest stable of each |

## 18 Proposed contract changes

The design above is built on v0. Each item is additive and marks where it is used.

| id | Change | Reason |
|---|---|---|
| P1 | SimResult gains `schema_version, scenario_id, split, seed, policy_sha256, violation_counts, counts, error` next to the C4 names | Results describe themselves, 04 can filter holdout by `split`, and `error`/`timeout` carry a code |
| P2 | The sandbox run also returns `job_metrics.csv` (3.4). 03 stores it next to the result; 04 reads it for `query_job_metrics` | C4 passes only SimResult, so per-job data had no path out of the sandbox |
| P3 | `Placement` gains an optional `preempt` tuple | `preemptions` is a C4 score, but C3 gave the policy no way to preempt |
| P4 | Add violation kind `gpu_type_mismatch` | v0 has four kinds, so a wrong GPU type is filed under `oversubscription` with reason `gpu_type` |
| P5 | The scenario store is the `data` bucket tree in 3.14, with holdout under its own prefix; no scenarios table | C9 lists no scenarios table, and a prefix lets IAM deny holdout to `tools` |
| P6 | `SimJob.seed`: 0 means the trace as is; other values add arrival jitter. MVP callers send 0 | C4 names `seed` but not its meaning |

## 19 Interface index

| name | OWNS or NEEDS | owner | one-line signature |
|---|---|---|---|
| Scenario | OWNS | 01 | `{schema_version, scenario_id, name, source, cluster, task_classes, slices: {search, smoke, holdout}, goals}` |
| Goals | OWNS | 01 | `{objective: ScoreKey, constraints: [{metric, op, value}]}` |
| JobRow (slice file line) | OWNS | 01 | `{job_id, tenant, priority, num_tasks, gpus_per_task, gpu_milli, gpu_types, submit_s, duration_s, job_class, split}` |
| SimJob | OWNS | 01 | `{scenario_id, split, policy_source, seed}` |
| SimResult | OWNS | 01 | `{status, scores, violations[], per_class[], sim_seconds, ...P1 fields}` |
| JobMetricRow | OWNS | 01 | CSV columns in 3.4 |
| Score formulas | OWNS | 01 | seven keys, table in 3.8 |
| Violation rules | OWNS | 01 | four kinds, table in 3.9 |
| Policy SDK (`gridarena_sdk`) | OWNS | 01 | `ClusterState, Node, Job, RunningJob, Tenant, Limits, TaskClass, Plan, fits, pick_gpus, node_frag` |
| Placement | OWNS | 01 | `Placement(job_id, task, node_id, gpu_ids, preempt=())` |
| Policy entry point | OWNS | 01 | `schedule(state: ClusterState) -> list[Placement]` |
| sdk.md | OWNS | 01 | file `sim/sdk.md`, text in 3.10 |
| validate_policy | OWNS | 01 | `validate_policy(source: str) -> {ok: bool, errors: [str]}` |
| run_sim | OWNS | 01 | `run_sim(scenario, jobs, sim_job, wall_budget_s=100.0) -> (SimResult, [JobMetricRow])` |
| run command | OWNS | 01 | `python -m gridarena_sim.run --scenario-dir DIR --job SIMJOB.json --out OUTDIR` |
| rank | OWNS | 01 | `rank(results: [{candidate_id, result}], goals) -> [candidate_id]` |
| public_scenario | OWNS | 01 | `public_scenario(scenario) -> scenario without holdout details` |
| Slices and holdout mark | OWNS | 01 | `search`, `smoke`, `holdout`; prefix `holdout/`, `split`, `hidden` |
| ingest command | OWNS | 01 | `python -m gridarena_sim.ingest --trace-dir DIR --name NAME --out DIR [--upload]` |
| Baseline policies | OWNS | 01 | `baselines/fifo.py`, `bestfit.py`, `fgd.py` |
| Scenario store layout | OWNS | 01 | `scenarios/<scenario_id>/...` tree in 3.14 |
| Sandbox envelope | NEEDS | 03 | C2, C4: runs the run command, 120 s kill, returns `result.json` and `job_metrics.csv` |
| ID formats | NEEDS | contract | C1: `scn_<ulid>`, `cand_<ulid>` |
| Bucket `data` | NEEDS | 05 | C9: holds the 3.14 tree |
| Sandbox image `sim_microvm` | NEEDS | 05, 03 | C9: Python 3.12 plus the `sim/` package |
| Holdout filter in tools | NEEDS | 04 | C6: no tool returns `split == "holdout"` data |
| Holdout scoring | NEEDS | 03 | C2: top 3 valid candidates on `holdout` |
| Candidate results for rank | NEEDS | 03, 04 | C1, C5, C9 `candidates`: `(candidate_id, SimResult)` pairs |
| CI sim gate | NEEDS | 05 | runs the section 15 done commands on each pull request |
