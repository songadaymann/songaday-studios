// The HTML the Worker puts into songaday.studio/commission's built pages (build.mjs writes
// commission/index.html and commission/song.html; see commission.mjs). The buyer's private page
// is renderSongPage inside the song.html shell. Everything a buyer or Jonathan typed is escaped.
import { escapeHtml } from './fumble-page.mjs';
import { PLAN_MONTHS, PRICES, UPLOAD_FILE_MAX_BYTES } from './commission-config.mjs';
import { fileSize } from './commission-uploads.mjs';
import { aboutDays, daysAway, dollars, lateBy, newYorkDate, pagePath, sharePath, shortDate } from './commission-core.mjs';

const paragraphs = (text) => String(text ?? '').split(/\n{2,}/).filter(Boolean)
  .map((part) => `<p>${escapeHtml(part).replaceAll('\n', '<br>')}</p>`).join('\n');

const longDate = (value) => new Date(`${value}T12:00:00Z`).toLocaleDateString('en-US', {
  timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
});

// The buyer's own answers, so they can check what they told me.
function answers(request) {
  const rows = [
    ['It’s for', request.kind === 'business' ? 'A company, brand, event or organization' : 'A person'],
    ['Who it’s for', request.recipient],
    ['What they are to you', request.relationship],
    ['The occasion', request.occasion],
    ['Names, and how to say them', request.names + (request.memo_key ? `${request.names ? '\n' : ''}(You sent a voice memo.)` : '')],
    ['Everything you told me', request.story],
    ['Leave out', request.leave_out],
    ['Deadline', request.deadline ? longDate(request.deadline) : ''],
    ['Song A Day', request.may_publish ? 'Yes, it can be public' : 'No, keep it private'],
    ['Music video', request.wants_video ? 'Yes, I’d like one' : ''],
    ['Your name', request.buyer_name],
    ['Your email', request.buyer_email]
  ].filter(([, value]) => value);
  return `<section class="commission-answers" aria-labelledby="answers-title">
  <h2 id="answers-title">What you told me</h2>
  <dl>
${rows.map(([label, value]) => `    <dt>${label}</dt>\n    <dd>${paragraphs(value)}</dd>`).join('\n')}
  </dl>
  <p class="commission-fine">Something to add or change? Reply to any of my emails.</p>
</section>`;
}

// Every button here is a small one: the page's one big red button is paying.
const action = (request, name, value, label, extra = '') => `<form method="post" action="${pagePath(request)}"${extra}>
      <input type="hidden" name="action" value="${name}">${value === null ? '' : `\n      <input type="hidden" name="value" value="${value}">`}
      <button type="submit" class="commission-quiet">${label}</button>
    </form>`;

function updates(request) {
  return `<section class="commission-box" id="updates" aria-labelledby="updates-title">
  <h2 id="updates-title">Place-in-line emails</h2>
  ${request.quiet
    ? `<p>They’re off. I’ll still email you when your song is done.</p>\n    ${action(request, 'updates', 'on', 'Turn them back on')}`
    : `<p>I email you when you move up the line, once a day at most.</p>\n    ${action(request, 'updates', 'off', 'Turn them off')}`}
</section>`;
}

function cancel(request) {
  return `<details class="commission-cancel">
  <summary>Cancel my request</summary>
  <p>You can cancel until I start writing. You haven’t paid anything, so there’s nothing to refund.</p>
  ${action(request, 'cancel', null, 'Yes, cancel it')}
</details>`;
}

// Held past the day's alarm: not in line yet, and no number to give.
function held(request, { isNew }) {
  return `${newNote(isNew)}<p class="commission-eyebrow">Your song${request.recipient ? ` for ${escapeHtml(request.recipient)}` : ''}</p>
<h1>Got it.</h1>
<p class="commission-lead">I’ve had a lot more requests than usual today, so I’m reading each new one before it goes in line. I’ll email you your place in line within a day or two.</p>
${answers(request)}
${cancel(request)}`;
}

