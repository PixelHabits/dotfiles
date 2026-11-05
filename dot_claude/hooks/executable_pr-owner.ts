#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// Claude Code PreToolUse hook on Bash. Before a git command that rewrites or publishes a branch, it runs pr-owner and,
// when another session owns the branch's PR or the check fails, asks the user to confirm. An ask's reason is shown
// to the user and not to the model.
import { statSync } from "node:fs";
import { basename, resolve } from "node:path";

const REWRITES = new Set(["commit", "rebase", "reset", "cherry-pick", "merge", "am", "push"]);
const CHECK_TIMEOUT_MS = 20_000;
const HOME = process.env.HOME!;
// Claude Code runs hooks with the session's PATH, which need not hold ~/.local/bin.
const PR_OWNER = `${HOME}/.local/bin/pr-owner`;

const ask = (reason: string): never => {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } }));
  process.exit(0);
};

const parse = (input: unknown) => {
  const fields = input as { session_id?: unknown; cwd?: unknown; tool_input?: { command?: unknown } } | null;
  const [session, cwd, command] = [fields?.session_id, fields?.cwd, fields?.tool_input?.command];
  if (typeof session === "string" && typeof cwd === "string" && typeof command === "string") return { session, cwd, command };
  return ask("PR owner check failed: the hook input has no session_id, cwd or tool_input.command.");
};

const { session, cwd, command } = parse(await Bun.stdin.json());

type Target = { dir: string; branch: string | null };

