/* =====================================================================
 * Super Connector Club - the three prompts.
 *
 * Section 1: sort your network. Section 2: update your LinkedIn.
 * Section 3: ask for an intro.
 *
 * Each one is a compact card on the Deal Hub: a title, one line saying what
 * the prompt does, a green Copy button, and the prompt itself behind a
 * "Show prompt" toggle, closed to start with. Copy reads the array below
 * rather than the DOM, so a closed card still copies the whole prompt.
 *
 * THE PROMPT TEXT IS THE CONTRACT. Every line break below is deliberate
 * and nothing may be added or cut: the whole point of this page is that a
 * Super Connector pastes the prompt into their AI exactly as written.
 * scripts/tests/super-connector.test.mjs compares what this page renders
 * with scripts/tests/fixtures/super-connector-prompt-N.txt character for
 * character, so an edit here that is not an edit there fails the suite.
 *
 * createElement + textContent only.
 * ===================================================================== */
(function (window, document) {
  'use strict';

  var L = window.TRLive;
  if (!L) return;

  var SECTIONS = [
    {
      title: "1. Sort your network",
      line: "Upload your LinkedIn Connections.csv to ChatGPT, Claude or Grok, then paste this. It tags every connection and gives you a spreadsheet to upload here.",
      /* Taken from the brief verbatim. One array element per line, so a
         stray edit shows up as a changed line rather than hiding inside a
         long string literal. */
      lines: [
        "I've uploaded my LinkedIn connections file (Connections.csv). Help me turn it into my Super Connector Club spreadsheet. Read all of this first.",
        "",
        "Who's behind the Club",
        "The Super Connector Club is run by Ella Molony Cook, an Australian 4x founder with 1 exit and an investor in Anthropic. She has 63K+ Substack subscribers and has hosted 250+ founder and investor experiences. 312 founders joined Cohort 1 of her AI accelerator. The next cohort, Superhuman Founders, is a 5-week live AI cohort that opens in February 2027.",
        "",
        "My role",
        "I'm a Super Connector. I make warm intros, only to people who've said yes to one, in these areas:",
        "- Founder communities: groups, networks, accelerators, clubs and WhatsApp groups full of founders, anywhere in the world. Ella partners with them and brings their founders into Superhuman Founders.",
        "- Expert speakers: people with an audience and real authority in go-to-market, B2B or B2C growth, systems and operations, building authority, or growing on social media with AI.",
        "- Brands: any company that wants to reach founders and investors.",
        "- Founders: founders who could join Superhuman Founders.",
        "I never quote prices or terms. Ella's team does that.",
        "",
        "Step 1. Tag every row",
        "Keep every connection. Don't cut anyone. Delete the Email Address column before you start. For each row add these columns:",
        "- Area: Founder community, Expert speaker, Brand, Founder, or Other.",
        "- Tier (brands only): A = accelerator partner, a product founders use to grow that they can try and get value from in one session (AI, go-to-market, content and systems tools). B = event or brand sponsor, any other company that wants to reach founders and could pay to sponsor an event or the newsletter (banks and finance, business software, agencies, recruiters, consumer brands). Mark \"Leave out\" only for companies that would be risky for founders, such as gambling, get-rich-quick schemes or predatory lending. If my contact works in sales, keep the company and write \"sales contact\" in the reason, so the team can find the person with the budget.",
        "- Warm or Cold: Warm only if I have a real relationship with this person: we've emailed back and forth, met, spoken on a call or worked together. Check my email, calendar, AI notetaker calls (Granola, Fathom, Otter, Fireflies or similar) and messages if you can reach them. Everyone else is Cold. If you can't tell, mark Cold and I'll change it.",
        "- Who reaches out: Warm = \"I'll make the intro\" (10%). Cold = \"Our team handles the outreach\" (5%).",
        "- Reason: one line on why this person fits their Area and Tier. Never guess a company's size or funding.",
        "- Submit as lead: Yes for the people worth an intro, No for everyone else. Suggest it; I'll confirm. Only rows marked Yes count as my leads.",
        "",
        "Step 2. Give me back",
        "A. The spreadsheet as an Excel file (.xlsx) I can download, named \"Super Connector list: [my name]\", with columns in this order: First Name, Last Name, LinkedIn URL, Company, Position, Connected On, Area, Tier, Warm or Cold, Who reaches out, Reason, Submit as lead. Sort it with Submit as lead = Yes first, then Warm before Cold. If you can't make a file, make a Google Sheet in my Drive instead.",
        "B. My top 10 in each area, best first, one line each.",
        "C. The one intro I should make by Friday and why, plus a 3-line message I can send that person asking whether they'd like an intro to Ella.",
        "D. Which sources you checked for Warm, and which you couldn't reach.",
        "E. One About line for my LinkedIn, in my voice, that says I'm a member of the Super Connector Club and make warm intros between founders, founder communities and brands. Don't name any brand and don't say I work for Time Rich.",
        "F. If I list WhatsApp groups below, add each one as a Founder community row with the group name, rough size and who runs it.",
        "",
        "Privacy rules",
        "- This file holds other people's details. Use it only to find intros for the Super Connector Club.",
        "- No email addresses or phone numbers in the spreadsheet.",
        "- Leave out anything private from emails or calls: no health, money, family or deal details, and no quotes from calls. Skip anyone from a call marked confidential or covered by an NDA.",
        "- Don't contact anyone. I'll do that myself, and cold messages wait until the new year.",
        "",
        "Before you give this back to me, check your own work:",
        "1. Rate it out of 10.",
        "2. Say in one line what would make it a 10, then fix it.",
        "3. Flag anything weak or risky: a Warm you couldn't back up with a real source, a tier you guessed, a private detail that slipped in, or an intro message that doesn't give the other person a clear reason to say yes.",
        "4. Tell me the one next step.",
        "",
        "My WhatsApp groups full of founders (list the group names, or write \"none\"):",
        "[paste here]"
      ]
    },
    {
      title: "2. Update your LinkedIn",
      line: "Paste this into your AI. It writes your Super Connector Experience entry for Time Rich, Superhuman Founders or both. Headline and About are optional.",
      /* Taken from the brief verbatim. One array element per line, so a
         stray edit shows up as a changed line rather than hiding inside a
         long string literal. */
      lines: [
        "I've just become a Super Connector in the Super Connector Club. Help me add it to my LinkedIn so founders and brands know what I do before I introduce them to anyone.",
        "",
        "About the Club: the Super Connector Club is run by Ella Molony Cook, an Australian 4x founder with 1 exit and an investor in Anthropic. She has 63K+ Substack subscribers and has hosted 250+ founder and investor experiences. Super Connectors make warm intros for two separate brands of hers:",
        "- Time Rich: an AI education platform and founder community.",
        "- Superhuman Founders: a 5-week live AI cohort for founders, starting 8 February 2027. 312 founders went through the first cohort.",
        "",
        "First, ask me which brand I'm connecting for: Time Rich, Superhuman Founders, or both. Then give me an Experience entry, ready to paste:",
        "Title: Super Connector",
        "Company: Super Connector Club",
        "Description, for Time Rich: I make warm intros between founders, founder communities and Time Rich, an AI education platform and founder community.",
        "Description, for Superhuman Founders: I find founders for Superhuman Founders, a 5-week live AI cohort where founders build AI into their own business, starting 8 February 2027.",
        "If I pick both, use both sentences. Keep them as they are unless a word clashes with how I write.",
        "",
        "Only if I say I want them, also give me:",
        "- one sentence for my About section, in my voice, saying I'm a Super Connector and who I connect;",
        "- my current headline with \"Super Connector\" added, under 220 characters (ask me to paste my headline first).",
        "",
        "Rules:",
        "- Don't name any sponsor, brand partner or deal.",
        "- Don't say I work for Time Rich, Superhuman Founders or Ella. I'm a member of the Super Connector Club.",
        "- Don't invent results, numbers or titles I didn't give you.",
        "",
        "Before you give it back: rate it out of 10, fix what would make it a 10, and flag anything that sounds like an ad rather than me."
      ]
    },
    {
      title: "3. Ask for an intro",
      line: "Paste this into your AI with the person's details. It writes the message asking if they'd like an intro to Ella.",
      /* Taken from the brief verbatim. One array element per line, so a
         stray edit shows up as a changed line rather than hiding inside a
         long string literal. */
      lines: [
        "I'm a Super Connector in the Super Connector Club. I want to ask someone I know whether they'd like an intro to Ella Molony Cook. Write the message for me.",
        "",
        "About Ella and the Club: Ella is an Australian 4x founder with 1 exit and an investor in Anthropic. She has 63K+ Substack subscribers and has hosted 250+ founder and investor experiences. 312 founders joined Cohort 1 of her AI accelerator. The next cohort, Superhuman Founders, is a 5-week live AI cohort starting 8 February 2027.",
        "",
        "The person: [name, their role and company, and how I know them]",
        "Who they are to the Club (pick one): founder community leader / expert speaker / brand / founder",
        "",
        "Write one message, under 80 words, in my voice, for LinkedIn or WhatsApp:",
        "- Open with how we know each other, in a few words.",
        "- Say in one line why Ella is worth meeting for them, with one number from above.",
        "- Ask whether they'd like an intro. Make it easy to say no.",
        "",
        "What each person gets from the intro:",
        "- Founder community leader: live AI workshops for their members, run inside their community.",
        "- Expert speaker: a session in front of founders building with AI.",
        "- Brand: a way to reach founders while they build, through the cohort, an event or the newsletter.",
        "- Founder: a seat in Superhuman Founders.",
        "",
        "Rules:",
        "- Ask first. Never send their details to anyone until they say yes.",
        "- No prices, terms or commission.",
        "- Don't name any other brand or sponsor.",
        "- Don't say I work for Time Rich.",
        "",
        "Before you give it back: rate it out of 10, fix what would make it a 10, and check it gives them a clear reason to say yes."
      ]
    }
  ];

  /* ---- the copy button --------------------------------------------------
     The same behaviour as the Prompt Library's: it says Copied, then goes
     back to Copy, and falls back to telling the member to press Ctrl+C on a
     browser with no clipboard API (or one that refuses it). */
  function copyButton(getText, label) {
    var btn = L.el('button', 'trp-copy', 'Copy');
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    var timer = null;

    function say(word) {
      btn.textContent = word;
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(function () { btn.textContent = 'Copy'; }, 1600);
    }

    btn.addEventListener('click', function () {
      var text = getText();
      if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
        window.navigator.clipboard.writeText(text).then(
          function () { say('Copied'); },
          function () { say('Press Ctrl+C'); }
        );
        return;
      }
      say('Press Ctrl+C');
    });
    return btn;
  }

  /* ---- one card per prompt ----------------------------------------------
     Compact and CLOSED. The title and its one line are what a member reads
     to pick one; Copy is the action; the prompt itself is behind "Show
     prompt" because three open prompts is four screens of prose above the
     upload.

     COPY DOES NOT NEED THE TEXT ON SCREEN. getText() reads the array at the
     top of this file, not the DOM, so the button works whether the toggle
     has ever been opened or not. */
  function render() {
    var target = document.querySelector('[data-sc-prompts]');
    if (!target) return;
    L.clear(target);

    var list = L.el('div', 'trp-dh-prompts');

    SECTIONS.forEach(function (section, index) {
      var text = section.lines.join('\n');
      var n = index + 1;

      var card = L.el('section', 'trp-dh-prompt');
      // The stepper points at these: #prompt-1 is Sort your network,
      // #prompt-2 Update your LinkedIn, #prompt-3 Ask for an intro.
      card.id = 'prompt-' + n;

      var head = L.el('div', 'trp-dh-prompt-head');
      var title = L.el('h3', 'trp-dh-prompt-title', section.title);
      title.id = 'prompt-' + n + '-title';
      head.appendChild(title);
      head.appendChild(L.el('p', 'trp-dh-prompt-line', section.line));
      card.appendChild(head);

      // <pre> keeps every line break exactly as it is written above, which
      // is what the member needs on the clipboard too.
      var body = L.el('pre', 'trp-dh-prompt-text', text);
      body.id = 'prompt-' + n + '-text';
      body.hidden = true;

      var acts = L.el('div', 'trp-dh-prompt-acts');
      var copy = copyButton(function () { return text; }, 'Copy: ' + section.title);
      copy.className = 'trp-btn trp-dh-btn';
      acts.appendChild(copy);

      var toggle = L.el('button', 'trp-btn trp-btn-outline', 'Show prompt');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', 'false');
      toggle.setAttribute('aria-controls', body.id);
      toggle.setAttribute('data-sc-prompt-toggle', '');
      toggle.addEventListener('click', function () {
        var open = body.hidden;
        body.hidden = !open;
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        toggle.textContent = open ? 'Hide prompt' : 'Show prompt';
      });
      acts.appendChild(toggle);

      card.appendChild(acts);
      card.appendChild(body);

      list.appendChild(card);
    });

    target.appendChild(list);
  }

  var drawn = false;
  function start() {
    if (drawn) return;
    drawn = true;
    render();
  }

  document.addEventListener('trportal:data', function () { start(); });
  if (window.TR_PORTAL_DATA) start();

  // For the tests: the exact text of each prompt, as the page puts it on
  // the clipboard.
  window.TRSuperConnectorPrompts = {
    sections: SECTIONS,
    text: function (index) { return SECTIONS[index].lines.join('\n'); }
  };

})(window, document);
