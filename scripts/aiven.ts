// Deploy and operate the Ombrelle back end on Aiven Runtime, through the Aiven REST API.
//
//   node scripts/aiven.ts status
//   node scripts/aiven.ts create <app…|all>        create missing apps (+ Postgres integration)
//   node scripts/aiven.ts env <app…|all>           (re)write env vars, secrets as kind "secret"
//   node scripts/aiven.ts deploy <sha|HEAD> <app…|all>   pin a commit (no deploy-on-push); rollback = an older sha
//   node scripts/aiven.ts roll <sha|HEAD> <app…>   deploy one app after the other when the project has no spare node: the
//                                                  example maker (mm-open) is off meanwhile, and always turned on again
//   node scripts/aiven.ts power <on|off> <app…>    start/stop an app (keeper/agent cutover and rollback)
//
// Variables come from the spec below (Aiven redacts values read back, so every
// update rewrites the whole list). Switches live in .env.aiven:
//   REFERENCE_HEDGE=1   the reference maker hedges on Noether (only one instance may)
//
// Reads AIVEN_TOKEN, AIVEN_PROJECT, AIVEN_ORG_ID from .env and never prints them.
// Secret values come from the stellar CLI keystore (identities) or .env, are sent
// in request bodies only (never on a command line) and are never printed.
// INTERNAL_TOKEN (gateway → agent writes) lives in .env.aiven (git-ignored).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const loadEnv = (f: string) => {
  if (!existsSync(f)) return {} as Record<string, string>;
  const o: Record<string, string> = {};
  for (const l of readFileSync(f, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l);
    if (m) o[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return o;
};
const env = { ...loadEnv(join(ROOT, ".env")), ...loadEnv(join(ROOT, ".env.aiven")) };
const TOKEN = process.env.AIVEN_TOKEN ?? env.AIVEN_TOKEN;
const PROJECT = process.env.AIVEN_PROJECT ?? env.AIVEN_PROJECT;
const ORG = process.env.AIVEN_ORG_ID ?? env.AIVEN_ORG_ID;
if (!TOKEN || !PROJECT || !ORG) throw new Error("AIVEN_TOKEN, AIVEN_PROJECT and AIVEN_ORG_ID must be set in .env");

const REPO = "Wilivms/ombrelle";
const PG = "ombrelle-pg";
const CLOUD = "google-europe-west1";

type Secret = { cli: string } | { dotenv: string } | { generated: string; bytes?: number } | { file: string };
interface App {
  name: string;
  containerfile: string;
  plan: string;
  pg: boolean;
  vars: (urls: Record<string, string>) => Record<string, string>;
  secrets: Record<string, Secret>;
  singleton?: boolean; // keeper/agent: never two at once (docs/DEPLOY.md cutover)
}

const makerUrls = (u: Record<string, string>) =>
  [["reference", "ombrelle-mm-reference"], ["mistral", "ombrelle-mm-mistral"], ["sirocco", "ombrelle-mm-sirocco"]]
    .filter(([, a]) => u[a])
    .map(([id, a]) => `${id}=${u[a]}`)
    .join(",");

export const APPS: App[] = [
  { name: "ombrelle-indexer", containerfile: "containers/indexer.Containerfile", plan: "startup-10-256", pg: true, vars: (u) => ({ INDEXER_STORE: "postgres", HOSTED_URL: u["ombrelle-mm-hosted"] ?? "" }), secrets: {} },
  {
    name: "ombrelle-mm-reference", containerfile: "containers/maker-reference.Containerfile", plan: "startup-20-512", pg: true,
    vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"], HEDGE_ENABLED: env.REFERENCE_HEDGE === "1" ? "1" : "0" }),
    secrets: { MM_SIGNER_SECRET: { cli: "ombrelle-mm-signer" }, HEDGE_SECRET: { cli: "ombrelle-hedge" } },
  },
  { name: "ombrelle-mm-mistral", containerfile: "containers/maker-mistral.Containerfile", plan: "startup-20-512", pg: false, vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"] }), secrets: { MAKER_SIGNER_SECRET: { cli: "ombrelle-mistral-signer" } } },
  { name: "ombrelle-mm-sirocco", containerfile: "containers/maker-sirocco.Containerfile", plan: "startup-20-512", pg: false, vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"] }), secrets: { MAKER_SIGNER_SECRET: { cli: "ombrelle-sirocco-signer" } } },
  {
    // makers that belong to visitors: their rules and funds, our program (DECISIONS E24). Losing HOSTED_MASTER_SECRET
    // loses no money: every owner signs once more to go on
    name: "ombrelle-mm-hosted", containerfile: "containers/maker-hosted.Containerfile", plan: "startup-20-512", pg: true,
    vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"], PUBLIC_URL: u["ombrelle-mm-hosted"] ?? "" }),
    secrets: { HOSTED_MASTER_SECRET: { generated: "HOSTED_MASTER_SECRET", bytes: 32 }, INTERNAL_TOKEN: { generated: "INTERNAL_TOKEN" } },
  },
  {
    name: "ombrelle-gateway", containerfile: "containers/gateway.Containerfile", plan: "startup-10-256", pg: true,
    vars: (u) => ({
      INDEXER_URL: u["ombrelle-indexer"], KEEPER_URL: u["ombrelle-keeper"] ?? "", AGENT_URL: u["ombrelle-agent"] ?? "", MAKER_URLS: makerUrls(u), HOSTED_URL: u["ombrelle-mm-hosted"] ?? "",
      TRUST_PROXY: "1", ALLOWED_ORIGINS: env.ALLOWED_ORIGINS ?? "",
    }),
    secrets: { GATEWAY_FEE_SECRET: { cli: "ombrelle-gateway" }, TREASURY_SECRET: { cli: "ombrelle-treasury" }, CHANNELS_API_KEY: { dotenv: "CHANNELS_API_KEY" }, INTERNAL_TOKEN: { generated: "INTERNAL_TOKEN" } },
  },
  { name: "ombrelle-keeper", containerfile: "containers/keeper.Containerfile", plan: "startup-10-256", pg: true, singleton: true, vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"] }), secrets: { KEEPER_SECRET: { cli: "ombrelle-keeper" }, PYTH_API_KEY: { dotenv: "PYTH_API_KEY" } } },
  {
    // ours, self-registered through join_as_maker like a stranger (docs/MAKERS.md §6); its own URL is PUBLIC_URL
    name: "ombrelle-mm-open", containerfile: "containers/maker-open.Containerfile", plan: "startup-10-256", pg: false,
    vars: (u) => ({ PUBLIC_URL: u["ombrelle-mm-open"] ?? "" }),
    secrets: { MAKER_SECRET: { file: "examples/maker-min/.maker-secret" } },
  },
  {
    name: "ombrelle-agent", containerfile: "containers/agent.Containerfile", plan: "startup-10-256", pg: true, singleton: true,
    vars: (u) => ({ INDEXER_URL: u["ombrelle-indexer"], MAKER_URLS: makerUrls(u) }),
    secrets: { AGENT_SECRET: { cli: "ombrelle-agent" }, ANTHROPIC_API_KEY: { dotenv: "ANTHROPIC_API_KEY" }, CHANNELS_API_KEY: { dotenv: "CHANNELS_API_KEY" }, INTERNAL_TOKEN: { generated: "INTERNAL_TOKEN" } },
  },
];

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`https://api.aiven.io/v1${path}`, {
    method,
    headers: { authorization: `aivenv1 ${TOKEN}`, "content-type": "application/json", "user-agent": "ombrelle-deploy" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path.replace(PROJECT, "{project}").replace(ORG, "{org}")} → ${r.status} ${j.message ?? ""} ${JSON.stringify(j.errors ?? "").slice(0, 300)}`);
  return j;
}
const svc = (name: string) => api("GET", `/project/${PROJECT}/service/${name}`).then((j) => j.service).catch(() => null);

function secretValue(s: Secret): string {
  if ("cli" in s) {
    const r = spawnSync("stellar", ["keys", "secret", s.cli], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`no CLI identity ${s.cli}`);
    return r.stdout.trim();
  }
  if ("file" in s) {
    const f = join(ROOT, s.file); // git-ignored key file, sent as an Aiven secret, never printed
    if (!existsSync(f)) throw new Error(`${s.file} missing`);
    return readFileSync(f, "utf8").trim();
  }
  if ("dotenv" in s) {
    if (!env[s.dotenv]) throw new Error(`${s.dotenv} missing from .env`);
    return env[s.dotenv];
  }
  if (!env[s.generated]) {
    // a new master secret on a running service would sign every hosted maker's owner out: only its first deploy may make one
    if (s.generated === "HOSTED_MASTER_SECRET" && !process.argv.includes("create")) throw new Error("HOSTED_MASTER_SECRET missing from .env.aiven: deploy from the machine that has it");
    env[s.generated] = randomBytes(s.bytes ?? 24).toString("hex");
    const f = join(ROOT, ".env.aiven");
    writeFileSync(f, (existsSync(f) ? readFileSync(f, "utf8") : "# Aiven deployment secrets (git-ignored). Never commit.\n") + `${s.generated}=${env[s.generated]}\n`, { mode: 0o600 });
  }
  return env[s.generated];
}

/** Public base URL of an app (https, no trailing slash), from its HTTP port's route. */
function publicUrl(s: any): string | null {
  const c = (s?.components ?? []).find((x: any) => x.route === "public" && x.host) ?? (s?.components ?? []).find((x: any) => x.host);
  return c ? `https://${c.host}` : null;
}
async function urls(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const a of APPS) {
    const s = await svc(a.name);
    const u = s && publicUrl(s);
    if (u) out[a.name] = u;
  }
  return out;
}

let repoCache: { vcs: string; repo: string } | null = null;
async function repo() {
  if (repoCache) return repoCache;
  const { vcs_integrations } = await api("GET", `/organization/${ORG}/application/vcs-integrations`);
  for (const v of vcs_integrations) {
    const { repositories } = await api("GET", `/organization/${ORG}/application/vcs-integrations/${v.vcs_integration_id}/repositories`);
    const r = repositories.find((x: any) => x.full_name === REPO);
    if (r) return (repoCache = { vcs: v.vcs_integration_id, repo: r.remote_repository_id });
  }
  throw new Error(`${REPO} is not visible through any Aiven VCS integration`);
}

async function envList(a: App, u: Record<string, string>) {
  const vars = Object.entries(a.vars(u)).filter(([, v]) => v !== "" && v !== undefined).map(([key, value]) => ({ key, value, kind: "variable" }));
  const secrets = Object.entries(a.secrets).map(([key, s]) => ({ key, value: secretValue(s), kind: "secret" }));
  return [...vars, ...secrets];
}

async function appConfig(a: App, extra: { commit?: string | null; env?: any[] } = {}, current?: any) {
  const { vcs, repo: rid } = await repo();
  const cur = current?.user_config?.application ?? {};
  const source: any = { vcs_integration_id: vcs, remote_repository_id: rid, branch: "main", build_path: ".", containerfile_path: a.containerfile };
  const commit = extra.commit !== undefined ? extra.commit : cur.source?.commit_sha;
  if (commit) source.commit_sha = commit;
  return {
    application: {
      source,
      ports: [{ name: "http", port: 8080, protocol: "HTTP" }],
      // values read back are redacted (variables too): always rebuild the list from the spec
      environment_variables: extra.env ?? (await envList(a, await urls())),
      restart_policy: { condition: "any" },
    },
  };
}

const pick = (names: string[]) => {
  if (names.includes("all")) return APPS;
  const out = names.map((n) => APPS.find((a) => a.name === n || a.name === `ombrelle-${n}`));
  if (out.some((x) => !x) || !out.length) throw new Error(`unknown app in ${names.join(" ")}; apps: ${APPS.map((a) => a.name).join(", ")}`);
  return out as App[];
};
const headSha = () => spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();

async function create(a: App) {
  if (await svc(a.name)) return console.log(`${a.name}: exists`);
  const u = await urls();
  await api("POST", `/project/${PROJECT}/service`, {
    service_name: a.name, service_type: "application", plan: a.plan, cloud: CLOUD,
    user_config: await appConfig(a, { commit: headSha(), env: await envList(a, u) }),
  });
  console.log(`${a.name}: created (${a.plan}, ${a.containerfile}, commit ${headSha().slice(0, 7)})`);
  if (a.pg) {
    await api("POST", `/project/${PROJECT}/integration`, {
      integration_type: "application_service_credential", source_service: PG, dest_service: a.name,
      user_config: { service_type: "pg", exposed_values: { connection_string: { environment_variable_key: "DATABASE_URL" } } },
    });
    console.log(`${a.name}: DATABASE_URL from ${PG}`);
  }
}

async function update(a: App, extra: { commit?: string | null; env?: any[] }) {
  const s = await svc(a.name);
  if (!s) throw new Error(`${a.name} does not exist`);
  await api("PUT", `/project/${PROJECT}/service/${a.name}`, { user_config: await appConfig(a, extra, s) });
}

const power = (name: string, on: boolean) => api("PUT", `/project/${PROJECT}/service/${name}`, { powered: on });
const wait = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
/** Aiven says RUNNING on the new commit while the old program still answers. What tells them apart is when the program that
 *  answers was started (/health). It must also be healthy and have loaded everything it needs: a maker with a missing model
 *  answers ok, and buys nothing. */
async function settled(name: string, state: "RUNNING" | "POWEROFF", since = 0) {
  let changed = false;
  let last = "state never reached";
  for (let i = 0; i < 90; i++, await wait(5)) {
    const s = await svc(name);
    if (s?.state !== state) changed = true;
    else if (state === "POWEROFF") return;
    else {
      const h: any = await fetch(`${publicUrl(s)}/health`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
      const fresh = h?.started_at ? Date.parse(h.started_at) > since : changed; // a commit older than started_at: only the state can tell
      const errors = Object.entries(h?.errors ?? {});
      if (h && fresh && h.ok !== false && !errors.length) return;
      last = !h ? "no answer" : !fresh ? "the old program still answers" : errors.length ? `errors: ${JSON.stringify(errors)}` : "not ok";
    }
  }
  throw new Error(`${name} is not ${state} after 8 minutes: ${last}`);
}
async function roll(full: string, apps: App[]) {
  const SPARE = "ombrelle-mm-open"; // a maker nobody depends on
  if (apps.some((a) => a.name === SPARE || a.singleton)) throw new Error("mm-open, keeper and agent are deployed on their own");
  await power(SPARE, false);
  try {
    await settled(SPARE, "POWEROFF");
    for (const a of apps) {
      const since = Date.now();
      await update(a, { commit: full });
      console.log(`${a.name}: deploying ${full.slice(0, 7)}`);
      await settled(a.name, "RUNNING", since);
      console.log(`${a.name}: the new version runs, healthy, no error`);
    }
  } finally {
    await power(SPARE, true);
    console.log(`${SPARE}: on again`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "status") {
  for (const a of APPS) {
    const s = await svc(a.name);
    if (!s) {
      console.log(`${a.name.padEnd(22)} —`);
      continue;
    }
    const app = s.user_config?.application ?? {};
    const vars = (app.environment_variables ?? []).map((v: any) => (v.kind === "secret" ? `${v.key}=•••` : `${v.key}=${v.value}`));
    console.log(`${a.name.padEnd(22)} ${String(s.state).padEnd(11)} ${s.plan.padEnd(15)} ${String(app.source?.commit_sha ?? "HEAD").slice(0, 7)}  ${publicUrl(s) ?? ""}`);
    console.log(`${"".padEnd(23)}${vars.join(" ")}`);
  }
  const pg = await svc(PG);
  console.log(`${PG.padEnd(22)} ${pg ? `${pg.state} ${pg.plan}` : "—"}`);
} else if (cmd === "create") {
  for (const a of pick(rest)) await create(a);
} else if (cmd === "env") {
  const u = await urls();
  for (const a of pick(rest)) {
    await update(a, { env: await envList(a, u) });
    console.log(`${a.name}: env written (${Object.keys(a.vars(u)).length} variables, ${Object.keys(a.secrets).length} secrets)`);
  }
} else if (cmd === "deploy" || cmd === "roll") {
  const [sha, ...names] = rest;
  const full = sha === "HEAD" ? headSha() : sha;
  if (!/^[0-9a-f]{40}$/.test(full)) throw new Error(`${cmd} needs a full 40-char sha or HEAD`);
  if (cmd === "roll") await roll(full, pick(names));
  else
    for (const a of pick(names)) {
      await update(a, { commit: full });
      console.log(`${a.name}: deploying ${full.slice(0, 7)}`);
    }
} else if (cmd === "power") {
  const [state, ...names] = rest;
  for (const a of pick(names)) {
    await power(a.name, state === "on");
    console.log(`${a.name}: powered ${state}`);
  }
} else {
  console.log("usage: node scripts/aiven.ts status | create <app…|all> | env <app…|all> | deploy <sha|HEAD> <app…|all> | roll <sha|HEAD> <app…> | power <on|off> <app…>");
}
