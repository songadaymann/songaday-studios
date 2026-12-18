# Song A Day Studio

Standalone site source for Song A Day Studio (songaday.studio). This project intentionally lives
outside the Fridays at The Park app.

## Files

- `profile.html` — the home page's markup: the pitch (film, donation form, calendar, the four
  sections, the two monthly goals) and the directory. It is kept short on purpose; the long
  story lives on its own page
- `story.html`, `story-page.js` — the story page (songaday.studio/story/, and `/about` lands on
  it): how Song A Day has paid for itself, patronage, the games, and what else the studio makes.
  These sections were the lower two-thirds of the home page until November 2026. The home page
  links to it under the goals ("Read the story") and from the footer
- `patrons.json`, `patrons.mjs`, `patrons.html`, `patrons.css`, `patrons-page.js` — the
  patrons page (songaday.studio/patrons/): the people and organizations who support Song A
  Day, one row each in `patrons.json`. A row is a name, and optionally a line about them, a
  square picture and links (X, Instagram, Website…); the page shows them in the order listed,
  and someone with no picture gets their initial. The pictures are small so many show at once
  (eight across at full width, three on a phone), with the name and links under each; the
  line about a patron pops up above their picture when it is pointed at, landed on with the
  keyboard, or tapped. The home page shows the first seventeen faces in a row under its goals
  (`renderPatronFaces`, `HOME_FACES`; `.patron-faces` in `profile.css`), the whole row a link
  to the page, links to it again beside "Read the story", and so does every
  footer except the commission and store pages', which say nothing about donating. To add a
  patron, add a row and run `node build.mjs`; it stops with a plain sentence if a row is
  wrong. Three rules: only list people who have said yes to being shown (this repository is
  public, so someone who gave anonymously stays out of the file, even as a name, unless they
  have since said yes themselves); before publishing someone, save a copy of their picture
  under `assets/patrons/` instead of pointing at another site's address, which can change;
  and the page never counts patrons or says what anyone gave
- `video-modal.mjs` — the video dialog both of those pages open (YouTube by id, or a file);
  `build.mjs` inlines it into each page's script and gives the story page the dialog's markup
  from `profile.html`, so there is one copy of each
- `profile.css` — Studio page styles; `studio-chrome.css` supplies the shared header and type tokens
- `profile.js` — the home page's behavior and catalog stats
- `assets/` — icons, video, and other page assets
- `index.html`, `films/index.html`, `everything/index.html`, `now/index.html`, `story/index.html`,
  `patrons/index.html`, `commission/index.html`, `commission/song.html` — generated pages
- `build.mjs` — builds those pages from the editable files, and bakes in a snapshot of the Films
  playlist and of today's song (needs network; without it those link to YouTube until the
  Worker fills them in). `SONGADAY_OFFLINE=1` skips the snapshots, and `--out <folder>` writes
  the pages somewhere else; the tests use both.
- `projects.json`, `projects.mjs`, `validate-projects.mjs` — every place Song A Day lives, one
  row each, served at https://songaday.studio/projects.json; see "Projects" below
- `bar/v1/bar.js` — the universe bar, the strip across the top of the other Song A Day sites; see
  "The universe bar" below
- `everything.html` — songaday.studio/everything: every row of `projects.json`, by status
- `now.html` — songaday.studio/now: what Jonathan is doing now, dated, in his words
- `press.html`, `press-page.js`, `press.mjs`, `press/press.json`, `update-press.mjs` — the press
  page (songaday.studio/press/), which `build.mjs` builds into `press/index.html`; see "Press" below
- `wallet/wallet-detect.js`, `wallet/wallet-gate.js` — the crypto-wallet-gate skill's files,
  unchanged. `build.mjs` inlines them into the home page and /everything, where they show the
  `data-crypto` rows only to browsers with a wallet (`?crypto=1`, `?crypto=0` and
  `?crypto=auto` test both states). On the home page the same check also feeds the crypto
  donation switch (see "Donations").
- `song-day.mjs` — shared daily song-number calculation for the browser and Worker
- `today-song.mjs` — the "Today's song" card above the archive: the newest "Title | Song A Day
  #N" upload on the YouTube channel. It plays in the page's video modal. The Worker re-reads the
  channel feed (cached for ten minutes), so the card changes soon after the day's song goes up.
- `links/index.html` — the bio link page (songaday.studio/links) for Instagram, TikTok and X: one
  phone-sized column of links with a line each, today's song at the top. A standalone static
  page with no script or web fonts. The Worker fills in today's song (as a YouTube link) and its
  number. Its links use the short addresses below, so changing one there changes it here too.
