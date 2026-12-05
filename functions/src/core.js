import { createHash } from "node:crypto";

import { ServiceError } from "./errors.js";

export const PLATFORMS = Object.freeze(["ios", "macos", "android"]);
export const PLATFORM_LABELS = Object.freeze({ ios: "iOS", macos: "macOS", android: "Android" });

const CAMPAIGN_TOKEN_PATTERN = /^[A-Z][A-Z0-9]{1,19}(?:[-_][ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6})?$/;
const CAMPAIGN_CODE_PATTERN = /^[A-Z][A-Z0-9]{1,19}$/;
const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const STORE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{2,126}[A-Za-z0-9]$/;

export function normalizeCampaignToken(value) {
  const token = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!CAMPAIGN_TOKEN_PATTERN.test(token)) throw new ServiceError("invalid_token", 400);
  return token;
}

export function campaignCodeFromToken(value) {
  const token = normalizeCampaignToken(value);
  return token.split(/[-_]/, 1)[0];
}

export function normalizeCampaignCode(value) {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!CAMPAIGN_CODE_PATTERN.test(code)) throw new ServiceError("invalid_campaign_code", 400);
  return code;
}

export function normalizeProductId(value) {
  const id = String(value ?? "").trim();
  if (!PRODUCT_ID_PATTERN.test(id)) throw new ServiceError("invalid_product_id", 400);
  return id;
}

export function normalizePlatform(value) {
  const platform = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!PLATFORMS.includes(platform)) throw new ServiceError("unsupported_platform", 400);
  return platform;
}

export function normalizeStoreCode(value) {
  const code = typeof value === "string" ? value.trim() : "";
  if (!STORE_CODE_PATTERN.test(code)) throw new ServiceError("invalid_store_code", 400);
  return code;
}

export function codeFingerprint(value) {
  return createHash("sha256").update(normalizeStoreCode(value).toUpperCase()).digest("hex");
}

export function maskStoreCode(value) {
  const code = normalizeStoreCode(value);
  if (code.length <= 6) return `${code.slice(0, 1)}••••${code.slice(-1)}`;
  return `${code.slice(0, 4)}••••${code.slice(-4)}`;
}

function tokenUnavailableError(tokenRecord) {
  if (!tokenRecord.isActive) return new ServiceError("not_redeemable", 409);
  if (tokenRecord.maxRedemptions != null && tokenRecord.redemptionCount >= tokenRecord.maxRedemptions) {
    return tokenRecord.type === "singleUse"
      ? new ServiceError("already_redeemed", 409)
      : new ServiceError("redemption_limit_reached", 409);
  }
  return null;
}

function publicCampaign(campaign) {
  return {
    id: campaign.id,
    name: campaign.name,
    description: campaign.description ?? "",
  };
}

export async function validateCampaignToken(repository, submittedToken, now = new Date()) {
  let campaignToken;
  try {
    campaignToken = normalizeCampaignToken(submittedToken);
  } catch {
    throw new ServiceError("invalid_token", 404);
  }
  const record = await repository.getCampaignToken(campaignToken);
  if (!record) throw new ServiceError("invalid_token", 404);
  const unavailable = tokenUnavailableError(record);
  if (unavailable) throw unavailable;

  const campaign = await repository.getCampaign(record.campaignId);
  if (!campaign?.isActive) throw new ServiceError("not_redeemable", 409);
  const products = await repository.getCampaignProducts(campaign.productIds ?? []);
  const options = [];
  for (const product of products) {
    if (!product?.isActive || !PLATFORMS.includes(product.platform)) continue;
    const hasInventory = await repository.hasAvailablePromoCode(product.id, now);
    if (hasInventory > 0) {
      options.push({
        id: product.id,
        cyaAppId: product.cyaAppId,
        name: product.name,
        platform: product.platform,
      });
    }
  }
  return { campaignToken, campaign: publicCampaign(campaign), products: options };
}

export async function redeemCampaignToken(
  repository,
  submittedToken,
  submittedProductId,
  acknowledged,
  now = new Date(),
) {
  let campaignToken;
  let productId;
  try {
    campaignToken = normalizeCampaignToken(submittedToken);
  } catch {
    throw new ServiceError("invalid_token", 404);
  }
  productId = normalizeProductId(submittedProductId);
  if (acknowledged !== true) throw new ServiceError("acknowledgement_required", 400);

  return repository.runTransaction(async (transaction) => {
    const record = await transaction.getCampaignToken(campaignToken);
    if (!record) throw new ServiceError("invalid_token", 404);
    const unavailable = tokenUnavailableError(record);
    if (unavailable) throw unavailable;

    const campaign = await transaction.getCampaign(record.campaignId);
    if (!campaign?.isActive || !(campaign.productIds ?? []).map(String).includes(productId)) {
      throw new ServiceError("product_not_available", 409);
    }
    const product = await transaction.getProduct(productId);
    if (!product?.isActive) throw new ServiceError("product_not_available", 409);

    const promoCode = await transaction.findAvailablePromoCode(productId, now);
    if (!promoCode) throw new ServiceError("no_inventory", 409);

    await transaction.assignPromoCode(promoCode.id, campaignToken, now);
    await transaction.recordCampaignTokenRedemption(campaignToken, record, promoCode.id, now);
    await transaction.createRedemption({
      campaignToken,
      campaignId: campaign.id,
      campaignName: campaign.name,
      tokenType: record.type,
      productId: product.id,
      productName: product.name,
      platform: product.platform,
      promoCodeId: promoCode.id,
      maskedCode: maskStoreCode(promoCode.code),
      redeemedAt: now,
    });

    return {
      code: promoCode.code,
      platform: product.platform,
      cyaAppId: product.cyaAppId,
      productName: product.name,
      campaignName: campaign.name,
    };
  });
}
