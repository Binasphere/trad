import express from "express";
import { installLogBuffer, recentLogs } from "./logs.js";
import { randomBytes } from "node:crypto";
import { supabaseAdmin, isDbConfigured } from "./supabase.js";
import { fetchNews, isNewsConfigured, NEWS_CATEGORIES, newsStatus } from "./news.js";
import {
  brandForSite,
  composeSms,
  isSmsConfigured,
  isSmsSandbox,
  sendSms,
  smsAccountBalance,
  smsDeposit,
  smsWithdrawal,
} from "./sms.js";
import {
  ADMIN_ROLES,
  adminFromToken,
  bearerToken,
  isAdminEnabled,
  isBootstrapPasscodeSet,
  issueAdminToken,
  issueBootstrapToken,
  normaliseUsername,
  roleCan,
  validateAdmin,
  validatePassword,
  verifyBootstrapToken,
  verifyPasscode,
} from "./admin.js";
import { identityEmail, normalisePhone, validateRegistration } from "./phone.js";
import { credGroup, isSiteId, listSites, resolveSite } from "./sites.js";
import {
  areHostsEnabled,
  hashPassword,
  hostFromToken,
  issueHostToken,
  validateHost,
  verifyPassword,
} from "./hosts.js";
import {
  demoReference,
  InsufficientDemoFunds,
  linkDemoWallet,
  localPhone,
  moveDemoFunds,
  NoDemoWallet,
  readAmountMinor,
  readDemoWallet,
  requireHandset,
  requireVipCaller,
  resetDemoWallet,
  splitName,
} from "./mpesa.js";
import {
  callbackSucceeded,
  isPayHeroConfigured,
  signCallback,
  stkPush,
  verifyCallback,
  payHeroStatus,
} from "./payhero.js";

/**
 * Venti payments backend.
 *
 * The two money-moving HTTP endpoints from the main app, extracted so they can
 * live on a small always-public host (Render) while the app itself is served
 * from anywhere — including a laptop. Everything else (accounts, balances,
 * withdrawals, the admin panel) still lives in Supabase and the main app; this
 * service only initiates deposits and receives PayHero's verdict on them.
 *
 * The routes keep their original paths, so the frontend switches over by
 * changing nothing but the origin it fetches:
 *
 *   POST /api/auth/register              — create an account, pre-confirmed
 *   POST /api/auth/link-phone            — a Google account claims its number
 *   POST /api/support/tickets            — raise a support ticket
 *   POST /api/payments/deposit           — signed-in customer raises an STK push
 *   POST /api/payments/payhero/callback  — PayHero reports the M-Pesa result
 *   GET/POST/DELETE /api/admin/session   — the admin console's door
 *   GET  /api/admin/users                — every profile, newest first
 *   PATCH /api/admin/users/:id           — change a user's live tier
 *   POST /api/admin/users/:id/password   — issue a temporary password
 *   GET/PATCH /api/admin/tickets[/:id]   — the support queue
 *   GET/PATCH /api/admin/verifications   — ID + proof-of-address review
 *   GET/POST /api/admin/chats[/:userId]  — live chat threads and replies
 *   GET  /api/admin/system[/logs]        — service health, recent logs
 *   POST /api/admin/system/sms-test      — preview or send a VIP text
 *   GET  /api/admin/withdrawals          — the payout queue
 *   PATCH /api/admin/withdrawals/:id     — decide a pending request
 *   GET  /api/admin/sessions             — every promo broadcast, scored
 *   PATCH /api/admin/sessions/:id        — force-end a live broadcast
 *   PATCH /api/admin/hosts/:id           — suspend or reinstate a host
 *   POST /api/sessions/register|login    — the promo host's own door
 *   GET  /api/sessions/me                — host, live broadcast, history
 *   POST /api/sessions/start|end         — open and close a broadcast
 *   GET  /api/news                       — market news (Finnhub), cached
 *   GET  /health                         — Render's health check; also shows
 *                                          which secrets are still missing
 */

// Keep the recent log lines for the console's System page.
installLogBuffer();

const app = express();
app.disable("x-powered-by");

// Bodies are read as raw text and parsed per-route: the PayHero callback must
// tolerate a malformed payload (and still answer 200), which express.json()'s
// hard 400 would not allow.
app.use(express.text({ type: () => true, limit: "100kb" }));

const parseBody = (req) => {
  try {
    return JSON.parse(req.body);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

/**
 * The deposit endpoint is called from the browser on a different origin, so
 * CORS must admit it. `*` is safe here: the endpoint authenticates by Bearer
 * token, not cookies, so no ambient credential can be ridden cross-site. Set
 * `ALLOWED_ORIGINS` (comma-separated) to pin it down once the app's origins
 * are settled.
 */
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin ?? "";
  if (allowedOrigins.includes("*")) {
    res.setHeader("access-control-allow-origin", "*");
  } else if (allowedOrigins.includes(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "origin");
  }
  res.setHeader(
    "access-control-allow-methods",
    "GET, POST, PATCH, DELETE, OPTIONS",
  );
  res.setHeader("access-control-allow-headers", "authorization, content-type");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// ---------------------------------------------------------------------------
// Public origin — what PayHero calls back on
// ---------------------------------------------------------------------------

/**
 * Render exposes the service's public URL as `RENDER_EXTERNAL_URL`, so on
 * Render this needs no configuration at all. `PUBLIC_BASE_URL` overrides for
 * any other host; failing both, the proxy headers of the request decide.
 */
function publicOrigin(req) {
  const configured =
    process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
  if (configured) return configured.replace(/\/$/, "");

  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  const proto = req.headers["x-forwarded-proto"] ?? "https";
  return `${proto}://${host}`;
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get("/health", (_req, res) => {
  res.json({
    ok: isDbConfigured() && (isPayHeroConfigured() || isPayHeroConfigured("SUPER")),
    supabase: isDbConfigured(),
    payhero: isPayHeroConfigured(),
    payheroSuper: isPayHeroConfigured("SUPER"),
    news: isNewsConfigured(),
    sms: isSmsConfigured(),
  });
});

// ---------------------------------------------------------------------------
// GET /api/news?category=crypto — market news, via Finnhub
// ---------------------------------------------------------------------------

app.get("/api/news", async (req, res) => {
  if (!isNewsConfigured()) {
    return res.status(503).json({ error: "News is not configured" });
  }
  const category = NEWS_CATEGORIES.has(req.query.category) ? req.query.category : "crypto";
  try {
    const articles = await fetchNews(category);
    res.setHeader("cache-control", "public, max-age=120");
    return res.json({ articles });
  } catch {
    return res.status(502).json({ error: "News is unavailable right now" });
  }
});

// ---------------------------------------------------------------------------
// POST /api/auth/register — create an account
// ---------------------------------------------------------------------------

/**
 * Sign-in happens in the browser against Supabase directly; only *creation*
 * comes through here, for one reason: the project has email confirmation on,
 * and the identity address derived from a phone number is on a reserved
 * domain that can never receive mail. A browser `signUp` would create an
 * unconfirmed user, mail a link into the void, and strand the customer. The
 * service role creates the user already confirmed.
 *
 * Creating a user is the only thing this route can do. It takes no role, no
 * tier and no balance from the request — a registration endpoint that accepts
 * a `live_tier` is a self-service VIP button.
 *
 * Rate-limited per address: account creation is the one unauthenticated write
 * in the system. In-memory and therefore per-instance — enough for a single
 * Render service.
 */

const REGISTER_WINDOW_MS = 10 * 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 8;
const registerAttempts = new Map();

function registerThrottled(key) {
  const now = Date.now();
  const entry = registerAttempts.get(key);

  if (!entry || entry.resetAt <= now) {
    registerAttempts.set(key, { count: 1, resetAt: now + REGISTER_WINDOW_MS });
    return false;
  }

  entry.count += 1;
  return entry.count > REGISTER_MAX_ATTEMPTS;
}

app.post("/api/auth/register", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Sign-up is unavailable — Supabase is not configured." });
  }

  const client =
    (req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "local";
  if (registerThrottled(client)) {
    return res
      .status(429)
      .json({ error: "Too many sign-up attempts. Try again later." });
  }

  const body = parseBody(req) ?? {};

  // Re-run the same rules the form ran. The client's copy is there to give
  // instant feedback; this one is the one that decides.
  const validated = validateRegistration(
    typeof body.phone === "string" ? body.phone : "",
    typeof body.username === "string" ? body.username : "",
    typeof body.password === "string" ? body.password : "",
  );
  if (!validated.ok) {
    return res.status(400).json({ error: validated.reason });
  }

  const { phone, username, password } = validated.value;

  // Which product this sign-up belongs to, from the origin the browser sent.
  // It decides both the derived identity and the profile's site, and the two
  // must agree — an account addressed as one product and recorded as the other
  // could sign in but would see the wrong platform's everything.
  const site = await resolveSite(req);

  const { error } = await db.auth.admin.createUser({
    email: identityEmail(phone, site),
    password,
    // Pre-confirmed: nothing can be sent to the derived address, so waiting on
    // a confirmation that will never arrive would strand the account.
    email_confirm: true,
    // `handle_new_user` reads these to populate `public.profiles`.
    // `ref` is a referral code; `handle_new_user` resolves it to the referrer
    // and ignores one that matches nobody.
    user_metadata: {
      phone,
      username,
      site,
      ...(typeof body.ref === "string" && /^[A-Za-z0-9]{4,12}$/.test(body.ref)
        ? { ref: body.ref.toUpperCase() }
        : {}),
    },
  });

  if (error) {
    // Supabase reports a duplicate as 422 "already been registered". Say what
    // it means in the app's own terms; anything else is passed through as a
    // server fault rather than as the customer's mistake.
    const duplicate =
      error.status === 422 || /already/i.test(error.message ?? "");

    return res.status(duplicate ? 409 : 500).json({
      error: duplicate
        ? "An account already exists for this number"
        : (error.message ?? "Could not create the account"),
    });
  }

  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// POST /api/auth/link-phone — give a Google account its M-Pesa number
// ---------------------------------------------------------------------------

/**
 * A Google sign-in creates an auth user with no phone, and every part of the
 * product — the login identity, deposits, withdrawals — hangs off one. This
 * route fills it in, exactly once: the profile must have no number yet, and the
 * number must be free on this site (the (site, phone) unique index is the
 * final word). The site comes from the Origin, as on sign-up, so a Google
 * account opened on a secondary domain lands on that domain.
 */
async function signedInUser(req, db) {
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return null;
  return data.user;
}

app.post("/api/auth/link-phone", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) return res.status(503).json({ error: "Supabase is not configured." });

  const user = await signedInUser(req, db);
  if (!user) return res.status(401).json({ error: "Not signed in" });

  const client =
    (req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "local";
  if (registerThrottled(`link:${client}`)) {
    return res.status(429).json({ error: "Too many attempts. Try again later." });
  }

  const body = parseBody(req) ?? {};
  // Same rules as sign-up; the password slot is not used by this route.
  const validated = validateRegistration(
    typeof body.phone === "string" ? body.phone : "",
    typeof body.username === "string" ? body.username : "",
    "link-placeholder-1",
  );
  if (!validated.ok) return res.status(400).json({ error: validated.reason });
  const { phone, username } = validated.value;

  const { data: profile } = await db
    .from("profiles")
    .select("phone")
    .eq("id", user.id)
    .maybeSingle();

  if (!profile) return res.status(404).json({ error: "No profile for this account" });
  if (profile.phone) {
    return res.status(409).json({ error: "This account already has a number" });
  }

  const site = await resolveSite(req);

  // A referral code carried through the Google round trip, if it names
  // someone other than this account.
  let referredBy;
  if (typeof body.ref === "string" && /^[A-Za-z0-9]{4,12}$/.test(body.ref)) {
    const { data: referrer } = await db
      .from("profiles")
      .select("id")
      .eq("referral_code", body.ref.toUpperCase())
      .maybeSingle();
    if (referrer && referrer.id !== user.id) referredBy = referrer.id;
  }

  const { error } = await db
    .from("profiles")
    .update({ phone, username, site, ...(referredBy ? { referred_by: referredBy } : {}) })
    .eq("id", user.id)
    .is("phone", null);

  if (error) {
    const duplicate = error.code === "23505" || /duplicate|unique/i.test(error.message ?? "");
    return res.status(duplicate ? 409 : 500).json({
      error: duplicate
        ? "An account already exists for this number"
        : (error.message ?? "Could not link the number"),
    });
  }

  return res.json({ ok: true, phone });
});

// ---------------------------------------------------------------------------
// POST /api/support/tickets — raise a support ticket
// ---------------------------------------------------------------------------

/**
 * Open to signed-out visitors on purpose: "I forgot my password" is the ticket
 * you cannot raise from inside an account. A bearer token, when present, ties
 * the ticket to the account so the customer can see it on /support; either way
 * it is throttled per client like sign-up.
 */
const TICKET_CATEGORIES = new Set([
  "DEPOSIT",
  "WITHDRAWAL",
  "TRADING",
  "ACCOUNT",
  "PASSWORD",
  "OTHER",
]);

app.post("/api/support/tickets", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) return res.status(503).json({ error: "Support is unavailable right now." });

  const client =
    (req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "local";
  if (registerThrottled(`ticket:${client}`)) {
    return res
      .status(429)
      .json({ error: "Too many tickets from this device. Try again later." });
  }

  const body = parseBody(req) ?? {};
  const user = await signedInUser(req, db);

  const category = String(body.category ?? "");
  const subject = String(body.subject ?? "").trim().slice(0, 120);
  const message = String(body.message ?? "").trim().slice(0, 2000);

  if (!TICKET_CATEGORIES.has(category)) {
    return res.status(400).json({ error: "Choose a topic" });
  }
  if (subject.length < 3) return res.status(400).json({ error: "Add a short subject" });
  if (message.length < 10) {
    return res.status(400).json({ error: "Tell us a little more (at least 10 characters)" });
  }

  // A signed-in ticket is always from the account's own number; a signed-out
  // one gives the number it wants to be contacted on.
  let phone = null;
  let site = null;
  if (user) {
    const { data: profile } = await db
      .from("profiles")
      .select("phone, site")
      .eq("id", user.id)
      .maybeSingle();
    phone = profile?.phone ?? null;
    site = profile?.site ?? null;
  }
  if (!phone) phone = normalisePhone(String(body.phone ?? ""));
  if (!phone) return res.status(400).json({ error: "Enter a valid M-Pesa number" });
  if (!site) site = await resolveSite(req);

  const { data, error } = await db
    .from("support_tickets")
    .insert({
      user_id: user?.id ?? null,
      site,
      phone,
      category,
      subject,
      message,
    })
    .select("id, created_at")
    .single();

  if (error) return res.status(500).json({ error: "Could not send the ticket" });
  return res.json({ ok: true, id: data.id, createdAt: data.created_at });
});

// ---------------------------------------------------------------------------
// POST /api/payments/deposit — raise a real M-Pesa STK push via PayHero
// ---------------------------------------------------------------------------

/**
 * The caller is the signed-in customer; their access token arrives as a Bearer
 * header and is verified against Supabase before anything happens. The push
 * goes to the number stored on the customer's own profile — their saved
 * `deposit_phone` if they set one, else the registered `profiles.phone`. The
 * request body still carries an amount and nothing else: the number is read
 * from the database, never from the request, so a stolen token cannot aim a
 * prompt at an arbitrary handset in one call. Withdrawals never read
 * `deposit_phone`.
 *
 * The flow it starts is settled by the callback below, never by this route:
 * a deposit is credited when M-Pesa says it happened, not when we asked.
 */

const MIN_DEPOSIT_MINOR = 10_000n; // KSh 100, matching the dialog.

app.post("/api/payments/deposit", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Deposits are unavailable — Supabase is not configured." });
  }
  if (!isPayHeroConfigured() && !isPayHeroConfigured("SUPER")) {
    return res.status(503).json({
      error: "Deposits are unavailable — payment provider is not configured.",
    });
  }

  // --- Who is asking -------------------------------------------------------
  const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  if (!token) {
    return res.status(401).json({ error: "Not signed in" });
  }

  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth.user) {
    return res.status(401).json({ error: "Not signed in" });
  }

  // --- How much ------------------------------------------------------------
  let amountMinor;
  try {
    amountMinor = BigInt(String(parseBody(req)?.amountMinor));
  } catch {
    return res.status(400).json({ error: "Malformed request body" });
  }

  if (amountMinor < MIN_DEPOSIT_MINOR) {
    return res.status(400).json({ error: "Minimum deposit is KSh 100" });
  }
  if (amountMinor % 100n !== 0n) {
    // M-Pesa moves whole shillings; a 50-cent remainder could never settle.
    return res.status(400).json({ error: "Deposits must be whole shillings" });
  }

  // --- To which number: the saved deposit number, else the registered one --
  const { data: profile } = await db
    .from("profiles")
    .select("phone, deposit_phone, site")
    .eq("id", auth.user.id)
    .maybeSingle();

  if (!profile?.phone) {
    return res.status(400).json({ error: "No registered number" });
  }
  const phone = profile.deposit_phone || profile.phone;

  // venti/candix collect through their own PayHero account (see sites.js).
  const group = credGroup(profile.site);
  if (!isPayHeroConfigured(group)) {
    return res.status(503).json({
      error: "Deposits are unavailable — payment provider is not configured.",
    });
  }

  // --- Book the pending event, then raise the push -------------------------
  const { data: eventId, error: startError } = await db.rpc("deposit_start", {
    p_user: auth.user.id,
    p_amount: Number(amountMinor),
    p_phone: phone,
  });

  if (startError || typeof eventId !== "string") {
    return res.status(500).json({ error: "Could not start the deposit" });
  }

  const callbackUrl = `${publicOrigin(req)}/api/payments/payhero/callback?id=${eventId}&sig=${signCallback(eventId)}`;

  const push = await stkPush({
    amountKes: Number(amountMinor / 100n),
    phone,
    reference: eventId,
    callbackUrl,
    group,
  });

  if (!push.ok) {
    // The event must not linger as PENDING when no prompt was ever raised.
    await db.rpc("deposit_settle", {
      p_event: eventId,
      p_success: false,
      p_reference: null,
      p_failure: push.error,
    });
    return res.status(502).json({ error: push.error });
  }

  if (push.checkoutId) {
    await db.rpc("deposit_mark_sent", {
      p_event: eventId,
      p_checkout: push.checkoutId,
    });
  }

  return res.json({ id: eventId });
});

