# Changelog

What changed in each version of Emotes Downloader.

## v2.1.0 — 2026-12-25
- **New: 7TV Channels.** Sign in on 7TV's own page inside the app, then manage the emotes of your channel and of channels where you are a 7TV editor: add, remove and rename, on several channels at once. Search streamers to see their emotes, and publish your own emotes to 7TV
- **New: Merge.** Layer two emotes into one new one (for example put an emote behind a frame). Move, resize, turn and fade each layer, edit and cut it, undo and redo, then save it or send it to Discord
- **New Liquid Glass look**, with a new font and smoother movement. Pick **Dark**, **OLED** or **Liquid Glass** in **Settings → Appearance**
- **Faster start**, with no dark flash before your theme shows up, and a smaller download
- **The app has its own title bar** now
- **Your work stays.** Merge and the Converter are still there after you close the app, or if it crashes
- **Browse 7TV** searches as you type and loads faster
- **Saving:** emotes go to one **Emotes** folder and stickers to one **Stickers** folder. Merge and the Converter ask where to save
- **New: Settings → API & limits.** Press **Check now** to see if 7TV or Discord is busy
- **Discord Dashboard:** History shows each emote's picture, and slot numbers stay right after a server boost ends
- **Right-click a page in the sidebar** to hide it
- **Grey buttons tell you why:** hold the mouse over one
- **Fixed:** some emotes were cut into 2 pieces for no reason
- **Fixed:** Send to Discord could show an empty server page

## v2.0.0 — 2026-12-24
- **Smooth on every PC.** The window is now drawn by Windows' own web engine (WebView2, built into Windows 10 and 11), on your graphics card. Pages switch instantly, with no black boxes, empty panels or stutter, and the app uses next to no processor time while it waits. Animated emotes play by themselves, all pieces in step. If WebView2 can't start, the app opens its classic window instead
- **Your shortcuts get the new icon** after updating
- **A whole new look.** The app has a new dark design with frosted panels, rounded pill buttons, a new icon and smooth, quick animations
  - **Panels:** pick **Liquid Glass**, **Frosted** or **Solid** in **Settings → Appearance**. Liquid Glass bends the light at the edges like real glass. Windows' own "Transparency effects" and "Animation effects" settings are followed
  - **Themes:** Dark and OLED (pure black). The default accent is now steel blue, and you can still pick any colour
  - A collapsible sidebar takes you to **Home, Browse 7TV, Downloads, Converter, Send to Discord, Discord Dashboard** and **Settings**. Ctrl+1 to Ctrl+8 jump between them
  - Your Discord name and picture show at the bottom of the sidebar once you sign in
- **New: Discord Dashboard inside the app.** Manage your servers without opening a browser
  - **Overview:** emoji and sticker slots, bot status and recent activity
  - **Add Emotes:** paste 7TV links or drop your own files, check them first, then add them all at once
  - **Server Library:** every emoji and sticker, with rename, delete and download as a .zip
  - **History:** who added, renamed or deleted what, from the app, the website, the bot or Discord itself
  - **Server Settings:** allowed channels and roles, per command, and the change log channel
  - **Bot Commands:** what each command does, with a preview of how it looks in Discord
- **Drop-down lists** have a new thin arrow that turns, open with a small bounce, and show role names in their Discord colour
- **New: Downloads page.** Every download in one list with progress, open the file, try again or see why it failed
- **Settings** has a search box and is grouped into categories
- **Fixed: the portable app could start twice.** Opening it again while it was already running (or in the tray) started a second copy. Now the running copy comes to the front instead
- **Website:** new look to match the app, a sign-in page, a dashboard with the same views as the app, per-command permissions, separate switches for logging adds, renames and deletions, and a layout that works on phones
- **New: arrange the app your way.** Press **Edit layout** in **Settings → Appearance** to move panels up, down or side by side, resize them from any side, reset one panel, and drag or hide pages in the sidebar. While you drag, a marked place shows where the panel will drop and how big it will be. **Undo**, **Redo** and **Reset** are there if you change your mind
- **New: Favorites page.** While editing, press the star on any panel to keep it on **Favorites**, above Home
- **New: download from your server.** In **Discord Dashboard → Server Library**, press the arrow on an emoji or sticker to save it, or tick several and press **Download selected**
- **New: Browse 7TV in Add Emotes.** Search 7TV and add emotes to the upload queue without leaving the page
- **Send to Discord:** pick a server by its icon
- **Home:** a clearer chat preview, with the names above the emotes, and a note when all four Fit modes look the same
- **Bot Permissions** shows roles in their Discord colours
- **Downloads are now the Setup and Portable .exe only.** The Python version is no longer offered and doesn't update anymore: install one of the two instead

