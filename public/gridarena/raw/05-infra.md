# 05 Infrastructure: CDK stacks, IAM, auth, CI/CD, observability, spend caps

Owner: designer 05. Repo folders: `infra/`, `.github/`, and the root file `.env.example`. Built on CONTRACT v0 (plan-review point 1); C-numbers below refer to it. Pages opened on 2026-12-14 are linked next to the claim they support. Everything else named from memory is listed in section 17 with a check and a fallback.

## 1 Scope and non-goals

Scope: CDK stack layout and deploy order; physical names per environment; the IAM template; the Cognito user pool and the three agent app clients; Runtime inbound auth; the model_api_key secret; network posture; GitHub Actions; logs, traces, metrics, alarms; the two spend caps; the cost table; infra config; the first-deploy runbook.

Non-goals (owned elsewhere): table keys and indexes (04), API routes and tool handlers (04), the generation loop and sandbox envelope (03), agents, tool schemas and Cedar rules (02), simulator and SDK (01), repo layout outside `infra/` and `.github/` (integrator). Infra creates the resources these parts run in and reads their specs from the files in section 4.

Also out: custom domains (CloudFront and Cognito default domains are used), any VPC, AWS WAF, a CloudTrail trail (default event history only), a second region.

## 2 Decisions

| # | Options | Pick | Reason |
|---|---|---|---|
| D1 | One AWS account for dev and prod; two accounts | One account. Env in every name. One CDK bootstrap qualifier per env (`gadev`, `gaprod`). | Solo, no AWS Organizations, one $100 cap. Separate qualifiers give each env its own deploy roles. Change if he adds Organizations: one account per env, same names. |
| D2 | One stack; one stack per layer | 1 account stack + 8 stacks per env (7.1) | Stateful stacks (Data, Identity) are not touched by app deploys. The split also breaks the callback-URL and Runtime-policy cycles. |
| D3 | `grant*()` calls spread over stacks; one IAM stack from a data table | One Iam stack built from `infra/lib/iam-template.ts` | One table to review. The integrator fills it from four lists. A test rejects wildcards. Compute stacks import roles as immutable. |
| D4 | CloudFormation exports only; SSM only | CDK cross-stack references for random IDs; SSM parameters for readers outside CDK | CI, scripts and the orchestrator need a few values at run time. |
| D5 | Runtime inbound: IAM SigV4; JWT | SigV4 from the orchestrator role, plus a resource policy that admits only orchestrator (and ci_eval in dev) | SigV4 is the default, and a Runtime takes one inbound type, not both ([AgentCore inbound auth](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html)). The browser never calls the Runtime. user_id travels in the payload (C8). |
| D6 | Agent client secret kept in: one Secrets Manager secret per agent; AgentCore Identity provider; read live with `cognito-idp:DescribeUserPoolClient` | DescribeUserPoolClient from the agents role at process start | No copy of the secret and no extra $0.40 secret. Change if 02 picks the AgentCore Identity provider; then drop that action from the agents role. |
| D7 | HTTP API: one route per path; one proxy route | `ANY /{proxy+}` with the JWT authorizer; the api Lambda routes | Infra does not track 04's route list. Change if 04 needs per-route scopes. |
| D8 | PR `cdk diff` against deployed stacks (needs AWS creds on PRs); template to template | Template to template on PRs; live diff in deploy-dev | PR code never gets AWS credentials. |
| D9 | Sim image as a CloudFormation resource; as a script | Script `build-sim-image.sh` with the CLI calls shown in the [MicroVMs launch blog](https://aws.amazon.com/blogs/aws/run-isolated-sandboxes-with-full-lifecycle-control-aws-lambda-introduces-microvms/); image ARN pointer in SSM | MicroVM CloudFormation support is unverified (U3). |
| D10 | Per-agent IAM: one tools role plus Cedar; three tools functions and roles | One tools role; Cedar at tools_gateway narrows each agent | C9 fixes one tools function. IAM holds the union of the three agents' rights. Cedar default-deny (02) is the per-agent control. |
| D11 | Budget action in one account-level stack; one budget per env stack | One budget per env (Ops stack), each on whole-account spend, $100 | No cross-stack role reference. Both fire together at $100. |
| D12 | Customer managed KMS keys; AWS managed keys | AWS managed or owned keys everywhere | $0 idle. Change if a reviewer needs key policies. |

## 3 Interfaces this component OWNS

### I-01 Physical names and ARNs (`infra/lib/naming.ts`)

```ts
type Env = "dev" | "prod";
type Kind = "table"|"bucket"|"function"|"role"|"runtime"|"memory"|"gateway"|"secret"
          |"log_group"|"microvm_image"|"ssm"|"stack"|"budget"|"alarm"|"user_pool";
function physicalName(env: Env, logical: string, kind: Kind, account: string, hash8?: string): string;
function arnFor(env: Env, ref: `${Kind}:${string}`, account: string, scope?: string): string;
```

`kebab` = the logical name with `_` replaced by `-`. Region is always us-west-2.

| Kind | Physical name | ARN used in IAM |
|---|---|---|
| table | `gridarena-{env}-{kebab}` | `arn:aws:dynamodb:us-west-2:{acct}:table/{name}`, plus `/index/*` when scope = `index/*` |
| bucket | `gridarena-{env}-{kebab}-{acct}` | `arn:aws:s3:::{name}` and `arn:aws:s3:::{name}/{scope}` |
| function | `gridarena-{env}-{kebab}` | `arn:aws:lambda:us-west-2:{acct}:function:{name}`, plus `:{alias}` |
| role | `gridarena-{env}-{kebab}` | `arn:aws:iam::{acct}:role/{name}` |
| runtime, memory | `gridarena_{env}_{logical}` (no hyphens, U6) | `arn:aws:bedrock-agentcore:us-west-2:{acct}:runtime/{name}-*` (memory: `memory/`) |
| gateway | `gridarena-{env}-{kebab}` | `arn:aws:bedrock-agentcore:us-west-2:{acct}:gateway/{name}-*` |
| secret | `gridarena/{env}/{logical}` | `arn:aws:secretsmanager:us-west-2:{acct}:secret:{name}-*` |
| microvm_image | `gridarena-{env}-{kebab}-{hash8}` | `arn:aws:lambda:us-west-2:{acct}:microvm-image:gridarena-{env}-{kebab}-*` |
| log_group | `/gridarena/{env}/{logical}` | `arn:aws:logs:us-west-2:{acct}:log-group:{name}:*` |
| ssm | `/gridarena/{env}/{logical}` | `arn:aws:ssm:us-west-2:{acct}:parameter/gridarena/{env}/{logical}` |
| user_pool | `gridarena-{env}-users` | from the Identity stack (random pool id) |
| stack | `GridArena-{Env}-{Layer}`, Env = `Dev` or `Prod` | n/a |
| budget, alarm | `gridarena-{env}-{kebab}` | n/a |

`physicalName` throws `GA_NAME_TOO_LONG` above 63 chars (bucket), 64 (role) or 48 (runtime, memory). `hash8` = first 8 hex chars of the SHA-256 of the sim image zip. Image ARN format is the one in the MicroVMs launch blog.

```json
[{"env":"dev","logical":"runs","kind":"table","name":"gridarena-dev-runs"},
 {"env":"prod","logical":"data","kind":"bucket","name":"gridarena-prod-data-123456789012"},
 {"env":"dev","logical":"agents","kind":"runtime","name":"gridarena_dev_agents"},
 {"env":"dev","logical":"model_api_key","kind":"secret","name":"gridarena/dev/model_api_key"},
 {"env":"dev","logical":"sim_microvm","kind":"microvm_image","name":"gridarena-dev-sim-microvm-3f9a2c1b"}]
```

### I-02 Environment config file (`infra/config/{env}.json`)

`loadConfig(env)` in `infra/lib/config.ts` reads the file. Synth fails with `GA_CONFIG_INVALID` on a missing key, unknown key or wrong type. Defaults per key: section 8.

```ts
interface EnvConfig {
  env: "dev" | "prod"; account: string; region: "us-west-2"; qualifier: string;
  githubSubPrefix: string; alertEmail: string; budgetUsd: number; budgetAlertPct: number;
  logRetentionDays: 7 | 14 | 30 | 60 | 90; retainData: boolean; localDevOrigin: string | null;
  alarmsFull: boolean; orchestratorConcurrency: number; apiRateLimit: number; apiBurstLimit: number;
  modelProvider: "anthropic" | "bedrock"; modelIdPlanner: string; modelIdCoder: string; modelIdCritic: string;
}
```
```json
{"env":"dev","account":"123456789012","region":"us-west-2","qualifier":"gadev",
 "githubSubPrefix":"repo:octo-user@1234567/gridarena@987654321","alertEmail":"me@example.com",
 "budgetUsd":100,"budgetAlertPct":80,"logRetentionDays":14,"retainData":false,
 "localDevOrigin":"http://localhost:5173","alarmsFull":false,"orchestratorConcurrency":2,
 "apiRateLimit":10,"apiBurstLimit":20,"modelProvider":"anthropic",
 "modelIdPlanner":"claude-haiku-4-5","modelIdCoder":"claude-sonnet-4-5","modelIdCritic":"claude-haiku-4-5"}
```
The model IDs above are examples; 02's file sets the real values (N-11).

### I-03 Runtime environment variables

```ts
type ComputeEnv = Record<`TABLE_${"RUNS"|"CANDIDATES"|"LEDGER"|"IDEMPOTENCY"}` | "BUCKET_DATA"
  | `${string}_ARN` | "SIM_MICROVM_IMAGE_PARAM" | "TOOLS_GATEWAY_URL" | `COGNITO_${string}`
  | `AGENT_CLIENT_ID_${"PLANNER"|"CODER"|"CRITIC"}` | `MODEL_${string}` | "GRIDARENA_ENV" | "LOG_LEVEL"
  | `POWERTOOLS_${string}`, string>;
function envVarsFor(env: Env, compute: "api" | "tools" | "orchestrator" | "agents"): ComputeEnv;
```
Rule: `TABLE_{LOGICAL}` and `BUCKET_{LOGICAL}` hold physical names; names ending `_ARN` hold ARNs; nothing holds a secret value. Every compute also gets `GRIDARENA_ENV`, `LOG_LEVEL` (default `INFO`), `POWERTOOLS_SERVICE_NAME` (= its logical name), `POWERTOOLS_METRICS_NAMESPACE` (= `GridArena/{env}`).

| Variable | api | tools | orchestrator | agents |
|---|---|---|---|---|
| `TABLE_RUNS`, `TABLE_CANDIDATES`, `TABLE_LEDGER`, `TABLE_IDEMPOTENCY` | yes | yes | yes | no |
| `BUCKET_DATA` | yes | yes | yes | no |
| `ORCHESTRATOR_FUNCTION_ARN` (alias `live`) | yes | no | no | no |
| `AGENTS_RUNTIME_ARN` | no | no | yes | no |
| `SIM_MICROVM_IMAGE_PARAM` (SSM name, I-04), `SIM_MICROVM_ROLE_ARN` | no | yes | yes | no |
| `MODEL_PROVIDER`, `MODEL_ID_PLANNER`, `MODEL_ID_CODER`, `MODEL_ID_CRITIC` (C10) | no | no | no | yes |
| `MODEL_API_KEY_SECRET_ARN` | no | no | no | yes |
| `TOOLS_GATEWAY_URL`, `COGNITO_USER_POOL_ID`, `COGNITO_TOKEN_URL` | no | no | no | yes |
| `AGENT_CLIENT_ID_PLANNER`, `AGENT_CLIENT_ID_CODER`, `AGENT_CLIENT_ID_CRITIC` | no | no | no | yes |

```json
{"GRIDARENA_ENV":"dev","LOG_LEVEL":"INFO","POWERTOOLS_SERVICE_NAME":"orchestrator",
 "POWERTOOLS_METRICS_NAMESPACE":"GridArena/dev","TABLE_RUNS":"gridarena-dev-runs",
 "TABLE_CANDIDATES":"gridarena-dev-candidates","TABLE_LEDGER":"gridarena-dev-ledger",
 "TABLE_IDEMPOTENCY":"gridarena-dev-idempotency","BUCKET_DATA":"gridarena-dev-data-123456789012",
 "AGENTS_RUNTIME_ARN":"arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/gridarena_dev_agents-Ab12Cd34Ef",
 "SIM_MICROVM_IMAGE_PARAM":"/gridarena/dev/sim_microvm_image_arn",
 "SIM_MICROVM_ROLE_ARN":"arn:aws:iam::123456789012:role/gridarena-dev-sim-microvm"}
```

### I-04 SSM parameters (String, standard tier)

```ts
type SsmKey = "api_url" | "web_url" | "user_pool_id" | "web_client_id" | "runtime_arn"
            | "orchestrator_alias_arn" | "sim_microvm_image_arn";
function ssmName(env: Env, key: SsmKey): `/gridarena/${Env}/${SsmKey}`;   // value: one String, no JSON
```

| Name under `/gridarena/{env}/` | Writer | Readers |
|---|---|---|
| `api_url` | App stack | smoke, live gate |
| `web_url` | Edge stack | smoke |
| `user_pool_id`, `web_client_id` | Identity stack | scripts |
| `runtime_arn` | Agents stack | live gate |
| `orchestrator_alias_arn` | App stack | live gate |
| `sim_microvm_image_arn` | `build-sim-image.sh` only (never CDK, so a deploy does not reset it) | orchestrator and tools at run start, smoke |

```json
{"/gridarena/dev/api_url":"https://abc123.execute-api.us-west-2.amazonaws.com",
 "/gridarena/dev/sim_microvm_image_arn":"arn:aws:lambda:us-west-2:123456789012:microvm-image:gridarena-dev-sim-microvm-3f9a2c1b"}
```

### I-05 IAM roles and the permission-row format

| Role (logical) | Trusted by | Acts for (C8) |
|---|---|---|
| `api` | lambda.amazonaws.com | api_user, after the JWT authorizer |
| `tools` | lambda.amazonaws.com | planner, coder, critic, after the Gateway and Cedar |
| `orchestrator` | lambda.amazonaws.com | orchestrator |
| `agents` | bedrock-agentcore.amazonaws.com, with `aws:SourceAccount` and `aws:SourceArn` | process that hosts planner, coder, critic |
| `tools_gateway` | bedrock-agentcore.amazonaws.com, same conditions | the Gateway itself |
| `sim_microvm` | MicroVMs service principal (U3) | untrusted policy code: no grants |
| `sim_microvm_build` | MicroVMs service principal (U3) | image builds |
| `ci_deploy` | GitHub OIDC, sub `{githubSubPrefix}:environment:{env}` | CI deploy job |
| `ci_eval` (dev only) | GitHub OIDC, sub `{githubSubPrefix}:environment:dev` | live agent gate |
| `budget_action` | budgets.amazonaws.com | AWS Budgets |

Each C8 principal has exactly one credential: api_user a Cognito user JWT, orchestrator its IAM role, planner, coder and critic one Cognito app client each (I-07).

The four other files must write their section 12 as rows in this shape. The integrator pastes them into `IAM_ROWS` in `infra/lib/iam-template.ts` unchanged.

```ts
interface PermissionRow {
  role: "api" | "tools" | "orchestrator" | "agents" | "ci_eval";
  actions: string[];                      // exact IAM action names
  resource: `${Kind}:${string}` | "*";    // Kind from I-01, name from C9, e.g. "table:ledger"
  scope?: string;                         // "index/*", "scenarios/*", "alias:live"
  condition?: Record<string, Record<string, string | string[]>>;
  why: string;                            // one line naming the C-number or tool
  owner: "01" | "02" | "03" | "04" | "05";
}
```
```json
[{"role":"orchestrator","actions":["dynamodb:GetItem","dynamodb:UpdateItem"],"resource":"table:ledger",
  "why":"C7 budget check before each Runtime call","owner":"03"},
 {"role":"tools","actions":["s3:GetObject"],"resource":"bucket:data","scope":"scenarios/*",
  "why":"get_scenario reads the search and smoke slices (C6)","owner":"04"}]
```
Build rules: one inline policy per role, `gridarena-{env}-{role}-policy`, from its rows plus the baseline in section 12. `"*"` is allowed only for actions listed in `WILDCARD_ALLOWED` with a reason. A row naming a role, kind or logical name not in I-01, I-05 or C9 fails synth with `GA_IAM_UNKNOWN_REF`.

### I-06 api_user sign-in and the API authorizer

```ts
interface ApiAuth {
  userPool: { name: "gridarena-{env}-users"; signIn: "email"; selfSignUp: false;
              mfa: "OPTIONAL_TOTP"; featurePlan: "ESSENTIALS"; domainPrefix: "gridarena-{env}-{acct}" };
  webClient: { name: "gridarena-{env}-web"; generateSecret: false; grant: "authorization_code_pkce";
               scopes: ["openid", "email"]; callbackUrls: string[]; logoutUrls: string[];
               accessTokenMinutes: 60; idTokenMinutes: 60; refreshTokenDays: 7 };
  httpApiAuthorizer: { type: "JWT"; issuer: string; audience: [string];
                       identitySource: "$request.header.Authorization" };
  userIdClaim: "sub";   // 04 reads requestContext.authorizer.jwt.claims.sub as user_id
}
```
```json
{"issuer":"https://cognito-idp.us-west-2.amazonaws.com/us-west-2_AbCdEf123","audience":["4h3k2j1abcdexample"],
 "callbackUrls":["https://d111111abcdef8.cloudfront.net/auth/callback","http://localhost:5173/auth/callback"],
 "logoutUrls":["https://d111111abcdef8.cloudfront.net/"],"userIdClaim":"sub"}
```
The localhost URL is added only when `localDevOrigin` is set (dev). Users are created by the admin (`aws cognito-idp admin-create-user`); there is no self sign-up.

### I-07 Agent credentials for planner, coder, critic

```ts
interface AgentClients {
  resourceServer: { identifier: "gridarena-tools"; scopes: ["planner", "coder", "critic"] };
  clients: Record<"planner" | "coder" | "critic", {
    name: string; grant: "client_credentials"; generateSecret: true;
    allowedScope: string; accessTokenMinutes: 60; clientIdEnv: string }>;
  tokenUrl: string;                        // https://{domainPrefix}.auth.us-west-2.amazoncognito.com/oauth2/token
  clientSecretSource: "cognito-idp:DescribeUserPoolClient";
  gatewayAuthorizer: { type: "CUSTOM_JWT"; discoveryUrl: string; allowedClients: string[] };
}
```
```json
{"clients":{"coder":{"name":"gridarena-dev-coder","grant":"client_credentials","generateSecret":true,
  "allowedScope":"gridarena-tools/coder","accessTokenMinutes":60,"clientIdEnv":"AGENT_CLIENT_ID_CODER"}},
 "tokenUrl":"https://gridarena-dev-123456789012.auth.us-west-2.amazoncognito.com/oauth2/token",
 "gatewayAuthorizer":{"type":"CUSTOM_JWT",
  "discoveryUrl":"https://cognito-idp.us-west-2.amazonaws.com/us-west-2_AbCdEf123/.well-known/openid-configuration",
  "allowedClients":["planner-id","coder-id","critic-id"]}}
```
Guarantees for 02's Cedar rules: each token has a distinct `client_id` claim and only its own scope. The discovery URL follows the pattern on the AgentCore inbound auth page. How the Gateway maps the claim to a Cedar principal is U7.

### I-08 Runtime inbound policy (resource policy on the agents Runtime)

Shape taken from the gateway example on the [AgentCore inbound auth page](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-oauth.html). In prod the allow list has only the orchestrator role.
```json
{"Version":"2012-10-17","Statement":[
 {"Sid":"AllowOrchestrator","Effect":"Allow",
  "Principal":{"AWS":["arn:aws:iam::123456789012:role/gridarena-dev-orchestrator","arn:aws:iam::123456789012:role/gridarena-dev-ci-eval"]},
  "Action":"bedrock-agentcore:InvokeAgentRuntime","Resource":"RUNTIME_ARN"},
 {"Sid":"DenyOthers","Effect":"Deny","Principal":{"AWS":"*"},"Action":"bedrock-agentcore:InvokeAgentRuntime",
  "Resource":"RUNTIME_ARN","Condition":{"ArnNotEquals":{"aws:PrincipalArn":[
   "arn:aws:iam::123456789012:role/gridarena-dev-orchestrator","arn:aws:iam::123456789012:role/gridarena-dev-ci-eval"]}}},
 {"Sid":"DenyUserIdHeader","Effect":"Deny","Principal":{"AWS":"*"},
  "Action":"bedrock-agentcore:InvokeAgentRuntimeForUser","Resource":"RUNTIME_ARN"}]}
```
`RUNTIME_ARN` is filled by CDK. user_id goes in the payload as data (C8), never in the user-id header.

### I-09 The model_api_key secret

```ts
interface ModelApiKeySecret {
  name: "gridarena/{env}/model_api_key"; value: "plain string: the Anthropic API key of the env's workspace (I-14)";
  createdBy: "Identity stack, random placeholder value"; setBy: "infra/scripts/set-model-key.sh";
  readers: ["agents"]; encryption: "aws/secretsmanager"; removal: "RETAIN in dev and prod";
}
```
```json
{"Version":"2012-10-17","Statement":[{"Sid":"OnlyAgentsRead","Effect":"Deny","Principal":{"AWS":"*"},
  "Action":"secretsmanager:GetSecretValue","Resource":"*",
  "Condition":{"ArnNotEquals":{"aws:PrincipalArn":"arn:aws:iam::123456789012:role/gridarena-dev-agents"}}}]}
```
That JSON is the secret's resource policy. The agents role also gets an Allow row (section 12). Creation and rotation: 7.5.

### I-10 Log line and span fields

```ts
interface LogLine {               // JSON, one object per line, Powertools Logger format plus these keys
  timestamp: string; level: "DEBUG"|"INFO"|"WARNING"|"ERROR"; service: string; message: string;
  env: "dev"|"prod"; run_id: string|null; generation: number|null; candidate_id: string|null;
  error_code?: string;            // set on every ERROR line
}
// Spans: Lambda via Powertools Tracer annotations; Runtime via OpenTelemetry attributes.
// Keys on both: run_id, generation, candidate_id (string, int, string). Omit a key only when no run is involved.
```
```json
{"timestamp":"2026-12-14T15:02:11.120Z","level":"INFO","service":"orchestrator","message":"candidate scored",
 "env":"dev","run_id":"run_01JF3Q8Z5X2K7N9P4R6T8V0W2Y","generation":1,"candidate_id":"cand_01JF3QA1B2C3D4E5F6G7H8J9K0"}
```
Logs Insights query the runbook uses: `fields @timestamp, service, message | filter run_id = "run_..." | sort @timestamp asc`.

### I-11 Metrics and alarms

Namespace `GridArena/{env}`, one dimension `Env`. No run_id dimension (each value would be a billed metric).

```ts
interface Metric { name: "RunCostUsd"|"SandboxTimeout"|"BudgetStop"|"ModelSpendCapHit"; unit: "None"|"Count"; emitter: "02"|"03" }
interface Alarm { name: string; metric: string; stat: "Sum"|"Maximum"; periodS: number; threshold: number;
                  op: ">=" | ">"; envs: ("dev"|"prod")[]; missing: "notBreaching" }
```

| Alarm `gridarena-{env}-...` | Metric | Rule | Envs |
|---|---|---|---|
| `api-error-rate` | math 100 x AWS/ApiGateway `5xx` / `Count` | > 5 % over 15 min, with Count >= 20 | prod |
| `lambda-errors-api`, `-tools`, `-orchestrator` | AWS/Lambda `Errors` | Sum >= 3 in 5 min | prod; orchestrator also dev |
| `run-cost` | `RunCostUsd` (03, at run end, from the C7 ledger) | Maximum > 3.00 in 1 h | prod |
| `sandbox-timeouts` | `SandboxTimeout` (03) | Sum >= 5 in 15 min | prod |
| `budget-stop` | `BudgetStop` (03, when a run enters budget_stopped) | Sum >= 1 in 5 min | dev, prod |
| `model-spend-cap` | `ModelSpendCapHit` (02, on the 400 in 9) | Sum >= 1 in 5 min | prod |

Ten alarms in total. All go to SNS topic `gridarena-{env}-alerts` with an email subscription to `alertEmail`.
```json
{"name":"gridarena-prod-sandbox-timeouts","metric":"SandboxTimeout","stat":"Sum","periodS":900,
 "threshold":5,"op":">=","envs":["prod"],"missing":"notBreaching"}
```

### I-12 Budget and the deny policy

Facts: a budget action can apply an IAM policy, automatically or after approval ([budget actions](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-controls.html)).
```json
{"budget":{"name":"gridarena-dev-cap","type":"COST","timeUnit":"MONTHLY","limitUsd":100,"filters":"none (whole account)",
  "notifications":[{"type":"ACTUAL","pct":80,"to":"alertEmail"},{"type":"FORECASTED","pct":100,"to":"alertEmail"}]},
 "action":{"threshold":{"type":"ACTUAL","pct":100},"approval":"AUTOMATIC","type":"APPLY_IAM_POLICY",
  "policy":"gridarena-dev-budget-deny","roles":["gridarena-dev-orchestrator","gridarena-dev-ci-eval"],
  "executionRole":"gridarena-dev-budget-action"},
 "denyPolicy":{"Version":"2012-10-17","Statement":[{"Sid":"GridArenaBudgetStop","Effect":"Deny",
  "Action":["bedrock-agentcore:InvokeAgentRuntime","MICROVM_RUN_ACTIONS"],"Resource":"*"}]}}
```
`MICROVM_RUN_ACTIONS` is the run and start actions of the MicroVMs API, written in after U3 is checked. In prod the roles list is only `gridarena-prod-orchestrator`.

### I-13 CI contract (commands each owner must make pass)

```ts
interface CiStep { job: string; owner: "01"|"02"|"03"|"04"|"05"; run: string; needsAws: boolean; on: "pr"|"deploy-dev"|"deploy-prod" }
```
| Job | Owner | Command (from repo root) | AWS |
|---|---|---|---|
| `lint` | 05 | `ruff check . && npm --prefix web run lint && npm --prefix infra run lint && actionlint` | no |
| `sim-golden` | 01 | `pytest sim -m golden -q` | no |
| `unit` | 03, 04, 05 | `pytest orchestrator api -q && npm --prefix web test && npm --prefix infra test` | no |
| `agents-fake` | 02 | `MODEL_PROVIDER=fake pytest agents -m transcript -q` | no |
| `cdk-diff` | 05 | `infra/scripts/pr-diff.sh dev` | no |
| `live-gate-dev` | 02 | `python -m agents.evals.live_gate --env dev --budget-usd "$LIVE_GATE_BUDGET_USD"` | ci_eval |
```json
{"job":"agents-fake","owner":"02","run":"MODEL_PROVIDER=fake pytest agents -m transcript -q","needsAws":false,"on":"pr"}
```
Exit 0 means pass. The live gate must start at most one run with `budget_usd` equal to the flag, so the C7 ledger caps it.

### I-14 Anthropic workspaces and keys

```json
{"workspaces":[{"name":"gridarena-dev","monthlySpendLimitUsd":20,"keys":["gridarena-dev-runtime","gridarena-dev-laptop"]},
               {"name":"gridarena-prod","monthlySpendLimitUsd":40,"keys":["gridarena-prod-runtime"]}],
 "totalCapUsd":60,"runtimeKeyGoesTo":"gridarena/{env}/model_api_key","laptopKeyGoesTo":"~/.config/gridarena/dev.key (chmod 600)"}
```
Spend limits can be set for the organization and for each workspace; at a workspace limit the API returns HTTP 400 `invalid_request_error` with a message starting "You have reached your specified workspace API usage limits" ([Claude rate and spend limits](https://platform.claude.com/docs/en/api/rate-limits)).

### I-15 `.env.example` (local runs, root of the repo)

```text
GRIDARENA_ENV=local          MODEL_PROVIDER=fake        LOG_LEVEL=DEBUG
TABLE_RUNS=local-runs        TABLE_CANDIDATES=local-candidates  TABLE_LEDGER=local-ledger
TABLE_IDEMPOTENCY=local-idempotency  BUCKET_DATA=local-data     SIM_MICROVM_IMAGE_PARAM=local
MODEL_API_KEY_FILE=          AUTH_TEST_BYPASS=0         POWERTOOLS_METRICS_NAMESPACE=GridArena/local
```
(One `KEY=value` per line in the real file.) `MODEL_API_KEY_FILE` and `AUTH_TEST_BYPASS` exist only locally; a CDK test fails if either is set on any deployed function.
```json
{"GRIDARENA_ENV":"local","MODEL_PROVIDER":"fake","AUTH_TEST_BYPASS":"0","BUCKET_DATA":"local-data"}
```

## 4 Interfaces it NEEDS

| Id | Owner | CONTRACT v0 name | What infra needs |
|---|---|---|---|
| N-01 | 04 | C9 tables runs, candidates, ledger, idempotency; C7 | Partition and sort key, GSIs, TTL attribute per table, copied into `infra/lib/specs/tables.ts` |
| N-02 | 04 | C9 function api | Handler path (default `api.app.handler`), memory, timeout (max 29 s) |
| N-03 | 04 | C9 function tools; C6 | Handler path (default `api.tools.handler`); memory (default 1024 MB for DuckDB) |
| N-04 | 03 | C2; C9 function orchestrator | Handler path (default `orchestrator.main.handler`), durable execution timeout and retention |
| N-05 | 03 | C6 smoke_sim | smoke_sim runs inside the tools function (default) |
| N-06 | 03 | C4 envelope; C9 sim_microvm | Image source dir (default `sim/image/`), vCPU and memory, and an egress probe command for smoke |
| N-07 | 03 | C5, C7 | Emit RunCostUsd, SandboxTimeout, BudgetStop (P4); map budget denials to budget_stopped (P6) |
| N-08 | 02 | C2; C9 runtime agents | Runtime entry module (default `agents.runtime_app`) and `agents/requirements.txt` |
| N-09 | 02 | C6, C8; C9 tools_gateway | Tool schema file (default `agents/tools/schemas.json`) and Cedar files (default `agents/policy/*.cedar`) |
| N-10 | 02 | C8 | Agents use I-07 client ids and DescribeUserPoolClient, and bind each token to one agent in code |
| N-11 | 02 | C10 | The three model IDs and MODEL_PROVIDER default |
| N-12 | 02 | C7, C10 | `agents-fake` and `live-gate-dev` commands from I-13 |
| N-13 | 02 | P4 | Emit ModelSpendCapHit on the Anthropic spend-limit 400 |
| N-14 | 01 | C3, C4 | `sim-golden` command from I-13 |
| N-15 | 04 | C9 bucket web | `web/dist` output; the SPA reads `/config.json` (keys in 7.3) |
| N-16 | 01-04 | C9 | Section 12 of each file as I-05 PermissionRows |
| N-17 | 01-04 | C1 | run_id, generation, candidate_id in every log line and span, keys per I-10 |

## 5 Files and folders

```text
.env.example                     I-15
.github/workflows/pr.yml         on pull_request and workflow_call; no AWS
.github/workflows/deploy.yml     on push to main; dev, live gate, prod
.github/dependabot.yml           weekly updates for actions, npm, pip
infra/package.json  package-lock.json  tsconfig.json  cdk.json  jest.config.js  eslint.config.mjs
infra/bin/gridarena.ts           app entry: reads -c env, builds the stacks of 7.1
infra/config/dev.json  prod.json I-02
infra/lib/config.ts  naming.ts  iam-template.ts  py-function.ts (Lambda defaults)
infra/lib/specs/tables.ts        N-01 copied from 04
infra/lib/stacks/{ci,data,edge,identity,iam,agents,app,site,ops}-stack.ts
infra/scripts/build-artifacts.sh build-sim-image.sh set-model-key.sh pr-diff.sh smoke.sh drill-budget-deny.sh
infra/test/*.test.ts             section 14
infra/README.md                  section 7.7 runbook
```

## 6 Data and state

| State | Where | Dev | Prod |
|---|---|---|---|
| Tables (4) | DynamoDB on-demand | DESTROY | RETAIN, point-in-time recovery, deletion protection |
| data bucket | S3, Block Public Access all on, SSL only, SSE-S3 | DESTROY + auto-delete | RETAIN, versioning, noncurrent versions expire after 30 days |
| web bucket | S3, private, read only by CloudFront OAC | DESTROY | DESTROY (rebuilt from git) |
| User pool | Cognito | RETAIN | RETAIN, deletion protection |
| model_api_key | Secrets Manager | RETAIN | RETAIN |
| Pointers | SSM, I-04 | DESTROY | DESTROY |
| Sim images | MicroVMs, keep newest 2 per env | script deletes older | same |
| Logs | CloudWatch, `logRetentionDays` | 14 days | 30 days |

Infra reserves two data-bucket prefixes: `artifacts/` (code and image zips) and `tmp/` (expires after 7 days). All other prefixes belong to 01, 03 and 04. `infra/scripts/dev-down.sh` is not provided: tear dev down with `npx cdk destroy GridArena-Dev-Site GridArena-Dev-App GridArena-Dev-Agents GridArena-Dev-Ops -c env=dev`, which keeps Data, Identity and the secret.

## 7 Flows

### 7.1 Stack layout and deploy order

| Order | Stack | Holds | Gets from |
|---|---|---|---|
| 0 | `GridArena-Ci` (account, once, by hand) | GitHub OIDC provider; roles ci_deploy (dev, prod), ci_eval (dev) | nothing |
| 1 | `GridArena-{Env}-Data` | tables runs, candidates, ledger, idempotency; bucket data | nothing |
| 2 | `GridArena-{Env}-Edge` | bucket web; CloudFront with OAC, HTTPS only, SPA 403/404 to `/index.html`, managed security headers | nothing |
| 3 | `GridArena-{Env}-Identity` | user pool, domain, web client, resource server, 3 agent clients; secret model_api_key | Edge: distribution domain |
| 4 | `GridArena-{Env}-Iam` | roles api, tools, orchestrator, agents, tools_gateway, sim_microvm, sim_microvm_build | Identity: pool ARN |
| 5 | `GridArena-{Env}-Agents` | function tools; gateway tools_gateway (JWT authorizer, Lambda target, Cedar policy engine); runtime agents (PUBLIC network mode, resource policy I-08) | Iam: roles; Identity: pool id, client ids |
| 6 | `GridArena-{Env}-App` | function orchestrator (durable, alias `live`, reserved concurrency `orchestratorConcurrency`); function api; HTTP API with `ANY /{proxy+}`, JWT authorizer, CORS for the web origin, stage throttling | Iam; Agents: runtime ARN; Identity: issuer, web client id |
| 7 | `GridArena-{Env}-Site` | deploy `web/dist` and `config.json` to bucket web; invalidate `/*` | Edge; App: API URL; Identity |
| 8 | `GridArena-{Env}-Ops` | SNS topic, alarms (I-11), budget, action, deny policy, role budget_action (I-12) | App, Iam: names |
| 9 | script `build-sim-image.sh {env}` | sim image, SSM pointer, log retention, old image cleanup | Data bucket; Iam: build role |

All Lambda functions: Python 3.13, arm64, JSON log format, active tracing, own log group `/gridarena/{env}/{logical}`. Compute stacks import roles with `Role.fromRoleArn(..., { mutable: false })` and call no `grant*()`. Every resource carries tags `project=gridarena` and `env={env}`.

### 7.2 Pull request (`pr.yml`, `permissions: contents: read`, no `id-token`)

`lint`, `sim-golden`, `unit`, `agents-fake`, `cdk-diff` run in parallel (I-13). `pr-diff.sh` synths the PR head to `cdk.out.head`, synths the base commit to `cdk.out.base`, then runs `npx cdk diff --template cdk.out.base/<stack>.template.json <stack>` per stack and writes the output to the job summary. Branch protection on `main` requires all five.

### 7.3 Deploy (`deploy.yml`, push to `main`, `concurrency: deploy`, no cancel)

1. `gates`: calls `pr.yml` (workflow_call).
2. `build`: `infra/scripts/build-artifacts.sh` builds `web/dist`, `build/lambda/{api,tools,orchestrator}/` and `build/agents/` with `pip install --platform manylinux2014_aarch64 --only-binary=:all: --target ...`, and `build/sim-image.zip`. Uploads them as a workflow artifact.
3. `deploy-dev` (environment `dev`, `id-token: write`): `aws-actions/configure-aws-credentials` with role `gridarena-dev-ci-deploy`; `npx cdk diff --all -c env=dev`; `npx cdk deploy --all -c env=dev --require-approval never`; `infra/scripts/build-sim-image.sh dev`.
4. `smoke-dev`: `infra/scripts/smoke.sh dev` (14.3).
5. `live-gate-dev` (environment `dev`, role `gridarena-dev-ci-eval`, `timeout-minutes: 20`): the 02 command in I-13.
6. `deploy-prod` (environment `prod`, required reviewer: the owner): steps 3 and 4 with `prod`. No live gate in prod.

`config.json` written by Site: `{"apiUrl","cognitoDomain","webClientId","region","env"}`, so one web build serves both envs.

### 7.4 Auth chains

- Browser -> Cognito managed login (code + PKCE) -> ID and access tokens -> HTTP API JWT authorizer (issuer, audience) -> api Lambda (user_id = `sub`).
- api Lambda (role api) -> starts orchestrator alias `live` -> orchestrator role -> SigV4 `InvokeAgentRuntime` -> Runtime resource policy (I-08) -> agents process.
- agents process -> DescribeUserPoolClient (role agents) -> token per agent from `COGNITO_TOKEN_URL` -> tools_gateway CUSTOM_JWT authorizer (allowed clients) -> Cedar (02) -> tools_gateway role -> tools Lambda (role tools).
- Orchestrator or tools -> MicroVM run with `sim_microvm` role (no grants) -> SimJob over the MicroVM endpoint, authorized by a short-lived token in the `X-aws-proxy-auth` header (launch blog).

### 7.5 Secret: create, set, rotate

Create: the Identity stack declares the secret with a generated random placeholder. No value exists in code, in a CDK literal or in the template. Set: the owner runs `infra/scripts/set-model-key.sh {env}`:
```sh
read -rs -p "Anthropic key for gridarena-$1: " KEY; f=$(mktemp); printf '%s' "$KEY" > "$f"; unset KEY
aws secretsmanager put-secret-value --secret-id "gridarena/$1/model_api_key" --secret-string "file://$f"; rm -f "$f"
```
The key never appears in argv, shell history or an env var of a deployed function. Rotate every 90 days or at once on a suspected leak: create a new key in the workspace (I-14), run `set-model-key.sh`, wait 8 hours so sessions that started on the old key can end (default: 8 hours; change to the Runtime's real session limit once U12 is checked), then disable the old key in the Claude Console. New Runtime sessions read the new value at start (C10).

### 7.6 Budget stop and recovery

AWS spend reaches $100 -> both budget actions run -> deny policy attached to orchestrator (and ci_eval in dev) -> next Runtime or MicroVM call fails with AccessDenied -> 03 sets the run to `budget_stopped` and emits BudgetStop -> alarm email. Recovery: find the cause, then `aws budgets execute-budget-action --account-id {acct} --budget-name gridarena-{env}-cap --action-id {id} --execution-type REVERSE_BUDGET_ACTION` (U10), or detach `gridarena-{env}-budget-deny` in the IAM console.

### 7.7 Empty AWS account to a deployed dev stage

1. Install Node 22, Python 3.13, AWS CLI v2, GitHub CLI. Sign in with an admin identity; `aws sts get-caller-identity` must work with region us-west-2.
2. Create a public GitHub repo `gridarena` and push the code. Read ids: `gh api repos/{owner}/gridarena --jq '.owner.id, .id'`. Set `githubSubPrefix` to `repo:{owner}@{ownerId}/gridarena@{repoId}` (repos created after July 15, 2026 use this immutable form; [GitHub OIDC for AWS](https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)).
3. Fill `infra/config/dev.json` and `prod.json`. `cd infra && npm ci && npx cdk synth -c env=dev`.
4. `npx cdk bootstrap aws://{acct}/us-west-2 --qualifier gadev --toolkit-stack-name CDKToolkit-gadev`, then the same with `gaprod`.
5. Turn on CloudWatch Transaction Search once for AgentCore spans (U13).
6. `npx cdk deploy GridArena-Ci -c env=dev`.
7. In the Claude Console create the workspaces, limits and keys of I-14.
8. `npx cdk deploy GridArena-Dev-Data GridArena-Dev-Edge GridArena-Dev-Identity -c env=dev`, then `infra/scripts/set-model-key.sh dev`.
9. In GitHub: create environments `dev` and `prod` (prod: required reviewer = owner); repo variables `AWS_ACCOUNT_ID`, `LIVE_GATE_BUDGET_USD=0.50`; branch protection with the five PR checks.
10. Push to `main`. `deploy.yml` deploys the rest of dev, builds the sim image and runs smoke.
11. `aws cognito-idp admin-create-user --user-pool-id {id} --username {email} --user-attributes Name=email,Value={email}`.
12. Open the URL in `/gridarena/dev/web_url` and sign in.

## 8 Config and env vars

| Key (I-02) | Type | Dev default | Prod default | Set by / used in |
|---|---|---|---|---|
| env | "dev"\|"prod" | dev | prod | all stacks |
| account | 12-digit string | required | required | all stacks |
| region | "us-west-2" | us-west-2 | us-west-2 | all stacks |
| qualifier | string, at most 10 chars | gadev | gaprod | stack synthesizer |
| githubSubPrefix | string | required | same | Ci |
| alertEmail | string | required | same | Ops |
| budgetUsd | number | 100 | 100 | Ops |
| budgetAlertPct | number | 80 | 80 | Ops |
| logRetentionDays | int | 14 | 30 | all compute, build-sim-image.sh |
| retainData | bool | false | true | Data, Identity |
| localDevOrigin | string or null | http://localhost:5173 | null | Identity callbacks, App CORS |
| alarmsFull | bool | false (2 alarms) | true (8 alarms) | Ops |
| orchestratorConcurrency | int | 2 | 3 | App (reserved concurrency) |
| apiRateLimit, apiBurstLimit | int | 10, 20 | 10, 20 | App (stage throttling) |
| modelProvider -> `MODEL_PROVIDER` (C10) | "anthropic"\|"bedrock" | anthropic | anthropic | Agents |
| modelIdPlanner, modelIdCoder, modelIdCritic -> `MODEL_ID_*` (C10) | string | from 02 | from 02 | Agents |

GitHub repo variables (not secrets, no AWS keys): `AWS_ACCOUNT_ID`, `LIVE_GATE_BUDGET_USD` (default 0.50). The deploy roles are named from I-01, so no role ARN is stored. Runtime env vars: I-03. Local: I-15.

## 9 Error model

| Code | Raised by | Meaning | Action |
|---|---|---|---|
| `GA_CONFIG_INVALID` | `loadConfig`, synth exit 2 | bad or missing config key | fix `infra/config/{env}.json` |
| `GA_NAME_TOO_LONG` | `physicalName`, synth exit 2 | name over the kind's limit | shorten the logical name |
| `GA_IAM_UNKNOWN_REF` / `GA_IAM_WILDCARD` | iam-template, synth exit 2 | row names an unknown resource, or `*` not allowlisted | fix the row |
| `GA_SECRET_UNSET` | smoke.sh exit 3 | `describe-secret` shows one version only | run `set-model-key.sh` |
| `GA_SMOKE_FAILED` | smoke.sh exit 3 | an HTTP or IAM check in 14.3 failed | read the check name in the log |
| `GA_EGRESS_OPEN` | smoke.sh exit 4 | the sandbox probe reached the internet | block the deploy; fix the image (U3) |
| `GA_IMAGE_BUILD_FAILED` | build-sim-image.sh exit 5 | image did not reach ready | old pointer stays; read `/aws/lambda/microvms/{image}` logs |
| `GA_BUDGET_DRILL_FAILED` | drill-budget-deny.sh exit 6 | deny policy did not deny | fix the I-12 policy |
| AccessDenied on Runtime or MicroVM | AWS, after the budget action | budget stop | 03 sets `budget_stopped` (P6) |
| HTTP 400 `invalid_request_error`, "specified workspace API usage limits" | Claude API | workspace spend limit hit | not retryable; 02 emits ModelSpendCapHit, 03 sets `budget_stopped` (P6) |

## 10 Failure handling and limits

Failures. A failed `cdk deploy` rolls the stack back and fails the job; the next push retries. A stack stuck in `UPDATE_ROLLBACK_FAILED` is fixed by hand with `aws cloudformation continue-update-rollback`. A failed image build keeps the old SSM pointer, so runs keep using the last good image. CloudFront invalidation failure does not fail the deploy (the next deploy invalidates again). The deploy workflow never runs twice at once (`concurrency`).

Limits. HTTP API stage throttle 10 requests/s, burst 20. Orchestrator reserved concurrency 2 (dev) and 3 (prod): at most that many runs compute at once; waiting durable executions do not hold concurrency (U4). api timeout 29 s. MicroVMs are ARM64 only, up to 16 vCPU, 32 GB memory, 8 hours (launch blog).

### 10.1 The two spend caps

| Cap | Stops | Does not stop |
|---|---|---|
| Anthropic workspace spend limit: dev $20, prod $40 a month (I-14) | Every Claude call with that env's key until the next month or a raise. Covers runs, the live gate and laptop tests (dev). | AWS spend. Spend in his other workspaces (his own Claude Code). A single run overspending below the monthly limit (that is the C7 ledger). |
| AWS Budgets action at $100 actual (I-12) | New Runtime and MicroVM calls from orchestrator (and ci_eval in dev), so no run makes progress or starts. That also stops new Claude spend from runs, because all model calls go through the Runtime. | AWS idle costs (storage, logs, secret). A Runtime call already running finishes. Spend inside the Budgets data lag (U10). The web and API still serve. Anyone with admin rights. It does not undo itself (7.6). |

### 10.2 Cost table (us-west-2; demo month = 20 runs x 4 generations x 6 candidates, as in idea-a section 9)

Rows marked est. come from idea-a section 9 and were not re-checked here. Idle covers both envs.

| Part | Idle $/mo | Demo $/mo | Source |
|---|---|---|---|
| CloudFront (2 distributions) | 0 | 0 | idea-a; U16 |
| S3 (data and web, 2 envs) | 0.3 est. | 0.6 est. | idea-a |
| Cognito (Essentials; M2M tokens, about 500 a month) | 0 | 0.1 est. | U8 |
| API Gateway HTTP | 0 | 0.1 | idea-a |
| Lambda functions and durable functions | 0 | 1 est. | idea-a |
| Lambda MicroVMs (2 images per env kept) | 0.3 est. | 3.3 | idea-a ($0.08 per GB-month) |
| AgentCore Runtime | 0 | 1 | idea-a |
| AgentCore Gateway and Policy | 0 | 1 est. | idea-a |
| AgentCore Memory (from week 5) | 0.5 est. | 2 est. | idea-a |
| AgentCore Evaluations (optional, off in MVP) | 0 | 0 (5 est. if on) | idea-a |
| DynamoDB on-demand | 0 | 1 | idea-a |
| CloudWatch (logs, spans, 10 alarms) | 1 est. | 5 est. | idea-a; U13 |
| Secrets Manager (2 secrets) | 0.80 | 0.81 | $0.40 per secret per month ([Secrets Manager pricing](https://aws.amazon.com/secrets-manager/pricing/)); API call price U14 |
| SSM Parameter Store (standard) | 0 | 0 | U14 |
| AWS Budgets (2 action budgets) | 0 | 0 | idea-a |
| Amazon Bedrock and Bedrock Guardrails | removed | removed | Claude API instead |
| **AWS total** | **about 2.9** | **about 16 (21 with Evaluations)** | |
| Claude API (not on the AWS bill) | 0 | at most 60 (hard cap, I-14) | 02 owns the per-role estimate |

AWS headroom to the $100 cap: about $84. Secrets Manager takes Bedrock's place in the 16 parts; SSM is a free helper, not counted.

## 11 Security

- Audience is restricted (him and invited demo users). Every API route needs a Cognito JWT; only CORS preflight is answered without one. The SPA shell is public static content with no data in it.
- Deploy order keeps the gate first: the App stack (with the authorizer) deploys before any data exists, and smoke must see an anonymous 401 from the API and a 403 from the raw bucket URL before the deploy is green.
- No long-lived AWS keys anywhere. CI uses OIDC; each role's trust pins `aud` = `sts.amazonaws.com` and the env's `sub` (GitHub OIDC page). PR jobs have no `id-token` permission and use `pull_request`, never `pull_request_target`. Actions are pinned by commit SHA.
- Dev and prod share an account but not rights: env-scoped role names, env-scoped ARNs in every policy, and separate CDK qualifiers, so the dev deploy role cannot assume prod's CDK roles.
- model_api_key: readable only by the agents role (Allow row plus the resource-policy Deny in I-09). Agent client secrets: read only by the agents role through DescribeUserPoolClient on the one pool ARN.
- Sandbox: `sim_microvm` role has no Allow and one explicit `Deny *`. Egress is turned off at launch (U3); smoke fails the deploy on `GA_EGRESS_OPEN`.
- Runtime: PUBLIC network mode, no VPC, no NAT gateway, so it reaches api.anthropic.com directly. Inbound is SigV4 with I-08. Lambdas run outside any VPC.
- Storage: Block Public Access on both buckets, SSL-only bucket policies, web bucket readable only through CloudFront OAC, no ACLs.
- Cognito: no self sign-up, optional TOTP MFA, deletion protection in prod.
- Budget action role may only attach and detach the one deny policy (condition `iam:PolicyARN`).
- Known limit: CDK bootstrap uses its default AdministratorAccess execution policy (shortcut: admin CloudFormation execution role, reachable only through the env-pinned deploy roles; upgrade to a scoped `--cloudformation-execution-policies` policy once the resource list is stable). Encryption uses AWS managed keys (D12).

## 12 AWS permissions needed

Baseline on every compute role (api, tools, orchestrator, agents): `logs:CreateLogStream`, `logs:PutLogEvents` on `log_group:{own logical}`; `xray:PutTraceSegments`, `xray:PutTelemetryRecords` on `*` (allowlisted: no resource-level support); `cloudwatch:PutMetricData` on `*` with `cloudwatch:namespace` = `GridArena/{env}`.

| Role | Actions | Resource | Scope / condition | Why |
|---|---|---|---|---|
| agents | `secretsmanager:GetSecretValue` | `secret:model_api_key` | | C10 key read at start |
| agents | `cognito-idp:DescribeUserPoolClient` | `user_pool:users` | | D6 agent client secrets |
| agents | AgentCore Runtime execution-role actions (code fetch, workload identity, telemetry) | runtime agents | | U1: copy the list from the Runtime execution role doc |
| tools, orchestrator | `ssm:GetParameter` | `ssm:sim_microvm_image_arn` | | I-04 image pointer |
| tools_gateway | `lambda:InvokeFunction` | `function:tools` | | Gateway target |
| sim_microvm | none (explicit `Deny *`) | | | untrusted code |
| sim_microvm_build | `s3:GetObject` | `bucket:data` | `artifacts/sim/*` | image build reads the zip |
| ci_deploy | `sts:AssumeRole` | `arn:aws:iam::{acct}:role/cdk-{qualifier}-*` | | CDK deploy |
| ci_deploy | `s3:PutObject` | `bucket:data` | `artifacts/sim/*` | image zip upload |
| ci_deploy | MicroVM image create, describe, list, delete actions (U3) | `microvm_image:sim_microvm` | | build-sim-image.sh |
| ci_deploy | `iam:PassRole` | `role:sim_microvm_build` | `iam:PassedToService` = MicroVMs principal (U3) | image build |
| ci_deploy | `ssm:PutParameter`, `ssm:GetParameter` | `ssm:*` under `/gridarena/{env}/` | | pointer and smoke |
| ci_deploy | `logs:PutRetentionPolicy` | `/aws/lambda/microvms/gridarena-{env}-*`, `/aws/bedrock-agentcore/runtimes/gridarena_{env}_*` | | retention on AWS-named groups |
| ci_deploy | `secretsmanager:DescribeSecret`, `iam:SimulatePrincipalPolicy` | `secret:model_api_key`; `role:*` of the env | | smoke checks |
| ci_eval | filled from 02's live-gate list (N-16) | | | live gate |
| budget_action | `iam:AttachRolePolicy`, `iam:DetachRolePolicy` | `role:orchestrator`, `role:ci_eval` | `iam:PolicyARN` = the deny policy ARN | I-12 |

The integrator appends the rows from 01-04 (N-16) to this table and to `IAM_ROWS`.

## 13 Local run without AWS

- `cd infra && npm ci && npx cdk synth -c env=dev` runs offline: the config file holds the account id and the app makes no lookups.
- `npm --prefix infra test` runs all jest tests on synthesized templates; no AWS call.
- `actionlint` checks both workflows locally.
- `cp .env.example .env` gives every component the same variable names with fakes (`MODEL_PROVIDER=fake`). Any local server the other components start binds to 127.0.0.1 only. `AUTH_TEST_BYPASS=1` is allowed only on such a loopback server and is off by default.
- Live model calls from a laptop use `MODEL_API_KEY_FILE` with the dev laptop key (I-14), never the deployed secret.

## 14 Test plan

14.1 Jest (`infra/test/`), one file per stack plus:
- `naming.test.ts`: every example in I-01; `GA_NAME_TOO_LONG` at 64-char bucket.
- `config.test.ts`: dev.json and prod.json load; unknown key and wrong type fail.
- `iam.test.ts`: no `Resource: "*"` outside `WILDCARD_ALLOWED`; sim_microvm has no Allow; only agents can GetSecretValue; budget_action has the `iam:PolicyARN` condition; unknown ref fails.
- `secrets.test.ts`: no `SecretString` literal in any template; no env var value matching `sk-ant-`; no `MODEL_API_KEY_FILE` or `AUTH_TEST_BYPASS` on any function; `MODEL_PROVIDER` is not `fake` in a deployed env.
- `exposure.test.ts`: both buckets block public access; web bucket policy only for CloudFront OAC; HTTP API default route has the JWT authorizer; runtime network mode PUBLIC; no VPC or NAT gateway resource.
- `ops.test.ts`: dev has 2 alarms, prod 8; budget action targets the orchestrator role at 100 %.
14.2 Workflow: `actionlint`; a test asserts `pr.yml` has no `id-token` and every `uses:` is pinned to a 40-char SHA.
14.3 `smoke.sh {env}` (after deploy): `GET {api_url}/runs` without a token -> 401; `GET {web_url}/` -> 200 and `/config.json` -> 200; raw S3 URL of `index.html` -> 403; `iam simulate-principal-policy` for role api on `bedrock-agentcore:InvokeAgentRuntime` -> not allowed; secret has 2 or more versions; SSM image pointer exists; sandbox egress probe (N-06) reports blocked.
14.4 `drill-budget-deny.sh dev` (once, by hand): attach the deny policy to the dev orchestrator role, simulate `InvokeAgentRuntime` -> explicitDeny, detach, simulate again -> allowed.

## 15 Build tasks

Each task: at most half a day; MVP per idea-a section 8.

- **INF-01** scaffold. depends_on: none. Files: `infra/package.json`, `tsconfig.json`, `cdk.json`, `jest.config.js`, `eslint.config.mjs`, `bin/gridarena.ts`. Steps: CDK TypeScript app that reads `-c env`. Done: `npm --prefix infra run build`. Expect: exit 0. MVP.
- **INF-02** config and naming. depends_on: INF-01. Files: `lib/config.ts`, `lib/naming.ts`, `config/*.json`, `test/config.test.ts`, `test/naming.test.ts`. Done: `npm --prefix infra test -- naming config`. Expect: all tests pass. MVP.
- **INF-03** Ci stack. depends_on: INF-02. Files: `lib/stacks/ci-stack.ts`, test. Steps: OIDC provider, ci_deploy dev and prod, ci_eval dev, trust per I-05. Done: `npm --prefix infra test -- ci`. Expect: trust `sub` ends with `:environment:dev` / `:environment:prod`. MVP.
- **INF-04** Data stack. depends_on: INF-02, N-01. Files: `lib/stacks/data-stack.ts`, `lib/specs/tables.ts`, test. Done: `npm --prefix infra test -- data`. Expect: 4 tables PAY_PER_REQUEST; prod has PITR and deletion protection. MVP.
- **INF-05** Edge stack. depends_on: INF-02. Files: `lib/stacks/edge-stack.ts`, test. Done: `npm --prefix infra test -- edge`. Expect: OAC present, bucket not public. MVP.
- **INF-06** Identity stack. depends_on: INF-05. Files: `lib/stacks/identity-stack.ts`, test. Steps: I-06, I-07, I-09. Done: `npm --prefix infra test -- identity`. Expect: 4 app clients; 3 with client_credentials only; secret has no literal. MVP.
- **INF-07** Iam stack and template. depends_on: INF-06, N-16. Files: `lib/iam-template.ts`, `lib/stacks/iam-stack.ts`, `test/iam.test.ts`. Done: `npm --prefix infra test -- iam`. Expect: pass. MVP.
- **INF-08** Lambda defaults construct. depends_on: INF-02. Files: `lib/py-function.ts`, test. Done: `npm --prefix infra test -- py-function`. Expect: arm64, python3.13, JSON logs, tracing, log group name. MVP.
- **INF-09** Agents stack. depends_on: INF-07, INF-08, N-03, N-08, N-09. Files: `lib/stacks/agents-stack.ts`, test. Steps: tools function, tools_gateway, runtime with I-08. Done: `npm --prefix infra test -- agents`. Expect: runtime PUBLIC, policy denies `InvokeAgentRuntimeForUser`. MVP.
- **INF-10** App stack. depends_on: INF-09, N-02, N-04. Files: `lib/stacks/app-stack.ts`, test. Done: `npm --prefix infra test -- app`. Expect: proxy route with JWT authorizer, throttling, alias `live`. MVP.
- **INF-11** Site stack. depends_on: INF-10, N-15. Files: `lib/stacks/site-stack.ts`, test. Done: `npm --prefix infra test -- site`. Expect: config.json keys of 7.3. MVP.
- **INF-12** Ops stack. depends_on: INF-10. Files: `lib/stacks/ops-stack.ts`, `test/ops.test.ts`. Done: `npm --prefix infra test -- ops`. Expect: alarm counts and budget action per 14.1. MVP (budget); later (8 prod alarms, week 6).
- **INF-13** Scripts. depends_on: INF-10, N-06. Files: `scripts/build-artifacts.sh`, `build-sim-image.sh`, `set-model-key.sh`, `pr-diff.sh`, `smoke.sh`, `drill-budget-deny.sh`. Done: `shellcheck infra/scripts/*.sh`. Expect: no findings. MVP.
- **INF-14** PR workflow. depends_on: INF-13. Files: `.github/workflows/pr.yml`, `.github/dependabot.yml`. Done: `actionlint`. Expect: no output, exit 0. MVP.
- **INF-15** Deploy workflow. depends_on: INF-14. Files: `.github/workflows/deploy.yml`. Done: `actionlint`, then a push to main. Expect: `smoke-dev` green. MVP.
- **INF-16** First dev deploy. depends_on: INF-15. Files: `infra/README.md`. Steps: 7.7. Done: `infra/scripts/smoke.sh dev`. Expect: `smoke: all checks passed`. MVP.
- **INF-17** Live gate stage. depends_on: INF-15, N-12. Files: `.github/workflows/deploy.yml`. Done: push to main. Expect: `live-gate-dev` green, run spend at most `LIVE_GATE_BUDGET_USD`. Later (week 6).
- **INF-18** Budget drill. depends_on: INF-12, INF-16. Files: none new. Done: `infra/scripts/drill-budget-deny.sh dev`. Expect: `explicitDeny` then `allowed`. MVP.
- **INF-19** agent_memory resource (P1). depends_on: INF-09. Files: `lib/stacks/agents-stack.ts`. Done: `npm --prefix infra test -- agents`. Expect: memory named `gridarena_{env}_agent_memory`. Later (week 5).

## 16 Versions to pin

All UNVERIFIED as latest stable on 2026-12-14; pin exact versions in `package-lock.json` and by SHA in workflows. Node.js 22 LTS; TypeScript 5.x; `aws-cdk-lib` and `aws-cdk` CLI 2.x, same version, new enough to include the `AWS::BedrockAgentCore::*` resource types; `constructs` 10.x; Jest 29 with `ts-jest`; Python 3.13 (Lambda runtime `python3.13`, arm64); Powertools for AWS Lambda (Python) v3; `actions/checkout` v4, `actions/setup-node` v4, `actions/setup-python` v5, `aws-actions/configure-aws-credentials` v4; `actionlint` 1.7.x; `shellcheck` 0.10.x.

## 17 UNVERIFIED

| # | What to check | How | Fallback if wrong |
|---|---|---|---|
| U1 | CloudFormation types `AWS::BedrockAgentCore::Runtime`, `Gateway`, `GatewayTarget`, `Memory`; properties for PUBLIC network mode, CUSTOM_JWT authorizer, direct code deploy; Runtime execution-role actions | CloudFormation resource reference; AgentCore Runtime permissions page | `AwsCustomResource` calling the control-plane API; container artifact via `DockerImageAsset` (adds ECR, about $0.10 a month) |
| U2 | CloudFormation support for the AgentCore Policy (Cedar) engine and its Gateway link | CloudFormation reference; AgentCore Policy docs | Script step after `cdk deploy` using the AWS CLI |
| U3 | MicroVMs IAM action names and service principal; egress-off launch option; us-west-2 base image ARN (blog shows `arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1`); whether names can be reused | Service Authorization Reference for Lambda MicroVMs; MicroVMs developer guide | Egress: firewall rule in the image that drops all non-loopback output before the snapshot, plus the no-grant role; names: hash suffix (already the default) |
| U4 | Durable functions in CDK (`DurableConfig` property), qualified-ARN invoke, managed policy for checkpoints, Python 3.13 support, waits not holding concurrency | Lambda durable functions guide | L1 property override; drop reserved concurrency and cap runs in 03 |
| U5 | Runtime ID format `{name}-{suffix}` used by the IAM wildcard | One `aws bedrock-agentcore-control list-agent-runtimes` call after deploy | Attach the invoke statement in App using the exact exported ARN |
| U6 | Runtime and Memory names allow only letters, digits, `_`; Gateway allows `-` | CreateAgentRuntime and CreateGateway API reference | Adjust the I-01 rule per kind |
| U7 | Gateway CUSTOM_JWT fields (discovery URL, allowed clients) and how a token claim becomes a Cedar principal | AgentCore Gateway inbound auth docs | 02 keys Cedar on `scope` instead of `client_id`; each client still has one scope |
| U8 | Cognito M2M (client credentials) pricing on Essentials; domain required for the token endpoint (pricing page opened but showed no text) | Cognito pricing page in a browser | Cache tokens for their 60 min life; cost stays under $1 |
| U9 | HTTP API answers CORS preflight before the JWT authorizer on `ANY /{proxy+}`; JWT authorizer accepts Cognito access tokens via `client_id` | API Gateway HTTP API CORS and JWT authorizer pages | Add `OPTIONS /{proxy+}` with no authorizer; SPA sends the ID token |
| U10 | `AWS::Budgets::BudgetsAction` in CloudFormation; free action budgets count; Budgets data lag; `REVERSE_BUDGET_ACTION` | Budgets docs and pricing page | Create the action once in the console and record it in the README |
| U11 | GitHub environment required reviewers on his plan | GitHub environments docs | Keep the repo public (free), or make prod a `workflow_dispatch` job he runs |
| U12 | Longest AgentCore Runtime session, for the rotation wait | AgentCore Runtime quotas page | Keep the 8-hour wait |
| U13 | Transaction Search needed for AgentCore spans and its enable step; 10 free CloudWatch alarms | AgentCore Observability setup; CloudWatch pricing | Enable in the CloudWatch console; accept $0.10 per alarm a month |
| U14 | Secrets Manager API call price; SSM standard parameters free | Pricing pages | Both are cents a month at this volume |
| U15 | `cdk diff --template` compares a local template with a stack in the app | `npx cdk diff --help` | Plain `diff` of the two synthesized JSON files |
| U16 | CloudFront free flat-rate plan or free tier covers two small distributions | CloudFront pricing page | Pay-as-you-go; cents at demo traffic |
| U17 | Lambda custom log group and JSON log format props in CDK; Powertools Logger outside Lambda in the Runtime | aws-lambda CDK docs; Powertools docs | L1 `LoggingConfig` override; Python `logging` JSON formatter with the I-10 keys |

## 18 Proposed contract changes

| # | Change | Reason |
|---|---|---|
| P1 | C9: add Memory `agent_memory` (AgentCore Memory, week 5). 05 creates it; 02 and the 04 memory tool handlers use it. | idea-a uses Memory, but C9 has no name for it. |
| P2 | C8: add IAM role names api, tools, orchestrator, agents, tools_gateway, sim_microvm, sim_microvm_build, ci_eval (I-05). | Permission lists must key on a role; C8 lists principals, and planner, coder, critic share one process. |
| P3 | C10: add `MODEL_PROVIDER=fake` (record and replay) and `MODEL_API_KEY_FILE`, both local and CI only; a CDK test forbids them in deployed envs. | Point 8 item 5 needs a fake model; CI gates must run with no key. |
| P4 | New C11: namespace `GridArena/{env}`, dimension `Env`; metrics RunCostUsd, SandboxTimeout, BudgetStop (03) and ModelSpendCapHit (02). | Alarms need fixed names and emitters. |
| P5 | C1: exact keys `run_id`, `generation`, `candidate_id` in JSON logs, X-Ray annotations and OpenTelemetry attributes; null when not about a candidate. | One query across all components. |
| P6 | C5 and C7: AccessDenied from the Runtime or MicroVMs after the budget action, and the Claude workspace-limit 400, both move the run to `budget_stopped`; neither is retried. | Both caps need a defined run state. |
| P7 | C9: env var rule `TABLE_{NAME}`, `BUCKET_{NAME}`, `*_ARN`, and the image pointer `SIM_MICROVM_IMAGE_PARAM` (I-03, I-04). | 03 and 04 code must read the same names infra sets. |

## 19 Interface index

| Name | Kind | Owner | One-line signature |
|---|---|---|---|
| I-01 naming | OWNS | 05 | `physicalName(env, logical, kind, account, hash8?) -> string`; `arnFor(env, ref, account, scope?) -> string` |
| I-02 env config | OWNS | 05 | `loadConfig(env) -> EnvConfig` from `infra/config/{env}.json` |
| I-03 runtime env vars | OWNS | 05 | `TABLE_*`, `BUCKET_*`, `*_ARN`, C10 keys per compute |
| I-04 SSM parameters | OWNS | 05 | `/gridarena/{env}/{key}` String |
| I-05 IAM roles and rows | OWNS | 05 | `PermissionRow {role, actions, resource, scope?, condition?, why, owner}` |
| I-06 api_user auth | OWNS | 05 | Cognito pool + web client; JWT authorizer issuer/audience; user_id = `sub` |
| I-07 agent credentials | OWNS | 05 | 3 client_credentials clients, scopes `gridarena-tools/{agent}`, Gateway CUSTOM_JWT |
| I-08 Runtime inbound policy | OWNS | 05 | SigV4; allow orchestrator (+ ci_eval dev); deny others and user-id header |
| I-09 model_api_key | OWNS | 05 | `gridarena/{env}/model_api_key`, plain string, read by agents only |
| I-10 log and span fields | OWNS | 05 | `LogLine {timestamp, level, service, message, env, run_id, generation, candidate_id}` |
| I-11 metrics and alarms | OWNS | 05 | `GridArena/{env}`: RunCostUsd, SandboxTimeout, BudgetStop, ModelSpendCapHit; 10 alarms |
| I-12 budget and deny | OWNS | 05 | `gridarena-{env}-cap` $100 -> APPLY_IAM_POLICY deny on orchestrator |
| I-13 CI contract | OWNS | 05 | `CiStep {job, owner, run, needsAws, on}` |
| I-14 Anthropic workspaces | OWNS | 05 | gridarena-dev $20, gridarena-prod $40, one runtime key each |
| I-15 .env.example | OWNS | 05 | local `KEY=value` set, `MODEL_PROVIDER=fake` |
| N-01 table specs | NEEDS | 04 | C9 tables + C7: `{pk, sk?, gsis[], ttlAttr?}` per table |
| N-02 api handler | NEEDS | 04 | C9 api: `api.app.handler(event, context)` |
| N-03 tools handler | NEEDS | 04 | C9 tools, C6: `api.tools.handler(event, context)` |
| N-04 orchestrator handler | NEEDS | 03 | C2, C9 orchestrator: `orchestrator.main.handler` + durable timeout, retention |
| N-05 smoke_sim placement | NEEDS | 03 | C6: smoke_sim inside the tools function |
| N-06 sim image source | NEEDS | 03 | C4, C9 sim_microvm: `sim/image/` + size + egress probe |
| N-07 run metrics and stop mapping | NEEDS | 03 | C5, C7: emits RunCostUsd, SandboxTimeout, BudgetStop |
| N-08 Runtime entry | NEEDS | 02 | C2, C9 agents: `agents.runtime_app` with propose, critique |
| N-09 Gateway inputs | NEEDS | 02 | C6, C8: `agents/tools/schemas.json`, `agents/policy/*.cedar` |
| N-10 agent token use | NEEDS | 02 | C8: one token per agent, bound in code |
| N-11 model IDs | NEEDS | 02 | C10: `MODEL_ID_PLANNER`, `MODEL_ID_CODER`, `MODEL_ID_CRITIC` values |
| N-12 agent CI commands | NEEDS | 02 | C7, C10: `agents-fake`, `live-gate-dev --budget-usd` |
| N-13 spend-cap metric | NEEDS | 02 | P4: ModelSpendCapHit on the workspace-limit 400 |
| N-14 sim golden command | NEEDS | 01 | C3, C4: `pytest sim -m golden -q` |
| N-15 web build | NEEDS | 04 | C9 web: `web/dist`, reads `/config.json` |
| N-16 permission lists | NEEDS | 01-04 | C9: section 12 as `PermissionRow[]` |
| N-17 IDs in logs and spans | NEEDS | 01-04 | C1: `run_id`, `generation`, `candidate_id` per I-10 |

Not checked: every row in section 17; cost rows marked est.; nothing was deployed or rendered.
