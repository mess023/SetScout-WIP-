/**
 * Audio utilities — download, probe, and extract segments.
 */

import { execSync, spawn, spawnSync } from 'child_process';
import { readFileSync, existsSync, statSync } from 'fs';
import { join, basename } from 'path';

/** Check if a command exists on PATH (cross-platform). */
export function hasCommand(cmd) {
  // Windows has no `which`; use `where` instead.
  const probe = process.platform === 'win32' ? 'where' : 'which';
  try {
    execSync(`${probe} ${cmd}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Get audio duration in seconds via ffprobe. */
export function getDuration(file) {
  const out = execSync(
    `ffprobe -v quiet -print_format json -show_format "${file}"`,
    { encoding: 'utf8' }
  );
  return parseFloat(JSON.parse(out).format.duration);
}

/** Extract a segment as raw s16le mono 16kHz PCM for Shazam. */
export function extractSegment(file, startSec, durationSec, outPath) {
  // Use spawnSync with arg array (no shell) so this works on every platform —
  // avoids quoting issues and the bash-only `2>/dev/null` redirect.
  const r = spawnSync('ffmpeg', [
    '-y', '-ss', String(startSec), '-t', String(durationSec),
    '-i', file, '-ac', '1', '-ar', '16000',
    '-f', 's16le', '-acodec', 'pcm_s16le', outPath,
  ], { stdio: 'ignore' });
  return r.status === 0;
}

/** Run yt-dlp without a shell (the URL is user input). Resolves stdout; rejects with yt-dlp's last error line. */
function ytdlp(args, { signal, onLine } = {}) {
  return new Promise((ok, fail) => {
    const p = spawn('yt-dlp', args, { signal, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const lines = (d) => { if (onLine) for (const l of String(d).split('\n')) onLine(l); };
    p.stdout.on('data', (d) => { out += d; lines(d); });
    p.stderr.on('data', (d) => { err += d; lines(d); });
    p.on('error', fail);
    p.on('close', (code) => code === 0 ? ok(out)
      : fail(new Error((err.trim().split('\n').pop() || `yt-dlp exited with code ${code}`).replace(/^ERROR:\s*/, ''))));
  });
}

/**
 * Download audio from a URL with yt-dlp (async, so a server stays responsive meanwhile).
 * Resolves { file, title }; onProgress({ pct, title }) fires as soon as the title is known and per progress line.
 * An existing file with the same name is reused: yt-dlp reports "already downloaded" and exits 0.
 */
export async function downloadURL(url, outputDir, { onProgress = () => {}, signal } = {}) {
  if (!hasCommand('yt-dlp')) {
    throw new Error('yt-dlp is required for URL downloads. Install: brew install yt-dlp');
  }
  const title = (await ytdlp(['--print', 'title', '--skip-download', '--no-playlist', '--no-warnings', url], { signal })).trim() || 'downloaded-mix';
  onProgress({ pct: 0, title });
  const slug = title.replace(/[^a-zA-Z0-9\s\-_]/g, '').replace(/\s+/g, '-').toLowerCase().slice(0, 80) || 'downloaded-mix';
  await ytdlp([
    '-x', '--audio-format', 'mp3', '--audio-quality', '0',
    '-o', join(outputDir, `${slug}.%(ext)s`), '--no-playlist', '--progress', '--newline', url,
  ], { signal, onLine: (l) => { const m = /\[download\]\s+([\d.]+)%/.exec(l); if (m) onProgress({ pct: Math.floor(+m[1]), title }); } });

  for (const ext of ['mp3', 'webm', 'opus', 'm4a', 'ogg', 'wav']) {
    const f = join(outputDir, `${slug}.${ext}`);
    if (existsSync(f)) return { file: f, title };
  }
  throw new Error('Download failed. Check the URL and try again.');
}

/** Format file size for display. */
export function fileSize(path) {
  return (statSync(path).size / 1024 / 1024).toFixed(1) + ' MB';
}
