# CLIProxyAPI

If the chezmoi `dev` choice is true and the machine runs systemd, chezmoi sets up two things:

- CLIProxyAPI, a local proxy on `127.0.0.1:8317` that spreads Claude requests across several subscription accounts.
- Claude Code settings that send every Claude session through that proxy.

## What chezmoi manages

| File | Contents |
| --- | --- |
| `~/.config/containers/systemd/cliproxy.container` | Podman Quadlet for the proxy |
| `~/.config/cliproxy/config.yaml` | Only the keys in `.chezmoitemplates/cliproxy/managed.yaml` |
| `~/.claude/settings.json` | Only the keys in `.chezmoitemplates/claude/settings.json.tmpl` |

A Quadlet is a short unit-style file that describes a container.
At login, or after `systemctl --user daemon-reload`, Podman turns it into a normal `cliproxy.service`.
systemd then starts, stops, and restarts the container like any other service.
The Quadlet pins the image by digest.
To upgrade, change the digest in `Image=` and the version comment above it, apply, and restart the service.

## What stays local

These files never enter Git:

- The secrets in `config.yaml`: `management.secret-key`, `access.api-keys`, and `server.github-token`.
  The proxy replaces a plain `management.secret-key` with a bcrypt hash in the same file.
- `~/.config/cliproxy/client-key` and `~/.config/cliproxy/management-key`.
- `~/.local/share/cliproxy/`, which holds the OAuth files, error logs, and saved cooldown state.

`.chezmoiignore` lists the key files and the data directory, so `chezmoi add` skips them.
Do not run `chezmoi add` or `chezmoi re-add` on `config.yaml` or `settings.json`.

## Shared files

The proxy and Claude Code both write to their own config files at runtime.
For `config.yaml` and `settings.json`, chezmoi reads the destination file, overwrites only the managed keys, and writes the result back.
All other keys keep their destination values.
Invalid destination YAML or JSON stops the apply without overwriting the file.
The rewrite drops comments and may reorder keys.

## Claude Code authentication

`settings.json` sets `ANTHROPIC_BASE_URL` to the proxy and sets `apiKeyHelper` to `cat ~/.config/cliproxy/client-key`.
Claude Code runs that command and sends its output as the API key.
The proxy checks the key, then forwards the request with one of its own OAuth accounts.
The key stays in a local file, so the settings in Git contain no secret.

With the proxy as the API endpoint, Claude Code also turns off tool search.
`ENABLE_TOOL_SEARCH=true` turns it back on, which keeps MCP tool definitions out of every request.

To bypass the proxy and use your own `/login` account, skip the user settings file:

```sh
claude --setting-sources project,local
```

That session also skips the telemetry settings.

## Reloading the proxy config

The proxy watches `config.yaml` itself, not its directory.
A write that replaces the file, as `chezmoi apply`, `sed -i`, and most editors do, stops that watch.
After you apply a config change, restart the service:

```sh
systemctl --user restart cliproxy.service
```

A restart drops the in-memory session affinity and the usage queue.
Agent sessions lose their account pinning, and each session rebuilds its prompt cache once.
Cooldown state survives, because the proxy saves it in the auth directory.

## Usage collector

`proxy-collector.service` saves the proxy's per-request usage records to ClickHouse.
The `fleet` repository installs it.

## Validation

Run these from the source directory:

```sh
uv run tests/cliproxy/test_config.py
uv run tests/claude/test_settings.py
```

Tests use temporary homes and do not start the proxy.
