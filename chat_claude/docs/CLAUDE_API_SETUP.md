# Claude API setup

1. Create an Anthropic API key (Console → API keys). Store it only as `ANTHROPIC_API_KEY` in the chat server's environment/secret store. It never goes to the browser.
2. Choose the model with `CLAUDE_MODEL` (default `claude-opus-5-5`; cheaper options: `claude-sonnet-5-5`, `claude-haiku-5-5`). Depth/cost with `CLAUDE_EFFORT` (`low|medium|high|xhigh|max`, default `medium`).
3. Start the service. If the key is missing it logs a warning and chat requests return `503 AI_NOT_CONFIGURED`; the UI shows a "not set up" message. Nothing is faked.

## How the integration behaves

- Official `@anthropic-ai/sdk`, `messages.stream`, tool use with MCP tool schemas, multi-turn context built from stored messages, SDK retries (`CLAUDE_MAX_RETRIES`, default 3) for 429/5xx.
- Static system prompt (`AI/prompts/*`) is a cached block; the date/role/digest block is separate so the cache is not invalidated.
- Errors map to user-safe messages (`AI_RATE_LIMITED`, `AI_NOT_CONFIGURED`, `AI_UNREACHABLE`, `AI_OVERLOADED`, `AI_REFUSED`, …); API error bodies are never forwarded.
- Token usage (input incl. cache reads, output) is stored per assistant message and exposed at `GET /chat/usage`; optional per-tenant daily cap `DAILY_TOKEN_LIMIT_PER_TENANT`.
- The code sends no `temperature`, `budget_tokens`, forced `tool_choice` or prefill (rejected by current models).

## Smoke test with a real key

```bash
ANTHROPIC_API_KEY=... npm run dev
# get a token in the browser (AI Chat page) or mint one with the backend's JWT_SECRET, then:
curl -N -H "Authorization: Bearer <jwt>" -H "Content-Type: application/json" \
  -d '{}' http://localhost:5100/chat/conversations
curl -N -H "Authorization: Bearer <jwt>" -H "Content-Type: application/json" \
  -d '{"content":"How many sales orders do we have?"}' http://localhost:5100/chat/conversations/<id>/messages
```

Expect `start`, `tool_start/tool_end` events, `text_delta`s, then `done`.
