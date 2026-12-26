import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SubsonicProvider, pickSongId } from './SubsonicProvider';
import type { ProviderState } from './types';
import type { ResolutionCache } from './resolutionCache';
import { md5 } from '../md5';

// In-memory ResolutionCache that records interactions for assertions. A value of
// `null` is a known miss; absence is unknown. (No TTL — the real cache owns that.)
class FakeCache implements ResolutionCache {
  store = new Map<string, string | null>();
  gets: Array<[string, string]> = [];
  sets: Array<[string, string, string]> = [];
  misses: Array<[string, string]> = [];
  private ck(scope: string, key: string) {
    return scope + '|' + key;
  }
  get(scope: string, key: string): string | null | undefined {
    this.gets.push([scope, key]);
    const ck = this.ck(scope, key);
    return this.store.has(ck) ? this.store.get(ck) : undefined;
  }
  set(scope: string, key: string, id: string) {
    this.sets.push([scope, key, id]);
    this.store.set(this.ck(scope, key), id);
  }
  setMiss(scope: string, key: string) {
    this.misses.push([scope, key]);
    this.store.set(this.ck(scope, key), null);
  }
  evict(scope: string, key: string) {
    this.store.delete(this.ck(scope, key));
  }
  clear(scope: string) {
    for (const k of [...this.store.keys()]) if (k.startsWith(scope + '|')) this.store.delete(k);
  }
}

function mockSearch(song: unknown) {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({
      'subsonic-response': { status: 'ok', searchResult3: song ? { song: [song] } : {} },
    }),
  } as Response);
}

function okResponse(song: unknown) {
  return {
    ok: true,
    json: async () => ({
      'subsonic-response': { status: 'ok', searchResult3: { song: [song] } },
    }),
  } as Response;
}

// fetch mock that answers search3 with one song and everything else (scrobble) with ok
function mockServer(songId = 'song-1') {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('search3.view')) {
      return {
        ok: true,
        json: async () => ({
          'subsonic-response': { status: 'ok', searchResult3: { song: [{ id: songId }] } },
        }),
      } as Response;
    }
    return { ok: true, json: async () => ({ 'subsonic-response': { status: 'ok' } }) } as Response;
  });
}

function scrobbleCalls(fetchMock: { mock: { calls: unknown[][] } }) {
  return fetchMock.mock.calls
    .map((c) => new URL(c[0] as string))
    .filter((u) => u.pathname === '/rest/scrobble.view');
}

