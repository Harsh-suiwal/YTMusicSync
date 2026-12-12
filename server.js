const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 3000;
// yt-dlp location: worked out at startup by findYtdlp() below (fixes "spawn yt-dlp ENOENT")
let YTDLP = process.env.YTDLP || 'yt-dlp';
let YTDLP_PRE = []; // extra leading args, e.g. when running as "python -m yt_dlp"
const COOKIES = process.env.COOKIES_BROWSER || '';
const CACHE = path.join(__dirname, 'cache');
const DEVFILE = path.join(__dirname, 'devices.json');
const LEAD_MS = 2500; // time given to every device to load before playback starts

fs.mkdirSync(CACHE, { recursive: true });

// ---------- persisted per-device settings (offset, mute, name) ----------
let store = {};
try { store = JSON.parse(fs.readFileSync(DEVFILE, 'utf8')); } catch {}
const saveStore = () => fs.writeFile(DEVFILE, JSON.stringify(store, null, 2), () => {});

// ---------- http ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/audio/:id', async (req, res) => {
  const id = req.params.id;
  if (!/^[\w-]{6,20}$/.test(id)) return res.sendStatus(400);
  try {
    await ensure(id);
    res.sendFile(path.join(CACHE, findFile(id))); // sendFile handles Range requests (seeking)
  } catch (e) {
    console.error('audio error', id, e.message);
    res.sendStatus(502);
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---------- yt-dlp helpers ----------
const cookieArgs = () => (COOKIES ? ['--cookies-from-browser', COOKIES] : []);

function findFile(id) {
  return fs.readdirSync(CACHE).find(f => f.startsWith(id + '.') && !f.endsWith('.part') && !f.endsWith('.ytdl'));
}

const inflight = new Map();
function ensure(id) {
  if (findFile(id)) return Promise.resolve();
  if (inflight.has(id)) return inflight.get(id);
  const p = new Promise((resolve, reject) => {
    const args = ['-f', 'bestaudio[ext=m4a]/bestaudio', '--no-playlist',
      '-o', path.join(CACHE, '%(id)s.%(ext)s'), ...cookieArgs(),
      'https://www.youtube.com/watch?v=' + id];
    const proc = spawn(YTDLP, [...YTDLP_PRE, ...args]);
    let err = '';
    proc.stderr.on('data', d => (err += d));
    proc.on('error', e => reject(e.code === 'ENOENT' ? new Error(`yt-dlp not found (tried "${YTDLP}")`) : e));
    proc.on('close', code => (code === 0 && findFile(id) ? resolve() : reject(new Error(err.slice(-300) || 'yt-dlp failed'))));
  }).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

function importPlaylist(url) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, [...YTDLP_PRE, '--flat-playlist', '-J', ...cookieArgs(), url], { maxBuffer: 200 * 1024 * 1024 }, (err, out) => {
      if (err) return reject(err.code === 'ENOENT' ? new Error(`yt-dlp not found (tried "${YTDLP}"). See the server console.`) : err);
      const j = JSON.parse(out);
      const entries = j.entries || [j];
      resolve(entries.filter(e => e && e.id).map(e => ({ id: e.id, title: e.title || e.id, duration: e.duration || 0 })));
    });
  });
}

// ---------- playback state ----------
let queue = [];
let cur = -1;
let loading = false;
let play = { playing: false, anchor: 0, pausedPos: 0 };

const position = () => (play.playing ? (Date.now() - play.anchor) / 1000 : play.pausedPos);

function stateMsg() {
  return { type: 'state', queue, cur, track: queue[cur] || null, loading, playing: play.playing, anchor: play.anchor, pausedPos: play.pausedPos };
}
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
const broadcast = m => wss.clients.forEach(ws => send(ws, m));
const broadcastState = () => broadcast(stateMsg());

function devicesMsg() {
  const list = [];
  wss.clients.forEach(ws => {
    if (!ws.dev) return;
    const s = store[ws.dev.id] || {};
    list.push({ id: ws.dev.id, name: s.name || ws.dev.name, rtt: ws.dev.rtt, offset: s.offset || 0, muted: !!s.muted });
  });
  return { type: 'devices', devices: list };
}
const broadcastDevices = () => broadcast(devicesMsg());