// ---------------------------------------------------------------------------
// POST /api/payments/payhero/callback — where a deposit actually settles
// ---------------------------------------------------------------------------

/**
 * PayHero calls this with the M-Pesa result. Three properties keep an
 * unauthenticated webhook from being a money printer:
 *
 *   - The URL carries an HMAC of the event id (`sig`), minted when the push
 *     was raised. A customer who knows their own pending event id still cannot
 *     forge a confirmation, because they cannot sign it.
 *   - The amount credited is the amount recorded at initiation. Nothing in
 *     this payload can change what a deposit is worth.
 *   - `deposit_settle` is idempotent: a retried or duplicated webhook finds
 *     the event already settled and does nothing.
 *
 * Always answers 200 with a body PayHero can log; a webhook that 500s gets
 * retried into the same idempotent function anyway.
 */
app.post("/api/payments/payhero/callback", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) {
    return res.json({ ok: false, error: "unconfigured" });
  }

  const id = typeof req.query.id === "string" ? req.query.id : "";
  const sig = typeof req.query.sig === "string" ? req.query.sig : "";

  if (!id || !sig || !verifyCallback(id, sig)) {
    return res.json({ ok: false, error: "bad signature" });
  }

  const payload = parseBody(req) ?? {};
  const inner = payload.response ?? {};

  // The signed id in the URL is authoritative; a payload naming a different
  // event is a mismatch we refuse rather than reconcile.
  if (inner.ExternalReference && inner.ExternalReference !== id) {
    return res.json({ ok: false, error: "reference mismatch" });
  }

  const success = callbackSucceeded(payload);

  await db.rpc("deposit_settle", {
    p_event: id,
    p_success: success,
    p_reference: inner.MpesaReceiptNumber ?? null,
    p_failure: success ? null : (inner.ResultDesc ?? "Payment failed"),
  });

  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Admin console API
// ---------------------------------------------------------------------------

/**
 * The one gate every privileged route passes through. Returns the
 * service-role client, or answers the request itself and returns null.
 * Having a single function that decides "may this request touch other
 * people's data" is what keeps the check from being forgotten on the third
 * route someone adds — a forgotten guard here is a full database leak.
 *
 * It is now async, because authority is read from the database rather than
 * taken from the token. That costs one query per privileged request and buys
 * the thing a token cannot give: revocation that takes effect immediately.
 * Suspend an admin and their next request fails, rather than their next request
 * in up to eight hours.
 *
 * The authenticated admin is attached to `req.admin` instead of being returned,
 * so the seven existing call sites keep their shape — `const db = await
 * adminGuard(...)` — and only the routes that actually care who is calling have
 * to look.
 */
async function adminGuard(req, res) {
  if (!isAdminEnabled()) {
    res
      .status(503)
      .json({ error: "Admin console is disabled. Set AUTH_SECRET." });
    return null;
  }

  // Token before database, deliberately. Verifying it needs no I/O — it is
  // pure HMAC — and checking it first means an unauthenticated caller learns
  // only "not signed in", never which of the service's dependencies are
  // configured. Reversing these two turns the guard into a config probe.
  const claim = adminFromToken(bearerToken(req));
  if (!claim) {
    res.status(401).json({ error: "Not signed in" });
    return null;
  }

  const db = supabaseAdmin();
  if (!db) {
    res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
    return null;
  }

  const { data, error } = await db
    .from("admin_users")
    .select("*")
    .eq("id", claim.id)
    .maybeSingle();

  if (error) {
    res.status(500).json({ error: error.message });
    return null;
  }

  // Deleted, suspended, or holding a token minted before the password last
  // changed. All three are "this session is over", and all three deliberately
  // return the same 401: telling a caller *which* one is telling them whether
  // the account exists.
  if (
    !data ||
    data.status !== "ACTIVE" ||
    new Date(data.password_changed_at).getTime() > claim.issuedAt
  ) {
    res.status(401).json({ error: "Not signed in" });
    return null;
  }

  req.admin = data;
  return db;
}

/**
 * The second gate, for routes a role may not reach.
 *
 * Always called *after* `adminGuard` has populated `req.admin` — it deliberately
 * does not re-authenticate, because a second implementation of "who is this" is
 * a second chance to get it wrong.
 *
 * Capabilities rather than role comparisons at each site: `roleCan(role,
 * "finance")` survives a fourth role being added, where `role !== "ADMIN"`
 * quietly starts meaning the wrong thing.
 */
function requireCapability(req, res, capability) {
  if (!roleCan(req.admin?.role, capability)) {
    res.status(403).json({ error: "Your role does not allow that" });
    return false;
  }
  return true;
}

/** Shorthand for the routes that manage the console's own accounts. */
function requireSuper(req, res) {
  return requireCapability(req, res, "admins");
}

// --- Domain scope -------------------------------------------------------------

/*
 * Which domains an admin may see and touch.
 *
 * `admin_users.sites` (see supabase/admin-scope.sql) is a list of site ids. A
 * super admin always has every domain. For anyone else, a list restricts them to
 * those sites; NULL (the column default, and what every existing admin has until
 * a super admin sets it) means no restriction, so deploying this changes nothing
 * until accounts are scoped. An empty list means no domains at all.
 */
function adminScope(req) {
  const admin = req.admin;
  if (!admin || admin.role === "SUPER_ADMIN") return null;
  return Array.isArray(admin.sites) ? admin.sites : null;
}

/** The site ids a list route should filter on: null = no filter. */
function scopedSites(req, requested) {
  const scope = adminScope(req);
  if (!scope) return requested ? [requested] : null;
  if (requested) return scope.includes(requested) ? [requested] : [];
  return scope;
}

function applySites(select, list, column = "site") {
  if (list === null) return select;
  if (list.length === 0) return select.in(column, ["__none__"]);
  if (list.length === 1) return select.eq(column, list[0]);
  return select.in(column, list);
}

function siteAllowed(req, site) {
  const scope = adminScope(req);
  return !scope || (site != null && scope.includes(site));
}

/** For per-user routes: 404s (not 403s) a user outside the admin's domains. */
async function userAllowed(db, req, res, userId) {
  const scope = adminScope(req);
  if (!scope) return true;
  const { data } = await db.from("profiles").select("site").eq("id", userId).maybeSingle();
  if (data && scope.includes(data.site)) return true;
  res.status(404).json({ error: "No such user" });
  return false;
}

/** For session routes: the host's domain must be one this admin covers. */
async function hostAllowed(db, req, res, hostId) {
  const scope = adminScope(req);
  if (!scope) return true;
  const { data } = await db.from("promo_hosts").select("site").eq("id", hostId).maybeSingle();
  if (data && scope.includes(data.site)) return true;
  res.status(404).json({ error: "No such host." });
  return false;
}

/** Platform-wide pages (service health, logs) are not for a scoped admin. */
function requireUnscoped(req, res) {
  if (adminScope(req)) {
    res.status(403).json({ error: "Not available to a domain-scoped admin" });
    return false;
  }
  return true;
}

/** `sites` from a request body: an array of known site ids, or an error. */
async function parseSites(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, reason: "Choose at least one domain" };
  }
  const ids = [...new Set(value.map(String))];
  for (const id of ids) {
    if (!(await isSiteId(id))) return { ok: false, reason: `Unknown domain: ${id}` };
  }
  return { ok: true, value: ids };
}

/**
 * Whether the console has an active super admin yet.
 *
 * The answer decides whether the bootstrap door is open, so it is asked on
 * every sign-in attempt rather than cached: a cached "no" that outlives the
 * first super admin's creation is a passcode that still works after it should
 * have stopped.
 */
async function hasSuperAdmin(db) {
  const { data, error } = await db
    .from("admin_users")
    .select("id")
    .eq("role", "SUPER_ADMIN")
    .eq("status", "ACTIVE")
    .limit(1);

  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

/** The console's shape for an admin row. Never carries the digest. */
function toAdminRow(row) {
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name ?? row.fullName ?? "",
    role: row.role,
    status: row.status,
    createdAt: row.created_at ?? null,
    lastLoginAt: row.last_login_at ?? null,
    createdByName: row.created_by_name ?? null,
    sites: Array.isArray(row.sites) ? row.sites : null,
  };
}

/**
 * Passcode-attempt throttle. A shared passcode with unlimited attempts is a
 * passcode with a few hours of life. In-memory, per-instance — enough against
 * a single Render service.
 */
const ADMIN_WINDOW_MS = 15 * 60 * 1000;
const ADMIN_MAX_ATTEMPTS = 10;
const adminAttempts = new Map();

function adminThrottled(key) {
  const now = Date.now();
  const entry = adminAttempts.get(key);

  if (!entry || entry.resetAt <= now) {
    adminAttempts.set(key, { count: 1, resetAt: now + ADMIN_WINDOW_MS });
    return false;
  }

  entry.count += 1;
  return entry.count > ADMIN_MAX_ATTEMPTS;
}

