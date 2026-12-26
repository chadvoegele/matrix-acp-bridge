# matrix-acp-bridge

Use `matrix-acp-bridge` to talk to your agents from
[Matrix](https://matrix.org/). It relays Matrix messages to and from
[Agent Client Protocol (ACP)](https://agentclientprotocol.com/) agents.

```mermaid
flowchart LR
    client[Matrix client] <--> homeserver[Matrix homeserver]
    homeserver <--> bridge[matrix-acp-bridge]
    bridge <--> agent[ACP agent]
```

## Features

1. plaintext messages
2. typing indicators
3. read receipts
4. catch-up across bridge restarts
5. SAS verification
6. encrypted messages
7. independent conversations in Matrix threads
8. mid-turn steering for agents that advertise support

## Installation and verification

```sh
node --version                 # Tested with v22 through v26
npm ci                         # installs exactly package-lock.json
npm run build                  # cleans and emits production files to dist/
npm run typecheck              # checks production and test sources without emitting
npm test                       # builds dist/ and dist-test/ before running tests
npm run format                 # fix spacing and format the repository
npm run check                  # formatting, lint, typecheck, and test gate
```

## ACP Connection

The bridge must have a full-duplex ACP stdio connection:

```text
ACP agent stdout  ───────▶ bridge stdin
ACP agent stdin   ◀─────── bridge stdout
```

`socat` can connect an ACP agent and the bridge through a Unix
socket:

```sh
socat UNIX-LISTEN:/run/matrix-acp-bridge/acp.sock,unlink-early,mode=0600 \
  EXEC:'/opt/acp-agent/bin/acp-agent'
```

Then connect the bridge:

```sh
socat UNIX-CONNECT:/run/matrix-acp-bridge/acp.sock \
  EXEC:'node /opt/matrix-acp-bridge/dist/main.js --config /etc/matrix-acp-bridge/config.toml'
```

## Configuration

Copy [`config.toml.example`](config.toml.example) to `config.toml` and update
its values.

```toml
state_dir = "/var/lib/matrix-acp-bridge"

[matrix]
homeserver = "https://matrix.example.org"
user_id = "@bridge:matrix.example.org"
device_id = "MABRIDGE01"
access_token_file = "/var/lib/matrix-acp-bridge/matrix-access-token"
allowed_rooms = ["!private-room:matrix.example.org"]
allowed_senders = ["@operator:matrix.example.org"]
response_mode = "room"    # or "thread"; defaults to room
default_message_delivery = "prompt" # or "steer"; defaults to prompt
agent_text_flush_bytes = 2048 # unpublished UTF-8 bytes; 256–16384
agent_text_quiet_ms = 750 # 100–5000; must not exceed max interval
agent_text_max_interval_ms = 2000 # 250–10000
encryption = "disabled"   # or "required"

[acp]
cwd = "/srv/acp-agent/workspace"

[limits]
max_input_bytes = 16384
max_output_bytes = 262144
max_matrix_message_bytes = 32768
max_activity_events_per_message = 10
max_queued_turns_per_conversation = 16
max_concurrent_prompts = 4
max_turn_seconds = 1800
shutdown_grace_seconds = 30
startup_timeout_seconds = 60
initial_sync_timeline_limit = 100
max_catchup_age_seconds = 900
max_catchup_events_per_room = 4
```

## Room discovery

Use a dedicated Matrix account per bridge configuration. On daemon startup the bridge checks joined room state. In each allowed room it publishes `me.voegele.acp.bridge` under its own Matrix user ID, for example `{"version":1,"response_mode":"thread"}`. This state is public to room members even in encrypted rooms. It contains no conversation data. Discovery never grants permission to prompt the agent.

Restart after changing `matrix.response_mode` or `matrix.allowed_rooms`. The bridge replaces changed modes, skips matching state and withdraws its own advertisements in removed rooms with `{}`. Stopping the daemon alone leaves discovery intact. To decommission the account, set `advertise = false` under `[matrix]`, restart while still joined, verify empty state or `bridge-withdrawn` for each previous advertisement, then stop and leave. Chat in allowed rooms remains enabled during withdrawal.

If `bridge-discovery-denied` appears, check the logged room and required power. The event threshold overrides `state_default` (normally 50). If needed, a room administrator can merge `"me.voegele.acp.bridge": 0` into the existing `events` map in `m.room.power_levels`, preserving all other fields and thresholds. This permits **all members at level 0 or higher** to send this event type. The bridge never changes permissions. It retries pending writes on power changes or restart. Ordinary chat continues without discovery.

## Thread replies

In `thread` mode the bridge publishes standard Matrix text and HTML. `body` preserves Markdown source. Each agent reply carries `me.voegele.acp.session` (version 1): a persisted revision, title, public summary or labeled excerpt, and turn status. A refused root has status `rejected`; administrative notices and rejected follow-ups do not change the conversation.

```text
ACP updates → text or tool collector → bounded rendering → per-session queue → Matrix SDK
             public metadata → persisted revision ────────────────┘
```

Tool cards add `me.voegele.acp.activity` (ACP 1), a complete list of merged tool calls. Thread replies omit private thoughts and raw tool inputs and outputs. Unsupported cards use ordinary text and HTML. Edits target the original event and put the fields only in `m.new_content`. Late metadata updates reuse the current reply rather than posting an extra message.

The bridge measures serialized UTF-8 including routing, HTML, extensions and edit fallback. It splits new cards and shortens growing results with a truncation marker. Required encryption caps the configured content budget at 32,768 bytes to leave room for Megolm and the Matrix envelope. The SDK encrypts the complete message, including replacements.

## Encryption Setup

Stop the daemon and then run:

```sh
node /opt/matrix-acp-bridge/dist/main.js \
  --config /etc/matrix-acp-bridge/config.toml crypto bootstrap

node /opt/matrix-acp-bridge/dist/main.js \
  --config /etc/matrix-acp-bridge/config.toml crypto verify --device TRUSTED_DEVICE_ID
```

`TRUSTED_DEVICE_ID` is the device ID of an already trusted Matrix client, such
as Element. Compare the emoji and decimal SAS values shown by both devices,
then type exactly `yes` in the bridge terminal to confirm them.

## AI

I co-authored the planning, specifications, and integration tests for
`matrix-acp-bridge` with GPT 5.6 Sol. GPT 5.6 Luna implemented it with `xhigh`
reasoning effort and can run the integration tests.

**Initial Prompt**

I want to build a matrix client to acp bridge. This will allow me to create a matrix room with a 'chadagent' user and my user 'chad' and I'll be able to send messages which the agent will respond to. We'll connect to the agent via acp using a stdio. I want the agent user to be a normal user. Hopefully no application service needed for synapse. Let's start by inspecting these two implementations ~/code/github.com/openclaw/openclaw/extensions/matrix and ~/code/github.com/zooid-ai/zooid. Start some notes in spec/spec.md. What's going to be involved? How practical is it? How simple can we keep it? What's needed for security? Can we support e2ee?
