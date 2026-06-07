# Linkvertise Bypasser

Bypass Linkvertise adwalls instantly & auto-extract download links (MEGA, Bunkr, Mediafire, Gofile, Dropbox, Google Drive, etc).

## Features

- **Bypass** Linkvertise, link-target.net, direct-link.net adwalls
- **Auto-scrape** destination pages (Rentry, Pastebin, JustPaste.it, etc)
- **Auto-extract** categorized download links with Open/Copy buttons
- **Open All** — open every link at once
- **shadcn/ui** dark-themed interface

## Quick Start

```bash
npm install
npx playwright install chromium
node server.js
```

Open `http://localhost:3456`

## API

**Bypass + Extract:**
```
GET /api/bypass?url=https://linkvertise.com/USER_ID/HASH
```

**Direct scrape (no bypass):**
```
GET /api/scrape?url=https://rentry.co/SLUG
```

**Disable extraction:**
```
GET /api/bypass?url=...&noextract=1
```

## How it works

- Uses Linkvertise's internal GraphQL API (`getContent` + `completeTask` mutations)
- Playwright headless browser for Cloudflare bypass
- HTTP-based scraping for paste services (fast, no browser overhead)
