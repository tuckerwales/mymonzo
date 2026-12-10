// mymonzo web dashboard. Plain ES module, no build step.
// All text from the API is inserted with textContent (via h()), never innerHTML.

const app = document.getElementById("app");
const toasts = document.getElementById("toasts");

// ---------------------------------------------------------------- helpers

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "style") Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const SVG_NS = "http://www.w3.org/2000/svg";
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "text") el.textContent = v;
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined || method !== "GET" ? { "Content-Type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : method !== "GET" ? "{}" : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // empty body
  }
  if (res.status === 401 && path !== "/api/login") {
    renderLogin();
    throw new HttpError(401, "Not logged in");
  }
  if (!res.ok) throw new HttpError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data;
}

const moneyFormats = new Map();
function money(minor, currency = "GBP", { compact = false } = {}) {
  const key = `${currency}:${compact}`;
  if (!moneyFormats.has(key)) {
    moneyFormats.set(key, new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency,
      ...(compact ? { notation: "compact", maximumFractionDigits: 1 } : {}),
    }));
  }
  const fmt = moneyFormats.get(key);
  const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
  return fmt.format(minor / 10 ** (compact ? 2 : digits));
}
/** Outgoing amounts are shown plain, incoming with a + (and in green). */
function signedMoney(minor, currency) {
  return minor > 0 ? `+${money(minor, currency)}` : money(Math.abs(minor), currency);
}
function tickMoney(pounds) {
  if (pounds >= 10000) return `£${Math.round(pounds / 1000)}K`;
  return `£${pounds.toLocaleString("en-GB")}`;
}
function categoryLabel(c) {
  if (!c) return "Uncategorised";
  const t = c.replaceAll("_", " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
}
const dateFmt = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" });
const dateYearFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London" });
const timeFmt = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
const dateTimeFmt = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });
const monthFmt = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
const monthYearFmt = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const dayShortFmt = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

function londonToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date());
}
function dayLabel(localDate) {
  const today = londonToday();
  const d = new Date(`${localDate}T12:00:00Z`);
  const y = new Date(`${today}T12:00:00Z`);
  const diff = Math.round((y - d) / 86400000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff < 300) return dateFmt.format(d);
  return dateYearFmt.format(d);
}
function relativeTime(iso) {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - new Date(iso)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return dateTimeFmt.format(new Date(iso));
}
function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}
function toast(message) {
  const el = h("div", { class: "toast", role: "status", text: message });
  toasts.append(el);
  setTimeout(() => el.remove(), 4000);
}
function niceStep(max, count = 4) {
  if (max <= 0) return 1;
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
}

/** "Joint (Sam & Alex)" -> "Joint", for compact labels. */
function shortAccountName(name) {
  return (name || "Account").replace(/\s*\(.*\)\s*$/, "");
}
function accountName(id) {
  return state.accounts.find((a) => a.id === id)?.name ?? id;
}
function multiAccount() {
  return state.accounts.length > 1;
}
async function loadAccounts() {
  if (!state.session?.database) return;
  try {
    state.accounts = (await api("/api/accounts")).accounts.map((a) => ({
      ...a,
      name: a.type === "uk_retail_joint" && a.owners ? `${a.name} (${a.owners})` : a.name,
    }));
  } catch {
    state.accounts = [];
  }
  if (state.account && !state.accounts.some((a) => a.id === state.account)) setAccount("");
}
function setAccount(id) {
  state.account = id;
  if (id) localStorage.setItem("mm.account", id);
  else localStorage.removeItem("mm.account");
}
/** All / Personal / Joint switcher. Renders nothing with a single account. */
function accountPicker(onChange) {
  if (!multiAccount()) return null;
  const options = [["", "All accounts"], ...state.accounts.map((a) => [a.id, shortAccountName(a.name)])];
  return h("div", { class: "segmented", role: "group", "aria-label": "Account" },
    options.map(([id, label]) => h("button", {
      type: "button", "aria-pressed": String(state.account === id), text: label,
      title: id ? accountName(id) : "Every account combined",
      onClick: (e) => {
        setAccount(id);
        for (const b of e.target.parentElement.children) b.setAttribute("aria-pressed", String(b === e.target));
        onChange();
      },
    })));
}

// ---------------------------------------------------------------- state & shell

const state = {
  session: null,
  range: localStorage.getItem("mm.range") || "30d",
  accounts: [], // [{ id, type, name, owners }] from /api/accounts
  account: localStorage.getItem("mm.account") || "", // "" = all accounts
  events: null,
  live: false,
  view: null, // { refresh(), dispose() }
};

