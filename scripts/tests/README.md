# Tests — /sh-apply application form, worker mapping, Time Rich Members, portal members

Sixteen suites, no framework. Plain Node, one file each, run in a couple of seconds.

```bash
cd scripts/tests
npm install     # once — pulls jsdom and PGlite
npm test        # every suite
```

Or one at a time: `npm run test:worker` / `npm run test:form` / `npm run test:members` /
`npm run test:portal`.

Exit code is non-zero if anything fails, so this drops into CI as-is.

The two jsdom suites need Node 22.12 or newer (jsdom loads an ES module with
`require()`). On an older Node 22 run them as
`node --experimental-require-module form.test.mjs`.

## `worker.test.mjs`

Imports [`worker/src/index.js`](../../worker/src/index.js) directly and stubs
`globalThis.fetch`, so it asserts on **the exact JSON we would send to Notion**
without touching the network or the real database.

Covers the `/superhuman` precise mapping: every `Department`, `Track preference`
and `1:1 coaching` option round-trips to its exact Notion option name; an
unrecognised select value is dropped rather than silently creating a new option;
phone must be E.164 or it isn't written; scheme-less links are normalised; empty
`url`/`phone_number` columns are omitted (Notion rejects `""`); text is clipped
at 2000 chars; `Status` is stamped `New`; and `Call time`, `Video watched` and
the old form's columns are never written.

It also covers `POST /cal-webhook`, the Cal.com booking webhook. The suite signs
each body the way Cal does — HMAC-SHA256 over the *raw* bytes, hex, in
`x-cal-signature-256` — so it exercises the real verification path: the wrong
secret, a missing or malformed header, and a body tampered with after signing
are all `401` with nothing written; an uppercase hex signature still verifies.
Past that it asserts the Notion `PATCH` and the Slack post for each trigger:
`BOOKING_CREATED` sets `Status` → `Call booked` and `Call time`, and posts the
full breakdown pulled off the matched Notion row in both New York and Lisbon
time; a booking from an email with no application posts Slack only, marked
`⚠️ no application found for this email`; `BOOKING_RESCHEDULED` moves `Call time`
and leaves `Status` alone; `BOOKING_CANCELLED` puts `Status` back to `New` and
clears the slot; anything else is a bare `200`.

The rule that suite exists to pin: **the handler always answers `200` once the
signature checks out.** Cal retries every non-2xx, and a retry would mean a
duplicate Slack post — so Notion being down still gets the Slack post out, Slack
being down still leaves the Notion update in place, and neither shows up as an
error to Cal. The work runs in `ctx.waitUntil()`, so the tests pass a `ctx` and
await what it collects, exactly as the Workers runtime does after the response
has already gone back.

`POST /os-email` — the route behind the email gate on /os — has its own block,
with a fake standing in for Resend. What it pins is the shape of the one call we
make (the Contacts API, `unsubscribed: false`, the address lowercased, the
audience endpoint only when `RESEND_OS_AUDIENCE_ID` is set) and, more
importantly, the two things that must never happen: **we never send the visitor
an email**, and **an address we already hold is a success, not an error** — a
`409`, or any status whose body says it already exists, answers `ok: true`. Every
malformed address is refused `400` before Resend is touched, a genuine Resend
failure is a logged `502`, and the CORS and origin rules are the other form
routes'.

It also pins the behaviour of the routes this change did *not* touch —
`/waitlist`, `/coaching`, `/qualify`, `/accelerator`, the legacy `/superhuman`
payload, and CORS — so a future edit to the worker can't quietly break them.

Time Rich Members has its own block, with one fake standing in for Notion,
Supabase REST and Storage, Google Drive and Slack. Notion's replies use the real
response shape, and a `PATCH` reply carries what is already stored on the row,
so the suite can prove a profile is built from **Notion's stored properties, not
the request body**. It covers:

- **Sync:** only active `buyer` and `second_seat` members are listed (team,
  ambassadors, inactive and unknown emails are skipped); a Supabase outage never
  changes the form's response or logs an answer.