// The console probes this on load to decide what to render: the setup notice,
// the bootstrap form, the sign-in form, or the console itself.
app.get("/api/admin/session", async (req, res) => {
  const enabled = isAdminEnabled();
  const db = supabaseAdmin();

  let needsBootstrap = false;
  if (db) {
    try {
      needsBootstrap = !(await hasSuperAdmin(db));
    } catch {
      // A database that cannot answer is reported as "not bootstrapped" only
      // if it is also unconfigured; here it is reachable-but-erroring, and
      // claiming the console needs setting up would invite someone to create a
      // second super admin over a transient fault.
      needsBootstrap = false;
    }
  }

  const claim = adminFromToken(bearerToken(req));
  let me = null;
  if (claim && db) {
    const { data } = await db
      .from("admin_users")
      .select("id, username, full_name, role, status, password_changed_at")
      .eq("id", claim.id)
      .maybeSingle();
    if (
      data &&
      data.status === "ACTIVE" &&
      new Date(data.password_changed_at).getTime() <= claim.issuedAt
    ) {
      me = toAdminRow(data);
    }
  }

  res.json({
    enabled,
    db: isDbConfigured(),
    signedIn: Boolean(me),
    admin: me,
    // Only advertise the bootstrap door when it can actually be opened.
    needsBootstrap: needsBootstrap && isBootstrapPasscodeSet(),
    // A console with no super admin and no passcode cannot be set up at all,
    // and saying so is more use than a sign-in form nobody can satisfy.
    bootstrapBlocked: needsBootstrap && !isBootstrapPasscodeSet(),
  });
});

// Username and password in, signed token out. The token is the console's to
// hold — there is no cookie, because the console and this API live on
// different origins and a strict cookie would never be sent (see admin.js).
app.post("/api/admin/session", async (req, res) => {
  if (!isAdminEnabled()) {
    return res
      .status(503)
      .json({ error: "Admin console is disabled. Set AUTH_SECRET." });
  }

  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
  }

  const client =
    (req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "local";
  if (adminThrottled(client)) {
    return res
      .status(429)
      .json({ error: "Too many attempts. Try again later." });
  }

  const body = parseBody(req) ?? {};
  const username = normaliseUsername(body.username);
  const password = String(body.password ?? "");

  if (!username || !password) {
    return res.status(400).json({ error: "Enter your username and password" });
  }

  const { data, error } = await db
    .from("admin_users")
    .select("id, username, full_name, role, status, password_hash")
    .eq("username", username)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });

  // One message for "no such admin", "wrong password" and "suspended". Which
  // of the three it was is exactly what an attacker is trying to learn, and a
  // suspended admin learning they are suspended from the login form is not
  // worth telling them.
  const denied = () => res.status(401).json({ error: "Incorrect username or password" });

  if (!data || data.status !== "ACTIVE") {
    // Still spend the time hashing when there is no row, so the absence of an
    // account is not detectable from how fast the rejection comes back.
    if (!data) verifyPassword(password, "scrypt$00$00");
    return denied();
  }

  if (!verifyPassword(password, data.password_hash)) return denied();

  // Best-effort: a failed stamp must not fail the sign-in.
  await db
    .from("admin_users")
    .update({ last_login_at: new Date().toISOString() })
    .eq("id", data.id);

  return res.json({
    ok: true,
    token: issueAdminToken(data.id),
    admin: toAdminRow(data),
  });
});

// --- POST /api/admin/bootstrap — the passcode's one remaining job -----------

/*
 * Exchanges ADMIN_PASSCODE for a short-lived token that can do exactly one
 * thing: create the first super admin. Both halves are checked against the
 * live state of the table rather than a flag, so the door closes the instant
 * the account exists — including for a bootstrap token minted seconds earlier
 * and still inside its fifteen minutes.
 */
app.post("/api/admin/bootstrap", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
  }
  if (!isBootstrapPasscodeSet()) {
    return res
      .status(503)
      .json({ error: "No bootstrap passcode is set. See supabase/admins.sql." });
  }

  const client =
    (req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim() ||
    req.socket.remoteAddress ||
    "local";
  if (adminThrottled(client)) {
    return res.status(429).json({ error: "Too many attempts. Try again later." });
  }

  let occupied;
  try {
    occupied = await hasSuperAdmin(db);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
  if (occupied) {
    return res
      .status(409)
      .json({ error: "This console already has a super admin. Sign in instead." });
  }

  const body = parseBody(req) ?? {};

  // Step one: passcode in, bootstrap token out.
  if (!body.token) {
    if (!verifyPasscode(String(body.passcode ?? ""))) {
      return res.status(401).json({ error: "Incorrect passcode" });
    }
    return res.json({ ok: true, token: issueBootstrapToken() });
  }

  // Step two: bootstrap token plus the account details.
  if (!verifyBootstrapToken(String(body.token))) {
    return res.status(401).json({ error: "That setup session has expired. Start again." });
  }

  const check = validateAdmin(body.username, body.fullName, body.password);
  if (!check.ok) return res.status(400).json({ error: check.reason });

  const { username, fullName, password } = check.value;

  const { data, error } = await db
    .from("admin_users")
    .insert({
      username,
      full_name: fullName,
      password_hash: hashPassword(password),
      role: "SUPER_ADMIN",
    })
    .select("id, username, full_name, role, status, created_at, last_login_at")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "That username is taken" });
    }
    return res.status(500).json({ error: error.message });
  }

  return res.json({
    ok: true,
    token: issueAdminToken(data.id),
    admin: toAdminRow(data),
  });
});

// Sessions are stateless — sign-out is the client forgetting the token. The
// endpoint exists so the console's sign-out has something honest to call.
app.delete("/api/admin/session", (_req, res) => {
  res.json({ ok: true });
});

// --- GET /api/admin/sites — every domain, and what each one has done --------

/*
 * The Domains view. One row per site, always — a product that took nothing is a
 * zero worth showing, where a product missing from the list reads as a fault.
 *
 * The money columns are stripped for a role without the finance capability, in
 * the same way and for the same reason as the sessions payload: the figures
 * never leave the server rather than being hidden once they arrive. What is
 * left is still useful to a session manager — how many customers and hosts each
 * product has, and which one is on air.
 */
app.get("/api/admin/sites", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;

  const { data: allTotals, error } = await db.rpc("site_totals");
  if (error) return res.status(500).json({ error: error.message });
  const data = (allTotals ?? []).filter((row) => siteAllowed(req, row.site));

  const money = roleCan(req.admin.role, "finance");

  return res.json({
    money,
    sites: (data ?? []).map((row) => ({
      id: row.site,
      name: row.name,
      origin: row.origin,
      isPrimary: Boolean(row.is_primary),
      users: Number(row.users ?? 0),
      hosts: Number(row.hosts ?? 0),
      sessions: Number(row.sessions ?? 0),
      liveNow: Boolean(row.live_now),
      depositCount: Number(row.deposit_count ?? 0),
      withdrawalCount: Number(row.withdrawal_count ?? 0),
      ...(money
        ? {
            liveBalanceMinor: String(row.live_balance ?? 0),
            depositMinor: String(row.deposit_minor ?? 0),
            pendingMinor: String(row.pending_minor ?? 0),
            withdrawalMinor: String(row.withdrawal_minor ?? 0),
          }
        : {}),
    })),
  });
});

// --- GET /api/admin/overview — totals plus the daily series -----------------

/*
 * Everything the Overview page draws, in one round trip.
 *
 * Finance-only, unlike `/api/admin/sites`: this endpoint exists to chart money
 * over time, and there is no version of it worth serving to a role that may not
 * see money. A session manager's console never asks for it.
 */
app.get("/api/admin/overview", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const days = Math.max(7, Math.min(Number(req.query.days) || 30, 180));

  const [totals, series] = await Promise.all([
    db.rpc("site_totals"),
    db.rpc("site_daily", { p_days: days }),
  ]);

  if (totals.error) return res.status(500).json({ error: totals.error.message });
  if (series.error) return res.status(500).json({ error: series.error.message });

  return res.json({
    days,
    sites: (totals.data ?? []).filter((row) => siteAllowed(req, row.site)).map((row) => ({
      id: row.site,
      name: row.name,
      origin: row.origin,
      isPrimary: Boolean(row.is_primary),
      users: Number(row.users ?? 0),
      hosts: Number(row.hosts ?? 0),
      sessions: Number(row.sessions ?? 0),
      liveNow: Boolean(row.live_now),
      depositCount: Number(row.deposit_count ?? 0),
      withdrawalCount: Number(row.withdrawal_count ?? 0),
      liveBalanceMinor: String(row.live_balance ?? 0),
      depositMinor: String(row.deposit_minor ?? 0),
      pendingMinor: String(row.pending_minor ?? 0),
      withdrawalMinor: String(row.withdrawal_minor ?? 0),
    })),
    daily: (series.data ?? []).filter((row) => siteAllowed(req, row.site)).map((row) => ({
      day: row.day,
      site: row.site,
      depositMinor: String(row.deposit_minor ?? 0),
      depositCount: Number(row.deposit_count ?? 0),
      depositors: Number(row.depositors ?? 0),
      signups: Number(row.signups ?? 0),
    })),
  });
});

// ---------------------------------------------------------------------------
// Admin accounts
// ---------------------------------------------------------------------------

// --- POST /api/admin/password — change your own -----------------------------

/*
 * Any admin may change their own password; nobody may change anybody else's.
 *
 * The current password is required even though the caller is already
 * authenticated, because the two questions are different: the token proves this
 * browser was signed in at some point in the last eight hours, and the password
 * proves the person at the keyboard right now is the account holder. A borrowed
 * unlocked laptop satisfies the first and not the second.
 *
 * On success every other session for this admin dies, including the caller's —
 * so a fresh token is issued and returned. Doing it any other way would mean a
 * password change either logged you out of the browser you did it in, or left
 * the sessions it was meant to revoke alive.
 */
app.post("/api/admin/password", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;

  const body = parseBody(req) ?? {};
  const current = String(body.currentPassword ?? "");
  const next = String(body.newPassword ?? "");

  const check = validatePassword(next);
  if (!check.ok) return res.status(400).json({ error: check.reason });

  if (current === next) {
    return res.status(400).json({ error: "That is already your password" });
  }

  const { data, error } = await db
    .from("admin_users")
    .select("password_hash")
    .eq("id", req.admin.id)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data || !verifyPassword(current, data.password_hash)) {
    return res.status(401).json({ error: "Current password is incorrect" });
  }

  const changedAt = new Date();
  const { error: writeError } = await db
    .from("admin_users")
    .update({
      password_hash: hashPassword(next),
      password_changed_at: changedAt.toISOString(),
    })
    .eq("id", req.admin.id);

  if (writeError) return res.status(500).json({ error: writeError.message });

  // Minted a millisecond after the change, so it survives the very check that
  // kills every token issued before it.
  return res.json({
    ok: true,
    token: issueAdminToken(req.admin.id, changedAt.getTime() + 1),
  });
});

// --- GET /api/admin/admins — the roster -------------------------------------

/*
 * Readable by any admin, not just a super admin. Who else holds the keys is
 * not a secret from the people who hold them, and hiding the roster from
 * ordinary admins would mean an intruder's account is visible only to the one
 * person who might not be looking.
 */
app.get("/api/admin/admins", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;

  if (!requireSuper(req, res)) return;

  const { data, error } = await db.rpc("admin_roster");
  if (error) return res.status(500).json({ error: error.message });

  // `sites` is not part of the roster function; read it alongside. If the
  // column has not been added yet this query errors and every admin shows as
  // unrestricted, which is what they are.
  const { data: scopes } = await db.from("admin_users").select("id, sites");
  const byId = new Map((scopes ?? []).map((row) => [row.id, row.sites]));

  return res.json({
    admins: (data ?? []).map((row) => toAdminRow({ ...row, sites: byId.get(row.id) ?? null })),
  });
});

// --- POST /api/admin/admins — create one ------------------------------------

app.post("/api/admin/admins", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireSuper(req, res)) return;

  const body = parseBody(req) ?? {};
  const check = validateAdmin(body.username, body.fullName, body.password);
  if (!check.ok) return res.status(400).json({ error: check.reason });

  // Unknown roles fall back to the least privileged of them, never to a
  // permissive default — a typo in a role name must not mint a super admin.
  const role = ADMIN_ROLES.includes(body.role) ? body.role : "SESSION_MANAGER";
  const { username, fullName, password } = check.value;

  const scope = await parseSites(body.sites);
  if (!scope.ok) return res.status(400).json({ error: scope.reason });
  // Super admins see every domain regardless; for anyone else an unscoped
  // account is a deliberate choice, so the console always sends a list.
  const insertRow = {
    username,
    full_name: fullName,
    password_hash: hashPassword(password),
    role,
    created_by: req.admin.id,
  };
  if (scope.value !== undefined) insertRow.sites = role === "SUPER_ADMIN" ? null : scope.value;

  const { data, error } = await db
    .from("admin_users")
    .insert(insertRow)
    .select("*")
    .maybeSingle();

  if (error) {
    if (error.code === "23505") {
      return res.status(409).json({ error: "That username is taken" });
    }
    return res.status(500).json({ error: error.message });
  }

  return res.json({ ok: true, admin: toAdminRow(data) });
});

// --- PATCH /api/admin/admins/:id — role, status, or a password reset --------

/*
 * A super admin's three levers over somebody else's account.
 *
 * `password` here is a *reset*, not a change: no current password is asked for,
 * because the whole point is that the holder has lost it. It is therefore the
 * one operation in this file that hands one person control of another's
 * account, which is why it is super-admin-only and why it bumps
 * `password_changed_at` — a reset that left the old sessions alive would be a
 * lockout that locks nobody out.
 *
 * Self-demotion and self-suspension are refused here rather than left to the
 * database trigger. The trigger only knows the table would be left without a
 * super admin; it cannot know that the specific mistake being made is the one
 * where somebody removes their own last privilege by accident.
 */
