# Citadel Music

**A listening journal for Obsidian.** Give each track its own Markdown note, keep a shortlist of favorites, and browse the collection without leaving your vault.

Russian interface · Obsidian 1.5.0+ declared minimum · [Русское руководство](README.ru.md)

## Try it without an account

1. Run **Citadel Music → Добавить трек** (Add track). Leave the URL blank, enter a title in **Название**, select a rating and click **Сохранить в коллекцию**.
2. Open the new note under `Music/Tracks`. Write a listening note under **Заметки**. You can change the folder in settings.
3. Create a dashboard note and paste the following example. Switch to Reading view to see your three highest rated tracks followed by the searchable collection.

````markdown
## On repeat
```citadel-music
вид: топ
лимит: 3
```

## Library
```citadel-music
```
````

| What you want | What to use |
| --- | --- |
| Find a track | Search by title, artist or tag. Switch between cards and a list. |
| Keep a listening queue | Mark a note **послушать** (listen later). Use `статус: послушать` in a library block. |
| Track recent additions | Put `вид: новые` and `лимит: 6` on separate lines in a block. |
| Import a public Yandex Music playlist | Paste the link, press **Найти** (Find), review the count and confirm. Run **Синхронизировать плейлисты Яндекса** later to add missing tracks. |

Sync checks Yandex track IDs. Removing a song from a playlist leaves its local note intact. Deleted notes may be recreated on a later sync. The sidebar uses the Yandex Music widget. Availability, playback duration and controls depend on the service, region, account and device. Mobile behavior has not been verified.

## Privacy and network access

- Creating text-only notes works offline. Track properties, ratings and comments are ordinary vault files. Settings and saved playlist identifiers live in plugin data. Vault sync or sharing can include these files.
- Clipboard prefill and sync on startup default to off on fresh installs. Existing preferences are retained. Optional prefill reads clipboard text when you open the add dialog. Press **Найти** or Enter to request metadata. Refreshing a note also requests its link.
- Yandex metadata and playlist requests use api.music.yandex.net. Spotify, YouTube and SoundCloud lookups send the supplied link to their oEmbed endpoints. Other links and fallback lookups can contact the linked site directly. Use trusted links only, including in imported notes.
- Displaying cover art can automatically contact image hosts specified in notes or returned by services. Opening the player loads music.yandex.ru. Optional sign-in uses passport.yandex.ru and a persistent desktop webview session. Desktop controls run JavaScript in the embedded widget. Third-party interfaces may change.
- This is an independent community project. No music files are bundled.

## Manual installation

Back up your vault. Place `manifest.json`, `main.js` and `styles.css` together in `.obsidian/plugins/citadel-music/` inside a test vault. Reload Obsidian and enable Citadel Music under Community plugins.

## Development

The shipped JavaScript is the source. No build or package installation is required. Run `node --check main.js` and `node --test tests.cjs` (tested with Node 24). Tests simulate a subset of Obsidian and make no network calls. Before releasing, check the dashboard, note creation, reload, duplicate import and error handling in a separate vault.

When reporting a problem, include your Obsidian version, platform and steps using sample notes. Remove private links and account data.

[MIT license](LICENSE)
