// Time Rich — application intake Worker.
// Receives the JSON the website form sends and creates a page (row) in a Notion
// database. It reads your database schema first, so it only writes to columns
// that actually exist — and it always writes the full submission into the page
// body, so nothing is ever lost even if a column is missing.
//
// It also powers the corner chatbot ("the brain") at POST /chat — see brain.js.

import { SYSTEM_PROMPT } from "./brain.js";

const NOTION_VERSION = "2022-06-28";

// Chatbot config
const ANTHROPIC_MODEL = "claude-haiku-4-5-20251001"; // cheap + good; swap for a Sonnet id if you want more depth
const MAX_USER_CHARS = 1500;   // per-message length guard (abuse / cost control)
const MAX_TURNS = 16;          // how many prior messages we keep in context
const MAX_OUTPUT_TOKENS = 600; // keeps replies short + cheap

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");

    // This is an administrator-only endpoint. It deliberately has no CORS
    // headers: it is triggered manually with a bearer token, not by a page in
    // a member's browser.
    if (path.endsWith("/portal-passcode-emails")) {
      return handlePortalPasscodeEmails(request, env);
    }

    const cors = corsHeaders(request, env);

    // This one route answers its own preflight, because it is locked to a
    // single origin rather than the Worker-wide ALLOWED_ORIGIN list.
    // Same for Time Rich Members, which the portal calls from timerich.ai only.
    if (request.method === "OPTIONS" &&
        /\/portal-(download|directory|login|session|logout|progress|sc-(upload|rows|delete|admin|status|update))$/
          .test(new URL(request.url).pathname.replace(/\/+$/, ""))) {
      return new Response(null, { status: 204, headers: portalDownloadCors(request) });
    }

    // Cohort 2 onboarding answers its own preflight the same way, kept as a
    // separate test so the regex above - which every Cohort 1 portal route
    // depends on - is provably unchanged.
    if (request.method === "OPTIONS" && isPortalOnboardingPath(path)) {
      return new Response(null, { status: 204, headers: portalDownloadCors(request) });
    }

    // Nominations answers its own preflight too: /nominate/ posts from
    // superhumanfounders.com only, which is a shorter list than ALLOWED_ORIGIN.
    if (request.method === "OPTIONS" && path.endsWith("/nominations")) {
      return new Response(null, { status: 204, headers: nominationsCors(request) });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    // ThriveCart pings a webhook URL with HEAD before it accepts the setup.
    if (path.endsWith("/thrivecart-webhook") && request.method === "HEAD") {
      return new Response(null, { status: 204, headers: cors });
    }

    // ThriveCart also validates the URL with a GET before it will save the
    // webhook. Answer 200 with nothing but an ack: no config, no secrets, and
    // no order data - the POST handler below still does the real work and
    // still checks the shared secret.
    if (path.endsWith("/thrivecart-webhook") && request.method === "GET") {
      return json({ ok: true }, 200, cors);
    }

    // Route: Onboard lookup (GET /onboard?tracking_id=... or ?email=...)
    if (path.endsWith("/onboard") && request.method === "GET") {
      return handleOnboardVerification(request, env, cors, url);
    }

    // Route: Cohort 2 onboarding status (GET /portal-onboarding/status).
    // Above the POST-only guard because it is the one onboarding route that
    // reads rather than writes.
    if (path.endsWith("/portal-onboarding/status") && request.method === "GET") {
      return handleOnboardingStatus(request, env, url);
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405, cors);
    }

    // Routes: Cohort 2 onboarding writes. Each one verifies the portal
    // session token with the helper the portal already uses and leaves every
    // access decision to Postgres.
    if (path.endsWith("/portal-onboarding/step")) {
      return handleOnboardingStep(request, env);
    }
    if (path.endsWith("/portal-onboarding/plus-one")) {
      return handleOnboardingPlusOne(request, env);
    }
    if (path.endsWith("/portal-onboarding/whatsapp-click")) {
      return handleOnboardingWhatsappClick(request, env);
    }
    if (path.endsWith("/portal-onboarding/session")) {
      return handleOnboardingSession(request, env);
    }

    // Route: portal sign-in (POST /portal-login). Email in, session token
    // out. Rate limited per IP, which is why it lives here rather than
    // being an RPC the browser calls straight from the page.
    if (path.endsWith("/portal-login")) {
      return handlePortalLogin(request, env);
    }

    // Route: read the portal with a session token (POST /portal-session).
    if (path.endsWith("/portal-session")) {
      return handlePortalSession(request, env);
    }

    // Route: forget one browser's session (POST /portal-logout).
    if (path.endsWith("/portal-logout")) {
      return handlePortalLogout(request, env);
    }

    // Route: save one member's curriculum/session tick (POST /portal-progress).
    if (path.endsWith("/portal-progress")) {
      return handlePortalProgress(request, env);
    }

    // Route: gated Superhuman skill download (POST /portal-download)
    if (path.endsWith("/portal-download")) {
      return handlePortalDownload(request, env);
    }

    // Routes: Super Connector Club, the Deal Hub. All five take the same
    // portal session token and leave every access decision to Postgres.
    if (path.endsWith("/portal-sc-upload")) return handleScUpload(request, env, ctx);
    if (path.endsWith("/portal-sc-rows"))   return handleScRows(request, env);
    if (path.endsWith("/portal-sc-delete")) return handleScDelete(request, env, ctx);
    if (path.endsWith("/portal-sc-admin"))  return handleScAdmin(request, env);
    if (path.endsWith("/portal-sc-status")) return handleScStatus(request, env, ctx);
    if (path.endsWith("/portal-sc-update")) return handleScUpdate(request, env, ctx);

    // Route: Time Rich Members backfill (POST /portal-directory-sync). Team
    // only, behind DIRECTORY_SYNC_SECRET; copies every questionnaire row into
    // portal_directory.
    if (path.endsWith("/portal-directory-sync")) {
      return handleDirectoryBackfill(request, env, cors);
    }

    // Route: Time Rich Members read (POST /portal-directory). The portal page
    // sends the member's passcode and gets the profiles back.
    if (path.endsWith("/portal-directory")) {
      return handlePortalDirectory(request, env);
    }

    // Route: ThriveCart purchase webhook (handles order.success, order.subscription_payment, order.refund)
    if (path.endsWith("/thrivecart-webhook")) {
      return handleThriveCartWebhook(request, env, cors, ctx);
    }

    // Route: Onboard form submit (POST /onboard)
    if (path.endsWith("/onboard")) {
      let onboardData;
      try { onboardData = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }
      return handleOnboardSubmit(onboardData, env, cors, ctx);
    }

    // Route: buyer questionnaire (POST /onboard-questionnaire). Lands on the
    // same Notion row as /onboard. Unlike the rest of the writes here this one
    // is awaited, because the page has to be able to say it did not save.
    if (path.endsWith("/onboard-questionnaire")) {
      // Traffic only. We need to know whether anyone is still landing on the
      // legacy questionnaire before Cohort 2 replaces it, and no address is
      // logged. Nothing else about this route changes.
      console.log("[OQ] hit /onboard-questionnaire");
      let questionnaireData;
      try { questionnaireData = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }
      return handleOnboardQuestionnaire(questionnaireData, env, cors, ctx);
    }

    // Route: the standalone questionnaire at /superhuman/ (POST
    // /superhuman-questionnaire). Open to buyers, second seats and
    // ambassadors, so there is no order lookup: the form says who it is and
    // the email is the key. Awaited, like /onboard-questionnaire, because the
    // page has to be able to say it did not save.
    //
    // This path does not end with "/superhuman", so the legacy /sh-apply
    // route further down is unaffected.
    if (path.endsWith("/superhuman-questionnaire")) {
      let shqData;
      try { shqData = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400, cors); }
      return handleSuperhumanQuestionnaire(shqData, env, cors, ctx);
    }

    // Route: corner chatbot -> Anthropic.
    if (path.endsWith("/chat")) {
      return handleChat(request, env, cors);
    }

    // Route: 1:1 AI OS Coaching intake -> its own Notion database (precise field mapping).
    if (path.endsWith("/coaching")) {
      return handleCoaching(request, env, cors);
    }

    // Route: Super Human Accelerator waitlist -> its own Notion database (precise field mapping).
    if (path.endsWith("/waitlist")) {
      return handleWaitlist(request, env, cors);
    }

    // Route: the email gate on /os (POST /os-email) -> a Resend contact.
    if (path.endsWith("/os-email")) {
      return handleOsEmail(request, env, cors);
    }

    // Route: Cal.com booking webhook -> Notion (update the application) + Slack.
    // Must run before request.json() below: the HMAC is over the RAW request body.
    if (path.endsWith("/cal-webhook")) {
      return handleCalWebhook(request, env, cors, ctx);
    }

    let data;
    try {
      data = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400, cors);
    }

    // Route: Superhuman Accelerator pre-checkout capture.
    if (path.endsWith("/join")) {
      const firstName = String(data.firstName || data.first_name || "").trim();
      const email = String(data.email || "").trim();
      const superhumanAnswer = String(
        data.superhumanAnswer || data.superhuman_answer || ""
      ).trim();

      if (!firstName || !email || !superhumanAnswer) {
        return json(
          { error: "First name, email, and superhuman answer are required" },
          400,
          cors
        );
      }

      const trackingId = String(data.trackingId || data.tracking_id || crypto.randomUUID()).trim();

      const submission = {
        Name: firstName,
        Email: email,
        "Superhuman Answer": superhumanAnswer,
        TrackingID: trackingId,
        "Payment Status": "Pending",
      };

      const notionPromise = createApplication(
        submission,
        env,
        cors,
        env.NOTION_SUPERHUMAN_COHORT1_DATABASE_ID
      );

      // Hot-lead alert. Fire-and-forget: notifyJoinSlack swallows its own
      // errors, so neither the Notion write nor this response can be affected.
      const slackPromise = notifyJoinSlack(env, { firstName, email, superhumanAnswer, trackingId });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(slackPromise);
      }

      // Append row to Intent tab of Google Sheet (Never block on this)
      const intentSheetUrl = env.GOOGLE_SHEET_INTENT_URL || env.GOOGLE_SHEET_WEBHOOK_URL;
      if (intentSheetUrl) {
        const sheetPromise = fetch(intentSheetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tab: "Intent",
            timestamp: new Date().toISOString(),
            firstName,
            email,
            superhumanAnswer,
            trackingId,
            paymentStatus: "Pending",
          }),
        }).catch((err) => console.error("Google Sheet Intent append error:", err));

        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(sheetPromise);
        }
      }

      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(notionPromise);
      } else {
        await notionPromise.catch((err) => console.error("Notion error:", err));
      }

      return json(
        {
          ok: true,
          trackingId,
        },
        200,
        cors
      );
    }

    // Route: Super Human Accelerator application -> its own Notion database.
    // This is the /sh-apply application form, NOT the questionnaire; the
    // questionnaire is /superhuman-questionnaire above.
    if (path.endsWith("/superhuman")) {
      // The rebuilt /sh-apply form (eight questions, one at a time) posts a
      // snake_case payload and is mapped property-by-property below, the same
      // way /waitlist is: the select columns have fixed option sets and free
      // text must never be allowed to invent new options.
      if (data.form_version === "sh-apply-v2") {
        return handleSuperhumanApplication(data, env, cors);
      }
      // Anything else is the previous form's payload (keys already equal to the
      // Notion property names) — left on the schema-driven mapper so an older
      // cached page still lands somewhere while the new one rolls out.
      const res = await createApplication(data, env, cors, env.NOTION_SUPERHUMAN_DATABASE_ID, { Status: "New" });
      if (res.status < 500) return res;
      // Safety net: if that DB isn't shared with the integration (yet), capture the
      // application in the main applications DB instead of losing it.
      const marked = { ...data, "Full name": "SUPER HUMAN — " + (data["Name"] || data["Full name"] || "Applicant") };
      return createApplication(marked, env, cors, env.NOTION_DATABASE_ID);
    }

    // Route: qualify form (/qualifyform) -> its own Notion database.
    // Eleven questions, mapped property-by-property below the same way
    // /superhuman is: this database's select and multi-select columns have
    // fixed option sets, and nothing the browser sends may invent a new one.
    if (path.endsWith("/qualify")) {
      return handleQualify(data, env, cors, ctx);
    }

    // Route: the two grant application forms (/ffg and /stanley) -> one
    // "Grant Applications" Notion database. The route picks the Grant value,
    // so the body cannot choose which grant it is filed under.
    if (path.endsWith("/ffg")) {
      return handleGrantApplication(GRANT_FORMS.ffg, data, env, cors, ctx);
    }
    if (path.endsWith("/stanley")) {
      return handleGrantApplication(GRANT_FORMS.stanley, data, env, cors, ctx);
    }
    if (path.endsWith("/sf-fellowship")) {
      return handleGrantApplication(GRANT_FORMS.sfFellowship, data, env, cors, ctx);
    }

    // Route: Speaker & Mentor Nominations (POST /nominations) ->
    // superhumanfounders.com/nominate/. Its own CORS list, its own rate limit
    // (which fails closed) and its own Notion database. It takes the request
    // rather than only the body because the limiter is per IP.
    if (path.endsWith("/nominations")) {
      return handleNominations(request, data, env, ctx);
    }

    // Route: strategy intake (/strategy) -> the "Client Intake Form" database.
    // Twenty-one written answers, mapped property-by-property below: every
    // column on that database is plain text, and its names are the questions
    // themselves, so the mapping table is the contract with the page.
    // Route: Superhumans partner application (POST /partner-application) ->
    // "Superhumans Partner Applications". The page at
    // superhumanaccelerator.com/application-role posts the Notion column
    // names themselves, plus Lane, Primary seat and Source, so there is
    // nothing to map here: createApplication reads the schema, matches them
    // and answers the honeypot on its own. The route stamps Status = New.
    //
    // The Notion row is the part that must succeed. createApplication only
    // answers 200 once the row is in, so a Notion failure reaches the page
    // and the applicant still has their answers. The alert to Ella hangs off
    // onSaved, which runs after the row exists and cannot take the
    // submission down with it: notifyPartnerEmail never rejects, and
    // waitUntil keeps it off the response the applicant is waiting on.
    //
    // There is deliberately no fallback to a second database, unlike
    // /superhuman and /accelerator. A partner application that lands in the
    // wrong place looks like it worked and is then never read, so a Notion
    // problem is returned to the page instead, where somebody sees it.
    if (path.endsWith("/partner-application")) {
      return handlePartnerApplication(data, env, cors, ctx);
    }

    if (path.endsWith("/strategy")) {
      return handleStrategy(data, env, cors, ctx);
    }

    // Route: content workshop draw (POST /draw-entry) -> its own Notion
    // database. One field that matters, the LinkedIn post, so it is checked
    // here as well as on the page: only a linkedin.com link is accepted.
    if (path.endsWith("/draw-entry")) {
      const post = linkedinPostUrl(data["LinkedIn post"]);
      if (!post) {
        return json({ ok: false, error: "Please paste the link to your LinkedIn post, like https://www.linkedin.com/posts/..." }, 400, cors);
      }
      data = { ...data, "LinkedIn post": post };
      return createApplication(data, env, cors, env.NOTION_DRAW_DATABASE_ID, { Status: "New", Source: "contentworkshop" });
    }

    // Route: Club feedback and testimonials (POST /feedback) -> its own
    // Notion database. Two forms post here: the feedback form at
    // /club/feedback (Source club-feedback) and the video testimonial at
    // /club/testimonial (Source club-testimonial). Email is the only field
    // either one must have -- plus the video link on the testimonial, which
    // is the whole point of that form.
    if (path.endsWith("/feedback")) {
      // The honeypot is answered before anything is checked, so a bot gets
      // the same silent 200 as everywhere else rather than a 400 telling it
      // which field it got wrong.
      if (data._gotcha) {
        return createApplication(data, env, cors, env.NOTION_FEEDBACK_DATABASE_ID, { Status: "New", Source: "club-feedback" });
      }

      /* The 1 to 10 rating is no longer asked for: the week's questions are
         chips now (Ella, 9 Nov). One that still arrives -- an old page left
         open in a tab -- is kept when it is a whole 1 to 10 and dropped when
         it is not, rather than failing a form that no longer has the field.
         Notion's number column would take 7.5 or 40 quite happily, and then
         the average means nothing. */
      const rating = String(data["Rating"] || "").trim();
      if (rating) {
        data = { ...data };
        const whole = /^\d+$/.test(rating) && Number(rating) >= 1 && Number(rating) <= 10;
        if (!whole) delete data["Rating"];
      }

      /* The video is the Testimonial Prize entry, so it has to be something
         we can actually watch: https, on one of the hosts members use. It is
         what the testimonial form exists to collect, so that form cannot be
         sent without it; anywhere else it is optional. */
      const videoRaw = String(data["Video link"] || "").trim();
      if (videoRaw) {
        const cleaned = videoUrl(videoRaw);
        if (!cleaned) return json({ ok: false, error: VIDEO_LINK_ERROR }, 400, cors);
        data = { ...data, "Video link": cleaned };
      } else if (String(data["Source"] || "").trim() === "club-testimonial") {
        return json({ ok: false, error: VIDEO_LINK_ERROR }, 400, cors);
      }

      // The LinkedIn post is a second place the video lives, not the entry,
      // so it is held to the same check as the content workshop draw -- a
      // linkedin.com link or nothing. Empty is fine: it is optional.
      const post = String(data["LinkedIn video post"] || "").trim();
      if (post) {
        const cleaned = linkedinPostUrl(post);
        if (!cleaned) {
          return json({ ok: false, error: "Please paste the link to your LinkedIn post, like https://www.linkedin.com/posts/..." }, 400, cors);
        }
        data = { ...data, "LinkedIn video post": cleaned };
      }

      /* The recommendation link is a convenience, not the entry: the
         recommendation itself is on Ella's profile either way. So a link
         that is not a LinkedIn one is dropped rather than failing a form
         somebody has already filled in. */
      const rec = String(data["LinkedIn recommendation link"] || "").trim();
      if (rec) {
        const cleaned = linkedinPostUrl(rec);
        if (cleaned) data = { ...data, "LinkedIn recommendation link": cleaned };
        else { data = { ...data }; delete data["LinkedIn recommendation link"]; }
      }

      /* The row is in, so tell the channel -- in the background, so a slow
         or broken Slack can neither delay nor fail the submission.
         notifyFormsSlack() never rejects; it logs and swallows. */
      return createApplication(data, env, cors, env.NOTION_FEEDBACK_DATABASE_ID,
        { Status: "New", Source: "club-feedback" },
        (notionUrl) => {
          const posting = notifyFormsSlack(env, data, notionUrl);
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(posting);
        });
    }

    // Route: AI Revenue Accelerator application -> its own Notion database.
    // Same schema-driven mapping as the club form; stamps Status = New so the
    // "Call today" / pipeline views pick fresh applications up.
    if (path.endsWith("/accelerator")) {
      // The page checks the LinkedIn field before it will submit; this is the
      // check that holds when the page is bypassed. Only a link that is there
      // and wrong is refused -- an empty one is the page's business, since
      // nothing is stored either way and an application is too valuable to
      // turn away over a field the form itself already marks required.
      //
      // A link that passes is stored cleaned, so the ?isSelfProfile=true
      // people copy out of the app never reaches Notion.
      if (String(data["LinkedIn"] || "").trim()) {
        const cleaned = linkedinUrl(data["LinkedIn"]);
        if (!cleaned) {
          return json({
            ok: false,
            error: "Please paste your full LinkedIn profile link, like https://www.linkedin.com/in/yourname",
          }, 400, cors);
        }
        data = { ...data, LinkedIn: cleaned };
      }
      const res = await createApplication(data, env, cors, env.NOTION_ACCELERATOR_DATABASE_ID, { Status: "New" });
      if (res.status < 500) return res;
      // Safety net: if the accelerator DB isn't shared with the integration (yet),
      // capture the application in the main applications DB instead of losing it.
      const marked = { ...data, "Full name": "ACCELERATOR — " + (data["Name"] || data["Full name"] || "Applicant") };
      return createApplication(marked, env, cors, env.NOTION_DATABASE_ID);
    }

    // Application submission (club form) -> Notion.
    return createApplication(data, env, cors, env.NOTION_DATABASE_ID);
  },
};

/* One compact post per Club form submission, to the forms channel.
 *
 * Two forms come through /feedback and they want reading differently: the
 * feedback form is a page of answers, the testimonial is a link to watch. So
 * the Source picks the header and the rows, and only what was actually filled
 * in is shown -- an empty answer is left out rather than printed as a dash,
 * because a feedback row with four of twelve answers should look short.
 *
 * Anything that goes wrong in here is logged and swallowed. The form has
 * already succeeded by the time this runs and this must never be the reason
 * it looks like it did not. The webhook URL is a secret and is never logged,
 * not even inside an error message.
 */
const SLACK_ANSWER_MAX = 300;

async function notifyFormsSlack(env, data, notionUrl) {
  const url = env.SLACK_FORMS_WEBHOOK_URL;
  if (!url) {
    console.log("feedback: SLACK_FORMS_WEBHOOK_URL not set, skipping Slack post");
    return;
  }
  // Everything from here down is inside one try: building the message is as
  // capable of throwing on a strange value as sending it is, and neither may
  // surface.
  try {
    const field = (key) => String(data[key] == null ? "" : data[key]).trim();
    // A member's words, escaped for mrkdwn and cut to something a channel can
    // read. The cap is per answer, so one long answer cannot push the rest of
    // them past Slack's own limit on a block.
    const say = (key) => calEsc(clip(field(key), SLACK_ANSWER_MAX));
    // A bare URL can carry the three characters mrkdwn reserves for links.
    const safeUrl = (u) => String(u || "").replace(/[<>|]/g, "");

    const lines = [];
    const row = (label, value) => { if (value) lines.push(`*${label}:* ${value}`); };
    const link = (label, raw) => {
      const value = field(raw);
      if (!value) return;
      lines.push(`*${label}:* <${safeUrl(value)}|${calEsc(clip(value, SLACK_ANSWER_MAX))}>`);
    };

    const testimonial = field("Source") === "club-testimonial";
    const header = testimonial ? "🏆 *New video testimonial*" : "📝 *New feedback*";

    row("Name", say("Name"));
    row("Email", say("Email"));

    if (testimonial) {
      link("Video link", "Video link");
      row("LinkedIn recommendation", say("LinkedIn recommendation"));
      link("LinkedIn video post", "LinkedIn video post");
    } else {
      row("Built so far", say("Built so far"));
      row("Time saved", say("Time saved"));
      row("Slowing me down", say("Slowing me down"));
      row("Would recommend", say("Would recommend"));
      row("Biggest unlock", say("Biggest unlock"));
      row("Favorite teachers", say("Favorite teachers"));
      row("How can we improve", say("How can we improve"));
      row("Learn in last sessions", say("Learn in last sessions"));
      /* The founders are one field of piped lines, which is unreadable in a
         channel and is the kind of thing to go and look at in Notion. The
         count is what tells somebody whether it is worth the trip. */
      const founders = field("Founders to invite")
        .split("\n").map((l) => l.trim()).filter((l) => l !== "").length;
      if (founders) row("Founders invited", String(founders));
    }
    row("OK to feature", say("OK to feature"));

    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: header } },
      { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
    ];
    // Straight to the row, so whoever is reading the channel can act on it.
    if (notionUrl) {
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `<${safeUrl(notionUrl)}|View in Notion →>` }],
      });
    }

    const who = field("Name") || field("Email") || "a member";
    const text = testimonial
      ? `New video testimonial — ${who}`
      : `New feedback — ${who}`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, blocks, unfurl_links: false }),
    });
    // Webhooks answer a plain "ok"; anything else is a rejection worth seeing.
    if (!res.ok) console.log("feedback: Slack post failed", res.status, clip(await res.text(), 200));
  } catch (err) {
    // A network error can quote the URL it was trying to reach - redact it.
    console.log("feedback: Slack post failed", String((err && err.message) || err).split(url).join("[webhook]"));
  }
}

/* The partner application alert: one email, to everybody PARTNER_ALERT_TO
 * names and anybody PARTNER_ALERT_CC does, carrying the answers that decide
 * whether this is worth a call and a link to the row for everything else. An
 * email rather than a Slack post because our Slack plan cannot take new form
 * alerts. Both secrets are comma-separated lists, so a second reader can be
 * added without a deploy. TO is what the alert needs to happen at all; CC is
 * optional.
 *
 * This runs inside ctx.waitUntil() after the row is already in Notion, so it
 * may neither reject nor delay the response. Everything is inside one try:
 * building the message is as capable of throwing on a strange value as
 * sending it is, and neither may surface. No recipient address is ever
 * logged, nor the API key, not even inside an error Resend hands back.
 */
const PARTNER_ALERT_MAX = 300;

/* One of the comma-separated alert secrets -> the addresses in it, trimmed,
   with the empties a trailing or doubled comma leaves behind dropped. */
function partnerAlertList(raw) {
  return String(raw == null ? "" : raw).split(",")
    .map((s) => s.trim()).filter((s) => s !== "");
}

async function notifyPartnerEmail(env, data, notionUrl) {
  // Read before the try, because the redaction in the catch needs them too.
  const to = partnerAlertList(env && env.PARTNER_ALERT_TO);
  const cc = partnerAlertList(env && env.PARTNER_ALERT_CC);
  /* Resend quotes back whichever address it refused, so every one of them
     comes out of anything logged. Longest first: an address that contains a
     shorter one must not be left behind as a half-redacted fragment. */
  const redact = (s) => {
    let out = String(s);
    for (const addr of [...to, ...cc].sort((a, b) => b.length - a.length)) {
      out = out.split(addr).join("[recipient]");
    }
    return out;
  };
  try {
    if (!env.RESEND_API_KEY) {
      console.log("partner-application: alert SKIPPED - RESEND_API_KEY is not set on the worker");
      return;
    }
    const from = onboardingFrom(env);
    if (!from) {
      console.log("partner-application: alert SKIPPED - neither ONBOARDING_FROM nor PORTAL_PASSCODE_FROM is set");
      return;
    }
    if (!to.length) {
      console.log("partner-application: alert SKIPPED - PARTNER_ALERT_TO is not set on the worker");
      return;
    }

    /* Every value is an applicant's typed answer, so it is cut to a length an
       email can carry and escaped before it reaches any markup. The cap is
       per answer, so one long one cannot swamp the rest of them. */
    const field = (key) => clip(String(data[key] == null ? "" : data[key]).trim(), PARTNER_ALERT_MAX);

    const htmlLines = [];
    const textLines = [];
    const row = (label, value) => {
      if (!value) return;
      htmlLines.push(`<p><strong>${htmlEscape(label)}:</strong> ${htmlEscape(value)}</p>`);
      textLines.push(`${label}: ${value}`);
    };
    // A link is hyperlinked words in the HTML and the address in brackets in
    // the text, the same way the onboarding emails do it.
    const link = (label, value) => {
      if (!value) return;
      htmlLines.push(`<p><strong>${htmlEscape(label)}:</strong> ${onboardingLink(value, value)}</p>`);
      textLines.push(`${label}: ${value}`);
    };

    const name = field("Full name") || field("Name");
    const lane = field("Lane");

    row("Name", name);
    row("Email", field("Email"));
    row("Lane", lane);
    row("Seats", field("Seats applied for"));
    row("Hours a week", field("Hours a week"));
    row("Front facing", field("Front facing answer"));
    row("Trial", field("Trial answer"));
    link("LinkedIn", field("LinkedIn"));
    link("Loom", field("Loom link"));
    row("Source", field("Source"));
    if (notionUrl) {
      htmlLines.push(`<p>${onboardingLink(notionUrl, "Open in Notion")}</p>`);
      textLines.push(onboardingLinkText(notionUrl, "Open in Notion"));
    }

    /* Plain text, not escaped: a subject line is not markup, and &#39; in an
       inbox is worse than the apostrophe it came from. */
    const subject = `New partner application: ${name || "Applicant"}`
      + (lane ? ` (${lane})` : "");

    const payload = {
      from,
      to,
      subject,
      html: onboardingHtmlDocument(subject, htmlLines.join("\n")),
      text: textLines.join("\n"),
    };
    // Left off the payload entirely when unset, rather than sent as an [].
    if (cc.length) payload.cc = cc;

    const res = await partnerSendEmail(env, payload);
    if (!res.ok) {
      console.log("partner-application: alert email failed", res.status,
        redact(clip(await res.text(), 200)));
    }
  } catch (err) {
    console.log("partner-application: alert email failed",
      redact(String((err && err.message) || err)));
  }
}

/* ---------------------------------------------------------------------------
 * Partner application safety nets
 *
 * An application is twenty minutes of someone's writing, so losing one is the
 * worst thing this route can do. Three things stand between an applicant and
 * that, and the Notion row is only the second of them:
 *
 *   1. The page keeps every answer in localStorage as it is typed and clears
 *      it only on a 2xx, so a failed submit leaves the answers on screen.
 *   2. THE COPY EMAIL, below. Before the Notion write is attempted at all,
 *      the whole submission is emailed to PARTNER_COPY_TO. If Notion is down,
 *      misconfigured, or rejects the write, the answers are already in an
 *      inbox and the row can be added by hand.
 *   3. If the Notion write then fails, a second short email names the
 *      applicant and what Notion said, so somebody knows to go and do that.
 *
 * None of the three may ever be the reason a submission fails: every one of
 * these functions swallows its own errors, and the only thing that decides
 * what the applicant sees is the Notion write itself.
 * ------------------------------------------------------------------------- */

// Where the full copy and the save-failure note go. Deliberately one fixed
// address and not a list: this is the archive, not the alert.
const PARTNER_COPY_TO = "emc@timerichclub.com";

// Per-answer cap on the copy email. Notion's own rich_text limit is 2000, so
// at this cap the email always carries at least as much as the row would.
const PARTNER_COPY_MAX = 2000;

/* One POST to Resend, shared by the alert, the copy and the failure note, so
   there is a single place the sender and the API key are read. Returns the
   Response rather than throwing on a refusal, so each caller can log what
   Resend said in its own words. Rejects only on a network failure, which
   every caller already catches. */
async function partnerSendEmail(env, payload) {
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

/* Every question and answer the page sent, in the order it sent them, which
   is the order they were asked. The underscore keys are the page's own
   bookkeeping (_gotcha, _loom_points, _note_charge) and are left out, the
   same way the Notion write leaves them out. */
function partnerAnswerRows(data) {
  const rows = [];
  for (const [key, raw] of Object.entries(data || {})) {
    if (key.startsWith("_")) continue;
    const value = String(raw == null ? "" : raw).trim();
    if (!value) continue;
    rows.push([key, clip(value, PARTNER_COPY_MAX)]);
  }
  return rows;
}

/* The copy email: the whole submission, before Notion is touched.
 *
 * Never throws and never logs an answer or an address. A failure here is
 * logged and the submission carries on: a missing copy is bad, but refusing
 * an application because we could not file it is worse.
 */
async function sendPartnerCopyEmail(env, data, at) {
  try {
    if (!env.RESEND_API_KEY) {
      console.log("partner-application: copy SKIPPED - RESEND_API_KEY is not set on the worker");
      return;
    }
    const from = onboardingFrom(env);
    if (!from) {
      console.log("partner-application: copy SKIPPED - neither ONBOARDING_FROM nor PORTAL_PASSCODE_FROM is set");
      return;
    }

    const rows = partnerAnswerRows(data);
    const name = String(data["Full name"] || data["Name"] || "").trim() || "Applicant";
    const when = new Date(Number(at)).toISOString();

    const htmlLines = [`<p><strong>Submitted:</strong> ${htmlEscape(when)}</p>`];
    const textLines = [`Submitted: ${when}`, ""];
    for (const [label, value] of rows) {
      htmlLines.push(`<p><strong>${htmlEscape(label)}:</strong><br/>${htmlEscape(value)}</p>`);
      textLines.push(`${label}: ${value}`);
    }

    const subject = `Partner application copy: ${name}`;
    const res = await partnerSendEmail(env, {
      from,
      to: [PARTNER_COPY_TO],
      subject,
      html: onboardingHtmlDocument(subject, htmlLines.join("\n")),
      text: textLines.join("\n"),
    });
    if (!res.ok) {
      console.log("partner-application: copy email failed", res.status);
      return;
    }
    console.log("partner-application: copy email sent,", rows.length, "answers");
  } catch (err) {
    console.log("partner-application: copy email failed",
      String((err && err.message) || err));
  }
}

/* The second email, sent only when the Notion write failed after the copy
   went out. Short on purpose: the copy email already holds the answers, so
   all this has to do is say whose application needs adding by hand and what
   Notion said. Never throws. */
async function sendPartnerSaveFailedEmail(env, data, detail) {
  try {
    if (!env.RESEND_API_KEY) return;
    const from = onboardingFrom(env);
    if (!from) return;

    const name = String(data["Full name"] || data["Name"] || "").trim() || "Applicant";
    const why = clip(String(detail == null ? "" : detail).trim() || "unknown error", 500);
    const line = `Notion save failed for ${name}: ${why}`;
    const subject = `Notion save failed for ${name}`;

    const res = await partnerSendEmail(env, {
      from,
      to: [PARTNER_COPY_TO],
      subject,
      html: onboardingHtmlDocument(subject,
        `<p>${htmlEscape(line)}</p><p>The full application is in the copy email next to this one, so the row can be added by hand.</p>`),
      text: `${line}\n\nThe full application is in the copy email next to this one, so the row can be added by hand.`,
    });
    if (!res.ok) console.log("partner-application: save-failed email failed", res.status);
  } catch (err) {
    console.log("partner-application: save-failed email failed",
      String((err && err.message) || err));
  }
}

/* POST /partner-application.
 *
 * The order is the whole point: copy first, then Notion, then the alert.
 *
 * The honeypot and the missing-email check are repeated from
 * createApplication rather than left to it, because they decide whether this
 * is a real application at all and nothing should be emailed before that is
 * settled. Both answer exactly as createApplication would, so the page sees
 * no difference.
 *
 * What the applicant sees is decided by the Notion write alone. A failed copy
 * email or a failed alert cannot change it, and a failed Notion write returns
 * createApplication's own response, so the page keeps the answers and shows
 * the wording it always has.
 */
async function handlePartnerApplication(data, env, cors, ctx) {
  if (data && data._gotcha) return json({ ok: true }, 200, cors);
  if (!(data && (data["Email"] || data.email))) {
    return json({ error: "Email is required" }, 400, cors);
  }

  // Awaited, not backgrounded: the copy is the thing that makes an
  // application impossible to lose, so it goes out before the write it is
  // insuring against. One Resend call, and it cannot fail the submission.
  await sendPartnerCopyEmail(env, data, Date.now());

  const res = await createApplication(data, env, cors, env.NOTION_PARTNER_DATABASE_ID,
    { Status: "New" },
    (notionUrl) => {
      /* The row is in, so send the alert -- by email, not Slack: our Slack
         plan cannot take new form alerts. notifyPartnerEmail never rejects,
         and waitUntil keeps it off the response the applicant is waiting
         on. With no ctx (only the tests) the promise is left to settle on
         its own, which is safe for the same reason. */
      const sending = notifyPartnerEmail(env, data, notionUrl);
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sending);
    });

  if (!res.ok) {
    console.log("partner-application: Notion write FAILED", res.status, "- telling the team by email");
    await sendPartnerSaveFailedEmail(env, data, await partnerFailureDetail(res));
  }
  return res;
}

