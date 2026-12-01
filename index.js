import { config } from '../config.js';
import { PlayError } from '../source.js';
import * as audius from './audius.js';
import * as jamendo from './jamendo.js';

/** The most results /play shows. */
export const MAX_RESULTS = 10;

const SOURCES = { jamendo, audius };

const SEARCH_TTL_MS = 60_000;
const TRACK_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 200;

const searches = new Map(); // "limit|text" -> { at, value }
const tracks = new Map(); // "provider:id" -> { at, value }

function cached(map, key, ttl) {
  const hit = map.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > ttl) {
    map.delete(key);
    return undefined;
  }
  return hit.value;
}

function remember(map, key, value) {
  map.set(key, { at: Date.now(), value });
  if (map.size > CACHE_LIMIT) map.delete(map.keys().next().value);
}

/** The sources SEARCH_PROVIDERS names that are known and ready to use. */
export function providersEnabled() {
  return config.searchProviders.map((n) => SOURCES[n]).filter((p) => p?.isConfigured());
}

function providerNamed(name) {
  return providersEnabled().find((p) => p.name === name);
}

/**
 * Search every enabled source at once and mix the answers, so the first
 * results come from different catalogues. Throws only when every source failed.
 */
export async function searchTracks(query, { limit = MAX_RESULTS, timeoutMs = config.searchTimeoutMs } = {}) {
  const text = query.trim().replace(/\s+/g, ' ').slice(0, 100);
  const active = providersEnabled();
  if (!text || active.length === 0) return [];

  const key = `${limit}|${text.toLowerCase()}`;
  const hit = cached(searches, key, SEARCH_TTL_MS);
  if (hit) return hit;

  const signal = AbortSignal.timeout(timeoutMs);
  const settled = await Promise.allSettled(active.map((p) => p.search(text, { limit, signal })));
  const lists = [];
  settled.forEach((outcome, i) => {
    if (outcome.status === 'fulfilled') lists.push(outcome.value);
    else console.error(`[music-bot] search in ${active[i].label} failed: ${outcome.reason?.message}`);
  });
  if (lists.length === 0) throw new PlayError('The music catalogues did not answer.');

  const mixed = [];
  for (let i = 0; mixed.length < limit; i++) {
    let added = false;
    for (const list of lists) {
      if (i < list.length && mixed.length < limit) {
        mixed.push(list[i]);
        added = true;
      }
    }
    if (!added) break;
  }

  for (const track of mixed) remember(tracks, `${track.provider}:${track.id}`, track);
  remember(searches, key, mixed);
  return mixed;
}

/** "jamendo:123" or "audius:D7KyD" as an autocomplete or menu gives it back. Null for anything else. */
export function parseTrackId(text) {
  const match = /^([a-z]+):([A-Za-z0-9_-]{1,64})$/.exec(text.trim());
  if (!match || !providerNamed(match[1])) return null;
  return { provider: match[1], id: match[2] };
}

export const trackKey = (track) => `${track.provider}:${track.id}`;

/** One track's details, from the last search when possible. Null when the source no longer has it. */
export async function lookupTrack(provider, id, { timeoutMs = config.searchTimeoutMs } = {}) {
  const key = `${provider}:${id}`;
  const hit = cached(tracks, key, TRACK_TTL_MS);
  if (hit) return hit;
  const source = providerNamed(provider);
  if (!source) return null;
  const track = await source.get(id, { signal: AbortSignal.timeout(timeoutMs) });
  if (track) remember(tracks, key, track);
  return track;
}

/** The audio address for a track that came from a search, asked for when it starts. */
export async function streamUrl(source, signal) {
  const provider = providerNamed(source.provider);
  if (!provider) throw new PlayError('That music source is not available right now.');
  return provider.streamUrl(source.id, { signal });
}

export function formatDuration(seconds) {
  if (!seconds || seconds < 1) return '';
  const m = Math.floor(seconds / 60);
  const s = String(Math.floor(seconds % 60)).padStart(2, '0');
  return `${m}:${s}`;
}

const labelOf = (track) => SOURCES[track.provider]?.label ?? track.provider;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** "Title -- Artist · Jamendo · 3:21", at most 100 characters (the Discord limit). */
export function describeTrack(track) {
  const parts = [track.artist, labelOf(track), formatDuration(track.duration)].filter(Boolean);
  return clip(`${track.title} -- ${parts.join(' · ')}`, 100);
}

/** An option for the pick list: the title on top, who and where underneath. */
export function menuOption(track) {
  const detail = [track.artist, labelOf(track), formatDuration(track.duration)].filter(Boolean).join(' · ');
  return { label: clip(track.title, 100), description: clip(detail, 100) || undefined, value: trackKey(track) };
}

// Links that are pages of other services, not audio. Saying so is kinder than a failed download.
const PAGES = [
  [/(^|\.)spotify\.com$|(^|\.)spotify\.link$/, 'Spotify links are not supported: Spotify does not allow its music to be played through other services. Type the song name instead.'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube links are not supported. Type the song name, or use a direct link to an audio file or stream.'],
  [/(^|\.)soundcloud\.com$/, 'SoundCloud links are not supported. Type the song name, or use a direct link to an audio file or stream.'],
  [/(^|\.)(music\.apple\.com|deezer\.com|tidal\.com)$/, 'Links to that music service are not supported. Type the song name, or use a direct link to an audio file or stream.'],
];

/** A message for a link I will not try to play, or undefined when it may be audio. */
export function unsupportedLinkReason(link) {
  let host;
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return PAGES.find(([pattern]) => pattern.test(host))?.[1];
}
