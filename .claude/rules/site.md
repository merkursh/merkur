---
paths:
  - "apps/site/**"
  - "tests/e2e/site.e2e.ts"
  - "tests/e2e/start-site.ts"
  - "infra/site-edge.tf"
  - "playwright.site.config.mjs"
  - "scripts/compress-site.ts"
  - ".github/workflows/deploy-site.yml"
---

# Website (`apps/site`, merkur.sh)

Static pages built by Vite (`appType: 'mpa'`) and served by their own compiled static
server (`apps/site/server`), on a different origin from the app (`app.merkur.sh`). No
Effect, no WASM, no WebGPU. Solid is in two places only, both the blog's: it renders the
blog's pages to strings at build time, and it draws a post's figures once they wake (rule
`site-blog`). `docs/releases.md` ("Website") covers the image, the deploy workflow and the CDN.

## The page is its markup

- Every state a visitor can see is in the HTML. CSS under `@media (scripting: enabled)`
  picks one by attribute (`data-s`, `data-sec`); script only flips the attribute. The page
  must read whole with script off: `site.e2e.ts` loads it that way.
- The CSP is `script-src 'self'` and `style-src` by hash: no inline `<script>` (the JSON-LD
  data block is the one exemption, in `pageStyleHashes`) and no `style=""` attribute.
  Script may set `element.style` and run WAAPI. The one page with another policy is `/pay`,
  the checkout page Paddle sends a checkout to (`CHECKOUT_ROUTE`): its policy
  (`checkoutContentSecurityPolicy`) admits Paddle.js, its inline styles and its checkout frame,
  and it is in no sitemap, `llms.txt` or speculation rule. No other page loads a third party's
  code.
- Numbers and sourced facts are never typed into a page: `[[name.key]]` is filled by
  `pageFacts` (`src/vite/page-facts.ts`) and `[[fig:…]]` by `figures`, and the build stops
  on a name with nothing behind it. The legal pages embed the app's own
  `apps/web/public/legal/*.html`; edit the text there.
- A screen that shows the product working plays at the speed the product has. The delay
  from a key, from Enter's line break and from what a command writes to its frame comes
  from `latency.ts`, which reads the three measured grids in `content/latency-model.ts`
  (a release, round trips against loss; each cell a measured row, held by
  `bun run check:figures`). Rows a command writes in one go are one write in
  `sim-script.ts` and land in one frame. Never write a latency, a jitter or a loss
  penalty into a screen, never stagger rows by hand, and never show a link outside the
  grids: measure the link first.
- `src/parts/{header,footer}.html` are shared by every page through `[[part.*]]`.
- A class name that is also a UnoCSS utility (`field`, `w92`, `c-blue`) silently takes the
  utility's rules. Name classes so they cannot collide.
- `main.ts` carries the sheet every page shares (`styles/base.css`); a page links its own
  (`styles/site.css`, `src/blog/blog.css`) as the **first thing in `<body>`**. A page's rule
  that weighs what a shared one does (`:where(.doc-body) a`, `.noai` over `.liq`) holds
  only while it comes later. The build sets both sheets in the head in the order the page
  names them, script first; the dev server injects `main.ts`'s sheet at the end of the
  head, so only a link in the body follows it there. Check a style change on both.
- A character Geist has no glyph for (an arrow, a prompt mark) is set alone in
  `<span class="tg">`; the build names any other.
