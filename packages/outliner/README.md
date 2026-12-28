# Outliner

A **TypeScript port of [Concord](https://github.com/scripting/concord)** — a keyboard-driven
outliner (the editor at the core of Little Outliner and Fargo) whose native file format is
[OPML](http://opml.org/).

> Concord is a JavaScript outliner written by Kyle Shank in 2013, maintained by Dave Winer
> since, GPL-licensed.

All credit for the original outliner goes to Kyle Shank and Dave Winer; this project is a
dependency-modernizing port of their work. This port keeps Concord's behavior but replaces
its dependencies:

| Original | Outliner |
| --- | --- |
| jQuery 1.9.1 | none — native DOM + a small `dom.ts` helper layer |
| Bootstrap | none — the demo uses plain CSS |
| Font Awesome | inline SVG icons, applied as CSS masks (`src/icons.ts`) |
| `$.fn.concord` plugin, `op`/`editor`/`script` objects | a typed `Outliner` class with a clean method API |
| loose JS | strict TypeScript, Vite build |

GPL-3.0, same as the upstream project. See `LICENSE.txt`.

## Run it

This package lives in a pnpm workspace; run `pnpm install` once at the repo root, then
run these from `packages/outliner/` (or from the root with
`pnpm --filter @andrewshell/outliner <script>`):

```bash
pnpm dev        # demo dev server at http://localhost:5174
pnpm build      # build the library into dist/ (ESM + global + types + css)
pnpm preview    # build the demo and serve it over http
pnpm typecheck  # tsc --noEmit
pnpm test       # run the Vitest suite (jsdom)
pnpm test:watch # Vitest watch mode
pnpm test:e2e   # run the Playwright suite (chromium; installs once)
```

## Tests

Two tiers:

- **Unit/integration — Vitest + jsdom** (`test/`, `pnpm test`): the structural,
  browser-independent logic where the risk lives — OPML round-trip, the structural
  operations (insert / reorg / promote / demote / expand-collapse / delete), `undo`,
  the `insertText` multi-line parser, attributes (including that `data-opml` survives
  `cloneNode`), `getKeystroke` command mapping, and — since caret ownership became
  push-based — **caret ownership and the whole keydown command switch**.
- **E2E — Playwright + Chromium** (`e2e/`, `pnpm test:e2e`): the browser-only
  behaviors jsdom can't — real editing (type / Return / Tab), `execCommand`
  formatting, readonly, real pointer input, and the **Concord compat drop-in**
  (jQuery `$().concord()` plugin + `op*` globals, via a self-contained fixture).
  Requires `pnpm exec playwright install chromium` once.

Two title-row tests exist in **both** tiers on purpose. They turn on focus being
lost with no `blur` ever firing, which jsdom can only *stage* (by suppressing the
event) where Chromium genuinely never fires it. Keeping both means a divergence
between the two shows up as a failing test rather than as a bug.

The dividing line moved once already, and it's worth knowing why. Focus behavior
used to be untestable below the browser: the old code decided which outline was
active by scanning for visible roots via `offsetParent`, and jsdom always reports
that as `null`. Keystroke dispatch therefore did *nothing at all* under Vitest, and
every focus bug had to be caught in Playwright. Deriving ownership from real
`focusin`/`focusout` events instead — which jsdom does implement — moved that whole
surface down a tier. See `docs/adr/0001`.

CI (`.github/workflows/ci.yml`) runs both (lint, typecheck, unit tests, build in one
job; the Playwright suite in another). The `pre-push` hook runs the fast unit suite;
E2E is left to CI.

## Distribution

`pnpm build` produces a library in `dist/`, in two formats plus types and CSS:

| File | Format | Use |
| --- | --- | --- |
| `dist/outliner.js` | **ESM** (the default) | `import` from bundlers / modern apps |
| `dist/outliner.global.js` | **IIFE global** | plain `<script>` drop-in — exposes `window.Outliner` |
| `dist/outliner.compat.global.js` | **IIFE, legacy globals** | migrating an old Concord app — see below |
| `dist/outliner.css` | stylesheet | `<link>` it alongside either build |
| `dist/*.d.ts` | TypeScript types | editor/tooling support |

> **Publish with pnpm, not npm.** In the repo, `exports` points at `src/` so other
> workspace packages (the desktop app) compile the library from source and get HMR.
> `publishConfig.exports` rewrites those entries to `dist/` in the tarball — but that
> rewrite is a pnpm feature, applied by `pnpm publish` / `pnpm pack` only. Running
> `npm publish` here would ship a package whose `exports` point at `src/`.

### Install

```bash
npm install @andrewshell/outliner
```

```ts
import { createOutliner } from '@andrewshell/outliner'
import '@andrewshell/outliner/styles.css'
```

Published to npm, so it's also on the CDNs that mirror npm — no build step:

```
https://cdn.jsdelivr.net/npm/@andrewshell/outliner/dist/outliner.global.js
https://unpkg.com/@andrewshell/outliner/dist/outliner.global.js
https://esm.sh/@andrewshell/outliner                                  # ESM in the browser
```

ESM is the modern default. The global build is the opt-in, no-build-tool option —
the way classic Concord was included on a page. It exposes a single namespaced
global rather than dozens of loose functions:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@andrewshell/outliner/dist/outliner.css" />
<script src="https://cdn.jsdelivr.net/npm/@andrewshell/outliner/dist/outliner.global.js"></script>
<div id="outliner"></div>
<script>
  const o = Outliner.createOutliner(document.getElementById('outliner'), {
    prefs: { typeIcons: Outliner.appTypeIcons },
  })
  o.loadOpml(Outliner.EMPTY_OPML)
  o.expand()
</script>
```

(Everything exported from `src/index.ts` — `createOutliner`, the `Outliner` class,
`EMPTY_OPML`, the direction constants, `appTypeIcons`, etc. — is a property of the
`Outliner` global.)

Migrating an old Concord app? See [Migrating from old Concord](#migrating-from-old-concord).

## Using the library

```ts
import { createOutliner, appTypeIcons, UP, DOWN, LEFT, RIGHT } from './src'
import './src/styles.css'

const outliner = createOutliner(document.getElementById('outliner')!, {
  prefs: {
    outlineFont: 'Georgia, serif',
    outlineFontSize: 17,
    outlineLineHeight: 24,
    renderMode: true,
    typeIcons: appTypeIcons,
  },
  callbacks: {
    opInsert: (node) => node.attributes.setOne('created', new Date().toUTCString()),
    // fires only when a headline actually expands, never on a redundant
    // expand of something already open (or of a headline with no subs)
    opExpand: (node) => { /* e.g. lazy-load an include node */ },
  },
})

outliner.loadOpml(opmlString)          // OPML -> outline
outliner.expand(); outliner.collapse()
outliner.expandToLevel(2)               // collapse everything, then reveal down to level 2
outliner.reorg(RIGHT)                   // demote the cursor headline
outliner.promote(); outliner.demote()
outliner.bold(); outliner.italic(); outliner.link('https://example.com')
outliner.toggleComment()
outliner.undo()
const opml = outliner.toOpml()          // outline -> OPML

// hoist ("zoom in" on a subtree, like MORE's Hoist/De-Hoist):
outliner.hoist()                        // focus the view on the cursor headline
outliner.isHoisted(); outliner.hoistDepth()
outliner.deHoist()                      // pop one level
outliner.deHoistAll()                   // back to the real root

// find / find-again (like Drummer's Find.../Find again):
outliner.find('budget')                 // case-insensitive, wraps by default
outliner.find('Budget', { matchCase: true, wrap: false })
outliner.findAgain()                    // repeat the last search from the cursor

// per-headline via the cursor handle (classic Concord attribute names):
outliner.cursor.attributes.setOne('type', 'rss')
outliner.cursor.getLineText()
```

The full command set the original example apps exercised is present:
expand/collapse (all-levels/everything/to-a-level), hoist/de-hoist,
move up/down/left/right, promote/demote,
insert/insertText/insertImage, bold/italic/strikethrough/link, comments,
render-mode toggle, undo, cut/copy/paste, OPML import/export, attributes, headers,
title, find/find-again, `visitAll`/`visitToSummit`, and remote `open`/`save`
(now `fetch`-based).

### Untrusted outlines

Headline text is treated as untrusted, however it arrives: `loadOpml()`,
`open()`, `insertXml()`, `insert()`, `insertText()`, `setLineText()`, a paste, or
the title row. With render mode on (the default) this inline markup is rendered:

| Tag | Attributes | URLs |
| --- | --- | --- |
| `b` `strong` `i` `em` `strike` `del` | none | |
| `a` | `href` `target` `rel` `class` `title` | relative, `http:`, `https:`, `mailto:`, `tel:`, `sms:`, `ftp:` |
| `img` | `src` `alt` `width` `height` `border` `align` `hspace` `vspace` `class` `title` | relative, `http:`, `https:`, `blob:`, `data:` for PNG, JPEG, GIF, WebP, AVIF and BMP |

A tag with anything else on it stays in the headline as visible text. It is not
stripped down to the allowed parts, because the outline is saved from what is on
screen, and anything stripped would be missing from the saved file. For the same
reason, a tag is also shown as text if rendering it would lose something, such as
a repeated attribute or a `"` inside an attribute value. A `class` that starts with one of
the outliner's own class names (`concord-node`, `selected`), in any case, is refused too.

Clicking a link opens it only if its URL is one the table allows, in a new tab
that has no `window.opener`. `link()` ignores any other URL, and `insertImage()`
inserts the markup as text. The rules live in `src/markup.ts`.

Two features run code on purpose. Do not expose them to outlines you do not trust:

- **`rawHtml`**, the last argument of `loadOpml()` and `insert()`, is for trusted
  HTML only. It assigns headline text to `innerHTML` as is, so any script in it
  runs with your page's privileges. Use it only for HTML your app wrote itself.
- **`runSelection()`** passes the cursor headline to `eval()`. It is a Concord
  feature and it is **bound to Cmd-/ and Ctrl-/ by default**. If your users open
  outlines from other people, turn the key off:

  ```ts
  outliner.setCallbacks({
    opKeystroke: (event) => {
      if (event.keystroke === 'run-selection') event.captured = true
    },
  })
  ```

### Expanding and collapsing

`expand()`/`collapse()` act on the cursor headline. The bulk forms act on more
at once: `expandAllSubs()` opens the cursor headline and everything under it,
`expandEverything()`/`collapseEverything()` the whole view, and
`expandToLevel(n)` collapses everything and then reveals down through level `n`
(1-based, counted from whatever is currently at the top of the view — see
Hoisting).

**All of them mark the document changed**, because expansion state is part of
the saved document: `toOpml()` writes it as `<head><expansionState>` and
`loadOpml()` restores it, so collapsing an outline down to its headings is an
edit to the file, not just to the screen. Without that, a deliberate reshaping
of a large outline could be lost on quit with no offer to save it.

**And only when they actually change something.** An `expandEverything()` on an
already fully-expanded outline, or an `expandToLevel(2)` on an outline already
at level 2, leaves the saved bytes identical and does *not* mark the document
changed. This is the same standard `expand()` is held to — it returns early on
a headline that isn't collapsed, and the `opExpand` callback and the changed
flag both stay behind that guard, so each means "this really happened".

`collapse()` is the deliberate exception: it marks unconditionally, because
collapsing an already-collapsed headline is not a no-op — it also closes any
descendants that were still expanded, which the user cannot see precisely
because this headline is closed over them.

### Hoisting

`hoist()` focuses the view on the cursor headline, so its subs become the top
level — like zooming into a subtree. `deHoist()` pops one level; `deHoistAll()`
returns to the real root. Hoists nest, so this is a stack (`hoistDepth()` tells
you how deep). `hoist()` returns `false` when there's no cursor, or the cursor
has no subs to hoist into; `deHoist()`/`deHoistAll()` return `false` when not
currently hoisted.

Hoisting is purely a view operation on the live DOM (the displaced part of the
tree is stashed as detached elements, not round-tripped through OPML), so
in-place edits made while hoisted — and the collapsed/expanded state and
cursor position of the parts you can currently see — are preserved exactly
when you de-hoist. Critically, **`toOpml()`, `toText()`, `getTitle()`, and
`getHeaders()` always reflect the complete document, regardless of hoist
state** — a `save()` made while hoisted writes out the whole outline, not just
the hoisted subtree. The rule is that *serializers reflect the whole document,
view operations act on the hoisted view*; `find()` is the deliberate exception
in the other direction (see Finding below). `expandToLevel()` also nests
correctly: it always operates on
whatever's currently at the top of the view (the real root, or the hoisted
node), the same as `expand()`/`collapse()` do. Toggling render mode keeps the
hoist and the cursor where they are. If the user is typing in a headline, it keeps the
caret or selection there too.

Deleting the last headline in a hoisted view leaves an empty one in its place, as it
does at the real root. The rest of the document is not affected.

### Loading

`loadOpml(opml)` replaces the outline and returns `true`. If `opml` is not well-formed
XML, or is something else than an outline, such as a web page or a feed, it returns
`false` and changes nothing: the outline, its undo step, its unsaved changes and an
open title-row edit all stay. Check the result before you treat a file as open.
Otherwise the next save writes the old outline over the new file.
`insertXml()` follows the same rule.

An outline is any file whose root is `<opml>`, whatever is missing in it. Without
`<opml>`, a `<body>` is enough if it holds headlines or is empty.

`await outliner.open(id, url)` posts `id` to your server (as `url` if it is an `http`
address) and loads the answer. It resolves to `false`, and leaves the outline alone,
if the request fails, the status is not 2xx, or the answer is not an outline. To empty
the outline, call `wipe()`.

### Saving

`await outliner.save(id, url)` posts the document to your server as form fields
`id` and `opml`, if it has unsaved changes. It never moves the caret, so it is
safe to call from an autosave timer. `hasChanged()` turns `false` only when the
server answers with a 2xx status and nothing was edited while the request was
out. After any other status the document still counts as unsaved, and `save()`
returns the server's JSON answer so you can read the error in it. A request that
gets no answer rejects.

### Mouse buttons

Pressing any mouse button on a headline's text puts the caret there, and typing goes
into that headline. The right button is different if you set `prefs.contextMenu`: it
selects the headline and opens your menu, and typing then replaces the headline.

### Undo

There is one undo step, and it is its own redo: a second `undo()` puts the edit back.

`undo()` restores the whole document, and with it the view the edit was made in: the
hoist, the mode and the caret. If you edit a headline, hoist, and then undo, the
outline de-hoists to show the edit undone. If you edit inside a hoist, de-hoist, and
then undo, the outline hoists again. `undo()` marks the document changed only if it
changes something that `toOpml()` saves. `loadOpml()` clears the undo step, so an
undo cannot bring back headlines from the document that was open before.

### Head data

An OPML document's `<head>` — title plus whatever else was written there — is
one store: `getHeaders()`/`setHeaders()` read and write the same map
`getTitle()`/`setTitle()` are accessors over, so `title` is just another key
in it. There's no separate title field to fall out of sync with the map (that
used to be possible: `setHeaders({ title: ... })` could silently lose to a
`state.title` field `getHeaders()` always read from instead).

