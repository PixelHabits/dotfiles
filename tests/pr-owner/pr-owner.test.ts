// Runs the PreToolUse hook as Claude Code does, against a scratch repository whose only remote is a local folder, so no
// PR lookup and no real branch is involved. Reads the live telemetry database as the read-only reader user.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SOURCE = join(import.meta.dir, "../..");
const HOOK = join(SOURCE, "dot_claude/hooks/executable_pr-owner.ts");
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
let squatter: Bun.Subprocess;
let child: Bun.Subprocess;
let main: Bun.Subprocess;

beforeAll(() => {
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
  git("init", "-q", "-b", "zz-free", free);
  git("-C", free, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", free, "worktree", "add", "-q", "-b", "zz-owned", owned);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-delegated", delegated);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-terminal", terminal);
  git("-C", free, "worktree", "add", "-q", "-b", "zz-inherited", inherited);
  git("-C", free, "remote", "add", "origin", join(root, "origin.git"));
  mkdirSync(join(root, "bin"));
  symlinkSync(join(SOURCE, "dot_local/bin/executable_pr-owner"), join(root, "bin/pr-owner"));
  squatter = Bun.spawn(["sleep", "600"], { cwd: owned, env: { ...process.env, T3CODE_THREAD_ID: THREAD } });
  child = Bun.spawn(["sleep", "600"], { cwd: delegated, env: { ...process.env, T3CODE_THREAD_ID: CHILD } });
  main = Bun.spawn(["sleep", "600"], { cwd: free, env: { ...process.env, T3CODE_THREAD_ID: THREAD } });
});

afterAll(() => {
  squatter.kill();
  child.kill();
  main.kill();
  rmSync(root, { recursive: true, force: true });
});

const callerEnv = (options: { claudePid?: number; thread?: string } = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` };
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

const prOwner = (args: string[], cwd: string) => {
  const run = Bun.spawnSync([join(root, "bin/pr-owner"), ...args], { env: callerEnv(), cwd });
  return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
};

test("asks before a commit in a worktree where another thread's process runs", () => {
  const output = hook("git commit -m test");
  expect(output.permissionDecision).toBe("ask");
  expect(output.permissionDecisionReason).toContain(`t3-thread://v1/${THREAD}`);
  expect(output.permissionDecisionReason).toContain(`${squatter.pid} sleep`);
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
