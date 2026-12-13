"use strict";
const { Plugin, PluginSettingTab, Setting, Modal, Notice, requestUrl, setIcon, normalizePath, TFile, MarkdownRenderChild, ItemView, parseYaml, stringifyYaml } = require("obsidian");

const VIEW = "citadel-music-player";

const DEFAULTS = {
  folder: "Music/Tracks",
  player: true,
  readClipboard: false,
  playlists: [],
  syncPlaylistsOnOpen: false,
};
const STATUSES = [
  ["в ротации", "disc-3"],
  ["любимое", "heart"],
  ["послушать", "bookmark"],
  ["архив", "archive"],
];
const SORTS = {
  "оценка": (a, b) => (b.r - a.r) || cmpDate(a, b),
  "новые": (a, b) => cmpDate(a, b),
  "исполнитель": (a, b) => a.artist.localeCompare(b.artist, "ru") || a.title.localeCompare(b.title, "ru"),
  "название": (a, b) => a.title.localeCompare(b.title, "ru"),
};
const cmpDate = (a, b) => String(b.added).localeCompare(String(a.added)) || b.mtime - a.mtime;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const clampRate = (v) => Math.max(0, Math.min(10, Math.round(Number(v) || 0)));
const today = () => window.moment ? window.moment().format("YYYY-MM-DD") : new Date().toISOString().slice(0, 10);
const list = (v) => [].concat(v ?? []).flat().filter(Boolean).map((x) => String(x).trim()).filter(Boolean);
const safeName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
// Перемешивает копию списка, сохраняя исходный порядок для других представлений.
const shuffle = (tracks) => {
  const shuffled = tracks.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
};
const mmss = (ms) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const ico = (el, name) => { setIcon(el, name); return el; };
// обложка, а если картинка не загрузилась, пластинка
function coverImg(box, src, ph = "disc-3", size) {
  box.empty();
  if (!webUrl(src)) return ico(box.createSpan({ cls: "mu-cover-ph" }), ph);
  // для мелких карточек берём обложку поменьше, яндекс отдаёт любой размер
  if (size) src = String(src).replace(/\/\d+x\d+$/, `/${size}`);
  const img = box.createEl("img", { attr: { src, alt: "", loading: "lazy", decoding: "async" } });
  img.addEventListener("error", () => { img.remove(); box.prepend(ico(createSpan({ cls: "mu-cover-ph" }), ph)); });
}

// Ссылки из заметок и виджета не должны запускать произвольные схемы ОС.
function webUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch { return null; }
}

function openWeb(value) {
  const url = webUrl(value);
  if (url) window.open(url.href, "_blank", "noopener,noreferrer");
  else new Notice("Нужна ссылка HTTP или HTTPS без данных для входа");
}

// Разбираем адрес сервиса по имени хоста, чтобы случайно не отправить чужую ссылку в oEmbed.
function parseLink(raw) {
  let url = String(raw || "").trim().match(/https?:\/\/\S+/)?.[0];
  const parsed = webUrl(url);
  if (!parsed) return null;
  const { hostname, pathname } = parsed;
  if (/^music\.yandex\.(ru|com|by|kz|uz)$/.test(hostname)) {
    url = "https://" + hostname + pathname;
    let m = pathname.match(/^\/album\/(\d+)\/track\/(\d+)\/?$/);
    if (m) return { url, source: "yandex", kind: "track", album: m[1], id: m[2] };
    m = pathname.match(/^\/track\/(\d+)\/?$/);
    if (m) return { url, source: "yandex", kind: "track", id: m[1] };
    m = pathname.match(/^\/users\/([^/]+)\/playlists\/(\d+)\/?$/);
    if (m) {
      let owner;
      try { owner = decodeURIComponent(m[1]); } catch { return null; }
      return { url, source: "yandex", kind: "playlist", owner, id: m[2] };
    }
    m = pathname.match(/^\/playlists\/([\w.-]+)\/?$/);
    if (m && playlistUuid(m[1])) return { url, source: "yandex", kind: "playlist", uuid: m[1] };
    m = pathname.match(/^\/album\/(\d+)\/?$/);
    if (m) return { url, source: "yandex", kind: "album", id: m[1], album: m[1] };
  }
  if (hostname === "open.spotify.com") return { url, source: "spotify", kind: "track" };
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(hostname)) return { url, source: "youtube", kind: "track" };
  if (/(^|\.)soundcloud\.com$/.test(hostname)) return { url, source: "soundcloud", kind: "track" };
  return { url, source: "web", kind: "track" };
}

async function getJson(url, { fresh = false } = {}) {
  const headers = { "User-Agent": UA, "Accept": "application/json" };
  if (fresh) headers["Cache-Control"] = "no-cache";
  const r = await requestUrl({ url, headers, throw: false });
  if (r.status !== 200) throw new Error("HTTP " + r.status);
  return r.json;
}

