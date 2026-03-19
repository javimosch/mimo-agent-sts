# mimo-agent-sts

Speech-to-speech web UI agent powered by MiMo with command execution support.

## Features

- Voice activation with wake word (`mimo`)
- STT with Groq Whisper fallback to MiMo Omni
- Text + voice interaction
- TTS replies for voice turns
- Command safety guard with approval modes: `Ask`, `Turbo`, `YOLO`
- Runtime controls for language, agent model, and thinking budget
- Per-turn latency metrics (`stt`, `think`, `tts`, `tools`, `total`)

## Requirements

- Node.js 22+
- MiMo API key
- (Optional) Groq API key for faster STT

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create `.env` (or copy from `.env.example`) and set keys:

```bash
MIMO_API_KEY=your_mimo_api_key_here
GROQ_API_KEY=your_groq_api_key_here
PORT=3456
```

3. Start:

```bash
npm start
```

4. Open:

```text
http://localhost:3456
```

## Git Remote

Repository origin:

```text
git@github.com:javimosch/mimo-agent-sts.git
```

## License

MIT