```ts
outliner.setTitle('Weekly Notes')       // same store as...
outliner.setHeaders({ owner: 'andrew' }) // ...this
outliner.getHeaders() // { title: 'Weekly Notes', owner: 'andrew' }
```

`setHeaders()` **merges** into the existing map (`Object.assign` semantics):
every key you pass overwrites the current value, and every key you don't
mention is left alone. This is deliberate — patching in one custom field
must not silently wipe out the title or any other field you didn't mention.
If you want replace-all semantics instead, spread a `getHeaders()` snapshot
together with your changes and pass that.

**Computed vs. authored.** `dateModified`, `expansionState`, and
`lastCursor` are generated fresh by `toOpml()` on every call — they're
implementation detail (a save timestamp, which nodes are expanded, where the
cursor was), not something a user authors. The full, extensible list lives
in one place, `COMPUTED_HEAD_FIELDS` (`src/constants.ts`). They're still
*consumed* on load — `expansionState` restores which headlines are expanded,
`lastCursor` restores the cursor position — but `loadOpml()` never copies
them into the authored map, so `getHeaders()` never reports them, including
after a save → load round trip. `setHeaders()` silently ignores an attempt
to set one of these names, for the same reason. Any other field, known or
not, round-trips through `<head>` untouched.

**Namespaces.** `toOpml()` writes back the `xmlns` declarations that a file had on
`<opml>`, `<head>`, `<body>`, headlines and `<head>` fields. A headline with
prefixed attributes keeps their namespaces when you move it, or paste it into
another document. You can also set a prefixed name yourself, with
`attributes.setOne('x:foo', ...)` or `setHeaders()`. It takes the declaration that
the document has for that prefix. If the document has none, `toOpml()` declares the
prefix with a placeholder, `urn:undeclared-prefix:x`, so that the file still opens.
To set the real namespace, set an `xmlns:x` attribute on the same headline. In a
name that XML does not allow, such as `my note`, each character that is not allowed
is saved as `_`.