function route() {
  const hash = location.hash.replace(/^#/, "") || "/";
  const [path, query = ""] = hash.split("?");
  return { path, params: new URLSearchParams(query) };
}

function shell(content) {
  const { path } = route();
  const link = (href, label, match) =>
    h("a", { href: `#${href}`, "aria-current": path === match ? "page" : undefined, text: label });
  const live = h("span", { class: "live", id: "live", "data-state": state.live ? "on" : "off", title: "Real-time updates" },
    h("span", { class: "live-dot" }), h("span", { text: state.live ? "Live" : "Offline" }));
  return [
    h("header", { class: "topbar" },
      h("a", { class: "brand", href: "#/" }, h("span", { class: "brand-mark", "aria-hidden": "true", text: "m" }), "mymonzo"),
      h("nav", { class: "nav", "aria-label": "Main" },
        link("/", "Overview", "/"), link("/transactions", "Transactions", "/transactions"), link("/settings", "Settings", "/settings")),
      h("div", { class: "topbar-right" },
        state.session?.database ? live : null,
        h("button", { class: "btn ghost", onClick: logout, text: "Log out" }))),
    h("main", { id: "main" }, content),
  ];
}

function setLive(on) {
  state.live = on;
  const el = document.getElementById("live");
  if (el) {
    el.dataset.state = on ? "on" : "off";
    el.lastChild.textContent = on ? "Live" : "Offline";
  }
}

function connectEvents() {
  if (state.events || !state.session?.database) return;
  const es = new EventSource("/api/events");
  state.events = es;
  es.onopen = () => setLive(true);
  es.onerror = () => setLive(false);
  const refresh = debounce(() => state.view?.refresh?.({ live: true }), 600);
  es.addEventListener("transaction", (e) => {
    let tx;
    try {
      tx = JSON.parse(e.data);
    } catch {
      return;
    }
    if (tx.op === "insert") {
      const amount = signedMoney(tx.amount, tx.currency);
      toast(tx.status === "declined" ? `Declined: ${amount} at ${tx.counterparty}` : `${tx.counterparty}  ${amount}`);
    }
    state.freshIds.add(tx.id);
    refresh();
  });
}
state.freshIds = new Set();

async function logout() {
  await api("/api/logout", { method: "POST" }).catch(() => {});
  state.events?.close();
  state.events = null;
  location.hash = "";
  renderLogin();
}

function renderLogin() {
  state.view?.dispose?.();
  state.view = null;
  state.events?.close();
  state.events = null;
  const error = h("p", { class: "error-text", role: "alert" });
  const input = h("input", { class: "input", type: "password", name: "password", autocomplete: "current-password", required: true, "aria-label": "Password", placeholder: "Password" });
  const button = h("button", { class: "btn primary", type: "submit", text: "Log in" });
  const form = h("form", {
    onSubmit: async (e) => {
      e.preventDefault();
      button.disabled = true;
      error.textContent = "";
      try {
        await api("/api/login", { method: "POST", body: { password: input.value } });
        await boot();
      } catch (err) {
        error.textContent = err.message;
        button.disabled = false;
        input.select();
      }
    },
  }, input, button, error);
  app.replaceChildren(h("div", { class: "login" },
    h("div", { class: "card" },
      h("span", { class: "brand-mark", "aria-hidden": "true", text: "m" }),
      h("h1", { text: "mymonzo" }),
      h("p", { class: "muted small", text: "Your transactions, in real time." }),
      form)));
  input.focus();
}

function renderDisabled() {
  app.replaceChildren(h("main", { class: "message-page" },
    h("h1", { text: "Web interface disabled" }),
    h("p", {}, "Set ", h("code", { text: "WEB_PASSWORD" }), " in the server's environment and restart it to use the dashboard.")));
}

// ---------------------------------------------------------------- shared components

function avatar(tx) {
  const box = h("div", { class: "avatar", "aria-hidden": "true" });
  if (tx.merchant_logo && /^https:\/\//.test(tx.merchant_logo)) {
    const img = h("img", { src: tx.merchant_logo, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
    img.onerror = () => img.replaceWith(document.createTextNode(tx.merchant_emoji || initial(tx)));
    box.append(img);
  } else {
    box.textContent = tx.is_pot_transfer ? "🏦" : tx.merchant_emoji || initial(tx);
  }
  return box;
}
function initial(tx) {
  return (tx.counterparty_name || "?").trim().charAt(0).toUpperCase();
}

function txRow(tx, { showDate = false } = {}) {
  const meta = [];
  if (showDate) meta.push(dayLabel(tx.local_date));
  meta.push(timeFmt.format(new Date(tx.created)));
  meta.push(tx.is_pot_transfer && tx.pot_name ? `Pot: ${tx.pot_name}` : tx.is_internal_transfer ? "Between your accounts" : categoryLabel(tx.category));
  if (multiAccount() && !state.account && tx.account_name) meta.push(shortAccountName(tx.account_name));
  if (tx.notes) meta.push(tx.notes);
  const foreign = tx.local_currency && tx.local_currency !== tx.currency && tx.local_amount
    ? h("span", { class: "muted", text: money(Math.abs(tx.local_amount), tx.local_currency) })
    : null;
  const fresh = state.freshIds.has(tx.id);
  const row = h("button", {
    class: `tx${tx.status === "declined" ? " declined" : ""}${fresh ? " fresh" : ""}`,
    type: "button",
    onClick: () => openDrawer(tx.id),
  },
  avatar(tx),
  h("div", { class: "tx-main" },
    h("div", { class: "tx-name" }, tx.counterparty_name || tx.description || "Unknown", " ",
      tx.status === "pending" ? h("span", { class: "badge", text: "Pending" }) : null,
      tx.status === "declined" ? h("span", { class: "badge", text: "Declined" }) : null),
    h("div", { class: "tx-meta", text: meta.join(" · ") })),
  h("div", { class: `tx-amount${tx.amount > 0 && tx.status !== "declined" ? " amount-in" : ""}` },
    signedMoney(tx.amount, tx.currency), foreign));
  return h("li", {}, row);
}

/** One-series column chart with hover/focus tooltips and a table view. */
function columnChart(points, { granularity, label }) {
  const wrap = h("div", { class: "chart" });
  const tooltip = h("div", { class: "tooltip", hidden: true });
  const fmtX = (d) => {
    const date = new Date(`${d}T00:00:00Z`);
    return granularity === "month" ? monthFmt.format(date) : dayShortFmt.format(date);
  };
  const fmtLong = (d) => {
    const date = new Date(`${d}T00:00:00Z`);
    return granularity === "month" ? monthYearFmt.format(date) : dateFmt.format(new Date(`${d}T12:00:00Z`));
  };

  function draw() {
    const width = Math.max(wrap.clientWidth, 280);
    const height = 220;
    const m = { top: 12, right: 4, bottom: 24, left: 48 };
    const pw = width - m.left - m.right;
    const ph = height - m.top - m.bottom;
    const max = Math.max(0, ...points.map((p) => p.spent / 100));
    const step = niceStep(max || 1);
    const yMax = Math.max(step, Math.ceil(max / step) * step);
    const y = (v) => m.top + ph - (v / yMax) * ph;
    const band = pw / Math.max(points.length, 1);
    const barW = Math.max(2, Math.min(24, band - Math.max(2, band * 0.3)));

    const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, height, role: "img", "aria-label": label });
    for (let v = 0; v <= yMax + 1e-9; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      if (v > 0) svg.append(s("line", { class: "grid-line", x1: m.left, x2: width - m.right, y1: yy, y2: yy }));
      svg.append(s("text", { class: "tick", x: m.left - 8, y: yy + 4, "text-anchor": "end", text: tickMoney(v) }));
    }
    const labelEvery = Math.ceil(points.length / Math.max(2, Math.floor(pw / 64)));
    points.forEach((p, i) => {
      const cx = m.left + band * i + band / 2;
      const value = p.spent / 100;
      const top = y(value);
      const barH = m.top + ph - top;
      const x0 = cx - barW / 2;
      const r = Math.min(4, barH, barW / 2);
      const hit = s("rect", {
        class: "hit", x: m.left + band * i, y: m.top, width: band, height: ph, tabindex: 0,
        "aria-label": `${fmtLong(p.date)}: ${money(p.spent)} across ${p.transactions} payments`,
      });
      const bar = barH > 0.5
        ? s("path", { class: "bar", d: `M${x0},${m.top + ph} V${top + r} Q${x0},${top} ${x0 + r},${top} H${x0 + barW - r} Q${x0 + barW},${top} ${x0 + barW},${top + r} V${m.top + ph} Z` })
        : s("path", { class: "bar", d: "" });
      const show = () => {
        tooltip.replaceChildren(h("strong", { text: money(p.spent) }), h("span", { text: `${fmtLong(p.date)} · ${p.transactions} payment${p.transactions === 1 ? "" : "s"}` }));
        tooltip.hidden = false;
        tooltip.style.left = `${Math.min(Math.max(cx, 80), width - 80)}px`;
        tooltip.style.top = `${Math.min(top, m.top + ph - 4)}px`;
      };
      const hide = () => (tooltip.hidden = true);
      hit.addEventListener("pointerenter", show);
      hit.addEventListener("pointerleave", hide);
      hit.addEventListener("focus", show);
      hit.addEventListener("blur", hide);
      svg.append(hit, bar);
      if (i % labelEvery === 0) {
        svg.append(s("text", { class: "tick", x: cx, y: height - 6, "text-anchor": "middle", text: fmtX(p.date) }));
      }
    });
    svg.append(s("line", { class: "baseline", x1: m.left, x2: width - m.right, y1: m.top + ph + 0.5, y2: m.top + ph + 0.5 }));
    wrap.replaceChildren(svg, tooltip);
  }

  const ro = new ResizeObserver(() => draw());
  ro.observe(wrap);
  requestAnimationFrame(draw);

  const table = h("div", { class: "table-scroll", hidden: true },
    h("table", { class: "data" },
      h("thead", {}, h("tr", {}, h("th", { text: granularity === "month" ? "Month" : "Day" }), h("th", { class: "num", text: "Spent" }), h("th", { class: "num", text: "Payments" }))),
      h("tbody", {}, [...points].reverse().map((p) =>
        h("tr", {}, h("td", { text: fmtLong(p.date) }), h("td", { class: "num", text: money(p.spent) }), h("td", { class: "num", text: p.transactions }))))));
  const toggle = h("button", {
    class: "table-toggle", type: "button", text: "Show as table",
    onClick: () => {
      table.hidden = !table.hidden;
      wrap.hidden = !table.hidden;
      toggle.textContent = table.hidden ? "Show as table" : "Show as chart";
    },
  });
  return { el: h("div", {}, wrap, table), toggle };
}

/** Ranked horizontal bars (one series) with the value at each tip. */
function rankedBars(rows, { name, max = 8 }) {
  if (rows.length === 0) return h("p", { class: "empty small", text: "No spending in this period." });
  let shown = rows;
  if (rows.length > max) {
    const rest = rows.slice(max - 1);
    shown = [...rows.slice(0, max - 1), {
      __other: true,
      spent: rest.reduce((a, r) => a + Number(r.spent), 0),
      transactions: rest.reduce((a, r) => a + r.transactions, 0),
    }];
  }
  const top = Math.max(...shown.map((r) => Number(r.spent)), 1);
  return h("div", { class: "ranked" }, shown.map((r) => {
    const label = r.__other ? "Other" : name(r);
    const pct = (Number(r.spent) / top) * 100;
    return h("div", { class: "ranked-row", title: `${label}: ${money(r.spent)} (${r.transactions} payments)` },
      h("div", { class: "ranked-name", text: label }),
      h("div", { class: "ranked-track" },
        h("div", { class: "ranked-bar", style: { width: `calc((100% - 88px) * ${(pct / 100).toFixed(4)})` } }),
        h("span", { class: "ranked-value", text: money(r.spent) })));
  }));
}

// ---------------------------------------------------------------- overview

const RANGE_LABELS = { "7d": "7 days", "30d": "30 days", "90d": "90 days", "12m": "12 months" };

function overviewView() {
  const content = h("div", {});
  const head = h("div", { class: "page-head" },
    h("h1", { text: "Overview" }),
    h("div", { class: "page-controls" },
    accountPicker(() => load()),
    h("div", { class: "segmented", role: "group", "aria-label": "Period" },
      Object.entries(RANGE_LABELS).map(([key, label]) =>
        h("button", {
          type: "button", "aria-pressed": String(state.range === key), text: label,
          onClick: (e) => {
            state.range = key;
            localStorage.setItem("mm.range", key);
            for (const b of e.target.parentElement.children) b.setAttribute("aria-pressed", String(b === e.target));
            load();
          },
        })))));
  const body = h("div", { class: "stack" }, h("p", { class: "muted", text: "Loading…" }));
  content.append(head, body);

  async function load() {
    body.classList.add("loading");
    body.style.opacity = "0.5";
    let d;
    try {
      d = await api(`/api/dashboard?range=${state.range}${state.account ? `&account=${encodeURIComponent(state.account)}` : ""}`);
    } catch (err) {
      if (err.status !== 401) body.replaceChildren(h("div", { class: "banner warn", text: err.message }));
      return;
    } finally {
      body.style.opacity = "";
    }
    body.replaceChildren(...renderOverview(d));
  }

  return { el: content, refresh: load, init: load };
}

function renderOverview(d) {
  const label = RANGE_LABELS[d.range];
  const out = [];
  const nothing = !d.balance && d.recent.length === 0;
  if (nothing) {
    out.push(h("div", { class: "banner" }, "No data yet. ", h("a", { href: "#/settings", text: "Connect Monzo and run a sync" }), " to fill the dashboard."));
  }

  const t = d.totals;
  let delta = null;
  if (Number(t.previous_spent) > 0) {
    const pct = Math.round(((t.spent - t.previous_spent) / t.previous_spent) * 100);
    const up = pct > 0;
    delta = h("span", {},
      h("span", { class: `delta ${pct === 0 ? "" : up ? "bad" : "good"}`, text: `${up ? "▲" : pct < 0 ? "▼" : "■"} ${Math.abs(pct)}%` }),
      ` vs previous ${label}`);
  }
  const b = d.balance;
  const split = d.balances.length > 1
    ? h("div", { class: "stat-meta" }, d.balances.map((x, i) => [i ? " · " : "", `${shortAccountName(x.name)} ${money(x.balance, x.currency)}`]))
    : null;
  const balanceLabel = d.account_id ? `${shortAccountName(accountName(d.account_id))} balance` : d.balances.length > 1 ? "Combined balance" : "Balance";
  out.push(h("section", { class: "grid grid-hero" },
    h("div", { class: "card hero" },
      h("div", { class: "stat-label", text: balanceLabel }),
      h("div", { class: "stat-value", text: b ? money(b.balance, b.currency) : "–" }),
      split,
      h("div", { class: "stat-meta", text: b ? `${money(b.total_balance, b.currency)} with pots · ${money(Math.abs(b.spend_today), b.currency)} spent today` : "No balance recorded yet" })),
    h("div", { class: "card" },
      h("div", { class: "stat-label", text: `Spent, last ${label}` }),
      h("div", { class: "stat-value", text: money(t.spent) }),
      h("div", { class: "stat-meta" }, delta ?? "No earlier data to compare")),
    h("div", { class: "card" },
      h("div", { class: "stat-label", text: `Money in, last ${label}` }),
      h("div", { class: "stat-value", text: money(t.income) }),
      h("div", { class: "stat-meta", text: multiAccount() ? "Excludes pots and moves between your accounts" : "Excludes pot transfers" })),
    h("div", { class: "card" },
      h("div", { class: "stat-label", text: "Payments" }),
      h("div", { class: "stat-value", text: t.spend_count.toLocaleString("en-GB") }),
      h("div", { class: "stat-meta", text: t.pending ? `${t.pending} pending` : "All settled" }))));

  const chart = columnChart(d.series, {
    granularity: d.period.granularity,
    label: `Spending per ${d.period.granularity}, last ${label}`,
  });
  out.push(h("section", { class: "grid grid-main" },
    h("div", { class: "card" },
      h("div", { class: "card-head" }, h("h2", { text: `Spending per ${d.period.granularity}` }), chart.toggle),
      h("p", { class: "sub", text: `Last ${label}. Card payments and transfers out; excludes declines, pots${multiAccount() ? " and moves between your accounts" : ""}.` }),
      chart.el),
    h("div", { class: "card" },
      h("h2", { text: "By category" }),
      h("p", { class: "sub", text: `Last ${label}` }),
      rankedBars(d.categories, { name: (r) => categoryLabel(r.category) }))));

  out.push(h("section", { class: "grid grid-main" },
    h("div", { class: "card" },
      h("div", { class: "card-head" }, h("h2", { text: "Recent activity" }), h("a", { href: "#/transactions", class: "small", text: "All transactions" })),
      d.recent.length
        ? h("ul", { class: "tx-list" }, d.recent.map((tx) => txRow(tx, { showDate: true })))
        : h("p", { class: "empty small", text: "No transactions yet." })),
    h("div", { class: "stack" },
      h("div", { class: "card" },
        h("h2", { text: "Top merchants" }),
        h("p", { class: "sub", text: `Last ${label}` }),
        rankedBars(d.merchants, { name: (r) => `${r.emoji ? `${r.emoji} ` : ""}${r.name || "Unknown"}`, max: 6 })),
      d.pots.length
        ? h("div", { class: "card" },
          h("h2", { text: "Pots" }),
          h("p", { class: "sub", text: `${money(d.pots.reduce((a, p) => a + Number(p.balance), 0))} saved` }),
          h("div", { class: "stack" }, d.pots.map((p) => {
            const pct = p.goal_amount ? Math.min(100, (p.balance / p.goal_amount) * 100) : null;
            return h("div", { class: "pot" },
              h("div", { class: "pot-head" },
                h("span", {}, p.name, multiAccount() && !d.account_id && p.account_name ? h("span", { class: "muted small", text: ` · ${shortAccountName(p.account_name)}` }) : null),
                h("span", { class: "tabular", text: money(p.balance, p.currency) })),
              pct !== null
                ? [h("div", { class: "meter", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(pct), "aria-label": `${p.name} goal progress` }, h("div", { style: { width: `${pct}%` } })),
                  h("div", { class: "muted small", text: `${Math.round(pct)}% of ${money(p.goal_amount, p.currency)}` })]
                : null);
          })))
        : null)));

  out.push(h("p", { class: "muted small", text: `Last synced ${relativeTime(d.last_sync_at)}. New transactions appear here the moment Monzo sends them.` }));
  return out;
}

// ---------------------------------------------------------------- transactions

function transactionsView() {
  const f = { q: "", category: "", direction: "", status: "", from: "", to: "", pots: "1" };
  const PAGE = 50;
  let rows = [];
  let hasMore = false;

  const list = h("div", {});
  const more = h("div", { class: "load-more" });
  const search = h("input", { class: "input", type: "search", placeholder: "Search merchants, notes, descriptions", "aria-label": "Search", onInput: debounce((e) => { f.q = e.target.value.trim(); load(); }, 250) });
  const select = (key, label, options) => h("select", { class: "select", "aria-label": label, onChange: (e) => { f[key] = e.target.value; load(); } },
    options.map(([v, t]) => h("option", { value: v, text: t })));
  const categorySelect = select("category", "Category", [["", "All categories"]]);
  const dateInput = (key, label) => h("input", { class: "input", type: "date", "aria-label": label, title: label, onChange: (e) => { f[key] = e.target.value; load(); } });
  const potsToggle = h("label", { class: "small muted", style: { display: "inline-flex", gap: "6px", alignItems: "center" } },
    h("input", { type: "checkbox", checked: true, onChange: (e) => { f.pots = e.target.checked ? "1" : "0"; load(); } }), "Pot transfers");

  api("/api/categories").then(({ categories }) => {
    for (const c of categories) categorySelect.append(h("option", { value: c, text: categoryLabel(c) }));
  }).catch(() => {});

  const el = h("div", {},
    h("div", { class: "page-head" }, h("h1", { text: "Transactions" }), accountPicker(() => load())),
    h("div", { class: "filters" },
      search,
      categorySelect,
      select("direction", "Direction", [["", "In and out"], ["out", "Money out"], ["in", "Money in"]]),
      select("status", "Status", [["", "Any status"], ["pending", "Pending"], ["settled", "Settled"], ["declined", "Declined"]]),
      dateInput("from", "From date"), dateInput("to", "To date"), potsToggle),
    h("div", { class: "card" }, list, more));

  function query(offset) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
    if (state.account) p.set("account", state.account);
    // Date inputs are UK dates; "to" is inclusive in the UI.
    if (f.from) p.set("from", `${f.from}T00:00:00Z`);
    if (f.to) {
      const end = new Date(`${f.to}T00:00:00Z`);
      end.setUTCDate(end.getUTCDate() + 1);
      p.set("to", end.toISOString());
    }
    p.set("limit", String(PAGE));
    p.set("offset", String(offset));
    return `/api/transactions?${p}`;
  }

  async function load({ append: more_ = false, live = false } = {}) {
    list.style.opacity = "0.5";
    try {
      // Live refresh: reload everything currently shown so new rows slot in without losing the scroll.
      const count = live ? Math.max(rows.length, PAGE) : PAGE;
      if (more_) {
        const res = await api(query(rows.length));
        rows = rows.concat(res.rows);
        hasMore = res.has_more;
      } else {
        const pages = Math.ceil(count / PAGE);
        let next = [];
        let more2 = false;
        for (let i = 0; i < pages; i++) {
          const res = await api(query(i * PAGE));
          next = next.concat(res.rows);
          more2 = res.has_more;
          if (!res.has_more) break;
        }
        rows = next;
        hasMore = more2;
      }
    } catch (err) {
      if (err.status !== 401) list.replaceChildren(h("div", { class: "banner warn", text: err.message }));
      return;
    } finally {
      list.style.opacity = "";
    }
    render();
  }

  function render() {
    if (rows.length === 0) {
      list.replaceChildren(h("p", { class: "empty", text: "No transactions match." }));
      more.replaceChildren();
      return;
    }
    const groups = new Map();
    for (const tx of rows) {
      if (!groups.has(tx.local_date)) groups.set(tx.local_date, []);
      groups.get(tx.local_date).push(tx);
    }
    list.replaceChildren(...[...groups].map(([day, txs]) => {
      const spent = txs.filter((t) => t.is_spend).reduce((a, t) => a - t.amount, 0);
      return h("section", {},
        h("div", { class: "day-head" }, h("span", { text: dayLabel(day) }), spent ? h("span", { class: "tabular", text: `${money(spent)} spent` }) : null),
        h("ul", { class: "tx-list" }, txs.map((tx) => txRow(tx))));
    }));
    more.replaceChildren(hasMore ? h("button", { class: "btn", type: "button", text: "Load more", onClick: () => load({ append: true }) }) : h("span", { class: "muted small", text: `${rows.length} transaction${rows.length === 1 ? "" : "s"}` }));
  }

  return { el, init: () => load(), refresh: (o) => load(o) };
}

