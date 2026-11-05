// Runs the PreToolUse hook as Claude Code does, against a scratch repository whose only remote is a local folder, so no
// PR lookup and no real branch is involved. Reads the live telemetry database as the read-only reader user. The
// socket tests also read the real platform repository and its PRs, without writing to either.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = join(import.meta.dir, "../..");
const HOOK = join(SOURCE, "dot_claude/hooks/executable_pr-owner.ts");
const PR_OWNER = join(SOURCE, "dot_local/bin/executable_pr-owner");
const REAL_HOME = process.env.HOME!;
const PLATFORM = join(REAL_HOME, "Developer/Greenway/platform");
const THREAD = "zz-pr-owner-test-thread";
const LAUNCHER = "zz-pr-owner-test-launcher";
// A real delegation tree in the telemetry database: a thread and two review tasks it delegated.
const PARENT = "4306cfb7-aebd-478f-aacc-d65cc084aa23";
const CHILD = "thread:delegated-task:command%3Amcp%3Aeb9d7083-ae23-4e6d-9196-c24a81368f59%3Adelegate-task%3A31784294-cfc9-43f5-8444-011d92f0481b";
const SIBLING = "thread:delegated-task:command%3Amcp%3Aeb9d7083-ae23-4e6d-9196-c24a81368f59%3Adelegate-task%3A1c237082-a035-46fd-aab3-3e0fc33fc713";

const root = mkdtempSync(join(tmpdir(), "pr-owner-test-"));
const free = join(root, "free");
const owned = join(root, "owned");
const delegated = join(root, "delegated");
const terminal = join(root, "terminal");
const inherited = join(root, "inherited");
const boxed = join(root, "boxed");
// The hook runs ~/.local/bin/pr-owner, so callers get a scratch HOME whose pr-owner is this source's.
const home = join(root, "home");
// Runtime dirs with no pr-owner socket, where the CLI computes for itself, and with this source's server.
const unserved = join(root, "unserved");
const served = join(root, "served");
let squatter: Bun.Subprocess;
let child: Bun.Subprocess;
let main: Bun.Subprocess;
let server: Bun.Subprocess;

beforeAll(() => {
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
  git("init", "-q", "-b", "zz-free", free);
  git("-C", free, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", free, "worktree", "add", "-q", "-b", "zz-owned", owned);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-delegated", delegated);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-terminal", terminal);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-inherited", inherited);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-boxed", boxed);
  git("-C", free, "remote", "add", "origin", join(root, "origin.git"));
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  symlinkSync(PR_OWNER, join(home, ".local/bin/pr-owner"));
  mkdirSync(join(home, ".config/agent-telemetry"), { recursive: true });
  symlinkSync(join(REAL_HOME, ".config/agent-telemetry/clickhouse-reader.env"), join(home, ".config/agent-telemetry/clickhouse-reader.env"));
  mkdirSync(unserved);
  mkdirSync(served);
  server = Bun.spawn([PR_OWNER, "serve", "--socket", join(served, "pr-owner.sock")], { stderr: "inherit" });
  squatter = Bun.spawn(["sleep", "600"], { cwd: owned, env: { ...process.env, T3CODE_THREAD_ID: THREAD } });
  child = Bun.spawn(["sleep", "600"], { cwd: delegated, env: { ...process.env, T3CODE_THREAD_ID: CHILD } });
  main = Bun.spawn(["sleep", "600"], { cwd: free, env: { ...process.env, T3CODE_THREAD_ID: THREAD } });
});

afterAll(async () => {
  squatter.kill();
  child.kill();
  main.kill();
  server.kill();
  await server.exited;
  rmSync(root, { recursive: true, force: true });
});

// The caller's PATH, without ~/.local/bin, as in a sandbox that does not mount it.
const PATH = process.env.PATH!.split(":").filter((dir) => dir !== join(REAL_HOME, ".local/bin")).join(":");

const callerEnv = (options: { claudePid?: number; thread?: string; runtime?: string } = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, PATH, XDG_RUNTIME_DIR: options.runtime ?? unserved };
  delete env.CLAUDE_PID;
  delete env.T3CODE_THREAD_ID;
  if (options.claudePid) env.CLAUDE_PID = String(options.claudePid);
  if (options.thread) env.T3CODE_THREAD_ID = options.thread;
  return env;
};

