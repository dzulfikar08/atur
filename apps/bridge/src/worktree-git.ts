/**
 * Threads in a new Git worktree (`POST /threads/worktree`, automations that
 * run in a fresh worktree each time): the request's `worktree` options, the
 * base commit, and the branch and folder names.
 *
 * The bridge always runs on the Atur Terminal server's machine, so it reads
 * the repository with `git` itself for what the protocol has no request for
 * (fetching, the default branch). Git always gets an argument array, never a
 * shell line, and every ref from a request passes `validBaseRef` first, so
 * none can be read as an option.
 */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { InputError } from "./backend";

/** What the caller asked for; checked by `parseWorktreeRequest`. */
export interface WorktreeRequest {
  /** Branch, tag or commit; null = the repository's default branch. */
  baseRef: string | null;
  /** Fetch from `origin` first and branch from its version of the branch. */
  fromOrigin: boolean;
  /** Names the branch (an automation's name); null = `run`. */
  name: string | null;
}

/** The worktree a thread was started in, as `/threads/worktree` answers it. */
export interface WorktreeJson {
  branch: string;
  directory: string;
  /** The worktree's Atur Terminal project. */
  project: string;
  /** The ref it branched from, as shown to people (`origin/main`, `v2.1`). */
  base: string;
  /** The commit it branched from. */
  commit: string;
}

const BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/**
 * A ref a worktree may branch from: starts with a letter or digit (so never an
 * option), only `A-Za-z0-9._/-`, and none of `..`, `//`, a trailing `/` or
 * `.`, or `.lock`. The same rule as Atur Cloud's (services/automations.ts).
 */
export function validBaseRef(ref: string): boolean {
  return (
    BASE_REF.test(ref) &&
    !ref.includes("..") &&
    !ref.includes("//") &&
    !ref.endsWith("/") &&
    !ref.endsWith(".") &&
    !ref.endsWith(".lock")
  );
}

/** The body's `worktree` object; InputError when it is missing or wrong. */
export function parseWorktreeRequest(value: unknown): WorktreeRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InputError("worktree must be {base_ref?, from_origin?, name?}");
  }
  const { base_ref, from_origin, name } = value as Record<string, unknown>;
  let baseRef: string | null = null;
  if (base_ref !== undefined && base_ref !== null && base_ref !== "") {
    if (typeof base_ref !== "string" || !validBaseRef(base_ref.trim())) {
      throw new InputError("worktree.base_ref is not a valid Git ref name");
    }
    baseRef = base_ref.trim();
  }
  if (from_origin !== undefined && typeof from_origin !== "boolean") {
    throw new InputError("worktree.from_origin must be true or false");
  }
  if (name !== undefined && name !== null && typeof name !== "string") {
    throw new InputError("worktree.name must be a string");
  }
  return {
    baseRef,
    fromOrigin: from_origin === true,
    name: typeof name === "string" && name.trim() !== "" ? name.slice(0, 200) : null,
  };
}

// ── git ──────────────────────────────────────────────────────────────────

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `git <args>` in `cwd`. Tests replace it. */
export type Git = (cwd: string, args: string[], timeoutMs?: number) => Promise<GitResult>;

/** Git's environment: no prompts or password windows, and none of the bridge's own secrets. */
export function gitEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith("ATUR_") || key.startsWith("BRIDGE_") || key.startsWith("HERDR_BRIDGE")) {
      continue;
    }
    out[key] = value;
  }
  out.GIT_TERMINAL_PROMPT = "0";
  // No password program on the user's screen: git's and ssh's askpass fail at
  // once, and Git Credential Manager never opens a window.
  out.GIT_ASKPASS = "false";
  out.SSH_ASKPASS = "/usr/bin/false";
  out.SSH_ASKPASS_REQUIRE = "never";
  out.GCM_INTERACTIVE = "never";
  // http(s) remotes: give up when the transfer stalls (5 s under 1 KB/s).
  out.GIT_HTTP_LOW_SPEED_LIMIT = "1000";
  out.GIT_HTTP_LOW_SPEED_TIME = "5";
  return out;
}

/** ssh for network commands when the user set none: batch mode, 5 s to connect; ~/.ssh/config still applies. */
export const BATCH_SSH = "ssh -o BatchMode=yes -o ConnectTimeout=5";

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 1024 * 1024;
const NETWORK = new Set(["fetch", "ls-remote"]);

