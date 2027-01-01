# Coding Standards & Conventions

## Git Worktrees

- Layout: repo container `.bare/`, `main/`, `dev/`, feature dirs. Container not chezmoi source.
- `main`: stable branch. `dev`: development branch. Feature branches: scoped changes + PRs.
- Preserve existing user changes in every worktree. Stage only task-related paths or hunks.
- Run Git from chosen worktree: `git -C <worktree> ...`. Repo admin: `git --git-dir=<container>/.bare ...`.
- Chezmoi source = local config `sourceDir`. `cd` does not switch source. Always pass `chezmoi --source <worktree>` for feature commands.
- Select `main` for stable config or `dev` for development config. Never assume active source.
- Inspect source: `chezmoi execute-template '{{ .chezmoi.sourceDir }}'`.
- `.chezmoi.toml.tmpl` preserves selected source on init.
- Worktrees share destination HOME and chezmoi state. Feature `apply` changes live files; review scoped diff first.
- Ansible run-onchange includes source path. Worktree switch can trigger provisioning. For dotfile-only apply, pass exact targets + `--exclude scripts`.
- New machine: follow `worktrees.md`. No `chezmoi init <repo>` into container.
- Human docs: plain English. Agent instructions: terse, exact. Keep commands literal.

## Shell Scripts (zsh)
### Patterns
```zsh
# Guard with require_cmd — fail open, never crash
require_cmd fzf || return 0

# Log for debugging (silent unless ZSH_BOOT_DEBUG=1)
zlog "init fzf"

# Warn on issues (always recorded, printed in interactive shells)
zwarn "missing: $tool"
```