const hook = (command: string, options: { cwd?: string; claudePid?: number; thread?: string } = {}) => {
  const cwd = options.cwd ?? owned;
  const input = { session_id: "zz-pr-owner-test-session", cwd, tool_name: "Bash", tool_input: { command } };
  const run = Bun.spawnSync([HOOK], { stdin: Buffer.from(JSON.stringify(input)), env: callerEnv(options), cwd });
  expect(run.exitCode).toBe(0);
  const out = run.stdout.toString();
  return out === "" ? null : JSON.parse(out).hookSpecificOutput;
};

const prOwner = (args: string[], cwd: string, env: Record<string, string | undefined> = callerEnv()) => {
  const run = Bun.spawnSync([PR_OWNER, ...args], { env, cwd });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
};

const sha = (dir: string) => Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"]).stdout.toString().trim();

test("asks before a commit in a worktree where another thread's process runs", () => {
  const output = hook("git commit -m test");
  expect(output.permissionDecision).toBe("ask");
  expect(output.permissionDecisionReason).toContain(`t3-thread://v1/${THREAD}`);
  expect(output.permissionDecisionReason).toContain(`${squatter.pid} sleep`);
});

test("runs pr-owner by its path, with no pr-owner on PATH", () => {
  expect(Bun.which("pr-owner", { PATH })).toBeNull();
  expect(hook("git commit -m test")?.permissionDecisionReason).toContain(`t3-thread://v1/${THREAD}`);
});

test("finds the worktree of git -C and of a cd before the command", () => {
  expect(hook(`git -C ${owned} rebase zz-free`, { cwd: free })?.permissionDecision).toBe("ask");
  expect(hook(`cd ${owned} && git push origin`, { cwd: free })?.permissionDecision).toBe("ask");
});

test("finds git after keywords, wrappers, assignments and substitutions", () => {
  for (const command of [
    'GIT_SEQUENCE_EDITOR="sed -i -e s/pick/edit/" git rebase -i HEAD~2',
    "for c in a b; do git cherry-pick $c; done",
    "if git push; then echo ok; fi",
    "time git rebase zz-free",
    "out=$(git rebase --continue)",
    "timeout 60 git -c core.pager=cat push",
    "cat > /tmp/msg <<'EOF'\nThe replica's rows stay.\nEOF\ngit commit -q -F /tmp/msg",
    "bash -c 'git rebase --continue'",
  ])
    expect(hook(command)?.permissionDecision, command).toBe("ask");
});

test("checks the branch a push names, not the checkout it runs in", () => {
  expect(hook("git push origin HEAD:zz-owned", { cwd: free })?.permissionDecision).toBe("ask");
  expect(hook("git push -f origin +refs/heads/zz-owned", { cwd: free })?.permissionDecision).toBe("ask");
  expect(hook("git push origin HEAD:zz-free", { cwd: owned })).toBeNull();
});

test("stays silent for git commands that do not rewrite or publish", () => {
  expect(hook("git status && git log --oneline -3 && git diff")).toBeNull();
  expect(hook("git commit-graph write")).toBeNull();
  expect(hook('grep -n "git push" notes.md')).toBeNull();
});

test("leaves out processes in the repository's main checkout", () => {
  expect(hook("git commit -m test", { cwd: free })).toBeNull();
});

test("finds no PR behind a remote that is a local folder", () => {
  expect(hook("git push origin HEAD", { cwd: free })).toBeNull();
});

test("stays silent for a folder the same command creates", () => {
  for (const command of [
    `mkdir ${root}/new && cd ${root}/new && git init -q && git commit -q --allow-empty -m a`,
    "T=$(mktemp -d); cd $T && git init -q r && cd r && git commit -q --allow-empty -m a",
    'R="$(mktemp -d)"; git -C $R/main commit -q --allow-empty -m a',
  ])
    expect(hook(command, { cwd: free }), command).toBeNull();
});

test("checks the checkout or branch a variable set in the same command names", () => {
  expect(hook(`W=${owned}; cd $W && git commit -m test`, { cwd: free })?.permissionDecision).toBe("ask");
  expect(hook("B=zz-owned; git push origin HEAD:$B 2>&1 | tail -1", { cwd: free })?.permissionDecision).toBe("ask");
});