const cover = (uri, size = "400x400") => uri ? "https://" + String(uri).replace(/^https?:\/\//, "").replace("%%", size) : "";

function fromYandexTrack(t, link) {
  const al = (t.albums || [])[0] || {};
  return {
    title: [t.title, t.version ? `(${t.version})` : ""].filter(Boolean).join(" "),
    artist: (t.artists || []).map((a) => a.name).join(", "),
    album: al.title || "",
    year: al.year || "",
    genre: al.genre || "",
    duration: t.durationMs ? mmss(t.durationMs) : "",
    cover: cover(t.coverUri || t.ogImage || al.coverUri),
    yandex: String(t.id || link.id || ""),
    albumId: String(al.id || link.album || ""),
  };
}

// В некоторых ответах id записан как «трек:альбом». Дубликаты определяем по треку.
const yandexTrackKey = (id) => String(id ?? "").match(/^(\d+)(?::\d+)?$/)?.[1] || "";
const playlistUuid = (id) => typeof id === "string" && /^[\w][\w.-]{0,127}$/.test(id);

// Сохранённые в старой версии источники содержат только owner и kind.
function savedPlaylistLink(playlist) {
  if (playlistUuid(playlist?.uuid)) return { uuid: playlist.uuid };
  if (typeof playlist?.owner === "string" && playlist.owner.trim() && /^\d+$/.test(String(playlist.kind))) {
    return { owner: playlist.owner, id: String(playlist.kind) };
  }
  return null;
}

// Читаем актуальный публичный плейлист. Сессия плеера и её cookies здесь не нужны.
async function fetchPlaylist(link) {
  const api = "https://api.music.yandex.net";
  if (link.uuid && !playlistUuid(link.uuid)) throw new Error("неверный идентификатор плейлиста");
  const endpoint = link.uuid ? `${api}/playlist/${encodeURIComponent(link.uuid)}`
    : `${api}/users/${encodeURIComponent(link.owner)}/playlists/${encodeURIComponent(link.id)}`;
  const pl = (await getJson(endpoint, { fresh: true })).result;
  if (!Array.isArray(pl?.tracks)) throw new Error("плейлист не найден или закрыт");
  const items = new Map();
  for (const row of pl.tracks) {
    const track = row?.track || row;
    const id = yandexTrackKey(track?.id ?? row?.id);
    if (!id) continue;
    if (!items.has(id) || (!items.get(id).track?.title && track?.title)) {
      items.set(id, { track, album: String(row?.albumId ?? "") });
    }
  }
  // Добираем карточки для ответа, в котором Яндекс вернул только идентификаторы.
  const bare = [...items].filter(([, item]) => !item.track?.title).map(([id]) => id);
  for (let i = 0; i < bare.length; i += 100) {
    const r = await getJson(`${api}/tracks?track-ids=${bare.slice(i, i + 100).join(",")}`);
    if (!Array.isArray(r?.result)) throw new Error("не удалось загрузить данные треков");
    for (const track of r.result) {
      const item = items.get(yandexTrackKey(track?.id));
      if (item && track?.title) item.track = track;
    }
  }
  const tracks = [];
  for (const [id, { track, album }] of items) {
    if (!track?.title) continue;
    const d = fromYandexTrack(track, { id, album });
    d.yandex = id;
    d.url = d.albumId ? `https://music.yandex.ru/album/${d.albumId}/track/${d.yandex}` : `https://music.yandex.ru/track/${d.yandex}`;
    tracks.push(d);
  }
  const count = Number(pl.trackCount) || pl.tracks.length;
  return {
    title: pl.title || "Плейлист", count, tracks,
    unavailable: (items.size - tracks.length) + Math.max(0, count - pl.tracks.length),
    owner: pl.owner?.login || link.owner || "", kind: String(pl.kind ?? link.id ?? ""),
    uuid: link.uuid || "",
  };
}

// яндекс отдаёт трек без токена, если не отдал, читаем саму страницу
async function fetchYandex(link) {
  try {
    if (link.kind === "album") {
      const a = (await getJson(`https://api.music.yandex.net/albums/${link.id}`)).result;
      return {
        title: a.title, artist: (a.artists || []).map((x) => x.name).join(", "), album: a.title,
        year: a.year || "", genre: a.genre || "", duration: a.trackCount ? `${a.trackCount} тр.` : "",
        cover: cover(a.coverUri), yandex: "", albumId: String(a.id), format: "альбом",
      };
    }
    const t = (await getJson(`https://api.music.yandex.net/tracks/${link.id}`)).result?.[0];
    if (t && t.title) return fromYandexTrack(t, link);
  } catch (e) {
    console.log("citadel-music: api", e);
  }
  const meta = await fetchPage(link.url);
  // заголовок вида «Название — Исполнитель. Слушать онлайн на Яндекс Музыке»
  const head = (meta.title || "").replace(/\.?\s*Слушать.*$/i, "").replace(/\s*[|·]\s*Яндекс.*$/i, "").trim();
  let [title, artist] = head.split(/\s+[—–-]\s+/);
  // а в og:description лежит «Исполнитель • Трек • 2017»
  const [descArtist, , descYear] = (meta.desc || "").split(/\s*•\s*/);
  if (!artist && descArtist) artist = descArtist;
  return {
    title: title || head, artist: artist || "", album: "", year: /^\d{4}$/.test(descYear || "") ? descYear : "", genre: "", duration: "",
    cover: meta.image || "", yandex: link.kind === "track" ? link.id : "", albumId: link.album || "",
  };
}

async function fetchPage(url) {
  if (!webUrl(url)) throw new Error("Некорректная ссылка");
  const r = await requestUrl({ url, headers: { "User-Agent": UA, "Accept-Language": "ru" }, throw: false });
  if (r.status >= 400) throw new Error("HTTP " + r.status);
  const doc = new DOMParser().parseFromString(r.text, "text/html");
  const og = (p) => doc.querySelector(`meta[property="og:${p}"]`)?.getAttribute("content") || "";
  return { title: og("title") || doc.title || "", image: og("image"), desc: og("description") };
}

async function fetchOembed(link) {
  const ep = {
    spotify: "https://open.spotify.com/oembed?url=",
    youtube: "https://www.youtube.com/oembed?format=json&url=",
    soundcloud: "https://soundcloud.com/oembed?format=json&url=",
  }[link.source];
  const base = { album: "", year: "", genre: "", duration: "", yandex: "", albumId: "" };
  if (ep) {
    try {
      const j = await getJson(ep + encodeURIComponent(link.url));
      let title = j.title || "", artist = j.author_name || "";
      // у ютуба часто «Исполнитель - Название»
      const parts = title.split(/\s+[—–-]\s+/);
      if (parts.length === 2 && (link.source === "youtube" || !artist)) [artist, title] = parts;
      if (link.source === "soundcloud" && title.includes(" by ")) title = title.replace(/ by .+$/, "");
      return Object.assign(base, { title, artist: artist.replace(/ - Topic$/, ""), cover: j.thumbnail_url || "" });
    } catch (e) {
      console.log("citadel-music: oembed", e);
    }
  }
  const meta = await fetchPage(link.url);
  const [a, b] = (meta.title || "").split(/\s+[—–-]\s+/);
  return Object.assign(base, { title: b ? b : a, artist: b ? a : "", cover: meta.image });
}

async function fetchTrack(link) {
  return link.source === "yandex" ? fetchYandex(link) : fetchOembed(link);
}

// полоска оценки из десяти делений, крестик или клик по тому же делению убирает оценку
function rateBar(parent, value, onSet, big) {
  const box = parent.createDiv({ cls: "mu-rate" + (big ? " is-big" : ""), attr: { role: "group", "aria-label": "Оценка трека" } });
  const cells = [];
  const paint = (n) => cells.forEach((c, i) => {
    c.toggleClass("on", i < n);
    c.toggleClass("hot", n >= 9 && i < n);
  });
  for (let i = 1; i <= 10; i++) {
    // Настоящая кнопка позволяет выставлять оценку клавиатурой и объявляет выбор скринридеру.
    const c = box.createEl("button", { cls: "mu-rate-cell", attr: { type: "button", "aria-label": `${i} из 10`, "aria-pressed": String(value === i) } });
    c.addEventListener("mouseenter", () => paint(i));
    c.addEventListener("click", (e) => {
      e.stopPropagation();
      set(value === i ? 0 : i);
    });
    cells.push(c);
  }
  const num = box.createSpan({ cls: "mu-rate-num", text: value ? String(value) : "–" });
  const clr = box.createEl("button", { cls: "mu-rate-clear", attr: { type: "button", "aria-label": "Убрать оценку" } });
  ico(clr, "x");
  clr.addEventListener("click", (e) => { e.stopPropagation(); set(0); });
  const set = (v) => {
    value = v;
    paint(v);
    cells.forEach((cell, index) => cell.setAttribute("aria-pressed", String(index + 1 === v)));
    num.setText(v ? String(v) : "–");
    clr.toggleClass("is-hidden", !v);
    onSet(v);
  };
  clr.toggleClass("is-hidden", !value);
  box.addEventListener("mouseleave", () => paint(value));
  paint(value);
  return box;
}

module.exports = class CitadelMusic extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.views = new Set();
    this.disposed = false;

    this.queue = [];
    this.pos = -1;
    this.addSettingTab(new MusicSettings(this.app, this));
    this.registerView(VIEW, (leaf) => new PlayerView(leaf, this));
    this.addCommand({ id: "open-player", name: "Открыть плеер", callback: () => this.showPlayer() });
    this.addCommand({ id: "play-top", name: "Играть лучшее", callback: () => this.playSource("топ") });
    this.addCommand({ id: "play-next", name: "Следующий трек", callback: () => this.skip(1) });
    this.addRibbonIcon("music", "Добавить трек", () => this.openAdd());
    this.addCommand({ id: "add-track", name: "Добавить трек", callback: () => this.openAdd() });
    this.addCommand({
      id: "sync-yandex-playlists",
      name: "Синхронизировать плейлисты Яндекса",
      callback: () => this.syncPlaylists(),
    });
    this.addCommand({ id: "open-hall", name: "Открыть зал Музыка", callback: () => this.app.workspace.openLinkText(this.hallPath(), "") });
    this.addCommand({
      id: "refresh-track",
      name: "Обновить данные трека по ссылке",
      checkCallback: (check) => {
        const f = this.app.workspace.getActiveFile();
        const ok = f && this.isTrack(f);
        if (ok && !check) this.refresh(f);
        return ok;
      },
    });

    this.registerMarkdownCodeBlockProcessor("citadel-music", (src, el, ctx) => {
      const view = new CollectionView(el, this, parseOpts(src));
      ctx.addChild(view);
    });
    this.registerMarkdownCodeBlockProcessor("citadel-music-track", (src, el, ctx) => {
      ctx.addChild(new TrackHeader(el, this, ctx.sourcePath));
    });

    // коллекция перерисовывается, когда меняются треки
    const touch = (f) => {
      if (!(f instanceof TFile) || !f.path.startsWith(this.root() + "/")) return;
      this.cache = null;
      // свою же оценку с карточки не перерисовываем, полоска уже обновилась
      if (this.quiet === f.path) { this.quiet = null; this.views.forEach((v) => v instanceof PlayerView && v.render()); return; }
      this.redraw();
    };
    this.registerEvent(this.app.metadataCache.on("changed", touch));
    this.registerEvent(this.app.vault.on("delete", touch));
    this.registerEvent(this.app.vault.on("create", touch));
    this.registerEvent(this.app.vault.on("rename", (f, old) => { if (String(old).startsWith(this.root() + "/")) this.redraw(); else touch(f); }));
    this.app.workspace.onLayoutReady(() => {
      if (!this.disposed && this.settings.syncPlaylistsOnOpen) void this.syncPlaylists({ automatic: true });
    });
  }

  root() { return normalizePath(this.settings.folder); }
  hallPath() { return this.root().split("/")[0] + "/Музыка.md"; }
  isTrack(f) { return this.app.metadataCache.getFileCache(f)?.frontmatter?.тип === "трек"; }

  redraw() {
    window.clearTimeout(this.redrawT);
    this.redrawT = window.setTimeout(() => this.views.forEach((v) => v.render()), 250);
  }

  tracks() {
    if (!this.cache) this.cache = this.scan();
    return this.cache.slice();
  }

  scan() {
    return this.app.vault.getMarkdownFiles()
      .filter((f) => f.path.startsWith(this.root() + "/"))
      .map((f) => {
        const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
        if (!fm || fm.тип !== "трек") return null;
        return {
          file: f, fm, mtime: f.stat.mtime,
          title: String(fm.название || f.basename), artist: String(fm.исполнитель || ""),
          r: clampRate(fm.оценка), status: String(fm.статус || "в ротации"),
          genre: String(fm.жанр || ""), tags: list(fm.теги), added: fm.добавлено || "",
          cover: fm.обложка || "", link: fm.ссылка || "", format: fm.формат || "трек",
        };
      })
      .filter(Boolean);
  }

  playable(t) { return !!(t && t.fm && t.fm.yandex_id && t.fm.yandex_album); }

  // подборки для очереди плеера
  source(name) {
    const all = this.tracks().filter((t) => this.playable(t));
    if (name === "топ") return all.filter((t) => t.r > 0).sort(SORTS["оценка"]);
    if (name === "любимое") return shuffle(all.filter((t) => t.status === "любимое"));
    if (name === "свежее") return all.sort(SORTS["новые"]).slice(0, 50);
    if (name === "послушать") return all.filter((t) => t.status === "послушать");
    return shuffle(all.filter((t) => t.status !== "архив"));
  }

  async showPlayer() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW, active: true });
    }
    ws.revealLeaf(leaf);
    return leaf.view;
  }

  async play(track, queue) {
    if (!this.playable(track)) {
      if (track && track.link) openWeb(track.link);
      else new Notice("У трека нет данных Яндекса, обнови его по ссылке");
      return;
    }
    if (!this.settings.player) return openWeb(track.link);
    this.queue = (queue || [track]).filter((t) => this.playable(t));
    this.pos = Math.max(0, this.queue.findIndex((t) => t.file.path === track.file.path));
    if (!this.queue.length) { this.queue = [track]; this.pos = 0; }
    this.playlist = null;
    const view = await this.showPlayer();
    if (view && view.load) view.load();
  }

  async playSource(name) {
    const q = this.source(name);
    if (!q.length) return new Notice(name === "топ" ? "Пока нет оценённых треков" : "Здесь пока пусто");
    await this.play(q[0], q);
  }

  async playPlaylist(pl) {
    this.playlist = pl;
    const view = await this.showPlayer();
    if (view && view.load) view.load();
  }

  // Очередью управляет плагин, а порядком чужого плейлиста — виджет Яндекса.
  skip(direction) {
    if (!this.playlist) return this.step(direction);
    const player = this.app.workspace.getLeavesOfType(VIEW)[0]?.view;
    return player?.control(direction > 0 ? "nexttrack" : "previoustrack");
  }

  step(d) {
    if (!this.queue.length) return this.playSource("всё");
    this.pos = (this.pos + d + this.queue.length) % this.queue.length;
    this.playlist = null;
    this.app.workspace.getLeavesOfType(VIEW).forEach((l) => l.view.load && l.view.load());
  }

  current() {
    const t = this.queue[this.pos];
    if (!t) return null;
    // берём свежие данные из заметки, вдруг оценка поменялась
    return this.tracks().find((x) => x.file.path === t.file.path) || t;
  }

  async setFm(file, patch) {
    if (Object.keys(patch).length === 1 && "оценка" in patch) this.quiet = file.path;
    await this.app.fileManager.processFrontMatter(file, (fm) => Object.assign(fm, patch));
  }

  findByLink(link) {
    return this.tracks().find((t) => (link.id && link.source === "yandex" && String(t.fm.yandex_id || "") === link.id && link.kind === "track") || t.link === link.url);
  }

  async openAdd() {
    let clip = "";
    if (this.settings.readClipboard) {
      try { clip = (await navigator.clipboard.readText()) || ""; } catch (e) { clip = ""; }
    }
    new AddModal(this.app, this, parseLink(clip)?.url || "").open();
  }

  async create(data, folder = this.root()) {
    if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder).catch(() => {});
    const base = safeName([data.artist, data.title].filter(Boolean).join(" — ")) || "Трек " + today();
    let path = normalizePath(`${folder}/${base}.md`), n = 2;
    while (this.app.vault.getAbstractFileByPath(path)) path = normalizePath(`${folder}/${base} ${n++}.md`);
    const yaml = stringifyYaml({
      тип: "трек",
      формат: data.format || "трек",
      название: data.title || "",
      исполнитель: data.artist || "",
      альбом: data.album || "",
      год: data.year || "",
      жанр: data.genre || "",
      длительность: data.duration || "",
      оценка: clampRate(data.rate),
      статус: data.status || "в ротации",
      теги: list(data.tags),
      ссылка: data.url || "",
      обложка: data.cover || "",
      yandex_id: data.yandex || "",
      yandex_album: data.albumId || "",
      добавлено: today(),
    });
    // Сохраняем фронтматтер вместе с телом, чтобы при сбое не оставить пустую заметку.
    const body = "```citadel-music-track\n```\n\n## Заметки\n\n";
    return this.app.vault.create(path, `---\n${yaml.trimEnd()}\n---\n${body}`);
  }

  // При запуске и сразу после записи индекс Obsidian может отставать от файлов.
  async trackKeys(folder) {
    const files = this.app.vault.getMarkdownFiles().filter((file) => file.path.startsWith(folder + "/"));
    const have = new Set();
    for (let i = 0; i < files.length; i += 24) {
      const batch = await Promise.all(files.slice(i, i + 24).map(async (file) => {
        const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
        if (cached?.тип === "трек" && cached.yandex_id) return yandexTrackKey(cached.yandex_id);
        const markdown = await this.app.vault.cachedRead(file);
        const frontmatter = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)^---[ \t]*\r?$/m);
        if (!frontmatter || frontmatter.index !== 0) return "";
        let fields;
        try { fields = parseYaml(frontmatter[1]); }
        catch { throw new Error(`не удалось прочитать свойства заметки «${file.basename}»`); }
        return fields?.тип === "трек" ? yandexTrackKey(fields.yandex_id) : "";
      }));
      for (const id of batch) if (id) have.add(id);
    }
    return have;
  }

  // Один импорт за раз. Все источники в одном проходе пользуются одним набором ID.
  async withPlaylistJob(run) {
    if (this.playlistBusy) throw new Error("другой импорт или синхронизация уже выполняется");
    this.playlistBusy = true;
    try { return await run(); }
    finally { this.playlistBusy = false; }
  }

  async addMissingTracks(pl, extra, have, folder, progress) {
    let added = 0, skipped = 0;
    for (const [i, t] of pl.tracks.entries()) {
      if (this.disposed) break;
      const id = yandexTrackKey(t.yandex);
      if (!id || have.has(id)) skipped++;
      else {
        await this.create({ ...t, ...extra, yandex: id }, folder);
        have.add(id);
        added++;
      }
      if (progress) progress(i + 1, pl.tracks.length);
    }
    return { added, skipped };
  }

  async importPlaylist(pl, extra = {}, progress) {
    return this.withPlaylistJob(async () => {
      const folder = this.root();
      const have = await this.trackKeys(folder);
      const result = await this.addMissingTracks(pl, extra, have, folder, progress);
      const source = {
        title: pl.title, owner: pl.owner, kind: pl.kind, uuid: pl.uuid,
        status: extra.status, tags: list(extra.tags),
      };
      if (!this.disposed && savedPlaylistLink(source)) {
        if (!Array.isArray(this.settings.playlists)) this.settings.playlists = [];
        const i = this.settings.playlists.findIndex((x) => (source.uuid && x.uuid === source.uuid)
          || (source.owner && source.kind && x.owner === source.owner && String(x.kind) === source.kind));
        if (i < 0) this.settings.playlists.push(source);
        else this.settings.playlists[i] = { ...this.settings.playlists[i], ...source, uuid: source.uuid || this.settings.playlists[i].uuid };
        await this.saveData(this.settings);
      }
      return result;
    });
  }

  async syncPlaylists({ automatic = false } = {}) {
    if (automatic && this.playlistBusy) return;
    const sources = (Array.isArray(this.settings.playlists) ? this.settings.playlists : [])
      .map((source) => ({ source, link: savedPlaylistLink(source) })).filter(({ link }) => link);
    if (!sources.length) {
      if (!automatic) new Notice("Сначала добавь ссылку на публичный плейлист Яндекс Музыки");
      return;
    }
    try {
      await this.withPlaylistJob(async () => {
        if (!automatic) new Notice("Проверяю сохранённые плейлисты Яндекса…");
        const folder = this.root();
        const have = await this.trackKeys(folder);
        let added = 0, unavailable = 0;
        const failures = [];
        for (const { source, link } of sources) {
          if (this.disposed) return;
          let pl;
          try { pl = await fetchPlaylist(link); }
          catch {
            failures.push(`${source.title || "Без названия"} (недоступен)`);
            continue;
          }
          if (this.disposed) return;
          const extra = {
            status: source.status || "в ротации",
            tags: list(source.tags ?? [String(pl.kind) === "3" ? "мне нравится" : source.title || pl.title]),
            rate: 0,
          };
          try {
            // Считаем сохранённые треки даже если дальнейшая запись оборвётся.
            const before = have.size;
            try { await this.addMissingTracks(pl, extra, have, folder); }
            finally { added += have.size - before; }
          } catch {
            failures.push(`${source.title || pl.title} (ошибка записи)`);
            continue;
          }
          unavailable += pl.unavailable;
        }
        if (this.disposed || (automatic && !added && !unavailable && !failures.length)) return;
        const notes = [];
        if (added) notes.push(`Новых треков: ${added}`);
        else if (!failures.length && !unavailable) notes.push("Новых треков нет");
        if (unavailable) notes.push(`Без данных: ${unavailable}`);
        if (failures.length) notes.push(`Не удалось обновить: ${failures.join(", ")}`);
        new Notice(notes.join(". "), failures.length ? 10000 : 6000);
      });
    } catch (e) {
      if (!this.disposed) new Notice("Синхронизация остановилась: " + e.message);
    }
  }

  async refresh(file) {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
    const link = parseLink(fm.ссылка);
    if (!link) return new Notice("В заметке нет ссылки на трек");
    try {
      const d = await fetchTrack(link);
      const patch = {};
      const map = { название: d.title, исполнитель: d.artist, альбом: d.album, год: d.year, жанр: d.genre, длительность: d.duration, обложка: d.cover, yandex_id: d.yandex, yandex_album: d.albumId };
      for (const [k, v] of Object.entries(map)) if (v && !fm[k]) patch[k] = v;
      await this.setFm(file, patch);
      new Notice(Object.keys(patch).length ? "Дополнено: " + Object.keys(patch).join(", ") : "Новых данных нет");
    } catch (e) {
      new Notice("Не получилось загрузить данные: " + e.message);
    }
  }

  onunload() {
    this.disposed = true;
    window.clearTimeout(this.redrawT);
  }
};

