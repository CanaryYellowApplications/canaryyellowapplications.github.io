import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { FieldValue, Timestamp } from "firebase-admin/firestore";

import { ServiceError } from "./errors.js";
import { auditEventExpiresAt } from "./retention.js";

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

function base64urlSha256(value) {
  return createHash("sha256").update(value).digest("base64url");
}

function assertOpaqueValue(value, field, minimum = 24, maximum = 128) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (
    normalized.length < minimum ||
    normalized.length > maximum ||
    !/^[A-Za-z0-9_-]+$/.test(normalized)
  ) {
    throw new ServiceError(`invalid_${field}`, 400);
  }
  return normalized;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
  );
}

export async function authorizeDesktop(db, admin, body) {
  const state = assertOpaqueValue(body?.state, "desktop_state");
  const codeChallenge = assertOpaqueValue(
    body?.codeChallenge,
    "desktop_challenge",
    43,
    43,
  );
  const callbackPort = Number(body?.callbackPort);
  if (!Number.isInteger(callbackPort) || callbackPort < 1024 || callbackPort > 65535) {
    throw new ServiceError("invalid_callback_port", 400);
  }

  const code = randomBytes(32).toString("base64url");
  const codeId = base64urlSha256(code);
  await db.collection("desktopAuthCodes").doc(codeId).create({
    adminUid: admin.uid,
    adminEmail: admin.email ?? null,
    state,
    codeChallenge,
    callbackPort,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(Date.now() + AUTH_CODE_TTL_MS),
    usedAt: null,
  });
  return { code, state, callbackPort, expiresIn: AUTH_CODE_TTL_MS / 1000 };
}

export async function exchangeDesktopCode(db, auth, body) {
  const code = assertOpaqueValue(body?.code, "desktop_code", 43, 43);
  const verifier = assertOpaqueValue(body?.verifier, "desktop_verifier", 43, 128);
  const reference = db.collection("desktopAuthCodes").doc(base64urlSha256(code));

  const authorized = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(reference);
    if (!snapshot.exists) {
      throw new ServiceError("desktop_code_invalid", 401);
    }
    const data = snapshot.data();
    if (data.usedAt || data.expiresAt?.toMillis?.() <= Date.now()) {
      throw new ServiceError("desktop_code_expired", 401);
    }
    const actualChallenge = base64urlSha256(verifier);
    if (!safeEqual(actualChallenge, data.codeChallenge)) {
      throw new ServiceError("desktop_code_invalid", 401);
    }
    transaction.update(reference, { usedAt: FieldValue.serverTimestamp() });
    transaction.create(db.collection("auditEvents").doc(), {
      type: "desktop_authorization_exchanged",
      adminUid: data.adminUid,
      adminEmail: data.adminEmail ?? null,
      expiresAt: auditEventExpiresAt(),
      createdAt: FieldValue.serverTimestamp(),
    });
    return { uid: data.adminUid };
  });

  const customToken = await auth.createCustomToken(authorized.uid, {
    promoDesktop: true,
  });
  return { customToken };
}