test("reads a heredoc as commands only when the same call runs it", () => {
  const script = `cat > ${root}/script.sh <<'EOF'\ngit commit -m test\nEOF`;
  expect(hook(script)).toBeNull();
  expect(hook(`${script}\nbash ${root}/script.sh`)?.permissionDecision).toBe("ask");
  expect(hook("bash <<'EOF'\ngit commit -m test\nEOF")?.permissionDecision).toBe("ask");
});

test("leaves out processes in the caller's own process tree", () => {
  expect(hook("git commit -m test", { claudePid: process.pid })).toBeNull();
});

test("leaves out the threads in the caller's delegation tree", () => {
  expect(hook("git commit -m test", { cwd: delegated })?.permissionDecisionReason).toContain(`t3-thread://v1/${CHILD}`);
  expect(hook("git commit -m test", { cwd: delegated, thread: PARENT })).toBeNull();
  expect(hook("git commit -m test", { cwd: delegated, thread: SIBLING })).toBeNull();
});

test("asks and says so when the check fails or cannot tell the checkout or branch", () => {
  for (const command of [`git -C ${root} commit -m test`, 'git -C "$1" commit -m test', "git push origin HEAD:$BRANCH"]) {
    const output = hook(command, { cwd: free });
    expect(output?.permissionDecision, command).toBe("ask");
    expect(output.permissionDecisionReason, command).toContain("check failed");
  }
});

test("prints usage for --help", () => {
  const help = prOwner(["--help"], free);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toStartWith("Usage: pr-owner ");
});

test("resolves a relative checkout path against the current directory", () => {
  const relative = prOwner(["./owned"], root);
  expect(relative.stderr).toBe("");
  expect(relative.stdout).toContain(`t3-thread://v1/${THREAD}`);
});

test("counts a terminal's shell only while it runs a command, and a script always", async () => {
  const shell = Bun.spawn(["zsh", "-f"], { cwd: terminal, env: callerEnv(), stdin: "pipe" });
  const script = Bun.spawn(["bash", "-c", "read -r _"], { cwd: terminal, env: callerEnv(), stdin: "pipe" });
  try {
    expect(prOwner([terminal], free).stdout).toBe(`No T3 thread: process ${script.pid} bash; live now\n`);
    shell.stdin.write("cat\n");
    shell.stdin.flush();
    while (readFileSync(`/proc/${shell.pid}/task/${shell.pid}/children`, "utf8") === "") await Bun.sleep(10);
    expect(prOwner([terminal], free).stdout).toContain(`${shell.pid} zsh`);
  } finally {
    shell.stdin.end();
    script.stdin.end();
    await Promise.all([shell.exited, script.exited]);
  }
});

test("gives a process with an empty environment the thread of its parent", async () => {
  const launcher = Bun.spawn(["sh", "-c", "env -i sleep 600; :"], { cwd: inherited, env: { ...process.env, T3CODE_THREAD_ID: LAUNCHER } });
  try {
    let sleeper = "";
    while (sleeper === "") {
      await Bun.sleep(10);
      sleeper = readFileSync(`/proc/${launcher.pid}/task/${launcher.pid}/children`, "utf8").trim();
    }
    const out = prOwner([inherited], free).stdout;
    expect(out).toContain(`t3-thread://v1/${LAUNCHER}: processes ${launcher.pid} sh, ${sleeper} sleep`);
    expect(out).not.toContain("No T3 thread");
  } finally {
    Bun.spawnSync(["pkill", "-P", String(launcher.pid)]);
    await launcher.exited;
  }
});

