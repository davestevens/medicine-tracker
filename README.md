# Medicine tracker

Track when each medicine was given and when the next dose is allowed. Start a
tracker, share its link with anyone helping look after the patient, and everyone
sees the same doses live and can log them too.

- **Page**: static HTML/JS on GitHub Pages (`index.html`, `app.js`, `style.css`).
- **Server**: a Cloudflare Worker with one Durable Object per tracker (`worker/`).
  Each tracker stores its medicines and doses in its own SQLite database and
  pushes changes to every open page over a WebSocket.
- **Sharing**: a tracker's link is `https://<you>.github.io/medicine-tracker/#<id>`,
  where the ID is 24 random characters. Anyone with the link can view and edit,
  and trackers can't be listed, so treat the link like a key.
- **Offline**: the page keeps a copy on the device. Doses logged with no signal
  are queued and sent when the connection returns.
- Doses older than 90 days are deleted automatically.

## One-time setup

### 1. Cloudflare (free plan)

1. Sign up at <https://dash.cloudflare.com/sign-up>. The free Workers plan
   includes SQLite-backed Durable Objects.
2. In **Workers & Pages**, open the overview once so a `*.workers.dev`
   subdomain is created for you.
3. Create an API token: **My Profile → API Tokens → Create Token → "Edit
   Cloudflare Workers"** template.
4. Note your **Account ID** (shown on the Workers & Pages overview).

### 2. GitHub repository settings

1. **Settings → Secrets and variables → Actions → Secrets**: add
   `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
2. Run the **Deploy Cloudflare Worker** workflow (Actions tab → Run workflow).
   The log prints the Worker address, such as
   `https://medicine-tracker.<your-subdomain>.workers.dev`.
3. **Settings → Secrets and variables → Actions → Variables**: add `API_BASE`
   set to that address (no trailing slash).
4. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
5. Run the **Deploy page to GitHub Pages** workflow. The page is then at
   `https://<you>.github.io/medicine-tracker/`.

If you serve the page from a different address (a custom domain, say), add it
to `ALLOWED_ORIGINS` in `worker/wrangler.toml`. The Worker refuses requests from
pages not on that list.

After that, pushes to `main` redeploy whichever part changed.

## Running locally

```sh
cd worker && npm install && npm run dev     # API on http://localhost:8787
python3 -m http.server 5050                 # from the repo root, in another terminal
```

Open <http://localhost:5050/>. On localhost, `config.js` points at the local Worker.

## Moving data from the old single-page tracker

Paste its saved JSON (`{"meds": [...], "doses": [...]}`) into **Import or
export** on a tracker. Medicines and doses already there are kept.
