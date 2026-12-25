<div align="center">

<img src="assets/icon.png" alt="Emotes Downloader icon" width="120">

# Emotes Downloader

A Windows app that turns **7TV emotes** into **Discord emoji and stickers**: resized, cut into pieces and sent to your server.

**[Download for Windows](https://github.com/ISdook/emotes-downloader/releases/latest)** · **[What's new](CHANGELOG.md)** · **[Website](https://emotes-downloader.isdook.workers.dev)**

</div>

![Home: a wide emote cut into pieces, with a Discord chat preview](docs/home.png)

## What it does

| | |
|---|---|
| **Browse 7TV** | Search 7TV or look through Top, Trending today and New. Tick emotes to save them, already sized for Discord. |
| **Cut wide emotes** | A wide emote becomes square pieces like `:peepoParty1::peepoParty2::peepoParty3:`. Type them together to show the whole emote. |
| **7TV Channels** | Manage the emotes of your 7TV channel and of channels you edit, and publish your own. |
| **Merge** | Layer two emotes into one new one. |
| **Emoji or sticker** | Emoji are 128×128 and up to 256 KB. Stickers are 320×320 and up to 512 KB. |
| **Converter** | Make emoji, stickers or any size from your own pictures, GIFs and videos, on your own PC. |
| **Send to Discord** | Log in with Discord and the bot adds them to your server. |
| **Discord Dashboard** | Free slots, the emoji library, history and server settings, inside the app or on the website. |
| **Your own layout** | Move and resize panels, keep favourites on one page, reorder the sidebar. |

## Download

Get it from the **[latest release](https://github.com/ISdook/emotes-downloader/releases/latest)**. It runs on Windows 10 and 11 (64-bit).

| File | Best for |
|---|---|
| **Emotes-Downloader-Setup.exe** | Most people. Installs for your user only, no admin needed. |
| **Emotes-Downloader-Portable.exe** | No install. One file you can run from any folder. |

> The first time you open it, Windows may say **"Windows protected your PC"**, because the app isn't code-signed. Click **More info → Run anyway**.

The app updates itself and shows what's new after each update.

## How to use it

1. Paste a 7TV link on **Home** (an emote, a set or a user), pick one in **Browse 7TV**, or drop your own files on the window.
2. Choose **Emoji** or **Sticker**, and how it fits: **Fill**, **Stretch**, **Bars** or **Crop**.
3. Check the chat preview, then press **Save** or **Send to Discord**.

## Screenshots

Made with demo data.

### Cut wide emotes into pieces
![Cut wide emotes into pieces](docs/pieces.gif)

### Browse 7TV
![Browse 7TV](docs/browse.gif)

### 7TV Channels
![7TV Channels](docs/channels.png)

### Merge
![Merge](docs/merge.gif)

### Converter
![Converter](docs/converter.gif)

### Downloads
![Downloads](docs/downloads.png)

### Send to Discord
![Send to Discord](docs/discord.png)

### Discord Dashboard
![Discord Dashboard](docs/dashboard.png)

### Liquid Glass
![Liquid Glass](docs/glass.gif)

### Make it yours
![Make it yours](docs/settings.png)

### API & limits
![API & limits](docs/api.png)

### Tray panel
<img src="docs/tray.png" alt="Tray panel" width="320">

## Website and bot commands

On the **[website](https://emotes-downloader.isdook.workers.dev)** you can add emotes from a 7TV link or your own files, see how each **Fit** will look before adding, manage the server's emojis and stickers and set who may use the bot.

In Discord:
- `/emote add` with a 7TV link (needs Manage Expressions or Create Expressions). Add `cut:True` for wide emotes and `fit:` to choose how it fills.
- `/emote zip` and `/sticker zip` (Administrator or Manage Expressions): a private link to download everything as a ZIP.

## Privacy

The app connects only to 7TV, GitHub (updates), PyPI (only if you choose video support) and, if you log in, Discord and the Emotes Downloader server. Your login is stored encrypted on your PC. See the **[privacy policy](PRIVACY.md)** and **[terms](TERMS.md)**.

## Problems?

Open **Settings → Log** in the app, press **Report a problem**, and paste it in a new [issue](https://github.com/ISdook/emotes-downloader/issues). The report never contains your Windows user name or your Discord login.

Made by [ISdook](https://github.com/ISdook).
