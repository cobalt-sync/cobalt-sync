import { passkeyName, recoveryLink } from "../../shared/recovery.mjs";
import { validId } from "../../shared/wire.mjs";
import { sha256Hex } from "../../shared/crypto.mjs";
import { productName } from "../../shared/product.mjs";
import { renderSVG } from "uqr";
import { VaultError } from "./vault.mjs";
import {
  setupLink,
  serverAllowed,
  memberShape,
} from "../../shared/pairing.mjs";
import * as pages from "./pages.mjs";

// HTTP routes as a fetch-style handler: (Request) => Response. Runs on Node's
// built-in Request/Response today and unchanged in a Cloudflare Worker.
//
//   GET  /              setup page (empty server) or dashboard
//   POST /setup         check a setup code, show the QR and link
//   POST /v1/claim      first device becomes owner (setup code)
//   POST /v1/invite     fetch an encrypted invite (proof of link)
//   POST /v1/join       redeem an invite with a new device
//   POST /v1/session    trade a one-time sign-in link for a cookie
//   GET  /v1/admin      dashboard data (cookie)
//   POST /v1/admin/...  remove a device, revoke an invite (cookie)
//   POST /v1/vault      this server's vault id (for recovery)
//   POST /v1/recover    add a device with the recovery key
//   GET  /v1/auth       which sign-in factors exist
//   POST /v1/auth/passkey/options|verify   sign in, or approve a new device
//   POST /v1/admin/passkey/... /v1/admin/totp/...   manage factors (cookie)
//   GET  /approve       approve a new device with a passkey
//   GET  /health        204, or 503 if stored data is damaged

// A browser assertion approving a specific invitation must never double as
// a dashboard login, or approval for a different invitation.
function passkeyPurpose({ purpose = "signin", invite }) {
  if (purpose === "signin" && invite === undefined) return "signin";
  if (purpose === "connect" && invite === undefined) return "connect";
  if (purpose === "approve" && validId(invite)) return "approve:" + invite;
  throw new VaultError(400, "Invalid passkey request");
}
const cookieName = "cobalt_sync_session";
const json = (status, data, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      ...pages.security,
      ...headers,
    },
  });
const html = (body, status = 200) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", ...pages.security },
  });
const asset = (body, type) =>
  new Response(body, {
    headers: {
      "content-type": type,
      ...pages.security,
      "cache-control": "max-age=300",
    },
  });

/** Small fixed-window limiter for unauthenticated attempts, per client. */
export function limiter(perMinute = 30) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.start > 60_000) {
      if (hits.size > 10_000) hits.clear();
      hits.set(key, { start: now, count: 1 });
      return true;
    }
    return ++entry.count <= perMinute;
  };
}

/**
 * @param {object} o
 * @param {object} o.vault  from openVault
 * @param {object} o.storage
 * @param {string} [o.publicUrl] how devices reach this server
 * @param {() => boolean} o.healthy
 */
