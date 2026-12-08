// Arqen Agents web page: sign in with a Solana wallet, connect an AI tool, approve on-chain limits and watch your
// agents trade live. Plain ES module with no build step; it talks only to the same-origin Arqen Agents API.
// Every piece of data is written with textContent (never innerHTML): strategy names, AI tool names and activity text
// can come from an AI tool and are treated as untrusted.

/** Network shown in the header and used for signing. Change all three together. */
const NETWORK = { label: "Solana devnet", chain: "solana:devnet", cluster: "devnet" };
const POLL_MS = 2000;
const SESSION_KEY = "arqen-agents-session";
const WALLET_KEY = "arqen-agents-wallet";
const CONFIRM_EVERY_MS = 2000;
const CONFIRM_FOR_MS = 60_000;
const TRADES_SHOWN = 8;

const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${encodeURIComponent(id)}?cluster=${NETWORK.cluster}`;

// ── tiny DOM helpers ──────────────────────────────────────────────────────────────────────────────────────
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = String(v);
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "checked" || k === "disabled" || k === "value" || k === "open") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const $ = (id) => document.getElementById(id);

// ── encoding ──────────────────────────────────────────────────────────────────────────────────────────────
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58encode(bytes) {
  const digits = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (const byte of bytes) {
    if (byte !== 0) break;
    out += "1";
  }
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}
function toB64(u8) {
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const asBytes = (v) => (v instanceof Uint8Array ? v : v && typeof v === "object" && "length" in v ? Uint8Array.from(v) : null);

// ── formatting ────────────────────────────────────────────────────────────────────────────────────────────
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(+v) ? +v : null);
function usd(v, sign = false) {
  let n = num(v);
  if (n == null) return "—";
  n = Math.round(n * 100) / 100;
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (n < 0 ? "−$" : sign && n > 0 ? "+$" : "$") + s;
}
function price(v) {
  const n = num(v);
  if (n == null) return "—";
  const max = n >= 10 ? 2 : n >= 1 ? 3 : n >= 0.01 ? 5 : 8;
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: Math.min(2, max), maximumFractionDigits: max });
}
const pnlClass = (v) => (num(v) > 0 ? "up" : num(v) < 0 ? "down" : "");
const shortAddr = (a) => (typeof a === "string" && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : String(a ?? ""));
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}
function sideOf(v) {
  if (v === 0 || (typeof v === "string" && /long|buy/i.test(v))) return "long";
  if (v === 1 || (typeof v === "string" && /short|sell/i.test(v))) return "short";
  return null;
}
const pick = (o, ...keys) => {
  for (const k of keys) if (o && o[k] != null) return o[k];
  return undefined;
};
const humanKey = (k) => (/^[a-z]{2,4}$/.test(k) ? k.toUpperCase() : k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").replace(/\bUsd\b/i, "(USD)").replace(/^./, (c) => c.toUpperCase()));

// ── state ─────────────────────────────────────────────────────────────────────────────────────────────────
const state = {
  session: null, // {token, wallet, expiresAt}
  wallet: null, // connected wallet adapter (needed only to sign)
  me: null,
  activity: [],
  seenActivity: null, // Set of keys seen so far (null until the first load)
  details: {}, // strategyId → GET /v1/strategies/:id
  connections: null,
  tab: "live",
  open: new Set(), // strategy ids whose rules are expanded
  confirmEnd: null, // strategy id awaiting the End confirm
  confirmRevoke: null, // connection id awaiting the Revoke confirm
  busy: new Set(), // keys of buttons in flight
  reveal: null, // {key, link, name} shown once after creating a connection
  approving: {}, // strategyId → {phase, text, signature?}
  rr: 0,
  backoff: 0,
  inFlight: false,
  loadedOnce: false,
};

// ── API ───────────────────────────────────────────────────────────────────────────────────────────────────
class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
async function api(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      cache: "no-store",
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(state.session ? { authorization: `Bearer ${state.session.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError("Can't reach Arqen right now. Check your connection and try again.", 0);
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (res.status === 401 && state.session && !path.startsWith("/v1/auth/")) {
    signOut("Your session ended. Please sign in again.");
    throw new ApiError("Your session ended. Please sign in again.", 401);
  }
  if (!res.ok) {
    const fallback = res.status === 429 ? "Too many requests. Wait a moment and try again." : "Something went wrong on our side. Nothing was changed.";
    throw new ApiError(typeof data.error === "string" && data.error ? data.error : fallback, res.status);
  }
  return data;
}

