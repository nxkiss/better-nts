// Better NTS: background worker
//
// Reads public Spotify playlists and albums for "Your sound" (src/content/your-sound.js). Content
// scripts can't fetch from open.spotify.com themselves (the browser blocks cross-site requests from
// pages), so they ask us. We only ever fetch Spotify's public embed page for a playlist or album id,
// the same page Spotify serves for its embeddable player: no login, no API key. It lists up to 100
// tracks with their artists.

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const SPOTIFY_ORIGIN = 'https://open.spotify.com/*';
  const KINDS = ['playlist', 'album'];
  const ID = /^[A-Za-z0-9]{22}$/;

  // Spotify joins several artists with a comma and a non-breaking space.
  const splitArtists = (subtitle) =>
    String(subtitle || '').split(/,\s*|, /).map((a) => a.replace(/ /g, ' ').trim()).filter(Boolean);

  async function readSpotify(kind, id) {
    if (!KINDS.includes(kind) || !ID.test(id)) return { error: 'bad-link' };
    if (api.permissions && api.permissions.contains) {
      // Firefox asks for site access separately from installing the add-on.
      const allowed = await api.permissions.contains({ origins: [SPOTIFY_ORIGIN] });
      if (!allowed) return { error: 'permission' };
    }

    let res;
    try {
      res = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, { credentials: 'omit' });
    } catch (e) {
      return { error: 'network' };
    }
    if (res.status === 404) return { error: 'not-found' };
    if (!res.ok) return { error: 'network' };

    const html = await res.text();
    const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!match) return { error: 'unreadable' };
    let entity;
    try {
      entity = JSON.parse(match[1]).props.pageProps.state.data.entity;
    } catch (e) {
      return { error: 'unreadable' };
    }
    if (!entity || !Array.isArray(entity.trackList)) return { error: 'unreadable' };

    const cover = entity.coverArt && Array.isArray(entity.coverArt.sources) && entity.coverArt.sources[0];
    return {
      name: String(entity.name || entity.title || ''),
      image: cover && typeof cover.url === 'string' ? cover.url : '',
      tracks: entity.trackList
        .filter((t) => t && t.title)
        .map((t) => ({ title: String(t.title), artists: splitArtists(t.subtitle) })),
    };
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'bnts:spotify' || sender.id !== api.runtime.id) return false;
    readSpotify(message.kind, message.id).then(sendResponse, () => sendResponse({ error: 'network' }));
    return true; // answering asynchronously
  });
})();