async function playIndex(i) {
  if (i < 0 || i >= queue.length) {
    play = { playing: false, anchor: 0, pausedPos: 0 };
    loading = false;
    return broadcastState();
  }
  cur = i; loading = true;
  play = { playing: false, anchor: 0, pausedPos: 0 };
  broadcastState();
  try { await ensure(queue[i].id); }
  catch (e) {
    loading = false;
    broadcast({ type: 'error', message: 'Could not fetch audio: ' + e.message });
    return broadcastState();
  }
  if (cur !== i) return; // user jumped elsewhere meanwhile
  loading = false;
  play = { playing: true, anchor: Date.now() + LEAD_MS, pausedPos: 0 };
  broadcastState();
  if (queue[i + 1]) ensure(queue[i + 1].id).catch(() => {}); // prefetch next
}

function toggle() {
  if (cur < 0 && queue.length) return playIndex(0);
  if (loading || cur < 0) return;
  if (play.playing) {
    play = { playing: false, anchor: 0, pausedPos: Math.max(0, position()) };
  } else {
    play = { playing: true, anchor: Date.now() + 700 - play.pausedPos * 1000, pausedPos: 0 };
  }
  broadcastState();
}

function seek(pos) {
  if (cur < 0 || loading) return;
  pos = Math.max(0, pos);
  if (play.playing) play.anchor = Date.now() + 700 - pos * 1000;
  else play.pausedPos = pos;
  broadcastState();
}

// ---------- websocket ----------
wss.on('connection', ws => {
  ws.dev = null;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'ping': return send(ws, { type: 'pong', t0: m.t0, ts: Date.now() });
      case 'hello': {
        const id = String(m.id).slice(0, 40), name = String(m.name || 'Device').slice(0, 30);
        ws.dev = { id, name, rtt: 0 };
        store[id] = Object.assign({ offset: 0, muted: false }, store[id], { name });
        saveStore();
        send(ws, { type: 'settings', offset: store[id].offset, muted: store[id].muted });
        send(ws, stateMsg());
        return broadcastDevices();
      }
      case 'stat': if (ws.dev) { ws.dev.rtt = Math.round(m.rtt); broadcastDevices(); } return;
      case 'play': return playIndex(m.index | 0);
      case 'toggle': return toggle();
      case 'next': return playIndex(cur + 1);
      case 'prev': return playIndex(position() > 3 ? cur : cur - 1);
      case 'seek': return seek(+m.pos || 0);
      case 'ended':
        // many devices report this; only the one matching the current anchor advances the queue
        if (m.anchor === play.anchor && play.playing && cur === m.cur) playIndex(cur + 1);
        return;
      case 'import':
        return importPlaylist(String(m.url)).then(items => {
          if (!items.length) throw new Error('No tracks found');
          queue = items; cur = -1;
          broadcast({ type: 'info', message: `Imported ${items.length} tracks` });
          return playIndex(0);
        }).catch(e => send(ws, { type: 'error', message: 'Import failed: ' + e.message.slice(0, 200) }));
      case 'setDevice': {
        const s = store[m.id]; if (!s) return;
        if (typeof m.offset === 'number') s.offset = Math.max(-2000, Math.min(2000, Math.round(m.offset)));
        if (typeof m.muted === 'boolean') s.muted = m.muted;
        saveStore();
        wss.clients.forEach(c => c.dev && c.dev.id === m.id && send(c, { type: 'settings', offset: s.offset, muted: s.muted }));
        return broadcastDevices();
      }
    }
  });
  ws.on('close', broadcastDevices);
});

// =====================================================================
// ADDED: find yt-dlp even when it isn't on this process's PATH
// (winget / pip / scoop installs often aren't visible to a server started
// from an old terminal, pm2, or an IDE). Order:
//   1. YTDLP env var (full path)   2. ./bin or next to server.js
//   3. known install folders        4. where / which
//   5. python -m yt_dlp             6. download yt-dlp into ./bin
// =====================================================================
const { execFileSync } = require('child_process');
const https = require('https');
const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? 'yt-dlp.exe' : 'yt-dlp';
const BIN = path.join(__dirname, 'bin');