// ---------------------------------------------------------------- drawer

async function openDrawer(id) {
  closeDrawer();
  const scrim = h("div", { class: "scrim", id: "scrim", onClick: closeDrawer });
  const panel = h("aside", { class: "drawer", id: "drawer", role: "dialog", "aria-modal": "true", "aria-label": "Transaction details", tabindex: -1 },
    h("p", { class: "muted", text: "Loading…" }));
  document.body.append(scrim, panel);
  panel.focus();
  let tx;
  try {
    tx = await api(`/api/transactions/${encodeURIComponent(id)}`);
  } catch (err) {
    panel.replaceChildren(h("p", { text: err.message }));
    return;
  }
  const field = (label, value) => (value === null || value === undefined || value === "" ? null : [h("dt", { text: label }), h("dd", {}, value)]);
  const addr = tx.merchant_address;
  const exported = tx.raw?.format === "monzo_export" ? tx.raw.row ?? {} : null;
  const location = addr ? [addr.address, addr.city, addr.postcode].filter(Boolean).join(", ") : exported?.Address || null;
  panel.replaceChildren(
    h("div", { class: "drawer-head" },
      avatar(tx),
      h("button", { class: "btn ghost", type: "button", "aria-label": "Close", text: "Close", onClick: closeDrawer })),
    h("h2", { style: { margin: "14px 0 0" }, text: tx.counterparty_name || tx.description }),
    h("div", { class: `big-amount${tx.amount > 0 && tx.status !== "declined" ? " amount-in" : ""}`, text: signedMoney(tx.amount, tx.currency) }),
    h("span", { class: "badge", text: tx.status.charAt(0).toUpperCase() + tx.status.slice(1) }),
    h("dl", { class: "fields" },
      field("When", dateTimeFmt.format(new Date(tx.created))),
      field("Settled", tx.settled ? dateTimeFmt.format(new Date(tx.settled)) : null),
      field("Category", categoryLabel(tx.category)),
      field("Notes", tx.notes),
      field("Description", tx.description),
      field("Foreign amount", tx.local_currency && tx.local_currency !== tx.currency ? money(Math.abs(tx.local_amount), tx.local_currency) : null),
      field("Pot", tx.pot_name),
      field("Transfer", tx.is_internal_transfer ? "Between your accounts (not counted as spending or income)" : null),
      field("Declined", tx.decline_reason ? categoryLabel(tx.decline_reason.toLowerCase()) : null),
      field("Location", location),
      field("Online", tx.merchant_online === true ? "Yes" : null),
      field("Account", tx.account_name ?? tx.account_description),
      field("Type", exported?.Type),
      field("Received via", { webhook: "Real-time webhook", sync: "API sync", import: "Spreadsheet import" }[tx.source] ?? tx.source),
      field("First seen", dateTimeFmt.format(new Date(tx.first_seen_at))),
      field("ID", h("code", { text: tx.id }))),
    h("details", { class: "raw" }, h("summary", { text: exported ? "Row from the Monzo export" : "Raw data from Monzo" }), h("pre", { text: JSON.stringify(tx.raw, null, 2) })));
}
function closeDrawer() {
  document.getElementById("scrim")?.remove();
  document.getElementById("drawer")?.remove();
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDrawer();
});

