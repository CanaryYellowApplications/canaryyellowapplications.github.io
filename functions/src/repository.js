import { FieldValue, Timestamp } from "firebase-admin/firestore";

import { auditEventExpiresAt } from "./retention.js";

const NEVER_EXPIRES = Timestamp.fromDate(new Date("9999-12-31T23:59:59.999Z"));

function dataFrom(snapshot) {
  return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
}

function productReference(db, id) {
  return db.collection("products").doc(String(id));
}

function campaignReference(db, id) {
  return db.collection("campaigns").doc(String(id));
}

function campaignTokenReference(db, token) {
  return db.collection("campaignTokens").doc(token);
}

export function createFirestoreRepository(db) {
  return {
    async getCampaignToken(token) {
      return dataFrom(await campaignTokenReference(db, token).get());
    },

    async getCampaign(id) {
      return dataFrom(await campaignReference(db, id).get());
    },

    async getCampaignProducts(ids) {
      if (!ids.length) return [];
      const snapshots = await db.getAll(...ids.map((id) => productReference(db, id)));
      return snapshots.map(dataFrom).filter(Boolean);
    },

    async hasAvailablePromoCode(productId, now = new Date()) {
      const snapshot = await db
        .collection("promoCodes")
        .where("productId", "==", String(productId))
        .where("status", "==", "available")
        .where("expirationDateSort", ">", Timestamp.fromDate(now))
        .limit(1)
        .get();
      return !snapshot.empty;
    },

    async runTransaction(operation) {
      return db.runTransaction(async (firestoreTransaction) => {
        const transaction = {
          async getCampaignToken(token) {
            return dataFrom(await firestoreTransaction.get(campaignTokenReference(db, token)));
          },

          async getCampaign(id) {
            return dataFrom(await firestoreTransaction.get(campaignReference(db, id)));
          },

          async getProduct(id) {
            return dataFrom(await firestoreTransaction.get(productReference(db, id)));
          },

          async findAvailablePromoCode(productId, now) {
            const query = db
              .collection("promoCodes")
              .where("productId", "==", String(productId))
              .where("status", "==", "available")
              .where("expirationDateSort", ">", Timestamp.fromDate(now))
              .orderBy("expirationDateSort", "asc")
              .orderBy("importedAt", "asc")
              .limit(1);
            const snapshot = await firestoreTransaction.get(query);
            return snapshot.empty ? null : dataFrom(snapshot.docs[0]);
          },

          async assignPromoCode(codeId, campaignToken) {
            firestoreTransaction.update(db.collection("promoCodes").doc(codeId), {
              status: "assigned",
              assignedCampaignToken: campaignToken,
              assignedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          },

          async recordCampaignTokenRedemption(token, record) {
            const update = {
              redemptionCount: FieldValue.increment(1),
              updatedAt: FieldValue.serverTimestamp(),
            };
            if (record.type === "singleUse") {
              update.status = "redeemed";
              update.redeemedAt = FieldValue.serverTimestamp();
            }
            firestoreTransaction.update(campaignTokenReference(db, token), update);
          },

          async createRedemption(redemption) {
            const reference = db.collection("redemptions").doc();
            firestoreTransaction.create(reference, {
              ...redemption,
              redeemedAt: FieldValue.serverTimestamp(),
            });
            firestoreTransaction.create(db.collection("auditEvents").doc(), {
              type: "redemption_succeeded",
              campaignToken: redemption.campaignToken,
              campaignId: redemption.campaignId,
              tokenType: redemption.tokenType,
              productId: redemption.productId,
              platform: redemption.platform,
              promoCodeId: redemption.promoCodeId,
              expiresAt: auditEventExpiresAt(),
              createdAt: FieldValue.serverTimestamp(),
            });
          },
        };

        return operation(transaction);
      });
    },
  };
}

export function expirationSortValue(expirationDate) {
  return expirationDate ? Timestamp.fromDate(expirationDate) : NEVER_EXPIRES;
}
