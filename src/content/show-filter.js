// Better NTS: genre filter on show pages
//
// Adds a "Genres" dropdown next to the "Episodes" heading on a show's page (/shows/{alias}). It
// lists every genre the show's episodes are tagged with; pick one or more to see only those
// episodes. NTS's own grid loads 12 episodes at a time as you scroll, so we fetch the whole list
// from NTS's public API when the dropdown is first opened, and show the matches in our own grid
// built from NTS's card markup (its play buttons and links keep working, NTS handles those clicks
// for any card on the page). Clearing the filter brings NTS's grid back.
//
// Runs in the extension's isolated world. Nothing happens in the "Original NTS" style.

(() => {
  'use strict';

  const root = document.documentElement;
  const SHOW_PATH = /^\/shows\/([^/]+)\/?$/;
  const PAGE_SIZE = 12; // the API's maximum per request
  const PARALLEL = 4; // episode pages fetched at once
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

  function svg(viewBox, className, path) {
    const ns = 'http://www.w3.org/2000/svg';
    const el = document.createElementNS(ns, 'svg');
    el.setAttribute('viewBox', viewBox);
    el.setAttribute('class', className);
    el.setAttribute('aria-hidden', 'true');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', path);
    el.append(p);
    return el;
  }

  const enabled = () => root.dataset.bntsMode !== 'original';
  const showAlias = () => (location.pathname.match(SHOW_PATH) || [])[1] || null;
  const genreTag = (id) => id.replace(/^genres-/, '');

  // ------------------------------------------------------------------ episodes

  async function fetchPage(alias, offset) {
    const url = `${location.origin}/api/v2/shows/${encodeURIComponent(alias)}/episodes?offset=${offset}&limit=${PAGE_SIZE}`;
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // -> every episode of the show, newest first
  async function fetchAllEpisodes(alias) {
    const first = await fetchPage(alias, 0);
    const total = (first.metadata && first.metadata.resultset && first.metadata.resultset.count) || 0;
    const pages = [first.results || []];
    const offsets = [];
    for (let offset = PAGE_SIZE; offset < total; offset += PAGE_SIZE) offsets.push(offset);
    for (let i = 0; i < offsets.length; i += PARALLEL) {
      const batch = await Promise.all(offsets.slice(i, i + PARALLEL).map((o) => fetchPage(alias, o)));
      pages.push(...batch.map((page) => page.results || []));
    }
    const seen = new Set();
    return pages.flat().filter((ep) => {
      if (!ep || !ep.episode_alias || seen.has(ep.episode_alias)) return false;
      seen.add(ep.episode_alias);
      return true;
    });
  }

  const episodeGenres = (ep) =>
    (ep.genres || []).filter((g) => g && g.id).map((g) => ({ id: g.id, name: String(g.value || '').trim() }));

  // -> [{ id, name, count }], most used first
  function collectGenres(episodes) {
    const byId = new Map();
    for (const ep of episodes) {
      for (const g of episodeGenres(ep)) {
        const entry = byId.get(g.id) || { id: g.id, name: g.name, count: 0 };
        entry.count += 1;
        byId.set(g.id, entry);
      }
    }
    return [...byId.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  // ------------------------------------------------------------------ state

  // One show at a time. Kept while NTS re-renders the page (e.g. coming back to it), reset for another show.
  let state = null; // { alias, episodes, genres, loading, error, selected: Set, matchAll, open }

  function stateFor(alias) {
    if (!state || state.alias !== alias) {
      state = { alias, episodes: null, genres: [], loading: null, error: false, selected: new Set(), matchAll: false, open: false };
    }
    return state;
  }

  function load() {
    if (state.episodes || state.loading) return;
    const s = state;
    s.error = false;
    s.loading = fetchAllEpisodes(s.alias)
      .then((episodes) => {
        s.episodes = episodes;
        s.genres = collectGenres(episodes);
      })
      .catch((e) => {
        console.warn('[Better NTS] Could not load the show’s episodes', e);
        s.error = true;
      })
      .finally(() => {
        s.loading = null;
        render();
      });
    render();
  }

  function matches(ep) {
    const ids = new Set(episodeGenres(ep).map((g) => g.id));
    const wanted = [...state.selected];
    return state.matchAll ? wanted.every((id) => ids.has(id)) : wanted.some((id) => ids.has(id));
  }

  // ------------------------------------------------------------------ the page

  let ui = null; // { container, control, button, panel, results }

  function episodesSection() {
    for (const heading of document.querySelectorAll('.nts-grid-v2-container > h2')) {
      if (heading.textContent.trim().toLowerCase() === 'episodes') return heading.parentElement;
    }
    return null;
  }

  function teardown() {
    closePanel();
    if (ui) {
      ui.control.remove();
      ui.results.remove();
      ui.container.classList.remove('bnts-genres-host', 'bnts-genres-active');
    }
    ui = null;
  }

  function mount(container) {
    teardown();
    const button = h('button', {
      type: 'button', class: 'bnts-genres__button', 'aria-haspopup': 'true', 'aria-expanded': 'false',
      onclick: () => (state.open ? closePanel({ focus: true }) : openPanel()),
    });
    const panel = h('div', { class: 'bnts-genres__panel', role: 'group', 'aria-label': 'Filter episodes by genre', hidden: true });
    panel.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePanel({ focus: true });
      }
    });
    const control = h('div', { class: 'bnts-genres' }, button, panel);
    const results = h('div', { class: 'bnts-genres__results' });
    container.classList.add('bnts-genres-host');
    container.querySelector(':scope > h2').after(control);
    container.append(results);
    ui = { container, control, button, panel, results };
    render();
  }

  function openPanel() {
    state.open = true;
    load();
    render();
    const first = ui.panel.querySelector('input, button');
    if (first) first.focus({ preventScroll: true });
  }

  function closePanel({ focus = false } = {}) {
    if (!state || !state.open) return;
    state.open = false;
    render();
    if (focus && ui) ui.button.focus({ preventScroll: true });
  }

  function toggleGenre(id, on) {
    if (on) state.selected.add(id);
    else state.selected.delete(id);
    render();
  }

  function clearFilter() {
    state.selected.clear();
    render();
  }

  function setMatchAll(all) {
    state.matchAll = all;
    render();
  }

  // ------------------------------------------------------------------ rendering

  const chevron = () => svg('0 0 24 24', 'bnts-genres__chevron', 'M7 10l5 5 5-5z');

  function renderButton() {
    const count = state.selected.size;
    ui.button.replaceChildren(
      ...[
        h('span', { text: 'Genres' }),
        count ? h('span', { class: 'bnts-genres__badge', text: String(count) }) : null,
        chevron(),
      ].filter(Boolean)
    );
    ui.button.setAttribute('aria-expanded', String(state.open));
    ui.button.classList.toggle('bnts-genres__button--active', count > 0);
  }

  function renderPanel() {
    ui.panel.hidden = !state.open;
    if (!state.open) return;

    if (state.loading) {
      ui.panel.replaceChildren(h('p', { class: 'bnts-genres__note', role: 'status', text: 'Loading genres…' }));
      return;
    }
    if (state.error) {
      ui.panel.replaceChildren(
        h('p', { class: 'bnts-genres__note', text: 'Couldn’t load this show’s episodes.' }),
        h('button', { type: 'button', class: 'bnts-genres__link', text: 'Try again', onclick: () => load() })
      );
      return;
    }
    if (!state.genres.length) {
      ui.panel.replaceChildren(h('p', { class: 'bnts-genres__note', text: 'This show’s episodes have no genres.' }));
      return;
    }

    const options = state.genres.map((g) =>
      h('label', { class: 'bnts-genres__option' },
        h('input', {
          type: 'checkbox', value: g.id, checked: state.selected.has(g.id),
          onchange: (e) => toggleGenre(g.id, e.target.checked),
        }),
        h('span', { class: 'bnts-genres__box', 'aria-hidden': 'true' }),
        h('span', { class: 'bnts-genres__name', text: g.name }),
        h('span', { class: 'bnts-genres__count', text: String(g.count) })
      )
    );

    const matchButton = (all, label) =>
      h('button', {
        type: 'button', class: 'bnts-genres__match-option', 'aria-pressed': String(state.matchAll === all),
        text: label, onclick: () => setMatchAll(all),
      });

    const focused = document.activeElement && ui.panel.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focused && (focused.value || focused.textContent);
    const scrollTop = (ui.panel.querySelector('.bnts-genres__options') || {}).scrollTop || 0;

    ui.panel.replaceChildren(
      h('div', { class: 'bnts-genres__match' },
        h('span', { text: 'Match' }),
        matchButton(false, 'Any'),
        matchButton(true, 'All')
      ),
      h('div', { class: 'bnts-genres__options' }, options),
      h('div', { class: 'bnts-genres__foot' },
        h('span', { class: 'bnts-genres__total', text: `${state.episodes.length} episodes` }),
        h('button', { type: 'button', class: 'bnts-genres__link', text: 'Clear', disabled: !state.selected.size, onclick: clearFilter })
      )
    );

    // Re-rendering replaced the focused element: put focus and scroll back where they were.
    ui.panel.querySelector('.bnts-genres__options').scrollTop = scrollTop;
    if (focusKey) {
      const again = [...ui.panel.querySelectorAll('input, button')].find((el) => (el.value || el.textContent) === focusKey);
      if (again) again.focus({ preventScroll: true });
    }
  }

  function card(ep) {
    const path = `/shows/${ep.show_alias}/episodes/${ep.episode_alias}`;
    const media = ep.media || {};
    const date = ep.broadcast ? DATE_FORMAT.format(new Date(ep.broadcast)) : '';
    const audio = (ep.audio_sources || []).find((a) => a && a.url);
    const location = ep.location_long || '';

    const play = audio
      ? h('button', {
          class: 'nts-grid-picture__overlay episode-play-btn',
          'data-src': audio.url,
          'data-permalink': path,
          'data-event-label': 'show',
          'data-thumbnail': media.picture_thumb || '',
          'data-episode-name': ep.name || '',
          'data-episode-date': date,
          'data-episode-location-long': location,
          'data-collection-alias': '',
          'aria-label': `Play ${ep.name || 'episode'}`,
        }, svg('0 0 600 600', 'nts-icon nts-icon--l nts-icon--overlay', PLAY_ICON_PATH))
      : null;
    if (play) play.querySelector('path').setAttribute('transform', 'translate(-754 -342)');

    return h('article', { class: 'nts-grid-v2-item' },
      h('div', { class: 'nts-grid-v2-item__content' },
        h('div', { class: 'nts-grid-v2-item__img-container' },
          h('div', { class: 'nts-grid-picture' },
            h('img', { class: 'nts-grid-picture__img', src: media.picture_medium || media.picture_small || '', alt: `${ep.name || ''} ${date} Radio Episode`, loading: 'lazy' }),
            play
          )
        ),
        h('a', { class: 'nts-grid-v2-item__header nts-app', href: path },
          h('div', { class: 'nts-grid-v2-item__header-details' },
            h('span', { class: 'text-uppercase', style: 'flex-shrink:0', text: date }),
            h('div', { class: 'text-overflow-ellipsis' }, h('span', { class: 'text-uppercase', text: location }))
          ),
          h('div', { class: 'nts-grid-v2-item__header__title', text: ep.name || '' })
        ),
        h('div', { class: 'nts-grid-v2-item__footer' },
          episodeGenres(ep).map((g) =>
            h('a', {
              class: `nts-tag nts-app${state.selected.has(g.id) ? ' bnts-genres__tag--selected' : ''}`,
              'data-tag-id': genreTag(g.id),
              href: `/explore/genre/${genreTag(g.id)}`,
              text: g.name,
            })
          )
        )
      ),
      h('a', { class: 'nts-grid-v2-item__extra nts-app nts-link', href: path, text: 'Tracklist' })
    );
  }

  function renderResults() {
    const active = state.selected.size > 0 && !!state.episodes;
    ui.container.classList.toggle('bnts-genres-active', active);
    if (!active) {
      ui.results.replaceChildren();
      return;
    }
    const shown = state.episodes.filter(matches);
    const names = state.genres.filter((g) => state.selected.has(g.id));
    ui.results.replaceChildren(
      h('div', { class: 'bnts-genres__status', role: 'status' },
        h('span', { class: 'bnts-genres__summary', text: `${shown.length} of ${state.episodes.length} episodes` }),
        names.map((g) =>
          h('button', {
            type: 'button', class: 'nts-tag bnts-genres__chip', 'aria-label': `Remove ${g.name}`,
            onclick: () => toggleGenre(g.id, false),
          }, h('span', { text: g.name }), svg('0 0 24 24', 'bnts-genres__chip-x', 'M18.3 5.7L12 12l6.3 6.3-1.4 1.4L10.6 13.4 4.3 19.7 2.9 18.3 9.2 12 2.9 5.7 4.3 4.3l6.3 6.3 6.3-6.3z'))
        ),
        h('button', { type: 'button', class: 'bnts-genres__link', text: 'Clear filter', onclick: clearFilter })
      ),
      shown.length
        ? h('div', { class: 'nts-grid-v2' }, shown.map(card))
        : h('p', { class: 'bnts-genres__empty', text: state.matchAll ? 'No episode has all of these genres.' : 'No episodes with these genres.' })
    );
  }

  function render() {
    if (!ui || !state) return;
    renderButton();
    renderPanel();
    renderResults();
  }

  // ------------------------------------------------------------------ keeping up with the page

  function sync() {
    const alias = showAlias();
    const container = alias && enabled() ? episodesSection() : null;
    if (!container) {
      teardown();
      return;
    }
    stateFor(alias);
    if (!ui || ui.container !== container || !ui.control.isConnected) mount(container);
  }

  let scheduled = false;
  function scheduleSync() {
    if (scheduled) return;
    scheduled = true;
    // A timer, not requestAnimationFrame: that one pauses in background tabs.
    setTimeout(() => {
      scheduled = false;
      sync();
    }, 0);
  }

  // Click outside the dropdown closes it.
  document.addEventListener('pointerdown', (e) => {
    if (state && state.open && ui && !ui.control.contains(e.target)) closePanel();
  }, true);

  // NTS is a single-page app: show pages come and go without a reload.
  new MutationObserver(scheduleSync).observe(document.body, { childList: true, subtree: true });
  new MutationObserver(scheduleSync).observe(root, { attributes: true, attributeFilter: ['data-bnts-mode'] });
  window.addEventListener('popstate', scheduleSync);
  sync();
})();