### File Naming
- Drop-in scripts: `NN-name.zsh` where NN is the load order (00-99)
- Disabled scripts: rename to `.zsh.disabled`
- Never cross phase boundaries (zshenv.d scripts can't use interactive features)

## Ansible
### Patterns
```yaml
# Guard tasks with when conditions
- name: Skip on non-Arch systems
  ansible.builtin.meta: end_role
  when: ansible_distribution != 'Archlinux'

# Use become only where needed
- name: Install packages
  become: true
  community.general.pacman:
    name: "{{ packages }}"
```

### Package Organization
- `common_packages` — all platforms
- `distro_packages[Archlinux|Ubuntu|Darwin]` — platform-specific
- `macos_casks` — macOS GUI apps

## Chezmoi

### Templates
- Use `.tmpl` suffix for templated files
- Access data via `.chezmoi.os`, `.desktop`, `.form_factor`, `.profile`, `.dev`, `.osid`
- Gating logic lives in `.chezmoiignore`, not inline in scripts

### Gating Hierarchy
Prefer: `profile` > `dev` > `desktop` > `os` > `hostname`

```
# .chezmoiignore example
{{- if ne .desktop "hyprland" }}
.config/hypr/
{{- end }}
```

## XDG Compliance

### Category Rules
| Variable          | Use for                    | Never for              |
|-------------------|----------------------------|------------------------|
| `XDG_CONFIG_HOME` | User configuration         | Data, cache, state     |
| `XDG_DATA_HOME`   | Installed artifacts        | Config, cache, state   |
| `XDG_CACHE_HOME`  | Regenerable cache          | Config, data, state    |
| `XDG_STATE_HOME`  | Persistent non-config      | Config, data, cache    |

### Adding a New XDG Redirect
1. Add absolute tool path under `[apps]` in `.chezmoitemplates/xdg-env.toml.tmpl`.
2. `.config/zsh/.zshenv` renders `[base]`, `zshenv.d/06-xdg-apps.zsh` renders `[apps]`, `environment.d/10-xdg.conf` renders both. Shell keeps existing values.
3. Bootstrap `~/.zshenv` only locates ZDOTDIR. Full zshenv sets base defaults before drop-ins, including inherited-ZDOTDIR starts.
4. Add to `xdg_environment` in `ansible/site.yml` only when Ansible invokes that tool.
5. If tool has `bin/`, add PATH entry in `zshenv.d/10-path.zsh`.
6. Validate: `uv run tests/xdg/test_defaults.py`. Temporary homes only; no live apply or SSH/macOS runtime claim.

## Documentation

### What to Document
- Architectural decisions and their rationale
- Non-obvious patterns and conventions
- Gating matrices and separation of concerns
- Common tasks as quick-reference tables

### What NOT to Document
- Line-by-line code explanations (code should be self-documenting)
- Full file contents (reference the actual files)
- Traces/examples that duplicate code behavior

## Commit Messages

Follow conventional commits:
- `feat(scope):` new feature
- `fix(scope):` bug fix
- `docs(scope):` documentation only
- `refactor(scope):` code change that neither fixes a bug nor adds a feature
- `chore(scope):` maintenance tasks

## Testing Changes

```bash
# Debug zsh startup
ZSH_BOOT_DEBUG=1 zsh

# Dry-run chezmoi
chezmoi diff

# Test Ansible syntax
ansible-playbook site.yml --syntax-check

# Run specific Ansible tags
ansible-playbook site.yml --tags cli --ask-become-pass
```

## Codex

- Shared keys: `.chezmoitemplates/codex/shared.toml.tmpl`. `modify_private_config.toml` merges them over the destination. Codex runtime writes (trust, notices, plugin state) stay local, never in Git.
- Shared MCP servers replace the destination table whole. Local-only servers survive.
- Stdio MCP servers get a fixed env whitelist from Codex. Forward XDG names with `env_vars` for package-runner servers (`bunx`, `npx`); a server that reads only HOME (`agent-telemetry`) lists none. Never inline absolute paths in env.
- No trusted parent roots. No credentials, sessions, databases, or profile files in Git. No `chezmoi add/re-add` of Codex config.
- Codex home env: `.chezmoitemplates/codex/home-env.toml.tmpl` renders `environment.d/22-codex.conf` and `zshenv.d/20-codex.zsh`. Dev-gate config and redirects together.
- Tests: `uv run tests/codex/test_config.py`. Python >=3.14 via PEP 723; temporary HOME only; no credentials or external MCP servers.
- Human guide: `codex.md`.

## Native Hyprland Lua

- Entrypoint: `dot_config/hypr/hyprland.lua.tmpl`. Native `hl.*` calls only.
- API truth: Hyprland source at the installed version's tag (`Hyprland --version`).
- Set only values that differ from Hyprland's defaults (`src/config/values/ConfigValues.cpp`).
- Desktop actions = Lua function binds: `hl.get_*` queries, `dispatch` helper, failures via `hl.notification`. No shell helpers.
- Float/pin take `enable`, `disable`, or `toggle`. Any other value silently toggles (`parseToggleStr`).
- `exec_cmd` runs `/bin/sh -c`: `quote` computed values.
- `hyprctl dispatch` takes Lua expressions (`hl.dsp.*`) everywhere: Hypridle, Waybar, scripts.
- Hypridle and Hyprlock keep their own formats.
- `.chezmoiremove`: exact retired files only; gate by desktop.
- Tests: `uv run tests/hyprland.py`. No config-completeness tests. No live apply or reload during agent validation.

## CLIProxyAPI

- Quadlet: `dot_config/containers/systemd/cliproxy.container`. Image pinned by digest. Gate: `dev` + systemd in `.chezmoiignore`.
- Managed keys: `.chezmoitemplates/cliproxy/managed.yaml`. `modify_private_config.yaml` merges them over the destination.
- Secrets in `config.yaml`, `client-key`, `management-key`, `~/.local/share/cliproxy/`: local only. Never print, never in Git.
- Proxy watches the config inode. Rename-style writes, including apply, take effect after `systemctl --user restart cliproxy.service`.
- Restart drops session affinity and the usage queue. Ask before any restart.
- Tests: `uv run tests/cliproxy/test_config.py`. Human guide: `cliproxy.md`.

## Agent telemetry

- The `agent-telemetry` repo holds the programs and the skill. The `fleet` repo's `ansible/agent-telemetry.yml` installs them on each machine: units, binaries, `~/.config/agent-telemetry/`, `~/.agents/skills/agent-telemetry/`, `environment.d/60-agent-telemetry.conf` (`T3CODE_OTLP_*` included). Never add these to chezmoi: two tools would write one file.
- Chezmoi holds the agents' side: OTLP export to `127.0.0.1:4318` in each agent's own config, opt-outs in `environment.d/25-telemetry-opt-outs.conf`, and the MCP server's registration.
- MCP registration: Codex in `.chezmoitemplates/codex/shared.toml.tmpl`, Claude Code in `run_onchange_after_claude-mcp.sh.tmpl`, because `~/.claude.json` is Claude's own state. Both register only where `~/.local/bin/agent-telemetry-mcp` exists.

## PR owner check

- `pr-owner`: `dot_local/bin/executable_pr-owner`. Prints other T3 threads, agent sessions and live processes owning a branch's open PR, or nothing; exit 1 on a failed check. T3 state from the shared ClickHouse `otel` over HTTPS as its read-only user, up to 5 min old. Address and login: `~/.config/agent-telemetry/clickhouse-reader.env`; Cloudflare Access token: `cloudflare-access.env` beside it. `fleet` installs both. `pr-owner` reads them itself for each query, so the service, the hook and a direct call work alike and the unit needs no `EnvironmentFile`; no environment variable overrides them; never printed. The database holds every machine's rows. A thread on another machine owns by link or pending question, and its line has a `t3-thread://v2/<environment>/<thread>` link and `on <host>`. Sessions, worktree paths, processes and the caller's thread count on this machine only: `host` = the hostname, since two machines hold worktrees at the same path. T3 tables join on `environment_id` too. A thread owns by link only while unsettled and live or active in the last 2 h. Active: its newest run start or end (`t3_runs`) or tool-call turn item (`t3_turn_items` `command_execution`, `dynamic_tool`, `file_change`, `web_search`), never `updated_at`, which opening, snoozing or settling moves. Live, with no telemetry lag: a `claude` process carries its `T3CODE_THREAD_ID`, a command under a `codex` process carries a `CODEX_THREAD_ID` that `t3_session_map` maps to it, or one of its processes is in the worktree; its line ends `live now`. A pending question has no window. A Claude or Codex session other than `--session` owns while its tool calls of the last 30 min worked in the worktree: ran there (Claude record `cwd`; Codex `workdir`, else newest `turn_context` cwd), entered it (`cd`, `pushd`, `git -C`, `bun --cwd`, also in a shell's `-c` script; each value of a variable the command sets or a `for` loop takes; quotes and heredoc text skipped), or edited a file in it (Claude `Edit`/`Write` `file_path`, Codex `apply_patch` file lines). A path only in a call's text (query, script, fixture, file content) is no work. Claude calls from `claude_records` (no `forkedFrom` copies) by `ts`, no `FINAL`, since `tool_calls` takes ~20 s and `FINAL` ~5 s; Codex from `otel_logs` `codex.tool_result` `exec_command`/`apply_patch` (arguments as run, code-mode script calls included). Tests set the clock (`setSystemTime`) to replay recorded telemetry through the exported `work` and `owners`. Processes from `/proc` (cwd, `T3CODE_THREAD_ID`, else `CODEX_THREAD_ID` through `t3_session_map`); a process a `codex` process started without `CODEX_THREAD_ID` (its MCP servers), and everything under it, is Codex's own and does not count; the caller's ancestors and `CLAUDE_PID` tree left out. No process or session counts in a repository's main checkout (git dir equals common dir), where T3 starts threads without a worktree. A process with an empty environment (Chrome's helpers) takes its parent's thread. A shell from `/etc/shells` started with options only (no script, no `-c`) is a terminal: it counts only with a child process in the worktree. A relative checkout path resolves against the cwd. The caller's delegation tree (its thread from `T3CODE_THREAD_ID` or `--session`, then `t3_thread_lineage` subagent links up and down) is not an owner; forks are. Remotes that are local folders mean no PR. `gh pr list` answers cached 5 min in `$XDG_CACHE_HOME/pr-owner/`.
- Hook: `dot_claude/hooks/executable_pr-owner.ts`, PreToolUse on Bash, registered in `.chezmoitemplates/claude/settings.json.tmpl`. Git commit, rebase, reset, cherry-pick, merge, am, push wherever `git` stands outside quotes (after keywords, wrappers, assignments, `$(`, in `bash -c`, in heredocs that feed a shell or are written to a file the call then runs), in the checkout after `cd` or `-C`; a push checks the branches its refspecs name. Variables the command sets, `$HOME` and `$PWD` are filled in; a `$(mktemp …)` folder or one that does not exist yet is skipped, any other unresolved variable asks. Owners or a failed check give `ask` with them as `permissionDecisionReason`. Hosts get it as `can_use_tool` `decision_reason`, bypass mode included; T3 shows it on the approval card. The model sees it only when nobody can answer (`claude -p`), as the denial.
- ClickHouse parameter values go in escaped text format: escape `\`, tab, newline, CR, `'` (clickhouse-js `formatQueryParams`), or `\b` arrives as a backspace.
- Bun scripts run with `--no-env-file --config=/dev/null`: plain `bun` loads `.env` and `bunfig.toml` (preload) from the cwd, a project checkout.
- Tests: `bun test tests/pr-owner`, on GAM-DEV001. Scratch repos with a local-folder remote. Process and git tests ask `empty-clickhouse.ts`, a stand-in behind a stand-in Access; telemetry tests replay recorded rows from the shared ClickHouse, read-only.