// ---------------------------------------------------------------- settings

function settingsView() {
  const el = h("div", {}, h("div", { class: "page-head" }, h("h1", { text: "Settings" })));
  const body = h("div", { class: "grid grid-2" }, h("p", { class: "muted", text: "Loading…" }));
  const { params } = route();
  if (params.get("connected")) {
    el.append(h("div", { class: "banner", text: "Monzo account linked. Open the Monzo app and approve access for this client, then press “Check again”." }));
  }
  el.append(body);

  const action = (label, fn, cls = "btn") => {
    const b = h("button", { class: cls, type: "button", text: label });
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await fn();
      } catch (err) {
        if (err.status !== 401) toast(err.message);
      } finally {
        b.disabled = false;
      }
    });
    return b;
  };

  async function load() {
    let st;
    try {
      st = await api("/api/status");
    } catch (err) {
      if (err.status !== 401) body.replaceChildren(h("div", { class: "banner warn", text: err.message }));
      return;
    }
    const m = st.monzo;
    const statusText = {
      connected: ["good", "Connected"],
      needs_approval: ["warning", "Waiting for approval in the Monzo app"],
      not_connected: ["", "Not connected"],
      expired: ["critical", "Login expired"],
      error: ["critical", "Error talking to Monzo"],
    }[m.state];
    const connect = st.oauth.ready
      ? h("a", { class: m.state === "connected" ? "btn" : "btn primary", href: "/oauth/start", text: m.state === "connected" ? "Reconnect" : "Connect Monzo" })
      : null;

    const monzoCard = h("div", { class: "card" },
      h("h2", { text: "Monzo" }),
      h("p", { class: "sub", text: "Access to your account through the Monzo developer API." }),
      h("div", { class: `status ${statusText[0]}`, text: statusText[1] }),
      m.accounts?.length
        ? h("ul", { class: "small muted plain-list" }, m.accounts.map((a) => h("li", {}, a.name, " ", h("code", { text: a.id }))))
        : null,
      m.state === "needs_approval" ? h("p", { class: "small", text: "Monzo asks you to confirm new connections in its app (Strong Customer Authentication). Approve it there, then check again." }) : null,
      m.error ? h("p", { class: "small muted", text: m.error }) : null,
      !st.oauth.ready
        ? h("p", { class: "small" }, "To connect from here, set ", h("code", { text: `MONZO_REDIRECT_URI=${st.oauth.expected_redirect_uri ?? "<PUBLIC_BASE_URL>/oauth/callback"}` }),
          " on the server and the same Redirect URL on your client at developers.monzo.com.")
        : null,
      h("div", { class: "setting-actions" }, connect, m.state !== "connected" && m.state !== "not_connected" ? action("Check again", load) : null));

    const webhookCard = h("div", { class: "card" },
      h("h2", { text: "Real-time updates" }),
      h("p", { class: "sub", text: "Monzo calls this server the moment a transaction happens." }),
      h("div", { class: `status ${st.webhook.registered ? "good" : "warning"}`, text: st.webhook.registered ? (st.webhook.accounts.length > 1 ? "Webhooks registered" : "Webhook registered") : "Webhook not registered" }),
      st.webhook.accounts.length > 1
        ? h("ul", { class: "small muted plain-list" }, st.webhook.accounts.map((a) =>
          h("li", { text: `${a.name}: ${a.error ? `error (${a.error})` : a.registered ? "registered" : "not registered"}` })))
        : null,
      !st.webhook.expected_url_set ? h("p", { class: "small", text: "Set PUBLIC_BASE_URL and WEBHOOK_SECRET on the server first." }) : null,
      st.webhook.expected_url_set && m.state !== "connected" ? h("p", { class: "small muted", text: "Connect Monzo first, then register the webhook here." }) : null,
      h("div", { class: "setting-actions" },
        m.state === "connected" && st.webhook.expected_url_set
          ? action(st.webhook.registered ? "Re-register" : "Register webhook", async () => {
            const r = await api("/api/webhook", { method: "POST" });
            toast(r.results?.length > 1 ? `Webhooks registered for ${r.results.length} accounts.` : "Webhook registered.");
            await load();
          }, st.webhook.registered ? "btn" : "btn primary")
          : null));

    const sync = st.sync.length
      ? {
        last_sync_at: st.sync.map((r) => r.last_sync_at).filter(Boolean).sort()[0] ?? null,
        last_error: st.sync.find((r) => r.last_error)?.last_error ?? null,
        transactions: st.sync.reduce((a, r) => a + r.transactions, 0),
        earliest: st.sync.map((r) => r.earliest).filter(Boolean).sort()[0] ?? null,
      }
      : null;
    const syncFailure = (r) => {
      const failed = r.sync.filter((x) => x.last_error);
      return failed.length ? failed.map((x) => `${shortAccountName(x.name ?? x.account_id)}: ${x.last_error}`).join("; ") : null;
    };
    const dataCard = h("div", { class: "card" },
      h("h2", { text: "Transactions database" }),
      st.database
        ? [
          h("p", { class: "sub", text: st.sync_interval_minutes > 0
            ? `Re-synced from the API every ${st.sync_interval_minutes} minutes to pick up settlements and edits.`
            : "Periodic re-sync is off (SYNC_INTERVAL_MINUTES=0). New transactions still arrive by webhook." }),
          sync?.last_error
            ? h("div", { class: "status critical", text: "Last sync failed" })
            : h("div", { class: `status ${sync ? "good" : ""}`, text: sync ? `Synced ${relativeTime(sync.last_sync_at)}` : "Never synced" }),
          sync ? h("p", { class: "small muted", text: `${sync.transactions.toLocaleString("en-GB")} transactions stored${sync.earliest ? `, since ${dateYearFmt.format(new Date(sync.earliest))}` : ""}.` }) : null,
          st.sync.length > 1
            ? h("ul", { class: "small muted plain-list" }, st.sync.map((r) =>
              h("li", { text: `${r.name ?? r.account_id}: ${r.transactions.toLocaleString("en-GB")} transactions, ${r.last_error ? "last sync failed" : `synced ${relativeTime(r.last_sync_at)}`}` })))
            : null,
          sync?.last_error ? h("p", { class: "small", text: syncFailure(st) }) : null,
          h("div", { class: "setting-actions" },
            action("Sync now", async () => {
              const r = await api("/api/sync", { method: "POST" });
              const failed = syncFailure(r);
              toast(failed ? `Sync failed: ${failed}` : "Sync finished.");
              await loadAccounts();
              await load();
            }, m.state === "connected" && !sync ? "btn primary" : "btn"),
            params.get("connected") && m.state === "connected"
              ? action("Import full history", async () => {
                const r = await api("/api/sync", { method: "POST", body: { full: true } });
                const failed = syncFailure(r);
                toast(failed ? `Import failed: ${failed}` : "History imported.");
                await loadAccounts();
                await load();
              })
              : null),
          params.get("connected") && m.state === "connected"
            ? h("p", { class: "small muted", text: "Monzo only shares more than 90 days of history in the first 5 minutes after you connect, so import it now if you want it." })
            : null,
        ]
        : h("p", { class: "small", text: "Set DATABASE_URL on the server to store transactions." }));

    const agentCard = h("div", { class: "card" },
      h("h2", { text: "Agent access (MCP)" }),
      st.agent.mcp_enabled
        ? [
          h("p", { class: "sub", text: "Agents can query your transactions (read-only) at:" }),
          h("pre", { class: "code", text: st.agent.mcp_url }),
          h("p", { class: "small muted", text: "Add it to Claude Code:" }),
          h("pre", { class: "code", text: `claude mcp add --transport http mymonzo ${st.agent.mcp_url} \\\n  --header "Authorization: Bearer $AGENT_API_TOKEN"` }),
        ]
        : [
          h("p", { class: "sub", text: "Let AI agents query your transactions, read-only, over the network." }),
          h("div", { class: "status", text: "Disabled" }),
          h("p", { class: "small" }, "Set ", h("code", { text: "AGENT_API_TOKEN" }), " on the server (a long random string) to enable ", h("code", { text: "/mcp" }), "."),
        ]);

    body.replaceChildren(monzoCard, webhookCard, dataCard, st.database ? importCard() : null, agentCard);
  }

  return { el, init: load, refresh: () => {} };
}