## v1.15.0 — 2026-12-03
- **New: Appearance settings.** Open **Settings → Appearance** to change how the app looks. Everything changes right away, with no restart
  - **Theme:** System, Light, Dark or OLED. **System** follows your Windows light or dark setting, also when Windows switches. **OLED** uses pure black, which looks great on OLED screens and saves battery on laptops with one
  - **Accent colour:** pick one of 10 colours, choose any colour with **Pick…**, or type a colour code like `#FF4D8D`. **Reset** brings back the original violet
  - Text on accent buttons switches between white and black by itself, so it's always readable, even on yellow or very dark colours
- Your theme and colour are saved and come back the next time you open the app, with no flash of the wrong colours
- On Windows 11 the title bar matches the theme too
- Text boxes show a coloured outline while you type in them, and the Files list shows which row has the keyboard

## v1.14.3 — 2026-12-01
- **Fixed: some animated emotes were saved broken.** When part of an animation was completely see-through for a moment (a blink, or one piece of a wide emote), the GIF was damaged from that frame on, so Discord and browsers stopped playing it or rejected it. Those frames are now saved properly
- **Downloads try again instead of failing.** When 7TV says "slow down", is busy, or the connection drops or stops in the middle of a file, the app waits a moment and tries again. Saving 100 emotes at once no longer loses some of them
- **Saving is safer**
  - A full disk or a crash never leaves a half-saved emote behind
  - When another program has the file open for a moment (Discord, a browser, antivirus), the app waits and saves it
  - Emotes named like Windows devices (CON, NUL, COM1…) are saved as `CON_` and so on. Before, Windows lost these files without telling you
  - Very long emote set names are shortened, so the folder path stays short enough for Windows
  - Clear messages when the disk is full, the folder is read-only, or a file is open in another program
- **Send to Discord:** **Stop** now works right away while Discord asks the app to wait (before, it could take up to a minute and a half). Server problems show a readable message instead of computer text
- **Converter:** files no longer stay stuck on "working…" after converting finished
- Damaged or empty files say so clearly instead of showing a technical message

## v1.14.2 — 2026-11-30
- **Fixed a crash in Browse 7TV.** Scrolling through many animated emotes could close the whole app. Windows only lets an app hold so many pictures, and every frame of every preview used some
  - Previews now play at most 60 frames (same speed), and emotes far off screen give their pictures back until you scroll to them again
  - A new search frees the previews of the last one