/** Runs git in its own process group, so a time limit also ends its helpers (git-remote-http, ssh). */
function spawnGit(
  cwd: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (r: GitResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) {
      resolve({ code: 127, stdout: "", stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    // The limit holds even when a helper keeps the pipes open: answer now, kill the group.
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      finish({
        code: 124,
        stdout,
        stderr: `fatal: git ${args[0]} took longer than ${timeoutMs} ms`,
      });
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString();
    });
    child.on("error", (e) => finish({ code: 127, stdout, stderr: e.message }));
    child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
}

export const runGit: Git = async (cwd, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) => {
  const deadline = Date.now() + timeoutMs;
  const env = gitEnv(process.env);
  if (
    NETWORK.has(args[0] ?? "") &&
    env.GIT_SSH_COMMAND === undefined &&
    env.GIT_SSH === undefined
  ) {
    // Only when the user has no ssh command of their own (core.sshCommand wins otherwise).
    const own = await spawnGit(cwd, ["config", "--get", "core.sshCommand"], env, 2_000);
    if (own.code !== 0 || own.stdout.trim() === "") env.GIT_SSH_COMMAND = BATCH_SSH;
  }
  return spawnGit(cwd, args, env, Math.max(1, deadline - Date.now()));
};

/** Git's reason: its first `fatal:` line, else the last line it wrote. */
export function complaint(r: GitResult): string {
  const lines = r.stderr
    .trim()
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines.find((l) => l.startsWith("fatal:")) ?? lines.at(-1) ?? "";
  return line.slice(0, 300) || `exit ${r.code}`;
}

/** How long a fetch may take: the relay gives up on a request after 14 s. */
export const FETCH_TIMEOUT_MS = 8_000;

export interface ResolvedBase {
  /** As shown to people: `origin/main`, `main`, `v2.1`, `a1b2c3d`. */
  base: string;
  /** The full commit hash. */
  commit: string;
}

async function commitOf(git: Git, repo: string, ref: string): Promise<string | null> {
  const r = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const sha = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

const hasRef = async (git: Git, repo: string, ref: string) =>
  (await git(repo, ["show-ref", "--verify", "--quiet", ref])).code === 0;

/** origin's HEAD branch as the last fetch recorded it (`refs/remotes/origin/HEAD`). */
async function recordedOriginHead(git: Git, repo: string): Promise<string | null> {
  const r = await git(repo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const name = r.stdout.trim();
  if (r.code !== 0 || !name.startsWith("origin/")) return null;
  const branch = name.slice("origin/".length);
  return validBaseRef(branch) ? branch : null;
}

/**
 * The repository's default branch without the network: origin's HEAD branch,
 * else `init.defaultBranch`, `main` or `master` when such a local branch
 * exists. Never the branch that happens to be checked out.
 */
async function localDefaultBranch(git: Git, repo: string): Promise<ResolvedBase> {
  const origin = await recordedOriginHead(git, repo);
  if (origin) {
    // The local branch of that name, else origin's copy of it.
    for (const ref of [origin, `origin/${origin}`]) {
      const full = ref === origin ? `refs/heads/${ref}` : `refs/remotes/${ref}`;
      if (!(await hasRef(git, repo, full))) continue;
      const commit = await commitOf(git, repo, full);
      if (commit) return { base: ref, commit };
    }
  }
  const configured = (await git(repo, ["config", "--get", "init.defaultBranch"])).stdout.trim();
  const candidates = [configured, "main", "master"].filter((b) => b !== "" && validBaseRef(b));
  for (const branch of candidates) {
    if (!(await hasRef(git, repo, `refs/heads/${branch}`))) continue;
    const commit = await commitOf(git, repo, `refs/heads/${branch}`);
    if (commit) return { base: branch, commit };
  }
  throw new InputError("can't tell this repository's default branch; set base_ref");
}

/** origin's default branch, asked of origin itself (it may have changed since the last fetch). */
async function remoteDefaultBranch(git: Git, repo: string, deadline: number): Promise<string> {
  const r = await git(
    repo,
    ["ls-remote", "--symref", "origin", "HEAD"],
    Math.max(1, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now())),
  );
  if (r.code === 0) {
    for (const line of r.stdout.split("\n")) {
      const m = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
      if (m?.[1] && validBaseRef(m[1])) return m[1];
    }
  }
  const recorded = await recordedOriginHead(git, repo);
  if (recorded) return recorded;
  throw new Error(`can't read origin's default branch: ${complaint(r)}`);
}

// ── fetches, one at a time per repository ────────────────────────────────

/**
 * A fetch of a branch that started at most this long before a run asked for
 * it (or later, including one still running) counts as that run's fetch:
 * origin's branch is then at most this much older than "now" for the run.
 */
export const REUSE_FETCH_MS = 5_000;
/** Below this much time left a fetch is not started for a run. */
const MIN_FETCH_MS = 500;

interface Waiter {
  branch: string;
  asked: number;
  deadline: number;
  resolve: (commit: string) => void;
  reject: (e: unknown) => void;
}

interface RepoFetches {
  running: boolean;
  queue: Waiter[];
  /** The latest fetch of each branch: when it started and its commit. */
  fetched: Map<string, { startedAt: number; done: Promise<string> }>;
}

/** Keyed by the repository's common git dir, so its worktrees share one queue. */
const repos = new Map<string, RepoFetches>();

const LOCKED = /cannot lock ref|unable to create '[^']*\.lock'|\.lock': file exists/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `p`, or a rejection once `deadline` passes. */
function until<T>(p: Promise<T>, deadline: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${what} did not finish in time`)),
      Math.max(0, deadline - Date.now()),
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The common git dir of `repo` (shared by all its worktrees). */
export async function repositoryKey(git: Git, repo: string): Promise<string> {
  const r = await git(repo, ["rev-parse", "--git-common-dir"]);
  if (r.code !== 0) throw new Error(`can't read the repository: ${complaint(r)}`);
  const dir = resolvePath(repo, r.stdout.trim());
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * Fetches `branches` from origin in one `git fetch` (one at a time per
 * repository, so runs never race for the same ref lock), retrying once when
 * something outside the bridge (the user's own git) holds a lock. A batch
 * that fails is split, so one bad branch does not fail the others.
 */
async function fetchBranches(
  git: Git,
  repo: string,
  branches: string[],
  by: number,
): Promise<Map<string, string | Error>> {
  const out = new Map<string, string | Error>();
  const attempt = async (names: string[]) => {
    const args = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin"];
    for (const b of names) args.push(`+refs/heads/${b}:refs/remotes/origin/${b}`);
    const left = () => Math.max(1, Math.min(FETCH_TIMEOUT_MS, by - Date.now()));
    let r = await git(repo, args, left());
    if (r.code !== 0 && LOCKED.test(r.stderr) && by - Date.now() > 300 + MIN_FETCH_MS) {
      await sleep(300);
      r = await git(repo, args, left());
    }
    return r;
  };
  const read = async (names: string[]) => {
    for (const b of names) {
      const commit = await commitOf(git, repo, `refs/remotes/origin/${b}`);
      out.set(b, commit ?? new Error(`origin/${b} is not a commit after the fetch`));
    }
  };
  const r = await attempt(branches);
  if (r.code === 0) {
    await read(branches);
    return out;
  }
  if (branches.length === 1 || r.code === 124) {
    const err = new Error(`git fetch origin ${branches.join(" ")} failed: ${complaint(r)}`);
    for (const b of branches) out.set(b, err);
    return out;
  }
  for (const b of branches) {
    if (by - Date.now() < MIN_FETCH_MS) {
      out.set(b, new Error(`git fetch origin ${b} did not finish in time`));
      continue;
    }
    const one = await attempt([b]);
    if (one.code === 0) await read([b]);
    else out.set(b, new Error(`git fetch origin ${b} failed: ${complaint(one)}`));
  }
  return out;
}

async function pump(git: Git, repo: string, state: RepoFetches): Promise<void> {
  if (state.running) return;
  state.running = true;
  try {
    while (state.queue.length > 0) {
      const now = Date.now();
      const batch = state.queue.splice(0);
      const pending: Waiter[] = [];
      for (const w of batch) {
        // A fetch that ran while this one waited may already do.
        const prior = state.fetched.get(w.branch);
        if (prior && prior.startedAt >= w.asked - REUSE_FETCH_MS) {
          prior.done.then(w.resolve, w.reject);
        } else if (w.deadline - now < MIN_FETCH_MS) {
          w.reject(new Error(`git fetch origin ${w.branch} did not start in time`));
        } else {
          pending.push(w);
        }
      }
      if (pending.length === 0) continue;
      const branches = [...new Set(pending.map((w) => w.branch))];
      const by = Math.max(...pending.map((w) => w.deadline));
      const results = fetchBranches(git, repo, branches, by);
      for (const b of branches) {
        const done = results.then((m) => {
          const v = m.get(b) ?? new Error(`git fetch origin ${b} failed`);
          if (v instanceof Error) throw v;
          return v;
        });
        done.catch(() => {});
        state.fetched.set(b, { startedAt: now, done });
      }
      for (const w of pending) state.fetched.get(w.branch)!.done.then(w.resolve, w.reject);
      await results.catch(() => {});
      for (const [b, f] of state.fetched) {
        if (Date.now() - f.startedAt > 60_000) state.fetched.delete(b);
      }
    }
  } finally {
    state.running = false;
  }
}

/** origin's commit of `branch` after a fetch that is fresh for this run (see REUSE_FETCH_MS). */
export async function fetchOrigin(
  git: Git,
  repo: string,
  branch: string,
  deadline: number,
): Promise<string> {
  const asked = Date.now();
  const key = await repositoryKey(git, repo);
  let state = repos.get(key);
  if (!state) {
    state = { running: false, queue: [], fetched: new Map() };
    repos.set(key, state);
  }
  const prior = state.fetched.get(branch);
  const commit =
    prior && prior.startedAt >= asked - REUSE_FETCH_MS
      ? prior.done
      : new Promise<string>((resolve, reject) => {
          state.queue.push({ branch, asked, deadline, resolve, reject });
          void pump(git, repo, state);
        });
  return until(commit, deadline, `git fetch origin ${branch}`);
}

/**
 * The commit a new worktree starts at. `fromOrigin` fetches the branch from
 * `origin` first and uses origin's version; otherwise refs are read locally.
 * Nothing starts after `deadline`. Bad refs are InputError (400), git
 * failures Error (502).
 */
export async function resolveBase(
  git: Git,
  repo: string,
  req: Pick<WorktreeRequest, "baseRef" | "fromOrigin">,
  deadline = Date.now() + FETCH_TIMEOUT_MS + 2_000,
): Promise<ResolvedBase> {
  const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new InputError(`the project's folder is not a Git repository: ${repo}`);
  }
  if (!req.fromOrigin) {
    if (req.baseRef === null) return localDefaultBranch(git, repo);
    if (!validBaseRef(req.baseRef)) throw new InputError("base_ref is not a valid Git ref name");
    const commit = await commitOf(git, repo, req.baseRef);
    if (!commit) throw new InputError(`base_ref ${req.baseRef} does not name a commit here`);
    return { base: req.baseRef, commit };
  }
  if ((await git(repo, ["remote", "get-url", "origin"])).code !== 0) {
    throw new InputError("from_origin needs a remote named origin");
  }
  let branch = req.baseRef;
  if (branch?.startsWith("origin/")) branch = branch.slice("origin/".length);
  if (branch === null) branch = await remoteDefaultBranch(git, repo, deadline);
  if (!validBaseRef(branch)) throw new InputError("base_ref is not a valid Git ref name");
  const commit = await fetchOrigin(git, repo, branch, deadline);
  return { base: `origin/${branch}`, commit };
}

// ── names ────────────────────────────────────────────────────────────────

/** Lowercase letters, digits and single dashes, at most `max` long. */
function slug(text: string, max: number): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A branch of its own for each run: `atur-auto-<name>-<YYYYMMDD-HHMM UTC>-<4 hex>`.
 * `random` is 4 hex digits (a fresh one per try).
 */
export function worktreeBranch(name: string | null, now: Date, random: string): string {
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `atur-auto-${slug(name ?? "", 30) || "run"}-${stamp}-${random}`;
}

/** A folder-name part as Atur Terminal makes it (`sanitized_component`). */
export function folderComponent(value: string, fallback: string): string {
  const cleaned = [...value]
    .map((c) => (/[\p{L}\p{N}._-]/u.test(c) ? c : "-"))
    .join("")
    .split("-")
    .filter((part) => part !== "")
    .join("-");
  return cleaned === "" || cleaned === "." || cleaned === ".." ? fallback : cleaned;
}

/**
 * Where Atur Terminal puts a worktree by default (Settings → Worktrees left
 * as is): `~/.atur-terminal/worktrees/<project name>/<branch>`.
 */
export function worktreeDirectory(projectName: string, branch: string, home = homedir()): string {
  return join(
    home,
    ".atur-terminal",
    "worktrees",
    folderComponent(projectName, "project"),
    folderComponent(branch, "name"),
  );
}

export function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(2));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
