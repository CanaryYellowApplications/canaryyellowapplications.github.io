# Campaign promo-code redemption

## Product model

- Fleet Manager is the source of truth for Product identity. A **CYA App ID** (`cyaAppId`) identifies an app across platforms; a **CYA Product ID** (`cyaProductId`) identifies that app on one platform. These internal IDs are separate from store IDs and package identifiers.
- A **Product** is one app on one platform. An app on iOS and Android has two Product records. Every Fleet Manager app has a CYA App ID; a CYA Product ID is assigned when a platform has a store listing.
- A **Campaign** has a Campaign ID, name, optional customer-facing description, active state, and its applicable Products.
- A **Campaign Token** is the text a customer enters. It always opens a Campaign, then the customer chooses one available Product.
- A Campaign ID is not redeemable by default. Activating the Campaign's optional Reusable Campaign Token makes the exact Campaign ID redeemable.
- A Single-Use Campaign Token is the Campaign ID plus `_` and a fixed six-character suffix. It can be redeemed once.
- Both Campaign Token types share the same promo-code inventory for each Product. Products with no available codes are omitted from the customer choices.

Fleet Manager owns the app and Product catalog. Campaign Manager reads that catalog and authors Campaigns, Campaign Tokens, and promo-code inventory. It does not create, edit, or archive Products. Firebase holds the published runtime catalog and redemption data. The website is the customer redemption surface. Browser clients never read or write Firestore directly.

## Customer redemption

The static site has one unlinked route, `/redeem/`. It calls the Firebase HTTPS Function:

1. `POST /validate` with `{ "campaignToken": "SPRING26" }` returns the Campaign and Products that are active and have available promo codes.
2. The customer chooses a Product and acknowledges the one-time display warning.
3. `POST /redeem` with `{ "campaignToken": "SPRING26", "productId": "…", "acknowledged": true }` atomically assigns the earliest-expiring available promo code, increments the Campaign Token's redemption count, and writes one permanent redemption record.
4. Only the successful response contains the full promo code. It is shown once in the current page session; the public flow cannot retrieve it again. Codes with 24 hours or less remaining before their recorded expiration are excluded both when products are listed and when a code is assigned. Customers are told to redeem within 24 hours; the store expiration date remains authoritative.

The final transaction verifies that the Campaign Token and Campaign are active, the Product belongs to that Campaign, and the Product still has inventory. Concurrent requests cannot assign the same promo code or exceed a Campaign Token's limit. A failed transaction changes nothing.

## Firestore collections

### `products/{CYA_PRODUCT_ID}`

`id`, `cyaProductId`, `cyaAppId`, `name`, `platform`, `isActive`, `createdAt`, `updatedAt`

The document ID and `cyaProductId` are the stable Fleet Manager-assigned Product ID. Product names may repeat across platforms. `cyaAppId` connects platform-specific Products to the website's app icon and description records.

### `campaigns/{CAMPAIGN_ID}`

`id`, `name`, `description`, `productIds`, `isActive`, `createdAt`, `updatedAt`

The Campaign ID is the document ID. Campaigns must include at least one Product.

### `campaignTokens/{CAMPAIGN_TOKEN}`

`token`, `campaignId`, `type`, `status`, `isActive`, `maxRedemptions`, `redemptionCount`, `batchId`, `createdAt`, `updatedAt`, and for redeemed Single-Use Campaign Tokens, `redeemedAt`.

Reusable Campaign Token records are created only when explicitly activated. Their document ID and text equal the Campaign ID. A null redemption limit means unlimited. Deactivation preserves the count and limit. Each generated Single-Use Campaign Token has its own record and a maximum count of one.

### `campaignTokenBatches/{CAMPAIGN_ID_BATCH_ID}`

`campaignId`, local `batchId`, total `quantity`, `publishedCount`, and timestamps. Large batches upload in idempotent chunks of up to 400 Campaign Tokens. Each Campaign Token also has its own record so it can be redeemed exactly once.

### `promoCodes/{SHA256_FINGERPRINT}`

`code`, `codeFingerprint`, `productId`, `platform`, required `expiresAt`, `status`, `assignedCampaignToken`, `assignedAt`, `importedAt`, `updatedAt`.

Campaign Manager requires one expiration date per import. It applies that date to every code in the import; the date is stored as the end of that UTC day. Promo codes are only eligible while `expiresAt` is more than 24 hours in the future.

The full promo code is kept only in this server-only collection. Status is `available` or `assigned`; expiration eligibility is determined from `expiresAt`. A fingerprint prevents duplicate imports without placing promo-code text in document IDs.

