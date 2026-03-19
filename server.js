const http = require('http');
const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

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

function buildSys(lang) {
  return `You are MiMo Agent, a voice assistant by Xiaomi. You can run commands on the machine.
Tools: run_command (direct shell), supercli (structured capabilities).
Use "supercli help --json" to discover supercli capabilities.
Always respond in ${lang}. Be concise and conversational. Today is ${new Date().toISOString().split('T')[0]}.`;
}

// ── Command Safety Guard ──────────────────────────────────────────────────────
const DESTRUCTIVE = [
  /\brm\b.*\s-(rf|r\s*f)\s/, /\brm\s+(-rf|-r\s+f|--recursive)\s+\//, /\bmkfs\b/,
  /\bdd\b.*\bof\s*=\s*\/dev\//, /:\(\)\{.*\|.*&\s*\};\s*:/, /\bshutdown\b/, /\breboot\b/,
  /\bpoweroff\b/, /\bchmod\b.*\s777\s+\//, /\bchown\b.*\s-R\s+.*\s\//,
  />\s*\/etc\/passwd/, />\s*\/etc\/shadow/, /\biptables\b.*\s-F\b/,
  /\bsystemctl\b.*\sdisable\b/, /\bdd\b.*\bif\s*=\s*\/dev\/zero\b.*\bbs\b/,
  /\binit\s+0\b/, /\binit\s+6\b/, /\bhalt\b/
];
const RISKY = [
  /\brm\b/, /\brmdir\b/, /\bmv\b/, /\bcp\b.*\s-r\b/, /\bchmod\b/, /\bchown\b/,
  /\bapt\b.*\b(remove|purge|autoremove)\b/, /\byum\b.*\bremove\b/, /\bdnf\b.*\bremove\b/,
  /\bnpm\b.*\b(uninstall|remove)\b/, /\bpip\b.*\buninstall\b/,
  /\bdocker\b.*\b(rm|rmi|stop|kill)\b/, /\bkubectl\b.*\bdelete\b/,
  /\bgit\b.*\b(reset\s+--hard|clean\s+-fd|push\s+--force|branch\s+-D)\b/,
  /\bsystemctl\b.*\bstop\b/, /\bservice\b.*\bstop\b/, /\bkill\b/, /\bkillall\b/,
  /\buserdel\b/, /\bgroupdel\b/, /\bcrontab\b.*\s-r\b/,
  /\btar\b.*\b--delete\b/, /\bsed\b.*\s-i\b/, /\btee\b/,
  /\becho\b.*>\s*\//, /\btruncate\b/
];

function classifyCommand(cmd) {
  for (const p of DESTRUCTIVE) if (p.test(cmd)) return 'blocked';
  for (const p of RISKY) if (p.test(cmd)) return 'risky';
  return 'safe';
}

function send(ws, data) { if (ws.readyState === 1) ws.send(JSON.stringify(data)); }

