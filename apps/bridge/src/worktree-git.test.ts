/**
 * Worktree threads: request checks, names, and the base commit read from real
 * temporary repositories (an "origin" that is a local bare repository, so no
 * network).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputError } from "./backend";
import {
  folderComponent,
  gitEnv,
  parseWorktreeRequest,
  resolveBase,
  runGit,
  validBaseRef,
  worktreeBranch,
  worktreeDirectory,
  complaint,
  type Git,
} from "./worktree-git";

describe("worktree requests", () => {
  test("base refs: branches, tags and commits; never options or shell text", () => {
    for (const ok of ["main", "release/1.2", "v2.0.1", "a1b2c3d", "feature_x-y", "origin/main"]) {
      expect(validBaseRef(ok)).toBe(true);
    }
    for (const bad of [
      "-c",
      "--upload-pack=touch /tmp/x",
      "main..evil",
      "a//b",
      "main/",
      "main.",
      "x.lock",
      "main;rm -rf ~",
      "$(id)",
      "`id`",
      "main@{1}",
      "a b",
      "~1",
      "HEAD^",
      "",
      "x".repeat(201),
    ]) {
      expect(validBaseRef(bad)).toBe(false);
    }
  });

  test("parses the worktree object strictly", () => {
    expect(parseWorktreeRequest({})).toEqual({ baseRef: null, fromOrigin: false, name: null });
    expect(
      parseWorktreeRequest({ base_ref: " main ", from_origin: true, name: "Nightly" }),
    ).toEqual({ baseRef: "main", fromOrigin: true, name: "Nightly" });
    expect(parseWorktreeRequest({ base_ref: null, name: "  " })).toEqual({
      baseRef: null,
      fromOrigin: false,
      name: null,
    });
    for (const bad of [
      undefined,
      null,
      [],
      "main",
      { base_ref: "--orphan" },
      { base_ref: 5 },
      { from_origin: "yes" },
      { name: 3 },
    ]) {
      expect(() => parseWorktreeRequest(bad)).toThrow(InputError);
    }
  });

  test("a unique branch and Atur Terminal's default folder per run", () => {
    const at = new Date(Date.UTC(2026, 11, 24, 9, 5));
    expect(worktreeBranch("Nightly: deps & audit!", at, "ab12")).toBe(
      "atur-auto-nightly-deps-audit-20261224-0905-ab12",
    );
    expect(worktreeBranch(null, at, "0000")).toBe("atur-auto-run-20261224-0905-0000");
    expect(worktreeBranch("x".repeat(80), at, "ffff")).toBe(
      `atur-auto-${"x".repeat(30)}-20261224-0905-ffff`,
    );
    expect(worktreeDirectory("My App", "atur-auto-run-1", "/home/me")).toBe(
      "/home/me/.atur-terminal/worktrees/My-App/atur-auto-run-1",
    );
    expect(folderComponent("..", "project")).toBe("project");
    expect(folderComponent("a/b c", "x")).toBe("a-b-c");
  });

  test("git never sees the bridge's secrets and never prompts", () => {
    const env = gitEnv({
      PATH: "/bin",
      ATUR_CONNECT_TOKEN: "atb_secret",
      BRIDGE_TOKEN: "t",
      HOME: "/home/me",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/me",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "false",
      SSH_ASKPASS: "/usr/bin/false",
      SSH_ASKPASS_REQUIRE: "never",
      GCM_INTERACTIVE: "never",
      GIT_HTTP_LOW_SPEED_LIMIT: "1000",
      GIT_HTTP_LOW_SPEED_TIME: "5",
    });
    // The user's own ssh command is never replaced.
    expect(gitEnv({ GIT_SSH_COMMAND: "my-ssh" }).GIT_SSH_COMMAND).toBe("my-ssh");
  });
});

describe("base commit from real repositories", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "atur-wt-")));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const upstream = join(root, "upstream");

  async function git(cwd: string, ...args: string[]): Promise<string> {
    const r = await runGit(cwd, ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }
  const head = (cwd: string, ref: string) => git(cwd, "rev-parse", ref);

  test("default branch, not the checked-out one; from_origin fetches first", async () => {
    await git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
    await git(root, "clone", "--quiet", origin, upstream);
    await git(upstream, "commit", "--quiet", "--allow-empty", "-m", "one");
    await git(upstream, "push", "--quiet", "origin", "HEAD:main");
    await git(root, "clone", "--quiet", origin, repo);
    const first = await head(repo, "HEAD");
    // The checkout sits on another branch with its own commit.
    await git(repo, "switch", "--quiet", "-c", "wip");
    await git(repo, "commit", "--quiet", "--allow-empty", "-m", "wip");
    await git(repo, "tag", "v1", first);

    expect(await resolveBase(runGit, repo, { baseRef: null, fromOrigin: false })).toEqual({
      base: "main",
      commit: first,
    });
    expect(await resolveBase(runGit, repo, { baseRef: "v1", fromOrigin: false })).toEqual({
      base: "v1",
      commit: first,
    });
    await expect(resolveBase(runGit, repo, { baseRef: "nope", fromOrigin: false })).rejects.toThrow(
      InputError,
    );

    // origin moves on; only from_origin sees it.
    await git(upstream, "commit", "--quiet", "--allow-empty", "-m", "two");
    await git(upstream, "push", "--quiet", "origin", "HEAD:main");
    const second = await head(upstream, "HEAD");
    expect((await resolveBase(runGit, repo, { baseRef: null, fromOrigin: false })).commit).toBe(
      first,
    );
    expect(await resolveBase(runGit, repo, { baseRef: null, fromOrigin: true })).toEqual({
      base: "origin/main",
      commit: second,
    });
    expect(await resolveBase(runGit, repo, { baseRef: "origin/main", fromOrigin: true })).toEqual({
      base: "origin/main",
      commit: second,
    });
    // The local main branch was not touched.
    expect(await head(repo, "refs/heads/main")).toBe(first);
    await expect(resolveBase(runGit, repo, { baseRef: "gone", fromOrigin: true })).rejects.toThrow(
      /git fetch origin gone failed/,
    );
  });

  test("8 runs at once on one repository: one fetch at a time, all of them start", async () => {
    // Several branches on origin.
    for (const b of ["b1", "b2", "b3", "b4", "b5", "b6", "b7"]) {
      await git(upstream, "push", "--quiet", "origin", `HEAD:refs/heads/${b}`);
    }
    const tip = await head(upstream, "HEAD");
    const fetches: string[][] = [];
    const counting: Git = async (cwd, args, t) => {
      if (args[0] === "fetch") fetches.push(args.slice(5));
      return runGit(cwd, args, t);
    };
    const same = await Promise.all(
      Array.from({ length: 8 }, () =>
        resolveBase(counting, repo, { baseRef: "main", fromOrigin: true }),
      ),
    );
    expect(same.every((r) => r.commit === tip && r.base === "origin/main")).toBe(true);
    // Runs that asked together share one fetch.
    expect(fetches.length).toBeLessThanOrEqual(2);
    fetches.length = 0;
    const refs = ["main", "b1", "b2", "b3", "b4", "b5", "b6", "b7"];
    const many = await Promise.all(
      refs.map((b) => resolveBase(counting, repo, { baseRef: b, fromOrigin: true })),
    );
    expect(many.map((r) => r.base)).toEqual(refs.map((b) => `origin/${b}`));
    expect(many.every((r) => r.commit === tip)).toBe(true);
    // Batched: far fewer fetches than runs, never two at once.
    expect(fetches.length).toBeLessThanOrEqual(3);
  });

  test("a bad branch in a batch fails alone", async () => {
    const [good, bad] = await Promise.allSettled([
      resolveBase(runGit, repo, { baseRef: "b1", fromOrigin: true }),
      resolveBase(runGit, repo, { baseRef: "nope-branch", fromOrigin: true }),
    ]);
    expect(good.status).toBe("fulfilled");
    expect(bad.status).toBe("rejected");
  });

  test("retries once when the user's own git holds the ref lock", async () => {
    await git(upstream, "commit", "--quiet", "--allow-empty", "-m", "three");
    await git(upstream, "push", "--quiet", "origin", "HEAD:refs/heads/locked");
    const lock = join(repo, ".git", "refs", "remotes", "origin", "locked.lock");
    await Bun.write(lock, "");
    setTimeout(() => rmSync(lock, { force: true }), 150);
    expect((await resolveBase(runGit, repo, { baseRef: "locked", fromOrigin: true })).commit).toBe(
      await head(upstream, "HEAD"),
    );
  });

  test("a time limit holds even when a helper keeps git's output open", async () => {
    const began = Date.now();
    const r = await runGit(repo, ["-c", "alias.hang=!(sleep 30 &) ; sleep 30", "hang"], 400);
    expect(r.code).toBe(124);
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(complaint(r)).toMatch(/^fatal: git -c took longer than 400 ms/);
  });

  test("git's fatal line is the reason; the user's core.sshCommand is used", async () => {
    expect(
      complaint({
        code: 128,
        stdout: "",
        stderr: "hint: x\nfatal: couldn't find remote ref nope\nerror: later\n",
      }),
    ).toBe("fatal: couldn't find remote ref nope");
    const marker = join(root, "own-ssh-ran");
    const script = join(root, "own-ssh.sh");
    await Bun.write(script, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    await git(root, "init", "--quiet", join(root, "sshrepo"));
    const sshrepo = join(root, "sshrepo");
    await git(sshrepo, "config", "core.sshCommand", `sh ${script}`);
    await git(sshrepo, "remote", "add", "origin", "ssh://git@example.invalid/x.git");
    await runGit(sshrepo, ["ls-remote", "origin"], 5_000);
    expect(await Bun.file(marker).exists()).toBe(true);
  });

  test("refuses folders that are not repositories and bad refs before running git", async () => {
    await expect(resolveBase(runGit, root, { baseRef: null, fromOrigin: false })).rejects.toThrow(
      /not a Git repository/,
    );
    const calls: string[][] = [];
    const fake: Git = async (_cwd, args) => {
      calls.push(args);
      return { code: 0, stdout: "true\n", stderr: "" };
    };
    await expect(resolveBase(fake, repo, { baseRef: "--evil", fromOrigin: false })).rejects.toThrow(
      InputError,
    );
    // Only the repository check ran; the bad ref never reached git.
    expect(calls).toEqual([["rev-parse", "--is-inside-work-tree"]]);
  });

  test("a repository with no origin and no main/master asks for base_ref", async () => {
    const lone = join(root, "lone");
    await git(root, "init", "--quiet", "--initial-branch=trunk", lone);
    await git(lone, "commit", "--quiet", "--allow-empty", "-m", "x");
    const r = await runGit(lone, ["config", "--get", "init.defaultBranch"]);
    if (r.stdout.trim() === "trunk") return; // this machine's git default names it
    await expect(resolveBase(runGit, lone, { baseRef: null, fromOrigin: false })).rejects.toThrow(
      /set base_ref/,
    );
    await expect(resolveBase(runGit, lone, { baseRef: null, fromOrigin: true })).rejects.toThrow(
      /needs a remote named origin/,
    );
  });
});
