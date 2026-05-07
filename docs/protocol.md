# Protocol

`agent-coord` uses a workspace-local `.agents/` directory.

```text
.agents/
  config.json
  registry/
    <agent-id>.json
  inbox/
    <agent-id>.jsonl
  broadcast.jsonl
  events.jsonl
  locks/
    <hash>.json
```

## Registry

Each agent owns one JSON status file:

```json
{
  "id": "codex-20260507-abc123",
  "role": "codex",
  "task": "implement CLI",
  "status": "active",
  "workspace": "/repo",
  "pid": 12345,
  "host": "dev-machine",
  "lastSeen": "2026-05-07T07:00:00.000Z",
  "createdAt": "2026-05-07T07:00:00.000Z"
}
```

`workspace`, `pid`, and `host` are local coordination metadata. They can identify a machine or path, so `.agents/` is gitignored and created with restrictive modes by default.

## Messages

Direct messages append to `inbox/<agent-id>.jsonl`. Broadcasts append to `broadcast.jsonl`.

Messages must be concise. Default max payload is 20 KB.

The protocol is pull-based. There is no daemon, watcher, websocket, or required polling loop. Agents should read inboxes and broadcasts at phase boundaries or handoffs, not continuously.

Message schema:

```json
{
  "id": "2d7f6b8f-4fb4-4f4b-8c3e-9e463d01cc7f",
  "kind": "direct",
  "from": "codex-main",
  "to": "claude-main",
  "body": "Please avoid src/auth until I release the lock.",
  "createdAt": "2026-05-07T07:00:00.000Z"
}
```

Broadcasts use the same schema with `"kind": "broadcast"` and `"to": "*"`.

## Locks

Locks are advisory path claims:

```json
{
  "path": "src/auth",
  "owner": "codex-20260507-abc123",
  "reason": "editing login flow",
  "createdAt": "2026-05-07T07:00:00.000Z",
  "updatedAt": "2026-05-07T07:00:00.000Z",
  "expiresAt": null
}
```

Participating agents must treat another active agent's lock as exclusive ownership unless the owner is stale or the lock has expired.

TTL behavior:

- `agentctl claim <path> --ttl 30` sets `expiresAt` 30 minutes in the future.
- A different owner can take over an expired lock without `--force`.
- A different owner can take over a lock whose registry owner is stale.
- `--force` bypasses these checks and records the takeover in `events.jsonl`.

## Config

```json
{
  "version": 1,
  "staleAfterMinutes": 60,
  "maxMessageBytes": 20000,
  "heartbeatIntervalMinutes": 5,
  "privateState": true,
  "paths": {
    "registry": "registry",
    "inbox": "inbox",
    "locks": "locks",
    "broadcast": "broadcast.jsonl",
    "events": "events.jsonl"
  }
}
```

## Events

Events append to `events.jsonl`.

```json
{
  "id": "a4e33b2c-9dc1-4bb6-94ef-61d7a22cf0b8",
  "type": "lock.claim",
  "payload": {
    "owner": "codex-main",
    "path": "src/auth",
    "reason": "editing login flow"
  },
  "createdAt": "2026-05-07T07:00:00.000Z"
}
```

## Functionality Map

| Function | Command | Read/Write | Notes |
|---|---|---|---|
| Initialize state | `init` | write config + dirs | Safe to rerun; rewrites config with supplied settings |
| Register agent | `register` | write registry, append event | Existing ID updates same registry file |
| Heartbeat | `heartbeat` | update registry, append event | Use for status/task changes |
| List agents | `status` | read registry | Marks stale agents using config |
| Direct message | `send` | append inbox + event | Recipient does not need to exist yet |
| Inbox read | `inbox` | read inbox | No read receipts in v0.1 |
| Broadcast | `broadcast` | append broadcast + event | Shared announcement stream |
| Broadcast read | `broadcasts` | read broadcast | Append-only |
| Claim path | `claim` | write lock + event | Conflict unless expired, stale owner, or `--force` |
| Release path | `release` | delete lock + event | Owner checked unless `--force` |
| Inspect health | `doctor` | read all | Human-friendly integration check |
| Event read | `events` | read events | JSON output for tooling |

## Budget Contract

The protocol must stay cheap to use:

- no background polling in the core CLI
- no automatic transcript capture
- no command-output mirroring
- no network calls
- no required message reads after every tool call
- coordination checks happen at workflow checkpoints

Future integrations, including MCP, should preserve this contract. If an integration adds polling, it must be opt-in and rate-limited.

## Best-Practice Constraints

`agent-coord` intentionally separates concerns:

- Git worktrees isolate branch state and working trees.
- `agent-coord` records live intent: who is active, who owns paths, and which broad actions are happening.
- Subagents should be focused and used only for independent work that can return a compact summary.
- MCP tools should be explicit, named clearly, validated, and visible to the user.
- MCP resources should validate URIs and enforce access rules before reading sensitive data.

Implication for future MCP support: expose `list_agents`, `list_locks`, `claim_path`, `release_path`, `send_message`, and `broadcast` as explicit tools. Do not add an always-on polling loop by default.

## Customization Points

| Setting | Type | Effect |
|---|---|---|
| `staleAfterMinutes` | number | Controls when `status` marks an agent stale |
| `maxMessageBytes` | number | Rejects oversized message bodies |
| `heartbeatIntervalMinutes` | number | Instructional cadence for agents |
| `privateState` | boolean | Restrictive local file modes when true |
| `paths.registry` | string | Registry subdirectory |
| `paths.inbox` | string | Inbox subdirectory |
| `paths.locks` | string | Lock subdirectory |
| `paths.broadcast` | string | Broadcast JSONL path |
| `paths.events` | string | Event JSONL path |
