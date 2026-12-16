// RTSP cameras as channels. Players and fetch() don't speak RTSP, so ffmpeg reads the camera and
// hands on MPEG-TS: the video as it is (no encoding), the sound as AAC, since cameras often send
// G.711, which MPEG-TS can't carry. One ffmpeg per camera, shared by everyone watching (it stands
// in for the provider's response in streams.js), and stopped when the last viewer leaves.
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { redact } from './fetch.js';

// A camera that sends no video for this long after being asked has failed.
const OPEN_MS = 15_000;

export const isRtsp = (url) => /^rtsps?:\/\//i.test(url || '');

export function rtspArgs(url) {
  return ['-hide_banner', '-loglevel', 'error', '-nostdin',
    // TCP: over UDP, lost packets smear the picture. The timeout (in microseconds) is for silence.
    '-rtsp_transport', 'tcp', '-timeout', '10000000',
    '-fflags', '+genpts+discardcorrupt', '-analyzeduration', '2000000', '-i', url,
    '-map', '0:v:0', '-map', '0:a:0?',
    // Cameras may describe the video only once, at the start; repeated, anyone can join later.
    '-c:v', 'copy', '-bsf:v', 'dump_extra=freq=keyframe',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-f', 'mpegts', '-flush_packets', '1', 'pipe:1'];
}

/** What went wrong, for the log, from what ffmpeg printed (never with the camera's password). */
export function rtspReason(err) {
  if (/\b401\b|unauthorized/i.test(err)) return 'the camera refused the username or password';
  if (/\b404\b|not found/i.test(err)) return 'no such stream on the camera (check the link)';
  const line = redact(err).trim().split(/\r?\n/).filter(Boolean).pop();
  return `couldn't open the camera (${line || 'it sent no video'})`;
}

/**
 * Open a camera. Resolves, once video arrives, to what streams.js needs of a fetch() response
 * (body is a Node stream); rejects with an error whose `reason` is for the log. Aborting the
 * signal stops ffmpeg. cmd: how to run ffmpeg, as [program, ...leading arguments].
 */
export function openRtsp(cmd, url, signal, openMs = OPEN_MS) {
  return new Promise((resolve, reject) => {
    const fail = (reason) => reject(Object.assign(new Error(reason), { reason }));
    if (signal.aborted) return fail('stopped');
    const [bin, ...pre] = cmd;
    const p = spawn(bin, [...pre, ...rtspArgs(url)], { stdio: ['ignore', 'pipe', 'pipe'] });
    const body = new PassThrough();
    body.on('error', () => {}); // also seen by whoever is reading; alone it must not be fatal
    let err = '';
    let opened = false;
    const kill = () => {
      p.kill('SIGTERM');
      setTimeout(() => { if (p.exitCode == null && p.signalCode == null) p.kill('SIGKILL'); }, 2000).unref();
    };
    const timer = setTimeout(kill, openMs);
    const stop = () => {
      kill();
      body.destroy(new Error('stopped'));
      fail('stopped');
    };
    signal.addEventListener('abort', stop, { once: true });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.stdout.once('data', () => {
      opened = true;
      clearTimeout(timer);
      resolve({ ok: true, status: 200, url: 'rtsp://camera/', headers: new Headers({ 'content-type': 'video/mp2t' }), body });
    });
    p.stdout.pipe(body, { end: false });
    const ended = (code, reason) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (!opened) fail(reason);
      else if (code) body.destroy(new Error(reason));
      else body.end();
    };
    p.on('error', (e) => ended(1, e.code === 'ENOENT' ? 'cameras need ffmpeg, which is not installed on this server' : rtspReason(e.message)));
    p.on('close', (code) => ended(code, rtspReason(err)));
  });
}