// Photos and videos for a music video, while they can still send them (uploadsOpen): `uploads`
// is what's arrived, or null when the section isn't shown. The got-it email links to #photos.
// commission-page.js does the sending, in pieces; without JavaScript the section says so.
function photos(request, uploads) {
  if (!uploads) return '';
  const got = uploads.map((file) => `<li>${escapeHtml(file.name)} <span class="commission-fine">${fileSize(file.size)}</span></li>`).join('\n    ');
  return `<section class="commission-box commission-photos" id="photos" aria-labelledby="photos-title" data-uploads="${pagePath(request)}/uploads" data-max-bytes="${UPLOAD_FILE_MAX_BYTES}">
  <h2 id="photos-title">Photos and videos for your video</h2>
  <p>Send me photos and videos for your music video: people, places, pets, old pictures, short clips. The more the better. They come straight to me, and I delete them once your video’s done.</p>
  <noscript><p class="commission-note">Sending them needs JavaScript. Turn it on for this page, or reply to one of my emails.</p></noscript>
  <div data-upload-controls hidden>
    <label class="commission-button commission-pick">Choose photos and videos<input type="file" multiple accept="image/*,video/*" data-upload-input></label>
    <p class="commission-fine">Up to ${UPLOAD_FILE_MAX_BYTES / 1024 ** 3} GB a file. Keep this page open until they’re all in.</p>
    <ul class="commission-sending" data-upload-progress></ul>
  </div>
  <p class="commission-status" data-upload-status role="status" aria-live="polite"></p>
  <h3${uploads.length ? '' : ' hidden'} data-upload-heading>What I’ve got</h3>
  <ul class="commission-received" data-upload-list>${got ? `\n    ${got}\n  ` : ''}</ul>
</section>`;
}

// The email with this page's link may wait in the outbox, or land in spam, and this page is the
// buyer's only way back. The browser script takes ?new off the address, so a bookmark made now
// doesn't show this every time.
const newNote = (isNew) => isNew ? `<p class="commission-note" role="status">Got it. Bookmark this page: it’s your way back to your request. I’m emailing you the link too (look in spam if it doesn’t come). Keep it to yourself: anyone who has it can see your page.</p>\n` : '';

function inLine(request, { position, isNew, today, uploads }) {
  const writing = request.status === 'writing';
  const note = newNote(isNew);
  const then = `When your song is done, it’ll be right here, and you’ll pay what you can, from ${dollars(request.floor_cents)}.`;
  const heading = writing
    ? `<h1>I’m writing your song now.</h1>
<p class="commission-lead">It’s your turn. I’ll email you as soon as it’s done, and it’ll be right here.</p>`
    : position === 1
      ? `<h1>You’re next.</h1>
<p class="commission-lead">I write songs in the order they come in, and yours is next. ${then}</p>`
      : `<h1>You’re #${position} in line.</h1>
<p class="commission-lead">I write songs in the order they come in. I’ll email you when you move up, once a day at most. ${then}</p>`;
  const late = !writing && lateBy(request, position, today)
    ? `<p class="commission-note">At #${position} your song is ${aboutDays(daysAway(position))} away, after your deadline (${escapeHtml(shortDate(request.deadline))}). There’s a good chance I can do yours first anyway, but I can’t promise. You can keep your place, or cancel for free below.</p>` : '';
  return `${note}<p class="commission-eyebrow">Your song${request.recipient ? ` for ${escapeHtml(request.recipient)}` : ''}</p>
${heading}
${late}
${photos(request, uploads)}
${writing || position === 1 ? '' : updates(request)}
${answers(request)}
${request.status === 'requested' ? cancel(request) : ''}`;
}

// The suggestions at or above this request's floor, the last one "or more", and Other. After a
// refused payment, the buyer's own choice comes back checked (`choice`), not the first one.
function amountChoices(request, choice) {
  const prices = PRICES[request.kind] ?? PRICES.personal;
  const suggested = prices.suggested.filter((cents) => cents >= request.floor_cents);
  const choices = suggested.length ? suggested : [request.floor_cents];
  const typed = choice?.amount ?? null;
  const picked = typed === null ? choices[0] : choices.includes(typed) ? typed : 'other';
  const more = (index) => choices.length > 1 && index === choices.length - 1 ? ' or more' : '';
  return choices.map((cents, index) => `<label class="commission-choice"><input type="radio" name="amount" value="${cents / 100}"${picked === cents ? ' checked' : ''}> ${dollars(cents)}${more(index)}</label>`).join('\n        ')
    + `\n        <label class="commission-choice commission-other"><input type="radio" name="amount" value="other"${picked === 'other' ? ' checked' : ''}> Other: <span class="commission-dollar">$<input type="text" name="other" inputmode="numeric" autocomplete="off" aria-label="Other amount in dollars" placeholder="${request.floor_cents / 100} or more" data-floor="${request.floor_cents}"${picked === 'other' && typed ? ` value="${typed / 100}"` : ''}></span></label>`;
}

