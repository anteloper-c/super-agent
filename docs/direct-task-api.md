# Local task API for Obsidian

Use this API for a deliberate “Dispatch” action in a trusted desktop client. One submission authorizes one new ticket in the host's configured repository. It needs no Issue, comment, mention or `/yuer00`. GitHub and Feishu intake continue independently. The normal deployment checks, worker permissions, workspace preparation, team instructions and PR workflow still apply. A worker can act externally according to those permissions.

## Enable on a trusted host

1. Generate 32 random bytes locally and encode them as unpadded base64url. Keep this dedicated token in the client's secret storage, outside notes, source files, logs and synced settings.
2. Set **only** `DSH_SUPERAGENT_DIRECT_TOKEN_SHA256` in the DSH host environment to the 64 hexadecimal digits of SHA-256 over the UTF-8 token string, without a newline. Start or restart the host. An absent or malformed digest disables both routes.
3. In the panel's policy settings, add the single identity `local` to **Local tasks** (`policy.sources.direct.allowed` contains `{"id":"local"}`). Keep the Source enabled. Removing the identity or disabling the Source blocks reads and writes. To rotate the token, change the digest and restart. These changes do not cancel existing tickets.

The token holder can dispatch work and read all direct tasks in this state directory, including earlier tasks after token rotation. There is no per-vault separation. Existing management routes, panel views and local state remain in the host's trust boundary. The extra token check applies only to the two task routes. Keep the host on loopback with no port forwarding. Send only text intended for the model and local history. Treat reports as untrusted content.

## Submit and poll

Use a native HTTP client targeting the configured `127.0.0.1` port. Do not follow redirects or pass the token through a proxy. Both requests require `X-Orchestrator-Request: 1` and `Authorization: Bearer <token>`. Host must match the listener's port on `127.0.0.1` or `localhost`. A native request can omit Origin. A supplied Origin must match `http://<Host>`, so a renderer request from `app://obsidian.md` is refused. No CORS exception or query parameters are supported.

Persist a unique `requestId` and the exact text **before** the first POST. The request ID is case-sensitive, 1–128 ASCII letters, digits, dots, underscores or hyphens, beginning with a letter or digit. Use a new UUID per intentional dispatch. The JSON object accepts only these two fields. Text must contain non-whitespace, have no NUL, and fit 32,000 UTF-16 code units. The body limit is 128 KiB.

```http
POST /orchestrator/api/tasks HTTP/1.1
Host: 127.0.0.1:3082
X-Orchestrator-Request: 1
Authorization: Bearer <token>
Content-Type: application/json

{"requestId":"example-widget-01","text":"Fix the label on the fictional widget."}
```

**201** returns the stored snapshot plus `"reused":false`. Save its opaque `taskId` (the Ticket ID). After a timeout or lost response, repeat the identical POST. **200** with `"reused":true` returns the same ticket's current snapshot, even after restart or completion. Different text with the same ID returns **409**. Never mint a new ID automatically on errors.

```http
GET /orchestrator/api/tasks/0123456789abcdef0123456789abcdef HTTP/1.1
Host: 127.0.0.1:3082
X-Orchestrator-Request: 1
Authorization: Bearer <token>
```

Example **200** snapshot with fictional IDs and timestamps

```json
{
  "taskId": "0123456789abcdef0123456789abcdef",
  "createdAt": "2026-01-01T10:00:00.000Z",
  "updatedAt": "2026-01-01T10:02:00.000Z",
  "paused": false,
  "state": "completed",
  "assignment": {"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","state":"ended"},
  "report": {"state":"ready","summary":"Fixed the widget label.","at":"2026-01-01T10:02:00.000Z"},
  "question": null,
  "prNumber": null,
  "ended": {"at":"2026-01-01T10:02:00.000Z","by":"executor","outcome":"completed"}
}
```

Poll every few seconds and back off on temporary errors. Render the current assignment's `report.summary` when available. The report is null before its first report, including after an operator retry. `question` and `prNumber` are nullable. The assignment state is `pending`, `running` or `ended`. The ticket state follows the same classification as the panel.

| State | Client behavior |
| --- | --- |
| `working/queued` | Wait for a worker. Global `paused` holds dispatch. |
| `working`, `idle` | Show the latest report and keep polling. These are stored stages, not a live process probe. |
| `person/answer`, `person/blocked`, `person/failed`, `person/delivery` | Surface the question or issue to the operator. Reposting cannot retry execution. |
| `person/review` | A ready report can still await PR review or closure. |
| `completed`, `merged`, `closed`, `dropped`, `stopped` | Show the recorded `ended.outcome` and stop polling. A closed PR may be unmerged. |

Errors use `{"error":"..."}`. Expect 400 for invalid input or size, 401 for missing or invalid bearer credentials, 403 for origin, Source or policy refusal, 404 for a disabled API or unknown/non-direct ticket, 415 for missing or wrong JSON content type, and 503 during incomplete setup for new work or shutdown. Retry transient 5xx responses with the same ID. Investigate persistent failures in the host.

## Durability and limits

The server derives a dedicated Trigger and Thread from the local identity and request ID. One SQLite transaction runs Engine intake and the explicit policy gate, records an accept Decision and Ticket, and enqueues the existing executor's launch effect. This bypasses the main Session's discretionary routing step. Never submit unattended note changes. The client cannot set the actor, channel, repository, worktree or execution options.

The original accept Decision resolves retries while the state database is retained. Deleting or replacing it loses this guarantee. Worker restarts and external operations still follow normal executor recovery semantics. There is no exactly-once guarantee for external actions. The original request has no outbound reply channel. Read the report here and use the existing operator controls for intervention. This API has no list, callback, follow-up, cancel or execution-retry operation.
