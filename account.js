// Digital logbooks -- the account panel and start screen: sign-in by email,
// and what each role does with the central logbook repository
// (supabase/README.md):
//  - everyone: open the logbook library on this device;
//  - owners: My garage (their cars, each with its public link);
//  - scrutineers: issue a logbook from the open logbook, find a logbook,
//    and work the events they're on the staff of (to inspect / inspected);
//  - System admins and technical directors: sanctioning bodies, their
//    scrutineers and licenses, and their events.
// A public link (?logbook=<token>) shows that logbook as its owner allows,
// without signing in.
// Rendered into #accountPanel (added by tools/build-index.js), with its own
// state. The shared app (with CFG.startHidden) keeps the logbook editor
// hidden until this panel shows it, through window.RollcageApp.
(function () {
  const cfg = window.LOGBOOK_SERVER;
  const holder = document.getElementById("accountPanel");
  const app = window.RollcageApp;
  if (!cfg || !holder || !window.supabase) return;
  // A weak connection (an event's paddock) mustn't hang a call for minutes: past the timeout it
  // fails like no connection, and the PassTech Pro site works offline (see Working offline).
  const timedFetch = (url, opts) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), /\/storage\//.test(String(url)) ? 90000 : 20000);
    if (opts && opts.signal) opts.signal.addEventListener("abort", () => ctl.abort());
    return fetch(url, Object.assign({}, opts, { signal: ctl.signal })).finally(() => clearTimeout(timer));
  };
  const sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
    // Implicit flow: the sign-in link works even when the email opens it in
    // another browser than the one that asked for it.
    auth: { flowType: "implicit", persistSession: true, detectSessionInUrl: true },
    global: { fetch: timedFetch },
  });

  const ui = {
    session: null,
    roles: null,          // my_roles(): { email, admin, accreditations, expired }
    garage: [],           // my_garage()
    bodies: [],
    accreditations: [],
    events: [],           // my_events()
    event: null,          // the event open: event_bundle()
    mode: "home",         // the home screen, or a mode: create, library, event, events, bodies (see MODES)
    eventTab: "competitors", // the organizer's open event: "competitors" or "admin"
    body: null,           // Sanctioning bodies: the body open (its id), and its tab
    bodyTab: "scrutineers",
    show: {},             // forms opened by their button: createEvent, addCompetitor, msrImport, addAcc, addBody, addAdmin
    open: { device: true, garage: true, find: false, events: true, admin: true },
    // tab: signin | signup | code (a sign-in code by email) | reset (a password link by email).
    signIn: { tab: "signin", email: "", password: "", first: "", last: "", plan: "free", sent: false, code: "", busy: false },
    // Set after a password link (Supabase's PASSWORD_RECOVERY): the new-password form shows.
    recovery: false,
    // my_account(), and PayPal's settings (api/paypal); null until read.
    account: null, paypal: null,
    message: null,        // { kind: "pass" | "fail", text }
    issued: null,         // the last logbook issued here
    found: null,          // search_logbooks() results
    publicView: null,     // ?logbook= : { token, data }
    stickerView: null,    // ?s= (a scanned tech sticker): { code, data, catalog }
  };
  // Working offline (offline.js; see "Working offline" below): this device's store, and
  //   on: no connection now (working from the offline copy); copies: { eventId: what's downloaded };
  //   queue: changes waiting to sync, in order; codes: { eventId: reserved sticker codes }.
  const Store = window.OfflineStore || null;
  const off = { on: false, copies: {}, queue: [], codes: {}, syncing: false };

  // ---- DOM helpers (text only: nothing from the server is parsed as HTML) --
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (v == null || v === false) return;
      if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "value") node.value = v;
      else if (k === "checked") node.checked = !!v;
      else node.setAttribute(k, v === true ? "" : v);
    });
    (children || []).flat(3).forEach((c) => { if (c != null && c !== false) node.append(c.nodeType ? c : String(c)); });
    return node;
  }
  // extra: buttons shown in the message's own box (e.g. sending the confirmation email again).
  const say = (kind, text, extra) => { ui.message = { kind, text, extra }; render(); };
  const fail = (e) => say("fail", (e && (e.message || e.error_description)) || String(e));
  const field = (label, input) => h("div", { class: "field" }, [h("label", {}, [label]), input]);
  const input = (attrs, onchange) => h("input", Object.assign({ type: "text", oninput: (e) => onchange(e.target.value) }, attrs));
  const dateInput = (value, onchange) => h("input", { type: "date", value, onchange: (e) => onchange(e.target.value) });
  const select = (options, value, onchange) => h("select", { onchange: (e) => onchange(e.target.value) },
    options.map(([v, label]) => h("option", { value: v, selected: v === value }, [label])));
  // A logbook's buttons carry a small icon (data-icon, drawn by account.css
  // before the label: the label's text stays as it is).
  const ICONS = {
    "View the rollcage": "🏎️", "View the event log": "📋", "QR sticker": "qr", "Scan a QR sticker": "qr", "Refresh": "🔄",
    "Refresh on this device": "🔄", "Save to this device": "📥", "Upload changes": "⬆️", "Issue online": "✅",
    "Export to a file": "💾", "Email owner": "✉️", "Delete": "🗑️", "Open": "📂", "Record history": "📜", "Hide record history": "📜",
    "Public view": "🌐", "Open public view": "🌐", "Copy public link": "🔗", "Privacy and public link": "🔒",
    "Import a file": "📂", "Check for updates": "🔄",
  };
  const btn = (label, onclick, cls) => h("button", { type: "button", class: "btn " + (cls || ""), onclick, "data-icon": ICONS[label] }, [label]);
  const actions = (...children) => h("div", { class: "account-actions" }, children);
  const desc = (...children) => h("p", { class: "element-desc" }, children);
  function section(key, title, body) {
    const open = ui.open[key];
    return h("div", { class: "account-section" }, [
      h("button", { type: "button", class: "account-section-head", "aria-expanded": String(open), onclick: () => { ui.open[key] = !open; render(); } }, [(open ? "▾ " : "▸ ") + title]),
      open ? h("div", { class: "account-section-body" }, body) : null,
    ]);
  }
  const roleLabel = (a) => a.bodyName + (a.role === "technical_director" ? " technical director" : " scrutineer");
  const fmtDate = (d) => (d ? new Date(d + (String(d).length === 10 ? "T12:00:00" : "")).toLocaleDateString() : "");
  const isoDay = (offsetDays, from) => new Date((from ? Date.parse(from + "T12:00:00") : Date.now()) + offsetDays * 864e5).toISOString().slice(0, 10);
  const carLine = (x) => [x.year, x.make, x.model].filter(Boolean).join(" ");
  // A logbook's heading, the same on this device and online: the car (year
  // make model), then the cage's own name when it says something else.
  const carTitle = (car, name) => {
    const line = carLine(car);
    return line ? (name && name !== line ? line + " -- “" + name + "”" : line) : name || "Unnamed logbook";
  };
  const bodyCode = (id) => (id || "").toUpperCase();
  const bodyName = (id) => (ui.bodies.find((b) => b.id === id) || {}).name || (id || "").toUpperCase();
  // Logbook endorsements (supabase/migrations/20261214000000_endorsements.sql): a car has one
  // logbook, endorsed by each body that accepts it, on one of three levels of evidence.
  const LEVELS = [["paper", "Paper copy"], ["documented", "Documented"], ["verified", "Verified"]];
  const LEVEL_NAME = { paper: "Paper copy", documented: "Documented", verified: "Verified" };
  const LEVEL_HELP = {
    paper: "copies of the paper logbook's pages and a few cage photos: tube sizes and distances as the paper says, unchecked",
    documented: "a photo of every element, checked against the cage's design: the car not seen in person",
    verified: "the car inspected in person",
  };
  const levelRank = (l) => ({ paper: 1, documented: 2, verified: 3 })[l] || 0;
  // The least evidence a body endorses a logbook on (its technical director sets it).
  const minLevel = (body) => (ui.bodies.find((b) => b.id === body) || {}).logbook_min_level || "paper";
  const levelsFor = (body) => LEVELS.filter(([k]) => levelRank(k) >= levelRank(minLevel(body)));
  // What a scrutineer can check in person, element by element (add_verification).
  const CHECKS = [["diameter", "Tube diameter"], ["wall", "Wall thickness"], ["distances", "Distances"], ["welds", "Welds"], ["mounts", "Mounting plates"], ["padding", "Padding"]];
  const CHECK_NAME = Object.fromEntries(CHECKS);
  const activeEndorsements = (list) => (list || []).filter((e) => e.status !== "withdrawn");
  const endorsementText = (list) => {
    const a = activeEndorsements(list);
    return a.length ? "Endorsed by " + a.map((e) => bodyName(e.body) + (e.number ? " " + e.number : "") + " (" + (LEVEL_NAME[e.level] || e.level).toLowerCase() + ")").join(", ") : "Not endorsed";
  };

  // ---- Server calls ----------------------------------------------------
  async function rpc(fn, args) {
    const { data, error } = await sb.rpc(fn, args || {});
    if (error) throw error;
    return data;
  }
  async function loadAll() {
    try {
      ui.roles = await rpc("my_roles");
      ui.garage = await rpc("my_garage");
      loadAccount();
      await refreshHeads();
      const b = await sb.from("bodies").select("*").order("name");
      if (b.error) throw b.error;
      ui.bodies = b.data;
      // Each body's disciplines (none: the body works as one).
      const d = await sb.from("body_disciplines").select("*").order("position");
      ui.disciplines = d.error ? [] : d.data;
      if (isStaff()) {
        const a = await sb.from("accreditations").select("*").order("name");
        if (a.error) throw a.error;
        ui.accreditations = a.data;
        ui.events = await rpc("my_events");
        // Tech sheet templates: the automatic ones (from the rulesets) and every body's own.
        const tt = await sb.from("tech_sheet_templates").select("*").order("title");
        ui.techTemplates = tt.error ? [] : tt.data;
        if (ui.event) await openEvent(ui.event.event.id, true);
      }
      off.on = false;
      saveSnapshot();
      loadOfflineState().then(syncQueue);
    } catch (e) {
      // No connection: what this device kept from the last time online.
      if (isNetworkError(e) && await loadSnapshot(me())) {
        off.on = true;
        await loadOfflineState();
        if (ui.event) await openEvent(ui.event.event.id, true);
      } else fail(e);
    }
    render();
  }
  const isStaff = () => ui.roles && (ui.roles.admin || ui.roles.accreditations.length > 0);
  const isOrganizer = (body) => ui.roles && (ui.roles.admin || ui.roles.accreditations.some((a) => a.body === body && a.role === "technical_director"));
  const organizerBodies = () => ui.bodies.filter((b) => isOrganizer(b.id) && !b.disabled_at && !b.deleted_at);
  // ---- Permissions (supabase/migrations/20261025000100_scrutineer_permissions.sql) ----
  // A technical director holds them all; a scrutineer, the five work ones unless their
  // accreditation lists its own. my_roles() gives each of the caller's accreditations its permissions.
  const PERMISSIONS = [
    ["add_scrutineers", "Add scrutineers"], ["renew_licenses", "Renew licenses / disable"], ["edit_permissions", "Edit permissions"],
    ["delete_scrutineers", "Delete scrutineers"], ["issue_annual_stickers", "Issue annual gear stickers"],
    // (supabase/migrations/20261110000000_annual_car_permission.sql: its own training -- not a standard one.)
    ["issue_annual_car_stickers", "Issue annual car stickers"], ["void_stickers", "Void stickers"],
    ["sign_off_tech_sheets", "Sign off tech sheets"], ["issue_logbooks", "Issue logbooks"], ["add_logbook_entries", "Add logbook entries"],
    // (supabase/migrations/20261219000000_edit_tech_sheets_permission.sql: not a standard one either.)
    ["edit_tech_sheets", "Add and edit tech sheets"],
  ];
  const ALL_PERMISSIONS = PERMISSIONS.map(([p]) => p);
  const DEFAULT_SCRUTINEER = ["issue_annual_stickers", "void_stickers", "sign_off_tech_sheets", "issue_logbooks", "add_logbook_entries"];
  const MANAGE = ["add_scrutineers", "renew_licenses", "edit_permissions", "delete_scrutineers"];
  // ---- Disciplines (supabase/migrations/20261026000000_disciplines.sql) ----
  // A body's disciplines (SCCNH: Autocross, Gravel Trials...): its events, scrutineers and annual
  // stickers can be one discipline's. An accreditation's discipline null: all of the body's.
  const disciplinesOf = (body) => (ui.disciplines || []).filter((d) => d.body_id === body && !d.archived_at);
  const disciplineName = (body, id) => (id ? ((ui.disciplines || []).find((d) => d.body_id === body && d.id === id) || {}).name || id : "");
  // The caller's permissions with a body: in any of its disciplines (myPermissions), or in one
  // discipline -- its accreditations and the all-disciplines one; for null, the all-disciplines
  // ones only (myPermissionsIn). Every one for a System admin -- like the server.
  const union = (accs) => [...new Set(accs.flatMap((a) => a.permissions || []))];
  const myAccs = (body) => (ui.roles ? ui.roles.accreditations.filter((a) => a.body === body) : []);
  const myPermissions = (body) => (ui.roles && ui.roles.admin ? ALL_PERMISSIONS : union(myAccs(body)));
  const myPermissionsIn = (body, disc) => (ui.roles && ui.roles.admin ? ALL_PERMISSIONS : union(myAccs(body).filter((a) => !a.discipline || (disc && a.discipline === disc))));
  const can = (body, perm) => myPermissions(body).includes(perm);
  const canIn = (body, disc, perm) => myPermissionsIn(body, disc || null).includes(perm);
  const canAnywhere = (perm) => !!ui.roles && (ui.roles.admin || ui.roles.accreditations.some((a) => (a.permissions || []).includes(perm)));
  // The accreditation the caller signs with for a body's discipline: that discipline's, else the
  // all-disciplines one (else any of theirs -- e.g. working another body's event).
  const signerFor = (body, disc) => {
    const mine = myAccs(body);
    return mine.find((a) => disc && a.discipline === disc) || mine.find((a) => !a.discipline) || (disc ? null : mine[0]) || (ui.roles ? ui.roles.accreditations[0] : null);
  };
  // An accreditation row's permissions (the accreditations table: role, permissions).
  const accPermissions = (a) => (a.role === "technical_director" ? ALL_PERMISSIONS : a.permissions || DEFAULT_SCRUTINEER);
  // Whether the caller may change this accreditation: an admin, or someone holding every permission
  // it holds in its discipline -- never a technical director's, nor their own (the server checks the same).
  const canChange = (a) => ui.roles.admin || (a.role !== "technical_director" && a.email !== ui.roles.email && accPermissions(a).every((p) => canIn(a.body_id, a.discipline, p)));

  // ---- Sign-in ---------------------------------------------------------
  // With an email and a password (an account made before passwords, or a forgotten password:
  // "Forgot your password?" emails a link to set one).
  // Creating an account takes a first and last name and the plan wanted (save_my_profile, once
  // signed in); Supabase emails a link to confirm the address first.
  const PLAN_NAME = { free: "Free", pro_user: "Pro user", fabricator_pro: "Fabricator Pro", organization: "Club Pro" };
  const PLAN_PRICE = { pro_user: "$9.99 a year", fabricator_pro: "$29.99 a year", organization: "$99.99 a year" };
  const PLAN_TEXT = {
    free: "PassTech as it is today, with your gear on your devices. No end date.",
    pro_user: "The advanced AI vision model for tag recognition, and your gear, tech sheets and rollcage library synced to the cloud, on any device.",
    fabricator_pro: "Everything in Pro user, plus the advanced AI vision model for roll cage photos in the Rollcage tool, your listing as a fabricator, design reviews in the Rollcage tool and online support.",
    organization: "Club support (your rulebook in PassTech, kept current), unlimited scrutineers, online tech sheets, unlimited annual stickers and digital logbooks -- and every Pro feature for your technical directors and scrutineers.",
  };
  // The plans side by side (sign-up's landing page): what each includes, its price, and a button
  // to pick it. picked: the plan id; onPick(id).
  const PLAN_ORDER = ["free", "pro_user", "fabricator_pro", "organization"];
  // By tool: PassTech, then the Rollcage tool, then the club's own features. Club Pro gives its
  // technical directors and scrutineers every feature marked for it.
  const PLAN_ROWS = [
    ["PassTech"],
    ["PassTech as today: rulebook checks, My gear, tag scanning, buyer and scrutineer modes", ["✓", "✓", "✓", "✓"]],
    ["Advanced AI vision model for tag recognition", ["", "✓", "✓", "✓"]],
    ["My gear and tech sheets synced to the cloud, on any device", ["", "✓", "✓", "✓"]],
    ["Rollcage tool"],
    ["Rollcage tool design and load test simulations", ["✓", "✓", "✓", "✓"]],
    ["Rollcage library synced to the cloud, on any device", ["", "✓", "✓", "✓"]],
    ["Custom load test simulations synced to the cloud", ["", "", "✓", "✓"]],
    ["Advanced AI vision model for roll cage photos (bars, gussets...)", ["", "", "✓", "✓"]],
    ["Design reviews", ["", "", "✓", "✓"]],
    ["Online support for the Rollcage tool", ["", "", "✓", "✓"]],
    ["Listed as a fabricator in PassTech and PassTech Pro", ["", "", "✓", ""]],
    ["Club"],
    ["Club support: the club's rulebook in PassTech, kept current (up to 6 updates a year)", ["", "", "", "✓"]],
    ["Unlimited number of scrutineers", ["", "", "", "✓"]],
    ["Scrutineer and fabricator directory: the club's scrutineers and the fabricators it endorses", ["", "", "", "✓"]],
    ["Online tech sheets", ["", "", "", "✓"]],
    ["Unlimited annual tech stickers", ["", "", "", "✓"]],
    ["Digital logbooks", ["", "", "", "✓"]],
  ];
  function renderPlanTable(picked, onPick) {
    const cls = (k) => (k === picked ? "picked" : null);
    return h("div", { class: "account-plan-table-wrap" }, [h("table", { class: "account-plan-table" }, [
      h("thead", {}, [h("tr", {}, [h("th", {}, []), ...PLAN_ORDER.map((k) => h("th", { class: cls(k) }, [
        PLAN_NAME[k], k === "organization" ? h("div", { class: "element-desc" }, ["for clubs: everything for its technical directors and scrutineers"]) : null]))])]),
      h("tbody", {}, [
        ...PLAN_ROWS.map(([what, marks]) => marks
          ? h("tr", {}, [h("td", {}, [what]), ...marks.map((m, i) => h("td", { class: cls(PLAN_ORDER[i]) }, [m]))])
          : h("tr", { class: "account-plan-group" }, [h("td", { colspan: "5" }, [what])])),
        h("tr", { class: "account-plan-price" }, [h("td", {}, ["Price"]), ...PLAN_ORDER.map((k) => h("td", { class: cls(k) }, [k === "free" ? "Free" : PLAN_PRICE[k]]))]),
        h("tr", {}, [h("td", {}, []), ...PLAN_ORDER.map((k) => h("td", { class: cls(k) }, [
          h("button", { type: "button", class: "btn small" + (k === picked ? "" : " secondary"), onclick: () => onPick(k) }, [k === picked ? "✓ Chosen" : "Choose"])]))]),
      ]),
    ])]);
  }
  // Logbook credits are sold one at a time or in a bundle of 10 (the server's list wins).
  const CREDIT_PACKS = { 1: 15, 10: 100 };
  const authRedirect = () => location.origin + location.pathname;
  async function passwordSignIn() {
    const f = ui.signIn, email = f.email.trim();
    if (!email.includes("@") || !f.password) return say("fail", "Enter your email and your password.");
    f.busy = true; render();
    const { error } = await sb.auth.signInWithPassword({ email, password: f.password });
    f.busy = false;
    if (error) {
      // Not confirmed yet: the screen offers to send the confirmation email again.
      f.unconfirmed = /not confirmed/i.test(error.message);
      render();
      return say("fail", /invalid login/i.test(error.message)
        ? "Wrong email or password. No password yet (an account made with sign-in links)? Use \u201cForgot your password?\u201d to set one."
        : f.unconfirmed ? "Confirm your email address first, with the code (or link) we emailed you when you created the account." : error.message,
        f.unconfirmed ? () => [
          h("button", { type: "button", class: "btn small", disabled: f.busy, onclick: () => resendEmail("confirm") }, ["Send the confirmation email again"]),
          h("button", { type: "button", class: "btn small secondary", onclick: () => { f.sent = "confirm"; ui.message = null; render(); } }, ["I have the code"]),
        ] : null);
    }
    f.unconfirmed = false;
    f.password = "";
  }
  async function signUp() {
    const f = ui.signIn, email = f.email.trim();
    if (!f.first.trim() || !f.last.trim()) return say("fail", "Enter your first and last name.");
    if (!email.includes("@")) return say("fail", "Enter your email address.");
    if (f.password.length < 8) return say("fail", "Choose a password of at least 8 characters.");
    f.busy = true; render();
    const { data, error } = await sb.auth.signUp({ email, password: f.password,
      options: { emailRedirectTo: authRedirect(), data: { first_name: f.first.trim(), last_name: f.last.trim(), plan: f.plan } } });
    f.busy = false;
    if (error) { render(); return say("fail", /registered|exists/i.test(error.message) ? "There's already an account with this email: sign in instead (or use \u201cForgot your password?\u201d)." : error.message); }
    f.password = "";
    // Confirmations on (Supabase's default): no session until the emailed link is opened.
    if (!data.session) { f.sent = "confirm"; render(); }
  }
  async function sendPasswordLink() {
    const f = ui.signIn, email = f.email.trim();
    if (!email.includes("@")) return say("fail", "Enter your email address.");
    f.busy = true; render();
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: authRedirect() });
    f.busy = false;
    if (error) { render(); return fail(error); }
    f.sent = "reset"; ui.message = null; render();
  }
  // Sends the confirmation (or password) email again -- lost, or from a wrong template -- and shows
  // where to type its code.
  async function resendEmail(kind) {
    const f = ui.signIn, email = f.email.trim();
    if (!email.includes("@")) return say("fail", "Enter your email address.");
    f.busy = true; render();
    const { error } = kind === "reset"
      ? await sb.auth.resetPasswordForEmail(email, { redirectTo: authRedirect() })
      : await sb.auth.resend({ type: "signup", email, options: { emailRedirectTo: authRedirect() } });
    f.busy = false;
    if (error) { render(); return say("fail", /rate|seconds/i.test(error.message) ? "Please wait a minute before asking for another email." : error.message); }
    f.sent = kind === "reset" ? "reset" : "confirm"; f.unconfirmed = false;
    say("pass", "Sent again to " + email + ": check your inbox (and spam folder).");
  }
  // The code from a sign-up confirmation (type "signup") or a password reset ("recovery") email:
  // signs in; after a reset, the new-password form shows.
  async function verifyEmailCode(type) {
    const f = ui.signIn, token = (f.code || "").replace(/\s+/g, "");
    if (!/^\d{6,10}$/.test(token)) return say("fail", "Type the code from the email (digits only).");
    f.busy = true; render();
    const { error } = await sb.auth.verifyOtp({ email: f.email.trim(), token, type });
    f.busy = false;
    if (error) { render(); return say("fail", /expired|invalid/i.test(error.message) ? "That code is wrong or has expired: check the latest email, or start again." : error.message); }
    f.code = ""; f.sent = false; f.tab = "signin";
    if (type === "recovery") ui.recovery = true;
    ui.message = null; render();
  }
  async function setNewPassword(pw, again) {
    if (pw.length < 8) return say("fail", "Choose a password of at least 8 characters.");
    if (pw !== again) return say("fail", "The two passwords differ.");
    const { error } = await sb.auth.updateUser({ password: pw });
    if (error) return fail(error);
    ui.recovery = false; passwordForm.pw = ""; passwordForm.again = "";
    say("pass", "Password set: sign in with it from now on.");
  }
  const passwordForm = { pw: "", again: "" };
  function renderSetPassword(title, onCancel) {
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, [title]),
      h("div", { class: "field-row" }, [
        field("New password (8 characters or more)", input({ type: "password", value: passwordForm.pw, autocomplete: "new-password" }, (v) => { passwordForm.pw = v; })),
        field("Again", input({ type: "password", value: passwordForm.again, autocomplete: "new-password", onkeydown: (e) => { if (e.key === "Enter") setNewPassword(passwordForm.pw, passwordForm.again); } }, (v) => { passwordForm.again = v; })),
      ]),
      actions(btn("Save the password", () => setNewPassword(passwordForm.pw, passwordForm.again)), onCancel ? btn("Cancel", onCancel, "secondary") : null),
    ]);
  }
  function renderSignIn() {
    const f = ui.signIn;
    const tab = (t) => () => { f.tab = t; f.sent = false; ui.message = null; render(); };
    const emailField = (enter) => field("Email", input({ value: f.email, inputmode: "email", autocomplete: "email", placeholder: "you@example.com", onkeydown: (e) => { if (e.key === "Enter") enter(); } }, (v) => { f.email = v; }));
    // The email holds a link and/or a code (depending on Supabase's email template): either works.
    const codeEntry = (type, label) => [
      h("div", { class: "field-row" }, [field("Code from the email", input({ value: f.code, inputmode: "numeric", autocomplete: "one-time-code", placeholder: "12345678",
        onkeydown: (e) => { if (e.key === "Enter") verifyEmailCode(type); } }, (v) => { f.code = v; }))]),
      actions(h("button", { type: "button", class: "btn", disabled: f.busy, onclick: () => verifyEmailCode(type) }, [f.busy ? "Checking…" : label]), btn("Back to sign in", tab("signin"), "secondary")),
      desc("No email? Check your spam folder, or ", h("button", { type: "button", class: "btn-link", disabled: f.busy, onclick: () => resendEmail(type === "recovery" ? "reset" : "confirm") }, ["send it again"]), "."),
    ];
    if (f.sent === "confirm") {
      return [h("p", {}, ["Almost done: we emailed ", h("strong", {}, [f.email]), " to confirm the address. Type the code it contains (or open its link on this device):"]),
        codeEntry("signup", "Confirm my account")];
    }
    if (f.sent === "reset") {
      return [h("p", {}, ["We emailed ", h("strong", {}, [f.email]), ". Type the code it contains (or open its link on this device), then choose your password:"]),
        codeEntry("recovery", "Continue")];
    }
    const tabs = h("div", { class: "account-tabs" }, [["signin", "Sign in"], ["signup", "Create an account"]].map(([t, label]) =>
      h("button", { type: "button", class: "account-tab" + (f.tab === t || (t === "signin" && f.tab !== "signup") ? " on" : ""), onclick: tab(t) }, [label])));
    if (f.tab === "signup") {
      return [tabs,
        desc("One account for PassTech, PassTech Pro, the Rollcage tool and your car's logbook. Pick a plan -- you can change it later under My account."),
        renderPlanTable(f.plan, (k) => { f.plan = k; render(); }),
        h("div", { class: "account-card-subtitle" }, ["Your details"]),
        h("div", { class: "field-row" }, [
          field("First name", input({ value: f.first, autocomplete: "given-name" }, (v) => { f.first = v; })),
          field("Last name", input({ value: f.last, autocomplete: "family-name" }, (v) => { f.last = v; })),
        ]),
        h("div", { class: "field-row" }, [
          emailField(signUp),
          field("Password (8 characters or more)", input({ type: "password", value: f.password, autocomplete: "new-password" }, (v) => { f.password = v; })),
        ]),
        desc(f.plan === "free" ? "Free: nothing to pay, no end date."
          : f.plan === "organization" ? "Club Pro is your club's plan: your account starts on Free, and Frog Racing sets your club up with you (info@frogracing.us). Its technical directors and scrutineers then get every Pro feature."
          : "Next: confirm your email with the code we send, then pay for " + PLAN_NAME[f.plan] + " (" + PLAN_PRICE[f.plan] + ") with PayPal, right away."),
        actions(h("button", { type: "button", class: "btn", disabled: f.busy, onclick: signUp }, [f.busy ? "Creating…" : "Create my account"])),
        desc("Scrutineers: create your account with the email your technical director accredited."),
      ];
    }
    if (f.tab === "reset") {
      return [tabs,
        desc("We'll email you a link to choose a new password -- also the way to set one for an account made with sign-in links."),
        h("div", { class: "field-row" }, [emailField(sendPasswordLink)]),
        actions(h("button", { type: "button", class: "btn", disabled: f.busy, onclick: sendPasswordLink }, [f.busy ? "Sending…" : "Email me a link"]), btn("Back", tab("signin"), "secondary")),
      ];
    }
    return [tabs,
      h("div", { class: "field-row" }, [
        emailField(passwordSignIn),
        field("Password", input({ type: "password", value: f.password, autocomplete: "current-password", onkeydown: (e) => { if (e.key === "Enter") passwordSignIn(); } }, (v) => { f.password = v; })),
      ]),
      actions(
        h("button", { type: "button", class: "btn", disabled: f.busy, onclick: passwordSignIn }, [f.busy ? "Signing in…" : "Sign in"]),
        h("button", { type: "button", class: "btn-link", onclick: tab("reset") }, ["Forgot your password?"]),
      ),

      desc("No account yet? ", h("button", { type: "button", class: "btn-link", onclick: tab("signup") }, ["Create one"]), " -- Free, or a Pro plan."),
    ];
  }

  // ---- Logbooks on this device ------------------------------------------
  function renderDevice() {
    if (!app) return null;
    const shown = app.workspaceShown();
    return h("div", { class: "account-device" }, [
      h("span", { class: "element-desc" }, [shown ? "Logbook open below." : "Logbooks saved on this device:"]),
      btn("Open the logbook library", () => app.openLibrary(), "small secondary"),
      shown ? btn("Hide the logbook", () => app.hideWorkspace(), "small secondary") : null,
    ]);
  }

  // ---- Sync: the library on this device vs the online one ------------------
  // A local logbook linked to its online copy carries vehicle.server:
  // { id, digitalNumber, lastSeq (the last record it has), fingerprint (of
  // its cage answers and photos as last synced), syncedAt, status,
  // issuingBody }. Refreshing replaces the cage and its photos with the
  // online ones and adds the online event records to its events; a
  // scrutineer uploads local changes as a signed amendment.
  // Photos: the online ones are named by their SHA-256 (see the photos
  // migration); a local picture that's online keeps it as sha256 (and its
  // parts snapshot's as screenshotSha256).
  ui.heads = {};          // logbook id -> { lastSeq, status } (logbook_heads)
  ui.deviceSearch = "";
  ui.busy = null;         // a long sync running: its progress text
  const PHOTO_BUCKET = "logbook-photos";
  function stable(v) {
    if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
    if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
    return JSON.stringify(v === undefined ? null : v);
  }
  // FNV-1a over the canonical JSON: equal content, equal fingerprint.
  function fingerprint(value) {
    let x = 0x811c9dc5;
    const s = stable(value || {});
    for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; }
    return x.toString(16).padStart(8, "0");
  }
  // What a sync compares: the cage answers and the photos (a photo not
  // online yet counts by its local id).
  function syncKey(s) {
    return {
      answers: s.answers || {},
      pictures: (s.pictures || []).map((p) => [p.sha256 || "local:" + p.id, p.category || "", p.elements || []]),
      vehicle: ["front", "rear"].map((slot) => { const v = (s.vehiclePhotos || {})[slot]; return v ? v.sha256 || "local:" + v.id : null; }),
      paper: (s.paperLogbookPhotos || []).map((p) => p.sha256 || "local:" + p.id),
    };
  }
  const lastSeq = (full) => full.records.reduce((m, r) => Math.max(m, r.seq), 0);
  // The latest record carrying a field (the cage, the photos...).
  const latestWith = (records, key) => (records.slice().reverse().find((r) => r.body && r.body[key]) || {}).body || null;
  // The cage as the online logbook has it now: its latest issue or amendment record's.
  const serverCage = (records) => (latestWith(records, "cage") || {}).cage || {};

  // ---- Photos up and down ----
  const uploaded = new Set(); // hashes already sent this session
  async function sha256Hex(blob) {
    const buf = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  const dataUrlToBlob = (url) => fetch(url).then((r) => r.blob());
  const blobToDataUrl = (blob) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob); });
  // known: the hash it had when last uploaded (no upload if it's the same).
  async function uploadDataUrl(dataUrl, known) {
    const blob = await dataUrlToBlob(dataUrl);
    const sha = await sha256Hex(blob);
    if (sha !== known && !uploaded.has(sha)) {
      const { error } = await sb.storage.from(PHOTO_BUCKET).upload(sha, blob, { contentType: blob.type || "image/jpeg", upsert: false });
      // Already there (the same photo, uploaded before): fine.
      if (error && !/exist|duplicate/i.test(error.message || "") && String(error.statusCode) !== "409") throw error;
      uploaded.add(sha);
    }
    return sha;
  }
  async function downloadDataUrl(sha) {
    const { data, error } = await sb.storage.from(PHOTO_BUCKET).download(sha);
    if (error) throw error;
    return blobToDataUrl(data);
  }
  // Uploads a saved logbook's photos (those not online yet). Returns what
  // a record lists -- { pictures, vehiclePhotos } -- and shaById (a photo's
  // id -> its hash; "<id>:shot" for its parts snapshot) to keep locally.
  async function uploadPhotos(s) {
    const shaById = {}, pictures = [], vehiclePhotos = {}, paperPages = [];
    const slots = ["front", "rear"].filter((slot) => (s.vehiclePhotos || {})[slot]);
    const total = (s.pictures || []).length + slots.length + (s.paperLogbookPhotos || []).length;
    let n = 0;
    const step = () => { ui.busy = "Uploading photos: " + (++n) + " of " + total + "…"; render(); };
    for (const p of s.pictures || []) {
      step();
      const rec = await app.getPhoto(p.id);
      if (!rec || !rec.photo) continue;
      const sha = p.sha256 || await uploadDataUrl(rec.photo);
      // (The parts snapshot is redrawn when the tags change: hashed again.)
      const shot = p.hasScreenshot && rec.screenshot ? await uploadDataUrl(rec.screenshot, p.screenshotSha256) : null;
      shaById[p.id] = sha;
      if (shot) shaById[p.id + ":shot"] = shot;
      pictures.push(Object.assign({ sha256: sha, category: p.category || "overview", elements: p.elements || [] }, shot ? { screenshotSha256: shot } : {}));
    }
    for (const slot of slots) {
      step();
      const v = s.vehiclePhotos[slot];
      const rec = await app.getPhoto(v.id);
      if (!rec || !rec.photo) continue;
      const sha = v.sha256 || await uploadDataUrl(rec.photo);
      shaById[v.id] = sha;
      vehiclePhotos[slot] = { sha256: sha };
    }
    // The paper logbook's pages.
    for (const p of s.paperLogbookPhotos || []) {
      step();
      const rec = await app.getPhoto(p.id);
      if (!rec || !rec.photo) continue;
      const sha = p.sha256 || await uploadDataUrl(rec.photo);
      shaById[p.id] = sha;
      paperPages.push({ sha256: sha });
    }
    ui.busy = null;
    return { pictures, vehiclePhotos, paperPages, shaById };
  }
  // A saved logbook with its photos' hashes, once uploaded (so a refresh
  // from the server reuses them instead of downloading them again).
  function withShas(s, shaById) {
    const stamp = (p) => p && shaById[p.id] ? Object.assign({}, p, { sha256: shaById[p.id] }, shaById[p.id + ":shot"] ? { screenshotSha256: shaById[p.id + ":shot"] } : {}) : p;
    const vp = s.vehiclePhotos || {};
    return Object.assign({}, s, { pictures: (s.pictures || []).map(stamp), vehiclePhotos: { front: stamp(vp.front) || null, rear: stamp(vp.rear) || null },
      paperLogbookPhotos: (s.paperLogbookPhotos || []).map(stamp) });
  }
  // The online photos as local ones: a photo already on this device (same
  // hash) is reused, the others are downloaded into it.
  async function photosToLocal(full, existing, added) {
    const put = async (record) => { const id = await app.putPhoto(record); if (added) added.push(id); return id; };
    const known = new Map();
    (existing && existing.pictures || []).forEach((p) => { if (p.sha256) known.set(p.sha256, p); });
    const vpKnown = new Map();
    ["front", "rear"].forEach((slot) => { const v = existing && existing.vehiclePhotos && existing.vehiclePhotos[slot]; if (v && v.sha256) vpKnown.set(v.sha256, v); });
    const withPictures = latestWith(full.records, "pictures");
    const withVehicle = latestWith(full.records, "vehiclePhotos");
    // A logbook issued without photos keeps the ones on this device.
    let pictures = existing ? existing.pictures || [] : [];
    let vehiclePhotos = existing ? existing.vehiclePhotos || { front: null, rear: null } : { front: null, rear: null };
    const wanted = (withPictures ? withPictures.pictures.length : 0) + (withVehicle ? Object.values(withVehicle.vehiclePhotos).filter(Boolean).length : 0);
    let n = 0;
    const step = () => { ui.busy = "Downloading photos: " + (++n) + " of " + wanted + "…"; render(); };
    if (withPictures) {
      pictures = [];
      for (const sp of withPictures.pictures) {
        step();
        const have = known.get(sp.sha256);
        if (have) { pictures.push(Object.assign({}, have, { category: sp.category, elements: sp.elements || [] })); continue; }
        const photo = await downloadDataUrl(sp.sha256);
        const screenshot = sp.screenshotSha256 ? await downloadDataUrl(sp.screenshotSha256).catch(() => null) : null;
        const id = await put({ photo, screenshot });
        pictures.push(Object.assign({ id, sha256: sp.sha256, category: sp.category, elements: sp.elements || [], aiSuggestions: [], hasScreenshot: !!screenshot },
          sp.screenshotSha256 && screenshot ? { screenshotSha256: sp.screenshotSha256 } : {}));
      }
    }
    if (withVehicle) {
      vehiclePhotos = { front: null, rear: null };
      for (const slot of ["front", "rear"]) {
        const sv = withVehicle.vehiclePhotos[slot];
        if (!sv || !sv.sha256) continue;
        step();
        const have = vpKnown.get(sv.sha256);
        vehiclePhotos[slot] = have || { id: await put({ photo: await downloadDataUrl(sv.sha256) }), sha256: sv.sha256 };
      }
    }
    // The paper logbook's pages.
    const withPaper = latestWith(full.records, "paperPages");
    let paperLogbookPhotos = existing ? existing.paperLogbookPhotos || [] : [];
    if (withPaper) {
      const paperKnown = new Map(paperLogbookPhotos.filter((p) => p.sha256).map((p) => [p.sha256, p]));
      paperLogbookPhotos = [];
      for (const sp of withPaper.paperPages) {
        if (!sp || !sp.sha256) continue;
        ui.busy = "Downloading the paper logbook pages…"; render();
        paperLogbookPhotos.push(paperKnown.get(sp.sha256) || { id: await put({ photo: await downloadDataUrl(sp.sha256) }), sha256: sp.sha256 });
      }
    }
    ui.busy = null;
    return { pictures, vehiclePhotos, paperLogbookPhotos };
  }

  async function toLocal(full, existing, added) {
    const lb = full.logbook;
    const cage = serverCage(full.records);
    const answers = Object.assign({}, cage.answers || {});
    const bodyNumber = full.bodyNumbers[lb.issuing_body];
    if (bodyNumber && !(answers.vehicle_logbook_number && answers.vehicle_logbook_number.value)) answers.vehicle_logbook_number = { value: bodyNumber, note: "", photos: [], extra: {} };
    const serverEvents = full.records.filter((r) => ["inspection", "post_event", "dnf"].includes(r.kind)).map((r) => ({
      id: "srv_" + r.id, name: r.eventName || "Event", date: String(r.eventStartsOn || r.createdAt).slice(0, 10), driver: (r.body && r.body.driver) || "",
      techResult: r.kind === "dnf" ? "" : r.body && r.body.result === "pass" ? "pass" : r.body && r.body.result === "fail" ? "fail" : "",
      techNotes: (r.body && r.body.notes) || "", scrutineerName: r.authorName || r.authorEmail, scrutineerLicense: r.license || "",
      chiefName: "", chiefLicense: "", damage: null, fromServer: true,
      notes: r.kind === "dnf" ? "DNF" + (r.body && r.body.reason ? ": " + r.body.reason : "") : r.kind === "post_event" ? "Post-event inspection" : "",
    }));
    // An existing logbook's past events, from its issue record (transcribed
    // from the paper logbook when it was issued).
    const issueRec = full.records.find((r) => r.kind === "issue");
    const issueBody = (issueRec && issueRec.body) || {};
    const pastEvents = (issueBody.pastEvents || []).map((e, i) => Object.assign({}, e, { id: "srv_" + issueRec.id + "_" + i, fromServer: true }));
    const uploadedIds = new Set((issueBody.pastEvents || []).map((e) => e.localId));
    const keptEvents = existing ? (existing.events || []).filter((e) => !String(e.id).startsWith("srv_") && !uploadedIds.has(e.id)) : [];
    const name = (existing && existing.vehicle && existing.vehicle.name) || lb.car_name || [lb.year, lb.make, lb.model].filter(Boolean).join(" ") || lb.digital_number;
    const { pictures, vehiclePhotos, paperLogbookPhotos } = await photosToLocal(full, existing, added);
    const ex = issueBody.existingLogbook;
    const local = {
      sessionId: existing ? existing.sessionId : "srv_" + lb.id,
      vehicle: Object.assign({}, existing && existing.vehicle, {
        name, org: cage.org || lb.issuing_body || "none",
        // An existing logbook keeps its original issue date.
        logbookDate: (ex && ex.originalIssueDate) || String(lb.issued_at).slice(0, 10),
        logbookPath: ex ? "existing" : "new_construction",
      }),
      pathId: cage.pathId || "new_construction",
      answers,
      pictures,
      homologationPhotos: existing ? existing.homologationPhotos || [] : [],
      paperLogbookPhotos,
      vehiclePhotos,
      events: pastEvents.concat(keptEvents, serverEvents),
    };
    local.vehicle.server = { id: lb.id, digitalNumber: lb.digital_number, lastSeq: lastSeq(full), fingerprint: fingerprint(syncKey(local)), syncedAt: new Date().toISOString(), status: lb.status, issuingBody: lb.issuing_body,
      // For its card in the library (the same as a search result's).
      issuedAt: lb.issued_at, issuedBy: (issueRec && issueRec.authorName) || lb.issued_by, hasVin: lb.has_vin !== false, ownerEmail: lb.owner_email,
      publicToken: lb.public_token || null, publicEnabled: !!lb.public_enabled,
      endorsements: full.endorsements || [],
      verifications: full.records.filter((r) => r.kind === "verification").map((r) => ({ at: r.createdAt, by: r.authorName || r.authorEmail, items: (r.body && r.body.items) || [], note: (r.body && r.body.note) || "" })) };
    return local;
  }
  const localFor = (id) => app.listLocal().find((s) => s.vehicle && s.vehicle.server && s.vehicle.server.id === id);
  const locallyChanged = (s) => s.vehicle.server && fingerprint(syncKey(s)) !== s.vehicle.server.fingerprint;
  const newerOnline = (s) => { const hd = s.vehicle.server && ui.heads[s.vehicle.server.id]; return !!hd && hd.lastSeq > s.vehicle.server.lastSeq; };
  const openNow = (s) => app.currentSessionId() === s.sessionId;
  async function refreshHeads() {
    if (!app || !ui.session) return;
    const ids = app.listLocal().map((s) => s.vehicle && s.vehicle.server && s.vehicle.server.id).filter(Boolean);
    if (!ids.length) { ui.heads = {}; return; }
    try {
      const heads = await rpc("logbook_heads", { p_ids: ids });
      ui.heads = {};
      heads.forEach((x) => { ui.heads[x.id] = x; });
    } catch (e) { fail(e); }
  }
  // Download (or refresh) a logbook, with its photos, into this device's
  // library. quiet: no message, no confirmation (a batch: a failure is thrown).
  // One at a time: while it runs (ui.downloading), the Save / Refresh buttons
  // are off and "On this device" shows its progress. If it fails, the photos
  // it stored are removed again and this device's copy is left as it was.
  async function download(id, quiet, number) {
    if (ui.downloading) return false;
    const existing = localFor(id);
    if (existing && openNow(existing) && app.isDirty()) {
      if (!quiet) say("fail", "Save or discard the changes to the logbook open below first.");
      return false;
    }
    if (existing && locallyChanged(existing) && !quiet &&
        !confirm("\"" + existing.vehicle.name + "\" has changes on this device that aren't online. Refreshing replaces them with the online logbook. Refresh anyway?")) return false;
    const added = [];
    ui.downloading = { id, number: number || (existing && existing.vehicle.server && existing.vehicle.server.digitalNumber) || null, refresh: !!existing };
    ui.busy = "Reading the logbook…";
    render();
    try {
      const full = await rpc("logbook_full", { p_id: id });
      ui.downloading.number = full.logbook.digital_number;
      app.saveLocal(await toLocal(full, existing, added));
      ui.heads[id] = { id, lastSeq: lastSeq(full), status: full.logbook.status };
      if (!quiet) say("pass", (existing ? "Refreshed " : "Saved to this device: ") + full.logbook.digital_number + ".");
      return true;
    } catch (e) {
      added.forEach((photoId) => { if (app.deletePhoto) app.deletePhoto(photoId); });
      if (quiet) throw e;
      const what = ui.downloading.number || "the logbook";
      say("fail", "Couldn't " + (existing ? "refresh " + what + " on" : "save " + what + " to") + " this device (" + ((e && e.message) || e) + "). "
        + (existing ? "Its copy here is unchanged" : "Nothing was saved") + ": check the connection and try again.");
      return false;
    } finally { ui.busy = null; ui.downloading = null; render(); }
  }
  // Save to this device / Refresh: off while a download runs (that one says so).
  function saveButton(id, label, cls, number) {
    if (!ui.downloading) return btn(label, () => download(id, false, number).catch(fail), cls);
    const mine = ui.downloading.id === id;
    return h("button", { type: "button", class: "btn " + (cls || ""), disabled: true, "data-icon": ICONS[label],
      title: mine ? "" : "Another logbook is being saved to this device" }, [mine ? (ui.downloading.refresh ? "Refreshing…" : "Saving to this device…") : label]);
  }
  async function downloadMany(ids, label) {
    let done = 0, skipped = 0;
    for (const id of ids) {
      try {
        const s = localFor(id);
        if (s && (locallyChanged(s) || (openNow(s) && app.isDirty()))) { skipped++; continue; }
        if (await download(id, true)) done++; else skipped++;
      } catch (e) { skipped++; }
      ui.busy = label + " " + (done + skipped) + " of " + ids.length + "…"; render();
    }
    ui.busy = null;
    say(skipped ? "fail" : "pass", done + " logbook" + (done === 1 ? "" : "s") + " on this device up to date" + (skipped ? "; " + skipped + " skipped (changes on this device not online, or couldn't be read)." : "."));
  }
  // A scrutineer's local changes -- cage answers and photos -- uploaded as
  // a signed amendment.
  async function uploadChanges(s) {
    if (openNow(s) && app.isDirty()) return say("fail", "Save the logbook open below first (Save on this device), then upload.");
    try {
      const full = await rpc("logbook_full", { p_id: s.vehicle.server.id });
      if (lastSeq(full) > s.vehicle.server.lastSeq) {
        return say("fail", "The online logbook has newer records than this copy. Refresh it first -- that replaces the changes made here, so note them before refreshing.");
      }
      const before = serverCage(full.records).answers || {};
      const keys = new Set(Object.keys(before).concat(Object.keys(s.answers || {})));
      const changes = [...keys].filter((k) => stable(before[k]) !== stable((s.answers || {})[k])).sort();
      const onlinePhotos = latestWith(full.records, "pictures");
      const onlineVehicle = latestWith(full.records, "vehiclePhotos");
      const photosNow = stable(syncKey(s).pictures.concat(syncKey(s).vehicle));
      const photosOnline = stable((onlinePhotos ? onlinePhotos.pictures.map((p) => [p.sha256, p.category || "", p.elements || []]) : [])
        .concat(["front", "rear"].map((slot) => { const v = onlineVehicle && onlineVehicle.vehiclePhotos[slot]; return v ? v.sha256 : null; })));
      if (photosNow !== photosOnline) changes.push("photos");
      const onlinePaper = latestWith(full.records, "paperPages");
      if (stable(syncKey(s).paper) !== stable(onlinePaper ? onlinePaper.paperPages.map((p) => p.sha256) : [])) changes.push("paper logbook pages");
      if (!changes.length) return say("pass", "No changes to upload.");
      const note = prompt("Upload " + changes.length + " change" + (changes.length === 1 ? "" : "s") + (changes.includes("photos") || changes.includes("paper logbook pages") ? " (photos included)" : "") + " to " + s.vehicle.server.digitalNumber + " as a signed amendment.\n\nWhat changed, and why? (recorded with it)", "");
      if (note === null) return;
      const acc = ui.roles.accreditations.find((a) => a.body === s.vehicle.server.issuingBody) || ui.roles.accreditations[0];
      if (!(acc.permissions || []).includes("add_logbook_entries")) return say("fail", "You aren't allowed to add logbook entries -- ask your technical director.");
      const photos = await uploadPhotos(s);
      await rpc("add_record", { p_logbook: s.vehicle.server.id, p_kind: "amendment", p_body_id: acc.body, p_body: {
        cage: { pathId: s.pathId, org: s.vehicle.org, answers: s.answers }, pictures: photos.pictures, vehiclePhotos: photos.vehiclePhotos,
        ...(changes.includes("paper logbook pages") ? { paperPages: photos.paperPages } : {}), changes, note,
      } });
      const fresh = await rpc("logbook_full", { p_id: s.vehicle.server.id });
      app.saveLocal(await toLocal(fresh, withShas(s, photos.shaById)));
      ui.heads[s.vehicle.server.id] = { lastSeq: lastSeq(fresh) };
      say("pass", "Amendment uploaded to " + s.vehicle.server.digitalNumber + ".");
    } catch (e) { ui.busy = null; fail(e); }
  }
  // A logbook file (from this app, or the owner's Rollcage assessment tool
  // with its pictures): added to this device's library and opened.
  function importFile() {
    app.importFile((sessionId, notice) => { say("pass", notice || "Imported."); });
  }
  function issueOnline(s) {
    app.openLocal(s.sessionId);
    setTimeout(() => goMode("create"), 0);
  }
  // Deleting this device's copy: a stronger warning when that loses
  // something -- a logbook never uploaded, changes not online, or unsaved
  // changes to the one open.
  function deleteLocalLogbook(s) {
    const srv = s.vehicle.server;
    const name = "\"" + (s.vehicle.name || "Unnamed logbook") + "\"";
    const unsaved = openNow(s) && app.isDirty() ? "\n\nIt's open below with unsaved changes: they'd be lost too." : "";
    let warning;
    if (!srv) warning = "WARNING: " + name + " has never been uploaded -- it exists only on this device. Deleting it loses it for good.";
    else if (locallyChanged(s)) warning = "WARNING: " + name + " has changes made on this device that aren't online. Deleting it loses those changes (the online logbook " + srv.digitalNumber + " stays as it is).";
    else if (newerOnline(s)) warning = "Delete this device's copy of " + name + "? It's older than the online logbook " + srv.digitalNumber + ", which stays -- download it again any time.";
    else warning = "Delete this device's copy of " + name + "? The online logbook " + srv.digitalNumber + " stays -- download it again any time.";
    if (!confirm(warning + unsaved + "\n\nPhotos saved with it on this device are deleted too.")) return;
    // Losing something gets a second, explicit confirmation.
    if ((!srv || locallyChanged(s)) && prompt("Type DELETE to confirm deleting " + name + " and what's only on this device.") !== "DELETE") return say("fail", "Not deleted.");
    app.deleteLocal(s.sessionId);
    say("pass", "Deleted " + name + " from this device.");
  }
  const av = (s, k) => (s.answers && s.answers[k] && s.answers[k].value) || "";
  const localTitle = (s) => carTitle({ year: av(s, "vehicle_year"), make: av(s, "vehicle_manufacturer"), model: av(s, "vehicle_model") }, s.vehicle && s.vehicle.name);
  function renderSync() {
    if (!app) return [];
    const staff = ui.roles && ui.roles.accreditations.length > 0;
    const all = app.listLocal().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const words = ui.deviceSearch.toLowerCase().split(/\s+/).filter(Boolean);
    const text = (s) => [s.vehicle.name, s.vehicle.server && s.vehicle.server.digitalNumber].concat(
      ["vehicle_manufacturer", "vehicle_model", "vehicle_year", "vehicle_vin", "vehicle_owner_name", "vehicle_logbook_number"].map((k) => (s.answers && s.answers[k] && s.answers[k].value) || "")).join(" ").toLowerCase();
    const list = words.length ? all.filter((s) => words.every((w) => text(s).includes(w))) : all;
    const outOfDate = all.filter((s) => s.vehicle.server && newerOnline(s) && !locallyChanged(s)).map((s) => s.vehicle.server.id);
    const rows = list.map((s) => logbookCard(localInfo(s), staff));
    return [
      desc(staff
        ? "Logbooks saved in this browser. Download the logbooks you'll need (from an event, My garage or Find a logbook) before going where there's no signal; upload cage changes made here as an amendment."
        : "Logbooks saved in this browser. Save your car's logbook here to see it offline, and refresh it to get the latest entries. Changes made here aren't uploaded: only a scrutineer can update a logbook."),
      actions(
        btn("Import a file", importFile, "small secondary"),
        btn("Check for updates", () => refreshHeads().then(render), "small secondary"),
        outOfDate.length ? btn("Refresh all (" + outOfDate.length + ")", () => downloadMany(outOfDate, "Refreshing"), "small") : null,
      ),
      all.length > 3 ? h("div", { class: "field-row" }, [field("Search this device", input({ value: ui.deviceSearch, "data-id": "device-search", placeholder: "name, car, VIN, owner, logbook number…" }, (v) => { ui.deviceSearch = v; render(); restoreFocus("device-search"); }))]) : null,
      ui.downloading ? h("div", { class: "account-card account-busy-card", role: "status" }, [
        h("div", { class: "account-card-title" }, [(ui.downloading.refresh ? "Refreshing " : "Saving ") + (ui.downloading.number || "a logbook") + (ui.downloading.refresh ? " on" : " to") + " this device…"]),
        desc((ui.busy || "Working…") + " Keep this page open until it's done."),
      ]) : null,
      all.length ? (rows.length ? rows : desc("No logbook on this device matches.")) : ui.downloading ? null : desc("No logbooks on this device yet."),
    ];
  }
  // Re-rendering replaces the inputs: keep typing in the one that had focus.
  function restoreFocus(id) {
    const box = holder.querySelector('[data-id="' + id + '"]');
    if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
  }

  // ---- My garage ---------------------------------------------------------
  const publicUrl = (token) => location.origin + location.pathname + "?logbook=" + token;
  function vehicleLine(v) { return v ? [v.year, v.make || v.manufacturer, v.model].filter(Boolean).join(" ") || v.name || "" : ""; }
  function renderGarage() {
    if (!ui.garage.length) return [desc("No cars in your garage yet. A logbook appears here once a scrutineer issues it with your email as the owner.")];
    return [desc("The cars whose logbook lists your email as the owner. Save one to this device to open the whole logbook, or export it to a file (to import into PassTech, for instance); choose what its public link and QR sticker show under Privacy and public link.")].concat(ui.garage.map((car) => h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, [vehicleLine(car.vehicle) || "Car", " · ", car.digitalNumber]),
      desc([car.vin ? "VIN " + car.vin : "No VIN", car.endorsements ? endorsementText(car.endorsements) : bodyName(car.body) + (car.bodyNumbers[car.body] ? " logbook " + car.bodyNumbers[car.body] : ""), car.status].join(" · ")),
      actions(
        app ? saveButton(car.id, localFor(car.id) ? "Refresh on this device" : "Save to this device", "small", car.digitalNumber) : null,
        app && localFor(car.id) ? btn("Open", () => app.openLocal(localFor(car.id).sessionId), "small secondary") : null,
        app ? btn("Export to a file", () => exportCar(car).catch(fail), "small secondary") : null,
        car.publicEnabled ? btn("Copy public link", () => copy(publicUrl(car.publicToken)), "small secondary") : h("span", { class: "element-desc" }, ["Public link off"]),
        car.publicEnabled ? h("a", { class: "btn small secondary", "data-icon": ICONS["Open public view"], href: publicUrl(car.publicToken), target: "_blank", rel: "noopener" }, ["Open public view"]) : null,
        btn("Privacy and public link", () => toggle("privacy-" + car.id), ui.show["privacy-" + car.id] ? "small" : "small secondary"),
      ),
      ui.show["privacy-" + car.id] ? renderPrivacy(car) : null,
    ])));
  }
  // The logbook as a file (the rollcage file format, with its photos): saved
  // to this device first if it isn't yet.
  async function exportCar(car) {
    if (!localFor(car.id)) await download(car.id);
    const local = localFor(car.id);
    if (local) app.exportLocal(local.sessionId);
  }
  // What the car's public view (its link and QR sticker) shows (set_privacy,
  // privacy_norm): the link on or off, the owner's name, the VIN, the
  // builder, the tubing specs, the 3D model, the vehicle photos, and all,
  // some or none of the rollcage pictures. The record itself is never
  // changed; the public view leaves out what's off (paper pages and damage
  // photos are never public).
  const privacyForms = {};
  const carPictures = {}; // logbook id -> its rollcage pictures' SHA-256s (latest), or null while loading
  function loadCarPictures(car) {
    if (car.id in carPictures) return;
    carPictures[car.id] = null;
    rpc("logbook_full", { p_id: car.id })
      .then((full) => { const w = latestWith(full.records, "pictures"); carPictures[car.id] = w ? w.pictures.map((p) => p.sha256).filter(Boolean) : []; render(); })
      .catch((e) => { delete carPictures[car.id]; fail(e); });
  }
  function renderPrivacy(car) {
    const pv = car.privacy || {};
    const f = privacyForms[car.id] || (privacyForms[car.id] = {
      on: !!car.publicEnabled, owner: pv.owner === true, vin: pv.vin || "hidden", builder: pv.builder !== false, tubing: pv.tubing !== false,
      model3d: pv.model_3d !== false, vehiclePhotos: pv.vehicle_photos !== false,
      cagePhotos: ["all", "some", "none"].includes(pv.cage_photos) ? pv.cage_photos : pv.cage_photos === false ? "none" : "all",
      list: (pv.cage_photo_list || []).slice(),
    });
    const box = (key, label) => h("label", { class: "checkbox-label" }, [
      h("input", { type: "checkbox", checked: f[key], onchange: (e) => { f[key] = e.target.checked; render(); } }), " " + label]);
    if (f.on && f.cagePhotos === "some") loadCarPictures(car);
    const pics = carPictures[car.id];
    return h("div", { class: "account-card account-privacy" }, [
      box("on", "Public link on: anyone with the link (or the QR sticker on the cage) can see this logbook"),
      f.on ? h("div", { class: "account-privacy-shows" }, [
        desc("The public view always shows the car, the sanctioning body, the logbook numbers and its log. Choose what else it shows:"),
        box("owner", "My name"),
        field("VIN", select([["hidden", "Hidden"], ["partial", "Last 6 characters"], ["full", "The whole VIN"]], f.vin, (v) => { f.vin = v; })),
        box("builder", "The builder"),
        box("tubing", "The tubing specs (primary and secondary: material, diameter, wall thickness)"),
        box("model3d", "The cage's 3D model"),
        box("vehiclePhotos", "The vehicle photos"),
        field("Rollcage pictures", select([["all", "All of them"], ["some", "Only the ones I pick"], ["none", "None"]], f.cagePhotos, (v) => { f.cagePhotos = v; render(); })),
        f.cagePhotos === "some"
          ? pics === null || pics === undefined ? desc("Loading the pictures…")
            : !pics.length ? desc("This logbook has no rollcage pictures.")
            : h("div", { class: "account-privacy-pics" }, pics.map((sha) => h("label", { class: "account-privacy-pic" + (f.list.includes(sha) ? " picked" : "") }, [
                thumb(sha),
                h("input", { type: "checkbox", checked: f.list.includes(sha), onchange: (e) => {
                  f.list = e.target.checked ? f.list.concat(sha) : f.list.filter((x) => x !== sha); render();
                } }),
              ])))
          : null,
      ]) : null,
      actions(btn("Save", () => savePrivacy(car), "small")),
    ]);
  }
  async function savePrivacy(car) {
    const f = privacyForms[car.id];
    try {
      await rpc("set_privacy", { p_logbook: car.id, p_public_enabled: f.on, p_privacy: {
        owner: f.owner, vin: f.vin, builder: f.builder, tubing: f.tubing, model_3d: f.model3d, vehicle_photos: f.vehiclePhotos,
        cage_photos: f.cagePhotos, cage_photo_list: f.cagePhotos === "some" ? f.list : [] } });
      ui.garage = await rpc("my_garage");
      delete privacyForms[car.id];
      say("pass", "Saved: the public link " + (f.on ? "shows what you chose." : "is off."));
    } catch (e) { fail(e); }
  }
  function copy(text) {
    navigator.clipboard.writeText(text).then(() => say("pass", "Link copied."), () => say("fail", "Couldn't copy -- the link is: " + text));
  }

  // ---- Issue a logbook (scrutineers) ------------------------------------
  // Everything comes from the logbook open below (its Part 1 and checklist):
  // the panel only lists what's still missing, and issues it once nothing is.
  const answer = (ans, id) => (ans[id] && typeof ans[id].value === "string" ? ans[id].value.trim() : "");
  // The open logbook's readiness to be issued, with the scrutineer's own
  // check: they must be accredited by its sanctioning body.
  // (Its sanctioning body is the rules the cage was checked against; the
  // logbook is endorsed for the body picked on the panel -- PassTech, or one
  // the scrutineer issues logbooks for.)
  function readiness() {
    return app.issueReadiness().map((i) => (/^Sanctioning body/.test(i.label) ? Object.assign({}, i, { label: i.label.replace(/^Sanctioning body/, "Rules the cage was checked against (sanctioning body)") }) : i));
  }
  // The bodies the caller endorses logbooks for.
  const endorsingBodies = () => [...new Set((ui.roles ? ui.roles.accreditations : []).map((a) => a.body))].filter((b) => can(b, "issue_logbooks"));
  // Of those, the ones that haven't endorsed this logbook yet.
  const endorsable = (ends) => endorsingBodies().filter((b) => !activeEndorsements(ends).some((e) => e.body === b));
  const issueForm = { body: "", level: "" };
  // The body it's issued for: the one picked, else the cage's own body when the caller may, else their first.
  function issueBody(rc) {
    const bodies = endorsingBodies();
    if (bodies.includes(issueForm.body)) return issueForm.body;
    const org = rc.vehicle && rc.vehicle.org;
    return bodies.includes(org) ? org : bodies[0] || "";
  }
  // The evidence: the one picked, else a paper logbook brought in is a paper copy, a design sent
  // with a logbook request is documented, and the rest verified -- never below what the body takes.
  function issueLevel(rc, body) {
    const def = app.isExistingLogbook() ? "paper" : rc.vehicle && rc.vehicle.logbookRequest ? "documented" : "verified";
    const l = issueForm.level || def;
    return levelRank(l) >= levelRank(minLevel(body)) ? l : minLevel(body);
  }
  // ARA's logbook number: the scrutineer's 2-digit code, a dash, the last 6 of the VIN.
  function suggestedNumber(rc) {
    const ans = rc.answers || {};
    const body = issueBody(rc);
    const acc = ui.roles.accreditations.find((a) => a.body === body);
    const vin = answer(ans, "vehicle_vin").toUpperCase();
    return body === "ara" && acc && acc.code && vin.length >= 6 && !answer(ans, "vehicle_logbook_number") ? acc.code + "-" + vin.slice(-6) : null;
  }
  // Emails the owner about their logbook (the app's /api/notify, through
  // Resend): the database checks the caller may, and sends each one once.
  async function notifyOwner(logbookId, kind, ref) {
    const { data } = await sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    if (!token) throw new Error("not signed in");
    const r = await fetch("/api/notify", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ logbookId, kind, ref }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || "error " + r.status);
    return out;
  }
  // "Email owner": the owner on record gets how to reach the logbook again
  // (a new owner after a sale, a lost email...).
  function emailOwnerButton(logbookId, number, ownerEmail) {
    return h("button", { type: "button", class: "btn small secondary", "data-icon": ICONS["Email owner"], title: "Email the owner on record how to see, save and export this logbook", onclick: () => {
      if (!confirm("Email " + (ownerEmail || "the owner on record") + " how to see, save and export logbook " + number + "?")) return;
      say("pass", "Emailing the owner of " + number + "…");
      notifyOwner(logbookId, "reminder").then(
        (out) => say("pass", "Emailed the owner of " + number + " at " + out.to + "."),
        (e) => say("fail", "The owner of " + number + " couldn't be emailed: " + e.message + "."));
    } }, ["Email owner"]);
  }
  async function issue(allowDuplicate) {
    const rc = app.currentRollcage();
    const ans = rc.answers || {};
    if (!readiness().every((i) => i.done)) return say("fail", "The logbook isn't complete yet -- see what's missing above.");
    const body = issueBody(rc), level = issueLevel(rc, body);
    if (!body) return say("fail", "You aren't allowed to issue logbooks for any body -- ask your technical director.");
    const vehicle = { name: rc.vehicle && rc.vehicle.name, make: answer(ans, "vehicle_manufacturer"), model: answer(ans, "vehicle_model"), year: answer(ans, "vehicle_year") };
    const ownerEmail = answer(ans, "vehicle_owner_email"), ownerName = answer(ans, "vehicle_owner_name");
    const vin = answer(ans, "vehicle_vin").toUpperCase().replace(/\s/g, "");
    const photoCount = (rc.pictures || []).length + ["front", "rear"].filter((slot) => (rc.vehiclePhotos || {})[slot]).length + (rc.paperLogbookPhotos || []).length;
    // An existing logbook: already issued on paper -- its original issue
    // date and past events come along (each past event keeps its local id,
    // so this device's copy doesn't list it twice once refreshed).
    const existingBook = app.isExistingLogbook();
    const pastEvents = existingBook ? (rc.events || []).map((e) => ({
      localId: e.id, kind: e.kind || "event", doneBy: e.doneBy || "", name: e.name || "", date: e.date || "", driver: e.driver || "", techResult: e.techResult || "", techNotes: e.techNotes || "",
      scrutineerName: e.scrutineerName || "", scrutineerLicense: e.scrutineerLicense || "", chiefName: e.chiefName || "", chiefLicense: e.chiefLicense || "",
      notes: e.notes || "", damage: e.damage && e.damage.present ? { present: true, files: e.damage.files || [] } : null,
    })) : [];
    if (!allowDuplicate && !confirm((existingBook ? "Add the existing logbook of " : "Issue a logbook for ") + (carLine(vehicle) || "this car") + (vin ? " (" + vin + ")" : "") + " to " + ownerEmail + "?\n\n" +
      "Endorsed by " + bodyName(body) + ", " + LEVEL_NAME[level].toLowerCase() + ": " + LEVEL_HELP[level] + ".\n\n" +
      (photoCount ? "Its " + photoCount + " photo" + (photoCount === 1 ? "" : "s") + " will be uploaded with it" + (pastEvents.length ? ", with its " + pastEvents.length + " past event" + (pastEvents.length === 1 ? "" : "s") : "") + ". " : "") +
      "The logbook is recorded as it is now, and the record can't be edited afterwards -- only added to.")) return;
    try {
      // Photos first: the issue record lists them by their hash.
      const photos = await uploadPhotos(rc);
      ui.issued = await rpc("issue_logbook", { p: {
        vin, body, level, ownerEmail, ownerName, bodyNumber: answer(ans, "vehicle_logbook_number"), vehicle, allowDuplicate: !!allowDuplicate,
        record: {
          vehicle,
          owner: { name: ownerName, email: ownerEmail, phone: answer(ans, "vehicle_owner_phone"), address: answer(ans, "vehicle_owner_address") },
          cage: { pathId: rc.pathId, org: rc.vehicle.org, answers: ans },
          pictures: photos.pictures, vehiclePhotos: photos.vehiclePhotos,
          ...(photos.paperPages.length ? { paperPages: photos.paperPages } : {}),
          ...(existingBook ? { existingLogbook: { originalIssueDate: (rc.vehicle && rc.vehicle.logbookDate) || "" }, pastEvents } : {}),
        },
      } });
      // The logbook on this device becomes the online logbook's local copy,
      // its photos marked as online (their hashes).
      const linked = withShas(rc, photos.shaById);
      app.linkCurrent({ id: ui.issued.id, digitalNumber: ui.issued.digitalNumber, lastSeq: 1, fingerprint: fingerprint(syncKey(linked)), syncedAt: new Date().toISOString(), status: "active", issuingBody: body,
        issuedAt: new Date().toISOString(), issuedBy: ((ui.roles.accreditations.find((a) => a.body === body) || {}).name) || me(), ownerEmail,
        endorsements: [{ body, number: answer(ans, "vehicle_logbook_number") || null, level, status: "active" }], verifications: [] }, photos.shaById);
      issueForm.body = ""; issueForm.level = "";
      let done = (existingBook ? "Existing logbook added as " : "Logbook ") + ui.issued.digitalNumber + (existingBook ? "" : " issued") + ", endorsed by " + bodyName(body) + " (" + LEVEL_NAME[level].toLowerCase() + ")" + (photos.pictures.length || photos.paperPages.length ? " with its photos" : "") + (pastEvents.length ? " and past events" : "") + ". ";
      // From a design's logbook request: that request is now complete.
      const req = rc.vehicle && rc.vehicle.logbookRequest;
      if (req) {
        try { await rpc("complete_logbook_request", { p_id: req.id, p_logbook: ui.issued.id }); done += "The logbook request for \u201c" + req.title + "\u201d is complete. "; ui.designRequests = undefined; }
        catch (e) { done += "(The logbook request couldn't be marked complete: " + e.message + ".) "; }
      }
      say("pass", done + "Emailing the owner (" + ownerEmail + ")…");
      notifyOwner(ui.issued.id, "issued").then(
        () => say("pass", done + "The owner was emailed at " + ownerEmail + " -- they sign in with that address to see it."),
        (e) => say("fail", done + "The owner couldn't be emailed (" + e.message + "): they can sign in with " + ownerEmail + " to see it."));
      loadAll();
    } catch (e) {
      ui.busy = null;
      const dup = /possible duplicate of (.*)/.exec(e.message || "");
      if (dup && confirm("This looks like a car that already has a logbook: " + dup[1] + ".\n\nIssue anyway, as a different car?")) return issue(true);
      if (!dup) fail(e);
    }
  }
  function renderIssue() {
    const rc = app.currentRollcage();
    if (rc.vehicle && rc.vehicle.server) {
      return [desc("Issued as ", h("strong", {}, [rc.vehicle.server.digitalNumber]), ". " + endorsementText(rc.vehicle.server.endorsements) + ". Cage changes made to it are uploaded from the Logbook library (Upload changes)."),
        actions(btn("View the event log", () => app.showPart("events"), "small secondary"))];
    }
    const items = readiness();
    const ready = items.every((i) => i.done);
    const suggestion = suggestedNumber(rc);
    const bodies = endorsingBodies();
    if (!bodies.length) {
      return [desc("You aren't allowed to issue logbooks for any body -- a scrutineer who is issues it (Export to a file to hand it over), or ask your technical director.")];
    }
    const body = issueBody(rc), level = issueLevel(rc, body);
    return [
      h("div", { class: "field-row" }, [
        field("Endorsed by", select(bodies.map((b) => [b, bodyName(b)]), body, (v) => { issueForm.body = v; render(); })),
        field("Evidence", select(levelsFor(body).map(([k, n]) => [k, n]), level, (v) => { issueForm.level = v; render(); })),
      ]),
      desc(LEVEL_NAME[level] + ": " + LEVEL_HELP[level] + "." + (minLevel(body) !== "paper" ? " " + bodyName(body) + " endorses on " + LEVEL_NAME[minLevel(body)].toLowerCase() + " evidence or better." : "")
        + " Other bodies can endorse the same logbook later."),
      h("ul", { class: "account-checklist" }, items.map((i) => h("li", { class: i.done ? "done" : "todo" }, [
        h("span", { class: "account-check-mark" }, [i.done ? "✓" : "✗"]), " " + i.label + (i.missing ? " -- " + i.missing + " item" + (i.missing === 1 ? "" : "s") + " to answer" : ""),
        !i.done && i.where ? [" ", btn("Go", () => app.jumpTo(i.where), "small secondary")] : null,
        i.label === "Logbook number" && !i.done && suggestion ? [" ", btn("Use " + suggestion, () => app.setAnswer("vehicle_logbook_number", suggestion), "small secondary")] : null,
      ]))),
      actions(
        h("button", { type: "button", class: "btn", disabled: !ready, title: ready ? "" : "Complete everything above first", onclick: () => issue(false) }, ["Issue logbook"]),
        ready ? null : h("span", { class: "element-desc" }, ["Issue logbook is available once everything above is complete."]),
      ),
    ];
  }

  // ---- Endorsing an existing logbook, and verifying it in person ------------
  // Endorse: the caller's body vouches for a logbook another body (or
  // PassTech) issued, with its own logbook number and the evidence it rests on.
  const endorseForms = {}; // logbook id -> { body, number, level, note }
  function renderEndorse(id, ends) {
    const bodies = endorsable(ends);
    if (!bodies.length) return null;
    const f = endorseForms[id] || (endorseForms[id] = { body: bodies[0], number: "", level: "", note: "" });
    if (!bodies.includes(f.body)) f.body = bodies[0];
    if (f.level && !levelsFor(f.body).some(([k]) => k === f.level)) f.level = "";
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Endorse this logbook"]),
      desc("Your body vouches for this car's logbook, alongside " + (activeEndorsements(ends).length ? endorsementText(ends).replace(/^Endorsed by /, "") : "its other endorsements") + ". The logbook stays one: same data, same QR sticker."),
      h("div", { class: "field-row" }, [
        field("Endorsed by", select(bodies.map((b) => [b, bodyName(b)]), f.body, (v) => { f.body = v; render(); })),
        field(bodyName(f.body) + " logbook number (if it has one)", input({ value: f.number }, (v) => { f.number = v; })),
        field("Evidence", select([["", "Pick the evidence…"]].concat(levelsFor(f.body)), f.level, (v) => { f.level = v; render(); })),
      ]),
      f.level ? desc(LEVEL_NAME[f.level] + ": " + LEVEL_HELP[f.level] + ".") : null,
      field("Note (optional, recorded with it)", input({ value: f.note }, (v) => { f.note = v; })),
      actions(btn("Endorse", () => endorse(id), "small"), btn("Cancel", () => toggle("endorse-" + id), "small secondary")),
    ]);
  }
  async function endorse(id) {
    const f = endorseForms[id];
    if (!f.level) return say("fail", "Pick the evidence the endorsement rests on.");
    if (!confirm("Endorse this logbook for " + bodyName(f.body) + (f.number.trim() ? " as logbook " + f.number.trim() : "") + ", " + LEVEL_NAME[f.level].toLowerCase() + " (" + LEVEL_HELP[f.level] + ")?\n\nThe endorsement is signed with your name and can't be edited afterwards.")) return;
    try {
      const ends = await rpc("endorse_logbook", { p_logbook: id, p_body: f.body, p_number: f.number.trim() || null, p_level: f.level, p_note: f.note.trim() || null });
      (ui.found || []).forEach((lb) => { if (lb.id === id) lb.endorsements = ends; });
      delete endorseForms[id];
      ui.show["endorse-" + id] = false;
      if (localFor(id)) await download(id, true).catch(() => {});
      say("pass", "Endorsed for " + bodyName(f.body) + ". " + endorsementText(ends) + ".");
    } catch (e) { fail(e); }
  }
  // Verify in person: the elements a scrutineer checked on the car, and
  // what they checked on them (tube diameter, wall thickness, distances,
  // welds, mounting plates, padding) -- a signed 'verification' record.
  // From the logbook open below (its cage checklist lists the elements).
  const verifyingBodies = () => [...new Set((ui.roles ? ui.roles.accreditations : []).map((a) => a.body))].filter((b) => can(b, "add_logbook_entries"));
  // A paper logbook brought in has no cage checklist: the cage's main parts instead.
  const CAGE_PARTS = [["main_hoop", "Main hoop"], ["front_hoop", "Front hoop or A-pillars"], ["side_bars", "Side bars and door bars"], ["roof_bars", "Roof bars"],
    ["diagonals", "Diagonals"], ["rear_stays", "Rear stays"], ["mounting_feet", "Mounting feet and plates"], ["gussets", "Gussets"],
    ["seat_mounts", "Seat mounting"], ["belt_mounts", "Belt anchoring"]].map(([id, name]) => ({ id, name, part: "The cage" }));
  const verifyForm = { id: null, body: "", checks: [], picked: {}, note: "" };
  function startVerify(s) {
    if (ui.mode !== "library") goMode("library");
    ui.show.verify = true;
    app.openLocal(s.sessionId);
    render();
  }
  // Each element verified so far: { name, checks (Set), by, at } by element id, the latest last.
  function verifiedElements(vers) {
    const m = {};
    (vers || []).forEach((v) => (v.items || []).forEach((it) => {
      const x = m[it.element] || (m[it.element] = { name: it.name || it.element, checks: new Set(), by: "", at: "" });
      (it.checks || []).forEach((c) => x.checks.add(c));
      x.by = v.by; x.at = v.at;
    }));
    return m;
  }
  function verificationSummary(vers) {
    const m = verifiedElements(vers), ids = Object.keys(m);
    if (!ids.length) return desc("Nothing verified in person yet.");
    return h("details", { class: "account-more" }, [
      h("summary", {}, ["Verified in person: " + ids.length + " element" + (ids.length === 1 ? "" : "s")]),
      h("ul", { class: "account-records" }, ids.map((k) => h("li", {}, [
        h("strong", {}, [m[k].name]), ": " + [...m[k].checks].map((c) => (CHECK_NAME[c] || c).toLowerCase()).join(", ") + " -- " + m[k].by + ", " + fmtDate(m[k].at)]))),
    ]);
  }
  function renderVerify(rc) {
    const srv = rc.vehicle.server;
    const bodies = verifyingBodies();
    if (!bodies.length) return null;
    if (verifyForm.id !== srv.id) Object.assign(verifyForm, { id: srv.id, body: "", checks: [], picked: {}, note: "" });
    if (!bodies.includes(verifyForm.body)) verifyForm.body = activeEndorsements(srv.endorsements).map((e) => e.body).find((b) => bodies.includes(b)) || bodies[0];
    const els = (app.cageElements && app.cageElements()) || [];
    const list = els.length ? els : CAGE_PARTS;
    const parts = [...new Set(list.map((e) => e.part))];
    const done = verifiedElements(srv.verifications);
    const box = (checked, label, onchange) => h("label", { class: "checkbox-label" }, [h("input", { type: "checkbox", checked, onchange: (e) => { onchange(e.target.checked); render(); } }), " " + label]);
    const picked = list.filter((e) => verifyForm.picked[e.id]).length;
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Verify in person"]),
      desc("Record what you checked on the car itself: it's signed with your name, and each element shows what was verified, by whom and when. What you don't tick keeps the evidence it had."),
      bodies.length > 1 ? field("Signed as a scrutineer of", select(bodies.map((b) => [b, bodyName(b)]), verifyForm.body, (v) => { verifyForm.body = v; })) : null,
      h("div", { class: "account-card-subtitle" }, ["What you checked"]),
      h("div", { class: "account-checks" }, CHECKS.map(([k, n]) => box(verifyForm.checks.includes(k), n, (on) => {
        verifyForm.checks = on ? verifyForm.checks.concat(k) : verifyForm.checks.filter((c) => c !== k); }))),
      h("div", { class: "account-card-subtitle" }, ["On which elements (" + picked + " ticked)"]),
      parts.map((part) => {
        const inPart = list.filter((e) => e.part === part);
        const all = inPart.every((e) => verifyForm.picked[e.id]);
        return h("div", { class: "account-verify-part" }, [
          h("div", { class: "account-verify-part-title" }, [part, " ", btn(all ? "None" : "All", () => { inPart.forEach((e) => { verifyForm.picked[e.id] = !all; }); render(); }, "small secondary")]),
          inPart.map((e) => box(!!verifyForm.picked[e.id], e.name + (done[e.id] ? " (verified: " + [...done[e.id].checks].map((c) => (CHECK_NAME[c] || c).toLowerCase()).join(", ") + ")" : ""),
            (on) => { verifyForm.picked[e.id] = on; })),
        ]);
      }),
      field("Note (optional: anything found, what's left to check)", input({ value: verifyForm.note }, (v) => { verifyForm.note = v; })),
      actions(btn("Record the verification", () => submitVerify(rc), "small"), btn("Cancel", () => { ui.show.verify = false; render(); }, "small secondary")),
    ]);
  }
  async function submitVerify(rc) {
    const srv = rc.vehicle.server;
    const els = (app.cageElements && app.cageElements()) || [];
    const list = els.length ? els : CAGE_PARTS;
    const items = list.filter((e) => verifyForm.picked[e.id]).map((e) => ({ element: e.id, name: e.name, part: e.part, checks: verifyForm.checks.slice(), ok: true }));
    if (!verifyForm.checks.length) return say("fail", "Tick what you checked (tube diameter, wall thickness...).");
    if (!items.length) return say("fail", "Tick the elements you checked.");
    if (!confirm("Record that you verified " + items.length + " element" + (items.length === 1 ? "" : "s") + " of " + srv.digitalNumber + " in person (" + verifyForm.checks.map((c) => CHECK_NAME[c].toLowerCase()).join(", ") + ")?\n\nIt's signed with your name and can't be edited afterwards.")) return;
    try {
      await rpc("add_verification", { p_logbook: srv.id, p_body: verifyForm.body, p_items: items, p_note: verifyForm.note.trim() || null });
      Object.assign(verifyForm, { id: null, checks: [], picked: {}, note: "" });
      ui.show.verify = false;
      await download(srv.id, true).catch(() => {});
      say("pass", "Verification recorded on " + srv.digitalNumber + ": " + items.length + " element" + (items.length === 1 ? "" : "s") + ".");
    } catch (e) { fail(e); }
  }

  // ---- Find a logbook (scrutineers) ---------------------------------------
  const findForm = { text: "", body: "", make: "", model: "", year: "", owner: "", issuer: "", mine: false };
  async function find() {
    try { ui.found = await rpc("search_logbooks", { f: findForm }); render(); } catch (e) { fail(e); }
  }
  // A logbook's QR sticker, scanned (or its code typed): finds that logbook.
  async function findBySticker(code) {
    try {
      const st = await rpc("sticker_view", { p_code: code });
      if (!st) return say("fail", "No sticker with the code " + Stickers.fmtCode(code) + ".");
      if (st.kind !== "logbook" || !st.logbook) return say("fail", "Sticker " + Stickers.fmtCode(code) + " isn't a logbook sticker.");
      Object.keys(findForm).forEach((k) => { findForm[k] = ""; });
      findForm.text = st.logbook.digitalNumber;
      await find();
      if (st.status !== "valid") say("fail", "Sticker " + Stickers.fmtCode(code) + " is " + st.status + (st.voidReason ? " (" + st.voidReason + ")" : "") + ": its logbook is listed below.");
    } catch (e) { fail(e); }
  }
  // A logbook's record history: everything recorded on it online (issue,
  // amendments, transfers, corrections, notes, inspections...), read when
  // first shown -- from a search result or a logbook saved on this device.
  const recordsOf = {}; // logbook id -> its records
  const RECORD_KINDS = { issue: "Issued", amendment: "Amendment", transfer: "Transfer", correction: "Correction", note: "Note",
    inspection: "Inspection", post_event: "Post-event inspection", dnf: "DNF", endorsement: "Endorsed", verification: "Verified in person" };
  // A record's own line: an endorsement's body and evidence, a verification's elements.
  function recordDetail(b) {
    if (!b) return "";
    if (b.level && b.body && !b.items) return " -- " + bodyName(b.body) + (b.number ? " " + b.number : "") + ", " + (LEVEL_NAME[b.level] || b.level).toLowerCase();
    if (b.endorsement && b.endorsement.level) return " -- endorsed by " + bodyName(b.endorsement.body) + (b.endorsement.number ? " " + b.endorsement.number : "") + ", " + (LEVEL_NAME[b.endorsement.level] || b.endorsement.level).toLowerCase();
    if (Array.isArray(b.items)) return " -- " + b.items.length + " element" + (b.items.length === 1 ? "" : "s") + " (" + [...new Set(b.items.flatMap((i) => i.checks || []))].map((c) => (CHECK_NAME[c] || c).toLowerCase()).join(", ") + ")";
    return "";
  }
  async function toggleRecords(id) {
    const key = "records-" + id;
    if (!ui.show[key]) {
      try {
        const r = await sb.from("records").select("seq, kind, created_at, author_email, body").eq("logbook_id", id).order("seq");
        if (r.error) throw r.error;
        recordsOf[id] = r.data;
      } catch (e) { return fail(e); }
    }
    toggle(key);
  }
  const recordHistoryButton = (id) => btn(ui.show["records-" + id] ? "Hide record history" : "Record history", () => toggleRecords(id), "small secondary");
  function recordHistory(id) {
    const recs = ui.show["records-" + id] && recordsOf[id];
    if (!recs) return null;
    if (!recs.length) return desc("No records.");
    return h("ol", { class: "account-records" }, recs.map((r) => h("li", {}, [
      (RECORD_KINDS[r.kind] || r.kind) + " -- " + new Date(r.created_at).toLocaleString() + " by " + r.author_email,
      r.kind === "transfer" && r.body && r.body.ownerEmail ? " -- to " + [r.body.ownerName, r.body.ownerEmail].filter(Boolean).join(", ") : "",
      recordDetail(r.body),
      r.body && (r.body.note || r.body.notes) ? ": " + (r.body.note || r.body.notes) : ""])));
  }
  // A search result's car photo (search_logbooks' photo), downloaded once.
  const thumbs = {}; // sha -> object URL, or null while loading / when it can't be read
  function thumb(sha) {
    if (!sha) return h("div", { class: "account-thumb account-thumb-none" }, ["🚗"]);
    if (!(sha in thumbs)) {
      thumbs[sha] = null;
      sb.storage.from(PHOTO_BUCKET).download(sha)
        .then(({ data, error }) => { if (!error && data) { thumbs[sha] = URL.createObjectURL(data); render(); } })
        .catch(() => {});
    }
    return thumbs[sha] ? h("img", { class: "account-thumb", src: thumbs[sha], alt: "" }) : h("div", { class: "account-thumb account-thumb-none" }, ["🚗"]);
  }
  // A logbook saved on this device: its photo from this device (works offline).
  const localThumbs = {}; // photo id -> data URL, or null while loading / when missing
  function localThumb(s) {
    const vp = s.vehiclePhotos && (s.vehiclePhotos.front || s.vehiclePhotos.rear);
    if (vp && vp.id) {
      if (!(vp.id in localThumbs)) {
        localThumbs[vp.id] = null;
        app.getPhoto(vp.id).then((rec) => { if (rec && rec.photo) { localThumbs[vp.id] = rec.photo; render(); } });
      }
      if (localThumbs[vp.id]) return h("img", { class: "account-thumb", src: localThumbs[vp.id], alt: "" });
    }
    return thumb(vp && vp.sha256);
  }
  // What a logbook's card shows, from this device's copy or a search result.
  function localInfo(s) {
    const srv = s.vehicle.server || null;
    const hd = srv && ui.heads[srv.id];
    return {
      id: srv && srv.id, number: srv && srv.digitalNumber, status: (hd && hd.status) || (srv && srv.status) || "active",
      title: localTitle(s), photo: localThumb(s),
      vin: av(s, "vehicle_vin"), hasVin: !srv || srv.hasVin !== false,
      body: (srv && srv.issuingBody) || (s.vehicle.org && s.vehicle.org !== "none" ? s.vehicle.org : null), bodyNumber: av(s, "vehicle_logbook_number"),
      ownerName: av(s, "vehicle_owner_name"), ownerEmail: (srv && srv.ownerEmail) || av(s, "vehicle_owner_email"),
      issuedAt: srv && (srv.issuedAt || s.vehicle.logbookDate), issuedBy: srv && srv.issuedBy,
      publicToken: srv && srv.publicToken, publicEnabled: srv && srv.publicEnabled, local: s,
      endorsements: srv && srv.endorsements,
    };
  }
  function foundInfo(lb) {
    return {
      id: lb.id, number: lb.digitalNumber, status: lb.status, title: carTitle(lb, lb.carName), photo: thumb(lb.photo),
      vin: lb.vin, hasVin: lb.hasVin, body: lb.body, bodyNumber: lb.bodyNumbers[lb.body],
      ownerName: lb.ownerName, ownerEmail: lb.ownerEmail, issuedAt: lb.issuedAt, issuedBy: lb.issuedBy && (lb.issuedBy.name || lb.issuedBy.email),
      publicToken: lb.publicToken, publicEnabled: lb.publicEnabled, local: app ? localFor(lb.id) || null : null,
      endorsements: lb.endorsements,
    };
  }
  // A logbook's card -- the same on this device and in search results: its
  // photo, car and number, details, then its buttons, always in this order.
  function logbookCard(x, staff) {
    const s = x.local, id = x.id;
    const changed = !!(s && id && locallyChanged(s)), newer = !!(s && id && newerOnline(s));
    const state = !s ? null : !id ? "Only on this device" : changed && newer ? "Changed here, and newer online" : changed ? "Changed on this device" : newer ? "Newer online" : "Up to date";
    const cls = !id ? "info" : changed || newer ? "req" : "pass";
    const details = [
      x.vin ? (x.hasVin === false ? "Chassis " : "VIN ") + x.vin : "No VIN",
      x.endorsements ? endorsementText(x.endorsements) : x.body ? bodyName(x.body) + (x.bodyNumber ? " logbook " + x.bodyNumber : "") : null,
      x.ownerName || x.ownerEmail ? "owner " + [x.ownerName, x.ownerEmail].filter(Boolean).join(", ") : null,
      id ? "issued " + fmtDate(x.issuedAt) + (x.issuedBy ? " by " + x.issuedBy : "") : "not issued yet",
      s ? "saved on this device " + new Date(s.updatedAt).toLocaleDateString() + (openNow(s) && app.workspaceShown() ? " (open)" : "") : null,
    ].filter(Boolean).join(" · ");
    // Its buttons show once it's picked (a click on the card), one card at a time.
    const key = id || (s && s.sessionId);
    const open = ui.pickedCard === key;
    const pick = () => { ui.pickedCard = open ? null : key; render(); };
    return h("div", { class: "account-card account-card-thumb account-card-pick" + (open ? " picked" : ""), tabindex: "0", "aria-expanded": open ? "true" : "false",
      title: open ? "" : "Click to show what you can do with it",
      onclick: (e) => { if (!e.target.closest("button, a, input, select, ol")) pick(); },
      onkeydown: (e) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); pick(); } } }, [x.photo, h("div", { class: "account-card-body" }, [
      h("div", { class: "account-card-title account-card-title-row" }, [
        h("span", {}, [x.title, x.number ? " · " + x.number : "", x.status && x.status !== "active" ? " · " + x.status : ""]),
        state ? h("span", { class: "badge " + cls }, [state]) : null]),
      desc(details),
      !open ? null : actions(
        s ? btn("View the rollcage", () => app.openLocal(s.sessionId, "rollcage"), "small secondary") : null,
        s && id ? btn("View the event log", () => app.openLocal(s.sessionId, "events"), "small secondary") : null,
        id ? recordHistoryButton(id) : null,
        id ? btn(ui.show["design-" + id] ? "Hide design history" : "Design history", () => toggle("design-" + id), "small secondary") : null,
        id && staff ? btn("QR sticker", () => logbookSticker(id, x.body), "small secondary") : null,
        // A body that endorsed it may print its own sticker: it opens the same logbook.
        ...(id && staff ? activeEndorsements(x.endorsements).map((e) => e.body).filter((b) => b !== x.body && myAccs(b).length)
          .map((b) => btn(bodyName(b) + " sticker", () => logbookSticker(id, b), "small secondary")) : []),
        id && staff && x.status === "active" && endorsable(x.endorsements).length ? btn("Endorse", () => toggle("endorse-" + id), ui.show["endorse-" + id] ? "small" : "small secondary") : null,
        s && id && staff && verifyingBodies().length ? btn("Verify in person", () => startVerify(s), "small secondary") : null,
        id && app ? saveButton(id, s ? "Refresh" : "Save to this device", s && newer && !changed ? "small" : "small secondary", x.number) : null,
        s && id && changed && staff ? btn("Upload changes", () => uploadChanges(s), "small") : null,
        s && !id && staff ? btn("Issue online", () => issueOnline(s), "small") : null,
        app ? h("button", { type: "button", class: "btn small secondary", "data-icon": ICONS["Export to a file"], title: "The logbook as a file, with its pictures: the competitor can import it into PassTech or the Rollcage assessment tool",
          onclick: () => (s ? app.exportLocal(s.sessionId) : exportCar({ id }).catch(fail)) }, ["Export to a file"]) : null,
        id && staff && x.status !== "closed" ? emailOwnerButton(id, x.number, x.ownerEmail) : null,
        // What scanning its QR sticker shows anyone (the owner's privacy choices applied).
        id && x.publicToken && x.publicEnabled
          ? h("a", { class: "btn small secondary", "data-icon": ICONS["Public view"], href: publicUrl(x.publicToken), target: "_blank", rel: "noopener", title: "What anyone scanning its QR sticker sees" }, ["Public view"])
          : id && x.publicToken ? h("span", { class: "element-desc" }, ["Public link off"]) : null,
        s ? btn("Delete", () => deleteLocalLogbook(s), "small secondary") : null,
      ),
      open && id && ui.show["endorse-" + id] ? renderEndorse(id, x.endorsements) : null,
      open && id ? recordHistory(id) : null,
      open && id && ui.show["design-" + id] ? logbookDesignPanel(id) : null,
    ])]);
  }
  function renderFind() {
    const set = (k) => (v) => { findForm[k] = v; };
    const enter = { onkeydown: (e) => { if (e.key === "Enter") find(); } };
    return [
      h("div", { class: "field-row" }, [
        field("Anything: number, VIN, owner, car…", input(Object.assign({ value: findForm.text }, enter), set("text"))),
        field("Sanctioning body", select([["", "Any"]].concat(ui.bodies.map((b) => [b.id, b.name])), findForm.body, (v) => { findForm.body = v; })),
      ]),
      h("div", { class: "field-row" }, [
        field("Owner", input(Object.assign({ value: findForm.owner }, enter), set("owner"))),
        field("Make", input(Object.assign({ value: findForm.make }, enter), set("make"))),
        field("Model", input(Object.assign({ value: findForm.model }, enter), set("model"))),
        field("Year", input(Object.assign({ value: findForm.year, inputmode: "numeric" }, enter), set("year"))),
        field("Issued by (scrutineer's name or email)", input(Object.assign({ value: findForm.issuer }, enter), set("issuer"))),
      ]),
      actions(
        btn("Find", () => { findForm.mine = false; find(); }, "secondary"),
        btn("Logbooks I issued", () => { Object.keys(findForm).forEach((k) => { findForm[k] = ""; }); findForm.mine = true; find(); }, findForm.mine ? "" : "secondary"),
        btn("Scan a QR sticker", () => Stickers.scanDialog(findBySticker), "secondary"),
      ),
      findForm.mine && ui.found ? desc("The logbooks you issued, newest first.") : null,
      ui.found && !ui.found.length ? desc("No logbook found.") : null,
      ui.found && ui.found.length === 50 ? desc("Showing the 50 most recent -- add filters to narrow it down.") : null,
      (ui.found || []).map((lb) => logbookCard(foundInfo(lb), true)),
    ];
  }

  // ---- Events ---------------------------------------------------------------
  const eventForm = { id: "", body: "", discipline: "", name: "", location: "", scrutineeringStartsOn: isoDay(0), startsOn: isoDay(1), endsOn: isoDay(2), acceptedBodies: [] };
  const blankEvent = () => ({ id: "", discipline: "", name: "", location: "", scrutineeringStartsOn: isoDay(0), startsOn: isoDay(1), endsOn: isoDay(2), acceptedBodies: [] });
  // The open event, into the form to edit it.
  function editEvent() {
    const ev = ui.event.event;
    Object.assign(eventForm, { id: ev.id, body: ev.body_id, discipline: ev.discipline || "", name: ev.name || "", location: ev.location || "",
      scrutineeringStartsOn: ev.scrutineering_starts_on, startsOn: ev.starts_on, endsOn: ev.ends_on,
      acceptedBodies: (ev.accepted_bodies || []).filter((x) => x !== ev.body_id) });
    toggle("editEvent", true);
  }
  const staffForm = { email: "", role: "scrutineer" };
  const entryForm = { carNumber: "", driver: "", codriver: "", class: "", email: "", logbook: "", make: "", model: "", year: "" };
  let entryFilter = "";
  // Offline (or no answer): from this device's offline copy, if it has one.
  async function openEvent(id, quiet) {
    let bundle = null;
    if (!off.on) {
      try { bundle = await rpc("event_bundle", { p_event: id }); }
      catch (e) { if (!isNetworkError(e)) { fail(e); return; } goOffline(true); }
    }
    if (!bundle) {
      const copy = Store && await Store.get("kv", "event:" + id).catch(() => null);
      if (!copy) return say("fail", "No connection, and this event isn't downloaded on this device: download it for offline (on its page) while online.");
      bundle = copy.bundle;
    } else if (off.copies[id] && Date.now() - Date.parse(off.copies[id].savedAt) > 2 * 60 * 1000) downloadEvent(id, true);
    showEvent(bundle);
    // The cars with a valid annual car sticker for this event's body, discipline and season.
    if (!off.on && ui.event) {
      rpc("event_annual_car_stickers", { p_event: id }).then((map) => { if (ui.event && ui.event.event.id === id) { ui.event.annualCars = map || {}; render(); } }, () => {});
    }
    if (!quiet) render();
  }
  async function saveEvent() {
    if (!eventForm.name.trim()) return say("fail", "The event needs a name.");
    if (disciplinesOf(eventForm.body).length && !eventForm.discipline) return say("fail", "Pick the event's discipline.");
    if (!(eventForm.scrutineeringStartsOn <= eventForm.startsOn && eventForm.startsOn <= eventForm.endsOn)) {
      return say("fail", "The dates are out of order: scrutineering starts on or before the event, which starts on or before it ends.");
    }
    const editing = !!eventForm.id;
    try {
      const id = await rpc("save_event", { p: Object.assign({}, eventForm, { id: eventForm.id || undefined }) });
      Object.assign(eventForm, blankEvent());
      ui.show.createEvent = false; ui.show.editEvent = false;
      if (!editing) ui.eventTab = "admin";
      say("pass", editing ? "Event saved." : "Event created: add its staff and pick its tech sheet, then its competitors.");
      await loadAll(); await openEvent(id);
    } catch (e) { fail(e); }
  }
  async function addStaff() {
    try { await rpc("set_event_staff", { p_event: ui.event.event.id, p_email: staffForm.email, p_role: staffForm.role }); staffForm.email = ""; await openEvent(ui.event.event.id); }
    catch (e) { fail(e); }
  }
  async function removeStaff(email) {
    try { await rpc("set_event_staff", { p_event: ui.event.event.id, p_email: email, p_role: null }); await openEvent(ui.event.event.id); } catch (e) { fail(e); }
  }
  async function addEntry() {
    if (!entryForm.carNumber.trim()) return say("fail", "The car number is needed.");
    try {
      let logbookId = null;
      if (entryForm.logbook.trim()) {
        const r = await rpc("search_logbooks", { f: { text: entryForm.logbook.trim() } });
        if (r.length !== 1) return say("fail", r.length ? "That matches " + r.length + " logbooks -- use the digital logbook number." : "No logbook matches " + entryForm.logbook + ".");
        logbookId = r[0].id;
      }
      await rpc("save_entry", { p_event: ui.event.event.id, p: {
        carNumber: entryForm.carNumber.trim(), driver: entryForm.driver, codriver: entryForm.codriver, class: entryForm.class, email: entryForm.email, logbookId,
        vehicle: logbookId ? null : { make: entryForm.make, model: entryForm.model, year: entryForm.year },
      } });
      Object.assign(entryForm, { carNumber: "", driver: "", codriver: "", class: "", email: "", logbook: "", make: "", model: "", year: "" });
      await openEvent(ui.event.event.id); loadEventsOnly();
    } catch (e) { fail(e); }
  }
  async function loadEventsOnly() { try { ui.events = await rpc("my_events"); render(); } catch (e) { fail(e); } }
  // Interim: pass / fail with notes -- the full tech sheet comes next.
  async function inspect(entry, passed) {
    const notes = prompt((passed ? "Passed" : "Failed") + " -- car " + entry.car_number + ". Notes" + (passed ? " (optional)" : ": what must be fixed") + ":", "");
    if (notes === null) return;
    try {
      await rpc("add_event_record", { p_entry: entry.id, p_kind: "inspection", p_body: { result: passed ? "pass" : "fail", notes }, p_status: passed ? "passed" : "failed" });
      await openEvent(ui.event.event.id); loadEventsOnly();
    } catch (e) { fail(e); }
  }
  // ---- Tech sheets (techsheet.js, tech-sheets/FORMAT.md) -----------------
  // The car whose sheet is open: its event entry, and the sheet being
  // filled -- the team's (submitted from PassTech, or imported from their
  // file), or a new one from the event's template (paper -> digital).
  const TECH_BUCKET = "tech-sheet-photos";
  const techPhotoUrls = {};
  // (This device's offline copy first: it's there offline, and quicker.)
  function techPhotoUrl(sha) {
    if (!techPhotoUrls[sha]) {
      techPhotoUrls[sha] = (Store ? Store.get("photos", sha).catch(() => null) : Promise.resolve(null))
        .then((blob) => (blob ? URL.createObjectURL(blob) : sb.storage.from(TECH_BUCKET).download(sha).then(({ data, error }) => (error ? null : URL.createObjectURL(data)))))
        .catch(() => null)
        // Not found (e.g. offline): asked again next time.
        .then((url) => { if (!url) delete techPhotoUrls[sha]; return url; });
    }
    return techPhotoUrls[sha];
  }
  // A scrutineer's photo on a line: at most 2000 px, as a JPEG, into the
  // tech sheet photo store under its SHA-256 (like the teams' photos).
  async function addTechPhoto(file) {
    const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error("not a photo the browser can read")); i.src = URL.createObjectURL(file); });
    const scale = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(img.src);
    const blob = await new Promise((resolve) => c.toBlob(resolve, "image/jpeg", 0.85));
    const sha = await sha256Hex(blob);
    await storeTechPhoto(sha, blob);
    techPhotoUrls[sha] = Promise.resolve(URL.createObjectURL(blob));
    return sha;
  }
  // Into the tech sheet photo store -- or, offline, onto this device until it syncs.
  async function storeTechPhoto(sha, blob) {
    if (!off.on) {
      try {
        const { error } = await sb.storage.from(TECH_BUCKET).upload(sha, blob, { contentType: blob.type || "image/jpeg", upsert: false });
        if (!error || /exist|duplicate/i.test(error.message || "") || String(error.statusCode) === "409") return;
        if (!isNetworkError(error)) throw error;
      } catch (e) { if (!isNetworkError(e)) throw e; }
      if (!Store) throw new Error("No connection: the photo couldn't be uploaded.");
      goOffline(true);
    }
    await Store.put("photos", sha, blob);
    if (!off.queue.some((q) => q.type === "photo" && q.sha === sha)) await putOp({ type: "photo", sha, event: ui.event && ui.event.event.id, email: me(), at: new Date().toISOString() });
  }
  // The event's sheets: [{ id, title, definition, classes }] (one per group of classes).
  const eventSheets = (b) => (b.techTemplates && b.techTemplates.length ? b.techTemplates : b.techTemplate ? [Object.assign({ classes: [] }, b.techTemplate)] : []);
  const sameClass = (a, c) => String(a || "").trim().toLowerCase() === String(c || "").trim().toLowerCase();
  // The sheet for a car's class: the one listing it, else the one for "all other classes", else
  // none (the scrutineer picks).
  function sheetForClass(sheets, cls) {
    if (sheets.length <= 1) return sheets[0] || null;
    const listing = sheets.filter((t) => (t.classes || []).some((c) => sameClass(c, cls)));
    if (listing.length === 1) return listing[0];
    const rest = sheets.filter((t) => !(t.classes || []).length);
    return !listing.length && rest.length === 1 ? rest[0] : null;
  }
  // While a scrutineer has a car's sheet open, the team can't re-submit it (the lock lasts 15
  // minutes, renewed every 5 while it stays open; closing or a verdict releases it).
  function lockSheet(t, lock) {
    if (!t || !t.sheetId || t.status === "passed" || t.status === "failed" || off.on) return;
    rpc("lock_tech_sheet", { p_sheet: t.sheetId, p_lock: lock }).catch(() => {});
  }
  setInterval(() => { if (ui.techSheet) lockSheet(ui.techSheet, true); }, 5 * 60 * 1000);
  function closeTechSheet() {
    lockSheet(ui.techSheet, false);
    ui.techSheet = null;
  }
  // Unsaved changes: what's filled in, compared with the last save (or the sheet as opened --
  // taken after its first render, which fills in what's derived, e.g. the team's gear details).
  const sheetState = (t) => JSON.stringify({ header: t.header, variant: t.variant, inspection: t.inspection, competitor: t.competitorImported ? t.competitor : null });
  const sheetDirty = () => { const t = ui.techSheet; return !!t && t.savedState != null && sheetState(t) !== t.savedState; };
  window.addEventListener("beforeunload", (e) => { if (sheetDirty()) { e.preventDefault(); e.returnValue = ""; } });
  // Leaving the open sheet (Close, another event, another mode): with unsaved changes, save them,
  // drop them, or stay. then() runs once it's closed.
  function leaveTechSheet(then) {
    if (!sheetDirty()) { closeTechSheet(); then(); return; }
    const t = ui.techSheet;
    choose("Car #" + t.entry.car_number + "'s tech sheet has unsaved changes.", [
      ["Save and close", "small", async () => { if (await saveTechSheet(null)) { closeTechSheet(); then(); } }],
      ["Close without saving", "small secondary", () => { closeTechSheet(); then(); }],
      ["Keep editing", "small secondary", () => {}],
    ]);
  }
  // A small dialog: the message and its buttons ([label, class, action]); any button closes it.
  function choose(message, buttons) {
    const overlay = h("div", { class: "sticker-dialog-backdrop" }, [h("div", { class: "sticker-dialog", role: "dialog" }, [
      h("p", {}, [message]),
      actions(...buttons.map(([label, cls, act]) => btn(label, () => { overlay.remove(); act(); }, cls))),
    ])]);
    document.body.append(overlay);
  }
  // templateId: open (or move the car to) that one of the event's sheets.
  function openTechSheet(x, templateId) {
    const b = ui.event;
    // Its offline changes conflict with the server's: those are compared first.
    const pending = sheetOp(b.event.id, x.entry.car_number);
    if (pending && pending.conflict) return off.on ? say("fail", "Car #" + x.entry.car_number + "'s offline changes conflict with the server's sheet: resolving needs a connection.") : openResolve(pending);
    if (ui.techSheet && ui.techSheet.entry.id !== x.entry.id) lockSheet(ui.techSheet, false);
    const sheets = eventSheets(b);
    const existing = (b.techSheets || []).find((s) => s.carNumber === x.entry.car_number);
    ui.techSheetPick = null;
    let tpl, tid;
    if (existing && !templateId) { tpl = existing.template; tid = existing.templateId; }
    else {
      const chosen = templateId ? sheets.find((t) => t.id === templateId) : sheetForClass(sheets, x.entry.class);
      if (!chosen && sheets.length > 1) { ui.techSheet = null; ui.techSheetPick = x; render(); return; }
      tpl = chosen && chosen.definition; tid = chosen && chosen.id;
    }
    if (!tpl) return say("fail", "This event has no tech sheet yet -- its organizer picks one in Admin mode.");
    const lb = x.logbook || {};
    const v = x.entry.vehicle || {};
    // The header, filled from what the event already knows about the car.
    const known = { event: b.event.name, car_number: x.entry.car_number, class: x.entry.class, driver: x.entry.driver, codriver: x.entry.codriver,
      make: lb.make || v.make, model: lb.model || v.model, year: lb.year || v.year, vin: lb.vin, logbook_body: lb.issuing_body ? bodyName(lb.issuing_body) : "",
      logbook_number: lb.digital_number };
    const header = Object.assign({}, existing && existing.header, ui.techSheet && ui.techSheet.entry.id === x.entry.id && templateId ? ui.techSheet.header : null);
    (tpl.header || []).forEach((f) => { if (header[f.id] == null && f.prefill && known[f.prefill]) header[f.id] = known[f.prefill]; });
    // Moving to another sheet keeps what's been filled in (lines with the same key keep their results).
    const keep = ui.techSheet && ui.techSheet.entry.id === x.entry.id && templateId ? ui.techSheet : null;
    ui.techSheet = {
      x, templateId: tid, entry: x.entry, template: tpl, variant: existing && existing.variant ? existing.variant : TechSheet.variantForClass(tpl, x.entry.class), header,
      competitor: existing ? existing.competitor : null,
      inspection: keep ? keep.inspection : JSON.parse(JSON.stringify((existing && existing.inspection) || { items: {} })),
      status: existing ? existing.status : "new", signAsChief: false,
      view: {}, // what's folded (techsheet.js)
      sheetId: existing ? existing.id : null,
      stickers: null, // list_stickers() for this sheet
      // The team's submission this sheet was opened on: a save after they re-submit is refused.
      seenSubmittedAt: (existing && existing.competitor && existing.competitor.submittedAt) || "",
      // The server's version it started from ("" none yet): a save after someone else's is a
      // conflict, never an overwrite (save_tech_sheet's baseUpdatedAt). Kept as the exact text.
      baseUpdatedAt: (existing && existing.updatedAt) || "",
      // Saved on this device only (offline), waiting to sync.
      localSaved: !!(existing && existing.local),
      competitorImported: false,
    };
    loadSheetStickers();
    lockSheet(ui.techSheet, true);
    render();
    setTimeout(() => { const el = document.getElementById("techsheet-panel"); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); }, 0);
  }
  async function saveTechSheet(finish) {
    const t = ui.techSheet;
    if (finish) {
      const c = TechSheet.counts(t.template, t.variant, t.inspection);
      if (finish === "pass" && c.fail) return say("fail", c.fail + " line" + (c.fail === 1 ? " is" : "s are") + " marked Fail -- fix " + (c.fail === 1 ? "it" : "them") + ", or finish as Failed.");
      if (finish === "fail" && !c.fail && !(t.inspection.corrections || "").trim()) return say("fail", "Mark the lines that fail, or write the corrections required.");
      if (finish === "pass" && c.todo && !confirm(c.todo + " line" + (c.todo === 1 ? " isn't" : "s aren't") + " checked yet. Pass car " + t.entry.car_number + " anyway?")) return;
      if (!confirm((finish === "pass" ? "Pass" : "Fail") + " car " + t.entry.car_number + " and sign the sheet as " + (ui.roles.email) + "?")) return;
    }
    const p = {
      carNumber: t.entry.car_number, template: t.templateId || undefined, header: t.header, variant: t.variant,
      // The team's part only when imported here (a file); otherwise it stays as they submitted it.
      competitor: t.competitorImported ? t.competitor : undefined, seenSubmittedAt: t.seenSubmittedAt, baseUpdatedAt: t.baseUpdatedAt,
      inspection: { items: t.inspection.items, corrections: t.inspection.corrections || "", pictures: t.inspection.pictures || {} },
      finish: finish || undefined, signAs: finish && t.signAsChief ? "chief" : undefined,
    };
    if (off.on) return saveSheetOffline(t, p);
    try {
      let s;
      try { s = await rpc("save_tech_sheet", { p_event: ui.event.event.id, p }); }
      catch (e) {
        if (isNetworkError(e) && Store) { goOffline(true); return saveSheetOffline(t, p); }
        // Changed on the server since it was opened here: compare and pick, rather than overwrite.
        if (isConflict(e)) { await sheetConflict(t, p, e); return false; }
        throw e;
      }
      t.competitorImported = false;
      t.seenSubmittedAt = (s.competitor && s.competitor.submittedAt) || "";
      t.baseUpdatedAt = s.updatedAt || "";
      t.localSaved = false;
      t.savedState = sheetState(t);
      updateCopySheet(ui.event.event.id, s);
      say("pass", finish ? "Car " + t.entry.car_number + " " + (finish === "pass" ? "passed" : "failed") + (s.record ? " -- recorded in its logbook." : ".") +
        (finish === "pass" ? " Its stickers can be issued below." : "") : "Tech sheet saved.");
      // Passed: the sheet stays open for its stickers.
      if (finish === "fail") ui.techSheet = null;
      else { t.status = s.status; t.sheetId = s.id; loadSheetStickers(); }
      await openEvent(ui.event.event.id); loadEventsOnly();
      return true;
    } catch (e) { fail(e); return false; }
  }
  // A team's sheet exported from PassTech (a file): their declarations and
  // photos come into the open sheet.
  function importTeamSheet() {
    const input = h("input", { type: "file", accept: "application/json,.json", onchange: async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (data.kind !== "passtech-tech-sheet" || !data.competitor) throw new Error("That isn't a PassTech tech sheet file.");
        const t = ui.techSheet;
        if (data.carNumber && String(data.carNumber) !== String(t.entry.car_number) &&
            !confirm("That file is for car " + data.carNumber + ", not car " + t.entry.car_number + ". Import it anyway?")) return;
        if (data.template && data.template.id && data.template.id !== t.template.id &&
            !confirm("That file was filled on \"" + (data.template.title || data.template.id) + "\", not this event's \"" + t.template.title + "\". Lines that match are kept. Import it anyway?")) return;
        // Its photos, into the tech sheet photo store.
        const images = data.images || {};
        let n = 0;
        for (const sha of Object.keys(images)) {
          ui.busy = "Uploading the team's photos: " + (++n) + " of " + Object.keys(images).length + "…"; render();
          const blob = await dataUrlToBlob(images[sha]);
          const real = await sha256Hex(blob);
          await storeTechPhoto(real, blob);
          // A file edited by hand can name a photo by the wrong hash: point its lines at the real one.
          if (real !== sha) Object.values(data.competitor.items || {}).forEach((it) =>
            (it.photos || []).forEach((p) => { if (p.sha256 === sha) p.sha256 = real; }));
        }
        ui.busy = null;
        t.competitor = Object.assign({}, data.competitor, { importedAt: new Date().toISOString(), file: file.name });
        t.competitorImported = true;
        Object.entries(data.header || {}).forEach(([k, v]) => { if (v && !t.header[k]) t.header[k] = v; });
        if (data.variant && !t.variant) t.variant = data.variant;
        say("pass", "The team's sheet is in -- " + Object.keys(data.competitor.items || {}).length + " lines declared. Save to keep it.");
      } catch (e) { ui.busy = null; fail(e); }
    } });
    input.click();
  }
  const sheetClasses = (t) => ((t.classes || []).length ? " -- " + t.classes.join(", ") : " -- all other classes");
  function renderTechSheetPick() {
    const x = ui.techSheetPick;
    return h("div", { class: "account-card", id: "techsheet-panel" }, [
      h("div", { class: "account-card-title" }, ["Car #" + x.entry.car_number + " -- which tech sheet?"]),
      desc((x.entry.class ? "Class " + x.entry.class + " isn't listed by exactly one of this event's sheets" : "This car has no class") + ": pick the sheet to inspect it with."),
      actions(eventSheets(ui.event).map((t) => btn(t.title + sheetClasses(t), () => openTechSheet(x, t.id), "small secondary")),
        btn("Cancel", () => { ui.techSheetPick = null; render(); }, "small secondary")),
    ]);
  }
  function renderTechSheet() {
    const t = ui.techSheet;
    const myRole = (ui.event.staff.find((s) => s.email === ui.roles.email) || {}).role;
    // Filled in any time until scrutineering ends; Passed / Failed only during it.
    const ev = ui.event.event;
    const open = eventOpenNow(ev);
    const over = isoDay(0) > isoDay(1, ev.ends_on);
    const finished = t.status === "passed" || t.status === "failed";
    const editable = !!myRole && !over && !finished;
    const c = TechSheet.counts(t.template, t.variant, t.inspection);
    const declaredBy = t.competitor && (t.competitor.by || t.competitor.file);
    // Passed / Failed: signed under the event's body's accreditation (else the person's first),
    // which needs sign_off_tech_sheets -- like the server.
    const signer = signerFor(ev.body_id, ev.discipline);
    const canSign = !!signer && (signer.permissions || []).includes("sign_off_tech_sheets");
    // Save / Finish / Close: at the top and at the bottom of a long sheet.
    const mainButtons = () => [
      editable ? btn("Save", () => saveTechSheet(null), "small secondary") : null,
      editable && open && canSign ? btn("Finish: Passed", () => saveTechSheet("pass"), "small") : null,
      editable && open && canSign ? btn("Finish: Failed", () => saveTechSheet("fail"), "small secondary") : null,
      editable && open && !canSign ? h("span", { class: "element-desc" }, ["Fill it in and save -- a scrutineer allowed to sign off records Passed / Failed."]) : null,
    ];
    const closeButton = () => btn("Close", () => leaveTechSheet(render), "small secondary");
    return h("div", { class: "account-card", id: "techsheet-panel" }, [
      h("div", { class: "account-card-title" }, ["Car #" + t.entry.car_number + " -- " + t.template.title,
        t.status === "passed" || t.status === "failed" ? h("span", { class: "badge " + (t.status === "passed" ? "pass" : "req") }, [t.status]) : null]),
      actions(...mainButtons(), closeButton()),
      desc([c.pass + " pass", c.fail + " fail", c.na ? c.na + " N/A" : null, c.todo + " to check",
        declaredBy ? "team's sheet from " + declaredBy : "no team sheet (filled here from paper)"].filter(Boolean).join(" · ")),
      // Earlier rounds: failed, then the team re-submitted what failed.
      (t.inspection.history || []).map((x) => h("p", { class: "verdict warn" }, ["Failed " + fmtDate(x.at) +
        (x.signatures && x.signatures.scrutineer ? " (" + x.signatures.scrutineer.name + ")" : "") + (x.corrections ? " -- corrections: " + x.corrections : "") +
        ". The team re-submitted " + fmtDate(x.resubmittedAt) + ": the lines they changed are marked \"updated by the team\" and need checking again."])),
      t.localSaved ? h("p", { class: "verdict warn" }, ["Saved on this device (offline): it syncs once back online."]) : null,
      // Its annual car sticker: the annual inspection passed -- its lines may not need checking again.
      (() => { const ann = (ui.event.annualCars || {})[t.entry.car_number];
        return ann ? h("p", { class: "library-notice" }, ["This car has a valid annual car sticker (" + Stickers.fmtCode(ann.code) + ", " + ann.season + ", issued " + fmtDate(ann.issuedAt) + "): its annual inspection passed. ",
          h("a", { class: "btn small secondary", href: location.pathname + "?s=" + encodeURIComponent(ann.code), target: "_blank", rel: "noopener" }, ["View it"]), " This event's sheet still needs its own sign-off."]) : null; })(),
      !myRole ? desc("Only the event's staff fill its sheets.") : over ? desc("This event is over: the sheet is read-only.") : finished ? desc("This sheet is signed: it's read-only.")
        : !open ? h("p", { class: c.todo === 0 && c.total ? "library-notice" : "element-desc" }, [(c.todo === 0 && c.total ? "Every line has a result. " : "") +
          "Scrutineering opens " + fmtDate(ev.scrutineering_starts_on) + ": " + (c.todo === 0 && c.total ? "save the sheet now, and finish it as Passed or Failed from then." : "fill the sheet in and save it now -- Passed / Failed can be recorded from then.")]) : null,
      // (Event sheet photos go some days after the event -- supabase/migrations/20261212000000_tech_photo_cleanup.sql.)
      t.photosPurgedAt ? desc("Its photos were removed " + fmtDate(t.photosPurgedAt) + ", some time after the event: the results, notes and signatures stay.") : null,
      eventSheets(ui.event).length > 1 ? h("div", { class: "field-row" }, [field("Tech sheet", editable
        ? select(eventSheets(ui.event).map((x) => [x.id, x.title + sheetClasses(x)]), t.templateId || "", (v) => { if (v && v !== t.templateId) openTechSheet(t.x, v); })
        : input({ value: t.template.title, disabled: true }, () => {}))]) : null,
      TechSheet.sheet({ template: t.template, variant: t.variant, header: t.header, competitor: t.competitor, inspection: t.inspection,
        editable, view: t.view, photoUrl: techPhotoUrl, addPhoto: addTechPhoto, lookupSticker, setVariant: (v) => { t.variant = v; }, onChange: render,
        // A gear sticker is good only for its own body and discipline's events.
        stickerScope: { body: ev.body_id, discipline: ev.discipline || null, bodyName: bodyName(ev.body_id), disciplineName: ev.discipline ? disciplineName(ev.body_id, ev.discipline) : null } }),
      // (The state as opened, once the first render has filled in what's derived.)
      t.savedState == null ? void (t.savedState = sheetState(t)) : null,
      editable && open && canSign && myRole === "chief" ? h("label", { class: "account-checks" }, [h("input", { type: "checkbox", checked: t.signAsChief, onchange: (e) => { t.signAsChief = e.target.checked; } }), " Also sign as chief scrutineer"]) : null,
      actions(
        ...mainButtons(),
        editable ? btn("Import the team's sheet (file)", importTeamSheet, "small secondary") : null,
        closeButton(),
      ),
      renderSheetStickers(t, !!myRole),
    ]);
  }

  // ---- Tech stickers for the open sheet (stickers.js) ----------------------
  // A helmet / HANS / seat line that passed, with a photo of the item and of
  // its tag, gets a gear sticker; a car that passed, its tech-pass sticker.
  const STICKER_GEAR = Stickers.GEAR;
  // A sticker read on a tech sheet line (techsheet.js useSticker), or checked at the event:
  // offline, from this device's offline copies.
  async function lookupSticker(code) {
    if (!off.on) {
      try { return await rpc("sticker_view", { p_code: code }); } catch (e) { if (!isNetworkError(e)) throw e; goOffline(true); }
    }
    const d = await offlineSticker(code);
    if (d) return d;
    throw new Error("No connection, and sticker " + Stickers.fmtCode(code) + " isn't in this device's offline copy: offline, only the stickers of the events downloaded here can be checked.");
  }
  async function loadSheetStickers() {
    const t = ui.techSheet;
    if (!t || (!t.sheetId && !t.localSaved)) return;
    let list = null;
    if (!off.on && t.sheetId) {
      try { list = await rpc("list_stickers", { p: { techSheet: t.sheetId } }); } catch (e) { if (isNetworkError(e)) goOffline(true); else list = []; }
    }
    // Offline: the copy's, with those printed offline.
    if (!list) list = await copyStickers(t.entry.event_id, (s) => (t.sheetId && s.techSheet === t.sheetId) || (s.offline && (s.snapshot || {}).carNumber === t.entry.car_number));
    t.stickers = list;
    if (ui.techSheet === t) render();
  }
  async function issueSticker(p, then, replacing) {
    if (replacing && !confirm("Issue a new sticker? Sticker " + Stickers.fmtCode(replacing.code) + " becomes void -- peel it off.")) return;
    if (off.on) return issueStickerOffline(p);
    try {
      let st;
      try { st = await rpc("issue_sticker", { p }); }
      catch (e) { if (isNetworkError(e) && Store) { goOffline(true); return issueStickerOffline(p); } throw e; }
      addCopySticker(st.event, st);
      if (then) await then();
      Stickers.printDialog([st]);
    } catch (e) { fail(e); }
  }
  // Every valid sticker issued at the event, to print in one go.
  async function printEventStickers() {
    try {
      const list = (await rpc("list_stickers", { p: { event: ui.event.event.id } })).filter((s) => !s.voidedAt);
      if (!list.length) return say("fail", "No stickers issued at this event yet: they're issued from each car's tech sheet.");
      Stickers.printDialog(list);
    } catch (e) { fail(e); }
  }
  // A logbook's sticker (cage, logbook cover): the one already issued, else a new one.
  // body: whose sticker (the car's own is its first endorsing body's; another body that endorsed
  // it may have its own) -- every one opens the same logbook.
  async function logbookSticker(id, body) {
    try {
      const list = (await rpc("list_stickers", { p: { logbook: id } })).filter((s) => !s.voidedAt && s.kind === "logbook" && (!body || !s.body || s.body === body));
      if (list.length) return Stickers.printDialog(list.slice(-1));
      Stickers.printDialog([await rpc("issue_sticker", { p: Object.assign({ kind: "logbook", logbook: id }, body ? { body } : {}) })]);
    } catch (e) { fail(e); }
  }
  function renderSheetStickers(t, staff) {
    const gearRows = TechSheet.lines(t.template, t.variant).flatMap((g) => g.rows).filter((r) => STICKER_GEAR.includes(r.item.gear));
    if (!staff || (!gearRows.length && t.status !== "passed")) return null;
    const title = h("div", { class: "account-card-title" }, ["Stickers"]);
    if (!t.sheetId && !t.localSaved) return h("div", { class: "account-card" }, [title, desc("Save the sheet to issue its stickers.")]);
    const valid = (t.stickers || []).filter((s) => !s.voidedAt);
    const declared = (t.competitor && t.competitor.items) || {};
    // A valid sticker: print it, or void it. Re-issuing comes once it's void (lost, damaged,
    // the item failed) -- the last voided one is shown until then.
    const lastVoided = (match) => (t.stickers || []).filter((s) => s.voidedAt && match(s)).pop();
    const row = (label, st, voided, why, issue) => h("div", { class: "account-entry" }, [
      h("span", { class: "account-entry-main" }, [h("strong", {}, [label]),
        h("span", { class: "element-desc" }, [st ? " · sticker " + Stickers.fmtCode(st.code) + ", " + fmtDate(st.issuedAt)
          : voided ? " · sticker " + Stickers.fmtCode(voided.code) + " voided " + fmtDate(voided.voidedAt) + (voided.voidReason ? " (" + voided.voidReason + ")" : "")
          : why ? " · to issue its sticker: " + why : " · no sticker yet"])]),
      st ? btn("Print", () => Stickers.printDialog([st]), "small secondary") : null,
      st && !off.on && !st.offline && canIn(st.body, st.discipline, "void_stickers") ? btn("Void", () => voidSticker(st.code), "small secondary") : null,
      st && st.offline ? h("span", { class: "badge cond", title: "Printed offline: recorded on the server when this device syncs" }, ["not synced"]) : null,
      !st && !why ? btn(voided ? "Re-issue" : "Issue sticker", issue, "small") : null,
    ]);
    const rows = gearRows.map((r) => {
      const res = t.inspection.items[r.key] || {};
      const photos = [].concat((declared[r.key] || {}).photos || [], res.photos || []).filter((p) => !(res.removedPhotos || []).includes(p.sha256));
      const mine = (s) => s.kind === "gear" && s.item === r.key;
      const st = valid.find(mine);
      const why = res.result !== "pass" ? "mark it Pass" : !photos.some((p) => p.kind !== "tag") ? "add a photo of it" : !photos.some((p) => p.kind === "tag") ? "add a photo of its tag (🏷️)" : null;
      return row(r.label, st, st ? null : lastVoided(mine), why, () => issueSticker({ kind: "gear", techSheet: t.sheetId, item: r.key, label: r.label }, loadSheetStickers));
    });
    const isCar = (s) => s.kind === "car";
    const carSt = valid.find(isCar);
    rows.push(row("Car #" + t.entry.car_number + " tech pass", carSt, carSt ? null : lastVoided(isCar), t.status === "passed" ? null : "finish the sheet as Passed",
      () => issueSticker({ kind: "car", techSheet: t.sheetId }, loadSheetStickers)));
    return h("div", { class: "account-card" }, [
      title,
      desc("Printed QR codes: a gear sticker goes on the helmet, HANS or seat (scanning it shows its photos and certification); the tech pass goes on the car. Save the sheet before issuing."),
      off.on ? desc("Offline: " + (off.codes[t.entry.event_id] || []).length + " sticker codes left on this device. A sticker printed now is recorded on the server when this device syncs.") : null,
      rows,
      valid.length > 1 ? actions(btn("Print all " + valid.length, () => Stickers.printDialog(valid), "small secondary")) : null,
    ]);
  }

  // ---- Working offline (offline.js, supabase/migrations/20261027000000_offline_scrutineering.sql) ----
  // An event with a weak connection: "Download for offline" keeps the event (its cars and tech
  // sheets), the stickers valid there (issued at the event, and the accepted bodies' annual ones
  // for its season) and copies of their photos on this device -- refreshed every few minutes
  // while online -- and reserves sticker codes. Offline, the event opens from that copy; saving a
  // sheet, adding a photo or printing a sticker (under a reserved code) waits in a queue that
  // syncs, in order, once back online. A sheet changed on the server since this device's version
  // (another scrutineer, the team re-submitting) is never overwritten: the server refuses the
  // save as a conflict (baseUpdatedAt), and the scrutineer compares the two, line by line.
  const me = () => (ui.roles && ui.roles.email) || (ui.session && ui.session.user && ui.session.user.email) || "";
  const isNetworkError = (e) => !navigator.onLine || (e && e.name === "AuthRetryableFetchError") ||
    /failed to fetch|networkerror|network request failed|load failed|aborted|timed? ?out/i.test(String((e && (e.message || e.name)) || e || ""));
  // Whether the event's scrutineering window is open (event_open()): from the server's list,
  // or offline, from the dates.
  const eventOpenNow = (ev) => (off.on ? !ev.cancelled_at && isoDay(0) >= ev.scrutineering_starts_on && isoDay(0) <= isoDay(1, ev.ends_on)
    : ui.events.some((e) => e.id === ev.id && e.open));
  const isConflict = (e) => !!e && (e.code === "TS409" || /^conflict:/i.test(e.message || "") || /re-submitted car .* since you opened it/i.test(e.message || ""));
  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
  function goOffline(on) {
    if (off.on === on) return;
    off.on = on;
    render();
    if (!on) syncQueue();
  }

  // ---- The session, for starting offline: who, their roles, bodies and events ----
  async function saveSnapshot() {
    if (!Store || SITE !== "scrutineering" || !isStaff()) return;
    try {
      await Store.put("kv", "snapshot", { email: me(), userId: ui.session.user.id, roles: ui.roles, garage: ui.garage, bodies: ui.bodies, disciplines: ui.disciplines,
        accreditations: ui.accreditations, events: ui.events, techTemplates: ui.techTemplates, savedAt: new Date().toISOString() });
    } catch (e) { /* no offline copy here */ }
  }
  async function loadSnapshot(email) {
    const s = Store && await Store.get("kv", "snapshot").catch(() => null);
    if (!s || (email && s.email !== email)) return null;
    Object.assign(ui, { roles: s.roles, garage: s.garage || [], bodies: s.bodies || [], disciplines: s.disciplines || [],
      accreditations: s.accreditations || [], events: s.events || [], techTemplates: s.techTemplates || [] });
    return s;
  }
  // Starting with no connection (the sign-in can't be renewed): signed in as the device's last
  // scrutineer, from the snapshot -- until back online.
  async function startOffline() {
    if (ui.session || !Store) return;
    if (navigator.onLine && await reachable()) return;
    const snap = await loadSnapshot();
    if (!snap || ui.session) return;
    ui.session = { user: { id: snap.userId, email: snap.email }, offline: true };
    off.on = true;
    await loadOfflineState();
    render();
  }
  // Whether the server answers at all (within a few seconds).
  async function reachable() {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try { await fetch(cfg.url + "/auth/v1/health", { headers: { apikey: cfg.anonKey }, signal: ctl.signal }); return true; }
    catch (e) { return false; }
    finally { clearTimeout(timer); }
  }
  // Back online: a sign-in that started offline is checked for real (else sign in again -- what
  // waits to sync stays on this device for when they do); then sync and refresh.
  async function backOnline() {
    if (!(await reachable())) return;
    if (ui.session && ui.session.offline) {
      const { data } = await sb.auth.getSession().catch(() => ({ data: {} }));
      ui.session = (data && data.session) || null;
      if (ui.session) await loadAll(); else render();
      return;
    }
    goOffline(false);
    if (ui.event && !ui.techSheet) openEvent(ui.event.event.id, true);
  }
  window.addEventListener("online", () => { backOnline(); });
  window.addEventListener("offline", () => goOffline(true));

  // ---- What this device keeps ----
  // "event:<id>": { id, email, bundle (event_bundle), stickers, photos (their SHA-256s), savedAt };
  // "codes:<id>": { event, email, codes }; the queue: { type: photo | sheet | sticker, event, car, email, ... }.
  const copyInfo = (c) => ({ savedAt: c.savedAt, cars: c.bundle.entries.length, sheets: (c.bundle.techSheets || []).length, stickers: c.stickers.length,
    photos: (c.photos || []).length, endsOn: c.bundle.event.ends_on });
  async function loadOfflineState() {
    if (!Store) return;
    try {
      const kv = await Store.all("kv");
      off.queue = (await Store.all("queue")).filter((x) => x.value.email === me()).map((x) => Object.assign({}, x.value, { key: x.key }));
      off.copies = {};
      off.codes = {};
      let dropped = false;
      for (const { key, value } of kv) {
        if (!value || value.email !== me()) continue;
        if (key.startsWith("event:")) {
          // A copy of an event over for two days goes (nothing of it waiting to sync): it holds people's names and photos.
          if (isoDay(0) > isoDay(2, value.bundle.event.ends_on) && !off.queue.some((q) => q.event === value.id)) {
            await Store.del("kv", key); await Store.del("kv", "codes:" + value.id); dropped = true;
          } else off.copies[value.id] = copyInfo(value);
        }
        if (key.startsWith("codes:") && off.copies[value.event] !== undefined) off.codes[value.event] = value.codes;
      }
      if (dropped) await prunePhotos();
    } catch (e) { /* no offline store here */ }
    if (ui.eventServer) showEvent(ui.eventServer);
  }
  // Photos no copy and nothing waiting to sync uses any more.
  async function prunePhotos() {
    const keep = new Set(off.queue.filter((q) => q.type === "photo").map((q) => q.sha));
    for (const { key, value } of await Store.all("kv")) if (key.startsWith("event:")) (value.photos || []).forEach((s) => keep.add(s));
    for (const sha of await Store.keys("photos")) if (!keep.has(sha)) await Store.del("photos", sha);
  }
  async function removeCopy(id) {
    if (off.queue.some((q) => q.event === id)) return say("fail", "Changes made offline at this event haven't synced yet: sync them first.");
    await Store.del("kv", "event:" + id);
    await Store.del("kv", "codes:" + id);
    delete off.copies[id];
    delete off.codes[id];
    await prunePhotos();
    say("pass", "This event's offline copy is removed from this device.");
  }

  // Every photo a copy shows: the teams' and the scrutineers' on each sheet, and the stickers'.
  function photoShas(bundle, stickers) {
    const out = new Set();
    const add = (list) => (Array.isArray(list) ? list : []).forEach((p) => { if (p && /^[0-9a-f]{64}$/.test(p.sha256 || "")) out.add(p.sha256); });
    (bundle.techSheets || []).forEach((s) => [s.competitor, s.inspection].forEach((part) => {
      if (!part) return;
      Object.values(part.items || {}).forEach((it) => add(it && it.photos));
      Object.values(part.pictures || {}).forEach(add);
    }));
    stickers.forEach((s) => add((s.snapshot || {}).photos));
    return [...out];
  }
  // A photo for the copy: at most 1600 px (tags stay readable), unless it's here already.
  async function cachePhoto(sha) {
    if (await Store.get("photos", sha)) return;
    const { data, error } = await sb.storage.from(TECH_BUCKET).download(sha);
    if (error) throw error;
    let blob = data;
    try {
      const img = await createImageBitmap(data);
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      if (scale < 1) {
        const c = document.createElement("canvas");
        c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        blob = await new Promise((resolve) => c.toBlob(resolve, "image/jpeg", 0.82)) || data;
      }
    } catch (e) { /* kept as it is */ }
    await Store.put("photos", sha, blob);
  }
  // The stickers to check at the event: those issued there, and the accepted bodies' annual ones for its season.
  async function fetchStickers(ev) {
    const season = Number(String(ev.starts_on).slice(0, 4));
    const lists = [await rpc("list_stickers", { p: { event: ev.id } })];
    for (const body of new Set([ev.body_id].concat(ev.accepted_bodies || []))) lists.push(await rpc("list_stickers", { p: { body, season } }));
    const seen = new Set();
    return lists.flat().filter((s) => !seen.has(s.code) && seen.add(s.code));
  }
  // Downloads (or refreshes, quiet: in the background) an event's offline copy.
  const downloading = new Set();
  async function downloadEvent(id, quiet) {
    if (!Store) return say("fail", "This browser can't keep an offline copy.");
    if (downloading.has(id)) return;
    downloading.add(id);
    const progress = (text) => { if (!quiet) { ui.busy = text; render(); } };
    try {
      progress("Downloading the event…");
      const bundle = await rpc("event_bundle", { p_event: id });
      progress("Downloading its stickers…");
      const stickers = await fetchStickers(bundle.event);
      // Stickers printed offline here, not synced yet, stay in it.
      const prev = await Store.get("kv", "event:" + id);
      ((prev && prev.stickers) || []).forEach((s) => { if (s.offline && !stickers.some((x) => x.code === s.code)) stickers.push(s); });
      const photos = photoShas(bundle, stickers);
      const todo = photos.slice();
      let n = 0, missing = 0;
      const worker = async () => {
        while (todo.length) {
          const sha = todo.shift();
          try { await cachePhoto(sha); } catch (e) { if (isNetworkError(e)) throw e; missing++; }
          progress("Downloading photos: " + (++n) + " of " + photos.length + "…");
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      const copy = { id, email: me(), bundle, stickers, photos, savedAt: new Date().toISOString() };
      await Store.put("kv", "event:" + id, copy);
      off.copies[id] = copyInfo(copy);
      await topUpCodes(bundle);
      // What the pages need offline: the QR code libraries and the certification catalog (cached as they load).
      if (Stickers.loadLibs) Stickers.loadLibs().catch(() => {});
      TechSheet.loadCatalog().then((c) => { ui.stickerCatalog = c; }, () => {});
      ui.busy = null;
      if (!quiet) say("pass", "Downloaded for offline: " + bundle.entries.length + " cars, " + stickers.length + " stickers, " + (photos.length - missing) + " photos" +
        (missing ? " (" + missing + " couldn't be downloaded)" : "") + ". It's refreshed every few minutes while online.");
    } catch (e) {
      ui.busy = null;
      if (!quiet) fail(e);
    } finally { downloading.delete(id); }
    render();
  }
  // Sticker codes to print offline (the event's staff): topped up to 30 while online.
  async function topUpCodes(bundle) {
    const ev = bundle.event;
    if (!bundle.staff.some((s) => s.email === me()) || (off.codes[ev.id] || []).length >= 20) return;
    try {
      const reserved = await rpc("reserve_sticker_codes", { p_event: ev.id, p_count: 30 - (off.codes[ev.id] || []).length });
      // (Less those printed offline that haven't synced yet.)
      const codes = (reserved || []).filter((c) => !off.queue.some((q) => q.type === "sticker" && q.p.code === c));
      off.codes[ev.id] = codes;
      await Store.put("kv", "codes:" + ev.id, { event: ev.id, email: me(), codes });
    } catch (e) { if (isNetworkError(e)) throw e; /* (a server without reserved codes: printing offline isn't available) */ }
  }
  async function takeCode(eventId) {
    const codes = off.codes[eventId] || [];
    const code = codes.shift();
    if (code) await Store.put("kv", "codes:" + eventId, { event: eventId, email: me(), codes });
    return code || null;
  }
  // The copy's stickers (match: which), for the tech sheet offline.
  async function copyStickers(eventId, match) {
    const copy = Store && await Store.get("kv", "event:" + eventId).catch(() => null);
    return copy ? copy.stickers.filter(match) : [];
  }
  // A sticker issued (or printed offline) into the copy, so it checks offline too.
  async function addCopySticker(eventId, st) {
    if (!Store || !eventId || !off.copies[eventId]) return;
    const copy = await Store.get("kv", "event:" + eventId).catch(() => null);
    if (!copy) return;
    copy.stickers = copy.stickers.filter((s) => s.code !== st.code).map((s) => (st.replaces && st.replaces(s) ? Object.assign({}, s, { voidedAt: st.issuedAt, voidReason: "replaced", replacedBy: st.code }) : s));
    copy.stickers.push(Object.assign({}, st, { replaces: undefined }));
    await Store.put("kv", "event:" + eventId, copy);
    off.copies[eventId] = copyInfo(copy);
  }
  // A sheet saved (or synced) into the copy.
  async function updateCopySheet(eventId, s) {
    if (!Store || !off.copies[eventId]) return;
    const copy = await Store.get("kv", "event:" + eventId).catch(() => null);
    if (!copy) return;
    const list = copy.bundle.techSheets || (copy.bundle.techSheets = []);
    const i = list.findIndex((x) => x.carNumber === s.carNumber);
    if (i >= 0) list[i] = s; else list.push(s);
    if (s.status === "passed" || s.status === "failed") copy.bundle.entries.forEach((x) => { if (x.entry.car_number === s.carNumber) x.entry.tech_status = s.status; });
    await Store.put("kv", "event:" + eventId, copy);
    off.copies[eventId] = copyInfo(copy);
  }

  // ---- The queue: changes waiting to sync ----
  let opSeq = 0;
  async function putOp(op) {
    if (!op.key) op.key = String(Date.now()).padStart(15, "0") + "-" + String(++opSeq).padStart(4, "0");
    const value = Object.assign({}, op);
    delete value.key;
    await Store.put("queue", op.key, value);
    if (!off.queue.includes(op)) off.queue.push(op);
    if (ui.eventServer) showEvent(ui.eventServer);
  }
  async function dropOp(op) {
    await Store.del("queue", op.key);
    off.queue = off.queue.filter((q) => q !== op);
    if (ui.eventServer) showEvent(ui.eventServer);
  }
  const sheetOp = (eventId, car) => off.queue.find((q) => q.type === "sheet" && q.event === eventId && q.car === car);
  // The event as shown: the server's (or the copy's), with this device's sheets waiting to sync.
  function showEvent(bundle) {
    ui.eventServer = bundle;
    const b = Object.assign({}, bundle, { techSheets: (bundle.techSheets || []).slice(), entries: bundle.entries.map((x) => Object.assign({}, x, { entry: Object.assign({}, x.entry) })) });
    off.queue.filter((q) => q.type === "sheet" && q.event === bundle.event.id).forEach((q) => {
      const i = b.techSheets.findIndex((x) => x.carNumber === q.car);
      // In conflict: the server's stays shown, marked, until the scrutineer picks.
      if (q.conflict) { if (i >= 0) b.techSheets[i] = Object.assign({}, b.techSheets[i], { conflict: true }); return; }
      const local = Object.assign({}, q.local, { local: true, syncError: q.error || null });
      if (i >= 0) b.techSheets[i] = local; else b.techSheets.push(local);
      if (local.status === "passed" || local.status === "failed") b.entries.forEach((x) => { if (x.entry.car_number === q.car) x.entry.tech_status = local.status; });
    });
    ui.event = b;
  }
  // Saving a sheet with no connection: onto this device, to sync later (one change per car:
  // the latest, from the server's version the first one started from).
  async function saveSheetOffline(t, p) {
    if (!Store) return say("fail", "No connection, and this browser can't keep changes offline: the sheet isn't saved."), false;
    const ev = ui.event.event;
    const old = sheetOp(ev.id, t.entry.car_number);
    if (old && old.conflict) return say("fail", "Car #" + t.entry.car_number + "'s offline changes conflict with the server's: resolve that first."), false;
    p = Object.assign({}, p, { offlineAt: new Date().toISOString() });
    if (p.competitor === undefined) delete p.competitor;
    // (A team's sheet imported in an earlier offline save stays in.)
    if (old && old.p.competitor && !p.competitor) p.competitor = old.p.competitor;
    const signer = p.finish ? signerFor(ev.body_id, ev.discipline) : null;
    const local = { id: t.sheetId, event: ev.id, carNumber: t.entry.car_number, entry: t.entry.id, templateId: t.templateId, template: t.template, variant: t.variant,
      header: t.header, competitor: t.competitor, status: p.finish === "pass" ? "passed" : p.finish === "fail" ? "failed" : "inspecting",
      inspection: Object.assign({}, t.inspection, p.finish ? { result: p.finish, signatures: Object.assign({}, t.inspection.signatures,
        { scrutineer: { name: signer ? signer.name : me(), license: signer ? signer.license_number || signer.license : null, email: me(), at: p.offlineAt } }) } : {}),
      updatedAt: old ? old.base : t.baseUpdatedAt, inspectedBy: me(), inspectedAt: p.offlineAt };
    const op = old || { type: "sheet", event: ev.id, car: t.entry.car_number, email: me(), base: t.baseUpdatedAt };
    Object.assign(op, { p, local: JSON.parse(JSON.stringify(local)), at: p.offlineAt, error: null });
    await putOp(op);
    t.competitorImported = false;
    t.localSaved = true;
    if (p.finish) { t.status = local.status; t.inspection.result = p.finish; }
    t.savedState = sheetState(t);
    say("pass", (p.finish ? "Car " + t.entry.car_number + " " + (p.finish === "pass" ? "passed" : "failed") + " -- " : "") +
      "saved on this device (offline): it syncs once back online." + (p.finish === "pass" ? " Its stickers can be printed below." : ""));
    if (p.finish === "fail") ui.techSheet = null;
    render();
    return true;
  }
  // A sticker printed offline: under one of the codes reserved for this event, recorded on the
  // server when this device syncs (until then it's only in this device's offline copy).
  async function issueStickerOffline(p) {
    const t = ui.techSheet, ev = ui.event.event;
    if (!Store) return say("fail", "No connection: the sticker can't be issued.");
    if (sheetDirty()) return say("fail", "Save the sheet first.");
    const code = await takeCode(ev.id);
    if (!code) return say("fail", "No sticker codes left on this device to print offline: they're reserved when the event is downloaded for offline (online).");
    const now = new Date().toISOString();
    const disc = (ui.disciplines || []).find((d) => d.body_id === ev.body_id && d.id === ev.discipline);
    const sameItem = (s) => !s.voidedAt && s.kind === p.kind && (p.kind === "car" || s.item === p.item);
    const st = { code, kind: p.kind, item: p.item || null, techSheet: t.sheetId, event: ev.id, eventName: ev.name, body: ev.body_id, bodyName: bodyName(ev.body_id),
      discipline: ev.discipline, disciplineName: disciplineName(ev.body_id, ev.discipline), disciplineShort: ev.discipline ? (disc && disc.short) || String(ev.discipline).toUpperCase() : "",
      season: p.kind === "gear" ? Number(String(ev.starts_on).slice(0, 4)) : null, snapshot: localSnapshot(t, p), issuedBy: me(), issuedAt: now, voidedAt: null, offline: true };
    await putOp({ type: "sticker", event: ev.id, car: t.entry.car_number, email: me(), at: now,
      p: Object.assign({ kind: p.kind, item: p.item, label: p.label, code, offlineAt: now }, t.sheetId ? { techSheet: t.sheetId } : { event: ev.id, carNumber: t.entry.car_number }) });
    // The one it replaces is void, as the server will have it.
    (t.stickers || []).forEach((s) => { if (sameItem(s)) Object.assign(s, { voidedAt: now, voidReason: "replaced", replacedBy: code }); });
    t.stickers = (t.stickers || []).concat(st);
    await addCopySticker(ev.id, Object.assign({}, st, { replaces: sameItem }));
    Stickers.printDialog([st]);
    render();
  }
  // What a sticker printed offline vouches for -- as the server's issue_sticker snapshots it.
  function localSnapshot(t, p) {
    const h = t.header || {};
    if (p.kind === "car") {
      const pics = [].concat(((t.competitor || {}).pictures || {}).car || [], (t.inspection.pictures || {}).car || []);
      return { carNumber: t.entry.car_number, class: h.class, make: h.make, model: h.model, year: h.year, driver: h.driver, codriver: h.codriver,
        photos: pics.filter((x) => x && x.sha256).map((x) => ({ sha256: x.sha256, kind: "car" })) };
    }
    const res = t.inspection.items[p.item] || {}, dec = ((t.competitor || {}).items || {})[p.item] || {};
    const row = TechSheet.lines(t.template, t.variant).flatMap((g) => g.rows).find((r) => r.key === p.item);
    const gear = Object.assign({}, dec.gear, res.gear);
    const photos = [].concat(dec.photos || [], res.photos || []).filter((x) => !(res.removedPhotos || []).includes(x.sha256)).map((x) => ({ sha256: x.sha256, kind: x.kind === "tag" ? "tag" : "item" }));
    const codriver = /\.codriver$/.test(p.item);
    return { category: gear.category || (row && row.item.gear), label: p.label || p.item, occupant: codriver ? "codriver" : /\.driver$/.test(p.item) ? "driver" : null,
      gear, photos, carNumber: t.entry.car_number, driver: codriver ? h.codriver : h.driver };
  }

  // ---- Syncing, in order (photos first: the sheets and stickers use them) ----
  async function syncQueue() {
    if (off.syncing || off.on || !Store || !ui.session || ui.session.offline) return;
    const waiting = off.queue.filter((q) => !q.conflict && !q.error);
    if (!waiting.length) return;
    off.syncing = true;
    render();
    // A car with a change that couldn't sync: its later ones wait too (its stickers need its sheet).
    const blocked = new Set(off.queue.filter((q) => q.conflict || q.error).map((q) => q.event + "#" + q.car));
    let done = 0;
    try {
      for (const q of waiting.filter((x) => x.type === "photo").concat(waiting.filter((x) => x.type !== "photo"))) {
        const car = q.event + "#" + q.car;
        if (q.type !== "photo" && blocked.has(car)) continue;
        try {
          if (q.type === "photo") await syncPhoto(q);
          else if (q.type === "sheet") await syncSheet(q);
          else await syncSticker(q);
          await dropOp(q);
          done++;
        } catch (e) {
          if (isNetworkError(e)) { off.on = true; break; }
          if (q.type === "sheet" && isConflict(e)) {
            // (Its earlier sync went through, only the answer was lost: nothing to resolve.)
            if (await sameAsServer(q)) { await dropOp(q); done++; continue; }
            q.conflict = e.message;
          } else q.error = (e && e.message) || String(e);
          await putOp(q);
          blocked.add(car);
        }
      }
    } finally { off.syncing = false; }
    if (done) {
      say("pass", done + " change" + (done === 1 ? "" : "s") + " made offline synced.");
      if (ui.event && !ui.techSheet && !ui.resolve) await openEvent(ui.event.event.id, true);
      loadEventsOnly();
    }
    render();
  }
  async function syncPhoto(q) {
    const blob = await Store.get("photos", q.sha);
    if (!blob) return;
    const { error } = await sb.storage.from(TECH_BUCKET).upload(q.sha, blob, { contentType: blob.type || "image/jpeg", upsert: false });
    if (error && !/exist|duplicate/i.test(error.message || "") && String(error.statusCode) !== "409") throw error;
  }
  async function syncSheet(q) {
    const s = await rpc("save_tech_sheet", { p_event: q.event, p: Object.assign({}, q.p, { baseUpdatedAt: q.base }) });
    await updateCopySheet(q.event, s);
    const t = ui.techSheet;
    if (t && t.entry.event_id === q.event && t.entry.car_number === q.car) Object.assign(t, { baseUpdatedAt: s.updatedAt || "", sheetId: s.id, status: s.status, localSaved: false });
  }
  async function syncSticker(q) {
    const st = await rpc("issue_sticker", { p: q.p });
    await addCopySticker(q.event, st);
    const t = ui.techSheet;
    if (t && t.stickers) t.stickers = t.stickers.map((s) => (s.code === st.code ? st : s));
  }
  // The server's sheet for a car, now.
  async function serverSheet(eventId, car) {
    const bundle = await rpc("event_bundle", { p_event: eventId });
    if (ui.event && ui.event.event.id === eventId) showEvent(bundle);
    return (bundle.techSheets || []).find((s) => s.carNumber === car) || null;
  }
  const sheetContent = (s) => stable({ header: s.header || {}, variant: s.variant || null, items: (s.inspection || {}).items || {}, corrections: (s.inspection || {}).corrections || "",
    pictures: (s.inspection || {}).pictures || {} });
  async function sameAsServer(q) {
    const s = await serverSheet(q.event, q.car).catch(() => null);
    if (!s || sheetContent(s) !== sheetContent({ header: q.p.header, variant: q.p.variant, inspection: q.p.inspection })) return false;
    if (q.p.finish && s.status !== (q.p.finish === "pass" ? "passed" : "failed")) return false;
    await updateCopySheet(q.event, s);
    return true;
  }
  // A save refused online because the sheet changed meanwhile: kept as a conflict to resolve.
  async function sheetConflict(t, p, e) {
    const ev = ui.event.event;
    const old = sheetOp(ev.id, t.entry.car_number);
    const op = old || { type: "sheet", event: ev.id, car: t.entry.car_number, email: me(), base: t.baseUpdatedAt };
    Object.assign(op, { p, conflict: e.message, error: null, at: new Date().toISOString(),
      local: { carNumber: t.entry.car_number, templateId: t.templateId, template: t.template, variant: t.variant, header: t.header, competitor: t.competitor,
        inspection: JSON.parse(JSON.stringify(t.inspection)), status: t.status, updatedAt: t.baseUpdatedAt } });
    if (Store) await putOp(op);
    closeTechSheet();
    await openResolve(op);
  }

  // ---- Resolving a conflict: the server's version and this device's, line by line ----
  // ui.resolve: { op, server (its sheet now), rows: [{ id, kind, key, label, theirs, mine }], choice: { id: "theirs" | "mine" }, finish }
  async function openResolve(op) {
    let server;
    try { server = await serverSheet(op.event, op.car); }
    catch (e) { return isNetworkError(e) ? say("fail", "Resolving needs a connection: it compares with the server's sheet.") : fail(e); }
    ui.resolve = { op, server, rows: server ? sheetDiffs(server, op.local) : [], choice: {}, finish: false };
    render();
    setTimeout(() => { const el = document.getElementById("resolve-panel"); if (el) el.scrollIntoView({ behavior: "smooth", block: "start" }); }, 0);
  }
  const RESULT_LABEL = { pass: "Pass", fail: "Fail", na: "N/A" };
  function lineSummary(it) {
    if (!it) return "not checked";
    return [RESULT_LABEL[it.result] || "not checked", it.note ? "“" + it.note + "”" : null, (it.photos || []).length ? it.photos.length + " photo" + (it.photos.length === 1 ? "" : "s") : null,
      it.gear ? "gear details entered" : null, it.sticker ? "sticker " + Stickers.fmtCode(it.sticker.code) : null].filter(Boolean).join(" · ");
  }
  function sheetDiffs(server, mine) {
    const rows = [];
    const tpl = server.template || mine.template || {};
    const differ = (a, b) => stable(a === undefined ? null : a) !== stable(b === undefined ? null : b);
    const hs = server.header || {}, hm = mine.header || {};
    (tpl.header || []).map((f) => f.id).concat(Object.keys(hs), Object.keys(hm)).filter((k, i, all) => all.indexOf(k) === i).forEach((k) => {
      if (differ(hs[k] || "", hm[k] || "")) rows.push({ id: "h:" + k, kind: "header", key: k, label: ((tpl.header || []).find((f) => f.id === k) || {}).label || k, theirs: hs[k] || "—", mine: hm[k] || "—" });
    });
    if (differ(server.variant, mine.variant)) rows.push({ id: "variant", kind: "variant", label: "Sheet variant", theirs: server.variant || "—", mine: mine.variant || "—" });
    const is = (server.inspection || {}).items || {}, im = (mine.inspection || {}).items || {};
    const labels = {};
    TechSheet.lines(tpl, server.variant || mine.variant).forEach((g) => g.rows.forEach((r) => { labels[r.key] = (g.section && g.section.title ? g.section.title + " -- " : "") + r.label; }));
    Object.keys(labels).concat(Object.keys(is), Object.keys(im)).filter((k, i, all) => all.indexOf(k) === i).forEach((k) => {
      if (differ(is[k], im[k])) rows.push({ id: "i:" + k, kind: "item", key: k, label: labels[k] || k, theirs: lineSummary(is[k]), mine: lineSummary(im[k]) });
    });
    const cs = (server.inspection || {}).corrections || "", cm = (mine.inspection || {}).corrections || "";
    if (cs !== cm) rows.push({ id: "corrections", kind: "corrections", label: "Corrections required", theirs: cs || "—", mine: cm || "—" });
    const ps = (server.inspection || {}).pictures || {}, pm = (mine.inspection || {}).pictures || {};
    if (differ(ps, pm)) {
      const n = (x) => Object.values(x).reduce((a, l) => a + (Array.isArray(l) ? l.length : 0), 0);
      rows.push({ id: "pictures", kind: "pictures", label: "Car photos", theirs: n(ps) + " photos", mine: n(pm) + " photos" });
    }
    return rows;
  }
  async function saveResolved() {
    const r = ui.resolve, server = r.server, mine = r.op.local, op = r.op;
    if (r.rows.some((row) => !r.choice[row.id])) return say("fail", "Pick, for each difference, which version to keep.");
    const header = Object.assign({}, server.header);
    const insp = server.inspection || {};
    const items = JSON.parse(JSON.stringify(insp.items || {}));
    let corrections = insp.corrections || "", pictures = insp.pictures || {}, variant = server.variant;
    r.rows.filter((row) => r.choice[row.id] === "mine").forEach((row) => {
      if (row.kind === "header") { if (mine.header[row.key] == null) delete header[row.key]; else header[row.key] = mine.header[row.key]; }
      if (row.kind === "variant") variant = mine.variant;
      if (row.kind === "item") { const it = (mine.inspection.items || {})[row.key]; if (it) items[row.key] = it; else delete items[row.key]; }
      if (row.kind === "corrections") corrections = mine.inspection.corrections || "";
      if (row.kind === "pictures") pictures = mine.inspection.pictures || {};
    });
    const finish = r.finish && op.p.finish ? op.p.finish : undefined;
    if (finish === "pass" && TechSheet.counts(server.template, variant, { items }).fail) return say("fail", "Lines are marked Fail in the version picked: it can't be signed off as Passed.");
    const p = { carNumber: op.car, template: server.templateId || undefined, header, variant, seenSubmittedAt: (server.competitor && server.competitor.submittedAt) || "",
      inspection: { items, corrections, pictures }, baseUpdatedAt: server.updatedAt || "", finish, signAs: finish ? op.p.signAs : undefined,
      // (Signed when it was, offline.)
      offlineAt: finish ? op.p.offlineAt : undefined };
    try {
      const s = await rpc("save_tech_sheet", { p_event: op.event, p });
      if (Store && op.key) await dropOp(op);
      await updateCopySheet(op.event, s);
      ui.resolve = null;
      say("pass", "Car #" + op.car + "'s sheet saved with the versions you picked" + (finish ? ", and signed off as " + (finish === "pass" ? "Passed" : "Failed") : "") + ".");
      await openEvent(op.event, true);
      syncQueue();
    } catch (e) {
      if (isConflict(e)) { say("fail", "It changed on the server again meanwhile: compare again."); return openResolve(op); }
      fail(e);
    }
  }
  async function discardOp(op, question) {
    if (question && !confirm(question)) return;
    await dropOp(op);
    if (ui.resolve && ui.resolve.op === op) ui.resolve = null;
    say("pass", "Discarded.");
    if (ui.event) openEvent(ui.event.event.id, true);
    syncQueue();
  }
  function renderResolve() {
    const r = ui.resolve, op = r.op, s = r.server;
    const title = h("div", { class: "account-card-title" }, ["Car #" + op.car + " -- this device's changes and the server's"]);
    const close = btn("Back to the event", () => { ui.resolve = null; render(); }, "small secondary");
    const discard = btn("Discard this device's changes", () => discardOp(op, "Discard car #" + op.car + "'s changes made on this device? The server's sheet stays as it is."), "small secondary");
    if (!s) return h("div", { class: "account-card", id: "resolve-panel" }, [title, desc("The server has no sheet for this car any more."), actions(discard, close)]);
    const by = s.inspectedBy || s.submittedBy;
    const intro = desc("The sheet changed on the server since this device's version (" + [by ? "by " + by : null, s.updatedAt ? when(s.updatedAt) : null].filter(Boolean).join(", ") +
      "). Nothing was overwritten: pick, for each difference, which version to keep, then save.");
    if (s.status === "passed" || s.status === "failed") {
      const sig = ((s.inspection || {}).signatures || {}).scrutineer;
      return h("div", { class: "account-card", id: "resolve-panel" }, [title,
        h("p", { class: "verdict warn" }, ["The server's sheet is signed off as " + (s.status === "passed" ? "Passed" : "Failed") + (sig ? " by " + sig.name + (sig.at ? ", " + when(sig.at) : "") : "") +
          ": this device's changes can't go on a signed sheet. What differs:"]),
        r.rows.length ? h("ul", { class: "account-records" }, r.rows.map((row) => h("li", {}, [h("strong", {}, [row.label]), ": server -- " + row.theirs + "; this device -- " + row.mine]))) : desc("Only the sign-off."),
        actions(discard, close)]);
    }
    const pickAll = (v) => { r.rows.forEach((row) => { r.choice[row.id] = v; }); render(); };
    const choice = (row, v, text) => btn(text, () => { r.choice[row.id] = v; render(); }, r.choice[row.id] === v ? "small" : "small secondary");
    const verdict = op.p.finish ? (op.p.finish === "pass" ? "Passed" : "Failed") : null;
    return h("div", { class: "account-card", id: "resolve-panel" }, [title, intro,
      r.rows.length ? actions(btn("Keep all the server's", () => pickAll("theirs"), "small secondary"), btn("Keep all this device's", () => pickAll("mine"), "small secondary")) : desc("The lines are the same: only the sign-off differs."),
      r.rows.map((row) => h("div", { class: "account-entry resolve-row" }, [
        h("span", { class: "account-entry-main" }, [h("strong", {}, [row.label]),
          h("span", { class: "element-desc" }, [" · server: " + row.theirs]), h("span", { class: "element-desc" }, [" · this device: " + row.mine])]),
        choice(row, "theirs", "Server's"), choice(row, "mine", "This device's"),
      ])),
      // A verdict is never merged on its own: the scrutineer ticks it.
      verdict ? h("label", { class: "account-checks" }, [h("input", { type: "checkbox", checked: r.finish, onchange: (e) => { r.finish = e.target.checked; } }),
        " Also sign it off as " + verdict + ", as done on this device" + (op.p.offlineAt ? " (" + when(op.p.offlineAt) + ")" : "")]) : null,
      actions(btn("Save", saveResolved, "small"), discard, close),
    ]);
  }

  // ---- On the event's page ----
  // Checking a sticker at the event (online, or from the offline copy).
  function checkSticker() {
    Stickers.scanDialog(async (code) => {
      let d;
      try { d = await lookupSticker(code); } catch (e) { return fail(e); }
      if (!d) return say("fail", "There's no sticker " + Stickers.fmtCode(code) + " -- check the code printed under the QR code.");
      if (d.kind === "gear" && !ui.stickerCatalog) ui.stickerCatalog = await TechSheet.loadCatalog().catch(() => null);
      const overlay = h("div", { class: "sticker-dialog-backdrop", onclick: (e) => { if (e.target === overlay) overlay.remove(); } }, [h("div", { class: "sticker-dialog", role: "dialog", "aria-label": "Sticker" }, [
        Stickers.view(d, { photoUrl: techPhotoUrl, standardLabel: stickerStandard, lines: TechSheet.lines,
          onVoid: !off.on && !d.offlineAsOf && d.staff && canIn(d.body, d.discipline, "void_stickers") ? () => { overlay.remove(); voidSticker(d.code); } : null }),
        actions(btn("Close", () => overlay.remove(), "small secondary")),
      ])]);
      document.body.append(overlay);
    });
  }
  // A sticker from the offline copies on this device, shaped like sticker_view()'s answer.
  async function offlineSticker(code) {
    if (!Store) return null;
    const copies = (await Store.all("kv").catch(() => [])).filter((x) => x.key.startsWith("event:")).map((x) => x.value);
    for (const c of copies) {
      const s = c.stickers.find((x) => x.code === code);
      if (!s) continue;
      const ev = c.bundle.event;
      const atEvent = s.event === ev.id ? ev : null;
      const status = s.voidedAt ? "void" : s.kind === "gear" && s.season && !s.seasonless && s.season < new Date().getFullYear() ? "expired"
        : s.kind === "car" && atEvent && isoDay(0) > isoDay(1, atEvent.ends_on) ? "expired" : "valid";
      const sh = s.kind === "car" ? (c.bundle.techSheets || []).find((x) => (s.techSheet && x.id === s.techSheet) || x.carNumber === (s.snapshot || {}).carNumber) : null;
      const acc = (ui.accreditations || []).find((a) => a.email === s.issuedBy && a.body_id === s.body);
      return Object.assign({}, s, { status, staff: true, inspector: { name: acc ? acc.name : s.issuedBy, license: acc ? acc.license_number : null },
        event: atEvent ? { name: atEvent.name, location: atEvent.location, startsOn: atEvent.starts_on, endsOn: atEvent.ends_on } : null,
        sheet: sh ? { status: sh.status, variant: sh.variant, template: sh.template, signatures: (sh.inspection || {}).signatures || {},
          results: Object.fromEntries(Object.entries((sh.inspection || {}).items || {}).map(([k, v]) => [k, v && v.result])) } : undefined,
        offlineAsOf: s.offline ? s.issuedAt : c.savedAt });
    }
    return null;
  }
  // The event's offline card: download / refresh, what's kept, what waits to sync.
  function renderOffline(b, myRole) {
    if (!Store || SITE !== "scrutineering") return [];
    const ev = b.event, copy = off.copies[ev.id];
    const mine = off.queue.filter((q) => q.event === ev.id);
    const waiting = mine.filter((q) => !q.conflict && !q.error).length;
    const out = [];
    if (off.on) out.push(h("p", { class: "verdict warn" }, [copy
      ? "Offline: working from this device's copy of the event (from " + when(copy.savedAt) + "). What you save stays on this device and syncs once back online."
      : "Offline: this event isn't downloaded on this device, so its sheets can't be saved here -- download it for offline once back online."]));
    out.push(h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Offline copy"]),
      copy ? desc([copy.cars + " cars", copy.sheets + " tech sheets", copy.stickers + " stickers", copy.photos + " photos",
        myRole ? (off.codes[ev.id] || []).length + " sticker codes to print offline" : null, "as of " + when(copy.savedAt)].filter(Boolean).join(" · "))
        : desc("Download this event to work without a connection: its cars and tech sheets, the stickers valid here and their photos stay on this device, refreshed every few minutes while online."),
      waiting ? desc(waiting + " change" + (waiting === 1 ? "" : "s") + " made offline waiting to sync" + (off.syncing ? " -- syncing…" : off.on ? ", once back online." : ".")) : null,
      actions(
        !off.on ? btn(copy ? "Refresh now" : "Download for offline", () => downloadEvent(ev.id), copy ? "small secondary" : "small") : null,
        waiting && !off.on && !off.syncing ? btn("Sync now", syncQueue, "small") : null,
        copy && !off.on ? btn("Remove from this device", () => removeCopy(ev.id), "small secondary") : null),
    ]));
    // What couldn't sync: a conflict to resolve, or the server's reason.
    const stuck = mine.filter((q) => q.conflict || q.error);
    if (stuck.length) out.push(h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Couldn't sync (" + stuck.length + ")"]),
      stuck.map((q) => h("div", { class: "account-entry" }, [
        h("span", { class: "account-entry-main" }, [h("strong", {}, [q.type === "sticker" ? "Sticker " + Stickers.fmtCode(q.p.code) + ", car #" + q.car : q.type === "photo" ? "A photo" : "Car #" + q.car + "'s sheet"]),
          h("span", { class: "element-desc" }, [" · " + (q.conflict ? "it changed on the server since this device's version" : q.error)])]),
        q.conflict ? btn("Compare and resolve", () => (off.on ? say("fail", "Resolving needs a connection.") : openResolve(q)), "small") : null,
        q.error && !off.on ? btn("Retry", async () => { q.error = null; await putOp(q); syncQueue(); }, "small secondary") : null,
        btn("Discard", () => discardOp(q, q.type === "sticker" ? "Discard sticker " + Stickers.fmtCode(q.p.code) + "? It was printed offline and isn't recorded: peel it off the item." :
          q.type === "sheet" ? "Discard car #" + q.car + "'s changes made on this device?" : "Discard this photo?"), "small secondary"),
      ])),
    ]));
    return out;
  }
  // Every minute, online: sync what waits, check a connection that came back, and refresh the
  // offline copies (every 5 minutes) of the events not over.
  setInterval(async () => {
    if (!ui.session || !Store) return;
    if (off.on || ui.session.offline) { if (navigator.onLine) backOnline(); return; }
    syncQueue();
    for (const [id, c] of Object.entries(off.copies)) {
      if (Date.now() - Date.parse(c.savedAt) > 5 * 60 * 1000 && isoDay(0) <= isoDay(1, c.endsOn)) await downloadEvent(id, true);
    }
  }, 60 * 1000);

  function progress(e) {
    const done = e.passed + e.failed;
    return h("div", { class: "account-progress", title: e.passed + " passed, " + e.failed + " failed, " + e.pending + " to inspect" }, [
      h("div", { class: "account-progress-bar" }, [
        h("span", { class: "pass", style: "width:" + (e.cars ? (100 * e.passed) / e.cars : 0) + "%" }),
        h("span", { class: "fail", style: "width:" + (e.cars ? (100 * e.failed) / e.cars : 0) + "%" }),
      ]),
      h("span", { class: "element-desc" }, [e.cars ? done + " of " + e.cars + " cars inspected (" + e.passed + " passed, " + e.failed + " failed) · " + e.pending + " to inspect" : "No competitors yet"]),
    ]);
  }
  // Event cards: in Event mode the events a person works (staff), in Admin
  // mode the ones they organize.
  // In date order: the next event first (one under way counts as next), then
  // the past ones, latest first.
  function renderEventCards(list, emptyText) {
    if (!list.length) return [desc(emptyText)];
    const today = isoDay(0);
    const upcoming = list.filter((e) => (e.endsOn || e.startsOn) >= today).sort((a, b) => (a.scrutineeringStartsOn || a.startsOn).localeCompare(b.scrutineeringStartsOn || b.startsOn));
    const past = list.filter((e) => !upcoming.includes(e)).sort((a, b) => b.startsOn.localeCompare(a.startsOn));
    const card = (e) => h("div", { class: "account-card account-event-card", role: "button", tabindex: "0", onclick: () => openFromList(e.id),
      onkeydown: (k) => { if (k.key === "Enter") openFromList(e.id); } }, [
      h("div", { class: "account-card-title" }, [e.name, " · ", bodyName(e.body) + (e.discipline ? " " + (e.disciplineName || disciplineName(e.body, e.discipline)) : ""), e.open ? h("span", { class: "badge pass" }, ["open"]) : null]),
      desc([e.location, "scrutineering " + fmtDate(e.scrutineeringStartsOn), "event " + fmtDate(e.startsOn) + (e.endsOn !== e.startsOn ? " to " + fmtDate(e.endsOn) : ""),
            e.myRole ? (e.myRole === "chief" ? "you: chief scrutineer" : "you: scrutineer") : "organizer"].filter(Boolean).join(" · ")),
      progress(e),
    ]);
    return [
      upcoming.length ? upcoming.map(card) : desc("No upcoming events."),
      past.length ? h("h3", { class: "account-event-title" }, ["Past events"]) : null,
      past.map(card),
    ];
  }
  function openFromList(id) { leaveTechSheet(() => { ui.eventTab = "competitors"; ui.show = {}; openEvent(id); }); }
  // Create an event, or (eventForm.id) edit the open one -- its body stays.
  function renderCreateEvent() {
    const editing = !!eventForm.id;
    const bodies = organizerBodies();
    if (!bodies.length) return null;
    if (!editing && !bodies.some((b) => b.id === eventForm.body)) eventForm.body = bodies[0].id;
    const set = (k) => (v) => { eventForm[k] = v; };
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, [editing ? "Edit the event" : "Create an event"]),
      h("div", { class: "field-row" }, [
        editing ? field("Sanctioning body", input({ value: bodyName(eventForm.body), disabled: true }, () => {}))
          : field("Sanctioning body", select(bodies.map((b) => [b.id, b.name]), eventForm.body, (v) => { eventForm.body = v; eventForm.discipline = ""; render(); })),
        // A body with disciplines: the event is one discipline's (its scrutineers sign under theirs).
        disciplinesOf(eventForm.body).length ? field("Discipline", select([["", "— pick —"]].concat(disciplinesOf(eventForm.body).map((d) => [d.id, d.name])), eventForm.discipline || "", (v) => { eventForm.discipline = v; })) : null,
        field("Name", input({ value: eventForm.name }, set("name"))),
        field("Location", input({ value: eventForm.location }, set("location"))),
      ]),
      h("div", { class: "field-row" }, [
        field("Scrutineering starts", dateInput(eventForm.scrutineeringStartsOn, set("scrutineeringStartsOn"))),
        field("Event starts", dateInput(eventForm.startsOn, set("startsOn"))),
        field("Event ends", dateInput(eventForm.endsOn, set("endsOn"))),
      ]),
      h("div", { class: "field" }, [
        h("label", {}, ["Also accepts logbooks from"]),
        h("div", { class: "account-checks" }, ui.bodies.filter((b) => b.id !== eventForm.body && !b.deleted_at).map((b) => h("label", {}, [
          h("input", { type: "checkbox", checked: eventForm.acceptedBodies.includes(b.id), onchange: (e) => {
            eventForm.acceptedBodies = e.target.checked ? eventForm.acceptedBodies.concat(b.id) : eventForm.acceptedBodies.filter((x) => x !== b.id);
          } }), " " + b.name,
        ]))),
      ]),
      actions(btn(editing ? "Save changes" : "Create event", saveEvent),
        btn("Cancel", () => { Object.assign(eventForm, blankEvent()); ui.show.editEvent = false; toggle("createEvent", false); }, "secondary")),
    ]);
  }
  // A form opened by its button (ui.show), and closed by Cancel or the button again.
  function toggle(key, on) {
    ui.show[key] = on === undefined ? !ui.show[key] : on;
    render();
  }
  function renderAddCompetitor() {
    const set = (k) => (v) => { entryForm[k] = v; };
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Add a competitor"]),
      h("div", { class: "field-row" }, [
        field("Car number", input({ value: entryForm.carNumber }, set("carNumber"))),
        field("Driver", input({ value: entryForm.driver }, set("driver"))),
        field("Codriver", input({ value: entryForm.codriver }, set("codriver"))),
        field("Class", input({ value: entryForm.class }, set("class"))),
        field("Email", input({ value: entryForm.email, inputmode: "email" }, set("email"))),
      ]),
      h("div", { class: "field-row" }, [
        field("Logbook (digital number)", input({ value: entryForm.logbook, placeholder: "leave empty if none" }, set("logbook"))),
        field("or the car: make", input({ value: entryForm.make }, set("make"))),
        field("Model", input({ value: entryForm.model }, set("model"))),
        field("Year", input({ value: entryForm.year }, set("year"))),
      ]),
      actions(btn("Add competitor", addEntry, "small"), btn("Close", () => toggle("addCompetitor", false), "small secondary")),
    ]);
  }
  // ---- Bulk import from MotorsportReg ---------------------------------------
  // MSR's entry list export (CSV): one row per competitor -- registration
  // status, number, name, email, year / make / model / color, class. Read
  // here, checked (numbers taken twice, cars already entered), then saved
  // one entry at a time. ui.msr: { file, rows, skipNew }.
  function parseCsv(text) {
    const rows = [];
    let row = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); cell = "";
        if (row.some((x) => x.trim() !== "")) rows.push(row);
        row = [];
      } else cell += c;
    }
    row.push(cell);
    if (row.some((x) => x.trim() !== "")) rows.push(row);
    return rows;
  }
  // "DORU CARAENI" / "kevin dennis" -> "Doru Caraeni" / "Kevin Dennis"; mixed case is left alone.
  function tidyName(s) {
    const t = (s || "").replace(/\s+/g, " ").trim();
    if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
    return t.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }
  function msrRows(text) {
    const table = parseCsv(text.replace(/^﻿/, ""));
    if (table.length < 2) throw new Error("That file has no competitors in it.");
    const head = table[0].map((x) => x.trim().toLowerCase());
    const col = (...tests) => head.findIndex((x) => tests.some((t) => (t instanceof RegExp ? t.test(x) : x === t)));
    const c = {
      status: col(/^registration status$/, /status/), number: col("no.", "no", "number", "car number", /^car ?#$/, "#"),
      name: col(/^full name/, "name", "driver"), first: col("first name"), last: col("last name"), email: col("e-mail", "email", /e-?mail/),
      year: col("year"), make: col("make"), model: col("model"), color: col("color", "colour"),
      cls: col(/^class \(long/, /^class/), codriver: col(/co-?driver/),
    };
    if (c.number < 0 || (c.name < 0 && c.first < 0)) throw new Error("That doesn't look like a MotorsportReg entry list: it needs the number (No.) and name columns.");
    const get = (r, i) => (i >= 0 ? (r[i] || "").replace(/\s+/g, " ").trim() : "");
    return table.slice(1).map((r) => {
      const year = get(r, c.year);
      return {
        status: get(r, c.status), carNumber: get(r, c.number),
        driver: tidyName(c.name >= 0 ? get(r, c.name) : get(r, c.first) + " " + get(r, c.last)),
        codriver: tidyName(get(r, c.codriver)), email: get(r, c.email).toLowerCase(), class: get(r, c.cls),
        vehicle: { year: /^[1-9]\d{3}$/.test(year) ? year : "", make: get(r, c.make), model: get(r, c.model), color: get(r, c.color) },
        include: true,
      };
    }).filter((x) => x.carNumber || x.driver);
  }
  function chooseMsrFile() {
    const fileInput = h("input", { type: "file", accept: ".csv,text/csv", onchange: async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try { ui.msr = { file: file.name, rows: msrRows(await file.text()), skipNew: false }; render(); }
      catch (e) { fail(e); }
    } });
    fileInput.click();
  }
  // Each row's problem, if any: no number, or a number another row also has.
  function msrCheck(m) {
    const used = {};
    m.rows.forEach((x) => { if (msrIncluded(m, x)) used[x.carNumber] = (used[x.carNumber] || 0) + 1; });
    return (x) => (!msrIncluded(m, x) ? null : !x.carNumber ? "no number" : used[x.carNumber] > 1 ? "number taken twice -- change one" : null);
  }
  const msrIncluded = (m, x) => x.include && !(m.skipNew && /^new$/i.test(x.status));
  async function importMsr() {
    const m = ui.msr, b = ui.event, problem = msrCheck(m);
    const rows = m.rows.filter((x) => msrIncluded(m, x));
    if (rows.some(problem)) return say("fail", "Fix the rows marked in red first (or untick them).");
    let n = 0, updated = 0;
    try {
      for (const x of rows) {
        ui.busy = "Importing competitors: " + (++n) + " of " + rows.length + "…"; render();
        // A car already entered keeps its logbook, co-driver (MSR has none) and tech status.
        const was = b.entries.find((e) => e.entry.car_number === x.carNumber);
        if (was) updated++;
        await rpc("save_entry", { p_event: b.event.id, p: {
          carNumber: x.carNumber, driver: x.driver, class: x.class, email: x.email,
          codriver: x.codriver || (was && was.entry.codriver) || null,
          logbookId: (was && was.entry.logbook_id) || null,
          vehicle: was && was.entry.logbook_id ? was.entry.vehicle : x.vehicle,
        } });
      }
      ui.busy = null; ui.msr = null; ui.show.msrImport = false;
      await openEvent(b.event.id); loadEventsOnly();
      say("pass", "Imported " + rows.length + " competitors from MotorsportReg" + (updated ? " (" + updated + " already entered, updated)" : "") + ".");
    } catch (e) { ui.busy = null; await openEvent(b.event.id); fail(e); }
  }
  function renderMsrImport() {
    const m = ui.msr;
    const close = () => { ui.msr = null; toggle("msrImport", false); };
    if (!m) {
      return h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Bulk import from MotorsportReg"]),
        desc("In MotorsportReg, export the event's entry list as CSV (with the number, name, email, year, make, model, color and class columns), then choose the file here. You'll see the list before anything is saved."),
        actions(btn("Choose the CSV file", chooseMsrFile, "small"), btn("Close", close, "small secondary")),
      ]);
    }
    const problem = msrCheck(m);
    const existing = (x) => ui.event.entries.find((e) => e.entry.car_number === x.carNumber);
    const sameDriver = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
    const shown = m.rows.filter((x) => msrIncluded(m, x));
    const newOnes = m.rows.filter((x) => /^new$/i.test(x.status)).length;
    const bad = shown.filter(problem).length;
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Bulk import from MotorsportReg -- " + m.file]),
      desc([shown.length + " to import", shown.filter(existing).length ? shown.filter(existing).length + " already entered (updated, keeping their logbook)" : null,
        bad ? bad + " to fix" : null].filter(Boolean).join(" · ")),
      newOnes ? h("label", { class: "account-checks" }, [h("input", { type: "checkbox", checked: m.skipNew, onchange: (e) => { m.skipNew = e.target.checked; render(); } }),
        " Skip the " + newOnes + " registration" + (newOnes === 1 ? "" : "s") + " still \"New\" in MotorsportReg (not confirmed)"]) : null,
      h("table", { class: "account-table msr-table" }, [
        h("tr", {}, ["", "No.", "Driver", "Class", "Car", "Email", ""].map((t) => h("th", {}, [t]))),
        m.rows.map((x, i) => {
          const skipped = !msrIncluded(m, x);
          const p = problem(x);
          return h("tr", { class: skipped ? "msr-skipped" : p ? "msr-problem" : "" }, [
            h("td", {}, [h("input", { type: "checkbox", checked: x.include, title: "Import this row", onchange: (e) => { x.include = e.target.checked; render(); } })]),
            h("td", {}, [h("input", { type: "text", class: "msr-number", value: x.carNumber, "data-id": "msr-" + i, oninput: (e) => { x.carNumber = e.target.value.trim(); render(); restoreFocus("msr-" + i); } })]),
            h("td", {}, [x.driver]),
            h("td", {}, [x.class]),
            h("td", {}, [[x.vehicle.year, x.vehicle.make, x.vehicle.model].filter(Boolean).join(" ") + (x.vehicle.color ? " (" + x.vehicle.color + ")" : "")]),
            h("td", {}, [x.email]),
            h("td", {}, [p ? h("span", { class: "badge req" }, [p]) : /^new$/i.test(x.status) ? h("span", { class: "badge info", title: "Registration not confirmed yet in MotorsportReg" }, ["new"]) : null,
              !p && existing(x) ? (sameDriver(existing(x).entry.driver, x.driver) || !existing(x).entry.driver
                ? h("span", { class: "badge info", title: "Already entered: updated, keeping its logbook and tech status" }, ["update"])
                : h("span", { class: "badge cond", title: "Car " + x.carNumber + " is entered for " + existing(x).entry.driver + " -- importing replaces them" }, ["replaces " + existing(x).entry.driver])) : null]),
          ]);
        }),
      ]),
      actions(btn("Import " + shown.length + " competitors", importMsr, "small"), btn("Choose another file", chooseMsrFile, "small secondary"), btn("Cancel", close, "small secondary")),
    ]);
  }
  function tabs(list, current, onPick) {
    return h("div", { class: "account-tabs", role: "tablist" }, list.map(([id, label]) =>
      h("button", { type: "button", role: "tab", "aria-selected": String(id === current), class: "account-tab" + (id === current ? " on" : ""), onclick: () => onPick(id) }, [label])));
  }
  // The open event. kind "scrutineer" (Event mode): download its logbooks,
  // the cars to inspect and the ones inspected. kind "organize" (Admin
  // mode): its staff and competitor list.
  function renderEvent(kind) {
    const b = ui.event;
    if (!b) return null;
    const ev = b.event;
    const organizer = isOrganizer(ev.body_id);
    const myRole = (b.staff.find((s) => s.email === ui.roles.email) || {}).role;
    const open = eventOpenNow(ev);
    const q = entryFilter.trim().toLowerCase();
    const matches = (x) => !q || [x.entry.car_number, x.entry.driver, x.entry.codriver, x.logbook && x.logbook.digital_number, x.logbook && x.logbook.make, x.logbook && x.logbook.model]
      .some((s) => s && String(s).toLowerCase().includes(q));
    const entries = b.entries.filter((x) => x.entry.tech_status !== "withdrawn" && matches(x));
    const carDesc = (x) => (x.logbook ? carLine(x.logbook) + " · " + x.logbook.digital_number : carLine(x.entry.vehicle || {}) + " · no logbook");
    // With a tech sheet (the event has one): open the car's sheet; without,
    // the plain Passed / Failed of before.
    const hasSheet = eventSheets(b).length > 0 || (b.techSheets || []).length > 0;
    const teamSheet = (x) => (b.techSheets || []).find((s) => s.carNumber === x.entry.car_number && s.competitor);
    // A car's sheet and how far it is: { sheet, c: counts } or null.
    const sheetProgress = (x) => {
      const s = (b.techSheets || []).find((y) => y.carNumber === x.entry.car_number);
      return s && s.template ? { sheet: s, c: TechSheet.counts(s.template, s.variant, s.inspection || { items: {} }) } : null;
    };
    const allChecked = (x) => { const p = sheetProgress(x); return !!p && p.c.total > 0 && p.c.todo === 0; };
    const isReTech = (x) => { const p = sheetProgress(x); return !!p && ((p.sheet.inspection || {}).history || []).length > 0; };
    const entryRow = (x, withButtons) => h("div", { class: "account-entry" }, [
      h("span", { class: "account-car-number" }, ["#" + x.entry.car_number]),
      h("span", { class: "account-entry-main" }, [
        h("strong", {}, [[x.entry.driver, x.entry.codriver].filter(Boolean).join(" / ") || "—"]),
        h("span", { class: "element-desc" }, [" " + carDesc(x) + (x.entry.class ? " · " + x.entry.class : "") + (kind === "organize" && x.entry.email ? " · " + x.entry.email : "")]),
        teamSheet(x) ? h("span", { class: "badge info", title: "The team pre-filled its tech sheet" }, ["team sheet"]) : null,
        (b.annualCars || {})[x.entry.car_number] ? h("span", { class: "badge pass", title: "A valid annual car sticker for this season: its annual inspection passed" }, ["annual sticker"]) : null,
        (() => { const s = (b.techSheets || []).find((y) => y.carNumber === x.entry.car_number);
          return s && s.lockedBy && s.lockedBy !== ui.roles.email ? h("span", { class: "badge cond", title: "Its sheet is open on " + s.lockedBy + "'s device" }, ["open: " + s.lockedBy]) : null; })(),
        // Changed on this device, not synced yet -- or in conflict with the server's.
        (() => { const s = (b.techSheets || []).find((y) => y.carNumber === x.entry.car_number);
          return !s ? null : s.conflict ? h("span", { class: "badge req", title: "Changed on the server since this device's version: compare and resolve (above)" }, ["conflict"])
            : s.syncError ? h("span", { class: "badge req", title: s.syncError }, ["didn't sync"])
            : s.local ? h("span", { class: "badge cond", title: "Saved on this device (offline): it syncs once back online" }, ["not synced"]) : null; })(),
        // Its sheet's progress, until it's signed off.
        x.entry.tech_status === "pending" && sheetProgress(x) ? (() => { const c = sheetProgress(x).c; return h("span", { class: "badge " + (c.fail ? "req" : c.todo ? "info" : "pass") },
          [c.todo ? c.total - c.todo + "/" + c.total + " checked" : "all checked" + (c.fail ? " · " + c.fail + " fail" : "")]); })() : null,
      ]),
      withButtons && hasSheet ? btn("Tech sheet", () => openTechSheet(x), "small secondary") : null,
      x.entry.tech_status === "pending"
        ? (withButtons && !hasSheet && x.logbook && myRole && open && can(ev.body_id, "add_logbook_entries") ? h("span", {}, [btn("Passed", () => inspect(x.entry, true), "small"), " ", btn("Failed", () => inspect(x.entry, false), "small secondary")])
          : h("span", { class: "badge " + (isReTech(x) && !allChecked(x) ? "cond" : "info") }, [allChecked(x) ? "to sign off" : isReTech(x) ? "re-tech" : "to inspect"]))
        : h("span", { class: "badge " + (x.entry.tech_status === "passed" ? "pass" : "req") }, [x.entry.tech_status]),
    ]);
    const filterBox = h("div", { class: "field-row" }, [field("Find a car", input({ value: entryFilter, "data-id": "entry-filter", placeholder: "car number, driver, car…" }, (v) => { entryFilter = v; render(); restoreFocus("entry-filter"); }))]);
    const out = [
      actions(kind === "scrutineer" && !ui.techSheet ? btn("🔳 Check a sticker", checkSticker, "small secondary") : null,
        kind === "scrutineer" && !ui.techSheet && !off.on ? btn("Print the event's stickers", printEventStickers, "small secondary") : null),
      h("h3", { class: "account-event-title" }, [ev.name + " -- " + bodyName(ev.body_id) + (ev.discipline ? " " + disciplineName(ev.body_id, ev.discipline) : "")]),
      desc([fmtDate(ev.starts_on) + (ev.ends_on !== ev.starts_on ? " to " + fmtDate(ev.ends_on) : ""), ev.location,
        "accepts logbooks from " + ev.accepted_bodies.map(bodyName).join(", "),
        open ? "open for records" : "not open for records (scrutineering " + fmtDate(ev.scrutineering_starts_on) + " to the day after " + fmtDate(ev.ends_on) + ")"].filter(Boolean).join(" · ")),
    ];
    // Tech sheets with nobody on the staff who can record Passed / Failed (event_bundle's canSignOff per staff member).
    const signers = b.staff.filter((s) => s.canSignOff);
    const noSigner = hasSheet && (!b.staff.length || (b.staff.some((s) => s.canSignOff !== undefined) && !signers.length));
    if (noSigner) out.push(h("p", { class: "verdict warn" }, [b.staff.length
      ? "Nobody on this event's staff can sign off tech sheets (Passed / Failed): add a scrutineer who can, or give one the \"Sign off tech sheets\" permission" + (ev.discipline ? " for " + disciplineName(ev.body_id, ev.discipline) : "") + "."
      : "This event has no staff yet: add a scrutineer who can sign off tech sheets (Passed / Failed)."]));
    // Adding competitors: one at a time, or (soon) the MotorsportReg list.
    const canAdd = organizer || myRole === "chief";
    const addButtons = canAdd ? actions(
      btn("Add competitor", () => toggle("addCompetitor"), ui.show.addCompetitor ? "small" : "small secondary"),
      kind === "organize" ? btn("Bulk import from MSR", () => toggle("msrImport"), ui.show.msrImport ? "small" : "small secondary") : null,
    ) : null;
    const addForms = canAdd ? [ui.show.addCompetitor ? renderAddCompetitor() : null, kind === "organize" && ui.show.msrImport ? renderMsrImport() : null] : [];
    if (kind === "organize") {
      out.push(tabs([["competitors", "Competitor management"], ["admin", "Admin"]], ui.eventTab, (t) => { ui.eventTab = t; render(); }));
      if (ui.eventTab === "competitors") {
        out.push(addButtons, addForms, filterBox);
        out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Competitors (" + entries.length + ")"]), entries.length ? entries.map((x) => entryRow(x, false)) : desc("None yet.")]));
        return out;
      }
      if (ui.show.editEvent && eventForm.id === ev.id) out.push(renderCreateEvent());
      else if (organizer) out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["The event"]),
        desc([ev.name, ev.location, "scrutineering " + fmtDate(ev.scrutineering_starts_on), "event " + fmtDate(ev.starts_on) + (ev.ends_on !== ev.starts_on ? " to " + fmtDate(ev.ends_on) : ""),
          "accepts logbooks from " + ev.accepted_bodies.map(bodyName).join(", ")].filter(Boolean).join(" · ")),
        actions(btn("Edit event", editEvent, "small secondary")),
      ]));
      out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Staff"]),
        b.staff.length ? h("ul", { class: "account-records" }, b.staff.map((s) => h("li", {}, [
          s.email + (s.role === "chief" ? " -- chief scrutineer" : "") + " ",
          hasSheet && s.canSignOff === false ? h("span", { class: "badge cond", title: "Their accreditation for this event doesn't hold \"Sign off tech sheets\": they fill sheets in and save, someone else records Passed / Failed" }, ["can't sign off"]) : null,
          organizer ? [" ", btn("Remove", () => removeStaff(s.email), "small secondary")] : null,
        ]))) : desc("No staff yet: add the chief scrutineer and the scrutineers working the event."),
        organizer ? h("div", { class: "field-row" }, [
          field("Email", input({ value: staffForm.email, inputmode: "email" }, (v) => { staffForm.email = v; })),
          field("Role", select([["scrutineer", "Scrutineer"], ["chief", "Chief scrutineer"]], staffForm.role, (v) => { staffForm.role = v; })),
        ]) : null,
        organizer ? actions(btn("Add to staff", addStaff, "small")) : null,
      ]));
      // The sheets the event uses -- one per group of classes (X / non-X, formula / GT...): the
      // body's own (or its automatic one, from the ruleset) by default.
      const choices = (ui.techTemplates || []).filter((t) => t.body_id === ev.body_id || (!t.body_id && t.definition && t.definition.bodyId === ev.body_id));
      const sheets = eventSheets(b);
      const ed = ui.sheetsEdit && ui.sheetsEdit.event === ev.id ? ui.sheetsEdit : null;
      out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Tech sheets"]),
        ed ? [
          desc("A car gets the sheet listing its class (event class codes, comma-separated); a sheet with no classes is for all the others. Teams pick theirs in PassTech."),
          ed.rows.map((r, i) => h("div", { class: "field-row event-sheet-row" }, [
            field("Sheet", select(choices.map((t) => [t.id, t.title + (t.body_id ? "" : " (automatic, from ruleset)")]).concat(sheets.filter((t) => !choices.some((c) => c.id === t.id)).map((t) => [t.id, t.title])), r.template, (v) => { r.template = v; })),
            field("Classes", input({ value: r.classes, placeholder: "e.g. X, XS -- empty: all other classes" }, (v) => { r.classes = v; })),
            ed.rows.length > 1 ? btn("Remove", () => { ed.rows.splice(i, 1); render(); }, "small secondary") : null,
          ])),
          actions(
            choices.length > ed.rows.length ? btn("Add a tech sheet", () => { ed.rows.push({ template: (choices.find((c) => !ed.rows.some((r) => r.template === c.id)) || choices[0]).id, classes: "" }); render(); }, "small secondary") : null,
            btn("Save", () => saveEventSheets(ev.id, ed.rows), "small"),
            btn("Use the body's default", () => saveEventSheets(ev.id, []), "small secondary"),
            btn("Cancel", () => { ui.sheetsEdit = null; render(); }, "small secondary"),
          ),
        ] : [
          sheets.length ? h("ul", { class: "account-records" }, sheets.map((t) => h("li", {}, [h("strong", {}, [t.title]), (t.body ? "" : " (automatic, from ruleset)") + sheetClasses(t)])))
            : desc("No tech sheet for this body yet -- add one under its scrutineers in Admin mode."),
          sheets.length ? desc("Scrutineers fill " + (sheets.length > 1 ? "the sheet for each car's class" : "it for each car") + "; teams can pre-fill theirs in PassTech.") : null,
          organizer && choices.length ? actions(btn("Change tech sheets", () => {
            ui.sheetsEdit = { event: ev.id, rows: sheets.length ? sheets.map((t) => ({ template: t.id, classes: (t.classes || []).join(", ") })) : [{ template: choices[0].id, classes: "" }] };
            render();
          }, "small secondary")) : null,
        ],
      ]));
      return out;
    }
    // To inspect; every line checked but not signed off yet (Passed / Failed waits for the
    // scrutineering window); passed; failed.
    const pending = entries.filter((x) => x.entry.tech_status === "pending");
    // Failed, then the team re-submitted what failed: only those lines to check again.
    const reTech = pending.filter((x) => !allChecked(x) && isReTech(x));
    const toInspect = pending.filter((x) => !allChecked(x) && !isReTech(x));
    const toSign = pending.filter(allChecked);
    const passed = entries.filter((x) => x.entry.tech_status === "passed");
    const failed = entries.filter((x) => x.entry.tech_status === "failed");
    // Offline: the copy, what waits to sync; a conflict being resolved: only that.
    if (ui.resolve && ui.resolve.op.event === ev.id) return out.concat(renderResolve());
    if (!ui.techSheet) out.push(renderOffline(b, myRole));
    // A car's sheet open (or its sheet being picked): only that, until it's closed.
    if (ui.techSheetPick && ui.techSheetPick.entry.event_id === ev.id) return out.concat(renderTechSheetPick());
    if (ui.techSheet && ui.techSheet.entry.event_id === ev.id) return out.concat(renderTechSheet());
    const withLogbook = b.entries.filter((x) => x.logbook);
    if (withLogbook.length) {
      out.push(actions(btn("Download this event's logbooks to this device (" + withLogbook.length + ")",
        () => downloadMany(withLogbook.map((x) => x.logbook.id), "Downloading"), "small secondary")));
    }
    // Teams' sheets for cars not on the competitor list yet.
    const orphans = (b.techSheets || []).filter((s) => !b.entries.some((x) => x.entry.car_number === s.carNumber));
    if (orphans.length) out.push(desc("Tech sheets from teams not on the competitor list yet: " + orphans.map((s) => "#" + s.carNumber + (s.header && s.header.driver ? " " + s.header.driver : "")).join(", ") +
      (myRole === "chief" ? " -- add them (Add competitor) to inspect them." : " -- the chief scrutineer adds them.")));
    // The chief scrutineer can add a late entry from here too.
    out.push(addButtons, addForms, filterBox);
    // Cars waiting for sign-off first (a click from done), then the ones still to inspect.
    if (toSign.length) out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Checked -- waiting for sign-off (" + toSign.length + ")"]),
      desc(open ? "Every line has a result: open the sheet and finish it as Passed or Failed." : "Every line has a result. Passed / Failed can be recorded once scrutineering opens (" + fmtDate(ev.scrutineering_starts_on) + ")."),
      toSign.map((x) => entryRow(x, true))]));
    if (reTech.length) out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Ready for re-tech (" + reTech.length + ")"]),
      desc("Failed, then the team re-submitted what failed: open the sheet -- the lines they changed are marked \"updated by the team\"."),
      reTech.map((x) => entryRow(x, true))]));
    out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["To inspect (" + toInspect.length + ")"]), toInspect.length ? toInspect.map((x) => entryRow(x, true)) : desc("None.")]));
    out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Passed (" + passed.length + ")"]), passed.length ? passed.map((x) => entryRow(x, true)) : desc("None yet.")]));
    if (failed.length) out.push(h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Failed (" + failed.length + ")"]), failed.map((x) => entryRow(x, true))]));
    return out;
  }

  // ---- Administration (System admins, technical directors) -----------
  const bodyForm = { id: "", name: "", note: "" };
  // discs: the disciplines it's for ("" all of them), each with the scrutineer's permissions in it
  // (null: the defaults the caller can grant there) -- one accreditation each. person: adding
  // disciplines to someone already accredited (their email).
  const accForm = { email: "", name: "", body: "", role: "scrutineer", license: "", code: "", expires: "", discs: {}, person: null };
  let adminEmail = "";
  async function setBodyLevel(b, level) {
    try {
      await rpc("set_body_logbook_level", { p_body: b.id, p_level: level });
      b.logbook_min_level = level;
      say("pass", b.name + " endorses logbooks on " + LEVEL_NAME[level].toLowerCase() + " evidence or better: " + LEVEL_HELP[level] + ".");
    } catch (e) { fail(e); render(); }
  }
  async function saveBody() {
    try { await rpc("save_body", { p_id: bodyForm.id.trim().toLowerCase(), p_name: bodyForm.name.trim(), p_number_note: bodyForm.note.trim() || null }); Object.assign(bodyForm, { id: "", name: "", note: "" }); ui.show.addBody = false; ui.show.editBody = false; say("pass", "Sanctioning body saved."); loadAll(); }
    catch (e) { fail(e); }
  }
  async function grant() {
    const discs = Object.keys(accForm.discs);
    if (!discs.length) return say("fail", "Pick the discipline(s) they're accredited for.");
    let done = 0;
    try {
      for (const d of discs) {
        await rpc("grant_accreditation", { p_email: accForm.email, p_name: accForm.name, p_body: accForm.body, p_role: accForm.role, p_license: accForm.license || null, p_code: accForm.code || null, p_expires: accForm.expires || null,
          p_permissions: accForm.role === "scrutineer" ? accForm.discs[d] : null, p_discipline: d || null });
        done++;
      }
      Object.assign(accForm, { email: "", name: "", license: "", code: "", expires: "", discs: {}, person: null });
      ui.show.addAcc = false;
      say("pass", discs.length > 1 ? discs.length + " accreditations saved." : "Accreditation saved."); loadAll();
    } catch (e) {
      // (The ones saved before the error stay saved: only the rest are left to retry.)
      if (done) { discs.slice(0, done).forEach((d) => delete accForm.discs[d]); loadAll(); }
      fail(e);
    }
  }
  // Renew (a license that expires): a new date, a year after the current
  // one by default. Set expiry (one that doesn't): start expiring. Either
  // way, an empty date means the license doesn't expire.
  async function renew(a) {
    const from = a.license_expires && a.license_expires > isoDay(0) ? a.license_expires : isoDay(0);
    const date = prompt((a.license_expires ? "New license expiry date for " + a.name + " (now " + fmtDate(a.license_expires) + ")" : "License expiry date for " + a.name + " (no expiry now)") +
      " -- YYYY-MM-DD, or leave empty for a license that doesn't expire:", isoDay(365, from));
    if (date === null) return;
    const d = date.trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return say("fail", "Use the YYYY-MM-DD format, e.g. " + isoDay(365) + ".");
    try {
      await rpc("renew_license", { p_id: a.id, p_expires: d || null });
      say("pass", a.name + "'s license " + (d ? "now expires " + fmtDate(d) : "no longer expires") + ".");
      loadAll();
    } catch (e) { fail(e); }
  }
  async function savePermissions(a, perms) {
    try {
      await rpc("set_accreditation_permissions", { p_id: a.id, p_permissions: perms });
      ui.permEdit = null;
      say("pass", a.name + "'s permissions saved.");
      loadAll();
    } catch (e) { fail(e); }
  }
  // The permission checkboxes for an accreditation in a discipline (null: all of the body's): the
  // ones the caller doesn't hold there can't be ticked (a System admin holds them all).
  // The permissions, by what they're for.
  const PERMISSION_GROUPS = [
    ["Scrutineer management", ["add_scrutineers", "delete_scrutineers", "renew_licenses", "edit_permissions"]],
    ["Annual stickers", ["issue_annual_stickers", "issue_annual_car_stickers", "void_stickers"]],
    ["Tech inspection", ["sign_off_tech_sheets", "add_logbook_entries", "issue_logbooks"]],
  ];
  function permissionBoxes(body, disc, perms, onChange) {
    const label = (p) => PERMISSIONS.find(([k]) => k === p)[1];
    return h("div", { class: "account-permissions" }, PERMISSION_GROUPS.map(([title, list]) => h("fieldset", { class: "account-perm-group" }, [
      h("legend", {}, [title]),
      list.map((p) => h("label", { class: "account-checks", title: canIn(body, disc, p) ? "" : "You don't hold this permission here, so you can't grant it" }, [
        h("input", { type: "checkbox", checked: perms.includes(p), disabled: !canIn(body, disc, p), onchange: (e) => onChange(e.target.checked ? perms.concat(p) : perms.filter((x) => x !== p)) }),
        " " + label(p),
      ])),
    ])));
  }
  // A body's disciplines: add, rename, archive (System admins, all-disciplines technical directors).
  const discForm = { id: "", name: "", short: "" };
  async function saveDiscipline(b, d, archived) {
    const x = d || discForm;
    if (!x.id.trim() || !x.name.trim()) return say("fail", "A discipline needs a short id (e.g. autox) and a name (e.g. Autocross).");
    // (A short id is lowercase letters, digits and dashes: "Gravel Trials" -> "gravel-trials".)
    const id = x.id.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id) return say("fail", "A discipline's short id takes letters or digits (e.g. autox).");
    try {
      await rpc("save_discipline", { p_body: b.id, p_id: id, p_name: x.name.trim(), p_short: (x.short || "").trim() || null, p_archived: !!archived });
      if (!d) Object.assign(discForm, { id: "", name: "", short: "" });
      ui.show.addDisc = false;
      say("pass", "Discipline saved.");
      loadAll();
    } catch (e) { fail(e); }
  }
  // Deletes a discipline with no stickers, applications, events, annual inspections or scrutineers
  // (supabase/migrations/20261110000100_delete_discipline.sql): else the server says what it has.
  async function deleteDiscipline(b, d) {
    if (!confirm("Delete the discipline " + d.name + " from " + b.name + "?\n\nOnly a discipline with nothing recorded under it (no stickers, events, tech sheets or scrutineers) can be deleted. This can't be undone.")) return;
    try { await rpc("delete_discipline", { p_body: b.id, p_id: d.id }); say("pass", "Discipline " + d.name + " deleted."); loadAll(); }
    catch (e) { fail(e); }
  }
  function renderDisciplines(b, list) {
    const set = (k) => (v) => { discForm[k] = v; };
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Disciplines"]),
      desc(list.length ? "Each discipline has its own events, scrutineers and annual stickers. A scrutineer accredited for all disciplines works them all."
        : "None: " + b.name + " works as one. Add disciplines (e.g. Autocross, Gravel Trials) when they have their own events, scrutineers and stickers."),
      list.map((d) => h("div", { class: "account-entry" }, [
        h("span", { class: "account-entry-main" }, [h("strong", {}, [d.name]), h("span", { class: "element-desc" }, [" · " + d.id + " · on stickers: " + (d.short || d.id.toUpperCase()) + (d.archived_at ? " · archived" : "")])]),
        btn(d.archived_at ? "Restore" : "Archive", () => saveDiscipline(b, { id: d.id, name: d.name, short: d.short || "" }, !d.archived_at), "small secondary"),
        // Deleting: only with nothing recorded under it (the server checks stickers, events, tech sheets...).
        !(ui.accreditations || []).some((a) => a.body_id === b.id && a.discipline === d.id && !a.deleted_at)
          ? btn("Delete", () => deleteDiscipline(b, d), "small secondary") : null,
      ])),
      actions(btn("Add a discipline", () => toggle("addDisc"), ui.show.addDisc ? "small" : "small secondary")),
      ui.show.addDisc ? [h("div", { class: "field-row" }, [
        field("Short id (letters, digits, dashes)", input({ value: discForm.id, placeholder: "e.g. autox" }, set("id"))),
        field("Name", input({ value: discForm.name, placeholder: "e.g. Autocross" }, set("name"))),
        field("On stickers", input({ value: discForm.short, placeholder: "e.g. AUTOX" }, set("short"))),
      ]), actions(btn("Save discipline", () => saveDiscipline(b, null, false), "small"), btn("Cancel", () => toggle("addDisc", false), "small secondary"))] : null,
    ]);
  }
  async function setAccState(a, state) {
    const verb = { disabled: "Disable", deleted: "Delete", active: "Re-enable" }[state];
    if (state !== "active" && !confirm(verb + " " + a.name + " (" + a.email + ") for " + bodyName(a.body_id) + "?\n\nRecords they already signed stay valid.")) return;
    try { await rpc("set_accreditation_state", { p_id: a.id, p_state: state }); loadAll(); } catch (e) { fail(e); }
  }
  async function setBodyState(b, state) {
    if (state !== "active" && !confirm(({ disabled: "Disable", deleted: "Delete" })[state] + " " + b.name + "? Its scrutineers can't sign anything new while it is.")) return;
    try { await rpc("set_body_state", { p_id: b.id, p_state: state }); loadAll(); } catch (e) { fail(e); }
  }
  // ---- Tech sheet templates (a body's own; the automatic ones from the rulesets) ----
  // ui.templateEdit: { body, id (null: a new copy), key, def (edited in place) }
  const bodyTemplates = (body) => (ui.techTemplates || []).filter((t) => t.body_id === body);
  const libraryFor = (body) => (ui.techTemplates || []).filter((t) => !t.body_id && t.definition && t.definition.bodyId === body);
  // A new, empty sheet: the usual header fields and sign-off, no lines yet.
  function blankTemplate(body) {
    const taken = bodyTemplates(body).map((t) => t.key);
    let key = body + "-tech-sheet", n = 2;
    while (taken.includes(key)) key = body + "-tech-sheet-" + n++;
    const f = (id, label, prefill, required) => Object.assign({ id, label, type: "text" }, prefill ? { prefill } : {}, required ? { required: true } : {});
    return { key, blank: true, title: "New tech sheet", definition: {
      format: 1, id: key, bodyId: body, title: bodyName(body) + " Tech Sheet", revision: isoDay(0),
      header: [f("event", "Event", "event"), f("car_number", "Car number", "car_number", true), f("class", "Class", "class"), f("driver", "Driver", "driver", true),
        f("codriver", "Co-driver", "codriver"), f("make", "Make", "make"), f("model", "Model", "model"), f("year", "Year", "year"), f("vin", "VIN", "vin"),
        f("logbook_number", "Logbook number", "logbook_number")],
      sections: [],
      signoff: [{ id: "scrutineer", label: "Scrutineer", license: true }, { id: "chief", label: "Chief Scrutineer", license: false }],
    } };
  }
  function uniqueKey(body, base) {
    const taken = bodyTemplates(body).map((t) => t.key);
    let key = base, n = 2;
    while (taken.includes(key)) key = base + "-" + n++;
    return key;
  }
  function copyTemplate(body, t) {
    editTemplate(body, Object.assign({}, t, { key: t.key + "-copy", definition: Object.assign({}, t.definition, { title: t.title + " (copy)" }) }), true);
    ui.templateEdit.copyOf = t.title;
    render();
  }
  function editTemplate(body, t, asCopy) {
    const key = asCopy ? uniqueKey(body, t.key) : t.key;
    ui.templateEdit = { body, id: asCopy ? null : t.id, key, blank: !!t.blank, public: !asCopy && !!t.public, def: JSON.parse(JSON.stringify(t.definition)) };
    if (asCopy) {
      const from = ui.templateEdit.def.bodyId;
      Object.assign(ui.templateEdit.def, { bodyId: body, id: key });
      // (Copied from another body's sheet: its PassTech rulesets were that body's -- the editor picks this one's.)
      if (from && from !== body) delete ui.templateEdit.def.passtechRulesetIds;
    }
    render();
  }
  async function saveTemplate() {
    const e = ui.templateEdit;
    if (!(e.def.title || "").trim()) return say("fail", "The sheet needs a title.");
    try {
      await rpc("save_tech_sheet_template", { p: { id: e.id || undefined, body: e.body, key: e.key, title: e.def.title.trim(), public: !!e.public, definition: e.def } });
      ui.templateEdit = null;
      say("pass", "Tech sheet saved for " + bodyName(e.body) + ".");
      loadAll();
    } catch (err) { fail(err); }
  }
  // ---- Annual stickers: which gear the body gives them for, per discipline
  // (supabase/migrations/20261109000000_annual_sticker_gear.sql). Competitors
  // can only apply from PassTech for what's ticked here.
  const ANNUAL_GEAR = [["helmet", "Helmets"], ["hnr", "HANS / head & neck restraints"], ["seat", "Seats"], ["fire_extinguisher", "Fire extinguishers"], ["fire_suppression", "Fire suppression systems"]];
  function renderBodyAnnualGear(b) {
    const discs = (ui.disciplines || []).filter((d) => d.body_id === b.id && !d.archived_at);
    // A body with disciplines: one row each; without: the body itself.
    const rows = discs.length ? discs.map((d) => ({ key: d.id, name: d.name, obj: d })) : [{ key: null, name: b.name, obj: b }];
    const canEdit = (key) => ui.roles.admin || myAccs(b.id).some((a) => a.role === "technical_director" && (!a.discipline || a.discipline === key));
    const save = async (row, gear) => {
      try {
        await rpc("save_annual_sticker_gear", { p_body: b.id, p_discipline: row.key, p_gear: gear });
        row.obj.annual_sticker_gear = gear;
        render();
      } catch (e) { say("error", e.message || String(e)); }
    };
    const saveCar = async (row, tpl) => {
      try {
        await rpc("save_annual_car_template", { p_body: b.id, p_discipline: row.key, p_template: tpl || null });
        row.obj.annual_car_template = tpl || null;
        render();
      } catch (e) { say("error", e.message || String(e)); }
    };
    const own = bodyTemplates(b.id);
    return h("div", { class: "account-section-body" }, [
      h("div", { class: "account-card-title" }, ["Annual tech stickers"]),
      desc("The gear competitors can apply for an annual (season) sticker for from PassTech" + (discs.length ? ", per discipline" : "") + ". Nothing ticked: no annual stickers" + (discs.length ? " in that discipline" : "") + ", and PassTech doesn't offer " + bodyCode(b.id) + (discs.length ? " for it" : "") + ". "
        + "An annual car sticker comes from an annual inspection on the tech sheet picked below: competitors can pre-fill it from PassTech, and the scrutineers inspect and sign it in Annual safety stickers."),
      // Seasonless stickers (System admins): they only record the certifications on the gear's tags.
      h("div", { class: "account-checks" }, [h("label", {}, [
        h("input", { type: "checkbox", checked: !!b.stickers_seasonless, disabled: !ui.roles.admin, onchange: async (e) => {
          try { await rpc("save_sticker_seasonless", { p_body: b.id, p_value: e.target.checked }); b.stickers_seasonless = e.target.checked; render(); }
          catch (err) { say("error", err.message || String(err)); render(); } } }),
        " Gear stickers have no season: they record the certifications on the gear's tags and never expire (whoever scans one checks them against their own body's rules)"])]),
      rows.map((row) => {
        const gear = row.obj.annual_sticker_gear || [];
        const editable = canEdit(row.key);
        return h("div", { class: "account-card annual-gear-row" }, [
          h("div", { class: "account-card-title" }, [row.name, h("span", { class: "badge " + (gear.length ? "pass" : "info") }, [gear.length ? gear.length + " of " + ANNUAL_GEAR.length : "none"])]),
          h("div", { class: "annual-gear-choices" }, ANNUAL_GEAR.map(([id, label]) => h("label", {}, [
            h("input", { type: "checkbox", checked: gear.includes(id), disabled: !editable,
              onchange: (e) => save(row, e.target.checked ? gear.concat([id]) : gear.filter((g) => g !== id)) }), " " + label,
          ]))),
          // Annual car stickers: from an annual inspection on one of the body's tech sheets.
          h("div", { class: "field-row" }, [field("Annual car inspection (car stickers)", editable
            ? select([["", "None: no annual car stickers"]].concat(own.map((t) => [t.id, t.title])), row.obj.annual_car_template || "", (v) => saveCar(row, v))
            : input({ value: (own.find((t) => t.id === row.obj.annual_car_template) || {}).title || "None", disabled: true }, () => {}))]),
          !own.length && editable ? desc("Make a tech sheet for the annual inspection first (Tech sheets tab) -- the cage, seats, belts, fire suppression... with the photos it needs.") : null,
          editable ? null : desc("Only the body's technical directors" + (row.key ? " (or this discipline's)" : "") + " change this."),
        ]);
      }),
    ]);
  }
  function renderBodyTechSheets(b) {
    const own = bodyTemplates(b.id);
    const lib = libraryFor(b.id).filter((t) => !own.some((o) => o.key === t.key));
    const editing = ui.templateEdit && ui.templateEdit.body === b.id ? ui.templateEdit : null;
    // Sheets other bodies have saved (not their automatic ones), to start from a copy.
    const others = (ui.techTemplates || []).filter((t) => t.body_id && t.body_id !== b.id)
      .sort((x, y) => bodyCode(x.body_id).localeCompare(bodyCode(y.body_id)) || x.title.localeCompare(y.title));
    return h("div", { class: "account-section-body" }, [
      h("div", { class: "account-card-title" }, ["Tech sheets"]),
      own.length ? own.map((t) => h("div", { class: "account-entry" }, [
        h("span", { class: "account-entry-main" }, [h("strong", {}, [t.title]), h("span", { class: "element-desc" }, [" version " + t.version + " · " + TechSheet.counts(t.definition, null, null).total + " lines · updated " + fmtDate(String(t.updated_at).slice(0, 10))])]),
        h("span", { class: "badge " + (t.public ? "pass" : "info"), title: t.public ? "Listed in PassTech as " + bodyCode(b.id) + "'s generic tech sheet" : "Only used by the events it's attached to" }, [t.public ? "Public" : "Private"]),
        btn("Edit", () => editTemplate(b.id, t, false), "small secondary"),
        btn("Copy", () => copyTemplate(b.id, t), "small secondary"),
      ])) : desc("No tech sheet of its own yet." + (lib.length ? " Its events use the automatic tech sheet from the ruleset, " + lib[0].title + ", until it has one." : "")),
      // One way to start a sheet: blank, from its ruleset's automatic one, or a copy of a saved sheet (its own or another body's).
      !editing ? h("div", { class: "account-actions" }, [
        h("select", { class: "techsheet-start", "aria-label": "Start a new tech sheet", onchange: (e) => {
          const v = e.target.value;
          if (v === "blank") return editTemplate(b.id, blankTemplate(b.id), true);
          const mine = lib.find((x) => x.id === v);
          if (mine) return editTemplate(b.id, mine, true);
          const t = own.concat(others).find((x) => x.id === v);
          if (t) copyTemplate(b.id, t);
        } }, [
          h("option", { value: "" }, ["Start a new tech sheet…"]),
          h("option", { value: "blank" }, ["Blank sheet"]),
          lib.length ? h("optgroup", { label: "Automatic tech sheet from " + bodyCode(b.id) + "'s ruleset" }, lib.map((t) => h("option", { value: t.id, title: (t.definition.source || {}).form || "" }, [t.title]))) : null,
          own.length || others.length ? h("optgroup", { label: "Copy an existing tech sheet" }, own.concat(others).map((t) =>
            h("option", { value: t.id }, [t.title + (t.body_id === b.id ? "" : " (" + bodyCode(t.body_id) + ")")]))) : null,
        ]),
      ]) : null,
      editing ? h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, [editing.id ? "Editing: " + editing.def.title : editing.blank ? "New blank sheet for " + bodyName(b.id) : editing.copyOf ? "New sheet for " + bodyName(b.id) + ", a copy of " + editing.copyOf : "New sheet for " + bodyName(b.id) + ", from " + editing.def.title]),
        // Private: only for the events it's attached to. Public: also PassTech's generic sheet for the body.
        TechSheet.isPreview(editing.def) ? null : h("div", { class: "techsheet-visibility" }, [
          h("span", {}, ["Visibility: "]),
          [[false, "Private", "only used by the events it's attached to"], [true, "Public", "also listed in PassTech as " + bodyCode(b.id) + "'s generic tech sheet, for competitors to pre-fill without an event"]].map(([v, label, text]) =>
            h("label", {}, [h("input", { type: "radio", name: "techsheet-visibility", checked: !!editing.public === v, onchange: () => { editing.public = v; render(); } }), " ", h("strong", {}, [label]), " -- " + text])),
        ]),
        // To compare with: the body's automatic sheet(s), then its own others.
        TechSheet.editor(editing.def, (rerender) => { if (rerender) render(); }, { references: libraryFor(b.id).map((t) => ({ id: t.id, title: t.title, builtIn: true, definition: t.definition }))
          .concat(own.filter((t) => t.id !== editing.id).map((t) => ({ id: t.id, title: t.title, definition: t.definition }))) }),
        // Not while previewing (Back to editing is there): Cancel would throw the sheet away.
        TechSheet.isPreview(editing.def) ? null : actions(btn("Save tech sheet", saveTemplate, "small"),
          btn("Cancel", () => { if (confirm("Discard this tech sheet's changes?")) { ui.templateEdit = null; render(); } }, "small secondary")),
      ]) : null,
    ]);
  }
  async function saveEventSheets(evId, rows) {
    const sheets = rows.map((r) => ({ template: r.template, classes: String(r.classes || "").split(",").map((c) => c.trim()).filter(Boolean) }));
    if (new Set(sheets.map((x) => x.template)).size !== sheets.length) return say("fail", "Each sheet once: put all its classes on one line.");
    try {
      await rpc("set_event_tech_sheets", { p_event: evId, p_sheets: sheets });
      ui.sheetsEdit = null;
      await openEvent(evId);
      say("pass", sheets.length ? "The event's tech sheets are set." : "The event uses its body's default sheet.");
    } catch (e) { fail(e); }
  }

  async function addAdmin() {
    try { await rpc("add_admin", { p_email: adminEmail }); adminEmail = ""; ui.show.addAdmin = false; say("pass", "Admin added."); } catch (e) { fail(e); }
  }
  // Sanctioning bodies: the list (the ones this person manages), then one
  // body at a time -- its scrutineers, and its tech sheets.
  function accStatus(x) {
    return x.deleted_at ? "deleted" : x.disabled_at ? "disabled" : x.license_expires && x.license_expires < isoDay(0) ? "license expired" : "active";
  }
  // The bodies the caller organizes, or whose scrutineers they manage (any of MANAGE).
  function manageableBodies() {
    return ui.roles.admin ? ui.bodies : ui.bodies.filter((b) => isOrganizer(b.id) || MANAGE.some((p) => can(b.id, p)));
  }
  // The clubs (sanctioning bodies) a Club section works on: Club admin, whoever manages
  // scrutineers; Tech sheets, also whoever may edit them; Annual stickers, the organizers.
  function clubBodies(mode) {
    if (mode === "bodies") return ui.roles.admin ? ui.bodies : [];
    if (mode === "club") return manageableBodies();
    const ok = mode === "techsheets" ? (b) => isOrganizer(b.id) || can(b.id, "edit_tech_sheets") : (b) => isOrganizer(b.id);
    return ui.bodies.filter((b) => ok(b) && !b.disabled_at && !b.deleted_at);
  }
  // mode: "bodies" (System admin: every body, all of it) or a Club section ("club",
  // "techsheets", "clubannual"): its part of one club -- picked first when there are several.
  function renderBodies(mode) {
    mode = mode || "bodies";
    const admin = ui.roles.admin && mode === "bodies";
    const manageable = clubBodies(mode);
    if (!ui.body && mode !== "bodies" && manageable.length === 1) { ui.body = manageable[0].id; ui.bodyTab = "scrutineers"; }
    const open = ui.body && manageable.find((b) => b.id === ui.body);
    if (open) return renderBody(open, mode);
    const out = [];
    if (mode !== "bodies") out.push(desc("Pick the club:"));
    if (admin) {
      out.push(actions(
        btn("Add a sanctioning body", () => { if (!ui.show.addBody) Object.assign(bodyForm, { id: "", name: "", note: "" }); toggle("addBody"); }, ui.show.addBody ? "small" : "small secondary"),
        btn("Add a System admin", () => toggle("addAdmin"), ui.show.addAdmin ? "small" : "small secondary"),
      ));
      if (ui.show.addBody) {
        const set = (k) => (v) => { bodyForm[k] = v; };
        out.push(h("div", { class: "account-card" }, [
          h("div", { class: "account-card-title" }, ["Add or rename a sanctioning body"]),
          h("div", { class: "field-row" }, [field("Short id", input({ value: bodyCode(bodyForm.id), placeholder: "e.g. ARA" }, set("id"))), field("Name", input({ value: bodyForm.name, placeholder: "e.g. American Rally Association" }, set("name")))]),
          h("div", { class: "field-row" }, [field("How it numbers logbooks", input({ value: bodyForm.note, placeholder: "e.g. scrutineer code + last 6 of the VIN" }, set("note")))]),
          actions(btn("Save body", saveBody), btn("Cancel", () => toggle("addBody", false), "secondary")),
        ]));
      }
      if (ui.show.addAdmin) {
        out.push(h("div", { class: "account-card" }, [
          h("div", { class: "account-card-title" }, ["Add a System admin"]),
          h("div", { class: "field-row" }, [field("Email", input({ value: adminEmail, inputmode: "email" }, (v) => { adminEmail = v; }))]),
          actions(btn("Add admin", addAdmin), btn("Cancel", () => toggle("addAdmin", false), "secondary")),
        ]));
      }
    }
    if (!manageable.length) out.push(desc("No sanctioning bodies yet."));
    manageable.forEach((b) => {
      const people = ui.accreditations.filter((a) => a.body_id === b.id && !a.deleted_at);
      const own = bodyTemplates(b.id);
      const sheet = own[0] || libraryFor(b.id)[0];
      const st = accStatus(b);
      const openIt = () => { ui.body = b.id; ui.bodyTab = "scrutineers"; ui.show.addAcc = false; ui.templateEdit = null; render(); };
      out.push(h("div", { class: "account-card account-event-card", role: "button", tabindex: "0", onclick: openIt, onkeydown: (k) => { if (k.key === "Enter") openIt(); } }, [
        h("div", { class: "account-card-title" }, [b.name + " (" + bodyCode(b.id) + ")", st !== "active" ? h("span", { class: "badge req" }, [st]) : null]),
        desc([people.filter((a) => a.role === "technical_director").length + " technical director(s)", people.filter((a) => a.role === "scrutineer").length + " scrutineer(s)",
          sheet ? "tech sheet: " + sheet.title + (own.length ? "" : " (automatic, from ruleset)") : "no tech sheet"].join(" · ")),
      ]));
    });
    return out;
  }
  function renderBody(b, mode) {
    mode = mode || "bodies";
    if (mode === "techsheets") return [h("h3", { class: "account-event-title" }, [b.name + " (" + bodyCode(b.id) + ")"]), renderBodyTechSheets(b)];
    if (mode === "clubannual") return [h("h3", { class: "account-event-title" }, [b.name + " (" + bodyCode(b.id) + ")"]), renderBodyAnnualGear(b)];
    // Club admin: its scrutineers and fabricators; System admin: also renaming, disabling, its
    // tech sheets and annual stickers.
    const full = mode === "bodies";
    if (!full && ui.bodyTab !== "fabricators") ui.bodyTab = "scrutineers";
    const admin = ui.roles.admin;
    const people = ui.accreditations.filter((a) => a.body_id === b.id && (admin || !a.deleted_at));
    const out = [
      h("h3", { class: "account-event-title" }, [b.name + " (" + bodyCode(b.id) + ")" + (accStatus(b) !== "active" ? " -- " + accStatus(b) : "")]),
      b.logbook_number_note ? desc("Logbook numbers: " + b.logbook_number_note) : null,
      // The least evidence its scrutineers endorse a logbook on (set_body_logbook_level).
      isOrganizer(b.id)
        ? h("div", { class: "field-row" }, [field("Endorses logbooks on", select(LEVELS.map(([k, n]) => [k, n + " evidence or better"]), b.logbook_min_level || "paper", (v) => setBodyLevel(b, v)))])
        : desc("Endorses logbooks on " + LEVEL_NAME[b.logbook_min_level || "paper"].toLowerCase() + " evidence or better."),
      admin && full ? actions(
        btn("Edit body", () => { Object.assign(bodyForm, { id: b.id, name: b.name, note: b.logbook_number_note || "" }); toggle("editBody"); }, ui.show.editBody ? "small" : "small secondary"),
        accStatus(b) === "active" ? btn("Disable body", () => setBodyState(b, "disabled"), "small secondary") : btn("Re-enable body", () => setBodyState(b, "active"), "small secondary"),
      ) : null,
      admin && full && ui.show.editBody ? h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Edit " + b.name]),
        h("div", { class: "field-row" }, [field("Short id (fixed)", input({ value: bodyCode(b.id), disabled: true }, () => {})), field("Name", input({ value: bodyForm.name }, (v) => { bodyForm.name = v; }))]),
        h("div", { class: "field-row" }, [field("How it numbers logbooks", input({ value: bodyForm.note, placeholder: "e.g. scrutineer code + last 6 of the VIN" }, (v) => { bodyForm.note = v; }))]),
        actions(btn("Save body", saveBody), btn("Cancel", () => toggle("editBody", false), "secondary")),
      ]) : null,
      // Tech sheets: the body's organizers (technical directors, System admins).
      isOrganizer(b.id) || can(b.id, "add_scrutineers") ? tabs([["scrutineers", "Scrutineers (" + people.filter((a) => !a.deleted_at).length + ")"]].concat(
        full && isOrganizer(b.id) ? [["techsheets", "Tech sheets (" + bodyTemplates(b.id).length + ")"], ["annual", "Annual stickers"]] : [],
        [["fabricators", "Fabricators"]]), ui.bodyTab, (t) => { ui.bodyTab = t; if (t === "fabricators" && ui.bodyFabs) delete ui.bodyFabs[b.id]; render(); }) : null,
    ];
    if (ui.bodyTab === "fabricators" && (isOrganizer(b.id) || can(b.id, "add_scrutineers"))) {
      out.push(renderBodyFabricators(b));
      return out;
    }
    if (ui.bodyTab === "techsheets" && isOrganizer(b.id)) {
      out.push(renderBodyTechSheets(b));
      return out;
    }
    if (ui.bodyTab === "annual" && isOrganizer(b.id)) {
      out.push(renderBodyAnnualGear(b));
      return out;
    }
    // Disciplines: System admins and the body's all-disciplines technical directors manage them.
    const discs = disciplinesOf(b.id);
    const allDiscs = (ui.disciplines || []).filter((d) => d.body_id === b.id);
    if (admin || myAccs(b.id).some((a) => !a.discipline && a.role === "technical_director")) out.push(renderDisciplines(b, allDiscs));
    // Adding: for the disciplines (or all of them, "") the caller may add scrutineers to.
    const addChoices = (canIn(b.id, null, "add_scrutineers") ? [["", discs.length ? "All disciplines" : b.name]] : [])
      .concat(discs.filter((d) => canIn(b.id, d.id, "add_scrutineers")).map((d) => [d.id, d.name]));
    // (Adding disciplines for someone already accredited opens the same form, for them.)
    const openAdd = (person) => {
      Object.assign(accForm, { body: b.id, discs: {}, role: person ? person.role : "scrutineer" },
        person ? { person: person.email, email: person.email, name: person.name, license: person.license_number || "", code: person.scrutineer_code || "", expires: person.license_expires || "" }
          : accForm.person ? { person: null, email: "", name: "", license: "", code: "", expires: "" } : { person: null });
      if (!discs.length) accForm.discs = { "": null };
      ui.show.addAcc = true; render();
      if (person) setTimeout(() => { const el = document.getElementById("add-acc"); if (el) el.scrollIntoView({ behavior: "smooth", block: "center" }); }, 0);
    };
    const adding = ui.show.addAcc && !accForm.person;
    if (addChoices.length) out.push(actions(btn(admin ? "Add a technical director or scrutineer" : "Add a scrutineer", () => (adding ? toggle("addAcc", false) : openAdd(null)), adding ? "small" : "small secondary")));
    if (ui.show.addAcc && addChoices.length) {
      if (accForm.body !== b.id) Object.assign(accForm, { body: b.id, discs: discs.length ? {} : { "": null }, person: null });
      const set = (k) => (v) => { accForm[k] = v; };
      // The disciplines they already hold (adding more for someone): not offered again.
      const held = accForm.person ? people.filter((a) => a.email === accForm.person && !a.deleted_at).map((a) => a.discipline || "") : [];
      const choices = addChoices.filter(([id]) => !held.includes(id));
      const picked = (id) => Object.prototype.hasOwnProperty.call(accForm.discs, id);
      // "All disciplines", or some of them -- not both.
      const pick = (id, on) => {
        if (!on) delete accForm.discs[id];
        else { if (id === "") accForm.discs = {}; else delete accForm.discs[""]; accForm.discs[id] = null; }
        render();
      };
      // A new scrutineer's permissions in a discipline: the defaults the caller holds there, unless changed here.
      const permsIn = (d) => accForm.discs[d] || DEFAULT_SCRUTINEER.filter((p) => canIn(b.id, d || null, p));
      const permBlock = (d) => {
        const label = d ? disciplineName(b.id, d) : discs.length ? "all disciplines" : b.name;
        return canIn(b.id, d || null, "edit_permissions")
          ? h("div", { class: "account-perm-block" }, [desc("Permissions for " + label + " (a technical director holds them all):"),
              permissionBoxes(b.id, d || null, permsIn(d), (next) => { accForm.discs[d] = next; render(); })])
          : desc("For " + label + ", they get the standard scrutineer permissions you hold there: " + permsIn(d).map((p) => PERMISSIONS.find(([k]) => k === p)[1].toLowerCase()).join(", ") + ".");
      };
      const who = accForm.person ? people.find((a) => a.email === accForm.person) : null;
      const chosen = Object.keys(accForm.discs).sort((x, y) => discs.findIndex((d) => d.id === x) - discs.findIndex((d) => d.id === y));
      out.push(h("div", { class: "account-card", id: "add-acc" }, [
        h("div", { class: "account-card-title" }, [who ? "Add disciplines for " + who.name : (admin ? "Add a technical director or scrutineer" : "Add a scrutineer") + " for " + b.name]),
        who ? desc(who.email + " -- each discipline is its own accreditation, with its own permissions.")
          : h("div", { class: "field-row" }, [field("Name", input({ value: accForm.name }, set("name"))), field("Email", input({ value: accForm.email, inputmode: "email" }, set("email")))]),
        discs.length ? h("div", { class: "account-perm-block" }, [
          desc("Disciplines -- one, several, or all of them (each gets its own permissions below):"),
          choices.length ? h("div", { class: "account-checks" }, choices.map(([id, name]) => h("label", {}, [
            h("input", { type: "checkbox", checked: picked(id), onchange: (e) => pick(id, e.target.checked) }), " " + name])))
            : desc("They already hold every discipline you can add them to."),
        ]) : null,
        h("div", { class: "field-row" }, [
          admin && !who ? field("Role", select([["scrutineer", "Scrutineer"], ["technical_director", "Technical director"]], accForm.role, (v) => { accForm.role = v; render(); })) : null,
          field("License number", input({ value: accForm.license }, set("license"))),
          field("License expires (optional)", dateInput(accForm.expires, set("expires"))),
          field("Scrutineer code", input({ value: accForm.code, placeholder: "e.g. ARA 2-digit number" }, set("code"))),
        ]),
        accForm.role === "scrutineer" ? chosen.map(permBlock) : null,
        accForm.role === "scrutineer" && chosen.length ? desc("Annual car stickers take their own training: they aren't a standard permission -- tick them where this scrutineer does annual car inspections.") : null,
        actions(btn("Save", grant), btn("Cancel", () => { accForm.person = null; toggle("addAcc", false); }, "secondary")),
      ]));
    }
    const permSummary = (a) => {
      if (a.role === "technical_director") return "all";
      const p = accPermissions(a);
      return !a.permissions ? "standard (" + p.length + ")" : p.length + " of " + ALL_PERMISSIONS.length;
    };
    // (With disciplines: whose accreditation is for which; the actions count permissions in it.)
    const withDisc = allDiscs.length > 0;
    const discOrder = (d) => (d ? 1 + allDiscs.findIndex((x) => x.id === d) : 0);
    // One line per person (their accreditations: all disciplines first, then each discipline's);
    // clicking it shows each accreditation's details and actions.
    const byPerson = [];
    people.slice().sort((x, y) => discOrder(x.discipline) - discOrder(y.discipline)).forEach((a) => {
      let p = byPerson.find((x) => x.email === a.email);
      if (!p) byPerson.push(p = { email: a.email, name: a.name, accs: [] });
      p.accs.push(a);
    });
    byPerson.sort((x, y) => (x.name || x.email).localeCompare(y.name || y.email) || x.email.localeCompare(y.email));
    // Whether the caller can add them to more of the body's disciplines.
    const moreFor = (p) => withDisc && addChoices.some(([id]) => !p.accs.some((x) => !x.deleted_at && (x.discipline || "") === id));
    // A person's status: active in all their disciplines (green), in none (red), or a mix (orange).
    const personStatus = (p) => {
      const live = p.accs.filter((a) => !a.deleted_at);
      const sts = (live.length ? live : p.accs).map(accStatus);
      if (sts.every((x) => x === "active")) return ["active", "account-status-ok"];
      if (!sts.includes("active")) return [sts.every((x) => x === sts[0]) ? sts[0] : "inactive", "account-status-off"];
      return ["mixed", "account-status-mixed"];
    };
    const roleName = (r) => (r === "technical_director" ? "Technical director" : "Scrutineer");
    ui.accOpen = ui.accOpen || {};
    const cols = withDisc ? 5 : 4;
    const details = (p) => h("div", { class: "account-acc-details" }, [
      h("table", { class: "account-table" }, [
        h("tr", {}, [withDisc ? "Discipline" : null, "Role", "License", "Expires", "Code", "Permissions", "Status", ""].filter((t) => t !== null).map((t) => h("th", {}, [t]))),
        p.accs.map((a) => {
          const changeable = canChange(a);
          const st = accStatus(a);
          const editing = ui.permEdit && ui.permEdit.id === a.id;
          const may = (perm) => canIn(b.id, a.discipline, perm);
          const row = h("tr", {}, [
            withDisc ? h("td", {}, [a.discipline ? disciplineName(b.id, a.discipline) : "All"]) : null,
            h("td", {}, [roleName(a.role)]),
            h("td", {}, [a.license_number || ""]), h("td", {}, [a.license_expires ? fmtDate(a.license_expires) : "—"]), h("td", {}, [a.scrutineer_code || ""]),
            h("td", { title: accPermissions(a).map((x) => PERMISSIONS.find(([k]) => k === x)[1]).join("\n") }, [permSummary(a)]),
            h("td", { class: st === "active" ? "account-status-ok" : "account-status-off" }, [st]),
            h("td", { class: "account-row-actions" }, changeable ? [
              may("renew_licenses") ? btn(a.license_expires ? "Renew" : "Set expiry", () => renew(a), "small secondary") : null,
              may("edit_permissions") && a.role !== "technical_director" ? btn("Permissions", () => { ui.permEdit = editing ? null : { id: a.id, perms: accPermissions(a).slice() }; render(); }, editing ? "small" : "small secondary") : null,
              st === "disabled" || st === "deleted"
                ? (may(st === "deleted" ? "delete_scrutineers" : "renew_licenses") ? btn("Re-enable", () => setAccState(a, "active"), "small secondary") : null)
                : [may("renew_licenses") ? btn("Disable", () => setAccState(a, "disabled"), "small secondary") : null,
                  may("delete_scrutineers") ? btn("Delete", () => setAccState(a, "deleted"), "small secondary") : null],
            ] : []),
          ]);
          if (!editing) return row;
          return [row, h("tr", {}, [h("td", { colspan: withDisc ? "8" : "7" }, [
            desc(a.name + "'s permissions" + (a.discipline ? " for " + disciplineName(b.id, a.discipline) : "") + ":"),
            permissionBoxes(b.id, a.discipline, ui.permEdit.perms, (next) => { ui.permEdit.perms = next; render(); }),
            actions(btn("Save permissions", () => savePermissions(a, ui.permEdit.perms), "small"),
              btn("Standard scrutineer", () => savePermissions(a, null), "small secondary"),
              btn("Cancel", () => { ui.permEdit = null; render(); }, "small secondary")),
          ])])];
        }),
      ]),
      moreFor(p) && (p.accs.some((a) => a.role === "scrutineer") || admin) ? actions(btn("Add a discipline", () => openAdd(p.accs[0]), "small secondary")) : null,
    ]);
    out.push(people.length ? h("table", { class: "account-table account-people" }, [
      h("tr", {}, ["Name", "Email", withDisc ? "Disciplines" : null, "Role", "Status"].filter((t) => t !== null).map((t) => h("th", {}, [t]))),
      byPerson.map((p) => {
        const open = !!ui.accOpen[p.email];
        const flip = () => { ui.accOpen[p.email] = !open; if (open && ui.permEdit && p.accs.some((a) => a.id === ui.permEdit.id)) ui.permEdit = null; render(); };
        const [st, cls] = personStatus(p);
        const live = p.accs.filter((a) => !a.deleted_at);
        const row = h("tr", { class: "account-person" + (open ? " open" : ""), role: "button", tabindex: "0", "aria-expanded": open ? "true" : "false", onclick: flip,
          onkeydown: (k) => { if (k.key === "Enter" || k.key === " ") { k.preventDefault(); flip(); } } }, [
          h("td", {}, [h("span", { class: "account-person-caret" }, [open ? "▾" : "▸"]), " " + (p.name || "")]), h("td", {}, [p.email]),
          withDisc ? h("td", {}, [(live.length ? live : p.accs).map((a) => (a.discipline ? disciplineName(b.id, a.discipline) : "All")).join(", ")]) : null,
          h("td", {}, [[...new Set(p.accs.map((a) => roleName(a.role)))].join(", ")]),
          h("td", { class: cls }, [st]),
        ]);
        return open ? [row, h("tr", { class: "account-person-details" }, [h("td", { colspan: String(cols) }, [details(p)])])] : row;
      }),
    ]) : desc("No scrutineers yet."));
    return out;
  }

  // ---- Logbook requests (supabase/migrations/20261120000000_design_reviews.sql) ----
  // A roll cage design sent from the Rollcage assessment tool to this scrutineer for its logbook:
  // open it (it becomes a logbook to prepare, on this device), inspect the car, issue the logbook
  // -- which completes the request -- or decline it, saying why.
  const DESIGN_BUCKET = "design-files";
  async function loadLogbookRequests() {
    try { ui.designRequests = await rpc("my_design_requests"); } catch (e) { ui.designRequests = []; fail(e); }
    render();
  }
  const myLogbookRequests = () => (ui.designRequests || []).flatMap((d) => d.requests.filter((r) => r.mine && r.kind === "logbook").map((r) => ({ d, r })));
  async function designNotify(requestId, kind) {
    const { data } = await sb.auth.getSession();
    const token = data && data.session && data.session.access_token;
    const r = await fetch("/api/notify", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ requestId, kind }) });
    return r.ok;
  }
  async function openLogbookRequest(d, r) {
    const v = d.versions[d.versions.length - 1];
    ui.busy = "Downloading the design…"; render();
    try {
      const { data, error } = await sb.storage.from(DESIGN_BUCKET).download(v.fileSha);
      if (error) throw error;
      const file = JSON.parse(await data.text());
      // Already here (opened before): that copy, unless it's from an older version.
      const here = app.listLocal().find((s) => s.vehicle && s.vehicle.logbookRequest && s.vehicle.logbookRequest.id === r.id);
      await app.importData(file, { replace: here && here.vehicle.logbookRequest.seq !== v.seq ? here.sessionId : null, open: !here || here.vehicle.logbookRequest.seq !== v.seq,
        vehicle: { logbookRequest: { id: r.id, designId: d.id, seq: v.seq, ownerEmail: d.ownerEmail, title: d.title } } });
      if (here && here.vehicle.logbookRequest.seq === v.seq) app.openLocal(here.sessionId);
      ui.busy = null;
      // The owner's email, for the logbook (when the design doesn't say).
      const rc = app.currentRollcage();
      if (!((rc.answers || {}).vehicle_owner_email || {}).value) app.setAnswer("vehicle_owner_email", d.ownerEmail);
      goMode("create");
      say("pass", "\u201c" + d.title + "\u201d is open below, from " + d.ownerEmail + "'s request. Inspect the car, complete the logbook information, then issue it: that completes the request.");
    } catch (e) { ui.busy = null; fail(e); }
  }
  async function declineLogbookRequest(d, r) {
    const note = prompt("Decline the logbook request -- why? (" + d.ownerEmail + " sees it)", "");
    if (!note || !note.trim()) return;
    try {
      await rpc("return_design_request", { p_id: r.id, p_note: note.trim(), p_decline: true });
      const mailed = await designNotify(r.id, "returned").catch(() => false);
      say("pass", "Request declined" + (mailed ? ": " + d.ownerEmail + " was emailed." : "."));
      loadLogbookRequests();
    } catch (e) { fail(e); }
  }
  // A design's history: its versions and where it went.
  function designHistory(d) {
    const events = d.versions.map((v) => ({ at: v.createdAt, text: "Version " + v.seq + " by " + (v.role === "owner" ? "the owner" : v.authorName) + (v.note ? ": " + v.note : "") }))
      .concat(d.requests.flatMap((r) => [{ at: r.createdAt, text: (r.kind === "logbook" ? "Logbook requested from " : "Sent for review to ") + r.reviewerName + " (version " + r.versionSeq + ")" + (r.message ? ": " + r.message : "") }]
        .concat(r.handledAt ? [{ at: r.handledAt, text: r.status === "returned" ? "Returned by " + r.reviewerName + (r.returnedSeq > r.versionSeq ? " with version " + r.returnedSeq : " unchanged") + (r.returnNote ? ": " + r.returnNote : "")
          : r.status === "declined" ? "Declined by " + r.reviewerName + (r.returnNote ? ": " + r.returnNote : "")
          : r.status === "withdrawn" ? "Request to " + r.reviewerName + " withdrawn"
          : "Logbook " + (r.logbookNumber || "") + " issued by " + r.reviewerName }] : [])))
      .sort((a, b) => (a.at < b.at ? -1 : 1));
    return h("ol", { class: "account-design-history" }, events.map((e) => h("li", {}, [h("span", { class: "element-desc" }, [fmtDate(e.at) + " "]), e.text])));
  }
  function renderLogbookRequests() {
    if (ui.designRequests === undefined) { ui.designRequests = null; loadLogbookRequests(); }
    if (!ui.designRequests) return [desc("Loading…")];
    const all = myLogbookRequests();
    const open = all.filter(({ r }) => r.status === "open"), done = all.filter(({ r }) => r.status !== "open");
    const card = ({ d, r }) => h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title account-card-title-row" }, [h("span", {}, [d.title]),
        h("span", { class: "badge " + (r.status === "open" ? "req" : r.status === "issued" ? "pass" : "info") }, [r.status === "open" ? "waiting" : r.status === "issued" ? "issued " + (r.logbookNumber || "") : r.status])]),
      desc(["from " + d.ownerEmail, "sent " + fmtDate(r.createdAt), d.versions.length + " version" + (d.versions.length === 1 ? "" : "s"), [r.bodyName, r.disciplineName].filter(Boolean).join(" "),
        r.keepHistory ? "keep its design history with the logbook" : null].filter(Boolean).join(" · ")),
      r.message ? desc("\u201c" + r.message + "\u201d") : null,
      r.returnNote ? desc("Declined: " + r.returnNote) : null,
      actions(
        r.status === "open" ? btn("Open the design", () => openLogbookRequest(d, r), "small") : null,
        r.status === "open" ? btn("Decline", () => declineLogbookRequest(d, r), "small secondary") : null,
        h("a", { class: "btn small secondary", href: "mailto:" + d.ownerEmail }, ["Email " + d.ownerEmail]),
        btn(ui.show["dh" + r.id] ? "Hide its history" : "Design history", () => toggle("dh" + r.id), "small secondary"),
      ),
      ui.show["dh" + r.id] ? designHistory(d) : null,
    ]);
    return [
      desc("Roll cage designs sent to you from the Rollcage assessment tool for a logbook. Open one: it opens as a logbook to prepare, on this device. Inspect the car, complete the logbook information, then issue it -- that completes the request, and the owner is emailed as usual."),
      actions(btn("Refresh", loadLogbookRequests, "small secondary")),
      open.length ? open.map(card) : desc("No logbook requests waiting."),
      done.length ? section("requestsDone", "Done (" + done.length + ")", done.map(card)) : null,
    ];
  }
  // A logbook's design history (when its owner let it keep it).
  async function loadLogbookDesign(id) {
    ui.logbookDesigns = ui.logbookDesigns || {};
    try { ui.logbookDesigns[id] = (await rpc("logbook_design_history", { p_logbook: id })) || false; } catch (e) { ui.logbookDesigns[id] = false; fail(e); }
    render();
  }
  function logbookDesignPanel(id) {
    ui.logbookDesigns = ui.logbookDesigns || {};
    if (!(id in ui.logbookDesigns)) { ui.logbookDesigns[id] = null; loadLogbookDesign(id); }
    const d = ui.logbookDesigns[id];
    return h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Design history"]),
      d === null ? desc("Loading…") : d ? [desc("\u201c" + d.title + "\u201d, by " + d.ownerEmail + ": its versions and reviews before this logbook was issued."), designHistory(d)]
        : desc("This logbook didn't keep a design history (it wasn't issued from a design request, or its owner chose not to).")]);
  }
  // Annual sticker applications: the opt-in daily digest, per body and discipline.
  async function loadStickerAlerts() {
    try { ui.stickerAlerts = await rpc("my_sticker_alerts"); } catch (e) { ui.stickerAlerts = []; }
    render();
  }
  function stickerAlertBox(a) {
    if (ui.stickerAlerts === undefined) { ui.stickerAlerts = null; loadStickerAlerts(); }
    if (!ui.stickerAlerts) return null;
    const disc = annualDisc(a);
    const on = ui.stickerAlerts.some((x) => x.body === a.body && x.discipline === disc);
    const where = [bodyName(a.body), annualDiscName(a)].filter(Boolean).join(" ");
    return h("div", { class: "account-checks" }, [h("label", {}, [
      h("input", { type: "checkbox", checked: on, onchange: async (e) => {
        try { await rpc("set_sticker_alert", { p_body: a.body, p_discipline: disc, p_on: e.target.checked }); await loadStickerAlerts();
          say("pass", e.target.checked ? "You'll get a daily email when new applications arrive for " + where + "." : "No more digest emails for " + where + "."); }
        catch (err) { fail(err); loadStickerAlerts(); } } }),
      " Email me a daily digest of new applications for " + where])]);
  }

  // ---- Fabricators and scrutineers near you (supabase/migrations/20261119000000_fabricators_directory.sql) ----
  // The public directory: approved roll cage fabricators, and scrutineers who chose to be listed,
  // with their city and state/province. Anyone sees it (signed in or not, also at ?directory);
  // fabricators apply here to be listed, and scrutineers set their own listing.
  // ui.dir: { kind, body, discipline, logbooks, search, fabs, scrs }
  const place = (x) => [x.city, x.region, x.country].filter(Boolean).join(", ");
  const scopeName = (x) => [x.bodyName || bodyName(x.body), x.disciplineName].filter(Boolean).join(" ");
  function dirState() {
    if (!ui.dir) ui.dir = { kind: "fabricators", body: "", discipline: "", logbooks: false, search: "", fabs: null, scrs: null };
    return ui.dir;
  }
  // After a listing changes: load the directory again, on the same tab.
  function reloadDirectory() { if (!ui.dir) return; ui.dir.fabs = null; ui.dir.scrs = null; }
  async function loadDirectory() {
    const d = dirState();
    try {
      const [fabs, scrs] = await Promise.all([rpc("fabricator_directory", {}), rpc("scrutineer_directory", {})]);
      d.fabs = fabs || []; d.scrs = scrs || [];
    } catch (e) { d.fabs = d.fabs || []; d.scrs = d.scrs || []; fail(e); }
    render();
  }
  // One card per business (or person) and place, with every body and discipline it's listed for.
  function groupListings(list, keyOf) {
    const out = new Map();
    list.forEach((x) => {
      const k = keyOf(x);
      if (!out.has(k)) out.set(k, Object.assign({}, x, { scopes: [] }));
      const g = out.get(k);
      const sc = scopeName(x) + (x.issuesLogbooks ? " (issues logbooks)" : "");
      if (!g.scopes.includes(sc)) g.scopes.push(sc);
      if (x.issuesLogbooks) g.issuesLogbooks = true;
    });
    return [...out.values()];
  }
  // What a fabricator builds for, by body: "SCCA (Road Racing, Time Trial), NASA (Rally)".
  function buildsForText(list) {
    const byBody = new Map();
    (list || []).forEach((b) => { if (!byBody.has(b.bodyName)) byBody.set(b.bodyName, []); byBody.get(b.bodyName).push(b.discipline); });
    return [...byBody.entries()].map(([name, ds]) => name + " (" + ds.join(", ") + ")").join("; ");
  }
  const certText = (list) => (list || []).map((c) => [c.bodyName, c.disciplineName].filter(Boolean).join(" ")).join(", ");
  function renderDirectory() {
    const d = dirState();
    if (d.fabs === null && !d.loading) { d.loading = true; loadDirectory().finally(() => { d.loading = false; }); }
    if (d.fabs === null) return [desc("Loading the directory…")];
    const words = d.search.toLowerCase().split(/\s+/).filter(Boolean);
    const near = (x) => words.every((w) => [x.business, x.contactName, x.name, place(x)].filter(Boolean).join(" ").toLowerCase().includes(w));
    const scrGroups = groupListings(d.scrs, (x) => x.name + "|" + place(x));
    const head = [
      tabs([["fabricators", "Fabricators (" + d.fabs.length + ")"], ["scrutineers", "Scrutineers (" + scrGroups.length + ")"]], d.kind, (t) => { d.kind = t; d.body = ""; d.discipline = ""; render(); }),
    ];
    if (d.kind === "fabricators") {
      // PassTech's bodies, as the fabricators listed them.
      const bodies = [...new Map(d.fabs.flatMap((x) => x.buildsFor || []).map((b) => [b.body, b.bodyName])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
      const discs = [...new Map(d.fabs.flatMap((x) => x.buildsFor || []).filter((b) => b.body === d.body).map((b) => [b.id, b.discipline])).entries()];
      const list = d.fabs.filter((x) => (!d.body || (x.buildsFor || []).some((b) => b.body === d.body && (!d.discipline || b.id === d.discipline)))
        && (!d.certified || (x.certifications || []).length) && near(x));
      return head.concat([
        desc("Roll cage fabricators, and the sanctioning bodies they build cages for. \u201cCertified\u201d: a sanctioning body approved them. Contact them through their website or phone -- or send them your design for review from the Rollcage assessment tool."),
        h("div", { class: "field-row" }, [
          field("Builds for", select([["", "Any sanctioning body"]].concat(bodies), d.body, (v) => { d.body = v; d.discipline = ""; render(); })),
          discs.length > 1 ? field("Discipline", select([["", "Any"]].concat(discs), d.discipline, (v) => { d.discipline = v; render(); })) : null,
          field("Near (city, state…)", input({ value: d.search, "data-id": "dir-search", placeholder: "e.g. Concord NH" }, (v) => { d.search = v; render(); restoreFocus("dir-search"); })),
        ]),
        h("div", { class: "account-checks" }, [h("label", {}, [
          h("input", { type: "checkbox", checked: !!d.certified, onchange: (e) => { d.certified = e.target.checked; render(); } }), " Only those certified by a sanctioning body"])]),
        list.length ? list.map((x) => h("div", { class: "account-card" }, [
          h("div", { class: "account-card-title account-card-title-row" }, [h("span", {}, [x.business]),
            (x.certifications || []).length ? h("span", { class: "badge pass", title: "Certified by " + certText(x.certifications) }, ["certified"]) : null]),
          desc([place(x), x.contactName ? "contact " + x.contactName : null].filter(Boolean).join(" · ")),
          (x.buildsFor || []).length ? desc("Builds for " + buildsForText(x.buildsFor)) : null,
          (x.certifications || []).length ? desc("Certified by " + certText(x.certifications)) : null,
          x.about ? desc("\u201c" + x.about + "\u201d") : null,
          x.website || x.phone ? actions(
            x.website ? h("a", { class: "btn small secondary", href: /^https?:\/\//i.test(x.website) ? x.website : "https://" + x.website, target: "_blank", rel: "noopener" }, ["Website"]) : null,
            x.phone ? h("a", { class: "btn small secondary", href: "tel:" + x.phone.replace(/[^0-9+]/g, "") }, [x.phone]) : null,
          ) : null,
        ])) : desc(d.fabs.length ? "Nobody matches." : "No fabricators listed yet."),
      ]);
    }
    const bodies = [...new Map(d.scrs.map((x) => [x.body, x.bodyName || bodyName(x.body)])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const discs = [...new Map(d.scrs.filter((x) => x.body === d.body && x.discipline).map((x) => [x.discipline, x.disciplineName])).entries()];
    const hit = (x) => (!d.body || x.body === d.body) && (!d.discipline || !x.discipline || x.discipline === d.discipline) && (!d.logbooks || x.issuesLogbooks) && near(x);
    const list = groupListings(d.scrs.filter(hit), (x) => x.name + "|" + place(x));
    return head.concat([
      desc("Scrutineers who chose to be listed, and where they are. To get a logbook issued, look for one who issues logbooks for your sanctioning body."),
      h("div", { class: "field-row" }, [
        field("Sanctioning body", select([["", "Any"]].concat(bodies), d.body, (v) => { d.body = v; d.discipline = ""; render(); })),
        discs.length ? field("Discipline", select([["", "Any"]].concat(discs), d.discipline, (v) => { d.discipline = v; render(); })) : null,
        field("Near (city, state…)", input({ value: d.search, "data-id": "dir-search", placeholder: "e.g. Concord NH" }, (v) => { d.search = v; render(); restoreFocus("dir-search"); })),
      ]),
      h("div", { class: "account-checks" }, [h("label", {}, [
        h("input", { type: "checkbox", checked: d.logbooks, onchange: (e) => { d.logbooks = e.target.checked; render(); } }), " Only those who issue logbooks"])]),
      list.length ? list.map((x) => h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title account-card-title-row" }, [h("span", {}, [x.name]),
          x.issuesLogbooks ? h("span", { class: "badge pass" }, ["issues logbooks"]) : null]),
        desc([place(x), x.role === "technical_director" ? "technical director" : null].filter(Boolean).join(" · ")),
        desc("Accredited by " + x.scopes.join(", ")),
      ])) : desc(d.scrs.length ? "Nobody matches." : "No scrutineers listed yet."),
    ]);
  }
  // ---- Fabricators: their own listing (what they build for), and certification by a body ----
  const fabForm = { business: "", contactName: "", city: "", region: "", country: "", website: "", phone: "", about: "", buildsFor: {}, listed: true, note: "", targets: {} };
  // PassTech's sanctioning bodies and disciplines (passtech-bodies.json, tools/passtech-bodies.mjs).
  async function loadPassTechBodies() {
    try { ui.ptBodies = (await (await fetch("/passtech-bodies.json?v=1")).json()).rulesets; } catch (e) { ui.ptBodies = []; }
    render();
  }
  async function loadMyFabricator() {
    try {
      const [apps, prof] = await Promise.all([rpc("my_fabricator_applications"), rpc("my_fabricator_profile")]);
      ui.myFab = apps || []; ui.fabProfile = prof || false;
    } catch (e) { ui.myFab = []; ui.fabProfile = false; fail(e); }
    render();
  }
  const FAB_STATUS = { pending: ["info", "waiting for approval"], approved: ["pass", "certified"], declined: ["fail", "declined"], withdrawn: ["info", "withdrawn"], removed: ["fail", "removed"] };
  function fabDetailFields() {
    return [
      h("div", { class: "field-row" }, [
        field("Business name", input({ value: fabForm.business }, (v) => { fabForm.business = v; })),
        field("Contact name", input({ value: fabForm.contactName }, (v) => { fabForm.contactName = v; })),
      ]),
      h("div", { class: "field-row" }, [
        field("City", input({ value: fabForm.city }, (v) => { fabForm.city = v; })),
        field("State / province", input({ value: fabForm.region }, (v) => { fabForm.region = v; })),
        field("Country", input({ value: fabForm.country, placeholder: "e.g. USA" }, (v) => { fabForm.country = v; })),
      ]),
      h("div", { class: "field-row" }, [
        field("Website", input({ value: fabForm.website, placeholder: "e.g. www.example.com" }, (v) => { fabForm.website = v; })),
        field("Phone", input({ value: fabForm.phone }, (v) => { fabForm.phone = v; })),
      ]),
    ];
  }
  // The bodies and disciplines to tick, grouped by discipline (Rally, Road Racing...).
  function buildsForBoxes() {
    if (ui.ptBodies === undefined) { ui.ptBodies = null; loadPassTechBodies(); }
    if (!ui.ptBodies) return desc("Loading the sanctioning bodies…");
    const groups = new Map();
    ui.ptBodies.forEach((r) => { if (!groups.has(r.group)) groups.set(r.group, []); groups.get(r.group).push(r); });
    return h("div", { class: "account-builds-for" }, [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([group, list]) => h("fieldset", { class: "account-perm-group" }, [
      h("legend", {}, [group]),
      list.map((r) => h("label", { class: "account-checks" }, [h("input", { type: "checkbox", checked: !!fabForm.buildsFor[r.id], onchange: (e) => { fabForm.buildsFor[r.id] = e.target.checked ? r : null; } }),
        " " + r.bodyName + (r.discipline && r.discipline !== group ? " -- " + r.discipline : "")])),
    ])));
  }
  function renderFabricatorSection() {
    if (ui.myFab === undefined) { ui.myFab = null; loadMyFabricator(); }
    if (ui.myFab === null) return h("div", { class: "account-card" }, [desc("Loading…")]);
    const prof = ui.fabProfile;
    const mine = ui.myFab;
    const live = mine.filter((f) => f.status === "pending" || f.status === "approved");
    const editProfile = () => {
      Object.assign(fabForm, prof ? { business: prof.business || "", contactName: prof.contactName || "", city: prof.city || "", region: prof.region || "", country: prof.country || "",
        website: prof.website || "", phone: prof.phone || "", about: prof.about || "", listed: prof.listed !== false,
        buildsFor: Object.fromEntries((prof.buildsFor || []).map((b) => [b.id, b])) } : { buildsFor: {}, listed: true });
      ui.show.fabEdit = true; ui.show.fabApply = false; render();
    };
    const saveProfile = async () => {
      try {
        ui.fabProfile = await rpc("save_fabricator_profile", { p: Object.assign({}, fabForm, { buildsFor: Object.values(fabForm.buildsFor).filter(Boolean) }) });
        ui.show.fabEdit = false; reloadDirectory();
        say("pass", ui.fabProfile.listed ? "Your listing is saved: you're in the fabricator directory." : "Your listing is saved (not shown in the directory).");
      } catch (e) { fail(e); }
    };
    // Out of the public directory (or back in), keeping the listing's details and certifications.
    const setListed = async (on) => {
      if (!on && !confirm("Remove your listing from the public directory? Competitors won't find you there or be able to send you designs; your details and certifications are kept, and you can show it again later.")) return;
      try {
        ui.fabProfile = await rpc("save_fabricator_profile", { p: Object.assign({}, prof, { listed: on }) });
        reloadDirectory();
        say("pass", on ? "Your listing is back in the fabricator directory." : "Your listing is no longer in the fabricator directory.");
      } catch (e) { fail(e); }
    };
    const taken = new Set(live.map((f) => f.body + "|" + (f.discipline || "")));
    const targets = (ui.bodies || []).filter((b) => !b.disabled_at && !b.deleted_at).flatMap((b) => {
      const ds = disciplinesOf(b.id);
      return (ds.length ? ds.map((d) => [b.id, d.id, b.name + " " + d.name]) : [[b.id, "", b.name]]).filter(([bid, did]) => !taken.has(bid + "|" + did));
    });
    const apply = async () => {
      const picked = Object.keys(fabForm.targets).filter((k) => fabForm.targets[k]).map((k) => { const [body, discipline] = k.split("|"); return { body, discipline: discipline || null }; });
      try {
        await rpc("apply_fabricator", { p: { targets: picked, note: fabForm.note } });
        fabForm.targets = {}; ui.show.fabApply = false;
        say("pass", "Certification request sent: the sanctioning body's technical director reviews it. Once approved, your listing says so.");
        loadMyFabricator();
      } catch (e) { fail(e); }
    };
    const withdraw = async (f) => {
      if (!confirm((f.status === "approved" ? "Give up your certification by " : "Withdraw your certification request to ") + scopeName(f) + "?")) return;
      try { await rpc("withdraw_fabricator", { p_id: f.id }); loadMyFabricator(); } catch (e) { fail(e); }
    };
    return [
      h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Roll cage fabricators: your listing"]),
        ui.show.fabEdit ? [
          desc("How competitors find you in the directory, and who you build cages for. Pick every sanctioning body and discipline you build for."),
          fabDetailFields(),
          field("About your work", h("textarea", { rows: 3, oninput: (e) => { fabForm.about = e.target.value; } }, [fabForm.about])),
          desc("You build cages for:"),
          buildsForBoxes(),
          h("div", { class: "account-checks" }, [h("label", {}, [h("input", { type: "checkbox", checked: fabForm.listed, onchange: (e) => { fabForm.listed = e.target.checked; } }), " Show my listing in the public directory"])]),
          actions(btn("Save my listing", saveProfile), btn("Cancel", () => toggle("fabEdit", false), "secondary")),
        ] : prof ? [
          desc([prof.business, place(prof), prof.listed === false ? "not shown in the directory" : "in the directory"].filter(Boolean).join(" · ")),
          (prof.buildsFor || []).length ? desc("Builds for " + buildsForText(prof.buildsFor)) : desc("Pick the sanctioning bodies you build for (Edit my listing)."),
          (prof.certifications || []).length ? desc("Certified by " + certText(prof.certifications)) : null,
          actions(btn("Edit my listing", editProfile, "small secondary"),
            prof.listed === false ? btn("Show it in the directory again", () => setListed(true), "small secondary") : btn("Remove my listing", () => setListed(false), "small secondary")),
        ] : [
          desc("Build roll cages? List yourself: your business, where you are, and the sanctioning bodies you build for (any PassTech offers). You're in the directory right away, and competitors can send you their designs for review from the Rollcage assessment tool."),
          actions(btn("Create my listing", editProfile, "small")),
        ],
      ]),
      prof ? h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Certification by a sanctioning body (optional)"]),
        desc("A sanctioning body on this site can certify you: its technical director reviews your request, and your listing then shows \u201cCertified by\u201d it."),
        mine.length ? mine.map((f) => h("div", { class: "account-entry" }, [
          h("span", { class: "account-entry-main" }, [h("strong", {}, [scopeName(f)]), " ",
            h("span", { class: "badge " + FAB_STATUS[f.status][0] }, [FAB_STATUS[f.status][1]]),
            h("span", { class: "element-desc" }, [" · asked " + fmtDate(f.appliedAt) + (f.decisionNote ? " · " + f.decisionNote : "")])]),
          f.status === "pending" || f.status === "approved" ? btn(f.status === "approved" ? "Give it up" : "Withdraw", () => withdraw(f), "small secondary") : null,
        ])) : null,
        targets.length ? actions(btn("Ask for certification", () => toggle("fabApply"), ui.show.fabApply ? "small" : "small secondary")) : null,
        ui.show.fabApply ? h("div", { class: "account-card" }, [
          desc("The sanctioning bodies (and disciplines) to ask:"),
          h("div", { class: "account-checks" }, targets.map(([bid, did, label]) => h("label", {}, [
            h("input", { type: "checkbox", checked: !!fabForm.targets[bid + "|" + did], onchange: (e) => { fabForm.targets[bid + "|" + did] = e.target.checked; } }), " " + label]))),
          field("For the technical director (experience, certifications…)", h("textarea", { rows: 3, oninput: (e) => { fabForm.note = e.target.value; } }, [fabForm.note])),
          actions(btn("Send the request", apply), btn("Cancel", () => toggle("fabApply", false), "secondary")),
        ]) : null,
      ]) : null,
    ];
  }
  // ---- A scrutineer's own directory listing ----
  async function loadStaffProfile() {
    try { ui.staffProfile = (await rpc("my_staff_profile")) || { city: "", region: "", country: "", listed: false }; } catch (e) { ui.staffProfile = { city: "", region: "", country: "", listed: false }; fail(e); }
    ui.staffListed = !!ui.staffProfile.listed;
    render();
  }
  function renderStaffProfile() {
    if (ui.staffProfile === undefined) { ui.staffProfile = null; loadStaffProfile(); }
    const p = ui.staffProfile;
    if (!p) return null;
    const save = async () => {
      try { await rpc("save_staff_profile", { p }); ui.staffListed = !!p.listed; say("pass", p.listed ? "You're listed in the scrutineer directory." : "Your location is saved; you're not listed."); reloadDirectory(); render(); }
      catch (e) { fail(e); }
    };
    const unlist = async () => {
      if (!confirm("Remove yourself from the public scrutineer directory? Competitors won't find you there any more; you can list yourself again later.")) return;
      try { await rpc("save_staff_profile", { p: Object.assign({}, p, { listed: false }) }); p.listed = false; ui.staffListed = false; say("pass", "You're no longer in the scrutineer directory."); reloadDirectory(); render(); }
      catch (e) { fail(e); }
    };
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Your listing as a scrutineer"]),
      desc("Your city and state/province, so competitors can find a scrutineer near them -- to get a logbook issued, for instance. Only your name, where you are and what you're accredited for show; never your email."),
      h("div", { class: "field-row" }, [
        field("City", input({ value: p.city || "" }, (v) => { p.city = v; })),
        field("State / province", input({ value: p.region || "" }, (v) => { p.region = v; })),
        field("Country", input({ value: p.country || "", placeholder: "e.g. USA" }, (v) => { p.country = v; })),
      ]),
      h("div", { class: "account-checks" }, [h("label", {}, [h("input", { type: "checkbox", checked: !!p.listed, onchange: (e) => { p.listed = e.target.checked; } }), " List me in the public scrutineer directory"])]),
      actions(btn("Save my scrutineer listing", save), ui.staffListed ? btn("Remove me from the directory", unlist, "secondary") : null),
    ]);
  }
  function renderDirectoryMode() {
    // Each tab has its own listing form: a scrutineer's under Scrutineers, a fabricator's under Fabricators.
    return renderDirectory().concat(dirState().kind === "scrutineers" ? [isStaff() ? renderStaffProfile() : null] : renderFabricatorSection());
  }
  // ---- A body's fabricators: applications to approve, and the approved ones ----
  async function loadBodyFabricators(b) {
    ui.bodyFabs = ui.bodyFabs || {};
    try { ui.bodyFabs[b] = await rpc("body_fabricators", { p_body: b }); } catch (e) { ui.bodyFabs[b] = []; fail(e); }
    render();
  }
  function renderBodyFabricators(b) {
    ui.bodyFabs = ui.bodyFabs || {};
    if (!(b.id in ui.bodyFabs)) { ui.bodyFabs[b.id] = null; loadBodyFabricators(b.id); }
    const all = ui.bodyFabs[b.id];
    if (!all) return [desc("Loading…")];
    const decide = async (f, status) => {
      const note = status === "approved" ? null : prompt(status === "declined" ? "Decline " + f.business + " -- why? (they see it)" : "Remove " + f.business + " from the list -- why? (they see it)", "");
      if (status !== "approved" && (!note || !note.trim())) return;
      try { await rpc("decide_fabricator", { p_id: f.id, p_status: status, p_note: note }); say("pass", f.business + (status === "approved" ? " is approved and listed." : status === "declined" ? " was declined." : " was removed.")); loadBodyFabricators(b.id); }
      catch (e) { fail(e); }
    };
    const card = (f) => h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title account-card-title-row" }, [h("span", {}, [f.business + (f.disciplineName ? " · " + f.disciplineName : "")]),
        h("span", { class: "badge " + FAB_STATUS[f.status][0] }, [FAB_STATUS[f.status][1]])]),
      desc([place(f), [f.contactName, f.email].filter(Boolean).join(", "), f.website, f.phone, "applied " + fmtDate(f.appliedAt)].filter(Boolean).join(" · ")),
      f.note ? desc("“" + f.note + "”") : null,
      f.decisionNote ? desc((f.status === "approved" ? "" : FAB_STATUS[f.status][1] + ": ") + f.decisionNote) : null,
      f.status === "pending" ? actions(btn("Approve", () => decide(f, "approved"), "small"), btn("Decline", () => decide(f, "declined"), "small secondary"))
        : f.status === "approved" ? actions(btn("Remove from the list", () => decide(f, "removed"), "small secondary")) : null,
    ]);
    if (ui.open.fabPending === undefined) { ui.open.fabPending = true; ui.open.fabApproved = true; }
    const pending = all.filter((f) => f.status === "pending"), approved = all.filter((f) => f.status === "approved"), past = all.filter((f) => f.status !== "pending" && f.status !== "approved");
    return [
      desc("Fabricators list themselves (Fabricators and scrutineers, on the home screen), then may ask for your certification. Approved ones show \u201cCertified by\u201d this body in the public directory."),
      section("fabPending", "Waiting for approval (" + pending.length + ")", pending.length ? pending.map(card) : [desc("No applications waiting.")]),
      section("fabApproved", "Approved (" + approved.length + ")", approved.length ? approved.map(card) : [desc("No approved fabricators yet.")]),
      past.length ? section("fabPast", "Declined, withdrawn and removed (" + past.length + ")", past.map(card)) : null,
    ];
  }

  // ---- Public view (?logbook=<token>) --------------------------------------
  async function loadPublic(token) {
    ui.publicView = { token, data: undefined };
    render();
    try { ui.publicView.data = await rpc("public_logbook", { p_token: token }); } catch (e) { fail(e); }
    render();
    // Its vehicle photos and rollcage pictures, as the owner shows them (the
    // public copy of the records leaves the others out), and its 3D model.
    const d = ui.publicView.data;
    if (!d) return;
    const cageRec = latestWith(d.records, "cage");
    const cage = cageRec && cageRec.cage;
    if (d.shows && d.shows.model3d && cage && cage.answers && app && app.cageSnapshot) {
      app.cageSnapshot(cage).then((shot) => { if (ui.publicView && ui.publicView.data === d) { ui.publicView.model = shot; render(); } });
    }
    const withPictures = latestWith(d.records, "pictures");
    const withVehicle = latestWith(d.records, "vehiclePhotos");
    const load = async (shas, key) => {
      ui.publicView[key] = [];
      for (const sha of shas) {
        try {
          const { data, error } = await sb.storage.from(PHOTO_BUCKET).download(sha);
          if (error) continue;
          ui.publicView[key].push(URL.createObjectURL(data));
          render();
        } catch (e) { /* not shown */ }
      }
    };
    await load(withVehicle ? ["front", "rear"].map((slot) => withVehicle.vehiclePhotos[slot] && withVehicle.vehiclePhotos[slot].sha256).filter(Boolean) : [], "vehiclePhotos");
    await load(withPictures ? withPictures.pictures.map((p) => p.sha256).filter(Boolean) : [], "cagePhotos");
  }
  // A tubing answer ({ material, diameter, thickness }) in words.
  const TUBE_MATERIALS = { cds_dom: "DOM steel", cds: "CDS steel", chromoly_4130: "4130 chromoly", docol_r8: "Docol R8", t45: "T45", other: "other material" };
  function tubeLine(v) {
    if (!v || typeof v !== "object") return null;
    const dim = (x) => (x && x.val !== "" && x.val != null ? x.val + (x.unit === "mm" ? " mm" : '"') : null);
    const size = [dim(v.diameter), dim(v.thickness)].filter(Boolean).join(" x ");
    const text = [v.material ? TUBE_MATERIALS[v.material] || v.material : null, size].filter(Boolean).join(", ");
    return text || null;
  }
  function renderPublic() {
    const d = ui.publicView.data;
    if (d === undefined) return desc("Loading the logbook…");
    if (!d) return h("p", { class: "verdict fail" }, ["This logbook link isn't valid or has been turned off by the owner."]);
    const issueRec = d.records.find((r) => r.kind === "issue");
    const v = issueRec && issueRec.body.vehicle;
    const cageRec = latestWith(d.records, "cage");
    const ans = (cageRec && cageRec.cage && cageRec.cage.answers) || {};
    const tubes = d.shows && d.shows.tubing
      ? [["Primary tubing", ans.primary_tubing], ["Secondary tubing", ans.secondary_tubing]].map(([label, a]) => [label, tubeLine(a && a.value)]).filter(([, t]) => t)
      : [];
    const gallery = (urls) => h("div", { class: "account-photos" }, urls.map((url) => h("a", { href: url, target: "_blank", rel: "noopener", title: "Open full size" }, [h("img", { src: url, alt: "" })])));
    const vp = ui.publicView.vehiclePhotos || [], cp = ui.publicView.cagePhotos || [];
    return h("div", {}, [
      h("div", { class: "account-card-title" }, [vehicleLine(v) || "Logbook", " · ", d.digitalNumber]),
      desc([d.endorsements ? endorsementText(d.endorsements) : d.bodyName + (d.bodyNumbers[d.body] ? " logbook " + d.bodyNumbers[d.body] : ""), d.vin ? "VIN " + d.vin : null, "status: " + d.status, "issued " + fmtDate(d.issuedAt)].filter(Boolean).join(" · ")),
      verificationSummary(d.records.filter((r) => r.kind === "verification").map((r) => ({ at: r.createdAt, by: r.author, items: (r.body && r.body.items) || [] }))),
      issueRec && issueRec.body.owner ? desc("Owner: " + [issueRec.body.owner.name, issueRec.body.owner.email].filter(Boolean).join(", ")) : null,
      vp.length ? gallery(vp) : null,
      ui.publicView.model ? h("div", { class: "account-public-model" }, [h("img", { src: ui.publicView.model, alt: "The cage's 3D model" })]) : null,
      tubes.length ? h("ul", { class: "account-public-tubes" }, tubes.map(([label, t]) => h("li", {}, [h("strong", {}, [label + ": "]), t]))) : null,
      cp.length ? h("h4", {}, ["Rollcage pictures"]) : null,
      cp.length ? gallery(cp) : null,
      h("ol", { class: "account-records" }, d.records.map((r) => h("li", {}, [
        (RECORD_KINDS[r.kind] || r.kind) + " -- " + new Date(r.createdAt).toLocaleDateString() + " by " + r.author + (r.license ? " (" + r.authorBody.toUpperCase() + " " + r.license + ")" : ""),
        recordDetail(r.body),
        r.body && (r.body.note || r.body.notes) ? ": " + (r.body.note || r.body.notes) : "",
      ]))),
    ]);
  }

  // ---- A scanned tech sticker (?s=<code>, stickers.js) ----------------------
  // What it vouches for, to anyone (names only to scrutineers); a scrutineer
  // of its body can void it. A logbook sticker opens the logbook's public view.
  async function loadSticker(code) {
    ui.stickerView = { code, data: undefined };
    render();
    try {
      const d = ui.stickerView.data = await rpc("sticker_view", { p_code: code });
      if (d && d.kind === "logbook" && d.status === "valid" && d.logbook && d.logbook.publicToken) {
        ui.stickerView = null;
        return loadPublic(d.logbook.publicToken);
      }
      if (d && d.kind === "gear") TechSheet.loadCatalog().then((c) => { if (ui.stickerView) { ui.stickerView.catalog = c; render(); } }, () => {});
    } catch (e) {
      // No connection: from this device's offline copies, if it has one with this sticker.
      const d = isNetworkError(e) ? await offlineSticker(code).catch(() => null) : null;
      ui.stickerView.data = d;
      if (d && d.kind === "gear") TechSheet.loadCatalog().then((c) => { if (ui.stickerView) { ui.stickerView.catalog = c; render(); } }, () => {});
      if (!d) fail(isNetworkError(e) ? new Error("No connection, and this sticker isn't in this device's offline copy.") : e);
    }
    render();
  }
  function stickerStandard(cat, id) {
    const c = (ui.stickerView && ui.stickerView.catalog) || ui.stickerCatalog;
    const x = c && c.categories.find((y) => y.id === cat);
    return (((x && x.standards) || []).concat(c ? c.categories.flatMap((y) => y.standards || []) : []).find((s) => s.id === id) || {}).label || id;
  }
  async function voidSticker(code) {
    const reason = prompt("Void sticker " + Stickers.fmtCode(code) + " -- why? (e.g. failed tech, item replaced, sticker copied)", "");
    if (!reason || !reason.trim()) return;
    try {
      await rpc("void_sticker", { p_code: code, p_reason: reason.trim() });
      say("pass", "Sticker " + Stickers.fmtCode(code) + " is void.");
      if (ui.stickerView) loadSticker(code);
      if (ui.techSheet) loadSheetStickers();
    } catch (e) { fail(e); }
  }
  function renderSticker() {
    const v = ui.stickerView;
    if (v.data === undefined) return desc("Loading the sticker…");
    if (!v.data) return h("p", { class: "verdict fail" }, ["There's no sticker " + Stickers.fmtCode(v.code) + " -- check the code printed under the QR code."]);
    const d = v.data;
    return Stickers.view(d, { photoUrl: techPhotoUrl, standardLabel: stickerStandard, lines: TechSheet.lines,
      onVoid: d.staff && !d.offlineAsOf && ui.roles && canIn(d.body, d.discipline, "void_stickers") ? () => voidSticker(d.code) : null,
      onOpenLogbook: d.logbook && d.logbook.publicToken ? () => { ui.stickerView = null; loadPublic(d.logbook.publicToken); } : null });
  }

  // ---- Annual safety stickers (supabase/migrations/20261025000000_annual_stickers.sql) ----
  // A body's season stickers for gear, outside an event: the scrutineer picks the body and season,
  // then fills in one item at a time -- new, from last season's sticker, or from a competitor's
  // application (PassTech) -- marks it Pass and issues its sticker.
  // ui.annual: { body, season, tab, item, applications, stickers, busy }
  //   item: { category, owner, competitor (an application's gear and photos, as a team's line),
  //           inspection, view, replaces (the sticker read), application (its id) }
  // Gear stickers (issue_annual_stickers) and car stickers (issue_annual_car_stickers) are separate permissions.
  const ANNUAL_PERMS = ["issue_annual_stickers", "issue_annual_car_stickers"];
  const annualGear = (a) => canIn(a.body, annualDisc(a) || null, "issue_annual_stickers");
  const annualCars = (a) => a.discipline !== NO_DISCIPLINE && canIn(a.body, annualDisc(a) || null, "issue_annual_car_stickers");
  function annualBodies() {
    return ui.bodies.filter((b) => !b.disabled_at && !b.deleted_at && ANNUAL_PERMS.some((p) => can(b.id, p)));
  }
  // The body's disciplines the caller issues annual stickers for (a body without any: "").
  function annualDisciplines(body) {
    const list = disciplinesOf(body);
    return list.length ? list.filter((d) => ANNUAL_PERMS.some((p) => canIn(body, d.id, p))) : null;
  }
  // A body's stickers from before it had disciplines (discipline null): to see and void, not to issue.
  const NO_DISCIPLINE = "__none";
  // The discipline to ask the server for ("" for none).
  const annualDisc = (a) => (a.discipline === NO_DISCIPLINE ? "" : a.discipline || "");
  const annualDiscName = (a) => (a.discipline === NO_DISCIPLINE ? "(no discipline)" : disciplineName(a.body, a.discipline));
  // a.discipline: the discipline picked ("" for a body without any); ready once it's set.
  const annualReady = (a) => !!a.body && (annualDisciplines(a.body) === null || !!a.discipline);
  function annualPickBody(a, body) {
    a.body = body;
    const ds = annualDisciplines(body);
    a.discipline = ds && ds.length === 1 ? ds[0].id : "";
  }
  function annualState() {
    if (!ui.annual) {
      const bodies = annualBodies();
      ui.annual = { body: "", discipline: "", season: new Date().getFullYear(), tab: "issue", item: null, applications: null, stickers: null };
      if (bodies.length === 1) annualPickBody(ui.annual, bodies[0].id);
      if (annualReady(ui.annual)) loadAnnual();
    }
    return ui.annual;
  }
  // ---- Annual car inspections (supabase/migrations/20261109000100_annual_car_stickers.sql) ----
  // The annual inspection sheet of the body (discipline) picked: { id, title, definition }, or null.
  function annualCarTemplate(a) {
    if (!a || !a.body || a.discipline === NO_DISCIPLINE) return null;
    const disc = annualDisc(a);
    const row = disc ? (ui.disciplines || []).find((d) => d.body_id === a.body && d.id === disc) : ui.bodies.find((b) => b.id === a.body);
    const id = row && row.annual_car_template;
    return id ? (ui.techTemplates || []).find((t) => t.id === id) || null : null;
  }
  const carLabel = (c) => [c.year, c.make, c.model].filter(Boolean).join(" ") || "Car";
  function openAnnualCar(a, tpl, x) {
    // x: an annual inspection from the list, or none (a new one).
    const template = x ? x.template : tpl.definition;
    a.carSheet = {
      id: x ? x.id : null, template, variant: x ? x.variant : TechSheet.variantForClass(template, ""),
      header: Object.assign({}, x ? x.header : {}), competitor: x ? x.competitor : null,
      inspection: JSON.parse(JSON.stringify((x && x.inspection) || { items: {} })),
      car: Object.assign({ vin: "", make: "", model: "", year: "", owner: "" }, x ? x.car : {}),
      logbookNumber: x ? x.logbookNumber || "" : "", status: x ? x.status : "new", sticker: x ? x.sticker : null,
      submittedBy: x ? x.submittedBy : null, view: {},
    };
    render();
  }
  async function saveAnnualCar(a, finish) {
    const t = a.carSheet;
    if (finish) {
      const c = TechSheet.counts(t.template, t.variant, t.inspection);
      if (finish === "pass" && c.fail) return say("fail", c.fail + " line" + (c.fail === 1 ? " is" : "s are") + " marked Fail -- fix " + (c.fail === 1 ? "it" : "them") + ", or finish as Failed.");
      if (finish === "fail" && !c.fail && !(t.inspection.corrections || "").trim()) return say("fail", "Mark the lines that fail, or write the corrections required.");
      if (finish === "pass" && c.todo && !confirm(c.todo + " line" + (c.todo === 1 ? " isn't" : "s aren't") + " checked yet. Pass this car anyway?")) return;
      if (!confirm((finish === "pass" ? "Pass" : "Fail") + " the annual inspection and sign it as " + ui.roles.email + "?")) return;
    }
    try {
      const s = await rpc("save_annual_tech_sheet", { p: {
        id: t.id || undefined, body: a.body, discipline: annualDisc(a) || null, season: a.season, header: t.header, variant: t.variant,
        car: t.car, logbookNumber: t.logbookNumber || undefined,
        inspection: { items: t.inspection.items, corrections: t.inspection.corrections || "", pictures: t.inspection.pictures || {} },
        finish: finish || undefined } });
      Object.assign(t, { id: s.id, status: s.status, sticker: s.sticker, logbookNumber: s.logbookNumber || t.logbookNumber, car: Object.assign(t.car, s.car || {}) });
      say("pass", finish ? "Annual inspection " + (finish === "pass" ? "passed -- issue the car's sticker below." : "failed.") : "Annual inspection saved.");
      loadAnnual();
    } catch (e) { fail(e); }
  }
  async function issueAnnualCar(a) {
    const t = a.carSheet;
    try {
      t.sticker = await rpc("issue_annual_car_sticker", { p_sheet: t.id });
      say("pass", "Annual car sticker " + Stickers.fmtCode(t.sticker.code) + " issued.");
      Stickers.printDialog([t.sticker]);
      loadAnnual();
    } catch (e) { fail(e); }
  }
  function renderAnnualCars(a, tpl) {
    const t = a.carSheet;
    if (t) {
      const disc = annualDisc(a) || null;
      const finished = t.status === "passed" || t.status === "failed";
      const editable = !finished;
      const canSign = canIn(a.body, disc, "sign_off_tech_sheets");
      const c = TechSheet.counts(t.template, t.variant, t.inspection);
      const carField = (key, label, attrs) => field(label, input(Object.assign({ value: t.car[key] || "", disabled: !editable || (!!t.id && key === "vin") }, attrs || {}), (v) => { t.car[key] = v; }));
      const buttons = () => [
        editable ? btn("Save", () => saveAnnualCar(a), "small secondary") : null,
        editable && canSign && t.id ? btn("Finish: Passed", () => saveAnnualCar(a, "pass"), "small") : null,
        editable && canSign && t.id ? btn("Finish: Failed", () => saveAnnualCar(a, "fail"), "small secondary") : null,
        btn("Close", () => { a.carSheet = null; render(); }, "small secondary"),
      ];
      return [h("div", { class: "account-card", id: "techsheet-panel" }, [
        h("div", { class: "account-card-title" }, [(t.id ? carLabel(t.car) : "New annual inspection") + " -- " + t.template.title,
          finished ? h("span", { class: "badge " + (t.status === "passed" ? "pass" : "req") }, [t.status]) : null]),
        actions(...buttons()),
        desc([annualLabel(a), c.pass + " pass", c.fail + " fail", c.todo + " to check", t.submittedBy ? "pre-filled in PassTech by " + t.submittedBy : "filled in here"].filter(Boolean).join(" · ")),
        h("div", { class: "field-row" }, [carField("vin", "VIN"), field("Logbook number", input({ value: t.logbookNumber || "", placeholder: "if it has one", disabled: !editable }, (v) => { t.logbookNumber = v; }))]),
        h("div", { class: "field-row" }, [carField("year", "Year"), carField("make", "Make"), carField("model", "Model"), carField("owner", "Owner")]),
        !t.id ? desc("Save first (the VIN, or its logbook number, at least) -- then fill in the sheet and sign it off.") : null,
        TechSheet.sheet({ template: t.template, variant: t.variant, header: t.header, competitor: t.competitor, inspection: t.inspection,
          editable, view: t.view, photoUrl: techPhotoUrl, addPhoto: addTechPhoto, lookupSticker, setVariant: (v) => { t.variant = v; }, onChange: render,
          stickerScope: { body: a.body, discipline: disc, bodyName: bodyName(a.body), disciplineName: disc ? disciplineName(a.body, disc) : null } }),
        editable && !canSign ? desc("Fill it in and save -- a scrutineer allowed to sign off records Passed / Failed.") : null,
        actions(...buttons()),
        t.status === "passed" ? h("div", { class: "account-card" }, [
          h("div", { class: "account-card-title" }, ["Annual car sticker"]),
          t.sticker ? desc("Sticker " + Stickers.fmtCode(t.sticker.code) + " -- good for " + annualLabel(a) + " events. Its QR code shows this inspection.") : desc("Passed: issue the car's annual sticker, good for " + annualLabel(a) + " events."),
          actions(t.sticker ? btn("Print", () => Stickers.printDialog([t.sticker]), "small secondary") : null,
            btn(t.sticker ? "Issue a new sticker (voids this one)" : "Issue the annual car sticker", () => issueAnnualCar(a), t.sticker ? "small secondary" : "small")),
        ]) : null,
      ])];
    }
    const list = a.cars || [];
    const waiting = list.filter((x) => x.status === "submitted").length;
    return [h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Annual car inspections -- " + tpl.title]),
      desc("A car passing its annual inspection gets an annual car sticker, good for " + annualLabel(a) + " events. Competitors can pre-fill the inspection in PassTech" + (waiting ? " -- " + waiting + " waiting." : ".")),
      actions(btn("Start an annual inspection", () => openAnnualCar(a, tpl, null), "small")),
      list.length ? list.map((x) => h("div", { class: "account-entry" }, [
        h("span", { class: "account-entry-main" }, [h("strong", {}, [carLabel(x.car || {})]),
          h("span", { class: "element-desc" }, [" · " + [(x.car || {}).vin, x.logbookNumber, (x.car || {}).owner, x.submittedBy ? "from PassTech" : "", x.sticker ? "sticker " + Stickers.fmtCode(x.sticker.code) : ""].filter(Boolean).join(" · ")])]),
        h("span", { class: "badge " + (x.status === "passed" ? "pass" : x.status === "failed" ? "req" : "info") }, [x.status === "submitted" ? "to inspect" : x.status]),
        btn("Open", () => openAnnualCar(a, tpl, x), "small secondary"),
      ])) : desc("No annual inspections for " + a.season + " yet."),
    ])];
  }
  async function loadAnnual() {
    const a = ui.annual;
    if (!a || !annualReady(a)) return;
    try {
      // (Applications for the discipline picked.)
      const gear = annualGear(a);
      a.applications = gear ? (await rpc("list_sticker_applications", { p_body: a.body, p_status: "pending" }))
        .filter((x) => (x.discipline || "") === annualDisc(a)) : [];
      a.stickers = await rpc("list_stickers", { p: Object.assign({ body: a.body, discipline: annualDisc(a) }, a.allSeasons ? {} : { season: a.season }) });
      // Annual car inspections, when the body (discipline) has an annual inspection sheet -- for
      // scrutineers allowed to do them.
      a.cars = annualCarTemplate(a) && annualCars(a) ? await rpc("annual_tech_sheets", { p_body: a.body, p_discipline: annualDisc(a) || null, p_season: a.season }) : null;
      // Who submitted the application for each sticker issued from an application (PassTech), to search by.
      a.submitters = {};
      if (gear) (await rpc("list_sticker_applications", { p_body: a.body, p_status: "issued" })).forEach((x) => { if (x.stickerCode) a.submitters[x.stickerCode] = x.submittedBy; });
      if (!ui.stickerCatalog) TechSheet.loadCatalog().then((c) => { ui.stickerCatalog = c; render(); }, () => {});
    } catch (e) { fail(e); }
    render();
  }
  // Everything a scrutineer may search an issued sticker by: its code, gear type, owner, who
  // applied and who issued it, and the gear's details (standards, serial numbers, …).
  function stickerSearchText(a, s) {
    const snap = s.snapshot || {};
    const words = [];
    const walk = (v, key) => {
      if (/photo/i.test(key || "")) return;
      if (Array.isArray(v)) v.forEach((x) => walk(x));
      else if (v && typeof v === "object") Object.keys(v).forEach((k) => walk(v[k], k));
      else if (typeof v === "string" || typeof v === "number") words.push(key === "standardId" ? stickerStandard(snap.category, String(v)) + " " + v : String(v));
    };
    walk(snap.gear);
    return [s.code, Stickers.fmtCode(s.code), Stickers.GEAR_LABEL[snap.category], snap.category, snap.driver, a.submitters && a.submitters[s.code],
      s.issuedBy, s.season, s.disciplineName, s.voidedAt ? "void" : ""].concat(words).filter(Boolean).join(" ").toLowerCase();
  }
  async function annualView(code) {
    const a = ui.annual;
    if (a.viewing && a.viewing.code === code) { a.viewing = null; return render(); }
    a.viewing = { code, data: undefined };
    render();
    try { a.viewing.data = await rpc("sticker_view", { p_code: code }); } catch (e) { a.viewing.data = null; fail(e); }
    render();
  }
  // A body whose gear stickers have no season: they only record the certifications on the gear's tags
  // (e.g. PassTech's) -- never expire, and whoever scans one judges them against their own rules.
  const seasonlessBody = (id) => !!((ui.bodies || []).find((b) => b.id === id) || {}).stickers_seasonless;
  // "SCCNH Autocross 2026" / "ARA 2026" / "PassTech" (no season).
  const annualLabel = (a) => [bodyName(a.body), annualDiscName(a), seasonlessBody(a.body) ? null : a.season].filter(Boolean).join(" ");
  // A new item to fill in: a gear type alone, or from a sticker / an application.
  function annualItem(category, from) {
    const a = ui.annual;
    const item = { category, owner: (from && from.owner) || "", inspection: { items: {} }, view: { open: { [category]: true } },
      competitor: null, replaces: from && from.replaces, application: from && from.application };
    if (from && from.gear) {
      // What's read (an application's gear and photos) comes in as a team's line, to check and correct.
      item.competitor = { items: { [category]: { declared: from.declared || "", gear: from.gear, photos: from.photos || [] } } };
    }
    a.item = item;
    a.tab = "issue";
    render();
  }
  function annualReadSticker() {
    Stickers.scanDialog(async (code) => {
      try {
        const d = await lookupSticker(code);
        if (!d) return say("fail", "There's no sticker " + Stickers.fmtCode(code) + ".");
        if (d.kind !== "gear") return say("fail", "Sticker " + Stickers.fmtCode(code) + " isn't a gear sticker.");
        const snap = d.snapshot || {};
        annualItem(snap.category, { gear: Object.assign({}, snap.gear, { category: snap.category }), photos: snap.photos, owner: snap.driver,
          declared: "From sticker " + Stickers.fmtCode(d.code) + " (" + (d.bodyName || d.body) + (d.seasonless ? "" : " " + (d.season || "")) + ", " + d.status + ")", replaces: d.code });
      } catch (e) { fail(e); }
    });
  }
  async function annualIssue() {
    const a = ui.annual, it = a.item;
    const res = it.inspection.items[it.category] || {};
    const dec = ((it.competitor || {}).items || {})[it.category] || {};
    const removed = res.removedPhotos || [];
    const photos = (dec.photos || []).filter((p) => !removed.includes(p.sha256)).concat(res.photos || []);
    if (!photos.some((p) => p.kind === "tag") || !photos.some((p) => p.kind !== "tag")) return say("fail", "A sticker needs a photo of the whole item and one of its tag or label.");
    try {
      const st = await rpc("issue_sticker", { p: { kind: "gear", annual: true, body: a.body, discipline: annualDisc(a) || undefined, season: a.season, gear: res.gear || dec.gear,
        photos, label: Stickers.GEAR_LABEL[it.category], owner: it.owner || undefined,
        replaces: (res.sticker && res.sticker.code) || it.replaces || undefined, application: it.application || undefined } });
      a.item = null;
      say("pass", "Sticker " + Stickers.fmtCode(st.code) + " issued for " + annualLabel(a) + ".");
      Stickers.printDialog([st]);
      loadAnnual();
    } catch (e) { fail(e); }
  }
  // Whether it was declined (not when the scrutineer cancels, or it fails).
  async function annualDecline(app) {
    const note = prompt("Decline this application -- why? (the competitor sees it)", "");
    if (!note || !note.trim()) return false;
    try { await rpc("decline_sticker_application", { p_id: app.id, p_note: note.trim() }); say("pass", "Application declined."); loadAnnual(); return true; }
    catch (e) { fail(e); return false; }
  }
  function renderAnnual() {
    const a = annualState();
    const bodies = annualBodies();
    const discs = a.body ? annualDisciplines(a.body) : null;
    const out = [h("div", { class: "field-row" }, [
      field("Sanctioning body", select([["", "— pick —"]].concat(bodies.map((b) => [b.id, b.name])), a.body, (v) => { annualPickBody(a, v); a.item = null; a.carSheet = null; a.applications = a.stickers = null; loadAnnual(); render(); })),
      // (Body-wide staff also see the stickers from before the body had disciplines.)
      discs ? field("Discipline", select([["", "— pick —"]].concat(discs.map((d) => [d.id, d.name]),
        canIn(a.body, null, "issue_annual_stickers") ? [[NO_DISCIPLINE, "No discipline (older stickers)"]] : []), a.discipline, (v) => { a.discipline = v; a.item = null; a.carSheet = null; a.applications = a.stickers = null; loadAnnual(); render(); })) : null,
      a.body && seasonlessBody(a.body) ? null
        : field("Season", input({ type: "number", value: String(a.season), min: "2020", max: "2100" }, (v) => { const y = parseInt(v, 10); if (y > 2000) { a.season = y; a.stickers = null; loadAnnual(); } })),
    ])];
    if (a.body && seasonlessBody(a.body)) out.push(desc(bodyName(a.body) + "'s stickers have no season: they record the certifications on the gear's tags, and never expire. Whoever scans one checks those certifications against their own body's rules."));
    if (!a.body) return out.concat(desc("Pick the body you're issuing stickers for."));
    if (annualReady(a) && a.discipline !== NO_DISCIPLINE && annualGear(a)) out.push(stickerAlertBox(a));
    if (!annualReady(a)) return out.concat(desc(discs && !discs.length ? "You don't issue annual stickers for any of " + bodyName(a.body) + "'s disciplines." : "Pick the discipline: its stickers are good for its events."));
    const apps = a.applications || [];
    // No discipline: only what's already there -- new stickers are a discipline's.
    const older = a.discipline === NO_DISCIPLINE;
    // Gear stickers and car stickers: each with its own permission.
    const gear = annualGear(a);
    const carTpl = older || !annualCars(a) ? null : annualCarTemplate(a);
    if (older && a.tab === "issue") a.tab = "issued";
    if (!gear && a.tab !== "cars" && a.tab !== "issued") a.tab = carTpl ? "cars" : "issued";
    if (a.tab === "cars" && !carTpl) a.tab = gear ? "issue" : "issued";
    out.push(tabs([].concat(older || !gear ? [] : [["issue", "Issue a sticker"]], gear ? [["applications", "Applications (" + apps.length + ")"]] : [],
      [["issued", (a.allSeasons || seasonlessBody(a.body) ? "Issued" : "Issued for " + a.season) + " (" + (a.stickers || []).length + ")"]],
      carTpl ? [["cars", "Cars (" + (a.cars || []).length + ")"]] : []), a.tab, (t) => { a.tab = t; render(); }));
    if (!gear && !carTpl && canIn(a.body, annualDisc(a) || null, "issue_annual_car_stickers") && !older)
      out.push(desc(annualLabel(a) + " has no annual car inspection sheet yet: its technical director picks one in Sanctioning bodies › " + bodyName(a.body) + " › Annual stickers."));
    if (a.tab === "cars") return out.concat(renderAnnualCars(a, carTpl));
    if (a.tab === "applications") {
      out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Applications from PassTech"]),
        desc(older ? "Applications sent before " + bodyName(a.body) + " had disciplines: decline them, saying why -- the competitor can apply again for a discipline."
          : "Competitors apply from My gear in PassTech, with their gear's details and photos. Check the item in hand, then issue its sticker -- or decline, saying why."),
        apps.length ? apps.map((x) => h("div", { class: "account-entry" }, [
          h("span", { class: "account-entry-main" }, [h("strong", {}, [Stickers.GEAR_LABEL[x.category] || x.category]),
            h("span", { class: "element-desc" }, [" · " + [x.owner, x.submittedBy, seasonlessBody(a.body) ? null : "season " + x.season, (x.photos || []).length + " photos", "sent " + fmtDate(x.submittedAt)].filter(Boolean).join(" · ")])]),
          older ? null : btn("Review and issue", () => annualItem(x.category, { gear: x.gear, photos: x.photos, owner: x.owner, declared: "Application from " + (x.owner || x.submittedBy), application: x.id }), "small"),
          btn("Decline", () => annualDecline(x), "small secondary"),
        ])) : desc("No pending applications."),
      ]));
      return out;
    }
    if (a.tab === "issued") {
      const all = a.stickers || [];
      const words = (a.search || "").toLowerCase().split(/\s+/).filter(Boolean);
      const list = all.filter((s) => (!a.type || (s.snapshot || {}).category === a.type) && (!words.length || ((t) => words.every((w) => t.includes(w)))(stickerSearchText(a, s))))
        .slice().reverse(); // newest first
      const viewing = a.viewing;
      out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, [(a.allSeasons ? [bodyName(a.body), annualDiscName(a)].filter(Boolean).join(" ") + ", every season," : annualLabel(a)) + " stickers"]),
        h("div", { class: "field-row" }, [
          field("Search", input({ value: a.search || "", "data-id": "annual-search", placeholder: "code, owner, who submitted, standard, serial number…" }, (v) => { a.search = v; render(); restoreFocus("annual-search"); })),
          field("Gear", select([["", "All gear"]].concat(Stickers.GEAR.map((c) => [c, Stickers.GEAR_LABEL[c]])), a.type || "", (v) => { a.type = v; render(); })),
        ]),
        seasonlessBody(a.body) ? null : h("div", { class: "account-checks" }, [h("label", {}, [h("input", { type: "checkbox", checked: !!a.allSeasons, onchange: (e) => { a.allSeasons = e.target.checked; a.stickers = null; loadAnnual(); } }), " Every season, not only " + a.season])]),
        all.length && (words.length || a.type) ? desc(list.length + " of " + all.length + " match.") : null,
        list.length ? list.map((s) => {
          const snap = s.snapshot || {};
          const who = a.submitters && a.submitters[s.code];
          const open = viewing && viewing.code === s.code;
          return h("div", {}, [
            h("div", { class: "account-entry" }, [
              h("span", { class: "account-entry-main" }, [h("strong", {}, [Stickers.fmtCode(s.code)]),
                h("span", { class: "element-desc" }, [" · " + [Stickers.GEAR_LABEL[snap.category], snap.driver, who && who !== snap.driver ? "submitted by " + who : "",
                  a.allSeasons ? String(s.season) : "", fmtDate(s.issuedAt), s.voidedAt ? "void" : ""].filter(Boolean).join(" · ")])]),
              btn(open ? "Hide" : "View", () => annualView(s.code), "small secondary"),
              !s.voidedAt ? btn("Print", () => Stickers.printDialog([s]), "small secondary") : null,
              !s.voidedAt && canIn(s.body, s.discipline, "void_stickers") ? btn("Void", () => voidSticker(s.code).then(() => { if (a.viewing) a.viewing = null; loadAnnual(); }), "small secondary") : null,
            ]),
            open ? h("div", { class: "account-card" }, [viewing.data === undefined ? desc("Loading the sticker…") : viewing.data === null ? desc("Couldn't load this sticker.")
              : Stickers.view(viewing.data, { photoUrl: techPhotoUrl, standardLabel: stickerStandard, lines: TechSheet.lines })]) : null,
          ]);
        }) : desc(all.length ? "No sticker matches." : a.allSeasons ? "None issued outside an event yet." : "None issued outside an event for this season yet."),
      ]));
      return out;
    }
    if (!a.item) {
      out.push(h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Which gear?"]),
        actions(...Stickers.GEAR.map((c) => btn(Stickers.GEAR_LABEL[c], () => annualItem(c), "small secondary"))),
        desc("Already has a sticker from a previous season? Read it: its details and photos fill the new one in."),
        actions(btn("🔳 Read last season's sticker", annualReadSticker, "small")),
        apps.length ? desc(apps.length + " application" + (apps.length === 1 ? "" : "s") + " from PassTech waiting -- see Applications.") : null,
      ]));
      return out;
    }
    const it = a.item;
    const tpl = { id: "annual", title: "Annual sticker", header: [], sections: [{ id: "gear", title: "", items: [{ id: it.category, label: Stickers.GEAR_LABEL[it.category], gear: it.category }] }] };
    out.push(h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, [Stickers.GEAR_LABEL[it.category] + " -- " + annualLabel(a) + " sticker"]),
      h("div", { class: "field-row" }, [field("Owner (shown to scrutineers only)", input({ value: it.owner, placeholder: "e.g. the driver's name" }, (v) => { it.owner = v; }))]),
      TechSheet.sheet({ template: tpl, variant: null, header: {}, competitor: it.competitor, inspection: it.inspection, editable: true, view: it.view, bare: true,
        photoUrl: techPhotoUrl, addPhoto: addTechPhoto, lookupSticker, setVariant: () => {}, onChange: render }),
      desc("Check the item in hand against its details and photos -- the sticker needs a photo of the whole item and one of its tag or label -- then issue its sticker" +
        (it.application ? ", or decline the application, saying why." : ".")),
      actions(btn("Issue the sticker", annualIssue, "small"),
        it.application ? btn("Decline", () => annualDecline({ id: it.application }).then((done) => { if (done && a.item === it) { a.item = null; render(); } }), "small secondary") : null,
        btn("Cancel", () => { a.item = null; render(); }, "small secondary")),
    ]));
    return out;
  }

  // ---- Home: the modes ------------------------------------------------------
  // Like PassTech's landing page: one card per mode the person can use.
  // Two sites from this app (config.js, window.APP_SITE): Digital logbooks
  // (create, the library) and PassTech Pro (scrutineering at an event, event
  // admin). Both manage the sanctioning bodies and their scrutineers.
  const SITE = window.APP_SITE === "scrutineering" ? "scrutineering" : "logbook";
  const MODES = {
    create: { title: "Create a new logbook", text: "Record a car's roll cage after its inspection, then issue its logbook online." },
    library: { title: "Logbook library", text: "Logbooks on this device and online: search, open, download, sync, delete." },
    event: { title: "Scrutineering", text: "At an event: each car's tech sheet, its inspection and sign-off, and what's left to inspect." },
    events: { title: "Event admin", text: "Organize events: create them, their staff and tech sheets, and their competitors (MotorsportReg import)." },
    // The PassTech Pro site's way to the two above: its own page with their cards.
    directory: { title: "Fabricators and scrutineers", text: "Find a roll cage fabricator or a scrutineer near you. Fabricators list themselves here." },
    requests: { title: "Logbook requests", text: "Roll cage designs sent to you from the Rollcage assessment tool for a logbook: open one, inspect the car, and issue its logbook." },
    logbooks: { title: "Digital logbooks", text: "A car's logbook: create a new one, or open one from the logbook library -- on this device and online." },
    annual: { title: "Annual safety stickers", text: "Season stickers for helmets, HANS, seats, fire extinguishers and suppression systems -- outside an event, from a competitor's application or last season's sticker." },
    bodies: { title: "Sanctioning bodies", text: "Every sanctioning body: create, rename and disable them, their technical directors and scrutineers, and the System admins." },
    // The Club section (PassTech Pro): one club (sanctioning body) at a time -- picked first when
    // there are several.
    club: { title: "Club admin", text: "Your club's scrutineers -- add, edit and remove them, their licenses and permissions -- its disciplines, and the fabricators it endorses." },
    techsheets: { title: "Tech sheets", text: "Your club's tech sheets: add and edit them, for its events and classes." },
    clubannual: { title: "Annual stickers", text: "Which annual stickers your club issues, per discipline, and its annual car inspection sheet." },
    // The other Frog Racing tools (links).
    passtech: { title: "PassTech", text: "Check your safety gear against the rules, keep it in My gear, pre-fill your tech sheet.", href: "https://passtech.frogracing.us/", local: "http://localhost:5004/", logo: "/icons/passtech-logo.png" },
    rollcage: { title: "Rollcage assessment tool", text: "Describe a roll cage, see it in 3D, rate it and check it against your sanctioning body's rules.", href: "https://rollcage.frogracing.us/", local: "http://localhost:5003/", logo: "/core/images/favicon-192.png" },
    account: { logo: () => (SITE === "scrutineering" ? "/icons/passtechpro-icon-192.png" : "/icons/icon-192.png"), title: "My account", text: "Your plan and when it ends, your logbook credits, your name and password -- and your body's plan, for technical directors." },
  };
  // The other site's address (locally: this page with ?site=).
  function otherSite() {
    const other = SITE === "logbook" ? "scrutineering" : "logbook";
    // (PassTech Pro, internally "scrutineering", is at passtechpro.frogracing.us.)
    if (/^(logbook|scrutineering|passtechpro)\./.test(location.hostname)) return location.protocol + "//" + location.hostname.replace(/^(logbook|scrutineering|passtechpro)\./, (other === "logbook" ? "logbook" : "passtechpro") + ".") + "/";
    return location.pathname + "?site=" + other;
  }

  // The home screen's cards, by section: [[title or null, [modes]]]. PassTech Pro: the other
  // tools and the account; Scrutineers; Club (technical directors, and scrutineers allowed to
  // manage scrutineers or edit tech sheets); System admin. Digital logbooks: one list.
  function homeSections() {
    const r = ui.roles;
    const staff = r && r.accreditations.length > 0;
    const admin = !!(r && r.admin);
    const organizer = r && (admin || r.accreditations.some((a) => a.role === "technical_director"));
    const manager = organizer || MANAGE.some(canAnywhere);
    const sheets = organizer || canAnywhere("edit_tech_sheets");
    if (SITE !== "scrutineering") {
      // Creating a logbook is the scrutineers' (owners see theirs in the library and in PassTech).
      return [[null, (staff ? ["create"] : []).concat(["library"], canAnywhere("issue_logbooks") ? ["requests"] : [], ["directory"], manager ? ["club"] : [], admin ? ["bodies"] : [], ["account"])]];
    }
    return [
      // (The fabricator and scrutineer directory is in PassTech and the Rollcage tool.)
      [null, ["passtech", "rollcage", "account"]],
      ["Scrutineers", staff ? ["event"].concat(ANNUAL_PERMS.some(canAnywhere) ? ["annual"] : [], ["logbooks"]) : []],
      ["Club", [].concat(organizer ? ["events"] : [], manager ? ["club"] : [], sheets ? ["techsheets"] : [], organizer ? ["clubannual"] : [])],
      ["System admin", admin ? ["bodies"] : []],
    ].filter(([, modes]) => modes.length);
  }
  const availableModes = () => homeSections().flatMap(([, modes]) => modes);
  // The home screen shows the modes only; Event and Admin modes don't use
  // the logbook editor, and the library starts on its list -- each hides it.
  function goMode(mode) {
    if (mode !== ui.mode && sheetDirty()) return leaveTechSheet(() => goMode(mode));
    // Creating starts a new logbook: an issued one left open (from the
    // library) isn't one to create.
    if (app && (mode !== "create" || (app.currentRollcage().vehicle || {}).server)) app.hideWorkspace();
    // Each section starts on its list: no event or body left open from before.
    if (mode !== ui.mode) { ui.event = null; closeTechSheet(); ui.body = null; ui.templateEdit = null; ui.show = {}; }
    ui.mode = mode; ui.message = null;
    if (mode === "account") { loadAccount(); loadAccountExtras(); }
    render();
    holder.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  // One card per mode, numbered.
  // from: how many cards came before (sections number on from each other).
  function modeCards(modes, from) {
    const open = ui.events.filter((e) => e.open && e.myRole).length;
    const garage = ui.garage.length ? ui.garage.length + " in your garage" : null;
    if (ui.designRequests === undefined && canAnywhere("issue_logbooks")) { ui.designRequests = null; loadLogbookRequests(); }
    const waiting = myLogbookRequests().filter(({ r }) => r.status === "open").length;
    const requestsBadge = waiting ? waiting + " logbook request" + (waiting === 1 ? "" : "s") + " waiting" : null;
    const badge = { library: garage, logbooks: [garage, requestsBadge].filter(Boolean).join(" · ") || null, event: open ? open + " open now" : null, requests: requestsBadge };
    const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    return h("div", { class: "account-modes" }, modes.map((m) => {
      const M = MODES[m];
      const inner = [
        M.logo ? h("img", { class: "account-mode-logo", src: typeof M.logo === "function" ? M.logo() : M.logo, alt: "" }) : null,
        h("span", { class: "account-mode-title" }, [M.title + (M.href ? " ↗" : "")]),
        h("span", { class: "account-mode-text" }, [M.text]),
        badge[m] ? h("span", { class: "badge info" }, [badge[m]]) : null,
      ];
      // The other tools: a link (a new tab), not a section here.
      return M.href
        ? h("a", { class: "account-mode", href: local ? M.local : M.href, target: "_blank", rel: "noopener" }, inner)
        : h("button", { type: "button", class: "account-mode", onclick: () => goMode(m) }, inner);
    }));
  }
  function renderHome() {
    const staff = ui.roles && ui.roles.accreditations.length > 0;
    // Scrutineers on the Digital logbooks site: everything is on PassTech Pro too.
    const link = SITE === "logbook" && staff ? ["Scrutineering, event admin and logbooks are all on PassTech Pro", "Open PassTech Pro"] : null;
    let n = 0;
    return [
      homeSections().map(([title, modes]) => {
        const cards = modeCards(modes, n);
        n += modes.filter((m) => !MODES[m].href).length;
        return [title ? h("h3", { class: "account-home-section" }, [title]) : null, cards];
      }),
      link ? h("p", { class: "account-other-site" }, [link[0] + " -- ", h("a", { href: otherSite() }, [link[1] + " →"])]) : null,
    ];
  }
  // Where we are, at the top of each section: Home > the section > what's
  // open in it (a body, its tab, the tech sheet being edited; an event, a
  // car's tech sheet; a logbook). Every crumb but the last goes back there.
  const MODE_CRUMBS = { create: "Create a logbook", library: "Logbook library", event: "Scrutineering", events: "Event admin", annual: "Annual safety stickers", bodies: "Sanctioning bodies",
    club: "Club admin", techsheets: "Tech sheets", clubannual: "Annual stickers" };
  const BODY_MODES = ["bodies", "club", "techsheets", "clubannual"];
  function crumbTrail(m) {
    const items = [["Home", () => goMode("home")]];
    // Back to the section's own list: nothing open in it.
    const toList = {
      bodies: () => { ui.body = null; ui.templateEdit = null; ui.show = {}; render(); },
      club: () => { ui.body = null; ui.show = {}; render(); },
      techsheets: () => { ui.body = null; ui.templateEdit = null; ui.show = {}; render(); },
      clubannual: () => { ui.body = null; ui.show = {}; render(); },
      event: () => leaveTechSheet(() => { ui.event = null; render(); }),
      events: () => leaveTechSheet(() => { ui.event = null; render(); }),
      library: () => goMode("library"),
      annual: () => { if (ui.annual) { ui.annual.carSheet = null; ui.annual.item = null; } render(); },
    }[m];
    if (SITE === "scrutineering" && (m === "create" || m === "library" || m === "requests")) items.push([MODES.logbooks.title, () => goMode("logbooks")]);
    items.push([MODE_CRUMBS[m] || MODES[m].title, toList || null]);
    if (BODY_MODES.includes(m) && m !== "bodies" && ui.body) {
      items.push([bodyCode(ui.body), () => { ui.templateEdit = null; ui.bodyTab = "scrutineers"; ui.show = {}; render(); }]);
      if (m === "club") items.push([ui.bodyTab === "fabricators" ? "Fabricators" : "Scrutineers", () => { ui.show = {}; render(); }]);
      const t = m === "techsheets" && ui.templateEdit && ui.templateEdit.body === ui.body ? ui.templateEdit : null;
      if (t) items.push([t.id ? t.def.title : "New tech sheet", null]);
    }
    if (m === "bodies" && ui.body) {
      items.push([bodyCode(ui.body), () => { ui.templateEdit = null; ui.bodyTab = "scrutineers"; ui.show = {}; render(); }]);
      if (isOrganizer(ui.body)) {
        items.push([ui.bodyTab === "techsheets" ? "Tech sheets" : ui.bodyTab === "annual" ? "Annual stickers" : ui.bodyTab === "fabricators" ? "Fabricators" : "Scrutineers", () => { ui.templateEdit = null; ui.show = {}; render(); }]);
        const t = ui.bodyTab === "techsheets" && ui.templateEdit && ui.templateEdit.body === ui.body ? ui.templateEdit : null;
        if (t) items.push([t.id ? t.def.title : "New tech sheet", null]);
      }
    }
    if ((m === "event" || m === "events") && ui.event) {
      items.push([ui.event.event.name, () => leaveTechSheet(() => render())]);
      if (m === "events") items.push([ui.eventTab === "admin" ? "Admin" : "Competitor management", () => leaveTechSheet(() => render())]);
      if (ui.techSheet && ui.techSheet.entry.event_id === ui.event.event.id) items.push(["Car #" + ui.techSheet.entry.car_number + " tech sheet", null]);
    }
    if ((m === "library" || m === "create") && app && app.workspaceShown()) items.push([localTitle(app.currentRollcage()), null]);
    if (m === "annual" && ui.annual && ui.annual.tab === "cars") {
      items.push(["Cars", () => { ui.annual.carSheet = null; render(); }]);
      if (ui.annual.carSheet) items.push([ui.annual.carSheet.id ? carLabel(ui.annual.carSheet.car) : "New annual inspection", null]);
    }
    return items;
  }
  function crumbs(items) {
    const out = [];
    items.forEach(([label, go], i) => {
      const last = i === items.length - 1;
      if (i) out.push(h("span", { class: "account-crumb-sep", "aria-hidden": "true" }, ["›"]));
      out.push(last || !go
        ? h("span", { class: "account-crumb" + (last ? " current" : ""), "aria-current": last ? "page" : null }, [label])
        : h("a", { href: "#", class: "account-crumb", onclick: (e) => { e.preventDefault(); go(); } }, [label]));
    });
    return h("nav", { class: "account-crumbs", "aria-label": "You are here" }, out);
  }
  function modeHeader(m) {
    return h("div", { class: "account-mode-header" }, [crumbs(crumbTrail(m))]);
  }
  // The logbook open below: its name and number, and saving it here.
  function openLogbookBar(extra) {
    const rc = app.currentRollcage();
    const srv = rc.vehicle && rc.vehicle.server;
    return h("div", { class: "account-open-bar" }, [
      h("span", { class: "account-open-name" }, [h("strong", {}, [localTitle(rc)]), srv ? " · " + srv.digitalNumber : " · not issued yet",
        app.isDirty() ? h("span", { class: "element-desc" }, [" · unsaved changes"]) : null]),
      h("span", { class: "account-row-actions" }, [
        btn("Save on this device", () => { app.save(); setTimeout(render, 0); }, app.isDirty() ? "small" : "small secondary"),
        btn("Export to a file", () => app.exportFile(), "small secondary"),
      ].concat(extra || [])),
    ]);
  }
  function renderCreate() {
    const staff = ui.roles.accreditations.length > 0;
    const startButtons = actions(
      btn("Start a blank logbook", () => app.newLogbook(), "small"),
      btn("Start from a cage template", () => app.openLibrary({ templatesOnly: true }), "small secondary"),
      btn("Import a file", importFile, "small secondary"),
    );
    if (!app.workspaceShown()) {
      return [
        desc(staff
          ? "Start the logbook -- blank, from a cage template, or from a file the owner prepared in the Rollcage assessment tool (with its pictures and diagrams) -- then record the cage and the logbook information below, and issue it once complete."
          : "Prepare your car's logbook -- blank, from a cage template, or from a file you made in the Rollcage assessment tool. A scrutineer issues it after inspecting the car: bring this device, or send them the file."),
        startButtons,
      ];
    }
    const openVehicle = app.currentRollcage().vehicle || {};
    const fromRequest = !openVehicle.server && openVehicle.logbookRequest;
    return [
      openLogbookBar(),
      fromRequest ? desc("From " + fromRequest.ownerEmail + "'s logbook request (\u201c" + fromRequest.title + "\u201d, version " + fromRequest.seq + "): inspect the car, then issue it -- that completes the request.") : null,
      staff
        ? h("div", { class: "account-card" }, [h("div", { class: "account-card-title" }, ["Ready to issue?"]), renderIssue()])
        : desc("When it's complete, a scrutineer issues it after inspecting the car: bring this device, or send them the file (Export to a file)."),
      // (Open or not survives the page redrawing it.)
      h("details", { class: "account-more", open: !!ui.open.startAnother, ontoggle: (e) => { ui.open.startAnother = e.target.open; } }, [h("summary", {}, ["Start another logbook"]), startButtons]),
    ];
  }
  // The library's list, or -- once a logbook is open below -- a bar with
  // what to view (like the Rollcage library button in the rollcage app).
  function renderLibrary() {
    if (app.workspaceShown()) {
      const rc = app.currentRollcage();
      const issued = rc.vehicle && rc.vehicle.server;
      const staff = ui.roles.accreditations.length > 0;
      return [openLogbookBar([
        btn("View the rollcage", () => app.showPart("rollcage"), "small secondary"),
        issued ? btn("View the event log", () => app.showPart("events"), "small secondary") : null,
        issued && issued.id && staff ? btn("QR sticker", () => logbookSticker(issued.id, issued.issuingBody), "small secondary") : null,
        issued && issued.id && staff && endorsable(issued.endorsements).length ? btn("Endorse", () => toggle("endorse-" + issued.id), ui.show["endorse-" + issued.id] ? "small" : "small secondary") : null,
        issued && issued.id && staff && verifyingBodies().length ? btn("Verify in person", () => toggle("verify"), ui.show.verify ? "small" : "small secondary") : null,
        btn("Logbook library", () => goMode("library"), "small secondary"),
      ]),
      issued && issued.id ? desc(endorsementText(issued.endorsements) + ".") : null,
      issued && issued.id ? verificationSummary(issued.verifications) : null,
      issued && issued.id && staff && ui.show["endorse-" + issued.id] ? renderEndorse(issued.id, issued.endorsements) : null,
      issued && issued.id && staff && ui.show.verify ? renderVerify(rc) : null];
    }
    const out = [section("device", "On this device (" + app.listLocal().length + ")", renderSync())];
    if (ui.garage.length || !isStaff()) out.push(section("garage", "My garage (" + ui.garage.length + ")", renderGarage()));
    if (ui.roles.accreditations.length) out.push(section("find", "Find a logbook online", renderFind()));
    return out;
  }
  function renderModeView(m) {
    const out = [modeHeader(m)];
    if (m === "logbooks") out.push(modeCards(["create", "library"].concat(canAnywhere("issue_logbooks") ? ["requests"] : [])));
    if (m === "requests") out.push(renderLogbookRequests());
    if (m === "directory") out.push(renderDirectoryMode());
    if (m === "create") out.push(renderCreate());
    if (m === "library") out.push(renderLibrary());
    // An event open: its page; otherwise the list.
    if (m === "event") {
      out.push(ui.event ? renderEvent("scrutineer") : renderEventCards(ui.events.filter((e) => e.myRole), "No events yet: the events you're on the staff of show here."));
    }
    if (m === "events") {
      if (ui.event) out.push(renderEvent("organize"));
      else {
        out.push(organizerBodies().length ? actions(btn("Create new event", () => { if (!ui.show.createEvent) Object.assign(eventForm, blankEvent()); toggle("createEvent"); }, ui.show.createEvent ? "small" : "small secondary")) : null);
        if (ui.show.createEvent) out.push(renderCreateEvent());
        out.push(renderEventCards(ui.events.filter((e) => e.organizer), "No events yet."));
      }
    }
    if (m === "bodies" || m === "club" || m === "techsheets" || m === "clubannual") out.push(renderBodies(m));
    if (m === "annual") out.push(renderAnnual());
    if (m === "account") out.push(renderAccount());
    return out;
  }

  // ---- Finishing a new account: paying the plan picked when signing up ----
  // Pro user or Fabricator Pro picked, still on Free: its PayPal subscription, or "Stay on Free"
  // (which forgets the plan picked). Club Pro: Frog Racing sets the club up -- nothing to pay here.
  function planToPay() {
    const a = ui.account;
    return a && !ui.finishLater && (a.wantedPlan === "pro_user" || a.wantedPlan === "fabricator_pro") && a.plan && a.plan.plan === "free" ? a.wantedPlan : null;
  }
  async function stayOnFree() {
    try {
      ui.account = await rpc("save_my_profile", { p_first: ui.account.firstName || "", p_last: ui.account.lastName || "", p_wanted: "free" });
      say("pass", "You're on Free. You can take a paid plan any time under My account.");
    } catch (e) { fail(e); }
  }
  function renderFinishPlan() {
    const k = planToPay();
    if (!ui.paypal) setTimeout(loadAccountExtras, 0);
    const c = ui.paypal || {};
    return [
      h("h2", {}, ["Finish creating your account"]),
      h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, [PLAN_NAME[k] + " -- " + PLAN_PRICE[k]]),
        desc(PLAN_TEXT[k]),
        !ui.paypal ? desc("Loading…")
          : c.ready && c.plans && c.plans[k]
            ? [desc("Pay with PayPal (or a card through PayPal) to start your plan now. It renews every year; cancel any time in your PayPal account."), subscribeButton(k)]
            : desc("Subscribing online opens soon: Frog Racing will set your plan up with you (info@frogracing.us). Until then your account is on Free."),
        actions(c.ready ? btn("Stay on Free for now", stayOnFree, "small secondary") : btn("Continue", () => { ui.finishLater = true; render(); }, "small secondary")),
      ]),
    ];
  }

  // ---- My account: plan, credits, name, password (20261215000000_plans_credits.sql) ----
  async function loadAccount() {
    try {
      ui.account = await rpc("my_account");
      // Signed up with a name and a plan (signUp's metadata): saved once, on the first sign-in.
      const md = (ui.session && ui.session.user.user_metadata) || {};
      if (!ui.account.hasProfile && (md.first_name || md.last_name)) ui.account = await rpc("save_my_profile", { p_first: md.first_name || "", p_last: md.last_name || "", p_wanted: md.plan || "free" });
      render();
    } catch (e) { ui.account = null; } // (Not set up yet: no My account details.)
  }
  // PayPal's settings and (Frog Racing) every paid plan: when My account opens.
  let extrasLoading = false;
  async function loadAccountExtras() {
    if (extrasLoading) return;
    extrasLoading = true;
    if (!ui.paypal) { ui.paypal = await fetch("/api/paypal").then((r) => r.json()).catch(() => ({ ready: false })); render(); }
    extrasLoading = false;
    if (ui.roles && ui.roles.admin) {
      try { ui.adminSubs = await rpc("admin_subscriptions"); ui.adminWanted = await rpc("admin_wanted_plans"); render(); } catch (e) { fail(e); }
    }
  }
  const planLine = (pl) => !pl || pl.plan === "free" ? "Free -- no end date"
    : pl.admin ? PLAN_NAME[pl.plan] + " -- system admin, no end date"
    : PLAN_NAME[pl.plan] + (pl.status === "cancelled" ? " -- cancelled, ends " : " -- renews by ") + fmtDate(pl.endsAt);
  const REASONS = { purchase: "Bought", grant: "Given by Frog Racing", plan: "With the plan", use: "Used", refund: "Refunded", adjust: "Adjusted" };
  function creditHistory(list) {
    if (!list || !list.length) return desc("No credits yet.");
    return h("details", { class: "account-more" }, [h("summary", {}, ["History"]),
      h("ul", { class: "account-records" }, list.map((c) => h("li", {}, [
        fmtDate(c.at) + " -- " + (c.delta > 0 ? "+" : "") + c.delta + " " + (REASONS[c.reason] || c.reason),
        c.logbook ? ": logbook " + c.logbook + (c.body ? " (" + bodyName(c.body) + ")" : "") : "",
        c.payment && c.payment.ref ? " -- PayPal " + c.payment.ref + (c.payment.amount ? ", $" + c.payment.amount : "") : "",
        c.note && c.reason !== "use" && c.reason !== "purchase" ? ": " + c.note : ""])))]);
  }
  const nameForm = { first: null, last: null };
  async function saveName() {
    try { ui.account = await rpc("save_my_profile", { p_first: nameForm.first, p_last: nameForm.last, p_wanted: null }); nameForm.first = nameForm.last = null; say("pass", "Name saved."); }
    catch (e) { fail(e); }
  }
  // PayPal's buttons (its JavaScript SDK, loaded once for subscriptions and orders alike).
  // PayPal's script, once per kind: subscriptions need intent=subscription (and vault), one-off
  // payments (credits) intent=capture -- PayPal refuses mixing them, so each loads in its own
  // namespace.
  const paypalSdks = {};
  function loadPaypal(kind) {
    const c = ui.paypal;
    const sub = kind === "subscription";
    const ns = sub ? "paypalSubscriptions" : "paypalOrders";
    if (!paypalSdks[ns]) paypalSdks[ns] = new Promise((ok, no) => {
      const sc = document.createElement("script");
      sc.src = "https://www.paypal.com/sdk/js?client-id=" + encodeURIComponent(c.clientId) + "&currency=USD&components=buttons"
        + (sub ? "&vault=true&intent=subscription" : "&intent=capture");
      sc.setAttribute("data-namespace", ns);
      sc.onload = () => ok(window[ns]); sc.onerror = () => { delete paypalSdks[ns]; no(new Error("PayPal couldn't load")); };
      document.head.appendChild(sc);
    });
    return paypalSdks[ns];
  }
  async function paypalApi(body) {
    const { data } = await sb.auth.getSession();
    const r = await fetch("/api/paypal", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + (data.session && data.session.access_token) }, body: JSON.stringify(body) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || "error " + r.status);
    return out;
  }
  // A box PayPal draws its buttons into, once it's on the page (render() replaces the panel: the
  // buttons are drawn again each time).
  // kind: "subscription" or "order" (see loadPaypal).
  function paypalBox(id, draw, kind) {
    const box = h("div", { class: "account-paypal", id });
    setTimeout(() => {
      const el = document.getElementById(id);
      if (!el || el.dataset.drawn) return;
      el.dataset.drawn = "1";
      loadPaypal(kind).then((pp) => draw(pp, "#" + id)).catch((e) => { el.textContent = e.message; });
    }, 0);
    return box;
  }
  // plan: a person's (pro_user, fabricator_pro), or club_pro for a body (its technical director pays).
  function subscribeButton(plan, body) {
    return paypalBox("pp-sub-" + plan + (body ? "-" + body : ""), (pp, sel) => pp.Buttons({
      style: { layout: "horizontal", label: "subscribe", tagline: false },
      createSubscription: (data, actions) => actions.subscription.create({ plan_id: ui.paypal.plans[plan], custom_id: body ? "body:" + body : me() }),
      onApprove: (data) => paypalApi({ action: "subscription", subscriptionId: data.subscriptionID })
        .then(() => { say("pass", "Subscribed to " + (body ? "Club Pro for " + bodyName(body) : PLAN_NAME[plan]) + ". Thank you!"); ui.bodyAccounts = {}; return loadAccount(); }, fail),
      onError: (e) => fail(e),
    }).render(sel), "subscription");
  }
  const buyForm = { count: "1" };
  function buyCreditsButton(body) {
    const id = "pp-credits-" + (body || "me") + "-" + buyForm.count;
    return paypalBox(id, (pp, sel) => pp.Buttons({
      style: { layout: "horizontal", tagline: false },
      createOrder: (data, actions) => {
        const n = +buyForm.count, total = creditPacks()[n].toFixed(2);
        return actions.order.create({ intent: "CAPTURE", purchase_units: [{
          description: n + " PassTech Pro logbook credit" + (n === 1 ? "" : "s") + (body ? " for " + bodyName(body) : ""),
          custom_id: "credits:" + (body ? "body:" + body : me()) + ":" + n,
          amount: { currency_code: "USD", value: total } }], application_context: { shipping_preference: "NO_SHIPPING" } });
      },
      onApprove: (data, actions) => actions.order.capture().then(() => paypalApi({ action: "credits", orderId: data.orderID }))
        .then((out) => { say("pass", "Credits added: " + out.credits + " available."); ui.bodyAccounts = {}; return loadAccount(); }, fail),
      onError: (e) => fail(e),
    }).render(sel), "order");
  }
  const creditPacks = () => (ui.paypal && ui.paypal.creditPacks) || CREDIT_PACKS;
  function buyCredits(body) {
    const c = ui.paypal;
    if (!c) return desc("Loading…");
    const packs = creditPacks(), money = (v) => "$" + (v % 1 ? v.toFixed(2) : v);
    const priceLine = Object.keys(packs).map((n) => n + (n === "1" ? " credit " : " credits ") + money(packs[n])).join(", ");
    if (!c.ready) return desc(priceLine + ". Buying credits online opens soon. Until then, Frog Racing adds them for you: info@frogracing.us.");
    if (!packs[buyForm.count]) buyForm.count = Object.keys(packs)[0];
    return h("div", {}, [
      h("div", { class: "field-row" }, [field("Credits", select(Object.keys(packs).map((n) => [n, n + (n === "1" ? " credit -- " : " credits -- ") + money(packs[n])]), buyForm.count, (v) => { buyForm.count = v; render(); }))]),
      buyCreditsButton(body),
    ]);
  }
  function renderAccount() {
    const a = ui.account;
    if (!a) return [desc("Your account's details aren't available yet."), actions(btn("Try again", loadAccount, "small secondary"))];
    if (!ui.paypal) setTimeout(loadAccountExtras, 0);
    const c = ui.paypal || {};
    const pl = a.plan;
    const out = [
      h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Your plan"]),
        h("p", {}, [h("strong", {}, [planLine(pl)])]),
        pl.plan !== "free" ? desc(PLAN_TEXT[pl.plan] || "") : null,
        pl.plan !== "free" && pl.paypal ? desc("Change your card or cancel in your PayPal account (Settings, Payments, Manage automatic payments). Cancelled, the plan runs to its end date, then you're back on Free.") : null,
        pl.admin ? desc("System admins have every feature, with no subscription.") : null,
        pl.plan !== "free" && !pl.paypal && !pl.admin ? desc("Given by Frog Racing until " + fmtDate(pl.endsAt) + ".") : null,
      ]),
      pl.admin ? null : renderChangePlan(a, c),
      h("div", { class: "account-card" }, [
        h("div", { class: "account-card-title" }, ["Logbook credits: " + a.credits]),
        desc("One credit pays for one endorsement of your car's logbook by PassTech" + (a.creditsRequired ? "" : " (not charged yet: credits are kept for when they are)") + "."),
        buyCredits(null),
        creditHistory(a.creditHistory),
      ]),
    ];
    (a.bodies || []).forEach((b) => out.push(h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, [bodyName(b.body) + ": " + planLine(b.plan).replace(/^Free -- no end date$/, "no plan")]),
      b.plan.plan === "free" ? h("div", { class: "account-plan" }, [
        h("span", {}, [h("strong", {}, ["Club Pro"]), " -- " + PLAN_PRICE.organization, h("br"), h("span", { class: "element-desc" }, [PLAN_TEXT.organization])]),
        c.ready && c.plans && c.plans.club_pro ? subscribeButton("club_pro", b.body) : h("span", { class: "element-desc" }, ["Opens soon: info@frogracing.us"]),
      ]) : null,
      desc("Logbook credits: " + b.credits + ". Each endorsement by " + bodyName(b.body) + "'s scrutineers uses one" + (a.creditsRequired ? "." : " (once credits are charged).")),
      buyCredits(b.body),
    ])));
    const nf = { first: nameForm.first === null ? a.firstName || "" : nameForm.first, last: nameForm.last === null ? a.lastName || "" : nameForm.last };
    out.push(h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Update your account information"]),
      h("div", { class: "field-row" }, [
        field("First name", input({ value: nf.first, autocomplete: "given-name" }, (v) => { nameForm.first = v; nameForm.last = nf.last; })),
        field("Last name", input({ value: nf.last, autocomplete: "family-name" }, (v) => { nameForm.last = v; nameForm.first = nameForm.first === null ? nf.first : nameForm.first; })),
      ]),
      desc("Email: " + a.email),
      actions(btn("Save my name", saveName, "small secondary"), btn(ui.show.password ? "Hide" : "Change my password", () => toggle("password"), "small secondary")),
    ]));
    if (ui.show.password) out.push(renderSetPassword("A new password", () => toggle("password", false)));
    if (ui.roles && ui.roles.admin) out.push(renderAdminPlans());
    return out;
  }
  // Changing plans: the plans side by side, one picked (at first: the one asked for when signing up,
  // if it's above the plan now), and what it takes to move to it.
  function renderChangePlan(a, c) {
    const cur = a.plan.plan;
    const pick = ui.planPickFor === a.email && ui.planPick ? ui.planPick : plan_rank(a.wantedPlan) > plan_rank(cur) ? a.wantedPlan : cur;
    const viaPaypal = cur !== "free" && a.plan.paypal && !a.plan.body;
    const cancelHow = "cancel it in your PayPal account (Settings, Payments, Manage automatic payments)";
    let what;
    if (pick === cur) what = [desc("This is your plan now." + (cur === "free" ? " Pick a plan above to see how to move to it." : ""))];
    else if (pick === "organization") what = (a.bodies || []).length
      ? [desc("Club Pro is a club's plan, paid by its technical director: subscribe for your club in its card below. Everyone the club accredits (technical directors and scrutineers) gets every feature.")]
      : [desc("Club Pro is a club's plan, paid by its technical director for the sanctioning body. Everyone the club accredits (technical directors and scrutineers) gets every feature. To set your club up: info@frogracing.us.")];
    else if (a.plan.body) what = [desc("You have Club Pro through " + bodyName(a.plan.body) + ", which includes everything in " + PLAN_NAME[pick] + ".")];
    else if (pick === "free") what = [desc(viaPaypal ? "To go back to Free, " + cancelHow + ". Your plan runs to its end date (" + fmtDate(a.plan.endsAt) + "), then you're on Free."
      : "Your plan was given by Frog Racing and ends on " + fmtDate(a.plan.endsAt) + ", then you're on Free. Questions: info@frogracing.us.")];
    else if (plan_rank(pick) < plan_rank(cur)) what = [desc("To move down to " + PLAN_NAME[pick] + ": " + (viaPaypal ? cancelHow : "let your plan end") + ", then subscribe to " + PLAN_NAME[pick] + " here once your " + PLAN_NAME[cur] + " plan ends (" + fmtDate(a.plan.endsAt) + ").")];
    else what = [
      h("p", {}, [h("strong", {}, [PLAN_NAME[pick]]), " -- " + PLAN_PRICE[pick]]),
      !ui.paypal ? desc("Loading…")
        : c.ready && c.plans && c.plans[pick] ? [desc("Pay with PayPal (or a card through PayPal): your plan starts right away and renews every year."), subscribeButton(pick)]
        : desc("Subscribing online opens soon. Until then, Frog Racing can set your plan up: info@frogracing.us."),
      viaPaypal ? desc("Your " + PLAN_NAME[cur] + " subscription keeps renewing in PayPal: once " + PLAN_NAME[pick] + " starts, " + cancelHow + ".") : null,
    ];
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Change your plan"]),
      renderPlanTable(pick, (k) => { ui.planPick = k; ui.planPickFor = a.email; render(); }),
      h("div", { class: "account-plan picked" }, [h("span", {}, what)]),
    ]);
  }
  const plan_rank = (k) => ({ organization: 3, fabricator_pro: 2, pro_user: 1 })[k] || 0;
  // Frog Racing: every paid plan by end date, who asked for one, and plans and credits by hand.
  const grantForm = { who: "", plan: "pro_user", ends: "", credits: "", note: "" };
  async function grantPlan(id, endsAt) {
    const f = grantForm, who = f.who.trim();
    const body = ui.bodies.find((b) => b.id === who.toLowerCase());
    if (!id && !who) return say("fail", "Enter a person's email or a body's short id.");
    if (!(endsAt || f.ends)) return say("fail", "Pick the end date.");
    try {
      await rpc("admin_save_subscription", { p: id ? { id, endsAt } : Object.assign(body ? { body: body.id } : { email: who, plan: f.plan }, { endsAt: f.ends + "T23:59:59Z", note: f.note }) });
      say("pass", id ? "Plan extended to " + fmtDate(endsAt) + "." : "Plan saved."); loadAccountExtras();
    } catch (e) { fail(e); }
  }
  async function grantCredits() {
    const f = grantForm, who = f.who.trim(), n = parseInt(f.credits, 10);
    const body = ui.bodies.find((b) => b.id === who.toLowerCase());
    if (!who || !n) return say("fail", "Enter who, and how many credits (negative takes some back).");
    try {
      const bal = await rpc("admin_grant_credits", { p_email: body ? null : who, p_body: body ? body.id : null, p_count: n, p_note: f.note || null });
      say("pass", (body ? body.name : who) + " now has " + bal + " credit" + (bal === 1 ? "" : "s") + "."); f.credits = "";
    } catch (e) { fail(e); }
  }
  function renderAdminPlans() {
    const subs = ui.adminSubs, wanted = ui.adminWanted || [];
    const soon = Date.now() + 30 * 864e5;
    const f = grantForm;
    return h("div", { class: "account-card" }, [
      h("div", { class: "account-card-title" }, ["Paid plans (Frog Racing)"]),
      desc("Every paid plan running or ended in the last 90 days, the soonest end first. When a plan's end date passes, the account is back on Free."),
      !subs ? desc("Loading…") : !subs.length ? desc("No paid plans yet.") : h("table", { class: "account-table" }, [
        h("thead", {}, [h("tr", {}, ["Who", "Plan", "Ends", "Credits", ""].map((t) => h("th", {}, [t])))]),
        h("tbody", {}, subs.map((x) => {
          const ends = Date.parse(x.endsAt), over = ends < Date.now();
          return h("tr", {}, [
            h("td", {}, [x.body ? x.bodyName : [x.name, x.email].filter(Boolean).join(", ")]),
            h("td", {}, [PLAN_NAME[x.plan] + (x.paypal ? "" : " (by hand)") + (x.status === "cancelled" ? ", cancelled" : "")]),
            h("td", {}, [h("span", { class: "badge " + (over ? "fail" : ends < soon ? "req" : "pass") }, [(over ? "ended " : "") + fmtDate(x.endsAt)])]),
            h("td", {}, [String(x.credits)]),
            h("td", { class: "account-row-actions" }, [btn("+1 year", () => grantPlan(x.id, new Date(Math.max(ends, Date.now()) + 365 * 864e5).toISOString()), "small secondary")]),
          ]);
        })),
      ]),
      wanted.length ? h("div", {}, [h("div", { class: "account-card-subtitle" }, ["Asked for a paid plan, none running (" + wanted.length + ")"]),
        h("ul", { class: "account-records" }, wanted.map((w) => h("li", {}, [[w.name, w.email].filter(Boolean).join(", ") + " -- " + PLAN_NAME[w.wantedPlan] + ", since " + fmtDate(w.since)])))]) : null,
      h("div", { class: "account-card-subtitle" }, ["Give a plan or credits by hand"]),
      h("div", { class: "field-row" }, [
        field("A person's email, or a body's short id", input({ value: f.who, placeholder: "name@example.com or ara" }, (v) => { f.who = v; })),
        field("Plan (a person's)", select([["pro_user", "Pro user"], ["fabricator_pro", "Fabricator Pro"]], f.plan, (v) => { f.plan = v; })),
        field("Until", input({ type: "date", value: f.ends }, (v) => { f.ends = v; })),
      ]),
      h("div", { class: "field-row" }, [
        field("Credits (+ or -)", input({ value: f.credits, inputmode: "numeric" }, (v) => { f.credits = v; })),
        field("Note", input({ value: f.note, placeholder: "e.g. paid by check" }, (v) => { f.note = v; })),
      ]),
      actions(btn("Save the plan", () => grantPlan(null), "small"), btn("Add the credits", grantCredits, "small secondary")),
    ]);
  }

  // ---- Panel ---------------------------------------------------------------
  function render() {
    const children = [];
    if (ui.directoryView) {
      children.push(h("h2", {}, ["Fabricators and scrutineers"]), renderDirectory(),
        desc("Fabricators: sign in on this site to list yourself."),
        actions(h("a", { class: "btn small secondary", href: location.pathname }, ["Close"])));
    } else if (ui.stickerView) {
      children.push(h("h2", {}, ["Tech sticker"]), renderSticker(), actions(h("a", { class: "btn small secondary", href: location.pathname }, ["Close"])));
    } else if (ui.publicView) {
      children.push(h("h2", {}, ["Logbook"]), renderPublic(), actions(h("a", { class: "btn small secondary", href: location.pathname }, ["Close"])));
    } else if (!ui.session) {
      children.push(h("h2", {}, [ui.signIn.tab === "signup" ? "Create an account" : "Sign in"]), renderSignIn(), SITE === "logbook" ? renderDevice() : null);
    } else if (ui.recovery) {
      children.push(h("h2", {}, ["Choose your password"]), desc("Signed in as " + ui.session.user.email + ". From now on you sign in with this password."),
        renderSetPassword("Your new password", () => { ui.recovery = false; render(); }));
    } else {
      const r = ui.roles;
      children.push(h("div", { class: "account-bar" }, [
        h("span", {}, ["Signed in as ", h("strong", {}, [ui.session.user.email])]),
        ui.account && ui.account.plan ? h("span", { class: "badge " + (ui.account.plan.plan === "free" ? "info" : "pass"), title: planLine(ui.account.plan) },
          [ui.account.plan.plan === "free" ? "Free tier" : PLAN_NAME[ui.account.plan.plan] || ui.account.plan.plan]) : null,
        r ? h("span", { class: "account-roles" }, [
          r.admin ? h("span", { class: "badge rec" }, ["System admin"]) : null,
          r.accreditations.map((a) => h("span", { class: "badge info", title: a.licenseExpires ? "License expires " + fmtDate(a.licenseExpires) : "" }, [roleLabel(a)])),
        ]) : null,
        off.on ? h("span", { class: "badge cond", title: "No connection: working from this device's offline copy" }, ["offline"]) : null,
        off.queue.length ? h("span", { class: "badge info", title: "Changes made offline, waiting to sync" }, [off.queue.length + " to sync"]) : null,
        btn("Sign out", signOut, "small secondary"),
      ]));
      if (r) {
        (r.expired || []).forEach((x) => children.push(h("p", { class: "verdict warn" }, ["Your " + x.bodyName + " license expired on " + fmtDate(x.licenseExpires) + ": ask your technical director to renew it."])));
        // (On PassTech Pro, creating and the library sit under Digital logbooks.)
        const modes = availableModes();
        if (!modes.concat(modes.includes("logbooks") ? ["create", "library"].concat(canAnywhere("issue_logbooks") ? ["requests"] : []) : []).includes(ui.mode)) ui.mode = "home";
        const home = ui.mode === "home" || !app;
        // A paid plan picked when signing up: paid right away, before anything else.
        children.push(home && planToPay() ? renderFinishPlan() : home ? renderHome() : renderModeView(ui.mode));
      }
    }
    // A long transfer running (photos, a batch of logbooks): its progress.
    if (ui.busy) children.push(h("p", { class: "account-busy" }, [ui.busy]));
    if (ui.message) {
      const m = ui.message;
      children.push(m.extra
        ? h("div", { class: m.kind === "pass" ? "library-notice" : "verdict fail" }, [h("p", { class: "account-message-text" }, [m.text]), actions(...m.extra())])
        : h("p", { class: m.kind === "pass" ? "library-notice" : "verdict fail", title: "Click to dismiss", onclick: () => { ui.message = null; render(); } }, [m.text]));
    }
    holder.replaceChildren(h("div", { class: "panel account-panel" }, children));
    footer();
  }
  // The page's footer: the rules' sources only while a rollcage is open in the tool (not on these
  // pages); "provided for free" and the TireRack link only for Free (and signed out).
  function footer() {
    const rules = document.getElementById("footerRules"), aff = document.querySelector(".footer-affiliate");
    const tool = document.getElementById("app");
    if (rules && !(tool && tool.offsetHeight > 50)) rules.hidden = true;
    const paid = !!(ui.session && ui.account && ui.account.plan && ui.account.plan.plan !== "free");
    if (aff) aff.hidden = paid;
  }

  // Signing out also removes the offline copies (people's names and photos) -- except what
  // waits to sync, kept for when they sign in again.
  async function signOut() {
    const waiting = off.queue.length;
    if (waiting && !confirm(waiting + " change" + (waiting === 1 ? "" : "s") + " made offline haven't synced yet: they stay on this device and sync when you sign in again as " + me() + ". Sign out?")) return;
    if (Store) {
      try {
        for (const key of await Store.keys("kv")) await Store.del("kv", key);
        off.copies = {}; off.codes = {};
        if (waiting) await prunePhotos(); else await Store.clear("photos");
      } catch (e) { /* nothing kept */ }
    }
    ui.signingOut = true;
    off.on = false;
    const offline = ui.session && ui.session.offline;
    await sb.auth.signOut(offline ? { scope: "local" } : undefined).catch(() => {});
    if (offline) { ui.session = null; ui.roles = null; ui.event = null; ui.signingOut = false; render(); }
  }
  sb.auth.onAuthStateChange((event, session) => {
    const was = ui.session && ui.session.user.id;
    ui.session = session;
    if (event === "PASSWORD_RECOVERY") ui.recovery = true;
    if (!session) {
      ui.roles = null; ui.garage = []; ui.accreditations = []; ui.events = []; ui.event = null;
      // Not signed out by them, just no connection to renew the sign-in: offline, as before.
      if (!ui.signingOut) setTimeout(startOffline, 0);
      ui.signingOut = false;
      render();
      return;
    }
    // (Deferred: a server call made inside this callback can deadlock the client.)
    if (was !== session.user.id) setTimeout(loadAll, 0); else render();
  });
  // The shared app re-renders on its own: follow along (what's open, saved,
  // and still missing before issuing) after each click or change -- except
  // in this panel's own fields, where re-rendering would replace the input
  // being typed in.
  let pendingRender = null;
  const followApp = (e) => {
    if (holder.contains(e.target) && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    clearTimeout(pendingRender);
    pendingRender = setTimeout(render, 150);
  };
  document.addEventListener("click", followApp);
  document.addEventListener("change", followApp);
  // The session bar's library button opens this panel's library (signed
  // in), or the library window (signed out).
  if (app && app.setLibraryHandler) app.setLibraryHandler(() => (ui.session ? goMode("library") : app.openLibrary()));
  const stickerCode = window.Stickers && Stickers.codeFromUrl();
  const token = new URLSearchParams(location.search).get("logbook");
  if (stickerCode) loadSticker(stickerCode); else if (token) loadPublic(token);
  else if (new URLSearchParams(location.search).has("directory")) { ui.directoryView = true; render(); }
  else {
    // ?signup / ?reset (from the Rollcage tool and PassTech): that tab of the sign-in panel.
    const q = new URLSearchParams(location.search);
    if (q.has("signup")) ui.signIn.tab = "signup"; else if (q.has("reset")) ui.signIn.tab = "reset";
    render();
  }
})();