// Providers created without an injected cache use the real localStorage-backed
// ResolutionCache. Give the suite a real localStorage so that path is exercised
// the same everywhere (CI's Node exposes one; happy-dom locally does not), and
// reset it around every test so resolved ids never leak between cases.
function installLocalStorage(): void {
  if (typeof globalThis.localStorage !== 'undefined') return;
  const m = new Map<string, string>();
  (globalThis as { localStorage: Storage }).localStorage = {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => (m.has(k) ? m.get(k)! : null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  } as Storage;
}

beforeEach(() => {
  installLocalStorage();
  globalThis.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  globalThis.localStorage?.clear();
});

describe('pickSongId', () => {
  const data = (songs: unknown[]) => ({
    'subsonic-response': { status: 'ok', searchResult3: { song: songs } },
  });

  it('prefers an exact artist and title over a dirty rip listed first', () => {
    expect(
      pickSongId(
        data([
          {
            id: 'dirty',
            artist: 'Nine Inch Nails',
            title: '05.Nine Inch Nails-closer',
            album: '[Unknown Album]',
          },
          {
            id: 'clean',
            artist: 'Nine Inch Nails',
            title: 'Closer',
            album: 'The Downward Spiral',
          },
        ]),
        { artist: 'Nine Inch Nails', title: 'Closer' },
      ),
    ).toBe('clean');
  });

  it('prefers the studio album over a compilation listed first', () => {
    expect(
      pickSongId(
        data([
          {
            id: 'comp',
            artist: 'Depeche Mode',
            title: 'Blasphemous Rumours',
            album: 'The Best Of Depeche Mode',
          },
          {
            id: 'studio',
            artist: 'Depeche Mode',
            title: 'Blasphemous Rumours',
            album: 'Some Great Reward',
          },
        ]),
        { artist: 'Depeche Mode', title: 'Blasphemous Rumours' },
      ),
    ).toBe('studio');
  });

  it('folds curly apostrophes before comparing titles', () => {
    expect(
      pickSongId(data([{ id: 'human', artist: 'The Human League', title: "Don't You Want Me" }]), {
        artist: 'The Human League',
        title: 'Don’t You Want Me',
      }),
    ).toBe('human');
  });

  it('keeps the server order when candidates tie', () => {
    expect(
      pickSongId(
        data([
          { id: 'first', artist: 'A', title: 'T', album: 'One' },
          { id: 'second', artist: 'A', title: 'T', album: 'Two' },
        ]),
        { artist: 'A', title: 'T' },
      ),
    ).toBe('first');
  });
});

describe('SubsonicProvider', () => {
  it('resolve builds a search3 URL from "{artist} {title}" and returns the ranked song id', async () => {
    const fetchMock = mockSearch({ id: 'song-42', title: 'Nightcall' });
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      username: 'les',
      password: 'pw',
    });

    const id = await p.resolve({ title: 'Nightcall', artist: 'Kavinsky' });
    expect(id).toBe('song-42');

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/rest/search3.view');
    expect(url.searchParams.get('query')).toBe('Kavinsky Nightcall');
    expect(url.searchParams.get('songCount')).toBe('10');
    expect(url.searchParams.get('u')).toBe('les');
    expect(url.searchParams.get('c')).toBe('byom-player');
    expect(url.searchParams.get('f')).toBe('json');
  });

  it('derives token+salt from a password (plaintext never sent)', () => {
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      username: 'les',
      password: 'pw',
    });
    const url = new URL(p.streamUrl('x'));
    expect(url.searchParams.get('p')).toBeNull(); // no plaintext password
    const salt = url.searchParams.get('s');
    const token = url.searchParams.get('t');
    expect(salt).toBeTruthy();
    expect(token).toBe(md5('pw' + salt)); // token = md5(password + salt)
  });

  it('emits unavailable (not error) when the server has no match', async () => {
    mockSearch(null);
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      username: 'u',
      password: 'p',
    });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 'X', artist: 'Y' });
    expect(states).toContain('unavailable');
    expect(states).not.toContain('error');
  });

  it('streamUrl includes id + auth + client params', () => {
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example/', apiKey: 'KEY123' });
    const u = new URL(p.streamUrl('song-42'));
    expect(u.pathname).toBe('/rest/stream.view');
    expect(u.searchParams.get('id')).toBe('song-42');
    expect(u.searchParams.get('apiKey')).toBe('KEY123');
    expect(u.searchParams.get('c')).toBe('byom-player');
  });

  it('supports token + salt auth', () => {
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      username: 'les',
      token: 'abc123',
      salt: 'xyz',
    });
    const u = new URL(p.streamUrl('s1'));
    expect(u.searchParams.get('t')).toBe('abc123');
    expect(u.searchParams.get('s')).toBe('xyz');
    expect(u.searchParams.get('u')).toBe('les');
    expect(u.searchParams.get('p')).toBeNull();
  });

  it('maps HTML audio events to provider states', () => {
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    p.onStateChange((s) => states.push(s));
    const audio = (p as any).audio as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    audio.dispatchEvent(new Event('pause'));
    audio.dispatchEvent(new Event('ended'));
    audio.dispatchEvent(new Event('error'));
    expect(states).toEqual(['playing', 'paused', 'ended', 'error']);
  });

  it('retries transient failures before resolving', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('network blip'))
      .mockRejectedValueOnce(new Error('network blip'))
      .mockResolvedValue(okResponse({ id: 's9' }));
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      retryDelayMs: 0,
    });
    const id = await p.resolve({ title: 'T', artist: 'A' });
    expect(id).toBe('s9');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after exhausting retries; load emits error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('server down'));
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      retryDelayMs: 0,
    });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 'T', artist: 'A' });
    expect(states).toContain('error');
  });

  it('checkAvailability: available / unavailable / unknown', async () => {
    // cache: false — this test re-resolves the same track across changing
    // server states to check the status mapping; caching is orthogonal here.
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      retryDelayMs: 0,
      cache: false,
    });

    mockSearch({ id: 's1' });
    expect(await p.checkAvailability({ title: 'T', artist: 'A' })).toBe('available');

    vi.restoreAllMocks();
    mockSearch(null);
    expect(await p.checkAvailability({ title: 'T', artist: 'A' })).toBe('unavailable');

    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    expect(await p.checkAvailability({ title: 'T', artist: 'A' })).toBe('unknown');
  });

  it('seek sets the audio currentTime (ms -> s)', () => {
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    p.seek(30000);
    expect((p as any).audio.currentTime).toBe(30);
  });

  it('emits progress on timeupdate (position in ms)', () => {
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    const events: [number, number][] = [];
    p.onProgress((pos, dur) => events.push([pos, dur]));
    const audio = (p as any).audio as HTMLAudioElement;
    audio.currentTime = 12;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(events.length).toBeGreaterThan(0);
    expect(events.at(-1)![0]).toBe(12000);
    expect(typeof events.at(-1)![1]).toBe('number');
  });

  it('sets the audio source to the stream URL on successful load', async () => {
    mockSearch({ id: 'song-99' });
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    expect(audio.src).toContain('/rest/stream.view');
    expect(audio.src).toContain('id=song-99');
  });

  it('sends now-playing (submission=false) once when playback starts', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    audio.dispatchEvent(new Event('playing')); // must not re-send

    const nowPlaying = scrobbleCalls(fetchMock).filter(
      (u) => u.searchParams.get('submission') === 'false',
    );
    expect(nowPlaying.length).toBe(1);
    expect(nowPlaying[0].searchParams.get('id')).toBe('song-1');
    expect(nowPlaying[0].searchParams.get('time')).toBeTruthy();
    expect(nowPlaying[0].searchParams.get('c')).toBe('byom-player');
  });

  it('does not scrobble when scrobble: false', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      scrobble: false,
    });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    expect(scrobbleCalls(fetchMock).length).toBe(0);
  });

  it('does not scrobble on playing when no track is loaded', () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    const audio = (p as any).audio as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    expect(scrobbleCalls(fetchMock).length).toBe(0);
  });

  it('a failed scrobble does not emit error or throw', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('search3.view')) {
        return {
          ok: true,
          json: async () => ({
            'subsonic-response': { status: 'ok', searchResult3: { song: [{ id: 's1' }] } },
          }),
        } as Response;
      }
      throw new Error('scrobble network fail');
    });
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    audio.dispatchEvent(new Event('playing'));
    await new Promise((r) => setTimeout(r, 0)); // let the rejected promise settle
    expect(states).not.toContain('error');
  });

  it('submits (submission=true) once when position crosses half the duration', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 200, configurable: true }); // half = 100s

    audio.currentTime = 99;
    audio.dispatchEvent(new Event('timeupdate')); // below threshold
    expect(
      scrobbleCalls(fetchMock).filter((u) => u.searchParams.get('submission') === 'true'),
    ).toHaveLength(0);

    audio.currentTime = 100;
    audio.dispatchEvent(new Event('timeupdate')); // at threshold
    audio.currentTime = 180;
    audio.dispatchEvent(new Event('timeupdate')); // past threshold — must not re-send

    const subs = scrobbleCalls(fetchMock).filter(
      (u) => u.searchParams.get('submission') === 'true',
    );
    expect(subs).toHaveLength(1);
    expect(subs[0].searchParams.get('id')).toBe('song-1');
  });

  it('caps the submission threshold at 4 minutes for long tracks', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 3600, configurable: true }); // half = 1800s, cap = 240s

    audio.currentTime = 239;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(
      scrobbleCalls(fetchMock).filter((u) => u.searchParams.get('submission') === 'true'),
    ).toHaveLength(0);

    audio.currentTime = 240;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(
      scrobbleCalls(fetchMock).filter((u) => u.searchParams.get('submission') === 'true'),
    ).toHaveLength(1);
  });

  it('never submits tracks shorter than 30 seconds', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K' });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 20, configurable: true });

    audio.currentTime = 20; // played to the end
    audio.dispatchEvent(new Event('timeupdate'));
    expect(
      scrobbleCalls(fetchMock).filter((u) => u.searchParams.get('submission') === 'true'),
    ).toHaveLength(0);
  });

  it('does not submit when scrobble: false', async () => {
    const fetchMock = mockServer();
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      scrobble: false,
    });
    await p.load({ title: 'T', artist: 'A' });
    const audio = (p as any).audio as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 200, configurable: true });
    audio.currentTime = 150;
    audio.dispatchEvent(new Event('timeupdate'));
    expect(scrobbleCalls(fetchMock)).toHaveLength(0);
  });

  it('resolve returns a cached id without calling search3', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'cached-id');
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    const id = await p.resolve({ title: 't', artist: 'a' });
    expect(id).toBe('cached-id');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolve writes a live-resolved id to the cache (scoped by baseUrl)', async () => {
    mockSearch({ id: 'live-7' });
    const cache = new FakeCache();
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example/',
      apiKey: 'K',
      resolutionCache: cache,
    });
    const id = await p.resolve({ title: 'T', artist: 'A' });
    expect(id).toBe('live-7');
    expect(cache.sets).toEqual([['subsonic:https://nav.example', 'q:a|t', 'live-7']]);
  });

  it('checkAvailability warms the cache', async () => {
    mockSearch({ id: 'warm-1' });
    const cache = new FakeCache();
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    await p.checkAvailability({ title: 'T', artist: 'A' });
    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBe('warm-1');
  });

  it('does not touch the cache when cache: false', async () => {
    mockSearch({ id: 'x' });
    const cache = new FakeCache();
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      cache: false,
      resolutionCache: cache,
    });
    await p.resolve({ title: 'T', artist: 'A' });
    expect(cache.gets).toHaveLength(0);
    expect(cache.sets).toHaveLength(0);
  });

  it('caches a miss and skips search3 on the next resolve', async () => {
    const cache = new FakeCache();
    const fetchMock = mockSearch(null); // server has no match
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    expect(await p.resolve({ title: 't', artist: 'a' })).toBeNull();
    expect(cache.misses).toEqual([['subsonic:https://nav.example', 'q:a|t']]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // second resolve: known miss -> no search
    expect(await p.resolve({ title: 't', artist: 'a' })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('isResolutionCached is true for a known miss', () => {
    const cache = new FakeCache();
    cache.setMiss('subsonic:https://nav.example', 'q:a|t');
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    expect(p.isResolutionCached({ title: 't', artist: 'a' })).toBe(true);
  });

  it('isResolutionCached reflects cache membership', () => {
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'id');
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    expect(p.isResolutionCached({ title: 't', artist: 'a' })).toBe(true);
    expect(p.isResolutionCached({ title: 'x', artist: 'y' })).toBe(false);
  });

  it('isResolutionCached is false when caching is disabled', () => {
    const p = new SubsonicProvider({ baseUrl: 'https://nav.example', apiKey: 'K', cache: false });
    expect(p.isResolutionCached({ title: 't', artist: 'a' })).toBe(false);
  });

  it('clearCache clears only this server scope', () => {
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'id');
    cache.set('subsonic:https://other.example', 'q:a|t', 'id2');
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    p.clearCache();
    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBeUndefined();
    expect(cache.get('subsonic:https://other.example', 'q:a|t')).toBe('id2');
  });

  it('evicts and re-resolves a stale cached id when it errors before playing', async () => {
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'stale-id');
    // search3 answers the live re-resolve with a fresh id.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        'subsonic-response': { status: 'ok', searchResult3: { song: [{ id: 'fresh-id' }] } },
      }),
    } as Response);

    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    await p.load({ title: 't', artist: 'a' });
    const audio = (p as any).audio as HTMLAudioElement;
    expect(audio.src).toContain('id=stale-id'); // loaded from cache

    audio.dispatchEvent(new Event('error')); // fails before ever playing
    await new Promise((r) => setTimeout(r, 0)); // let reloadFresh resolve

    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBe('fresh-id'); // evicted + re-cached
    expect(fetchMock).toHaveBeenCalled(); // live re-resolve happened
    expect(audio.src).toContain('id=fresh-id');
  });

  it('retries a stale id only once, then emits error', async () => {
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'stale-id');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        'subsonic-response': { status: 'ok', searchResult3: { song: [{ id: 'fresh-id' }] } },
      }),
    } as Response);
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 't', artist: 'a' });
    const audio = (p as any).audio as HTMLAudioElement;

    audio.dispatchEvent(new Event('error')); // 1st: evict + re-resolve
    await new Promise((r) => setTimeout(r, 0));
    audio.dispatchEvent(new Event('error')); // 2nd: give up
    expect(states).toContain('error');
  });

  it('does not evict when a non-cached (live) id errors', async () => {
    mockSearch({ id: 'live-id' });
    const cache = new FakeCache();
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      resolutionCache: cache,
    });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 't', artist: 'a' });
    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBe('live-id'); // warmed by load
    const audio = (p as any).audio as HTMLAudioElement;

    audio.dispatchEvent(new Event('error'));
    await new Promise((r) => setTimeout(r, 0));
    expect(states).toContain('error');
    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBe('live-id'); // NOT evicted
  });

  it('does not treat a mid-stream error (after playing) as a stale id', async () => {
    const cache = new FakeCache();
    cache.set('subsonic:https://nav.example', 'q:a|t', 'stale-id');
    // scrobble: false so the `playing` event doesn't fire an unrelated scrobble
    // fetch — then any fetch would mean an errant re-resolve.
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const states: ProviderState[] = [];
    const p = new SubsonicProvider({
      baseUrl: 'https://nav.example',
      apiKey: 'K',
      scrobble: false,
      resolutionCache: cache,
    });
    p.onStateChange((s) => states.push(s));
    await p.load({ title: 't', artist: 'a' }); // resolves from cache, no fetch
    const audio = (p as any).audio as HTMLAudioElement;

    audio.dispatchEvent(new Event('playing')); // started playing
    audio.dispatchEvent(new Event('error')); // mid-stream drop
    await new Promise((r) => setTimeout(r, 0));

    expect(states).toContain('error');
    expect(cache.get('subsonic:https://nav.example', 'q:a|t')).toBe('stale-id'); // NOT evicted
    expect(fetchMock).not.toHaveBeenCalled(); // no re-resolve search
  });
});