- Thanks for the error report ([#1](https://github.com/ISdook/emotes-downloader/issues/1))

## v1.14.1 — 2026-11-30
- **Fixed: opening the Log froze the app on Windows.** Pressing **Log** or **Show** next to **Error log** in Settings → About could open the Log window hidden while locking clicks, so the app looked frozen. The Log window now opens visibly on top and works properly from both the main window and Settings

## v1.14.0 — 2026-11-30
- **New: Start minimized** in Settings → General. The app opens in the tray without showing the window
- **Fixed: Settings could freeze or break**
  - Picking **Custom folder…** in Settings → Saving opened the folder window behind Settings, so Settings looked frozen. It now opens on top
  - Logging in, logging out or **Check now** no longer cause errors when you close Settings before they finish
  - **Reset all settings** now keeps your Discord login (before, it could be lost after a restart)
  - A damaged settings file no longer breaks the Settings window. Bad values go back to their defaults
  - If a Settings page still can't load, it shows a short message (and saves the error) instead of a broken window
- **Fixed: "The app closed unexpectedly" could show up when nothing crashed** (for example after shutting down Windows). Small problems the app recovered from are now saved as warnings in the Log
- **Faster menus and Settings**
  - Settings opens instantly the second time, and switching pages is instant
  - The tray menu opens at once
  - The app no longer reads the clipboard every second, which made it stutter for a moment. It only looks when you copy something
  - Fixed a slowdown that grew every time you opened Settings, the Log or Send to Discord
- **No more lag when switching tabs or opening the window from the taskbar**
  - The preview is no longer redrawn from scratch when you switch between Emotes and Converter, restore the window or resize it. A big animated emote used to freeze the app for up to a second
  - The preview is made in the background and shows its first frame right away
  - Animations pause while you can't see them (other tab, minimized, in the tray) and continue when you come back
- **Discord bot and website**
  - `/emote add`: the name is optional (the 7TV name is used), and wide emotes are only cut when you add `cut:True`. Pieces are named like `KEKW1`, `KEKW2`…
  - New `/emote zip` and `/sticker zip`: a private 15-minute link to a ZIP of every emote or sticker in the server (Administrator or Manage Expressions only)
  - Website: **Browse 7TV** inside each server, with search, sorting, animated / still filter and **Add to server**
  - Website: **Settings** for each server: allowed channels and roles for bot commands, and a **log channel** that shows every emote and sticker added, deleted or renamed, with who and when
  - If a server has too many changes at once for the log to read, the log channel says so instead of skipping them quietly
  - The bot now asks for **View Audit Log**, **Send Messages** and **Embed Links** (for the log). Invite it again from the website's Settings page to give it these

## v1.13.0 — 2026-11-28
- **New error log.** Errors and crashes are now saved to a file, so they're still there after the app closes or crashes
  - Open it with **Log** (bottom right) → **Errors**, or Settings → About → **Error log**
  - When something goes wrong, the **Log** button turns red and shows how many errors there were
- **Report a problem** button in the Log: it copies an error report and opens a new GitHub issue. Press Ctrl+V there to paste it
  - The report never has your Windows user name or your Discord login in it
- If the app closed unexpectedly last time, it tells you when you open it again, so you can send the report
- **Copy** and **Open folder** buttons in the Log, and **Clear** in Settings → About

## v1.12.1 — 2026-11-28
- Fixed: your settings (and your Discord login) could be lost if the app closed while saving them. They're now saved safely
- Fixed: sending more than 200 emotes in an hour no longer gets stuck waiting for each one. The app stops and tells you when you can send again. Press **Send** then, and only the ones not added yet are sent
- The app's hourly limit now tells you exactly how many minutes are left, instead of always "wait a bit"
- Adding more files to the Files list keeps the emotes you already ticked
- Fixed: a sticker whose name has a " in it couldn't be sent
- Updating the portable version: only the app's own leftover files are deleted (a file you named "….old-backup.exe" stays), and leftovers are also cleaned up when the app's name has [ ] in it
- Fixed: a rare case where an update could fail right after the app started

## v1.12.0 — 2026-11-27
- **The bot is now called "Emotes Downloader"** and has the same picture as the app
- **The "My own bot (Advanced)" mode is gone.** Log in with Discord is the only way now. It's simpler and safer
  - If you used your own bot, the app deletes its saved token and shows a short hint. Press **Log in with Discord** in Settings → Discord to keep sending emotes
  - You can delete your old bot in the Discord Developer Portal. The app doesn't use it anymore
- **`/emote add` and the dashboard cut wide emotes into pieces by themselves.** KEKW becomes `:KEKW1: :KEKW2: :KEKW3: :KEKW4:`. Type them together to show the whole emote
  - Each piece needs a free emoji slot. If there aren't enough, the bot tells you how many are free and adds nothing
  - Don't want pieces? Untick **Cut wide emotes into pieces** on the website, or use `/emote add cut:False`
  - Emotes that are too big for Discord are made smaller instead of failing
- The website shows how many servers use the bot, live
- The bot's profile shows the server count, the GitHub page and the developer's name, ISdook

## v1.11.0 — 2026-11-27
- **Log in with Discord: no more making your own bot.** Settings → Discord → **Log in with Discord**. Your browser opens Discord, you press Authorize, and you're done
  - The public bot **ISdook - emotes downloader** adds your emotes. It can only add and manage emojis and stickers
  - **Send to Discord** shows only your servers: the ones with the bot are ready to use, the ones without it have an **Invite bot** button that opens right on that server
  - The Emotes Downloader server checks your permission in that server for every single emote, so nobody can use the bot on a server that isn't theirs
  - **Switch account** and **Log out** are in Settings → Discord. Your login is stored encrypted on your PC
- **New dashboard website:** [emotes-downloader.isdook.workers.dev](https://emotes-downloader.isdook.workers.dev)
  - Log in with Discord and pick a server
  - Add emotes from a 7TV link or by dropping image files
  - See all emojis and free slots, rename or delete emojis, and see who added what
- **New /emote add command in Discord:** paste a 7TV link and the bot adds it to your server
- Prefer your own private bot? Choose **My own bot (Advanced)** in Settings → Discord. If you already linked your own bot, the app keeps using it until you switch

## v1.10.0 — 2026-11-27
- **Send to Discord sends all your ticked emotes at once.** Tick 15 emotes in the Files list and the button says **Send 15 to Discord**. Before, it only sent the one you were looking at. With nothing ticked, it still sends the one you're looking at
- New, bigger Send to Discord panel:
  - The emotes to send are listed on the left with a picture, their `:name:` and size
  - Click a name to rename it. Names are cleaned up for Discord by themselves (2–32 letters, numbers or _), and doubles get _2, _3
  - Press × to leave one out
- Sending a batch:
  - Emotes go one by one, each with a ✓ or ✗ and a green or red line under Results. One failing never stops the rest
  - The panel warns before sending if the server doesn't have enough free still or animated slots. Emotes that don't fit are skipped with the reason, without asking Discord
  - If Discord asks to slow down, the app waits and shows a countdown, even for long waits
  - New **Stop** button
  - Pressing Send again only sends the ones that aren't added yet, so you can fix a name, free some slots or pick another server and continue

## v1.9.1 — 2026-11-27
- Fixed: emotes with Arabic names (or emoji, or letters like é) no longer overwrite each other when you save several. Before, they were all saved as "emote", so only the last one was kept
  - Arabic names are now written in English letters, with a short tag so every emote gets its own name (for example ضحك becomes :dhk_ofem:). English names don't change
- Fixed: in the Converter, changing an option right before pressing Convert could save files with the old settings
- Fixed: going quickly through a big list (holding ↓, or clicking fast) no longer fills up your memory, and the file you stop on opens right away
- The Converter now keeps only the last 40 files you looked at in memory, like the Emotes tab. Browse 7TV keeps the last 300 previews
- Fixed: Save all could sometimes fail on a few emotes while you were looking through the list
- Fixed: after Clear all, a file that was still opening could show up again and be saved
- Fixed: if converting stopped because of an error, the Convert button stayed grey. Now it comes back and the reason is shown

## v1.9.0 — 2026-11-27
- Big folders: add 1000+ files at once. Before, only the first 500 were added
- The Files list is instant with thousands of files. It's drawn in one go instead of thousands of separate buttons (adding 500 files took about 7 seconds before)
- Clicking a file shows it right away. Before, it could take 3–4 seconds with a big list
  - The next few files load in the background, so going down the list is instant
  - Click another file while one is still opening and the app just switches, no more "Busy, try again"
- Keyboard in the Files list: ↑ ↓ Home End to move, Space to tick, Delete to remove, Ctrl+A to tick all. Shift+click a box to tick a range
- Save all is several times faster: it saves several emotes at once
- Big batches don't fill up your memory anymore: the app keeps only the last 40 files you looked at in memory. This works in both the Emotes tab and the Converter
- Converter: the list stays where you scrolled while converting, and each finished file keeps its size and "saved" label

## v1.8.5 — 2026-11-27
- The **Discord settings** button under **Send to Discord** is bigger and easier to see (Emotes tab and Converter)
- Emotes tab: **Open folder** is now the folder button next to **Save to**, so everything fits
- Converter: the output folder fits on one line

## v1.8.4 — 2026-11-27
- Portable version: updating no longer leaves two copies of the app. You keep one .exe with its normal name, and it's the new version
  - If Windows keeps the old .exe locked for a while (for example while an antivirus scans it), the new version moves the old one aside and takes its name instead of giving up
  - Leftover copies from earlier updates ("….new.exe", "….old.exe") are deleted automatically. The app keeps trying for up to 3 minutes, and again on every start
  - Opening a leftover "….new.exe" turns it into the normal app and removes the old one
  - Only the app's own leftover files are deleted, never anything else in the folder

## v1.8.3 — 2026-11-27
- Browse 7TV: animated emotes now play at their real speed. Before, they played in slow motion (most of them about 2.5× too slow)
- Smoother animations in Browse 7TV: every frame is shown (up to 240), and the grid updates about 60 times a second

## v1.8.2 — 2026-11-27
- Fixed: for some people, "Update now" did nothing or the app closed and didn't come back
  - Portable version: updating broke when the app's folder had Arabic or other non-English letters in its path (for example a Windows user name or OneDrive's Desktop folder). The new version now finishes the update by itself, and works in any folder
  - If an update fails, a window now says why, with **Try again** and **Download it myself** buttons. Before, the reason only flashed in the status bar
  - Pressing Update while a save or download is running now waits for it to finish, instead of doing nothing
  - The app checks it can save files in its own folder before downloading, and explains what to do if it can't
  - Installed version: if Windows needs permission to run the installer, it now asks instead of failing
  - Update problems are written to update.log in the app's data folder
- If your current version still can't update itself, download the new version once from the GitHub releases page. Updates work by themselves after that

## v1.8.1 — 2026-11-27
- Browse 7TV: animated emotes now play in the grid, like on 7tv.app, instead of showing only the first frame
  - Only the emotes you can see are animated, so scrolling stays smooth
  - Animations pause while the Browse window is minimized

## v1.8.0 — 2026-11-27
- Linking your bot is much simpler: paste **one** thing, the bot token. The app finds your Discord app and your account from it, makes the bot private when Discord allows it, names it and opens the invite page
- New step-by-step setup guide in Settings → Discord. Each step has buttons that open the right Developer Portal page, a Paste button, and turns green when it's done. It also explains the "Private application cannot have a default authorization link" error and how to fix it
- **Discord settings** link under **Send to Discord** (Emotes tab and Converter)
- Logging in with Discord is now optional. Without it, "Send to Discord" lists your servers where the bot already is, with an "Add the bot to another server" button. With it, your servers without the bot show too (dark, with Invite bot)
- Still only your servers: without the login, the app asks Discord which of the bot's servers you're in and can add emojis to
- The Emotes tab controls are a little more compact so everything fits

## v1.7.1 — 2026-11-27
- Send to Discord is now locked to you. Before every send, the app checks with Discord that:
  - your bot is still private (Public Bot off)
  - you're logged in with the account that owns the bot
  - the server is one of your own servers where you can add emojis, and the bot is in it

  If any check fails, nothing is sent and a red line says why
- Only your servers are listed: the list comes from your own Discord login, never from the servers the bot is in
- The bot has no commands and never goes online, so other people in your server can't use it

## v1.7.0 — 2026-11-27
- New **Send to Discord**: add finished emotes and stickers straight to your servers with your own private bot
  - Set it up once in Settings → Discord: make an app in the Discord Developer Portal, paste its 3 values and log in with Discord in your browser. The invite link for your server opens by itself
  - Nothing to host: the app talks to Discord directly, so the bot only works while the app is open
  - The panel lists every server you can add emotes to. Servers with the bot are in colour and show free slots; servers without it are dark, with an **Invite bot** button
  - Pick a server and press Send. Each emote shows a green line when it's added, or a red line saying why it wasn't (no free slots, missing permission, bad file…)
  - **Send to Discord** buttons on the Emotes tab and in the Converter, and the panel opens by itself after saving (you can turn this off)
- The bot is always named "ISdook - emotes downloader" and uses the ISdook GitHub picture. The app puts both back on every start if they were changed
- Privacy check: Settings warns in red if the bot is set to Public or the app belongs to another account, with a Fix button
- Your Discord tokens are stored encrypted on your PC (Windows DPAPI)
- Animated stickers longer than 5 seconds are cut to 5 seconds, Discord's limit
- Converter: Convert and Send sit side by side, so everything fits on smaller screens

## v1.6.0 — 2026-11-27
- New "Make it a: Emoji / Sticker" choice on the Emotes tab
  - **Emoji**: 128×128 pieces up to 256 KB, cut into pieces like before
  - **Sticker**: exactly 320×320 and up to 512 KB, the size Discord needs for stickers. It's never cut into pieces, and it's saved in a "Stickers" folder
- Better quality for wide animated emotes with transparent bars: they now store only what changes between frames, so they keep more frames
- Command line: new --sticker option

## v1.5.2 — 2026-11-27
- Settings: long descriptions now wrap instead of getting cut off
- Converter: the Before / After boxes are the same width and show their full text
- New README with screenshots and a full guide to every feature

## v1.5.1 — 2026-11-27
- Left-click the tray icon to open the app; right-click opens the tray panel
- The Converter now makes only GIF and PNG, the formats that matter for Discord emotes (Auto picks GIF for animated, PNG for still)
- The Emotes tab now has a Files panel like the Converter: Add files, Add folder, Remove and Clear all. Files, folders, drops and single 7TV emotes are added to the list; loading a 7TV set still replaces it

## v1.5.0 — 2026-11-27
- New **Converter** tab: turn any image, GIF, WebP, AVIF or video (MP4, WebM, MOV…) into a Discord emoji, a sticker or any custom size, all on your own PC
  - Presets for Emoji (128×128, 256 KB) and Sticker (320×320, 512 KB), or a custom size and file size limit
  - Output as GIF, PNG or WebP, with Fill / Stretch / Bars / Crop, Smooth or Pixel art scaling, colours and frame rate
  - Live before/after preview with the final size, and batch converting into a "Converted" folder
  - Video support downloads ffmpeg once (about 40 MB) the first time you open a video
- Drag and drop: drop files, a whole folder or a 7TV link anywhere on the window
- Redesigned Settings window with pages (General, Saving, Updates, About); changes save instantly
- New option: start with Windows (quietly in the tray)
- Fixed: the Auto button can now be switched off again
- The Emotes tab can also open video files

## v1.4.1 — 2026-11-27
- Fixed: the Browse 7TV window glitched and smeared while scrolling. It's rebuilt to scroll smoothly, and it loads more emotes by itself as you reach the bottom
- Fixed: icons showed as empty boxes on Windows (Browse 7TV, Save and others). All icons are now drawn by the app itself
- Simpler saving: the button is now just "Save", with Save to and the folder path right under it
- Removed the "Paste in Discord" box (and the _paste.txt file)
- Fixed a rare problem where the app could stop reacting after an error in a background task

## v1.4.0 — 2026-11-27
- New tray panel in the same style as Plume and LiteDock: click the tray icon (left or right) to open it
- Shows the app's status, the last copied 7TV emote with a one-click Save, and quick actions (Browse 7TV, open the emotes folder, Settings)
- The update row shows "Up to date", a "New" badge when an update is ready, or the download progress
- Open app and Exit buttons; the panel slides in next to the taskbar and closes when you click away

## v1.3.0 — 2026-11-27
- New **Browse 7TV** window: search 7TV, or look through Trending, Top and New, right inside the app. Press ⬇ Save on any emote and it's saved straight away with your cut settings
- Copy any emote link on 7tv.app and the app notices it: a bar pops up with **Save now**
- Pick where emotes are saved, right under the Save button: the app's own folder (new default), Downloads, Pictures, Desktop or any folder you like
- Tray icon: keep the app running in the system tray, with quick actions (Browse 7TV, save the copied link, open the emotes folder, check for updates)
- Pop-up notifications when an emote is saved
- Clearer cutting: the preview now shows every piece separately with its :name: under it
- Auto now cuts wide emotes into enough square pieces that each one fills the full height (a 384×112 emote like OdaMeeting becomes 4 pieces, :OdaMeeting1: … :OdaMeeting4:)
- Pick the number of pieces with Wide / Tall buttons; press Auto to go back to the automatic choice
- New "Fill" fit (default): pieces are filled edge to edge with no empty bars
- Much better quality for video-like emotes: only the parts that change between frames are stored, so pieces keep every frame and stay as big as possible under Discord's 256 KB limit

## v1.1.0 — 2026-11-27
- Brand-new look: a modern dark design with rounded controls, an app icon and a cleaner layout
- Simpler controls: pick how to cut (None / Auto / Grid) and how to fit (Pad / Crop / Stretch) with one click
- Extra options (save folder, piece size, keeping originals, updates) moved into ⚙ Settings
- The preview shows numbered pieces and how the emote looks on Discord's background
- New Setup installer (Emotes-Downloader-Setup.exe) next to the portable .exe
- Updates now install automatically when the app starts (you can turn this off in Settings)
- The update button shows download progress, and the "What's new" window opens after every update
- Emote sets: tick the emotes you want and save only those

## v1.0.0 — 2026-11-27
- First release
- Download 7TV emotes by link or ID, whole emote sets, or a user's set
- Resize to Discord's 128 px emoji size and stay under the 256 KB limit
- Cut wide or big emotes into pieces (:KEKW1::KEKW2:) with the paste text ready to copy
- Built-in updater that pulls new versions from GitHub