function works(cmd, pre = []) {
  try { return execFileSync(cmd, [...pre, '--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, windowsHide: true }).toString().trim() || 'ok'; }
  catch { return null; }
}
function globDirs(dir, re) {
  try { return fs.readdirSync(dir).filter(n => re.test(n)).map(n => path.join(dir, n)); } catch { return []; }
}
function candidatePaths() {
  const env = process.env, list = [];
  if (env.YTDLP) list.push(env.YTDLP);
  list.push(path.join(BIN, EXE), path.join(__dirname, EXE));
  if (IS_WIN) {
    const la = env.LOCALAPPDATA || '', ad = env.APPDATA || '', home = env.USERPROFILE || '';
    list.push(path.join(la, 'Microsoft', 'WinGet', 'Links', EXE));
    for (const d of globDirs(path.join(la, 'Microsoft', 'WinGet', 'Packages'), /^yt-dlp\.yt-dlp/i)) {
      list.push(path.join(d, EXE));
      for (const sub of globDirs(d, /.*/)) list.push(path.join(sub, EXE));
    }
    list.push(path.join(env.ProgramFiles || 'C:\\Program Files', 'WinGet', 'Links', EXE));
    list.push(path.join(home, 'scoop', 'shims', EXE), path.join(env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', EXE));
    for (const py of [...globDirs(path.join(ad, 'Python'), /^Python3/i), ...globDirs(path.join(la, 'Programs', 'Python'), /^Python3/i)])
      list.push(path.join(py, 'Scripts', EXE));
  } else {
    const home = process.env.HOME || '';
    list.push('/usr/local/bin/yt-dlp', '/opt/homebrew/bin/yt-dlp', '/usr/bin/yt-dlp', path.join(home, '.local', 'bin', 'yt-dlp'));
  }
  return list;
}
function onPath() {
  try {
    const out = execFileSync(IS_WIN ? 'where' : 'which', ['yt-dlp'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString();
    return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch { return []; }
}
function download(url, dest, hops = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'musicsync' } }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 6) {
        res.resume(); return resolve(download(new URL(res.headers.location, url).href, dest, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const tmp = dest + '.part', out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => out.close(() => { fs.renameSync(tmp, dest); resolve(); }));
      out.on('error', reject);
    }).on('error', reject);
  });
}
async function findYtdlp() {
  const tried = [];
  for (const c of [...candidatePaths(), ...onPath(), 'yt-dlp']) {
    if (tried.includes(c)) continue;
    tried.push(c);
    if (c !== 'yt-dlp' && !fs.existsSync(c)) continue;
    const v = works(c);
    if (v) { YTDLP = c; YTDLP_PRE = []; return console.log(`  yt-dlp ${v}: ${c}`); }
  }
  for (const py of IS_WIN ? ['py', 'python', 'python3'] : ['python3', 'python']) {
    const v = works(py, ['-m', 'yt_dlp']);
    if (v) { YTDLP = py; YTDLP_PRE = ['-m', 'yt_dlp']; return console.log(`  yt-dlp ${v}: ${py} -m yt_dlp`); }
  }
  // last resort: fetch the official standalone build into ./bin
  const asset = IS_WIN ? 'yt-dlp.exe' : process.platform === 'darwin' ? 'yt-dlp_macos' : 'yt-dlp';
  const dest = path.join(BIN, EXE);
  console.log('  yt-dlp not found anywhere, downloading the official build into ' + dest + ' ...');
  try {
    fs.mkdirSync(BIN, { recursive: true });
    await download('https://github.com/yt-dlp/yt-dlp/releases/latest/download/' + asset, dest);
    if (!IS_WIN) fs.chmodSync(dest, 0o755);
    const v = works(dest);
    if (!v) throw new Error('downloaded file does not run');
    YTDLP = dest; YTDLP_PRE = [];
    console.log(`  yt-dlp ${v}: ${dest}`);
  } catch (e) {
    console.error('  !! yt-dlp is missing and the download failed (' + e.message + ').');
    console.error('     Fix: put yt-dlp.exe in ' + BIN + ' or set YTDLP to its full path in ecosystem.config.js.');
  }
}
findYtdlp();

// =====================================================================
// ADDED: local files (drag & drop / file picker) — audio and video.
// Files are saved into the cache as <id>.<ext>, so the existing /audio/:id
// route, ensure() and the whole sync engine work on them unchanged.
// =====================================================================
const crypto = require('crypto');
const { pipeline } = require('stream');
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba'];
const VIDEO_EXT = ['mp4', 'm4v', 'webm', 'mkv', 'mov'];

app.post('/upload', (req, res) => {
  const name = path.basename(String(req.query.name || 'file')).slice(0, 200);
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!AUDIO_EXT.includes(ext) && !VIDEO_EXT.includes(ext)) {
    req.resume();
    return res.status(415).json({ error: `.${ext || '?'} is not supported. Use ${[...AUDIO_EXT, ...VIDEO_EXT].join(', ')}` });
  }
  const id = 'lf' + crypto.randomBytes(6).toString('hex'); // 14 chars, passes the /audio/:id check, never clashes with YT ids (11)
  const final = path.join(CACHE, `${id}.${ext}`);
  const tmp = final + '.part'; // findFile() ignores .part files
  pipeline(req, fs.createWriteStream(tmp), err => {
    if (err) { fs.unlink(tmp, () => {}); if (!res.headersSent) res.status(500).json({ error: 'Upload failed' }); return; }
    fs.renameSync(tmp, final);
    const track = { id, title: path.basename(name, path.extname(name)), duration: 0, local: true, video: VIDEO_EXT.includes(ext) };
    // start right away if nothing is playing (empty queue, or the queue already finished)
    const idle = cur < 0 || (!play.playing && !loading && play.pausedPos === 0 && cur >= queue.length - 1);
    queue.push(track);
    if (idle) playIndex(queue.length - 1); else broadcastState();
    res.json({ ok: true, track });
  });
});

// =====================================================================
// ADDED: any YouTube link (video, Shorts, youtu.be, YT Music, playlist)
// -> "Play now" or "Add to queue", optionally with the video.
// Sound-only tracks use the normal YT path (ensure() downloads on play).
// With video, the PC downloads an mp4 into the cache first, then it is
// queued as a local video track, so the existing sync engine plays it.
// =====================================================================
const isIdle = () => cur < 0 || (!play.playing && !loading && play.pausedPos === 0 && cur >= queue.length - 1);
const isSingle = url => /youtu\.be\/|[?&]v=|\/shorts\/|\/live\//.test(url) && !/\/playlist\?/.test(url);

function resolveLink(url) {
  return new Promise((resolve, reject) => {
    const args = [...YTDLP_PRE, '--flat-playlist', '-J', ...(isSingle(url) ? ['--no-playlist'] : []), ...cookieArgs(), url];
    execFile(YTDLP, args, { maxBuffer: 200 * 1024 * 1024, windowsHide: true }, (err, out, errOut) => {
      if (err) return reject(new Error(err.code === 'ENOENT' ? `yt-dlp not found (tried "${YTDLP}")` : String(errOut || err.message).trim().split('\n').pop()));
      let j; try { j = JSON.parse(out); } catch { return reject(new Error('Could not read yt-dlp output')); }
      const entries = (j.entries || [j]).filter(e => e && e.id);
      if (entries.some(e => e.live_status === 'is_live' || e.is_live)) return reject(new Error('Live streams can\'t be synced (they never end)'));
      resolve(entries.map(e => ({ id: e.id, title: e.title || e.id, duration: e.duration || 0 })));
    });
  });
}

// ---- ffmpeg: YouTube serves video and sound as separate streams; ffmpeg joins them ----
// Found like yt-dlp (FFMPEG env, ./bin, winget, scoop, choco, PATH); if missing it is
// downloaded once into ./bin (yt-dlp's own ffmpeg build) the first time a video is requested.
function ffmpegRuns(cmd) {
  try { execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 15000, windowsHide: true }); return true; } catch { return false; }
}
function findFileDeep(dir, name, depth = 4) {
  if (depth < 0) return null;
  let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of list) if (e.isFile() && e.name.toLowerCase() === name) return path.join(dir, e.name);
  for (const e of list) if (e.isDirectory()) { const f = findFileDeep(path.join(dir, e.name), name, depth - 1); if (f) return f; }
  return null;
}
function findFfmpeg() {
  const FF = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg', env = process.env, list = [];
  if (env.FFMPEG) list.push(env.FFMPEG);
  list.push(path.join(BIN, FF), findFileDeep(path.join(BIN, 'ffmpeg'), FF));
  if (IS_WIN) {
    const la = env.LOCALAPPDATA || '';
    list.push(path.join(la, 'Microsoft', 'WinGet', 'Links', FF));
    for (const d of globDirs(path.join(la, 'Microsoft', 'WinGet', 'Packages'), /ffmpeg/i)) list.push(findFileDeep(d, FF));
    list.push(path.join(env.USERPROFILE || '', 'scoop', 'shims', FF), path.join(env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin', FF));
    list.push('C:\\ffmpeg\\bin\\ffmpeg.exe');
  } else list.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg');
  for (const c of list) if (c && fs.existsSync(c) && ffmpegRuns(c)) return c;
  return ffmpegRuns('ffmpeg') ? 'ffmpeg' : null;
}
let ffmpegPath, ffmpegPromise = null;
function getFfmpeg() {
  if (ffmpegPath !== undefined) return Promise.resolve(ffmpegPath);
  if (ffmpegPromise) return ffmpegPromise;
  ffmpegPromise = (async () => {
    let f = findFfmpeg();
    if (!f && (IS_WIN || process.platform === 'linux')) {
      const asset = IS_WIN ? 'ffmpeg-master-latest-win64-gpl.zip' : 'ffmpeg-master-latest-linux64-gpl.tar.xz';
      const arch = path.join(BIN, asset), out = path.join(BIN, 'ffmpeg');
      console.log('  ffmpeg not found, downloading it once (~200 MB) into ' + out + ' ...');
      broadcast({ type: 'info', message: 'Getting ffmpeg for videos (one-time, ~200 MB, please wait)…' });
      try {
        fs.mkdirSync(out, { recursive: true });
        await download('https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/' + asset, arch);
        execFileSync('tar', ['-xf', arch, '-C', out], { stdio: 'ignore', windowsHide: true }); // Windows 10+ ships tar, which reads zip
        fs.unlink(arch, () => {});
        f = findFfmpeg();
      } catch (e) { console.error('  !! ffmpeg download failed: ' + e.message); }
    }
    console.log(f ? '  ffmpeg: ' + f : '  !! no ffmpeg: videos limited to single-file formats. Fix: winget install Gyan.FFmpeg');
    ffmpegPath = f;
    ffmpegPromise = null;
    return f;
  })();
  return ffmpegPromise;
}

const videoInflight = new Map();
function ensureVideo(ytid) {
  const id = 'yv' + ytid; // separate cache file from the sound-only download
  if (findFile(id)) return Promise.resolve(id);
  if (videoInflight.has(id)) return videoInflight.get(id);
  const p = getFfmpeg().then(ff => new Promise((resolve, reject) => {
    // Prefer H.264 + AAC (plays everywhere, incl. Android); otherwise any codec, merged into mp4.
    const fmt = ff
      ? 'bv*[height<=720][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/bv*+ba/b'
      : 'b[height<=720][ext=mp4]/b[ext=mp4]/b';
    const args = [...YTDLP_PRE, '-f', fmt, '--no-playlist', '--merge-output-format', 'mp4',
      ...(ff && ff !== 'ffmpeg' ? ['--ffmpeg-location', ff] : []),
      '-o', path.join(CACHE, 'yv%(id)s.%(ext)s'), ...cookieArgs(), 'https://www.youtube.com/watch?v=' + ytid];
    const proc = spawn(YTDLP, args, { windowsHide: true });
    let err = '';
    proc.stderr.on('data', d => (err += d));
    proc.on('error', e => reject(e.code === 'ENOENT' ? new Error(`yt-dlp not found (tried "${YTDLP}")`) : e));
    proc.on('close', code => {
      if (code === 0 && findFile(id)) return resolve(id);
      let msg = err.trim().split('\n').pop() || 'video download failed';
      if (!ff && /format is not available/i.test(msg)) msg = 'this video needs ffmpeg and it could not be set up. Run: winget install Gyan.FFmpeg, then restart the server';
      reject(new Error(msg));
    });
  })).finally(() => videoInflight.delete(id));
  videoInflight.set(id, p);
  return p;
}

// put tracks in the queue: "now" = right after the current one and start it, "queue" = at the end
function enqueue(tracks, mode) {
  if (!tracks.length) return;
  if (mode === 'now') {
    const at = Math.max(0, cur + 1);
    queue.splice(at, 0, ...tracks);
    return playIndex(at);
  }
  const idle = isIdle(), at = queue.length;
  queue.push(...tracks);
  if (idle) return playIndex(at);
  broadcastState();
  if (!tracks[0].video) ensure(tracks[0].id).catch(() => {}); // get it ready
}

async function addLink(ws, url, mode, withVideo) {
  const items = await resolveLink(url);
  if (!items.length) throw new Error('Nothing playable found in that link');
  const what = items.length === 1 ? `"${items[0].title}"` : `${items.length} tracks`;
  if (!withVideo) {
    enqueue(items, mode);
    return broadcast({ type: 'info', message: (mode === 'now' ? 'Playing ' : 'Queued ') + what });
  }
  broadcast({ type: 'info', message: `Downloading video for ${what}… (starts when ready)` });
  let first = true;
  for (const it of items) { // one by one, each joins the queue as soon as it's downloaded
    try {
      const id = await ensureVideo(it.id);
      enqueue([{ id, title: it.title, duration: it.duration, video: true, local: true }], first ? mode : 'queue');
      first = false;
    } catch (e) {
      send(ws, { type: 'error', message: `Video failed for "${it.title}": ${e.message.slice(0, 150)}` });
    }
  }
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== 'addLink') return;
    const url = String(m.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return send(ws, { type: 'error', message: 'Paste a full YouTube link (https://…)' });
    addLink(ws, url, m.mode === 'now' ? 'now' : 'queue', !!m.video)
      .catch(e => send(ws, { type: 'error', message: 'Could not add link: ' + e.message.slice(0, 200) }));
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`MusicSync running on port ${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const n of list) if (n.family === 'IPv4' && !n.internal) console.log(`  -> http://${n.address}:${PORT}`);
});
