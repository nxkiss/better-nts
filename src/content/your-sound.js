// Better NTS: Your sound (experimental)
//
// "I know what I like, not what it's called." Paste a Spotify playlist (or type some artists) and
// this finds the NTS shows and episodes that play them, names the genres your taste falls into,
// and suggests artists NTS DJs play next to yours.
//
// How: for each artist we ask NTS's public search for "tracks played" (the same search as the
// Tracks Played tab on nts.live/find) and keep exact artist matches. Episodes and shows are ranked
// by how many of your artists they played. The best episodes' details give the genres, and their
// tracklists give the new artists. What counts most is your artists turning up *together*: an
// episode or show that plays several of them shares your taste, a daily show that plays one of
// them now and then doesn't. Rarer artists break ties (Eleven Pond says more than The Cure). Spotify playlists are read by the background worker (see
// src/background/background.js). Everything stays on your device; NTS only sees the searches.
//
// Opens from "Your sound" in NTS's top menu, or nts.live/#your-sound. Not in the "Original NTS" style.

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const root = document.documentElement;
  const HASH = '#your-sound';
  const STORE_KEY = 'yourSound'; // extension storage: the last search and its results
  const STORE_VERSION = 1;

  const MAX_ARTISTS = 40; // most frequent artists of a playlist that we search for
  const SEARCH_LIMIT = 36; // NTS's search page size
  const SEARCH_PAGES = 2;
  const PARALLEL = 3; // requests to NTS at once
  const DETAIL_EPISODES = 36; // best episodes we fetch details for (genres, artwork)
  const SHOWN_EPISODES = 18;
  const SHOWN_SHOWS = 12;
  const TRACKLIST_EPISODES = 20; // best episodes we read tracklists of, for new artists
  const SHOWN_NEW_ARTISTS = 24;
  const SHOWN_GENRES = 16;
  const SKIP_SHOWS = ['guests']; // NTS's catch-all for one-off guests: not a show you can follow
  const SKIP_GENRES = ['interview', 'talk', 'christmas', 'halloween']; // tags that aren't a sound

  const PLAY_ICON_PATH = 'M1260.4 651.3L882.8 861.2c-4.4 2.4-8.2 2.7-11.2 1-3.1-1.7-4.6-5.1-4.6-10.2V433.2c0-4.8 1.5-8.2 4.6-10.2 3.1-2 6.8-1.7 11.2 1l377.6 210c4.4 2.4 6.6 5.3 6.6 8.7 0 3.3-2.2 6.2-6.6 8.6z';
  const DATE_FORMAT = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/London' });

  // ------------------------------------------------------------------ helpers

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
    el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }

  function svg(viewBox, className, path, transform) {
    const ns = 'http://www.w3.org/2000/svg';
    const el = document.createElementNS(ns, 'svg');
    el.setAttribute('viewBox', viewBox);
    el.setAttribute('class', className);
    el.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', path);
    if (transform) p.setAttribute('transform', transform);
    el.append(p);
    return el;
  }

  const enabled = () => root.dataset.bntsMode !== 'original';

  // "Siouxsie & The Banshees", "siouxsie and the banshees" -> "siouxsie and banshees"
  function artistKey(name) {
    return String(name || '')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/\bthe\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  // NTS sometimes lists several artists in one name: "A, B", "A feat. B".
  function artistParts(name) {
    const parts = String(name || '').split(/\s*,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i);
    return [name, ...parts].map(artistKey).filter(Boolean);
  }

  // Runs fn over items, `limit` at a time, calling onEach after each one.
  async function pool(items, limit, fn, onEach) {
    const results = new Array(items.length);
    let next = 0;
    let done = 0;
    async function worker() {
      while (next < items.length) {
        const i = next++;
        try {
          results[i] = await fn(items[i], i);
        } catch (e) {
          results[i] = null;
        }
        done += 1;
        if (onEach) onEach(done, items.length);
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
  }

  async function getJson(path) {
    const res = await fetch(`${location.origin}${path}`, { credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res.json();
  }

  const episodeParts = (path) => {
    const m = String(path || '').match(/^\/shows\/([^/]+)\/episodes\/([^/?#]+)/);
    return m ? { show: m[1], episode: m[2] } : null;
  };

  // ------------------------------------------------------------------ input

  const SPOTIFY_LINK = /(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?|spotify:)(playlist|album)[/:]([A-Za-z0-9]{22})/g;

  // -> { links: [{ kind, id }], artists: [names typed in] }
  function parseInput(text) {
    const links = [];
    for (const m of text.matchAll(SPOTIFY_LINK)) {
      if (!links.some((l) => l.id === m[2])) links.push({ kind: m[1], id: m[2] });
    }
    const artists = text
      .replace(SPOTIFY_LINK, ' ')
      .split(/\n|,/)
      .map((line) => line.replace(/https?:\/\/\S+/g, '').trim())
      .filter((line) => line && line.length <= 100);
    return { links, artists };
  }

  function readSpotify(link) {
    return new Promise((resolve) => {
      try {
        api.runtime.sendMessage({ type: 'bnts:spotify', kind: link.kind, id: link.id }, (response) => {
          if (api.runtime.lastError || !response) resolve({ error: 'network' });
          else resolve(response);
        });
      } catch (e) {
        resolve({ error: 'network' });
      }
    });
  }

  const SPOTIFY_ERRORS = {
    'permission': 'Better NTS isn’t allowed to read open.spotify.com yet. In Firefox: about:addons → Better NTS → Permissions → turn on “Access your data for open.spotify.com”, then try again.',
    'not-found': 'Spotify couldn’t find that playlist. Is it public?',
    'bad-link': 'That doesn’t look like a Spotify playlist or album link.',
    'unreadable': 'Spotify changed its page and Better NTS couldn’t read the playlist. Try typing some artists instead.',
    'network': 'Couldn’t reach Spotify. Check your connection and try again.',
  };

  // -> [{ name, key, weight }], most frequent first
  function collectArtists(lists) {
    const byKey = new Map();
    let order = 0;
    for (const names of lists) {
      for (const name of names) {
        const key = artistKey(name);
        if (!key) continue;
        const entry = byKey.get(key) || { name, key, weight: 0, order: order++ };
        entry.weight += 1;
        byKey.set(key, entry);
      }
    }
    return [...byKey.values()].sort((a, b) => b.weight - a.weight || a.order - b.order).slice(0, MAX_ARTISTS);
  }

  // ------------------------------------------------------------------ searching NTS

  // -> NTS "tracks played" results for one of your artists, exact artist matches only
  async function searchArtist(artist) {
    const plays = [];
    for (let page = 0; page < SEARCH_PAGES; page++) {
      const q = encodeURIComponent(artist.name);
      const data = await getJson(`/api/v2/search?q=${q}&version=2&offset=${page * SEARCH_LIMIT}&limit=${SEARCH_LIMIT}&types[]=track`);
      const results = data.results || [];
      const matching = results.filter((r) =>
        r && r.article && r.article.path && (r.artists || []).some((a) => artistParts(a.name).includes(artist.key))
      );
      plays.push(...matching.map((r) => ({ path: r.article.path, episodeTitle: r.article.title || '', date: r.local_date || '', title: r.title || '' })));
      if (results.length < SEARCH_LIMIT || !matching.length) break;
    }
    return plays;
  }

  async function findSound(artists, progress) {
    // 1. Who played your artists
    const episodes = new Map(); // path -> { path, show, episode, title, date, artists: Map(key -> name), tracks: [] }
    await pool(artists, PARALLEL, async (artist) => {
      for (const play of await searchArtist(artist)) {
        const parts = episodeParts(play.path);
        if (!parts) continue;
        const path = `/shows/${parts.show}/episodes/${parts.episode}`;
        const ep = episodes.get(path) || { path, show: parts.show, episode: parts.episode, title: play.episodeTitle, date: play.date, artists: new Map(), tracks: [] };
        ep.artists.set(artist.key, artist.name);
        if (play.title && ep.tracks.length < 6) ep.tracks.push(`${artist.name} – ${play.title}`);
        episodes.set(path, ep);
      }
    }, (done, total) => progress(`Searching NTS for your artists (${done} of ${total})`, done / total * 0.6));

    if (!episodes.size) return { empty: true };

    // How telling each artist is: 1 / sqrt(episodes found with them).
    const playedIn = new Map();
    for (const ep of episodes.values()) for (const key of ep.artists.keys()) playedIn.set(key, (playedIn.get(key) || 0) + 1);
    const weight = (key) => 1 / Math.sqrt(playedIn.get(key) || 1);
    const rarity = (artistMap) => [...artistMap.keys()].reduce((sum, key) => sum + weight(key), 0);
    for (const ep of episodes.values()) ep.rarity = rarity(ep.artists);

    const ranked = [...episodes.values()].sort((a, b) => b.artists.size - a.artists.size || b.rarity - a.rarity);

    const shows = new Map(); // alias -> { alias, artists: Map, episodes: count }
    for (const ep of ranked) {
      const show = shows.get(ep.show) || { alias: ep.show, artists: new Map(), episodes: 0, together: 0 };
      for (const [key, name] of ep.artists) show.artists.set(key, name);
      show.episodes += 1;
      show.together += ep.artists.size - 1; // your artists sharing an episode
      shows.set(ep.show, show);
    }
    const rankedShows = [...shows.values()]
      .filter((s) => !SKIP_SHOWS.includes(s.alias))
      .map((s) => Object.assign(s, { score: s.artists.size + 2 * s.together + rarity(s.artists) }))
      .sort((a, b) => b.score - a.score || b.episodes - a.episodes)
      .slice(0, SHOWN_SHOWS);

    // 2. Details: artwork, genres, audio for the best episodes; names and artwork for the best shows
    const detailEps = ranked.slice(0, DETAIL_EPISODES);
    const totalSteps = detailEps.length + rankedShows.length + Math.min(TRACKLIST_EPISODES, ranked.length);
    let steps = 0;
    const step = () => progress('Listening through the episodes', 0.6 + (++steps / totalSteps) * 0.4);

    const epDetails = await pool(detailEps, PARALLEL, (ep) => getJson(`/api/v2/shows/${ep.show}/episodes/${ep.episode}`), step);
    const showDetails = await pool(rankedShows, PARALLEL, (s) => getJson(`/api/v2/shows/${s.alias}`), step);

    // 3. Your sound in genres: each episode's genres, weighted by how many of your artists it played
    const genres = new Map();
    detailEps.forEach((ep, i) => {
      for (const g of (epDetails[i] && epDetails[i].genres) || []) {
        if (!g || !g.id) continue;
        const name = String(g.value || '').trim();
        if (SKIP_GENRES.includes(name.toLowerCase())) continue;
        const entry = genres.get(g.id) || { id: g.id, name, weight: 0 };
        entry.weight += ep.artists.size;
        genres.set(g.id, entry);
      }
    });

    // 4. New to you: artists that turn up next to yours in the best episodes
    const yours = new Set(artists.map((a) => a.key));
    const fresh = new Map(); // key -> { name, episodes: Set, nextTo: Map }
    const tracklistEps = ranked.slice(0, TRACKLIST_EPISODES);
    const tracklists = await pool(tracklistEps, PARALLEL, (ep) => getJson(`/api/v2/shows/${ep.show}/episodes/${ep.episode}/tracklist`), step);
    tracklistEps.forEach((ep, i) => {
      for (const track of (tracklists[i] && tracklists[i].results) || []) {
        const key = artistKey(track.artist);
        if (!key || yours.has(key) || artistParts(track.artist).some((k) => yours.has(k))) continue;
        const entry = fresh.get(key) || { name: String(track.artist).trim(), episodes: new Set(), nextTo: new Map() };
        entry.episodes.add(ep.path);
        for (const [k, name] of ep.artists) entry.nextTo.set(k, name);
        fresh.set(key, entry);
      }
    });

    return {
      episodeCount: episodes.size,
      showCount: shows.size,
      genres: [...genres.values()].sort((a, b) => b.weight - a.weight).slice(0, SHOWN_GENRES),
      shows: rankedShows.map((s, i) => {
        const d = showDetails[i] || {};
        return {
          alias: s.alias,
          name: d.name || s.alias,
          location: d.location_long || '',
          image: (d.media && (d.media.picture_medium || d.media.picture_small)) || '',
          artists: [...s.artists.values()],
          episodes: s.episodes,
        };
      }),
      episodes: detailEps.slice(0, SHOWN_EPISODES).map((ep, i) => {
        const d = epDetails[i] || {};
        const audio = (d.audio_sources || []).find((a) => a && a.url);
        return {
          path: ep.path,
          name: d.name || ep.title,
          date: d.broadcast ? DATE_FORMAT.format(new Date(d.broadcast)) : ep.date,
          location: d.location_long || '',
          image: (d.media && (d.media.picture_medium || d.media.picture_small)) || '',
          thumb: (d.media && d.media.picture_thumb) || '',
          audio: audio ? audio.url : '',
          artists: [...ep.artists.values()],
          genres: ((d.genres || []).filter((g) => g && g.id)).map((g) => ({ id: g.id, name: String(g.value || '').trim() })),
        };
      }),
      newArtists: [...fresh.values()]
        .filter((a) => a.episodes.size >= 2)
        .sort((a, b) => b.episodes.size - a.episodes.size || b.nextTo.size - a.nextTo.size)
        .slice(0, SHOWN_NEW_ARTISTS)
        .map((a) => ({ name: a.name, episodes: a.episodes.size, nextTo: [...a.nextTo.values()].slice(0, 3) })),
    };
  }

  // ------------------------------------------------------------------ storage

  async function loadSaved() {
    try {
      const stored = await api.storage.local.get(STORE_KEY);
      const saved = stored && stored[STORE_KEY];
      return saved && saved.version === STORE_VERSION ? saved : null;
    } catch (e) {
      return null;
    }
  }

  function save(data) {
    try {
      api.storage.local.set({ [STORE_KEY]: Object.assign({ version: STORE_VERSION, at: Date.now() }, data) });
    } catch (e) {
      /* fine: results just aren't kept */
    }
  }

  // ------------------------------------------------------------------ page

  let page = null; // { el, input, button, status, results }
  let running = false;
  let lastFocus = null;
  let pushedHash = false; // we added #your-sound to the history, so closing can go back

  function navLink() {
    return h('a', {
      class: 'header-nav-item nts-link bnts-ys-nav',
      href: HASH,
      onclick: (e) => {
        e.preventDefault();
        open();
      },
    }, 'Your sound');
  }

  function ensureNav() {
    const nav = document.querySelector('.header__nav');
    if (!nav || nav.querySelector('.bnts-ys-nav')) return;
    const explore = nav.querySelector('a[href="/explore"]');
    if (explore) explore.after(navLink());
    else nav.prepend(navLink());
  }

  function ensureMobileNav() {
    const section = document.querySelector('.nav-submenu__section--tight');
    if (!section || section.querySelector('.bnts-ys-nav')) return;
    section.append(h('a', {
      class: 'nav-submenu-link nav-submenu-link--spaced nav-submenu-link--large nts-link text-bold bnts-ys-nav',
      href: HASH,
      onclick: (e) => {
        e.preventDefault();
        document.querySelector('.header__menu-toggle')?.click(); // close NTS's menu
        open();
      },
    }, 'Your sound'));
  }

  function removeNav() {
    document.querySelectorAll('.bnts-ys-nav').forEach((el) => el.remove());
  }

  // Between NTS's header (and live bar) and its player.
  function placePage() {
    if (!page) return;
    let top = 0;
    for (const sel of ['header.header', '.live-header']) {
      const el = document.querySelector(sel);
      if (el && getComputedStyle(el).position === 'fixed') top = Math.max(top, el.getBoundingClientRect().bottom);
    }
    let bottom = 0;
    for (const el of document.querySelectorAll('.footer-player')) {
      const r = el.getBoundingClientRect();
      if (r.height && r.top < window.innerHeight && getComputedStyle(el).display !== 'none') bottom = Math.max(bottom, window.innerHeight - r.top);
    }
    page.el.style.top = `${Math.round(top)}px`;
    page.el.style.bottom = `${Math.round(Math.max(0, bottom))}px`;
  }

  function buildPage() {
    const input = h('input', {
      type: 'text', class: 'bnts-ys__input', spellcheck: 'false', autocomplete: 'off',
      'aria-label': 'Spotify playlist link, or artists separated by commas',
      placeholder: 'Paste a Spotify playlist link, or type artists: The Cure, Felt, …',
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          run();
        }
      },
    });
    const button = h('button', { type: 'button', class: 'bnts-ys__go', text: 'Find', onclick: () => run() });
    const status = h('div', { class: 'bnts-ys__status', role: 'status', 'aria-live': 'polite' });
    const results = h('div', { class: 'bnts-ys__results' });

    const el = h('div', { class: 'bnts-ys', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'bnts-ys-title', hidden: true },
      h('div', { class: 'bnts-ys__inner' },
        h('div', { class: 'bnts-ys__head' },
          h('div', null,
            h('h1', { class: 'bnts-ys__title', id: 'bnts-ys-title' }, 'Your sound', h('span', { class: 'bnts-ys__beta', text: 'Experimental' })),
            h('p', { class: 'bnts-ys__intro', text: 'Find the NTS shows, episodes and genres that match the music you already love.' })
          ),
          h('button', { type: 'button', class: 'bnts-ys__close', 'aria-label': 'Close Your sound', onclick: () => close() },
            svg('0 0 24 24', 'bnts-ys__close-icon', 'M18.3 5.7L12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7 4.3 4.3l6.3 6.3 6.3-6.3z'))
        ),
        h('div', { class: 'bnts-ys__form' }, input, button),
        h('p', { class: 'bnts-ys__hint', text: 'Public Spotify playlists and albums work. Nothing leaves your device except the artist searches to NTS.' }),
        status,
        results
      )
    );

    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });
    // Following a link to NTS (a show, an episode, a genre) leaves this page; the play buttons don't.
    el.addEventListener('click', (e) => {
      const link = e.target instanceof Element && e.target.closest('a[href]');
      if (link && el.contains(link)) close('link');
    });

    document.body.append(el);
    page = { el, input, button, status, results };
  }

  async function open() {
    if (!enabled()) return;
    if (!page) buildPage();
    if (!page.el.hidden) return;
    lastFocus = document.activeElement;
    page.el.hidden = false;
    root.classList.add('bnts-ys-open');
    placePage();
    if (location.hash !== HASH) {
      history.pushState(history.state, '', HASH);
      pushedHash = true;
    }
    if (!page.results.childElementCount && !running) {
      const saved = await loadSaved();
      if (saved && !page.input.value) {
        page.input.value = saved.input || '';
        if (saved.result) renderResult(saved.result, saved);
      }
    }
    page.input.focus({ preventScroll: true });
  }

  // how: 'user' (close button, Escape), 'link' (following a link on the page), 'page' (the URL
  // changed, e.g. Back, or the Original NTS style was picked)
  function close(how = 'user') {
    if (!page || page.el.hidden) return;
    page.el.hidden = true;
    root.classList.remove('bnts-ys-open');
    if (how !== 'page' && location.hash === HASH) {
      if (how === 'user' && pushedHash) history.back();
      else history.replaceState(history.state, '', location.pathname + location.search);
    }
    pushedHash = false;
    if (how === 'user' && lastFocus && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
  }

  function setStatus(text, fraction, isError) {
    page.status.replaceChildren();
    if (!text) return;
    page.status.classList.toggle('bnts-ys__status--error', !!isError);
    page.status.append(h('span', { text }));
    if (typeof fraction === 'number') {
      const bar = h('span', { class: 'bnts-ys__bar' }, h('span', { class: 'bnts-ys__bar-fill' }));
      bar.firstChild.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
      page.status.append(bar);
    }
  }

  async function run() {
    if (running) return;
    const text = page.input.value.trim();
    if (!text) {
      setStatus('Paste a Spotify playlist link or type a few artists first.', null, true);
      page.input.focus();
      return;
    }
    running = true;
    page.button.disabled = true;
    page.results.replaceChildren();
    view = { tab: 'shows', all: false };
    try {
      const { links, artists: typed } = parseInput(text);
      const lists = [typed];
      const sources = [];
      for (const link of links) {
        setStatus('Reading your Spotify playlist', 0.02);
        const playlist = await readSpotify(link);
        if (playlist.error) {
          setStatus(SPOTIFY_ERRORS[playlist.error] || SPOTIFY_ERRORS.network, null, true);
          return;
        }
        sources.push({ name: playlist.name, image: playlist.image, tracks: playlist.tracks.length });
        lists.push(playlist.tracks.flatMap((t) => t.artists));
      }
      const artists = collectArtists(lists);
      if (!artists.length) {
        setStatus('No artists found in that. Try a public playlist link or a few artist names.', null, true);
        return;
      }

      const result = await findSound(artists, (msg, fraction) => setStatus(msg, fraction));
      result.artists = artists.map((a) => a.name);
      result.sources = sources;
      setStatus('');
      renderResult(result, null);
      save({ input: text, result });
    } catch (e) {
      console.warn('[Better NTS] Your sound failed', e);
      setStatus('Something went wrong talking to NTS. Try again in a moment.', null, true);
    } finally {
      running = false;
      page.button.disabled = false;
    }
  }

  // ------------------------------------------------------------------ results

  const FIRST_ROWS = 6; // rows per tab before "Show all"
  const SHOWN_GENRE_TAGS = 8;
  const TABS = [
    { id: 'shows', label: 'Shows' },
    { id: 'episodes', label: 'Episodes' },
    { id: 'artists', label: 'New artists' },
  ];
  let view = { tab: 'shows', all: false }; // which tab, and whether "Show all" was pressed

  const listNames = (names, max) =>
    names.length > max ? `${names.slice(0, max).join(', ')} +${names.length - max}` : names.join(', ');

  const thumb = (src) =>
    src ? h('img', { class: 'bnts-ys__thumb', src, alt: '', loading: 'lazy' }) : h('span', { class: 'bnts-ys__thumb', 'aria-hidden': 'true' });

  function showRow(s) {
    return h('li', { class: 'bnts-ys__row' },
      h('a', { class: 'bnts-ys__row-link nts-app', href: `/shows/${s.alias}` },
        thumb(s.image),
        h('span', { class: 'bnts-ys__row-text' },
          h('span', { class: 'bnts-ys__row-title', text: s.name }),
          h('span', { class: 'bnts-ys__row-meta', text: listNames(s.artists, 3) })
        ),
        h('span', { class: 'bnts-ys__row-count', text: `${s.artists.length} of yours` })
      )
    );
  }

  function episodeRow(ep) {
    const play = ep.audio
      ? h('button', {
          type: 'button',
          class: 'episode-play-btn bnts-ys__play',
          'data-src': ep.audio,
          'data-permalink': ep.path,
          'data-event-label': 'show',
          'data-thumbnail': ep.thumb,
          'data-episode-name': ep.name,
          'data-episode-date': ep.date,
          'data-episode-location-long': ep.location,
          'data-collection-alias': '',
          'aria-label': `Play ${ep.name}`,
        }, svg('0 0 600 600', 'bnts-ys__play-icon', PLAY_ICON_PATH, 'translate(-754 -342)'))
      : null;
    return h('li', { class: 'bnts-ys__row' },
      h('span', { class: 'bnts-ys__thumb-wrap' }, thumb(ep.image), play),
      h('a', { class: 'bnts-ys__row-link nts-app', href: ep.path },
        h('span', { class: 'bnts-ys__row-text' },
          h('span', { class: 'bnts-ys__row-title', text: ep.name }),
          h('span', { class: 'bnts-ys__row-meta', text: [ep.date, `Played ${listNames(ep.artists, 3)}`].filter(Boolean).join(' · ') })
        )
      )
    );
  }

  function artistRow(a) {
    return h('li', { class: 'bnts-ys__row' },
      h('a', { class: 'bnts-ys__row-link nts-app', href: `/find?q=${encodeURIComponent(a.name)}` },
        h('span', { class: 'bnts-ys__row-text' },
          h('span', { class: 'bnts-ys__row-title', text: a.name }),
          h('span', { class: 'bnts-ys__row-meta', text: `Played next to ${a.nextTo.join(', ')}` })
        ),
        h('span', { class: 'bnts-ys__row-count', text: `${a.episodes} episodes` })
      )
    );
  }

  function tabItems(result, tab) {
    if (tab === 'shows') return { items: result.shows, row: showRow, empty: 'No shows found.' };
    if (tab === 'episodes') return { items: result.episodes, row: episodeRow, empty: 'No episodes found.' };
    return { items: result.newArtists, row: artistRow, empty: 'No new artists turned up in more than one episode yet.' };
  }

  function renderTabPanel(result, panel) {
    const { items, row, empty } = tabItems(result, view.tab);
    const shown = view.all ? items : items.slice(0, FIRST_ROWS);
    panel.replaceChildren(
      ...[
        items.length ? h('ul', { class: 'bnts-ys__list' }, shown.map(row)) : h('p', { class: 'bnts-ys__empty', text: empty }),
        items.length > FIRST_ROWS && !view.all
          ? h('button', {
              type: 'button', class: 'bnts-ys__more', text: `Show all ${items.length}`,
              onclick: () => {
                view.all = true;
                renderTabPanel(result, panel);
                const next = panel.querySelectorAll('.bnts-ys__row')[FIRST_ROWS];
                const target = next && next.querySelector('a');
                if (target) target.focus();
              },
            })
          : null,
      ].filter(Boolean)
    );
  }

  function tabBar(result, panel) {
    const buttons = TABS.map((t) =>
      h('button', {
        type: 'button', role: 'tab', class: 'bnts-ys__tab', id: `bnts-ys-tab-${t.id}`,
        'aria-controls': 'bnts-ys-panel', 'aria-selected': String(view.tab === t.id), tabindex: view.tab === t.id ? '0' : '-1',
        onclick: () => select(t.id),
      }, t.label, h('span', { class: 'bnts-ys__tab-count', text: String(tabItems(result, t.id).items.length) }))
    );
    function select(id, focus) {
      view = { tab: id, all: false };
      buttons.forEach((b, i) => {
        const on = TABS[i].id === id;
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
        if (on && focus) b.focus();
      });
      panel.setAttribute('aria-labelledby', `bnts-ys-tab-${id}`);
      renderTabPanel(result, panel);
    }
    const bar = h('div', { class: 'bnts-ys__tabs', role: 'tablist', 'aria-label': 'Results' }, buttons);
    bar.addEventListener('keydown', (e) => {
      const i = TABS.findIndex((t) => t.id === view.tab);
      let next = null;
      if (e.key === 'ArrowRight') next = (i + 1) % TABS.length;
      else if (e.key === 'ArrowLeft') next = (i - 1 + TABS.length) % TABS.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = TABS.length - 1;
      if (next === null) return;
      e.preventDefault();
      select(TABS[next].id, true);
    });
    return bar;
  }

  function renderResult(result, saved) {
    if (result.empty) {
      page.results.replaceChildren(
        h('p', { class: 'bnts-ys__empty', text: 'NTS hasn’t played any of these artists yet, or not under these names. Try another playlist or more artists.' })
      );
      return;
    }

    const source = result.sources && result.sources[0];
    const facts = [`${result.artists.length} artists`, `${result.showCount} shows`, `${result.episodeCount} episodes`].join(' · ');

    const panel = h('div', { class: 'bnts-ys__panel', id: 'bnts-ys-panel', role: 'tabpanel', 'aria-labelledby': `bnts-ys-tab-${view.tab}` });
    page.results.replaceChildren(
      ...[
        h('div', { class: 'bnts-ys__summary' },
          source && source.image ? h('img', { class: 'bnts-ys__cover', src: source.image, alt: '' }) : null,
          h('div', null,
            h('p', { class: 'bnts-ys__summary-title', text: source && source.name ? source.name : 'Your artists' }),
            h('p', { class: 'bnts-ys__summary-meta', text: saved && saved.at ? `${facts} · searched ${new Date(saved.at).toLocaleDateString()}` : facts })
          )
        ),
        result.genres.length
          ? h('div', { class: 'bnts-ys__block' },
              h('h2', { class: 'bnts-ys__label', text: 'Your genres' }),
              h('div', { class: 'bnts-ys__genres' },
                result.genres.slice(0, SHOWN_GENRE_TAGS).map((g) =>
                  h('a', { class: 'nts-tag nts-app bnts-ys__genre', href: `/explore/genre/${g.id.replace(/^genres-/, '')}`, text: g.name })
                )
              )
            )
          : null,
        h('div', { class: 'bnts-ys__block' }, tabBar(result, panel), panel),
      ].filter(Boolean)
    );
    renderTabPanel(result, panel);
  }

  // ------------------------------------------------------------------ keeping up with the page

  function sync() {
    if (!enabled()) {
      removeNav();
      close('page');
      return;
    }
    ensureNav();
    ensureMobileNav();
    if (location.hash === HASH) open();
    else if (page && !page.el.hidden) close('page');
  }

  let scheduled = false;
  function scheduleSync() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      sync();
    }, 50);
  }

  new MutationObserver(scheduleSync).observe(document.body, { childList: true, subtree: true });
  new MutationObserver(scheduleSync).observe(root, { attributes: true, attributeFilter: ['data-bnts-mode'] });
  window.addEventListener('hashchange', scheduleSync);
  window.addEventListener('popstate', scheduleSync);
  window.addEventListener('resize', () => placePage());
  // The player opens and closes under the page: keep the page between header and player.
  setInterval(() => {
    if (page && !page.el.hidden) placePage();
  }, 1000);
  sync();
})();