function parseOpts(src) {
  const o = {};
  for (const line of src.split("\n")) {
    const m = line.match(/^\s*([^:]+):\s*(.+)$/);
    if (m) o[m[1].trim()] = m[2].trim();
  }
  return { mode: o["вид"] || "все", limit: Number(o["лимит"]) || 0, status: o["статус"] || "" };
}

class AddModal extends Modal {
  constructor(app, plugin, url) {
    super(app);
    this.plugin = plugin;
    this.d = { url, title: "", artist: "", album: "", year: "", genre: "", duration: "", cover: "", yandex: "", albumId: "", rate: 0, status: "в ротации", tags: [] };
  }

  onOpen() {
    const { contentEl, d } = this;
    this.modalEl.addClass("mu-modal");
    this.titleEl.setText("Новый трек");
    contentEl.empty();

    const row = contentEl.createDiv({ cls: "mu-link-row" });
    ico(row.createSpan({ cls: "mu-link-ico" }), "link");
    const input = row.createEl("input", { type: "text", cls: "mu-link", attr: { placeholder: "Ссылка на трек, альбом или плейлист Яндекс Музыки, Spotify, YouTube…" } });
    input.value = d.url;
    const go = row.createEl("button", { cls: "mod-cta", text: "Найти" });
    this.state = contentEl.createDiv({ cls: "mu-state" });

    const card = contentEl.createDiv({ cls: "mu-preview" });
    this.coverEl = card.createDiv({ cls: "mu-cover" });
    const info = card.createDiv({ cls: "mu-preview-info" });
    const field = (key, label) => {
      const w = info.createDiv({ cls: "mu-field" });
      w.createEl("label", { text: label });
      const i = w.createEl("input", { type: "text" });
      i.value = d[key] || "";
      i.addEventListener("input", () => { d[key] = i.value; if (key === "cover") this.paintCover(); });
      this.fields[key] = i;
      return i;
    };
    this.fields = {};
    field("title", "Название");
    field("artist", "Исполнитель");
    const two = info.createDiv({ cls: "mu-two" });
    const sub = (key, label, parent) => {
      const w = parent.createDiv({ cls: "mu-field" });
      w.createEl("label", { text: label });
      const i = w.createEl("input", { type: "text" });
      i.addEventListener("input", () => { d[key] = i.value; });
      this.fields[key] = i;
    };
    sub("album", "Альбом", two);
    sub("year", "Год", two);
    sub("genre", "Жанр", two);

    const rateBox = contentEl.createDiv({ cls: "mu-field" });
    rateBox.createEl("label", { text: "Оценка" });
    rateBar(rateBox, d.rate, (v) => { d.rate = v; }, true);

    const st = contentEl.createDiv({ cls: "mu-field" });
    st.createEl("label", { text: "Статус" });
    const chips = st.createDiv({ cls: "mu-chips" });
    for (const [name, icon] of STATUSES) {
      const c = chips.createSpan({ cls: "mu-chip" + (d.status === name ? " is-on" : "") });
      ico(c.createSpan({ cls: "mu-ico" }), icon);
      c.createSpan({ text: name });
      c.addEventListener("click", () => {
        d.status = name;
        chips.querySelectorAll(".mu-chip").forEach((x) => x.removeClass("is-on"));
        c.addClass("is-on");
      });
    }

    const tg = contentEl.createDiv({ cls: "mu-field" });
    tg.createEl("label", { text: "Метки через запятую" });
    const tags = tg.createEl("input", { type: "text", attr: { placeholder: "ночь, тренировка, грусть" } });
    tags.addEventListener("input", () => { d.tags = tags.value.split(",").map((x) => x.trim()).filter(Boolean); });

    const foot = contentEl.createDiv({ cls: "mu-foot" });
    const save = foot.createEl("button", { cls: "mod-cta", text: "Сохранить в коллекцию" });
    this.saveBtn = save;
    save.addEventListener("click", () => this.save());

    const lookup = () => this.lookup(input.value);
    go.addEventListener("click", lookup);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lookup(); } });
    // До явного поиска ссылка остаётся локальной. Смена адреса отменяет результат старого запроса.
    input.addEventListener("input", () => {
      this.pending = null;
      this.pl = null;
      this.d.url = parseLink(input.value)?.url || "";
      this.d.yandex = this.d.albumId = "";
      save.disabled = false;
      save.setText("Сохранить в коллекцию");
      this.say("");
    });
    this.paintCover();
    input.focus();
  }

  paintCover() {
    coverImg(this.coverEl, this.d.cover);
  }

  say(text, cls) {
    this.state.empty();
    this.state.className = "mu-state" + (cls ? " " + cls : "");
    if (text) this.state.setText(text);
  }

  async lookup(raw) {
    const link = parseLink(raw);
    if (!link) return this.say("Это не похоже на ссылку", "is-err");
    this.d.url = link.url;
    this.pending = link;
    this.saveBtn.disabled = true;
    try {
      await this.lookupMetadata(link);
    } finally {
      if (this.pending === link) this.saveBtn.disabled = false;
    }
  }

  async lookupMetadata(link) {
    if (link.kind === "playlist") return this.playlist(link);
    const dup = this.plugin.findByLink(link);
    if (dup) {
      this.say("");
      const a = this.state.createEl("a", { text: `Уже в коллекции: ${dup.file.basename}`, href: "#" });
      a.addEventListener("click", (e) => { e.preventDefault(); this.close(); this.app.workspace.getLeaf().openFile(dup.file); });
      this.state.addClass("is-warn");
    } else this.say("Ищу трек…", "is-busy");
    try {
      const got = await fetchTrack(link);
      if (this.pending !== link) return;
      Object.assign(this.d, Object.fromEntries(Object.entries(got).filter(([, v]) => v)));
      for (const [k, i] of Object.entries(this.fields)) i.value = this.d[k] || "";
      this.paintCover();
      if (!dup) this.say(got.title ? "Нашёл. Поставь оценку и сохраняй" : "Данные не нашлись, впиши название сам", got.title ? "is-ok" : "is-warn");
    } catch (e) {
      if (this.pending !== link) return;
      if (!dup) this.say("Не получилось загрузить данные (" + e.message + "). Впиши название и исполнителя сам", "is-warn");
    }
  }

  async playlist(link) {
    this.say("Читаю плейлист…", "is-busy");
    let pl;
    try {
      pl = await fetchPlaylist(link);
    } catch (e) {
      if (this.pending !== link) return;
      return this.say("Плейлист не открылся (" + e.message + "). Проверь, что он публичный", "is-err");
    }
    if (this.pending !== link) return;
    const have = new Set(this.plugin.tracks().map((t) => yandexTrackKey(t.fm.yandex_id)));
    const fresh = pl.tracks.filter((t) => !have.has(t.yandex)).length;
    this.d.title = pl.title;
    this.fields.title.value = pl.title;
    this.d.cover = pl.tracks[0]?.cover || "";
    this.paintCover();
    const missing = pl.unavailable ? ` Без данных: ${pl.unavailable}.` : "";
    this.say(`Плейлист «${pl.title}»: доступно ${pl.tracks.length}, новых ${fresh}.${missing} Источник сохранится для следующих синхронизаций.`, "is-ok");
    this.saveBtn.setText(fresh ? `Добавить ${fresh} треков` : "Сохранить источник");
    this.saveBtn.disabled = false;
    this.pl = pl;
  }

  async save() {
    const d = this.d;
    if (this.pl) {
      this.saveBtn.disabled = true;
      const tags = [...new Set([...list(d.tags), this.pl.title])];
      try {
        const res = await this.plugin.importPlaylist(this.pl, { status: d.status, tags, rate: 0 }, (i, n) => this.saveBtn.setText(`Добавляю ${i} из ${n}…`));
        this.close();
        new Notice(`Плейлист «${this.pl.title}»: добавлено ${res.added}, уже были ${res.skipped}`);
      } catch (e) {
        // Часть треков могла сохраниться; оставляем окно открытым и даём повторить импорт.
        this.say("Импорт остановился: " + e.message + ". Уже добавленные треки останутся в коллекции.", "is-err");
        this.saveBtn.disabled = false;
        this.saveBtn.setText("Повторить импорт");
      }
      return;
    }
    if (!d.title.trim() && !d.url) return this.say("Нужна хотя бы ссылка или название", "is-err");
    try {
      const file = await this.plugin.create(d);
      this.close();
      new Notice(`В коллекции: ${file.basename}`);
    } catch (e) {
      this.say("Не сохранилось: " + e.message, "is-err");
    }
  }

  onClose() { this.contentEl.empty(); }
}

