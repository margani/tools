# tools

A small collection of single-page browser utilities, each one a self-contained
HTML file (the font picker also has its font files), in Persian and English. No framework, no build step, nothing sent to a
server.

Live: https://tools.whosane.dev

The home page is a small tab workspace: each tool opens in its own tab, as many
times as you like (two readers with different texts, say), with the tabs along the
top or down the side (always along the top on a phone). A tab that holds your text or
logs asks before it closes. The interface follows your browser's language (Persian or
English) and has a switch on every page.

The reader used to live at `/persian-reader/`; that address still forwards to
`/reader/`.

| Tool | What it does | Live |
|---|---|---|
| [Reader](reader/) | Paste Persian or English text (or both) and read it in the right direction and a clear font, plain or rendered as Markdown, with reading settings (font, size, spacing, width, colour themes, reading ruler, focus view). | https://tools.whosane.dev/reader/ |
| [Password generator](pwd-gen/) | A random password of the length and character sets you choose, from `crypto.getRandomValues`, with a strength bar, an option for shell-safe symbols, and copy. Nothing is stored or sent. | https://tools.whosane.dev/pwd-gen/ |
| [Azure logs](azure-logs/) | Read Azure Monitor resource logs from your storage account with a SAS token, grouped by resource, with paging and filters. The browser calls Azure Blob Storage directly; the token is never stored. The page explains the CORS rule the account needs. | https://tools.whosane.dev/azure-logs/ |
| [Time converter](time/) | Paste a Unix time (seconds to nanoseconds), an ISO 8601, .NET or Azure date, or a Jalali date, and see it as Unix time, UTC, Tehran and your browser's zone, in both calendars, each with a copy button. It says how it read the input. | https://tools.whosane.dev/time/ |
| [JSON viewer](json/) | View JSON or JSON Lines (pasted, opened or dropped) as a searchable tree, format or minify it, copy or download it. Errors come with line and column; large numbers and repeated keys are pointed out and kept as written. Nothing is stored or sent. | https://tools.whosane.dev/json/ |
| [Persian Subtitle Fixer](subtitle-fixer/) | Drop Persian SRT, ASS or SSA files (UTF-8, UTF-16 or Windows-1256) and download clean UTF-8 ones: Persian yeh and kaf, misplaced punctuation, right-to-left marks, and optionally half-spaces and Persian digits. Shows every changed line; timing, tags, ASS styles and drawings are left alone. Makes no requests at all. | https://tools.whosane.dev/subtitle-fixer/ |
| [Persian font picker](fa-font-picker/) | Write your own text and see it in ten free Persian fonts, compare two side by side, download the WOFF2 file and copy its `@font-face` CSS. The fonts (SIL OFL 1.1; some also carry Apache 2.0 or Bitstream Vera parts) are in the repo; no request goes to another site. | https://tools.whosane.dev/fa-font-picker/ |

## Run it yourself

The pages need no server and no Cloudflare. Pick one:

- **Open the file**: open `index.html` in a browser.
- **Local server**: `python3 -m http.server 8080`, then http://localhost:8080
- **Docker**:
  ```sh
  docker build -t tools .
  docker run --rm -p 8080:80 tools
  ```
  then http://localhost:8080. The image sends the same security headers as the live
  site, taken from `_headers`.

## Tests

`tests/tools.test.cjs` drives the pages in a headless browser with
[Playwright](https://playwright.dev) (Azure is mocked, nothing goes online).
Playwright and the reader's two libraries (at the versions the page pins) are
not dependencies of the site; install them anywhere and point `NODE_PATH` at
them:

```sh
npm i --prefix /tmp/pw playwright marked@18.4.4 dompurify@3.5.2 && npx --prefix /tmp/pw playwright install chromium
NODE_PATH=/tmp/pw/node_modules node tests/tools.test.cjs
```

## Hosting

https://tools.whosane.dev is a static-assets Cloudflare Worker (`wrangler.jsonc`),
deployed by Cloudflare Workers Builds on every push to `main` through
`scripts/deploy.sh`. To host a fork on your own account, change `account_id`
and the route in `wrangler.jsonc` and run `npx wrangler deploy`.

## License

[MIT](LICENSE). The font files in `fa-font-picker/fonts/` are not: each keeps its own
license, beside it ([sources and versions](fa-font-picker/fonts/README.md)).
