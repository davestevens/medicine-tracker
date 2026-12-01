// Address of the Cloudflare Worker API. The GitHub Pages workflow overwrites
// this file using the repository variable API_BASE, so you normally don't
// edit it by hand. When run on localhost it talks to `wrangler dev`.
export const API_BASE = location.hostname === 'localhost'
  ? 'http://localhost:8787'
  : '';