async function uploadExport(text, dryRun, account) {
  const p = new URLSearchParams();
  if (dryRun) p.set("dry_run", "1");
  if (account) p.set("account", account);
  const res = await fetch(`/api/import${p.size ? `?${p}` : ""}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "text/csv" },
    body: text,
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401) {
    renderLogin();
    throw new HttpError(401, "Not logged in");
  }
  if (!res.ok) throw new HttpError(res.status, data?.error ?? `Import failed (${res.status})`);
  return data;
}

/** Import history from Monzo's CSV export: pick a file, preview (dry run), then import. */
function importCard() {
  const result = h("div", {});
  const input = h("input", { type: "file", accept: ".csv,text/csv", class: "small", "aria-label": "Monzo CSV export" });
  let text = null;
  // Monzo exports one sheet per account, so with several accounts ask which one this is.
  const accountSelect = multiAccount()
    ? h("select", { class: "select", "aria-label": "Account this export is for", onChange: () => { if (text) preview(); } },
      h("option", { value: "", text: "Which account is this export for?" }),
      state.accounts.map((a) => h("option", { value: a.id, text: a.name })))
    : null;
  const chosenAccount = () => accountSelect?.value || undefined;

  const describe = (r) => {
    const range = r.earliest ? `${dateYearFmt.format(new Date(r.earliest))} to ${dateYearFmt.format(new Date(r.latest))}` : "no dates";
    return `${r.rows.toLocaleString("en-GB")} transactions, ${range}. ${r.inserted.toLocaleString("en-GB")} new, ${r.updated.toLocaleString("en-GB")} updated, ${r.unchanged.toLocaleString("en-GB")} already stored.`;
  };
  const errorsList = (r) => r.error_count
    ? h("details", { class: "raw" },
      h("summary", { text: `${r.error_count} row${r.error_count === 1 ? "" : "s"} could not be read` }),
      h("ul", { class: "small" }, r.errors.map((e) => h("li", { text: `Line ${e.line}: ${e.message}` }))))
    : null;

  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    text = await file.text();
    preview();
  });

  async function preview() {
    if (accountSelect && !accountSelect.value) {
      result.replaceChildren(h("p", { class: "small", text: "Choose which account this export is for." }));
      return;
    }
    const account = chosenAccount();
    result.replaceChildren(h("p", { class: "small muted", text: "Reading…" }));
    try {
      const preview = await uploadExport(text, true, account);
      const go = h("button", { class: "btn primary", type: "button", text: preview.inserted + preview.updated ? "Import" : "Nothing new to import" });
      go.disabled = preview.inserted + preview.updated === 0;
      go.addEventListener("click", async () => {
        go.disabled = true;
        go.textContent = "Importing…";
        try {
          const done = await uploadExport(text, false, account);
          result.replaceChildren(
            h("div", { class: "status good", text: "Imported" }),
            h("p", { class: "small", text: describe(done) }),
            errorsList(done));
          toast("History imported.");
        } catch (err) {
          go.disabled = false;
          go.textContent = "Import";
          if (err.status !== 401) toast(err.message);
        }
      });
      result.replaceChildren(
        h("p", { class: "small", text: `Ready to import into ${accountName(preview.accountId)}: ${describe(preview)}` }),
        errorsList(preview),
        h("div", { class: "setting-actions" }, go));
    } catch (err) {
      if (err.status !== 401) result.replaceChildren(h("p", { class: "small error-text", text: err.message }));
    }
  }

  return h("div", { class: "card" },
    h("h2", { text: "Import history" }),
    h("p", { class: "sub", text: "Load older transactions from Monzo's export. The API only returns the last 90 days." }),
    h("ol", { class: "small muted", style: { paddingLeft: "18px", margin: "0 0 12px" } },
      h("li", { text: "Open your Monzo auto-export sheet in Google Sheets and select the transactions tab, then File, Download, Comma-separated values (.csv). Or export a CSV from the Monzo app." }),
      h("li", { text: "Choose the file below. You'll see what it contains before anything is saved." })),
    accountSelect ? h("div", { style: { marginBottom: "10px" } }, accountSelect) : null,
    input,
    result,
    h("p", { class: "small muted", text: "Safe to repeat: transactions are matched by their Monzo ID, and data from the API is never overwritten." }));
}

// ---------------------------------------------------------------- router & boot

const VIEWS = { "/": overviewView, "/transactions": transactionsView, "/settings": settingsView };

function render() {
  closeDrawer();
  state.view?.dispose?.();
  const { path } = route();
  const make = VIEWS[path] ?? overviewView;
  const view = make();
  state.view = view;
  app.replaceChildren(...shell(view.el));
  document.title = `${{ "/": "Overview", "/transactions": "Transactions", "/settings": "Settings" }[path] ?? "Overview"} · mymonzo`;
  view.init?.();
  window.scrollTo(0, 0);
}

async function boot() {
  try {
    state.session = await api("/api/session");
  } catch (err) {
    app.replaceChildren(h("main", { class: "message-page" }, h("h1", { text: "Can't reach the server" }), h("p", { text: err.message })));
    return;
  }
  if (!state.session.enabled) return renderDisabled();
  if (!state.session.authenticated) return renderLogin();
  connectEvents();
  await loadAccounts();
  render();
}

window.addEventListener("hashchange", () => {
  if (state.session?.authenticated !== false) render();
});
boot();
