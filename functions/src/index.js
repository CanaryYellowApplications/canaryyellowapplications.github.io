import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import { getApps, initializeApp } from "firebase-admin/app";
import { getAppCheck } from "firebase-admin/app-check";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, Timestamp, getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions";
import { defineBoolean, defineSecret, defineString } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";

import { createCampaignManagerHandler } from "./campaign_manager.js";
import { redeemCampaignToken, validateCampaignToken } from "./core.js";
import { exchangeDesktopCode } from "./desktop.js";
import { isServiceError, ServiceError } from "./errors.js";
import { createFirestoreRepository } from "./repository.js";
import {
  createRateLimiter,
  requestSubject,
  requireAppCheck,
  requirePromoAdmin,
} from "./security.js";

if (getApps().length === 0) {
  initializeApp();
}

const db = getFirestore();
const auth = getAuth();
const appCheck = getAppCheck();
const repository = createFirestoreRepository(db);

const rateLimitPepper = defineSecret("PROMO_RATE_LIMIT_PEPPER");
const adminDashboardPassword = defineSecret("PROMO_ADMIN_DASHBOARD_PASSWORD");
const allowedOrigins = defineString("PROMO_ALLOWED_ORIGINS", {
  default:
    "https://canaryyellowapplications.com,https://www.canaryyellowapplications.com,http://localhost:5000,http://127.0.0.1:5000",
});
const adminEmails = defineString("PROMO_ADMIN_EMAILS", {
  default: "",
});
const enforceAppCheck = defineBoolean("PROMO_REQUIRE_APP_CHECK", {
  default: false,
});

function originAllowlist() {
  return new Set(
    allowedOrigins
      .value()
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
  );
}

