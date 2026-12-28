import { isRtsp } from '../rtsp.js';

export function streamExt(url) {
  const m = /\.(m3u8|ts|mp4|mkv)(?:\?|$)/i.exec(url || '');
  return m ? m[1].toLowerCase() : 'ts';
}

/** Whether the output converts channels for playback (stream.js), so its streams go through here. */
export const converts = (output) => !!output.convert_mode && output.convert_mode !== 'off';

/** Whether players get the provider's own URL: Direct mode, except for cameras (see rtsp.js). */
export const isDirect = (output, ch) => output.stream_mode === 'direct' && !converts(output) && !isRtsp(ch.url);

/** The URL an IPTV client should play for a channel in this output. */
export function streamUrl(base, output, ch) {
  if (isDirect(output, ch)) return ch.url;
  return `${base}/s/${output.token}/${ch.id}.${streamExt(ch.url)}`;
}

const attr = (s) => String(s ?? '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ');

/** The light copy of a channel (see light.js), when the output offers them. */
export function lightUrl(base, output, ch) {
  return `${base}/light/${output.token}/${ch.id}.ts`;
}

/**
 * Where players ask for a channel's past programs; they fill in {utc} (its start, Unix time) and
 * {duration} (seconds). Always this server, which redirects or relays as the output's mode says.
 */
export function catchupUrl(base, output, ch) {
  return `${base}/catchup/${output.token}/${ch.id}.ts?utc={utc}&duration={duration}`;
}

export function buildM3U(output, channels, base, {
  urlFor = (ch) => streamUrl(base, output, ch),
  lightFor = (ch) => lightUrl(base, output, ch),
  catchupFor = (ch) => catchupUrl(base, output, ch),
} = {}) {
  const epg = `${base}/o/${output.token}/epg.xml`;
  const out = [`#EXTM3U url-tvg="${epg}" x-tvg-url="${epg}"`];
  for (const ch of channels) {
    let line = `#EXTINF:-1 tvg-id="${attr(ch.tvg_id)}" tvg-name="${attr(ch.name)}" tvg-logo="${attr(ch.logo)}"`;
    if (ch.chno) line += ` tvg-chno="${attr(ch.chno)}"`;
    line += ` group-title="${attr(ch.group)}"`;
    if (output.light_enabled) line += ` tileiptv-light="${attr(lightFor(ch))}"`;
    if (ch.archive) line += ` catchup="default" catchup-days="${ch.archive.days}" catchup-source="${attr(catchupFor(ch))}"`;
    line += `,${String(ch.name).replace(/[\r\n]+/g, ' ')}`;
    out.push(line);
    // Per-stream player options only make sense when the client talks to the provider itself.
    if (isDirect(output, ch)) out.push(...ch.opts);
    out.push(urlFor(ch));
  }
  return out.join('\n') + '\n';
}