// шапка внутри заметки трека
class TrackHeader extends MarkdownRenderChild {
  constructor(el, plugin, path) {
    super(el);
    this.plugin = plugin;
    this.path = path;
  }

  onload() {
    this.plugin.views.add(this);
    this.render();
  }

  onunload() { this.plugin.views.delete(this); }

  render() {
    const el = this.containerEl;
    const file = this.plugin.app.vault.getAbstractFileByPath(this.path);
    const fm = file && this.plugin.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) return;
    el.empty();
    const box = el.createDiv({ cls: "mu-track" });
    const cv = box.createDiv({ cls: "mu-cover is-big" });
    coverImg(cv, fm.обложка);
    const info = box.createDiv({ cls: "mu-track-info" });
    info.createDiv({ cls: "mu-kicker", text: [fm.формат === "альбом" ? "альбом" : "трек", fm.жанр, fm.год, fm.длительность].filter(Boolean).join(" · ") });
    info.createDiv({ cls: "mu-track-title", text: fm.название || file.basename });
    if (fm.исполнитель) info.createDiv({ cls: "mu-track-artist", text: fm.исполнитель });
    if (fm.альбом && fm.альбом !== fm.название) info.createDiv({ cls: "mu-muted", text: "из альбома «" + fm.альбом + "»" });
    rateBar(info, clampRate(fm.оценка), (v) => this.plugin.setFm(file, { оценка: v }), true);