function adminEmailAllowlist() {
  return new Set(
    adminEmails
      .value()
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

function setResponseHeaders(request, response) {
  response.set("Cache-Control", "no-store, no-cache, max-age=0, must-revalidate");
  response.set("Pragma", "no-cache");
  response.set("Expires", "0");
  response.set("X-Content-Type-Options", "nosniff");
  response.set("X-Frame-Options", "DENY");
  response.set("Referrer-Policy", "no-referrer");
  response.set("Vary", "Origin");

  const origin = request.get("origin");
  if (origin && originAllowlist().has(origin)) {
    response.set("Access-Control-Allow-Origin", origin);
    response.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.set(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, X-Firebase-AppCheck",
    );
    response.set("Access-Control-Max-Age", "3600");
  }
}

function assertAllowedOrigin(request) {
  const origin = request.get("origin");
  if (origin && !originAllowlist().has(origin)) {
    throw new ServiceError("origin_not_allowed", 403);
  }
}

function pathFor(request) {
  const path = (request.path || request.url || "/").split("?")[0];
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function publicErrorMessage(code) {
  const messages = {
    invalid_token: "We could not find that Token. Check the code and try again.",
    already_redeemed:
      "This Single-Use Token has already been redeemed. For security, its promo code cannot be displayed again.",
    redemption_limit_reached: "This Token has reached its redemption limit.",
    no_inventory:
      "No promo codes are currently available for that Product. Please choose another Product or try again later.",
    not_redeemable: "This Token is not currently redeemable.",
    product_not_available: "That Product is not currently available in this Campaign.",
    unsupported_platform: "That platform is not available for this Product.",
    rate_limited: "Too many attempts. Please wait a while and try again.",
    unauthorized: "Sign in is required.",
    forbidden: "This account is not authorized to manage promo codes.",
    dashboard_password_invalid: "The password is incorrect.",
    dashboard_session_invalid: "Your admin session has expired. Enter the password again.",
    dashboard_password_unconfigured: "The admin password has not been configured yet.",
    app_check_required: "The request could not be verified. Refresh the page and try again.",
    app_check_failed: "The request could not be verified. Refresh the page and try again.",
    acknowledgement_required: "Acknowledge the one-time display warning before continuing.",
    empty_import: "Enter or choose at least one row to import.",
    too_many_import_rows: "Imports are limited to 400 rows at a time.",
    invalid_product_name: "Enter a Product name of 80 characters or fewer.",
    invalid_product_id: "The Product identifier is invalid.",
    invalid_campaign_name: "Enter a Campaign name of 80 characters or fewer.",
    invalid_campaign_code: "The Campaign ID is invalid.",
    invalid_campaign_description: "The Campaign description is too long.",
    campaign_requires_products: "Choose at least one Product for this Campaign.",
    invalid_redemption_limit: "Enter a valid redemption limit greater than the current count.",
    invalid_product: "Choose a valid Product.",
    invalid_store_code: "A promo code has an invalid format.",
    invalid_expiration_date: "A promo code has an invalid expiration date.",
    expiration_within_24_hours: "Choose a later expiration date. Promo codes must have more than 24 hours remaining when imported.",
    unknown_product: "Refresh Products from Fleet Manager before publishing this Campaign or importing inventory.",
    invalid_cya_app_id: "A Product has an invalid CYA App ID. Check the ID in Fleet Manager.",
    invalid_cya_product_id: "A Product has an invalid CYA Product ID. Check the ID in Fleet Manager.",
    unmapped_product_records: "Firebase has promo-code or redemption records for a Product that could not be matched by app name and platform. No catalog or inventory changes were made.",
    duplicate_existing: "One or more promo codes already exist in Firebase.",
    request_too_large: "The request is too large.",
    desktop_code_invalid: "The desktop authorization could not be verified.",
    desktop_code_expired: "The desktop authorization expired. Start sign-in again.",
    invalid_desktop_state: "The desktop authorization request is invalid.",
    invalid_desktop_challenge: "The desktop authorization request is invalid.",
    invalid_desktop_code: "The desktop authorization request is invalid.",
    invalid_desktop_verifier: "The desktop authorization request is invalid.",
    invalid_callback_port: "The desktop callback is invalid.",
    invalid_mutation_id: "The publishing request identifier is invalid.",
    invalid_batch_id: "The publishing batch identifier is invalid.",
    invalid_batch_size: "Campaign Token batches must contain between 1 and 10,000 Campaign Tokens.",
    duplicate_in_import: "The publishing request contains duplicate records.",
    token_metadata_mismatch: "A Campaign Token does not match its Campaign ID.",
    mutation_conflict: "That publishing request conflicts with an earlier request.",
    token_conflict: "A Campaign Token already exists with different Campaign information.",
    not_found: "The requested item could not be found.",
  };
  return messages[code] ?? "The request could not be completed.";
}

function sendJson(response, status, payload) {
  response.status(status).json(payload);
}

function dashboardSessionId(token) {
  return createHash("sha256").update(token).digest("hex");
}

function bearerToken(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.get("authorization") ?? "");
  if (!match) throw new ServiceError("dashboard_session_invalid", 401);
  return match[1];
}

async function requireDashboardSession(request) {
  const token = bearerToken(request);
  const reference = db.collection("adminDashboardSessions").doc(dashboardSessionId(token));
  const snapshot = await reference.get();
  const expiresAt = snapshot.data()?.expiresAt?.toMillis?.() ?? 0;
  if (!snapshot.exists || expiresAt <= Date.now()) {
    throw new ServiceError("dashboard_session_invalid", 401);
  }
  return { uid: "password-dashboard", token, reference, expiresAt };
}

function passwordMatches(candidate, expected) {
  if (typeof candidate !== "string") return false;
  const candidateHash = createHash("sha256").update(candidate).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(candidateHash, expectedHash);
}

export const promoApi = onRequest(
  {
    region: "us-west1",
    memory: "256MiB",
    timeoutSeconds: 30,
    maxInstances: 10,
    concurrency: 40,
    cors: false,
    secrets: [rateLimitPepper, adminDashboardPassword],
  },
  async (request, response) => {
    const requestId = randomUUID();
    setResponseHeaders(request, response);

    if (request.method === "OPTIONS") {
      try {
        assertAllowedOrigin(request);
        response.status(204).send("");
      } catch {
        response.status(403).send("");
      }
      return;
    }

    try {
      assertAllowedOrigin(request);
      if ((request.rawBody?.length ?? 0) > 600_000) {
        throw new ServiceError("request_too_large", 413);
      }
      const pepper = rateLimitPepper.value() || "local-emulator-only";
      const consumeRateLimit = createRateLimiter(db, pepper);
      const path = pathFor(request);

      if (request.method === "POST" && path === "/desktop/exchange") {
        await consumeRateLimit(
          "desktop_exchange",
          requestSubject(request),
          12,
          15 * 60 * 1000,
        );
        const result = await exchangeDesktopCode(db, auth, request.body);
        sendJson(response, 200, { data: result });
        return;
      }

      if (request.method === "POST" && path === "/dashboard/login") {
        await consumeRateLimit("dashboard_password_login", requestSubject(request), 6, 15 * 60 * 1000);
        const expectedPassword = adminDashboardPassword.value();
        if (!expectedPassword) throw new ServiceError("dashboard_password_unconfigured", 503);
        if (!passwordMatches(request.body?.password, expectedPassword)) {
          throw new ServiceError("dashboard_password_invalid", 401);
        }
        const token = randomBytes(32).toString("base64url");
        const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
        await db.collection("adminDashboardSessions").doc(dashboardSessionId(token)).create({
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: Timestamp.fromMillis(expiresAt),
        });
        sendJson(response, 200, { data: { token, expiresAt: new Date(expiresAt).toISOString() } });
        return;
      }

      if (request.method === "POST" && path === "/dashboard/logout") {
        const session = await requireDashboardSession(request);
        await session.reference.delete();
        sendJson(response, 200, { data: { loggedOut: true } });
        return;
      }

      if (path.startsWith("/admin/dashboard/")) {
        const session = await requireDashboardSession(request);
        const result = await createCampaignManagerHandler({ db, consumeRateLimit })(
          request,
          session,
          path,
        );
        sendJson(response, 200, { data: result });
        return;
      }

      if (path.startsWith("/admin/")) {
        const admin = await requirePromoAdmin(request, auth, adminEmailAllowlist());
        const result = await createCampaignManagerHandler({ db, consumeRateLimit })(
          request,
          admin,
          path,
        );
        sendJson(response, 200, { data: result });
        return;
      }

      if (request.method !== "POST") {
        throw new ServiceError("not_found", 404);
      }

      if (path === "/validate") {
        if (enforceAppCheck.value()) {
          await requireAppCheck(request, appCheck);
        }
        await consumeRateLimit(
          "campaign_token_validation",
          requestSubject(request),
          15,
          5 * 60 * 1000,
        );
        const result = await validateCampaignToken(
          repository,
          request.body?.campaignToken,
        );
        sendJson(response, 200, { data: result });
        return;
      }

      if (path === "/redeem") {
        if (enforceAppCheck.value()) {
          await requireAppCheck(request, appCheck, { consume: true });
        }
        await consumeRateLimit(
          "campaign_token_redemption",
          requestSubject(request),
          6,
          15 * 60 * 1000,
        );
        if (request.body?.acknowledged !== true) {
          throw new ServiceError("acknowledgement_required", 400);
        }
        const result = await redeemCampaignToken(
          repository,
          request.body?.campaignToken,
          request.body?.productId,
          request.body?.acknowledged,
        );
        sendJson(response, 200, { data: result });
        return;
      }

      throw new ServiceError("not_found", 404);
    } catch (error) {
      if (isServiceError(error)) {
        if (error.code !== "invalid_token") {
          logger.warn("Promo API request rejected", {
            requestId,
            category: error.code,
            path: pathFor(request),
          });
        }
        sendJson(response, error.status, {
          error: {
            code: error.code,
            message: publicErrorMessage(error.code),
          },
        });
        return;
      }

      logger.error("Promo API request failed", {
        requestId,
        errorName: error?.name ?? "Error",
        errorMessage: error?.message ?? "No error message provided",
        path: pathFor(request),
      });
      sendJson(response, 500, {
        error: {
          code: "service_unavailable",
          message: "The redemption service is temporarily unavailable. Please try again later.",
        },
      });
    }
  },
);