- **Photos:** success, Drive's HTML sign-in page, oversize (declared and found
  while reading), bad links and every link shape; Slack is told once and the
  link is never logged. The re-download rule on `photo_source_url`: unchanged
  and `ok` keeps the photo, a new link or a `failed`/`missing` status tries again.
- **Backfill** (`/portal-directory-sync`): secret required, identical 403s,
  every page of the database read, safe to run twice.
- **Read endpoint** (`/portal-directory`): 403 for buyers until
  `directory_enabled` is a JSON `true`, 200 for team; sorted profiles, signed
  photo URLs, no `email` or `photo_source_url`, https links only, byte-identical
  403s for every refusal, and CORS for timerich.ai only.

## `onboarding-emails.test.mjs`

The two automatic emails a new Superhuman Accelerator member gets: the welcome
straight away and the prep email two hours later. Both are handed to Resend in
the same request — the prep one carries `scheduled_at` rather than waiting on a
cron — so the suite asserts on the pair of POSTs the Worker would make to
`https://api.resend.com/emails`, without touching the network.

One fake stands in for Supabase, Notion and Resend. Supabase answers in the real
`portal_upsert_member` shape, `{"ok":true,"id":...,"created":...}`, because
`created` is the whole gate.

- **Who gets them**: a live paid ThriveCart order from somebody new, and a +1
  added through `/onboard`. A buyer is told about their +1; the +1 is told they
  are one, and gets that line *instead of* the buyer's.
- **Who does not**: an existing member (`created: false`), a refund, a test-mode
  order, an order with no `mode`, a bad webhook secret, a buyer who has not
  named their +1, and a buyer who names themselves. A $0 coupon order *does*
  count.
- **The kill switch**: `ONBOARDING_EMAILS_ENABLED` has to be exactly `"true"` —
  `"TRUE"`, `"false"`, `"1"` and unset all send nothing.
- **Timing**: the welcome has no `scheduled_at`, the prep is scheduled exactly
  two hours out as an ISO 8601 instant, and the idempotency keys are
  `onboarding-welcome/<member id>` and `onboarding-prep/<member id>`.
- **The copy at kickoff** (Mon 26 Oct 2026, 16:00 UTC): "we kick off" vs "we
  kicked off", "See you Monday!" vs "See you at the next session!", and the
  WhatsApp step's Saturday sentence. Each email is built against *its own* send
  time, so an order an hour before kickoff gets a pre-kickoff welcome and a
  post-kickoff prep.
- **Links**: every `href` is one of the eleven Ella gave us, no raw URL appears
  in what the member reads, no link has empty text, and every link survives into
  the plain-text alternative.
- **Failure is quiet**: no Resend key, no sender, or a Resend 500 all still
  return 200 to ThriveCart and the onboarding form, and nothing this feature
  logs carries an email address. A name with markup in it is escaped, and an
  order with no name falls back to "Hi there,".

## `onboard-page.test.mjs`

Loads [`onboard/index.html`](../../onboard/index.html) into jsdom and drives the
plus-one form the way a buyer does, with the worker's lookup JSON stubbed.

The rule it exists for is the one a real buyer fell through: a buyer who chose
**"Decide later"** has a saved choice, so the order comes back `isCompleted`,
but their plus one is still missing. The page used to send them to the completed
screen, which said to come back any time before kickoff and then gave them no
form to do it in. So a `Not Sure yet` lookup now lands on the form, on "Add
them now", with the name and email fields open, whether they arrived on a link
or typed their email into the lookup box.

Past that: a buyer who already named a plus one still goes straight to the
completed screen and nothing is posted; "Decide later" is still a real answer
and still confirms with the plus one left open; the second submit posts
`choice: "named"` against the same order and lands on "Your seat and plus one
are saved."; and an order we cannot verify, or a save that fails, leaves the
buyer with the error said and a button they can press again.

## `form.test.mjs`

Loads [`sh-apply/index.html`](../../sh-apply/index.html) into jsdom and actually
drives it: clicks, typing, `Enter`, `Cmd+Enter`, browser back.

