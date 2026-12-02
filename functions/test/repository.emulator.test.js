import assert from "node:assert/strict";
import { test } from "node:test";

import { deleteApp, initializeApp } from "firebase-admin/app";
import { Timestamp, getFirestore } from "firebase-admin/firestore";

import { redeemCampaignToken } from "../src/core.js";
import { createFirestoreRepository, expirationSortValue } from "../src/repository.js";

const projectId = "demo-cya-promo";
let app;
let database;
let repository;

async function clearFirestore() {
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host) throw new Error("FIRESTORE_EMULATOR_HOST is required");
  const response = await fetch(
    `http://${host}/emulator/v1/projects/${projectId}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  assert.equal(response.ok, true);
}

async function seed({ tokenCount = 2, codeCount = 1, tokenType = "reusable" } = {}) {
  await clearFirestore();
  const batch = database.batch();
  batch.set(database.collection("products").doc("10"), {
    id: "10",
    name: "ScreenGlow iOS",
    platform: "ios",
    isActive: true,
  });
  batch.set(database.collection("campaigns").doc("SPRING26"), {
    id: "SPRING26",
    name: "Spring Sale",
    productIds: ["10"],
    isActive: true,
  });
  const tokens = tokenType === "singleUse" ? ["SPRING26_7KQ2M9"] : ["SPRING26"];
  tokens.forEach((token) => {
    batch.set(database.collection("campaignTokens").doc(token), {
      token,
      campaignId: "SPRING26",
      type: tokenType,
      isActive: true,
      status: "available",
      maxRedemptions: tokenType === "singleUse" ? 1 : null,
      redemptionCount: 0,
    });
  });
  for (let index = 1; index <= codeCount; index += 1) {
    const expirationDate = new Date(`203${index}-01-01T00:00:00Z`);
    batch.set(database.collection("promoCodes").doc(`code-${index}`), {
      code: `APPLE-CODE-${index}23`,
      productId: "10",
      platform: "ios",
      status: "available",
      expirationDate: Timestamp.fromDate(expirationDate),
      expirationDateSort: expirationSortValue(expirationDate),
      importedAt: Timestamp.fromMillis(index),
    });
  }
  await batch.commit();
  return tokens;
}

test.before(async () => {
  app = initializeApp({ projectId }, "campaign-repository-tests");
  database = getFirestore(app);
  repository = createFirestoreRepository(database);
});

test.after(async () => {
  await deleteApp(app);
});

test("shared inventory cannot assign one promo code to two simultaneous redemptions", async () => {
  const [token] = await seed({ tokenCount: 1, codeCount: 1 });
  const results = await Promise.allSettled(
    [token, token].map((value) => redeemCampaignToken(repository, value, "10", true)),
  );
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(
    results.filter((result) => result.status === "rejected" && result.reason.code === "no_inventory").length,
    1,
  );
  const assignedCodes = await database.collection("promoCodes").where("status", "==", "assigned").get();
  assert.equal(assignedCodes.size, 1);
  assert.equal((await database.collection("redemptions").get()).size, 1);
});

test("single-use token permits only one simultaneous redemption", async () => {
  const [token] = await seed({ tokenCount: 1, codeCount: 2, tokenType: "singleUse" });
  const results = await Promise.allSettled([
    redeemCampaignToken(repository, token, "10", true),
    redeemCampaignToken(repository, token, "10", true),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(
    results.filter((result) => result.status === "rejected" && result.reason.code === "already_redeemed").length,
    1,
  );
  const record = await database.collection("campaignTokens").doc(token).get();
  assert.equal(record.data().redemptionCount, 1);
  assert.equal(record.data().status, "redeemed");
});