- `data-lab/lab.html`, `data-lab/lab.json` — the data lab (songaday.studio/data): every song next to the
  weather, moon, planets, news and views, and the tested findings. `lab.html` is a self-contained
  page; `build.mjs` wraps it in a document with the bar. `lab.json` comes from the public
  [songaday-data](https://github.com/songadaymann/songaday-data) repo: run its `web/export.py`
  and copy `web/lab.json` into `data-lab/` to refresh it. `data-lab/lab-extra.json` feeds the
  birthday lookup, song finder, one-year numbers and instrument charts; it comes from the same
  repo's `web/export_extra.py` (standard library only), which also lists the places for the map
  of where the songs were written (all of Connecticut is one mark, with no town named).
  `data-lab/lab-map.json` is that map's land outline, drawn by `data-lab/make-map.py` from
  Natural Earth (see `ASSETS.md`). (The folder isn't called `data/`,
  which `.gitignore` keeps for private data.)
- `calendar.mjs`, `build-calendar.mjs`, `calendar.json` — the calendar under the hero: every song as
  one picture, an image per year; see "Calendar" below
- `plugins/index.html` — the plugin downloads page (songaday.studio/plugins), a standalone static
  page; its images are in `assets/plugins/`. Downloads come from each project's GitHub releases.
  Its site header is a copy of the one in `profile.html`; `tests/site.test.mjs` checks their section links match.
- `films.html`, `films-page.js`, `films.mjs` — the Films page (songaday.studio/films/): Jonathan's
  "Mini-documentaries" YouTube playlist as thumbnails that turn into players. `build.mjs` bakes in
  a snapshot of the playlist; the Worker re-reads YouTube's feed (cached for an hour), so new
  mini-docs appear without a redeploy. The feed lists up to 15 videos.
- `worker.mjs` — the Cloudflare Worker: redirects, section links, today's song number and card,
  the live Films list, and CORS for the bar and `projects.json`
- `media.mjs` — serves the site videos from R2 with byte ranges, so they can seek and play on iPhones
- `upload-media.mjs` — uploads `assets/video/` to the R2 bucket
- `fumble.mjs`, `fumble-page.mjs`, `fumble-approve.mjs`, `migrations/` — the Fumble page
  (songaday.studio/fumble); see below
- `turnstile.mjs` — the Turnstile check that Fumble and commissions share
- Song commissions (songaday.studio/commission); see "Commissions" below:
  - `commission.html`, `commission.css`, `commission-page.js` — the public page and request
    form, and the browser script for it and the buyer's page. `build.mjs` builds them into
    `commission/index.html` and `commission/song.html` (the shell for each buyer's page).
  - `commission-config.mjs` — prices, payment plans and limits, used by the build and the Worker
  - `commission.mjs` — every route under `/commission`, making a request, the buyer's page, and
    the daily cron step
  - `commission-core.mjs` — what the others share: cleaning text, recognizing audio, the
    request states, the place in line, money formatting
  - `commission-admin.mjs` — Jonathan's admin at `/commission/admin`, behind Cloudflare Access
  - `commission-stripe.mjs` — Stripe Checkout, the webhook, and monthly plans
  - `commission-email.mjs` — the emails and the outbox they go through
  - `commission-gmail.mjs` — sending Deliver's emails from Jonathan's own Gmail;
    `connect-gmail.mjs` connects it (see "Sending from your Gmail")
  - `commission-uploads.mjs` — photos and videos for a music video: the buyer's uploads, and
    `/commission/sync`, which Jonathan's Mac checks in with; `commission-sync.mjs` is the Mac's
    side (see "Your Mac's sync")
  - `commission-page.mjs` — the buyer's page
  - `commission-migrations/` — the schema of the `songaday-commissions` D1 database
  - `tests/fake-cloudflare.mjs` — fake D1, R2, email and rate-limit bindings and fake Stripe,
    Turnstile and Access for the commission tests
- The newsletter (songaday.studio/newsletter); see "Newsletter" below:
  - `newsletter.mjs` — sign-up, confirm, unsubscribe, past issues, and SES's bounce reports
  - `newsletter-admin.mjs` — writing and sending, at `/commission/admin/newsletter`
  - `newsletter-send.mjs` — queueing an issue and the */5 cron that sends it
  - `newsletter-email.mjs` — the issue and confirmation emails; `newsletter-config.mjs` — its numbers
  - `ses.mjs`, `aws-sigv4.mjs`, `sns.mjs` — Amazon SES, AWS request signing, and SNS message checks

## Sections

songaday.studio is the front door for all of Song A Day, so it has a short address for each
part of it. The header links to these. Parts without their own page here yet are sent on by the
Worker with a temporary (302) redirect, so the address can point somewhere else, or become a
real page, later:

| URL | Goes to |
| --- | --- |
| `/gallery/` | Every song on one zoomable wall with the Studio navigation |
| `/all`, `/songs` | `/gallery/`, preserving song and view parameters |
| `/listen` | https://songaday.fan/challenge |
| `/suggest` | https://songaday.fan/suggestions |
| `/jamuary` | https://songaday.fan/jamuary |
| `/today` | `/#today`, today's song on the home page |
| `/year/2014` | `/#year-2014`, that year on the home page calendar (2009 to this year) |
| `/games` | https://mann.cool/ |
| `/wamp` | https://wamp.land/ |
| `/commission` | Song commissions: the page and request form (`commission.mjs`; see "Commissions") |
| `/commissions`, `/custom` | `/commission` |
| `/albums` | https://jonathanmann.bandcamp.com/music |
| `/discord` | https://discord.gg/rGTQH7mFNS |
| `/me` | https://www.jonathanmann.net/ |
| `/motba` | https://motba.art/ |
| `/films/` | `films/index.html`, built from `films.html` |
| `/mini-docs` | `/films/` |
| `/plugins/` | `plugins/index.html` |
| `/links/` | `links/index.html`, the bio link page |
| `/node/` | `node/index.html`, the NODE WHATIF Residency application video; unlisted and noindex (`node/README.md`) |
| `/fumble` | The Museum of Fumbled Bags (`fumble.mjs`) |
| `/everything/` | `everything/index.html`, built from `projects.json` |
| `/now/` | `now/index.html`, built from `now.html` |
| `/press/` | `press/index.html`, built from `press/press.json`; see "Press" |
| `/podcasts`, `/interviews`, `/media` | `/press/` |
| `/data` | https://github.com/songadaymann/songaday-data, until the data lab has its page here |
| `/donate` | `/#donate`, the gift form on the home page |

Three dead songaday.world hostnames that are still linked out in the world are custom domains
of this Worker too, and redirect on any path (`HOST_REDIRECTS` in `worker.mjs`):
`market.songaday.world` (the X bio link) goes to `https://songaday.studio/links/`,
`enter.songaday.world` (the Discord link in years of YouTube descriptions) goes to the Discord
invite, and `jamuary.songaday.world` goes to `https://songaday.studio/jamuary`. `enter.` isn't
attached yet: it still has an old DNS-only CNAME to a dead zeet host, which makes Cloudflare
reject the whole domain update. Delete that record in the dashboard (songaday.world > DNS), then
add `enter.songaday.world` back to `routes` in `wrangler.jsonc` and deploy.

Change a destination in `SECTION_REDIRECTS` in `worker.mjs`. When a section gets its own page,
delete its line there and add the page under `dist/` in `build-production.mjs`. The header is
copied in `profile.html`, `films.html`, `plugins/index.html` and `fumble-page.mjs` (/everything,
/now, /story and the commission and store pages reuse the one in `films.html`); the tests check
they match.

The gallery uses the same header from `films.html`. Studio serves the viewer through
its service binding to the `songaday-display` Worker. That Worker handles old gallery
links and keeps existing embeds working. The viewer still reads its tiles and catalog
from `tiles.songaday.world`.

## Projects

`projects.json` lists the places Song A Day lives: sites and sections, not songs (those are in
the song catalog) or games (mann.cool's `games.json`). The universe bar reads it, the home
page's "Where to go next" and /everything are built from it, and any site can fetch it from
https://songaday.studio/projects.json (CORS is open, cached for five minutes).

```json
{ "version": 1, "verbs": ["listen", "see", "play", "build", "make", "get-a-song", "join", "watch", "support", "collect", "other"], "projects": [...] }
```

Each project has:

| Field | |
| --- | --- |
| `id` | lowercase-with-hyphens, unique |
| `title` | its name |
| `verb` | what you do there, one of `verbs` |
| `path` | its songaday.studio short address (`/listen`), or `null`. Links go through it when it's there. |
| `url` | the place itself |
| `tagline` | up to 80 characters of plain words. Archived places say when they were. |
| `status` | `active`, `soon`, `seasonal`, `lab` or `archived` |
| `since` | optional, `YYYY` or `YYYY-MM`; leave it out rather than guess |
| `sourceUrl` | its public GitHub repository, or `null` |
| `crypto` | `true` when its main thing is crypto: then it shows only to visitors with a wallet |
| `inBar` | `true` to put it in the universe bar |
| `barLabel` | its words in the bar, up to 16 characters (only with `inBar`) |
| `season` | for `seasonal` places, the months it runs: `"Dec-Jan"` |

To add a project, add a row (keep rows of the same verb together), then:

```bash
node validate-projects.mjs          # checks every field
node validate-projects.mjs --links  # also loads every url and sourceUrl
node --test tests/*.test.mjs
```

If it has a short address, add that to `SECTION_REDIRECTS` in `worker.mjs` first (the tests
check every `path` answers). Then `node build-production.mjs` and `wrangler deploy`. The bar
picks up the change within five minutes; the home page and /everything with the deploy.

## The universe bar

`bar/v1/bar.js` is a 36px strip that links the Song A Day sites to each other: "Song A Day
#6,503 · by Jonathan Mann" (to songaday.studio), the `inBar` projects (Listen · See all · Play
· Get a song), and a Donate pill to `https://songaday.studio/?from=<this site's hostname>#donate`.
On phones it folds into "#6,503 ☰ Donate" with a small menu. It's for the other Song A Day
sites: songaday.studio's own pages don't show it, since their header already links to
everything the bar does (the data lab, which has no header, links home from its eyebrow).

Any site adds it with one tag; `data-here` is the site's verb from `projects.json`, and marks
its link as the current one:

```html
<script type="module" src="https://songaday.studio/bar/v1/bar.js" data-here="listen" defer></script>
```

It goes at the top of `<body>`. For no layout shift, also put `<songaday-bar></songaday-bar>`
where it should go with `songaday-bar { display: block; height: 36px; background: #000; }` in
the page's CSS; the bar fills that element in.

- It's a custom element with its own shadow DOM, so it can't restyle the host page or be
  restyled by it. It uses the system font and makes no requests other than `projects.json`.
- The song number is worked out in the browser (New York date, #1 is January 1, 2009, the same
  as `song-day.mjs`) and changes at midnight.
- `projects.json` loads after the bar is drawn. If it fails, the bar keeps the list built into
  `bar.js` (`FALLBACK`), so a studio outage leaves a slightly stale bar, not a broken page.
  `tests/bar.test.mjs` checks that list against `projects.json`; update it when the bar's
  projects change.
- "Collect" (and any other `crypto` project) shows only when the browser has a wallet. The bar
  carries its own copy of `wallet-detect.js` (the tests keep it identical), honours `?crypto=1`,
  `?crypto=0` and `?crypto=auto`, and goes with the page's own wallet gate when the page has one.
- The Worker serves `/bar/v1/*` with `Access-Control-Allow-Origin: *` (module scripts from
  another site need it), cached for four hours. `v1` is a promise: a change that could break a
  host page goes in `bar/v2/`, and sites move to it when they're ready.

The studio uses it on the home page, Films, Plugins, Fumble, /everything and /now, above the
studio header. The bio link page (/links) has no bar.

### The studio's menu

Every page's header has the same menu: **Songs** (Listen, See) · **Films** · **Games** ·
**Software** (Apps, Plugins) · **Hire me** (Personal, Business, Conference troubadour) ·
**Store**, and the Donate button.

- A section with more than one place to go is a group: a word that opens its links underneath.
  Groups are `<details name="site-nav">`, so opening one closes the others and nothing needs a
  script (the commission pages allow almost none). The styles are in `studio-chrome.css`
  (`.nav-group`, `.nav-sub`).
- On a wide screen the list hangs from the header's red line, and a click anywhere else closes
  it: the open word spreads an unseen layer over the page, under the rest of the header. At
  1100px and narrower the links are a second row under the sections and the name moves down a
  row; there is no layer, since nothing is covered.
- The menu is written out in four places that must agree: `profile.html`, `films.html` (the
  build copies its header onto every other built page), `plugins/index.html` and
  `fumble-page.mjs`. The last two also keep their own copy of the styles. `SECTIONS` in
  `bar/v1/header.js` is the fifth (below). `tests/header.test.mjs` and `tests/site.test.mjs`
  fail when they differ.
- The build marks where a page is (`markMenu` in `build.mjs`): the link itself
  (`aria-current="page"`), whose group's word the styles underline too, or the group's word
  (`aria-current="true"` on Hire me) on the commission pages, which two links lead to.
- Personal goes to `/commission`, which is for a person only, and Business to `/business/`
  (below). The old `/commission?kind=business` link lands on `/business/`.
- The footer's first row is the menu again, flat: a group's word, then its links
  (`.footer-menu`, `.footer-group` in `profile.css`). It is written out in `films.html` (which
  the build copies everywhere) and `profile.html`, and a test holds it equal to the menu. The
  pages the menu doesn't have (Everything, Now, Press, Story, Patrons, Donate) follow in a row
  of their own.
- **Stand-in as of 2026-11-19:** Apps goes to `/everything/`, because it has no page of its
  own yet.

### The business page

`/business/` is what Hire me > Business leads to: a song for a company, brand, event or
organization, or a theme song for a podcast, show or channel. Business songs used to be a
choice on the personal commission form, with a place in its line; since 2026-11-20 they have
their own page and are a conversation instead.

- `business.html` is the page and `business.css` its styles: what it is and one video (ENS, for
  its partnership with GoDaddy), who it's been for (four square logos in
  `private-assets/site/logos/`), two more videos (1Password, the ATP theme), and the request
  form. The videos are the films page's cards.
- The form asks for a name, an email, the company or project, what the song is for, a deadline
  (plain words, optional), a budget and "Tell me everything". `business.mjs` answers at
  `/business/request` and emails the answers to `COMMISSION_NOTIFY_TO` with Reply-To set to the
  person who asked. Nothing is stored and nothing joins the commission line.
- The budget choices are `BUSINESS_BUDGETS` in `business.mjs`.
- `/commission` no longer asks "a person or a business": its form sends `kind=personal` and
  points a business here. The commission system still knows the business kind (`PRICES`, the
  admin), for requests made before the split.
- `/theme-songs` and `/themes` (the old site's address) land on it.

### The two booking forms' shared code

The business form and the Conference Troubadour's Book me are the same machinery:

- `inquiry.mjs` (server): the GET that says whether a form can be used, the guards, and the
  email. `troubadour.mjs` and `business.mjs` each say only what their form asks and what its
  email reads like.
- `booking-form.mjs` (browser, inlined by the build into `troubadour-page.js` and
  `business-page.js`): loads the human check when the form is first needed, sends, and shows
  the thank-you.
- `booking-form.css`: the form's styles, added to both pages.

### The Conference Troubadour page

`/conference-troubadour/` is what Hire me > Conference troubadour leads to: what it is, a video
of it, how it works, what three people said, three more videos, and every conference by year.

- The words are from the old jonathanmann.net pages (`/conf` and `/conf-troubadour`), which were
  still readable at `jonathanmann.squarespace.com` on 2026-11-19, after the domain began
  redirecting to the studio.
- `conference-troubadour.html` is the page and `conference-troubadour.css` its styles. The
  videos are the films page's cards (`.film` in `profile.css`) and play in place with its script
  (`films-page.js`), so the page loads four pictures and no players.
- **Book me** opens a dialog (`troubadour-page.js`) that asks for a name, an email, the event,
  its date (plain words, since dates are often rough), where it is, how many people, a
  budget, and last "Tell me the story", a bigger box they can leave empty. `troubadour.mjs` answers at `/conference-troubadour/booking`: GET says whether the
  form can be used, and POST sends the answers to `COMMISSION_NOTIFY_TO` as one email with
  Reply-To set to the person who asked.
  - Nothing is stored. The email is sent before the answer goes back, so a failure is told to
    the person, who is pointed at the email link.
  - The guards are the commission form's: a size limit, a hidden field for bots, the shared
    rate limit (counted apart, under `booking:`), and Turnstile last. It also refuses a post
    from another site.
  - The budget choices are `BUDGETS` in `troubadour.mjs`; the build writes them into the page
    and the server refuses any other answer.
  - Underneath, Book me is an email link (`TROUBADOUR_BOOK_HREF` in `build.mjs`). That is what
    it does without scripts, in a browser with no `<dialog>`, and when the server says the form
    can't be used (no email binding, no Turnstile keys); the dialog also offers it.
  - To try it locally, `.dev.vars` needs Turnstile's test keys (`TURNSTILE_SITE_KEY` and
    `TURNSTILE_SECRET_KEY`) and any `COMMISSION_NOTIFY_TO`; wrangler prints the email instead
    of sending it.
- A booking is a purchase from Jonathan, so like the commission and store pages its own words
  say nothing about donating.
- The old logos picture is left out on purpose: the list of conferences has one "Watchmaker
  that wishes to be anonymous", and the picture showed a watchmaker's logo.
- `/troubadour`, `/conf` and `/conf-troubadour` (the old address) land on it (`worker.mjs`).

### The studio header on other sites

`bar/v1/header.js` is the studio's own header (name, the menu above, Donate) for a site
that is one of its sections, so going there from the studio doesn't look like leaving. The
games on mann.cool and listening on songaday.fan use it; `/games` and `/listen` in the studio's
menu have no "leaving" arrow for that reason.
A site shows the header or the bar, not both:

```html
<script type="module" src="https://songaday.studio/bar/v1/header.js" data-here="games" defer></script>
```

`data-here` is an id in `SECTIONS` and marks it as the current one: a link (listen, see, films,
games, apps, plugins, personal, business, conference-troubadour, store) or a whole group (songs,
software, hire-me). For no layout shift, put `<songaday-header></songaday-header>`
where it goes and reserve its height in the page's CSS: `songaday-header { display: block;
min-height: 68px; background: #000; }`, and `min-height: 101px` at `max-width: 1100px`.

- Like the bar it draws in its own shadow DOM and is served with CORS and a four-hour cache. It
  makes no requests; the mark is the studio's own image.
- `SECTIONS` is a copy of the studio's menu. `tests/header.test.mjs` fails when the two differ,
  so a change to the menu in `profile.html` (and its copies) has to be made there too. Other
  sites pick the change up within four hours of the deploy.
- While a group is open on a narrow screen the header is a row taller (145px, not 101px). The
  heights above are minimums, so a host page that reserves them still works.
- It stays at the top while the page scrolls, as on the studio. A page that doesn't want that
  sets `songaday-header { position: static; }`.
- Donate goes to `https://songaday.studio/?from=<this site's hostname>#donate`, like the bar's.

Requires Node.js 22 or newer. Run the tests with:

```bash
node --test tests/*.test.mjs
```

The headline counts calendar days from January 1, 2009 (Song A Day #1), matching
the toolkit's numbering. It uses America/New_York for all visitors, serves current
numbers from the Worker, and refreshes open pages every minute and on return to
the tab. No catalog API or daily deployment is required.

Local media is kept in gitignored `private-assets/site/`; the ignored `assets`
symlink preserves the existing preview and production paths. Public checkouts
automatically use media hosted at `https://songaday.studio/assets/`, so the site
can be previewed without the private media bundle. See `ASSETS.md` for ownership
and exclusions. For a standalone build with your own media, put it in `assets/`.

## Local preview

From this folder:

```bash
node build.mjs
python3 -m http.server 3000
```

Then open <http://localhost:3000/>. The section links need the Worker; to try them,
run `node build-production.mjs` and then `wrangler dev --local-upstream localhost`.
Under `wrangler dev` the videos come from a local copy of the R2 bucket; fill it once with
`node upload-media.mjs --local`.
(Without `--local-upstream`, wrangler dev presents requests as http://songaday.studio and the
https redirect loops. An older wrangler that rejects the compatibility date also needs
`--compatibility-date` set to one it supports.)

After editing `profile.html`, `story.html`, `story-page.js`, `video-modal.mjs`, `profile.css`, `studio-chrome.css`, `profile.js`, `films.html`, `films-page.js`,
`films.mjs`, `commission.html`, `commission.css`, `commission-page.js` or `commission-config.mjs`,
run `node build.mjs` again. The static server will serve the refreshed page.

The page includes external embeds and links, so use the local HTTP server
rather than opening `index.html` directly from Finder.

## Calendar

The calendar under the hero shows every song so far as one picture: an image per year, with
each day's video still in a 31 × 12 grid (days across, months down). Its heading says how long
Song A Day has been going ("17 years and 298 days", from `songADayAge` in `song-day.mjs`). The
rest of the current year shows as empty slots. Each year uses one image with a 2x version for sharp screens.
`calendar-preview.mjs` maps pointer positions to days using the image geometry in `calendar.mjs`.
Hovering shows the selected still immediately and starts a muted YouTube embed after 250 ms;
moving away cancels it. Click/tap opens the existing video modal. Arrow keys select songs,
Home/End choose the first/last song in a year, and Escape dismisses the preview. Reduced-motion
visitors get still previews without autoplay. The public gallery catalog and stills at
`tiles.songaday.world` load when the archive approaches the viewport; if catalog loading fails,
clicking goes to that song in the gallery. No per-song players load on initial page load.

`build-calendar.mjs` makes the images from the 480×270 stills that
[songaday-display](https://github.com/songadaymann/songaday-display) builds, one `<number>.webp`
per song. It needs ffmpeg:

```bash
node build-calendar.mjs ~/Library/Caches/songaday-display/publish/stills
```

(or set `STILLS_DIR`). It writes `assets/calendar/<year>.webp` and `<year>-2x.webp` (about
550 KB and 1.2 MB for all years; "-2x", not "@2x", because Cloudflare redirects an "@" in an
asset path to "%40", an extra round trip) and `calendar.json`, which is tracked: each year's song count
and where most of its songs were recorded. The page says "Through #N", so it's honest when it
falls behind. To bring it up to date, run it again, then `node build-production.mjs` and
`wrangler deploy`. Image URLs carry `?v=<last song>`, so browsers fetch the new ones.

## Press

https://songaday.studio/press/ lists Jonathan's press, podcasts, radio and TV, newest first:
the eight newest featured pieces (the rest open under "more featured"), then all of it by year,
with filters for the kind (Press, Podcasts & radio, TV & video), the project and the year. It
replaces the press pages on jonathanmann.net.

It comes from the Google Sheet "jonathan_mann_press_inventory". The sheet's **Public** tab is a
formula over the Press Inventory tab that keeps only the rows to publish, with 12 columns: `id`,
`date`, `outlet`, `title`, `kind`, `format`, `subject`, `project`, `url`, `byline`, `featured`
and `wallet_only`.

- **How it updates.** The build renders `press/press.json`, a committed snapshot of the Public
  tab, into `press/index.html`. Once `PRESS_CSV_URL` is set, the Worker also reads the Public tab
  (keeping a copy for 15 minutes) and shows that instead. Google republishes the tab a few
  minutes after an edit, so a new row is on the site within about 20 minutes, with no deploy.
  If the sheet can't be read, or has fewer than half as many good rows
  as the snapshot (an emptied or broken tab), the page keeps the snapshot, and tries the sheet
  again a minute later. It also keeps the snapshot if the tab has lost a column (all 12 must be
  there, each once), or is over 1 MB or 2,000 rows.
- **Adding a piece.** Add a row to Press Inventory with an ID starting `JM-`, Status
  `Source found`, a Title / Segment, a Date (`YYYY-MM-DD`, or `YYYY-MM` / `YYYY` when that's all
  you know) and the Source URL (or an Archive URL when the original is gone). A row without a
  title doesn't show. Rating A makes it featured; Rating F keeps it off. Tick Wallet only for a
  piece that's about buying the NFTs, like a marketplace's own blog (see below). Format decides
  the filter: one that includes "podcast episode" or "podcast interview", or starts with
  "radio", is Podcasts & radio; one that starts with "TV", "talk", "Facebook Reel" or "interview / video", or
  includes "livestream", is TV & video; everything else is Press. Project decides the project
  filter (see "Project groups" below).
- **One-time setup.** In the sheet, File > Share > Publish to web:
  1. Under Link, choose the Public tab and "Comma-separated values (.csv)".
  2. Open "Published content & settings" and change "Entire document" to just **Public**. Left
     as Entire document, every tab is published to anyone with the link, Press Inventory's notes
     and ratings included, and the link goes in this public repo.
  3. Tick "Automatically republish when changes are made", and publish.
  4. Check it: open the address with `/pub?` changed to `/pubhtml?`, and only the Public tab
     should be there. With `gid=` changed to Press Inventory's number (it's in the sheet's
     address when that tab is open, usually 0), it should give an error, not the inventory.
  5. Paste the address into `PRESS_CSV_URL` in `wrangler.jsonc`, then
     `node build-production.mjs` and `wrangler deploy`.
- **Refreshing the snapshot.** Now and then (and when rows have been removed on purpose), run
  `node update-press.mjs` to rewrite `press/press.json` from the published tab, or
  `node update-press.mjs public.csv` with a CSV downloaded from it. It lists any row it leaves
  out and why, and won't drop below half the old rows (`--allow-shrink`) or show everyone a row
  that was wallet-only (`--allow-wallet-change`) unless you say so. Commit the file, then build
  and deploy.

If the Public tab isn't there yet: Press Inventory needs column R "Archive URL" and column S
"Wallet only" (checkboxes), and column K (Date) formatted as plain text. Add a tab named Public
and paste this into A1. It keeps rows whose ID starts `JM-`, whose Status is `Source found`, that
have a link and aren't rated F, sorted newest first:

```
=ARRAYFORMULA(LET(
  ids,  'Press Inventory'!A5:A,
  stat, 'Press Inventory'!B5:B,
  subj, 'Press Inventory'!C5:C,
  proj, 'Press Inventory'!D5:D,
  outl, 'Press Inventory'!F5:F,
  fmt,  'Press Inventory'!H5:H,
  ttl,  'Press Inventory'!I5:I,
  who,  'Press Inventory'!J5:J,
  rawd, 'Press Inventory'!K5:K,
  grade,'Press Inventory'!L5:L,
  src,  'Press Inventory'!N5:N,
  arc,  'Press Inventory'!R5:R,
  wal,  'Press Inventory'!S5:S,
  when, IF(ISNUMBER(rawd), IF(rawd<10000, TEXT(rawd,"0"), TEXT(rawd,"yyyy-mm-dd")), TRIM(rawd)),
  link, IF(TRIM(arc)<>"", TRIM(arc), TRIM(src)),
  low,  LOWER(fmt),
  kd,   IF(REGEXMATCH(low,"podcast episode|podcast interview|^radio"), "Podcasts & radio",
        IF(REGEXMATCH(low,"^tv|livestream|^talk|^facebook reel|^interview / video"), "TV & video", "Press")),
  keep, (LEFT(ids,3)="JM-")*(stat="Source found")*(link<>"")*(grade<>"F"),
  body, FILTER(HSTACK(ids, when, outl, ttl, kd, fmt, subj, proj, link, who, grade="A", UPPER(TO_TEXT(wal))="TRUE"), keep),
  VSTACK({"id","date","outlet","title","kind","format","subject","project","url","byline","featured","wallet_only"},
         SORT(body, 2, FALSE, 1, FALSE))
))
```

What the page checks: each row needs an `id` starting `JM-`, an http or https `url` and a real
`date`, a `title`, and `featured` and `wallet_only` that are TRUE, FALSE or empty; rows that fail
are left out. A `kind` it doesn't know counts as Press, and an empty outlet shows the site's name.
Every value is escaped, so nothing in the sheet can add HTML or a script, and only http and https
links are made.

The filters combine, and each is part of the address: `/press/?kind=podcasts&project=sec&year=2024`.
The kinds are links, and the project and year are menus with a Show button. The Worker answers
the address with the other rows hidden, so the filters work without JavaScript. With it,
`press-page.js` filters in place as you click or pick, hides the Show button and keeps the
address in step. Any filter hides the featured pieces, and shows "Showing N of M" and Clear
filters. Each menu choice shows how many pieces it would show with the other filters as they
are. A year comes from the rows themselves, newest first. An address with a filter the page
doesn't have (`?project=nope`, `?year=2008`) shows the whole list.

**Project groups.** The sheet's Project column is free text, so `PRESS_PROJECTS` in `press.mjs`
maps its values to the groups in the menu, each with a short slug for the address:

| Group | Slug | Project values |
| --- | --- | --- |
| Song A Day | `song-a-day` | Song A Day, Song A Day / Hugh Mann, Career overview, Selling Song A Day NFTs, Crypto Tax Nightmare / Song A Day 6000 |
| The SEC lawsuit | `sec` | Suing the SEC |
| GameJew | `gamejew` | GameJew |
| Coldplay Canoodle | `coldplay` | Coldplay Canoodle |
| The Mario Opera | `mario-opera` | The Mario Opera |
| WAMP | `wamp` | WAMP, WAMP / AI-built projects |
| Super Macklemore 64 | `macklemore` | Super Macklemore 64 |
| X-Play: The Musical | `x-play` | X-Play: The Musical |

Case doesn't matter. A value no group lists goes under **Other**, which is in the menu only
while it has rows, and `node update-press.mjs` names each such value. To fix one, add it to a
group's `projects` in `press.mjs`, or add a group: a `slug` (keep it once it's live, since links
use it), a `label`, and its `projects`. Everyone sees the labels, so they can't use crypto words
like NFT. A group with no rows isn't in the menu.

Rows with `wallet_only` (the OpenSea interview) are crypto parts: they're inside `data-crypto` and
show only to browsers with a wallet (see `wallet/`), and only those browsers count them, in the
totals, "Showing N of M" and the menus. Everything else, including the SEC suit and NFT news,
shows to everyone.

## Fumble

https://songaday.studio/fumble is The Museum of Fumbled Bags: visitors post anonymous stories
about the one that got away. Nothing goes up until Jonathan reads it, and each story he
publishes gets a painting made by Codex.

- `fumble.mjs` answers everything under `/fumble`: the page, posting, single stories at
  `/fumble/<number>`, and paintings at `/fumble/images/<key>`. `fumble-page.mjs` is its HTML.
- A post needs a Turnstile check, has a length limit, and can't contain links or wallet
  addresses. It's limited to 3 a minute per visitor, and posting pauses while 300 stories are
  waiting. Stories are stored with only the date they were sent: no IP address, account, or time.
- Stories are in the D1 database `songaday-fumble` (schema in `migrations/`); paintings are in
  the R2 bucket `songaday-fumble`.

To review waiting stories:

```bash
node fumble-approve.mjs
```

For each story: publish, edit (opens `$EDITOR`, for taking out a name), delete, or skip.
Publishing has Codex paint the story with your ChatGPT sign-in (no API key; it uses Codex's
plan limits), opens the painting, and asks to use it, paint again, or publish without one. The
painting style is `STYLE` at the top of `fumble-approve.mjs`. A copy of each painting is kept in
the ignored `output/fumble/`. `node fumble-approve.mjs --paint` paints published stories that
don't have one yet, and `--paint 12` paints Fumble No. 12 again. Add `--local` to work against
`wrangler dev`'s local database and bucket.

The script needs Codex signed in with ChatGPT (`codex login`). Codex CLI builds older than the
ChatGPT app's can't use the current models with a ChatGPT sign-in, so the script uses the copy
inside `/Applications/ChatGPT.app` when it's there; set `CODEX_BIN` to use another.

To try it locally, put Cloudflare's always-pass Turnstile test keys
(https://developers.cloudflare.com/turnstile/troubleshooting/testing/) in `.dev.vars` as
`TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (see `.env.example`), then:

```bash
wrangler d1 migrations apply songaday-fumble --local
node build-production.mjs
wrangler dev --local-upstream localhost
```

Setting it up on a new Cloudflare account: `wrangler d1 create songaday-fumble` (put its id in
`wrangler.jsonc`), `wrangler r2 bucket create songaday-fumble`, `wrangler d1 migrations apply
songaday-fumble --remote`, create a Turnstile widget for the domain (`wrangler turnstile widget
create`) and put its site key in `wrangler.jsonc`, then `wrangler secret put TURNSTILE_SECRET_KEY`.

## Commissions

The D1 database and the private R2 bucket (setup steps 1 and 2) were created on 2026-10-23, and
the database id is in `wrangler.jsonc`. On 2026-10-24 email (step 3) passed its end-to-end test,
and the Access application for the admin (step 4) was created. On 2026-10-25 Stripe (step 5) was
set up in the sandbox, step 8's test-mode run passed, and the live key and live webhook went in,
so payments have been real money since then. The real $200 payment that ends step 8 was skipped,
so the first real buyer is the live test (check a monthly plan's webhook deliveries especially).
Step 5's live-only settings aren't recorded as done. Test requests #1 to #3 (step 8's test-mode
run) were deleted on 2026-12-05, with their test payments, plans, emails and files, so real
requests start at #4. Photos and videos for music videos (below) went live on 2026-12-08:
migration `0009` applied, deployed, and Jonathan's Mac set up to fetch them. The Spam button
(below) went live on 2026-12-09: migration `0010` applied, deployed, and the Mac's copy of the
sync script updated.
Steps 9 and 10 are still to do. While `COMMISSION_REQUESTS` isn't `"open"`, `/commission`
goes on to the Bandcamp commission listings, as it always has, so people always have a way to buy
a song.

https://songaday.studio/commission is where people ask Jonathan for a song. It's a purchase
from Jonathan, on his own Stripe account: nothing on these pages or in these emails says donate,
gift, tax-deductible or patron, and nothing links to Patreon. The one exception is the Donate
button in the menu, which is the same menu every page has and goes to the form on the home page
(Jonathan asked for it back in November 2026, after noticing these pages had lost it). The
commission and store pages still leave out the footer's Donate link and its sponsor line, and
their own text stays free of those words; the tests allow that one button and nothing else.

### How it works

1. **Asking.** The buyer fills in the form: who the song is for and what they are to them, the
   occasion, names and how to say them (or a voice memo), the story ("the more information the
   better"), anything to leave out, a deadline if there is one, personal or business, whether
   it can be that day's Song A Day, whether they'd like a video, and their name and email.
   There's no style question. The form needs a Turnstile check, is limited to 3 a minute per
   visitor (per /64 for IPv6), and one email address can have at most 5 songs waiting
   (`pat+1@` and `pat+2@` count as `pat@`).
2. **The line.** Requests are written in the order they came in, with no limit. The buyer is
   told their place (#N) right away, by email and on their private page
   (`/commission/s/<token>`, a 128-bit link), and told straight away if that place is after
   their deadline (at `WRITES_PER_DAY`, 10). Each morning a cron emails anyone whose number
   went down since the last email they actually got, at most once a day, so #30 hears "You're
   now #20" the morning after Jonathan finishes 10. They can turn these emails off, and cancel,
   until he starts writing.
   - **A flood.** More than `INTAKE_ALARM_PER_DAY` (30) requests in 24 hours isn't a busy day
     (the busiest months on record had about 25 in the month). Past it, new requests are held,
     not refused: out of line, with an email that repeats nothing anyone typed, and Jonathan
     gets an alarm email (once a day). The admin's Held tab lets them in, each told its place,
     or cancels them all with no email.
3. **Writing.** Jonathan reads the requests in order at `/commission/admin`: every answer in
   full, one card each, with the voice memo playable. The line opens with any deadline due in a
   week or at risk at its place. **Write** (`/commission/admin/<id>/write`) is his TextEdit
   routine in the admin: two documents side by side in 20 px Helvetica (TextEdit's 20 pt), on
   the left everything they told him, which he deletes from as he uses it, on the right the
   working lyrics, starting blank. It saves as he types (and on ⌘S), keeps a copy in the
   browser until each save lands, and if the Access sign-in runs out it says so and links to a
   sign-in in a new tab, then carries on. **Final lyrics** keeps a copy of the right side,
   shown on the request page and filled into Deliver's lyrics. Write tells nobody and changes
   nothing for the buyer; the buyer's pages never read those columns (migration `0006`).
   "Start writing (emails them)" is optional; it emails the buyer that their
   song is being written, since from then on they can't cancel it from their page (it's
   Jonathan's to cancel). "Find a request" takes a request
   number (the admin's own; buyer emails don't show it), or part of an email, name or
   recipient, so a reply can be matched to its request by its sender.
   - **Spam.** Every card that's held, in line or being written has **Spam (no email)**, and
     so does its request page. One click takes it out of the line and emails nobody: any email
     still waiting to go to that address is dropped when it comes up, and none goes while it's
     marked (migration `0010`; it's cancelled, with `spam_from` keeping where it was). The
     banner that follows has **Undo**, the Spam tab (shown while there's any) lists them, and
     **Not spam** puts one back where it was, in its old place, again with no email. A request
     marked as spam is deleted for good 10 days later (`SPAM_KEEP_DAYS`). The Mac makes no
     folder for one, takes none of its files, and removes a folder it made for it that holds
     nothing else. A delivered or paid song can't be marked as spam.
4. **Delivering.** On a request's admin page he uploads the song (MP3, M4A or WAV, up to 30 MB),
   pastes the lyrics, adds a video link if there is one, and clicks Deliver. The buyer gets an
   email, which is in a box on the form, starting from the usual wording, for him to change or
   add to: `[title]` becomes the title, and `[Listen to your song]`, `[Your page]` and `[Link to
   share]`, each on a line of its own, become the buttons (the one to their page can't be left
   out). Left as it is, it's the same email as before. Their page now plays the song and shows the lyrics. The email also has a second link,
   `/commission/share/<token>`, for passing on: it plays the song and shows the lyrics, with
   nothing they told Jonathan, no amounts and no buttons (the download once paid). Their own
   page's link stays theirs. "Undo delivery" pulls a song sent to the wrong request.
5. **Paying.** Payment is on delivery, pay what you can: personal songs from $200 (suggested
   $300, $500, $1,000 or more), business and theme songs from $1,500. They pay at once, or
   spread it over 3, 6 or 12 monthly payments that stop by themselves (honor system: the
   download unlocks after the first). After paying they can add an extra ("pay what it was
   worth"). Paying unlocks the download. Unpaid songs get one reminder a week after delivery.
   Venmo, PayPal or invoice payments are marked by hand in the admin ("Mark paid").
6. **Jonathan's summary.** The same cron emails him a summary when there's news: new requests
   (marked when they want a video), deadlines in the next week or at risk, held requests,
   payments, plans that ended, emails that didn't go out, photos and videos that came in, and
   what needs a look (paid while cancelled or back in line, paid twice, a monthly plan with no
   end set, or photos and videos that have waited more than a day for his Mac). The cron also
   retries the schedule for any plan that has none.

Every email is written to an outbox table first and sent through Cloudflare Email Service when
it's set up, so nothing is lost; the admin's Emails tab shows each one, with Send now and
Resend. Without email set up they wait there, and so they do while sending itself is broken
(the domain not verified or onboarded, the account paused) or the daily quota is used up: none
of those counts against an email's five tries. Each email is checked against its request as it
goes, so nobody hears about a place in line after cancelling, or gets a reminder after paying.

**One conversation per song** (since 2026-12-04, migration `0008`). Every email to a buyer about
one song has the same subject, "Your song for Minnie" ("Your song request" when the request is
held, or who it's for looks like a link), kept on the request (`thread_subject`) so editing the
answers doesn't change it. The first email that goes out starts the conversation, and its
Message-ID is kept (`thread_message_id`); every later one is "Re: …" and replies to it
(`In-Reply-To` and `References`), so their mail app keeps the whole song together, including
the conversation they started by replying to the first. Requests from before kept the first
subject they actually got. The place in line, "your song is ready" and the rest are in the
emails themselves, not the subject.

**Deliver's emails come from Jonathan's Gmail** once it's connected: "your song is ready" and "I
updated your song" go out through the Gmail API as him, land in his Sent mail, and their
replies come to his inbox. Everything automatic (got it, place in line, payment thanks, the
reminder, cancellations) stays on `songs@songaday.studio`, because the first email goes to
whatever address someone types into the form, and that shouldn't come from his personal
address. Deliver's form says which: "Subject: “Re: Your song for Minnie”, from your Gmail". Not
connected, they go from songs@ like the rest. If Google stops taking the connection (a new
Google password does that), they wait in the outbox, without using up their tries; the request
page and the daily summary say "Gmail needs connecting again", and `node connect-gmail.mjs`
fixes it. Why: on 2026-12-03 a delivery email to a Hotmail address was accepted by Microsoft
and never seen, most likely filed as junk. Mail from his long-standing address, in a
conversation the buyer has already replied in, has a better chance.

**Photos and videos for a music video** (since 2026-12-08, migration `0009`). A buyer who ticks
"I'd like a music video too" gets a paragraph in the got-it email asking for photos and videos
("people, places, pets, old pictures, short clips"), with an **Add photos and videos** button to
that section of their page (`/commission/s/<token>#photos`). The section is there while the
request is in line or delivered and no video link is saved, so a song can go out before its
video; it closes when a video link is saved (Deliver), when **Video wanted** is unticked (Edit),
or when the request is cancelled.
- The page sends each file in 16 MiB pieces, since a request to the site can't be over 100 MB,
  three files at a time, trying a piece that fails three more times; R2 puts the pieces back
  together (a multipart upload). The Worker then reads the file's first bytes: photos (JPEG,
  PNG, HEIC, WebP, GIF, TIFF, AVIF) and videos (MP4, MOV, M4V, WebM, MKV, 3GP, AVI) are kept,
  anything else is deleted and the page says why. Up to 4 GB a file, and 100 files and 20 GB a
  song (`UPLOAD_*` in `commission-config.mjs`). `UPLOAD_LIMIT` allows 300 calls a minute per link.
- The files wait in the private bucket only until Jonathan's Mac takes them, then they're deleted
  there: see "Your Mac's sync".
- The admin's request page has a **Photos and videos** section: each file and where it is
  (waiting for the Mac, on the Mac, deleted), the song's Dropbox folder, when the Mac last
  checked in, and the upload link, to paste into an email of his own.

### Where things live

- Requests, payments, monthly plans and the email outbox: the D1 database
  `songaday-commissions` (bound as `COMMISSIONS_DB`; schema in `commission-migrations/`).
  Buyer data lives only there, never in this repo or in logs.
- Voice memos and delivered songs: the private R2 bucket `songaday-commissions` (bound as
  `COMMISSION_FILES`). No public access; everything goes through the Worker.
- Photos and videos for music videos: the same bucket, under `uploads/<request id>/`, only until
  Jonathan's Mac downloads them into the song's Dropbox folder. Their names, sizes and where each
  one is are in the `uploads` table.
- Money: Stripe. Refunds and disputes happen in the Stripe Dashboard.
- How long things are kept (the daily run deletes them; the numbers are in
  `commission-config.mjs`):
  - a voice memo: 30 days after its song is delivered or its request cancelled
    (`MEMO_KEEP_DAYS`);
  - a request cancelled with no payment, with its emails, memo and song: 90 days
    (`CANCELLED_KEEP_DAYS`), or 10 days when it was marked as spam (`SPAM_KEEP_DAYS`);
  - an email, sent, failed or never sent: 180 days (`OUTBOX_KEEP_DAYS`), except the ones
    with a place in line for someone still in it;
  - a photo or video, in the bucket: until the Mac has it (minutes, while the Mac is on). A
    cancelled request's files that the Mac never took: 10 days after it was cancelled
    (`UPLOAD_KEEP_DAYS`). A file given up on halfway: 2 days (`UPLOAD_STALE_DAYS`; R2 drops
    unfinished uploads after 7 days anyway). On the Mac: see "Your Mac's sync". The record of
    a file: 180 days after it's off the Mac;
  - everything else (delivered songs, answers, payments) until Jonathan deletes it.
- **Delete for good**, on a request's admin page (with a confirm box), is for someone who asks
  to be forgotten: it deletes their answers, memo, song and emails, and their links stop
  working. Their photos and videos go from the bucket at once and from the Mac at its next
  check-in, with the song's folder if nothing of Jonathan's is in it. A request with payments stays as a blank money record. It's refused while a monthly
  plan is still billing.

### Changing prices and limits

Everything is in `commission-config.mjs`: the floors and suggestions (`PRICES`), the video
price (`VIDEO_PRICE_CENTS`, `null` until Jonathan sets one; then the page shows it and it's
added to the floor of requests that want a video), the monthly options (`PLAN_MONTHS`), the
5-songs-per-email cap, how many songs a day the page says Jonathan writes (`WRITES_PER_DAY`), the
flood alarm (`INTAKE_ALARM_PER_DAY`), the reminder delay, how long things are kept, and upload
sizes. The page copy is built from the same values, so run `node build-production.mjs` and
`wrangler deploy` after a change. A single
request's floor can be changed in the admin (Edit), for a business invoice or a video price
agreed by email.

### Config and secrets

Public values are `vars` in `wrangler.jsonc` (the ones marked PLACEHOLDER need real values):

| Var | |
| --- | --- |
| `COMMISSION_REQUESTS` | `"open"` takes requests; anything else shows "Requests open soon." |
| `SITE_ORIGIN` | `https://songaday.studio`: links in emails and Stripe's return addresses |
| `COMMISSION_FROM_EMAIL`, `COMMISSION_FROM_NAME` | the sender, on a domain onboarded to Email Sending |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare Access for the admin; empty means localhost only, with `COMMISSION_ADMIN_LOCAL` |
| `COMMISSION_ADMIN_LOCAL` | `yes` in `.dev.vars` only, never in `wrangler.jsonc`: lets the admin open on localhost without Access |
| `COMMISSION_FOLDERS_FROM` | a UTC date or ISO time: Jonathan's Mac makes a Dropbox folder for each personal request from then on (`"2026-12-08"`, the day it was built). Earlier requests get one only once they have photos or videos. |

Secrets, set with `wrangler secret put <NAME>` (locally, in `.dev.vars`):

| Secret | |
| --- | --- |
| `STRIPE_SECRET_KEY` | a restricted key (`rk_live_...`) with write access to Checkout Sessions, Subscriptions and Subscription Schedules, and to Products and Prices (Checkout's `price_data` makes them inline). In test mode, a refused call names the permission it's missing. |
| `STRIPE_WEBHOOK_SECRET` | the webhook endpoint's `whsec_...` |
| `ADMIN_EMAILS` | the addresses allowed into the admin, comma-separated. A secret only so Jonathan's address stays out of this public repo. |
| `COMMISSION_REPLY_TO` | where buyers' replies go: Jonathan's own inbox. A secret for the same reason. |
| `COMMISSION_NOTIFY_TO` | where the daily summary goes: Jonathan's own inbox. |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `GMAIL_FROM` | Deliver's emails from Jonathan's Gmail. Set together by `node connect-gmail.mjs` (never by hand); without them those emails go from songs@. |
| `COMMISSION_SYNC_KEY` | the SHA-256, in hex, of the key Jonathan's Mac uses for `/commission/sync`. Set by `node commission-sync.mjs setup` (never by hand); the key itself is only in the Mac's Keychain. |
| `TURNSTILE_SECRET_KEY` | already set for Fumble |
| `ZEFFY_API_KEY` | Zeffy's API key (Zeffy dashboard: Settings, Integrations; set 2026-11-15). `monthly-giving.mjs` reads the last 32 days of payments with it and adds up one charge from each monthly gift still running, for the form in `ZEFFY_CAMPAIGN_ID` (`wrangler.jsonc`). Only `/commission/admin/monthly` shows the total, behind Access; no public page does, and nothing about who gave is kept. Generating a new key in Zeffy stops the old one at once. |

Missing pieces fail soft: until `COMMISSION_REQUESTS` is `"open"`, `/commission` goes to the
Bandcamp listings; without the database or the Turnstile secret the form is closed; without a
Stripe key the buyer's page says payments aren't set up yet; without the webhook secret the
webhook answers 503; without email, or while sending fails for the domain or the account,
emails wait in the outbox; without Access the admin answers only on localhost with
`COMMISSION_ADMIN_LOCAL=yes`; with Access but no `ADMIN_EMAILS`, nobody gets in; without
`COMMISSION_SYNC_KEY`, `/commission/sync` answers 503 and photos and videos wait in the bucket
(the summary says so after a day).

### Setup (Jonathan, once, in this order)

1. **Database** (done 2026-10-23; these are the steps for a new account).
   `wrangler d1 create songaday-commissions`, paste the `database_id` it prints
   into the `COMMISSIONS_DB` entry in `wrangler.jsonc` (replacing the zeros), then
   `wrangler d1 migrations apply songaday-commissions --remote`.
2. **Bucket** (done 2026-10-23). `wrangler r2 bucket create songaday-commissions`. Leave public access off: no
   r2.dev URL and no custom domain.
3. **Email** (Email Service needs the Workers Paid plan). Sending was turned on for
   songaday.studio on 2026-10-24 (`wrangler email sending enable songaday.studio`).
   - songaday.studio's own mail is iCloud's (its MX and SPF records point there), so **don't
     turn on Email Routing**: it would replace those MX records. Sending only adds records under
     `cf-bounce.` and `_domainkey`, plus a DMARC record; `wrangler email sending dns get
     songaday.studio` lists them. iCloud signs songaday.studio mail with its own DKIM key
     (`sig1._domainkey`), so a strict DMARC policy doesn't affect it.
   - Mail goes out from `songs@songaday.studio`. Replies and the daily summary go to Jonathan's
     own inbox, set as secrets so the address stays out of this repo:
     `wrangler secret put COMMISSION_REPLY_TO` and `wrangler secret put COMMISSION_NOTIFY_TO`.
   - To send from a different address, change `COMMISSION_FROM_EMAIL` and
     `allowed_sender_addresses` on the `COMMISSION_EMAIL` binding in `wrangler.jsonc`
     (`tests/commission-config.test.mjs` checks the sender is allowed).
   - Check it end to end before anything else sends: `wrangler email sending send --from
     songs@songaday.studio --to <his inbox> --subject test --text test`, and see
     it arrive in Jonathan's inbox. An address that bounces is added to Email Service's
     suppression list, and every later email to it fails at once (`E_RECIPIENT_SUPPRESSED`),
     even after routing is fixed. To take one off: list them with `GET
     /accounts/<account_id>/email/sending/suppression` and remove it with `DELETE
     .../suppression/<id>` (Cloudflare API, with an Email Sending token), or in the dashboard.
   - A new account starts with a small daily sending quota that grows with good sending, so
     open requests a few weeks before the Christmas rush (November and December are a third
     of the year's commissions). If it's too low, ask with Cloudflare's Limit Increase Request
     Form. Place-in-line emails wait behind everything else when the quota runs out.
4. **Access** (the admin; done 2026-10-24: the "songaday.studio commission admin" application
   on the `motba` team, and both values are in `wrangler.jsonc`).
   - Cloudflare dashboard > Zero Trust > Access controls > Applications > Create new
     application > Self-hosted and private > Public DNS. Add two public hostnames on
     `songaday.studio`: path `commission/admin` and path `commission/admin/*` (a wildcard path
     doesn't cover its parent).
   - Add a policy: Action Allow, Include > Emails > Jonathan's address. Never "Everyone".
   - Copy the Application Audience (AUD) tag (the application's Additional settings tab) into
     `ACCESS_AUD`, and the team domain (`<team>.cloudflareaccess.com`) into
     `ACCESS_TEAM_DOMAIN` (with or without `https://`). Both are also in the login redirect:
     `curl -sI https://songaday.studio/commission/admin` answers 302 to
     `https://<team>.cloudflareaccess.com/...?kid=<AUD tag>`.
   - `wrangler secret put ADMIN_EMAILS` with the same address.
   - Signing in: a passkey, or a code emailed to that address. Passkeys were added on
     2026-12-05 (Zero Trust > Integrations > Identity providers > Passkeys, with the automatic
     prompt on). The application accepts every login method on the team, so it needed no
     change. To add a passkey, open the admin, choose **Sign in with a passkey**, then
     **Don't have a passkey? Set one up**; Access emails one code to prove the address first.
     A passkey sign-in carries the same email, so the policy and `ADMIN_EMAILS` work as before.
     Keep the emailed code as a login method: it's the way back in without the passkey.
   - **Sign out** in the admin's header goes to `/commission/admin/sign-out`, which sends the
     browser to Access's logout (`/cdn-cgi/access/logout?returnTo=<the admin's address>`). That
     ends the Access session on every application on the team, then lands on the admin's
     sign-in. Access refuses a `returnTo` without the host, which is why the link doesn't go
     straight to the logout.
   - A request page often stays open longer than an Access session lasts (the application's
     Session Duration, in Zero Trust). Access answers a button pressed after that with a
     redirect to its sign-in on the team domain, so the admin's `form-action` names the team
     domain beside the admin itself (`adminPolicy` in `commission-admin.mjs`). Under `'self'`
     alone the browser blocks that redirect and the button does nothing, with the reason only
     in the console (found 2026-11-16). Once signed in, Access comes back with a plain GET of
     the form's address, the form lost. Every admin form posts to an address ending in
     `?again`, and the admin answers that GET by saying the press didn't go through, with a
     link back. A new form in the admin needs the same ending (a test checks).
5. **Stripe** — Jonathan's own account, not the fiscal sponsor's: the **jonathanmann.bandcamp**
   account. Do all of it in test mode (a sandbox) first.
   - **Done in the sandbox (2026-10-25):** Smart Retries, the webhook below, a restricted key
     ("songaday-studio-commissions (sandbox)"), and both secrets on the Worker.
   - **Live-only, still to do (step 8):** Stripe hides these in test mode, so they're set once,
     on the live account:
     - Settings > Business: business name and statement descriptor "SONG A DAY".
     - Settings > Customer emails: turn on receipts for successful payments.
     - Billing > Revenue recovery: failed-payment emails on, and "cancel the subscription" once
       all retries fail.
   - Settings > Billing > Subscriptions and emails > Manage failed payments: Smart Retries for
     cards (Stripe's default, up to 4 tries within a month).
   - Developers (Workbench) > API keys > Create restricted key, with the permissions above
     (subscription schedules come under Billing > Subscriptions). Then
     `wrangler secret put STRIPE_SECRET_KEY`.
   - Developers (Workbench) > Webhooks > Add destination: endpoint
     `https://songaday.studio/commission/stripe`, API version `2026-09-30.endive` (the one the
     code pins, `STRIPE_VERSION`), and these four events: `checkout.session.completed`,
     `checkout.session.async_payment_succeeded`, `invoice.paid` and
     `customer.subscription.deleted`. Then `wrangler secret put STRIPE_WEBHOOK_SECRET` with its
     signing secret.
   - Leave Stripe Tax off: there's no sales tax.
6. **Turnstile.** Nothing new: the form uses the site's widget with `data-action="commission"`.
7. **Deploy.** `node build-production.mjs`, then `wrangler deploy`. The daily cron
   (`0 14 * * *`, 9am New York in winter) comes with it, and so does the logging setting:
   `wrangler.jsonc` keeps Workers Logs on for the Worker's own lines (routes, ids and outcomes)
   and invocation logs off, since those record every URL and buyer links carry their token.
8. **Try it live in Stripe test mode.** Set `COMMISSION_REQUESTS` to `"open"` in
   `wrangler.jsonc`, then `node build-production.mjs` and `wrangler deploy`. Requests are now
   open to everyone, so don't deliver a real request while the test keys are in: its buyer could
   pay with a test card and download.
   - Make a request, deliver it from the admin, and pay with `4242 4242 4242 4242`.
   - Pay a 3-month plan, then put its customer on a test clock: `curl
     https://api.stripe.com/v1/test_helpers/test_clocks -u <test key>: -d customer=cus_...
     -d frozen_time=<a minute from now>` (an existing customer can join a clock only if the
     account has no Billing Automations, and never with a time in the past). Advance it one
     month at a time (`.../test_clocks/<id>/advance -d frozen_time=...`). Check that the
     Checkout Session had `invoice` set, that the schedule update went through with the
     subscription's own price, that payments 2 and 3 charge the saved card, and that the
     subscription ends after the third with no credit and no extra invoice.
   - Stop a 6-month plan from the buyer's page after 2 payments, and check nothing was
     prorated or credited, and that the buyer got the "stopped" email.
   - Clean up before switching keys: cancel and archive each test request in the admin (or use
     Delete for good), so the tabs and the summary start from real requests.
   - Switch to live keys:
     1. Set step 5's live-only settings on the live account, and Smart Retries there too.
     2. Create a restricted live key with the same permissions, and `wrangler secret put
        STRIPE_SECRET_KEY`.
     3. Add a live webhook endpoint: the same URL, the same four events, API version
        `2026-09-30.endive`.
     4. `wrangler secret put STRIPE_WEBHOOK_SECRET` with the live endpoint's own signing secret
        (a live endpoint has a different `whsec_`; with the test one, every live event fails
        its signature and monthly payments 2 to N are never recorded).
     5. Disable or delete the test-mode endpoint.
     6. Make one real $200 payment and see it in the admin's Paid tab.
9. **Before opening.** Jonathan adds one line to `commission.html` about usage rights (a
   personal-use license; songs he makes public are Song A Day's, under its Creative Commons
   license) and refunds; then `node build-production.mjs` and `wrangler deploy`. Requests are
   open from step 8.
10. **Outside this repo.** Point jonathanmann.net's /personal, /themes and /business at
    `https://songaday.studio/commission` (Squarespace URL mappings), take down or repoint the
    two Bandcamp commission listings, and on launch day change `now.html`'s "Thinking about
    reopening personal song commissions" to "Taking song commissions."

### Sending from your Gmail (Jonathan, once)

This lets Deliver's emails go out from jonathan@jonathanmann.net (Google Workspace). It takes
about ten minutes, all in Google Cloud, signed in as that address. The permission it asks for
is "send email on your behalf" only: it can't read, delete or change any mail.

1. Open [console.cloud.google.com](https://console.cloud.google.com), signed in as
   jonathan@jonathanmann.net. At the top, open the project picker, then **New project**. Name it
   `songaday-studio-mail` and create it. Make sure it's the selected project from here on.
2. **Turn on the Gmail API.** Search the console for "Gmail API", open it, and click **Enable**.
3. **The consent screen.** Search for "Google Auth Platform" (it was called "OAuth consent
   screen"), and click **Get started**. App name `songaday.studio`, support email yours. For
   **Audience**, pick **Internal**: only accounts on jonathanmann.net can use it, and Google
   doesn't need to review it. Contact email yours, agree, **Create**.
   - If Internal isn't offered, pick External, and afterwards, under **Audience**, click
     **Publish app** so it's "In production". Don't leave it in "Testing": in Testing, Google
     ends the connection after 7 days. Signing in will then say "Google hasn't verified this
     app"; click **Advanced**, then **Go to songaday.studio**. It's your own app.
4. **The client.** Under **Clients**, **Create client**. Application type **Desktop app**, name
   `connect-gmail`, **Create**. In the box that opens, click **Download JSON**. That's a file
   called `client_secret_….json`, in Downloads. Google shows the secret only now, so keep the
   file somewhere private (not in this folder or in Dropbox); you'll need it to connect again.
5. **Connect.** In Terminal, in this folder:

   ```bash
   node connect-gmail.mjs ~/Downloads/client_secret_*.json
   ```

   A browser tab opens on Google's sign-in. Pick jonathan@jonathanmann.net, tick **Send email
   on your behalf**, and **Continue**. The terminal then says who you signed in as, sends you a
   test email ("songaday.studio can send from your Gmail now"), and stores the four `GMAIL_…`
   secrets on the live Worker with wrangler. From then on, Deliver's form says "from your Gmail".
   - "Access blocked: … admin" means your Workspace limits apps: in
     [admin.google.com](https://admin.google.com), **Security**, **Access and data control**,
     **API controls**, **Manage third-party app access**, find the app (by its client ID) and
     set it to **Trusted**. Then run step 5 again.

Run step 5 again whenever the admin or the daily summary says "Gmail needs connecting again":
after you change your Google password, after you remove the app's access from your Google
account, or after six months with no delivery. The emails waiting go out on their own at the
next send (any admin action on that request, Send now on the Emails tab, or the next morning).

### Running it locally

```bash
cp .env.example .dev.vars    # then fill in Turnstile's always-pass test keys; see the comments
wrangler d1 migrations apply songaday-commissions --local
node build-production.mjs
wrangler dev --local-upstream localhost --test-scheduled
```

`.dev.vars` sets `COMMISSION_REQUESTS=open` and `SITE_ORIGIN=http://localhost:8787` (match the
port if you pass `--port`), leaves `ACCESS_TEAM_DOMAIN` empty and sets
`COMMISSION_ADMIN_LOCAL=yes`, so the admin at http://localhost:8787/commission/admin works
without Access. Don't let anyone else reach the dev server while that's set (`--ip 0.0.0.0` to
try it on a phone, or a tunnel): `--local-upstream localhost` makes every request look like
localhost, so they'd be in the admin too. Wrangler simulates the email binding: it prints each
email's From, To and Subject, saves the text and HTML under `.wrangler/tmp/email/`, and marks
them sent; the admin's Emails tab shows them. (An older wrangler that rejects the compatibility
date, like 4.111, needs `--compatibility-date` set to the newest one its error message names,
for example `--compatibility-date 2026-07-17`.)

The local database is kept under `.wrangler/state/`, per database id. After setup step 1 changes
the id, or if `/commission` says "no such table" or "no such column", run `wrangler d1
migrations apply songaday-commissions --local` again; a local database made from an older
schema can be deleted first (`rm -r .wrangler/state/v3/d1`).

To run the daily step now: `curl "http://localhost:8787/cdn-cgi/local/scheduled"` (an older
wrangler uses `wrangler dev --test-scheduled` and `/__scheduled`). Nobody gets a place-in-line
email on the day they asked, since they got their number that day, so to see one, run it as of
tomorrow morning: add `&time=` and a time in milliseconds, for example
`/__scheduled?cron=0+14+*+*+*&time=1792850400000` for 14:00 UTC on October 24, 2026.

To pay locally, put a Stripe test-mode key in `.dev.vars` and forward webhooks with the Stripe
CLI:

```bash
stripe listen --latest --forward-to localhost:8787/commission/stripe   # prints the whsec_ for .dev.vars
```

`--latest` sends events in Stripe's newest API version, which matches the code's pinned
`STRIPE_VERSION` (in `commission-config.mjs`) only until Stripe's next release. Once they
differ, set the test sandbox's default API version to `STRIPE_VERSION` (Workbench > Overview)
and drop `--latest`, or the local payloads won't match the code.

The tests cover all of this with fakes (no network): `SONGADAY_OFFLINE=1 node --test tests/*.test.mjs`.

### Your Mac's sync (Jonathan, once)

The site can't reach into the Mac, so the Mac checks in. `commission-sync.mjs` runs every 5
minutes while the Mac is on (a LaunchAgent; launchd never starts a pass while the last one is
still going). Each pass:

1. asks the site what there is, with a key from the Mac's Keychain;
2. makes a folder for each new personal request in the Personal commissions folder, by the
   month it came in (New York time) and who it's for, the way the December 2026 ones were made
   by hand: `Personal_2027/January_2027/Grandma Jo`. The name is the "for" line as typed, without
   slashes or colons, cut to about 60 characters; a second one the same month gets " 2". A
   hidden `.songaday-request` file in the folder says which request it is, so the folder can be
   renamed, or moved to another month, and is still found. Cancelled requests get no folder,
   and a request marked as spam or deleted for good loses the folder made for it if nothing else
   is in it;
3. downloads each photo and video that's waiting into the folder's **Photos and videos**
   subfolder, checks its size, and has the site delete its copy. A file whose name is taken
   gets " 2";
4. deletes those files from the Mac 10 days after the later of the deadline and the day the
   video link was saved; with no deadline, 10 days after the video link. A cancelled request's:
   10 days after it was cancelled. One whose **Video wanted** was unticked: 10 days after the
   song was delivered. Nothing goes before then. It deletes only the files it downloaded (listed
   in `Photos and videos/.songaday-uploads.json`), and only if they're the same size and age as
   when they came down: a file you've changed is yours, and it's left alone. Dropbox keeps
   deleted files restorable for a while.

To set it up, first apply the migration and deploy (`wrangler d1 migrations apply
songaday-commissions --remote`, then `wrangler deploy`). Then, in Terminal, in this folder:

```bash
node commission-sync.mjs setup --folder "<your Personal commissions folder in Dropbox>"
```

It makes a new key and keeps it in the Keychain (`songaday-commission-sync`), stores its SHA-256
on the Worker as `COMMISSION_SYNC_KEY` with wrangler, copies itself to `~/Library/Application
Support/SongADayCommissions/` and has a LaunchAgent (`net.jonathanmann.songaday-commission-sync`)
run that copy, so switching this repository's branch can't stop it. It runs a first pass itself
before starting the LaunchAgent, waiting the few seconds a new key takes to reach the site. The
folder's path is kept only in the LaunchAgent, never in this repository. Its log is
`~/Library/Logs/SongADayCommissions/sync.log`: one line per folder made, file downloaded or
deleted, and problem.

- `node commission-sync.mjs status` says whether the LaunchAgent is loaded, what's waiting, and
  the end of the log.
- Run setup again after moving to another folder, after updating Node to a new place, or if the
  log says "The site doesn't know this key". The old key stops working.
- After this script changes (a new version from git), copy it over the one the LaunchAgent runs,
  which keeps the key: `cp commission-sync.mjs ~/Library/Application\ Support/SongADayCommissions/`.
  Running setup again does the same, with a new key.
- `node commission-sync.mjs uninstall` stops it and takes its key out of the Keychain. The
  folders and files stay.
- A folder made by hand can be tied to its request: put a `.songaday-request` file in it with
  `{"request": 5, "site": "songaday.studio"}` (the admin's request number).
- To try it against `wrangler dev`, add `--site http://localhost:8787` to setup (it prints the
  line for `.dev.vars` and installs no LaunchAgent) and to `run --folder "<a test folder>"`.

### Left for later

A monthly plan that earns songs is planned but not built. The seam is in place: the download
and the pay options depend on `paid_at`, not the request's status, so a song paid for ahead of
delivery needs no special case; `payments.kind` has no CHECK, so a new kind needs no table
rebuild; webhooks dispatch on `metadata.plan`; and making a request is one function,
`createRequest(env, answers)`. Also not built: releasing a song as that day's Song A Day
(the admin tags it PUBLIC OK), the finished video on the site (it's still a link), taking a
photo back from the buyer's page (they email), refunds in the admin, song files over
30 MB, recording the voice memo in the browser, invoices for business buyers (Checkout's
`invoice_creation` costs a fee per invoice, so it's Jonathan's call), and a confirm-your-email
step (the flood hold covers a burst of fakes; a confirm step would cost real buyers their place
when the email lands in spam). The player streams the master file, and its download button is
only hidden (`controlslist="nodownload"`), so a determined listener can save it before paying;
a lower-bitrate preview for unpaid songs is the real fix.

## Newsletter

Public sign-ups opened on 2026-12-13. The newsletter migration is applied, Amazon SES has
production access in `us-east-1`, and `NEWSLETTER_SIGNUPS` is `"open"`.

https://songaday.studio/newsletter is Jonathan's own mailing list, so he can email the people who
want to hear from him without a mailing-list company in between. He owns the list (it's a table
in the commissions database) and pays only Amazon SES, about $0.10 per 1,000 emails: a list of
2,000 people emailed twice a month is about $0.40 a month. Everything else (the Worker, D1,
Turnstile, the confirmation emails) is already paid for or free.

### How it works

- **Signing up** (`newsletter.mjs`). One email field with Turnstile, rate-limited per IP
  (`NEWSLETTER_LIMIT`, counted, never stored). It's double opt-in: the address is saved as
  pending and gets a confirmation email through the Email Service binding the commissions
  already use (`COMMISSION_EMAIL`, from songs@songaday.studio). The link opens a page with a
  Confirm button; the address is on the list only after the button is pressed, because mail
  scanners open every link in an email. A link works for 7 days. The form answers the same way
  whether an address is new, pending, subscribed or bounced, so it can't be used to find out who
  is on the list, and it sends at most one confirmation email per address every 10 minutes.
  Across the whole list, at most 300 addresses get a confirmation email in any 24 hours
  (`NEWSLETTER_CONFIRM_DAILY_MAX`): they share the commission emails' sender and quota, so a
  flood of fake sign-ups can't stop payment emails going out. Past that, sign-ups are saved but
  not emailed, and the admin says so.
- **Unsubscribing.** Every issue has an unsubscribe link in its footer and the `List-Unsubscribe`
  and `List-Unsubscribe-Post` headers, so Gmail and Apple Mail show their own Unsubscribe button,
  which works with one press (RFC 8058). Someone who unsubscribes and signs up again has to
  confirm again. An address keeps its token for good, so the unsubscribe link in every email it
  was ever sent keeps working.
- **Writing and sending** (`newsletter-admin.mjs`). In the admin, behind the same Access sign-in:
  https://songaday.studio/commission/admin/newsletter. **New email** takes a subject and the text:
  a blank line between paragraphs, `[words](https://...)` for a link, `**words**` for bold, and
  https addresses become links. Save, look at it as it will arrive, and send a test to yourself
  (to `COMMISSION_NOTIFY_TO`). **Send to the list** shows a confirm step that names how many
  people it goes to. Once it starts, it can't be changed or stopped. The admin also shows how
  many addresses are in each state, has a CSV of the list, and can take an address off by hand
  (for someone who asks by reply).
- **Delivery** (`newsletter-send.mjs`). Pressing Send makes one row per subscribed address, and
  the */5 cron sends 150 of them a run through SES (about 1,800 an hour, at most 10 a second),
  so 2,000 people take a bit over an hour. Someone who unsubscribes before their turn is
  skipped. Throttling and SES outages are tried again on later runs, three tries in all; an
  address SES refuses is marked failed. If SES says the account is paused, the keys are wrong or
  the configuration set doesn't exist, the run stops, nothing loses a try, and the email's page
  in the admin says why it's waiting. If every address failed the same way (the SES sandbox
  refusing a real list, say), fix that, then press **Send again to the ones that failed** on
  the email's page. Two runs that overlap never send the same email twice.
  The issue's web page, `/newsletter/<address>`, goes up when sending starts, and the sign-up
  page lists past issues.
- **Bounces and complaints** (`sns.mjs`, `/newsletter/ses-events`). SES tells an SNS topic, and
  the topic posts to the Worker. Each message's signature is checked against SNS's own
  certificate and the topic must be `NEWSLETTER_SNS_TOPIC_ARN`. A hard bounce makes the address
  `bounced` and a spam complaint makes it `complained`; neither is ever emailed again, even if
  it signs up again. Soft bounces (a full mailbox) change nothing. Keeping bounces and
  complaints low is what keeps SES sending: Amazon reviews an account at a 5% bounce rate or
  0.1% complaint rate.
- **Sending from its own subdomain.** Issues come from `news.songaday.studio`, so if the list
  ever has a bad day with spam filters, mail from songaday.studio itself (commission emails,
  Jonathan's own) isn't affected.

Where things live: the tables are in `commission-migrations/0007_newsletter.sql`; the numbers
(batch size, retries, link lifetimes) in `newsletter-config.mjs`; the email renderer, used for
the email, the preview and the web page, in `newsletter-email.mjs`; the SES client and its
request signing in `ses.mjs` and `aws-sigv4.mjs`. No IP addresses are stored.

### Config and secrets

| Var (`wrangler.jsonc`) | |
| --- | --- |
| `NEWSLETTER_SIGNUPS` | `"open"` takes sign-ups; anything else shows "Sign-ups open soon." |
| `AWS_SES_REGION` | the SES region, `us-east-1` |
| `NEWSLETTER_FROM_EMAIL`, `NEWSLETTER_FROM_NAME` | the sender, on the domain verified in SES (PLACEHOLDER `jonathan@news.songaday.studio`) |
| `NEWSLETTER_SNS_TOPIC_ARN` | the SNS topic for bounces and complaints. Empty means every SNS post is refused. |
| `AWS_SES_CONFIGURATION_SET` | optional; empty sends without one. If set, the IAM policy (setup step 4) must allow its ARN too, or every send is refused. |

| Secret | |
| --- | --- |
| `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY` | an IAM user that can only send email from news.songaday.studio |
| `NEWSLETTER_POSTAL_ADDRESS` | the postal address every issue must carry (CAN-SPAM). A PO box is fine. A secret only so the town stays out of this public repo. Line breaks are kept. Empty means nothing goes to the list, and the admin says why. |

Replies go to `COMMISSION_REPLY_TO` and tests go to `COMMISSION_NOTIFY_TO`, the secrets the
commissions already have.

### Setup (Jonathan, once, in this order)

1. **AWS account.** Sign up at aws.amazon.com if there isn't one (a card is needed; SES has no
   monthly fee). Do everything below in **US East (N. Virginia), us-east-1**.
2. **Verify the sending domain.** SES console, Configuration, Identities, Create identity,
   Domain: `news.songaday.studio`. Leave Easy DKIM on (RSA 2048) and, under Custom MAIL FROM
   domain, use `bounce.news.songaday.studio`. SES then lists DNS records. Add every one in
   Cloudflare DNS for songaday.studio, with the proxy **off** (grey cloud):
   - the three DKIM CNAMEs (`..._domainkey.news`),
   - the MAIL FROM MX (`bounce.news` to `feedback-smtp.us-east-1.amazonses.com`, priority 10)
     and its TXT (`bounce.news`: `v=spf1 include:amazonses.com ~all`),
   - and DMARC for the subdomain: TXT `_dmarc.news` with `v=DMARC1; p=none;` to start (raise to
     `p=quarantine` after a few clean sends).
   Wait until the identity says Verified (minutes to an hour).
3. **Production access.** A new SES account can only send to verified addresses. SES console,
   Account dashboard, Request production access: Mail type Marketing, website
   https://songaday.studio/newsletter, and say it's double opt-in, every email has one-click
   unsubscribe, and bounces and complaints are removed automatically. Approval usually takes a
   day. Until then, verify your own address as an identity to test with.
4. **A sending-only key.** IAM, Users, Create user `songaday-newsletter-ses` (no console access).
   Add an inline policy that allows only `ses:SendEmail` on
   `arn:aws:ses:us-east-1:<account id>:identity/news.songaday.studio` (and, while still in the
   sandbox, on your verified test address's identity too). If you use a configuration set
   (`AWS_SES_CONFIGURATION_SET`, or a default one attached to the identity), add
   `arn:aws:ses:us-east-1:<account id>:configuration-set/<its name>` to the policy's resources
   as well: SES checks `ses:SendEmail` on the configuration set too, and refuses every send
   without it (AccessDeniedException, which stops the sender). Create an access key ("Application
   running outside AWS"), then:
   `npx wrangler secret put AWS_SES_ACCESS_KEY_ID` and
   `npx wrangler secret put AWS_SES_SECRET_ACCESS_KEY`.
5. **Bounces and complaints.** SNS console (us-east-1), Create topic, Standard, named
   `songaday-newsletter-ses`. Copy its ARN into `NEWSLETTER_SNS_TOPIC_ARN` in `wrangler.jsonc`.
   Then in SES, Identities, news.songaday.studio, Notifications, Edit: Bounce and Complaint
   feedback to that topic (leave "Include original email headers" off). Deploy (step 7) before
   the next part: Create subscription on the topic, Protocol HTTPS, endpoint
   `https://songaday.studio/newsletter/ses-events`. The Worker confirms it by itself; the
   subscription should say Confirmed within a minute.
6. **Postal address.** `npx wrangler secret put NEWSLETTER_POSTAL_ADDRESS` (a PO box or a
   virtual mailbox; not your home). It's a secret, not a var, so the town stays out of this
   public repo; every issue's footer still shows it, as the law requires. Check `NEWSLETTER_FROM_EMAIL` is the address you want.
7. **Database and deploy.** `npx wrangler d1 migrations apply songaday-commissions --remote`
   (adds the three newsletter tables), then deploy as usual. A deploy before this is safe:
   /newsletter shows no past issues, and the admin's Newsletter page says to apply it.
8. **Test.** In the admin, Newsletter, New email: write something, Save and send a test to me,
   and check it arrived, isn't in spam, and that Gmail shows "Unsubscribe" beside the sender.
   Then sign up at /newsletter with your own address, confirm it, and send a real issue to that
   list of one.
9. **Open sign-ups.** Set `NEWSLETTER_SIGNUPS` to `"open"` and deploy.
10. **Share picture.** `node share-images.mjs newsletter` draws
    `assets/images/share/newsletter.png`, the card a shared /newsletter link shows; the next
    deploy carries it with the rest of assets/.

### Left for later

Not built: importing an existing list (everyone on this one confirmed their own address), open
and click tracking (deliberately: no tracking pixels), scheduling an issue for later, images in
issues, and stopping an issue once it's started. The */5 cron is the only sender, so a send
can't go faster than 1,800 an hour without raising `NEWSLETTER_BATCH`.

## Donations

Zeffy is the default donation form, including when JavaScript or wallet detection
is unavailable. EIP-6963 announcements from recognized installed wallets switch
the donation area to a crypto option. The Worker uses Cloudflare's country signal:
visitors outside the U.S. get one-time direct USDC support for Jonathan, while
visitors in the U.S. or with an unknown country get the Endaoment link. The
homepage response is private and uncached so the two versions don't get mixed.
Unknown providers
must already expose an authorized account through the passive `eth_accounts`
method. Detection never requests wallet access. The direct USDC form offers Base
and Ethereum, and requests a single transfer for wallet confirmation after the
visitor submits the form. Wallet visitors can choose
"Donate by card or bank" to return to Zeffy for the rest of the page visit. The wallet gate
(`wallet/`) asks installed wallets to announce themselves once, and this check hears the same
announcements; `?crypto=0` keeps Zeffy too.

The homepage footer labels eligible charitable donations as tax-deductible in the U.S.
The direct USDC form says the payment goes to Jonathan and is not tax-deductible.

Zeffy doesn't offer Apple Pay or Google Pay inside embedded forms, and its own page
only shows them below 900px wide in Safari. So phones that can use a wallet see one
link above the form to Zeffy's own page, and nobody else does: on iPhones it carries the
official Apple Pay mark ("Donate with [Apple Pay] on Zeffy's page"); on Android Chrome it
says Google Pay in text.

The donation form's heading is "Join my patron collective" ("patron" links to the
patrons page; the site says "patron" throughout, not "supporter"), with nothing under it
(the first-goal and tax-deductible line came off on 2026-11-25). The monthly ladder
($3,000 first goal, $20,000 the dream) is on the home page under the four section cards, and
again in the story page's Patronage section. Both figures come from
`patronage.mjs`; `tests/patronage.test.mjs` keeps the bio link page's copy in step. The site
shows the goals only, never how much has come in so far: that is on purpose, so don't add a
progress bar or a running total without asking Jonathan.
Shared Studio typography uses `--type-display`, `--type-body`, and `--type-meta` in `studio-chrome.css`;
third-party embeds control their own type.

### The Donate button test

Since 2026-11-24 the Donate buttons try four wordings, to see which gets pressed most: "Donate",
"Be my best friend", "Blood sacrifice" and "Get a tax break". The words are in
`bar/v1/donate-words.js`.

- **Where:** the studio header, the black band on the home and story pages, the footer link,
  the universe bar and the studio header on other sites. The purchase pages (commission,
  business, conference troubadour, store) keep "Donate": "Get a tax break" beside a price would
  read like a promise about the purchase.
- **Who sees what:** a new visitor gets one wording at random and keeps it on every page. On
  songaday.studio the Worker chooses it (`donate-test.mjs`) and keeps it in a `donate_words`
  cookie holding only the letter, for 60 days. On other sites the bar or header keeps it in that
  site's localStorage. `?donate_words=a` (or `b`, `c`, `d`) shows a wording and keeps it.
- **What's counted:** one view per page load and one click per press, with the wording, the
  button and the site. `POST /donate-test/hit` adds each to a daily total (`donate_counts` in
  the commissions database, migration `0005`); no address, cookie or request is kept, and it is
  limited to 60 a minute per visitor (`DONATE_LIMIT`).
- **Results:** `/commission/admin/donate-test` (behind the admin's Access check; `?format=json`
  for the numbers). It says "too early" until a wording has 500 views, then whether its click
  rate differs from Donate's by more than chance.
- **Ending it:** set `RUNNING` to `false` in `donate-words.js` and deploy; every button says
  Donate again and nothing is counted. To keep a winner, make it the only wording, under `a`.
- On a phone a long wording takes two lines in the header (`studio-chrome.css` and its copies).

## Production

The public site is https://songaday.studio. Cloudflare Worker
`songaday-studios` serves the static production build. The `www` hostname
redirects to the main address.

To rebuild and deploy (requires Node.js and authenticated Wrangler; the first deploy after
commissions landed needs setup steps 1 and 2 in "Commissions" first):

```bash
node build-production.mjs
wrangler deploy
```

`build-production.mjs` copies the site into `dist/`, leaving out the videos. Only
`dist/` is uploaded; source and local configuration files are excluded.

The videos (`assets/video/*.mp4`) live in the R2 bucket `songaday-studio-media`, bound to the
Worker as `MEDIA`. Their URLs stay `https://songaday.studio/assets/video/…`: the Worker
answers them from R2 with byte-range (206) responses, which browsers need for seeking
and iOS Safari needs to play video at all. Static assets can't do that; they always
send the whole file. After adding or replacing a video (requires ffmpeg too):

```bash
node upload-media.mjs
```

It re-encodes videos over 25 MiB (the political-satire trailer) to about 1.3 Mbps
first, and keeps that copy in `output/media/`. Browsers cache videos for a day.

## License

Code is MIT, copyright Jonathan Mann. Media and third-party branding are separate
from the code license; see `ASSETS.md`.

## Store

`/store/` is the store's front page. It is built from `store/products.json`, one row
per thing on sale (`store-products.mjs` explains each field and checks the list;
`store.html` is only the page around it). The page opens with one picture per kind of
thing, so everything shows without scrolling (two by two on a phone): today the music on
Bandcamp, a custom song (`/commission`), the MUSCLE posters and the clothing. The
first three link to where they're sold; Clothing has two products (the Songs Hat and
the Songs Shirt, both on Cotton Bureau), so its picture shows the hat, the shirt and
the shirt's hoodie one at a time, and it jumps to a short list of them. The albums
follow underneath.

To add something to the store, add a row to `products` in `store/products.json` with
its kind, name, note, link and picture, then rebuild and deploy. While a kind has one
product, its picture is that product. From its second product on, the picture carries
the kind's name ("Posters", "Clothing"), shows the products' pictures one at a time
(every 2.5 seconds; it holds still for visitors who ask for less motion), and
jumps to a list of them further down the page (above the albums, which always come
last because there are so many); nothing else needs editing. A product can also list
`moreImages` (the shirt lists its hoodie): they take their turns in the top row, and
the list further down shows only its main picture. The first
screen fits four kinds, and the build stops with an explanation if a fifth gets a
product. A product sold on another site (Cotton Bureau, Bandcamp) is only a row. One
sold through the Studio's own poster checkout also needs that checkout to know it:
today `store.mjs` only sells the MUSCLE figures. The 236
MUSCLE photographic posters have their own page, `/store/muscle/` (`store-muscle.html`
and `store-page.js`): the figure, size and frame picker, checkout, and the whole
collection. Both pages share `store.css`, and `build.mjs` gives them the Studio purchase
header/footer. Links from when the picker was the whole store (`/store/?figure=15…`, and
Stripe's `/store/?order=…`) are sent on to `/store/muscle/` by the Worker with their
query intact.

The Music shelf is built from `store/albums.json`, a snapshot of
https://jonathanmann.bandcamp.com/music (`store-albums.mjs`). The "Song A Day: Year N"
albums come first, newest first, labelled by calendar year; the other albums follow in
Bandcamp's order. Singles stay in the snapshot but off the shelf. Bandcamp only sells
on its own pages, so each cover opens that album there. After a new release, save the
Bandcamp music page from a browser and run `node update-albums.mjs <that file>`
(Bandcamp usually answers scripts with a "checking your browser" page, so the script's
own fetch is a convenience that may not work), then rebuild and deploy.

`store/catalog.json` contains public figure names and approved original-color
previews; `store/variants.json` maps verified Gelato products to sizes and frames.
Small is 12 × 16 inches, medium 18 × 24, large 30 × 40. Black/white wooden frames
use Gelato's mounted, ready-to-hang products for small and medium. No matching
30 × 40 frame was returned by the API catalog. The seven available configurations
were individually quoted for a US address. Current launch market: US.

Retail prices are approved: $29/$39/$59 unframed and $69/$99 framed (small/medium),
plus destination-specific shipping and tax. `store.mjs` implements quotes, checkout,
private order status, paid-order fulfillment and reconciliation. Store records are
separate tables in the existing private `COMMISSIONS_DB`; apply migrations before
deployment. The existing `/commission/stripe` endpoint verifies Stripe signatures
and dispatches store sessions by metadata; commission sessions keep their handler.
No browser redirect authorizes printing. Only live, paid, amount-verified sessions
with a successful, unrefunded PaymentIntent can print. Prices/artwork are stored
as immutable per-order snapshots. A timed-out Gelato create is searched by exact
reference and never blindly retried. Every five minutes, cron retries paid work,
reconciles uncertain submissions, and updates tracking. The daily commission job
still runs only at its original time. Store administration is at
`/commission/admin/store`, with the same Access JWT and allowlist checks.

Purchasing is OPEN (`STORE_OPEN=yes`). The existing live commission Stripe key also
serves the store. It has Customers write, Checkout Sessions write, Shipping Rates
write, Payment Intents read, and Charges and Refunds read, alongside its existing
commission permissions. The same signed webhook handles completed and asynchronous
successful Checkout payments. `STORE_STRIPE_SECRET_KEY` remains an optional same-account
override. `GELATO_API_KEY` is a Worker secret.

Checkout uses the account's Dashboard payment methods and automatic Stripe Tax.
The fixed destination is stored on the Stripe Customer before checkout. Stripe Tax
rejects explicit `payment_intent_data.shipping`, so shipping stays on the Customer
and private order snapshot. Tax registrations are managed in the Stripe Dashboard.
The November22 launch check found no registrations configured, and the New York
unpaid checkout showed zero tax. Confirm the account's registrations as applicable.

All708 print files were checked through the production R2 domain
https://prints.songaday.studio. The prior r2.dev development hostname hit429 limits
during the catalog audit. Existing immutable files retain their original contents.

Before a future launch/configuration change, repeat a real quote and unpaid Checkout
probe, inspect the payment page and webhook, and run the store tests. The launch verification used an unpaid
Checkout session. Live customer payments trigger automatic Gelato fulfillment.
First version supports one poster per order, shipping to the US only.

For a `submitting`/`ambiguous` order with no reference match, inspect Gelato manually
before resetting it to `paid`; no match alone does not prove a timeout failed.
For `manual_review`, inspect the payment/refund or duplicate reference before doing
anything. Never reset a row that already has `gelato_id`. Refund/return requests
remain a manual owner process in Stripe/Gelato. The buyer's private status page
shows payment and tracking; customer addresses are not returned by that endpoint.

Approved print files are immutable R2 assets: large uses
`centered-v4-original-color/pdf/NNN.pdf`; small/medium use
`store-original-color-v1/{12x16,18x24}/NNN.pdf`. All are US sizes with 4 mm bleed.
The smaller files scale the approved page uniformly to cover their full bleed,
without decoding, recompressing or recoloring embedded image streams. The frame
border on the page is an illustrative preview. Original TIFFs and preparation
scripts remain in the separate posters project; print binaries stay out of Git.

### Store images and external products

The Songs Hat and the Songs Shirt (tees, hoodies and more) link directly to Cotton
Bureau for style selection and purchase; their official product mockups stay hosted
by Cotton Bureau. Add future external
products as rows in `store/products.json` with the same explicit purchase link, not
the Stripe form. Album covers on the Music shelf load from Bandcamp's image host.

The MUSCLE poster page has Print and In a room thumbnails. `store-preview.mjs` computes
an illustrative studio placement using the earlier room-photo calibration (14 px/in,
center 890,610 on the 2016×1512 image). The browser overlays the exact approved preview
image, without image filters, on Jonathan's original studio photo. Sizes and frame
colors update both thumbnails and the main room view. The frame is 12mm wide in this
preview, matching the selected product specification. Room scale remains approximate.
The backing photo is in the existing private asset bundle; see ASSETS.md.

These room views are our own storefront previews, not Gelato room photographs.
The seven verified Sunshine API drafts expose only default, thumbnail, and flat
front views. Gelato's template-selected mockups require a connected store and saved
template; no room-generation API was established for our current Order API setup.

The earlier all-of-Song-A-Day poster project was recovered in the separate local
`output/poster-concepts/` archive. Finalists are F (continuous grid) and H (18 year
blocks), 40×30 inches, with 300-dpi print assets and historical room mockups. Imagery
currently stops at song 6505 (October 23, 2026), although its anticipated completed
2026 title says 6574. Finish that edition before adding it as a complete poster for sale.


### Monthly patron poster discount

Monthly Zeffy patrons at any positive monthly amount receive 20% off posters,
including framed posters. Shipping stays full price and Stripe calculates tax on
the discounted price. `PATRON_DISCOUNT_PERCENT` in `wrangler.jsonc` controls the
percentage; omit it or set it to 0 to disable the feature. This does not change
Bandcamp or Cotton Bureau codes, the donation form, or the `STORE_OPEN` launch gate.

On `/store/muscle/`, patrons enter the same email they used for their monthly
Zeffy gift and request a verification link. The link lasts 15 minutes, is single
use, and asks for confirmation before signing in (email scanners cannot consume
it with a GET). The site remembers the verified email on that device for 30 days
in a Secure, HttpOnly, host-only cookie. Use “Use a different email” to sign out.
No password or shared coupon is needed. Delivery email must match the verified
email for the discount to apply.

Zeffy remains the source of truth: `patron-discounts.mjs` looks up the verified
email and checks successful online monthly payments for `ZEFFY_CAMPAIGN_ID` on
each status check and quote. This works for existing and new patrons without an
import or webhook configuration. A paid month continues to qualify after
cancellation. Eligibility ends at the earlier of Zeffy's period end and one
calendar month after the successful charge, so an unpaid renewal cannot extend
it. Fully refunded or disputed gifts, one-time gifts and yearly gifts do not
qualify. A verified patron's quote fails visibly if Zeffy cannot be reached,
instead of silently charging the regular price.

The existing `ZEFFY_API_KEY`, `COMMISSION_EMAIL` and sender configuration are used.
Apply migration `0004_patron_discounts.sql` before deploying:

```sh
wrangler d1 migrations apply songaday-commissions --remote
```

Private D1 records contain expiring verification links and sessions, with emails
and token hashes (never raw tokens), plus hashed rate-limit keys. There is no
public donor email list. Rate limits apply by visitor IP and by email. Expired
records are deleted by the existing five-minute scheduled job. The separate
monthly-total page still keeps no donor details. Orders snapshot regular price,
discount and verified email hash; Stripe receives the final poster price and
full shipping. Payment verification checks that exact net price before fulfillment.
No Stripe coupon API permission is required.

Suggested Zeffy thank-you copy once poster purchasing is open:
“For posters, use the same email you used to become a patron. Verify it with the
link we email you, and your 20% patron discount will apply at checkout. No code
needed!”
