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
import { expirationSortValue } from "./repository.js";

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

export async function publishCatalog(db, admin, body) {
  const mutationId = assertMutationId(body?.mutationId);
  const products = Array.isArray(body?.products) ? body.products : [];
  const campaigns = Array.isArray(body?.campaigns) ? body.campaigns : [];
  if (products.length + campaigns.length === 0) throw new ServiceError("empty_import", 400);
  if (products.length + campaigns.length > MAX_BATCH_ITEMS) {
    throw new ServiceError("too_many_import_rows", 400);
  }

  const cleanProducts = products.map((item) => ({
    id: normalizeProductId(item?.id),
    name: displayName(item?.name, "product_name"),
    platform: normalizePlatform(item?.platform),
    isActive: item?.isActive !== false,
  }));
  const cleanCampaigns = campaigns.map((item) => {
    const id = normalizeCampaignCode(item?.campaignCode ?? item?.id);
    const productIds = [...new Set((item?.productIds ?? []).map(normalizeProductId))];
    if (!productIds.length) throw new ServiceError("campaign_requires_products", 400);
    const description = typeof item?.description === "string" ? item.description.trim() : "";
    if (description.length > 1000) throw new ServiceError("invalid_campaign_description", 400);
    return {
      id,
      name: displayName(item?.name, "campaign_name"),
      description,
      productIds,
      isActive: item?.isActive !== false,
    };
  });
  if (new Set(cleanProducts.map((item) => item.id)).size !== cleanProducts.length) {
    throw new ServiceError("duplicate_in_import", 409);
  }
  if (new Set(cleanCampaigns.map((item) => item.id)).size !== cleanCampaigns.length) {
    throw new ServiceError("duplicate_in_import", 409);
  }

  const requestHash = idempotencyHash({ products: cleanProducts, campaigns: cleanCampaigns });
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const productRefs = cleanProducts.map((item) => db.collection("products").doc(item.id));
  const campaignRefs = cleanCampaigns.map((item) => db.collection("campaigns").doc(item.id));
  const referencedProductIds = [...new Set(cleanCampaigns.flatMap((item) => item.productIds))];
  const referencedRefs = referencedProductIds.map((id) => db.collection("products").doc(id));

  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) {
        throw new ServiceError("mutation_conflict", 409);
      }
      return prior.result;
    }
    const refsToRead = [...productRefs, ...campaignRefs, ...referencedRefs];
    const snapshots = refsToRead.length ? await transaction.getAll(...refsToRead) : [];
    const productsById = new Map();
    referencedProductIds.forEach((id, index) => {
      const existing = snapshots[productRefs.length + campaignRefs.length + index];
      productsById.set(id, existing.exists || cleanProducts.some((item) => item.id === id));
    });
    if (referencedProductIds.some((id) => !productsById.get(id))) {
      throw new ServiceError("unknown_product", 409);
    }
    const existingProductSnapshots = snapshots.slice(0, productRefs.length);
    const existingCampaignSnapshots = snapshots.slice(productRefs.length, productRefs.length + campaignRefs.length);
    cleanProducts.forEach((item, index) => {
      const old = existingProductSnapshots[index].data();
      transaction.set(productRefs[index], {
        ...item,
        createdAt: old?.createdAt ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    cleanCampaigns.forEach((item, index) => {
      const old = existingCampaignSnapshots[index].data();
      transaction.set(campaignRefs[index], {
        ...item,
        createdAt: old?.createdAt ?? FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });
    });
    const result = { products: cleanProducts.length, campaigns: cleanCampaigns.length };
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
  if (tokens.some((token) => !token.startsWith(`${campaignId}_`) || !SUFFIX_PATTERN.test(token.slice(campaignId.length + 1)))) {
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
  const seen = new Set();
  const cleanCodes = codes.map((item) => {
    const code = normalizeStoreCode(item?.code);
    const id = codeFingerprint(code);
    if (seen.has(id)) throw new ServiceError("duplicate_in_import", 409);
    seen.add(id);
    const productId = normalizeProductId(item?.productId);
    let expirationDate = null;
    if (item?.expirationDate) {
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(item.expirationDate);
      const parsed = new Date(dateOnly ? `${item.expirationDate}T23:59:59.999Z` : item.expirationDate);
      if (Number.isNaN(parsed.valueOf())) throw new ServiceError("invalid_expiration_date", 400);
      expirationDate = Timestamp.fromDate(parsed);
    }
    return { id, code, productId, expirationDate };
  });
  const requestHash = idempotencyHash(cleanCodes.map(({ code, productId, expirationDate }) => ({ code, productId, expirationDate: expirationDate?.toMillis?.() ?? null })));
  const mutationRef = db.collection("publisherMutations").doc(mutationId);
  const productIds = [...new Set(cleanCodes.map((item) => item.productId))];
  const productRefs = productIds.map((id) => db.collection("products").doc(id));
  const codeRefs = cleanCodes.map((item) => db.collection("promoCodes").doc(item.id));
  return db.runTransaction(async (transaction) => {
    const mutation = await transaction.get(mutationRef);
    if (mutation.exists) {
      const prior = mutation.data();
      if (prior.adminUid !== admin.uid || prior.requestHash !== requestHash) throw new ServiceError("mutation_conflict", 409);
      return prior.result;
    }
    const snapshots = await transaction.getAll(...productRefs, ...codeRefs);
    const productSnapshots = snapshots.slice(0, productRefs.length);
    const codeSnapshots = snapshots.slice(productRefs.length);
    if (productSnapshots.some((snapshot) => !snapshot.exists)) throw new ServiceError("unknown_product", 409);
    if (codeSnapshots.some((snapshot) => snapshot.exists)) throw new ServiceError("duplicate_existing", 409);
    const productsById = new Map(productSnapshots.map((snapshot) => [snapshot.id, snapshot.data()]));
    const now = new Date();
    cleanCodes.forEach((item, index) => {
      const product = productsById.get(item.productId);
      const expirationDateSort = expirationSortValue(item.expirationDate?.toDate?.() ?? null);
      transaction.create(codeRefs[index], {
        code: item.code,
        codeFingerprint: item.id,
        productId: item.productId,
        platform: product.platform,
        expirationDate: item.expirationDate,
        expirationDateSort,
        status: item.expirationDate && item.expirationDate.toDate() <= now ? "expired" : "available",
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

  const seen = new Set();
  const rows = codes.map((item, index) => {
    const issues = [];
    let code = null;
    let id = null;
    let productId = null;
    let expirationDate = null;
    try {
      code = normalizeStoreCode(item?.code);
      id = codeFingerprint(code);
    } catch {
      issues.push("malformed");
    }
    try {
      productId = normalizeProductId(item?.productId);
    } catch {
      issues.push("invalid_product_id");
    }
    if (item?.expirationDate) {
      const raw = String(item.expirationDate);
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
      const parsed = new Date(dateOnly ? `${raw}T23:59:59.999Z` : raw);
      if (Number.isNaN(parsed.valueOf())) issues.push("invalid_expiration_date");
      else expirationDate = parsed;
    }
    if (id && seen.has(id)) issues.push("duplicate_in_import");
    if (id) seen.add(id);
    return {
      row: index + 1,
      code,
      id,
      productId,
      expirationDate,
      maskedCode: code ? `${code.slice(0, 4)}••••${code.slice(-4)}` : null,
      issues,
    };
  });

  const productIds = [...new Set(rows.map((row) => row.productId).filter(Boolean))];
  const existingProducts = new Set();
  for (let offset = 0; offset < productIds.length; offset += MAX_BATCH_ITEMS) {
    const references = productIds
      .slice(offset, offset + MAX_BATCH_ITEMS)
      .map((id) => db.collection("products").doc(id));
    const snapshots = await db.getAll(...references);
    snapshots.forEach((snapshot) => {
      if (snapshot.exists) existingProducts.add(snapshot.id);
    });
  }
  for (const row of rows) {
    if (row.productId && !existingProducts.has(row.productId)) row.issues.push("unknown_product");
  }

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