/* What to put after the colon in "Notion save failed for Dana: ...".
 *
 * createApplication answers with its own JSON envelope, {error, detail},
 * where detail is whatever Notion said. Sending that envelope as-is makes the
 * email read like a stack trace, so the useful half is unwrapped: Notion's own
 * words where there are any, the envelope's error where there are not, and the
 * raw body if it is not our JSON at all.
 *
 * Reads from a clone, because the response itself still has to reach the page.
 */
async function partnerFailureDetail(res) {
  let body = "";
  try { body = await res.clone().text(); } catch { return "unknown error"; }
  try {
    const parsed = JSON.parse(body);
    const detail = String(parsed.detail == null ? "" : parsed.detail).trim();
    const error = String(parsed.error == null ? "" : parsed.error).trim();
    if (detail) return clip(detail, 500);
    if (error) return clip(error, 500);
  } catch { }
  return clip(body.trim(), 500) || "unknown error";
}

/* Where a video testimonial is allowed to live. Members send Looms, Drive
   files, YouTube and Vimeo links, and sometimes the LinkedIn post itself.
   The page checks the same list before it will submit; this is the check
   that holds when the page is bypassed. */
const VIDEO_HOSTS = ["loom.com", "drive.google.com", "docs.google.com",
  "youtube.com", "youtu.be", "vimeo.com", "linkedin.com"];
const VIDEO_LINK_ERROR = "Please paste a Loom, Google Drive, YouTube or Vimeo link.";

/* The link, or "" if it is not one we can take. The host is matched on the
   parsed hostname rather than anywhere in the string, so a link merely
   containing "loom.com" is refused, and http is refused with it. The query
   string is kept: it is where YouTube and Drive put the file id. */
function videoUrl(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return "";
  let url;
  try { url = new URL(value); } catch { return ""; }
  if (url.protocol !== "https:") return "";
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const ok = VIDEO_HOSTS.some((h) => host === h || host.endsWith("." + h));
  return ok ? url.toString() : "";
}

/* A link to something on LinkedIn, cleaned, or "" if it is not one. Used by
   the content workshop draw and the Club feedback form, which both take a
   post link off a member and both have to refuse everything else: the whole
   point of the field is that somebody can go and read it. The query string
   goes, so the tracking people copy out of the app never reaches Notion. */
function linkedinPostUrl(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
    if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return "";
    if (u.pathname.length <= 1) return "";
    return u.origin + u.pathname;
  } catch {
    return "";
  }
}

// Generic application intake: reads the target database schema, maps matching
// fields, and always dumps the full submission into the page body.
async function createApplication(data, env, cors, dbId, defaults, onSaved) {
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ error: "Server not configured" }, 500, cors);
  }

  // Anti-spam: silently accept bot submissions (honeypot field filled in).
  if (data._gotcha) return json({ ok: true }, 200, cors);
  if (!data["Email"] && !data.email) {
    return json({ error: "Email is required" }, 400, cors);
  }
  if (defaults) {
    for (const [k, v] of Object.entries(defaults)) {
      if (!String(data[k] || "").trim()) data[k] = v;
    }
  }

  try {
    // 1) Read the database schema to learn property names + types.
    const dbRes = await fetch(
      `https://api.notion.com/v1/databases/${dbId}`,
      { headers: authHeaders(env) }
    );
    if (!dbRes.ok) {
      return json({ error: "Notion DB fetch failed", detail: await dbRes.text() }, 502, cors);
    }
    const db = await dbRes.json();
    const schema = db.properties || {};
    const byLower = {};
    for (const name of Object.keys(schema)) byLower[name.toLowerCase()] = name;
    const titleName = Object.keys(schema).find((n) => schema[n].type === "title");

    // 2) Map known fields to matching columns.
    const properties = {};
    const fullName = String(data["Full name"] || data["Name"] || "Applicant");
    if (titleName) {
      properties[titleName] = { title: [{ text: { content: clip(fullName, 2000) } }] };
    }
    for (const [key, raw] of Object.entries(data)) {
      if (key.startsWith("_")) continue;
      const value = (raw == null ? "" : String(raw)).trim();
      if (!value) continue;
      const propName = byLower[key.toLowerCase()];
      if (!propName || propName === titleName) continue;
      properties[propName] = buildProp(schema[propName].type, value);
    }

    // 3) Full readable dump in the page body (guaranteed capture).
    const children = Object.entries(data)
      .filter(([k, v]) => !k.startsWith("_") && String(v || "").trim())
      .map(([k, v]) => paragraph(`${k}: ${String(v).trim()}`));

    // 4) Create the page.
    const createRes = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({
        parent: { database_id: dbId },
        properties,
        children: children.slice(0, 100), // Notion caps children at 100 per request
      }),
    });
    if (!createRes.ok) {
      return json({ error: "Notion create failed", detail: await createRes.text() }, 502, cors);
    }

    /* The row is in. A route can ask to be told, so it can post the row to a
       channel or anything else of its own. Notion answers with the page it
       made, url included, but that is read in its own try: the row exists
       whether or not the body parses, and a link we cannot read must not
       turn a success into an error. The hook is called in a try for the
       same reason -- it runs after the form has already succeeded. */
    if (typeof onSaved === "function") {
      let notionUrl = null;
      try { notionUrl = (await createRes.json()).url || null; } catch { }
      try { onSaved(notionUrl); } catch (err) {
        console.log("createApplication: onSaved threw", String((err && err.message) || err));
      }
    }
    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// Corner chatbot. Accepts { messages: [{role, content}, ...] }, calls Claude with
// the Time Rich brain as the system prompt, returns { ok, reply }.
async function handleChat(request, env, cors) {
  if (!env.ANTHROPIC_API_KEY) {
    return json({ ok: false, configured: false, error: "Chat isn't switched on yet." }, 200, cors);
  }

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, cors); }

  // Clean + clamp the conversation we received from the browser.
  const incoming = Array.isArray(body.messages) ? body.messages : [];
  const messages = incoming
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: clip(m.content.trim(), MAX_USER_CHARS) }))
    .filter((m) => m.content)
    .slice(-MAX_TURNS);

  if (!messages.length || messages[messages.length - 1].role !== "user") {
    return json({ ok: false, error: "Say something first." }, 400, cors);
  }

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: MAX_OUTPUT_TOKENS,
        system: SYSTEM_PROMPT,
        messages,
      }),
    });

    if (!r.ok) {
      return json({ ok: false, error: "The brain is having a moment. Try again in a sec." }, 502, cors);
    }
    const data = await r.json();
    const reply = (data.content || [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    return json({ ok: true, reply: reply || "Hmm, I blanked. Ask me again?" }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Couldn't reach the brain. Try again." }, 500, cors);
  }
}

// 1:1 AI OS Coaching intake -> the "AI Coaching Intake Form" Notion database.
// Uses an exact field map (this form's columns are known + fixed), including the
// date property and multi-selects. Writes to env.NOTION_COACHING_DATABASE_ID.
async function handleCoaching(request, env, cors) {
  const dbId = env.NOTION_COACHING_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Coaching intake not configured" }, 500, cors);
  }

  let d;
  try { d = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, cors); }
  if (d._gotcha) return json({ ok: true }, 200, cors);           // honeypot: silently accept bots
  if (!d.first_name || !d.email) return json({ ok: false, error: "Missing name or email" }, 400, cors);

  // Form option value -> exact Notion option name (only where they differ), so the
  // tool-agnostic form labels never create duplicate select options in the DB.
  const NORMALIZE = {
    role: { "First-time founder": "First time Founder" },
    ai_stage: {
      "Using daily": "Using Daily",
      "Building systems": "Building Systems",
      "Using AI at the code level": "Leveraging Claude Code",
      "Running scheduled / autonomous agent tasks": "Scheduled Tasks in Cowork",
    },
    blockers: { "Team buy-in": "Team Buy-in" },
  };
  const norm = (f, arr) => (arr || []).map((v) => (NORMALIZE[f] && NORMALIZE[f][v]) || v);
  const rich = (s) => (s ? [{ text: { content: clip(String(s), 2000) } }] : []);
  const opts = (arr) => (arr || []).map((name) => ({ name }));
  const url = (s) => (s ? (/^https?:\/\//i.test(s) ? s : `https://${s}`) : null);

  const properties = {
    "First Name (1)": { title: rich(d.first_name) },
    Email: { email: d.email || null },
    Role: { multi_select: opts(norm("role", d.role)) },
    "How many people on your team? ": { rich_text: rich(d.team_size) },
    "LinkedIn Profile": { url: url(d.linkedin) },
    "Where are you at with AI?": { multi_select: opts(norm("ai_stage", d.ai_stage)) },
    "What's costing you the most time right now?": { rich_text: rich(d.time_drain) },
    "What's holding you back?": { multi_select: opts(norm("blockers", d.blockers)) },
    "What's the ONE thing AI could do that would change your business?": { rich_text: rich(d.one_thing) },
    "What is the cost of you not implementing AI?": { rich_text: rich(d.cost_of_inaction) },
    "Which offer do you want? ": { multi_select: opts(d.offer) },
    "Whats your budget?": { rich_text: rich(d.budget) },
    "Why do you want to work with Ella?": { rich_text: rich(d.why_ella) },
    Status: { select: { name: "New Inquiry" } },
  };
  if (d.start_when) properties["How urgent is this for you?"] = { date: { start: d.start_when } };

  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) return json({ ok: false, error: "Notion create failed", detail: await res.text() }, 502, cors);
    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// Super Human Accelerator waitlist (/accelerator page). Precise field mapping:
// the property names below must match that database's schema exactly.
async function handleWaitlist(request, env, cors) {
  const dbId = env.NOTION_WAITLIST_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Waitlist not configured" }, 500, cors);
  }

  let d;
  try { d = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, cors); }
  if (d._gotcha) return json({ ok: true }, 200, cors);           // honeypot: silently accept bots

  const firstName = String(d.first_name || "").trim();
  const email = String(d.email || "").trim();
  if (!firstName || !email) return json({ ok: false, error: "Missing name or email" }, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  const rich = (s) => (s ? [{ text: { content: clip(String(s), 2000) } }] : []);
  const social = String(d.social_media || "").trim();

  const properties = {
    "First name": { title: rich(firstName) },
    "Email": { email: email },
    "What does your business do, in one line?": { rich_text: rich(d.business) },
    "Which department would you fix first?": { rich_text: rich(d.department) },
  };
  // Notion rejects "" for a url property, so the column is only sent when filled.
  if (social) {
    properties["Social media"] = { url: /^https?:\/\//i.test(social) ? social : `https://${social}` };
  }

  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) return json({ ok: false, error: "Notion create failed", detail: await res.text() }, 502, cors);
    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// ---------------------------------------------------------------------------
// The /os email gate: POST /os-email
// ---------------------------------------------------------------------------
// The overlay on /os asks for an email before the page unlocks. All this route
// does is add the person to Resend as a contact. It deliberately sends them
// nothing: the page is what they came for, and the list is for later.
//
// The page unlocks whatever this answers, so a failure here costs a contact,
// never a reader. That is also why it returns real status codes rather than a
// blanket ok: the page does not read them, but we want them in the logs.
async function handleOsEmail(request, env, cors) {
  if (!env.RESEND_API_KEY) {
    return json({ ok: false, error: "OS email capture not configured" }, 500, cors);
  }

  let d;
  try { d = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400, cors); }
  if (d._gotcha) return json({ ok: true }, 200, cors);           // honeypot: silently accept bots

  const email = String(d.email || "").trim();
  const firstName = String(d.first_name || "").trim();
  if (!isEmail(email) || email.length > 200) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  const contact = { email: email.toLowerCase(), unsubscribed: false };
  if (firstName) contact.first_name = clip(firstName, 100);

  // Resend has two shapes for this. Without an audience id the contact is
  // created on the account; with one it is also filed in that audience. Both
  // take the same body, so the id is the only thing that chooses.
  const audience = String(env.RESEND_OS_AUDIENCE_ID || "").trim();
  const endpoint = audience
    ? `https://api.resend.com/audiences/${encodeURIComponent(audience)}/contacts`
    : "https://api.resend.com/contacts";

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(contact),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // An address we already hold is the ordinary case for a reader whose
      // localStorage was cleared. That is a success, not an error.
      if (res.status !== 409 && !/already (exists|registered)|duplicate/i.test(detail)) {
        console.error("os-email: Resend contact create failed", res.status, clip(detail, 300));
        return json({ ok: false, error: "Resend contact create failed" }, 502, cors);
      }
    }
    return json({ ok: true }, 200, cors);
  } catch (err) {
    console.error("os-email: Resend request threw", String(err));
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// ---------------------------------------------------------------------------
// Grant applications: POST /ffg and POST /stanley
//
// Two public forms, one Notion database ("Grant Applications"). The Grant
// select is what tells them apart, and it is set from the route rather than
// from the body, so a crafted payload cannot file itself under the other
// grant.
//
// Shaped like the other form handlers here: honeypot first, then the two
// fields worth refusing on, then a property-by-property mapping. Like them it
// is not rate limited; the honeypot and the Notion write are the only gates.
//
// Every text value is clipped to Notion's 2000-character rich-text limit, so
// a long answer can never be what fails the write.
// ---------------------------------------------------------------------------
const GRANT_FORMS = {
  ffg: {
    grant: "Female Founder",
    // Property name -> payload key, for the columns only this form has.
    extra: { "Woman founder": "woman_founder", "Lisbon": "lisbon" },
  },
  stanley: {
    grant: "Founders Building in Public",
    extra: {
      "Platforms": "platforms",
      "Built for you": "built_for_you",
      "Posts": "posts",
      "Followers": "followers",
      "Share Stanley": "share_stanley",
    },
  },
  // superhumanfounders.com/fellowship, sponsored by Wispr Flow. Same database
  // and same columns as the Stanley form: the page asks one question fewer
  // (there is no "built for you") and names the sponsor differently, so
  // "Share Stanley" is the column its share_sponsor answer is written to.
  // Nothing here needs a Notion schema change.
  sfFellowship: {
    grant: "Superhuman Founder Fellowship",
    extra: {
      "Platforms": "platforms",
      "Posts": "posts",
      "Followers": "followers",
      "Share Stanley": "share_sponsor",
    },
    // An application is twenty minutes of someone's writing. This form emails
    // the whole thing to the archive address BEFORE Notion is touched, and
    // emails a short note if the write then fails, exactly as
    // /partner-application has since PR #293. The older two forms are left
    // as they are.
    copyEmail: true,
  },
};

/* The copy email for a grant application: every answer, before Notion is
   touched. Shares /partner-application's sender, address and HTML shell.

   Never throws and never decides what the applicant sees. A missing copy is
   bad; refusing an application because we could not file it is worse. */
async function sendGrantCopyEmail(env, form, d) {
  try {
    if (!env.RESEND_API_KEY) {
      console.log("[grant] copy SKIPPED - RESEND_API_KEY is not set on the worker");
      return;
    }
    const from = onboardingFrom(env);
    if (!from) {
      console.log("[grant] copy SKIPPED - neither ONBOARDING_FROM nor PORTAL_PASSCODE_FROM is set");
      return;
    }

    // The payload's own order, which is the order the questions were asked.
    // The underscore keys are the page's bookkeeping and are left out, the
    // same way the Notion write leaves them out.
    const rows = [];
    for (const [key, raw] of Object.entries(d || {})) {
      if (key.startsWith("_")) continue;
      const value = clip(grantText(raw), 2000);
      if (value) rows.push([key, value]);
    }

    const name = grantText(d && d.full_name) || "Applicant";
    const when = new Date().toISOString();
    const htmlLines = [
      `<p><strong>Grant:</strong> ${htmlEscape(form.grant)}</p>`,
      `<p><strong>Submitted:</strong> ${htmlEscape(when)}</p>`,
    ];
    const textLines = [`Grant: ${form.grant}`, `Submitted: ${when}`, ""];
    for (const [label, value] of rows) {
      htmlLines.push(`<p><strong>${htmlEscape(label)}:</strong><br/>${htmlEscape(value)}</p>`);
      textLines.push(`${label}: ${value}`);
    }

    const subject = `${form.grant} application copy: ${name}`;
    const res = await partnerSendEmail(env, {
      from,
      to: [PARTNER_COPY_TO],
      subject,
      html: onboardingHtmlDocument(subject, htmlLines.join("\n")),
      text: textLines.join("\n"),
    });
    if (!res.ok) {
      console.log("[grant] copy email failed", res.status);
      return;
    }
    console.log("[grant] copy email sent,", rows.length, "answers");
  } catch (err) {
    console.log("[grant] copy email failed", String((err && err.message) || err));
  }
}

/* Sent only when the Notion write failed after the copy went out. Short on
   purpose: the copy email already holds the answers, so this only has to say
   whose application needs adding by hand, and what Notion said. */
async function sendGrantSaveFailedEmail(env, form, d, detail) {
  try {
    if (!env.RESEND_API_KEY) return;
    const from = onboardingFrom(env);
    if (!from) return;

    const name = grantText(d && d.full_name) || "Applicant";
    const why = clip(String(detail == null ? "" : detail).trim() || "unknown error", 500);
    const line = `Notion save failed for ${name} (${form.grant}): ${why}`;
    const subject = `Notion save failed for ${name}`;

    const res = await partnerSendEmail(env, {
      from,
      to: [PARTNER_COPY_TO],
      subject,
      html: onboardingHtmlDocument(subject,
        `<p>${htmlEscape(line)}</p><p>The full application is in the copy email next to this one, so the row can be added by hand.</p>`),
      text: `${line}\n\nThe full application is in the copy email next to this one, so the row can be added by hand.`,
    });
    if (!res.ok) console.log("[grant] save-failed email failed", res.status);
  } catch (err) {
    console.log("[grant] save-failed email failed", String((err && err.message) || err));
  }
}

// A checkbox group arrives as an array and is stored as one readable line.
function grantText(value) {
  if (Array.isArray(value)) return value.map((v) => String(v == null ? "" : v).trim()).filter(Boolean).join(", ");
  return String(value == null ? "" : value).trim();
}

async function handleGrantApplication(form, d, env, cors, ctx) {
  const dbId = env.NOTION_GRANTS_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Grant applications not configured" }, 500, cors);
  }
  if (d && d._gotcha) return json({ ok: true }, 200, cors);      // honeypot: silently accept bots

  const fullName = grantText(d && d.full_name);
  const email = grantText(d && d.email);
  if (!fullName) return json({ ok: false, error: "Missing name" }, 400, cors);
  // Notion's email column tops out at 200 characters, so an address longer
  // than that is refused here rather than failing the write later.
  if (!isEmail(email) || email.length > 200) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  const rich = (value) => {
    const text = clip(grantText(value), 2000);
    return text ? [{ text: { content: text } }] : [];
  };

  const properties = {
    "Name": { title: [{ text: { content: clip(fullName, 2000) } }] },
    "Grant": { select: { name: form.grant } },
    "Status": { select: { name: "New" } },
    "Email": { email },
    "Company": { rich_text: rich(d.company) },
    "Stage": { rich_text: rich(d.stage) },
    "Revenue": { rich_text: rich(d.revenue) },
    "Why": { rich_text: rich(d.why) },
    "Show up": { rich_text: rich(d.show_up) },
    "Entry steps": { rich_text: rich(d.entry_steps) },
    "Source": { rich_text: rich(d.source) },
    "Form version": { rich_text: rich(d.form_version) },
  };
  for (const [property, key] of Object.entries(form.extra)) {
    properties[property] = { rich_text: rich(d[key]) };
  }

  // Notion rejects "" for a url column, so LinkedIn is only sent when it
  // looks like a link. Submitted is a created_time property and is never set.
  const linkedin = grantText(d.linkedin);
  if (linkedin && /^(https?:\/\/)?[^\s.]+\.[^\s]{2,}$/i.test(linkedin)) {
    const href = /^https?:\/\//i.test(linkedin) ? linkedin : `https://${linkedin}`;
    properties["LinkedIn"] = { url: clip(href, 2000) };
  }

  // Awaited on purpose, and only for the forms that ask for it: the whole
  // point is that the answers are in an inbox before anything that can fail
  // is attempted. It never throws, so it can never be why a submit fails.
  if (form.copyEmail) await sendGrantCopyEmail(env, form, d);

  let page = null;
  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) {
      const detail = await res.text();
      console.error("[grant] notion write failed:", res.status, detail);
      if (form.copyEmail) {
        await sendGrantSaveFailedEmail(env, form, d, `Notion returned ${res.status}: ${detail}`);
      }
      return json({ ok: false, error: "Could not save the application" }, 500, cors);
    }
    try { page = await res.json(); } catch { /* saved; only the Slack link is lost */ }
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    console.error("[grant] notion write threw:", detail);
    if (form.copyEmail) await sendGrantSaveFailedEmail(env, form, d, detail);
    return json({ ok: false, error: "Could not save the application" }, 500, cors);
  }

  // The row is safe by here, so Slack never changes what the applicant sees.
  notifySlackGrant(env, ctx, {
    grant: form.grant,
    fullName,
    company: grantText(d.company),
    stage: grantText(d.stage),
    revenue: grantText(d.revenue),
    linkedin: properties["LinkedIn"] ? properties["LinkedIn"].url : "",
    // Only the forms that ask it send it, so the line is absent rather than
    // an empty dash on a form that has no such question. extra is keyed by
    // Notion column name, so the payload key is on the value side.
    builtForYou: Object.values(form.extra).includes("built_for_you")
      ? grantText(d.built_for_you)
      : "",
    pageUrl: page && typeof page.url === "string" ? page.url : "",
  });

  return json({ ok: true }, 200, cors);
}

function notifySlackGrant(env, ctx, info) {
  const lines = [
    `*New grant application · ${calEsc(info.grant)}*`,
    `*Name:* ${calEsc(info.fullName) || "—"}`,
    `*Company:* ${calEsc(info.company) || "—"}`,
    `*Stage:* ${calEsc(info.stage) || "—"}`,
    `*Revenue:* ${calEsc(info.revenue) || "—"}`,
    `*LinkedIn:* ${info.linkedin || "—"}`,
  ];
  if (info.builtForYou) lines.push(`*Wants it built for them:* ${calEsc(info.builtForYou)}`);
  if (info.pageUrl) lines.push(`<${info.pageUrl}|Open in Notion>`);

  const text = lines.join("\n");
  const work = postSlackMessage(
    env,
    [{ type: "section", text: { type: "mrkdwn", text } }],
    `New grant application · ${info.grant}`,
    env.SLACK_GRANTS_CHANNEL_ID
  ).catch((err) => {
    // Logged and swallowed: the application is already in Notion.
    console.error("[grant] slack post failed:", err && err.message ? err.message : String(err));
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

// ---------------------------------------------------------------------------
// Speaker & Mentor Nominations: POST /nominations
//
// The form at superhumanfounders.com/nominate/ forks on one question: are you
// nominating yourself, or somebody else? Which fields are required follows
// from that answer, and NOTHING the browser says about the fork is trusted —
// the required set is recomputed here from the Q1 answer, so a crafted payload
// cannot skip the Loom link by claiming it is a peer nomination.
//
// Unlike the grant forms this route is rate limited per IP, and the limiter
// FAILS CLOSED: a missing or unreadable namespace blocks the write. This is a
// public form with no sign-in in front of it, and a nomination that has to be
// sent again a minute later is a much smaller problem than an open write path
// into the database.
//
// Every select and multi-select answer is checked against the option list
// below rather than written as it arrives, so the browser can never invent a
// Notion option. The free text an "Other" option asks for is kept, but in the
// page body rather than in the select, for the same reason.
//
// CORS is its own, narrower list than the Worker-wide ALLOWED_ORIGIN: this
// form only ever posts from superhumanfounders.com (plus 127.0.0.1 while it
// is being built).
// ---------------------------------------------------------------------------
const NOMINATIONS_ORIGINS = [
  "https://superhumanfounders.com",
  "https://www.superhumanfounders.com",
];

function nominationsCors(request) {
  const origin = String(request.headers.get("Origin") || "").trim();
  const allowed = NOMINATIONS_ORIGINS.includes(origin) ||
    /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin);
  return {
    // An origin that is not on the list gets the canonical one back, which the
    // browser then refuses — the same shape corsHeaders() uses.
    "Access-Control-Allow-Origin": allowed ? origin : NOMINATIONS_ORIGINS[0],
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

const NOMINATIONS_MAX_POSTS = 8;         // per IP, per 10-minute window

/* Fails closed, unlike portalRateLimited: no namespace, an unreadable key or a
 * failed write all mean "no". See the header comment above for why. */
async function nominationsRateLimited(request, env) {
  const kv = env.PORTAL_LOGIN_RL;
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return true;

  const window = Math.floor(Date.now() / 1000 / PORTAL_LOGIN_WINDOW_SECONDS);
  const key = `nominations:${portalLoginIp(request)}:${window}`;

  let count = 0;
  try {
    count = Number(await kv.get(key)) || 0;
  } catch {
    return true;
  }
  if (count >= NOMINATIONS_MAX_POSTS) return true;

  try {
    await kv.put(key, String(count + 1), { expirationTtl: PORTAL_LOGIN_WINDOW_SECONDS + 60 });
  } catch {
    return true;
  }
  return false;
}

// The option sets, exactly as the page offers them. A select answer that is
// not on its list is refused rather than coerced: it means the page and the
// Worker have drifted apart, which is worth seeing rather than papering over.
const NOMINATIONS_SELECTS = {
  nominating: ["Myself", "Someone else"],
  know_them: [
    "I learned from their posts or videos",
    "I took their course or workshop",
    "I've worked with them",
    "We're friends or peers",
    "Other",
  ],
  tell_them: ["Yes, tell them it was me", "No, keep me anonymous"],
  lane: [
    "Go-to-market",
    "Visibility and social",
    "AI systems that grow revenue",
    "Something else",
  ],
  audience_type: ["B2B", "B2C", "Both"],
  format: ["Live build", "Breakout mentor", "Open to either"],
  platform: [
    "LinkedIn",
    "Substack or newsletter",
    "YouTube",
    "Instagram",
    "TikTok",
    "X",
    "Podcast",
    "Own community",
    "Other",
  ],
  audience_band: [
    "Under 1,000",
    "1,000 to 5,000",
    "5,000 to 25,000",
    "25,000 to 100,000",
    "Over 100,000",
    "Not sure",
  ],
  heard_from: [
    "Time Rich Substack",
    "LinkedIn",
    "A community I'm in",
    "A friend or colleague",
    "Wispr Flow",
    "Other",
  ],
  share_ok: ["Yes", "Ask me first"],
};

/* Notion refuses a comma inside a select or multi_select option name. Where
 * the form's own wording has one, the database option is spelled without it,
 * and the two spellings meet here and nowhere else — the arrangement
 * BQ_STANLEY_CONTENT_BUILD_NOTION already uses for the questionnaire.
 *
 * THE FORM IS UNTOUCHED. "Under 1,000" is what the person reads, what the
 * page posts, what the option lists above validate against, and what the
 * team email and the page body both show. Only the option name written to a
 * select or multi_select column changes. An answer with no entry here is
 * written exactly as it arrived.
 *
 * Keyed by the payload field, not the Notion column, so the comma-free
 * spelling sits next to the answers it belongs to. */
const NOMINATIONS_NOTION_NAMES = {
  audience_band: {
    "Under 1,000": "Under 1K",
    "1,000 to 5,000": "1K to 5K",
    "5,000 to 25,000": "5K to 25K",
    "25,000 to 100,000": "25K to 100K",
    "Over 100,000": "Over 100K",
    // "Not sure" has no comma and needs no second spelling.
  },
  commitments: {
    "Teach, not pitch": "Teach not pitch",
  },
};

/* One answer, spelled the way the database wants it. */
function nominationsOption(field, value) {
  const map = NOMINATIONS_NOTION_NAMES[field];
  return (map && map[value]) || value;
}

const NOMINATIONS_MULTIS = {
  commitments: [
    "Outline and prompts 14 days before",
    "One prep call",
    "Pep-talk video",
    "Post about my session once",
    "Teach, not pitch",
  ],
  timing: ["February", "March", "Any week works", "Not sure yet"],
  partner_interest: [
    "Partner my community with Time Rich Club",
    "Earn commission by referring founders to the accelerator",
    "Earn commission by introducing sponsors or community partners",
    "Not right now",
  ],
};

// Which of the url keys are links, and the per-field caps. Anything longer is
// cut here rather than refused: a nomination is somebody's writing, and the
// answer that was too long is still worth having.
const NOMINATIONS_URLS = [
  "nominator_linkedin", "nominee_linkedin", "nominee_website", "loom", "public_link",
];
const NOMINATIONS_LONG = ["taught_you", "session_outcome"];
const NOMINATIONS_CAP_LONG = 2000;
const NOMINATIONS_CAP_SHORT = 300;
const NOMINATIONS_CAP_URL = 500;
const NOMINATIONS_CAP_EMAIL = 200;

function nominationsCap(key) {
  if (NOMINATIONS_LONG.includes(key)) return NOMINATIONS_CAP_LONG;
  if (NOMINATIONS_URLS.includes(key)) return NOMINATIONS_CAP_URL;
  if (key === "nominator_email" || key === "nominee_email") return NOMINATIONS_CAP_EMAIL;
  return NOMINATIONS_CAP_SHORT;
}

function nominationsText(value, key) {
  const raw = Array.isArray(value)
    ? value.map((v) => String(v == null ? "" : v).trim()).filter(Boolean).join(", ")
    : String(value == null ? "" : value).trim();
  return clip(raw, nominationsCap(key || ""));
}

function nominationsList(value, allowed) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const v = String(raw == null ? "" : raw).trim();
    if (!allowed.includes(v) || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

/* A link, or "" when it is not one. Notion refuses "" for a url column, so the
 * property is left off entirely rather than sent empty. */
function nominationsUrl(value) {
  let v = String(value == null ? "" : value).trim();
  if (!v) return "";
  if (!/^https?:\/\//i.test(v)) v = `https://${v.replace(/^\/+/, "")}`;
  let parsed;
  try {
    parsed = new URL(v);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (!/^[^\s.]+(\.[^\s.]+)+$/.test(parsed.hostname)) return "";
  return clip(parsed.href, NOMINATIONS_CAP_URL);
}

/* The required set, computed here from the Q1 answer and never from the body's
 * own idea of which path it is on. */
function nominationsRequired(self) {
  const both = [
    "nominee_name", "nominee_linkedin", "based_in",
    "lane", "audience_type", "format",
    "platform", "audience_band", "timing", "heard_from",
  ];
  return self
    ? both.concat(["nominee_email", "session_outcome", "result", "loom", "commitments", "share_ok"])
    : both.concat(["nominator_name", "nominator_email", "know_them", "taught_you", "tell_them"]);
}

async function handleNominations(request, d, env, ctx) {
  const cors = nominationsCors(request);

  // Before anything is read: a public write path with no sign-in in front of
  // it is the one place a limiter has to come first.
  if (await nominationsRateLimited(request, env)) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  if (d && d._gotcha) return json({ ok: false, error: "Rejected" }, 400, cors);

  const dbId = String((env && env.NOMINATIONS_NOTION_DB) || "").trim();
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "not configured" }, 503, cors);
  }

  const body = (d && typeof d === "object") ? d : {};

  // ---- the fork, decided here -------------------------------------------
  const nominating = nominationsText(body.nominating, "nominating");
  if (!NOMINATIONS_SELECTS.nominating.includes(nominating)) {
    return json({ ok: false, error: "Tell us who you are nominating" }, 400, cors);
  }
  const self = nominating === "Myself";

  // ---- every field, capped ----------------------------------------------
  const v = {};
  for (const key of [
    "nominator_name", "nominator_email", "know_them", "know_them_other", "taught_you", "tell_them",
    "nominee_name", "nominee_email", "based_in",
    "lane", "lane_other", "audience_type", "format",
    "session_outcome", "result",
    "platform", "platform_other", "audience_band", "community",
    "heard_from", "heard_from_other", "share_ok", "form_version",
  ]) {
    v[key] = nominationsText(body[key], key);
  }
  for (const key of NOMINATIONS_URLS) v[key] = nominationsUrl(body[key]);
  v.nominating = nominating;
  v.commitments = nominationsList(body.commitments, NOMINATIONS_MULTIS.commitments);
  v.timing = nominationsList(body.timing, NOMINATIONS_MULTIS.timing);
  v.partner_interest = nominationsList(body.partner_interest, NOMINATIONS_MULTIS.partner_interest);
  v.linkedin_label = body.linkedin_label === true;
  v.substack_optin = body.substack_optin === true;

  // ---- validation --------------------------------------------------------
  //
  // The links go first. nominationsUrl() empties anything that is not one, so
  // a Loom link with a typo in it would otherwise be reported as a question
  // nobody answered, which is not what happened and not what to tell them.
  for (const key of NOMINATIONS_URLS) {
    const sent = String(body[key] == null ? "" : body[key]).trim();
    if (sent && !v[key]) {
      return json({ ok: false, error: `Invalid URL for ${key}` }, 400, cors);
    }
  }

  const required = nominationsRequired(self);
  const missing = [];
  for (const key of required) {
    const value = v[key];
    if (Array.isArray(value) ? value.length === 0 : !value) missing.push(key);
  }
  // All five commitments, not just one, when they are asked for at all.
  if (self && v.commitments.length && v.commitments.length < NOMINATIONS_MULTIS.commitments.length) {
    missing.push("commitments");
  }
  if (missing.length) {
    return json({ ok: false, error: "Missing required fields", fields: missing.sort() }, 400, cors);
  }

  for (const [key, options] of Object.entries(NOMINATIONS_SELECTS)) {
    if (v[key] && !options.includes(v[key])) {
      return json({ ok: false, error: `Unexpected answer for ${key}` }, 400, cors);
    }
  }

  // Notion's email column tops out at 200 characters. An address longer than
  // that is REFUSED rather than cut: a truncated address looks like an address
  // and reaches nobody, which is worse than saying no.
  for (const key of ["nominator_email", "nominee_email"]) {
    const sent = String(body[key] == null ? "" : body[key]).trim();
    if (sent.length > NOMINATIONS_CAP_EMAIL || (v[key] && !isEmail(v[key]))) {
      return json({ ok: false, error: "Invalid email" }, 400, cors);
    }
  }

  // ---- the row -----------------------------------------------------------
  const rich = (value) => {
    const text = clip(String(value == null ? "" : value), NOMINATIONS_CAP_LONG);
    return text ? [{ text: { content: text } }] : [];
  };
  // Every multi_select value is spelled for the database on the way out.
  const names = (field, values) => ({
    multi_select: values.map((value) => ({ name: clip(nominationsOption(field, value), 100) })),
  });

  const properties = {
    "Name": { title: [{ text: { content: clip(v.nominee_name, 2000) } }] },
    "Nominated by": { rich_text: rich(self ? "Self" : v.nominator_name) },
    // The database says Self or Peer. The form says Myself or Someone else,
    // because that is how the question reads to the person answering it;
    // the two vocabularies meet here and nowhere else.
    "Self or peer": { select: { name: self ? "Self" : "Peer" } },
    "B2B or B2C": { select: { name: v.audience_type } },
    "Format": { select: { name: v.format } },
    "Based in": { rich_text: rich(v.based_in) },
    "Session outcome": { rich_text: rich(v.session_outcome) },
    "Result": { rich_text: rich(v.result) },
    "Audience band": { select: { name: nominationsOption("audience_band", v.audience_band) } },
    "Community": { rich_text: rich(v.community) },
    "Commitments": names("commitments", v.commitments),
    "LinkedIn label": { checkbox: v.linkedin_label },
    "Timing": names("timing", v.timing),
    "Partner interest": names("partner_interest", v.partner_interest),
    "Share OK": v.share_ok ? { select: { name: v.share_ok } } : { select: null },
    // "No, keep me anonymous" is the nominator's answer, so it can only ever
    // be true on a peer nomination.
    "Anonymous": { checkbox: !self && v.tell_them === "No, keep me anonymous" },
    "Substack opt-in": { checkbox: v.substack_optin },
    // The database's Status options are New, Scored, Call, Yes, Next cohort
    // and No. Everything after New is set by hand as nominations are read,
    // so this route only ever writes the first one.
    "Status": { select: { name: "New" } },
    "Score": { number: null },
    "Submitted": { date: { start: new Date().toISOString() } },
  };

  // Lane, Platform and Heard from keep their fixed option; the free text an
  // "Other" answer carries is in the page body, so the select list never grows
  // a one-off option nobody will filter on.
  properties["Lane"] = { select: { name: v.lane } };
  properties["Platform"] = { select: { name: v.platform } };
  properties["Heard from"] = { select: { name: v.heard_from } };

  // Notion refuses "" for email and url columns, so each one is sent only when
  // there is something to send.
  if (v.nominator_email) properties["Nominator email"] = { email: v.nominator_email };
  if (v.nominee_linkedin) properties["LinkedIn"] = { url: v.nominee_linkedin };
  if (v.nominee_website) properties["Website"] = { url: v.nominee_website };
  if (v.loom) properties["Loom"] = { url: v.loom };
  if (v.public_link) properties["Public link"] = { url: v.public_link };

  // Everything, in the order it was asked, as the page body. This is where the
  // answers the columns have no room for live: the nominee's own email on a
  // peer nomination, how the nominator knows them, what they were taught, and
  // the free text behind any "Other".
  const rows = [
    ["Nominating", v.nominating],
    ["Nominator name", v.nominator_name],
    ["Nominator email", v.nominator_email],
    ["Nominator LinkedIn", v.nominator_linkedin],
    ["How they know them", v.know_them === "Other" ? v.know_them_other : v.know_them],
    ["What they taught them", v.taught_you],
    ["Can we tell them", v.tell_them],
    ["Nominee name", v.nominee_name],
    ["Nominee email", v.nominee_email],
    ["Nominee LinkedIn", v.nominee_linkedin],
    ["Website", v.nominee_website],
    ["Based in", v.based_in],
    ["Lane", v.lane === "Something else" && v.lane_other ? `Something else: ${v.lane_other}` : v.lane],
    ["B2B or B2C", v.audience_type],
    ["Format", v.format],
    ["Session outcome", v.session_outcome],
    ["Result", v.result],
    ["Platform", v.platform === "Other" && v.platform_other ? `Other: ${v.platform_other}` : v.platform],
    ["Audience band", v.audience_band],
    ["Community", v.community],
    ["Loom", v.loom],
    ["Public link", v.public_link],
    ["Commitments", v.commitments.join(", ")],
    ["LinkedIn label", v.linkedin_label ? "Yes" : ""],
    ["Timing", v.timing.join(", ")],
    ["Partner interest", v.partner_interest.join(", ")],
    ["Heard from", v.heard_from === "Other" && v.heard_from_other ? `Other: ${v.heard_from_other}` : v.heard_from],
    ["Share OK", v.share_ok],
    ["Substack opt-in", v.substack_optin ? "Yes" : ""],
    ["Form version", v.form_version],
  ].filter(([, value]) => value);

  const children = rows.map(([label, value]) => paragraph(`${label}: ${value}`));

  // A nomination is several minutes of somebody's writing, so it goes to the
  // team inbox BEFORE anything that can fail is attempted — the same order
  // /sf-fellowship settled on. Whether that worked is remembered, because
  // together with the Notion write it is the whole answer to "was this
  // nomination captured anywhere at all". It never throws.
  const emailed = await sendNominationEmail(env, v, rows);

  let page = null;
  let notionFailure = "";                 // "" means the row went in
  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties, children }),
    });
    if (res.ok) {
      try { page = await res.json(); } catch { /* saved; only the Slack link is lost */ }
    } else {
      notionFailure = await notionFailureReason(res);
    }
  } catch (err) {
    // A runtime failure, not anything the nominator typed.
    notionFailure = clip(String((err && err.message) || "unknown error"), 200);
  }

  if (notionFailure) {
    console.error("[nominations] notion write failed:", notionFailure);

    // The row is not in the database. The copy in the inbox is now the only
    // record there is, so the team is told the row has to be added by hand —
    // and if the first email never went out, this is the last chance to
    // capture the answers at all, which is why it carries them again.
    const told = await sendNominationEmail(env, v, rows, { notionFailed: notionFailure });

    // Only when NOTHING captured it does the nominator hear about this.
    // Their answers then exist nowhere but their own browser, and the page
    // keeps them so the nomination can be sent again.
    if (!emailed && !told) {
      return json({ ok: false, error: "Could not save the nomination" }, 500, cors);
    }

    // Otherwise the nomination IS safe, in an inbox, and the person who
    // wrote it has nothing to do differently: they see the thank-you page.
    // Slack is skipped, because there is no row to link to.
    return json({ ok: true, saved: false }, 200, cors);
  }

  // The row is safe by here, so Slack can never change what anybody sees.
  const work = notifyNominationsSlack(env, v, page && typeof page.url === "string" ? page.url : "");
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);

  return json({ ok: true }, 200, cors);
}

