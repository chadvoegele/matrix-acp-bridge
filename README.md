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

## ACP-native events

The bridge automatically advertises in each allowed room. The room state event
`me.voegele.acp.bridge` uses the bridge’s Matrix user ID as its state key and
contains `version` (1) and `response_mode` (`room` or `thread`). Room members
can read this state even in encrypted rooms. Discovery does not grant permission
to prompt the agent.

In `thread` mode, ACP-aware Matrix clients can read two fields on replies:

- `me.voegele.acp.session` gives the conversation title, public summary or
  labeled excerpt, status and revision. Clients can build a conversation list
  from the latest replies without scanning thread history.
- `me.voegele.acp.activity` on supported tool cards contains the card’s merged
  ACP tool calls in `updates`. Each snapshot replaces the previous one.

Edits carry the replacement fields in `m.new_content`. Other clients display
standard Matrix text and HTML.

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