test("with --tip, names a moved tip and the newest move in 30 minutes, leaving out the sweep's", () => {
  const clone = join(root, "clone");
  const now = Math.floor(Temporal.Now.instant().epochMilliseconds / 1000);
  const run = (minutesAgo: number, args: string[], action?: string) => {
    const env = { ...process.env, GIT_COMMITTER_DATE: `@${now - minutesAgo * 60} +0000`, GIT_REFLOG_ACTION: action };
    const names = ["-c", "user.name=test", "-c", "user.email=test@example.invalid"];
    expect(Bun.spawnSync(["git", ...names, ...args], { env }).exitCode).toBe(0);
  };
  run(40, ["clone", "-q", free, clone]);
  run(40, ["-C", clone, "worktree", "add", "-q", "-b", "zz-moved", join(clone, "moved")]);
  run(40, ["-C", clone, "worktree", "add", "-q", "-b", "zz-swept", join(clone, "swept")]);
  run(5, ["-C", join(clone, "moved"), "commit", "-q", "--allow-empty", "-m", "work"]);
  run(2, ["-C", join(clone, "moved"), "commit", "-q", "--allow-empty", "-m", "sweep"], "post-merge-sweep");
  run(2, ["-C", join(clone, "swept"), "commit", "-q", "--allow-empty", "-m", "sweep"], "post-merge-sweep");
  expect(prOwner(["zz-moved"], clone).stdout).toBe("");
  expect(prOwner(["zz-moved", "--tip", sha(join(clone, "moved"))], clone).stdout).toBe("zz-moved moved 5m ago: commit: work\n");
  expect(prOwner(["zz-swept", "--tip", sha(join(clone, "swept"))], clone).stdout).toBe("");
  expect(prOwner(["zz-swept", "--tip", "0000000"], clone).stdout).toBe(`zz-swept moved: tip is ${sha(join(clone, "swept"))}, not 0000000\n`);
});

const serving = async () => {
  while (!statSync(join(served, "pr-owner.sock"), { throwIfNoEntry: false })) await Bun.sleep(10);
};

test("answers through the socket as it does on its own, for real platform branches", async () => {
  await serving();
  const env = (runtime: string) => ({ ...process.env, XDG_RUNTIME_DIR: runtime });
  const blocks = Bun.spawnSync(["git", "-C", PLATFORM, "worktree", "list", "--porcelain"]).stdout.toString().split("\n\n");
  const checkouts = blocks.flatMap((block) => {
    const path = block.match(/^worktree (.+)$/m)?.[1];
    return path?.includes("/.worktrees/") ? [{ path, branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1] }] : [];
  });
  // Up to three branches someone owns now, one no one owns, a checkout path and a detached checkout.
  const owned: string[][] = [];
  let free: string[] | undefined;
  for (const { branch } of checkouts) {
    if (branch === undefined || (owned.length === 3 && free)) continue;
    if (prOwner([branch], PLATFORM, env(unserved)).stdout) owned.length < 3 && owned.push([branch]);
    else free ??= [branch];
  }
  const branched = checkouts.find((checkout) => checkout.branch !== undefined)!;
  const detached = checkouts.find((checkout) => checkout.branch === undefined);
  const cases = [
    ...owned,
    ...(free ? [free] : []),
    [branched.path, "--tip", "0000000"],
    ...(detached ? [[detached.path, "--tip", "0000000"]] : []),
  ];
  for (const args of cases) {
    const before = prOwner(args, PLATFORM, env(unserved));
    const answer = prOwner(args, PLATFORM, env(served));
    const after = prOwner(args, PLATFORM, env(unserved));
    console.log(`pr-owner ${args.join(" ")}\n${answer.stdout}`);
    expect([before, after], args.join(" ")).toContainEqual(answer);
  }
  expect(owned.length).toBeGreaterThan(0);
}, 180_000);

test("leaves out the processes of a caller in a PID namespace of its own, as it does on its own", async () => {
  await serving();
  // bwrap gives the caller its own PID namespace, as the post-merge sweep's sandbox does. The shell stands in for
  // Claude Code: its sleep works in the checkout.
  const caller = (runtime: string, claude: boolean) => {
    const script = `${claude ? "export CLAUDE_PID=$$; " : ""}sleep 600 & "$0" .; status=$?; kill $!; exit $status`;
    const sandbox = ["bwrap", "--unshare-user", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--proc", "/proc", "--chdir", boxed];
    const run = Bun.spawnSync([...sandbox, "--", "sh", "-c", script, PR_OWNER], { env: callerEnv({ runtime }) });
    return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
  };
  expect(caller(served, true)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  expect(caller(unserved, true)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
  expect(caller(served, false).stdout).toMatch(/^No T3 thread: process \d+ sleep; live now\n$/);
});