    const chips = info.createDiv({ cls: "mu-chips" });
    for (const [name, icon] of STATUSES) {
      const c = chips.createSpan({ cls: "mu-chip" + ((fm.статус || "в ротации") === name ? " is-on" : "") });
      ico(c.createSpan({ cls: "mu-ico" }), icon);
      c.createSpan({ text: name });
      c.addEventListener("click", () => this.plugin.setFm(file, { статус: name }));
    }

    const act = info.createDiv({ cls: "mu-actions" });
    const me = this.plugin.tracks().find((x) => x.file.path === file.path);
    if (fm.ссылка || this.plugin.playable(me)) {
      const b = act.createEl("button", { cls: "mu-btn is-main" });
      ico(b.createSpan({ cls: "mu-ico" }), "play");
      b.createSpan({ text: "Слушать" });
      // очередь: эта заметка, дальше остальная коллекция по дате
      b.addEventListener("click", () => this.plugin.play(me, [me, ...this.plugin.source("свежее").filter((x) => x.file.path !== file.path)]));
    }
    if (fm.ссылка) {
      const b = act.createEl("button", { cls: "mu-btn" });
      ico(b.createSpan({ cls: "mu-ico" }), "external-link");
      b.createSpan({ text: "В Яндексе" });
      b.addEventListener("click", () => openWeb(fm.ссылка));
    }
    const tags = list(fm.теги);
    if (tags.length) {
      const t = info.createDiv({ cls: "mu-tags" });
      tags.forEach((x) => t.createSpan({ text: x }));
    }
  }
}

// коллекция: топ, поиск, фильтры, сортировка
class CollectionView extends MarkdownRenderChild {
  constructor(el, plugin, opts) {
    super(el);
    this.plugin = plugin;
    this.opts = opts;
    this.q = "";
    this.status = opts.status;
    this.genre = "";
    this.sort = opts.mode === "новые" ? "новые" : "оценка";
    this.layout = "grid";
  }

  onload() {
    this.plugin.views.add(this);
    this.render();
  }

  onunload() { this.plugin.views.delete(this); }

  render() {
    const el = this.containerEl;
    const all = this.plugin.tracks();
    el.empty();
    el.addClass("mu-root");
    if (this.opts.mode === "полоса") return this.strip(el, all);
    if (this.opts.mode === "топ" || this.opts.mode === "новые") {
      const sorted = all.filter((t) => this.opts.mode === "новые" || t.r > 0).sort(SORTS[this.sort]);
      return this.grid(el, sorted.slice(0, this.opts.limit || 6), "Пока пусто. Добавь первый трек кнопкой выше");
    }
    this.stats(el, all);

    const bar = el.createDiv({ cls: "mu-bar" });
    const search = bar.createEl("input", { type: "search", cls: "mu-search", attr: { placeholder: "Поиск по названию, исполнителю, меткам" } });
    search.value = this.q;
    const sel = bar.createEl("select", { cls: "dropdown mu-sort" });
    for (const k of Object.keys(SORTS)) sel.createEl("option", { text: "по " + (k === "новые" ? "дате" : k === "оценка" ? "оценке" : k === "исполнитель" ? "исполнителю" : "названию"), value: k });
    sel.value = this.sort;
    const lay = bar.createEl("button", { cls: "mu-btn mu-layout", attr: { "aria-label": "Сетка или список" } });
    ico(lay, this.layout === "grid" ? "list" : "layout-grid");

    const chips = el.createDiv({ cls: "mu-chips" });
    const chip = (label, on, fn) => {
      const c = chips.createSpan({ cls: "mu-chip" + (on ? " is-on" : ""), text: label });
      c.addEventListener("click", fn);
    };
    chip(`все · ${all.length}`, !this.status, () => { this.status = ""; this.render(); });
    for (const [name] of STATUSES) {
      const n = all.filter((t) => t.status === name).length;
      if (n) chip(`${name} · ${n}`, this.status === name, () => { this.status = this.status === name ? "" : name; this.render(); });
    }
    const genres = [...new Set(all.map((t) => t.genre).filter(Boolean))].sort();
    if (genres.length > 1) {
      chips.createSpan({ cls: "mu-sep" });
      for (const g of genres) chip(g, this.genre === g, () => { this.genre = this.genre === g ? "" : g; this.render(); });
    }

    const box = el.createDiv();
    const draw = () => {
      const q = this.q.toLowerCase().replace(/ё/g, "е");
      const rows = all
        .filter((t) => !this.status || t.status === this.status)
        .filter((t) => !this.genre || t.genre === this.genre)
        .filter((t) => !q || [t.title, t.artist, t.genre, t.fm.альбом, ...t.tags].join(" ").toLowerCase().replace(/ё/g, "е").includes(q))
        .sort(SORTS[this.sort]);
      box.empty();
      this.grid(box, rows, all.length ? "Ничего не нашлось" : "Пока пусто. Добавь первый трек кнопкой выше");
    };
    let qt = 0;
    search.addEventListener("input", () => { this.q = search.value; window.clearTimeout(qt); qt = window.setTimeout(draw, 180); });
    sel.addEventListener("change", () => { this.sort = sel.value; draw(); });
    lay.addEventListener("click", () => { this.layout = this.layout === "grid" ? "list" : "grid"; this.render(); });
    draw();
  }