/* What to say in the log when Notion refuses a write.
 *
 * Notion answers with a JSON body whose message quotes the thing it did not
 * like, which on this route is somebody's answer to a question. Only the
 * status and Notion's own error code are returned; the body is never read
 * into the log, so no part of a nomination can end up in a log tail. */
async function notionFailureReason(res) {
  let code = "";
  try {
    const body = await res.json();
    if (body && typeof body.code === "string") code = body.code;
  } catch { /* not JSON, so there is nothing safe to quote */ }
  return `status ${res.status}` + (code ? ` (${clip(code, 60)})` : "");
}

/* The team's copy of a nomination: every answer, before Notion is touched.
 *
 * Returns true ONLY when Resend accepted it. Skipped in silence when
 * NOMINATIONS_TEAM_INBOX is empty, which is its default — and a skip returns
 * false, because "nobody was emailed" and "the email failed" mean the same
 * thing to the caller: this nomination is not in an inbox.
 *
 * Never throws, never logs an answer or an address, and is never on its own
 * the reason a nomination fails.
 *
 * With opts.notionFailed it is the second send, after Notion refused the
 * row: same answers, plus the line saying the row has to be added by hand. */
async function sendNominationEmail(env, v, rows, opts) {
  // Set only on the second send, after Notion refused the row.
  const notionFailed = (opts && opts.notionFailed) || "";
  try {
    const to = String((env && env.NOMINATIONS_TEAM_INBOX) || "").trim();
    if (!to) return false;
    if (!env.RESEND_API_KEY) {
      console.log("[nominations] team email SKIPPED - RESEND_API_KEY is not set");
      return false;
    }
    const from = onboardingFrom(env);
    if (!from) {
      console.log("[nominations] team email SKIPPED - no sender is set");
      return false;
    }

    const who = v.nominee_name || "a nominee";
    const base = v.nominating === "Myself"
      ? `Nomination (self): ${who}`
      : `Nomination: ${who}`;
    const subject = notionFailed ? `Notion write failed - ${base}` : base;

    const when = new Date().toISOString();
    const htmlLines = [];
    const textLines = [];

    // The line the team is looking for. The reason is Notion's status and
    // its own error code, never an answer: notionFailureReason() never
    // reads the response body.
    if (notionFailed) {
      const line = `Notion write failed (${notionFailed}). This nomination is NOT in the database` +
        ` - please add it by hand from the answers below.`;
      htmlLines.push(`<p><strong>${htmlEscape(line)}</strong></p>`);
      textLines.push(line, "");
    }

    htmlLines.push(`<p><strong>Submitted:</strong> ${htmlEscape(when)}</p>`);
    textLines.push(`Submitted: ${when}`, "");
    for (const [label, value] of rows) {
      htmlLines.push(`<p><strong>${htmlEscape(label)}:</strong><br/>${htmlEscape(value)}</p>`);
      textLines.push(`${label}: ${value}`);
    }

    const res = await partnerSendEmail(env, {
      from,
      to: to.split(",").map((s) => s.trim()).filter(Boolean),
      subject,
      html: onboardingHtmlDocument(subject, htmlLines.join("\n")),
      text: textLines.join("\n"),
    });
    if (!res.ok) {
      console.log("[nominations] team email failed", res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.log("[nominations] team email failed", String((err && err.message) || err));
    return false;
  }
}

/* The Slack alert, on the Time Rich Forms webhook, and only when
 * NOMINATIONS_SLACK_ENABLED reads exactly "true". Off by default.
 *
 * Everything is inside one try: building the message can throw on a strange
 * value as readily as sending it can, and neither may surface. The webhook
 * URL is a secret and is redacted out of anything logged, including an error
 * that quotes the address it was trying to reach. */
async function notifyNominationsSlack(env, v, pageUrl) {
  const url = env && env.SLACK_FORMS_WEBHOOK_URL;
  if (String(env && env.NOMINATIONS_SLACK_ENABLED) !== "true") return;
  if (!url) {
    console.log("[nominations] SLACK_FORMS_WEBHOOK_URL not set, skipping Slack post");
    return;
  }
  try {
    const say = (value) => calEsc(clip(String(value == null ? "" : value), SLACK_ANSWER_MAX));
    const safeUrl = (u) => String(u || "").replace(/[<>|]/g, "");
    const lines = [];
    const row = (label, value) => { if (value) lines.push(`*${label}:* ${say(value)}`); };

    const self = v.nominating === "Myself";
    lines.push(self ? "🙋 *New self-nomination*" : "📣 *New nomination*");
    row("Nominee", v.nominee_name);
    if (!self) row("Nominated by", v.tell_them === "No, keep me anonymous" ? "Anonymous" : v.nominator_name);
    row("Lane", v.lane === "Something else" && v.lane_other ? `Something else: ${v.lane_other}` : v.lane);
    row("Format", v.format);
    row("Based in", v.based_in);
    row("Platform", v.platform);
    row("Audience", v.audience_band);
    if (v.nominee_linkedin) lines.push(`*LinkedIn:* ${safeUrl(v.nominee_linkedin)}`);
    if (v.loom) lines.push(`*Loom:* ${safeUrl(v.loom)}`);
    row("Timing", v.timing.join(", "));

    const blocks = [{ type: "section", text: { type: "mrkdwn", text: lines.join("\n") } }];
    if (pageUrl) {
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `<${safeUrl(pageUrl)}|View in Notion →>` }],
      });
    }

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `${self ? "New self-nomination" : "New nomination"} — ${v.nominee_name || "a nominee"}`,
        blocks,
        unfurl_links: false,
      }),
    });
    if (!res.ok) console.log("[nominations] Slack post failed", res.status, clip(await res.text(), 200));
  } catch (err) {
    console.log("[nominations] Slack post failed",
      String((err && err.message) || err).split(url).join("[webhook]"));
  }
}

// Super Human Accelerator application (/sh-apply, form_version "sh-apply-v2").
// Precise field mapping — the property names and select option names below must
// match the live "Super Human Accelerator Applications" schema exactly.
// Deliberately does NOT write: Call time and Video watched (set later by the
// booking webhook / player events), Track preference (the six-or-ten-weeks
// question is gone from the form; the column is left in place, unwritten), or
// any of the old form's columns.
const SH_DEPARTMENTS = [
  "Sales",
  "Marketing & content",
  "Delivery / client success",
  "Operations & admin",
  "Finance",
  "Hiring & team",
  "Not sure yet",
];
const SH_COACHING = ["Yes", "No", "Tell me more"];

async function handleSuperhumanApplication(d, env, cors) {
  const dbId = env.NOTION_SUPERHUMAN_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Super Human application not configured" }, 500, cors);
  }
  if (d._gotcha) return json({ ok: true }, 200, cors);            // honeypot: silently accept bots

  const firstName = String(d.first_name || "").trim();
  const email = String(d.email || "").trim();
  if (!firstName || !email) return json({ ok: false, error: "Missing name or email" }, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  const rich = (s) => {
    const v = String(s == null ? "" : s).trim();
    return v ? [{ text: { content: clip(v, 2000) } }] : [];
  };
  // Only ever write an option the database already has; an unexpected value is
  // dropped rather than silently creating a new select option.
  const pick = (value, allowed) => {
    const v = String(value == null ? "" : value).trim();
    return allowed.includes(v) ? { select: { name: v } } : null;
  };
  const e164 = (s) => {
    const v = String(s || "").replace(/[\s()\-.]/g, "");
    return /^\+[1-9]\d{7,14}$/.test(v) ? v : null;
  };
  const link = (s) => {
    const v = String(s || "").trim();
    if (!v) return null;
    return /^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`;
  };

  const properties = {
    "Name": { title: rich(firstName) },
    "Email": { email: email },
    "Business": { rich_text: rich(d.business) },
    "Outcome": { rich_text: rich(d.outcome) },
    "Coaching focus": { rich_text: rich(d.coaching_focus) },
    // Optional on the form. rich() turns a blank into [], which Notion accepts
    // as an empty cell -- but the column itself has to exist on the database
    // or this create 400s and every application is lost, not just this field.
    "Referred by": { rich_text: rich(d.referred_by) },
    "Source": { rich_text: rich(d.source) },
    "Status": { select: { name: "New" } },
  };
  // Notion rejects "" for phone_number / url, so those columns are only sent
  // when there is a real value to send.
  const phone = e164(d.phone);
  if (phone) properties["Phone"] = { phone_number: phone };
  // Q4 is optional and has two modes: a LinkedIn profile, or - for anyone who
  // said they don't use LinkedIn - a website or Instagram link. The form sends
  // whichever one it collected, so each lands in its own column.
  const linkedin = link(d.linkedin);
  if (linkedin) properties["LinkedIn"] = { url: linkedin };
  const website = link(d.website);
  if (website) properties["Website"] = { url: website };

  // Department takes several answers, so it is a Notion multi_select. Values are
  // filtered against the known list for the same reason pick() does it — an
  // unexpected one is dropped rather than silently creating a new option — and
  // deduped, because Notion rejects a multi_select carrying the same name twice.
  const departments = [...new Set(
    (Array.isArray(d.department) ? d.department : [d.department])
      .map((v) => String(v == null ? "" : v).trim())
      .filter((v) => SH_DEPARTMENTS.includes(v))
  )];
  if (departments.length) {
    properties["Department"] = { multi_select: departments.map((name) => ({ name })) };
  }
  const coaching = pick(d.coaching, SH_COACHING);
  if (coaching) properties["1:1 coaching"] = coaching;

  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) return json({ ok: false, error: "Notion create failed", detail: await res.text() }, 502, cors);
    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// Qualify form (/qualifyform). Precise field mapping - the property names and
// option names below must match the live qualify database's schema exactly.
// Everything the form can send is either a title, an email, a url, or one of the
// fixed option sets here; there is no free text on this form at all.
// Straight apostrophe in "I'm" - that is the character the Notion option uses,
// and a curly one here would be silently dropped instead of written.
const Q_MEMBER = ["I'm already part of it", "Not interested", "Tell me more"];
const Q_REFERRALS = ["Yes", "No", "Tell me more"];
const Q_US_BASED = ["Yes", "No"];
const Q_ROLES = [
  "Founder / Co-founder",
  "CEO",
  "COO / President",
  "CFO / Finance lead",
  "CMO / Marketing lead",
  "CRO / Sales lead",
  "CTO / Engineering lead",
  "Head of People / HR",
  "Other",
];
const Q_TEAM_SIZES = [
  "Self employed",
  "1-2",
  "3-5",
  "5-10",
  "10-20",
  "20-50",
  "50-100",
  "100+",
  "I work for a company with 100+",
];
const Q_REVENUE = ["Pre-revenue", "Under 1M", "1M - 5M", "5M - 20M", "20M - 100M", "100M+"];
const Q_FUNDING = ["Bootstrapped", "Pre-seed / Seed", "Series A", "Series B", "Series C+", "Public"];
const Q_INDUSTRIES = [
  "E-commerce / Retail",
  "SaaS / Software",
  "Fintech",
  "Healthcare / HealthTech",
  "HR / People Ops / Recruiting",
  "Legal / LegalTech",
  "Marketing / Advertising",
  "Sales / RevOps",
  "Real Estate / PropTech",
  "Manufacturing",
  "Logistics / Supply Chain",
  "Education / EdTech",
  "Media / Entertainment",
  "Gaming",
  "Hospitality / Travel",
  "Food and Beverage / CPG",
  "Insurance / InsurTech",
  "Construction",
  "Energy / CleanTech",
  "Agriculture / AgTech",
  "Automotive / Mobility",
  "Telecom",
  "Nonprofit / Government",
  "Professional Services / Consulting",
  "Cybersecurity",
  "AI / ML / Data",
  "Developer Tools / Infra",
  "Biotech / Life Sciences",
  "Crypto / Web3",
  "Fitness / Wellness",
  "Beauty / Personal Care",
  "Fashion / Apparel",
  "Other",
];
const Q_APPLIES = [
  "We hire or pay people outside our country",
  "We ship physical products internationally",
  "We sell across multiple US states or countries",
  "We offer employee health benefits",
  "We have our own website or app codebase",
  "We have raised venture funding",
];

async function handleQualify(d, env, cors, ctx) {
  const dbId = env.NOTION_QUALIFY_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Qualify form not configured" }, 500, cors);
  }
  if (d._gotcha) return json({ ok: true }, 200, cors);            // honeypot: silently accept bots

  const name = String(d.name || "").trim();
  const email = String(d.email || "").trim();
  if (!name || !email) return json({ ok: false, error: "Missing name or email" }, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  const rich = (s) => {
    const v = String(s == null ? "" : s).trim();
    return v ? [{ text: { content: clip(v, 2000) } }] : [];
  };
  // Only ever write an option the database already has; an unexpected value is
  // dropped rather than silently creating a new select option.
  const pick = (value, allowed) => {
    const v = String(value == null ? "" : value).trim();
    return allowed.includes(v) ? { select: { name: v } } : null;
  };
  // The multi-select twin of pick(). Takes the array the form sends - and
  // degrades to a comma-separated string if anything ever posts one - keeps
  // only options the database already has, drops duplicates, and returns null
  // when nothing survives so the column is omitted rather than sent blank.
  const picks = (value, allowed) => {
    const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
    const names = [];
    for (const item of list) {
      const v = String(item == null ? "" : item).trim();
      if (allowed.includes(v) && names.indexOf(v) === -1) names.push(v);
    }
    return names.length ? { multi_select: names.map((name) => ({ name })) } : null;
  };
  const link = (s) => {
    const v = String(s || "").trim();
    if (!v) return null;
    return /^https?:\/\//i.test(v) ? v : `https://${v.replace(/^\/+/, "")}`;
  };

  const properties = {
    "Name": { title: rich(name) },
    "Email": { email: email },
  };
  // Notion rejects "" for a url property, so that column is only sent when
  // there is a real value to send.
  const linkedin = link(d.linkedin);
  if (linkedin) properties["LinkedIn"] = { url: linkedin };

  const member = pick(d.member, Q_MEMBER);
  if (member) properties["Time Rich member"] = member;
  const role = pick(d.role, Q_ROLES);
  if (role) properties["Your role"] = role;
  const teamSize = pick(d.team_size, Q_TEAM_SIZES);
  if (teamSize) properties["Team size"] = teamSize;
  const revenue = pick(d.revenue, Q_REVENUE);
  if (revenue) properties["Annual revenue"] = revenue;
  const funding = pick(d.funding, Q_FUNDING);
  if (funding) properties["Funding raised"] = funding;
  const usBased = pick(d.us_based, Q_US_BASED);
  if (usBased) properties["US-based company"] = usBased;
  const referrals = pick(d.referrals, Q_REFERRALS);
  if (referrals) properties["Network referrals"] = referrals;

  const industry = picks(d.industry, Q_INDUSTRIES);
  if (industry) properties["Your industry"] = industry;
  const applies = picks(d.applies, Q_APPLIES);
  if (applies) properties["Which of these apply"] = applies;

  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) return json({ ok: false, error: "Notion create failed", detail: await res.text() }, 502, cors);

    // Notion answers with the page it made, url included. The row exists
    // whether or not this parses, so a bad body must not turn a success into
    // an error - the link is simply left off the Slack post.
    let notionUrl = null;
    try { notionUrl = (await res.json()).url || null; } catch { }

    // The row is in. Tell the channel - in the background, so a slow or broken
    // Slack can neither delay nor fail the submission. notifyQualifySlack()
    // never rejects; it logs and swallows.
    const heads = notifyQualifySlack(env, {
      name, email, linkedin,
      role: role && role.select.name,
      teamSize: teamSize && teamSize.select.name,
      revenue: revenue && revenue.select.name,
      funding: funding && funding.select.name,
      usBased: usBased && usBased.select.name,
      industry: industry && industry.multi_select.map((o) => o.name).join(", "),
      notionUrl,
    });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(heads);

    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// One compact block per qualify submission, posted to an incoming webhook.