export function api({
  vault,
  storage,
  publicUrl,
  guided = false,
  healthy,
  log = console,
}) {
  const allow = limiter();
  // A busy round of device pairing polls must not lock an owner out of
  // recovery. Keep the read-only ticket checks and actual proofs separate.
  const allowTicket = limiter();
  // A device waiting for a number match polls this route. Keep those reads
  // separate from dashboard sign-in and device removal.
  const allowOwner = limiter(60);
  const allowOwnerProof = limiter(12);
  const allowInvite = limiter();
  const allowDeviceRequests = limiter(90);
  const allowRecovery = limiter(8);
  const allowLookup = limiter(12);
  // Where devices should connect. Behind a TLS proxy without PUBLIC_URL,
  // trust the proxy's scheme only for building links shown to this visitor.
  const base = (request) => {
    if (publicUrl) return publicUrl;
    const u = new URL(request.url);
    if (request.headers.get("x-forwarded-proto") === "https")
      u.protocol = "https:";
    return u.origin;
  };
  const cookieToken = (request) =>
    new RegExp("(?:^|;\\s*)" + cookieName + "=([A-Za-z0-9_-]+)").exec(
      request.headers.get("cookie") ?? "",
    )?.[1];
  const session = (request) => vault.session(cookieToken(request));
  const passkeyPlace = (request) => {
    const origin = base(request);
    return { origin, rpID: new URL(origin).hostname };
  };
  const setCookie = (request, s) => {
    const secure =
      new URL(request.url).protocol === "https:" ||
      request.headers.get("x-forwarded-proto") === "https";
    return `${cookieName}=${s.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${12 * 3600}${secure ? "; Secure" : ""}`;
  };
  async function body(request) {
    if (
      !(request.headers.get("content-type") ?? "").startsWith(
        "application/json",
      )
    )
      throw new VaultError(415, "Expected JSON");
    const text = await request.text();
    if (text.length > 16_384) throw new VaultError(413, "Too large");
    return JSON.parse(text);
  }

  async function authenticatorSetup(f, request) {
    const { secret, uri } = await f.totpStart(new URL(base(request)).host);
    return json(200, { secret, uri, qr: renderSVG(uri, { border: 1 }) });
  }

  async function route(request, client, setupOwner) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;
    const limited = () => {
      if (!allow(client))
        throw new VaultError(429, "Too many attempts. Wait a minute.");
    };

    if (pathname === "/health")
      return new Response(null, { status: healthy() ? 204 : 503 });
    if (method === "GET" && pathname === "/app.css")
      return asset(pages.css, "text/css");
    if (method === "GET" && pathname === "/app.js")
      return asset(pages.js, "text/javascript");
    if (method === "GET" && pathname === "/verify")
      return html(pages.verifyOwner());
    const ownerStep = /^\/v1\/owner\/(info|options|verify)$/.exec(
      pathname,
    )?.[1];
    if (method === "POST" && ownerStep) {
      if (request.headers.get("x-cobalt-sync") !== "1")
        throw new VaultError(403, "Forbidden");
      const allowed = ownerStep === "verify" ? allowOwnerProof : allowOwner;
      if (!allowed(client))
        throw new VaultError(429, "Too many attempts. Wait a minute.");
      return json(
        200,
        await vault.verifyOwner(
          await body(request),
          ownerStep,
          passkeyPlace(request),
        ),
      );
    }
    if (method === "GET" && pathname === "/approve")
      return html(pages.approve());
    if (method === "GET" && (pathname === "/" || pathname === "/dashboard")) {
      if (!vault.fixed && !vault.claimed) {
        if (!guided) return html(pages.setupForm());
        if (!setupOwner) return html(pages.setupRestricted(), 403);
        const { passkeys, totp } = await vault.factors.summary();
        return html(pages.setupWelcome(passkeys.length > 0, totp));
      }
      if (url.searchParams.has("connect"))
        return html(
          pages.connect((await vault.factors.summary()).passkeys.length > 0),
        );
      return html(pages.dashboard());
    }
    if (
      method === "POST" &&
      (pathname === "/v1/setup/options" ||
        pathname === "/v1/setup/finish" ||
        pathname === "/v1/setup/totp/start")
    ) {
      limited();
      if (
        !guided ||
        !setupOwner ||
        request.headers.get("origin") !== publicUrl ||
        request.headers.get("x-cobalt-sync") !== "1"
      )
        throw new VaultError(
          403,
          "Open this server with the configured Tailscale account.",
        );
      const { response, enroll, code: otp } = await body(request);
      // Enrollment, QR renewal and a first-device claim must never race.
      return vault.serialize(async () => {
        const f = vault.factors;
        const canEnroll = !(await f.enabled());
        if (vault.fixed || vault.claimed || enroll !== canEnroll)
          throw new VaultError(
            409,
            "Setup changed. Refresh this page to continue.",
          );
        const place = passkeyPlace(request);
        const purpose = "first-device";
        if (pathname === "/v1/setup/totp/start") {
          if (!canEnroll)
            throw new VaultError(409, "You already have a sign-in method.");
          return authenticatorSetup(f, request);
        }
        if (pathname === "/v1/setup/options")
          return json(
            200,
            enroll
              ? await f.registerOptions({
                  ...place,
                  userName: productName + " owner",
                  first: true,
                })
              : await f.signInOptions({ ...place, purpose }),
          );
        if (otp !== undefined) {
          if (enroll) await f.totpConfirm(otp);
          else if (!(await f.totpUse(otp)))
            throw new VaultError(
              403,
              "Enter a fresh code from your authenticator app.",
            );
        } else if (enroll) {
          await f.register({
            ...place,
            response,
            name: "Owner passkey",
            first: true,
          });
        } else await f.signIn({ ...place, response, purpose });
        const { code, expires } = await vault.firstDeviceCode();
        const link = setupLink(publicUrl, code);
        return json(200, { link, qr: renderSVG(link, { border: 1 }), expires });
      });
    }
    if (method === "POST" && pathname === "/setup") {
      if (guided) return html(pages.setupRestricted(), 403);
      limited();
      if (vault.fixed || vault.claimed)
        return Response.redirect(new URL("/", url), 303);
      const form = new URLSearchParams((await request.text()).slice(0, 1024));
      const code = form.get("code");
      const expires = await vault.setupExpiry(code);
      if (!expires)
        return html(
          pages.setupForm(
            "That code is wrong or has expired. Check the latest server log.",
          ),
          403,
        );
      const server = base(request);
      if (!serverAllowed(server))
        return html(
          pages.setupForm(
            "Devices need HTTPS to reach this address. Put the server behind HTTPS, or set PUBLIC_URL.",
          ),
          400,
        );
      const link = setupLink(server, code);
      return html(
        pages.setupReady({ link, qr: renderSVG(link, { border: 1 }), expires }),
      );
    }

    if (method === "POST" && pathname === "/v1/claim") {
      limited();
      if (guided && !setupOwner)
        throw new VaultError(
          403,
          "Connect this device with the configured Tailscale account.",
        );
      const { code, space, member, recovery } = await body(request);
      await vault.claim({ code, space, member, recovery });
      log.info?.("Set up by", member.label || "a device");
      return json(200, { ok: true });
    }
    if (method === "POST" && pathname === "/v1/invite") {
      if (!allowInvite(client))
        throw new VaultError(429, "Too many invite checks. Wait a minute.");
      const { id, auth, code, request: scan } = await body(request);
      return json(200, await vault.readInvite(id, auth, code, scan));
    }
    if (method === "POST" && pathname === "/v1/device-request") {
      if (!allowDeviceRequests(client))
        throw new VaultError(429, "Wait a minute and try again.");
      return json(200, await vault.deviceRequest(await body(request)));
    }
    if (method === "POST" && pathname === "/v1/vault") {
      if (!vault.claimed || vault.fixed)
        return json(404, { error: "This server isn’t set up yet" });
      const { ticket, lookup, passkey } = await body(request);
      if (lookup !== undefined && !allowLookup(client))
        throw new VaultError(429, "Too many passkey checks. Wait a minute.");
      if (ticket !== undefined && !allowTicket(client))
        throw new VaultError(429, "Too many code checks. Wait a minute.");
      const info = await vault.recoveryInfo(ticket, lookup);
      return json(
        200,
        passkey === true ? { ...info, directRecovery: true } : info,
      );
    }
    if (method === "POST" && pathname === "/v1/recover") {
      if (!allowRecovery(client))
        throw new VaultError(429, "Too many recovery attempts. Wait a minute.");
      const { auth, member, ticket } = await body(request);
      const history = await vault.recover({ auth, member, ticket });
      log.info?.(
        "Device added with the recovery key:",
        memberShape(member) ? member.label : "?",
      );
      return json(200, { ok: true, ...history });
    }
    if (method === "GET" && pathname === "/v1/auth") {
      const f = await vault.factors.summary();
      return json(200, {
        claimed: vault.claimed,
        passkeys: f.passkeys.length > 0,
        totp: f.totp,
      });
    }
    if (guided && !vault.claimed && !vault.fixed)
      return json(403, { error: "Finish setup in your browser first." });
    if (method === "POST" && pathname === "/v1/auth/passkey/options") {
      limited();
      return json(
        200,
        await vault.factors.signInOptions({
          ...passkeyPlace(request),
          purpose: passkeyPurpose(await body(request)),
        }),
      );
    }
    if (method === "POST" && pathname === "/v1/auth/passkey/verify") {
      limited();
      const { response, purpose, invite } = await body(request);
      // This assertion only requests an introduction. No dashboard session
      // or vault access. The owner must still approve the new device.
      if (purpose === "connect") {
        const place = passkeyPlace(request);
        if (
          request.headers.get("origin") !== place.origin ||
          request.headers.get("x-cobalt-sync") !== "1" ||
          !serverAllowed(place.origin)
        )
          throw new VaultError(403, "Open this server in your browser.");
        if (!allowTicket(client))
          throw new VaultError(429, "Too many requests. Wait a minute.");
        const ticket = await vault.recoveryTicket({
          response,
          ...place,
          purpose: passkeyPurpose({ purpose, invite }),
        });
        return json(200, {
          link: recoveryLink(place.origin, ticket),
          until: ticket.until,
        });
      }
      await vault.serialize(() =>
        vault.factors.signIn({
          response,
          ...passkeyPlace(request),
          purpose: passkeyPurpose({ purpose, invite }),
        }),
      );
      if (purpose === "approve") {
        await vault.approveInvite(invite);
        return json(200, { ok: true });
      }
      const s = await vault.passkeySession(response.id);
      return json(200, { ok: true }, { "set-cookie": setCookie(request, s) });
    }
    if (method === "POST" && pathname === "/v1/join") {
      limited();
      const { id, auth, member, sig } = await body(request);
      const history = await vault.join(id, auth, member, sig);
      return json(200, { ok: true, space: vault.space, ...history });
    }
    if (method === "POST" && pathname === "/v1/session") {
      limited();
      const { token, code } = await body(request);
      const s = await vault.startSession(token, code);
      return json(200, { ok: true }, { "set-cookie": setCookie(request, s) });
    }
    if (pathname.startsWith("/v1/admin") || pathname === "/v1/logout") {
      const me = await session(request);
      if (!me) return json(401, { error: "Signed out" });
      if (method === "POST") {
        // Custom header: browsers only send it from this origin's own script.
        if (request.headers.get("x-cobalt-sync") !== "1")
          return json(403, { error: "Forbidden" });
        const data = await body(request);
        const f = vault.factors;
        // Changing sign-in security is for owners only.
        const owners = () => {
          if (!me.owner)
            throw new VaultError(
              403,
              "Only owners can change sign-in security",
            );
        };
        // A cookie alone must not be enough to replace an existing factor
        // with one controlled by the caller and then approve a removal.
        const securityPurpose = (path, id) =>
          "security:" +
          sha256Hex(cookieToken(request), JSON.stringify([path, id ?? null]));
        const keyName = () => {
          const name = passkeyName(data.name);
          if (!name)
            throw new VaultError(400, "Use a name with 1 to 40 characters.");
          return name;
        };
        // An unlocked device can request a dashboard link. It must not be
        // able to nominate its own first verification method.
        const requireEnrollmentAccess = async () => {
          owners();
          const enabled = await f.enabled();
          if (!enabled && me.device !== "operator")
            throw new VaultError(
              403,
              "Use a one-time sign-in link from the server to set up your first sign-in method.",
            );
          return enabled;
        };
        const changeSecurity = async (run) => {
          owners();
          limited();
          await vault.serialize(async () => {
            if (!(await session(request))?.owner)
              throw new VaultError(403, "Sign in again");
            const enabled = await requireEnrollmentAccess();
            if (!enabled && pathname.startsWith("/v1/admin/recovery-passkey/"))
              throw new VaultError(
                403,
                "Add a sign-in passkey or authenticator app first.",
              );
            if (enabled) {
              if (data.proof?.response) {
                await f.signIn({
                  ...passkeyPlace(request),
                  response: data.proof.response,
                  purpose: securityPurpose(pathname, data.id),
                });
              } else if (!(await f.totpUse(data.proof?.code))) {
                throw new VaultError(
                  403,
                  "Confirm with an existing sign-in method.",
                );
              }
            }
            await run();
          });
        };
        switch (pathname) {
          case "/v1/admin/add-device": {
            owners();
            if (!allowTicket(client))
              throw new VaultError(429, "Too many codes. Wait a minute.");
            const server = base(request);
            if (!serverAllowed(server))
              throw new VaultError(400, "Check the public server address.");
            const ticket = await vault.recoveryTicket();
            const link = recoveryLink(server, ticket);
            return json(200, {
              link,
              qr: renderSVG(link, { border: 1 }),
              until: ticket.until,
            });
          }
          case "/v1/admin/security/options":
            owners();
            limited();
            return json(
              200,
              await f.signInOptions({
                ...passkeyPlace(request),
                purpose: securityPurpose(data.path, data.id),
              }),
            );
          case "/v1/admin/remove/options":
            owners();
            limited();
            if (!vault.key(data.device))
              throw new VaultError(404, "Device not found");
            return json(
              200,
              await f.signInOptions({
                ...passkeyPlace(request),
                purpose:
                  "remove:" + sha256Hex(cookieToken(request), ":", data.device),
              }),
            );
          case "/v1/admin/remove":
            owners();
            limited();
            if (data.response) {
              await vault.serialize(() =>
                f.signIn({
                  ...passkeyPlace(request),
                  response: data.response,
                  purpose:
                    "remove:" +
                    sha256Hex(cookieToken(request), ":", data.device),
                }),
              );
            } else if (!data.code || !(await f.totpUse(data.code))) {
              throw new VaultError(
                403,
                "Confirm removal with a fresh passkey or authenticator code.",
              );
            }
            await vault.remove(me.device, data.device);
            break;
          case "/v1/admin/revoke":
            await vault.revoke(me.device, data.id);
            break;
          case "/v1/admin/passkey/options":
            await requireEnrollmentAccess();
            return json(
              200,
              await f.registerOptions({
                ...passkeyPlace(request),
                userName: `${productName} · ` + passkeyPlace(request).rpID,
              }),
            );
          case "/v1/admin/passkey/add":
            await changeSecurity(() =>
              f.register({
                response: data.response,
                name: data.name,
                ...passkeyPlace(request),
              }),
            );
            break;
          case "/v1/admin/passkey/rename":
            await changeSecurity(() => f.passkeyRename(data.id, keyName()));
            break;
          case "/v1/admin/recovery-passkey/rename":
            await changeSecurity(() =>
              vault.changeRecoveryPasskey(data.id, keyName()),
            );
            break;
          case "/v1/admin/recovery-passkey/remove":
            await changeSecurity(() => vault.changeRecoveryPasskey(data.id));
            break;
          case "/v1/admin/passkey/remove":
            await changeSecurity(() => f.passkeyRemove(data.id));
            break;
          case "/v1/admin/totp/start":
            await requireEnrollmentAccess();
            return authenticatorSetup(f, request);
          case "/v1/admin/totp/confirm":
            await changeSecurity(() => f.totpConfirm(data.code));
            break;
          case "/v1/admin/totp/remove":
            await changeSecurity(() => f.totpRemove());
            break;
          case "/v1/logout":
            await vault.endSession(cookieToken(request));
            return json(
              200,
              { ok: true },
              { "set-cookie": `${cookieName}=; Path=/; Max-Age=0` },
            );
          default:
            return json(404, { error: "Not found" });
        }
        return json(200, { ok: true });
      }
      if (method === "GET" && pathname === "/v1/admin")
        return json(200, {
          me: me.device,
          pending: vault.pending,
          epoch: vault.epoch,
          owner: me.owner,
          members: vault.roster() ?? [],
          invites: await vault.invites(),
          storage: {
            events: await storage.head(),
            log: storage.log,
            blobs: storage.blobs,
          },
          security: me.owner
            ? { ...(await vault.securitySummary()), current: me.passkeyId }
            : undefined,
        });
    }
    return json(404, { error: "Not found" });
  }

  return async (request, client = "", setupOwner = false) => {
    try {
      return await route(request, client, setupOwner);
    } catch (error) {
      if (error instanceof VaultError)
        return json(error.status, { error: error.message });
      if (error instanceof SyntaxError)
        return json(400, { error: "Invalid JSON" });
      log.error("HTTP error:", error.message);
      return json(500, { error: "Server error" });
    }
  };
}