Covers the one-question-at-a-time behaviour (single visible screen, `N of 9`
progress, validate-on-advance only, auto-advancing selects, the conditional Q9b
sub-step, back preserving answers, sessionStorage persisting then clearing on
submit), the single POST and its exact payload shape, and the thank-you page's
`VIDEO_ENABLED` / `PODCAST_ENABLED` states.

It also covers the question transitions, which have a rule worth stating: during
a transition **two** questions are in the DOM — the outgoing one is taken out of
flow and laid over the incoming one so the motions can overlap. So the suite
distinguishes `visible()` (the question in flow) from `inDom()` (everything not
`hidden`), and asserts the end state is always exactly one question, including
when an advance interrupts a transition already in flight. Direction is asserted
both ways, `prefers-reduced-motion` is exercised by stubbing `matchMedia` before
the page script runs, and focus is checked to land *after* the incoming question
arrives rather than mid-flight.

Note that the in-page Back button goes through `history.back()`, so its effects
land on a later task — assertions about a Back need a `sleep` first, exactly as
they would in a real browser.

Two things it deliberately can't cover, because jsdom has no CDN and no layout:

- **intl-tel-input.** The phone question falls back to a strict `+E.164` regex
  when the library is absent, and that fallback is what the suite exercises. The
  library path — country dropdown, IP auto-detect, `isValidNumber()` — needs a
  real browser.
- **Anything visual.** Transitions, tap-target sizes, and whether the question
  clears the mobile keyboard are all eyeball checks.

## `portal-member.test.mjs`

Runs [`supabase/portal_schema.sql`](../../supabase/portal_schema.sql) and the
`portal_upsert_member` migration in [PGlite](https://pglite.dev) (Postgres
compiled to WASM, in-process, no server), then calls the real function and
asserts on the rows it leaves.

Covers the role rules: a `team` row is never changed, whatever role comes in
(role and `order_id` both kept); a `second_seat` upsert never downgrades a
`buyer`; a `buyer` upsert upgrades a `second_seat`; emails are normalised; the
passcode is never touched; and an inactive member is never switched back on.
## `members.test.mjs`

Loads [`portal/members.html`](../../portal/members.html) into jsdom with a fake
Worker and uses it the way a member would.

- **Grid:** one card per profile in the Worker's order; name, hook line, then
  title and company; initials on sage when there is no photo, the URL is not
  https, or the image fails to load; typed markup stays text.
- **Search:** name, company and superpower only, case-insensitive, with a
  no-match line.
- **Pop-up:** fields in the brief's order, LinkedIn as the primary button and
  the rest as icon links, no form; focus moves in, Tab is trapped, Esc, the close
  button or a click outside closes it and focus returns to the card.
- **States:** 403 shows "opens soon", an empty list shows the brief's empty
  state, a server error asks for a refresh.
- **Menu link:** the other portal pages are loaded with the real
  `portal-access.js`; their hidden Members link appears only on a 200 from the
  directory, a definite answer is cached for ten minutes, and sign out clears it.

Like the form suite it has no layout, so the grid sizes and the pop-up's look
are eyeball checks.

## `os-gate.test.mjs`

Loads [`os/index.html`](../../os/index.html) into jsdom and drives the email
gate the way a visitor would, with a fake standing in for the Worker.

The gate exists to collect an email before the page opens, so the rules worth
pinning are mostly about what happens when that goes wrong. In order of what
they would cost us:

- **A visitor is never stuck behind it.** A `502`, a thrown request and a
  request that never comes back all remove the overlay anyway, log the reason to
  the console, and store the unlock so there is no second wall. The five-second
  timer is trapped in `beforeParse` and fired by hand, so the suite does not sit
  there waiting for it.
- **The page is covered, never removed.** Every row id, `#main`, the footer, the
  canonical link, the OG tags and both existing tracking scripts are still in
  the document while the overlay is up, and still there after it goes.
- **Without JavaScript there is no gate.** The overlay carries `hidden` in the
  markup itself and only the inline script raises it, so a script that never ran
  leaves the page readable. That is also why the script defers `inert` to
  `DOMContentLoaded`: it runs *above* the markup it covers, which does not exist
  yet.
- **A returning visitor skips it** on either stored value, and storage that
  throws on every touch (private Safari, blocked site data) changes nothing.