**Content the outliner does not understand.** Other programs may put more in a file
than the outliner uses. `toOpml()` writes it back: attributes on `<opml>`, `<head>`,
`<body>` and `<head>` fields, elements inside a `<head>` field, a field that is there
twice, elements and text beside or inside headlines, comments, and processing
instructions. What is inside a headline goes with it when you move, copy or undo it.
What is directly in `<body>` stays with the document, even after `wipe()`.

It stays where it was, counted from the start of the headline or element that holds
it. If you add or remove headlines before it, it can end up beside a different one. A
file saved with `version="1.0"` or another version still becomes `version="2.0"`.
Copied elements repeat the `xmlns` declarations they need. `insertXml()` takes only
headlines, with what is inside them.

`getHeaders()` shows none of this. For a field that is there twice, it has the text of
the last one (for `title`, the first), and `setHeaders()` changes that one. A field
keeps its attributes when you change its text, but not the elements that were in it.

**Reacting to a head change.** `OutlinerCallbacks.opHeadChange(headers)`
(alongside `opInsert`/`opExpand`/`opReorg`/…, see `setCallbacks()`) fires
whenever authored head data changes — `setTitle()`, `setHeaders()`, or a
fresh `loadOpml()` — with the complete authored map, the same shape
`getHeaders()` returns. This is how the title row itself stays in sync: it
subscribes to the same notification internally rather than being called by
name from the model layer, so adding a second editable head field (an
"owner" row, say) needs no new plumbing in `op.ts` — its setter just needs
to update the map and let the existing notification fire.

