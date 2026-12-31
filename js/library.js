// Guitar — Library page: saved songs, search-to-add, and the open/save
// distinction (searching and opening a song is *not* the same as saving it
// to the library -- only "Save" persists it).
(function () {
  // One saved list per instrument -- guitar songs and piano songs never mix.
  // Guitar keeps the original key so any songs saved before piano existed
  // stay put. Alongside each list is a "tombstone" list: ids of songs the
  // user deleted, each with a timestamp. Every song row also carries an
  // `updatedAt`. That pair -- per-row timestamps + tombstones -- is what
  // lets two copies of a library (a backup file, or the cloud copy) be
  // *merged* instead of one clobbering the other. See mergeSnapshots().
  const STORAGE_KEYS = { guitar: "guitar-library", piano: "piano-library" };
  const TOMB_KEYS = { guitar: "guitar-library-tomb", piano: "piano-library-tomb" };
  const INSTRUMENTS = ["guitar", "piano"];
  // A deletion older than this has long since reached every device; drop it
  // so the tombstone list can't grow without bound.
  const TOMB_TTL_MS = 150 * 24 * 60 * 60 * 1000;
  const SEARCH_DEBOUNCE_MS = 550;
  // The iTunes endpoint occasionally drops a request (a brief rate-limit spike
  // returns a 403 with no CORS header, which the browser surfaces as a plain
  // network error). One quiet retry after a short pause turns almost all of
  // those back into a normal result instead of an error message.
  const SEARCH_RETRIES = 1;
  const SEARCH_RETRY_DELAY_MS = 1200;

  /* ---------- Elements ---------- */
  const addBtn = document.getElementById("library-add-btn");
  const listEl = document.getElementById("library-list");
  const emptyEl = document.getElementById("library-empty");
  const noMatchEl = document.getElementById("library-nomatch");
  const noMatchText = document.getElementById("library-nomatch-text");
  const noMatchSearchBtn = document.getElementById("library-nomatch-search");
  const countEl = document.getElementById("library-count");
  const filterInput = document.getElementById("library-filter");
  const chipsEl = document.getElementById("library-chips");

  const searchOverlay = document.getElementById("search-overlay");
  const searchBackBtn = document.getElementById("search-back");
  const searchInput = document.getElementById("search-input");
  const searchStatusEl = document.getElementById("search-status");
  const searchResultsEl = document.getElementById("search-results");

  const detailOverlay = document.getElementById("detail-overlay");
  const detailBackBtn = document.getElementById("detail-back");
  const detailArt = document.getElementById("detail-art");
  const detailTitle = document.getElementById("detail-title");
  const detailArtist = document.getElementById("detail-artist");
  const detailMeta = document.getElementById("detail-meta");
  const detailSaveBtn = document.getElementById("detail-save-btn");
  const detailFavBtn = document.getElementById("detail-favorite-btn");
  const detailMoreBtn = document.getElementById("detail-more-btn");
  const detailScroll = document.getElementById("detail-scroll");
  const detailChordLinks = document.getElementById("detail-chord-links");
  const detailTabLinks = document.getElementById("detail-tab-links");
  const detailTabGroup = document.getElementById("tab-links-group");
  const songLinksEl = document.getElementById("song-links");
  const detailMetronomeBtn = document.getElementById("detail-metronome-btn");
  const detailBpmValue = document.getElementById("detail-bpm-value");

  // The "Find a sheet" links only show while the song has no sheet yet (and
  // never for a custom song, which has no external page). Once there is a
  // sheet they live in the song's ... menu under "Find another sheet". The
  // metronome shortcut is in that menu too, so its (hidden) button below only
  // carries the click handler and the tempo.
  let currentIsCustom = false;
  let metronomeAvailable = false;
  let hasSheet = false;
  function refreshExpandableVisibility() {
    songLinksEl.hidden = currentIsCustom || hasSheet;
  }

  const customToggle = document.getElementById("custom-song-toggle");
  const customForm = document.getElementById("custom-song-form");
  const customTitleInput = document.getElementById("custom-song-title");
  const customArtistInput = document.getElementById("custom-song-artist");
  const customCancelBtn = document.getElementById("custom-song-cancel");

  // Transparent background so the element's own `--surface-raised` shows
  // through -- keeps the placeholder in step with whichever palette is
  // active. Neutral grey glyph reads fine on both the warm and cool skins.
  const FALLBACK_ART =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Cpath d='M35 65a8 8 0 1 1-8-8 8 8 0 0 1 8 8Zm0 0V32l30-6v31' fill='none' stroke='%23A6ABAF' stroke-width='3'/%3E%3C/svg%3E";

  /* ---------- Storage ---------- */
  function currentInstrument() {
    const get = window.GuitarApp && window.GuitarApp.getInstrument;
    return (get && get()) || "guitar";
  }

  function readList(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }
  function writeList(key, list) {
    try {
      localStorage.setItem(key, JSON.stringify(list));
    } catch (err) {
      /* quota / private mode -- keep running on the in-memory copy */
    }
  }

  // Songs saved before this change have no `updatedAt` -- seed it from
  // `savedAt` (or a low non-zero value) so every row can take part in a merge.
  function normalizeSongs(list) {
    // Drop anything that isn't a usable row (corrupt storage / bad import) so
    // sorting and rendering never trip over a null or a missing title.
    return list
      .filter((s) => s && typeof s === "object" && s.id != null)
      .map((s) => ({ ...s, id: String(s.id), title: String(s.title == null ? "" : s.title), artist: String(s.artist == null ? "" : s.artist) }))
      .map((s) => (s.updatedAt ? s : { ...s, updatedAt: s.savedAt || 1 }));
  }

  function loadSongs(inst) {
    return normalizeSongs(readList(STORAGE_KEYS[inst]));
  }
  function loadTombs(inst) {
    return readList(TOMB_KEYS[inst]).filter((t) => t && t.id);
  }
  function persist(inst, songs, tombs) {
    writeList(STORAGE_KEYS[inst], songs);
    if (tombs) writeList(TOMB_KEYS[inst], tombs);
  }

  let library = loadSongs(currentInstrument());
  let tombstones = loadTombs(currentInstrument());

  // Lyric timing is automatic now (js/autosync.js). The timestamps tapped in
  // by hand (song.lyricsSync) are dropped from every song -- they also carried
  // the text of each tagged lyric line into the account, which should not be
  // there. Newer updatedAt makes the removal win over an older synced copy.
  function purgeLyricsSync() {
    let changed = false;
    INSTRUMENTS.forEach((inst) => {
      const songs = loadSongs(inst);
      let any = false;
      songs.forEach((s) => {
        if ("lyricsSync" in s) {
          delete s.lyricsSync;
          s.updatedAt = Date.now();
          any = true;
        }
      });
      if (any) {
        persist(inst, songs, null);
        changed = true;
      }
    });
    if (changed) {
      library = loadSongs(currentInstrument());
      document.dispatchEvent(new CustomEvent("librarychange"));
    }
  }
  purgeLyricsSync();

  // Persist the active instrument's state and let the (optional) cloud-sync
  // layer know something changed.
  function commit() {
    persist(currentInstrument(), library, tombstones);
    document.dispatchEvent(new CustomEvent("librarychange"));
  }

  function findEntry(id) {
    return library.find((s) => s.id === id) || null;
  }

  function dropTomb(id) {
    tombstones = tombstones.filter((t) => t.id !== id);
  }
  function addTomb(id) {
    dropTomb(id);
    tombstones.push({ id, deletedAt: Date.now() });
  }

  function sortedLibrary() {
    return [...library].sort((a, b) => {
      if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    });
  }

  /* ---------- Rendering: shared song row ---------- */
  // `withFavStar` toggles the little star button on each row (only saved
  // songs in the library list get one -- search results don't, since they
  // aren't saved yet).
  // `onOpen` lets a caller outside the plain library list (js/setlists.js's
  // own song rows) reuse this exact row markup/behaviour but land somewhere
  // other than the bare openDetail(song) -- e.g. recording where "back"
  // should return to before opening it.
  function renderSongRow(song, { withFavStar, onOpen }) {
    const li = document.createElement("li");
    li.className = "song-item";
    li.dataset.id = song.id;

    const img = document.createElement("img");
    img.className = "song-item__art";
    img.loading = "lazy";
    img.alt = "";
    img.src = song.artworkUrl || FALLBACK_ART;
    img.onerror = () => { img.onerror = null; img.src = FALLBACK_ART; };
    li.appendChild(img);

    const info = document.createElement("div");
    info.className = "song-item__info";
    info.innerHTML = `
      <div class="song-item__title"></div>
      <div class="song-item__artist"></div>
    `;
    info.querySelector(".song-item__title").textContent = song.title;
    info.querySelector(".song-item__artist").textContent = song.artist;
    li.appendChild(info);

    if (withFavStar && song.learning) {
      const learningBadge = document.createElement("span");
      learningBadge.className = "song-item__learning";
      learningBadge.setAttribute("aria-label", "To learn");
      learningBadge.innerHTML = ICONS.learn;
      li.appendChild(learningBadge);
    }

    // Favorites are only a marker here; the star is toggled on the song's own
    // screen, so a stray tap in the list can never change it.
    if (withFavStar && song.favorite) {
      const star = document.createElement("span");
      star.className = "song-item__star";
      star.setAttribute("aria-label", "Favorite");
      star.innerHTML =
        '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M12 3.8l2.55 5.4 5.7.66-4.24 4.03 1.13 5.86L12 16.9l-5.14 2.85 1.13-5.86-4.24-4.03 5.7-.66Z" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
      li.appendChild(star);
    }

    li.addEventListener("click", () => (onOpen ? onOpen(song) : openDetail(song)));
    return li;
  }

  // What the Songs page is currently showing: a free-text filter over title
  // and artist, plus one of the filter chips.
  let libQuery = "";
  let libFilter = "all";
  const FILTERS = {
    all: () => true,
    favorites: (s) => !!s.favorite,
    learning: (s) => !!s.learning,
  };
  const FILTER_NAMES = { favorites: "favorites", learning: "songs to learn" };

  function renderLibraryList() {
    const sorted = sortedLibrary();
    const q = libQuery.trim().toLowerCase();
    const shown = sorted.filter(
      (s) => FILTERS[libFilter](s) && (!q || (s.title + " " + s.artist).toLowerCase().includes(q))
    );
    listEl.innerHTML = "";
    emptyEl.hidden = sorted.length > 0;
    chipsEl.hidden = sorted.length === 0;
    filterInput.closest(".library__search").classList.toggle("is-empty", sorted.length === 0);
    const noMatch = sorted.length > 0 && shown.length === 0;
    noMatchEl.hidden = !noMatch;
    if (noMatch) {
      noMatchText.textContent = q
        ? `No songs match “${libQuery.trim()}”.`
        : `No ${FILTER_NAMES[libFilter] || "songs"} yet.`;
      noMatchSearchBtn.hidden = !q;
    }
    const n = sorted.length;
    countEl.textContent = n === 0 ? "" : n === 1 ? "1 song" : n + " songs";
    // Songs still to learn sit below the rest, under a small divider. With the
    // "To learn" filter on (or nothing else to show) there is just one group.
    const ready = shown.filter((s) => !s.learning);
    const toLearn = shown.filter((s) => s.learning);
    const addRow = (song) => listEl.appendChild(renderSongRow(song, { withFavStar: true }));
    ready.forEach(addRow);
    if (ready.length && toLearn.length) {
      const divider = document.createElement("li");
      divider.className = "song-list__divider";
      divider.textContent = "To learn";
      listEl.appendChild(divider);
    }
    toLearn.forEach(addRow);
  }

  filterInput.addEventListener("input", () => {
    libQuery = filterInput.value;
    renderLibraryList();
  });
  chipsEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-lib-filter]");
    if (!b) return;
    libFilter = b.dataset.libFilter;
    chipsEl.querySelectorAll("[data-lib-filter]").forEach((c) =>
      c.setAttribute("aria-pressed", c === b ? "true" : "false")
    );
    renderLibraryList();
  });
  noMatchSearchBtn.addEventListener("click", () => openSearch(libQuery.trim()));

  function toggleFavorite(id) {
    const entry = findEntry(id);
    if (!entry) return;
    entry.favorite = !entry.favorite;
    entry.updatedAt = Date.now();
    commit();
    renderLibraryList();
    if (currentDetailId === id) {
      detailFavBtn.setAttribute("aria-pressed", entry.favorite ? "true" : "false");
    }
  }

  function toggleLearning(id) {
    const entry = findEntry(id);
    if (!entry) return;
    entry.learning = !entry.learning;
    entry.updatedAt = Date.now();
    commit();
    renderLibraryList();
  }

  // Used by js/spotify.js and js/backingtrack.js to remember a resolved
  // Spotify track id / a pasted backing-track link on the song itself, the
  // same way favorite/learning are stored -- so it rides along with
  // export/import and cloud sync automatically (see mergeSnapshots below).
  // A song that hasn't been saved yet has nowhere to persist this, so it's
  // just applied to the in-memory detail object for the current viewing
  // instead (same tradeoff as favorite/learning, which are hidden entirely
  // until a song is saved).
  function setSongField(id, patch) {
    const entry = findEntry(id);
    if (entry) {
      Object.assign(entry, patch, { updatedAt: Date.now() });
      commit();
    } else if (currentDetailSong && currentDetailSong.id === id) {
      Object.assign(currentDetailSong, patch);
    }
  }

  /* ---------- Search overlay ---------- */
  // Song metadata comes from a music catalogue API: keyless, ranked by
  // popularity ("wonderwall" -> Oasis at the top), with artwork in the same
  // response, and one query that matches track / artist / album alike.
  //
  // It is loaded as a <script> (JSONP), never fetch(): on iOS Safari a
  // cross-origin fetch() to these catalogues fails (ITP / missing CORS
  // headers), which is what surfaced as "Couldn't reach the music search".
  // A <script> load isn't subject to that.
  //
  // The primary catalogue is Deezer, NOT the iTunes Search API. iTunes'
  // JSONP response carries `Content-Disposition: attachment`, and WebKit
  // (i.e. every browser on iOS) then refuses to run the script -- so iTunes
  // JSONP works in a desktop preview but never on the phone. Deezer's JSONP
  // has no such header. iTunes is kept as a fallback for non-Safari clients
  // and in case Deezer is unreachable.
  const SEARCH_SOURCES = [
    {
      name: "Deezer",
      url: (term) =>
        "https://api.deezer.com/search?output=jsonp&limit=25&q=" + encodeURIComponent(term),
      // Deezer wraps the payload as `<cb>({ data: [ {track}, ... ] })`.
      toSongs: (data) =>
        (data && Array.isArray(data.data) ? data.data : []).map((r) => ({
          id: `deezer:${r.id}`,
          title: r.title || r.title_short || "Untitled",
          artist: (r.artist && r.artist.name) || "Unknown artist",
          album: (r.album && r.album.title) || "",
          year: "", // Deezer search rows carry no release date
          artworkUrl:
            (r.album && (r.album.cover_big || r.album.cover_medium || r.album.cover)) || "",
        })),
    },
    {
      name: "iTunes",
      url: (term) =>
        "https://itunes.apple.com/search?media=music&entity=song&limit=25&term=" +
        encodeURIComponent(term),
      toSongs: (data) =>
        (data && Array.isArray(data.results) ? data.results : []).map(itunesResultToSong),
    },
  ];

  // Load `${url}&callback=<fn>` as a <script>; resolves with the JSON object
  // the API passes to that callback. Honours an AbortSignal and times out.
  function loadJsonp(url, signal) {
    return new Promise((resolve, reject) => {
      const cbName = "__searchCb_" + Math.random().toString(36).slice(2);
      const script = document.createElement("script");
      let settled = false;

      function cleanup() {
        settled = true;
        delete window[cbName];
        script.remove();
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
      function onAbort() {
        if (settled) return;
        cleanup();
        reject(new DOMException("Aborted", "AbortError"));
      }

      window[cbName] = (data) => { if (settled) return; cleanup(); resolve(data); };
      script.onerror = () => { if (settled) return; cleanup(); reject(new Error("Search request failed")); };
      const timer = setTimeout(() => { if (settled) return; cleanup(); reject(new Error("Search timed out")); }, 10000);

      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort);
      }

      script.src = url + "&callback=" + cbName;
      document.head.appendChild(script);
    });
  }

  let searchAbortController = null;
  let searchDebounceTimer = null;

  // Request mode (a jam follower asking the host for a song, js/jam.js): the
  // same catalogue search, but each row gets a Request button instead of
  // opening the song, and there's no "add a song that isn't listed".
  // `request` = { send(song) -> Promise, isSent(song) -> bool } or null.
  let searchRequest = null;
  const SEARCH_PLACEHOLDER = searchInput.placeholder;

  function openSearch(prefill, opts) {
    searchRequest = (opts && opts.request) || null;
    searchOverlay.classList.toggle("overlay--request", Boolean(searchRequest));
    searchInput.placeholder = searchRequest ? "Search a song to request…" : SEARCH_PLACEHOLDER;
    searchOverlay.hidden = false;
    searchResultsEl.innerHTML = "";
    searchStatusEl.textContent = "";
    searchInput.value = typeof prefill === "string" ? prefill : "";
    resetCustomForm();
    if (searchRequest) customToggle.hidden = true;
    setTimeout(() => searchInput.focus(), 50);
    if (searchInput.value.trim().length >= 2) runSearch(searchInput.value.trim());
  }

  function closeSearch() {
    searchOverlay.hidden = true;
    if (searchAbortController) searchAbortController.abort();
  }

  // The jam ended / was left while the request search was open.
  function closeRequestSearch() {
    if (searchRequest && !searchOverlay.hidden) closeSearch();
  }

  function renderRequestRow(song) {
    const li = renderSongRow(song, { withFavStar: false, onOpen: () => {} });
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "song-item__request";
    const setState = (state) => {
      btn.dataset.state = state;
      btn.disabled = state === "sending" || state === "sent";
      btn.textContent = { idle: "Request", sending: "Sending…", sent: "Requested ✓", error: "Retry" }[state];
    };
    setState(searchRequest.isSent(song) ? "sent" : "idle");
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      setState("sending");
      try {
        await searchRequest.send(song);
        setState("sent");
      } catch (err) {
        setState("error");
      }
    });
    li.appendChild(btn);
    return li;
  }

  /* ---------- Custom song (not in the catalogue) ---------- */
  function resetCustomForm() {
    customForm.hidden = true;
    customForm.reset();
    customToggle.hidden = false;
  }

  customToggle.addEventListener("click", () => {
    if (searchAbortController) searchAbortController.abort();
    clearTimeout(searchDebounceTimer);
    searchResultsEl.innerHTML = "";
    searchStatusEl.textContent = "";
    customToggle.hidden = true;
    customForm.hidden = false;
    setTimeout(() => customTitleInput.focus(), 30);
  });

  customCancelBtn.addEventListener("click", resetCustomForm);

  customForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const title = customTitleInput.value.trim();
    if (!title) return;
    const now = Date.now();
    const id = `custom:${now}:${Math.random().toString(36).slice(2, 8)}`;
    dropTomb(id);
    const entry = {
      id,
      title,
      artist: customArtistInput.value.trim(),
      album: "",
      year: "",
      artworkUrl: "",
      custom: true,
      favorite: false,
      savedAt: now,
      updatedAt: now,
    };
    resetCustomForm(); // clears the title so a double-tap can't add it twice
    library.push(entry);
    commit();
    renderLibraryList();
    closeSearch();
    // Same hook as the search-result save path (detailSaveBtn above) --
    // this route saves straight to the library without ever visiting the
    // detail page, so it needs its own call.
    if (window.GuitarSetlists && window.GuitarSetlists.notifySongSaved) {
      window.GuitarSetlists.notifySongSaved(entry, { noDetailPage: true });
    }
  });

  // iTunes returns the same recording once per release it appears on (single,
  // album, deluxe reissue, live version...). Collapse those to the first --
  // and therefore highest-ranked -- instance so the list isn't three
  // near-identical rows deep before the next actual song.
  function dedupeByTrack(songs) {
    const seen = new Set();
    return songs.filter((s) => {
      const key = `${s.title.toLowerCase()}␟${s.artist.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function itunesResultToSong(r) {
    const art = r.artworkUrl100 || r.artworkUrl60 || "";
    return {
      id: `itunes:${r.trackId}`,
      title: r.trackName || "Untitled",
      artist: r.artistName || "Unknown artist",
      album: r.collectionName || "",
      year: (r.releaseDate || "").slice(0, 4),
      // artworkUrl100 is a 100px thumbnail; the size is just a path segment,
      // so ask for a larger square for the detail view's bigger art.
      artworkUrl: art.replace(/\/100x100bb\.(jpg|png)(\?.*)?$/, "/400x400bb.$1"),
    };
  }

  async function runSearch(term) {
    if (searchAbortController) searchAbortController.abort();
    searchAbortController = new AbortController();

    searchStatusEl.textContent = "Searching…";
    searchResultsEl.innerHTML = "";

    const signal = searchAbortController.signal;

    // Try each catalogue in turn (Deezer, then iTunes), with one quiet retry
    // apiece -- these endpoints occasionally drop a single request. The error
    // message only shows if every source fails.
    async function fetchSongs() {
      let lastErr = null;
      for (const source of SEARCH_SOURCES) {
        for (let attempt = 0; attempt <= SEARCH_RETRIES; attempt++) {
          try {
            const data = await loadJsonp(source.url(term), signal);
            return source.toSongs(data);
          } catch (err) {
            if (err.name === "AbortError") throw err;
            lastErr = err;
            if (attempt < SEARCH_RETRIES) {
              await new Promise((r) => setTimeout(r, SEARCH_RETRY_DELAY_MS));
              if (signal.aborted) throw new DOMException("Aborted", "AbortError");
            }
          }
        }
      }
      throw lastErr || new Error("Search failed");
    }

    try {
      const results = dedupeByTrack(await fetchSongs());

      if (results.length === 0) {
        searchStatusEl.textContent = "No songs found.";
        return;
      }
      searchStatusEl.textContent = "";
      results.forEach((song) => {
        searchResultsEl.appendChild(
          searchRequest ? renderRequestRow(song) : renderSongRow(song, { withFavStar: false })
        );
      });
    } catch (err) {
      if (err.name === "AbortError") return; // superseded by a newer search
      searchStatusEl.textContent =
        "Couldn't reach the music search. Check your connection, or try again in a moment.";
    }
  }

  searchInput.addEventListener("input", () => {
    // Typing a search means they're done with the custom-song form -- fold it
    // back up (without wiping what they'd typed there).
    if (!customForm.hidden) {
      customForm.hidden = true;
      customToggle.hidden = false;
    }
    const term = searchInput.value.trim();
    clearTimeout(searchDebounceTimer);

    if (term.length < 2) {
      if (searchAbortController) searchAbortController.abort();
      searchResultsEl.innerHTML = "";
      searchStatusEl.textContent = "";
      return;
    }

    searchDebounceTimer = setTimeout(() => runSearch(term), SEARCH_DEBOUNCE_MS);
  });

  addBtn.addEventListener("click", () => openSearch());
  searchBackBtn.addEventListener("click", closeSearch);

  /* ---------- External chord / tab sources ---------- */
  // The app never stores or scrapes chord/tab content itself -- each button
  // just deep-links to a search on an external site with "<artist> <title>"
  // pre-filled. Chord sources differ per instrument: guitar goes to the
  // guitar tab/chord sites, piano goes to piano-oriented ones. Ultimate
  // Guitar's `type[]` filter separates guitar formats: 300 = Chords,
  // 200 = Tab, 500 = Guitar Pro.
  const CHORD_SOURCES = {
    guitar: [
      { name: "Ultimate Guitar", url: (q) => `https://www.ultimate-guitar.com/search.php?search_type=title&value=${q}&type[]=300` },
      { name: "e-chords",        url: (q) => `https://www.e-chords.com/search-all/${q}` },
      { name: "Chordify",        url: (q) => `https://chordify.net/search/${q}` },
    ],
    piano: [
      { name: "Chordify",      url: (q) => `https://chordify.net/search/${q}` },
      { name: "OnlinePianist", url: (q) => `https://www.onlinepianist.com/search?q=${q}` },
      { name: "Musescore",     url: (q) => `https://musescore.com/sheetmusic?text=${q}` },
    ],
  };
  // Guitar only -- piano mode hides the Tabs section entirely.
  const TAB_SOURCES = [
    { name: "Ultimate Guitar", url: (q) => `https://www.ultimate-guitar.com/search.php?search_type=title&value=${q}&type[]=200&type[]=500` },
    { name: "Songsterr",       url: (q) => `https://www.songsterr.com/?pattern=${q}` },
  ];

  // iTunes track names often carry a trailing qualifier -- "(Remastered)",
  // "(2009 Remaster)", "(Live)", "- Single Version" -- that only hurts a
  // search on a chords/tabs site. Strip those, but leave real parenthetical
  // titles (e.g. "(Sittin' On) The Dock of the Bay") alone.
  const TITLE_NOISE = /\b(remaster(ed)?|mono|stereo|version|live|unplugged|acoustic|deluxe|edition|edit|mix|remix|re-?recorded|anniversary|radio|single|explicit|clean|bonus|take \d+|feat\.?)\b/i;

  function cleanTitleForSearch(title) {
    return title
      .replace(/\s*[([][^)\]]*[)\]]\s*$/g, (m) => (TITLE_NOISE.test(m) ? " " : m))
      .replace(/\s*[-–—]\s*[^-–—]*$/, (m) => (TITLE_NOISE.test(m) ? "" : m))
      .replace(/\s{2,}/g, " ")
      .trim() || title;
  }

  function renderSourceButtons(container, sources, query) {
    const q = encodeURIComponent(query);
    container.innerHTML = "";
    sources.forEach((src) => {
      const a = document.createElement("a");
      a.className = "source-link";
      a.href = src.url(q);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.innerHTML =
        `<span>${src.name}</span>` +
        '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M14 5h5v5M19 5l-8.5 8.5M12 5H7a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      container.appendChild(a);
    });
  }

  /* ---------- Tempo lookup (best effort) ---------- */
  // Two catalogues, both without a key:
  //  - Deezer's own track record carries a `bpm` (about half the tracks have
  //    one; 0 = unknown). It's analysed by software, so slow songs often come
  //    back at double speed (Thinking Out Loud: 158 instead of 79).
  //  - Music I Want (musiciwant.com, CORS-open, 100 requests/day per IP) looks
  //    a song up by artist + title and tends to give the felt tempo.
  // When Deezer's number is high and the other one is about half of it, the
  // other one wins. TheAudioDB used to be asked here too; none of a 35-song
  // test library had a tempo there, so it's gone. Results are kept in
  // localStorage (misses only for a few days) so the daily limit isn't burned.
  const bpmCache = new Map();
  const BPM_CACHE_KEY = "guitar-bpm-cache";
  const BPM_MISS_MS = 3 * 24 * 3600 * 1000;

  function readBpmStore() {
    try {
      return JSON.parse(localStorage.getItem(BPM_CACHE_KEY)) || {};
    } catch (e) {
      return {};
    }
  }
  function validBpm(v) {
    v = Math.round(Number(v));
    return Number.isFinite(v) && v >= 40 && v <= 260 ? v : null;
  }

  // One request per song per visit: both the tempo and the length come from it.
  const deezerTracks = new Map();
  function deezerTrack(id) {
    if (!deezerTracks.has(id)) {
      const p = loadJsonp("https://api.deezer.com/track/" + id.slice(7) + "?output=jsonp");
      p.catch(() => deezerTracks.delete(id));
      deezerTracks.set(id, p);
    }
    return deezerTracks.get(id);
  }
  // Length of the song in seconds, 0 when unknown (js/songsheet.js).
  async function getTrackDuration(id) {
    if (!/^deezer:\d+$/.test(id || "")) return 0;
    try {
      const data = await deezerTrack(id);
      return Number(data && data.duration) || 0;
    } catch (err) {
      return 0;
    }
  }

  // Resolves to a number, null (not known there) or undefined (couldn't ask).
  async function deezerBpm(id) {
    if (!/^deezer:\d+$/.test(id || "")) return null;
    try {
      const data = await deezerTrack(id);
      return validBpm(data && data.bpm);
    } catch (err) {
      return undefined;
    }
  }
  async function musicIWantBpm(artist, title) {
    try {
      const q = new URLSearchParams({ title: cleanTitleForSearch(title || "").trim(), artist: (artist || "").trim() });
      const res = await fetch("https://musiciwant.com/api/v1/song?" + q);
      if (res.status === 404) return null;
      if (!res.ok) return undefined;
      const data = await res.json();
      return data && data.found && data.song ? validBpm(data.song.bpm) : null;
    } catch (err) {
      return undefined;
    }
  }
  function pickBpm(dz, mw) {
    if (dz && mw) return dz > 140 && Math.abs(mw * 2 - dz) <= dz * 0.12 ? mw : dz;
    return dz || mw || null;
  }

  async function fetchBpm(artist, title, id) {
    const cacheKey = `${artist}␟${title}`.toLowerCase();
    if (bpmCache.has(cacheKey)) return bpmCache.get(cacheKey);
    const hit = readBpmStore()[cacheKey];
    if (hit && (hit.bpm || Date.now() - hit.at < BPM_MISS_MS)) {
      bpmCache.set(cacheKey, hit.bpm);
      return hit.bpm;
    }
    const [dz, mw] = await Promise.all([deezerBpm(id), musicIWantBpm(artist, title)]);
    const bpm = pickBpm(dz, mw);
    // Both unreachable (offline): don't remember "no tempo".
    if (dz === undefined && mw === undefined) return null;
    bpmCache.set(cacheKey, bpm);
    try {
      const store = readBpmStore();
      store[cacheKey] = { bpm, at: Date.now() };
      localStorage.setItem(BPM_CACHE_KEY, JSON.stringify(store));
    } catch (err) {
      /* just asked again next time */
    }
    return bpm;
  }

  /* ---------- Song detail overlay ---------- */
  // "Opening" a song (from search or from the library) just shows this page
  // -- it is NOT saved to the library until the Save button is tapped. If
  // the song is already in the library, that saved entry (with its
  // favorite flag) is shown instead of a fresh transient copy.
  let currentDetailId = null;
  let currentDetailSong = null;
  let detailSeq = 0;      // guards against a late BPM response landing on the wrong song
  let detailBpm = null;

  function setDetailMeta(bpm) {
    const parts = [
      currentDetailSong && currentDetailSong.album,
      currentDetailSong && currentDetailSong.year,
      bpm ? `${bpm} BPM` : null,
    ].filter(Boolean);
    detailMeta.textContent = parts.join(" · ");
    detailMeta.hidden = parts.length === 0;
  }

  // "Add to library" only shows while the song isn't saved; removing it is a
  // deliberate, confirmed step in the ... menu.
  function updateSaveButton(isSaved) {
    detailSaveBtn.hidden = isSaved;
    detailFavBtn.hidden = !isSaved;
  }

  function openDetail(song, opts) {
    const existing = findEntry(song.id);
    const saved = Boolean(existing);
    currentDetailId = song.id;
    currentDetailSong = existing || { ...song, favorite: false };
    const custom = Boolean(currentDetailSong.custom);
    const mySeq = ++detailSeq;
    detailBpm = null;
    metronomeAvailable = false;
    refreshExpandableVisibility();

    detailArt.src = song.artworkUrl || FALLBACK_ART;
    detailArt.onerror = () => { detailArt.onerror = null; detailArt.src = FALLBACK_ART; };
    detailTitle.textContent = song.title;
    detailArtist.textContent = song.artist || "";
    detailArtist.hidden = !song.artist;
    setDetailMeta(null);

    // Custom songs have no external chord/tab pages and no catalogue tempo --
    // the detail view is then just art + title + save/remove.
    currentIsCustom = custom;
    refreshExpandableVisibility();
    if (!custom) {
      const linkQuery = `${song.artist} ${cleanTitleForSearch(song.title)}`.trim();
      const piano = currentInstrument() === "piano";
      renderSourceButtons(detailChordLinks, CHORD_SOURCES[piano ? "piano" : "guitar"], linkQuery);
      if (detailTabGroup) detailTabGroup.hidden = piano;
      if (piano) {
        detailTabLinks.innerHTML = "";
      } else {
        renderSourceButtons(detailTabLinks, TAB_SOURCES, linkQuery);
      }
    }

    updateSaveButton(saved);
    detailFavBtn.setAttribute("aria-pressed", currentDetailSong.favorite ? "true" : "false");

    hasSheet = false;
    refreshExpandableVisibility();
    detailOverlay.hidden = false;
    if (detailScroll) detailScroll.scrollTop = 0;
    document.body.classList.add("detail-open");
    closeSearch();
    // js/jam.js listens for this to move the "jam active" pill onto the
    // song's info page (and back off it on close).
    // `song` lets the jam host clear that song from its request list.
    document.dispatchEvent(new CustomEvent("songdetailchange", { detail: { open: true, song: currentDetailSong } }));

    // Lyrics-with-chords sheet (js/songsheet.js). Available for every song,
    // custom ones included -- a custom song is exactly where you'd paste
    // your own sheet.
    if (window.GuitarSongSheet) window.GuitarSongSheet.open(currentDetailSong, opts);

    // Best-effort tempo: if a catalogue knows it, show it beside the year and
    // reveal the "open in metronome" button.
    if (!custom) {
      fetchBpm(currentDetailSong.artist, currentDetailSong.title, currentDetailSong.id).then((bpm) => {
        if (mySeq !== detailSeq || detailOverlay.hidden || !bpm) return;
        detailBpm = bpm;
        detailBpmValue.textContent = String(bpm);
        setDetailMeta(bpm);
        metronomeAvailable = true;
        refreshExpandableVisibility();
      });
    }
  }

  function closeDetail() {
    detailOverlay.hidden = true;
    document.body.classList.remove("detail-open");
    if (window.GuitarUI) window.GuitarUI.close();
    if (window.GuitarSongSheet) window.GuitarSongSheet.close();
    currentDetailId = null;
    currentDetailSong = null;
    detailBpm = null;
    detailSeq++; // invalidate any in-flight tempo lookup
    document.dispatchEvent(new CustomEvent("songdetailchange", { detail: { open: false } }));
  }

  detailMetronomeBtn.addEventListener("click", () => {
    if (!detailBpm || !window.GuitarMetronome) return;
    const bpm = detailBpm;
    closeDetail();
    window.GuitarMetronome.playAtBpm(bpm, null, { autostart: false });
  });

  detailBackBtn.addEventListener("click", () => {
    // js/setlists.js owns "back" while a song was opened from a setlist --
    // it returns to that setlist's own screen instead of the bare library,
    // and reports true once it's already done so (closing the detail
    // overlay itself along the way).
    if (window.GuitarSetlists && window.GuitarSetlists.onDetailBack && window.GuitarSetlists.onDetailBack()) return;
    closeDetail();
  });

  function saveCurrentSong() {
    if (!currentDetailId || findEntry(currentDetailId)) return;
    const now = Date.now();
    dropTomb(currentDetailId);
    const entry = { ...currentDetailSong, favorite: false, savedAt: now, updatedAt: now };
    library.push(entry);
    commit();
    currentDetailSong = entry;
    updateSaveButton(true);
    // js/setlists.js listens for this to add a freshly-saved song straight
    // into whichever setlist the user was building when they went looking
    // for it via search -- see its pendingSetlistId.
    if (window.GuitarSetlists && window.GuitarSetlists.notifySongSaved) {
      window.GuitarSetlists.notifySongSaved(entry);
    }
    renderLibraryList();
  }

  // Remove from library -- and record the deletion so a merge with an older
  // copy (backup file / another device) doesn't resurrect it.
  function removeCurrentSong() {
    if (!currentDetailId || !findEntry(currentDetailId)) return;
    addTomb(currentDetailId);
    library = library.filter((s) => s.id !== currentDetailId);
    commit();
    currentDetailSong = { ...currentDetailSong, favorite: false };
    updateSaveButton(false);
    detailFavBtn.setAttribute("aria-pressed", "false");
    renderLibraryList();
  }

  detailSaveBtn.addEventListener("click", saveCurrentSong);

  function confirmRemove() {
    const title = (currentDetailSong && currentDetailSong.title) || "this song";
    window.GuitarUI.openSheet({
      title: "Remove from library?",
      render(body, api) {
        const p = document.createElement("p");
        p.className = "ui-sheet__text";
        p.textContent = `“${title}” leaves your library. Its chord sheet stays on this device.`;
        body.appendChild(p);
        const row = document.createElement("div");
        row.className = "ui-sheet__actions";
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "songsheet__btn";
        cancel.textContent = "Cancel";
        cancel.addEventListener("click", api.close);
        const yes = document.createElement("button");
        yes.type = "button";
        yes.className = "songsheet__btn songsheet__btn--danger";
        yes.textContent = "Remove";
        yes.addEventListener("click", () => {
          api.close();
          removeCurrentSong();
        });
        row.appendChild(cancel);
        row.appendChild(yes);
        body.appendChild(row);
      },
    });
  }

  // "Find another sheet": the external chord/tab sites plus the in-app
  // fetch, in one sheet -- the same links the song screen shows by itself
  // while there is no sheet.
  function openFindSheet() {
    if (!currentDetailSong) return;
    const song = currentDetailSong;
    window.GuitarUI.openSheet({
      title: "Find another sheet",
      render(body, api) {
        const SS = window.GuitarSongSheet;
        if (SS && SS.getActions) {
          const a = SS.getActions();
          const fetchBtn = document.createElement("button");
          fetchBtn.type = "button";
          fetchBtn.className = "songsheet__btn songsheet__btn--primary";
          fetchBtn.textContent = "Fetch automatically";
          fetchBtn.addEventListener("click", () => {
            api.close();
            a.fetchNew();
          });
          body.appendChild(fetchBtn);
        }
        if (!song.custom) {
          const q = `${song.artist} ${cleanTitleForSearch(song.title)}`.trim();
          const piano = currentInstrument() === "piano";
          const h1 = document.createElement("h3");
          h1.className = "ui-sheet__sub";
          h1.textContent = "Chords";
          body.appendChild(h1);
          const c = document.createElement("div");
          c.className = "song-links__buttons";
          body.appendChild(c);
          renderSourceButtons(c, CHORD_SOURCES[piano ? "piano" : "guitar"], q);
          if (!piano) {
            const h2 = document.createElement("h3");
            h2.className = "ui-sheet__sub";
            h2.textContent = "Tabs";
            body.appendChild(h2);
            const t = document.createElement("div");
            t.className = "song-links__buttons";
            body.appendChild(t);
            renderSourceButtons(t, TAB_SOURCES, q);
          }
        }
      },
    });
  }

  const ICONS = {
    list: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 6h13M4 12h13M4 18h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" fill="none"/><circle cx="20" cy="6" r="1.6" fill="currentColor"/><circle cx="20" cy="12" r="1.6" fill="currentColor"/></svg>',
    metro: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M9 21h6l-2-15h-2Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 9l4 10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
    edit: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 20h4L18.5 9.5a2 2 0 0 0-2.8-2.8L5 17.2V20z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
    sync: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v4.5h-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    mic: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6 11v1a6 6 0 0 0 12 0v-1M12 19v3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
    globe: '<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4 12h16M12 4c2.5 2.2 2.5 13.800 0 16M12 4c-2.5 2.2-2.5 13.800 0 16" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
    learn: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M3 9.5 12 5l9 4.5-9 4.5-9-4.5Z M7 12v4.2c1.4 1.2 3.2 1.8 5 1.8s3.6-.6 5-1.8V12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 7h14M9 7V5.2a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7m-8 0 .7 12.2a1 1 0 0 0 1 .8h6.600a1 1 0 0 0 1-.8L17 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  };

  // The song screen's "..." menu: everything you do now and then. What shows
  // depends on whether the song is saved and whether it has a sheet.
  detailMoreBtn.addEventListener("click", () => {
    if (!currentDetailSong) return;
    const saved = Boolean(findEntry(currentDetailId));
    const SS = window.GuitarSongSheet;
    const a = SS && SS.getActions ? SS.getActions() : null;
    window.GuitarUI.openMenu(detailMoreBtn, [
      {
        label: "Paste a sheet",
        icon: ICONS.edit,
        hidden: !a || a.hasSheet,
        onClick: () => a.edit(),
      },
      {
        label: saved && findEntry(currentDetailId).learning ? "Mark as learned" : "Mark to learn",
        icon: ICONS.learn,
        hidden: !saved,
        onClick: () => toggleLearning(currentDetailId),
      },
      {
        label: "Add to setlist",
        icon: ICONS.list,
        hidden: !saved || !(window.GuitarSetlists && window.GuitarSetlists.openPicker),
        onClick: () => window.GuitarSetlists.openPicker(currentDetailSong),
      },
      {
        label: detailBpm ? `Open in metronome · ${detailBpm} BPM` : "Open in metronome",
        icon: ICONS.metro,
        hidden: !metronomeAvailable,
        onClick: () => detailMetronomeBtn.click(),
      },
      { divider: true, hidden: !(a && a.hasSheet) },
      { label: "Edit sheet", icon: ICONS.edit, hidden: !(a && a.hasSheet), onClick: () => a.edit() },
      {
        label: "Timing…",
        icon: ICONS.sync,
        hidden: !(a && a.hasTiming),
        onClick: () => a.openTiming(),
      },
      {
        label: a && a.playAlongOn ? "Stop play along" : "Play along",
        icon: ICONS.mic,
        hidden: !(a && a.hasChords),
        onClick: () => a.togglePlayAlong(),
      },
      {
        label: "Find another sheet",
        icon: ICONS.globe,
        hidden: !(a && a.hasSheet),
        onClick: openFindSheet,
      },
      { divider: true, hidden: !saved },
      { label: "Remove from library", icon: ICONS.trash, danger: true, hidden: !saved, onClick: confirmRemove },
    ]);
  });

  detailFavBtn.addEventListener("click", () => {
    if (!currentDetailId) return;
    toggleFavorite(currentDetailId);
  });

  // Any bottom-nav tap closes a search/detail overlay if one is open --
  // including "Library" itself, so it always drops you back to the plain
  // library list rather than leaving a song's detail page sitting open on
  // top of it (the overlay stays visible above the nav bar now, so it's
  // reachable mid-song -- see .overlay's CSS).
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeSearch();
      closeDetail();
      if (window.GuitarSetlists && window.GuitarSetlists.closeAll) window.GuitarSetlists.closeAll();
    });
  });

  // Switching instrument (guitar <-> piano) means a different saved list and
  // different chord sources, so reload from the other key and drop any open
  // overlay (its song ids belong to the list we just left).
  document.addEventListener("instrumentchange", () => {
    closeSearch();
    closeDetail();
    if (window.GuitarSetlists && window.GuitarSetlists.closeAll) window.GuitarSetlists.closeAll();
    library = loadSongs(currentInstrument());
    tombstones = loadTombs(currentInstrument());
    renderLibraryList();
  });

  // js/songsheet.js dispatches this whenever the sheet changes (opened, a
  // sheet added or removed, closed). With a sheet on screen the "Find a sheet"
  // links step out of the way.
  document.addEventListener("songsheetexpand", (e) => {
    hasSheet = Boolean(e.detail && e.detail.hasSheet);
    refreshExpandableVisibility();
  });

  /* ---------- Merge, snapshots, backup ---------- */
  // Pure: fold two {songs, tombstones} snapshots of ONE instrument into one.
  // Union by song id; when an id is on both sides the row with the newer
  // `updatedAt` wins. A tombstone removes a song only when the deletion is
  // at least as new as that row -- so re-adding a song after deleting it on
  // another device sticks. Tombstones past their TTL, or for a song that was
  // re-added more recently, are dropped.
  //
  // NOTE: the Cloudflare Worker in /server runs an identical merge; keep the
  // two in step if this changes.
  function mergeSnapshots(a, b) {
    const now = Date.now();

    const tombs = new Map();
    [].concat(a.tombstones || [], b.tombstones || []).forEach((t) => {
      if (!t || !t.id) return;
      const prev = tombs.get(t.id);
      if (!prev || (t.deletedAt || 0) > (prev.deletedAt || 0)) {
        tombs.set(t.id, { id: t.id, deletedAt: t.deletedAt || 0 });
      }
    });

    const rows = new Map();
    [].concat(a.songs || [], b.songs || []).forEach((s) => {
      if (!s || !s.id) return;
      const prev = rows.get(s.id);
      if (!prev || (s.updatedAt || 0) >= (prev.updatedAt || 0)) rows.set(s.id, s);
    });

    const songs = [];
    rows.forEach((s, id) => {
      const t = tombs.get(id);
      if (t && (t.deletedAt || 0) >= (s.updatedAt || 0)) return; // stays deleted
      songs.push(s);
    });

    const keptTombs = [];
    tombs.forEach((t, id) => {
      if (now - (t.deletedAt || 0) > TOMB_TTL_MS) return;
      const s = rows.get(id);
      if (s && (s.updatedAt || 0) > (t.deletedAt || 0)) return; // re-added since
      keptTombs.push(t);
    });

    return { songs: songs, tombstones: keptTombs };
  }

  function snapshotOf(inst) {
    return { songs: loadSongs(inst), tombstones: loadTombs(inst) };
  }

  // The whole app's library state, both instruments -- what a backup file
  // holds and what the cloud sync sends up.
  function getAllSnapshot() {
    const out = {};
    INSTRUMENTS.forEach((inst) => (out[inst] = snapshotOf(inst)));
    return out;
  }

  // Merge an incoming {guitar:{songs,tombstones}, piano:{...}} into local
  // storage. Returns the merged result and re-renders the visible list.
  function applySnapshot(incoming) {
    if (!incoming || typeof incoming !== "object") return getAllSnapshot();
    const merged = {};
    INSTRUMENTS.forEach((inst) => {
      const inSnap = incoming[inst];
      merged[inst] = inSnap
        ? mergeSnapshots(snapshotOf(inst), {
            songs: normalizeSongs(Array.isArray(inSnap.songs) ? inSnap.songs : []),
            tombstones: Array.isArray(inSnap.tombstones) ? inSnap.tombstones : [],
          })
        : snapshotOf(inst);
      persist(inst, merged[inst].songs, merged[inst].tombstones);
    });
    const cur = currentInstrument();
    purgeLyricsSync();
    library = loadSongs(cur);
    tombstones = loadTombs(cur);
    renderLibraryList();
    return merged;
  }

  // The backup file holds EVERYTHING: library, setlists, preferences and the
  // chord/lyric sheets (the file only ever lives on the user's own device, so
  // the copyright reason for keeping sheets out of the cloud doesn't apply).
  // format 1 files (library only) still import fine.
  function exportData() {
    const ud = window.GuitarUserData;
    const out = { app: "guitar", format: 2, exportedAt: Date.now(), libraries: getAllSnapshot() };
    if (ud) {
      out.setlists = ud.getSetlists();
      out.settings = ud.getSettings();
      out.sheets = ud.getSheets();
    }
    return JSON.stringify(out, null, 2);
  }

  // Takes the parsed contents of a backup file and merges it in. Throws if
  // it isn't a Guitar backup.
  function importData(obj) {
    if (!obj || obj.app !== "guitar" || !obj.libraries || typeof obj.libraries !== "object") {
      throw new Error("Not a Guitar backup file.");
    }
    const result = { merged: applySnapshot(obj.libraries), setlists: 0, sheets: 0, settingsChanged: [] };
    const ud = window.GuitarUserData;
    if (ud) {
      result.setlists = ud.applySetlists(obj.setlists);
      result.sheets = ud.applySheets(obj.sheets);
      result.settingsChanged = ud.applySettings(obj.settings);
    }
    return result;
  }

  function countSongs(snap) {
    return INSTRUMENTS.reduce(
      (n, inst) => n + ((snap[inst] && snap[inst].songs.length) || 0),
      0
    );
  }

  // Exposed for js/sync.js (optional cloud sync) and js/spotify.js /
  // js/backingtrack.js (setSongField).
  // openDetail/closeDetail/renderSongRow/openSearch/getSong/sortedLibrary are
  // reused by js/setlists.js so a setlist's song cards, add-songs picker and
  // the "open a song from a setlist" flow all go through the exact same
  // rendering and storage this file already owns, rather than a second copy.
  window.GuitarLibrary = {
    getAllSnapshot,
    applySnapshot,
    mergeSnapshots,
    setSongField,
    isDetailOpen: () => !detailOverlay.hidden,
    openDetail,
    closeDetail,
    renderSongRow,
    openSearch,
    closeRequestSearch,
    getSong: (id) => findEntry(id),
    getDetailBpm: () => detailBpm,
    getTrackDuration,
    sortedLibrary,
  };

  /* ---------- Backup buttons (Settings) ---------- */
  const exportBtn = document.getElementById("export-btn");
  const importBtn = document.getElementById("import-btn");
  const importFile = document.getElementById("import-file");
  const backupStatus = document.getElementById("backup-status");

  function setBackupStatus(msg, isError) {
    if (!backupStatus) return;
    backupStatus.textContent = msg || "";
    backupStatus.classList.toggle("is-error", Boolean(isError));
  }

  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      try {
        const date = new Date().toISOString().slice(0, 10);
        const blob = new Blob([exportData()], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `guitar-library-${date}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        setBackupStatus(`Saved guitar-library-${date}.json`);
      } catch (err) {
        setBackupStatus("Couldn't export: " + err.message, true);
      }
    });
  }

  if (importBtn && importFile) {
    importBtn.addEventListener("click", () => importFile.click());
    importFile.addEventListener("change", () => {
      const file = importFile.files && importFile.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const before = countSongs(getAllSnapshot());
          const r = importData(JSON.parse(reader.result));
          const added = countSongs(getAllSnapshot()) - before;
          const parts = [];
          if (added > 0) parts.push(`${added} new song${added === 1 ? "" : "s"}`);
          if (r.setlists > 0) parts.push(`${r.setlists} setlist${r.setlists === 1 ? "" : "s"}`);
          if (r.sheets > 0) parts.push(`${r.sheets} chord sheet${r.sheets === 1 ? "" : "s"}`);
          let msg = parts.length ? "Merged in — " + parts.join(", ") + "." : "Merged in — nothing new to add.";
          if (r.settingsChanged.length) {
            setBackupStatus(msg + " Settings restored — reloading…");
            setTimeout(() => location.reload(), 1200);
          } else {
            setBackupStatus(msg);
          }
        } catch (err) {
          setBackupStatus("Couldn't import: " + err.message, true);
        }
        importFile.value = "";
      };
      reader.onerror = () => {
        setBackupStatus("Couldn't read that file.", true);
        importFile.value = "";
      };
      reader.readAsText(file);
    });
  }

  /* ---------- Init ---------- */
  renderLibraryList();
})();