Past that: the brief's copy word for word, a malformed address refused with no
request sent and the button left usable, the exact `{ email, first_name, source }`
body, the one `os_email_submit` event, and the page's own rows and mobile menu
still working once the gate has gone — including that the menu inerts the *nav*
wordmark rather than the gate's, which is the trap of putting a second wordmark
above it in the document.

No layout here either, so the 375px and 1440px views, the 44px targets and
whether the mobile keyboard clears the button are eyeball checks.

## `portal-footer.test.mjs`

Reads the footer out of the six portal pages inside the gate. The line is
"© 2026 Time Rich · Privacy · Terms · WhatsApp community · Need help?
emc@timerich.ai", in a wrapping flex row.

The thing worth pinning is the separators. On a narrow screen the line breaks
over two, and the "·" after the last item on line one is carried down to the
head of line two, which reads as "· Need help? …". CSS cannot ask whether an
element starts a wrapped line, so the rule takes the whole set out below the
width at which the line fits in one row and opens the gap up instead. Measured
in a browser: with every item showing, the footer is a single row from 540px;
the breakpoint is 576px, which leaves room for a font metric or an extra word.

So the suite checks the shape that rule depends on — four separators per page,
every one of them a `.trp-foot-sep` and no strays, the conditional WhatsApp dot
still paired with its link under `[hidden]`, the stylesheet hiding the class by
default and restoring it above a breakpoint that is at least 540px, and the
built CSS carrying both halves. It also checks no sponsor lockup is left under
the line.

jsdom does no layout, so the wrap itself is not measured here. If a word is
ever added to this line, check it in a browser at 540px as well.

## `stanley-logo.test.mjs`

Reads the "Powered by Stanley" lockup out of
[`accelerator/index.html`](../../accelerator/index.html) and the seven portal
pages in jsdom, and checks the two PNGs by their headers.

Stanley is the anchor sponsor, so what this pins is that the credit is actually
on every page that owes them one and is a working one: the referral link on
every lockup, `target="_blank"` with `rel="noopener sponsored"`, `alt="Stanley"`
so the credit survives with images off, and `width`/`height` matching the file's
own 765×203 so the logo cannot shove the page about while it loads. It also
pins where each lockup sits — hero and closing band on /accelerator, under the
card on the sign-in page, and exactly one in the header on each of the pages
inside — and that the style is written once per site rather than once per
placement.

The pages inside used to carry two: one in every footer, and a second beside
the wordmark from 1280px up, so a desktop member met the same logo twice on one
screen. The footer copy is gone. With only one left it can no longer be held
back to a desktop width, so the suite checks the header lockup is shown at
every width and that what gives way on a phone is the wording, which the
stylesheet clips rather than removes — a credit set to `display: none` would
not be read out either.

Two image files, not one: the wordmark is black and disappears on the portal's
dark theme, so the portal carries a reversed copy beside the normal one and the
theme picks between them. The suite checks both are present on every themed page
and that the original `stanley/stanley-logo.png` is left as it was — 765×227,
no alpha — since that is what the transparent copies are cut from.

No layout here either, so clearance in the header, the knockout's edges and
whether the lockup reads as muted are eyeball checks.

## `portal-welcome-video.test.mjs`

Drives [`club/curriculum.html`](../../club/curriculum.html) in jsdom with the
real `portal-live.js` and the real `portal-access.js`, and hands it a Start
here week carrying Ella's welcome video and the calendar row.

Both used to sit in the welcome box — the video as a small side card with an
Open button that sent the member out to YouTube, the calendar as a second
card beside the letter. The welcome box now holds only Ella's letter and the
Time Rich Pep Talk, and the two of them have a band of their own directly
under it: the video wide on the left, a stripped-back calendar card on the
right, stacked on a phone.

What the suite pins is the part that is easy to get wrong by hand. The `src`
is rebuilt by the portal's own `embedSrc` from a pattern-checked id, so the
stored URL never reaches an `iframe` — `http:`, `javascript:`, an unknown
host and an id of the wrong shape are all refused, and the raw URL appears
nowhere on the page. Past that: the band is a section of its own, after the
welcome box, and the welcome holds neither a player, nor a card, nor a link
of any kind; the iframe is `loading="lazy"` and carries the row's title,
which is also the heading above it; the heading and the player are all the
video column holds, so the row's "3 minutes." is not drawn; and the calendar
card is its title and its button and nothing else, even though the row has a
body line.

