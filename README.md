# Family board

An always-on kitchen display for an old iPad: the family's iCloud calendar, kids' chores with pocket money, a shared to-do list, and a photo screensaver. Phones open the same site to add to-dos and approve chores. It runs as a Cloudflare Worker.

- `public/` is the page (`index.html`, `app.css`, `app.js`, fonts and icons), served as static files.
- `src/index.js` is the Worker. Everything under `/api/` needs a connected device (a long-lived cookie set after entering the parent PIN once).
  - `src/api.js`: board state and every change (`/api/state`, `/api/do`)
  - `src/auth.js`: parent PIN (PBKDF2-hashed, locks for 10 minutes after 5 wrong tries) and connected devices
  - `src/calendar.js`: merges the iCloud calendars with any published calendar links (repeats, exceptions and time zones handled by `ical.js`), cached for 10 minutes
  - `src/caldav.js`: two-way iCloud calendars over CalDAV (`tsdav`). The board signs in as the family Apple Account with an app-specific password, reads every calendar shared with it, and adds new events straight into iCloud
  - `src/photos.js`: reads an iCloud shared album with Public Website switched on, cached for 30 minutes
- `wrangler.jsonc` is the config. The D1 database `familyboard-db` is created automatically on the first deploy.

Every push to `main` redeploys through Cloudflare Workers Builds (deploy command `npx wrangler deploy`). Open iPads reload themselves into the new version the next time the screensaver comes on.

## Setting up the iPad

1. Open the site in Safari, choose the parent PIN, then add the family and chores in Settings.
2. Share button, then Add to Home Screen. Open it from the new icon so it runs full screen.
3. Settings, Display & Brightness, Auto-Lock: Never.
4. Settings, Accessibility, Guided Access: on. Open the board, triple-click the Home button and start Guided Access so it stays on the board.
5. Optional: a Shortcuts automation to lower the brightness at bedtime and raise it in the morning.

## Pocket money

Kids tick a chore and it waits for a parent's OK. A parent approves it with the PIN on the iPad or a phone, or ticks it straight away while parent mode is on. Approved money builds up per child until a parent marks it as paid in Settings, Pocket money.

## Two-way calendars

1. Sign in to account.apple.com as the family account and make an app-specific password called "Family board".
2. On each parent's iPhone: Calendar → Calendars → ⓘ next to their calendar → Add Person → the family account's email, with Allow Editing on.
3. Accept the invitations on the iPad (signed in as the family account).
4. On the board: Settings → Calendars → enter the family email and the app-specific password → Connect iCloud.

Anyone can then tap Add on the calendar (or in the month view) to put an event into Josh's, Mum's or the Family calendar. The password is stored in the board's database and never sent back to any device; delete it at account.apple.com to cut the board off. For local testing, set `CALDAV_URL` in `.dev.vars` to point at any CalDAV server (Radicale works).

## Bins, kit and countdowns

Settings → Bins and dates. Bin days come from the Leeds Bins app's public lookup (bins.azurewebsites.net, the same source Home Assistant uses) by postcode, cached for 6 hours, with the last good dates kept if it's down. Kit reminders show the day's items until 3:30pm, then the next school day's. The strip shows the next birthday plus any countdowns. At night the screensaver adds bins going out, tomorrow's kit, the moon phase, sunrise and any AuroraWatch UK amber or red alert (Lancaster University; non-commercial use, credited on screen).

## Regular reminders

Settings → Reminders and dates. Each reminder has a time and days of the week. At the time the board wakes, shows the reminder full screen and chimes (continuously for a minute, then once a minute for half an hour). Snooze is per device; Done is shared, so it's ticked off everywhere. The full-screen alarm stops after two hours, and the reminder then stays as a chip in the strip until someone taps Done or the day ends.

## Ask Claude

Settings → Claude takes a Claude API key (platform.claude.com; a Claude subscription can't be used by other apps). The board records the question in the browser (16 kHz WAV, stops when you pause), Whisper on Cloudflare Workers AI (`env.AI`) turns it into text, and `src/claude.js` asks Claude with the board's tools: get_events, add_event, add_reminder (weekly or one-off), add_todo, start_timer, plus optional web search. Replies are short and read aloud with the iPad's own voice. The key is kept in D1 and never sent to devices.

For local testing the AI binding needs a Cloudflare login, so run `wrangler dev -c wrangler.dev.jsonc` (a copy without the AI binding) with `STT_MOCK` and `ANTHROPIC_URL` in `.dev.vars`.