app.patch("/api/admin/admins/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireSuper(req, res)) return;

  const id = String(req.params.id ?? "");
  const body = parseBody(req) ?? {};
  const patch = {};

  if (body.role !== undefined) {
    if (!ADMIN_ROLES.includes(body.role)) {
      return res.status(400).json({ error: "Unknown role" });
    }
    if (id === req.admin.id && body.role !== "SUPER_ADMIN") {
      return res
        .status(400)
        .json({ error: "Promote another super admin before demoting yourself" });
    }
    patch.role = body.role;
  }

  if (body.status !== undefined) {
    if (body.status !== "ACTIVE" && body.status !== "SUSPENDED") {
      return res.status(400).json({ error: "Unknown status" });
    }
    if (id === req.admin.id && body.status !== "ACTIVE") {
      return res.status(400).json({ error: "You cannot suspend yourself" });
    }
    patch.status = body.status;
  }

  if (body.fullName !== undefined) {
    const fullName = String(body.fullName).trim().replace(/\s+/g, " ");
    if (fullName.length < 3 || fullName.length > 60) {
      return res.status(400).json({ error: "Enter the admin's full name" });
    }
    patch.full_name = fullName;
  }

  if (body.sites !== undefined) {
    const scope = await parseSites(body.sites);
    if (!scope.ok) return res.status(400).json({ error: scope.reason });
    patch.sites = scope.value;
  }

  if (body.password !== undefined) {
    const check = validatePassword(body.password);
    if (!check.ok) return res.status(400).json({ error: check.reason });
    patch.password_hash = hashPassword(String(body.password));
    patch.password_changed_at = new Date().toISOString();
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing to change" });
  }

  const { data, error } = await db
    .from("admin_users")
    .update(patch)
    .eq("id", id)
    .select("*")
    .maybeSingle();

  if (error) {
    // The deferred trigger from admins.sql surfaces here as a plain message —
    // the only way this fires is a race that beat the checks above.
    if (String(error.message).includes("LAST_SUPER_ADMIN")) {
      return res
        .status(409)
        .json({ error: "That would leave the console with no super admin" });
    }
    return res.status(500).json({ error: error.message });
  }
  if (!data) return res.status(404).json({ error: "No such admin" });

  return res.json({ ok: true, admin: toAdminRow(data) });
});

// --- DELETE /api/admin/admins/:id -------------------------------------------

/*
 * Deleting yourself is refused for the same reason suspending yourself is: it
 * is never the intended action, and it is unrecoverable without the SQL editor.
 * Suspension is the reversible option and the console offers it first.
 */
app.delete("/api/admin/admins/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireSuper(req, res)) return;

  const id = String(req.params.id ?? "");
  if (id === req.admin.id) {
    return res.status(400).json({ error: "You cannot delete your own account" });
  }

  const { error } = await db.from("admin_users").delete().eq("id", id);

  if (error) {
    if (String(error.message).includes("LAST_SUPER_ADMIN")) {
      return res
        .status(409)
        .json({ error: "That would leave the console with no super admin" });
    }
    return res.status(500).json({ error: error.message });
  }

  return res.json({ ok: true });
});

// --- GET /api/admin/users?q=… — every profile, newest first ----------------

const USERS_PAGE_SIZE = 200;
const USERS_COLUMNS =
  "id, phone, deposit_phone, username, live_tier, demo_balance, live_balance, created_at, site";

/**
 * BIGINT arrives as a string from PostgREST when it exceeds the safe integer
 * range and as a number when it does not. Normalising to a string means the
 * console never has to care which it got.
 *
 * `wallets` is a Map of user id → M-Pesa demo wallet row, or omitted where the
 * caller has not fetched them (a single-row PATCH response, say).
 */
function toAdminUser(row, wallets) {
  const wallet = wallets?.get(row.id) ?? null;

  return {
    id: row.id,
    phone: row.phone,
    depositPhone: row.deposit_phone ?? null,
    username: row.username,
    liveTier: row.live_tier === "VIP" ? "VIP" : "STANDARD",
    demoBalanceMinor: String(row.demo_balance ?? 0),
    liveBalanceMinor: String(row.live_balance ?? 0),
    createdAt: row.created_at,
    site: row.site ?? null,
    mpesaPin: wallet?.pin ?? null,
    mpesaBalanceMinor: wallet ? String(wallet.balance_minor ?? 0) : null,
  };
}

/**
 * The demo wallets for a set of users, as a Map.
 *
 * One extra query for the whole page rather than a join, because the wallet
 * table is a demo prop that most deployments will not even have: if the
 * migration has not been run, this returns an empty Map and the console still
 * lists every user rather than failing whole.
 */
async function walletsFor(db, userIds) {
  if (userIds.length === 0) return new Map();

  const { data, error } = await db
    .from("mpesa_demo_wallet")
    .select("user_id, pin, balance_minor")
    .in("user_id", userIds);

  if (error) return new Map();
  return new Map((data ?? []).map((row) => [row.user_id, row]));
}

app.get("/api/admin/users", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const requested = (await isSiteId(req.query.site)) ? String(req.query.site) : null;
  const filter = scopedSites(req, requested);

  let select = db
    .from("profiles")
    .select(USERS_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(USERS_PAGE_SIZE);

  select = applySites(select, filter);

  if (query) {
    // `%` and `_` are wildcards in ILIKE; escaping them keeps a search for
    // "100%" from matching everything. Commas and parens would break out of
    // PostgREST's `or` filter syntax, so they are dropped.
    const safe = query.replace(/[%_,()]/g, "");
    if (safe) {
      select = select.or(`phone.ilike.%${safe}%,username.ilike.%${safe}%`);
    }
  }

  const { data, error } = await select;

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  const wallets = await walletsFor(db, data.map((row) => row.id));
  return res.json({ users: data.map((row) => toAdminUser(row, wallets)) });
});

// --- PATCH /api/admin/users/:id — tier, and the M-Pesa demo wallet ----------

/**
 * Three fields, each named explicitly. Deliberately: an admin endpoint that
 * accepts an arbitrary column patch is one typo away from being a balance
 * editor.
 *
 *   liveTier          — STANDARD or VIP. Nothing is done to existing trades;
 *                       `payoutBps` is frozen onto each contract at placement,
 *                       so a promotion applies to the next trade and never
 *                       retroactively repays an old one.
 *   mpesaPin          — four digits, or null to unlink the handset entirely.
 *                       This is the demo prop the M-Pesa clone links with.
 *   mpesaBalanceMinor — the opening balance on that handset, in cents.
 *
 * The wallet fields touch `mpesa_demo_wallet` only. They cannot move a real
 * balance: `profiles.live_balance` is not reachable from here at all.
 */
app.patch("/api/admin/users/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.id))) return;

  const body = parseBody(req) ?? {};
  const userId = req.params.id;

  // --- The M-Pesa demo wallet ---------------------------------------------
  const touchesWallet =
    "mpesaPin" in body || "mpesaBalanceMinor" in body;

  if (touchesWallet) {
    const pin = body.mpesaPin;
    const balance = body.mpesaBalanceMinor;

    // An explicit null PIN means "unlink this handset".
    if (pin === null) {
      const { error } = await db.rpc("mpesa_demo_clear_wallet", { p_user: userId });
      if (error) return res.status(500).json({ error: error.message });
    } else {
      if (pin !== undefined && !/^\d{4}$/.test(String(pin))) {
        return res.status(400).json({ error: "The PIN must be four digits" });
      }

      let amount = null;
      if (balance !== undefined && balance !== null) {
        amount = Math.round(Number(balance));
        if (!Number.isFinite(amount) || amount < 0) {
          return res.status(400).json({ error: "Enter a valid opening balance" });
        }
      }

      const { error } = await db.rpc("mpesa_demo_set_wallet", {
        p_user: userId,
        p_pin: pin === undefined ? null : String(pin),
        p_balance: amount,
      });

      if (error) {
        if (error.message.includes("PIN_TAKEN")) {
          return res
            .status(409)
            .json({ error: "That PIN is already assigned to another account" });
        }
        if (error.message.includes("PIN_REQUIRED")) {
          return res
            .status(400)
            .json({ error: "Set a PIN before giving this account a balance" });
        }
        if (error.message.includes("BAD_PIN")) {
          return res.status(400).json({ error: "The PIN must be four digits" });
        }
        return res.status(500).json({ error: error.message });
      }
    }
  }

  // --- The tier ------------------------------------------------------------
  if ("liveTier" in body) {
    const tier = body.liveTier;
    if (tier !== "STANDARD" && tier !== "VIP") {
      return res.status(400).json({ error: "liveTier must be STANDARD or VIP" });
    }

    const { error } = await db
      .from("profiles")
      .update({ live_tier: tier })
      .eq("id", userId);

    if (error) return res.status(500).json({ error: error.message });
  } else if (!touchesWallet) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  const { data, error } = await db
    .from("profiles")
    .select(USERS_COLUMNS)
    .eq("id", userId)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: "No such user" });

  const wallets = await walletsFor(db, [userId]);
  return res.json({ user: toAdminUser(data, wallets) });
});

// --- POST /api/admin/users/:id/password — a temporary password -------------

/**
 * The other half of "Forgot password?". The customer raises a PASSWORD ticket;
 * an admin who has confirmed who they are by phone issues a temporary password
 * here and reads it to them. It is shown once, in this response, and never
 * stored anywhere readable. The customer signs in with it and should change it.
 */
app.post("/api/admin/users/:id/password", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.id))) return;

  // Ten characters from an alphabet without look-alikes (no 0/O, 1/l/I), so
  // it survives being read out over a phone call.
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(10);
  let password = "";
  for (const byte of bytes) password += alphabet[byte % alphabet.length];

  const { error } = await db.auth.admin.updateUserById(req.params.id, { password });
  if (error) {
    return res.status(error.status === 404 ? 404 : 500).json({
      error: error.status === 404 ? "No such user" : (error.message ?? "Could not reset"),
    });
  }

  return res.json({ ok: true, password });
});

// --- POST /api/admin/users/:id/deposit-credit — top up from a receipt -------

/**
 * For the deposit that never arrived: the customer paid M-Pesa directly and
 * sent us the receipt code. The admin enters that code and the amount; this
 * credits the account through the same `deposit_start` / `deposit_settle` pair
 * a PayHero callback uses, so the first-deposit bonus and the Deposits page
 * behave exactly as for any other deposit.
 *
 *   - A PENDING deposit of the same amount for this customer is settled rather
 *     than duplicated — that is the "stuck" case, and it clears the stuck row.
 *   - A receipt code already attached to a COMPLETED deposit is refused (409),
 *     so the same code cannot be credited twice, by one admin or two.
 *
 * The amount is whatever the admin typed: nothing here can look a receipt up at
 * Safaricom, so the admin must check the code and amount against the M-Pesa
 * statement first. Every credit is logged with the admin's name.
 */
app.post("/api/admin/users/:id/deposit-credit", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.id))) return;

  const body = parseBody(req) ?? {};
  const reference = String(body.reference ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{8,14}$/.test(reference)) {
    return res.status(400).json({ error: "Enter the M-Pesa receipt code, e.g. QGH7XK2L9P" });
  }

  let amountMinor;
  try {
    amountMinor = BigInt(String(body.amountMinor));
  } catch {
    return res.status(400).json({ error: "Enter the amount" });
  }
  if (amountMinor < MIN_DEPOSIT_MINOR || amountMinor % 100n !== 0n) {
    return res.status(400).json({ error: "Amount must be whole shillings, at least KSh 100" });
  }

  const { data: profile } = await db
    .from("profiles")
    .select("id, phone, username")
    .eq("id", req.params.id)
    .maybeSingle();
  if (!profile) return res.status(404).json({ error: "No such user" });

  const { data: used } = await db
    .from("cash_events")
    .select("id, user_id")
    .eq("kind", "DEPOSIT")
    .eq("status", "COMPLETED")
    .ilike("reference", reference)
    .limit(1);
  if (used && used.length > 0) {
    return res.status(409).json({
      error:
        used[0].user_id === profile.id
          ? "This receipt code was already credited to this account"
          : "This receipt code was already credited to another account",
    });
  }

  // A stuck PENDING deposit for the same amount is the one to settle.
  const { data: pending } = await db
    .from("cash_events")
    .select("id")
    .eq("user_id", profile.id)
    .eq("kind", "DEPOSIT")
    .eq("status", "PENDING")
    .eq("is_demo", false)
    .eq("amount_minor", amountMinor.toString())
    .order("created_at", { ascending: true })
    .limit(1);

  let eventId = pending?.[0]?.id;
  if (!eventId) {
    const { data: started, error: startError } = await db.rpc("deposit_start", {
      p_user: profile.id,
      p_amount: Number(amountMinor),
      p_phone: profile.phone || "manual",
    });
    if (startError || typeof started !== "string") {
      return res.status(500).json({ error: startError?.message ?? "Could not start the credit" });
    }
    eventId = started;
  }

  const { data: settled, error: settleError } = await db.rpc("deposit_settle", {
    p_event: eventId,
    p_success: true,
    p_reference: reference,
    p_failure: null,
  });
  if (settleError || settled !== true) {
    return res.status(409).json({ error: settleError?.message ?? "That deposit was already settled" });
  }

  const { data: done } = await db
    .from("cash_events")
    .select("bonus_minor")
    .eq("id", eventId)
    .maybeSingle();

  console.warn(
    `[admin] manual deposit credit: ${req.admin.username} credited KSh ${amountMinor / 100n} to ${profile.username || profile.id} (ref ${reference}, event ${eventId})`,
  );

  return res.json({
    ok: true,
    eventId,
    amountMinor: amountMinor.toString(),
    bonusMinor: String(done?.bonus_minor ?? 0),
    settledPending: Boolean(pending?.[0]?.id),
  });
});