### `redemptions/{AUTO_ID}`

Permanent history: `campaignToken`, `campaignId`, `campaignName`, `tokenType`, `productId`, `productName`, `platform`, `promoCodeId`, `maskedCode`, and `redeemedAt`. The full promo code is not copied into this record.

### Operational collections

- `auditEvents/{AUTO_ID}` stores minimal administrative and redemption metadata and expires after 30 days.
- `rateLimits/{HASH}` stores hashed rate-limit subjects and short-lived counters.
- `desktopAuthCodes/{SHA256_CODE}` stores short-lived, single-use PKCE authorization records for Campaign Manager sign-in.
- `publisherMutations/{MUTATION_ID}` makes retried Campaign Manager publishing requests idempotent.

Fleet Manager publishes the Product catalog. Campaign Manager saves Campaigns individually; a Campaign write cannot remove unrelated Campaigns. When an old Product document can be uniquely matched to an incoming CYA Product by app name and platform, its promo-code and redemption records have only their `productId` updated to the CYA Product ID. Code status, assignment, expiration, fingerprint, token, and redemption details are preserved. If records cannot be matched unambiguously, the publish is rejected before any writes. Campaign Token and batch records are not changed by Product catalog updates.

## Campaign Manager API

The local utility signs in through the unlisted `/admin/promos/connect/` route using Google authentication and a PKCE loopback exchange. Its Firebase refresh token is stored in macOS Keychain. The management page at `/admin/promos/` is deprecated; browser-side administrative reads and writes are not part of the model.

Campaign Manager creates and edits Campaign documents through authenticated Firebase endpoints. Firebase is the source of truth for Campaigns, Campaign Tokens, and Single-Use Campaign Token batches; the local SQLite database is only a UI cache and is refreshed from Firebase when Campaign Manager opens or returns to the Campaigns page. The Campaign Manager sync action refreshes that cache and never treats missing local rows as deletion requests. Fleet Manager remains authoritative for Apps and Products, which Campaign Manager reads and publishes separately.

Authenticated Campaign Manager endpoints:

- `GET /admin/campaign-manager/catalog` reads Products, Campaigns, and reusable-token status/counts.
- `POST /admin/campaign-manager/catalog` publishes Fleet Manager Product metadata only.
- `POST /admin/campaign-manager/campaign` creates or updates one Campaign and its Product associations.
- `POST /admin/campaign-manager/campaign-token-batch-details` reads a batch's Campaign Tokens for the authenticated utility.
- `POST /admin/campaign-manager/reusable-token` activates or deactivates a Campaign's one Reusable Campaign Token and preserves its redemption count.
- `POST /admin/campaign-manager/single-use-batch` publishes up to 400 six-character Single-Use Campaign Tokens with a batch record.
- `POST /admin/campaign-manager/promo-codes/preview` checks up to 2,500 codes for one Product and one required shared expiration date, and returns masked row issues.
- `POST /admin/campaign-manager/promo-codes` imports up to 400 promo codes for one Product with one required shared expiration date per atomic upload.

Each write includes a mutation ID. Repeating the same request is safe; reusing an ID for different content is rejected. Full promo-code values are never returned by catalog or inventory operations.

## Security and operations

- Firestore rules deny all client reads and writes. All customer and Campaign Manager access goes through the Function.
- Admin endpoints require a verified Firebase Authentication identity that is allowlisted or has an approved custom claim. The desktop flow uses a short-lived authorization code and PKCE.
- Public validation and redemption have per-IP rate limits. Optional Firebase App Check is enabled only after the web key is configured and verified.
- API responses use no-store cache headers. Promo-code values never appear in logs, URLs, browser storage, analytics, or error messages.
- Audit history expires after 30 days; redemption records and assigned promo codes remain indefinitely. Exceptional code recovery is intentionally not implemented.
- The Firebase project has a $25 monthly budget with notifications at 50%, 90%, and 100%. Budget notifications are alerts, not a hard spending cap.

## Current implementation state

The Firebase Functions, server-only Firestore rules, Fleet Manager catalog fields, Campaign Manager Firebase reader/writer, and `/redeem/` customer flow use this Campaign model. Fleet Manager remains the source of app and Product identity; Campaign Manager's Products page is a read-only view with promo-code import actions. Product catalog updates do not replace or remove Campaigns. The old browser admin page and claim-token API have been removed. No production catalog reset or publish is part of this code change.