Nothing sends the member off the page to watch. A video URL `embedSrc`
refuses draws **nothing** — no player, no button, no link, not even its
title — and a second embeddable video is dropped rather than linked out. The
suite checks every `a[href]` in the live container, not just the band, so a
stray link cannot hide in a corner it does not look at.

The kind and the sort still decide: an embeddable URL on a `link` row is one
of the band's cards, and a video at sort 150 is a setup step in Week 1's
panel instead. With neither a video nor a card, the band is not drawn at all.

It also checks the two things this was not allowed to disturb — the letter
and the Pep Talk — and that the loading placeholder carries the band, since
the player is the tallest thing above the week tabs and the footer would
otherwise jump when the payload lands.

The video carries no tick. A cross-origin iframe never tells the page that
play was pressed, and a tick redraws the page, which would restart a video
the member had just started.

jsdom does no layout, so the 16:9 box, the rounded corners, the video-beside
-card / video-above-card switch at 760px and the absence of sideways
scrolling at 320–1440px are eyeball checks.

## `super-connector.test.mjs` and `super-connector-pages.test.mjs`

The Super Connector Club, in two halves. PGlite is a whole Postgres in wasm
and jsdom is a whole browser; one process running eighteen page loads beside a
database ran Node out of memory, so the SQL and the Worker routes are one
suite and the pages are another. Run both: `npm run test:superconnector`.

The Super Connector Club: the migration run for real in PGlite, the five
Worker routes with Supabase stubbed and Slack made to fail, and the three
pages in jsdom.

The rules it exists to pin:

- **One canonical LinkedIn URL, worked out identically in three places.**
  Postgres (`portal_sc_normalize_linkedin`), the Worker
  (`scNormalizeLinkedIn`) and the browser (`TRDealHub.normalizeLinkedIn`) are
  all run against one table of twenty-odd cases, so the three cannot drift.
  A query string, a hash, a trailing slash, `/detail/recent-activity`, a
  country or mobile subdomain and any casing all reduce to
  `https://www.linkedin.com/in/<slug>`; `/company/` the same way; anything
  that is not a LinkedIn person or company is refused.
- **A row is a Lead only when "Submit as lead" says yes, or it was added one
  at a time.** Everything else is Network, which only an admin ever sees.
- **A duplicate never says who.** The second connector's row is still saved
  and flagged; the answer carries a count and nothing else, and the test
  greps the whole JSON for the first connector's name and email. The earlier
  `lead_at` keeps the credit, and a re-upload by the same connector updates
  their row rather than making a second one.
- **A connector sees their own rows and nobody else's**, cannot delete
  another connector's upload, and a buyer who is not on the allowlist cannot
  read the Deal Hub at all.
- **A connector-only member gets no accelerator content.** Their payload
  comes back with `weeks: []` and `sessions: []`, so there is no lesson,
  replay or resource in it to render whatever address is typed into the bar.
  A buyer, a second seat, team and an ambassador are all byte-for-byte
  unchanged, and a buyer who joins the Club keeps the accelerator and gains
  the Deal Hub rather than being demoted.
- **Eight pages are marked accelerator-only** — the Club home, Curriculum,
  Dashboard, Resources, Prompts, Members, Feedback and the Testimonial Prize.
  A connector-only member is turned away from each and the page never opens
  to them; a buyer and an admin both get in. Club, Accelerator and Resources
  in the menu and "Give feedback" in the footer all carry
  `data-portal-accelerator-link` and come out of the line for them, with the
  separator beside the footer link so no dot is left stranded. jsdom cannot
  show where a page sends someone — `location.replace` is a non-configurable
  own property there and the "Not implemented: navigation" error does not
  name a target — so the suite checks that the page tried to leave and never
  opened, and pins the destination against the one constant each guard
  replaces with.