// Shell words, each with its quoted parts, and the operators between commands. A quote ends with its line, so an
// apostrophe in a comment cannot hide the commands after it. A redirection such as `2>&1` stays one word.
const TOKENS = /(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|[<>]&|[^\s;&|()"'])+|\n|[;&|()]+/g;
// A heredoc's start; its text runs to the line that holds only the closing word.
const HEREDOC = /(?<!<)<<(-?)\s*(["']?)([A-Za-z_][\w.-]*)\2/g;
const ASSIGNMENT = /^([A-Za-z_]\w*)=(.*)$/s;
const SHELLS = new Set(["bash", "sh", "zsh"]);
const RUNNERS = new Set([...SHELLS, "source", "."]);
// What a variable set by `$(mktemp …)` holds: a folder that does not exist before the command runs.
const NEW_FOLDER = "\0";

// What each rewriting git command acts on: the checkout after any `cd` or `-C`, with its current branch, or the
// branches a push names. `git` counts anywhere outside quotes, since keywords, wrappers and assignments precede it.
// Variables the command sets are filled in. A heredoc's text counts as commands only when the call runs it: the
// heredoc feeds a shell, or it is written to a file the call then runs.
const targets = (command: string, cwd: string, vars: Map<string, string>): Target[] => {
  const bodies: string[] = [];
  const lines = command.split("\n");
  const text: string[] = [];
  for (let line = 0; line < lines.length; line++) {
    const closings: [boolean, string][] = [];
    text.push(
      lines[line]!.replace(HEREDOC, (_, dash: string, _quote: string, word: string) => {
        closings.push([dash === "-", word]);
        return ` <<#${bodies.length + closings.length - 1} `;
      }),
    );
    for (const [tabs, word] of closings) {
      const body: string[] = [];
      for (line++; line < lines.length && (tabs ? lines[line]!.replace(/^\t+/, "") : lines[line]) !== word; line++)
        body.push(lines[line]!);
      bodies.push(body.join("\n"));
    }
  }
  const words = [...text.join("\n").matchAll(TOKENS)].map(([word]) => word);
  const operator = (word: string | undefined) => word === undefined || /^[\n;&|()]+$/.test(word);
  const atCommand = (at: number): boolean => operator(words[at - 1]) || (ASSIGNMENT.test(words[at - 1]!) && atCommand(at - 1));
  const scripts = new Map<string, string>();
  const found: Target[] = [];
  let dir = cwd;
  const expand = (word: string) =>
    word
      .replace(/["']/g, "")
      .replace(/^~(?=\/|$)/, HOME)
      .replace(/\$(?:\{(\w+)\}|(\w+))/g, (match, braced: string | undefined, bare: string | undefined) => {
        const name = braced ?? bare!;
        return vars.get(name) ?? (name === "HOME" ? HOME : name === "PWD" ? dir : match);
      });
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!;
    const assigned = atCommand(at) ? word.match(ASSIGNMENT) : null;
    if (assigned) {
      const value = expand(assigned[2]!);
      const mktemp = value.startsWith("$(mktemp") || (value === "$" && words[at + 1] === "(" && words[at + 2] === "mktemp");
      vars.set(assigned[1]!, mktemp ? NEW_FOLDER : value);
    }
    const heredoc = word.match(/^<<#(\d+)$/);
    if (heredoc) {
      let start = at;
      while (!operator(words[start - 1])) start--;
      let end = at;
      while (!operator(words[end + 1])) end++;
      const simple = words.slice(start, end + 1);
      const program = simple.find((w) => !ASSIGNMENT.test(w)) ?? "";
      const redirect = simple.findIndex((w) => /^1?>>?/.test(w));
      const file = redirect < 0 ? undefined : simple[redirect]!.replace(/^1?>>?/, "") || simple[redirect + 1];
      const body = bodies[Number(heredoc[1])]!;
      if (SHELLS.has(basename(program))) found.push(...targets(body, dir, new Map(vars)));
      else if (file) scripts.set(resolve(dir, expand(file)), body);
      continue;
    }
    const script = scripts.size ? scripts.get(resolve(dir, expand(word))) : undefined;
    if (script !== undefined && (atCommand(at) || RUNNERS.has(basename(words[at - 1] ?? ""))))
      found.push(...targets(script, dir, new Map(vars)));
    if (word === "-c" && SHELLS.has(basename(words[at - 1] ?? "")) && words[at + 1])
      found.push(...targets(words[at + 1]!.slice(1, -1), dir, new Map(vars)));
    if (word === "cd" && atCommand(at) && !operator(words[at + 1])) dir = resolve(dir, expand(words[at + 1]!));
    if (word !== "git" && !word.endsWith("/git")) continue;
    let gitDir = dir;
    for (at++; words[at]?.startsWith("-"); at++) {
      if (words[at] === "-C") gitDir = resolve(gitDir, expand(words[++at] ?? ""));
      else if (words[at] === "-c") at++;
    }
    const verb = words[at] ?? "";
    if (!REWRITES.has(verb)) continue;
    const args: string[] = [];
    for (at++; !operator(words[at]); at++) {
      const arg = words[at]!;
      // A redirection, and its target when that is the next word.
      if (/^\d*[<>]/.test(arg)) at += /^\d*(<|>>?)$/.test(arg) && !operator(words[at + 1]) ? 1 : 0;
      else if (!arg.startsWith("-")) args.push(expand(arg));
    }
    const pushed = verb === "push" ? args.slice(1).map((spec) => spec.replace(/^\+/, "").split(":").at(-1)!.replace(/^refs\/heads\//, "")) : [];
    const named = pushed.filter((branch) => branch !== "" && branch !== "HEAD");
    if (named.length === 0) found.push({ dir: gitDir, branch: null });
    for (const branch of named) found.push({ dir: gitDir, branch });
  }
  return found;
};

const shown = (dir: string) => dir.replace(new RegExp(`^${HOME}(?=/)`), "~");

// T3's approval card shows the reason as one paragraph, so its parts are joined with " | " rather than line breaks.
const reasons = targets(command, cwd, new Map()).flatMap(({ dir, branch }) => {
  if (dir.includes(NEW_FOLDER)) return [];
  const what = branch ? `${branch} (pushed from ${shown(dir)})` : shown(dir);
  if (/[$`]/.test(dir)) return [`PR owner check failed for ${what}: cannot tell which checkout that names.`];
  if (branch && /[$`]/.test(branch)) return [`PR owner check failed for ${what}: cannot tell which branch that names.`];
  // A folder that does not exist yet is one the command creates, and nothing else can be in it.
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  try {
    const check = Bun.spawnSync([PR_OWNER, branch ?? dir, "--session", session], { cwd: dir, timeout: CHECK_TIMEOUT_MS });
    if (check.signalCode) return [`PR owner check failed for ${what}: no answer within ${CHECK_TIMEOUT_MS / 1000} s.`];
    if (check.exitCode !== 0) return [`PR owner check failed for ${what}: ${check.stderr.toString().trim()}`];
    const owners = check.stdout.toString().trim();
    return owners ? [`Other sessions own ${what}: ${owners.split("\n").join(" | ")}`] : [];
  } catch (error) {
    return [`PR owner check failed for ${what}: ${error instanceof Error ? error.message : String(error)}`];
  }
});

if (reasons.length) ask(reasons.join(" | "));