### Title row

`prefs: { titleRow: true }` (default `false`) adds a row above the outline,
laid out like a headline but with a text-document icon instead of the usual
bullet. It shows — and lets you edit — whichever text answers "what am I
currently looking at":

- **At the document root**, that's the OPML title (`getTitle()`/`setTitle()`).
- **While hoisted**, that's the text of the headline you're hoisted *into* —
  which isn't visible anywhere else while hoisted, since only its children
  are shown. The row is the only way to read or fix it without de-hoisting
  first.

It's editable in both states: click it (or Tab into it) to start editing;
**Enter or blur commits, Esc cancels** and restores the text from before the
edit began, even if a save wrote part of the edit into the document (see below).
In that case Esc also changes the document back and marks it changed.
Committing at the root calls `setTitle()`; committing while hoisted renames
the hoisted headline in place (and marks the document changed, like any
other edit) — the rename survives `deHoist()`/`deHoistAll()`.

**Serializing settles an edit that's still open.** `toOpml()` and `toText()`
both write whatever is in the row into the document before they walk the tree,
so a save taken straight from the field — Cmd-S without leaving it first — writes what's on
screen rather than the previous text. This matters most while hoisted, where
the row is editing a *headline*: `toText()` doesn't emit the document title at
all, so at the root a stale read is invisible, but hoisted it would write out
body content one rename out of date. The edit stays open and the caret stays in
the field, so whatever is typed next is saved too. The **readers do not** settle
anything: `getTitle()`, `getHeaders()` and `hasChanged()` stay side-effect-free
and can report a value the row has since been typed over. That's deliberate:
settling an edit changes the document, which a getter must not do.