- **Only an admin sets a status**, and only one of the seven the brief lists.
- **A failed Slack post never fails an upload.** The post goes to `#sc-leads`
  through an incoming webhook (`SLACK_SC_LEADS_WEBHOOK_URL`), not through
  `SLACK_BOT_TOKEN`, because that bot is in a different Slack workspace. The
  webhook is made to answer `400` and then to throw outright; both still
  answer 200 with the rows saved, and the `waitUntil` promise is checked for
  settling rather than rejecting, because an unhandled rejection in a Worker
  is a 1101. The bot token and a booking channel id are both left in `env`
  throughout, so the suite can assert `chat.postMessage` is never called and
  that an unset webhook secret posts nothing anywhere rather than falling
  back onto the bot.
- **No email address and no phone number reaches the database.** A row is
  sent with `email`, `Email Address` and `phone` on it on purpose; the test
  asserts none of them is in the body the Worker sends to Postgres, and the
  rows table has no column they could land in.
- **Each prompt is the brief's text, character for character.** The three
  fixtures in `fixtures/` were taken out of the brief verbatim and
  `club/portal-sc-prompts.js` is generated from them; the test compares what
  the page renders and what the Copy button puts on the clipboard with the
  fixture, and reports the first differing character if they ever part.
- **"Members (Soon)" is gone from every portal page**, phone menu and desktop
  pills alike, and Deal Hub ships `hidden` on every one of them and is then
  shown to EVERY signed-in member, not just Super Connectors.
- **Everyone lands on the Deal Hub.** `TRPortal.landingPath` is run for a
  connector-only member, a buyer, a buyer who is also a connector, an
  ambassador and an admin, and all five get `/club/deal-hub`. The rule is one
  `return`, in one function, which `club/signin.html` asks rather than
  deciding for itself; `ACCELERATOR_LANDING` is kept beside it so sending
  buyers back to the curriculum stays a one-line change.
- **The prompts are on the Deal Hub.** Three compact cards inside the
  `#prompts` section the stepper points at, each with its own
  `#prompt-1/2/3` id, each collapsed with a "Show prompt" toggle that names
  the text it controls. **Copy works on a collapsed card**: the button reads
  the array in `club/portal-sc-prompts.js`, not the DOM, and the suite
  clicks all three while closed and compares what reached the clipboard.
  `/club/super-connector-prompts` is a redirect stub to
  `/club/deal-hub#prompts`, the same shape as the one at `/club/sessions`.
- **The redesigned layout, checked down to 375px.** The page is 960px at
  most, sections 48-64px apart, cards 24-32px of padding, and every gap and
  pad in the `.trp-dh` block is on the 4px grid — the suite greps for an
  off-grid value rather than trusting the eye. Each thing that could
  overflow a phone has the rule that stops it asserted: the stepper one
  column until it goes five across at 900px, the call strip turning to a
  column under 720px with full-width buttons, the field grid at one column
  under 640px, the identity line one part per line under 480px, the prompt
  buttons stacked under 400px, and `overflow-wrap` on the two places a long
  URL appears.
