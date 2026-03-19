# mimo-agent STS (Speech-to-Speech) — Revised Plan

## Problem

The initial build was text-only. The user requested an STS (Speech-to-Speech) assistant with Voice Activity Detection.

## Architecture

```
Browser mic → AudioContext → Energy VAD → WebSocket (raw PCM)
                                                          ↓
                                                    server.js
                                                    ├→ Build WAV from PCM
                                                    ├→ POST MiMo-Omni (audio input)
                                                    ├→ Tool call loop (run_command / supercli)
                                                    ├→ POST MiMo-TTS (text → speech)
                                                    └→ WebSocket (base64 WAV) → Browser plays
```

## Audio Pipeline

### Input (Mic → Server)
1. Browser: `navigator.mediaDevices.getUserMedia` (16kHz mono)
2. AudioContext → ScriptProcessorNode (4096 buffer)
3. Energy-based VAD: RMS threshold + hysteresis + hangover timer
4. On speech end: send accumulated raw PCM (Int16Array) via WebSocket binary message
5. Server: convert PCM → WAV (16kHz, 16-bit, mono) → base64

### MiMo-Omni (Audio → Text)
```json
POST /v1/chat/completions
{
  "model": "mimo-v2-omni",
  "messages": [{
    "role": "user",
    "content": [
      {"type": "input_audio", "input_audio": {"data": "<base64_wav>"}},
      {"type": "text", "text": "Process the user's voice command."}
    ]
  }],
  "tools": [...run_command, supercli...],
  "max_completion_tokens": 4096
}
```
Tool call loop identical to text version.

### MiMo-TTS (Text → Audio)
```json
POST /v1/chat/completions
{
  "model": "mimo-v2-tts",
  "messages": [{"role": "user", "content": "<response_text>"}],
  "audio": {"format": "wav", "voice": "mimo_default"}
}
```
Response: `choices[0].message.audio.data` (base64 WAV)

### Output (Server → Browser)
1. Server sends `{"type":"audio","data":"<base64_wav>"}` via WebSocket
2. Browser: `decodeAudioData` → `AudioBufferSourceNode.start()`

## Voice Activity Detection (no dependencies)

Energy-based, runs entirely in browser AudioContext:

```
Algorithm:
  1. ScriptProcessorNode captures raw Float32 audio buffers
  2. RMS = sqrt(sum(samples²) / N)
  3. Smoothed: rms = 0.3 * prev + 0.7 * current
  4. State machine:
     - IDLE: if rms > 0.02 → SPEAKING, start recording
     - SPEAKING: if rms < 0.01 for 800ms → IDLE, send audio
  5. Push-to-talk button as fallback
```

## WebSocket Protocol

| Direction | Type | Payload |
|-----------|------|---------|
| C→S | `audio` | raw PCM (binary ArrayBuffer) |
| C→S | `text` | `{text}` (text mode fallback) |
| C→S | `config` | `{sampleRate: 16000}` |
| S→C | `thinking` | `{content}` |
| S→C | `content` | `{content}` |
| S→C | `tool_call` | `{id, name, arguments}` |
| S→C | `tool_result` | `{tool_call_id, content}` |
| S→C | `audio` | `{data: base64_wav}` |
| S→C | `status` | `{state: "listening"|"thinking"|"speaking"} |
| S→C | `error` | `{message}` |

## Files

| File | ~LOC | Purpose |
|------|------|---------|
| `server.js` | 250 | HTTP + WebSocket + MiMo API + command executor |
| `index.html` | 280 | Voice UI: mic capture, VAD, audio playback, chat history |
| `package.json` | 8 | `ws` dependency + start script |
| `.env` | 2 | MiMo API key + port |

**Total: ~540 LOC, 1 dependency (`ws`)**

## Dependencies

- `ws` (0 transitive deps) — WebSocket server
- Browser-native: AudioContext, MediaRecorder, WebSocket, fetch
- CDN: Tailwind CSS for UI styling
- No VAD library — custom energy-based VAD in ~40 lines

## UI Design

- **Top**: Status indicator (listening/thinking/speaking) with animated dot
- **Center**: Audio waveform visualization (simple bar animation from AnalyserNode)
- **Bottom**: Chat transcript (collapsible) with tool call cards
- **Floating**: Push-to-talk button (fallback for VAD)
- **Microphone icon**: Pulses when listening

## Safety / Limits

- 30s command timeout (same as text version)
- Shell argument escaping (same)
- Max 60s audio recording per utterance
- WAV max ~10MB per utterance
- API key in `.env`

## Launch

```bash
npm install && npm start
# http://localhost:3456
```
