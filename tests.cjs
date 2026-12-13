const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");

// Минимальная имитация окна Obsidian. Никаких запросов к сервисам и чтения реального хранилища.
function fixture() {
  const elements = [], requests = [], opened = [];
  class Element {
    constructor(opts = {}) { this.opts = opts; this.events = {}; elements.push(this); }
    createEl(tag, opts) { return new Element(opts); }
    createDiv(opts) { return new Element(opts); }
    createSpan(opts) { return new Element(opts); }
    addEventListener(name, fn) { this.events[name] = fn; }
    setText(text) { this.text = text; }
    empty() {} addClass() {} toggleClass() {} focus() {}
  }
  class Modal {
    constructor() { this.contentEl = this.modalEl = this.titleEl = new Element(); }
  }
  const obsidian = {
    Modal, Plugin: class {}, PluginSettingTab: class {}, MarkdownRenderChild: class {}, ItemView: class {},
    Notice: class {}, setIcon() {}, normalizePath: x => x, stringifyYaml: JSON.stringify,
    requestUrl: async ({url}) => { requests.push(url); return {status:200,json:{title:"Example"}}; }
  };
  const ctx = {URL, module:{}, require: () => obsidian, window:{open: url => opened.push(url)}};
  vm.runInNewContext(fs.readFileSync(__dirname + "/main.js","utf8") +
    "\nmodule.exports.testing = {AddModal, DEFAULTS, openWeb};", ctx);
  const Plugin = ctx.module.exports;
  return {Plugin, ...Plugin.testing, elements, requests, opened};
}

test("Адрес трека очищается от меток, идентификаторы сохраняются", () => {
  const {parseLink} = fixture().Plugin;
  const link = parseLink("https://music.yandex.ru/album/42/track/17?utm_source=test");
  assert.equal(link.url,"https://music.yandex.ru/album/42/track/17");
  assert.equal(link.id,"17");
  assert.equal(link.album,"42");
  assert.equal(parseLink("https://music.yandex.ru/users/%/playlists/12"),null);
  assert.equal(parseLink("https://example.org/open.spotify.com/test").source,"web");
});

test("Внешние ссылки с недопустимой схемой и паролем отклоняются", () => {
  const {openWeb, opened} = fixture();
  for (const url of ["file:///tmp/test","javascript:void(0)","https://user:pass@example.org","https://example.org"]) openWeb(url);
  assert.deepEqual(opened,["https://example.org/"]);
});

test("Открытие и ввод ссылки не отправляют запрос до «Найти»", async () => {
  const {AddModal, DEFAULTS, elements, requests} = fixture();
  assert.equal(DEFAULTS.readClipboard,false);
  const modal = new AddModal({}, {findByLink:()=>null},"https://youtu.be/example");
  modal.onOpen();
  const field = elements.find(e=>e.opts.cls==="mu-link");
  field.value = "https://open.spotify.com/track/example";
  field.events.input();
  assert.equal(field.events.paste,undefined);
  assert.equal(requests.length,0);
  const search = elements.find(e=>e.opts.text==="Найти");
  await search.events.click();
  assert.equal(requests.length,1);
  assert.equal(new URL(requests[0]).searchParams.get("url"),field.value);
  assert.equal(modal.fields.title.value,"Example");
  const pending = search.events.click();
  field.value = "";
  field.events.input();
  modal.fields.title.value = "Вручную";
  await pending;
  assert.equal(modal.fields.title.value,"Вручную");
});

test("Импорт пропускает повторы и не перезаписывает существующий файл", async () => {
  const {Plugin} = fixture();
  const plugin = new Plugin(), files = new Map([["Tracks/A.md","original"]]);
  plugin.app = {vault:{getAbstractFileByPath:p=>p==="Tracks"||files.has(p), create:(p,data)=>files.set(p,data)}};
  const pl = {tracks:["1","2:13","2","bad"].map(yandex=>({yandex,title:"A"}))};
  const result = await plugin.addMissingTracks(pl,{},new Set(["1"]),"Tracks");
  assert.equal(result.added,1);
  assert.equal(result.skipped,3);
  assert.equal(files.get("Tracks/A.md"),"original");
  assert.match(files.get("Tracks/A 2.md"),/"yandex_id":"2"/);
});

test("После ошибки записи можно повторить импорт", async () => {
  const plugin = new (fixture().Plugin)();
  await assert.rejects(plugin.withPlaylistJob(async()=>{throw Error("disk")}),/disk/);
  assert.equal(await plugin.withPlaylistJob(async()=>42),42);
});
