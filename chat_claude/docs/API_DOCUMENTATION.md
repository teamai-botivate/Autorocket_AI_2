# API documentation

Base URL: `<chat service>/chat`. Auth: `Authorization: Bearer <JWT from /auth/boardroom-token>` on every call except `/health`. JSON responses are `{ success, data? , code?, message? }`. All resources are private to the caller (tenant **and** user); anything else returns `404`.

| Method & path | Purpose |
| --- | --- |
| `GET /health` | Liveness (no auth, at service root) |
| `GET /chat/status` | `{ configured, model, domains }` |
| `GET /chat/conversations?q=` | List (newest first); `q` searches title and messages |
| `GET /chat/agents` | Agents this user may open: `[{key,label,title,description,suggestions}]` ("general" always; others follow the token's `agents` claim) |
| `POST /chat/conversations` `{title?, agent?}` | Create → `201` (`agent` defaults to `general`; `403 AGENT_NOT_ALLOWED`, `400 UNKNOWN_AGENT`) |
| `GET /chat/conversations/:id` | `{ conversation, messages[] }` |
| `PATCH /chat/conversations/:id` `{title}` | Rename |
| `DELETE /chat/conversations/:id` | Delete (cascades; aborts a running generation) |
| `POST /chat/conversations/:id/messages` `{content?, attachments?: [{name, mime, data(base64)}]}` | Send → **SSE** stream. `content` or at least one attachment is required. Attachments: ≤ 3 files, ≤ 5 MB each (10 MB total); png/jpeg/webp/gif, pdf, csv/txt/md/json; bytes must match the type (`400 BAD_ATTACHMENT`). Messages returned to the client carry only `attachments: [{id,name,mime,size}]`, never file bytes. |
| `POST /chat/conversations/:id/regenerate` | Re-answer the last question → SSE |
| `PUT /chat/conversations/:id/messages/:messageId` `{content}` | Edit a user message, drop later messages, re-answer → SSE |
| `POST /chat/conversations/:id/stop` | Abort the running generation (partial answer saved as `stopped`) |
| `GET /chat/usage?days=30` | Token usage per day for the caller |

`content`: 1–4000 chars. Ids are UUIDs.

## SSE events

`event: <type>` + `data: <json>`; `: ping` heartbeat every 15 s.

| type | data |
| --- | --- |
| `start` | `{ userMessageId? }` |
| `text_delta` | `{ text }` |
| `text_reset` | clear the streamed text (Claude is about to use tools) |
| `tool_start` | `{ id, name, label }` |
| `tool_end` | `{ id, ok, ms }` |
| `error` | `{ code, message }` (also persisted as an assistant message with `status: "error"`) |
| `done` | `{ message }` — the saved assistant message (`content`, `blocks`, `toolTrace`, `status`, `inputTokens`, `outputTokens`, …) |

Tool arguments/results are never streamed.

`blocks`: `{type:"chart", chart:"bar|line|pie", title?, labels[], series[{name,data[]}]}` and `{type:"kpi", items[{label,value,delta?,trend?}]}`.

## Errors

`400 BAD_REQUEST` · `401 NO_TOKEN/INVALID_TOKEN` · `403 AI_ACCESS_DENIED/TENANT_INACTIVE/USER_INACTIVE` · `404 NOT_FOUND` · `409 BUSY` (a reply is already being generated) · `429 RATE_LIMITED/QUOTA_EXCEEDED` · `503 AI_NOT_CONFIGURED/AUTH_NOT_CONFIGURED`. Limits: 60 requests/min and 15 messages/min per user (configurable).