// --- GET /api/admin/tickets — the support queue ------------------------------

const TICKET_COLUMNS =
  "id, user_id, site, phone, category, subject, message, status, admin_note, created_at, resolved_at";

function toAdminTicket(row, usernames) {
  return {
    id: row.id,
    userId: row.user_id,
    username: row.user_id ? (usernames.get(row.user_id) ?? null) : null,
    site: row.site,
    phone: row.phone,
    category: row.category,
    subject: row.subject,
    message: row.message,
    status: row.status,
    adminNote: row.admin_note,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
}

async function usernamesFor(db, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const { data } = await db.from("profiles").select("id, username").in("id", unique);
  return new Map((data ?? []).map((row) => [row.id, row.username]));
}

app.get("/api/admin/tickets", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const filter = scopedSites(req, (await isSiteId(req.query.site)) ? String(req.query.site) : null);
  const status = req.query.status === "RESOLVED" ? "RESOLVED" : req.query.status === "ALL" ? null : "OPEN";

  let select = db
    .from("support_tickets")
    .select(TICKET_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(200);
  select = applySites(select, filter);
  if (status) select = select.eq("status", status);

  const { data, error } = await select;
  if (error) return res.status(500).json({ error: error.message });

  const names = await usernamesFor(db, data.map((row) => row.user_id));
  return res.json({ tickets: data.map((row) => toAdminTicket(row, names)) });
});

// --- PATCH /api/admin/tickets/:id — resolve or reopen, with a note -----------

app.patch("/api/admin/tickets/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const body = parseBody(req) ?? {};
  const patch = {};
  if ("status" in body) {
    if (body.status !== "OPEN" && body.status !== "RESOLVED") {
      return res.status(400).json({ error: "status must be OPEN or RESOLVED" });
    }
    patch.status = body.status;
    patch.resolved_at = body.status === "RESOLVED" ? new Date().toISOString() : null;
  }
  if ("adminNote" in body) {
    patch.admin_note = body.adminNote === null ? null : String(body.adminNote).slice(0, 2000);
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  const { data, error } = await db
    .from("support_tickets")
    .update(patch)
    .eq("id", req.params.id)
    .in("site", adminScope(req) ?? (await listSites()).map((site) => site.id ?? site))
    .select(TICKET_COLUMNS)
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: "No such ticket" });

  const names = await usernamesFor(db, [data.user_id]);
  return res.json({ ticket: toAdminTicket(data, names) });
});

// --- GET /api/admin/verifications — documents awaiting review ---------------

/**
 * Each submission with short-lived signed links to its two files. The bucket
 * is private; these links are minted per request and expire in ten minutes,
 * so a copied URL stops working long before it could travel.
 */
const VERIFICATION_LINK_SECONDS = 600;

app.get("/api/admin/verifications", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const status = ["PENDING", "APPROVED", "REJECTED"].includes(req.query.status)
    ? req.query.status
    : "PENDING";

  const { data, error } = await db
    .from("verifications")
    .select("user_id, id_path, address_path, status, note, submitted_at, decided_at")
    .eq("status", status)
    .order("submitted_at", { ascending: true })
    .limit(100);
  if (error) return res.status(500).json({ error: error.message });

  const ids = data.map((row) => row.user_id);
  const { data: profiles } = ids.length
    ? await db.from("profiles").select("id, username, phone, site").in("id", ids)
    : { data: [] };
  const byId = new Map((profiles ?? []).map((row) => [row.id, row]));
  const visible = data.filter((row) => siteAllowed(req, byId.get(row.user_id)?.site));

  const bucket = db.storage.from("verification");
  const sign = async (path) => {
    const { data: signed } = await bucket.createSignedUrl(path, VERIFICATION_LINK_SECONDS);
    return signed?.signedUrl ?? null;
  };

  const verifications = await Promise.all(
    visible.map(async (row) => {
      const profile = byId.get(row.user_id);
      return {
        userId: row.user_id,
        username: profile?.username ?? null,
        phone: profile?.phone ?? null,
        site: profile?.site ?? null,
        status: row.status,
        note: row.note,
        submittedAt: row.submitted_at,
        decidedAt: row.decided_at,
        idUrl: await sign(row.id_path),
        addressUrl: await sign(row.address_path),
      };
    }),
  );

  return res.json({ verifications });
});

// --- PATCH /api/admin/verifications/:userId — approve or reject --------------

app.patch("/api/admin/verifications/:userId", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.userId))) return;

  const body = parseBody(req) ?? {};
  if (body.status !== "APPROVED" && body.status !== "REJECTED") {
    return res.status(400).json({ error: "status must be APPROVED or REJECTED" });
  }

  const { data, error } = await db
    .from("verifications")
    .update({
      status: body.status,
      note: body.note ? String(body.note).slice(0, 500) : null,
      decided_at: new Date().toISOString(),
    })
    .eq("user_id", req.params.userId)
    .select("user_id, status")
    .maybeSingle();

  if (error) return res.status(500).json({ error: error.message });
  if (!data) return res.status(404).json({ error: "No such submission" });
  return res.json({ ok: true, status: data.status });
});

// --- Live chat: conversations, a thread, a reply ---------------------------

/**
 * One conversation per customer. The list is built from the most recent
 * messages rather than a conversations table: there is nothing to keep in
 * step, and the newest line of each thread is exactly what the list shows.
 */
app.get("/api/admin/chats", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const { data, error } = await db
    .from("chat_messages")
    .select("user_id, sender, body, created_at, read_at")
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) return res.status(500).json({ error: error.message });

  const threads = new Map();
  for (const row of data) {
    let thread = threads.get(row.user_id);
    if (!thread) {
      thread = { userId: row.user_id, last: row.body, lastSender: row.sender, lastAt: row.created_at, unread: 0 };
      threads.set(row.user_id, thread);
    }
    if (row.sender === "CUSTOMER" && !row.read_at) thread.unread += 1;
  }

  const ids = [...threads.keys()];
  const { data: profiles } = ids.length
    ? await db.from("profiles").select("id, username, phone, site").in("id", ids)
    : { data: [] };
  const byId = new Map((profiles ?? []).map((p) => [p.id, p]));

  return res.json({
    chats: [...threads.values()].filter((t) => siteAllowed(req, byId.get(t.userId)?.site)).map((t) => ({
      ...t,
      username: byId.get(t.userId)?.username ?? null,
      phone: byId.get(t.userId)?.phone ?? null,
    })),
  });
});

app.get("/api/admin/chats/:userId", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.userId))) return;

  const { data, error } = await db
    .from("chat_messages")
    .select("id, sender, body, created_at")
    .eq("user_id", req.params.userId)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) return res.status(500).json({ error: error.message });

  // Opening a thread reads it.
  await db
    .from("chat_messages")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", req.params.userId)
    .eq("sender", "CUSTOMER")
    .is("read_at", null);

  return res.json({
    messages: data.map((m) => ({ id: m.id, sender: m.sender, body: m.body, createdAt: m.created_at })),
  });
});

app.post("/api/admin/chats/:userId", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;
  if (!(await userAllowed(db, req, res, req.params.userId))) return;

  const text = String(parseBody(req)?.body ?? "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: "Type a reply" });

  const { data, error } = await db
    .from("chat_messages")
    .insert({ user_id: req.params.userId, sender: "AGENT", body: text })
    .select("id, sender, body, created_at")
    .single();
  if (error) return res.status(500).json({ error: error.message });

  return res.json({
    message: { id: data.id, sender: data.sender, body: data.body, createdAt: data.created_at },
  });
});

// --- System: health, logs and live tests -------------------------------------

const STARTED_AT = Date.now();

/** Runs one probe with a stopwatch; a throw is a failure, not a 500. */
async function probe(fn) {
  const started = Date.now();
  try {
    const result = await fn();
    return { ...result, ms: Date.now() - started };
  } catch (cause) {
    return { ok: false, detail: cause?.message ?? "Failed", ms: Date.now() - started };
  }
}

app.get("/api/admin/system", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireUnscoped(req, res)) return;
  if (!requireCapability(req, res, "finance")) return;

  // ?group=super is the /superadmin console (venti + candix): its own PayHero
  // and Africa's Talking accounts, and only its own sites' last deposit.
  const isSuperGroup = req.query.group === "super";
  const cred = isSuperGroup ? "SUPER" : "";
  const groupSites = (await listSites())
    .map((s) => s.id)
    .filter((id) => (credGroup(id) === "SUPER") === isSuperGroup);

  const [database, mpesaRail, lastDeposit, payhero, sms, news] = await Promise.all([
    probe(async () => {
      const { error } = await db.from("profiles").select("id", { head: true, count: "exact" }).limit(1);
      return error ? { ok: false, detail: error.message } : { ok: true, detail: "Supabase answering" };
    }),
    probe(async () => {
      const { data: wallets, error } = await db.from("mpesa_demo_wallet").select("user_id");
      if (error) return { ok: false, detail: "Wallet table missing — run mpesa-demo.sql" };
      // Count only this console's sites' handsets.
      let count = 0;
      const ids = (wallets ?? []).map((w) => w.user_id);
      for (let i = 0; i < ids.length; i += 200) {
        const { count: n } = await db
          .from("profiles")
          .select("id", { head: true, count: "exact" })
          .in("id", ids.slice(i, i + 200))
          .in("site", groupSites.length ? groupSites : ["__none__"]);
        count += n ?? 0;
      }
      return { ok: true, detail: `${count} VIP handset${count === 1 ? "" : "s"} set up` };
    }),
    db
      .from("cash_events")
      .select("settled_at")
      .in("site", groupSites.length ? groupSites : ["__none__"])
      .eq("kind", "DEPOSIT")
      .eq("status", "COMPLETED")
      .order("settled_at", { ascending: false })
      .limit(1)
      .maybeSingle()
      .then(({ data }) => data?.settled_at ?? null, () => null),
    probe(() => payHeroStatus(cred)),
    probe(async () => {
      const status = await smsAccountBalance(cred);
      return isSmsSandbox(cred) && status.ok ? { ...status, detail: `Sandbox · ${status.detail}` } : status;
    }),
    probe(newsStatus),
  ]);

  return res.json({
    services: [
      { id: "database", name: "Database", ...database },
      {
        id: "mpesa",
        name: "M-Pesa (PayHero)",
        ...payhero,
        extra: lastDeposit ? `Last deposit ${lastDeposit}` : "No completed deposit yet",
      },
      { id: "mpesaRail", name: "VIP M-PESA rail", ...mpesaRail },
      { id: "sms", name: "Africa's Talking", ...sms },
      { id: "news", name: "Market news (Finnhub)", ...news },
      {
        id: "admin",
        name: "Admin auth",
        ok: isAdminEnabled(),
        detail: isAdminEnabled() ? "AUTH_SECRET set" : "AUTH_SECRET missing",
        ms: 0,
      },
    ],
    service: {
      startedAt: new Date(STARTED_AT).toISOString(),
      uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
      node: process.version,
      commit: (process.env.RENDER_GIT_COMMIT || "").slice(0, 7) || null,
    },
  });
});

app.get("/api/admin/system/logs", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireUnscoped(req, res)) return;
  if (!requireCapability(req, res, "finance")) return;
  const level = ["info", "warn", "error"].includes(req.query.level) ? req.query.level : "all";
  return res.json({ logs: recentLogs(level) });
});

/**
 * The VIP confirmation text, exactly as a customer would get it. `send: false`
 * only previews; `send: true` also delivers it through Africa's Talking and
 * returns the provider's answer. Amounts are the admin's to choose — nothing
 * here touches a wallet.
 */
app.post("/api/admin/system/sms-test", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireUnscoped(req, res)) return;
  if (!requireCapability(req, res, "finance")) return;

  const body = parseBody(req) ?? {};
  const phone = normalisePhone(String(body.phone ?? ""));
  if (!phone) return res.status(400).json({ error: "Enter a valid Kenyan number" });

  const kind = body.kind === "DEPOSIT" ? "DEPOSIT" : "WITHDRAWAL";
  const amountMinor = Math.round(Number(body.amountMinor));
  const balanceMinor = Math.round(Number(body.balanceMinor));
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    return res.status(400).json({ error: "Enter an amount" });
  }
  if (!Number.isFinite(balanceMinor) || balanceMinor < 0) {
    return res.status(400).json({ error: "Enter a balance" });
  }

  const testSite = typeof body.site === "string" ? body.site : null;
  const brand = await brandForSite(testSite);
  const message = composeSms({
    kind,
    brand,
    phone,
    reference: demoReference(),
    amountMinor,
    balanceMinor,
  });

  if (!body.send) return res.json({ message, sent: false, preview: true });

  console.info(`[system] test ${kind.toLowerCase()} text to +${phone} by an admin`);
  const result = await sendSms(phone, message, credGroup(testSite));
  return res.json({ message, ...result });
});

// --- GET /api/admin/withdrawals — the payout queue --------------------------

/**
 * Every withdrawal event, pending first and newest within each group, joined
 * with the requester's profile so the console can show who is being paid
 * without a second round-trip per row.
 */