Hoisting, de-hoisting or toggling render mode mid-edit leaves the edit open, so
the row goes on showing what is being typed, and commits it to the text it began
on. The row then shows what the view has moved to. Turning the row off mid-edit
commits the edit too.

`undo()` mid-edit takes back what was typed, as it does with any other text, and
leaves the edit open. An edit of the document title is not affected, because undo
covers headlines only.

With `prefs: { readonly: true }` the row **cannot be typed into at all** — not
merely "typing is discarded on commit" — matching the outline below it, and
whether readonly was set at construction or flipped later with
`setReadonly()`. Turning readonly on while the user types, in the row or in a
headline, keeps what was typed until then and accepts nothing more. If that changed
the document, `hasChanged()` says so, and you can still call `save()`.

The caret and the selection stay where they are, in the row or in a headline, so
when you turn readonly off again the user goes on typing at the same place. While
readonly is on, the outliner refuses whatever would change the text there: keys,
pastes, cuts, drops, dictation and input methods. Selected text can still be copied.
Enter, Esc or a click in the outline ends an edit in the row, and keeps its text. If
the user came to the row from a field outside the outline, turning readonly on ends
the edit and puts the caret back in that field. `setTextMode()` does nothing while
readonly is on.

A key that makes your `opKeystroke` callback turn readonly on is refused as well. To
save on each key press without losing it, turn readonly on and off again before the
callback returns. Don't do it from an `input` listener: for a user who came from a
field outside the outline, that ends an edit in the row at the first character.

