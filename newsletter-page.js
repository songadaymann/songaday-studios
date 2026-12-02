(() => {
  "use strict";
  // The sign-up form on songaday.studio/newsletter (newsletter.mjs) waits for Turnstile before
  // it posts. Turnstile usually passes without showing anything, but it takes a second or two;
  // a form posted before then (an autofilled address and a quick press) would get "The human
  // check didn't go through". So a press before the token arrives waits for it, then posts.
  const form = document.querySelector("form[data-newsletter]");
  if (!form) return;
  const button = form.querySelector('button[type="submit"]');
  const status = form.querySelector("[data-status]");
  const say = (text) => { if (status) status.textContent = text; };
  const token = () => form.querySelector('[name="cf-turnstile-response"]')?.value;

  // A blocker, or a network that can't reach Cloudflare, can stop Turnstile from loading at
  // all. Then it never calls back, so the wait has a limit.
  const NO_CHECK = "The human check didn’t load. Turn off blockers for this page, or try another browser.";
  let waiting = false;
  let timer = null;
  const stopWaiting = () => { waiting = false; clearTimeout(timer); };
  const post = () => {
    stopWaiting();
    button.disabled = true;
    // submit() doesn't fire the submit event, so this doesn't come back here.
    form.submit();
  };
  window.newsletterChecked = () => { if (waiting) post(); };
  window.newsletterExpired = () => window.turnstile?.reset();
  window.newsletterError = () => {
    if (!waiting) return;
    stopWaiting();
    button.disabled = false;
    say(NO_CHECK);
  };
  // Back from the next page, the browser can show this one as it was left: button off.
  window.addEventListener("pageshow", () => { button.disabled = false; });
  form.addEventListener("submit", (event) => {
    if (token()) {
      button.disabled = true;
      return;
    }
    event.preventDefault();
    if (waiting) return;
    waiting = true;
    button.disabled = true;
    say("Checking…");
    timer = setTimeout(() => {
      waiting = false;
      button.disabled = false;
      say(NO_CHECK);
    }, 15000);
  });
})();
