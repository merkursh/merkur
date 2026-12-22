---
paths:
  - "apps/site/blog/**"
  - "apps/site/src/blog/**"
  - "apps/site/src/vite/blog*"
  - "apps/site/fixtures/blog/**"
  - "tests/e2e/site-blog.e2e.ts"
---

# The site's blog

The site's own rules (`site.md`) hold here too.

`/blog`, `/blog/<slug>`, `/blog/authorship` and `/blog/feed.xml`, built by `blogPages()`
(`src/vite/blog-pages.ts`) from `apps/site/blog/`. With no post there, the build has no
blog: no route, no header link, nothing started.

- **Every word is the owner's.** The site promises it (`/blog/authorship`). Never write,
  rewrite, correct or translate `apps/site/blog/**/*.mdx`; the PreToolUse hook denies it
  (`scripts/agent-hooks/guards/authored-prose.ts`). Say what you would change. A post's
  figures and cover are code, and yours. `apps/site/fixtures/blog` holds the e2e harness's
  two posts (`MERKUR_SITE_BLOG_FIXTURES=1`, set by `build:site:e2e`): `every-block`, with
  every block and three figures, and `typing-ahead`, with no figure, so a post has a
  neighbour and the index a row. They never ship, their words are the harness's, and the
  specs hold nothing a published post says.
- **A post** is `blog/posts/<slug>/post.mdx`: front matter (`title`, `accent`, `dek`,
  `summary`, `date`, `topic`, `draft`), Markdown, and the blocks of
  `src/blog/templates/blocks.tsx` (`Figure`, `Tangent`, `TradeOffs`, `Swatch`, `Colophon`,
  `EndMatter`, `Glyph`). A footnote becomes a margin note; a fenced block names
  `file=<name>` and may `mark=<line>`. `blog-remark.ts` numbers figures, addresses
  sections and counts the words. Templates run at build time only.
- **A figure** is `posts/<slug>/figures/<name>.tsx`, one default-exported Solid component
  with no props, named by `<Figure island="<name>">`. The build renders it into the page
  as a still (`inert`); `src/blog/page.ts` fetches its module when it nears the viewport
  and `mount.ts` renders the same component in its place. So:
  - Its first frame is its still: no `Math.random`, clock or media query before
    `onSettled`. The e2e spec compares the two and counts layout shift.
  - It runs on the server too. Touch the browser only in handlers and `onSettled`; a
    cleanup must be safe where nothing was started. What `onSettled` starts it stops by
    returning a function: `onCleanup` inside it halts every figure on the page under the
    dev server, and a build does not say so. Open the post on the dev server after a change.
  - No `style` prop (the CSP refuses the attribute): state is a class or `data-*`. An
    `<input>`'s first value is a literal attribute.
  - It moves only while on screen (`kit/on-screen.ts`) and asks for no frames at rest.
  - Its arithmetic lives in `<name>.model.ts`, pure and tested; a number its caption
    states is the model's.
  - What figures share is `src/blog/kit/`. Nothing of the blog imports `motion`, `motion/`
    or `gfx/`: a shared module becomes a chunk the landing page would fetch.
- **What moves is the home page's Motion, and the home page's code where it fits.**
  `src/motion.ts`, which every page fetches after `load`, re-exports `animate`,
  `animateMini`, `spring` and `unfold` for the blog; a new name there must be one the home
  page already uses. The blog imports it dynamically and **by name**
  (`const { animate } = await import(…)`): taken whole, the bundler builds an object of
  the module's exports and the home page's entry script grows. `test:e2e:site` fails on a
  script the home page did not fetch before. So:
  - A block that rises as it is reached carries `data-reveal`; `motion/reveal.ts` finds it
    on every page. A tangent opens through `motion/unfold.ts`, as a question does.
  - A figure is mounted once Motion has resolved, so it calls `kit/motion.ts`'s `flash`,
    `arrive`, `places` and `settle` directly. A state change (a row sent, a line pushed
    down, a status replaced) is one of those, not a CSS transition.
  - `src/blog/page.ts` is the one script a blog page adds; after `load` it fetches
    `moves.ts` (the contents' marker, the tangents, a press).
  - The rules of "What moves" in `site.md` hold: `animateMini` for what a figure plays unprompted,
    `animate` for a spring the reader causes.
  - A module fetched later must not preload a stylesheet (`src/vite/no-sheet-preload.ts`):
    every sheet is inlined and the CSP refuses a linked one.
- After several edits to `vite.config.ts` the dev server can answer 504 for its own
  pre-bundled `motion` and the blog's script stops silently; restart it.
- **Solid 2 here** compiles with Babel (`blogSolid`). `render()` listens on the element it
  is given, so a figure is rendered in place, never moved. `Dynamic` marks its element for
  hydration, so every tag MDX asks for is a written-out component.
- **Nothing of the blog is in another page.** Blog markup sets no UnoCSS utility (the build
  refuses one), Literata is declared in `blog.css`, and the e2e spec fails on a blog asset
  requested by the landing page. The faces are cut from the build that has the fixtures.