function payForm(request, { stripeReady, pending, choice }) {
  const heading = '<h2 id="pay-title">Pay for your song</h2>';
  if (pending) {
    return `<section class="commission-box" id="pay" aria-labelledby="pay-title">
  ${heading}
  <p class="commission-note" role="status">Your payment is on its way. The download unlocks as soon as it clears.</p>
</section>`;
  }
  if (!stripeReady) {
    return `<section class="commission-box" id="pay" aria-labelledby="pay-title">
  ${heading}
  <p>Payments aren’t set up yet. I’ll email you when they are.</p>
</section>`;
  }
  const plan = PLAN_MONTHS.map(String).includes(choice?.plan) ? choice.plan : 'once';
  const plans = PLAN_MONTHS.map((months) => `<label class="commission-choice"><input type="radio" name="plan" value="${months}"${plan === String(months) ? ' checked' : ''}> Over ${months} months</label>`).join('\n        ');
  return `<section class="commission-box" id="pay" aria-labelledby="pay-title">
  ${heading}
  <p>Pay what you can, from ${dollars(request.floor_cents)}. Then you can download it.</p>
  <form class="commission-pay" method="post" action="${pagePath(request)}/pay" data-pay data-floor="${request.floor_cents}">
    <fieldset>
      <legend>How much?</legend>
      <div class="commission-choices">
        ${amountChoices(request, choice)}
      </div>
    </fieldset>
    <fieldset>
      <legend>How do you want to pay?</legend>
      <div class="commission-choices">
        <label class="commission-choice"><input type="radio" name="plan" value="once"${plan === 'once' ? ' checked' : ''}> All at once</label>
        ${plans}
      </div>
      <p class="commission-plan-note" data-plan-note aria-live="polite"></p>
    </fieldset>
    <button type="submit">Continue to payment</button>
    <p class="commission-fine">If you spread it out, the download unlocks after the first payment, and the payments stop by themselves after the last one. If you stop them early, the song is still yours.</p>
  </form>
</section>`;
}

// A plan whose last payment is in is done, though Stripe only says so (customer.subscription.
// deleted) a month later, when the schedule ends it.
function planLine(plan, paidCount) {
  const monthly = plan.monthly_cents;
  if (plan.status === 'finished' || (plan.status === 'active' && paidCount >= plan.months)) return `<p>All ${plan.months} monthly payments are done. Thank you.</p>`;
  if (plan.status === 'stopped') return '<p>Your monthly payments are stopped. The song is still yours.</p>';
  return `<p>${paidCount} of ${plan.months} monthly payments of ${dollars(monthly)} made. The rest come out once a month and stop by themselves after the last one.</p>`;
}

function paidSection(request, { payments, plans, stripeReady }) {
  const total = payments.reduce((sum, payment) => sum + payment.amount_cents, 0);
  const paidOn = (plan) => payments.filter((payment) => payment.subscription_id === plan.subscription_id).length;
  const active = plans.find((plan) => plan.status === 'active' && paidOn(plan) < plan.months);
  const planLines = plans.map((plan) => planLine(plan, paidOn(plan))).join('\n  ');
  const stop = active ? `<details class="commission-cancel">
    <summary>Stop the rest of my payments?</summary>
    <p>The song stays yours, and the download stays unlocked.</p>
    ${action(request, 'stop-plan', null, 'Stop them')}
  </details>` : '';
  const extra = stripeReady ? `<section class="commission-box" id="extra" aria-labelledby="extra-title">
  <h2 id="extra-title">Pay what it was worth</h2>
  <p>Did the song mean more than you paid? You can add any amount.</p>
  <form class="commission-extra" method="post" action="${pagePath(request)}/pay">
    <input type="hidden" name="plan" value="extra">
    <label class="commission-dollar">$<input type="text" name="amount" inputmode="numeric" autocomplete="off" aria-label="Amount in dollars" required></label>
    <button type="submit">Add it</button>
  </form>
</section>` : '';
  return `<section class="commission-box" id="paid" aria-labelledby="paid-title">
  <h2 id="paid-title">Thank you. The song is yours.</h2>
  <p><a class="commission-button" href="${pagePath(request)}/download">Download the song</a></p>
  ${total ? `<p>You’ve paid ${dollars(total)}.</p>` : ''}
  ${planLines}
  ${stop}
</section>
${extra}`;
}

const videoLink = (request) => request.video_url
  ? `<p><a class="commission-video" href="${escapeHtml(request.video_url)}" rel="noreferrer">Watch the video</a></p>` : '';
const lyricsSection = (request) => request.lyrics ? `<section class="commission-lyrics" aria-labelledby="lyrics-title">
  <h2 id="lyrics-title">Lyrics</h2>
  ${paragraphs(request.lyrics)}
</section>` : '';

function delivered(request, options) {
  const video = videoLink(request);
  const lyrics = lyricsSection(request);
  return `<p class="commission-eyebrow">Your song${request.recipient ? ` for ${escapeHtml(request.recipient)}` : ''}</p>
<h1>“${escapeHtml(request.title)}”</h1>
<p class="commission-lead">By Jonathan Mann.</p>
<audio class="commission-player" controls controlslist="nodownload" preload="metadata" src="${pagePath(request)}/listen"></audio>
${video}
${lyrics}
${request.paid_at ? paidSection(request, options) : payForm(request, options)}
${photos(request, options.uploads)}`;
}

