# Legacy local task protocol

For new native clients use the [unified task API](unified-task-api.md). The following compatibility routes accept only the legacy token and identity. This branch uses a separate store. Protocol compatibility does not migrate old tasks.

Use this API for a deliberate “Dispatch” action in a trusted desktop client. One submission authorizes one new ticket in the host's configured repository. It needs no Issue, comment, mention or `/yuer07`. GitHub and Feishu intake continue independently. The normal deployment checks, worker permissions, workspace preparation, team instructions and PR workflow still apply. A worker can act externally according to those permissions.

## Enable on a trusted host

1. Generate 32 random bytes locally and encode them as unpadded base64url. Keep this dedicated token in the client's secret storage, outside notes, source files, logs and synced settings.
2. Set **only** `DSH_SUPERAGENT_DIRECT_TOKEN_SHA256` in the DSH host environment to the 64 hexadecimal digits of SHA-256 over the UTF-8 token string, without a newline. Start or restart the host. An absent or malformed digest disables both routes.
3. In the panel's policy settings, add the single identity `local` to **Local tasks** (`policy.sources.direct.allowed` contains `{"id":"local"}`). Keep the Source enabled. Removing the identity or disabling the Source blocks reads and writes. To rotate the token, change the digest and restart. These changes do not cancel existing tickets.

The token holder can dispatch work and read tasks owned by the legacy local identity in this state directory, including earlier tasks after token rotation. There is no per-vault separation. Existing management routes, panel views and local state remain in the host's trust boundary. The extra token check applies only to the two task routes. Keep the host on loopback with no port forwarding. Send only text intended for the model and local history. Treat reports as untrusted content.

The legacy identity requires exactly `{"id":"local"}`. Other configured identities use the distinct `client-` namespace. Duplicate entries, case variants, whitespace, aliases and admission rules are rejected. Removing `local` revokes the legacy grant.

Only the originating ticket's worker can subscribe to or read its direct thread and request through the orchestration tools. This also applies to old subscriptions. The main Session and operator still have access. This check cannot erase text previously delivered to a Session or isolate processes with access to the same filesystem, shell or management server. Use a separate host and state directory for mutually untrusted clients.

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

Poll every few seconds and back off on temporary errors. Replace the displayed snapshot on each successful read. When `assignment.id` changes, discard the previous attempt's report and question. The report is null before the new assignment first reports. A retry starts a new assignment on the same ticket. `question` and `prNumber` are nullable.

Render `report.summary` as untrusted text. For `failed` and `waiting`, the API returns the recorded report state and time with a null summary because the stored text can include internal diagnostics or previous output. Operator stop reasons also stay internal. The remaining summaries and questions are worker-authored and may include sensitive content. The API does not inspect their meaning. Use the trusted host for diagnosis.

The assignment state is `pending`, `running` or `ended`. The ticket state follows the panel's classification.

| State | Client behavior |
| --- | --- |
| `working/queued` | Wait for a worker. Global `paused` holds dispatch. |
| `working`, `idle` | Show the latest report and keep polling. These are stored stages, not a live process probe. |
| `person/answer`, `person/blocked`, `person/failed`, `person/delivery` | Surface the question or issue to the operator. Reposting cannot retry execution. |
| `person/review` | A ready report can still await PR review or closure. |
| `completed`, `merged`, `closed`, `dropped` | Show the recorded outcome and stop frequent polling. A closed PR may be unmerged. Refresh on reopening the note or periodically if follow-ups matter. |
| `stopped` | A person withdrew authorization. Stop polling. This ticket cannot resume. |

An executor-ended ticket can resume if a human message reaches a subscribed work thread, for example a linked PR, or the operator routes a follow-up to it. Context-only subscriptions do not resume work. A pause defers resumption and the mandate must still pass policy checks. On resumption `taskId` stays the same, `ended` becomes null and a new assignment starts. A duplicate POST only reads the current snapshot. It never resumes a ticket. A host restart can also replace an interrupted assignment without changing the ticket ID.

Errors use `{"error":"..."}`. Expect 400 for invalid input or size, 401 for missing or invalid bearer credentials, 403 for origin, Source or policy refusal, 404 for a disabled API or unknown/non-direct ticket, 415 for missing or wrong JSON content type, and 503 during incomplete setup for new work or shutdown. Retry transient 5xx responses with the same ID. Investigate persistent failures in the host.

## Durability and limits

The host reads at most eight authenticated POST bodies at once. Further POSTs get **429** with `busy` and may retry with backoff. GET does not consume these slots. After identifying a request, the host checks the following admission limits only for **new** tasks in the same SQLite database.

| Limit | HTTP 429 error | Recovery |
| --- | --- | --- |
| 16 open direct tickets with a pending assignment or 64 open direct tickets in total | `queue_full` | Wait for work to advance. Check paused, blocked or failed tickets with the operator. |
| 4,096 retained direct requests or 16 MiB of serialized UTF-8 direct Trigger records including metadata | `retention_limit` | Stop automatic retries. Have the operator review retained state and capacity. |

These counts include pre-upgrade requests and survive restarts. At capacity, GET and matching replays still work, and conflicting requests still return 409. No automatic eviction occurs. Finished requests count toward retention. The limits govern new API admissions only. They do not cap operator retries, resumed work, other Sources, transcript or workspace growth, or total disk usage. Monitor storage separately. Replacing the database starts a new deduplication history.

The server derives a dedicated Trigger and Thread from the local identity and request ID. One SQLite transaction runs Engine intake and the explicit policy gate, records an accept Decision and Ticket, and enqueues the existing executor's launch effect. This bypasses the main Session's discretionary routing step. Never submit unattended note changes. The client cannot set the actor, channel, repository, worktree or execution options.

The original accept Decision resolves retries while the state database is retained. Deleting or replacing it loses this guarantee. Worker restarts and external operations still follow normal executor recovery semantics. There is no exactly-once guarantee for external actions. The original request has no outbound reply channel. Read the report here and use the existing operator controls for intervention. This API has no list, callback, follow-up, cancel or execution-retry operation.
