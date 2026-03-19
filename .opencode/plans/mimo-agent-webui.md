# mimo-agent WebUI — Implementation Plan

## Overview

Build a Node.js web UI agent that uses MiMo LLM (xiaomimimo.com) for reasoning and `npx supercli` for command execution on the host machine.

## Architecture

```
Browser ←SSE→ Node.js server ←POST→ MiMo API (xiaomimimo.com)
                    ↓ (tool_calls)
              child_process.exec("npx supercli -- <cmd>")
                    ↓
              stdout/stderr → MiMo → final response → browser
```

## Files

| File | ~LOC | Purpose |
|---|---|---|
| `server.js` | 200 | HTTP server, MiMo API proxy, command executor |
| `index.html` | 230 | Dark terminal chat UI |
| `package.json` | 8 | Project metadata, start script |
| `.env` | 2 | MiMo API key, port |

**Total: ~440 LOC**

## Dependencies

**None.** Zero npm dependencies. Uses:
- `node:http` (built-in HTTP server)
- `node:child_process` (command execution)
- Manual `.env` parsing (no dotenv needed)
- Manual SSE streaming (no ws needed)
- Tailwind CSS via CDN for styling

## Key Design Decisions

1. **SSE for streaming** — Server sends progressive updates to browser via Server-Sent Events (not WebSocket)
2. **Non-streaming MiMo API** — Used for reliability with tool call loops; SSE from server provides UX feel
3. **Tool call loop** — If MiMo returns `tool_calls`, execute commands and re-submit until final content
4. **Command execution** — Via `npx supercli -- <escaped_command>` per user spec, with 30s timeout
5. **MiMo API key** — Header `api-key` (not `Authorization: Bearer`)
6. **Model** — `mimo-v2-pro` (supports function calling, OpenAI-compatible)
7. **Thinking mode** — Enabled by default; reasoning_content shown in UI

## Tool Definition (passed to MiMo)

```json
{
  "type": "function",
  "function": {
    "name": "run_command",
    "description": "Execute a shell command on the machine via supercli. Returns stdout, stderr, and exit code.",
    "parameters": {
      "type": "object",
      "properties": {
        "command": {
          "type": "string",
          "description": "The shell command to execute"
        }
      },
      "required": ["command"]
    }
  },
  "strict": true
}
```

## SSE Message Types

- `{type:"thinking",content}` — Model reasoning
- `{type:"content",content}` — Response text
- `{type:"tool_call",id,name,arguments}` — Command being executed
- `{type:"tool_result",tool_call_id,content}` — Command output
- `{type:"done"}` — Stream complete
- `{type:"error",message}` — Error

## UI Features

- Dark terminal theme (Tailwind CDN + custom CSS)
- Chat bubbles (user right, assistant left)
- Command output cards with copy button
- Loading indicator during API calls
- Stop/cancel button via AbortController
- Auto-scroll, Enter-to-send, textarea auto-resize
- API key prompt if `.env` not configured

## MiMo API Configuration

- Endpoint: `https://api.xiaomimimo.com/v1/chat/completions`
- Model: `mimo-v2-pro`
- Header: `api-key: <key>` (not Authorization Bearer)
- Streaming: disabled (non-streaming for tool call reliability)
- Thinking: enabled

## Execution Flow

1. User types message → added to conversation
2. Server sends POST to MiMo API with messages + tools
3. If response has `tool_calls`:
   - Execute each command via `npx supercli -- <cmd>`
   - Send tool results back to MiMo
   - Loop until no more tool calls
4. Final content streamed to browser via SSE
5. Conversation history maintained server-side

## Safety

- 30-second command timeout
- Shell argument escaping via single-quote wrapping
- API key stored in `.env` (not in code)
- No commands executed without user interaction

## Launch

```bash
npm start
# Opens http://localhost:3456
```