// Only the values that were actually written to Notion are shown, so what the
// channel sees is what the row says. Anything that goes wrong in here is logged
// and swallowed: the form has already succeeded by the time this runs, and this
// must never be the reason it looks like it did not. The webhook URL is a
// secret and is never logged - not even inside an error message.
async function notifyQualifySlack(env, s) {
  const url = env.SLACK_WEBHOOK_URL;
  if (!url) {
    console.log("qualify: SLACK_WEBHOOK_URL not set, skipping Slack post");
    return;
  }
  // Everything from here down is inside one try: building the message is as
  // capable of throwing on a strange value as sending it is, and neither may
  // surface.
  try {
    const or = (v) => (v ? calEsc(v) : "—");
    // A bare URL can carry the three characters mrkdwn reserves for links.
    const safeUrl = (u) => String(u || "").replace(/[<>|]/g, "");
    const li = s.linkedin
      ? `<${safeUrl(s.linkedin)}|${calEsc(s.linkedin.replace(/^https?:\/\/(www\.)?/i, ""))}>`
      : "—";

    const text = `New qualify submission — ${s.name} (${s.role || "role not given"}, ${s.teamSize || "team size not given"})`;
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: `📝 *New qualify submission* — *${calEsc(s.name)}*` } },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Role*\n${or(s.role)}` },
          { type: "mrkdwn", text: `*Team size*\n${or(s.teamSize)}` },
          { type: "mrkdwn", text: `*Annual revenue*\n${or(s.revenue)}` },
          { type: "mrkdwn", text: `*Funding raised*\n${or(s.funding)}` },
          { type: "mrkdwn", text: `*US-based*\n${or(s.usBased)}` },
          { type: "mrkdwn", text: `*Industry*\n${or(s.industry)}` },
          { type: "mrkdwn", text: `*Email*\n${or(s.email)}` },
        ],
      },
      { type: "context", elements: [{ type: "mrkdwn", text: `*LinkedIn:* ${li}` }] },
      // Straight to the row, so whoever is reading the channel can act on it.
      {
        type: "context", elements: [{
          type: "mrkdwn", text: s.notionUrl
            ? `<${safeUrl(s.notionUrl)}|Open in Notion →>`
            : "_Notion link unavailable_"
        }]
      },
    ];

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, blocks, unfurl_links: false }),
    });
    // Webhooks answer a plain "ok"; anything else is a rejection worth seeing.
    if (!res.ok) console.log("qualify: Slack post failed", res.status, clip(await res.text(), 200));
  } catch (err) {
    // A network error can quote the URL it was trying to reach - redact it.
    console.log("qualify: Slack post failed", String((err && err.message) || err).split(url).join("[webhook]"));
  }
}

// Strategy intake (/strategy) -> the "Client Intake Form" database.
//
// The eighteen questions ARE the column names on that database, numbering and
// punctuation included, so this table is the whole mapping: the left side is
// what /strategy/ posts, the right side is the Notion property, character for
// character. A typo here is a silently dropped answer - Notion ignores a
// property it does not recognise rather than complaining - so if the questions
// are ever reworded in Notion, they have to be reworded here and on the page
// in the same change.
const STRATEGY_QUESTIONS = [
  ["q01", "01. What made you want to bring in operational help now?"],
  ["q02", "02. Looking ahead, what does the business look like if this works?"],
  ["q03", "03. What would make this a clear win in the first 30 days?"],
  ["q04", "04. What would make this a clear win in the first 90 days?"],
  ["q05", "05. What would make this a clear win in the first 6 months?"],
  ["q06", "06. Which tasks eat the most hours each week, and who does them?"],
  ["q07", "07. Walk us through the last time something broke or slipped. What happened?"],
  ["q08", "08. Where are you losing money or leaving it on the table?"],
  ["q09", "09. If you could hand off one job tomorrow, what would it be?"],
  ["q10", "10. List every tool the team uses and what each does."],
  ["q11", "11. Where are you using AI today, and who uses it? What has worked and what has not?"],
  ["q12", "12. Where do tools fail to talk to each other, so someone copies data by hand?"],
  ["q13", "13. What would you budget for a full-time COO or operations lead hire?"],
  ["q14", "14. What monthly budget do you have for fractional COO and AI systems support?"],
  ["q15", "15. What outcomes must be hit for this to pay for itself?"],
  ["q16", "16. Which one fix would give the company the biggest return, and why?"],
  ["q17", "17. Who signs off on spend, and how do you want to make the decision?"],
  ["q18", "18. What should we know that did not come up on the call?"],
];

// ---------------------------------------------------------------------------
// Slack ping for a saved strategy intake.
//
// Posts with the bot token to SLACK_STRATEGY_CHANNEL_ID. Both are secrets:
// neither is logged, and a failure is never surfaced to the person who filled
// the form. Fire-and-forget through ctx.waitUntil, after the Notion row exists.
// ---------------------------------------------------------------------------

const STRATEGY_WIN_CHARS = 200;

function strategySlackText(fields) {
  const esc = slackEscape;
  const lines = [];

  lines.push(
    `*New strategy intake: ${esc(fields.name)}*` +
    (fields.role ? ` (${esc(fields.role)})` : "")
  );
  if (fields.email) lines.push(esc(fields.email));

  const win = String(fields.win30 == null ? "" : fields.win30).trim();
  if (win) lines.push(`Win in 30 days: ${esc(clip(win, STRATEGY_WIN_CHARS))}`);

  const budget = String(fields.budget == null ? "" : fields.budget).trim();
  if (budget) lines.push(`Budget (monthly): ${esc(budget)}`);

  if (fields.pageUrl) lines.push(`<${esc(fields.pageUrl)}|Open in Notion>`);

  return lines.join("\n");
}

function notifySlackStrategy(env, ctx, fields) {
  const channel = env && env.SLACK_STRATEGY_CHANNEL_ID;
  if (!env || !env.SLACK_BOT_TOKEN || !channel) return;   // not configured: skip

  const work = postSlackMessage(env, undefined, strategySlackText(fields), channel)
    .then(
      () => {},
      () => {
        // A fixed string only. The error carries the Slack response and the
        // token lives one object away, so neither goes near a log line.
        console.error("[STRATEGY] slack post failed");
      }
    );

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

async function handleStrategy(d, env, cors, ctx) {
  const dbId = env.NOTION_STRATEGY_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "Strategy form not configured" }, 500, cors);
  }
  if (d._gotcha) return json({ ok: true }, 200, cors);            // honeypot: silently accept bots

  const name = String(d.name || "").trim();
  const email = String(d.email || "").trim();
  if (!name || !email) return json({ ok: false, error: "Missing name or email" }, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Invalid email" }, 400, cors);
  }

  // One rich-text run, trimmed, and cut to Notion's 2,000-character ceiling for
  // a single text property. The page holds the same line in the field itself,
  // so this only ever fires on something that bypassed it.
  const rich = (s) => {
    const v = String(s == null ? "" : s).trim();
    return v ? [{ text: { content: clip(v, 2000) } }] : [];
  };

  const properties = {
    "Your name": { title: rich(name) },
    "Email": { email: email },
    "Your role": { rich_text: rich(d.role) },
  };
  // An unanswered question is written as an empty column rather than left out:
  // every row then has the same shape, and a blank says "they were asked and
  // skipped it", which is worth knowing before the call.
  for (const [key, property] of STRATEGY_QUESTIONS) {
    properties[property] = { rich_text: rich(d[key]) };
  }

  try {
    const res = await fetch("https://api.notion.com/v1/pages", {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ parent: { database_id: dbId }, properties }),
    });
    if (!res.ok) return json({ ok: false, error: "Notion create failed", detail: await res.text() }, 502, cors);

    // The row is saved. Only now is Slack told, and only through waitUntil, so
    // a Slack outage can never turn a saved intake into an error for the form.
    let page = null;
    try { page = await res.json(); } catch { /* saved; only the link is lost */ }
    notifySlackStrategy(env, ctx, {
      name: name,
      email: email,
      role: d.role,
      win30: d.q03,
      budget: d.q14,
      pageUrl: page && typeof page.url === "string" ? page.url : "",
    });
    return json({ ok: true }, 200, cors);
  } catch (err) {
    return json({ ok: false, error: "Unexpected error", detail: String(err) }, 500, cors);
  }
}

// ---------------------------------------------------------------------------
// Cal.com booking webhook (POST /cal-webhook).
//
// Cal signs every delivery with HMAC-SHA256 over the RAW request body, keyed on
// the webhook's shared secret, and sends it hex-encoded in x-cal-signature-256.
// So this route reads request.text() (never request.json()) and verifies before
// it trusts a single field.
//
// Cal retries any non-2xx, and a retry would mean a duplicate Slack post - so
// once the signature checks out this ALWAYS answers 200, and the Notion/Slack
// work runs in ctx.waitUntil() so Cal never waits on our two upstreams.
// ---------------------------------------------------------------------------

// Booking triggers we act on. Anything else (FORM_SUBMITTED, MEETING_ENDED,
// BOOKING_REQUESTED, ...) is acknowledged and ignored.
const CAL_HANDLED = ["BOOKING_CREATED", "BOOKING_RESCHEDULED", "BOOKING_CANCELLED"];

async function handleCalWebhook(request, env, cors, ctx) {
  if (!env.CAL_WEBHOOK_SECRET) {
    return json({ ok: false, error: "Cal webhook not configured" }, 500, cors);
  }

  const raw = await request.text();
  const ok = await verifyCalSignature(raw, request.headers.get("x-cal-signature-256"), env.CAL_WEBHOOK_SECRET);
  if (!ok) return json({ ok: false, error: "Invalid signature" }, 401, cors);

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    // Signed but unparseable: 200 anyway, or Cal retries it forever.
    console.log("cal-webhook: signed body was not JSON");
    return json({ ok: true, ignored: "invalid json" }, 200, cors);
  }

  const trigger = String((body && body.triggerEvent) || "");
  if (!CAL_HANDLED.includes(trigger)) {
    return json({ ok: true, ignored: trigger || "unknown" }, 200, cors);
  }

  // processCalBooking never throws - it swallows Notion/Slack failures itself.
  const work = processCalBooking(trigger, (body && body.payload) || {}, env);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
  else await work;

  return json({ ok: true }, 200, cors);
}

// Constant-time HMAC check. The header is 64 lowercase hex chars; anything that
// isn't that shape cannot be a valid signature, so it is rejected on shape alone
// (a format check leaks nothing about the secret).
async function verifyCalSignature(raw, header, secret) {
  const sig = String(header || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  let expected;
  try {
    expected = await calHmacHex(raw, secret);
  } catch (err) {
    console.log("cal-webhook: HMAC failed", String(err));
    return false;
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

async function calHmacHex(raw, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(raw));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The actual work: match the applicant in Notion, update them, tell Slack.
// Each half is isolated - Notion being down still gets the Slack post out, and
// a Slack failure still leaves the Notion update in place.
async function processCalBooking(trigger, p, env) {
  try {
    const attendee = (Array.isArray(p.attendees) && p.attendees[0]) || {};
    const responses = p.responses || {};
    const email = String(attendee.email || calResponse(responses.email) || "").trim();
    const name = String(attendee.name || calResponse(responses.name) || "").trim() || "Unknown";
    const timeZone = String(attendee.timeZone || "").trim();
    const start = String(p.startTime || "");
    const end = String(p.endTime || "");
    // Cal sends the old slot alongside the new startTime/endTime on a reschedule.
    const oldStart = String(p.rescheduleStartTime || "");
    const videoUrl = calVideoUrl(p);
    const reason = String(p.cancellationReason || "").trim();

    let page = null;
    let notionUp = true;
    try {
      page = email ? await findCalApplicant(env, email) : null;
    } catch (err) {
      notionUp = false;
      console.log("cal-webhook: Notion lookup failed", String(err));
    }

    if (page) {
      const properties = {};
      if (trigger === "BOOKING_CREATED") {
        properties["Status"] = { select: { name: "Call booked" } };
        if (start) properties["Call time"] = { date: { start } };
      } else if (trigger === "BOOKING_RESCHEDULED") {
        if (start) properties["Call time"] = { date: { start } };
      } else if (trigger === "BOOKING_CANCELLED") {
        properties["Status"] = { select: { name: "New" } };
        // Clear the slot too, or a cancelled application keeps showing up in the
        // "call today" views with a time nobody is going to turn up for.
        properties["Call time"] = { date: null };
      }
      if (Object.keys(properties).length) {
        try {
          await updateCalApplicant(env, page.id, properties);
        } catch (err) {
          notionUp = false;
          console.log("cal-webhook: Notion update failed", String(err));
        }
      }
    }

    const message = buildCalSlackMessage(trigger, {
      name, email, timeZone, start, end, oldStart, videoUrl, reason, page, notionUp,
    });
    try {
      await postSlackMessage(env, message.blocks, message.text);
    } catch (err) {
      console.log("cal-webhook: Slack post failed", String(err));
    }
  } catch (err) {
    // Nothing in here may reject: it runs inside waitUntil().
    console.log("cal-webhook: unexpected error", String(err));
  }
}

// Find the applicant by Email. Notion's email filter is an exact match, so a
// lowercase retry covers a form entry that was typed with capitals.
async function findCalApplicant(env, email) {
  const dbId = env.NOTION_SUPERHUMAN_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) return null;

  const tries = [email];
  if (email.toLowerCase() !== email) tries.push(email.toLowerCase());
  for (const value of tries) {
    const res = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
      method: "POST",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ filter: { property: "Email", email: { equals: value } }, page_size: 1 }),
    });
    if (!res.ok) throw new Error("Notion query " + res.status + ": " + (await res.text()));
    const data = await res.json();
    const hit = (data.results || [])[0];
    if (hit) return hit;
  }
  return null;
}

async function updateCalApplicant(env, pageId, properties) {
  const res = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
    method: "PATCH",
    headers: { ...authHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  if (!res.ok) throw new Error("Notion update " + res.status + ": " + (await res.text()));
  return true;
}

// Pre-checkout form (POST /join): whoever fills this in is a hot lead whether
// or not they go on to pay, so it posts on submission and never again. The
// channel is configurable; this id is only the fallback.
const HOTLEADS_CHANNEL_FALLBACK = "C0C4S1A48SC";

// Every question the join modal asks, with the payload key its answer arrives
// under, so the Slack message reads like the form the person filled in.
const JOIN_QUESTIONS = [
  ["What is your first name?", "firstName"],
  ["What is your best email address?", "email"],
  ["What will make you become superhuman?", "superhumanAnswer"],
];

function buildJoinSlackMessage(answers) {
  const lines = ["*New pre-checkout form* \u2014 not paid yet"];
  for (const [question, key] of JOIN_QUESTIONS) {
    lines.push("*" + calEsc(question) + "*\n" + (answers[key] ? calEsc(answers[key]) : "\u2014"));
  }
  lines.push("*Tracking ID*\n`" + calEsc(answers.trackingId || "\u2014") + "`");
  return {
    text: "New pre-checkout form: " + (answers.firstName || "someone") + " (" + (answers.email || "no email") + ")",
    blocks: [{ type: "section", text: { type: "mrkdwn", text: clip(lines.join("\n\n"), 2900) } }],
  };
}

// Nothing in here may reject or throw: it runs alongside the Notion write and
// must never be the reason a submission looks like it failed.
async function notifyJoinSlack(env, answers) {
  try {
    const channel = env.SLACK_HOTLEADS_CHANNEL_ID || HOTLEADS_CHANNEL_FALLBACK;
    const message = buildJoinSlackMessage(answers);
    console.log("[JOIN] slack: posting", JSON.stringify({ channel, email: answers.email || null, trackingId: answers.trackingId || null }));
    await postSlackMessage(env, message.blocks, message.text, channel);
    console.log("[JOIN] slack: posted OK");
  } catch (err) {
    console.log("[JOIN] slack: post FAILED", err && err.message ? err.message : String(err));
  }
}

// Slack answers 200 with { ok: false, error } on a rejected post, so the body
// matters as much as the status. `channel` is optional and defaults to the
// booking-alerts channel, so existing callers are unchanged.
async function postSlackMessage(env, blocks, text, channel) {
  const target = channel || env.SLACK_CHANNEL_ID;
  if (!env.SLACK_BOT_TOKEN || !target) {
    console.log("slack: not configured, skipping post");
    return false;
  }
  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({ channel: target, text, blocks, unfurl_links: false }),
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON body: fall through to the status */ }
  if (!res.ok || data.ok === false) {
    throw new Error("Slack " + res.status + ": " + (data.error || "unknown"));
  }
  return true;
}

// One section block of mrkdwn - compact, and it reads the same in a channel, a
// thread and a mobile notification.
function buildCalSlackMessage(trigger, d) {
  const lines = [];
  let headline;

  if (trigger === "BOOKING_CREATED") {
    headline = `📞 *Call booked* — ${calEsc(d.name)}`;
    lines.push(headline);
    lines.push(`*Email:* ${calEsc(d.email) || "—"}`);
    lines.push(`*When:*\n${calBothZones(d.start, d.end)}`);
    if (d.timeZone) lines.push(`*Their timezone:* ${calEsc(d.timeZone)}`);
    if (d.videoUrl) lines.push(`*Video:* ${calEsc(d.videoUrl)}`);
  } else if (trigger === "BOOKING_RESCHEDULED") {
    headline = `🔄 *Call rescheduled* — ${calEsc(d.name)}`;
    lines.push(headline);
    lines.push(`*Email:* ${calEsc(d.email) || "—"}`);
    if (d.oldStart) {
      lines.push(`*Was:*\n${calBothZones(d.oldStart)}`);
      lines.push(`*Now:*\n${calBothZones(d.start, d.end)}`);
    } else {
      lines.push(`*New time:*\n${calBothZones(d.start, d.end)}`);
    }
  } else {
    headline = `❌ *Call cancelled* — ${calEsc(d.name)}`;
    lines.push(headline);
    lines.push(`*Email:* ${calEsc(d.email) || "—"}`);
    if (d.start) lines.push(`*Was:*\n${calBothZones(d.start)}`);
    if (d.reason) lines.push(`*Reason:* ${calEsc(d.reason)}`);
    lines.push("_Status set back to New — they can rebook._");
  }

  // The full breakdown only rides along with a new booking; a reschedule or a
  // cancellation is a one-line nudge about a person the channel already knows.
  if (trigger === "BOOKING_CREATED" && d.page) {
    const props = d.page.properties || {};
    const extras = [
      ["Business", calProp(props["Business"])],
      ["Department", calProp(props["Department"])],
      ["Outcome", calProp(props["Outcome"])],
      ["1:1 coaching", calProp(props["1:1 coaching"])],
      ["Referred by", calProp(props["Referred by"])],
      ["Phone", calProp(props["Phone"])],
      ["LinkedIn", calProp(props["LinkedIn"]) || calProp(props["Website"])],
    ].filter((pair) => pair[1]);
    if (extras.length) {
      lines.push("");
      for (const [label, value] of extras) lines.push(`*${label}:* ${calEsc(clip(value, 500))}`);
    }
    if (d.page.url) lines.push(`<${d.page.url}|Open the application in Notion>`);
  }

  if (!d.page) {
    lines.push(d.notionUp
      ? "⚠️ no application found for this email"
      : "⚠️ no application found for this email (Notion lookup failed)");
  }

  return {
    text: headline.replace(/\*/g, ""),
    blocks: [{ type: "section", text: { type: "mrkdwn", text: clip(lines.join("\n"), 2900) } }],
  };
}

// The same slot in both timezones, so nobody has to do the arithmetic. The end
// time is appended as a bare clock time (same day, same zone) when we have it.
//
// Each zone is formatted in its OWN locale on purpose: en-US renders New York
// as "EDT" but Lisbon as "GMT+1", and en-GB does the reverse ("WEST", "GMT-4").
// Formatting each side the way that side writes it is what makes the two lines
// unambiguous, which is the whole reason for printing both.
const CAL_ZONES = [
  { label: "New York", timeZone: "America/New_York", locale: "en-US" },
  { label: "Lisbon", timeZone: "Europe/Lisbon", locale: "en-GB" },
];

function calBothZones(iso, endIso) {
  if (!iso) return "—";
  return CAL_ZONES.map((z) => {
    const until = endIso ? ` → ${calZone(endIso, z, true)}` : "";
    return `• ${z.label} — ${calZone(iso, z)}${until}`;
  }).join("\n");
}
function calZone(iso, zone, clockOnly) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const opts = clockOnly
    ? { hour: "numeric", minute: "2-digit", hour12: true, timeZone: zone.timeZone }
    : {
      weekday: "short", day: "numeric", month: "short",
      hour: "numeric", minute: "2-digit", hour12: true,
      timeZone: zone.timeZone, timeZoneName: "short",
    };
  try {
    return new Intl.DateTimeFormat(zone.locale, opts).format(d);
  } catch {
    return d.toISOString();
  }
}

// Cal's booking-form answers: usually { label, value }, but "value" can itself
// be a { firstName, lastName } object on a split name field.
function calResponse(field) {
  if (!field) return "";
  const v = field && typeof field === "object" && "value" in field ? field.value : field;
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") return [v.firstName, v.lastName].filter(Boolean).join(" ").trim();
  return String(v);
}

// Cal reports the meeting link in three different places depending on the
// location the event type uses.
function calVideoUrl(p) {
  const meta = (p.metadata && p.metadata.videoCallUrl) || "";
  const data = (p.videoCallData && p.videoCallData.url) || "";
  const loc = typeof p.location === "string" && /^https?:\/\//i.test(p.location) ? p.location : "";
  return String(meta || data || loc || "");
}

// Read any Notion property type down to a plain string for the Slack summary.
function calProp(prop) {
  if (!prop) return "";
  const plain = (arr) => (arr || []).map((t) => t.plain_text || (t.text && t.text.content) || "").join("").trim();
  switch (prop.type) {
    case "title": return plain(prop.title);
    case "rich_text": return plain(prop.rich_text);
    case "select": return (prop.select && prop.select.name) || "";
    case "multi_select": return (prop.multi_select || []).map((o) => o.name).join(", ");
    case "status": return (prop.status && prop.status.name) || "";
    case "email": return prop.email || "";
    case "phone_number": return prop.phone_number || "";
    case "url": return prop.url || "";
    case "date": return (prop.date && prop.date.start) || "";
    case "number": return prop.number == null ? "" : String(prop.number);
    case "checkbox": return prop.checkbox ? "Yes" : "No";
    default: return "";
  }
}

// Slack mrkdwn reserves these three, and everything interpolated above is data
// that came in over the webhook.
function calEsc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---------------------------------------------------------------------------
// Gated Superhuman skill downloads.
//
// POST /portal-download  {code, item_id}  ->  {url}
//
// The reply is a Storage signed URL good for five minutes. Everything else
// is a flat 403 with no detail: a wrong code, a locked week, an unknown or
// non-skill item and a missing file all look identical from outside, so the
// endpoint cannot be used to probe what exists.
//
// The passcode is never logged, never echoed and never put in a URL.
// ---------------------------------------------------------------------------

const PORTAL_DOWNLOAD_ORIGIN = "https://timerich.ai";

// The local dev server, so the portal can be opened from a checkout while
// working on it. Exactly these two, http only, and only on port 8000: the
// production origin above is unchanged, and the Worker-wide ALLOWED_ORIGIN
// list that every other route uses is not touched by any of this.
const PORTAL_LOCAL_ORIGINS = [
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];
// The sandbox: Cloudflare Pages previews of this repo, one per branch, at
// https://<branch>.time-rich-site.pages.dev (and the project root). Only our
// Pages project can deploy there, so the portal can be tested on a branch
// before it goes live. https only, exact project name, nothing wider.
const SANDBOX_ORIGIN_RE = /^https:\/\/([a-z0-9-]+\.)?time-rich-site\.pages\.dev$/;
function isSandboxOrigin(origin) {
  return typeof origin === "string" && SANDBOX_ORIGIN_RE.test(origin);
}
const SKILL_BUCKET = "portal-skills";
const SKILL_URL_TTL_SECONDS = 300; // 5 minutes

// Deliberately not the Worker-wide corsHeaders(): that one honours
// ALLOWED_ORIGIN, which can be "*". This route answers the portal only.
function portalDownloadCors(request) {
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  // Echoed back to the one caller that asked, never widened to a wildcard.
  const origin = request.headers.get("Origin") || "";
  if (origin === PORTAL_DOWNLOAD_ORIGIN || PORTAL_LOCAL_ORIGINS.includes(origin) || isSandboxOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

/* ---- portal sign-in --------------------------------------------------
 *
 * A member types their email address and nothing else. If it matches an
 * active portal_members row, Supabase mints a 30 day session token and
 * the browser keeps that, not the address.
 *
 * The answer for an unknown address and for a deactivated member is the
 * same 404 with the same wording, so this cannot be used to find out who
 * has access.
 *
 * SECURITY NOTE, recorded here because it is a deliberate trade-off and
 * not an oversight: an email address is not a secret. Anyone who knows a
 * member's address can sign in as them. If that becomes a problem, mail a
 * one-time link to the address and only call portal_login when the link
 * is opened; nothing else here has to change.
 */
const PORTAL_LOGIN_WINDOW_SECONDS = 10 * 60;   // 10 minutes
const PORTAL_LOGIN_MAX_ATTEMPTS = 10;          // per IP, per window
const PORTAL_PROGRESS_MAX_WRITES = 60;         // per IP, per window
const PORTAL_LOGIN_NOT_FOUND =
  "We couldn't find that email. Use the email you joined with, or contact emc@timerichclub.com.";

function portalLoginIp(request) {
  return request.headers.get("CF-Connecting-IP")
      || request.headers.get("X-Forwarded-For")
      || "unknown";
}

/* A counter per IP per window, in KV.
 *
 * Returns true when the caller is over the limit. If PORTAL_LOGIN_RL is not
 * bound the attempt is allowed: a missing namespace must not lock every
 * member out. See worker/wrangler.toml for the binding, which has to exist
 * for this limit to do anything at all.
 */
async function portalLoginRateLimited(request, env) {
  return portalRateLimited(request, env, "portal-login", PORTAL_LOGIN_MAX_ATTEMPTS);
}

// Progress uses the same KV namespace as login, but a different key prefix so
// normal progress use never spends a member's sign-in attempts (or vice versa).
async function portalProgressRateLimited(request, env) {
  return portalRateLimited(request, env, "portal-progress", PORTAL_PROGRESS_MAX_WRITES);
}

async function portalRateLimited(request, env, prefix, maxAttempts) {
  const kv = env.PORTAL_LOGIN_RL;
  if (!kv || typeof kv.get !== "function") return false;

  const window = Math.floor(Date.now() / 1000 / PORTAL_LOGIN_WINDOW_SECONDS);
  const key = `${prefix}:${portalLoginIp(request)}:${window}`;

  let count = 0;
  try {
    count = Number(await kv.get(key)) || 0;
  } catch {
    return false;                       // KV unreadable: do not lock anyone out
  }
  if (count >= maxAttempts) return true;

  try {
    // The TTL is the window plus a minute, so the key clears itself.
    await kv.put(key, String(count + 1), { expirationTtl: PORTAL_LOGIN_WINDOW_SECONDS + 60 });
  } catch {
    /* the attempt still goes through; it just is not counted */
  }
  return false;
}

async function handlePortalLogin(request, env) {
  const cors = portalDownloadCors(request);

  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await portalLoginRateLimited(request, env)) {
    return json(
      { ok: false, error: "rate_limited", message: "Too many attempts. Try again in a few minutes." },
      429,
      cors
    );
  }

  let body;
  try { body = await request.json(); } catch { body = null; }

  // Trimmed and lowercased here as well as in Postgres, so a malformed
  // address never reaches the database.
  const email = String(body?.email ?? "").trim().toLowerCase();
  if (!isEmail(email)) {
    return json({ ok: false, error: "not_found", message: PORTAL_LOGIN_NOT_FOUND }, 404, cors);
  }

  let payload;
  try {
    const res = await fetch(`${sb.base}/rest/v1/rpc/portal_login`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ p_email: email }),
    });
    if (!res.ok) return json({ ok: false, error: "unavailable" }, 503, cors);
    payload = await res.json();
  } catch {
    return json({ ok: false, error: "unavailable" }, 503, cors);
  }

  // An unknown address and an inactive member answer identically.
  if (!payload || payload.ok !== true || typeof payload.token !== "string" || !payload.token) {
    return json({ ok: false, error: "not_found", message: PORTAL_LOGIN_NOT_FOUND }, 404, cors);
  }

  return json(payload, 200, cors);
}

/* The portal's own pages call this on every load with the token they were
 * given at sign-in. Same payload portal_get returns. */
async function handlePortalSession(request, env) {
  const cors = portalDownloadCors(request);

  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  if (!token) return json({ ok: false }, 401, cors);

  let payload;
  try {
    const res = await fetch(`${sb.base}/rest/v1/rpc/portal_get_by_token`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ p_token: token }),
    });
    if (!res.ok) return json({ ok: false, error: "unavailable" }, 503, cors);
    payload = await res.json();
  } catch {
    return json({ ok: false, error: "unavailable" }, 503, cors);
  }

  if (!payload || payload.ok !== true) return json({ ok: false }, 401, cors);
  return json(payload, 200, cors);
}

async function handlePortalLogout(request, env) {
  const cors = portalDownloadCors(request);

  const sb = supabaseService(env);
  // Signing out must always look like it worked, even with no database.
  if (!sb) return json({ ok: true }, 200, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  if (!token) return json({ ok: true }, 200, cors);

  try {
    await fetch(`${sb.base}/rest/v1/rpc/portal_logout`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ p_token: token }),
    });
  } catch {
    /* the browser forgets the token regardless */
  }
  return json({ ok: true }, 200, cors);
}

// Progress is always identified by the signed-in browser token. The browser
// cannot name another member, and Postgres re-checks that the target content
// is valid before it writes anything.
async function handlePortalProgress(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await portalProgressRateLimited(request, env)) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  const itemId = body?.item_id == null ? null : Number(body.item_id);
  const sessionId = body?.session_id == null ? null : Number(body.session_id);
  const done = body?.done;
  // A lesson crossed off as not needed: saved with the tick, items only.
  const crossed = body?.crossed;
  if (crossed != null && (typeof crossed !== "boolean" || itemId === null)) {
    return json({ ok: false }, 400, cors);
  }

  const setupStep = body?.setup_step;
  if (setupStep != null && (!['calendar', 'notion'].includes(setupStep) || itemId !== null || sessionId !== null)) {
    return json({ ok: false }, 400, cors);
  }
  const oneTarget = (setupStep != null) || (Number.isSafeInteger(itemId) && itemId > 0 && sessionId === null) ||
    (Number.isSafeInteger(sessionId) && sessionId > 0 && itemId === null);
  if (!token || !oneTarget || typeof done !== "boolean") return json({ ok: false }, 400, cors);

  let payload;
  try {
    const res = await fetch(`${sb.base}/rest/v1/rpc/${setupStep != null ? "portal_set_setup" : "portal_set_progress"}`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({
        p_token: token,
        ...(setupStep != null ? { p_step: setupStep } : { p_item_id: itemId, p_session_id: sessionId }),
        p_done: done,
        ...(setupStep == null && typeof crossed === "boolean" ? { p_crossed: crossed } : {}),
      }),
    });
    if (!res.ok) return json({ ok: false, error: "unavailable" }, 503, cors);
    payload = await res.json();
  } catch {
    return json({ ok: false, error: "unavailable" }, 503, cors);
  }

  // A bad/expired token must look the same as any other refused update.
  if (!payload || payload.ok !== true) return json({ ok: false }, 401, cors);
  return json({ ok: true }, 200, cors);
}

/* Both gated portal routes used to take the passcode. They now take the
 * session token, and fall back to a passcode so anything still holding one
 * keeps working. Returns the member payload, or null. */
async function portalPayloadFromBody(sb, body) {
  const token = String(body?.token ?? "").trim();
  const code = String(body?.code ?? "").trim();

  const call = async (fn, args) => {
    const res = await fetch(`${sb.base}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify(args),
    });
    if (!res.ok) return null;
    const payload = await res.json();
    return payload && payload.ok === true ? payload : null;
  };

  if (token) return call("portal_get_by_token", { p_token: token });
  if (code) return call("portal_get", { p_code: code });
  return null;
}

async function handlePortalDownload(request, env) {
  const cors = portalDownloadCors(request);
  const deny = () => json({ error: "Forbidden" }, 403, cors);

  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return deny();

  let body;
  try { body = await request.json(); } catch { return deny(); }

  const itemId = Number(body?.item_id);
  if (!Number.isFinite(itemId)) return deny();

  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const auth = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };

  // The portal's own read requires portal_members.active and returns items
  // ONLY for weeks whose release_at has passed. Reusing it here means the
  // download rule cannot drift from the rule the portal itself applies.
  let payload;
  try {
    payload = await portalPayloadFromBody({ base, headers: auth }, body);
  } catch { return deny(); }

  if (!payload) return deny();

  // An item can only be found here if its week is unlocked, because a locked
  // week comes back with an empty items array.
  let file = "";
  const weeks = Array.isArray(payload.weeks) ? payload.weeks : [];
  for (const week of weeks) {
    if (!week || week.unlocked !== true || !Array.isArray(week.items)) continue;
    for (const item of week.items) {
      if (item && Number(item.id) === itemId && item.kind === "skill") {
        file = typeof item.url === "string" ? item.url.trim() : "";
      }
    }
  }
  if (!file) return deny();

  // A bare file name, nothing else: no traversal, no folder, no absolute URL.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) return deny();

  let signed;
  try {
    const res = await fetch(
      `${base}/storage/v1/object/sign/${SKILL_BUCKET}/${encodeURIComponent(file)}`,
      { method: "POST", headers: auth, body: JSON.stringify({ expiresIn: SKILL_URL_TTL_SECONDS }) }
    );
    if (!res.ok) return deny();
    signed = await res.json();
  } catch { return deny(); }

  // Storage answers with a root-relative path such as
  // "/object/sign/portal-skills/superhuman.zip?token=...".
  const path = (signed && (signed.signedURL || signed.signedUrl)) || "";
  if (typeof path !== "string" || !path) return deny();

  return json({ url: `${base}/storage/v1${path.startsWith("/") ? "" : "/"}${path}` }, 200, cors);
}

/* ---- Super Connector Club: the Deal Hub -------------------------------
 *
 * Five routes, all additive, all behind the same portal session token
 * every other portal route uses and all answering the same portal CORS.
 *
 *   POST /portal-sc-upload   a spreadsheet, or one pasted LinkedIn URL
 *   POST /portal-sc-rows     the signed-in connector's own rows
 *   POST /portal-sc-delete   delete one upload (own, or any for an admin)
 *   POST /portal-sc-admin    every row, for the admin table
 *   POST /portal-sc-status   set one lead's status, admins only
 *
 * WHO IS ALLOWED IS DECIDED IN POSTGRES, NOT HERE. Every function the
 * routes call starts at portal_sc_member(token), which refuses anyone who
 * is not on the Super Connector allowlist, and the two admin functions
 * refuse anyone who is not on the admin list. This file forwards and
 * shapes; it never decides.
 *
 * WHAT NEVER REACHES THE DATABASE. Each row is rebuilt from the twelve
 * fields below and nothing else, so an Email Address or Phone column that
 * survived the browser still has nowhere to land. That is the one rule in
 * here that is not Postgres's job, because it has to happen before the
 * write rather than after it.
 */

// The one canonical form of a LinkedIn URL, matching
// portal_sc_normalize_linkedin() in the migration character for
// character in behaviour. It is here as well as in SQL so the Worker can
// refuse a pasted address with a clear message before a round trip, and
// so the Slack counts are taken from the same rows that were saved.
// scripts/tests/super-connector.test.mjs runs one case table through both.
export function scNormalizeLinkedIn(raw) {
  let v = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!v) return null;

  // Protocol off, then everything from the first ? or # on, then any
  // trailing slashes. A pasted "@https://..." loses the @ too.
  v = v.replace(/^[@\s]+/, "").replace(/[@\s]+$/, "");
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  v = v.split("?")[0].split("#")[0];
  v = v.replace(/\/+$/, "");
  if (/\s/.test(v)) return null;

  const parts = v.split("/");
  const host = parts[0] || "";
  // www.linkedin.com, uk.linkedin.com, m.linkedin.com and bare
  // linkedin.com are all the same site. Nothing else is.
  if (!/^([a-z0-9-]+\.)*linkedin\.com$/.test(host)) return null;
  if (parts.length < 3) return null;

  const kind = parts[1];
  const slug = parts[2];
  if (kind !== "in" && kind !== "company") return null;
  if (!slug || slug.length > 200) return null;

  return `https://www.linkedin.com/${kind}/${slug}`;
}

// The only fields that are ever forwarded. Anything else in a row object
// is dropped here, which is where "never store an email or a phone
// number" is actually enforced.
const SC_ROW_FIELDS = [
  "linkedin_url", "first_name", "last_name", "company", "position",
  "connected_on", "area", "tier", "warmth", "who_reaches", "reason", "is_lead",
];

const SC_MAX_ROWS = 20000;
const SC_STATUSES = [
  "submitted", "accepted", "already_talking",
  "passed", "intro_made", "call_booked", "signed",
];
const SC_BAD_URL =
  "That is not a LinkedIn profile or company URL. It needs to look like " +
  "https://www.linkedin.com/in/their-name";

function scField(value) {
  if (value == null) return "";
  // A spreadsheet cell can arrive as a number or a date.
  return String(value).trim().slice(0, 2000);
}

/* One RPC call, with the refusal kept as a status rather than a throw, so
 * a route can tell "not allowed" from "database down". */
async function scRpc(sb, fn, args) {
  let res;
  try {
    res = await fetch(`${sb.base}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify(args),
    });
  } catch {
    return { ok: false, status: 503, payload: null, code: "" };
  }

  let payload = null;
  try { payload = await res.json(); } catch { /* non-JSON: the status still speaks */ }

  if (!res.ok) {
    const code = payload && typeof payload.code === "string" ? payload.code : "";
    // 42501 is "admins only" / "not a super connector"; 28000 is a token
    // that is no longer any use. Both are a flat refusal to the browser.
    const status = code === "42501" ? 403 : code === "28000" ? 401 : 400;
    return { ok: false, status, payload, code };
  }
  return { ok: true, status: 200, payload, code: "" };
}

/* POST /portal-sc-upload
 *
 * Body: { token, linkedin, source: "file" | "single", filename, rows: [...] }
 *
 * The Slack post happens after the rows are safe, so a Slack outage can
 * never cost a connector their upload.
 */
async function handleScUpload(request, env, ctx) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }

  const token = String(body?.token ?? "").trim();
  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);

  const source = body?.source === "single" ? "single" : "file";
  const rows = Array.isArray(body?.rows) ? body.rows : [];
  if (!rows.length) {
    return json({ ok: false, error: "no_rows", message: "There was nothing in that file to upload." }, 400, cors);
  }
  if (rows.length > SC_MAX_ROWS) {
    return json({
      ok: false,
      error: "too_many_rows",
      message: `That file has more than ${SC_MAX_ROWS.toLocaleString("en-GB")} rows. Split it in two and upload each half.`,
    }, 413, cors);
  }

  // Rebuilt field by field. An Email Address or Phone column cannot
  // survive this, whatever the browser sent.
  const clean = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const url = scNormalizeLinkedIn(row.linkedin_url);
    if (!url) continue;
    const out = { linkedin_url: url };
    for (const key of SC_ROW_FIELDS) {
      if (key === "linkedin_url") continue;
      const value = scField(row[key]);
      if (value) out[key] = value;
    }
    clean.push(out);
  }

  if (!clean.length) {
    return json({
      ok: false,
      error: "no_valid_rows",
      message: source === "single"
        ? SC_BAD_URL
        : "None of those rows had a LinkedIn URL we could read. Check the LinkedIn URL column and try again.",
    }, 400, cors);
  }

  const result = await scRpc(sb, "portal_sc_save_rows", {
    p_token: token,
    p_linkedin: scField(body?.linkedin) || null,
    p_source: source,
    p_filename: scField(body?.filename) || null,
    p_rows: clean,
  });
  if (!result.ok) {
    return json({ ok: false, error: result.status === 403 ? "forbidden" : "unavailable" }, result.status, cors);
  }

  const saved = result.payload;
  if (!saved || saved.ok !== true) {
    return json({ ok: false, error: "no_valid_rows", message: SC_BAD_URL }, 400, cors);
  }

  // The board, then the channel. Both after the rows are safe, and both
  // inside waitUntil, so neither can slow the answer down or fail it.
  scSyncNotion(env, ctx, sb, saved.notion);

  const who = {
    connector: scField(saved.connector_name) || scField(body?.name) || "A Super Connector",
    email: scField(saved.connector_email),
    duplicates: Number(saved.duplicates) || 0,
  };

  if (source === "single") {
    // One person, so the post names them. That is the whole point of it.
    notifySlackScSingle(env, ctx, { ...who, row: (saved.notion || [])[0] });
  } else {
    notifySlackScUpload(env, ctx, {
      ...who,
      saved: Number(saved.saved) || 0,
      leads: Number(saved.leads) || 0,
      warm: Number(saved.warm) || 0,
      cold: Number(saved.cold) || 0,
      skipped: Number(saved.skipped) || 0,
      intros: Number(saved.intros_made) || 0,
      byType: saved.by_type,
      byPath: saved.by_path,
    });
  }

  return json(saved, 200, cors);
}

/* POST /portal-sc-rows -> the signed-in connector's own rows, nobody else's. */
async function handleScRows(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);

  const result = await scRpc(sb, "portal_sc_my_rows", { p_token: token });
  if (!result.ok) return json({ ok: false, error: "forbidden" }, result.status, cors);
  return json(result.payload, 200, cors);
}

/* POST /portal-sc-delete -> remove one upload and its rows. */
async function handleScDelete(request, env, ctx) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  const uploadId = String(body?.upload_id ?? "").trim();
  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uploadId)) {
    return json({ ok: false, error: "not_found" }, 400, cors);
  }

  const result = await scRpc(sb, "portal_sc_delete_upload", { p_token: token, p_upload_id: uploadId });
  if (!result.ok) return json({ ok: false, error: "forbidden" }, result.status, cors);

  // Archived rather than deleted, so an upload removed by mistake is still
  // in Notion's trash.
  if (result.payload && result.payload.ok === true) {
    scArchiveNotion(env, ctx, result.payload.notion_pages);
  }
  return json(result.payload, 200, cors);
}

/* POST /portal-sc-admin -> every row, filtered. Postgres refuses anyone
 * who is not on the admin list, so there is no check to forget here. */
async function handleScAdmin(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);

  const pick = (value, allowed) => {
    const v = scField(value);
    return allowed.includes(v) ? v : null;
  };
  const dupes = body?.duplicates;

  const result = await scRpc(sb, "portal_sc_admin_rows", {
    p_token: token,
    p_kind: pick(body?.kind, ["lead", "network"]),
    p_connector: /^[0-9a-f-]{36}$/i.test(scField(body?.connector)) ? scField(body?.connector) : null,
    p_warmth: pick(body?.warmth, ["warm", "cold"]),
    p_status: pick(body?.status, SC_STATUSES),
    p_duplicates: typeof dupes === "boolean" ? dupes : null,
    p_limit: 2000,
  });
  if (!result.ok) return json({ ok: false, error: "forbidden" }, result.status, cors);
  return json(result.payload, 200, cors);
}

/* POST /portal-sc-status -> set one lead's status. Admins only. */
async function handleScStatus(request, env, ctx) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  const rowId = Number(body?.row_id);
  const status = scField(body?.status);
  const path = scField(body?.path);
  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) {
    return json({ ok: false, error: "bad_request" }, 400, cors);
  }
  // Either or both, and each has to be one we know.
  if (!status && !path) return json({ ok: false, error: "bad_request" }, 400, cors);
  if (status && !SC_STATUSES.includes(status)) return json({ ok: false, error: "bad_request" }, 400, cors);
  if (path && !SC_PATHS.includes(path)) return json({ ok: false, error: "bad_request" }, 400, cors);

  const result = await scRpc(sb, "portal_sc_admin_update", {
    p_token: token, p_row_id: rowId, p_status: status || null, p_path: path || null,
  });
  if (!result.ok) return json({ ok: false, error: "forbidden" }, result.status, cors);

  // The board follows whatever an admin changed.
  if (result.payload && result.payload.ok === true) {
    scSyncNotion(env, ctx, sb, result.payload.notion);
  }
  return json(result.payload, 200, cors);
}

/* ---- Super Connector Club, round 2 ------------------------------------
 *
 * The commission paths from the signed agreement, the intro status a
 * connector sets themselves, and the Notion lead board.
 *
 * TWO SETS OF LABELS, DELIBERATELY. The agreement's own wording is what a
 * connector reads on the Deal Hub; the Notion board uses the select names
 * Ella set up there. They are close but not identical, so each is written
 * down once, here, and neither is derived from the other.
 */

// What the Deal Hub shows. The agreement's wording.
const SC_PATHS = ["team_5", "connector_10", "accelerator_20", "community_20", "none"];

// What the Notion board's "Commission path" select is called.
const SC_NOTION_PATH = {
  team_5: "5% We do the outreach",
  connector_10: "10% Connector brings the deal",
  accelerator_20: "20% Founder into accelerator",
  community_20: "20% Founder community",
  none: "No path yet",
};

const SC_NOTION_STATUS = {
  submitted: "Submitted",
  accepted: "Accepted",
  already_talking: "Already talking",
  passed: "Passed",
  intro_made: "Intro made",
  call_booked: "Call booked",
  signed: "Signed",
};

// The five the sorting prompt writes. Anything else is Other, so the select
// can never be handed a name it does not have.
const SC_NOTION_TYPES = ["Brand", "Founder", "Founder community", "Expert speaker", "Other"];

// Only these three statuses are a connector's to set. Postgres refuses the
// rest as well; this is so a bad request never reaches it.
const SC_CONNECTOR_STATUSES = ["submitted", "intro_made", "call_booked"];

/* The brand tier, as the board names it. The spreadsheet column is free
 * text -- "A", "B", "a: accelerator partner", "leave out" -- so it is read
 * loosely and anything unrecognised leaves the select empty. */
function scNotionTier(raw) {
  const value = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!value) return "";
  if (value.includes("leave out")) return "Leave out";
  if (value === "a" || value.startsWith("a:") || value.startsWith("a ") || value.includes("accelerator partner")) {
    return "A: accelerator partner";
  }
  if (value === "b" || value.startsWith("b:") || value.startsWith("b ") || value.includes("sponsor")) {
    return "B: event or brand sponsor";
  }
  return "";
}

function scNotionType(raw) {
  const value = String(raw == null ? "" : raw).trim().toLowerCase();
  for (const name of SC_NOTION_TYPES) {
    if (name.toLowerCase() === value) return name;
  }
  return "Other";
}

// The LinkedIn handle, for a lead whose name the file never carried.
function scHandle(url) {
  return String(url == null ? "" : url).replace(/^https:\/\/www\.linkedin\.com\/(in|company)\//, "") || "Unnamed";
}

function scLeadName(row) {
  const name = [row.first_name, row.last_name]
    .map((part) => String(part == null ? "" : part).trim())
    .filter(Boolean)
    .join(" ");
  return name || scHandle(row.linkedin_url);
}

/* One row as Notion properties.
 *
 * The property names are the board's, exactly. A select is only sent when
 * there is a name to send: Notion creates a new option for an unknown one,
 * and a board that grows a "" option every time a tier is blank is worse
 * than a blank cell.
 *
 * NO LEAD EMAIL AND NO PHONE NUMBER. Neither is stored, so neither can be
 * written. The connector's own email is here because the board is Ella's
 * and she has to know whose lead it is.
 */
function scNotionProperties(row) {
  const text = (value) => {
    const s = String(value == null ? "" : value).trim();
    return { rich_text: s ? [{ text: { content: clip(s, 2000) } }] : [] };
  };

  const properties = {
    "Lead": { title: [{ text: { content: clip(scLeadName(row), 2000) } }] },
    "Company": text(row.company),
    "Position": text(row.position),
    "Type": { select: { name: scNotionType(row.area) } },
    "Commission path": { select: { name: SC_NOTION_PATH[row.commission_path] || SC_NOTION_PATH.none } },
    "Warm or cold": { select: { name: row.warmth === "warm" ? "Warm" : "Cold" } },
    "Status": { select: { name: SC_NOTION_STATUS[row.status] || SC_NOTION_STATUS.submitted } },
    "Connector": text(row.connector),
    "Reason": text(row.reason),
    "Duplicate": { checkbox: row.is_duplicate === true },
    "Deal Hub row": { number: Number(row.id) },
  };

  const url = String(row.linkedin_url == null ? "" : row.linkedin_url).trim();
  if (url) properties["LinkedIn"] = { url: clip(url, 2000) };

  const email = String(row.connector_email == null ? "" : row.connector_email).trim();
  if (email) properties["Connector email"] = { email: clip(email, 200) };

  const tier = scNotionTier(row.tier);
  if (tier) properties["Brand tier"] = { select: { name: tier } };

  // A date property takes an ISO instant; created_at is already one.
  const logged = String(row.created_at == null ? "" : row.created_at).trim();
  if (logged) properties["Logged"] = { date: { start: logged } };

  return properties;
}

/* The board itself.
 *
 * Every write goes through here, one at a time, with a gap between them:
 * Notion's limit is three requests a second and this is the only thing in
 * the Worker talking to that database, so pacing it here is enough.
 *
 * NOTHING IN HERE CAN FAIL AN UPLOAD. It is called inside waitUntil, after
 * the rows are already saved and the response is already on its way, and
 * every error is caught and logged as a status.
 */
const SC_NOTION_GAP_MS = 350;          // under three a second, with room
const SC_NOTION_MAX = 50;              // per call, so one upload cannot run for minutes

function scNotionReady(env) {
  return Boolean(env && env.NOTION_TOKEN && env.NOTION_SC_LEADS_DATABASE_ID);
}

async function scNotionWrite(env, row) {
  const headers = { ...authHeaders(env), "Content-Type": "application/json" };
  const properties = scNotionProperties(row);

  // A page it has been on before: update that one rather than make a second.
  if (row.page_id) {
    const res = await fetch(`https://api.notion.com/v1/pages/${row.page_id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ properties }),
    });
    if (!res.ok) console.error("[sc-notion] update returned", res.status);
    return null;
  }

  const res = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers,
    body: JSON.stringify({
      parent: { database_id: env.NOTION_SC_LEADS_DATABASE_ID },
      properties,
    }),
  });
  if (!res.ok) {
    console.error("[sc-notion] create returned", res.status);
    return null;
  }

  let page = null;
  try { page = await res.json(); } catch { /* made, but the id is lost */ }
  return page && typeof page.id === "string" ? page.id : null;
}