It is **deliberately outside the outline's cursor model** — arrow keys never
land on it, and it's never part of `toOpml()` output (enabling or disabling
it doesn't change a single byte of the serialized document). Toggle it any
time after construction with `outliner.prefs({ titleRow: true })`.

### Suspending the outliner (caret ownership)

The outliner listens for keystrokes at the document, so anything else on the page
that wants typed input — a dialog, a search box, your own toolbar field — has to be
able to say "the caret is mine for now". That's `claim()`:

```ts
import { claim } from '@andrewshell/outliner'

const release = claim({ kind: 'field', el: dialog })
dialog.addEventListener('close', () => release(), { once: true })
```

While a claim is in force the outline won't act on keystrokes and won't take the
caret back — including from a programmatic `go()`, `find()` or `setCursor()`
elsewhere in your app. Releasing hands the caret back to whoever held it before and
puts them back the way they like it (for an outline: its cursor headline in text
mode, its paste bin otherwise), so you never have to work out what to restore.

Three properties worth relying on:

- **The disposable carries identity.** Two overlapping claims — a dialog opening
  over a field already being typed in — don't release each other. Releasing out of
  order is safe, and calling a disposable twice is a no-op.
- **Ownership is decided structurally**, by where the caret physically is. A focus
  landing inside an outline (or its paste bin) belongs to that outline; anything
  else is a field. Nothing is keyed off CSS classes or tag names, so a dialog, an
  `<input>` and a custom `contenteditable` are all handled the same way without
  the library knowing anything about them.
- **There is no accessor for who owns the caret**, deliberately. An app that
  branches on ownership is one step from moving the caret itself, which is the
  class of bug this exists to prevent.

> **Upgrading from 0.1.x.** This replaced `stopListening()` / `resumeListening()` /
> `getFocusRoot()` / `setFocusRoot()`, which are gone. The old pair couldn't be
> fixed in place: a no-arg `resume` can't know whether its caller is the one that
> suspended, so with two suspenders whichever released first released the other's
> suspension too. See `docs/adr/0002`.

### Which keystrokes the outliner claims