  // полоса для дашборда: лучшее по оценке, добивается любимым и свежим, клик сразу играет
  strip(el, all) {
    const n = this.opts.limit || 12;
    const seen = new Set();
    const rows = [];
    const add = (list) => list.forEach((t) => { if (rows.length < n && !seen.has(t.file.path)) { seen.add(t.file.path); rows.push(t); } });
    add(all.filter((t) => t.r > 0).sort(SORTS["оценка"]));
    add(all.filter((t) => t.status === "любимое").sort(SORTS["новые"]));
    add(all.slice().sort(SORTS["новые"]));
    const head = el.createDiv({ cls: "mu-strip-head" });
    const btn = (icon, text, fn, main) => {
      const b = head.createEl("button", { cls: "mu-btn" + (main ? " is-main" : "") });
      ico(b.createSpan({ cls: "mu-ico" }), icon);
      b.createSpan({ text });
      b.addEventListener("click", fn);
    };
    btn("play", "Играть лучшее", () => this.plugin.playSource("топ"), true);
    btn("shuffle", "Вперемешку", () => this.plugin.playSource("всё"));
    btn("disc-3", "Зал Музыка", () => this.plugin.app.workspace.openLinkText(this.plugin.hallPath(), ""));
    const g = el.createDiv({ cls: "mu-strip" });
    if (!rows.length) g.createDiv({ cls: "mu-muted", text: "Треков пока нет" });
    rows.forEach((t) => {
      const c = g.createDiv({ cls: "mu-strip-card" + (t.r >= 9 ? " is-top" : ""), attr: { role: "button", tabindex: "0", "aria-label": `${t.artist} — ${t.title}` } });
      const cv = c.createDiv({ cls: "mu-cover" });
      coverImg(cv, t.cover, "disc-3", "200x200");
      ico(cv.createSpan({ cls: "mu-play" }), "play");
      if (t.r) c.createSpan({ cls: "mu-strip-rate", text: String(t.r) });
      c.createDiv({ cls: "mu-card-title", text: t.title });
      c.createDiv({ cls: "mu-card-artist", text: t.artist });
      const go = (e) => {
        if (e.ctrlKey || e.metaKey) return this.plugin.app.workspace.openLinkText(t.file.path, "", true);
        this.plugin.play(t, rows);
      };
      c.addEventListener("click", go);
      c.addEventListener("keydown", (e) => { if (e.key === "Enter") go(e); });
    });
  }

  stats(el, all) {
    const rated = all.filter((t) => t.r);
    const avg = rated.length ? (rated.reduce((s, t) => s + t.r, 0) / rated.length).toFixed(1) : "–";
    const byArtist = {};
    all.forEach((t) => t.artist.split(/,\s*/).filter(Boolean).forEach((a) => { byArtist[a] = (byArtist[a] || 0) + 1; }));
    const top = Object.entries(byArtist).sort((a, b) => b[1] - a[1])[0];
    const s = el.createDiv({ cls: "mu-stats" });
    const stat = (icon, v, l) => {
      const d = s.createDiv({ cls: "mu-stat" });
      ico(d.createSpan({ cls: "mu-ico" }), icon);
      d.createEl("b", { text: String(v) });
      d.createEl("small", { text: l });
    };
    stat("disc-3", all.length, "в коллекции");
    stat("star", avg, "средняя оценка");
    stat("heart", all.filter((t) => t.status === "любимое").length, "любимых");
    stat("mic-vocal", top ? top[0] : "–", top ? `чаще всех · ${top[1]}` : "чаще всех");
  }

  // рисуем порциями: все 400+ карточек разом подвешивают заметку
  grid(parent, rows, empty) {
    const g = parent.createDiv({ cls: this.layout === "list" && this.opts.mode === "все" ? "mu-list" : "mu-grid" });
    if (!rows.length) g.createDiv({ cls: "mu-muted", text: empty });
    const PAGE = 48;
    let shown = 0;
    const more = parent.createEl("button", { cls: "mu-btn mu-more" });
    const next = () => {
      rows.slice(shown, shown + PAGE).forEach((t) => this.card(g, t, rows));
      shown += PAGE;
      if (shown >= rows.length) { more.remove(); io && io.disconnect(); }
      else more.setText(`Показать ещё · осталось ${rows.length - shown}`);
    };
    more.addEventListener("click", next);
    // и сами догружаем, когда кнопка показалась на экране
    const io = window.IntersectionObserver ? new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) next(); }, { rootMargin: "400px" }) : null;
    next();
    if (io && more.isConnected) io.observe(more);
  }

  card(parent, t, rows) {
    const c = parent.createDiv({ cls: "mu-card" + (t.status === "любимое" ? " is-fav" : "") + (t.r >= 9 ? " is-top" : ""), attr: { role: "link", tabindex: "0" } });
    const cv = c.createDiv({ cls: "mu-cover" });
    coverImg(cv, t.cover, t.format === "альбом" ? "library" : "disc-3", "200x200");
    if (t.link) {
      const p = cv.createSpan({ cls: "mu-play", attr: { "aria-label": "Слушать" } });
      ico(p, "play");
      p.addEventListener("click", (e) => { e.stopPropagation(); this.plugin.play(t, rows); });
    }
    const info = c.createDiv({ cls: "mu-card-info" });
    info.createDiv({ cls: "mu-card-title", text: t.title });
    info.createDiv({ cls: "mu-card-artist", text: t.artist || "неизвестный исполнитель" });
    const meta = [t.format === "альбом" ? "альбом" : "", t.genre, t.status !== "в ротации" ? t.status : ""].filter(Boolean).join(" · ");
    if (meta) info.createDiv({ cls: "mu-kicker", text: meta });
    rateBar(info, t.r, (v) => this.plugin.setFm(t.file, { оценка: v }));
    const open = (e) => this.plugin.app.workspace.openLinkText(t.file.path, "", e.ctrlKey || e.metaKey);
    c.addEventListener("click", open);
    c.addEventListener("keydown", (e) => { if (e.key === "Enter") open(e); });
  }
}

// Этот код выполняется только в виджете Яндекса. Виджет может держать аудио вне DOM,
// но сам публикует позицию и регистрирует управление через стандартный Media Session.
function widgetMedia(action, seconds) {
  if (location.origin !== "https://music.yandex.ru" || !location.pathname.startsWith("/iframe/")) return null;
  const key = Symbol.for("citadel-music.media-session");
  const session = navigator.mediaSession;
  let state = window[key];
  if (!state) {
    state = { position: null, handlers: {} };
    window[key] = state;
    if (session?.setPositionState && session?.setActionHandler) {
      const publish = session.setPositionState.bind(session);
      const register = session.setActionHandler.bind(session);
      session.setPositionState = (position) => {
        const result = publish(position);
        state.position = position ? { ...position, updated: performance.now() } : null;
        return result;
      };
      session.setActionHandler = (name, handler) => {
        const result = register(name, handler);
        if (handler) state.handlers[name] = handler;
        else delete state.handlers[name];
        return result;
      };
    }
  }
  const media = Array.from(document.querySelectorAll("audio, video")).find(el => Number.isFinite(el.duration) && el.duration > 0);
  const record = state.position;
  const playback = session?.playbackState;
  const paused = playback && playback !== "none" ? playback !== "playing" : media?.paused ?? true;
  const duration = media?.duration ?? record?.duration ?? 0;
  const elapsed = paused || !record ? 0 : (performance.now() - record.updated) / 1000;
  const position = media?.currentTime ?? (record
    ? Math.min(duration, record.position + elapsed * (record.playbackRate || 1))
    : 0);
  const playButton = () => document.querySelector([
    'button[class*="_iframe-play_"]:not([disabled])',
    'button[aria-label*="Воспроизв" i]:not([disabled])',
    'button[aria-label="Play" i]:not([disabled])',
    'button[aria-label*="Слушать" i]:not([disabled])',
  ].join(", "));

  if (action === "start") {
    if (!paused) return true;
    const button = playButton();
    if (!button) return false;
    button.click();
    return true;
  }
  if (action === "toggle") {
    const name = paused ? "play" : "pause";
    if (state.handlers[name]) state.handlers[name]({ action: name });
    else if (media) {
      if (paused) return media.play().then(() => true, () => false);
      media.pause();
    } else if (paused && playButton()) playButton().click();
    else return false;
    return true;
  }
  if (action === "seek") {
    if (!Number.isFinite(seconds) || !Number.isFinite(duration) || duration <= 0) return false;
    const time = Math.min(duration, Math.max(0, seconds));
    if (state.handlers.seekto) {
      // Текущий обработчик виджета пропускает ноль. Одна миллисекунда звучит как начало.
      state.handlers.seekto({ action: "seekto", seekTime: Math.max(0.001, time) });
      return true;
    }
    if (!media) return false;
    for (let i = 0; i < media.seekable.length; i++) {
      if (time >= media.seekable.start(i) && time <= media.seekable.end(i)) {
        media.currentTime = time;
        return true;
      }
    }
    return false;
  }
  if (action === "nexttrack" || action === "previoustrack") {
    const handler = state.handlers[action];
    if (!handler) return false;
    handler({ action });
    return true;
  }
  return {
    duration,
    position,
    paused,
    ended: media?.ended ?? false,
    seekable: Boolean(state.handlers.seekto || media?.seekable.length),
    next: Boolean(state.handlers.nexttrack),
    previous: Boolean(state.handlers.previoustrack),
    toggle: Boolean(media || (paused ? state.handlers.play || playButton() : state.handlers.pause)),
  };
}