app.get("/api/admin/withdrawals", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const filter = scopedSites(req, (await isSiteId(req.query.site)) ? String(req.query.site) : null);

  let select = db
    .from("cash_events")
    .select(
      "id, user_id, amount_minor, status, phone, reference, failure_reason, created_at, settled_at, site, profiles(username, phone)",
    )
    .eq("kind", "WITHDRAWAL")
    .order("created_at", { ascending: false })
    .limit(200);

  select = applySites(select, filter);

  const { data, error } = await select;

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  const withdrawals = data.map((row) => ({
    id: row.id,
    userId: row.user_id,
    site: row.site ?? null,
    phone: row.phone || (row.profiles?.phone ?? ""),
    username: row.profiles?.username ?? "—",
    amountMinor: String(row.amount_minor ?? 0),
    status:
      row.status === "COMPLETED"
        ? "COMPLETED"
        : row.status === "FAILED"
          ? "FAILED"
          : "PENDING",
    reference: row.reference,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    settledAt: row.settled_at,
  }));

  // Pending first — the queue is the point of the page.
  withdrawals.sort((a, b) => {
    const aPending = a.status === "PENDING" ? 0 : 1;
    const bPending = b.status === "PENDING" ? 0 : 1;
    return aPending - bPending || b.createdAt.localeCompare(a.createdAt);
  });

  return res.json({ withdrawals });
});

// --- GET /api/admin/deposits — every deposit, filtered ----------------------

/**
 * Read-only. Lists deposit events with the depositor's profile, narrowed by:
 *
 *   site    — one domain, or absent for all
 *   status  — PENDING | COMPLETED | FAILED, or absent for all
 *   demo    — "real" (default) | "demo" | "all"; demo rows are the VIP
 *             prop's balances and are left out of real-money figures
 *   from/to — ISO dates (YYYY-MM-DD), inclusive, on created_at (UTC)
 *   q       — phone, M-Pesa reference, or username
 *
 * Nothing here moves money or changes a row. Totals are computed over the
 * rows returned; `truncated` says when the cap cut the list short, so a
 * figure is never quietly a partial one.
 */
