# Orbit

Use OpenCode, Claude Code and two independent Antigravity profiles in Pi chat, with native tools and session-scoped Pi messaging.

## Connect on this Mac

1. Keep your existing agents. In a **personal, trusted** place, open Global Settings → New here, search for **Orbit ACP**, choose **Antigravity**, then **Make**. Wait for the two catalogs. Don't create one per account.
2. Repeat for **Claude Code**. The default launch uses your CLI, not a proxy. The Claude ACP adapter is pinned and uses the machine's installed `claude`.
3. To add **OpenCode**, choose it in the same form. Orbit uses `opencode acp` from `~/.opencode/bin` first, then your PATH. Sign in and configure providers in OpenCode. You only need the CLIs you choose to add.
4. In a chat with a local folder, open the normal model picker and search for **Orbit**. Choose `Antigravity · Orbit`, `Claude Code · Orbit` or `OpenCode · Orbit`. Old providers and chats are not changed. Orbit won't run in a remote folder.
5. In the Antigravity provider settings, **New conversations** sets Balanced / Profile 1 / Profile 2. It affects only conversations that haven't been assigned. **Refresh models** checks the enabled CLI profiles again. Each provider offers a **Pi messaging & tools** switch and a mode picker. Modes are provider-wide. Review approval requests before accepting.

You must sign in via the official CLIs on the host. On this installation `agy acp` and `~/.local/bin/roam-agy-2 acp` use the two preconfigured profiles. The second launcher is local to this Mac, not included in this repository. Orbit doesn't import account credentials. Don't share the provider with untrusted users: the CLIs can run code as the user and may honor project hooks or settings outside Pi. The bridge is not a sandbox.

## OpenCode

Orbit keeps the full `provider/model` identifiers. On connection and refresh it checks each model's reasoning options in an empty ACP session, without submitting an inference request. Only levels Pi can represent appear. A listing does not guarantee an active subscription, available quota or image support for that particular model.

**Build** can edit files and run commands. Choose **Plan** for planning. Orbit respects an initial Plan selection; it does not supply a bypass flag. OpenCode applies its own native permissions, project configuration and provider routing. Orbit’s Antigravity balancing and Claude gateway are separate. The same Orbit bridge is available in both modes; Plan does not sandbox Pi tools.

## How it works

- The unmodified agents run their own turns and native tools; Pi displays their progress and asks about actions the ACP agent requests permission for. Native permissions remain the agents' own, not a mirror of Pi's file/shell switches.
- The selector contains the models and settings available to **both** enabled Antigravity profiles. Balanced is round-robin, not quota failover. Each new Pi session/conversation, folder and provider gets an assignment recorded in a local SQLite transaction. The database stores a hashed scope, profile and sequencing metadata under `~/.local/state/pi/orbit/`. Keep it if you intend to resume. No retry on another profile, no token swapping, no silent move on quota or policy errors. Do not replace a profile's login while its sessions are active.
- Pi initially uses the first message as a session name. When the active main agent sends a title via ACP (including on resume), Orbit uses it only if the session still has that first-message label and Pi grants Rename. A custom name is left alone. No additional model request is made by Orbit. If the CLI never supplies a title, use **Rename session** in Pi.
- Pi retains its transcript. ACP attempts to resume; if it can't, a new session receives bounded text history (200,000 characters, with a notice when trimmed). Old images, hidden reasoning and full tool outputs aren't copied. New images are forwarded to agents that report support. Open an **Image from agent** step to view a supported ACP image returned in a message or tool result (PNG, JPEG, WebP or GIF; up to 16 unique images and 16 MiB of Base64 in total per turn). Native image generation depends on the CLI/model and its permissions; if requested, ask the agent to save the output to a project file. No image service is substituted.
- Orbit's loopback MCP server is bound to a conversation and requires a fresh local bearer secret. It accepts requests only during active generations. With Code mode and the relevant tools enabled, it can list sessions, send a message, read answers, use limited subagent, context and documentation tools and read this session's configuration. No general-purpose code execution, unrestricted tool forwarding or cross-session stop. Pi-hosted MCP servers such as Executor are not forwarded by this bridge. A sign-in inside the CLI is separate from Pi’s sign-in. Pi checks permission at call time. Agent-to-agent operations are only for main agents, subject to Pi's network and inbox settings. A Pi subagent spawned over Orbit inherits the caller's model and folder, including the CLI's own tool access. It isn't a restricted tool sandbox. Pi's system prompt and skills don't automatically become the native harness's prompt and skills.
- An interruption after dispatch can leave external changes. Check before resubmitting. If a CLI goes offline or loses access, repair it and refresh the catalog. No automatic billing fallback. Cost estimates may show zero when ACP reports no cost.

## Optional Antigravity YOLO mode

YOLO starts the official CLI with `agy acp --dangerously-skip-permissions` for both profiles. This lets Antigravity run commands, edit files and call tools **without asking you first**. Use it only with trusted people, projects, messages and subagents. This is a provider-wide setting, not limited to the chat where you set it. It doesn't change Pi grants, Claude Code or other providers. Both launchers must support that exact flag; check `agy help acp` and your second profile wrapper first.

To opt in, put `{"dangerouslySkipPermissionsFor":"<Antigravity Orbit provider ID>"}` in the Pi server's `gursh.orbit.json` (normally `~/.config/pi/server/default/gursh.orbit.json`, mode `0600`). Use the exact provider thing ID, not the agent name or a profile. Pi watches this file. A matching provider still on its initial Default switches to **YOLO**; an explicitly selected mode is preserved. An owner can choose **YOLO** in the permission picker. To stop, choose **Default** or another native mode. Remove the file setting to withdraw the option entirely. A mode change takes effect on the next turn by restarting the CLI on the same profile; it does not stop in-flight actions. Orbit never answers an ACP approval request on your behalf.

## Smoke test and rollback

In two local chats on different Orbit providers, enable **Agent to agent** in the same place. Ask the first to send a unique short question to the second using Orbit MCP. Ask the second to reply via `pi__agent_to_agent__messages__send`. Verify both transcripts. Try attaching a non-sensitive PNG. These real model turns may consume quota.

Before updating, wait until all Orbit turns finish; a plugin reload interrupts active requests. Back up Pi data before a schema upgrade. To stop using Orbit, first stop any Orbit turns and switch affected chats to their original providers, then disable **Orbit** on the Plugins page. The original ACP plugin, its profiles, and chats are independent. Disabling doesn't undo previous tool actions or data migrations. A version 1 store cannot open an upgraded version 2 store. No server-wide default is changed by installation.
