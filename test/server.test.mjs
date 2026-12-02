/**
 * Server self-check (local only, port 3848): password, roots jail, secret masking, server export,
 * URL scans with a mocked yt-dlp (a shell script on PATH; skipped on Windows, where PATH lookups need an .exe).
 *   npm test
 */
import assert from 'assert/strict';
import { spawn } from 'child_process';
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join, delimiter } from 'path';

const ROOT = join(import.meta.dirname, '..');
const TMP = join(ROOT, '.setscout-tmp', 'srvtest');
rmSync(TMP, { recursive: true, force: true });
const [sets, music, exp, data, bin] = ['sets', 'music', 'exports', 'data', 'bin'].map(d => join(TMP, d));
for (const d of [sets, music, exp, bin]) mkdirSync(d, { recursive: true });
writeFileSync(join(sets, 'mix.mp3'), 'x');

// mock yt-dlp: `--print title` answers a title, a download writes the output file and prints progress lines
const MOCK = process.platform !== 'win32';
if (MOCK) writeFileSync(join(bin, 'yt-dlp'), `#!/bin/sh
case "$1" in --print) echo "Mock Set"; exit 0;; esac
while [ $# -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done
case "$1" in *fail*) echo "ERROR: Unsupported URL: $1" >&2; exit 1;; esac
echo "[download]  50.0% of 1.00MiB"
printf 'x' > "$(printf '%s' "$out" | sed 's/%(ext)s/mp3/')"
echo "[download] 100% of 1.00MiB"
`, { mode: 0o755 });

const PORT = 3848, base = `http://127.0.0.1:${PORT}`;
const srv = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, PORT, NO_OPEN: '1', SETSCOUT_PASSWORD: 'geheim', SETSCOUT_DATA: data, SETSCOUT_EXPORT_DIR: exp, SETSCOUT_ROOTS: [sets, music, exp].join(delimiter),
    PATH: MOCK ? [bin, process.env.PATH].join(delimiter) : process.env.PATH },
});
await new Promise(r => srv.stdout.once('data', r));
const auth = { Authorization: 'Basic ' + Buffer.from('x:geheim').toString('base64') };
const get = (p, h = auth) => fetch(base + p, { headers: h });
const post = (p, body) => fetch(base + p, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

try {
  assert.equal((await get('/api/health', {})).status, 401, 'zonder wachtwoord');
  assert.equal((await get('/api/health', { Authorization: 'Basic ' + Buffer.from('x:fout').toString('base64') })).status, 401);
  const h = await (await get('/api/health')).json();
  assert.equal(h.startDir, '');

  const top = await (await get('/api/browse?path=')).json();
  assert.deepEqual(top.dirs.map(d => d.path), [sets, music, exp]);
  const inside = await (await get('/api/browse?path=' + encodeURIComponent(sets))).json();
  assert.equal(inside.files[0].name, 'mix.mp3'); assert.equal(inside.parent, 'drives');
  assert.equal((await get('/api/browse?path=' + encodeURIComponent(ROOT))).status, 404, 'buiten roots');
  // scan refusals are SSE error events (EventSource cannot read a JSON body)
  const scanText = (q) => get('/api/scan?' + q).then(r => r.text());
  assert.match(await scanText('file=' + encodeURIComponent(join(ROOT, 'package.json'))), /event: error\ndata: .*buiten de toegestane/, 'scan outside roots');
  assert.match(await scanText('url=' + encodeURIComponent('ftp://x/y')), /event: error\ndata: .*Ongeldige link/);

  let m = await (await post('/api/settings', { methods: { audd: { enabled: true, apiKey: 'SECRET123' } } })).json();
  let audd = m.methods.find(x => x.id === 'audd');
  assert.equal(audd.values.apiKey, ''); assert.equal(audd.secrets.apiKey, true); assert.equal(audd.state, 'ok');
  assert.ok(!JSON.stringify(m).includes('SECRET123'), 'sleutel lekt niet naar de UI');
  assert.match(readFileSync(join(data, 'settings.json'), 'utf8'), /SECRET123/);
  m = await (await post('/api/settings', { methods: { audd: { apiKey: '' } } })).json();
  assert.equal(m.methods.find(x => x.id === 'audd').secrets.apiKey, true, 'leeg = behouden');
  m = await (await post('/api/settings', { methods: { audd: { apiKey: null } } })).json();
  assert.equal(m.methods.find(x => x.id === 'audd').state, 'key', 'null = wissen');

  m = await (await post('/api/settings', { order: ['audd', 'shazam', 'bestaatniet'] })).json();
  assert.deepEqual(m.methods.slice(0, 2).map(x => x.id), ['audd', 'shazam']);

  assert.equal((await post('/api/settings', { collection: { roots: [ROOT] } })).status, 400, 'collectie buiten roots');
  m = await (await post('/api/settings', { collection: { roots: [music], threads: 99 } })).json();
  assert.deepEqual(m.collection, { roots: [music], threads: 64 });

  const ex = await (await post('/api/export', { name: '../../evil set_tracklist.txt', body: 'hallo' })).json();
  assert.equal(ex.path, join(exp, 'evil set_tracklist.txt'));
  assert.equal(readFileSync(ex.path, 'utf8'), 'hallo');
  assert.equal((await post('/api/export', { name: 'x.exe', body: '' })).status, 400);
  assert.equal((await post('/api/settings', { export: { dir: ROOT } })).status, 400, 'exportmap buiten roots');
  assert.equal((await post('/api/settings', { download: { dir: ROOT } })).status, 400, 'download dir outside roots');
  m = await (await post('/api/settings', { download: { dir: music } })).json();
  assert.equal(m.download.dir, music); assert.equal(m.downloadDefault, exp);

  if (MOCK) {
    // audd is enabled with a key (above) → the pipeline is active; the mock "downloads" a 1-byte file, so the scan
    // itself fails at ffprobe: what matters is the download event, the file in the chosen dir and the error path
    const ok = await scanText('url=' + encodeURIComponent('https://example.com/sets/mock'));
    assert.match(ok, /event: download\ndata: \{"pct":0,"title":"Mock Set"\}/, 'title before the download');
    assert.match(ok, /event: download\ndata: \{"pct":50,"title":"Mock Set"\}/, 'progress');
    assert.match(ok, /event: download\ndata: \{"pct":100,"title":"Mock Set","file":/, 'file after the download');
    assert.ok(existsSync(join(music, 'mock-set.mp3')), 'downloaded into the chosen dir');
    assert.match(ok, /event: error\ndata: /, 'scan of the fake audio fails cleanly');
    const bad = await scanText('url=' + encodeURIComponent('https://example.com/sets/fail'));
    assert.match(bad, /event: error\ndata: \{"message":"Unsupported URL: https:\/\/example.com\/sets\/fail"\}/, 'yt-dlp error reaches the UI');
  } else console.log('server: yt-dlp mock skipped on Windows');

  const idx = await (await get('/api/index')).text(); // olaf off → done with empty summary
  assert.match(idx, /event: done/);
  console.log('server: alle checks geslaagd');
} finally {
  srv.kill();
  rmSync(TMP, { recursive: true, force: true });
}
