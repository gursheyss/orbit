# Orbit for Pi Roam

A local Pi Roam 1.12 plugin for OpenCode, Claude Code and two separately signed-in Antigravity CLI profiles. Based on the MIT-licensed `geminixiang/pi-roam-plugins` ACP plugin at `79cc40a` plus local two-profile changes. Separate plugin ID, contracts, provider names, tools and storage; no Pi core changes. The original license is retained. The bridge and assignment logic are new. No dependency on a fork of Pi.

- [Connection, permissions and rollback](plugins/orbit/README.md)
- [Hosted Executor and Capy](plugins/orbit/README.md#hosted-executor-and-capy)
- [T3 Code comparison and remaining differences](T3-COMPARISON.md)
- [Optional supported gateway routes and native Pi Responses provider](GATEWAY.md)

## Local development

Use Node 26.15.1 or later. `npm ci --ignore-scripts`, then `npm run setup` installs the nested plugin dependencies. `sh scripts/verify.sh` runs TypeScript, Pi's plugin checker, unit and mock gateway tests, and a temporary Pi server with simulated ACP agents, real workers and cross-chat messaging. It never submits requests to live model services. The desktop Mac's bundled runtime is used when the shell's Node is too old.

Install the absolute `plugins/orbit` folder from Pi's Plugins page; wait until all Orbit turns are idle before Apply. Reloading a worker can interrupt an active ACP request. See the upgrade notes below before updating an existing install. Global Settings → New here → Orbit ACP is the sign-in boundary. New providers require a person. Keep the old ones until you verify the new ones.

With a local Chromium install, set `CHROMIUM_BIN` to the browser executable and run `ORBIT_BROWSER=1 sh scripts/verify.sh`. It also opens the temporary Pi in a clean browser, verifies the image viewer and mode picker, then closes the browser and server. The simulated harness exercises both profile assignments, inter-session messaging, a Pi subagent, switching to Claude and back, OpenCode model-specific reasoning and Build/Plan, changing bridge settings across resume, and a test HTTP Executor server with grants, denial, one-time approval, paused interactions and mid-approval revocation. `npm run check` and `npm test` run the non-browser checks under Node 26.

## Optional diagnostics (not part of the offline suite)

- `node scripts/capabilities.ts [--opencode]`: ask the Antigravity profiles and Claude for ACP capabilities only. Add `--opencode` to include OpenCode in this probe, doctor or stage.
- `node scripts/doctor.ts [--opencode]`: start empty sessions for the enabled profiles and Claude, list model counts, and check MCP startup. This offline probe reads the default server’s main file, not policy layers, drop-ins or Pi’s assignment tables. No inference prompt is sent. Claude can defer MCP discovery until a prompt. First launch may install the pinned Claude ACP adapter.
- `node scripts/claude-loopback.ts`: run the installed Claude Code and adapter with a temporary home and a mock Messages endpoint on loopback. Sends a synthetic PNG, asks the real harness to call a mock MCP tool and verifies the tool result reaches the gateway and the reply streams back. No account is used for inference.
- `node --import @earendil-works/pi-roam/v1/testing/register scripts/stage.ts [--opencode]`: create the selected providers on a temporary Pi, check settings, close it. Optional trailing arguments are absolute paths to other trusted plugin folders to test alongside Orbit. This probes the installed CLIs without submitting a prompt.

By default both Antigravity profiles must be available. For one profile use `{"antigravity":{"enabled":["first"],"routing":"auto"}}` in `~/.config/pi/server/default/gursh.orbit.json` (merge with any existing config). `routing` is the initial preference for new providers; the picker setting takes precedence thereafter. `enabled` restricts **new assignments** and catalog probes; existing pins never move. Keep both enabled if you use both. The gateway is opt-in; there is no remote endpoint or credential in the repository.

## Upgrading an existing installation

1. Wait for all Orbit work and other Pi turns to finish. From outside the running Pi, **stop Pi before taking a rollback copy**. Keep the complete data directory, server config, old plugin version and routing database together, owner-only on the same machine. Use `pi-roam paths` for this installation’s actual locations; on macOS the default data directory is separate from the config. A live store copy or a continuously updated backup is not the rollback point described in [Roam’s migration guide](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/data.md#no-way-back-past-a-stored-change).
2. Orbit now uses the watched `gursh.orbit.json` in **that Pi server’s directory** (`~/.config/pi/server/default/` for the default server). At cutover, merge any intentional `antigravity`, `executorServer` and `claude` settings from the old `~/.config/pi/orbit.json` into that file. Preserve `dangerouslySkipPermissionsFor` and all existing settings, resolve conflicts explicitly, use mode `0600`, and leave secrets out. Do not add new keys while running the old schema. Keep the old file for rollback; the new plugin does not read it. Verify the routing and gateway choices before resuming work.
3. Switch the existing source to the tested version and start Pi again with the same runtime. The provider contract advances through v2 (OpenCode) to v3 (routing and Executor pin); the settings store and permission request advance to v2. The first Antigravity assignment imports the previous `~/.local/state/pi/orbit/routing.sqlite` read-only into Pi tables in one transaction. Keep it in place until the import finishes. A missing file means a new install; invalid data blocks assignment. The import preserves manual choices and the next round-robin profile. Each Pi server owns its own assignments thereafter.
4. Check `pi-roam plugin list` and `pi-roam config check`, then verify existing chats, models and approvals. To stop using Orbit, switch chats to other providers and disable the plugin. To downgrade, restore matching Pi data and config, not just the older source.

## Recovery boundary

Pi Durable owns the run, transcript, tools and approvals. Orbit uses Durable’s `ProviderDoc` session ID instead of injecting a synthetic user message. A fork starts fresh. A conversation document records the ACP session, delivery boundary and limited pending Executor metadata by provider. On first use it can read a prior transcript receipt. Subsequent requests check only entries since the stored cursor, including reset boundaries.

Before sending a prompt, Orbit records that its outcome is uncertain. Only a committed final reply confirms it; an intermediate image or tool step is not confirmation. A live ACP prompt can span several Pi generation tasks. A lost child cannot prove whether a file edit or remote action happened. Check external state and send a new message rather than replaying the lost turn. Run the suite without `ORBIT_BROWSER` to exercise the two Pi restarts, interrupted approvals and ACP crash; the browser lane checks the UI instead of restarting its page’s server.

## Pi Roam implementation references

[Upstream Roam docs](https://github.com/earendil-works/pi/tree/main/apps/roam/docs) are the design reference. This pass checked [snapshot 6549fef](https://github.com/earendil-works/pi/tree/6549fef836a13f6e9e8a073761c809616e5dd19a/apps/roam/docs) against the public v1 API of the installed Pi Roam 1.12.0. Newer `main` is not the installed runtime.

| Roam reference | How Orbit follows it |
| --- | --- |
| [Harness: Hooks while held](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/harness.md#hooks-while-held) and [approval recipe](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/recipes.md#i-want-a-person-to-approve-an-agents-tool-call) | The Executor gate stays installed in `HarnessPlugins` even when the last provider is hidden. It consults live access on every wake, raises the same request again until it settles, refuses a closed one and withdraws a question it no longer needs. Executor calls run through Durable’s `api.executeTool()`. The system test withdraws every Orbit provider during a parked write and checks the simulated service never receives it. |
| [Plugins: A config file of your own](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/plugins.md#11-a-config-file-of-your-own) and [target API §28](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/target-api.md) | Pi watches and reports each generation of the config. Catalog writes, new assignments and YOLO opt-in check that generation inside `tx.check`. Stale writes are refused, not retried. |
| [Data: versions and migrations](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/data.md) and [testing](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/testing.md) | Keep released definitions, test old rows and receipts, restart real isolated workers and run an in-place upgrade before rollout. |
| [Base: Apply and restart](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/base.md#apply-and-restart) and [developing from inside Pi](https://github.com/earendil-works/pi/blob/main/apps/roam/docs/developing.md) | A normal source-only edit can use Apply. A migration requiring a stopped rollback copy is coordinated outside the affected server. Never stop the serving Pi from its own worker and expect the remaining shell commands to run. |

## Claude answers but cannot see Pi tools

The isolated loopback test uses a temporary Claude home. Passing it does not validate the settings of a signed-in Claude Code session. Check **Pi tools** on the Orbit provider, Code mode and the relevant Pi grants. Then check whether Claude Code restricts which MCP servers it accepts. If you maintain a personal `allowedMcpServers` list and intend to trust this integration, the additional entry for Orbit is `{"serverName":"orbit"}`. Keep the other entries; do not disable the allowlist. This is a name-based permission, not a check of the server's identity. For managed policies, consult your administrator.

After a settings change, start a fresh Orbit chat and ask it to read the outline of `gursh.orbit` with `tools.pi__docs__tools__read` in a `pi_codemode` script. Review any approval request. A successful model reply alone does not prove tool access.