// Боковая панель показывает доступное время виджета и локальную очередь.
class PlayerView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.src = "";
    this.media = null;
    this.mediaRevision = 0;
    this.webReady = false;
  }

  getViewType() { return VIEW; }
  getDisplayText() { return "Плеер"; }
  getIcon() { return "music"; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("mu-player-view");
    this.frameBox = root.createDiv({ cls: "mu-frame" });
    this.info = root.createDiv();
    this.plugin.views.add(this);
    this.load();
  }

  async onClose() {
    this.plugin.views.delete(this);
    window.clearInterval(this.watch);
    this.watch = null;
    this.resetMedia();
    this.web = null;
    this.frameBox = null;
    this.info = null;
    this.src = "";
  }

  resetMedia() {
    this.mediaRevision++;
    this.webReady = false;
    this.media = null;
    this.editingSeek = false;
    this.timelineMessage = "";
  }

  // плеер живёт в webview со своим сохранённым входом в яндекс:
  // во встроенном iframe без входа яндекс отдаёт только 30-секундные отрывки
  frame(src) {
    this.frameBox.empty();
    this.web = null;
    if (!src) {
      const e = this.frameBox.createDiv({ cls: "mu-frame-empty" });
      ico(e.createSpan({ cls: "mu-cover-ph" }), "disc-3");
      e.createDiv({ text: "Выбери, что играть" });
      return;
    }
    if (!window.require || this.plugin.settings.noWebview) {
      this.frameBox.createEl("iframe", { attr: { src, frameborder: "0", allow: "autoplay; encrypted-media" } });
      return;
    }
    const w = document.createElement("webview");
    w.addEventListener("did-start-navigation", (event) => {
      if (this.web === w && event.isMainFrame && !event.isInPlace) {
        this.resetMedia();
        this.updateTimeline();
      }
    });
    w.setAttribute("partition", "persist:citadel-music");
    w.setAttribute("src", src);
    w.addEventListener("dom-ready", () => {
      if (this.web !== w || this.login) return;
      this.webReady = true;
      this.autoplay(w);
    });
    // вошёл и яндекс вернул на музыку: сам выходим из режима входа
    w.addEventListener("did-navigate", (e) => { if (this.login && /^https:\/\/music\.yandex\./.test(e.url || "")) this.toggleLogin(); });
    // ссылки изнутри плеера открываем в браузере, а не внутри панели
    w.addEventListener("new-window", (e) => { if (!this.login) openWeb(e.url); });
    this.web = w;
    this.frameBox.appendChild(w);
  }

  runWidget(w, action, seconds, userGesture = false) {
    const args = JSON.stringify([action, seconds ?? null]);
    return w.executeJavaScript(`(${widgetMedia.toString()})(...${args})`, userGesture);
  }

  // После одного нажатия ждём сам виджет. Повторный клик мог бы поставить музыку на паузу.
  async autoplay(w, tries = 0, revision = this.mediaRevision) {
    if (this.web !== w || !this.webReady || this.login || this.mediaRevision !== revision) return;
    const started = await this.runWidget(w, "start").catch(() => null);
    if (this.web !== w || this.mediaRevision !== revision) return;
    if (started === false && tries < 6) window.setTimeout(() => this.autoplay(w, tries + 1, revision), 800);
    this.poll();
  }

  async poll() {
    const w = this.web;
    if (!w || !this.webReady || this.login || this.polling === this.mediaRevision) return;
    const revision = this.mediaRevision;
    this.polling = revision;
    try {
      const a = await this.runWidget(w, "state");
      if (this.web !== w || this.mediaRevision !== revision || this.login) return;
      const previous = this.media;
      this.media = a;
      this.updateTimeline();
      const ended = a?.ended || (a?.duration > 0 && a.paused && previous && !previous.paused
        && a.position >= a.duration - 0.4);
      if (ended && !this.plugin.playlist && this.plugin.queue.length > 1 && !this.stepped) {
        this.stepped = true;
        this.plugin.step(1);
      }
    } catch {
      // При перезагрузке гостевой страницы данные появятся на следующем опросе.
    } finally {
      if (this.polling === revision) this.polling = null;
    }
  }

  load(restart = false) {
    if (!this.frameBox) return;
    // жмут «играть», а панель ещё в режиме входа: выходим из него
    if (this.login) return this.toggleLogin();
    if (!this.watch) this.watch = window.setInterval(() => this.poll(), 500);
    const pl = this.plugin.playlist, t = this.plugin.current();
    let path = "";
    if (pl?.owner && pl.kind) path = `playlist/${encodeURIComponent(pl.owner)}/${encodeURIComponent(pl.kind)}`;
    else if (pl?.uuid) path = `playlists/${encodeURIComponent(pl.uuid)}`;
    else if (t && !pl) path = `track/${encodeURIComponent(t.fm.yandex_id)}/${encodeURIComponent(t.fm.yandex_album)}`;
    const src = path ? `https://music.yandex.ru/iframe/${path}` : "";
    // меняем плеер только при смене трека, иначе музыка оборвётся
    if (src !== this.src || restart) {
      this.resetMedia();
      this.src = src;
      this.stepped = false;
      this.frameBox.toggleClass("is-list", !!pl);
      if (this.web && src) {
        this.web.loadURL(src).catch(() => {});
      } else this.frame(src);
    }
    this.render();
  }

  async control(action, seconds) {
    const w = this.web;
    if (!w || !this.webReady || this.login) return;
    const revision = this.mediaRevision;
    const ok = await this.runWidget(w, action, seconds, true).catch(() => false);
    if (w !== this.web || revision !== this.mediaRevision) return;
    this.timelineMessage = ok ? "" : "Это действие недоступно в виджете Яндекса.";
    this.updateTimeline();
    this.poll();
  }

  updateTimeline() {
    if (!this.timeline) return;
    const { range, counter, note, play, exact, seekBy, playIcon, next, previous } = this.timeline;
    const a = this.media;
    const ready = Boolean(!this.login && a && Number.isFinite(a.duration) && a.duration > 0);
    const seekable = ready && a.seekable;
    const format = (seconds) => mmss(Math.floor(seconds) * 1000);
    range.disabled = exact.disabled = !seekable;
    for (const button of seekBy) button.disabled = !seekable;
    play.disabled = this.login || !a?.toggle;
    const queueReady = !this.login && this.plugin.queue.length > 1 && !this.plugin.playlist;
    previous.disabled = !queueReady && !(this.plugin.playlist && !this.login && a?.previous);
    next.disabled = !queueReady && !(this.plugin.playlist && !this.login && a?.next);
    const label = a?.paused === false ? "Пауза" : "Воспроизвести";
    if (play.getAttribute("aria-label") !== label) {
      play.setAttribute("aria-label", label);
      play.title = label;
      ico(playIcon, a?.paused === false ? "pause" : "play");
    }
    range.max = ready ? String(a.duration) : "1";
    if (!this.editingSeek) range.value = ready ? String(a.position) : "0";
    const elapsed = ready ? format(this.editingSeek ? Number(range.value) : a.position) : "—";
    counter.setText(ready ? `${elapsed} / ${format(a.duration)}` : "— / —");
    range.setAttribute("aria-valuetext", elapsed);
    let status = this.timelineMessage;
    if (!status && !this.web && this.src) status = "Для перемотки используется встроенный плеер Яндекса.";
    else if (!status && this.webReady && this.src && !ready) status = "Включи трек, чтобы увидеть его время.";
    else if (!status && ready && !seekable) status = "Яндекс не предоставил перемотку для этого трека.";
    note.setText(status);
    note.hidden = !status;
  }

  renderTimeline(el, controls) {
    const row = el.createDiv({ cls: "mu-timeline" });
    const counter = row.createEl("span", { cls: "mu-timeline-time" });
    const range = row.createEl("input", { attr: { type: "range", min: "0", max: "1", step: "0.1", "aria-label": "Позиция в треке" } });
    const note = el.createDiv({ cls: "mu-timeline-note" });
    range.addEventListener("input", () => { this.editingSeek = true; this.updateTimeline(); });
    range.addEventListener("change", () => {
      const seconds = Number(range.value);
      this.editingSeek = false;
      this.control("seek", seconds);
    });
    range.addEventListener("pointercancel", () => { this.editingSeek = false; this.updateTimeline(); });
    range.addEventListener("blur", () => { this.editingSeek = false; this.updateTimeline(); });

    const exact = controls.createEl("button", { cls: "mu-btn", attr: { type: "button", title: "Указать время", "aria-label": "Указать время" } });
    ico(exact, "clock");
    const timeForm = el.createEl("form", { cls: "mu-timeline-form", attr: { hidden: "" } });
    const timeInput = timeForm.createEl("input", { attr: { type: "text", inputmode: "numeric", placeholder: "1:23", "aria-label": "Время в секундах или в формате минуты:секунды" } });
    timeForm.createEl("button", { cls: "mu-btn", text: "Перейти", attr: { type: "submit" } });
    exact.addEventListener("click", () => {
      timeForm.hidden = !timeForm.hidden;
      if (!timeForm.hidden) { timeInput.value = mmss(Math.floor(this.media.position) * 1000); timeInput.focus(); timeInput.select(); }
    });
    timeInput.addEventListener("input", () => timeInput.setCustomValidity(""));
    timeForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const value = timeInput.value.trim();
      const parts = /^(\d+):([0-5]\d)$/.exec(value);
      const seconds = parts ? Number(parts[1]) * 60 + Number(parts[2]) : /^\d+$/.test(value) ? Number(value) : NaN;
      if (!Number.isFinite(seconds) || seconds > (this.media?.duration ?? 0)) {
        timeInput.setCustomValidity("Введи секунды или время М:СС в пределах трека.");
        timeInput.reportValidity();
        return;
      }
      timeForm.hidden = true;
      exact.focus();
      this.control("seek", seconds);
    });
    return { counter, range, note, exact };
  }

  // вход в яндекс внутри панели, один раз: куки сохраняются в своём разделе
  toggleLogin() {
    if (!this.web && (!window.require || this.plugin.settings.noWebview)) return;
    this.resetMedia();
    this.login = !this.login;
    this.frameBox.toggleClass("is-login", this.login);
    if (this.login) {
      if (!this.web) this.frame("about:blank");
      if (this.web) this.web.loadURL("https://passport.yandex.ru/auth?retpath=" + encodeURIComponent("https://music.yandex.ru/")).catch(() => {});
      this.render();
    } else {
      // после входа играем то, что сейчас в очереди, а не то, что было до
      this.src = "about:blank";
      this.load();
    }
  }

  render() {
    const el = this.info, p = this.plugin;
    if (!el) return;
    this.timeline = null;
    this.editingSeek = false;
    el.empty();
    const t = p.playlist ? null : p.current();
    if (t) {
      const now = el.createDiv({ cls: "mu-now" });
      now.createDiv({ cls: "mu-kicker", text: p.queue.length > 1 ? `сейчас · ${p.pos + 1} из ${p.queue.length}` : "сейчас" });
      const name = now.createDiv({ cls: "mu-track-title", text: t.title });
      name.addEventListener("click", () => p.app.workspace.openLinkText(t.file.path, "", true));
      now.createDiv({ cls: "mu-track-artist", text: t.artist });
      rateBar(now, t.r, (v) => p.setFm(t.file, { оценка: v }), true);
    } else if (p.playlist) {
      el.createDiv({ cls: "mu-now" }).createDiv({ cls: "mu-track-title", text: p.playlist.title });
    }

    const ctl = el.createDiv({ cls: "mu-ctl" });
    const btn = (icon, label, fn, box = ctl) => {
      const b = box.createEl("button", { cls: "mu-btn", attr: { type: "button", title: label, "aria-label": label } });
      ico(b.createSpan({ cls: "mu-ico" }), icon);
      b.addEventListener("click", fn);
      return b;
    };
    const queueReady = p.queue.length > 1 && !p.playlist;
    const previous = btn("skip-back", "Предыдущий трек", () => p.skip(-1));
    const play = btn("play", "Воспроизвести", () => this.control("toggle"));
    const next = btn("skip-forward", "Следующий трек", () => p.skip(1));
    const options = el.createDiv({ cls: "mu-ctl mu-ctl-extra" });
    const back = btn("rewind", "Назад на 10 секунд", () => this.control("seek", this.media.position - 10), options);
    const forward = btn("fast-forward", "Вперёд на 10 секунд", () => this.control("seek", this.media.position + 10), options);
    this.timeline = { ...this.renderTimeline(el, options), play, playIcon: play.firstElementChild, seekBy: [back, forward], next, previous };
    this.updateTimeline();

    const links = el.createDiv({ cls: "mu-ctl mu-ctl-extra" });
    btn("shuffle", "Перемешать очередь", () => {
      const cur = p.queue[p.pos];
      const rest = shuffle(p.queue.filter((_, index) => index !== p.pos));
      p.queue = cur ? [cur, ...rest] : rest;
      p.pos = 0;
      this.render();
    }, links).disabled = !queueReady;
    if (t && t.fm.yandex_id) btn("monitor-play", "Открыть в приложении Яндекс Музыки", () => window.open(`yandexmusic://album/${t.fm.yandex_album}/track/${t.fm.yandex_id}`), links);
    if (t && t.link) btn("external-link", "Открыть в браузере", () => openWeb(t.link), links);

    const auth = el.createDiv({ cls: "mu-auth" });
    if (this.login) auth.createSpan({ text: "Войди в Яндекс выше, потом жми «Готово»" });
    const lb = auth.createEl("button", { cls: "mu-btn" + (this.login ? " is-main" : ""), attr: { type: "button" } });
    lb.disabled = !window.require || this.plugin.settings.noWebview;
    ico(lb.createSpan({ cls: "mu-ico" }), this.login ? "check" : "log-in");
    lb.createSpan({ text: this.login ? "Готово" : "Войти в Яндекс" });
    lb.addEventListener("click", () => this.toggleLogin());

    const chips = el.createDiv({ cls: "mu-chips" });
    const chip = (label, fn) => chips.createEl("button", { cls: "mu-chip", text: label, attr: { type: "button" } }).addEventListener("click", fn);
    chip("лучшее", () => p.playSource("топ"));
    chip("любимое", () => p.playSource("любимое"));
    chip("свежее", () => p.playSource("свежее"));
    chip("вперемешку", () => p.playSource("всё"));
    const playlists = Array.isArray(p.settings.playlists) ? p.settings.playlists.filter(savedPlaylistLink) : [];
    if (playlists.length) chip("Обновить из Яндекса", () => p.syncPlaylists());
    for (const pl of playlists) chip("плейлист: " + pl.title, () => p.playPlaylist(pl));

    if (!p.queue.length || p.playlist) return;
    el.createDiv({ cls: "mu-kicker mu-q-head", text: "очередь" });
    const q = el.createDiv({ cls: "mu-queue" });
    const from = Math.max(0, p.pos - 2);
    p.queue.slice(from, from + 40).forEach((x, k) => {
      const i = from + k;
      const row = q.createDiv({ cls: "mu-q-row" + (i === p.pos ? " is-now" : "") });
      const cv = row.createDiv({ cls: "mu-cover" });
      coverImg(cv, x.cover, "disc-3", "100x100");
      const tx = row.createDiv({ cls: "mu-q-text" });
      tx.createDiv({ cls: "mu-card-title", text: x.title });
      tx.createDiv({ cls: "mu-card-artist", text: x.artist });
      if (x.r) row.createSpan({ cls: "mu-strip-rate", text: String(x.r) });
      row.tabIndex = 0;
      row.setAttribute("role", "button");
      if (i === p.pos) row.setAttribute("aria-current", "true");
      const select = () => { const restart = i === p.pos; p.pos = i; p.playlist = null; this.load(restart); };
      row.addEventListener("click", select);
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(); }
      });
    });
  }
}

class MusicSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const save = () => this.plugin.saveData(this.plugin.settings);
    containerEl.empty();
    new Setting(containerEl).setName("Папка с треками").setDesc("Сюда падают новые заметки треков")
      .addText((t) => t.setValue(this.plugin.settings.folder).onChange(async (v) => { this.plugin.settings.folder = v.trim() || DEFAULTS.folder; await save(); }));
    new Setting(containerEl).setName("Брать ссылку из буфера").setDesc("Подставлять ссылку при открытии окна. Для запроса данных нажми «Найти»")
      .addToggle((t) => t.setValue(this.plugin.settings.readClipboard).onChange(async (v) => { this.plugin.settings.readClipboard = v; await save(); }));
    new Setting(containerEl).setName("Играть в боковой панели").setDesc("Встроенный плеер Яндекс Музыки справа; если выключить, треки откроются на сайте")
      .addToggle((t) => t.setValue(this.plugin.settings.player).onChange(async (v) => { this.plugin.settings.player = v; await save(); }));
    new Setting(containerEl).setName("Синхронизация при открытии хранилища")
      .setDesc("Проверяет сохранённые публичные плейлисты Яндекса и добавляет новые треки")
      .addToggle((t) => t.setValue(this.plugin.settings.syncPlaylistsOnOpen).onChange(async (v) => {
        this.plugin.settings.syncPlaylistsOnOpen = v;
        await save();
      }));
    new Setting(containerEl).setName("Плейлисты Яндекс Музыки")
      .setDesc("Чтобы добавить источник, вставь публичную ссылку через «Добавить трек»")
      .addButton((b) => b.setButtonText("Синхронизировать").onClick(() => this.plugin.syncPlaylists()));
  }
}

module.exports.parseLink = parseLink;
module.exports.fromYandexTrack = fromYandexTrack;