/* Remembers the page a row was written to, so the next change updates it.
 * A failure here only means the next change makes a second page, which is
 * better than failing the write that already happened. */
async function scRememberPage(sb, rowId, pageId) {
  try {
    await fetch(`${sb.base}/rest/v1/rpc/portal_sc_set_notion_page`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ p_row_id: rowId, p_page_id: pageId }),
    });
  } catch { /* the page exists either way */ }
}

function scSyncNotion(env, ctx, sb, rows) {
  if (!scNotionReady(env) || !Array.isArray(rows) || !rows.length) return;

  const work = (async () => {
    const batch = rows.slice(0, SC_NOTION_MAX);
    for (let i = 0; i < batch.length; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, SC_NOTION_GAP_MS));
      try {
        const pageId = await scNotionWrite(env, batch[i]);
        if (pageId && sb) await scRememberPage(sb, batch[i].id, pageId);
      } catch {
        // One row failing is not the rest of them failing.
        console.error("[sc-notion] write threw for row", batch[i] && batch[i].id);
      }
    }
  })().catch(() => { console.error("[sc-notion] sync threw"); });

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

/* A deleted row's page is archived rather than deleted: Ella can still find
 * it in the Notion trash if somebody removes an upload by mistake. */
function scArchiveNotion(env, ctx, pageIds) {
  if (!scNotionReady(env) || !Array.isArray(pageIds) || !pageIds.length) return;

  const work = (async () => {
    const batch = pageIds.filter(Boolean).slice(0, SC_NOTION_MAX);
    for (let i = 0; i < batch.length; i++) {
      if (i) await new Promise((resolve) => setTimeout(resolve, SC_NOTION_GAP_MS));
      try {
        const res = await fetch(`https://api.notion.com/v1/pages/${batch[i]}`, {
          method: "PATCH",
          headers: { ...authHeaders(env), "Content-Type": "application/json" },
          body: JSON.stringify({ archived: true }),
        });
        if (!res.ok) console.error("[sc-notion] archive returned", res.status);
      } catch {
        console.error("[sc-notion] archive threw");
      }
    }
  })().catch(() => { console.error("[sc-notion] archive sync threw"); });

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

/* ---- the two update routes ---------------------------------------------
 *
 * POST /portal-sc-update   a connector, on their own lead
 * POST /portal-sc-status   an admin, on any row (status, path, or both)
 *
 * Both leave every access decision to Postgres: the connector function
 * refuses a row that is not theirs and a row an admin has moved on, and
 * the admin one refuses anybody not on the admin list.
 */
async function handleScUpdate(request, env, ctx) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = String(body?.token ?? "").trim();
  const rowId = Number(body?.row_id);
  const status = scField(body?.status);
  const path = scField(body?.path);

  if (!token) return json({ ok: false, error: "unauthorized" }, 401, cors);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) {
    return json({ ok: false, error: "bad_request" }, 400, cors);
  }
  if (!status && !path) return json({ ok: false, error: "bad_request" }, 400, cors);
  if (status && !SC_CONNECTOR_STATUSES.includes(status)) {
    return json({ ok: false, error: "bad_request" }, 400, cors);
  }
  if (path && !SC_PATHS.includes(path)) {
    return json({ ok: false, error: "bad_request" }, 400, cors);
  }

  const result = await scRpc(sb, "portal_sc_connector_update", {
    p_token: token,
    p_row_id: rowId,
    p_status: status || null,
    p_path: path || null,
  });
  if (!result.ok) {
    return json({ ok: false, error: result.status === 403 ? "forbidden" : "unavailable" }, result.status, cors);
  }

  const saved = result.payload;
  // A refusal Postgres wrote a message for: pass the message on, so the page
  // can say why rather than "that did not save".
  if (!saved || saved.ok !== true) {
    return json({ ok: false, error: (saved && saved.error) || "refused",
                  message: saved && saved.message }, 409, cors);
  }

  scSyncNotion(env, ctx, sb, saved.notion);
  // One short line when a connector says the intro has happened.
  if (status === "intro_made" || status === "call_booked") {
    notifySlackScIntro(env, ctx, { status, row: (saved.notion || [])[0] });
  }

  return json({ ok: true, id: saved.id }, 200, cors);
}

/* ---- the #sc-leads posts ----------------------------------------------
 *
 * Three shapes, one channel, one webhook. The bot token belongs to another
 * Slack workspace and could never reach #sc-leads, so all three go through
 * SLACK_SC_LEADS_WEBHOOK_URL.
 *
 * NEVER A PHONE NUMBER AND NEVER THE LEAD'S EMAIL. Neither is stored, so
 * neither can be posted. An upload says only how many of what; a single add
 * names the one person, which is the point of it.
 */

const SC_DASHBOARD_LINK = "<https://timerich.ai/club/deal-hub-admin|Open the lead dashboard>";

// The agreement's own wording, which is what Ella reads in Slack.
const SC_PATH_LABEL = {
  team_5: "5% We do the outreach",
  connector_10: "10% You bring the deal",
  accelerator_20: "20% Founder into the accelerator",
  community_20: "20% Founder community",
  none: "No path yet",
};

function scPostSlack(env, ctx, text) {
  const webhook = env && env.SLACK_SC_LEADS_WEBHOOK_URL;
  if (!webhook) return;                       // not configured: skip, silently

  const work = fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, mrkdwn: true }),
  }).then(
    (res) => {
      // Status only. The URL is a secret and the rows are already saved.
      if (!res.ok) console.error("[super-connector] slack webhook returned", res.status);
    },
    () => { console.error("[super-connector] slack webhook request failed"); }
  );

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

// "Brand 3, Founder 1" from { Brand: 3, Founder: 1 }, in a fixed order so
// two posts about the same shape of upload read the same.
function scBreakdown(counts, order, label) {
  const parts = [];
  for (const key of order) {
    const n = Number((counts || {})[key]) || 0;
    if (n) parts.push(`${label ? label(key) : key} ${n}`);
  }
  return parts.join(", ") || "none";
}

function notifySlackScUpload(env, ctx, info) {
  const lines = [
    "*New Super Connector upload*",
    `*Connector:* ${calEsc(info.connector)}${info.email ? ` (${calEsc(info.email)})` : ""}`,
    `*Rows:* ${info.saved}   *Leads:* ${info.leads}`,
    `*By type:* ${scBreakdown(info.byType, SC_NOTION_TYPES)}`,
    `*By path:* ${scBreakdown(info.byPath, SC_PATHS, (key) => SC_PATH_LABEL[key] || key)}`,
    `*Warm:* ${info.warm}   *Cold:* ${info.cold}`,
    `*Intros already made:* ${info.intros}`,
  ];
  if (info.duplicates) lines.push(`*Already shared by someone else:* ${info.duplicates}`);
  if (info.skipped) lines.push(`*Rows skipped (no LinkedIn URL):* ${info.skipped}`);
  lines.push(SC_DASHBOARD_LINK);
  scPostSlack(env, ctx, lines.join("\n"));
}

function notifySlackScSingle(env, ctx, info) {
  const row = info.row || {};
  const lines = [
    "*New Super Connector intro*",
    `*Lead:* ${calEsc(scLeadName(row))}${row.company ? ` at ${calEsc(row.company)}` : ""}`,
    `*Type:* ${scNotionType(row.area)}`,
    `*Path:* ${SC_PATH_LABEL[row.commission_path] || SC_PATH_LABEL.none}`,
    `*Warm or cold:* ${row.warmth === "warm" ? "Warm" : "Cold"}`,
    `*Intro made:* ${row.status === "intro_made" || row.status === "call_booked" ? "Yes" : "No"}`,
    `*Connector:* ${calEsc(info.connector)}${info.email ? ` (${calEsc(info.email)})` : ""}`,
  ];
  if (row.reason) lines.push(`*Reason:* ${calEsc(row.reason)}`);
  if (row.linkedin_url) lines.push(`<${row.linkedin_url}|Open on LinkedIn>`);
  if (info.duplicates) lines.push("*Already shared by someone else*");
  lines.push(SC_DASHBOARD_LINK);
  scPostSlack(env, ctx, lines.join("\n"));
}

function notifySlackScIntro(env, ctx, info) {
  const row = info.row || {};
  const lines = [
    `*${info.status === "call_booked" ? "Call booked" : "Intro made"}*`,
    `*Lead:* ${calEsc(scLeadName(row))}${row.company ? ` at ${calEsc(row.company)}` : ""}`,
    `*Connector:* ${calEsc(row.connector)}`,
    `*Path:* ${SC_PATH_LABEL[row.commission_path] || SC_PATH_LABEL.none}`,
    SC_DASHBOARD_LINK,
  ];
  scPostSlack(env, ctx, lines.join("\n"));
}


function corsHeaders(request, env) {
  const allowed = (env.ALLOWED_ORIGIN || "*")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin") || "";
  let allow = allowed[0] || "*";
  if (allowed.includes("*")) {
    allow = "*";
  } else {
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    if (allowed.includes(origin) || isLocal || isSandboxOrigin(origin)) allow = origin;
  }
  return {
    "Access-Control-Allow-Origin": allow,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}
function authHeaders(env) {
  return { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION };
}
function buildProp(type, value) {
  switch (type) {
    case "email": return { email: value };
    case "phone_number": return { phone_number: value };
    case "url": return { url: /^https?:\/\//i.test(value) ? value : `https://${value}` };
    case "select": return { select: { name: clip(value, 100) } };
    case "multi_select":
      return {
        multi_select: value.split(",").map((s) => ({ name: clip(s.trim(), 100) })).filter((o) => o.name),
      };
    case "number": {
      const n = parseFloat(value.replace(/[^0-9.\-]/g, ""));
      return { number: isNaN(n) ? null : n };
    }
    case "checkbox": return { checkbox: /^(yes|true|1)$/i.test(value) };
    case "rich_text":
    default: return { rich_text: [{ text: { content: clip(value, 2000) } }] };
  }
}
function paragraph(text) {
  return {
    object: "block",
    type: "paragraph",
    paragraph: { rich_text: [{ text: { content: clip(text, 2000) } }] },
  };
}
function clip(s, n) { s = String(s); return s.length > n ? s.slice(0, n) : s; }
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// Portal passcode emails (manual administrator action only)
// ---------------------------------------------------------------------------
// The endpoint intentionally does not use the normal CORS response headers.
// Call it with:
//   POST /portal-passcode-emails
//   Authorization: Bearer <PORTAL_PASSCODE_ADMIN_TOKEN>
//   { "mode": "dry_run" }
// or, after reviewing the dry run:
//   { "mode": "send", "confirm": "SEND_PORTAL_PASSCODES" }
// A real email-format test can be sent only to one or two addresses supplied
// in the request body that also appear in PORTAL_PASSCODE_TEST_RECIPIENTS:
//   { "mode": "test_send", "test_recipients": ["team@example.com"],
//     "confirm": "SEND_PORTAL_PASSCODE_TEST" }
//
// Required secrets (put only in worker/.dev.vars locally or Wrangler secrets
// in production): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY,
// PORTAL_PASSCODE_ADMIN_TOKEN, PORTAL_PASSCODE_FROM and
// PORTAL_PASSCODE_REPLY_TO.
// Buyer sends are blocked unless Gideon explicitly enables
// PORTAL_PASSCODE_BUYER_SEND_ENABLED after Ella approves the portal.

const PORTAL_PASSCODE_SEND_CONFIRMATION = "SEND_PORTAL_PASSCODES";
const PORTAL_PASSCODE_TEST_CONFIRMATION = "SEND_PORTAL_PASSCODE_TEST";
const PORTAL_ADMIN_HEADERS = { "Cache-Control": "no-store" };
const PORTAL_RECIPIENT_ROLES = new Set(["buyer", "second_seat"]);

async function handlePortalPasscodeEmails(request, env) {
  if (request.method !== "POST") {
    return portalAdminJson({ error: "Method not allowed" }, 405);
  }

  const authorization = request.headers.get("Authorization") || "";
  const suppliedToken = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!(await portalSecretsEqual(suppliedToken, env.PORTAL_PASSCODE_ADMIN_TOKEN))) {
    return portalAdminJson({ error: "Unauthorized" }, 401);
  }

  let input;
  try {
    input = await request.json();
  } catch {
    return portalAdminJson({ error: "Invalid JSON" }, 400);
  }

  const mode = String(input && input.mode || "");
  if (mode !== "dry_run" && mode !== "send" && mode !== "test_send") {
    return portalAdminJson({ error: "mode must be dry_run, test_send, or send" }, 400);
  }
  if (mode === "send" && input.confirm !== PORTAL_PASSCODE_SEND_CONFIRMATION) {
    return portalAdminJson({ error: "Send requires the explicit confirmation phrase" }, 400);
  }
  if (mode === "test_send" && input.confirm !== PORTAL_PASSCODE_TEST_CONFIRMATION) {
    return portalAdminJson({ error: "Test send requires the explicit confirmation phrase" }, 400);
  }

  const missing = portalMissingConfig(env, mode);
  if (missing.length) {
    // Configuration names are safe operational diagnostics; never log values.
    console.error("portal-passcodes: missing configuration", missing.join(", "));
    return portalAdminJson({ error: "Portal passcode email service is not configured" }, 500);
  }

  if (mode === "test_send") {
    const testRecipients = portalTestRecipients(input.test_recipients, env.PORTAL_PASSCODE_TEST_RECIPIENTS);
    if (!testRecipients) {
      return portalAdminJson({ error: "test_recipients must contain one or two unique valid email addresses" }, 400);
    }
    return sendPortalPasscodeTestEmails(testRecipients, env);
  }

  // Dry runs are always safe, but a real buyer batch has a separate hard
  // release gate. This value is intentionally not set by code or requests:
  // Gideon must set it in the production Worker only after Ella confirms the
  // portal is finished.
  if (mode === "send" && env.PORTAL_PASSCODE_BUYER_SEND_ENABLED !== "true") {
    return portalAdminJson({ error: "Buyer passcode sends are disabled pending portal approval" }, 403);
  }

  let members;
  try {
    members = await fetchEligiblePortalMembers(env);
  } catch (err) {
    console.error("portal-passcodes: could not read eligible members", String(err));
    return portalAdminJson({ error: "Could not load eligible portal members" }, 502);
  }

  const eligible = members.filter((member) => isValidPortalMember(member));
  const skipped = members.length - eligible.length;

  if (mode === "dry_run") {
    console.log("portal-passcodes: dry run complete", { eligible: eligible.length, skipped });
    return portalAdminJson({
      ok: true,
      mode: "dry_run",
      eligible: eligible.length,
      skipped,
      // Previews prove the final copy and recipient list without exposing PII
      // or the credentials that grant portal access.
      previews: eligible.map((member) => portalEmailPreview(member)),
    }, 200);
  }

  let sent = 0;
  let failed = 0;
  for (const member of eligible) {
    try {
      await sendPortalPasscodeEmail(member, env);
      const recorded = await recordPasscodeEmailSent(member.id, env);
      if (!recorded) {
        // Resend's idempotency key prevents an immediate retry from creating a
        // second email. Do not expose the member identity in logs.
        console.error("portal-passcodes: email accepted but sent timestamp was not recorded");
        failed++;
        continue;
      }
      sent++;
    } catch (err) {
      console.error("portal-passcodes: one email was not sent", String(err));
      failed++;
    }
  }

  console.log("portal-passcodes: manual send batch complete", { eligible: eligible.length, sent, failed, skipped });
  return portalAdminJson({
    ok: failed === 0,
    mode: "send",
    eligible: eligible.length,
    sent,
    failed,
    skipped,
  }, failed ? 207 : 200);
}

function portalMissingConfig(env, mode) {
  const required = ["PORTAL_PASSCODE_ADMIN_TOKEN"];
  if (mode !== "dry_run") {
    required.push("RESEND_API_KEY", "PORTAL_PASSCODE_FROM", "PORTAL_PASSCODE_REPLY_TO");
  }
  if (mode !== "test_send") required.push("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY");
  return required
    .filter((key) => !String(env[key] || "").trim());
}

async function portalSecretsEqual(supplied, expected) {
  if (!supplied || !expected) return false;
  const encoder = new TextEncoder();
  const [suppliedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(suppliedHash);
  const b = new Uint8Array(expectedHash);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function fetchEligiblePortalMembers(env) {
  const sb = supabaseService(env);
  if (!sb) throw new Error("Supabase service is not configured");
  const members = [];
  const pageSize = 100;
  for (let offset = 0; ; offset += pageSize) {
    const query = new URLSearchParams({
      select: "id,full_name,email,passcode,role",
      active: "eq.true",
      // The database filter is the primary guard; isValidPortalMember below
      // repeats this check so a team account can never be sent a buyer email.
      role: "in.(buyer,second_seat)",
      passcode_sent_at: "is.null",
      email: "not.is.null",
      order: "id.asc",
      limit: String(pageSize),
      offset: String(offset),
    });
    const response = await fetch(`${sb.base}/rest/v1/portal_members?${query}`, {
      headers: sb.headers,
    });
    if (!response.ok) throw new Error(`Supabase read failed (${response.status})`);
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error("Supabase read returned an invalid response");
    members.push(...page);
    if (page.length < pageSize) return members;
  }
}

function isValidPortalMember(member) {
  return member && typeof member.id === "string" && /^[0-9a-f-]{36}$/i.test(member.id)
    && PORTAL_RECIPIENT_ROLES.has(member.role)
    && isEmail(member.email) && typeof member.passcode === "string" && member.passcode.trim().length >= 6;
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}

function portalEmailPreview(member) {
  const message = buildPortalPasscodeEmail(member, true);
  return {
    recipient: maskEmail(member.email),
    name: member.full_name ? String(member.full_name).trim() : "Member",
    subject: message.subject,
    text: message.text,
  };
}

// Signing in is the email address itself now, so this email no longer
// carries a passcode. The maskCode argument is kept because the preview
// mode still passes it; there is simply nothing secret left to mask.
function buildPortalPasscodeEmail(member, maskCode) {
  const name = String(member.full_name || "").trim().split(/\s+/)[0] || "there";
  // The dry-run preview goes back to an administrator over HTTP, so the
  // address is masked there the way the recipient field already is. The
  // email that actually reaches the member carries it in full, because
  // that address is now the thing they sign in with.
  const raw = String(member.email || "").trim();
  const address = raw && maskCode ? maskEmail(raw) : raw;
  const line = address
    ? `Go to https://timerich.ai/club/signin and sign in with this email address: ${address}`
    : "Go to https://timerich.ai/club/signin and sign in with this email address.";
  return {
    subject: "Your Time Rich portal is ready",
    text: `Hi ${name},\n\nYour Time Rich portal is ready.\n\n${line}\n\nThere is no passcode to remember.\n\nQuestions? Reply to this email or write to emc@timerich.ai.\n\nWarmly,\nElla\nFounder, Time Rich`,
  };
}

function maskEmail(email) {
  const [local, domain] = String(email).trim().split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

function maskPasscode(passcode) {
  const code = String(passcode).trim();
  return `${code.slice(0, 2)}***${code.slice(-2)}`;
}

function portalTestRecipients(value, allowedValue) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return null;
  const recipients = value.map((email) => String(email || "").trim());
  if (!recipients.every(isEmail)) return null;
  const unique = new Set(recipients.map((email) => email.toLowerCase()));
  if (unique.size !== recipients.length) return null;

  // The test endpoint must not become a general-purpose email sender if its
  // admin token is exposed. Gideon explicitly configures one or two team
  // recipients outside the request, then the request may use only those.
  const allowed = String(allowedValue || "").split(",")
    .map((email) => email.trim().toLowerCase()).filter(isEmail);
  if (allowed.length < 1 || allowed.length > 2 || new Set(allowed).size !== allowed.length) return null;
  return recipients.every((email) => allowed.includes(email.toLowerCase())) ? recipients : null;
}

async function sendPortalPasscodeTestEmails(recipients, env) {
  // This intentionally does not read portal_members or use a member's
  // credentials. It proves the domain, sender and final email layout safely.
  const testMember = { full_name: "Team", passcode: "TEST-12345" };
  let sent = 0;
  let failed = 0;
  for (const recipient of recipients) {
    try {
      await sendPortalPasscodeEmail(testMember, env, recipient, `portal-passcode-test/${crypto.randomUUID()}`);
      sent++;
    } catch (err) {
      console.error("portal-passcodes: one test email was not sent", String(err));
      failed++;
    }
  }
  console.log("portal-passcodes: manual test-send complete", { requested: recipients.length, sent, failed });
  return portalAdminJson({ ok: failed === 0, mode: "test_send", requested: recipients.length, sent, failed }, failed ? 207 : 200);
}

async function sendPortalPasscodeEmail(member, env, recipient = member.email, idempotencyKey = `portal-passcode/${member.id}`) {
  const message = buildPortalPasscodeEmail(member, false);
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      // A retry with the same member still maps to the same Resend email.
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      from: env.PORTAL_PASSCODE_FROM,
      reply_to: env.PORTAL_PASSCODE_REPLY_TO,
      to: [recipient],
      subject: message.subject,
      text: message.text,
    }),
  });
  if (!response.ok) throw new Error(`Resend send failed (${response.status})`);
}

async function recordPasscodeEmailSent(memberId, env) {
  const sb = supabaseService(env);
  if (!sb) throw new Error("Supabase service is not configured");
  const url = `${sb.base}/rest/v1/portal_members?id=eq.${encodeURIComponent(memberId)}&passcode_sent_at=is.null`;
  const response = await fetch(url, {
    method: "PATCH",
    headers: { ...sb.headers, Prefer: "return=representation" },
    body: JSON.stringify({ passcode_sent_at: new Date().toISOString() }),
  });
  if (!response.ok) throw new Error(`Supabase sent-timestamp update failed (${response.status})`);
  const updated = await response.json();
  return Array.isArray(updated) && updated.length === 1;
}

function portalAdminJson(obj, status) {
  return json(obj, status, PORTAL_ADMIN_HEADERS);
}

// ---------------------------------------------------------------------------
// ThriveCart sends order totals in whole cents ("99700" for $997.00), but the
// Amount column in Notion is a text property, so it has to arrive already
// formatted. Only a plain integer is treated as cents: anything else (an empty
// value, something already carrying a decimal point, or a non-numeric string)
// is passed through untouched rather than guessed at and turned into NaN.
function centsToAmount(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return "";
  if (!/^-?\d+$/.test(value)) return value;
  return (Number(value) / 100).toFixed(2);
}

// ---------------------------------------------------------------------------
// Automatic onboarding emails (welcome now, prep two hours later)
//
// A new member gets two emails: the welcome straight away, and the prep email
// about two hours later. The second one is not a cron job — both are handed to
// Resend in the same request, and the prep one carries `scheduled_at`, so
// Resend holds it and sends it at that time.
//
// Who gets them is decided by portal_upsert_member, not by this file: it
// returns created=false for a row that already existed, and the callers only
// get here on created=true. That is what makes a webhook retry, a repeat
// purchase and an existing member all silent. A refund or a test-mode order
// never reaches the upsert in the first place.
//
// Nothing in here may throw: it runs inside ctx.waitUntil(), and a Resend
// outage must not change the response ThriveCart or the onboarding form gets.
// Nothing in here logs an email address either.
//
// Env:
//   ONBOARDING_EMAILS_ENABLED  must be exactly "true" or neither member email
//                              is sent. Default off. While it is off a new
//                              member does not land silently: one internal
//                              alert goes to ONBOARDING_ALERT_TO instead, so
//                              the welcome can be written by hand.
//                              Both emails below still carry Cohort 1 dates,
//                              which is why they are paused. Turning this back
//                              on for Cohort 2 means rewriting that copy and
//                              moving ONBOARDING_KICKOFF_MS first.
//   ONBOARDING_FROM            sender; falls back to PORTAL_PASSCODE_FROM.
//   RESEND_API_KEY             the existing key the passcode emails use.
// ---------------------------------------------------------------------------

const ONBOARDING_PREP_DELAY_MS = 2 * 60 * 60 * 1000;
const ONBOARDING_REPLY_TO = "emc@timerichclub.com";

// Where the internal "a buyer arrived and the welcome is paused" alert goes.
const ONBOARDING_ALERT_TO = "emc@timerichclub.com";

// Monday 26 October 2026, 12pm ET. ET is still daylight time that week (it
// ends on 1 November), so noon is 16:00 UTC.
const ONBOARDING_KICKOFF_MS = Date.UTC(2026, 9, 26, 16, 0, 0);

// Every link either email is allowed to carry, named once so the copy below
// and the tests both read from the same list.
//
// The Club is live and a buyer is added to it on purchase, so after kickoff
// both emails point there: it is where a late joiner finds the replays and
// this week's steps. Before kickoff there is nothing to catch up on, so the
// Club is left out and announcements go to WhatsApp instead.
const ONBOARDING_LINKS = {
  onboard: "https://timerich.ai/onboard/",
  calendar: "https://www.addevent.com/calendar/z0j4nlqbgt6b",
  questions: "https://timerich.ai/superhuman/",
  instagram: "https://www.instagram.com/timerichtalk",
  wispr: "https://wisprflow.ai/info/redeem-promo?code=TIMERICH6&months=6",
  wisprGuide: "https://superhumanos.notion.site/Wispr-Flow-setup-Superhuman-Accelerator-401ca5ebe5578114bfc3d3bc73be21bd",
  toolsGuide: "https://superhumanos.notion.site/Connect-your-tools-to-your-AI-Superhuman-Accelerator-401ca5ebe557817aaa44ff89de92a091",
  compass: "https://docs.google.com/document/d/1c50ST_FSASEOCIh1z3GQhkdNl9eqFjY0asvk-MC1X5s/copy",
  whatsapp: "https://chat.whatsapp.com/E5GU1dvuHhFDI77yO88OIw?mode=gi_t",
  slack: "https://join.slack.com/t/timerichclub/shared_invite/zt-4dry4ppfn-yV~VNRrHW_z3K3AFtbnOJQ",
  club: "https://timerich.ai/club",
};

function onboardingEmailsEnabled(env) {
  return String(env && env.ONBOARDING_EMAILS_ENABLED) === "true";
}

function onboardingFrom(env) {
  return String((env && (env.ONBOARDING_FROM || env.PORTAL_PASSCODE_FROM)) || "").trim();
}

// The name arrives from a ThriveCart order or the onboarding form, so it is
// someone's input and goes through htmlEscape before it reaches any markup.
function onboardingGreeting(fullName) {
  const first = String(fullName == null ? "" : fullName).trim().split(/\s+/)[0] || "";
  return first ? `Hi ${first},` : "Hi there,";
}

