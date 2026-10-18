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

- The `agent-telemetry` repo holds the programs and the skill. The `fleet` repo's `ansible/agent-telemetry.yml` installs them on each machine: units, binaries, `~/.config/agent-telemetry/`, `~/.agents/skills/agent-telemetry/`, `environment.d/60-agent-telemetry.conf`. Never add these to chezmoi: two tools would write one file.
- Chezmoi holds the agents' side: OTLP export to `127.0.0.1:4318` in each agent's own config, `environment.d/30-t3code.conf`, opt-outs in `environment.d/25-telemetry-opt-outs.conf`, and the MCP server's registration.
- MCP registration: Codex in `.chezmoitemplates/codex/shared.toml.tmpl`, Claude Code in `run_onchange_after_claude-mcp.sh.tmpl`, because `~/.claude.json` is Claude's own state.
