import { createHash } from "node:crypto";

import { FieldValue, Timestamp } from "firebase-admin/firestore";

import {
  codeFingerprint,
  normalizeCampaignCode,
  normalizeCampaignToken,
  normalizePlatform,
  normalizeProductId,
  normalizeStoreCode,
} from "./core.js";
import { ServiceError } from "./errors.js";
import { authorizeDesktop } from "./desktop.js";
import { auditEventExpiresAt } from "./retention.js";
import { PROMO_CODE_GRACE_PERIOD_MS } from "./repository.js";

const MAX_BATCH_ITEMS = 400;
const MAX_PREVIEW_ITEMS = 2_500;
const SUFFIX_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

function displayName(value, field) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80) throw new ServiceError(`invalid_${field}`, 400);
  return name;
}

function assertMutationId(value) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(id)) throw new ServiceError("invalid_mutation_id", 400);
  return id;
}

function idempotencyHash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseExpirationDate(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new ServiceError("invalid_expiration_date", 400);
  }
  const date = new Date(`${text}T23:59:59.999Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== text) {
    throw new ServiceError("invalid_expiration_date", 400);
  }
  return date;
}

function snapshotData(snapshot) {
  if (!snapshot.exists) return null;
  const serialize = (value) => {
    if (value?.toDate instanceof Function) return value.toDate().toISOString();
    if (Array.isArray(value)) return value.map(serialize);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, serialize(child)]));
    }
    return value;
  };
  return { ...serialize(snapshot.data()), id: snapshot.id };
}

function writeAudit(transaction, db, admin, type, details = {}) {
  transaction.create(db.collection("auditEvents").doc(), {
    type,
    adminUid: admin.uid,
    adminEmail: admin.email ?? null,
    ...details,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: auditEventExpiresAt(),
  });
}

export async function getCampaignManagerCatalog(db) {
  const [products, campaigns, reusableTokens] = await Promise.all([
    db.collection("products").orderBy("name").get(),
    db.collection("campaigns").orderBy("name").get(),
    db.collection("campaignTokens").where("type", "==", "reusable").get(),
  ]);
  const reusableByCampaign = new Map(
    reusableTokens.docs.map((document) => [document.data().campaignId, snapshotData(document)]),
  );
  return {
    products: products.docs.map(snapshotData),
    campaigns: campaigns.docs.map((document) => {
      const campaign = snapshotData(document);
      const reusable = reusableByCampaign.get(campaign.id);
      return {
        ...campaign,
        reusableCampaignToken: reusable
          ? {
              isActive: reusable.isActive,
              maxRedemptions: reusable.maxRedemptions ?? null,
              redemptionCount: reusable.redemptionCount ?? 0,
            }
          : null,
      };
    }),
  };
}

export async function saveCampaign(db, admin, body) {
  const campaignId = normalizeCampaignCode(body?.campaignCode ?? body?.id);
  const mutationId = assertMutationId(body?.mutationId);
  const name = displayName(body?.name, "campaign_name");
  const description = typeof body?.description === "string" ? body.description.trim() : "";
  if (description.length > 1000) throw new ServiceError("invalid_campaign_description", 400);
  const productIds = [...new Set((body?.productIds ?? []).map(normalizeProductId))];
  if (!productIds.length) throw new ServiceError("campaign_requires_products", 400);
  const campaignRef = db.collection("campaigns").doc(campaignId);
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const productRefs = productIds.map((id) => db.collection("products").doc(id));
  const requestHash = idempotencyHash({ campaignId, name, description, productIds });
  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) throw new ServiceError("mutation_conflict", 409);
      return prior.result;
    }
    const [existingCampaign, allCampaigns, ...products] = await Promise.all([
      transaction.get(campaignRef),
      transaction.get(db.collection("campaigns")),
      ...productRefs.map((reference) => transaction.get(reference)),
    ]);
    if (allCampaigns.docs.some((document) =>
      document.id !== campaignId &&
      String(document.data().name ?? "").trim().toLocaleLowerCase("en-US") === name.toLocaleLowerCase("en-US")
    )) {
      throw new ServiceError("duplicate_campaign_name", 409);
    }
    const old = existingCampaign.data();
    const previousProductIds = new Set(old?.productIds ?? []);
    if (products.some((product, index) =>
      !product.exists ||
      (product.data().isActive === false && !previousProductIds.has(productIds[index]))
    )) {
      throw new ServiceError("unknown_product", 409);
    }
    const campaign = {
      id: campaignId,
      name,
      description,
      productIds,
      isActive: old?.isActive !== false,
      createdAt: old?.createdAt ?? FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.set(campaignRef, campaign);
    const result = { campaignCode: campaignId, name, productIds };
    transaction.create(mutationRef, { mutationId, requestHash, adminUid: admin.uid, result, createdAt: FieldValue.serverTimestamp() });
    writeAudit(transaction, db, admin, existingCampaign.exists ? "campaign_updated" : "campaign_created", { campaignId });
    return result;
  });
}

export async function getCampaignTokenBatch(db, body) {
  const campaignId = normalizeCampaignCode(body?.campaignId);
  const batchId = String(body?.batchId ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(batchId)) throw new ServiceError("invalid_batch_id", 400);
  const reference = db.collection("campaignTokenBatches").doc(`${campaignId}_${batchId}`);
  const [batch, tokens] = await Promise.all([
    reference.get(),
    db.collection("campaignTokens").where("campaignId", "==", campaignId).where("batchId", "==", `${campaignId}_${batchId}`).get(),
  ]);
  if (!batch.exists) throw new ServiceError("not_found", 404);
  const data = batch.data();
  return {
    campaignId,
    batchId,
    quantity: data.quantity,
    createdAt: data.createdAt?.toDate?.().toISOString?.() ?? null,
    campaignTokens: tokens.docs.map((document) => document.data().token).sort(),
  };
}

async function countDocuments(query) {
  const aggregate = await query.count().get();
  return aggregate.data().count;
}

export async function getCampaignManagerSummary(db) {
  const now = Date.now();
  const graceCutoff = Timestamp.fromMillis(now + PROMO_CODE_GRACE_PERIOD_MS);
  const currentTime = Timestamp.fromMillis(now);
  const promoCodes = db.collection("promoCodes");
  const campaignTokens = db.collection("campaignTokens");
  const productSnapshotPromise = db.collection("products").get();
  const batchSnapshotPromise = db.collection("campaignTokenBatches").get();
  const [productSnapshot, batchSnapshot] = await Promise.all([
    productSnapshotPromise,
    batchSnapshotPromise,
  ]);
  const promoCodeInventoryByProduct = await Promise.all(
    productSnapshot.docs.map(async (productDocument) => {
      const product = productDocument.data();
      const productCodes = promoCodes.where("productId", "==", productDocument.id);
      const [total, available, assigned, expiringWithin24Hours] = await Promise.all([
        countDocuments(productCodes),
        countDocuments(
          productCodes
            .where("status", "==", "available")
            .where("expiresAt", ">", graceCutoff)
            .orderBy("expiresAt", "asc")
            .orderBy("importedAt", "asc"),
        ),
        countDocuments(productCodes.where("status", "==", "assigned")),
        countDocuments(
          productCodes
            .where("status", "==", "available")
            .where("expiresAt", ">", currentTime)
            .where("expiresAt", "<=", graceCutoff)
            .orderBy("expiresAt", "asc")
            .orderBy("importedAt", "asc"),
        ),
      ]);
      return {
        productId: productDocument.id,
        name: product.name,
        platform: product.platform ?? null,
        supportedPlatforms: Array.isArray(product.supportedPlatforms)
          ? product.supportedPlatforms
          : [],
        isActive: product.isActive !== false,
        total,
        available,
        assigned,
        expiringWithin24Hours,
      };
    }),
  );
  const campaignTokenBatchDetails = await Promise.all(
    batchSnapshot.docs.map(async (document) => {
      const batch = document.data();
      const batchTokens = campaignTokens.where("batchId", "==", document.id);
      const [availableCount, redeemedCount] = await Promise.all([
        countDocuments(batchTokens.where("status", "==", "available")),
        countDocuments(batchTokens.where("status", "==", "redeemed")),
      ]);
      return {
        id: document.id,
        campaignId: batch.campaignId,
        batchId: batch.batchId,
        quantity: batch.quantity,
        publishedCount: batch.publishedCount ?? 0,
        availableCount,
        redeemedCount,
        createdAt: batch.createdAt?.toDate?.().toISOString?.() ?? null,
      };
    }),
  );
  const [
    productTotal,
    productActive,
    campaignTotal,
    campaignActive,
    reusableTotal,
    reusableActive,
    singleUseTotal,
    singleUseAvailable,
    singleUseRedeemed,
    promoCodeTotal,
    promoCodeAvailable,
    promoCodeAssigned,
    promoCodeExpiringSoon,
    redemptionTotal,
  ] = await Promise.all([
    countDocuments(db.collection("products")),
    countDocuments(db.collection("products").where("isActive", "==", true)),
    countDocuments(db.collection("campaigns")),
    countDocuments(db.collection("campaigns").where("isActive", "==", true)),
    countDocuments(campaignTokens.where("type", "==", "reusable")),
    countDocuments(campaignTokens.where("type", "==", "reusable").where("isActive", "==", true)),
    countDocuments(campaignTokens.where("type", "==", "singleUse")),
    countDocuments(campaignTokens.where("type", "==", "singleUse").where("status", "==", "available")),
    countDocuments(campaignTokens.where("type", "==", "singleUse").where("status", "==", "redeemed")),
    countDocuments(promoCodes),
    countDocuments(promoCodes.where("status", "==", "available").where("expiresAt", ">", graceCutoff)),
    countDocuments(promoCodes.where("status", "==", "assigned")),
    countDocuments(promoCodes.where("status", "==", "available").where("expiresAt", ">", currentTime).where("expiresAt", "<=", graceCutoff)),
    countDocuments(db.collection("redemptions")),
  ]);
  const batchTotal = batchSnapshot.size;
  return {
    products: { total: productTotal, active: productActive },
    campaigns: { total: campaignTotal, active: campaignActive },
    campaignTokens: {
      reusable: reusableTotal,
      reusableActive,
      singleUse: singleUseTotal,
      singleUseAvailable,
      singleUseRedeemed,
    },
    promoCodes: {
      total: promoCodeTotal,
      available: promoCodeAvailable,
      assigned: promoCodeAssigned,
      expiringWithin24Hours: promoCodeExpiringSoon,
      byProduct: promoCodeInventoryByProduct,
    },
    redemptions: redemptionTotal,
    campaignTokenBatches: batchTotal,
    campaignTokenBatchDetails,
    snapshotAt: new Date(now).toISOString(),
  };
}

export async function getCampaignManagerRedemptions(db) {
  const now = Date.now();
  const redemptions = db.collection("redemptions");
  const allRedemptionsSnapshot = await redemptions.orderBy("redeemedAt", "desc").get();
  const allRedemptions = allRedemptionsSnapshot.docs.map((document) => ({
    ...document.data(),
    id: document.id,
  }));
  const promoCodeIds = [...new Set(
    allRedemptions
      .map((redemption) => redemption.promoCodeId)
      .filter((id) => typeof id === "string" && id.length > 0),
  )];
  const promoCodesById = new Map();
  for (let offset = 0; offset < promoCodeIds.length; offset += 100) {
    const references = promoCodeIds
      .slice(offset, offset + 100)
      .map((id) => db.collection("promoCodes").doc(id));
    const snapshots = await db.getAll(...references);
    for (const snapshot of snapshots) {
      if (snapshot.exists) promoCodesById.set(snapshot.id, snapshot.data().code ?? null);
    }
  }
  const windowRedemptions = allRedemptions.filter(
    (item) => item.redeemedAt?.toMillis?.() >= now - 30 * 24 * 60 * 60 * 1000,
  );

  const campaignCounts = new Map();
  const productCounts = new Map();
  for (const redemption of windowRedemptions) {
    const campaignKey = String(redemption.campaignId ?? "unknown");
    const campaign = campaignCounts.get(campaignKey) ?? {
      campaignId: campaignKey,
      campaignName: redemption.campaignName ?? campaignKey,
      count: 0,
    };
    campaign.count += 1;
    campaignCounts.set(campaignKey, campaign);

    const productId = String(redemption.productId ?? "unknown");
    const platform = redemption.platform ?? "unknown";
    const productKey = `${productId}:${platform}`;
    const product = productCounts.get(productKey) ?? {
      productId,
      productName: redemption.productName ?? productId,
      platform,
      count: 0,
    };
    product.count += 1;
    productCounts.set(productKey, product);
  }

  return {
    counts: {
      allTime: allRedemptions.length,
      last24Hours: allRedemptions.filter((item) => item.redeemedAt?.toMillis?.() >= now - 24 * 60 * 60 * 1000).length,
      last7Days: allRedemptions.filter((item) => item.redeemedAt?.toMillis?.() >= now - 7 * 24 * 60 * 60 * 1000).length,
      last30Days: windowRedemptions.length,
    },
    byCampaign: [...campaignCounts.values()].sort((a, b) => b.count - a.count),
    byProduct: [...productCounts.values()].sort((a, b) => b.count - a.count),
    recent: allRedemptions.map((redemption) => {
      return {
        campaignId: redemption.campaignId ?? "unknown",
        campaignName: redemption.campaignName ?? "Unknown Campaign",
        productId: redemption.productId ?? "unknown",
        productName: redemption.productName ?? "Unknown Product",
        platform: redemption.platform ?? "Unknown platform",
        tokenType: redemption.tokenType ?? "unknown",
        campaignToken: redemption.campaignToken ?? null,
        redeemedPromoCode:
          promoCodesById.get(String(redemption.promoCodeId ?? "")) ??
          redemption.maskedCode ??
          "Unavailable",
        redeemedAt: redemption.redeemedAt?.toDate?.().toISOString?.() ?? null,
      };
    }),
    snapshotAt: new Date(now).toISOString(),
  };
}

export async function getAdminDashboardRedemptions(db) {
  const snapshot = await db
    .collection("redemptions")
    .orderBy("redeemedAt", "desc")
    .limit(100)
    .get();
  return snapshot.docs.map((document) => {
    const redemption = document.data();
    return {
      campaignId: redemption.campaignId ?? "unknown",
      campaignName: redemption.campaignName ?? "Unknown Campaign",
      productId: redemption.productId ?? "unknown",
      productName: redemption.productName ?? "Unknown Product",
      platform: redemption.platform ?? "Unknown platform",
      tokenType: redemption.tokenType ?? "unknown",
      redeemedAt: redemption.redeemedAt?.toDate?.().toISOString?.() ?? null,
    };
  });
}

export async function publishCatalog(db, admin, body) {
  const mutationId = assertMutationId(body?.mutationId);
  const products = Array.isArray(body?.products) ? body.products : [];
  if (!products.length) throw new ServiceError("empty_import", 400);
  if (products.length > MAX_BATCH_ITEMS) {
    throw new ServiceError("too_many_import_rows", 400);
  }

  const cleanProducts = products.map((item) => ({
    id: normalizeProductId(item?.cyaProductId ?? item?.id),
    cyaProductId: normalizeProductId(item?.cyaProductId ?? item?.id),
    cyaAppId: String(item?.cyaAppId ?? "").trim().toUpperCase(),
    name: displayName(item?.name, "product_name"),
    platform: normalizePlatform(item?.platform),
    isActive: item?.isActive !== false,
  }));
  if (cleanProducts.some((item) => !/^[A-Z0-9]{3,4}$/.test(item.cyaAppId))) {
    throw new ServiceError("invalid_cya_app_id", 400);
  }
  if (cleanProducts.some((item) => !/^CYA[0-9]{3,}$/.test(item.cyaProductId))) {
    throw new ServiceError("invalid_cya_product_id", 400);
  }
  if (new Set(cleanProducts.map((item) => item.id)).size !== cleanProducts.length) {
    throw new ServiceError("duplicate_in_import", 409);
  }
  const requestHash = idempotencyHash({ products: cleanProducts });
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const productRefs = cleanProducts.map((item) => db.collection("products").doc(item.id));

  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) {
        throw new ServiceError("mutation_conflict", 409);
      }
      return prior.result;
    }
    const currentProducts = await transaction.get(db.collection("products"));
    const snapshots = productRefs.length ? await transaction.getAll(...productRefs) : [];
    const existingProductSnapshots = snapshots.slice(0, productRefs.length);
    const incomingProductIds = new Set(cleanProducts.map((item) => item.id));
    const staleProducts = currentProducts.docs.filter((document) => !incomingProductIds.has(document.id));

    // Existing promo-code records use the previous Product document IDs. Match them to
    // the new stable IDs by app name and platform before removing those old Product docs.
    const byIdentity = new Map();
    for (const product of cleanProducts) {
      const key = `${product.name.trim().toLocaleLowerCase("en-US")}\u0000${product.platform}`;
      const matches = byIdentity.get(key) ?? [];
      matches.push(product);
      byIdentity.set(key, matches);
    }
    const promoCodeRemaps = [];
    const redemptionRemaps = [];
    const productIdMappings = [];
    for (const oldProduct of staleProducts) {
      const oldData = oldProduct.data();
      const key = `${String(oldData.name ?? "").trim().toLocaleLowerCase("en-US")}\u0000${String(oldData.platform ?? "").trim().toLowerCase()}`;
      const candidates = byIdentity.get(key) ?? [];
      const target = candidates.length === 1 ? candidates[0] : null;
      const [promoCodeSnapshot, redemptionSnapshot] = await Promise.all([
        transaction.get(db.collection("promoCodes").where("productId", "==", oldProduct.id)),
        transaction.get(db.collection("redemptions").where("productId", "==", oldProduct.id)),
      ]);
      if (!target && (promoCodeSnapshot.size || redemptionSnapshot.size)) {
        throw new ServiceError("unmapped_product_records", 409);
      }
      if (!target || target.id === oldProduct.id) continue;
      productIdMappings.push({ from: oldProduct.id, to: target.id });
      promoCodeRemaps.push(...promoCodeSnapshot.docs.map((document) => ({ reference: document.ref, to: target.id })));
      redemptionRemaps.push(...redemptionSnapshot.docs.map((document) => ({ reference: document.ref, to: target.id })));
    }
    if (
      cleanProducts.length +
        staleProducts.length +
        promoCodeRemaps.length +
        redemptionRemaps.length +
        2 >
      450
    ) {
      throw new ServiceError("catalog_too_large", 400);
    }
    cleanProducts.forEach((item, index) => {
      const old = existingProductSnapshots[index].data();
      transaction.set(productRefs[index], {
        ...item,
        createdAt: old?.createdAt ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    staleProducts.forEach((document) => transaction.delete(document.ref));
    promoCodeRemaps.forEach(({ reference, to }) => transaction.update(reference, { productId: to }));
    redemptionRemaps.forEach(({ reference, to }) => transaction.update(reference, { productId: to }));
    const result = {
      products: cleanProducts.length,
      campaigns: 0,
      removedProducts: staleProducts.length,
      removedCampaigns: 0,
      remappedPromoCodes: promoCodeRemaps.length,
      remappedRedemptions: redemptionRemaps.length,
      remappedProductIds: productIdMappings.length,
      productIdMappings,
    };
    transaction.create(mutationRef, {
      mutationId,
      requestHash,
      adminUid: admin.uid,
      result,
      createdAt: FieldValue.serverTimestamp(),
    });
    writeAudit(transaction, db, admin, "catalog_published", result);
    return result;
  });
}

export async function setReusableCampaignToken(db, admin, body) {
  const campaignId = normalizeCampaignCode(body?.campaignId);
  const mutationId = assertMutationId(body?.mutationId);
  const active = body?.active === true;
  const reference = db.collection("campaignTokens").doc(campaignId);
  const campaignRef = db.collection("campaigns").doc(campaignId);
  const maxRedemptions =
    body?.maxRedemptions == null || body?.maxRedemptions === ""
      ? null
      : Number(body.maxRedemptions);
  if (active && maxRedemptions !== null && (!Number.isSafeInteger(maxRedemptions) || maxRedemptions < 1)) {
    throw new ServiceError("invalid_redemption_limit", 400);
  }
  const requestHash = idempotencyHash({ campaignId, active, maxRedemptions });
  const mutationRef = db.collection("publisherMutations").doc(mutationId);

  return db.runTransaction(async (transaction) => {
    const mutationSnapshot = await transaction.get(mutationRef);
    if (mutationSnapshot.exists) {
      const prior = mutationSnapshot.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) {
        throw new ServiceError("mutation_conflict", 409);
      }
      return prior.result;
    }
    const [campaignSnapshot, tokenSnapshot] = await transaction.getAll(campaignRef, reference);
    if (!campaignSnapshot.exists) throw new ServiceError("not_found", 404);
    const current = tokenSnapshot.exists ? tokenSnapshot.data() : null;
    if (!active && !current) {
      const result = {
        campaignId,
        token: campaignId,
        isActive: false,
        maxRedemptions: null,
        redemptionCount: 0,
      };
      transaction.create(mutationRef, {
        mutationId,
        requestHash,
        adminUid: admin.uid,
        result,
        createdAt: FieldValue.serverTimestamp(),
      });
      return result;
    }
    const count = current?.redemptionCount ?? 0;
    if (active && maxRedemptions !== null && maxRedemptions <= count) {
      throw new ServiceError("invalid_redemption_limit", 400);
    }
    const result = { campaignId, token: campaignId, isActive: active, maxRedemptions: active ? maxRedemptions : current.maxRedemptions ?? null, redemptionCount: count };
    transaction.set(reference, {
      token: campaignId,
      campaignId,
      type: "reusable",
      isActive: active,
      maxRedemptions: active ? maxRedemptions : current.maxRedemptions ?? null,
      redemptionCount: count,
      status: current?.status ?? "available",
      createdAt: current?.createdAt ?? FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    writeAudit(transaction, db, admin, active ? "reusable_campaign_token_activated" : "reusable_campaign_token_deactivated", { campaignId });
    transaction.create(mutationRef, {
      mutationId,
      requestHash,
      adminUid: admin.uid,
      result,
      createdAt: FieldValue.serverTimestamp(),
    });
    return result;
  });
}

export async function publishSingleUseBatch(db, admin, body) {
  const campaignId = normalizeCampaignCode(body?.campaignId);
  const batchId = String(body?.batchId ?? "").trim();
  const mutationId = assertMutationId(body?.mutationId);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(batchId)) throw new ServiceError("invalid_batch_id", 400);
  if (!Array.isArray(body?.campaignTokens) || body.campaignTokens.length === 0) {
    throw new ServiceError("empty_import", 400);
  }
  if (body.campaignTokens.length > MAX_BATCH_ITEMS) throw new ServiceError("too_many_import_rows", 400);
  const totalCount = Number(body?.totalCount ?? body.campaignTokens.length);
  if (!Number.isSafeInteger(totalCount) || totalCount < body.campaignTokens.length || totalCount > 10_000) {
    throw new ServiceError("invalid_batch_size", 400);
  }
  const tokens = body.campaignTokens.map(normalizeCampaignToken);
  if (new Set(tokens).size !== tokens.length) throw new ServiceError("duplicate_in_import", 409);
  if (tokens.some((token) => {
    const separator = token[campaignId.length];
    const suffix = token.slice(campaignId.length + 1);
    return (
      token.slice(0, campaignId.length) !== campaignId
      || !["-", "_"].includes(separator)
      || !SUFFIX_PATTERN.test(suffix)
    );
  })) {
    throw new ServiceError("token_metadata_mismatch", 409);
  }
  const requestHash = idempotencyHash({ campaignId, batchId, totalCount, tokens });
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const campaignRef = db.collection("campaigns").doc(campaignId);
  const batchRef = db.collection("campaignTokenBatches").doc(`${campaignId}_${batchId}`);
  const tokenRefs = tokens.map((token) => db.collection("campaignTokens").doc(token));

  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) throw new ServiceError("mutation_conflict", 409);
      return prior.result;
    }
    const snapshots = await transaction.getAll(campaignRef, batchRef, ...tokenRefs);
    const [campaign, batch, ...existingTokens] = snapshots;
    if (!campaign.exists) throw new ServiceError("not_found", 404);
    let alreadyPresent = 0;
    for (const [index, existing] of existingTokens.entries()) {
      if (!existing.exists) continue;
      const data = existing.data();
      if (data.campaignId !== campaignId || data.type !== "singleUse" || data.batchId !== batchRef.id) {
        throw new ServiceError("token_conflict", 409);
      }
      alreadyPresent += 1;
    }
    const createdAt = FieldValue.serverTimestamp();
    if (batch.exists && batch.data().quantity !== totalCount) {
      throw new ServiceError("token_conflict", 409);
    }
    const published = existingTokens.filter((snapshot) => !snapshot.exists).length;
    if (batch.exists && (batch.data().publishedCount ?? 0) + published > totalCount) {
      throw new ServiceError("token_conflict", 409);
    }
    if (!batch.exists) {
      transaction.create(batchRef, {
        campaignId,
        batchId,
        quantity: totalCount,
        publishedCount: published,
        createdAt,
        updatedAt: createdAt,
      });
    } else if (published > 0) {
      transaction.update(batchRef, {
        publishedCount: FieldValue.increment(published),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    tokens.forEach((token, index) => {
      if (existingTokens[index].exists) return;
      transaction.create(tokenRefs[index], {
        token,
        campaignId,
        type: "singleUse",
        status: "available",
        isActive: true,
        maxRedemptions: 1,
        redemptionCount: 0,
        batchId: batchRef.id,
        createdAt,
        updatedAt: createdAt,
      });
    });
    const result = { campaignId, batchId: batchRef.id, published, alreadyPresent, total: tokens.length, batchTotal: totalCount };
    transaction.create(mutationRef, { mutationId, requestHash, adminUid: admin.uid, result, createdAt });
    writeAudit(transaction, db, admin, "single_use_campaign_token_batch_published", { campaignId, batchId: batchRef.id, publishedCount: published });
    return result;
  });
}

export async function importPromoCodes(db, admin, body) {
  const mutationId = assertMutationId(body?.mutationId);
  const codes = Array.isArray(body?.codes) ? body.codes : [];
  if (!codes.length) throw new ServiceError("empty_import", 400);
  if (codes.length > MAX_BATCH_ITEMS) throw new ServiceError("too_many_import_rows", 400);
  const productId = normalizeProductId(body?.productId);
  const expirationDate = parseExpirationDate(body?.expirationDate);
  if (expirationDate.getTime() <= Date.now() + PROMO_CODE_GRACE_PERIOD_MS) {
    throw new ServiceError("expiration_within_24_hours", 400);
  }
  const seen = new Set();
  const cleanCodes = codes.map((value) => {
    const code = normalizeStoreCode(value);
    const id = codeFingerprint(code);
    if (seen.has(id)) throw new ServiceError("duplicate_in_import", 409);
    seen.add(id);
    return { id, code };
  });
  const requestHash = idempotencyHash({ productId, expirationDate: expirationDate.toISOString(), codes: cleanCodes.map(({ code }) => code) });
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const productRef = db.collection("products").doc(productId);
  const codeRefs = cleanCodes.map((item) => db.collection("promoCodes").doc(item.id));
  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) throw new ServiceError("mutation_conflict", 409);
      return prior.result;
    }
    const snapshots = await transaction.getAll(productRef, ...codeRefs);
    const productSnapshot = snapshots[0];
    const codeSnapshots = snapshots.slice(1);
    if (!productSnapshot.exists) throw new ServiceError("unknown_product", 409);
    if (codeSnapshots.some((snapshot) => snapshot.exists)) throw new ServiceError("duplicate_existing", 409);
    const product = productSnapshot.data();
    cleanCodes.forEach((item, index) => {
      transaction.create(codeRefs[index], {
        code: item.code,
        codeFingerprint: item.id,
        productId,
        platform: product.platform,
        expiresAt: Timestamp.fromDate(expirationDate),
        status: "available",
        assignedCampaignToken: null,
        assignedAt: null,
        importedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    const result = { imported: cleanCodes.length };
    transaction.create(mutationRef, { mutationId, requestHash, adminUid: admin.uid, result, createdAt: FieldValue.serverTimestamp() });
    writeAudit(transaction, db, admin, "promo_codes_imported", { importedCount: cleanCodes.length });
    return result;
  });
}

export async function previewPromoCodes(db, body) {
  const codes = Array.isArray(body?.codes) ? body.codes : [];
  if (!codes.length) throw new ServiceError("empty_import", 400);
  if (codes.length > MAX_PREVIEW_ITEMS) throw new ServiceError("too_many_import_rows", 400);
  const productId = normalizeProductId(body?.productId);
  const expirationDate = parseExpirationDate(body?.expirationDate);
  const expirationTooSoon = expirationDate.getTime() <= Date.now() + PROMO_CODE_GRACE_PERIOD_MS;

  const seen = new Set();
  const rows = codes.map((value, index) => {
    const issues = [];
    let code = null;
    let id = null;
    try {
      code = normalizeStoreCode(value);
      id = codeFingerprint(code);
    } catch {
      issues.push("malformed");
    }
    if (expirationTooSoon) issues.push("expiration_within_24_hours");
    if (id && seen.has(id)) issues.push("duplicate_in_import");
    if (id) seen.add(id);
    return {
      row: index + 1,
      code,
      id,
      maskedCode: code ? `${code.slice(0, 4)}••••${code.slice(-4)}` : null,
      issues,
    };
  });

  const productSnapshot = await db.collection("products").doc(productId).get();
  if (!productSnapshot.exists) throw new ServiceError("unknown_product", 409);

  const ids = [...new Set(rows.map((row) => row.id).filter(Boolean))];
  const existingCodes = new Set();
  for (let offset = 0; offset < ids.length; offset += MAX_BATCH_ITEMS) {
    const references = ids
      .slice(offset, offset + MAX_BATCH_ITEMS)
      .map((id) => db.collection("promoCodes").doc(id));
    const snapshots = await db.getAll(...references);
    snapshots.forEach((snapshot) => {
      if (snapshot.exists) existingCodes.add(snapshot.id);
    });
  }
  for (const row of rows) {
    if (row.id && existingCodes.has(row.id)) row.issues.push("duplicate_existing");
  }

  const publicRows = rows.map((row) => ({
    row: row.row,
    maskedCode: row.maskedCode,
    issues: [...new Set(row.issues)],
  }));
  return {
    rows: publicRows,
    summary: {
      total: rows.length,
      valid: rows.filter((row) => row.issues.length === 0).length,
      invalid: rows.filter((row) => row.issues.length > 0).length,
    },
  };
}

export function createCampaignManagerHandler({ db, consumeRateLimit }) {
  return async function handleCampaignManager(request, admin, path) {
    if (request.method === "GET" && path === "/admin/dashboard/status") {
      return { authorized: true, expiresAt: new Date(admin.expiresAt).toISOString() };
    }
    if (request.method === "GET" && path === "/admin/dashboard/catalog") {
      return getCampaignManagerCatalog(db);
    }
    if (request.method === "GET" && path === "/admin/dashboard/summary") {
      await consumeRateLimit("admin_dashboard_summary", admin.uid, 60, 60 * 60 * 1000);
      return getCampaignManagerSummary(db);
    }
    if (request.method === "GET" && path === "/admin/desktop/status") {
      return { email: admin.email ?? null, uid: admin.uid, authorized: true };
    }
    if (request.method === "POST" && path === "/admin/desktop/authorize") {
      await consumeRateLimit("desktop_authorize", admin.uid, 20, 60 * 60 * 1000);
      return authorizeDesktop(db, admin, request.body);
    }
    if (request.method === "GET" && path === "/admin/campaign-manager/catalog") {
      return getCampaignManagerCatalog(db);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/campaign") {
      await consumeRateLimit("publisher_campaign", admin.uid, 120, 60 * 60 * 1000);
      return saveCampaign(db, admin, request.body);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/campaign-token-batch-details") {
      await consumeRateLimit("publisher_batch_read", admin.uid, 120, 60 * 60 * 1000);
      return getCampaignTokenBatch(db, request.body);
    }
    if (request.method === "GET" && path === "/admin/campaign-manager/summary") {
      await consumeRateLimit("publisher_summary", admin.uid, 60, 60 * 60 * 1000);
      return getCampaignManagerSummary(db);
    }
    if (request.method === "GET" && path === "/admin/campaign-manager/redemptions") {
      await consumeRateLimit("publisher_redemption_dashboard", admin.uid, 60, 60 * 60 * 1000);
      return getCampaignManagerRedemptions(db);
    }
    if (request.method === "GET" && path === "/admin/dashboard/redemptions") {
      await consumeRateLimit("admin_dashboard_redemptions", admin.uid, 60, 60 * 60 * 1000);
      return getAdminDashboardRedemptions(db);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/catalog") {
      await consumeRateLimit("publisher_catalog", admin.uid, 60, 60 * 60 * 1000);
      return publishCatalog(db, admin, request.body);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/reusable-token") {
      await consumeRateLimit("publisher_token", admin.uid, 120, 60 * 60 * 1000);
      return setReusableCampaignToken(db, admin, request.body);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/single-use-batch") {
      await consumeRateLimit("publisher_batch", admin.uid, 60, 60 * 60 * 1000);
      return publishSingleUseBatch(db, admin, request.body);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/promo-codes") {
      await consumeRateLimit("publisher_inventory", admin.uid, 60, 60 * 60 * 1000);
      return importPromoCodes(db, admin, request.body);
    }
    if (request.method === "POST" && path === "/admin/campaign-manager/promo-codes/preview") {
      await consumeRateLimit("publisher_inventory_preview", admin.uid, 60, 60 * 60 * 1000);
      return previewPromoCodes(db, request.body);
    }
    throw new ServiceError("not_found", 404);
  };
}