function htmlEscape(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// A link is always hyperlinked words. The address itself never appears in the
// HTML a member reads; the plain-text alternative has nowhere else to put it,
// so there it follows the words in brackets.
function onboardingLink(href, label) {
  return `<a href="${htmlEscape(href)}" style="color:#424B36;text-decoration:underline;">${htmlEscape(label)}</a>`;
}
function onboardingLinkText(href, label) {
  return `${label} (${href})`;
}

// One shell for both emails, so they arrive looking like the same pair.
function onboardingHtmlDocument(title, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${htmlEscape(title)}</title>
</head>
<body style="margin:0;padding:0;background:#FFFDFB;">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.6;color:#1A1816;">
${bodyHtml}
</div>
</body>
</html>`;
}

// The sign-off and the kickoff sentence both depend on whether the email lands
// before or after Monday 26 October. The prep email is scheduled two hours
// out, so each email is built against its own send time rather than against
// "now": an order placed two hours before kickoff gets the pre-kickoff welcome
// and the post-kickoff prep, which is correct for both.
function onboardingAfterKickoff(at) {
  return Number(at) >= ONBOARDING_KICKOFF_MS;
}

function onboardingSignOff(at) {
  return onboardingAfterKickoff(at) ? "See you at the next session!" : "See you Monday!";
}

function buildOnboardingWelcomeEmail({ greeting, role, at }) {
  const after = onboardingAfterKickoff(at);
  const L = ONBOARDING_LINKS;
  const isBuyer = role !== "second_seat";

  const opening = after
    ? "You're in! Welcome to the Superhuman Accelerator. We kicked off on Monday 26 October, and we're live on Zoom every Monday and Friday at 12pm ET until Friday 20 November."
    : "You're in! Welcome to the Superhuman Accelerator. We kick off on Monday 26 October at 12pm ET, and we're live on Zoom every Monday and Friday at 12pm ET until Friday 20 November.";

  // A late joiner is already a Club member, so the replays and the current
  // week's steps are waiting for them. Only worth saying once the cohort has
  // started, which is why this sits behind `after`.
  const clubHtml = `<p>You're already in the Club: ${onboardingLink(L.club, "log in at timerich.ai/club")} with this email address to watch every session replay and find this week's steps.</p>`;
  const clubText = `You're already in the Club: ${onboardingLinkText(L.club, "log in at timerich.ai/club")} with this email address to watch every session replay and find this week's steps.`;

  // A buyer is told about their +1; the +1 is told that they are one. The
  // paragraph above already opens with "You're in!", so the +1's line does not
  // say it a second time.
  const seatHtml = isBuyer
    ? `<p>Your seat includes a +1. Add them at ${onboardingLink(L.onboard, "timerich.ai/onboard")}: enter this email address, choose &quot;Add them now&quot; and enter their name and email.</p>`
    : `<p>You've been added as a +1, so your seat is ready.</p>`;
  const seatText = isBuyer
    ? `Your seat includes a +1. Add them at ${onboardingLinkText(L.onboard, "timerich.ai/onboard")}: enter this email address, choose "Add them now" and enter their name and email.`
    : `You've been added as a +1, so your seat is ready.`;

  const signOff = onboardingSignOff(at);

  const html = onboardingHtmlDocument(
    "Welcome to the Superhuman Accelerator",
    [
      `<p>${htmlEscape(greeting)}</p>`,
      `<p>${opening}</p>`,
      ...(after ? [clubHtml] : []),
      seatHtml,
      `<p><strong>Your next steps</strong></p>`,
      `<ol style="padding-left:20px;margin:0 0 16px;">`,
      `<li style="margin-bottom:8px;"><strong>Add every live session to your calendar:</strong> ${onboardingLink(L.calendar, "add them here")}.</li>`,
      `<li style="margin-bottom:8px;"><strong>Fill in your ${onboardingLink(L.questions, "onboarding questions")}</strong> (about 10 minutes).</li>`,
      `<li style="margin-bottom:8px;"><strong>Join the ${onboardingLink(L.whatsapp, "Superhuman WhatsApp group")}</strong> for announcements.</li>`,
      `</ol>`,
      `<p>We really appreciate it during the cohort: attend each session, share 1 LinkedIn post and 2 Instagram stories about your experience, tagging ${onboardingLink(L.instagram, "@timerichtalk")}.</p>`,
      `<p>In 2 hours you'll see the preparation work to become Superhuman.</p>`,
      `<p>${htmlEscape(signOff)}</p>`,
      `<p>Time Rich Team</p>`,
    ].join("\n")
  );

  const text = [
    greeting,
    "",
    opening,
    ...(after ? ["", clubText] : []),
    "",
    seatText,
    "",
    "Your next steps",
    `1. Add every live session to your calendar: ${onboardingLinkText(L.calendar, "add them here")}.`,
    `2. Fill in your ${onboardingLinkText(L.questions, "onboarding questions")} (about 10 minutes).`,
    `3. Join the ${onboardingLinkText(L.whatsapp, "Superhuman WhatsApp group")} for announcements.`,
    "",
    `We really appreciate it during the cohort: attend each session, share 1 LinkedIn post and 2 Instagram stories about your experience, tagging ${onboardingLinkText(L.instagram, "@timerichtalk")}.`,
    "",
    "In 2 hours you'll see the preparation work to become Superhuman.",
    "",
    signOff,
    "",
    "Time Rich Team",
  ].join("\n");

  return { subject: "Welcome to the Superhuman Accelerator", html, text };
}

function buildOnboardingPrepEmail({ greeting, at }) {
  const after = onboardingAfterKickoff(at);
  const L = ONBOARDING_LINKS;
  const signOff = onboardingSignOff(at);

  // Someone who buys mid-cohort is not preparing for Day 1, they are catching
  // up, so the framing of the work changes even though the work does not.
  const intro = after
    ? "Set aside about an hour for these steps so you can catch up and build with us live. Bring a pen and paper to every call."
    : "Set aside about an hour for these steps, so on Day 1 we build instead of setting up. Bring a pen and paper to every call.";

  // The live audit was Week 1. A late joiner does it from the Club instead.
  const auditLine = after
    ? "You'll use it for the Time Rich Audit in Week 1 of the Club."
    : "We'll run the Time Rich Audit on it live.";

  const html = onboardingHtmlDocument(
    "Preparation to Become Superhuman",
    [
      `<p>${htmlEscape(greeting)}</p>`,
      `<p>${intro}</p>`,
      `<ol style="padding-left:20px;margin:0 0 16px;">`,
      `<li style="margin-bottom:10px;"><strong>Use a paid AI plan with the desktop app:</strong> Claude Pro or ChatGPT Plus.</li>`,
      `<li style="margin-bottom:10px;"><strong>Install Wispr Flow</strong> (6 months Pro on us). ${onboardingLink(L.wispr, "Download it here")} on your Mac or PC, then follow ${onboardingLink(L.wisprGuide, "this step-by-step guide")}. When the desktop app asks for a code, enter TIMERICH6. Wispr will ask for a card to activate it, but you won't be charged for the 6 months.</li>`,
      `<li style="margin-bottom:10px;"><strong>Connect your tools to your AI.</strong> In Wispr Flow, open Settings, then MCP, and add it to Claude. For your other tools, ${onboardingLink(L.toolsGuide, "here is the guide")}.</li>`,
      `<li style="margin-bottom:10px;"><strong>Record last week.</strong> Turn on Wispr Flow's notetaker and talk for 2 minutes about last week, day by day: what you did and where the hours went. ${auditLine}</li>`,
      `<li style="margin-bottom:10px;"><strong>Your Business COMPASS</strong> is the most important setup of the week: it's the page your AI reads before it does anything for you. ${onboardingLink(L.compass, "Make your copy here")}, click into each section and talk it through with Wispr.</li>`,
      `<li style="margin-bottom:10px;"><strong>Join the ${onboardingLink(L.whatsapp, "Superhuman WhatsApp group")}</strong> for announcements.</li>`,
      `<li style="margin-bottom:10px;"><strong>Join the ${onboardingLink(L.slack, "Time Rich Club Slack")}</strong>, where the cohort, our experts and the team work together. Add your photo so the cohort knows who you are. Please read the TRC Club Code pinned in #superhuman-accelerator.</li>`,
      ...(after ? [`<li style="margin-bottom:10px;"><strong>Catch up in the ${onboardingLink(L.club, "Club")}</strong>: watch the session replays and start this week's steps.</li>`] : []),
      `</ol>`,
      `<p>${htmlEscape(signOff)}</p>`,
      `<p>Time Rich Team</p>`,
    ].join("\n")
  );

  const text = [
    greeting,
    "",
    intro,
    "",
    "1. Use a paid AI plan with the desktop app: Claude Pro or ChatGPT Plus.",
    `2. Install Wispr Flow (6 months Pro on us). ${onboardingLinkText(L.wispr, "Download it here")} on your Mac or PC, then follow ${onboardingLinkText(L.wisprGuide, "this step-by-step guide")}. When the desktop app asks for a code, enter TIMERICH6. Wispr will ask for a card to activate it, but you won't be charged for the 6 months.`,
    `3. Connect your tools to your AI. In Wispr Flow, open Settings, then MCP, and add it to Claude. For your other tools, ${onboardingLinkText(L.toolsGuide, "here is the guide")}.`,
    `4. Record last week. Turn on Wispr Flow's notetaker and talk for 2 minutes about last week, day by day: what you did and where the hours went. ${auditLine}`,
    `5. Your Business COMPASS is the most important setup of the week: it's the page your AI reads before it does anything for you. ${onboardingLinkText(L.compass, "Make your copy here")}, click into each section and talk it through with Wispr.`,
    `6. Join the ${onboardingLinkText(L.whatsapp, "Superhuman WhatsApp group")} for announcements.`,
    `7. Join the ${onboardingLinkText(L.slack, "Time Rich Club Slack")}, where the cohort, our experts and the team work together. Add your photo so the cohort knows who you are. Please read the TRC Club Code pinned in #superhuman-accelerator.`,
    ...(after ? [`8. Catch up in the ${onboardingLinkText(L.club, "Club")}: watch the session replays and start this week's steps.`] : []),
    "",
    signOff,
    "",
    "Time Rich Team",
  ].join("\n");

  return { subject: "Preparation to Become Superhuman", html, text };
}

// One POST to Resend. `scheduledAt` is what turns the prep email into a
// send-later: Resend holds it and delivers at that ISO 8601 time, so there is
// no cron and no second request two hours from now.
async function sendOnboardingResendEmail(env, { from, to, message, idempotencyKey, scheduledAt }) {
  const payload = {
    from,
    reply_to: ONBOARDING_REPLY_TO,
    to: [to],
    subject: message.subject,
    html: message.html,
    text: message.text,
  };
  if (scheduledAt) payload.scheduled_at = scheduledAt;

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      // Keyed on the member id, so a replayed webhook that somehow got past
      // the created=true gate still maps to the one email at Resend.
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(`Resend send failed (${response.status})`);
}

// What the buyer bought, in words, for the internal alert. ThriveCart names
// the product differently depending on how the cart was built, and a
// form-urlencoded order arrives flattened ("order_items[0][name]"), so every
// shape it is known to use is tried. The amount and the order id follow
// whatever is found, so the alert says something useful even when the payload
// never names the product at all.
function thriveCartPurchaseLabel(body, amount, orderId) {
  const b = body && typeof body === "object" ? body : {};
  const direct = b.base_product_name || b.base_product_label || b.product_name ||
    (b.order && (b.order.base_product_name || b.order.product_name));
  let name = String(direct == null ? "" : direct).trim();
  if (!name) {
    const key = Object.keys(b).find((k) => /^order_items\[\d+\]\[name\]$/.test(k));
    if (key) name = String(b[key] == null ? "" : b[key]).trim();
  }

  const parts = [clip(name, 120) || "Superhuman Accelerator (not named on the order)"];
  if (amount) parts.push(`$${amount}`);
  if (orderId) parts.push(`order ${clip(orderId, 60)}`);
  return parts.join(", ");
}

// The internal alert that stands in for the member emails while they are
// paused, so nobody buys and hears nothing. One email, to the team, carrying
// the three things needed to write the welcome by hand: who, their address,
// and what they bought.
//
// Keyed on the member id like the member emails are, so a replayed webhook
// that somehow got past the created=true gate still maps to one alert at
// Resend. Never throws, and never logs an address.
async function sendOnboardingPausedAlert(env, { from, to, fullName, role, purchase, memberId }, tag) {
  const lead = role === "second_seat" ? "New accelerator +1" : "New accelerator buyer";
  const who = String(fullName || "").trim() || "(no name on the order)";
  const what = String(purchase || "").trim() || "Superhuman Accelerator";
  const line = `${lead}: ${who}, ${to}, ${what}. Automatic welcome emails are paused, send the Cohort 2 welcome by hand.`;

  try {
    await sendOnboardingResendEmail(env, {
      from,
      to: ONBOARDING_ALERT_TO,
      message: {
        subject: `${lead} - send the Cohort 2 welcome by hand`,
        html: onboardingHtmlDocument(lead, `<p>${htmlEscape(line)}</p>`),
        text: line,
      },
      idempotencyKey: `onboarding-paused-alert/${memberId}`,
    });
    console.log(tag, "onboarding: paused alert sent to the team");
  } catch (err) {
    console.error(tag, "onboarding: paused alert FAILED",
      err && err.message ? err.message : "unknown error");
  }
}

// The whole thing, start to finish. Never throws and never logs an address.
async function sendOnboardingEmails(env, { email, fullName, role, purchase, memberId }, tag, now = Date.now()) {
  try {
    if (!env.RESEND_API_KEY) {
      console.log(tag, "onboarding: SKIPPED - RESEND_API_KEY is not set on the worker");
      return;
    }
    const from = onboardingFrom(env);
    if (!from) {
      console.log(tag, "onboarding: SKIPPED - neither ONBOARDING_FROM nor PORTAL_PASSCODE_FROM is set");
      return;
    }
    const to = normKey(email);
    if (!EMAIL_RE.test(to)) {
      console.log(tag, "onboarding: SKIPPED - not a valid email");
      return;
    }
    if (!memberId) {
      console.log(tag, "onboarding: SKIPPED - no member id to key the send on");
      return;
    }

    // The one switch. Off, and the member hears nothing automatic: the team
    // gets the alert and sends the Cohort 2 welcome by hand. On, and the pair
    // below goes out exactly as it always did. Everything the purchase does
    // besides these emails - the Notion row, portal access - sits outside this
    // function and is untouched either way.
    if (!onboardingEmailsEnabled(env)) {
      console.log(tag, 'onboarding: PAUSED - ONBOARDING_EMAILS_ENABLED is not "true"; alerting the team instead');
      await sendOnboardingPausedAlert(env, { from, to, fullName, role, purchase, memberId }, tag);
      return;
    }

    const greeting = onboardingGreeting(fullName);
    const prepAt = Number(now) + ONBOARDING_PREP_DELAY_MS;

    const welcome = buildOnboardingWelcomeEmail({ greeting, role, at: now });
    const prep = buildOnboardingPrepEmail({ greeting, at: prepAt });

    // Both go out in this one request. allSettled, not all: a failed welcome
    // must not take the scheduled prep email down with it.
    const results = await Promise.allSettled([
      sendOnboardingResendEmail(env, {
        from, to, message: welcome,
        idempotencyKey: `onboarding-welcome/${memberId}`,
      }),
      sendOnboardingResendEmail(env, {
        from, to, message: prep,
        idempotencyKey: `onboarding-prep/${memberId}`,
        scheduledAt: new Date(prepAt).toISOString(),
      }),
    ]);

    console.log(tag, "onboarding: welcome", results[0].status === "fulfilled" ? "sent" : "FAILED",
      "| prep scheduled", results[1].status === "fulfilled" ? "ok" : "FAILED");
    for (const result of results) {
      if (result.status === "rejected") {
        console.error(tag, "onboarding: send failed",
          result.reason && result.reason.message ? result.reason.message : "unknown error");
      }
    }
  } catch (err) {
    console.error(tag, "onboarding: emails failed", err && err.message ? err.message : "unknown error");
  }
}

// ThriveCart Purchase Webhook (POST /thrivecart-webhook)
// ---------------------------------------------------------------------------
async function handleThriveCartWebhook(request, env, cors, ctx) {
  let body;
  const contentType = request.headers.get("content-type") || "";
  try {
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const text = await request.text();
      const params = new URLSearchParams(text);
      body = {};
      for (const [k, v] of params.entries()) {
        body[k] = v;
      }
    } else {
      body = await request.json();
    }
  } catch (err) {
    return json({ ok: false, error: "Invalid webhook payload" }, 400, cors);
  }

  // [TC] tracing: everything below is console only - no behaviour depends on it.
  console.log("[TC] received", JSON.stringify({
    contentType,
    keys: Object.keys(body).slice(0, 40),
    eventRaw: body.event ?? body.type ?? null,
    eventResolved: String(body.event || body.type || "order.success").toLowerCase(),
    modeRaw: body.mode ?? null,
    hasSecretInBody: Boolean(body.thrivecart_secret || body.secret),
    hasSecretInHeader: Boolean(request.headers.get("x-thrivecart-secret")),
  }));

  if (!env.THRIVECART_SECRET) {
    console.log("[TC] secret check: FAILED - THRIVECART_SECRET is not set on the worker");
    return json({ ok: false, error: "ThriveCart webhook is not configured" }, 503, cors);
  }
  const incomingSecret = body.thrivecart_secret || body.secret || request.headers.get("x-thrivecart-secret");
  if (incomingSecret !== env.THRIVECART_SECRET) {
    console.log("[TC] secret check: FAILED - sent secret does not match the worker's THRIVECART_SECRET");
    return json({ ok: false, error: "Invalid secret" }, 401, cors);
  }
  console.log("[TC] secret check: PASSED");

  const event = String(body.event || body.type || "order.success").toLowerCase();
  if (event !== "order.success" && event !== "order.refund") {
    console.log("[TC] branch: IGNORED - event", JSON.stringify(event), "is neither order.success nor order.refund; nothing written to Notion");
    return json({ ok: true, ignored: true, event }, 200, cors);
  }

  // Extract customer data
  const customer = body.customer || {};
  const email = String(customer.email || body.email || body["customer[email]"] || "").trim();
  const firstName = String(customer.first_name || body.first_name || body["customer[first_name]"] || "").trim();
  const lastName = String(customer.last_name || body.last_name || body["customer[last_name]"] || "").trim();
  const fullName = String(customer.name || body.name || `${firstName} ${lastName}`).trim();

  // Extract passthrough tracking ID
  const passthrough = body.passthrough || {};
  const trackingId = String(
    passthrough.tracking_id ||
    passthrough.passthrough_id ||
    body["passthrough[tracking_id]"] ||
    body["passthrough[passthrough_id]"] ||
    body.tracking_id ||
    ""
  ).trim();

  const orderId = String(body.order_id || (body.order && body.order.id) || "").trim();
  const orderTotal = String(body.order_total || (body.order && body.order.total) || "").trim();
  const orderAmount = centsToAmount(orderTotal);   // what the Notion Amount column gets
  const isRefund = event.includes("refund");
  const paymentStatus = isRefund ? "Refunded" : "Paid";
  console.log("[TC] branch:", isRefund ? "REFUNDED" : "PAID", JSON.stringify({
    event,
    willWritePaymentStatus: paymentStatus,
    email: email || null,
    trackingId: trackingId || null,
    orderId: orderId || null,
    orderTotal: orderTotal || null,
    orderAmountWritten: orderAmount || null,
  }));

  // Portal access for the buyer. Only a live, paid order counts: ThriveCart
  // sends test-mode purchases to this same webhook with mode "test", and a
  // payload that does not say "live" at all is treated as a test too.
  //
  // A coupon order that comes to $0 is a real member and counts: nothing here
  // looks at the total, only at refund / live / email.
  //
  // The onboarding emails hang off the same call. They go out only when the
  // upsert reports created=true, so a ThriveCart retry on the same order, or
  // somebody buying a second seat for themselves, is silent.
  const isLive = String(body.mode || "").trim().toLowerCase() === "live";
  if (!isRefund && isLive && email) {
    const portalWork = (async () => {
      const member = await upsertPortalMember(env, { email, fullName, role: "buyer", orderId }, "[TC]");
      if (member && member.created) {
        await sendOnboardingEmails(env, {
          email, fullName, role: "buyer",
          purchase: thriveCartPurchaseLabel(body, orderAmount, orderId),
          memberId: member.id,
        }, "[TC]");
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(portalWork);
    else await portalWork;
  } else if (!isRefund) {
    console.log("[TC] portal: SKIPPED -", !isLive ? "not a live order" : "no email on the order");
  }

  // Cohort 2 membership. Additive: everything above has already run and
  // nothing here can change what it did or what ThriveCart gets back.
  //
  // A live order joins COHORT_CURRENT as a buyer with plus_one_status
  // 'pending'. A Cohort 1 member who buys again gets a second row, because
  // cohort is part of the key. A test-mode order is written only for an
  // address on ONBOARDING_TEST_EMAILS, and then flagged is_test.
  //
  // A refund switches off that order's rows for this cohort only.
  //
  // The whole block is wrapped. Nothing in it is allowed to reach the
  // response or the three writes above: the inner try/catch swallows a throw
  // from either cohort call, and the outer one swallows a throw from building
  // the work at all (a bad `body.mode`, a missing waitUntil). A Cohort 2 bug
  // must look like a Cohort 2 bug in the logs, never like a failed order.
  try {
    const isTestMode = String(body.mode || "").trim().toLowerCase() === "test";
    const cohortWork = (async () => {
      try {
        if (isRefund) {
          await onboardingCohortFromRefund(env, { orderId }, "[TC]");
        } else {
          await onboardingCohortFromPurchase(
            env, { email, orderId, isLive, isTest: isTestMode }, "[TC]");
        }
      } catch (err) {
        console.error("[TC] cohort: threw",
          err && err.message ? err.message : "unknown error");
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cohortWork);
    else await cohortWork;
  } catch (err) {
    console.error("[TC] cohort: block threw",
      err && err.message ? err.message : "unknown error");
  }

  const dbId = env.NOTION_SUPERHUMAN_COHORT1_DATABASE_ID;

  if (env.NOTION_TOKEN && dbId) {
    const notionWork = (async () => {
      try {
        let existingPageId = null;
        if (trackingId || email) {
          const filter = trackingId
            ? { property: "TrackingID", rich_text: { equals: trackingId } }
            : { property: "Email", email: { equals: email } };

          const queryRes = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
            method: "POST",
            headers: { ...authHeaders(env), "Content-Type": "application/json" },
            body: JSON.stringify({ filter }),
          });

          if (queryRes.ok) {
            const queryData = await queryRes.json();
            console.log("[TC] notion lookup:", JSON.stringify({
              by: trackingId ? "TrackingID" : "Email",
              value: trackingId || email,
              httpStatus: queryRes.status,
              matches: (queryData.results || []).length,
            }));
            if (queryData.results && queryData.results.length > 0) {
              existingPageId = queryData.results[0].id;
            }
          } else {
            console.log("[TC] notion lookup: QUERY FAILED", queryRes.status, await queryRes.text());
          }
        } else {
          console.log("[TC] notion lookup: SKIPPED - the payload carried neither a tracking id nor an email");
        }

        if (existingPageId) {
          const properties = {
            "Payment Status": { select: { name: paymentStatus } },
          };
          if (orderId) properties["Order ID"] = { rich_text: [{ text: { content: clip(orderId, 100) } }] };
          if (orderAmount) properties["Amount"] = { rich_text: [{ text: { content: clip(orderAmount, 50) } }] };

          console.log("[TC] notion write: UPDATING existing row", existingPageId, "->", paymentStatus);
          const patchRes = await fetch(`https://api.notion.com/v1/pages/${existingPageId}`, {
            method: "PATCH",
            headers: { ...authHeaders(env), "Content-Type": "application/json" },
            body: JSON.stringify({ properties }),
          });
          // Notion answers 400 for a select option that does not exist, and that
          // is not an exception - so without this the row silently stays Pending.
          console.log("[TC] notion write: PATCH status", patchRes.status, patchRes.ok ? "OK" : await patchRes.text());
        } else {
          const properties = {
            Name: { title: [{ text: { content: clip(fullName || email || "Purchaser", 200) } }] },
            Email: { email: email || null },
            TrackingID: { rich_text: [{ text: { content: clip(trackingId || crypto.randomUUID(), 100) } }] },
            "Payment Status": { select: { name: paymentStatus } },
          };
          if (orderId) properties["Order ID"] = { rich_text: [{ text: { content: clip(orderId, 100) } }] };

          console.log("[TC] notion write: CREATING a new row ->", paymentStatus);
          const createRes = await fetch("https://api.notion.com/v1/pages", {
            method: "POST",
            headers: { ...authHeaders(env), "Content-Type": "application/json" },
            body: JSON.stringify({ parent: { database_id: dbId }, properties }),
          });
          console.log("[TC] notion write: CREATE status", createRes.status, createRes.ok ? "OK" : await createRes.text());
        }
      } catch (err) {
        console.error("[TC] notion sync threw:", err && err.stack ? err.stack : err);
        try { console.error("[TC] error detail:", JSON.stringify(err, Object.getOwnPropertyNames(err || {}))); } catch (_) {}
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(notionWork);
    }
  }

  // Preserve existing ThriveCart-to-Google-Sheet order integration, adding tracking ID
  const ordersSheetUrl = env.GOOGLE_SHEET_ORDERS_URL || env.GOOGLE_SHEET_WEBHOOK_URL;
  if (ordersSheetUrl) {
    const sheetWork = fetch(ordersSheetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tab: "Orders",
        event,
        timestamp: new Date().toISOString(),
        orderId,
        trackingId,
        email,
        name: fullName,
        total: orderTotal,
        paymentStatus,
      }),
    }).catch((err) => console.error("Google Sheet Orders error:", err));

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(sheetWork);
    }
  }

  return json({ ok: true, event, trackingId }, 200, cors);
}

// ---------------------------------------------------------------------------
// Onboard verification & submission (GET/POST /onboard)
// ---------------------------------------------------------------------------
async function handleOnboardVerification(request, env, cors, url) {
  const trackingId = (url.searchParams.get("tracking_id") || url.searchParams.get("passthrough[tracking_id]") || "").trim();
  const email = (url.searchParams.get("email") || url.searchParams.get("customer_email") || "").trim();

  if (!trackingId && !email) {
    return json({ ok: true, verified: false, message: "No tracking ID or email provided" }, 200, cors);
  }

  const dbId = env.NOTION_SUPERHUMAN_COHORT1_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, verified: false, error: "Onboarding is not configured" }, 503, cors);
  }

  try {
    const row = await findPaidCohortOrder(env, dbId, trackingId, email);
    if (!row) return json({ ok: true, verified: false, message: "No paid order found" }, 200, cors);
    const props = row.properties || {};
    const nameVal = calProp(props["Name"]) || calProp(props["First name"]) || "Cohort Member";
    const firstName = nameVal.split(" ")[0] || "Cohort Member";
    const paymentStatus = calProp(props["Payment Status"]) || "Paid";
    const secondSeatChoice = calProp(props["Second Seat Option"]) || calProp(props["Second Seat Choice"]) || "";
    const isCompleted = Boolean(secondSeatChoice);
    // calProp returns "" for an empty date, so this is false until the
    // questionnaire has actually been saved.
    const questionnaireCompleted = Boolean(calProp(props["Questionnaire Completed"]));

    return json({
      ok: true,
      verified: true,
      firstName,
      paymentStatus,
      secondSeatChoice,
      isCompleted,
      questionnaireCompleted,
      trackingId: trackingId || calProp(props["TrackingID"]),
      whatsappUrl: env.WHATSAPP_INVITE_URL || "",
    }, 200, cors);
  } catch (err) {
    return json({ ok: false, verified: false, error: "Could not verify the order" }, 502, cors);
  }
}

async function handleOnboardSubmit(data, env, cors, ctx) {
  const trackingId = String(data.trackingId || data.tracking_id || "").trim();
  const email = String(data.email || "").trim();
  const choice = String(data.choice || "named").trim();
  const attendeeFirstName = String(data.attendeeFirstName || "").trim();
  const attendeeLastName = String(data.attendeeLastName || "").trim();
  const attendeeEmail = String(data.attendeeEmail || "").trim();

  const dbId = env.NOTION_SUPERHUMAN_COHORT1_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) return json({ ok: false, error: "Onboarding is not configured" }, 503, cors);
  if (!trackingId && !email) return json({ ok: false, error: "Order details are required" }, 400, cors);

  let paidOrder;
  try {
    paidOrder = await findPaidCohortOrder(env, dbId, trackingId, email);
  } catch {
    return json({ ok: false, error: "Could not verify the order" }, 502, cors);
  }
  if (!paidOrder) return json({ ok: false, error: "A paid order is required" }, 403, cors);

  // Portal access for the +1, on the buyer's order. Skipped when the buyer
  // named themselves, so a buyer row is never touched from this form.
  const buyerEmail = normKey(calProp(paidOrder.properties?.["Email"]) || email);
  if (choice === "named" && EMAIL_RE.test(attendeeEmail) && normKey(attendeeEmail) !== buyerEmail) {
    const attendeeName = `${attendeeFirstName} ${attendeeLastName}`;
    const portalWork = (async () => {
      const member = await upsertPortalMember(env, {
        email: attendeeEmail,
        fullName: attendeeName,
        role: "second_seat",
        orderId: calProp(paidOrder.properties?.["Order ID"]),
      }, "[onboard]");
      // Same rule as the buyer's: only a brand new member is written to. A
      // buyer who edits their +1 back to someone already on the cohort does
      // not send that person a second welcome.
      if (member && member.created) {
        await sendOnboardingEmails(
          env,
          {
            email: attendeeEmail, fullName: attendeeName, role: "second_seat",
            purchase: "+1 seat on the buyer's order",
            memberId: member.id,
          },
          "[onboard]"
        );
      }
    })();
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(portalWork);
    else await portalWork;
  }

  {
    const notionWork = (async () => {
      try {
        const properties = {
          // "Not Sure yet" is spelled exactly as the Notion select option is.
          // Notion rejects an option it does not already have, so the casing
          // here is load bearing.
          "Second Seat Option": { select: { name: choice === "named" ? "Named Attendee" : "Not Sure yet" } },
        };
        if (choice === "named") {
          if (attendeeFirstName) properties["Second Seat First Name"] = { rich_text: [{ text: { content: clip(attendeeFirstName, 100) } }] };
          if (attendeeLastName) properties["Second Seat Last Name"] = { rich_text: [{ text: { content: clip(attendeeLastName, 100) } }] };
          if (attendeeEmail) properties["Second Seat Email"] = { email: attendeeEmail };
        }

        await fetch(`https://api.notion.com/v1/pages/${paidOrder.id}`, {
          method: "PATCH",
          headers: { ...authHeaders(env), "Content-Type": "application/json" },
          body: JSON.stringify({ properties }),
        });
      } catch (err) {
        console.error("Onboard Notion sync error:", err);
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(notionWork);
    }
  }

  const sheetUrl = env.GOOGLE_SHEET_ORDERS_URL || env.GOOGLE_SHEET_WEBHOOK_URL;
  if (sheetUrl) {
    const sheetWork = fetch(sheetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tab: "Onboarding",
        timestamp: new Date().toISOString(),
        trackingId,
        email,
        choice,
        attendeeFirstName,
        attendeeLastName,
        attendeeEmail,
      }),
    }).catch((err) => console.error("Google Sheet Onboard error:", err));

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(sheetWork);
    }
  }

  return json({ ok: true }, 200, cors);
}

// ---------------------------------------------------------------------------
// Buyer questionnaire (POST /onboard-questionnaire)
//
// Allowlists for every select and multi-select column below. The browser can
// only ever land one of these strings: Notion refuses an option a database does
// not already have, and answers the whole PATCH with a 400 when it sees one, so
// an unexpected value is dropped rather than taking the write down with it.
// ---------------------------------------------------------------------------
const BQ_BUILD_PRIORITY = [
  "Outreach", "Content", "Systems", "Creating Structure with AI", "Building Agents", "Storytelling/Pitch",
];
const BQ_PROJECT_MANAGEMENT = [
  "Notion", "Asana", "ClickUp", "Monday", "Trello", "Spreadsheet", "In my head", "Other",
];
const BQ_TEAM_SIZE = ["Just me", "2-5", "6-15", "16+"];
// "$2M+/yr" is no longer offered on /superhuman but stays here: it is still a
// live option on the Notion select, /onboard-questionnaire still offers it,
// and a page cached before this change can still send it.
const BQ_REVENUE = [
  "Pre-revenue", "Under $100K/yr", "$100K-500K/yr", "$500K-2M/yr",
  "$2M+/yr", "$2M-5M/yr", "$5M+/yr",
];
const BQ_ONE_TO_ONE = ["Ella Molony Cook", "ViKa Victoria", "Not interested right now"];
const BQ_AI_DAILY_OUTREACH = ["Yes", "No", "Some days"];
const BQ_LEAD_GEN = [
  "LinkedIn", "Instagram", "Email / newsletter", "Cold email or cold call",
  "Referrals", "Events / IRL", "Paid Ads", "Other",
];
const BQ_YES_NO = ["Yes", "No"];
// "Q Also Build", the one multi-select with thirteen options plus Other.
// These are the Notion option names exactly, which is why the page stores
// these strings as its option values and shows a longer sentence as the
// label. Notion refuses a select option containing a comma, so none of these
// may ever grow one; the slashes are fine.
const BQ_ALSO_BUILD = [
  "Contacts and follow-up", "Client journey", "Past client check-ins",
  "Prospect and partner research", "Outreach and follow-up",
  "Podcast and speaking pitches", "Workshops and presentations",
  "Website / pricing / checkout", "Email list growth",
  "Client questionnaires and reports", "Admin assistant",
  "Grants and business coaching", "Course / membership / passive income",
  "Other",
];
// The Stanley content build question, which is the one place the form and
// Notion do not agree on the words. A Notion select option cannot contain a
// comma, so the third answer is stored there in brackets. The page keeps the
// sentence it reads better as, and the two spellings meet here and nowhere
// else: the Notion column gets the mapped name, the Google Sheet gets what
// the member actually picked.
const BQ_STANLEY_CONTENT_BUILD_NOTION = {
  "Yes": "Yes",
  "Maybe": "Maybe",
  "No, I'll build it myself": "No (I'll build it myself)",
};
// What the Notion select will accept, which is the right-hand side above.
const BQ_STANLEY_CONTENT_BUILD = Object.values(BQ_STANLEY_CONTENT_BUILD_NOTION);
// An answer that is not one of the three maps to nothing, and select() then
// leaves the column alone rather than sending Notion a name it refuses.
const stanleyContentBuildOption = (value) =>
  BQ_STANLEY_CONTENT_BUILD_NOTION[String(value == null ? "" : value).trim()] || "";

