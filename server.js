const http = require('http');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const ENV = {};
try { fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split('\n').filter(l => l.trim() && !l.startsWith('#')).forEach(l => { const i = l.indexOf('='); if (i > 0) ENV[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }); } catch {}
const MIMO_KEY = process.env.MIMO_API_KEY || ENV.MIMO_API_KEY;
const PORT = process.env.PORT || ENV.PORT || 3456;
const API = 'https://api.xiaomimimo.com/v1/chat/completions';
const MODEL_OMNI = 'mimo-v2-omni';
const MODEL_TTS = 'mimo-v2-tts';

const TOOLS = [
  { type: 'function', function: { name: 'run_command', description: 'Execute a shell command directly (bash).', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } },
  { type: 'function', function: { name: 'supercli', description: 'Run a supercli command (namespace.resource.action).', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }
];

const SYS = `You are MiMo Agent, a voice assistant by Xiaomi. You can run commands on the machine.
Tools: run_command (direct shell), supercli (structured capabilities).
Use "supercli help --json" to discover supercli capabilities.
Be concise and conversational. Today is ${new Date().toISOString().split('T')[0]}.`;

function send(ws, data) { if (ws.readyState === 1) ws.send(JSON.stringify(data)); }

function runExec(cmd, timeout = 30000) {
  return new Promise(res => {
    const t = setTimeout(() => { try { cp.kill('SIGTERM') } catch {}; res({ stdout: '', stderr: 'Timeout after 30s', exitCode: 1 }); }, timeout);
    const cp = exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => { clearTimeout(t); res({ stdout: stdout?.trim() || '', stderr: stderr?.trim() || '', exitCode: err?.code ?? 0 }); });
  });
}

async function callMiMo(body) {
  const r = await fetch(API, { method: 'POST', headers: { 'api-key': MIMO_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`MiMo API ${r.status}: ${await r.text()}`);
  return r.json();
}

function pcmToWav(pcm, sr) {
  const n = pcm.length * 2, br = sr * 2;
  const h = new ArrayBuffer(44), v = new DataView(h);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, br, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n, true);
  return Buffer.concat([Buffer.from(h), Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

async function handleAudio(ws, pcmBuf, sr) {
  const pcm = new Int16Array(pcmBuf.buffer, pcmBuf.byteOffset, pcmBuf.byteLength / 2);
  if (pcm.length < sr / 4) { send(ws, { type: 'status', state: 'listening' }); return; }
  send(ws, { type: 'status', state: 'thinking' });
  const wavB64 = pcmToWav(pcm, sr).toString('base64');
  const audioMsg = [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wavB64}` } }, { type: 'text', text: 'Process the user voice command.' }];

  try {
    const history = [{ role: 'system', content: SYS }, { role: 'user', content: audioMsg }];
    let loop = true;
    while (loop) {
      const data = await callMiMo({ model: MODEL_OMNI, messages: history, tools: TOOLS, tool_choice: 'auto', max_completion_tokens: 4096, thinking: { type: 'enabled' } });
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('No response from MiMo-Omni');
      if (msg.reasoning_content) send(ws, { type: 'thinking', content: msg.reasoning_content });
      const tcalls = msg.tool_calls || [];
      if (!tcalls.length) {
        if (msg.content) { send(ws, { type: 'content', content: msg.content }); history.push({ role: 'assistant', content: msg.content }); }
        loop = false;
      } else {
        history.push({ role: 'assistant', content: null, tool_calls: tcalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } })) });
        for (const tc of tcalls) {
          const args = JSON.parse(tc.function.arguments || '{}');
          send(ws, { type: 'tool_call', id: tc.id, name: tc.function.name, arguments: args });
          const out = tc.function.name === 'supercli' ? await runExec(`npx supercli ${args.command}`, 60000) : await runExec(args.command);
          const oStr = [out.stdout, out.stderr].filter(Boolean).join('\n') || '(no output)';
          send(ws, { type: 'tool_result', tool_call_id: tc.id, content: oStr });
          history.push({ role: 'tool', tool_call_id: tc.id, content: oStr });
        }
      }
    }
    const last = history[history.length - 1];
    if (last?.role === 'assistant' && last.content) {
      send(ws, { type: 'status', state: 'speaking' });
      try {
        const td = await callMiMo({ model: MODEL_TTS, messages: [{ role: 'assistant', content: last.content }], audio: { format: 'wav', voice: 'mimo_default' } });
        const ab64 = td.choices?.[0]?.message?.audio?.data;
        if (ab64) send(ws, { type: 'audio', data: ab64 });
      } catch (e) { console.error('TTS error:', e.message); }
    }
  } catch (e) { send(ws, { type: 'error', message: e.message }); }
  send(ws, { type: 'status', state: 'listening' });
}

async function handleText(ws, text) {
  send(ws, { type: 'status', state: 'thinking' });
  try {
    const history = [{ role: 'system', content: SYS }, { role: 'user', content: text }];
    let loop = true;
    while (loop) {
      const data = await callMiMo({ model: MODEL_OMNI, messages: history, tools: TOOLS, tool_choice: 'auto', max_completion_tokens: 4096, thinking: { type: 'enabled' } });
      const msg = data.choices?.[0]?.message;
      if (!msg) throw new Error('No response');
      if (msg.reasoning_content) send(ws, { type: 'thinking', content: msg.reasoning_content });
      const tcalls = msg.tool_calls || [];
      if (!tcalls.length) {
        if (msg.content) { send(ws, { type: 'content', content: msg.content }); history.push({ role: 'assistant', content: msg.content }); }
        loop = false;
      } else {
        history.push({ role: 'assistant', content: null, tool_calls: tcalls.map(tc => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments } })) });
        for (const tc of tcalls) {
          const args = JSON.parse(tc.function.arguments || '{}');
          send(ws, { type: 'tool_call', id: tc.id, name: tc.function.name, arguments: args });
          const out = tc.function.name === 'supercli' ? await runExec(`npx supercli ${args.command}`, 60000) : await runExec(args.command);
          const oStr = [out.stdout, out.stderr].filter(Boolean).join('\n') || '(no output)';
          send(ws, { type: 'tool_result', tool_call_id: tc.id, content: oStr });
          history.push({ role: 'tool', tool_call_id: tc.id, content: oStr });
        }
      }
    }
    const last = history[history.length - 1];
    if (last?.role === 'assistant' && last.content) {
      send(ws, { type: 'status', state: 'speaking' });
      try {
        const td = await callMiMo({ model: MODEL_TTS, messages: [{ role: 'assistant', content: last.content }], audio: { format: 'wav', voice: 'mimo_default' } });
        const ab64 = td.choices?.[0]?.message?.audio?.data;
        if (ab64) send(ws, { type: 'audio', data: ab64 });
      } catch (e) { console.error('TTS error:', e.message); }
    }
  } catch (e) { send(ws, { type: 'error', message: e.message }); }
  send(ws, { type: 'status', state: 'listening' });
}

const server = http.createServer((req, res) => {
  if (req.url === '/api/chat') { res.writeHead(200); res.end('Use WebSocket'); return; }
  const file = req.url === '/' ? '/index.html' : req.url;
  const fp = path.join(__dirname, file);
  const ct = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
  try { if (fs.statSync(fp).isFile()) { res.writeHead(200, { 'Content-Type': ct[path.extname(fp)] || 'application/octet-stream' }); fs.createReadStream(fp).pipe(res); return; } } catch {}
  res.writeHead(200, { 'Content-Type': 'text/html' }); fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (req.url === '/ws') wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  else socket.destroy();
});
wss.on('connection', ws => {
  send(ws, { type: 'status', state: 'listening' });
  ws.on('message', (data, isBinary) => {
    if (isBinary) { handleAudio(ws, data, 16000); return; }
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'text') handleText(ws, msg.text);
    } catch {}
  });
});

server.listen(PORT, () => console.log(`mimo-agent STS running at http://localhost:${PORT}`));