- The first paint's faces, Geist and both Instrument Serif cuts, are `font-display:
  optional`, so a page preloads each one it sets: a face that misses the first frame is
  never swapped in, and nothing shifts. The stylesheet declares the mono faces under
  `@media (scripting: none)` only; with script, `main.ts` reads those rules after the first
  paint, fetches each face and adds it through the `FontFace` API (a stylesheet's request
  never takes over a preload from script). Module scripts are fetched at low priority
  (`lowPriorityScripts`), so no request chains off the page.
- Text reads at 4.5:1 or better on the ground it sits on, a mock screen's included: the
  audit checks text under `aria-hidden` too. Quicksilver's `--faint` falls to 4.4:1 on a
  terminal's ground, so no text is set in it; the small print is `--note` (`base.css`), and a terminal's dim
  ink is the palette's overlay 2. A control at rest is quieter by colour, never by
  `opacity`, which takes its text under the ratio.

## Controls

The app's interaction contract holds here too (`premium-ui` skill, `INTERACTION.md`);
`bun run check:ui` fails on the mechanical breaches.

- A `:hover` rule in hand-written CSS sits inside `@media (hover: hover) and (pointer:
  fine)`, or a tap leaves it stuck on a phone; nothing is reachable only by hover.
- A field's text is 16 px or larger on a coarse pointer, or Safari zooms the page.
- A control's boundary (a field, a toggle track) reads at 3:1 against its ground; a button
  is found by its label.
- Every target is 44 px on a coarse pointer.
- A tab set (the security section's) or any other composite widget is one Tab stop: arrows
  move the selection, Home and End jump to its ends.
- Every animation a script starts has a reduced-motion path that lands on the end state at
  once (`reducedMotion` in `motion/clock.ts`); a stylesheet animation sits under
  `@media (prefers-reduced-motion: no-preference)`.

## What moves

- `main.ts` is the only script before `load`. After the first paint it loads `motion.ts`,
  which loads `gfx/client.ts` unless the reader asked for reduced motion.
- Every animation script starts is Motion (`motion`); timers (`motion/clock.ts`:
  `onScreen`, `createAgenda`) only say when. Which `animate` matters, because the page runs
  no `requestAnimationFrame` loop at rest and the e2e spec counts them:
  - `animateMini` for anything that repeats or plays unprompted (loops, pills, colour
    flashes, the pane clock). It hands the browser a whole WAAPI animation; write
    `transform` as a string and no script runs while it plays.
  - `animate` (the hybrid one) only for springs a visitor causes: a question opening, a
    card under the pointer, a section arriving. It drives independent transforms (`y`,
    `rotateX`, `scale`), colours and plain numbers from its own frame loop, which ends
    when the spring settles.
  - `scroll()` takes a callback, never an animation: an animation handed to it is sampled
    on every frame in a browser without scroll timelines (Gecko).
- Starting forces no layout. `main.ts` switches the mono faces on just before `motion.ts`
  loads, so a box read in the same task lays the whole page out. `startMotion` and
  `startGraphics` run from `afterLayout` (`motion/clock.ts`); a check for what lies below
  the fold, or a style read before a write, goes through `firstLook`; a size that follows
  the layout comes from a `ResizeObserver`, never a read on `resize`.
- Three things stay in the stylesheet: a page's arrival, which plays at first paint before
  any script has loaded (the hero's parts on the home page, the whole `<main>` elsewhere),
  the passage between pages, and hover and focus transitions on links and buttons, which
  must work with script off.
- An arrival starts from `opacity: 0.01`, never `0`. Chrome counts text as painted only
  once its opacity is above zero, and a fade the compositor runs repaints nothing until
  it ends, so a headline rising from 0 is reported as the largest paint when its
  animation finishes. `test:e2e:site` holds the headline to the first frame.
- **Between pages** (`base.css`) is a cross-document view transition, opted into by
  `@view-transition` in the shared sheet: the page left dissolves over the one arriving, the
  header (`site-header`) stays, and a post's title travels between the blog's index and the
  post (`post-<slug>`, a `<style>` `blogDocument` writes). Chromium and WebKit run it;
  Gecko has no cross-document view transition, so there the old page is cut and the new one
  only arrives.
  - A `view-transition-name` used twice in a page makes the browser skip the whole
    transition. `test:e2e:site` checks every page; name by slug, never by class alone.
  - The transition takes input while it plays: keep it under a third of a second.
  - It cannot be seen on the dev server, which sets the shared sheet by script after the
    page is shown. Use the build: `bun run build:site:e2e`, then
    `PW_SITE_PORT=<port> bun --no-env-file run tests/e2e/start-site.ts`. WebKit refuses
    that server over plain HTTP (the CSP upgrades requests), so serve `dist` without the
    header to look at Safari's engine.
- One module worker (`gfx/worker.ts`) owns every WebGL context through `OffscreenCanvas`
  and the only frame loop, which stops when nothing it draws is on screen. Each picture is
  a still in the markup until the worker has drawn into its canvas.
- The 404 page's sky is one line (`gfx/retrograde-orbit.ts`) read twice: the build draws
  the stars, the dotted line and the orb held at the top of its loop as `[[retrograde.*]]`,
  the line's paths in unit boxes the stylesheet stretches, and the worker draws the orb's
  trip over them from the boxes' measured place (`gfx/retrograde.ts`). Its first frame is
  the still. In a stretched drawing a filter on a path is measured in stretched units (set
  it on the `<svg>`), and Gecko stretches the cap of a zero-length stroke (place a point
  by percentage in a drawing with no `viewBox`).

## Analytics

The site runs nothing that measures the visitor: no script, no attribute, no beacon, nothing
read from or stored on the device. A Cloudflare Worker in front of it (`edge/`, deployed by
`infra/site-edge.tf`) counts from the requests alone and reports to Rybbit after the answer
has gone (`edge/count.ts` says exactly what is counted and sent):

- A page view: a navigation the site answered with a page, or a 304. Not a prefetch, a
  missing page, an asset, or a page rendered ahead of another site's link.
- A link out: a call to action is a link to `/go/<target>?from=<where>`, which the site
  answers with a 302 (`goTargets` in `server/site-server.ts`) and the Worker counts as the
  event `go_<target>` with `from`. A new call to action that leaves the site goes through
  `/go/`; a new target is added to `goTargets`. `from` names the section, in lower-case
  words joined by `-`, never anything about the visitor.
- What happens in the page (a tab, a question, a copy button, a link to a section) is not
  counted.

| Target | Leads to | `from` |
| --- | --- | --- |
| `app` | The app | `hero`, `closing`, `security`, `plan-trial`, `plan-pro`, `plan-ultra`, `addon-mini`, `sign-in`, `not-found` |
| `waitlist-ultra`, `waitlist-mini` | The app at `/?waitlist=<room>`: the account joins that waitlist once signed in | `plan-ultra`, `addon-mini` |
| `github` | The repository | `source`, `footer`, `blog-footer` |
| `issues` | The repository's issues | `contact` |

The one request a page makes of its own is the pricing section's (`offer.ts`): where
Paddle bills this visitor, so its prices read in that currency, and how much box room is on
sale, so a plan the hosts have no room for reads as sold out. The app server forwards the
address to Paddle's pricing preview and keeps nothing, and the privacy policy says so. It is
not a count, and nothing else may ride on it. Beyond it, a page posts only what a visitor
types and sends: the waitlist forms in the dialogs a sold-out room's button opens
(`waitlist.ts`, fetched only once the offer says sold out), an address and then the code
mailed to it, as urlencoded posts by script (the CSP's `form-action` stays `'none'`). Each
dialog also links to an account in place of the code (`/go/waitlist-<room>`): under the form
for Ultra, as a trial, and first for a Mini box, which only an account on Pro or Ultra buys.

The app server reports the rest of the funnel to the same Rybbit site (sign-up, checkout,
purchase, a machine and a box linked) and each account's plan
(`apps/server/src/services/rybbit-reporter.ts`).

## After a change

| Changed | Run |
| --- | --- |
| Any copy or markup | `bun run --cwd apps/site build`, `bun run --cwd apps/site subset-fonts`, build again: the faces are cut to the characters the pages use, and the build fails on one that is missing. Build with `MERKUR_SITE_BLOG_FIXTURES=1` for the cut, so it holds the harness's pages too |
| An icon path or a liquid word | `bun run --cwd apps/site render-marks` (the blog's icon is `src/blog/noai-icon.ts`) |
| A shader, or the boxes or planet layout | build, `bun run --cwd apps/site render-stills`, build |
| The first screen | `bun run --cwd apps/site render-og` |
| Anything | `bun run test:e2e:site`, in CI; locally only when the owner asks |

The server compiles `MERKUR_SITE_API_ORIGIN` in, because its CSP must name the origin the
checkout page reads Paddle.js's token from; the pages and the server read it through the same `site-environment.ts`.
The site answers a `www.` host with a 308 to the bare host. It serves no installer: the page
prints the app's (`[[app.origin]]/install`), so the unsigned site is never in a daemon's install path. It also answers `/speculation-rules.json`, which every document names in
its `Speculation-Rules` header: the manifest's routes, each to be rendered ahead once a
visitor presses a link to it (`conservative`; `speculationRules` in
`server/site-server.ts`). Only Chromium reads the header. A route is the only thing
rendered ahead, never a `/go/` link. The edge counts a page rendered ahead of this site's
own link as visited, which a press all but always becomes; a hover would not, so the rules
never render on one. A browser under automation refuses to render ahead, so
`test:e2e:site` holds the rules and the attempt, not the render.
The pricing section's figures are page facts read from `packages/shared/src/api-schema.ts`
(`readPlanFacts`), the table the server enforces plans with.

It deploys from `main` by itself, once the CI run of a push ends green, unsigned and
separately from a release tag: a pushed site change goes live without another step.
`gh workflow run deploy-site.yml --ref main` deploys the newest commit again.