async function handleOnboardQuestionnaire(data, env, cors, ctx) {
  const trackingId = String(data.trackingId || data.tracking_id || "").trim();
  const email = String(data.email || "").trim();

  const dbId = env.NOTION_SUPERHUMAN_COHORT1_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) return json({ ok: false, error: "Onboarding is not configured" }, 503, cors);
  if (!trackingId && !email) return json({ ok: false, error: "Order details are required" }, 400, cors);

  let paidOrder;
  try {
    paidOrder = await findPaidCohortOrder(env, dbId, trackingId, email);
  } catch {
    return json({ ok: false, error: "Could not verify the order" }, 502, cors);
  }
  if (!paidOrder) return json({ ok: false, error: "A paid order is required" }, 403, cors);

  // The same three helpers /qualify uses, for the same reasons.
  const rich = (s) => {
    const v = String(s == null ? "" : s).trim();
    return v ? [{ text: { content: clip(v, 2000) } }] : [];
  };
  const pick = (value, allowed) => {
    const v = String(value == null ? "" : value).trim();
    return allowed.includes(v) ? { select: { name: v } } : null;
  };
  const picks = (value, allowed) => {
    const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
    const names = [];
    for (const item of list) {
      const v = String(item == null ? "" : item).trim();
      if (allowed.includes(v) && names.indexOf(v) === -1) names.push(v);
    }
    return names.length ? { multi_select: names.map((name) => ({ name })) } : null;
  };

  const properties = {
    // What the page reads back to decide whether the questionnaire is still open.
    "Questionnaire Completed": { date: { start: new Date().toISOString().slice(0, 10) } },
  };

  // An empty answer leaves its column alone rather than blanking it, so a
  // second pass over the form can only ever add to what is already there.
  const text = (prop, value) => {
    const body = rich(value);
    if (body.length) properties[prop] = { rich_text: body };
  };
  const select = (prop, value, allowed) => {
    const chosen = pick(value, allowed);
    if (chosen) properties[prop] = chosen;
  };
  const multi = (prop, value, allowed) => {
    const chosen = picks(value, allowed);
    if (chosen) properties[prop] = chosen;
  };

  text("Q Focus Ranking", data.focus_ranking);
  text("Q Success by 20 Nov", data.success_by_20_nov);
  text("Q Personal Transformation", data.personal_transformation);
  select("Q Build Priority", data.build_priority, BQ_BUILD_PRIORITY);
  multi("Q Also Build", data.also_build, BQ_ALSO_BUILD);
  text("Q Tech Stack", data.tech_stack);
  select("Q Project Management", data.project_management, BQ_PROJECT_MANAGEMENT);
  select("Q Team Size", data.team_size, BQ_TEAM_SIZE);
  select("Q Revenue", data.revenue, BQ_REVENUE);
  text("Q Agents Question", data.agents_question);
  text("Q Content Question", data.content_question);
  text("Q AI OS Question", data.ai_os_question);
  text("Q Storytelling Question", data.storytelling_question);
  multi("Q 1:1 Session", data.one_to_one, BQ_ONE_TO_ONE);
  text("Q Automation Needed", data.automation_needed);
  text("Q Recurring Tasks", data.recurring_tasks);
  select("Q AI Daily Outreach", data.ai_daily_outreach, BQ_AI_DAILY_OUTREACH);
  multi("Q Lead Gen Platforms", data.lead_gen_platforms, BQ_LEAD_GEN);
  text("Q AI in Outreach", data.ai_in_outreach);
  select("Q $100 Vendor Call", data.vendor_call_100, BQ_YES_NO);
  select("Q Stanley Content Build",
    stanleyContentBuildOption(data.stanley_content_build), BQ_STANLEY_CONTENT_BUILD);
  text("Q Bring Someone In", data.bring_someone_in);
  text("Q Other Answers", data.other_answers);

  // Awaited on purpose, unlike every other Notion write in this worker. The
  // page holds the answers in sessionStorage until this comes back ok, so a
  // fire-and-forget failure here would quietly lose someone's typing.
  let saved = false;
  try {
    const res = await fetch(`https://api.notion.com/v1/pages/${paidOrder.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(env), "Content-Type": "application/json" },
      body: JSON.stringify({ properties }),
    });
    saved = res.ok;
    if (!res.ok) {
      // A missing column or select option comes back as a 400, and the body is
      // the only thing that says which one.
      console.error("[BQ] notion write failed:", res.status, await res.text());
    }
  } catch (err) {
    console.error("[BQ] notion write threw:", err && err.stack ? err.stack : err);
  }

  if (!saved) return json({ ok: false, error: "Could not save the questionnaire" }, 502, cors);

  // The sheet is a mirror of a write that already succeeded, so it stays
  // fire-and-forget like the rest of them.
  const sheetUrl = env.GOOGLE_SHEET_ORDERS_URL || env.GOOGLE_SHEET_WEBHOOK_URL;
  if (sheetUrl) {
    const list = (value) => (Array.isArray(value) ? value.join(", ") : String(value == null ? "" : value));
    const semiList = (value) => (Array.isArray(value) ? value.join("; ") : String(value == null ? "" : value));
    const sheetWork = fetch(sheetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tab: "Questionnaire",
        timestamp: new Date().toISOString(),
        trackingId,
        email,
        focusRanking: data.focus_ranking || "",
        successBy20Nov: data.success_by_20_nov || "",
        personalTransformation: data.personal_transformation || "",
        buildPriority: data.build_priority || "",
        techStack: data.tech_stack || "",
        projectManagement: data.project_management || "",
        teamSize: data.team_size || "",
        revenue: data.revenue || "",
        agentsQuestion: data.agents_question || "",
        contentQuestion: data.content_question || "",
        aiOsQuestion: data.ai_os_question || "",
        storytellingQuestion: data.storytelling_question || "",
        oneToOneSession: list(data.one_to_one),
        automationNeeded: data.automation_needed || "",
        recurringTasks: data.recurring_tasks || "",
        aiDailyOutreach: data.ai_daily_outreach || "",
        leadGenPlatforms: list(data.lead_gen_platforms),
        alsoBuild: semiList(data.also_build),
        aiInOutreach: data.ai_in_outreach || "",
        vendorCall100: data.vendor_call_100 || "",
        stanleyContentBuild: data.stanley_content_build || "",
        bringSomeoneIn: data.bring_someone_in || "",
        otherAnswers: data.other_answers || "",
      }),
    }).catch((err) => console.error("Google Sheet Questionnaire error:", err));

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(sheetWork);
    }
  }

  return json({ ok: true }, 200, cors);
}

// ---------------------------------------------------------------------------
// Slack ping for a saved Superhuman questionnaire.
//
// Reads the values back out of the Notion `properties` object rather than the
// raw form body, so the message always says what was actually stored: a select
// the form sent but Notion would not accept never reaches Slack.
//
// SLACK_QUESTIONNAIRE_WEBHOOK_URL is a secret. It is never logged, and no
// failure here is ever surfaced to the person who filled the form.
// ---------------------------------------------------------------------------

// Slack mrkdwn needs exactly these three escaped, and nothing else.
function slackEscape(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Pull a readable value back out of a Notion property payload.
function notionPropText(properties, name) {
  const prop = properties && properties[name];
  if (!prop) return "";
  if (prop.select && prop.select.name) return String(prop.select.name);
  if (typeof prop.url === "string") return prop.url;
  if (Array.isArray(prop.rich_text) && prop.rich_text.length) {
    return String((prop.rich_text[0].text && prop.rich_text[0].text.content) || "");
  }
  if (Array.isArray(prop.title) && prop.title.length) {
    return String((prop.title[0].text && prop.title[0].text.content) || "");
  }
  return "";
}

function questionnaireSlackText(fields) {
  const props = fields.properties || {};
  const lines = [];

  // Same shape either way, so an update is still readable at a glance.
  const label = fields.updated ? "Updated questionnaire" : "New questionnaire";
  lines.push(
    `*${label}: ${slackEscape(fields.name)}*` +
    (fields.role ? ` (${slackEscape(fields.role)})` : "")
  );

  // Title, Company · Email - any empty part simply drops out.
  const title = notionPropText(props, "Title");
  const company = notionPropText(props, "Company");
  const who = [title, company].filter(Boolean).map(slackEscape).join(", ");
  const identity = [who, fields.email ? slackEscape(fields.email) : ""].filter(Boolean).join(" · ");
  if (identity) lines.push(identity);

  // Where they are based, on its own line: it is what the NYC events and the
  // hot seat rooms get sorted by, so it should not be buried in the identity run.
  const city = notionPropText(props, "City");
  if (city) lines.push(`City: ${slackEscape(city)}`);

  const facts = [
    ["Build priority", notionPropText(props, "Q Build Priority")],
    ["Revenue", notionPropText(props, "Q Revenue")],
    ["Team", notionPropText(props, "Q Team Size")],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `${label}: ${slackEscape(value)}`)
    .join(" · ");
  if (facts) lines.push(facts);

  const linkedin = notionPropText(props, "LinkedIn");
  if (linkedin) lines.push(`LinkedIn: ${slackEscape(linkedin)}`);

  if (fields.pageUrl) lines.push(`<${slackEscape(fields.pageUrl)}|Open in Notion>`);

  return lines.join("\n");
}

function notifySlackQuestionnaire(env, ctx, fields) {
  const webhook = env && env.SLACK_QUESTIONNAIRE_WEBHOOK_URL;
  if (!webhook) return;                       // not configured: skip, silently

  const work = fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: questionnaireSlackText(fields), mrkdwn: true }),
  }).then(
    (res) => {
      // Status only. The URL is a secret and never goes near a log line.
      if (!res.ok) console.error("[SHQ] slack webhook returned", res.status);
    },
    () => { console.error("[SHQ] slack webhook request failed"); }
  );

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

// ---------------------------------------------------------------------------
// Superhuman questionnaire (POST /superhuman-questionnaire)
//
// The same twenty questions /onboard-questionnaire takes, on a page of their
// own, with three differences:
//
//   * no order lookup at all. Buyers, second seats and ambassadors all answer
//     the same thing, so the gate is a shape check on name, email and role
//     plus the honeypot, not a paid row in Notion;
//   * the row is created here rather than found, because there is no order row
//     to hang the answers off. An email that has already answered is PATCHed,
//     so a second pass tops up one row instead of leaving two;
//   * Name, Email, Role and Submitted are written alongside the Q columns.
//
// Everything else - the allowlists, the 2,000-char trim, the "empty answers
// leave their column alone" rule and the awaited write - is lifted straight
// from handleOnboardQuestionnaire, deliberately: the two land the same answers
// and must agree on exactly what Notion will accept.
// ---------------------------------------------------------------------------
const SHQ_ROLES = ["Buyer", "+1", "Ambassador"];

async function handleSuperhumanQuestionnaire(data, env, cors, ctx) {
  // Honeypot first, and answered 200 rather than 4xx: a bot told it failed
  // tries again, and nothing downstream has run yet.
  if (String(data._gotcha || "").trim()) return json({ ok: true }, 200, cors);

  const dbId = env.NOTION_SUPERHUMAN_QUESTIONNAIRE_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId) {
    return json({ ok: false, error: "The questionnaire is not configured" }, 503, cors);
  }

  const name = String(data.name || "").trim();
  const email = String(data.email || "").trim();
  const role = String(data.role || "").trim();

  if (!name) return json({ ok: false, error: "A name is required" }, 400, cors);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "A valid email is required" }, 400, cors);
  }
  if (!SHQ_ROLES.includes(role)) return json({ ok: false, error: "A role is required" }, 400, cors);

  // LinkedIn is required and has to be a real profile. The page checks this
  // too; this is the check that holds when the page is skipped, which is
  // how "https://www.linkedin/in/laurafelker" was stored.
  const linkedin = linkedinUrl(data.linkedin);
  if (!linkedin) {
    return json({
      ok: false,
      error: "Please paste your full LinkedIn profile link, like https://www.linkedin.com/in/yourname",
    }, 400, cors);
  }

  // The photo, which is optional. Either a file came up with the form or a
  // Drive link did, and an upload wins if somehow both arrive.
  //
  // A link that is present and wrong is refused rather than quietly
  // dropped: someone who pasted a Google Doc believes they have given us a
  // photo, and saving the rest of the form without telling them is how we
  // ended up chasing two of the last eleven by hand.
  const photoLinkRaw = String(data.photo_link || "").trim();
  let upload = null;
  if (String(data.photo_upload || "").trim()) {
    upload = decodeUploadedPhoto(data.photo_upload);
    if (!upload) {
      return json({ ok: false, error: "Please choose a JPG, PNG or WebP under 5MB." }, 400, cors);
    }
  } else if (photoLinkRaw && !isDrivePhotoLink(photoLinkRaw)) {
    return json({
      ok: false,
      error: "Please paste a link to the photo file in Google Drive, not a doc.",
    }, 400, cors);
  }

  // What the Photo Link column will say: the marker for an upload, the link
  // for a link, nothing at all when the screen was skipped.
  const photoLink = upload ? PHOTO_UPLOADED : photoLinkRaw;

  // The same three helpers /qualify and /onboard-questionnaire use.
  const rich = (s) => {
    const v = String(s == null ? "" : s).trim();
    return v ? [{ text: { content: clip(v, 2000) } }] : [];
  };
  const pick = (value, allowed) => {
    const v = String(value == null ? "" : value).trim();
    return allowed.includes(v) ? { select: { name: v } } : null;
  };
  const picks = (value, allowed) => {
    const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
    const names = [];
    for (const item of list) {
      const v = String(item == null ? "" : item).trim();
      if (allowed.includes(v) && names.indexOf(v) === -1) names.push(v);
    }
    return names.length ? { multi_select: names.map((n) => ({ name: n })) } : null;
  };

  const properties = {
    "Name": { title: rich(name) },
    "Email": { email: email },
    "Role": { select: { name: role } },
    "Submitted": { date: { start: new Date().toISOString().slice(0, 10) } },
  };

  // An empty answer leaves its column alone rather than blanking it, so a
  // second pass over the form can only ever add to what is already there.
  const text = (prop, value) => {
    const body = rich(value);
    if (body.length) properties[prop] = { rich_text: body };
  };
  const select = (prop, value, allowed) => {
    const chosen = pick(value, allowed);
    if (chosen) properties[prop] = chosen;
  };
  const multi = (prop, value, allowed) => {
    const chosen = picks(value, allowed);
    if (chosen) properties[prop] = chosen;
  };
  // Notion rejects "" for a url column, so an empty or unusable link leaves
  // its column alone. https only, matching what the page enforces: anything
  // else is a half-pasted address, and guessing a scheme onto it would store
  // a link that does not resolve.
  const link = (prop, value) => {
    const v = String(value == null ? "" : value).trim();
    if (!v) return;
    let parsed;
    try { parsed = new URL(v); } catch { return; }
    if (parsed.protocol !== "https:") return;
    properties[prop] = { url: clip(v, 2000) };
  };


  // Who they are and what they do. The page asks these on two grouped screens
  // but sends them flat, one key per Notion column.
  link("LinkedIn", linkedin);
  link("Instagram", data.instagram);
  text("Other Links", data.other_links);
  text("City", data.city);
  text("Title", data.job_title);
  text("Company", data.company);
  text("What the Company Does", data.company_does);
  text("Who They Serve", data.who_you_serve);
  text("Bio", data.bio);
  // Not link(): that helper only writes something it can parse as an https
  // URL, and "Uploaded" is deliberately neither. It says the bytes are in
  // the bucket already and there is nothing here to fetch.
  if (photoLink) properties["Photo Link"] = { url: clip(photoLink, 2000) };
  text("Superpower", data.superpower);

  text("Q Focus Ranking", data.focus_ranking);
  text("Q Success by 20 Nov", data.success_by_20_nov);
  text("Q Personal Transformation", data.personal_transformation);
  select("Q Build Priority", data.build_priority, BQ_BUILD_PRIORITY);
  multi("Q Also Build", data.also_build, BQ_ALSO_BUILD);
  text("Q Tech Stack", data.tech_stack);
  select("Q Project Management", data.project_management, BQ_PROJECT_MANAGEMENT);
  select("Q Team Size", data.team_size, BQ_TEAM_SIZE);
  select("Q Revenue", data.revenue, BQ_REVENUE);
  text("Q Agents Question", data.agents_question);
  text("Q Content Question", data.content_question);
  text("Q AI OS Question", data.ai_os_question);
  text("Q Storytelling Question", data.storytelling_question);
  multi("Q 1:1 Session", data.one_to_one, BQ_ONE_TO_ONE);
  text("Q Automation Needed", data.automation_needed);
  text("Q Recurring Tasks", data.recurring_tasks);
  select("Q AI Daily Outreach", data.ai_daily_outreach, BQ_AI_DAILY_OUTREACH);
  multi("Q Lead Gen Platforms", data.lead_gen_platforms, BQ_LEAD_GEN);
  // "Q AI in Outreach" is deliberately not written: the question that fed it
  // was dropped from the page. The Notion column is kept for the answers
  // already in it.
  select("Q $100 Vendor Call", data.vendor_call_100, BQ_YES_NO);
  select("Q Stanley Content Build",
    stanleyContentBuildOption(data.stanley_content_build), BQ_STANLEY_CONTENT_BUILD);
  text("Q Bring Someone In", data.bring_someone_in);
  text("Q Other Answers", data.other_answers);

  // One row per email. A failed lookup is not fatal: creating a second row is
  // a far better outcome than telling someone their answers were lost, so the
  // miss is logged and the write falls through to a create.
  let existing = null;
  try {
    existing = await findRowByEmail(env, dbId, email);
  } catch (err) {
    console.error("[SHQ] existing-row lookup failed:", err && err.stack ? err.stack : err);
  }

  // Awaited on purpose, unlike most of the Notion writes in this worker. The
  // page holds the answers in sessionStorage until this comes back ok, so a
  // fire-and-forget failure here would quietly lose someone's typing.
  let saved = false;
  let page = null;              // the created or patched row, for the Slack link
  try {
    const res = existing
      ? await fetch(`https://api.notion.com/v1/pages/${existing.id}`, {
          method: "PATCH",
          headers: { ...authHeaders(env), "Content-Type": "application/json" },
          body: JSON.stringify({ properties }),
        })
      : await fetch("https://api.notion.com/v1/pages", {
          method: "POST",
          headers: { ...authHeaders(env), "Content-Type": "application/json" },
          body: JSON.stringify({ parent: { database_id: dbId }, properties }),
        });
    saved = res.ok;
    if (res.ok) {
      try { page = await res.json(); } catch { /* the row saved; only the link is lost */ }
    }
    if (!res.ok) {
      // A missing column or select option comes back as a 400, and the body is
      // the only thing that says which one.
      console.error("[SHQ] notion write failed:", res.status, await res.text());
    }
  } catch (err) {
    console.error("[SHQ] notion write threw:", err && err.stack ? err.stack : err);
  }

  if (!saved) return json({ ok: false, error: "Could not save the questionnaire" }, 502, cors);

  // Slack is told only after the row is safely in Notion, and never gets in
  // the way: waitUntil keeps it off the response path, so an outage at Slack
  // cannot turn a saved questionnaire into an error for the person filling it.
  notifySlackQuestionnaire(env, ctx, {
    updated: Boolean(existing),
    name,
    role,
    email,
    properties,
    pageUrl: page && typeof page.url === "string" ? page.url : "",
  });

  // Time Rich Members: copy the saved profile into portal_directory. Built
  // from the properties Notion stored (the reply to the write), not from this
  // request body, and off the response path like Slack.
  queueDirectorySync(env, ctx, page, upload);

  // An ambassador who is already on the allowlist gets portal access here.
  // Buyers and second seats are untouched: they get their row from the
  // ThriveCart webhook and the onboarding form, which carry an order.
  if (role === "Ambassador") queueAmbassadorAccess(env, ctx, { email, fullName: name });

  // The sheet is a mirror of a write that already succeeded, so it stays
  // fire-and-forget like the rest of them.
  const sheetUrl = env.GOOGLE_SHEET_ORDERS_URL || env.GOOGLE_SHEET_WEBHOOK_URL;
  if (sheetUrl) {
    const list = (value) => (Array.isArray(value) ? value.join(", ") : String(value == null ? "" : value));
    const semiList = (value) => (Array.isArray(value) ? value.join("; ") : String(value == null ? "" : value));
    const sheetWork = fetch(sheetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tab: "Superhuman Questionnaire",
        timestamp: new Date().toISOString(),
        name,
        email,
        role,
        linkedin: linkedin,
        instagram: data.instagram || "",
        otherLinks: data.other_links || "",
        city: data.city || "",
        jobTitle: data.job_title || "",
        company: data.company || "",
        companyDoes: data.company_does || "",
        whoTheyServe: data.who_you_serve || "",
        bio: data.bio || "",
        photoLink: photoLink,
        superpower: data.superpower || "",
        focusRanking: data.focus_ranking || "",
        successBy20Nov: data.success_by_20_nov || "",
        personalTransformation: data.personal_transformation || "",
        buildPriority: data.build_priority || "",
        techStack: data.tech_stack || "",
        projectManagement: data.project_management || "",
        teamSize: data.team_size || "",
        revenue: data.revenue || "",
        agentsQuestion: data.agents_question || "",
        contentQuestion: data.content_question || "",
        aiOsQuestion: data.ai_os_question || "",
        storytellingQuestion: data.storytelling_question || "",
        oneToOneSession: list(data.one_to_one),
        automationNeeded: data.automation_needed || "",
        recurringTasks: data.recurring_tasks || "",
        aiDailyOutreach: data.ai_daily_outreach || "",
        leadGenPlatforms: list(data.lead_gen_platforms),
        alsoBuild: semiList(data.also_build),
        vendorCall100: data.vendor_call_100 || "",
        stanleyContentBuild: data.stanley_content_build || "",
        bringSomeoneIn: data.bring_someone_in || "",
        otherAnswers: data.other_answers || "",
      }),
    }).catch((err) => console.error("Google Sheet Superhuman Questionnaire error:", err));

    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(sheetWork);
  }

  return json({ ok: true }, 200, cors);
}

// The questionnaire's own lookup: one row per email, with no payment status in
// the picture. Same filter-then-check shape as findPaidRow below and for the
// same reason - Notion's "equals" on a string is an exact byte match, so a
// stored "Ada@Example.com " would never match - but "contains" is matched case
// insensitively, and the exact comparison is then done here.
async function findRowByEmail(env, dbId, email) {
  const wanted = normKey(email);
  if (!wanted) return null;

  const response = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
    method: "POST",
    headers: { ...authHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({
      filter: { property: "Email", email: { contains: String(email).trim() } },
      page_size: 100,
    }),
  });
  if (!response.ok) throw new Error("Notion questionnaire lookup failed");

  const results = (await response.json()).results || [];
  // "contains" can over-match, so only a row whose address really is the one
  // asked for counts.
  return results.find((row) => normKey(calProp(row.properties?.["Email"])) === wanted) || null;
}

// Comparison key for everything matched below: trimmed and lowercased, so a
// stored "Paid " or "Gideon@Example.com" lines up with what the page asks for.
function normKey(value) {
  return String(value == null ? "" : value).trim().toLowerCase();
}

// One query against one property, returning that buyer's paid row.
//
// The filter is deliberately looser than the comparison. Notion's string
// "equals" is an exact byte match, which is the same trap findCalApplicant
// documents above, so a cell saved with capitals or a stray space never
// matched. "contains" is matched case insensitively by Notion, and the exact
// check is then done here against the real value.
//
// Every returned row is checked, not just the first. A buyer can legitimately
// have more than one: POST /join writes a Pending row before checkout, and the
// ThriveCart webhook only updates that row when the tracking id or email lines
// up, so a Pending and a Paid row can both exist for one person. Notion
// promises no particular order, so reading results[0] was a coin flip, and
// landing on the Pending row told a genuinely paid buyer there was no order.
async function findPaidRow(env, dbId, property, value) {
  const wanted = normKey(value);
  if (!wanted) return null;

  const needle = String(value).trim();
  const filter = property === "Email"
    ? { property, email: { contains: needle } }
    : { property, rich_text: { contains: needle } };

  const response = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
    method: "POST",
    headers: { ...authHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ filter, page_size: 100 }),
  });
  if (!response.ok) throw new Error("Notion order lookup failed");

  const results = (await response.json()).results || [];
  // "contains" can over-match, so only rows whose value really is the one
  // asked for are considered.
  const mine = results.filter((row) => normKey(calProp(row.properties?.[property])) === wanted);
  const paid = mine.find((row) => normKey(calProp(row.properties?.["Payment Status"])) === "paid");

  if (!paid) {
    // The one line worth having in the tail when a buyer says they cannot get in.
    console.log("[onboard] lookup miss:", JSON.stringify({
      by: property,
      rowsReturned: results.length,
      rowsMatchingExactly: mine.length,
      statusesSeen: mine.map((row) => calProp(row.properties?.["Payment Status"])),
    }));
  }
  return paid || null;
}

// ---------------------------------------------------------------------------
// Portal members (Supabase)
//
// Adds or updates one row in portal_members through portal_upsert_member(),
// which only service_role can execute. Email is the key, so a repeat order or
// a resubmitted form updates the existing row instead of adding another. The
// function never reads or returns a passcode, and nothing here logs the key,
// the email or the response body.
//
// Never throws: a Supabase outage must not change what ThriveCart or the
// onboarding page get back.
// ---------------------------------------------------------------------------
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// Returns { id, created } when the row was written, or null when it was not.
// `created` is the flag the onboarding emails hang off: the RPC reports false
// for a row that already existed, so a webhook retry or a repeat purchase
// updates the member in silence. The response is read for those two fields
// only, and neither it nor the email is ever logged.
async function upsertPortalMember(env, { email, fullName, role, orderId }, tag) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.log(tag, "portal: SKIPPED - Supabase is not configured on the worker");
    return null;
  }
  const cleanEmail = normKey(email);
  if (!EMAIL_RE.test(cleanEmail)) {
    console.log(tag, "portal: SKIPPED - not a valid email");
    return null;
  }

  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = { apikey: key, "Content-Type": "application/json" };
  // A legacy service_role key is a JWT and goes in Authorization too; the
  // newer sb_secret_ keys are not JWTs and only belong in apikey.
  if (key.startsWith("eyJ")) headers.Authorization = `Bearer ${key}`;

  try {
    const res = await fetch(`${env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/rpc/portal_upsert_member`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        p_email: cleanEmail,
        p_full_name: clip(String(fullName || "").trim(), 200),
        p_role: role,
        p_order_id: clip(String(orderId || "").trim(), 100),
      }),
    });
    console.log(tag, "portal: upsert", role, "status", res.status);
    if (!res.ok) return null;

    // portal_upsert_member returns {"ok":true,"id":<uuid>,"created":<bool>}.
    // A body we cannot read is treated as "not created": sending nothing is
    // the safe failure here, since the alternative is a duplicate welcome.
    let result = null;
    try {
      result = await res.json();
    } catch {
      console.log(tag, "portal: upsert returned no readable body");
      return null;
    }
    const id = result && result.id ? String(result.id) : "";
    if (!id) return null;
    return { id, created: result.created === true };
  } catch (err) {
    console.error(tag, "portal: upsert failed", err && err.message ? err.message : "unknown error");
    return null;
  }
}

// ---------------------------------------------------------------------------
// Ambassador portal access
//
// Picking "Ambassador" on the public /superhuman form is a request, not a
// grant: the form is open to anyone, and sign-in is email only, so taking the
// answer at face value would let anybody into the portal. The answer only
// counts when the team has already put that address on
// portal_ambassador_allowlist, which nothing public can write.
//
// Silent either way. An address that is not on the list simply gets no member
// row, and the person filling the form is told nothing about it.
// ---------------------------------------------------------------------------
async function ambassadorAllowlisted(env, email) {
  const sb = supabaseService(env);
  if (!sb) return false;
  try {
    const res = await fetch(`${sb.base}/rest/v1/rpc/portal_ambassador_allowed`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ p_email: email }),
    });
    if (!res.ok) return false;
    return (await res.json()) === true;
  } catch {
    return false;                       // an outage must never grant access
  }
}

// Off the response path, like the Slack post and the directory sync: a
// Supabase outage cannot turn a saved questionnaire into an error.
function queueAmbassadorAccess(env, ctx, { email, fullName }) {
  if (!supabaseService(env) || !EMAIL_RE.test(normKey(email))) return;
  const work = (async () => {
    const clean = normKey(email);
    if (!(await ambassadorAllowlisted(env, clean))) return;
    await upsertPortalMember(env, { email: clean, fullName, role: "ambassador", orderId: "" }, "[SHQ]");
  })().catch((err) => {
    console.error("[SHQ] ambassador access failed:", String(err && err.message));
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

async function findPaidCohortOrder(env, dbId, trackingId, email) {
  // Tracking id first, since it names the order exactly. A tracking id that
  // does not line up with the row, from an old link or a capture written
  // before checkout, used to end the search there even when the email would
  // have found the buyer, so the email is now tried after it.
  if (trackingId) {
    const hit = await findPaidRow(env, dbId, "TrackingID", trackingId);
    if (hit) return hit;
  }
  if (email) return findPaidRow(env, dbId, "Email", email);
  return null;
}

// ---------------------------------------------------------------------------
// Time Rich Members: the portal member directory
//
// portal_directory (Supabase) holds one profile per accelerator member, built
// from their Superhuman questionnaire row in Notion. Members never type
// anything twice: every saved questionnaire is copied across, and sending the
// form again is how a member edits their profile.
//
// Only buyers and second seats with an active portal_members row are listed.
// Team, ambassadors and anyone without portal access are skipped. Everything
// here runs with the service role key and never on the response path of the
// questionnaire, so a Supabase outage cannot turn a saved form into an error.
// ---------------------------------------------------------------------------

const DIRECTORY_LISTED_ROLES = ["buyer", "second_seat"];

// portal_directory column <- Notion column, in the order a profile reads.
const DIRECTORY_FIELDS = [
  ["name", "Name"],
  ["hook_line", "Bio"],
  ["title", "Title"],
  ["company", "Company"],
  ["company_does", "What the Company Does"],
  ["who_they_serve", "Who They Serve"],
  ["superpower", "Superpower"],
  ["linkedin", "LinkedIn"],
  ["instagram", "Instagram"],
  ["other_links", "Other Links"],
];

// Base URL and service-role headers for Supabase REST and Storage, or null
// when the Worker is not configured for the portal.
function supabaseService(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    base: env.SUPABASE_URL.replace(/\/+$/, ""),
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  };
}

// The member's portal_members row, if they are listed in the directory.
// portal_members.email is not guaranteed lowercase, so this matches case
// insensitively and then checks the address exactly, the same
// filter-then-check shape as findRowByEmail.
async function findListedMember(sb, email) {
  const res = await fetch(
    `${sb.base}/rest/v1/portal_members?select=email,role&active=is.true&email=ilike.${encodeURIComponent(email)}`,
    { headers: sb.headers }
  );
  if (!res.ok) throw new Error(`portal_members lookup returned ${res.status}`);
  const rows = await res.json();
  const member = (Array.isArray(rows) ? rows : []).find((row) => normKey(row.email) === email);
  return member && DIRECTORY_LISTED_ROLES.includes(member.role) ? member : null;
}

// One portal_directory row from a Notion questionnaire row. An empty Notion
// cell becomes null, never "".
function directoryRowFromNotion(email, role, properties) {
  const row = { email, role, updated_at: new Date().toISOString() };
  for (const [column, prop] of DIRECTORY_FIELDS) {
    row[column] = calProp(properties[prop]) || null;
  }
  return row;
}

async function upsertDirectoryRow(sb, row) {
  const res = await fetch(`${sb.base}/rest/v1/portal_directory?on_conflict=email`, {
    method: "POST",
    headers: { ...sb.headers, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`portal_directory upsert returned ${res.status}`);
}

// The photo columns already stored for this member, or null for a new row.
async function findDirectoryRow(sb, email) {
  const res = await fetch(
    `${sb.base}/rest/v1/portal_directory?select=photo_path,photo_status,photo_source_url&email=eq.${encodeURIComponent(email)}`,
    { headers: sb.headers }
  );
  if (!res.ok) throw new Error(`portal_directory lookup returned ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

// Copies one Notion questionnaire row into portal_directory.
// Returns { outcome: "listed" | "skipped", photo }, where photo is "ok",
// "failed", "missing" or "kept". Throws only when Supabase itself fails.
async function syncDirectoryProfile(env, properties, upload) {
  const sb = supabaseService(env);
  if (!sb) throw new Error("Supabase is not configured");

  const email = normKey(calProp(properties && properties["Email"]));
  if (!email) return { outcome: "skipped" };

  const member = await findListedMember(sb, email);
  if (!member) return { outcome: "skipped" };

  const row = directoryRowFromNotion(email, member.role, properties);
  const existing = await findDirectoryRow(sb, email);
  const photo = await syncDirectoryPhoto(
    env, sb, row, existing, calProp(properties["Photo Link"]).trim(), upload);

  await upsertDirectoryRow(sb, row);
  return { outcome: "listed", photo };
}

// ---------------------------------------------------------------------------
// Photos: a Google Drive link in the questionnaire becomes a private image in
// the "portal-directory" bucket, served later only as a signed URL.
//
// The download is retried only when it can change something: a new link, or
// the same link after a failed or missing attempt (someone who fixed their
// sharing setting but kept the link). Otherwise the stored photo is kept and
// Drive is not called at all.
//
// The link is never logged, and neither is an error object, because either
// could carry it. Failures are reported to the team as one Slack line.
// ---------------------------------------------------------------------------
const DIRECTORY_BUCKET = "portal-directory";
const DIRECTORY_PHOTO_MAX_BYTES = 5 * 1024 * 1024;

// The cap for a photo that came up with the form, which is a much smaller
// number than the one above and deliberately a separate constant: that one
// still governs the Drive download, where the bytes arrive on Cloudflare's
// side and never cost us the CPU of decoding base64.
//
// An upload does cost that. This worker is on the free plan, which allows
// 10ms of CPU per request, and every uploaded byte is parsed, decoded,
// copied into a Uint8Array and hashed before Notion is even called. The
// page shrinks photos to an 800px JPEG first, which lands at roughly
// 100-250KB, so 1MB is several times the headroom needed and still far
// inside the budget. A request that blows the budget fails, and the member
// loses the whole questionnaire rather than just the photo.
const DIRECTORY_UPLOAD_MAX_BYTES = 1024 * 1024;
const DIRECTORY_PHOTO_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

// Sets the photo columns on `row` and returns what happened.
//
// Two ways in, one way through. A Drive link is downloaded; an upload
// arrives as bytes with the form and skips the download. Everything after
// that -- the hash for the object name, the upsert, clearing a stale
// extension, the columns written on `row` -- is shared, because a photo is
// a photo once it is in hand and a second storage path would be a second
// thing to get wrong.
async function syncDirectoryPhoto(env, sb, row, existing, link, upload) {
  // An upload wins, the same way it does on the page.
  if (upload) {
    // photo_source_url is what the "has this changed?" check compares, and
    // an upload has no URL to compare. So the content is the identity: the
    // same file submitted twice hashes the same and is not re-uploaded.
    const source = `upload:${await sha256Bytes(upload.bytes)}`;
    if (existing && existing.photo_source_url === source && existing.photo_status === "ok") return "kept";
    return await storeDirectoryPhoto(sb, row, existing, upload, source);
  }

  if (!link) {
    // Notion keeps an earlier link when a resubmission leaves it empty, so no
    // link here means the member has never given one.
    if (!existing || existing.photo_status !== "ok") row.photo_status = "missing";
    return existing && existing.photo_status === "ok" ? "kept" : "missing";
  }

  // A resubmission with no new file: Notion still says "Uploaded" from last
  // time, which is a marker and not something to fetch. Without this the
  // stored photo would be marked failed and the team told about it every
  // time someone edited any other answer.
  if (link === PHOTO_UPLOADED) {
    if (!existing || existing.photo_status !== "ok") row.photo_status = "missing";
    return existing && existing.photo_status === "ok" ? "kept" : "missing";
  }

  const unchanged = existing && existing.photo_source_url === link && existing.photo_status === "ok";
  if (unchanged) return "kept";

  const image = await downloadDrivePhoto(link);
  if (!image) {
    // Keep any earlier photo_path and photo_source_url: the next attempt
    // compares against the last link that actually worked.
    row.photo_status = "failed";
    await notifyPhotoFailed(env, row.name, row.email);
    return "failed";
  }

  return await storeDirectoryPhoto(sb, row, existing, image, link);
}

// Puts the bytes in the bucket and sets the columns. `source` is what goes
// in photo_source_url: the Drive link for a download, or "upload:<hash>"
// for a file that came up with the form.
async function storeDirectoryPhoto(sb, row, existing, image, source) {
  const path = `${await sha256Hex(row.email)}.${image.ext}`;
  const uploaded = await fetch(`${sb.base}/storage/v1/object/${DIRECTORY_BUCKET}/${path}`, {
    method: "POST",
    headers: { apikey: sb.headers.apikey, Authorization: sb.headers.Authorization, "Content-Type": image.type, "x-upsert": "true" },
    body: image.bytes,
  });
  if (!uploaded.ok) throw new Error(`photo upload returned ${uploaded.status}`);

  // A new file type leaves the old object behind under the other extension.
  if (existing && existing.photo_path && existing.photo_path !== path) {
    await fetch(`${sb.base}/storage/v1/object/${DIRECTORY_BUCKET}/${existing.photo_path}`, {
      method: "DELETE",
      headers: { apikey: sb.headers.apikey, Authorization: sb.headers.Authorization },
    }).catch(() => {});
  }

  row.photo_path = path;
  row.photo_status = "ok";
  row.photo_source_url = source;
  return "ok";
}

// The Drive file id from the three link shapes people paste:
//   https://drive.google.com/file/d/<id>/view?usp=sharing
//   https://drive.google.com/open?id=<id>
//   https://drive.google.com/uc?id=<id>&export=download
function driveFileId(link) {
  let url;
  try { url = new URL(link); } catch { return null; }
  if (url.protocol !== "https:") return null;
  if (!/^(drive|docs)\.google\.com$/.test(url.hostname)) return null;

  const id = /^\/file\/d\/([^/]+)/.test(url.pathname)
    ? url.pathname.match(/^\/file\/d\/([^/]+)/)[1]
    : (/^\/(open|uc)$/.test(url.pathname) ? url.searchParams.get("id") : null);
  return id && /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
}

// The same rule the questionnaire applies before it will let anyone past
// the photo screen, repeated here because the page is not the gate: anyone
// can POST this endpoint directly.
//
// Stricter than driveFileId above, deliberately. That one also accepts
// docs.google.com, because links already stored in Notion use it and still
// download; this one is about what is allowed in, and a docs.google.com
// link is a document. Two of the last eleven photo links were exactly that
// mistake.
function isDrivePhotoLink(link) {
  let url;
  try { url = new URL(String(link == null ? "" : link).trim()); } catch { return false; }
  if (url.protocol !== "https:") return false;
  if (url.hostname.toLowerCase() !== "drive.google.com") return false;

  const id = /^\/file\/d\/([^/]+)/.test(url.pathname)
    ? url.pathname.match(/^\/file\/d\/([^/]+)/)[1]
    : (/^\/(open|uc)$/.test(url.pathname) ? url.searchParams.get("id") : null);
  return Boolean(id && /^[A-Za-z0-9_-]{10,}$/.test(id));
}

// A LinkedIn profile or company page, cleaned, or null.
//
// The host must be linkedin.com or something under it -- the country
// subdomains are real -- and the path a profile or a company. The query and
// the hash go: people paste out of the app and arrive carrying
// ?isSelfProfile=true, which is not part of anyone's profile.
//
// This is the check that was missing. The page only asked whether the URL
// parsed and used https, so "https://www.linkedin/in/laurafelker" -- a host
// that does not resolve -- was saved as though it were a profile.
function linkedinUrl(value) {
  const typed = String(value == null ? "" : value).trim();
  if (!typed) return null;

  // People paste "www.linkedin.com/in/name" out of a browser bar and
  // "http://..." out of an old bookmark, constantly. Neither is a different
  // page, so the scheme is supplied or upgraded rather than refused. What
  // this does not do is guess at the host: "www.linkedin/in/x" becomes
  // "https://www.linkedin/in/x" and is still turned away below.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : "https://" + typed;

  let url;
  try { url = new URL(withScheme); } catch { return null; }
  if (url.protocol === "http:") url.protocol = "https:";
  if (url.protocol !== "https:") return null;

  const host = url.hostname.toLowerCase();
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return null;
  if (!/^\/(in|company)\/[^/]/.test(url.pathname)) return null;

  return url.origin + url.pathname.replace(/\/+$/, "");
}

// What goes in the Notion "Photo Link" column when the photo came up with
// the form rather than as a link. It is not a URL, which is the point: it
// says the bytes are already in the bucket and there is nothing to fetch.
const PHOTO_UPLOADED = "Uploaded";

// The first bytes of a JPEG, PNG or WebP. The declared type is the
// browser's word for it and a direct POST can say anything, so the file
// itself is what decides. An iPhone HEIC renamed .jpg fails here.
function sniffImage(bytes) {
  if (!bytes || bytes.byteLength < 12) return null;
  const b = bytes;

  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { type: "image/jpeg", ext: "jpg" };

  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return { type: "image/png", ext: "png" };
  }

  // "RIFF" .... "WEBP"
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return { type: "image/webp", ext: "webp" };
  }

  return null;
}

// Turns the base64 the page sends into { bytes, type, ext }, or null.
//
// The cap is applied to the decoded length, not the base64, because the
// base64 is about a third bigger and capping that would quietly reject
// files that are inside the limit. The length is worked out from the string
// before decoding, so an oversized payload is never held twice.
//
// The size is checked before the character test on purpose. Both are linear,
// but on the free plan's 10ms budget there is no reason to walk six megabytes
// of someone's base64 only to find out it was too big to use anyway.
function decodeUploadedPhoto(raw) {
  const b64 = String(raw == null ? "" : raw).trim();
  if (!b64) return null;
  if (b64.length % 4 !== 0) return null;

  const padding = b64.endsWith("==") ? 2 : (b64.endsWith("=") ? 1 : 0);
  if ((b64.length / 4) * 3 - padding > DIRECTORY_UPLOAD_MAX_BYTES) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;

  let binary;
  try { binary = atob(b64); } catch { return null; }
  if (binary.length > DIRECTORY_UPLOAD_MAX_BYTES) return null;

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const sniffed = sniffImage(bytes);
  if (!sniffed) return null;
  return { bytes, type: sniffed.type, ext: sniffed.ext };
}

// Downloads a publicly shared Drive file. Returns { bytes, type, ext } only
// for a JPEG, PNG or WebP of at most 5 MB; anything else (a bad link, Drive's
// HTML sign-in page for a file that is not shared, a huge file) is null.
async function downloadDrivePhoto(link) {
  const id = driveFileId(link);
  if (!id) return null;

  let res;
  try {
    res = await fetch(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`, { redirect: "follow" });
  } catch {
    return null;
  }
  const type = String(res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  const ext = DIRECTORY_PHOTO_TYPES[type];
  const declared = Number(res.headers.get("Content-Length"));
  if (!res.ok || !ext || (declared && declared > DIRECTORY_PHOTO_MAX_BYTES)) {
    try { await res.body?.cancel(); } catch { /* nothing to free */ }
    return null;
  }

  const bytes = await readAtMost(res, DIRECTORY_PHOTO_MAX_BYTES);
  return bytes && bytes.byteLength ? { bytes, type, ext } : null;
}

// Reads a response body, giving up (null) as soon as it passes `max` bytes,
// so a file that lies about its size is never held in memory whole.
async function readAtMost(res, max) {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

// The same digest over raw bytes. An uploaded photo has no URL to compare
// against on the next submission, so its content is what identifies it.
async function sha256Bytes(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// One line to the questionnaire Slack channel. Never the link itself.
async function notifyPhotoFailed(env, name, email) {
  const webhook = env && env.SLACK_QUESTIONNAIRE_WEBHOOK_URL;
  if (!webhook) return;
  const who = slackEscape(String(name || "").trim() || "a member");
  // The address so the reply can go out without looking anyone up first.
  // Still never the link: that is the one thing that could be private.
  const at = String(email || "").trim();
  const line = at ? `${who} (${slackEscape(at)})` : who;
  try {
    const res = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: `Photo link failed for ${line}. Ask them to set sharing to Anyone with the link.` }),
    });
    if (!res.ok) console.error("[members] photo slack webhook returned", res.status);
  } catch {
    console.error("[members] photo slack webhook request failed");
  }
}

// Called after the questionnaire is safely in Notion. `page` is Notion's reply
// to the create or update, which carries every stored property, so a partial
// resubmission still produces a complete profile.
function queueDirectorySync(env, ctx, page, upload) {
  if (!page || !page.properties || !supabaseService(env)) return;
  const work = syncDirectoryProfile(env, page.properties, upload).catch((err) => {
    // Our own messages only: never the payload, a link or an error object.
    console.error("[members] directory sync failed:", String(err && err.message));
  });
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
}

// ---------------------------------------------------------------------------
// POST /portal-directory  body: { code }
//
// The read side of Time Rich Members. The passcode is checked with
// portal_get() exactly as /portal-download does, so the rule for who is a
// member cannot drift. Until the directory_enabled switch is on, only team
// gets through, so the page can be QA'd before launch without a code release.
//
// Only active buyers and second seats are listed. Team accounts and anyone
// switched off are left out, however the directory row itself is labelled.
//
// Every refusal is the same flat 403: a wrong code, a switched-off directory
// and a Supabase error all look identical from outside. photo_source_url is
// never selected. Email is selected only to match a directory row to a live
// membership, and the response is built key by key without it.
// ---------------------------------------------------------------------------
const DIRECTORY_PHOTO_URL_TTL_SECONDS = 3600; // 1 hour
const DIRECTORY_PUBLIC_COLUMNS =
  "name,hook_line,title,company,company_does,who_they_serve,superpower,linkedin,instagram,other_links,photo_path,photo_status";

async function handlePortalDirectory(request, env) {
  const cors = portalDownloadCors(request);
  const deny = () => json({ error: "Forbidden" }, 403, cors);

  const sb = supabaseService(env);
  if (!sb) return deny();

  let body;
  try { body = await request.json(); } catch { return deny(); }

  let member;
  try {
    const payload = await portalPayloadFromBody(sb, body);
    if (!payload) return deny();
    member = payload.member || {};
  } catch { return deny(); }

  if (member.role !== "team") {
    try {
      if (!(await directoryEnabled(sb))) return deny();
    } catch { return deny(); }
  }

  // Only buyers and second seats are listed, and only while their membership
  // is still active. The directory row carries its own role, but a row can
  // outlive the membership it was synced from, so the live portal_members
  // table decides. Email is selected here purely to match the two sides and
  // is dropped before anything is returned.
  let allowed;
  try {
    allowed = await activeDirectoryEmails(sb);
  } catch { return deny(); }
  if (!allowed.size) return json({ profiles: [] }, 200, cors);

  let rows;
  try {
    // Written out rather than built with URLSearchParams: PostgREST wants the
    // commas in select= and in.(...) as commas, not percent-encoded.
    const res = await fetch(
      `${sb.base}/rest/v1/portal_directory?select=email,${DIRECTORY_PUBLIC_COLUMNS}&role=in.(buyer,second_seat)`,
      { headers: sb.headers },
    );
    if (!res.ok) return deny();
    rows = await res.json();
  } catch { return deny(); }
  if (!Array.isArray(rows)) return deny();

  rows = rows.filter((row) => row && allowed.has(String(row.email || "").trim().toLowerCase()));

  const photoUrls = await signDirectoryPhotos(sb, rows);

  const profiles = rows
    .map((row) => ({
      name: row.name || "",
      hook_line: row.hook_line || "",
      title: row.title || "",
      company: row.company || "",
      company_does: row.company_does || "",
      who_they_serve: row.who_they_serve || "",
      superpower: row.superpower || "",
      linkedin: httpsLink(row.linkedin),
      instagram: httpsLink(row.instagram),
      other_links: String(row.other_links || "").split(/\r?\n/).map(httpsLink).filter(Boolean),
      photo_url: (row.photo_status === "ok" && photoUrls.get(row.photo_path)) || null,
    }))
    .filter((profile) => profile.name)
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));

  return json({ profiles }, 200, cors);
}