// ── toast ─────────────────────────────────────────────────────────────────────────────────────────────────
let toastTimer = 0;
function toast(text, kind = "ok") {
  const t = $("toast");
  t.textContent = text;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), kind === "err" ? 6500 : 3200);
}
const errText = (e) => (e instanceof ApiError ? e.message : walletErr(e));
function walletErr(e) {
  const m = String((e && e.message) || e || "");
  if ((e && (e.code === 4001 || e.code === "ACTION_REJECTED")) || /reject|denied|cancel|declin|closed/i.test(m)) return "You cancelled in your wallet.";
  if (/lock/i.test(m)) return "Unlock your wallet and try again.";
  return "Your wallet couldn't do that. Make sure it's unlocked and on the right network, then try again.";
}
async function copy(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied.`);
  } catch {
    toast("Couldn't copy. Select the text and copy it by hand.", "err");
  }
}

// ── wallets (Wallet Standard first, injected providers as a sign-in fallback) ─────────────────────────────
const stdWallets = [];
const registry = {
  register(...ws) {
    for (const w of ws) addStdWallet(w);
    return () => {
      for (const w of ws) {
        const i = stdWallets.indexOf(w);
        if (i >= 0) stdWallets.splice(i, 1);
      }
    };
  },
};
function addStdWallet(w) {
  if (!w || !w.features || stdWallets.includes(w)) return;
  if (!Array.isArray(w.chains) || !w.chains.some((c) => String(c).startsWith("solana:"))) return;
  if (!w.features["standard:connect"] || !w.features["solana:signMessage"]) return;
  stdWallets.push(w);
  if (pickerOpen) renderPicker();
}
window.addEventListener("wallet-standard:register-wallet", (e) => {
  try {
    e.detail(registry);
  } catch {
    /* a broken wallet must not break the page */
  }
});
try {
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: registry }));
} catch {
  /* ignore */
}

function injectedWallets() {
  const list = [
    ["Phantom", window.phantom && window.phantom.solana],
    ["Solflare", window.solflare],
    ["Backpack", window.backpack],
  ];
  const std = new Set(stdWallets.map((w) => String(w.name).toLowerCase()));
  return list.filter(([name, p]) => p && typeof p.connect === "function" && !std.has(name.toLowerCase())).map(([name, p]) => ({ name, provider: p }));
}

async function connectStd(w, silent = false) {
  const res = await w.features["standard:connect"].connect(silent ? { silent: true } : undefined);
  const accounts = (res && res.accounts && res.accounts.length ? res.accounts : w.accounts) || [];
  const acc = accounts.find((a) => !a.chains || a.chains.some((c) => String(c).startsWith("solana:"))) || accounts[0];
  if (!acc) throw new Error("no account");
  const f = w.features;
  return {
    name: w.name,
    address: acc.address,
    canSend: !!f["solana:signAndSendTransaction"],
    canSign: !!f["solana:signTransaction"],
    async signMessage(message) {
      const [out] = await f["solana:signMessage"].signMessage({ account: acc, message });
      return asBytes(out.signature);
    },
    async signAndSend(transaction) {
      const [out] = await f["solana:signAndSendTransaction"].signAndSendTransaction({ account: acc, transaction, chain: NETWORK.chain });
      return b58encode(asBytes(out.signature));
    },
    async sign(transaction) {
      const [out] = await f["solana:signTransaction"].signTransaction({ account: acc, transaction, chain: NETWORK.chain });
      return asBytes(out.signedTransaction);
    },
    async disconnect() {
      if (f["standard:disconnect"]) await f["standard:disconnect"].disconnect();
    },
  };
}
async function connectInjected(name, p, silent = false) {
  const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined);
  const pk = (r && r.publicKey) || p.publicKey;
  const address = pk && typeof pk.toBase58 === "function" ? pk.toBase58() : String(pk || "");
  if (!address) throw new Error("no account");
  return {
    name,
    address,
    canSend: false, // approving needs a Wallet Standard wallet (raw transaction bytes)
    canSign: false,
    async signMessage(message) {
      const out = await p.signMessage(message, "utf8");
      return asBytes(out && out.signature ? out.signature : out);
    },
    async disconnect() {
      if (typeof p.disconnect === "function") await p.disconnect();
    },
  };
}

let pickerOpen = false;
let pickerResolve = null;
function choose() {
  return new Promise((resolve) => {
    pickerResolve = resolve;
    pickerOpen = true;
    renderPicker();
  });
}
function closePicker(result) {
  pickerOpen = false;
  $("modal").hidden = true;
  $("modal").replaceChildren();
  const r = pickerResolve;
  pickerResolve = null;
  if (r) r(result);
}
function renderPicker() {
  const opts = [
    ...stdWallets.map((w) => ({ name: w.name, icon: w.icon, go: () => connectStd(w) })),
    ...injectedWallets().map((x) => ({ name: x.name, icon: null, go: () => connectInjected(x.name, x.provider) })),
  ];
  const m = $("modal");
  m.replaceChildren(
    h(
      "div",
      { class: "modal-box", role: "dialog", "aria-modal": "true", "aria-label": "Choose a wallet" },
      h("h3", { text: "Choose a wallet" }),
      h("p", { text: `Sign in with a Solana wallet on ${NETWORK.label}. It costs nothing and sends no transaction.` }),
      opts.length
        ? h(
            "div",
            { class: "wallet-list" },
            opts.map((o) =>
              h(
                "button",
                { class: "wallet-opt", onclick: () => closePicker(o) },
                typeof o.icon === "string" && o.icon.startsWith("data:image/") ? h("img", { src: o.icon, alt: "" }) : h("span", { class: "ph" }),
                h("span", { text: o.name }),
              ),
            ),
          )
        : h("div", { class: "empty" }, h("strong", { text: "No Solana wallet found" }), "Install Phantom, Solflare or Backpack, then reload this page."),
      h("div", { class: "modal-foot" }, h("button", { class: "btn ghost sm", onclick: () => closePicker(null), text: "Cancel" })),
    ),
  );
  m.hidden = false;
  m.onclick = (e) => {
    if (e.target === m) closePicker(null);
  };
}
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && pickerOpen) closePicker(null);
});

/** The wallet adapter for the signed-in account; reconnects quietly when possible. */
async function walletForSession() {
  if (state.wallet && state.wallet.address === state.session.wallet) return state.wallet;
  const saved = sessionStorage.getItem(WALLET_KEY);
  const std = stdWallets.find((w) => w.name === saved);
  if (std) {
    try {
      const a = await connectStd(std, true);
      if (a.address === state.session.wallet) return (state.wallet = a);
    } catch {
      /* fall through to the picker */
    }
  }
  const o = await choose();
  if (!o) throw new ApiError("Connect your wallet to continue.", 0);
  const a = await o.go();
  if (a.address !== state.session.wallet) throw new ApiError(`Switch your wallet to ${shortAddr(state.session.wallet)}, the account you signed in with.`, 0);
  sessionStorage.setItem(WALLET_KEY, a.name);
  return (state.wallet = a);
}

// ── session ───────────────────────────────────────────────────────────────────────────────────────────────
async function signIn() {
  const o = await choose();
  if (!o) return;
  try {
    const adapter = await o.go();
    const { message } = await api("/v1/auth/challenge", { method: "POST", body: { wallet: adapter.address } });
    const sig = await adapter.signMessage(new TextEncoder().encode(message));
    if (!sig) throw new Error("no signature");
    const s = await api("/v1/auth/verify", { method: "POST", body: { message, signature: toB64(sig) } });
    state.session = { token: s.token, wallet: s.wallet, expiresAt: s.expiresAt };
    state.wallet = adapter;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(state.session));
    sessionStorage.setItem(WALLET_KEY, adapter.name);
    state.tab = "live";
    render();
    await tick(true);
  } catch (e) {
    toast(errText(e), "err");
  }
}
function signOut(why) {
  const w = state.wallet;
  sessionStorage.removeItem(SESSION_KEY);
  Object.assign(state, {
    session: null, wallet: null, me: null, activity: [], seenActivity: null, details: {}, connections: null, reveal: null,
    approving: {}, confirmEnd: null, confirmRevoke: null, loadedOnce: false,
  });
  if (w && w.disconnect) w.disconnect().catch(() => {});
  render();
  if (why) toast(why, "err");
}
function restoreSession() {
  try {
    const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    if (s && typeof s.token === "string" && typeof s.wallet === "string" && s.expiresAt > Date.now()) state.session = s;
  } catch {
    /* ignore */
  }
}

// ── polling ───────────────────────────────────────────────────────────────────────────────────────────────
// Each tick: /v1/me + /v1/activity + one strategy (round robin) — about 90 calls a minute, under the API limit.
async function tick(force = false) {
  if (!state.session || state.inFlight) return;
  if (!force && document.visibilityState !== "visible") return;
  if (!force && state.backoff > 0) {
    state.backoff--;
    return;
  }
  state.inFlight = true;
  try {
    const [me, act] = await Promise.all([api("/v1/me"), api("/v1/activity")]);
    state.me = me;
    noteActivity((act && act.activity) || []);
    const ids = ((me.overview && me.overview.strategies) || []).map((s) => s.id);
    const missing = ids.filter((id) => !state.details[id]).slice(0, 2);
    const batch = missing.length ? missing : ids.length ? [ids[state.rr++ % ids.length]] : [];
    await Promise.all(batch.map((id) => loadDetail(id).catch(() => null)));
    for (const k of Object.keys(state.details)) if (!ids.includes(k)) delete state.details[k];
    state.loadedOnce = true;
  } catch (e) {
    if (e.status === 429) state.backoff = 3;
  } finally {
    state.inFlight = false;
  }
  if (state.session) paint();
}
async function loadDetail(id) {
  state.details[id] = await api(`/v1/strategies/${encodeURIComponent(id)}`);
}
function noteActivity(list) {
  const key = (a) => `${a.at}|${a.source}|${a.text}`;
  const first = state.seenActivity == null;
  if (first) state.seenActivity = new Set();
  state.activity = list.map((a) => {
    const k = key(a);
    const fresh = !first && !state.seenActivity.has(k);
    state.seenActivity.add(k);
    return { ...a, fresh };
  });
}
setInterval(() => void tick(), POLL_MS);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void tick();
});

// ── rendering ─────────────────────────────────────────────────────────────────────────────────────────────
function render() {
  $("net-label").textContent = NETWORK.label;
  renderAccount();
  const app = $("app");
  if (!state.session) {
    app.replaceChildren(landing());
    return;
  }
  app.replaceChildren(
    h("span", { class: "net net-mobile" }, h("span", { class: "dot" }), NETWORK.label),
    h("section", { id: "stats", class: "stats" }),
    h("nav", { id: "tabs", class: "tabs", role: "tablist" }),
    h("section", { id: "panel" }),
  );
  paint(true);
}

/** Refreshes the signed-in view. The Connect AI tab is only redrawn on demand, so typing isn't interrupted. */
function paint(full = false) {
  if (!state.session || !$("stats")) return;
  $("stats").replaceChildren(...stats());
  $("tabs").replaceChildren(...tabs());
  if (full || state.tab !== "connect") renderPanel();
}
function renderPanel() {
  const panel = $("panel");
  if (!panel) return;
  const feed = panel.querySelector(".feed");
  const feedScroll = feed ? feed.scrollTop : 0;
  const body =
    state.tab === "approvals" ? approvalsPanel() : state.tab === "connect" ? connectPanel() : state.tab === "agent" ? agentPanel() : livePanel();
  panel.replaceChildren(body);
  const f2 = panel.querySelector(".feed");
  if (f2) f2.scrollTop = feedScroll;
}

function renderAccount() {
  const el = $("account");
  if (!state.session) {
    el.replaceChildren(h("button", { class: "btn primary sm", onclick: signIn, text: "Connect wallet" }));
    return;
  }
  el.replaceChildren(
    h(
      "div",
      { class: "wallet-chip" },
      h("span", { class: "addr", title: state.session.wallet, text: shortAddr(state.session.wallet) }),
      h("button", { class: "btn ghost sm", onclick: () => signOut(), text: "Sign out" }),
    ),
  );
}

function landing() {
  return h(
    "div",
    null,
    h(
      "section",
      { class: "hero" },
      h("h1", null, "AI trading agents you talk to. ", h("em", { text: "Trading from a wallet only you control." })),
      h("p", {
        class: "lead",
        text: "Describe a strategy to Claude, ChatGPT or any AI tool. Arqen tests it on real Solana market history, runs it with practice money, and only trades real money inside limits you sign on chain.",
      }),
      h(
        "div",
        { class: "cta" },
        h("button", { class: "btn primary lg", onclick: signIn, text: "Connect wallet" }),
        h("span", { class: "hint", text: "Free to sign in. No email, no KYC, no transaction." }),
      ),
    ),
    h(
      "section",
      { class: "points" },
      point("01", "Your wallet, your money", "Your money stays in your own wallet. The agent key that trades for you holds nothing."),
      point("02", "Limits checked on chain", "Per trade, per day, leverage and expiry. The Solana program checks them on every trade, so no one can go past them."),
      point("03", "Tested before it trades", "Replay on real market history, then practice on live prices. Real money only after you approve."),
    ),
  );
}
const point = (n, title, text) => h("div", { class: "point" }, h("span", { class: "num", text: n }), h("h3", { text: title }), h("p", { text }));

function stats() {
  const o = (state.me && state.me.overview) || {};
  const ss = o.strategies || [];
  const running = ss.filter((s) => s.status === "running").length;
  const stat = (k, v, c = "") => h("div", { class: "stat" }, h("div", { class: "k", text: k }), h("div", { class: `v ${c}`, text: v }));
  const loaded = !!state.me;
  return [
    stat("Practice P&L", loaded ? usd(o.practicePnlUsd, true) : "…", pnlClass(o.practicePnlUsd)),
    stat("Live P&L", loaded ? usd(o.livePnlUsd, true) : "…", pnlClass(o.livePnlUsd)),
    stat("Running", loaded ? `${running} of ${ss.length}` : "…"),
    stat("Open positions", loaded ? String((o.openPositions || []).length) : "…"),
  ];
}

function pendingRequests() {
  return ((state.me && state.me.requests) || []).filter((r) => r.status === "pending");
}
function tabs() {
  const n = pendingRequests().length;
  const t = (id, label, extra) =>
    h(
      "button",
      {
        class: `tab${state.tab === id ? " on" : ""}`,
        role: "tab",
        "aria-selected": state.tab === id ? "true" : "false",
        onclick: () => {
          state.tab = id;
          state.confirmEnd = null;
          state.confirmRevoke = null;
          if (id === "connect" && state.connections == null) void loadConnections();
          paint(true);
        },
      },
      label,
      extra,
    );
  return [
    t("live", "Live"),
    t("approvals", "Approvals", n ? h("span", { class: "badge-count", text: String(n) }) : null),
    t("connect", "Connect AI"),
    t("agent", "Your agent"),
  ];
}

// ── Live ──
function livePanel() {
  const ss = (state.me && state.me.overview && state.me.overview.strategies) || [];
  const left = h(
    "div",
    null,
    h("div", { class: "col-title" }, h("h2", { text: "Your agents, live" }), h("span", { class: "pulse", text: "updates every 2 s" })),
    !state.loadedOnce
      ? h("div", { class: "empty", text: "Loading your strategies…" })
      : ss.length
        ? ss.map(strategyCard)
        : h(
            "div",
            { class: "empty" },
            h("strong", { text: "No strategies yet" }),
            h("p", { text: "Connect your AI tool, then ask it something like: “Build me a SOL breakout strategy, test it on the last 7 days, then practice it.”" }),
            h("button", { class: "btn primary", onclick: () => switchTab("connect"), text: "Connect an AI tool" }),
          ),
  );
  const right = h(
    "div",
    null,
    h("div", { class: "col-title" }, h("h2", { text: "Activity" }), h("span", { class: "faint", text: "who did what" })),
    state.activity.length
      ? h(
          "div",
          { class: "feed" },
          state.activity.map((a) =>
            h(
              "div",
              { class: `feed-row${a.fresh ? " fresh" : ""}` },
              h(
                "div",
                { class: "meta" },
                h("span", { class: `src${a.source === "Arqen app" ? " app" : ""}`, text: a.source || "Arqen" }),
                h("span", { title: new Date(a.at).toLocaleString(), text: clock(a.at) }),
              ),
              h("div", { class: "txt", text: a.text }),
            ),
          ),
        )
      : h("div", { class: "empty", text: "Nothing yet. Everything your AI tools and agents do shows up here." }),
  );
  return h("div", { class: "live" }, left, right);
}
function switchTab(id) {
  state.tab = id;
  if (id === "connect" && state.connections == null) void loadConnections();
  paint(true);
}

function strategyCard(s) {
  const d = state.details[s.id] || {};
  const mode = s.mode || d.mode;
  const status = s.status || d.status;
  const isLive = mode === "live";
  const busyKey = (a) => `${a}:${s.id}`;
  const act = (action, label, cls = "btn sm") =>
    h("button", { class: cls, disabled: state.busy.has(busyKey(action)), onclick: () => strategyAction(s, action), text: label });
  const buttons = [];
  if (status === "running") buttons.push(act("pause", "Pause"));
  if (status === "paused") buttons.push(act("resume", "Resume", "btn sm primary"));
  if (status === "stopped") buttons.push(act("resume", isLive ? "Resume" : "Start practice", "btn sm primary"));
  if (status !== "ended") buttons.push(h("button", { class: "btn sm danger", onclick: () => ((state.confirmEnd = s.id), renderPanel()), text: "End" }));

  const paper = d.paper;
  return h(
    "article",
    { class: `card${isLive ? " live-card" : ""}` },
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        null,
        h("h3", { text: s.name || d.name || "Strategy" }),
        h(
          "div",
          { class: "card-sub" },
          s.market ? h("span", { class: "pill market", text: `${s.market}-PERP` }) : null,
          h("span", { class: `pill ${isLive ? "live" : "practice"}`, text: isLive ? "Live money" : "Practice" }),
          h("span", { class: `pill status ${status || ""}`, text: status || "—" }),
          !isLive && paper && num(paper.cashUsd) != null ? h("span", { class: "faint", text: `Practice money ${usd(paper.cashUsd)} of ${usd(paper.startUsd)}` }) : null,
        ),
      ),
      h("div", { class: "actions" }, buttons),
    ),
    d.pausedReason && status !== "running" ? h("div", { class: "paused-why", text: pausedText(d.pausedReason) }) : null,
    state.confirmEnd === s.id
      ? h(
          "div",
          { class: "confirm-row" },
          h("span", { text: "Close the open position at market and stop this strategy for good?" }),
          h("button", { class: "btn sm danger solid", disabled: state.busy.has(busyKey("end")), onclick: () => strategyAction(s, "end"), text: "Yes, end it" }),
          h("button", { class: "btn sm ghost", onclick: () => ((state.confirmEnd = null), renderPanel()), text: "Cancel" }),
        )
      : null,
    positionView(d.position),
    Array.isArray(d.rules) && d.rules.length
      ? h(
          "details",
          {
            class: "rules",
            open: state.open.has(s.id),
            ontoggle: (e) => (e.target.open ? state.open.add(s.id) : state.open.delete(s.id)),
          },
          h("summary", { text: `Rules (${d.rules.length})` }),
          h("ul", { class: "rule-lines" }, d.rules.map((l) => h("li", { text: l }))),
        )
      : null,
    tradesView(d.trades),
  );
}

function pausedText(reason) {
  const r = String(reason);
  return /^paused\b/i.test(r) ? r.charAt(0).toUpperCase() + r.slice(1) + (/[.!]$/.test(r) ? "" : ".") : `Paused: ${r}`;
}

function positionView(p) {
  if (!p || typeof p !== "object") return h("div", { class: "no-pos", text: "No open position. Waiting for the entry signal." });
  const side = sideOf(pick(p, "side", "direction"));
  const cells = [];
  const cell = (k, v, c = "") => cells.push(h("div", null, h("div", { class: "k", text: k }), h("div", { class: `v ${c}`, text: v })));
  if (side) cell("Side", side === "long" ? "Long" : "Short", side);
  const lev = num(pick(p, "leverage"));
  if (lev != null) cell("Leverage", `${lev}x`);
  const entry = pick(p, "entryPrice", "entry", "price");
  if (entry != null) cell("Entry", price(entry));
  const mark = pick(p, "markPrice", "lastPrice", "mark");
  if (mark != null) cell("Now", price(mark));
  const size = pick(p, "notionalUsd", "sizeUsd", "size");
  if (size != null) cell("Size", usd(size));
  const coll = pick(p, "collateralUsd", "collateral");
  if (coll != null) cell("Collateral", usd(coll));
  const pnl = pick(p, "pnlUsd", "unrealizedPnlUsd", "upnlUsd");
  if (pnl != null) cell("P&L", usd(pnl, true), pnlClass(pnl));
  const stop = pick(p, "stopPrice", "stopLossPrice");
  if (stop != null) cell("Stop", price(stop));
  const liq = pick(p, "liquidationPrice", "liqPrice");
  if (liq != null) cell("Liquidation", price(liq));
  const opened = num(pick(p, "openedAt", "at"));
  if (opened != null) cell("Opened", ago(opened));
  if (!cells.length) return h("div", { class: "no-pos", text: "Position open." });
  return h("div", { class: "pos" }, cells);
}

function tradesView(trades) {
  if (!Array.isArray(trades) || !trades.length) return null;
  const rows = trades.slice(0, TRADES_SHOWN).map((t) => {
    const side = sideOf(t.side);
    return h(
      "tr",
      null,
      h("td", { class: "faint", title: new Date(t.at).toLocaleString(), text: clock(t.at) }),
      h("td", { text: t.action === "partial" ? "Partial close" : t.action === "open" ? "Open" : t.action === "close" ? "Close" : String(t.action || "") }),
      h("td", { class: side || "", text: side ? (side === "long" ? "Long" : "Short") : "—" }),
      h("td", { text: price(t.price) }),
      h("td", { text: usd(t.notionalUsd) }),
      h("td", { class: t.action === "open" ? "faint" : pnlClass(t.pnlUsd), text: t.action === "open" ? "—" : usd(t.pnlUsd, true) }),
      h("td", { class: "faint", text: usd(t.feeUsd) }),
      h("td", { class: "reason", text: t.reason || "" }),
      h("td", null, t.tx ? h("a", { href: explorer("tx", t.tx), target: "_blank", rel: "noopener noreferrer", text: "View" }) : h("span", { class: "faint", text: t.mode === "paper" ? "practice" : "—" })),
    );
  });
  return h(
    "div",
    { class: "table-wrap" },
    h(
      "table",
      { class: "trades" },
      h("thead", null, h("tr", null, ["Time", "Trade", "Side", "Price", "Size", "P&L", "Fee", "Why", "Tx"].map((x) => h("th", { text: x })))),
      h("tbody", null, rows),
    ),
  );
}

async function strategyAction(s, action) {
  const key = `${action}:${s.id}`;
  if (state.busy.has(key)) return;
  state.busy.add(key);
  renderPanel();
  try {
    const r = await api(`/v1/strategies/${encodeURIComponent(s.id)}/${action}`, { method: "POST" });
    if (action === "end") state.confirmEnd = null;
    toast(action === "end" ? (r && r.message) || "Strategy ended." : action === "pause" ? "Paused. Exits keep running." : "Running.");
    await loadDetail(s.id).catch(() => null);
    await tick(true);
  } catch (e) {
    toast(errText(e), "err");
  } finally {
    state.busy.delete(key);
    renderPanel();
  }
}

// ── Approvals ──
function approvalsPanel() {
  const all = (state.me && state.me.requests) || [];
  const pending = all.filter((r) => r.status === "pending");
  const inProgress = all.filter((r) => r.status !== "pending" && state.approving[r.strategyId]);
  const past = all.filter((r) => r.status !== "pending" && !state.approving[r.strategyId]);
  return h(
    "div",
    null,
    h("div", { class: "col-title" }, h("h2", { text: "Real-money requests" })),
    pending.length || inProgress.length
      ? [...pending, ...inProgress].map(requestCard)
      : h(
          "div",
          { class: "empty" },
          h("strong", { text: "Nothing to approve" }),
          "When your AI tool asks to trade real money, the request shows up here with the exact rules and limits.",
        ),
    past.length
      ? h(
          "div",
          { class: "card" },
          h("h3", { text: "Earlier requests" }),
          past.map((r) =>
            h(
              "div",
              { class: "conn-row" },
              h("div", null, h("div", { class: "name", text: r.name }), h("div", { class: "sub", text: `Asked by ${r.requestedBy} · ${ago(r.requestedAt)}` })),
              h("span", { class: `pill ${r.status === "approved" ? "live" : ""}`, text: r.status === "approved" ? "Approved" : r.status === "rejected" ? "Rejected" : "Out of date" }),
            ),
          ),
        )
      : null,
  );
}

function requestCard(r) {
  const c = r.caps || {};
  const ap = state.approving[r.strategyId];
  const working = ap && (ap.phase === "building" || ap.phase === "wallet" || ap.phase === "confirming");
  const cap = (k, v) => h("div", { class: "cap" }, h("div", { class: "k", text: k }), h("div", { class: "v", text: v }));
  return h(
    "article",
    { class: "card" },
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        null,
        h("h3", { text: `${r.name} wants to trade real money` }),
        h("div", { class: "card-sub" }, h("span", { class: "muted", text: `Asked by ${r.requestedBy || "an AI tool"} · ${ago(r.requestedAt)}` })),
      ),
    ),
    h("div", { class: "label", text: "Exactly what it will do:" }),
    h("ul", { class: "rule-lines" }, (r.rules || []).map((l) => h("li", { text: l }))),
    h(
      "div",
      { class: "caps" },
      cap("Per trade", usd(c.perTradeUsd)),
      cap("Per day", usd(c.perDayUsd)),
      cap("Max leverage", num(c.maxLeverage) != null ? `${c.maxLeverage}x` : "—"),
      cap("Total budget", usd(c.budgetUsd)),
      cap("Expires after", num(c.days) != null ? `${c.days} day${c.days === 1 ? "" : "s"}` : "—"),
    ),
    r.current === false
      ? h("div", { class: "warn", text: "The rules changed after this request. Ask your AI tool to request again, then review the new rules here." })
      : ap && ap.phase === "done"
        ? h("div", { class: "progress up", text: "Approved. Live trading is on." })
        : [
            h(
              "div",
              { class: "actions" },
              h("button", { class: "btn primary", disabled: working, onclick: () => approve(r), text: "Approve and sign limits" }),
              h("button", { class: "btn ghost", disabled: working, onclick: () => reject(r), text: "Reject" }),
            ),
            ap ? progressView(ap) : null,
            h("p", {
              class: "note",
              text: "You sign these limits in your wallet. The Solana program checks them on every trade: the agent can't go past them, and profits and returns only go back to your wallet. You can pause it here any time.",
            }),
          ],
  );
}
function progressView(ap) {
  const link = ap.signature ? h("a", { href: explorer("tx", ap.signature), target: "_blank", rel: "noopener noreferrer", text: " View transaction" }) : null;
  if (ap.phase === "error") return h("div", { class: "progress down" }, ap.text, link);
  return h("div", { class: "progress" }, h("span", { class: "spin" }), ap.text, link);
}

async function approve(r) {
  const id = r.strategyId;
  const set = (phase, text, extra = {}) => {
    state.approving[id] = { ...(state.approving[id] || {}), phase, text, ...extra };
    if (state.tab === "approvals") renderPanel();
  };
  try {
    set("building", "Preparing the limits for your wallet…", { signature: null });
    const wallet = await walletForSession();
    const { transaction } = await api(`/v1/requests/${encodeURIComponent(id)}/approve-tx`, { method: "POST" });
    const bytes = fromB64(transaction);
    set("wallet", "Check your wallet and approve…");
    if (wallet.canSend) {
      const signature = await wallet.signAndSend(bytes);
      set("confirming", "Sent. Waiting for the network to confirm…", { signature });
    } else if (wallet.canSign) {
      const signed = await wallet.sign(bytes);
      const out = await api(`/v1/requests/${encodeURIComponent(id)}/submit`, { method: "POST", body: { transaction: toB64(signed) } }).catch((e) => {
        if (e.status === 404) throw new ApiError("Your wallet can sign but can't send this from here. Use an up-to-date Phantom, Solflare or Backpack.", 0);
        throw e;
      });
      set("confirming", "Sent. Waiting for the network to confirm…", { signature: (out && out.signature) || null });
    } else {
      throw new ApiError("This wallet can sign you in but can't approve on-chain limits from this page. Use an up-to-date Phantom, Solflare or Backpack.", 0);
    }
    const until = Date.now() + CONFIRM_FOR_MS;
    let last = "";
    while (Date.now() < until) {
      await new Promise((res) => setTimeout(res, CONFIRM_EVERY_MS));
      try {
        await api(`/v1/requests/${encodeURIComponent(id)}/confirm`, { method: "POST" });
        set("done", "Approved. Live trading is on.");
        toast("Approved. Live trading is on.");
        await tick(true);
        return;
      } catch (e) {
        if (e.status === 401) return;
        last = errText(e);
        if (e.status && e.status !== 400 && e.status !== 429) break;
      }
    }
    set("error", last || "The network didn't confirm in time. Check the transaction, then try again.");
  } catch (e) {
    set("error", errText(e));
  }
}
async function reject(r) {
  try {
    await api(`/v1/requests/${encodeURIComponent(r.strategyId)}/reject`, { method: "POST" });
    delete state.approving[r.strategyId];
    toast("Rejected. Nothing changes.");
    await tick(true);
  } catch (e) {
    toast(errText(e), "err");
  }
}

// ── Connect AI ──
const SCOPES = [
  ["read", "See my strategies and results", true],
  ["build", "Build and test strategies", false],
  ["paper", "Run practice trading", false],
  ["request_live", "Ask me for real money", false],
];
async function loadConnections() {
  try {
    const r = await api("/v1/connections");
    state.connections = r.connections || [];
  } catch (e) {
    state.connections = state.connections || [];
    toast(errText(e), "err");
  }
  if (state.tab === "connect") renderPanel();
}
function connectPanel() {
  const nameInput = h("input", { type: "text", placeholder: "Name it, e.g. Claude", maxlength: "40", "aria-label": "Connection name" });
  const boxes = SCOPES.map(([id, label, locked]) => {
    const box = h("input", { type: "checkbox", checked: true, disabled: locked, "data-scope": id });
    return { id, box, el: h("label", null, box, label) };
  });
  const create = async (btn) => {
    btn.disabled = true;
    try {
      const scopes = boxes.filter((b) => b.box.checked).map((b) => b.id);
      const r = await api("/v1/connections", { method: "POST", body: { name: nameInput.value.trim() || "AI tool", scopes } });
      state.reveal = { key: r.key, link: r.link, name: (r.connection && r.connection.name) || "AI tool" };
      await loadConnections();
    } catch (e) {
      toast(errText(e), "err");
    } finally {
      btn.disabled = false;
      renderPanel();
    }
  };
  const createBtn = h("button", { class: "btn primary", text: "Create key" });
  createBtn.addEventListener("click", () => create(createBtn));
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") create(createBtn);
  });

  return h(
    "div",
    null,
    state.reveal ? revealCard(state.reveal) : null,
    h(
      "div",
      { class: "card" },
      h("h3", { text: "Connect an AI tool" }),
      h("p", {
        class: "explain",
        text: "Claude, ChatGPT, Cursor or any tool that speaks MCP. Each tool gets its own key, and every action it takes is labelled with its name. Revoke a key here any time.",
      }),
      h("div", { class: "scopes" }, boxes.map((b) => b.el)),
      h("div", { class: "form-row" }, nameInput, createBtn),
      h("p", { class: "note", text: "An AI tool can never start real-money trading on its own: it can only ask, and you approve here by signing limits in your wallet." }),
    ),
    h(
      "div",
      { class: "card" },
      h("h3", { text: "Connected tools" }),
      state.connections == null
        ? h("p", { class: "muted", text: "Loading…" })
        : state.connections.length
          ? state.connections.map(connectionRow)
          : h("p", { class: "muted", text: "None yet." }),
    ),
  );
}
function revealCard(rv) {
  const origin = location.origin;
  const secret = (label, value, what) =>
    h("div", null, h("div", { class: "label", text: label }), h("div", { class: "secret" }, h("code", { text: value }), h("button", { class: "btn sm", onclick: () => copy(value, what), text: "Copy" })));
  const step = (title, ...body) => h("div", { class: "step" }, h("h4", { text: title }), h("p", null, body));
  return h(
    "div",
    { class: "card reveal" },
    h("h3", { text: `Your key for ${rv.name}` }),
    h("p", { class: "explain", text: "Copy it now. It won't be shown again. Anyone with this link or key can use your agents, so keep it private." }),
    secret("Link (for tools that take a link)", rv.link, "Link"),
    secret("Key (for tools that take a header)", rv.key, "Key"),
    h(
      "div",
      { class: "steps" },
      step("Claude", "Settings → Connectors → Add custom connector → paste the link."),
      step("Claude Code", "Run: ", h("code", { text: `claude mcp add --transport http arqen ${rv.link}` })),
      step("ChatGPT", "Turn on developer mode, add a connector and paste the link."),
      step("Cursor and others", "MCP server URL: ", h("code", { text: `${origin}/mcp` }), " with the header ", h("code", { text: "Authorization: Bearer <your key>" }), "."),
    ),
    h("div", { class: "modal-foot" }, h("button", { class: "btn ghost sm", onclick: () => ((state.reveal = null), renderPanel()), text: "I've saved it, hide it" })),
  );
}
function connectionRow(c) {
  const confirming = state.confirmRevoke === c.id;
  const labels = { read: "read", build: "build", paper: "practice", request_live: "ask for real money" };
  return h(
    "div",
    { class: "conn-row" },
    h(
      "div",
      null,
      h("div", { class: "name", text: c.name }),
      h("div", {
        class: "sub",
        text: `Added ${ago(c.createdAt)} · ${c.lastUsedAt ? `last used ${ago(c.lastUsedAt)}` : "not used yet"} · can ${(c.scopes || []).map((s) => labels[s] || s).join(", ")}`,
      }),
    ),
    confirming
      ? h(
          "div",
          { class: "actions" },
          h("button", { class: "btn sm danger solid", onclick: () => revoke(c), text: "Yes, revoke" }),
          h("button", { class: "btn sm ghost", onclick: () => ((state.confirmRevoke = null), renderPanel()), text: "Cancel" }),
        )
      : h("button", { class: "btn sm danger", onclick: () => ((state.confirmRevoke = c.id), renderPanel()), text: "Revoke" }),
  );
}
async function revoke(c) {
  try {
    await api(`/v1/connections/${encodeURIComponent(c.id)}`, { method: "DELETE" });
    state.confirmRevoke = null;
    toast(`${c.name} can no longer use your agents.`);
    await loadConnections();
  } catch (e) {
    toast(errText(e), "err");
  }
}

// ── Your agent ──
function agentPanel() {
  const me = state.me || {};
  const chain = (me.overview && me.overview.wallet) || null;
  const grant = chain && typeof chain === "object" ? chain.grant : null;
  const addrRow = (k, a, hint) => [
    h("div", { class: "k", text: k }),
    h(
      "div",
      { class: "v" },
      h("span", { class: "mono", text: a || "—" }),
      a ? [" ", h("a", { href: explorer("address", a), target: "_blank", rel: "noopener noreferrer", text: "View" }), " · ", h("a", { href: "#", onclick: (e) => (e.preventDefault(), copy(a, k)), text: "Copy" })] : null,
      hint ? h("div", { class: "faint", text: hint }) : null,
    ),
  ];
  return h(
    "div",
    null,
    h(
      "div",
      { class: "card" },
      h("h3", { text: "Your wallet and your agent" }),
      h("div", { class: "kv" }, addrRow("Your wallet", me.wallet || state.session.wallet, "Holds your money. Only you can move it."), addrRow("Agent key", me.agent, "Trades for you, holds no money, limited by what you sign on chain.")),
    ),
    h(
      "div",
      { class: "card" },
      h("h3", { text: "On-chain permission" }),
      grant && typeof grant === "object"
        ? h("div", { class: "kv" }, Object.entries(grant).flatMap(([k, v]) => [h("div", { class: "k", text: humanKey(k) }), h("div", { class: "v", text: fmtValue(k, v) })]))
        : h("p", { class: "explain", text: "None yet, so your agent can only practice. When you approve a real-money request, the limits you sign show up here." }),
      chain && typeof chain === "object"
        ? h(
            "div",
            { class: "kv" },
            Object.entries(chain)
              .filter(([k, v]) => k !== "grant" && (typeof v === "number" || typeof v === "string" || typeof v === "boolean"))
              .flatMap(([k, v]) => [h("div", { class: "k", text: humanKey(k) }), h("div", { class: "v", text: fmtValue(k, v) })]),
          )
        : null,
    ),
  );
}
function fmtValue(k, v) {
  if (v == null) return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") {
    if (/usd/i.test(k)) return usd(v);
    if (/(At|_at)$/.test(k) && (v === 0 || v > 1e9)) return v === 0 ? "Never" : new Date(v > 1e12 ? v : v * 1000).toLocaleString();
    if (/leverage/i.test(k)) return `${v}x`;
    return v.toLocaleString("en-US");
  }
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return "—";
  }
}

// ── start ──
restoreSession();
render();
if (state.session) void tick(true);