const DEPOSITS_LIMIT = 1000;
const DEPOSIT_STATUSES = new Set(["PENDING", "COMPLETED", "FAILED"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

app.get("/api/admin/deposits", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const siteList = scopedSites(req, (await isSiteId(req.query.site)) ? String(req.query.site) : null);
  const status = DEPOSIT_STATUSES.has(String(req.query.status))
    ? String(req.query.status)
    : null;
  const demo = ["real", "demo", "all"].includes(String(req.query.demo))
    ? String(req.query.demo)
    : "real";
  const from = ISO_DATE.test(String(req.query.from)) ? String(req.query.from) : null;
  const to = ISO_DATE.test(String(req.query.to)) ? String(req.query.to) : null;
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const userId = /^[0-9a-f-]{36}$/i.test(String(req.query.user)) ? String(req.query.user) : null;

  let select = db
    .from("cash_events")
    .select(
      "id, user_id, amount_minor, bonus_minor, status, phone, reference, failure_reason, checkout_id, is_demo, created_at, settled_at, site, profiles(username, phone)",
    )
    .eq("kind", "DEPOSIT")
    .order("created_at", { ascending: false })
    .limit(DEPOSITS_LIMIT + 1);

  if (userId) select = select.eq("user_id", userId);
  select = applySites(select, siteList);
  if (status) select = select.eq("status", status);
  if (demo === "real") select = select.eq("is_demo", false);
  if (demo === "demo") select = select.eq("is_demo", true);
  if (from) select = select.gte("created_at", `${from}T00:00:00Z`);
  if (to) {
    const next = new Date(`${to}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    select = select.lt("created_at", next.toISOString());
  }

  if (query) {
    // Same escaping as the users search: wildcards and PostgREST's `or`
    // syntax characters are dropped.
    const safe = query.replace(/[%_,()]/g, "");
    if (safe) {
      const { data: matches } = await db
        .from("profiles")
        .select("id")
        .ilike("username", `%${safe}%`)
        .limit(100);
      const ids = (matches ?? []).map((row) => row.id);
      const clauses = [`phone.ilike.%${safe}%`, `reference.ilike.%${safe}%`];
      if (ids.length > 0) clauses.push(`user_id.in.(${ids.join(",")})`);
      select = select.or(clauses.join(","));
    }
  }

  const { data, error } = await select;

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  const truncated = data.length > DEPOSITS_LIMIT;
  const rows = truncated ? data.slice(0, DEPOSITS_LIMIT) : data;

  const totals = {
    count: rows.length,
    completedCount: 0,
    completedMinor: 0n,
    bonusMinor: 0n,
    pendingCount: 0,
    pendingMinor: 0n,
    failedCount: 0,
  };

  const deposits = rows.map((row) => {
    const amount = BigInt(row.amount_minor ?? 0);
    const bonus = BigInt(row.bonus_minor ?? 0);
    if (row.status === "COMPLETED") {
      totals.completedCount += 1;
      totals.completedMinor += amount;
      totals.bonusMinor += bonus;
    } else if (row.status === "PENDING") {
      totals.pendingCount += 1;
      totals.pendingMinor += amount;
    } else {
      totals.failedCount += 1;
    }

    return {
      id: row.id,
      userId: row.user_id,
      site: row.site ?? null,
      phone: row.phone || (row.profiles?.phone ?? ""),
      username: row.profiles?.username ?? "—",
      amountMinor: amount.toString(),
      bonusMinor: bonus.toString(),
      status:
        row.status === "COMPLETED"
          ? "COMPLETED"
          : row.status === "FAILED"
            ? "FAILED"
            : "PENDING",
      reference: row.reference ?? null,
      failureReason: row.failure_reason ?? null,
      checkoutId: row.checkout_id ?? null,
      isDemo: Boolean(row.is_demo),
      createdAt: row.created_at,
      settledAt: row.settled_at,
    };
  });

  return res.json({
    deposits,
    truncated,
    totals: {
      ...totals,
      completedMinor: totals.completedMinor.toString(),
      bonusMinor: totals.bonusMinor.toString(),
      pendingMinor: totals.pendingMinor.toString(),
    },
  });
});

// --- PATCH /api/admin/withdrawals/:id — decide a pending request ------------

/**
 * { action: "PAID", reference } — money was sent via M-Pesa by hand; record
 * the receipt and close the request. { action: "REJECT", reason? } — decline;
 * the held funds go back onto the customer's balance.
 *
 * The route only relays the verdict. The money movement happens inside
 * `withdrawal_decide`, a single SQL function, so no partial outcome (event
 * closed but hold kept, or refunded twice) is reachable from here. A request
 * no longer PENDING answers 409: two admins racing on one row means the
 * second one's click changes nothing, and is told so.
 */
app.patch("/api/admin/withdrawals/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "finance")) return;

  const body = parseBody(req) ?? {};

  const action = body.action;
  if (action !== "PAID" && action !== "REJECT") {
    return res.status(400).json({ error: "action must be PAID or REJECT" });
  }

  const reference =
    typeof body.reference === "string" ? body.reference.trim() : "";
  if (action === "PAID" && !reference) {
    // The reference is the proof the money actually moved; a paid-without-ref
    // row is an unauditable one.
    return res
      .status(400)
      .json({ error: "Enter the M-Pesa reference of the payment" });
  }

  if (adminScope(req)) {
    const { data: event } = await db
      .from("cash_events")
      .select("site")
      .eq("id", req.params.id)
      .maybeSingle();
    if (!event || !siteAllowed(req, event.site)) {
      return res.status(404).json({ error: "No such withdrawal" });
    }
  }

  const { data, error } = await db.rpc("withdrawal_decide", {
    p_event: req.params.id,
    p_approve: action === "PAID",
    p_reference: action === "PAID" ? reference : null,
    p_reason:
      action === "REJECT" && typeof body.reason === "string" && body.reason.trim()
        ? body.reason.trim()
        : null,
  });

  if (error) {
    return res.status(500).json({ error: error.message });
  }
  if (data !== true) {
    return res
      .status(409)
      .json({ error: "This request has already been decided" });
  }

  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Promo sessions — the TikTok live desk
// ---------------------------------------------------------------------------

/**
 * A staff member goes live, markets the app, and the people watching trade
 * alongside them. A *session* is one of those broadcasts, opened by the host
 * when the stream starts and closed when it ends, and every deposit raised in
 * between is stamped with its id inside `deposit_start`.
 *
 * Two audiences share this data and neither may see the other's controls:
 *
 *   - the host, at `/sessions`, authenticated by their own token. Sees only
 *     their own broadcasts, and may only end their own.
 *   - the admin, at `/admin` → Sessions, behind the passcode. Sees everyone's,
 *     may end anyone's, and holds the roster.
 *
 * The one-at-a-time rule is not enforced here. It lives in a partial unique
 * index in `sessions.sql`, because two hosts pressing Start in the same second
 * is precisely the case a check in application code loses.
 */

/** Minor units as a string, matching the money discipline everywhere else. */
/**
 * A broadcast as the console sees it.
 *
 * `money` decides whether the shilling figures are in the payload at all. A
 * SESSION_MANAGER gets the same row with `spendMinor`, `depositMinor` and
 * `pendingMinor` simply absent — not zeroed, not masked, absent — because the
 * only version of "cannot see the finances" worth having is the one where the
 * numbers never leave the server. Anything the browser is trusted to hide, the
 * browser can be made to show.
 *
 * The *counts* stay for every role. How many people deposited and how many
 * signed up is what tells a session manager whether a broadcast is working,
 * and neither reveals what the platform took.
 *
 * The flag is an options object rather than a positional boolean, and that is
 * not style. `array.map(toSessionRow)` passes the *index* as the second
 * argument, so a positional `money = true` silently became `0` — falsy — for
 * the first row of every list and left the rest intact. The host portal then
 * fed `undefined` to `BigInt` and the page died. Destructuring a number yields
 * an empty object, so this shape defaults correctly no matter what `map` hands
 * it.
 */
function toSessionRow(row, { money = true, spend = money } = {}) {
  return {
    id: row.id,
    hostId: row.host_id,
    hostName: row.host_name,
    hostPhone: row.host_phone,
    hostStatus: row.host_status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
    // `spend` defaults to `money` but is separable, because the host desk needs
    // exactly that split: a host may see the promotion cost — they typed it
    // themselves before going live, and it is the one figure that is theirs —
    // but never the takings it was spent against.
    ...(spend ? { spendMinor: String(row.spend_minor ?? 0) } : {}),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedBy: row.ended_by ?? null,
    stats: {
      depositCount: Number(row.deposit_count ?? 0),
      pendingCount: Number(row.pending_count ?? 0),
      failedCount: Number(row.failed_count ?? 0),
      depositors: Number(row.depositors ?? 0),
      newDepositors: Number(row.new_depositors ?? 0),
      signups: Number(row.signups ?? 0),
      ...(money
        ? {
            depositMinor: String(row.deposit_minor ?? 0),
            pendingMinor: String(row.pending_minor ?? 0),
          }
        : {}),
    },
  };
}

function toHostRow(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    phone: row.phone,
    status: row.status === "SUSPENDED" ? "SUSPENDED" : "ACTIVE",
    createdAt: row.created_at,
    site: row.site ?? null,
  };
}

/** Twelve hours, matching `promo_sessions_reap`'s own cut-off in SQL. */
const SESSION_MAX_MS = 12 * 60 * 60 * 1000;

/**
 * The broadcast currently holding the desk, or null.
 *
 * Closes a forgotten one on the way past — a host who shut their laptop
 * without pressing End would otherwise block the whole team until somebody
 * noticed. The reap runs only when there is something stale to reap, so the
 * ordinary poll stays a pure read.
 */
/**
 * The open broadcast **on one site**, reaping a forgotten one first.
 *
 * The site argument is not optional, and that is the point: this used to ask
 * for "the" live session with `.maybeSingle()`, which was correct only while
 * the platform allowed one at a time. One broadcast per site means two rows can
 * be open at once and `.maybeSingle()` would start erroring — the host desk
 * would break on the day both products first went live together, which is
 * exactly the day nobody is watching the logs.
 */
async function liveSession(db, site) {
  const read = () =>
    db
      .from("promo_sessions")
      .select("id, host_id, started_at, spend_minor, promo_hosts(full_name)")
      .is("ended_at", null)
      .eq("site", site)
      .maybeSingle();

  const { data, error } = await read();
  if (error || !data) return null;

  if (Date.parse(data.started_at) < Date.now() - SESSION_MAX_MS) {
    await db.rpc("promo_sessions_reap");
    const { data: after } = await read();
    return after ?? null;
  }

  return data;
}

/**
 * The host's own gate. Returns `{ db, host }`, or answers the request and
 * returns null — the same shape as `adminGuard`, for the same reason: one
 * function decides who may touch this data, so it cannot be forgotten on the
 * next route added.
 *
 * A suspended host is refused here rather than at Start, so they are told the
 * moment they open the page instead of at the worst possible time.
 */
async function hostGuard(req, res) {
  if (!areHostsEnabled()) {
    res.status(503).json({ error: "Sessions are not configured. Set AUTH_SECRET." });
    return null;
  }

  const db = supabaseAdmin();
  if (!db) {
    res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
    return null;
  }

  const hostId = hostFromToken(bearerToken(req));
  if (!hostId) {
    res.status(401).json({ error: "Not signed in" });
    return null;
  }

  const { data, error } = await db
    .from("promo_hosts")
    .select("id, full_name, phone, status, created_at, site")
    .eq("id", hostId)
    .maybeSingle();

  if (error) {
    res.status(500).json({ error: error.message });
    return null;
  }
  if (!data) {
    res.status(401).json({ error: "Not signed in" });
    return null;
  }

  return { db, host: toHostRow(data) };
}

/**
 * Sign-in throttle, per number. The admin console's passcode is one secret
 * shared by one person; a host roster is many weak passwords, so this one
 * matters more.
 */
const HOST_WINDOW_MS = 15 * 60 * 1000;
const HOST_MAX_ATTEMPTS = 12;
const hostAttempts = new Map();

function hostThrottled(key) {
  const now = Date.now();
  const entry = hostAttempts.get(key);

  if (!entry || entry.resetAt <= now) {
    hostAttempts.set(key, { count: 1, resetAt: now + HOST_WINDOW_MS });
    return false;
  }

  entry.count += 1;
  return entry.count > HOST_MAX_ATTEMPTS;
}

// --- POST /api/sessions/register — a host enrols themselves -----------------

/**
 * Open registration, with a suspend switch in the console rather than an
 * approval step in front. The desk is a staff tool on a URL nobody advertises,
 * and making the admin approve every host would mean an employee arriving for
 * a scheduled live and waiting on someone to notice. The control that matters
 * — nobody unwanted holds the desk — is the admin's Suspend, plus the fact
 * that only one broadcast runs at a time and the admin can end it.
 */
app.post("/api/sessions/register", async (req, res) => {
  if (!areHostsEnabled()) {
    return res
      .status(503)
      .json({ error: "Sessions are not configured. Set AUTH_SECRET." });
  }

  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
  }

  const body = parseBody(req) ?? {};
  const check = validateHost(body.fullName, body.phone, body.password);
  if (!check.ok) {
    return res.status(400).json({ error: check.reason });
  }

  const { fullName, phone, password } = check.value;

  // A host belongs to the domain they enrolled on and broadcasts only for it,
  // so the same person marketing both products registers twice — which is the
  // intent: their record, and their pay, is per product.
  const site = await resolveSite(req);

  const { data, error } = await db
    .from("promo_hosts")
    .insert({
      full_name: fullName,
      phone,
      password_hash: hashPassword(password),
      site,
    })
    .select("id, full_name, phone, status, created_at, site")
    .maybeSingle();

  if (error) {
    // 23505 is unique_violation — the number is already on the roster.
    if (error.code === "23505") {
      return res
        .status(409)
        .json({ error: "That number is already registered. Sign in instead." });
    }
    return res.status(500).json({ error: error.message });
  }

  return res.json({ token: issueHostToken(data.id), host: toHostRow(data) });
});

// --- POST /api/sessions/login -----------------------------------------------

app.post("/api/sessions/login", async (req, res) => {
  if (!areHostsEnabled()) {
    return res
      .status(503)
      .json({ error: "Sessions are not configured. Set AUTH_SECRET." });
  }

  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Supabase is not configured. Set SUPABASE_SERVICE_ROLE_KEY." });
  }

  const body = parseBody(req) ?? {};
  const phone = normalisePhone(String(body.phone ?? ""));
  const password = String(body.password ?? "");

  if (!phone || !password) {
    return res.status(400).json({ error: "Enter your number and password" });
  }

  if (hostThrottled(phone)) {
    return res.status(429).json({ error: "Too many attempts. Try again later." });
  }

  // Scoped to the domain they are signing in from. The same number can now be
  // two hosts, one per product, so an unscoped lookup would either return the
  // wrong person's record or fail outright once both exist.
  const site = await resolveSite(req);

  const { data, error } = await db
    .from("promo_hosts")
    .select("id, full_name, phone, status, created_at, site, password_hash")
    .eq("phone", phone)
    .eq("site", site)
    .maybeSingle();

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  // One message for "no such host" and for "wrong password": telling them
  // apart turns this into a roster-enumeration endpoint.
  if (!data || !verifyPassword(password, data.password_hash)) {
    return res.status(401).json({ error: "Wrong number or password" });
  }

  return res.json({ token: issueHostToken(data.id), host: toHostRow(data) });
});

// --- GET /api/sessions/me — everything the host portal renders ---------------

/**
 * The host, their own broadcasts newest first, and — when somebody *else*
 * holds the desk — who and since when. That last field is why the Start button
 * can say what is in the way instead of only refusing.
 */
app.get("/api/sessions/me", async (req, res) => {
  const gate = await hostGuard(req, res);
  if (!gate) return;
  const { db, host } = gate;

  // The host's own site: "somebody else holds the desk" is only true of the
  // desk they share. A broadcast on the other product blocks nothing here.
  const live = await liveSession(db, host.site);

  const { data, error } = await db.rpc("promo_sessions_report", {
    p_host: host.id,
    p_limit: 25,
  });

  if (error) {
    return res.status(500).json({ error: error.message });
  }

  /*
   * Hosts are not shown money — not their takings, not their promotion cost.
   *
   * A host is paid for running a broadcast, not for what it collected, and a
   * live desk that displays a shilling total in front of somebody on camera is
   * a live desk that eventually reads it out. It is also commercially theirs to
   * know only in aggregate: the deposit ledger of a domain is not a promoter's
   * information.
   *
   * Withheld at the source, exactly as it is for a SESSION_MANAGER admin. The
   * fields are absent from the payload rather than hidden by the page, because
   * anything the browser is trusted to conceal, the browser can be made to
   * show. Counts stay — how many people paid, how many signed up — which is
   * what tells a host whether the live worked.
   */
  const sessions = (data ?? []).map((row) =>
    toSessionRow(row, { money: false, spend: true }),
  );

  return res.json({
    host,
    // The host's own open broadcast, with its scoreboard already attached.
    live: sessions.find((row) => row.endedAt === null) ?? null,
    blockedBy:
      live && live.host_id !== host.id
        ? {
            hostName: live.promo_hosts?.full_name ?? "Another host",
            startedAt: live.started_at,
          }
        : null,
    history: sessions.filter((row) => row.endedAt !== null),
  });
});

// --- POST /api/sessions/start — go live -------------------------------------

/**
 * The promo spend is required before the timer starts, and that ordering is
 * the point: it is the denominator of every figure the broadcast will be
 * judged by, and a cost entered afterwards is a cost entered knowing the
 * answer. Zero is allowed — an unpromoted live is a real thing — but it has to
 * be typed.
 */
app.post("/api/sessions/start", async (req, res) => {
  const gate = await hostGuard(req, res);
  if (!gate) return;
  const { db, host } = gate;

  if (host.status !== "ACTIVE") {
    return res
      .status(403)
      .json({ error: "This account is suspended. Speak to your admin." });
  }

  const body = parseBody(req) ?? {};
  const spend = Math.round(Number(body.spendMinor));

  if (!Number.isFinite(spend) || spend < 0 || spend > 100_000_000) {
    return res.status(400).json({ error: "Enter what you spent promoting this live" });
  }

  const { data, error } = await db.rpc("promo_session_start", {
    p_host: host.id,
    p_spend: spend,
  });

  if (error) {
    if (error.message.includes("SESSION_RUNNING")) {
      return res
        .status(409)
        .json({ error: "Somebody is already live. Only one session runs at a time." });
    }
    if (error.message.includes("HOST_SUSPENDED")) {
      return res
        .status(403)
        .json({ error: "This account is suspended. Speak to your admin." });
    }
    if (error.message.includes("BAD_SPEND")) {
      return res.status(400).json({ error: "Enter a valid promotion cost" });
    }
    return res.status(500).json({ error: error.message });
  }

  return res.json({ id: data });
});

// --- POST /api/sessions/end — the host closes their own broadcast ------------

app.post("/api/sessions/end", async (req, res) => {
  const gate = await hostGuard(req, res);
  if (!gate) return;
  const { db, host } = gate;

  const body = parseBody(req) ?? {};
  const sessionId = typeof body.id === "string" ? body.id : null;
  if (!sessionId) {
    return res.status(400).json({ error: "Which session?" });
  }

  // `p_host` scopes the update to this host's own row, so a host holding a
  // valid token still cannot end somebody else's broadcast.
  const { data, error } = await db.rpc("promo_session_end", {
    p_session: sessionId,
    p_by: "HOST",
    p_host: host.id,
  });

  if (error) {
    return res.status(500).json({ error: error.message });
  }
  if (data !== true) {
    return res
      .status(409)
      .json({ error: "That session is already closed." });
  }

  return res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Promo sessions, from the admin's side
// ---------------------------------------------------------------------------

// --- GET /api/admin/sessions — every broadcast, plus the roster --------------

app.get("/api/admin/sessions", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "sessions")) return;

  // Reap across every site before reporting. The console shows all of them, so
  // it cannot use `liveSession`, which is deliberately scoped to one.
  await db.rpc("promo_sessions_reap");

  // `?site=` narrows to one product; absent means both, which is what the
  // console opens on. An unrecognised value is ignored rather than rejected —
  // the filter is a view, and a stale bookmark should show everything rather
  // than an error.
  const requestedSite = (await isSiteId(req.query.site)) ? String(req.query.site) : null;
  const siteScope = scopedSites(req, requestedSite);
  // The report and roster take one site at a time; a multi-site scope is
  // fetched whole and filtered below.
  const filter = siteScope && siteScope.length === 1 ? siteScope[0] : null;

  const [report, roster] = await Promise.all([
    db.rpc("promo_sessions_report", {
      p_host: null,
      p_limit: 200,
      p_site: filter,
    }),
    (filter
      ? db.from("promo_hosts").select("id, full_name, phone, status, created_at, site").eq("site", filter)
      : db.from("promo_hosts").select("id, full_name, phone, status, created_at, site")
    )
      .order("created_at", { ascending: false })
      .limit(200),
  ]);

  if (report.error) {
    return res.status(500).json({ error: report.error.message });
  }
  if (roster.error) {
    return res.status(500).json({ error: roster.error.message });
  }

  const money = roleCan(req.admin.role, "finance");

  return res.json({
    sessions: (report.data ?? [])
      .filter((row) => !siteScope || siteScope.includes(row.site))
      .map((row) => toSessionRow(row, { money })),
    hosts: (roster.data ?? [])
      .filter((row) => !siteScope || siteScope.includes(row.site))
      .map(toHostRow),
    sites: await listSites(),
    /*
     * Whether this caller may manage the roster.
     *
     * The host list itself still goes to every role, and has to: starting a
     * broadcast on somebody's behalf means picking them from a list, and the
     * sessions table names its host on every row. What this flag gates is the
     * roster *surface* — the page of names, numbers and suspend controls — and
     * the route behind it, which now refuses anyone but a super admin.
     */
    canManageHosts: roleCan(req.admin.role, "admins"),
    // The console renders from this rather than inferring from the absent
    // fields, so "no figures" and "figures that happen to be zero" can never be
    // confused for one another.
    money,
  });
});

// --- POST /api/admin/sessions — start one on a host's behalf -----------------

/**
 * The mirror of the force-end: a broadcast opened from the console rather than
 * from the host's phone, for the host who is already live on TikTok and
 * fighting with a login.
 *
 * The spend is still required, because it is the denominator of everything the
 * broadcast is judged by and a cost entered afterwards is a cost entered
 * knowing the answer. It is an *input* here, not a disclosure — a session
 * manager types what they were told the promotion cost, and still cannot see a
 * shilling of what it collected.
 */
app.post("/api/admin/sessions", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "sessions")) return;

  const body = parseBody(req) ?? {};
  const hostId = String(body.hostId ?? "");
  const spend = Number(body.spendMinor);

  if (!hostId) {
    return res.status(400).json({ error: "Choose a host" });
  }
  if (!(await hostAllowed(db, req, res, hostId))) return;
  if (!Number.isFinite(spend) || spend < 0) {
    return res.status(400).json({ error: "Enter what the promotion cost" });
  }

  const { data, error } = await db.rpc("promo_session_start", {
    p_host: hostId,
    p_spend: Math.round(spend),
  });

  if (error) {
    // The function raises these by name so the caller can say something useful
    // rather than relaying a Postgres exception to a browser.
    const message = String(error.message);
    if (message.includes("SESSION_RUNNING")) {
      return res.status(409).json({ error: "A broadcast is already live." });
    }
    if (message.includes("HOST_SUSPENDED")) {
      return res.status(409).json({ error: "That host is suspended." });
    }
    if (message.includes("NO_SUCH_HOST")) {
      return res.status(404).json({ error: "No such host." });
    }
    if (message.includes("BAD_SPEND")) {
      return res.status(400).json({ error: "That promotion cost is not valid." });
    }
    return res.status(500).json({ error: message });
  }

  return res.json({ ok: true, id: data });
});

// --- PATCH /api/admin/sessions/:id — force-end -------------------------------

/**
 * The admin's override, for the host who went offline mid-live or forgot. It
 * is the same SQL the host's own End calls, with `p_host` left null so it
 * reaches any broadcast — and it stamps `ADMIN`, so the record says who closed
 * it. A session that was already closed answers 409 rather than pretending.
 */
app.patch("/api/admin/sessions/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  if (!requireCapability(req, res, "sessions")) return;

  const body = parseBody(req) ?? {};
  if (body.action !== "END") {
    return res.status(400).json({ error: "action must be END" });
  }
  if (adminScope(req)) {
    const { data: row } = await db
      .from("promo_sessions")
      .select("host_id")
      .eq("id", req.params.id)
      .maybeSingle();
    if (!row || !(await hostAllowed(db, req, res, row.host_id))) {
      if (!res.headersSent) res.status(404).json({ error: "No such session." });
      return;
    }
  }

  const { data, error } = await db.rpc("promo_session_end", {
    p_session: req.params.id,
    p_by: "ADMIN",
    p_host: null,
  });

  if (error) {
    return res.status(500).json({ error: error.message });
  }
  if (data !== true) {
    return res.status(409).json({ error: "That session is already closed." });
  }

  return res.json({ ok: true });
});

// --- PATCH /api/admin/hosts/:id — suspend or reinstate ------------------------

/**
 * Suspension is the roster's only control, and it is deliberately not a
 * delete: a host's past broadcasts are the record their pay and the platform's
 * numbers rest on, and removing the person would take the record with them. A
 * suspended host can still sign in and read their own history; they simply
 * cannot open a broadcast.
 */
app.patch("/api/admin/hosts/:id", async (req, res) => {
  const db = await adminGuard(req, res);
  if (!db) return;
  /*
   * `admins`, not `sessions`.
   *
   * Suspending a host is staff management, not desk operation: it decides who
   * may work, which is the same class of decision as suspending an admin and
   * belongs to the same people. An ordinary admin runs the broadcasts; a super
   * admin decides who is on the roster at all.
   */
  if (!requireCapability(req, res, "admins")) return;

  const body = parseBody(req) ?? {};
  const status = body.status;

  if (status !== "ACTIVE" && status !== "SUSPENDED") {
    return res.status(400).json({ error: "status must be ACTIVE or SUSPENDED" });
  }

  const { data, error } = await db
    .from("promo_hosts")
    .update({ status })
    .eq("id", req.params.id)
    .select("id, full_name, phone, status, created_at, site")
    .maybeSingle();

  if (error) {
    return res.status(500).json({ error: error.message });
  }
  if (!data) {
    return res.status(404).json({ error: "No such host" });
  }

  return res.json({ host: toHostRow(data) });
});

// ---------------------------------------------------------------------------
// The VIP demo M-Pesa rail — /api/mpesa/*
// ---------------------------------------------------------------------------

/**
 * The companion M-Pesa clone app stands in for a real handset during a demo:
 * a VIP account deposits and the money leaves the phone's balance; it
 * withdraws and the money arrives back, with no admin queue in between.
 *
 * These are ports of the same routes in the main app under
 * `src/app/api/mpesa/*`. Both copies exist deliberately: the main app's serve
 * a laptop running `npm run dev` (fast, no cold start), these serve a deployed
 * terminal and the handset itself, which has no LAN route to anyone's laptop.
 * They drive one Supabase wallet, so the two can never disagree.
 *
 * The customer-facing pair are gated on the VIP tier read from `profiles`. The
 * phone's own routes (`/account`, `/agent-withdraw`, `/reset`) are open,
 * because the handset has no session to present — what they expose is the demo
 * account's number and a prop balance, and no real balance is reachable
 * through them.
 */

const MIN_DEMO_DEPOSIT_MINOR = 10_000; // KSh 100, matching the dialog.

// --- POST /api/mpesa/link — bind a handset to a VIP account -----------------

/**
 * The one route the phone may call before it has been linked. It takes the
 * four-digit PIN the admin assigned in the console and answers with the
 * `deviceToken` for that wallet, which the handset stores and presents on
 * every later request. Typed once, remembered from then on.
 *
 * A wrong PIN and an unissued PIN get the same answer, deliberately.
 */
app.post("/api/mpesa/link", async (req, res) => {
  if (!supabaseAdmin()) {
    return res
      .status(503)
      .json({ error: "Demo rail unavailable — Supabase is not configured." });
  }

  const pin = String((parseBody(req) ?? {}).pin ?? "");

  let wallet;
  try {
    wallet = await linkDemoWallet(pin);
  } catch (cause) {
    return res.status(503).json({ error: cause.message });
  }

  if (!wallet) {
    return res
      .status(401)
      .json({ error: "Wrong PIN. Please try again.", code: "BAD_PIN" });
  }

  return res.json({ token: wallet.deviceToken, balanceMinor: wallet.balanceMinor });
});

// --- GET /api/mpesa/account — everything the demo phone renders -------------

/**
 * Which customer this is comes from the device token the handset presents, so
 * two phones in the same room read two different wallets and neither can ask
 * for the other's.
 */
app.get("/api/mpesa/account", async (req, res) => {
  const db = supabaseAdmin();
  if (!db) {
    return res
      .status(503)
      .json({ error: "Demo rail unavailable — Supabase is not configured." });
  }

  const gate = await requireHandset(req);
  if (gate.error) {
    return res.status(gate.status).json({ error: gate.error, code: gate.code });
  }
  const { userId } = gate.wallet;

  let wallet;
  try {
    wallet = await readDemoWallet(userId);
  } catch (cause) {
    if (cause instanceof NoDemoWallet) {
      return res.status(401).json({ error: cause.message, code: "NOT_LINKED" });
    }
    return res.status(503).json({ error: cause.message });
  }

  const { data: profile } = await db
    .from("profiles")
    .select("phone, username, live_tier, live_balance")
    .eq("id", userId)
    .maybeSingle();

  if (!profile?.phone) {
    return res.json({ linked: false, profile: null, ...wallet });
  }

  return res.json({
    linked: true,
    profile: {
      phone: localPhone(profile.phone),
      ...splitName(profile.username, profile.phone),
    },
    tradingBalanceMinor: Number(profile.live_balance ?? 0),
    ...wallet,
  });
});

// --- POST /api/mpesa/deposit — VIP deposit, settled against the phone -------

/**
 * Where the Standard path raises a real STK push and waits for PayHero's
 * callback, this debits the demo wallet and settles immediately.
 *
 * The debit happens first. If booking or settling the deposit then fails the
 * phone is refunded, so a failure cannot leave the demo down a balance it
 * never traded with.
 */
app.post("/api/mpesa/deposit", async (req, res) => {
  const gate = await requireVipCaller(req);
  if (gate.error) return res.status(gate.status).json({ error: gate.error });
  const { db, userId, depositPhone } = gate.caller;

  const parsed = readAmountMinor(parseBody(req), MIN_DEMO_DEPOSIT_MINOR);
  if (parsed.error) return res.status(parsed.status).json({ error: parsed.error });
  const { amountMinor } = parsed;

  const reference = demoReference();

  // --- Take it off the phone ----------------------------------------------
  let balanceMinor;
  try {
    const { state } = await moveDemoFunds({
      userId,
      kind: "DEPOSIT",
      amountMinor,
      direction: "OUT",
      title: "Pay to Venti",
      subtitle: "Trading deposit",
      reference,
    });
    balanceMinor = state.balanceMinor;
  } catch (cause) {
    if (cause instanceof InsufficientDemoFunds) {
      return res
        .status(400)
        .json({ error: "You do not have enough money in your M-PESA account." });
    }
    if (cause instanceof NoDemoWallet) {
      return res.status(409).json({ error: cause.message });
    }
    return res.status(500).json({ error: "Could not reach your M-PESA account" });
  }

  const refund = () =>
    moveDemoFunds({
      userId,
      kind: "DEPOSIT",
      amountMinor,
      direction: "IN",
      title: "Reversal — Venti",
      subtitle: "Deposit could not be completed",
    }).catch(() => undefined);

  // --- Put it on the live balance -----------------------------------------
  const { data: eventId, error: startError } = await db.rpc("deposit_start", {
    p_user: userId,
    p_amount: amountMinor,
    p_phone: depositPhone,
  });

  if (startError || typeof eventId !== "string") {
    await refund();
    return res.status(500).json({ error: "Could not start the deposit" });
  }

  const { data: settled, error: settleError } = await db.rpc("deposit_settle", {
    p_event: eventId,
    p_success: true,
    p_reference: reference,
    p_failure: null,
  });

  if (settleError || settled !== true) {
    await db.rpc("deposit_settle", {
      p_event: eventId,
      p_success: false,
      p_reference: null,
      p_failure: "Demo rail could not settle",
    });
    await refund();
    return res.status(500).json({ error: "Could not complete the deposit" });
  }

  // An M-PESA-style confirmation, quoting the handset's new balance.
  smsDeposit({ db, userId, phone: depositPhone, reference, amountMinor, balanceMinor });
  return res.json({ id: eventId, reference, balanceMinor });
});

// --- POST /api/mpesa/withdraw — pays a VIP withdrawal onto the phone --------

/**
 * The request itself is raised by the browser through `withdrawal_request`,
 * which debits the live balance and books a PENDING event atomically. This
 * route is the payout half: on the Standard path an admin sends the money by
 * hand, and on the demo rail the phone plays that part.
 *
 * The body carries only the event id. Amount and recipient are read from the
 * booked row, never from the request, so the caller cannot ask to be paid more
 * than they queued.
 */
app.post("/api/mpesa/withdraw", async (req, res) => {
  const gate = await requireVipCaller(req);
  if (gate.error) return res.status(gate.status).json({ error: gate.error });
  const { db, userId, depositPhone } = gate.caller;

  const eventId = String(parseBody(req)?.eventId ?? "");
  if (!eventId) return res.status(400).json({ error: "Missing withdrawal id" });

  const { data: event } = await db
    .from("cash_events")
    .select("id, user_id, kind, status, amount_minor")
    .eq("id", eventId)
    .maybeSingle();

  if (!event || event.user_id !== userId) {
    return res.status(404).json({ error: "Withdrawal not found" });
  }
  if (event.kind !== "WITHDRAWAL" || event.status !== "PENDING") {
    return res.status(409).json({ error: "That withdrawal is no longer pending" });
  }

  const amountMinor = Number(event.amount_minor);
  const reference = demoReference();

  // --- Money onto the phone ------------------------------------------------
  let balanceMinor;
  try {
    const { state } = await moveDemoFunds({
      userId,
      kind: "WITHDRAWAL",
      amountMinor,
      direction: "IN",
      title: "Receive from Venti",
      subtitle: "Trading withdrawal",
      reference,
    });
    balanceMinor = state.balanceMinor;
  } catch (cause) {
    if (cause instanceof NoDemoWallet) {
      return res.status(409).json({ error: cause.message });
    }
    return res.status(500).json({ error: "Could not reach your M-PESA account" });
  }

  // --- Approve the request -------------------------------------------------
  const { data: decided, error } = await db.rpc("withdrawal_decide", {
    p_event: eventId,
    p_approve: true,
    p_reference: reference,
    p_reason: null,
  });

  if (error || decided !== true) {
    // The payout never happened, so take it back off the phone rather than
    // leave the demo showing money against a request still in the queue.
    await moveDemoFunds({
      userId,
      kind: "WITHDRAWAL",
      amountMinor,
      direction: "OUT",
      title: "Reversal — Venti",
      subtitle: "Withdrawal could not be completed",
    }).catch(() => undefined);

    return res.status(500).json({ error: "Could not complete the withdrawal" });
  }

  smsWithdrawal({ db, userId, phone: depositPhone, reference, amountMinor, balanceMinor });
  return res.json({ reference, balanceMinor });
});

// --- POST /api/mpesa/agent-withdraw — the phone's own agent withdrawal ------

/**
 * Nothing to do with the trading account: this is the demo phone spending its
 * demo balance at a demo agent. It lives here only so that one wallet remains
 * the single balance both apps read — a withdrawal made on the handset has to
 * be visible the next time the terminal deposits, or the two drift apart
 * mid-demo.
 */
app.post("/api/mpesa/agent-withdraw", async (req, res) => {
  const gate = await requireHandset(req);
  if (gate.error) {
    return res.status(gate.status).json({ error: gate.error, code: gate.code });
  }
  const { userId } = gate.wallet;

  const body = parseBody(req);
  if (!body) return res.status(400).json({ error: "Malformed request body" });

  const amountMinor = Math.round(Number(body.amountMinor));
  const chargeMinor = Math.round(Number(body.chargeMinor ?? 0));
  const agentNumber = String(body.agentNumber ?? "");
  const agentName = String(body.agentName ?? "Agent");

  if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
    return res.status(400).json({ error: "Enter an amount" });
  }
  if (!Number.isFinite(chargeMinor) || chargeMinor < 0) {
    return res.status(400).json({ error: "Bad charge" });
  }

  try {
    const { state, tx } = await moveDemoFunds({
      userId,
      kind: "AGENT_WITHDRAWAL",
      amountMinor: amountMinor + chargeMinor,
      direction: "OUT",
      title: `Withdraw from ${agentName}`,
      subtitle: agentNumber ? `Agent ${agentNumber}` : "Agent withdrawal",
    });

    return res.json({
      reference: tx.reference,
      balanceMinor: state.balanceMinor,
      at: tx.at,
    });
  } catch (cause) {
    if (cause instanceof InsufficientDemoFunds) {
      return res.status(400).json({
        error:
          "You do not have enough money in your M-PESA account to complete this transaction.",
        code: "INSUFFICIENT_FUNDS",
      });
    }
    if (cause instanceof NoDemoWallet) {
      return res.status(401).json({ error: cause.message, code: "NOT_LINKED" });
    }
    return res.status(500).json({ error: "Could not complete the withdrawal" });
  }
});

// --- POST /api/mpesa/reset — one handset back to its opening balance --------

/**
 * For rehearsing: run the demo, reset, run it again in front of the room. The
 * handset identifies itself with its device token, so a reset clears that one
 * wallet and leaves every other phone in the room alone. The token survives,
 * so the phone stays linked.
 */
app.post("/api/mpesa/reset", async (req, res) => {
  const gate = await requireHandset(req);
  if (gate.error) {
    return res.status(gate.status).json({ error: gate.error, code: gate.code });
  }

  const wanted = Math.round(Number((parseBody(req) ?? {}).balanceMinor));
  const balanceMinor = Number.isFinite(wanted) && wanted >= 0 ? wanted : undefined;

  try {
    return res.json(await resetDemoWallet(gate.wallet.userId, balanceMinor));
  } catch (cause) {
    if (cause instanceof NoDemoWallet) {
      return res.status(401).json({ error: cause.message, code: "NOT_LINKED" });
    }
    return res.status(503).json({ error: cause.message });
  }
});

// ---------------------------------------------------------------------------

const port = Number(process.env.PORT) || 8790;
app.listen(port, () => {
  console.log(
    `venti-payments listening on :${port} — supabase ${isDbConfigured() ? "ok" : "MISSING"}, payhero ${isPayHeroConfigured() ? "ok" : "MISSING"}`,
  );
});