// Why the last thing they tried didn't work, at the top of the page: a refused form re-renders the
// page, and the browser shows its top, above the lyrics. Every state shows it, so a Pay pressed
// in a tab left open since Undo delivery still says why.
const problemNote = (error) => error ? `<p class="commission-error" role="alert">${escapeHtml(error)}</p>\n` : '';

// { title, main } for the buyer's page in its current state (design section 6's table).
export function renderSongPage(request, options = {}) {
  const page = songPageParts(request, options);
  return { ...page, main: problemNote(options.error) + page.main };
}

function songPageParts(request, { payments = [], plans = [], position = null, isNew = false,
  pending = false, stripeReady = false, choice = null, uploads = null, today = newYorkDate(new Date()) }) {
  if (request.status === 'cancelled') {
    return {
      title: 'Cancelled · Song A Day Studio',
      main: `<p class="commission-eyebrow">Your song request</p>
<h1>This request was cancelled.</h1>
<p class="commission-lead">${request.delivered_at ? 'Questions? Reply to any of my emails.' : 'If that was a mistake, reply to any of my emails and I’ll put it back, in the same place in line.'}</p>`
    };
  }
  if (request.status === 'delivered') {
    return { title: `${request.title} · Song A Day Studio`, main: delivered(request, { payments, plans, stripeReady, pending, choice, uploads }) };
  }
  if (request.status === 'held') return { title: 'Your song · Song A Day Studio', main: held(request, { isNew }) };
  return { title: 'Your song · Song A Day Studio', main: inLine(request, { position, isNew, today, uploads }) };
}

// The page a buyer can pass on (sharePath): the song, any video and the lyrics, and the download
// once it's paid for. Nothing they told me (not even who it's for), no amounts, no buttons.
export function renderSharePage(request) {
  return {
    title: `${request.title} · Song A Day Studio`,
    main: `<p class="commission-eyebrow">A song by Jonathan Mann</p>
<h1>“${escapeHtml(request.title)}”</h1>
<audio class="commission-player" controls controlslist="nodownload" preload="metadata" src="${sharePath(request)}/listen"></audio>
${videoLink(request)}
${request.paid_at ? `<p><a class="commission-button" href="${sharePath(request)}/download">Download the song</a></p>` : ''}
${lyricsSection(request)}
<p class="commission-fine">I’ve written a song every day since January 1, 2009. <a href="/commission">Get one written for you</a>.</p>`
  };
}

// A short page in the same shell: not found, a problem with no JavaScript, and the like.
export function messagePage(heading, text, more = '') {
  return { title: `${heading} · Song A Day Studio`, main: `<h1>${escapeHtml(heading)}</h1>\n<p class="commission-lead">${escapeHtml(text)}</p>${more}` };
}

// Without a build (wrangler dev before node build-production.mjs, or tests with a fake ASSETS),
// the pages fall back to bare documents with the same slots, so the flow still works.
export const BARE_SONG_SHELL = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Song A Day Studio</title>
</head>
<body>
<main id="main"><!--commission:song--></main>
</body>
</html>
`;

export const BARE_PUBLIC_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Get a custom song · Song A Day Studio</title>
</head>
<body>
<main id="main">
<h1>Get a custom song written for you</h1>
<p><!--commission:line--></p>
<!--commission:note-->
<!--commission:form--><p>The request form is in the built page: run node build-production.mjs.</p><!--/commission:form-->
</main>
</body>
</html>
`;

// The song shell with its title and main filled in. Function replacements, so a "$" in a title
// isn't read as a replacement pattern.
export function fillShell(shell, { title, main }) {
  return shell.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
    .replace('<!--commission:song-->', () => main);
}

export function lineText(total) {
  if (total === null || total === undefined) return '';
  if (total === 0) return 'Nobody’s in line right now.';
  return `${total.toLocaleString('en-US')} ${total === 1 ? 'song' : 'songs'} in line right now.`;
}

// The public page's runtime slots: the line, a note after a repeated send (commission.mjs sends a
// double click to /commission?sent), and the form or a closed notice.
export function fillPublicPage(html, { line, closed, siteKey, sent = false }) {
  let page = html.replace('<!--commission:line-->', () => escapeHtml(lineText(line)))
    .replace('<!--commission:note-->', () => sent ? '<p class="commission-note" role="status">Got it. I’ve emailed you the link to your page. If it isn’t there in a few minutes, look in spam.</p>' : '');
  if (closed) {
    page = page.replace(/<!--commission:form-->[\s\S]*?<!--\/commission:form-->/,
      () => `<p class="commission-closed" id="request">${escapeHtml(closed)}</p>`);
  }
  return page.replaceAll('data-sitekey="commission-site-key"', () => `data-sitekey="${escapeHtml(siteKey ?? '')}"`);
}
