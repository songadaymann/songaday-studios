(() => {
  "use strict";
  // The request form (songaday.studio/commission) sends with fetch, so a problem doesn't lose
  // the answers. It checks the memo's size first, and waits for Turnstile, which usually passes
  // without showing anything. Turnstile needs JavaScript too, so without it the form can't
  // pass the human check, and a <noscript> line on the page says so.
  const form = document.querySelector("[data-request]");
  if (form) {
    const status = document.getElementById("commission-status");
    const button = form.querySelector('button[type="submit"]');
    const memo = form.querySelector('input[name="memo"]');
    const deadline = form.querySelector("[data-deadline]");
    let waiting = false;
    const say = (text) => { status.textContent = text; };
    const token = () => form.querySelector('[name="cf-turnstile-response"]')?.value;

    // The earliest deadline is today in New York, where Jonathan is.
    if (deadline) {
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      deadline.min = today;
    }

    async function send() {
      waiting = false;
      button.disabled = true;
      say("Sending…");
      try {
        const response = await fetch(form.action, { method: "POST", body: new FormData(form), headers: { Accept: "application/json" } });
        const result = await response.json();
        if (result.ok && result.url) {
          say("Got it. Taking you to your page…");
          window.location.assign(result.url);
          return;
        }
        say(result.error || "That didn’t go through. Try again.");
      } catch {
        say("That didn’t go through. Check your connection and try again.");
      }
      button.disabled = false;
      window.turnstile?.reset();
    }

    // A blocker, or a network that can't reach Cloudflare, can stop Turnstile from loading at
    // all. Then it never calls back, so the wait has a limit.
    const NO_CHECK = "The human check didn’t load. Turn off blockers for this page, or try another browser. Your answers are still here.";
    let timer = null;
    const stopWaiting = () => { waiting = false; clearTimeout(timer); };
    window.commissionChecked = () => { if (waiting) { stopWaiting(); send(); } };
    window.commissionExpired = () => window.turnstile?.reset();
    window.commissionError = () => { if (waiting) { stopWaiting(); say(NO_CHECK); } };
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const file = memo?.files?.[0];
      if (file && file.size > Number(memo.dataset.maxBytes)) {
        say(`The voice memo can be up to ${Math.round(Number(memo.dataset.maxBytes) / 1048576)} MB. Try a shorter one, or spell the names out instead.`);
        return;
      }
      if (token()) return send();
      waiting = true;
      say("Checking you’re human…");
      clearTimeout(timer);
      timer = setTimeout(() => { if (waiting) { waiting = false; say(NO_CHECK); } }, 20000);
    });
  }

  // The buyer's page, just after a request: ?new shows a one-time note, and a bookmark of the
  // address shouldn't keep it.
  if (/^\/commission\/s\//.test(location.pathname) && new URLSearchParams(location.search).has("new")) {
    history.replaceState(null, "", location.pathname + location.hash);
  }

  // The buyer's pay form: what a monthly plan comes to, worked out the way the server does it,
  // and the floor checked before Checkout (the server checks it again).
  const pay = document.querySelector("[data-pay]");
  if (pay) {
    const note = pay.querySelector("[data-plan-note]");
    const other = pay.querySelector('input[name="other"]');
    const money = (cents) => "$" + (cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
    const amount = () => {
      const picked = pay.querySelector('input[name="amount"]:checked');
      const typed = picked?.value === "other" ? other.value : picked?.value;
      const match = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.0{1,2})?$/.exec(String(typed ?? "").trim());
      return match ? Number(match[1].replaceAll(",", "")) * 100 : null;
    };
    const update = () => {
      const months = Number(pay.querySelector('input[name="plan"]:checked')?.value);
      const cents = amount();
      if (!months || !cents) { note.textContent = ""; return; }
      const monthly = Math.ceil(cents / months);
      note.textContent = `${months} payments of ${money(monthly)}, once a month (${money(monthly * months)} in all)`;
    };
    const floor = Number(pay.dataset.floor);
    pay.addEventListener("submit", (event) => {
      const months = Number(pay.querySelector('input[name="plan"]:checked')?.value) || 1;
      const cents = amount();
      if (cents === null) { event.preventDefault(); note.textContent = "Type an amount in whole dollars."; return; }
      if (Math.ceil(cents / months) * months < floor) { event.preventDefault(); note.textContent = `The least you can pay is ${money(floor)}.`; }
    });
    other?.addEventListener("focus", () => { pay.querySelector('input[name="amount"][value="other"]').checked = true; update(); });
    pay.addEventListener("input", update);
    pay.addEventListener("change", update);
    update();
  }

  // Photos and videos for a music video (the buyer's page, #photos). A request to the site can't
  // be over 100 MB, so each file goes in pieces the size the server asks for, and the server has
  // them put back together. Three files at a time, one piece at a time each. A piece that fails
  // is tried three more times; a file that still can't go is given up on, so its pieces don't
  // wait on the server.
  const photos = document.querySelector("[data-uploads]");
  if (photos) {
    const base = photos.dataset.uploads;
    const maxBytes = Number(photos.dataset.maxBytes);
    const input = photos.querySelector("[data-upload-input]");
    const sending = photos.querySelector("[data-upload-progress]");
    const status = photos.querySelector("[data-upload-status]");
    const received = photos.querySelector("[data-upload-list]");
    const heading = photos.querySelector("[data-upload-heading]");
    const AT_ONCE = 3;
    const TRIES = 4;
    const queue = [];
    let active = 0;
    let done = 0;
    let failed = 0;
    photos.querySelector("[data-upload-controls]").hidden = false;

    const size = (bytes) => bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB`
      : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
    const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
    // The server said no, and asking again won't change that.
    class Refused extends Error {}
    const failure = (status, result) => {
      const message = result.error || "That didn’t go through.";
      return status >= 400 && status < 500 && status !== 429 ? new Refused(message) : new Error(message);
    };

    async function ask(path, body) {
      let response;
      try {
        response = await fetch(base + path, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify(body ?? {})
        });
      } catch {
        throw new Error("The connection dropped.");
      }
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw failure(response.status, result);
      return result;
    }

    // One piece, reporting how much of it has gone. Resolves to { partNumber, etag }.
    function put(path, piece, progress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", base + path);
        xhr.setRequestHeader("Accept", "application/json");
        xhr.upload.onprogress = (event) => progress(event.loaded);
        xhr.onload = () => {
          let result = {};
          try { result = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
          if (xhr.status >= 200 && xhr.status < 300) resolve(result);
          else reject(failure(xhr.status, result));
        };
        xhr.onerror = () => reject(new Error("The connection dropped."));
        xhr.send(piece);
      });
    }

    async function retry(work) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await work();
        } catch (error) {
          if (error instanceof Refused || attempt >= TRIES) throw error;
          await pause(2000 * attempt * attempt);
        }
      }
    }

    function showReceived(uploads) {
      received.replaceChildren(...uploads.map((file) => {
        const item = document.createElement("li");
        const fine = document.createElement("span");
        fine.className = "commission-fine";
        fine.textContent = size(file.size);
        item.append(`${file.name} `, fine);
        return item;
      }));
      heading.hidden = !uploads.length;
    }

    function tally() {
      const left = active + queue.length;
      if (left) status.textContent = `Sending ${left === 1 ? "1 file" : `${left} files`}. Keep this page open until they’re in.`;
      else if (failed) status.textContent = `${done ? `${done} sent. ` : ""}${failed === 1 ? "One" : failed} didn’t go through: see above.`;
      else if (done) status.textContent = done === 1 ? "Got it. Thank you!" : `Got all ${done}. Thank you!`;
    }

    async function send(file, row) {
      const bar = row.querySelector("progress");
      const note = row.querySelector("[data-note]");
      let id = null;
      try {
        if (!file.size) throw new Refused("That file is empty.");
        if (file.size > maxBytes) throw new Refused(`That’s too big: each file can be up to ${Math.round(maxBytes / 1073741824)} GB.`);
        const started = await retry(() => ask("", { name: file.name, size: file.size }));
        id = started.id;
        const parts = [];
        for (let number = 1; number <= started.parts; number++) {
          const from = (number - 1) * started.partSize;
          const piece = file.slice(from, Math.min(file.size, from + started.partSize));
          parts.push(await retry(() => put(`/${id}/${number}`, piece, (loaded) => { bar.value = from + loaded; })));
        }
        bar.removeAttribute("value");
        note.textContent = "Checking it…";
        const result = await retry(() => ask(`/${id}/complete`, { parts }));
        showReceived(result.uploads);
        row.remove();
        done++;
      } catch (error) {
        failed++;
        bar.remove();
        note.textContent = error.message;
        if (id !== null) ask(`/${id}/abort`).catch(() => {});
      }
    }

    function pump() {
      while (active < AT_ONCE && queue.length) {
        const [file, row] = queue.shift();
        active++;
        send(file, row).finally(() => { active--; pump(); });
      }
      tally();
    }

    input.addEventListener("change", () => {
      if (!active && !queue.length) { done = 0; failed = 0; }
      for (const file of input.files) {
        const row = document.createElement("li");
        const fine = document.createElement("span");
        fine.className = "commission-fine";
        fine.textContent = size(file.size);
        const bar = document.createElement("progress");
        bar.max = file.size || 1;
        bar.value = 0;
        const note = document.createElement("span");
        note.className = "commission-fine";
        note.dataset.note = "";
        row.append(`${file.name} `, fine, bar, note);
        sending.append(row);
        queue.push([file, row]);
      }
      input.value = "";
      pump();
    });
    window.addEventListener("beforeunload", (event) => {
      if (active || queue.length) event.preventDefault();
    });
  }
})();
