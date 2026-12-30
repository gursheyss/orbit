# Optional Sol API gateway

No gateway is enabled by default. Orbit leaves ordinary Claude Code launches unchanged and never rewrites a Codex CLI configuration. The two API routes below are independent:

- **Responses:** Pi Roam's built-in compatible endpoint runs explicitly listed coding models in Pi chat, with Pi's tools. It does not launch Codex over ACP.
- **Messages:** Orbit can supply a gateway URL and Bearer key to its local Claude Code child. Claude Code still selects its models and runs its own tools.

Use only a gateway you trust with prompts, files, tool results and billing. Get the API base paths and supported IDs from its operator. Use separate, revocable gateway-only client keys, restricted to the intended routes and budget. Never supply upstream subscription credentials, CLI session tokens or personal login variables. There is no login import, proxy server, account switching or automatic retry on a different account here.

## Preview locally

Run from this repository's root with Node 26. The `.invalid` addresses and `demo-coder` below are placeholders, not Sol service details. The helper validates syntax **offline** and prints JSON to stdout. It never resolves a key, contacts a server, discovers models or writes configuration. Validation does not establish ownership, availability or compatibility.

Use HTTPS; HTTP is accepted only for `localhost`, dotted `127.x.x.x` or `[::1]` for local development. Use a plain route prefix, not a full request URL. Keep all secrets out of URLs, model IDs, arguments and files. Variable names are bare uppercase names containing a `SOL`, `ORBIT` or `GATEWAY` segment and ending in `_KEY` or `_TOKEN`. Don't pass a `$` prefix or a value to `--token-env`.

### Responses for API-backed coding models

```sh
node scripts/gateway.ts models \
  --base-url https://gateway.invalid/openai/v1 \
  --model demo-coder \
  --token-env SOL_CODEX_GATEWAY_KEY
```

Pi appends `/responses`. Repeat `--model ID` only for other IDs confirmed to support streaming Responses on this gateway. The helper invents no limits, pricing, images or reasoning capabilities.

1. Review the `sol-responses` entry. With `--token-env`, its `apiKey` is only the literal **reference** `"$SOL_CODEX_GATEWAY_KEY"`. The Pi owner makes that variable available to the server's login shell. Alternatively omit `--token-env` for an entry without `apiKey` and sign in to that compatible endpoint in Pi's provider settings.
2. To opt in, the owner manually merges that entry under `providers` in **that Pi server's** `~/.config/pi/server/<name>/models.json` (`<path>/models.json` for `--dir <path>`). Preserve existing providers; don't redirect the helper over a live file or replace an `openai` provider. This file is read live. Check the entry with `pi-roam config check` and review the provider's prompt-cache warming settings before use: extra requests can incur API charges.
3. Select a model under the new compatible provider in Pi. To disable, switch models and remove just the added provider entry.

### Local Claude Code via Messages

```sh
node scripts/gateway.ts claude \
  --base-url https://gateway.invalid/anthropic \
  --token-env SOL_CLAUDE_GATEWAY_KEY
```

Claude appends `/v1/messages`. The gateway must accept Bearer authorization and the models, streaming events and tools Claude Code uses. To opt in, make the dedicated variable available to the **local process running Orbit** at launch (not just an interactive shell), then merge the preview into the Pi server’s watched `gursh.orbit.json` (default `~/.config/pi/server/default/gursh.orbit.json`, mode `0600`) as strict JSON:

```json
{
	"claude": {
		"baseUrl": "https://gateway.invalid/anthropic",
		"tokenEnv": "SOL_CLAUDE_GATEWAY_KEY"
	}
}
```

This is an owner-local setting, not a project file. Protect it against untrusted changes: the route determines where the key and prompts go. The reader returns `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` only for the isolated local Claude launch. Treat that child and its subprocesses as trusted with the key. Never log the returned environment, put it on a command line or forward it to another machine.

A missing file or absent `claude` property leaves the ordinary CLI unchanged. An unreadable file, malformed entry or unavailable key fails the configured launch instead of silently using a different login. Remove the `claude` property to opt out. Orbit reopens the CLI on the next turn when the configured route changes. An already running process retains its launch environment.

## Local verification

```sh
node --test plugins/orbit/test/acp/gateway.test.ts scripts/gateway*.test.ts
```

The smoke suite uses the installed Pi Roam worker's actual Responses and Messages clients with synthetic loopback URLs, mock credentials, an injected in-memory HTTP transport and streamed SSE fixtures. It checks request paths, auth and payloads and the decoded reply. No socket, real CLI login, live configuration or paid call is needed. It tests protocol compatibility with the fixtures, not a specific deployment or the Claude executable.

For the separate executable check, `node scripts/claude-loopback.ts` runs the installed Claude Code CLI and ACP adapter with a temporary home, a local Messages server and a mock MCP server. It uses generated credentials for those servers only, on loopback. Neither check validates Sol's routes or their authorization.

Pi reference: **Model providers** (`pi.providers`), especially _Compatible endpoint_ and _Configuration → models.json_.