- **No cream and no near-yellow on the Deal Hub.** `--trp-cream` (#FFFCEB)
  and `--trp-lime` (#CCEEA0) appear nowhere in the `.trp-dh` block, and the
  pastel button class is gone from the page, its script and the prompts
  renderer. Surfaces are `--trp-offwhite`, soft accents the two sages, and
  the primary button and active tab are `--trp-green`. No colour is
  hard-coded, so both themes come from the tokens.
- **The stepper reads as a sequence.** Numbered circles joined by a line —
  vertical when stacked, horizontal when across, never after the last step —
  with the title under the number and one short sub-line under that. Equal
  heights come from three equal grid rows, which the suite pins, and the
  number precedes the title in the markup so it reads 1 then 2 then 3. The
  whole step is the link, named by its own title rather than left bare.
- **The page order follows the steps.** head → stepper → call → Prompts →
  (join note) → Add leads → My leads, asserted as one string, with the join
  note between the prompts and Add leads so it stands exactly where the
  upload would. A non-connector gets the same order.
- **The details block has two states.** While the LinkedIn URL is empty it
  shows that field and nothing else; name and email stay on the read-only
  line and only become inputs after Edit, which the suite drives both ways.
- **The stepper goes where the work is done.** Step 2 → `#prompt-2`, 3 →
  `#prompt-1`, 4 → `#add-leads`, 5 → `#prompt-3`, and each target is checked
  to exist. Step 1 reads "Link coming soon" as a `<span>`, not a dead link,
  until `portal_settings.super_connector_agreement_url` is set, and becomes
  a new-tab link once it is. That setting is read for **every** member, not
  just allowlisted ones, because the member who has not signed one is
  exactly who needs it — unlike the Slack invite, which stays members-only.
- **Two migrations define `portal_payload`, and the order matters.**
  `20261215090000_super_connector_club.sql` has been applied to the live
  database, so it is history and is never edited;
  `20261215140000_super_connector_agreement_url.sql` carries its body
  forward with the one new key. The suite finds every file that defines the
  function, asserts those two are the last of them in that order, and that
  the applied one is never the one holding the newest body. It then puts the
  26 Oct function back and applies the two one at a time: stopping after the
  first leaves the payload without `super_connector_agreement_url`, which is
  what proves the second is neither optional nor interchangeable. Both are
  then run twice over, to pin that they are safe to re-run.
- **Add leads is one card with two tabs**, Upload selected, a real
  `role="tablist"`, both panels swapping on click, a drop zone wrapped round
  the file input, the formats on one line and the column list closed behind
  "What columns?". **There is no separate Your details form**: name and
  email show as a compact line with Edit, and the LinkedIn field sits inside
  the card, open while it is empty.
- **The admin dashboard works everything out in the browser.** One fetch of
  `/portal-sc-admin` with **no filters**, which the suite asserts, and the six
  numbers, all four charts, the search, the five filters and the paging are
  computed from the rows it returns — so a filter never changes the numbers
  above it, which is checked by filtering down to nothing and reading them
  again. Sixty stub rows across three connectors, every status, both warmths
  and a spread of dates drive it. The charts are inline SVG with every value
  written on the chart; the suite reads the `<text>` nodes rather than
  trusting the drawing, checks Passed is a muted line and not a pipeline
  stage, that an area the prompt did not write counts as Other, that eight
  weeks are labelled, and that the leaderboard is ranked by leads. No chart
  library is loaded and nothing is fetched for a chart.
- **The admin table.** Columns in order, sticky header, no zebra, 25 to a
  page with Previous and Next driven both ways, leads first with network rows
  behind the filter, search by person and by company, a LinkedIn icon link in
  a new tab, the duplicate badge only where set, the status picker still
  calling the admin-only route, and the row menu asking before it deletes —
  the suite checks that clicking Delete fires **no** request until "Yes,
  delete it". Both empty states, and the no-matches one clearing the filters
  itself.
- **No cream on either Deal Hub page, badges included.** The suite injects the
  field rules from the stylesheet and reads `getComputedStyle().background`
  back off every input and select on both the Deal Hub and the dashboard:
  jsdom resolves which rule wins (not what a custom property holds), so what
  comes back names the token. `.trp-sc-pill.is-warm` was `--trp-lime`, so the
  badges are repainted inside `.trp-dh` as well.
- **The floating pills follow their pages.** "Submit testimonial & win" and
  "Feedback" both lead to accelerator pages a connector-only member is
  turned away from, so the row is hidden for them and the footer padding
  given back. A buyer and an admin keep both. The rule is an explicit
  `member.accelerator === false`, so a page with no payload is left alone.
- **A member who is not on the allowlist gets the Deal Hub too.** They are no
  longer turned away: they get the five steps, the three prompts and Ella's
  join note, checked character for character, with the AddEvent address now a
  link reading "Add the call to your calendar" and no raw URL left in the
  note. Your details, the upload, Add one
  person and My leads are all hidden for them, and `/portal-sc-rows` is never
  called on their behalf, since it could only come back 403.

jsdom does no layout, so the field grid collapsing to one column, the admin
table turning into a stack of cards under 760px and the absence of sideways
scrolling at 320-1440px are eyeball checks.
