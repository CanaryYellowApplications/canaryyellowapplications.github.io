import assert from "node:assert/strict";
import { test } from "node:test";

import {
  campaignCodeFromToken,
  codeFingerprint,
  normalizeCampaignToken,
  redeemCampaignToken,
  validateCampaignToken,
} from "../src/core.js";

const reusable = {
  token: "SPRING26",
  campaignId: "SPRING26",
  type: "reusable",
  isActive: true,
  maxRedemptions: null,
  redemptionCount: 0,
};

function fakeRepository(overrides = {}) {
  const writes = [];
  const repository = {
    getCampaignToken: async () => reusable,
    getCampaign: async () => ({ id: "SPRING26", name: "Spring Sale", isActive: true, productIds: ["10"] }),
    getCampaignProducts: async () => [{ id: "10", name: "ScreenGlow", platform: "ios", isActive: true }],
    hasAvailablePromoCode: async () => true,
    runTransaction: async (operation) => operation({
      getCampaignToken: async () => reusable,
      getCampaign: async () => ({ id: "SPRING26", name: "Spring Sale", isActive: true, productIds: ["10"] }),
      getProduct: async () => ({ id: "10", name: "ScreenGlow", platform: "ios", isActive: true }),
      findAvailablePromoCode: async () => ({ id: "fingerprint", code: "APPLE-1234-5678" }),
      assignPromoCode: async (...args) => writes.push(["assign", ...args]),
      recordCampaignTokenRedemption: async (...args) => writes.push(["count", ...args]),
      createRedemption: async (...args) => writes.push(["redemption", ...args]),
    }),
    ...overrides,
  };
  return { repository, writes };
}

test("campaign tokens normalize to uppercase and only allow an optional six-character suffix", () => {
  assert.equal(normalizeCampaignToken("spring26"), "SPRING26");
  assert.equal(normalizeCampaignToken("friends_7kq2m9"), "FRIENDS_7KQ2M9");
  assert.equal(campaignCodeFromToken("friends_7kq2m9"), "FRIENDS");
  assert.throws(() => normalizeCampaignToken("FRIENDS_123"), { code: "invalid_token" });
  assert.throws(() => normalizeCampaignToken("FRIENDS_0BIL1S"), { code: "invalid_token" });
});

test("promo-code fingerprints are case-insensitive", () => {
  assert.equal(codeFingerprint("APPLE-1234-5678"), codeFingerprint("apple-1234-5678"));
});

test("validation returns the campaign and only products with inventory", async () => {
  const { repository } = fakeRepository({
    getCampaignProducts: async () => [
      { id: "10", name: "iOS App", platform: "ios", isActive: true },
      { id: "11", name: "Android App", platform: "android", isActive: true },
    ],
    hasAvailablePromoCode: async (id) => id === "10",
  });
  const result = await validateCampaignToken(repository, "spring26");
  assert.deepEqual(result.products.map((product) => product.id), ["10"]);
  assert.equal(result.campaign.name, "Spring Sale");
});

test("redemption requires acknowledgement and records assignment, count, and history", async () => {
  const { repository, writes } = fakeRepository();
  await assert.rejects(redeemCampaignToken(repository, "SPRING26", "10", false), {
    code: "acknowledgement_required",
  });
  const result = await redeemCampaignToken(repository, "SPRING26", "10", true);
  assert.equal(result.code, "APPLE-1234-5678");
  assert.deepEqual(writes.map(([kind]) => kind), ["assign", "count", "redemption"]);
});

test("single-use campaign tokens cannot be redeemed again", async () => {
  const singleUse = { ...reusable, token: "FRIENDS_7KQ2M9", type: "singleUse", maxRedemptions: 1, redemptionCount: 1 };
  const { repository } = fakeRepository({ getCampaignToken: async () => singleUse });
  await assert.rejects(validateCampaignToken(repository, singleUse.token), { code: "already_redeemed" });
});