function runExec(cmd, timeout = 30000) {
  return new Promise(res => {
    const t = setTimeout(() => { try { cp.kill('SIGTERM') } catch {}; res({ stdout: '', stderr: 'Timeout after 30s', exitCode: 1 }); }, timeout);
    const cp = exec(cmd, { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => { clearTimeout(t); res({ stdout: stdout?.trim() || '', stderr: stderr?.trim() || '', exitCode: err?.code ?? 0 }); });
  });
}

async function callMiMo(body, timeoutMs = 30000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(API, { method: 'POST', headers: { 'api-key': MIMO_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal });
    if (!r.ok) { const errText = await r.text(); throw new Error(`MiMo API ${r.status}: ${errText.slice(0, 200)}`); }
    return r.json();
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('MiMo API timeout (30s)');
    throw new Error(`MiMo API error: ${e.message}`);
  } finally { clearTimeout(t); }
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

// ── Approval flow ─────────────────────────────────────────────────────────────
function waitForApproval(ws, pendingApprovals, tcId, name, args) {
  const cmd = args.command || JSON.stringify(args);
  const risk = classifyCommand(cmd);

  if (risk === 'blocked') {
    send(ws, { type: 'blocked', tool_call_id: tcId, command: cmd, message: `Command blocked: ${cmd}` });
    return { approved: false, risk };
  }

  const mode = ws.approvalMode || 'turbo';
  if (mode === 'yolo') return { approved: true, risk };
  if (mode === 'turbo' && risk === 'safe') return { approved: true, risk };

  // Ask mode (or Turbo + risky) — need user approval
  const id = crypto.randomBytes(6).toString('hex');
  send(ws, { type: 'cmd_approval', id, tool_call_id: tcId, name, arguments: args, risk });
  return new Promise(resolve => { pendingApprovals.set(id, resolve); });
}

// ── Handlers ──────────────────────────────────────────────────────────────────
async function handleAudio(ws, pcmBuf, sr, pendingApprovals) {
  const pcm = new Int16Array(pcmBuf.buffer, pcmBuf.byteOffset, pcmBuf.byteLength / 2);
  if (pcm.length < sr / 4) { send(ws, { type: 'status', state: 'listening' }); return; }
  send(ws, { type: 'status', state: 'transcribing' });
  const wavB64 = pcmToWav(pcm, sr).toString('base64');

  try {
    const td = await callMiMo({
      model: MODEL_OMNI,
      messages: [
        { role: 'system', content: 'You are a speech-to-text engine. Just output the exact text you hear in the audio, nothing else. No commentary, no formatting.' },
        { role: 'user', content: [
          { type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${wavB64}` } },
          { type: 'text', text: 'Transcribe the audio.' }
        ]}
      ],
      max_completion_tokens: 200,
      thinking: { type: 'disabled' }
    });
    const transcription = td.choices?.[0]?.message?.content?.trim() || '';
    if (!transcription) { send(ws, { type: 'status', state: 'listening' }); return; }

    const lower = transcription.toLowerCase();
    const idx = lower.indexOf('mimo');
    if (idx === -1) { send(ws, { type: 'status', state: 'listening' }); return; }

    let command = transcription.slice(idx + 4).trim().replace(/^[,:\.\-\s]+/, '').trim();
    if (!command) { send(ws, { type: 'transcript', text: transcription }); handleText(ws, 'The user said just "mimo" to get your attention. Say hi briefly.', pendingApprovals); return; }

    send(ws, { type: 'transcript', text: transcription });
    handleText(ws, command, pendingApprovals).catch(e => console.error('handleText error:', e.message));
  } catch (e) { send(ws, { type: 'error', message: e.message }); send(ws, { type: 'status', state: 'listening' }); }
}

async function handleText(ws, text, pendingApprovals) {
  send(ws, { type: 'status', state: 'thinking' });
  try {
    const history = [{ role: 'system', content: buildSys(ws.lang || 'English') }, { role: 'user', content: text }];
    let loop = true, round = 0;
    while (loop) {
      round++;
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
          let args;
          try { args = JSON.parse(tc.function?.arguments || '{}'); } catch(e) { args = { command: tc.function?.arguments || '' }; }
          send(ws, { type: 'tool_call', id: tc.id, name: tc.function?.name || 'unknown', arguments: args });

          // Safety guard
          const result = await waitForApproval(ws, pendingApprovals, tc.id, tc.function?.name || 'unknown', args);
          if (!result.approved) {
            const errMsg = result.risk === 'blocked' ? `Command blocked for safety: ${args.command || JSON.stringify(args)}` : `Command denied by user: ${args.command || JSON.stringify(args)}`;
            send(ws, { type: 'tool_result', tool_call_id: tc.id, content: errMsg });
            history.push({ role: 'tool', tool_call_id: tc.id, content: errMsg });
            continue;
          }

          const out = tc.function?.name === 'supercli' ? await runExec(`npx supercli ${args.command}`, 60000) : await runExec(args.command);
          const oStr = [out.stdout, out.stderr].filter(Boolean).join('\n') || '(no output)';
          send(ws, { type: 'tool_result', tool_call_id: tc.id, content: oStr });
          history.push({ role: 'tool', tool_call_id: tc.id, content: oStr });
        }
      }
      if (round > 10) { loop = false; }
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
  } catch (e) { console.error('handleText error:', e.message); send(ws, { type: 'error', message: e.message }); }
  send(ws, { type: 'status', state: 'listening' });
}

// ── Server ────────────────────────────────────────────────────────────────────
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
  ws.approvalMode = 'turbo';
  ws.lang = 'English';
  const pendingApprovals = new Map();
  send(ws, { type: 'mode', mode: ws.approvalMode });
  send(ws, { type: 'lang', lang: ws.lang });
  send(ws, { type: 'status', state: 'listening' });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { handleAudio(ws, data, 16000, pendingApprovals); return; }
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'text') handleText(ws, msg.text, pendingApprovals);
      if (msg.type === 'set_mode' && ['ask', 'turbo', 'yolo'].includes(msg.mode)) {
        ws.approvalMode = msg.mode;
        send(ws, { type: 'mode', mode: ws.approvalMode });
      }
      if (msg.type === 'set_lang' && typeof msg.lang === 'string') {
        ws.lang = msg.lang.slice(0, 30);
        send(ws, { type: 'lang', lang: ws.lang });
      }
      if (msg.type === 'approval' && msg.id && pendingApprovals.has(msg.id)) {
        pendingApprovals.get(msg.id)({ approved: !!msg.approved, risk: msg.approved ? 'risky' : 'denied' });
        pendingApprovals.delete(msg.id);
      }
    } catch {}
  });
});

server.listen(PORT, () => console.log(`mimo-agent STS running at http://localhost:${PORT}`));