// The addresses allowed to appear in the directory: active buyers and second
// seats, nobody else. Paged, because PostgREST caps a plain select.
async function activeDirectoryEmails(sb) {
  const emails = new Set();
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const res = await fetch(
      `${sb.base}/rest/v1/portal_members?select=email&active=eq.true` +
      `&role=in.(buyer,second_seat)&email=not.is.null&order=email.asc` +
      `&limit=${pageSize}&offset=${offset}`,
      { headers: sb.headers },
    );
    if (!res.ok) throw new Error(`portal_members lookup returned ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error("portal_members lookup returned an invalid response");
    for (const row of page) {
      const email = String((row && row.email) || "").trim().toLowerCase();
      if (email) emails.add(email);
    }
    if (page.length < pageSize) return emails;
  }
}

// True only when the switch is literally on; a missing row means off.
async function directoryEnabled(sb) {
  const res = await fetch(`${sb.base}/rest/v1/portal_settings?select=value&key=eq.directory_enabled`, { headers: sb.headers });
  if (!res.ok) throw new Error(`portal_settings lookup returned ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 && rows[0].value === true;
}

// One-hour signed URLs for every stored photo, in a single Storage call.
// A signing failure costs the photos, not the page: those cards show initials.
async function signDirectoryPhotos(sb, rows) {
  const urls = new Map();
  const paths = rows
    .filter((row) => row && row.photo_status === "ok" && typeof row.photo_path === "string" && row.photo_path)
    .map((row) => row.photo_path);
  if (!paths.length) return urls;

  try {
    const res = await fetch(`${sb.base}/storage/v1/object/sign/${DIRECTORY_BUCKET}`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify({ expiresIn: DIRECTORY_PHOTO_URL_TTL_SECONDS, paths }),
    });
    if (!res.ok) return urls;
    const signed = await res.json();
    for (const item of Array.isArray(signed) ? signed : []) {
      const path = item && (item.signedURL || item.signedUrl);
      if (item && !item.error && typeof path === "string" && path) {
        urls.set(item.path, `${sb.base}/storage/v1${path.startsWith("/") ? "" : "/"}${path}`);
      }
    }
  } catch { /* initials instead of photos */ }
  return urls;
}

// The link if it is a well-formed https URL, otherwise null.
function httpsLink(value) {
  const text = String(value == null ? "" : value).trim();
  if (!text) return null;
  try {
    return new URL(text).protocol === "https:" ? text : null;
  } catch {
    return null;
  }
}

// Constant-time comparison of two secrets of any length: both are hashed
// first, so the loop always runs over 32 bytes whatever was sent.
async function secretsMatch(given, expected) {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(String(given))),
    crypto.subtle.digest("SHA-256", enc.encode(String(expected))),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// How many questionnaire rows one call of the backfill will process, and the
// most it will accept being asked for.
//
// Cloudflare's free plan allows about 50 outside calls per Worker invocation.
// One row costs roughly five of them -- the member lookup, the existing
// directory row, the upsert, and for a new photo a download from Drive and an
// upload to Storage -- on top of the single Notion query that fetches the
// batch. Eight rows is about forty calls, which leaves room for a slow row
// without the run hitting the ceiling. Before this, every row went in one
// invocation and the tail of the list died with "Too many subrequests by
// single Worker invocation": seven of thirty-three on 21 Oct 2025.
const DIRECTORY_SYNC_BATCH = 8;
const DIRECTORY_SYNC_MAX_BATCH = 50;

// POST /portal-directory-sync?cursor=<notion cursor>&limit=<n>
//   (Authorization: Bearer <DIRECTORY_SYNC_SECRET>)
//
// Backfill: runs the same sync over the Superhuman Questionnaire database, for
// members who answered before the directory existed. Safe to run any number of
// times; each row ends in the same state.
//
// One call does one batch and hands back `next_cursor`, which is Notion's own
// cursor for the row after the last one processed. Call again with it until
// `next_cursor` comes back null. scripts/directory-sync.mjs is that loop.
async function handleDirectoryBackfill(request, env, cors) {
  const deny = () => json({ error: "Forbidden" }, 403, cors);
  if (!env.DIRECTORY_SYNC_SECRET) return deny();

  const header = request.headers.get("Authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!given || !(await secretsMatch(given, env.DIRECTORY_SYNC_SECRET))) return deny();

  const dbId = env.NOTION_SUPERHUMAN_QUESTIONNAIRE_DATABASE_ID;
  if (!env.NOTION_TOKEN || !dbId || !supabaseService(env)) {
    return json({ ok: false, error: "The directory sync is not configured" }, 503, cors);
  }

  const params = new URL(request.url).searchParams;
  const asked = Number(params.get("limit"));
  const limit = Number.isFinite(asked) && asked >= 1
    ? Math.min(Math.floor(asked), DIRECTORY_SYNC_MAX_BATCH)
    : DIRECTORY_SYNC_BATCH;
  const cursor = (params.get("cursor") || "").trim();

  const counts = { processed: 0, listed: 0, skipped: 0, failed: 0, photo_failed: 0 };

  // page_size is the batch: Notion hands back at most `limit` rows, so the
  // loop below cannot run longer than the budget allows.
  const res = await fetch(`https://api.notion.com/v1/databases/${dbId}/query`, {
    method: "POST",
    headers: { ...authHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify(cursor ? { page_size: limit, start_cursor: cursor } : { page_size: limit }),
  });
  if (!res.ok) {
    return json({ ok: false, error: "Could not read the questionnaire", ...counts, next_cursor: null }, 502, cors);
  }

  const data = await res.json();
  for (const row of data.results || []) {
    counts.processed++;
    try {
      const result = await syncDirectoryProfile(env, row.properties || {});
      counts[result.outcome]++;
      if (result.photo === "failed") counts.photo_failed++;
    } catch (err) {
      counts.failed++;
      console.error("[members] backfill row failed:", String(err && err.message));
    }
  }

  // Null, not absent, when there is nothing left: the caller's loop ends on
  // the value rather than on a missing key.
  const next = data.has_more && data.next_cursor ? data.next_cursor : null;
  return json({ ok: true, ...counts, next_cursor: next }, 200, cors);
}

// ===========================================================================
// Cohort 2 onboarding (Phase 1)
//
// Everything in this section is new. It does not read or write anything the
// live Cohort 1 portal depends on: portal_login, portal_get_by_token,
// portal_payload and portal_set_progress are untouched, and the only shared
// things it uses are read-only helpers (supabaseService, portalDownloadCors,
// portalPayloadFromBody, upsertPortalMember) and the existing rate-limit KV.
//
// Env:
//   COHORT_CURRENT            which cohort a new order joins. "2" for now.
//                             Unset or not a positive integer means the
//                             cohort write is skipped entirely, which is the
//                             safe failure: no row beats a row on cohort 0.
//   ONBOARDING_GATE_ENABLED   must be exactly "true" before the portal is
//                             held shut on unfinished onboarding. Default
//                             off, so Phase 1 deploys dark.
//   ONBOARDING_TEST_EMAILS    comma or space separated. A ThriveCart
//                             test-mode order is written only when the
//                             buyer's address is on this list, and then
//                             with is_test = true.
//   WHATSAPP_INVITE_URL       the only source of the WhatsApp link. No
//                             literal fallback: a missing var returns null
//                             and the page shows no button.
// ===========================================================================

// The question set. Copy is pending Ella's approval, so the keys below are
// placeholders and the labels live on the page, not here: this object exists
// to say which keys belong to which step and which of them are required.
// Bumping the shape means bumping ONBOARDING_QUESTION_SET_VERSION, which is
// stored next to every saved answer so an old answer is always readable
// against the question set it was given under.
const ONBOARDING_QUESTION_SET_VERSION = 1;

// Three questions a step, and step 1 always carries `track`: it is what the
// curriculum filter keys off, so nothing else can be asked first.
const ONBOARDING_STEPS = [
  {
    step: 1,
    keys: [
      { key: "track", required: true },               // 'founders' | 'smb'
      { key: "placeholder_goal", required: true },
      { key: "placeholder_blocker", required: false },
    ],
  },
  {
    step: 2,
    keys: [
      { key: "placeholder_stage", required: true },
      { key: "placeholder_team_size", required: true },
      { key: "placeholder_revenue", required: false },
    ],
  },
  {
    step: 3,
    keys: [
      { key: "placeholder_build_first", required: true },
      { key: "placeholder_tools_today", required: true },
      { key: "placeholder_automation", required: false },
    ],
  },
  {
    step: 4,
    keys: [
      { key: "placeholder_intro_request", required: false },
      { key: "placeholder_anything_else", required: false },
      { key: "placeholder_notes", required: false },
    ],
  },
];

const ONBOARDING_TRACKS = ["founders", "smb"];

// Longest answer we will store. The page should stop well before this; the
// cap is here so a scripted post cannot put a megabyte in a jsonb column.
const ONBOARDING_ANSWER_MAX = 2000;

// Per IP, per the existing 10 minute window. Generous: a member saving four
// steps twice over is nowhere near it.
const ONBOARDING_MAX_WRITES = 40;

function onboardingStep(step) {
  return ONBOARDING_STEPS.find((s) => s.step === step) || null;
}

/* The required-key spec handed to portal_onboarding_save_step, as
 * {"1": ["track", ...], ...}. A step with no required keys is left out
 * altogether rather than sent as an empty array: Postgres treats a named
 * step as one that must have a saved row, and an all-optional step must not
 * be able to hold completion open. */
export function onboardingRequiredSpec(steps = ONBOARDING_STEPS) {
  const spec = {};
  for (const s of steps) {
    const required = s.keys.filter((k) => k.required).map((k) => k.key);
    if (required.length) spec[String(s.step)] = required;
  }
  return spec;
}

/* Is a single stored value an answer? Blank, whitespace and absent are not.
 * false and 0 are: someone answering "no" has answered. */
function onboardingAnswered(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/* Completion, computed from the saved answers and the step config - never
 * from anything the browser sends. `saved` is {step: {answers}} exactly as
 * portal_onboarding_status returns it.
 *
 * This mirrors the same rule portal_onboarding_save_step applies in SQL. The
 * column that gate decisions are made on is written by Postgres; this is
 * what the status route reports and what the tests pin. */
export function onboardingComputeCompletion(saved, steps = ONBOARDING_STEPS) {
  const spec = onboardingRequiredSpec(steps);
  for (const [stepKey, keys] of Object.entries(spec)) {
    const row = saved && saved[stepKey];
    const answers = row && row.answers ? row.answers : null;
    if (!answers) return false;
    for (const key of keys) {
      if (!onboardingAnswered(answers[key])) return false;
    }
  }
  return true;
}

/* Only keys this step actually asks for survive, so a post carrying
 * `onboarding_completed_at` or somebody else's key stores nothing. Strings
 * are trimmed and capped; anything else is passed through as given, because
 * a multi-select is a legitimate array. */
export function onboardingSanitizeAnswers(step, raw) {
  const spec = onboardingStep(step);
  if (!spec || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const { key } of spec.keys) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value = raw[key];
    if (typeof value === "string") out[key] = clip(value.trim(), ONBOARDING_ANSWER_MAX);
    else if (Array.isArray(value)) {
      out[key] = value
        .filter((v) => typeof v === "string")
        .map((v) => clip(v.trim(), ONBOARDING_ANSWER_MAX))
        .filter((v) => v !== "");
    } else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    // null, objects and functions are dropped.
  }
  return out;
}

/* ONBOARDING_TEST_EMAILS, parsed. Comma or whitespace separated, compared
 * lowercased. An empty or missing list matches nothing, so test-mode orders
 * are dropped by default. */
export function onboardingTestEmails(env) {
  return String((env && env.ONBOARDING_TEST_EMAILS) || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== "");
}

export function onboardingIsTestEmail(env, email) {
  const clean = normKey(email);
  if (!clean) return false;
  return onboardingTestEmails(env).includes(clean);
}

/* Which cohort a new order joins. Null when the var is missing or not a
 * positive integer: the caller then skips the write rather than guessing. */
export function onboardingCurrentCohort(env) {
  const raw = String((env && env.COHORT_CURRENT) || "").trim();
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function onboardingGateEnabled(env) {
  return String(env && env.ONBOARDING_GATE_ENABLED) === "true";
}

function onboardingWhatsappUrl(env) {
  const url = String((env && env.WHATSAPP_INVITE_URL) || "").trim();
  return url || null;
}

/* The same KV namespace, window and per-IP key the Cohort 1 limiter uses,
 * with its own prefix so onboarding writes never spend a member's sign-in
 * attempts. The one difference is deliberate: this FAILS CLOSED. A missing
 * or unreadable namespace blocks the write, where portalRateLimited allows
 * it. Sign-in has to survive a KV outage; saving step 2 does not. */
async function onboardingRateLimited(request, env, prefix) {
  const kv = env.PORTAL_LOGIN_RL;
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") return true;

  const window = Math.floor(Date.now() / 1000 / PORTAL_LOGIN_WINDOW_SECONDS);
  const key = `onboarding-${prefix}:${portalLoginIp(request)}:${window}`;

  let count = 0;
  try {
    count = Number(await kv.get(key)) || 0;
  } catch {
    return true;
  }
  if (count >= ONBOARDING_MAX_WRITES) return true;

  try {
    await kv.put(key, String(count + 1), { expirationTtl: PORTAL_LOGIN_WINDOW_SECONDS + 60 });
  } catch {
    return true;
  }
  return false;
}

/* One RPC, service-role, returning the parsed body or null. */
async function onboardingRpc(sb, fn, args) {
  try {
    const res = await fetch(`${sb.base}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: sb.headers,
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      console.log("[onboarding] rpc", fn, "status", res.status);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.error("[onboarding] rpc", fn, "threw", err && err.message ? err.message : "unknown");
    return null;
  }
}

/* Is this one of the new routes? Kept as a function rather than folded into
 * the Cohort 1 preflight regex, so that regex is provably unchanged. */
function isPortalOnboardingPath(path) {
  return /^(.*)\/portal-onboarding\/(status|step|plus-one|whatsapp-click|session)$/.test(path);
}

/* Token in, verified member payload out, using the helper the portal already
 * uses. Only the token branch is ever exercised: no onboarding route accepts
 * a passcode. Returns null when the session is not good. */
async function onboardingVerifiedSession(sb, token) {
  if (!token) return null;
  return portalPayloadFromBody(sb, { token });
}

/* The token as the browser sends it: Authorization: Bearer <token> first,
 * then ?token= for the GET, then the JSON body for the POSTs. */
function onboardingToken(request, url, body) {
  const auth = String(request.headers.get("Authorization") || "").trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  if (url && url.searchParams.get("token")) return String(url.searchParams.get("token")).trim();
  return String(body?.token ?? "").trim();
}

// ---- GET /portal-onboarding/status ----------------------------------------
async function handleOnboardingStatus(request, env, url) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await onboardingRateLimited(request, env, "status")) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  const token = onboardingToken(request, url, null);
  if (!(await onboardingVerifiedSession(sb, token))) return json({ ok: false }, 401, cors);

  const status = await onboardingRpc(sb, "portal_onboarding_status", {
    p_token: token,
    p_cohort: cohort,
  });
  if (!status) return json({ ok: false, error: "unavailable" }, 503, cors);
  if (status.ok !== true) {
    // A member with no row for this cohort is not an error: they are a
    // Cohort 1 member signing in, and the page should leave them alone.
    return json({ ok: false, error: status.error || "not_in_cohort" }, 403, cors);
  }

  const saved = status.steps || {};
  return json({
    ok: true,
    cohort,
    role: status.role,
    track: status.track,
    track_locked: status.track_locked === true,
    plus_one_status: status.plus_one_status,
    whatsapp_clicked_at: status.whatsapp_clicked_at,
    whatsapp_url: onboardingWhatsappUrl(env),
    onboarding_completed_at: status.onboarding_completed_at,
    // Recomputed here from the saved answers, so the page and the gate agree.
    completed: onboardingComputeCompletion(saved),
    gate_enabled: onboardingGateEnabled(env),
    question_set_version: ONBOARDING_QUESTION_SET_VERSION,
    // Step 1 always asks for the track. There is no pre-fill: the only place
    // a track could come from is this questionnaire, so offering one would
    // mean answering the question on the member's behalf. A track already
    // saved comes back in that step's `answers` like any other answer.
    steps: ONBOARDING_STEPS.map((s) => ({
      step: s.step,
      keys: s.keys.map((k) => ({ key: k.key, required: k.required })),
      answers: (saved[String(s.step)] && saved[String(s.step)].answers) || {},
    })),
  }, 200, cors);
}

// ---- POST /portal-onboarding/step -----------------------------------------
async function handleOnboardingStep(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await onboardingRateLimited(request, env, "step")) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = onboardingToken(request, null, body);
  if (!(await onboardingVerifiedSession(sb, token))) return json({ ok: false }, 401, cors);

  const step = body?.step == null ? null : Number(body.step);
  if (!Number.isSafeInteger(step) || !onboardingStep(step)) {
    return json({ ok: false, error: "unknown_step" }, 400, cors);
  }

  const answers = onboardingSanitizeAnswers(step, body?.answers);
  if (!answers) return json({ ok: false, error: "bad_answers" }, 400, cors);

  // Track is checked here as well as in Postgres: a bad value should read as
  // a bad request, not as a refused write.
  if (Object.prototype.hasOwnProperty.call(answers, "track")
      && !ONBOARDING_TRACKS.includes(answers.track)) {
    return json({ ok: false, error: "bad_track" }, 400, cors);
  }

  const saved = await onboardingRpc(sb, "portal_onboarding_save_step", {
    p_token: token,
    p_cohort: cohort,
    p_step: step,
    p_version: ONBOARDING_QUESTION_SET_VERSION,
    p_answers: answers,
    p_required: onboardingRequiredSpec(),
  });
  if (!saved) return json({ ok: false, error: "unavailable" }, 503, cors);
  if (saved.ok !== true) {
    const code = saved.error === "track_locked" ? 409
      : saved.error === "not_in_cohort" ? 403
      : saved.error === "bad_track" ? 400 : 401;
    return json({ ok: false, error: saved.error || "refused", track: saved.track }, code, cors);
  }

  return json({
    ok: true,
    step,
    completed: saved.completed === true,
    onboarding_completed_at: saved.onboarding_completed_at,
    track: saved.track,
    track_locked: saved.track_locked === true,
  }, 200, cors);
}

// ---- POST /portal-onboarding/plus-one -------------------------------------
//
// One call. portal_onboarding_add_plus_one re-validates, writes the
// portal_members row (through portal_upsert_member itself, so the two cannot
// drift) and inserts the cohort row inside a single transaction. If any part
// of it fails the whole thing unwinds, so there is no half-added second seat
// and no orphaned member row for the team to find later.
async function handleOnboardingPlusOne(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await onboardingRateLimited(request, env, "plus-one")) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = onboardingToken(request, null, body);
  if (!(await onboardingVerifiedSession(sb, token))) return json({ ok: false }, 401, cors);

  const email = normKey(body?.plus_one_email ?? body?.email ?? "");
  const fullName = clip(String(body?.plus_one_name ?? body?.name ?? "").trim(), 200);
  if (!EMAIL_RE.test(email)) return json({ ok: false, error: "bad_email" }, 400, cors);

  // The one call. Validation, the portal_members row and the cohort row all
  // happen inside it, so there is nothing to unwind here on a refusal.
  const added = await onboardingRpc(sb, "portal_onboarding_add_plus_one", {
    p_token: token,
    p_cohort: cohort,
    p_email: email,
    p_full_name: fullName,
  });
  if (!added) return json({ ok: false, error: "unavailable" }, 503, cors);
  if (added.ok !== true) {
    const code = added.error === "already_set" || added.error === "already_in_cohort" ? 409
      : added.error === "not_in_cohort" || added.error === "not_a_buyer" ? 403
      : added.error === "bad_email" || added.error === "same_as_buyer" ? 400
      : added.error === "write failed" ? 503 : 401;
    return json({ ok: false, error: added.error || "refused" }, code, cors);
  }

  return json({
    ok: true,
    plus_one_email: added.plus_one_email || email,
    plus_one_status: "added",
    whatsapp_url: onboardingWhatsappUrl(env),
  }, 200, cors);
}

// ---- POST /portal-onboarding/whatsapp-click -------------------------------
async function handleOnboardingWhatsappClick(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await onboardingRateLimited(request, env, "whatsapp")) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = onboardingToken(request, null, body);
  if (!(await onboardingVerifiedSession(sb, token))) return json({ ok: false }, 401, cors);

  const hit = await onboardingRpc(sb, "portal_onboarding_whatsapp_click", {
    p_token: token,
    p_cohort: cohort,
  });
  if (!hit) return json({ ok: false, error: "unavailable" }, 503, cors);
  if (hit.ok !== true) {
    return json({ ok: false, error: hit.error || "refused" },
      hit.error === "not_in_cohort" ? 403 : 401, cors);
  }

  return json({
    ok: true,
    whatsapp_clicked_at: hit.whatsapp_clicked_at,
    whatsapp_url: onboardingWhatsappUrl(env),
  }, 200, cors);
}

// ---- POST /portal-onboarding/session --------------------------------------
//
// The Cohort 2 read. /portal-session is untouched and still serves Cohort 1.
async function handleOnboardingSession(request, env) {
  const cors = portalDownloadCors(request);
  const sb = supabaseService(env);
  if (!sb) return json({ ok: false, error: "unavailable" }, 503, cors);

  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) return json({ ok: false, error: "unavailable" }, 503, cors);

  if (await onboardingRateLimited(request, env, "session")) {
    return json({ ok: false, error: "rate_limited" }, 429, cors);
  }

  let body;
  try { body = await request.json(); } catch { body = null; }
  const token = onboardingToken(request, null, body);
  if (!(await onboardingVerifiedSession(sb, token))) return json({ ok: false }, 401, cors);

  const payload = await onboardingRpc(sb, "portal_session_read_v2", {
    p_token: token,
    p_cohort: cohort,
    p_gate_enabled: onboardingGateEnabled(env),
  });
  if (!payload) return json({ ok: false, error: "unavailable" }, 503, cors);
  if (payload.ok !== true) {
    return json({ ok: false, error: payload.error || "refused" },
      payload.error === "not_in_cohort" ? 403 : 401, cors);
  }
  return json(payload, 200, cors);
}

/* ---- the purchase side ---------------------------------------------------
 *
 * Called from the ThriveCart webhook, after everything that was already
 * there. Never throws: a failure here must not change the 200 ThriveCart
 * gets, exactly like the portal_members upsert it sits beside.
 *
 * Test mode: a test order is written only when the buyer is on
 * ONBOARDING_TEST_EMAILS, and then with is_test = true so it can be found and
 * cleared later. Every other test order is dropped.
 */
async function onboardingCohortFromPurchase(env, { email, orderId, isLive, isTest }, tag) {
  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) {
    console.log(tag, "cohort: SKIPPED - COHORT_CURRENT is not set to a positive integer");
    return null;
  }
  const sb = supabaseService(env);
  if (!sb) {
    console.log(tag, "cohort: SKIPPED - Supabase is not configured on the worker");
    return null;
  }
  const clean = normKey(email);
  if (!EMAIL_RE.test(clean)) {
    console.log(tag, "cohort: SKIPPED - not a valid email");
    return null;
  }

  if (!isLive) {
    if (!(isTest && onboardingIsTestEmail(env, clean))) {
      console.log(tag, "cohort: SKIPPED - test-mode order and the buyer is not on ONBOARDING_TEST_EMAILS");
      return null;
    }
  }

  const result = await onboardingRpc(sb, "portal_cohort_upsert_member", {
    p_email: clean,
    p_cohort: cohort,
    p_role: "buyer",
    p_order_id: String(orderId || ""),
    p_buyer_email: null,
    p_is_test: !isLive,
  });
  console.log(tag, "cohort:", result && result.ok === true
    ? `upsert cohort ${cohort} ok, created=${result.created === true}, is_test=${!isLive}`
    : "upsert FAILED");
  return result;
}

/* A refund switches off that order's rows for the current cohort only: the
 * buyer and the second seat that hangs off them. portal_members is never
 * touched, so a refunded Cohort 2 buyer who is also a Cohort 1 member keeps
 * the Cohort 1 portal they paid for. */
async function onboardingCohortFromRefund(env, { orderId }, tag) {
  const cohort = onboardingCurrentCohort(env);
  if (cohort === null) {
    console.log(tag, "cohort refund: SKIPPED - COHORT_CURRENT is not set");
    return null;
  }
  const sb = supabaseService(env);
  if (!sb) {
    console.log(tag, "cohort refund: SKIPPED - Supabase is not configured");
    return null;
  }
  const order = String(orderId || "").trim();
  if (!order) {
    console.log(tag, "cohort refund: SKIPPED - the refund carried no order id");
    return null;
  }

  const result = await onboardingRpc(sb, "portal_cohort_deactivate_by_order", {
    p_order_id: order,
    p_cohort: cohort,
  });
  console.log(tag, "cohort refund:", result && result.ok === true
    ? `cohort ${cohort} deactivated buyers=${result.buyers} second_seats=${result.second_seats}`
    : "deactivate FAILED");
  return result;
}
