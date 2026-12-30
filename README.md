# Orbit for Pi Roam

A local Pi Roam 1.12 plugin for two separately signed-in Antigravity CLI profiles and Claude Code. Based on the MIT-licensed `geminixiang/pi-roam-plugins` ACP plugin at `79cc40a` plus local two-profile changes. Separate plugin ID, contracts, provider names, tools and storage; no Pi core changes. The original license is retained. The bridge and assignment logic are new. No dependency on a fork of Pi.

- [Connection, permissions and rollback](plugins/orbit/README.md)
- [Optional supported gateway routes and native Pi Responses provider](GATEWAY.md)

## Local development

Use Node 26.15.1 or later. `npm ci --ignore-scripts`, then `npm run setup` installs the nested plugin dependencies. `sh scripts/verify.sh` runs TypeScript, Pi's plugin checker, unit and mock gateway tests, and a temporary Pi server with simulated ACP agents, real workers and cross-chat messaging. It never submits requests to live model services. The desktop Mac's bundled runtime is used when the shell's Node is too old.

Install the absolute `plugins/orbit` folder from Pi's Plugins page; use Apply after editing a local install. Global Settings → New here → Orbit ACP is the sign-in boundary. New providers require a person. Keep the old ones until you verify the new ones.

With a local Chromium install, set `CHROMIUM_BIN` to the browser executable and run `ORBIT_BROWSER=1 sh scripts/verify.sh`. It also opens the temporary Pi in a clean browser, verifies the image viewer and mode picker, then closes the browser and server. The simulated harness exercises both profile assignments, inter-session messaging, a Pi subagent, switching to Claude and back, and changing bridge settings across resume. `npm run check` and `npm test` run the non-browser checks under Node 26.

## Optional diagnostics (not part of the offline suite)

- `node scripts/capabilities.ts`: ask each CLI for ACP capabilities only.
- `node scripts/doctor.ts [--counts]`: start empty sessions for the enabled profiles and Claude, list model counts, and check MCP startup. With `--counts`, print the allocation counts on this Mac, not remaining plan usage. No inference prompt is sent. Claude can defer MCP discovery until a prompt. First launch may install the pinned Claude ACP adapter.
- `node scripts/claude-loopback.ts`: run the installed Claude Code and adapter with a temporary home and a mock Messages endpoint on loopback. Sends a synthetic PNG, asks the real harness to call a mock MCP tool and verifies the tool result reaches the gateway and the reply streams back. No account is used for inference.
- `node --import @earendil-works/pi-roam/v1/testing/register scripts/stage.ts`: create both providers on a temporary Pi, check settings, close it. Optional trailing arguments are absolute paths to other trusted plugin folders to test alongside Orbit. This probes the installed CLIs without submitting a prompt.

By default both Antigravity profiles must be available. For one profile use `{"antigravity":{"enabled":["first"],"routing":"auto"}}` in `~/.config/pi/orbit.json` (merge with any existing config). `routing` is the initial preference for new providers; the picker setting takes precedence thereafter. `enabled` restricts **new assignments** and catalog probes; existing pins never move. Keep both enabled if you use both. The gateway is opt-in; there is no remote endpoint or credential in the repository.

## Claude answers but cannot see Pi tools

The isolated loopback test uses a temporary Claude home. Passing it does not validate the settings of a signed-in Claude Code session. Check **Pi messaging & tools** on the Orbit provider, Code mode and the relevant Pi grants. Then check whether Claude Code restricts which MCP servers it accepts. If you maintain a personal `allowedMcpServers` list and intend to trust this integration, the additional entry for Orbit is `{"serverName":"orbit"}`. Keep the other entries; do not disable the allowlist. This is a name-based permission, not a check of the server's identity. For managed policies, consult your administrator.

After a settings change, start a fresh Orbit chat and ask it to read the outline of `gursh.orbit` with `pi__docs__tools__read`. Review any approval request. A successful model reply alone does not prove tool access.
