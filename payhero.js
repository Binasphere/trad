import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * PayHero (payhero.co.ke) — M-Pesa STK push.
 *
 * A near-verbatim port of `src/lib/payments/payhero.ts` from the main Venti
 * repository, with one difference: secrets come from the environment only.
 * This service runs on Render, where env vars are the native way to configure
 * a deployment, so the `secrets.local.json` fallback the main repo carries for
 * env-less hosts has no job here.
 *
 * Deposits work like this:
 *
 *   1. `POST /api/payments/deposit` books a PENDING cash event and calls
 *      {@link stkPush}. PayHero raises the M-Pesa prompt on the customer's
 *      handset.
 *   2. The customer enters their PIN. PayHero POSTs the result to our callback
 *      URL, which settles the event and credits the balance — or marks it
 *      FAILED.
 *
 * The credentials are the API username/password pair from the PayHero
 * dashboard (Settings → API Keys), sent as HTTP Basic auth. They authorise
 * charges against your PayHero account, so they are secrets: this repository
 * must stay private, and the values themselves belong in Render's environment
 * dashboard, never in a commit.
 *
 * `PAYHERO_CHANNEL_ID` is the numeric id of the payment channel (your till /
 * paybill) under Payment Channels → My Payment Channels.
 */

const PAYHERO_ENDPOINT = "https://backend.payhero.co.ke/api/v2/payments";

/**
 * Credential groups. The sites on /superadmin (venti, candix) can run on their
 * own PayHero account so their money never mixes with the /admin sites'. A
 * group's variables carry a suffix — PAYHERO_USERNAME_SUPER — and `group` is
 * "SUPER" or "" (the plain, unsuffixed names). A group with no suffixed
 * variables set falls back to the plain ones, so nothing breaks before the
 * second account is configured.
 */
// Once a group has its own PAYHERO_USERNAME it uses ONLY its own variables: an unset
// _SUPER value stays empty rather than quietly borrowing the other account's.
const pick = (name, group) =>
  group && process.env[`PAYHERO_USERNAME_${group}`]
    ? process.env[`${name}_${group}`] || ""
    : process.env[name] || "";

const username = (group) => pick("PAYHERO_USERNAME", group);
const password = (group) => pick("PAYHERO_PASSWORD", group);
const channelId = (group) => Number(pick("PAYHERO_CHANNEL_ID", group)) || 0;

export function isPayHeroConfigured(group = "") {
  return Boolean(username(group) && password(group) && channelId(group));
}

function basicAuth(group) {
  return `Basic ${Buffer.from(`${username(group)}:${password(group)}`).toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Callback URL signing
// ---------------------------------------------------------------------------

/**
 * The callback endpoint is necessarily unauthenticated — PayHero is the
 * caller — but it must not be *forgeable*: a customer knows their own pending
 * event id (RLS lets them read their row), and an unsigned callback would let
 * them "confirm" a deposit they never paid. So the URL we hand PayHero carries
 * an HMAC of the event id under a key no customer holds, and the callback
 * route refuses anything whose signature does not verify.
 */
function callbackKey() {
  return process.env.AUTH_SECRET || password();
}

export function signCallback(eventId) {
  return createHmac("sha256", callbackKey()).update(eventId).digest("base64url");
}

export function verifyCallback(eventId, signature) {
  const expected = Buffer.from(signCallback(eventId));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// ---------------------------------------------------------------------------
// STK push
// ---------------------------------------------------------------------------

/**
 * Raises the M-Pesa prompt.
 *
 * `amountKes` is whole shillings — PayHero takes integer KES, which is why the
 * deposit route insists the minor-unit amount divides by 100. The phone goes
 * in normalised `2547XXXXXXXX` form; `reference` is our cash-event id and is
 * what the callback hands back as `ExternalReference`.
 *
 * Resolves `{ ok: true, checkoutId }` or `{ ok: false, error }`.
 */
export async function stkPush({ amountKes, phone, reference, callbackUrl, group = "" }) {
  let response;
  try {
    response = await fetch(PAYHERO_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: basicAuth(group),
      },
      body: JSON.stringify({
        amount: amountKes,
        phone_number: phone,
        channel_id: channelId(group),
        provider: "m-pesa",
        external_reference: reference,
        callback_url: callbackUrl,
      }),
      // A hung payment gateway must not hold the route open indefinitely.
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, error: "Could not reach the payment provider" };
  }

  const body = await response.json().catch(() => ({}));

  if (!response.ok || body.success === false) {
    return {
      ok: false,
      error:
        body.error_message ??
        body.message ??
        `Payment provider refused the request (${response.status})`,
    };
  }

  return { ok: true, checkoutId: body.CheckoutRequestID ?? null };
}

// ---------------------------------------------------------------------------
// Callback payload
// ---------------------------------------------------------------------------

/** Whether a callback payload reports a completed payment. */
export function callbackSucceeded(payload) {
  const inner = payload?.response;
  return Boolean(
    inner && (inner.ResultCode === 0 || inner.Status === "Success"),
  );
}

/**
 * A read-only liveness probe: the service wallet's balance. Proves the
 * credentials and the connection without moving money.
 */
export async function payHeroStatus(group = "") {
  if (!isPayHeroConfigured(group)) return { ok: false, detail: "Not configured" };
  const response = await fetch(
    "https://backend.payhero.co.ke/api/v2/wallets?wallet_type=service_wallet",
    { headers: { Authorization: basicAuth(group) }, signal: AbortSignal.timeout(8000) },
  );
  if (response.status === 401 || response.status === 403) {
    return { ok: false, detail: "Credentials refused" };
  }
  if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
  const body = await response.json().catch(() => null);
  const balance = body?.available_balance ?? body?.balance ?? body?.data?.available_balance;
  return { ok: true, detail: balance !== undefined ? `Service wallet KSh ${balance}` : "Reachable" };
}