`CONCORD_KEYSTROKES` is exported: a map from Concord's normalized keystroke name
(`'meta-U'`, `'uparrow'`, `'meta-\\'`, ... — `'meta-'` covers Command *and*
Control) to the command `handleKeydown` dispatches on.

It's exported because an embedding app otherwise has no way to ask what's
already taken, and both consequences are silent. Bind one of these keys in a
native menu and on macOS the accelerator gets first crack at the key equivalent,
so the outliner's handler never sees the keystroke at all — fine if the menu
item calls the same method, a bug if it doesn't. Document these keys to your
users by hand and the list drifts the first time a binding here changes. The
desktop app's Help ▸ Keyboard Shortcuts sheet reads the table directly rather
than transcribing it, for that second reason.

Two caveats. It's the set of *mapped* keystrokes, not quite the set of handled
ones: `'meta-return'` and `'meta-backspace'` reach `keyboard.ts`'s switch under
their raw names, and Shift-Tab is a branch inside the `'tab'` case, so none of
the three appears here. And a mapped keystroke isn't a promise that something
happens — `'meta-F'` maps to `find`, whose case is a deliberate no-op that never
calls `preventDefault()`, leaving Cmd-F free for a host to use.

### Finding

`find(text, options?)` searches headline **text** (not markup — `<b>`/`<i>`/links
inside a headline don't get in the way, and don't get matched by tag name either)
starting *after* the current cursor, moving the cursor to the first match and
returning whether one was found. Matching is case-insensitive by default;
`{ matchCase: true }` makes it exact. `{ wrap: false }` stops at the end instead
of the default wrap-to-the-top behavior. `findAgain()` repeats the last search
(same text and options) from wherever the cursor is now — `false` if there was
no previous search, or nothing further matches.

Three behaviors worth knowing:

- **Search order is document order** — a top-to-bottom walk as the outline
  would read if fully expanded — reusing the same tree-walking helpers
  (`_walk_down`, `childNodes`) as `outlineToXml()`, not raw DOM sibling order.
- **A match inside a collapsed subtree is still found**, and finding one
  expands every collapsed ancestor needed to make it visible before moving the
  cursor there. Because expansion state is itself persisted in the OPML
  (`<head><expansionState>`), revealing a match this way marks the document
  changed — the same rule `expand()` and the bulk expand/collapse operations
  follow (see Expanding and collapsing above). A search that matches nothing
  never marks the document changed, whether or not it wrapped.
- **Hoisting narrows what's searched.** Unlike `toOpml()`, `find()` only
  walks what is under `root`. While hoisted, the displaced parts of the document
  are detached DOM (see Hoisting above) and simply unreachable from `root`, so
  `find()`/`findAgain()` only search the current hoisted view — consistent
  with the user having deliberately narrowed focus — and can never land the
  cursor on a detached node outside it.

## Migrating from old Concord

`src/compat.ts` (built into `dist/outliner.compat.global.js`) is an **optional**
compatibility layer — the modern equivalent of `concordutils.js`, minus the jQuery.
It's left out of the core `index.ts` so it stays opt-in. It reproduces the classic
surface so old code keeps working:

- the bare `op*` functions, the `up`/`down`/`left`/`right` direction globals,
  `initialOpmltext`, `appTypeIcons`, `defaultUtilsOutliner`, and the string helpers
  (`filledString`, `multipleReplaceAll`, `secondsSince`, `readText`);
- a **`$("#outliner").concord(options)` jQuery plugin** (installed if jQuery is
  present) — creation works as before, returning an instance with `.op`/`.editor`/`.script`;
- Concord's original names throughout — callbacks (`opInsert`, `opExpand`, `opHover`,
  …) and node/attribute methods (`attributes.getOne`/`setOne`/`exists`/…,
  `NodeRef.insertXml`) — so callback code works unchanged, no translation needed;
- `op*` calls before an explicit create auto-resolve/create the `#outliner` element,
  matching the original `defaultUtilsOutliner`.

**Drop-in, no build tools** — swap only the library tags; keep your jQuery/Bootstrap:

```html
<!-- was: jquery + bootstrap + fontawesome + concordutils.js + concordstyles.css + concord.js -->
<script src="jquery.min.js"></script>            <!-- keep your app's own jQuery/Bootstrap -->
<script src="outliner.compat.global.js"></script>
<link rel="stylesheet" href="outliner.css" />
<div id="outliner"></div>
<script>
  // unchanged classic Concord code:
  $("#outliner").concord({ prefs: { typeIcons: appTypeIcons } })
  opXmlToOutline(initialOpmltext)
  opExpand()
</script>
```

**With a bundler (ESM)** — import the helpers and register your instance:

```ts
import { createOutliner } from './src'
import { setDefaultOutliner, opXmlToOutline, opExpand, opReorg, initialOpmltext } from './src/compat'

const outliner = createOutliner(document.getElementById('outliner')!)
setDefaultOutliner(outliner)
opXmlToOutline(initialOpmltext)
opExpand()
opReorg('right', 1)               // same string directions as before
```

Verified by running Concord's own example0 and example1 against this build.
`readText` now hits URLs directly (the old scripting.com proxy is gone), so it needs
a CORS-enabled endpoint. Known minor gap: the `keystroke` callback receives the
modern `KeystrokeEvent` (`{ keystroke, captured, domEvent }`), not the raw jQuery
event, so old handlers reading `event.which` see `undefined` — use `event.domEvent.which`.

## Architecture

The internals mirror the original module boundaries so the translation stays
verifiable method-for-method; the public `Outliner` facade is the modern surface.

| File | Role |
| --- | --- |
| `outliner.ts` | public `Outliner` class + per-instance state |
| `op.ts` | operations (cursor movement, edit, reorg, OPML I/O, undo) — from `ConcordOp` |
| `editor.ts` | DOM build/serialize, selection, drag, paste — from `ConcordEditor` |
| `events.ts` | pointer/paste/drag wiring via native event delegation — from `ConcordEvents` |
| `markup.ts` | which inline markup and URLs in headline text are rendered (see Untrusted outlines) |
| `keyboard.ts` | the global keydown command switch |
| `attributes.ts` / `noderef.ts` | per-node OPML attributes; the callback node handle |
| `script.ts` | comment nodes |
| `caret.ts` | caret ownership — who the text caret belongs to, and the only place that moves it |
| `runtime.ts` / `globals.ts` | the root-to-instance registry and document listeners (what's left of the old `concord` singleton) |
| `dom.ts` / `icons.ts` / `util.ts` | jQuery-replacement helpers, SVG icon registry, string/keystroke utils |

### Notable porting decisions

- **`$.clone(true, true)`** (deep-clone *with data and events*) drove undo, drag,
  and copy/paste. Two changes replace it: (1) **event delegation** on the root, so
  cloned nodes need no handler copying; (2) per-node OPML attributes are serialized
  into a **`data-opml`** DOM attribute, so `cloneNode(true)` preserves them. Root-level
  state moved off jQuery `.data()` onto the instance, keyed back from the DOM through a
  `WeakMap` registry.
- **`document.execCommand`** (bold/italic/link/insertText) is kept. It's deprecated but
  universally supported; replacing it is a separate, behavior-risky effort.
- **Icons** are a single registry (`ICONS`) rendered as CSS `mask-image`s. A node's icon
  is just a `data-icon` attribute (clone-safe); comment and drag-target glyphs are CSS
  overrides, exactly as Font Awesome `content` glyphs worked before.
- **Remote `open`/`save`/`import`** were pointed at `concord.smallpicture.com` (long
  gone). The methods remain, now using `fetch`; you supply your own endpoints. The demo
  itself does no persistence — like the original example0, it just loads a sample outline
  on open.

## Status

Verified in-browser: OPML load, SVG icon rendering (caret + type icons + comment),
expand/collapse, click-to-edit, Return-to-insert, Tab reorg, undo, and callbacks all
work with no console errors. The original example1 (Bootstrap menubar) and example2
(reader) were intentionally not ported — only the outliner logic they called was.

Run it over http (`pnpm dev` / `pnpm preview`); opening the HTML from `file://`
won't work because Chrome blocks ES-module scripts on `file://`.
