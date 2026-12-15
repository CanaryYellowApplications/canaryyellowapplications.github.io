import { callPromoApi } from "/scripts/promo-api.js?v=20261212-2";

const platformLabels = Object.freeze({ ios: "iOS", macos: "macOS", android: "Android" });

const elements = {
  signInPanel: document.querySelector("#sign-in-panel"),
  passwordForm: document.querySelector("#password-form"),
  password: document.querySelector("#admin-password"),
  signIn: document.querySelector("#sign-in"),
  signOut: document.querySelector("#sign-out"),
  status: document.querySelector("#status"),
  error: document.querySelector("#error"),
  dashboard: document.querySelector("#dashboard"),
  dashboardError: document.querySelector("#dashboard-error"),
  stats: document.querySelector("#stats"),
  campaigns: document.querySelector("#campaigns"),
  products: document.querySelector("#products"),
  redemptions: document.querySelector("#redemptions"),
};

function cell(row, value, className = "") {
  const item = document.createElement("td");
  item.textContent = value ?? "—";
  if (className) item.className = className;
  row.append(item);
  return item;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "—" : new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function pill(label, active) {
  const badge = document.createElement("span");
  badge.className = `badge ${active ? "active" : "inactive"}`;
  badge.textContent = label;
  return badge;
}

function renderStats(summary) {
  const values = [
    ["Campaigns", `${summary.campaigns.active} active / ${summary.campaigns.total} total`],
    ["Products", `${summary.products.active} active / ${summary.products.total} total`],
    ["Promo codes available", summary.promoCodes.available],
    ["Promo codes assigned", summary.promoCodes.assigned],
    ["Token redemptions", summary.redemptions],
    ["Single-use tokens", `${summary.campaignTokens.singleUseAvailable} available / ${summary.campaignTokens.singleUseRedeemed} redeemed`],
  ];
  elements.stats.replaceChildren(...values.map(([label, value]) => {
    const card = document.createElement("article");
    card.className = "stat-card";
    const title = document.createElement("span");
    title.textContent = label;
    const number = document.createElement("strong");
    number.textContent = value;
    card.append(title, number);
    return card;
  }));
}

function renderCampaigns(campaigns, batches) {
  document.querySelector("#campaign-count").textContent = `${campaigns.length} total`;
  if (!campaigns.length) {
    elements.campaigns.innerHTML = '<p class="empty">No campaigns yet.</p>';
    return;
  }
  const batchTotals = new Map();
  for (const batch of batches) {
    const totals = batchTotals.get(batch.campaignId) ?? { published: 0, available: 0, redeemed: 0 };
    totals.published += batch.publishedCount ?? batch.quantity ?? 0;
    totals.available += batch.availableCount ?? 0;
    totals.redeemed += batch.redeemedCount ?? 0;
    batchTotals.set(batch.campaignId, totals);
  }
  elements.campaigns.replaceChildren(...campaigns.map((campaign) => {
    const card = document.createElement("article");
    card.className = "campaign-card";
    const heading = document.createElement("div");
    heading.className = "campaign-title";
    const title = document.createElement("h3");
    title.textContent = campaign.name;
    heading.append(title, pill(campaign.isActive === false ? "Inactive" : "Active", campaign.isActive !== false));
    const id = document.createElement("p");
    id.className = "identifier";
    id.textContent = campaign.id;
    card.append(heading, id);
    if (campaign.description) {
      const description = document.createElement("p");
      description.className = "description";
      description.textContent = campaign.description;
      card.append(description);
    }
    const reusable = campaign.reusableCampaignToken;
    const tokenSummary = document.createElement("div");
    tokenSummary.className = "token-summary";
    const reusableCopy = reusable
      ? `Reusable token ${reusable.isActive ? "active" : "inactive"} · ${reusable.redemptionCount ?? 0} redemptions${reusable.maxRedemptions == null ? "" : ` / ${reusable.maxRedemptions} max`}`
      : "No reusable token";
    const single = batchTotals.get(campaign.id) ?? { published: 0, available: 0, redeemed: 0 };
    const singleCopy = `Single-use tokens · ${single.available} available · ${single.redeemed} redeemed · ${single.published} published`;
    for (const text of [reusableCopy, singleCopy]) {
      const line = document.createElement("p");
      line.textContent = text;
      tokenSummary.append(line);
    }
    card.append(tokenSummary);
    const products = document.createElement("p");
    products.className = "campaign-products";
    const names = campaign.productNames ?? [];
    products.textContent = names.length ? `Products: ${names.join(", ")}` : `Products: ${(campaign.productIds ?? []).join(", ") || "None"}`;
    card.append(products);
    return card;
  }));
}

function renderProducts(products, summary) {
  document.querySelector("#product-count").textContent = `${products.length} total`;
  const inventory = new Map(summary.promoCodes.byProduct.map((item) => [item.productId, item]));
  if (!products.length) {
    const row = document.createElement("tr");
    const empty = cell(row, "No products yet.");
    empty.colSpan = 7;
    elements.products.replaceChildren(row);
    return;
  }
  elements.products.replaceChildren(...products.map((product) => {
    const row = document.createElement("tr");
    const stock = inventory.get(product.id) ?? {};
    cell(row, product.name);
    cell(row, product.platform ?? ((product.supportedPlatforms ?? []).join(", ") || "—"));
    const status = document.createElement("td");
    status.append(pill(product.isActive === false ? "Inactive" : "Active", product.isActive !== false));
    row.append(status);
    cell(row, stock.total ?? 0);
    cell(row, stock.available ?? 0);
    cell(row, stock.assigned ?? 0);
    cell(row, stock.expiringWithin24Hours ?? 0);
    return row;
  }));
}

function renderRedemptions(redemptions) {
  if (!redemptions.length) {
    const row = document.createElement("tr");
    const empty = cell(row, "No redemptions yet.");
    empty.colSpan = 5;
    elements.redemptions.replaceChildren(row);
    return;
  }
  elements.redemptions.replaceChildren(...redemptions.map((redemption) => {
    const row = document.createElement("tr");
    cell(row, formatDate(redemption.redeemedAt));
    cell(row, redemption.campaignName);
    cell(row, redemption.productName);
    cell(row, redemption.platform);
    cell(row, redemption.tokenType === "singleUse" ? "Single-use" : redemption.tokenType === "reusable" ? "Reusable" : redemption.tokenType);
    return row;
  }));
}

async function loadDashboard(token) {
  elements.error.hidden = true;
  elements.signInPanel.hidden = false;
  elements.dashboard.hidden = true;
  elements.status.textContent = "Checking password session…";
  elements.signIn.disabled = true;
  try {
    const session = await callPromoApi("/admin/dashboard/status", {
      method: "GET",
      authorization: token,
      includeAppCheck: false,
    });
    const [catalog, summary, redemptions] = await Promise.all([
      callPromoApi("/admin/dashboard/catalog", { method: "GET", authorization: token, includeAppCheck: false }),
      callPromoApi("/admin/dashboard/summary", { method: "GET", authorization: token, includeAppCheck: false }),
      callPromoApi("/admin/dashboard/redemptions", { method: "GET", authorization: token, includeAppCheck: false }),
    ]);
    const productsById = new Map(catalog.products.map((product) => {
      const platform = platformLabels[String(product.platform ?? "").toLowerCase()] ?? product.platform;
      const label = platform ? `${product.name} (${platform})` : product.name;
      return [product.id, label];
    }));
    const campaigns = catalog.campaigns.map((campaign) => ({
      ...campaign,
      productNames: (campaign.productIds ?? []).map((id) => productsById.get(id) ?? id),
    }));
    renderStats(summary);
    renderCampaigns(campaigns, summary.campaignTokenBatchDetails);
    renderProducts(catalog.products, summary);
    renderRedemptions(redemptions);
    document.querySelector("#refreshed-at").textContent = `Updated ${formatDate(summary.snapshotAt)}`;
    elements.dashboard.hidden = false;
    elements.signInPanel.hidden = true;
    elements.signOut.hidden = false;
    elements.status.textContent = `Session expires ${formatDate(session.expiresAt)}.`;
  } catch (error) {
    if (error.code === "dashboard_session_invalid") {
      sessionStorage.removeItem("adminDashboardSession");
      elements.signOut.hidden = true;
    }
    elements.signInPanel.hidden = false;
    elements.error.textContent = error.message || "Could not load the admin dashboard.";
    elements.error.hidden = false;
    elements.status.textContent = "Enter the admin password to continue.";
    elements.dashboard.hidden = true;
  } finally {
    elements.signIn.disabled = false;
  }
}

elements.passwordForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  elements.error.hidden = true;
  elements.signIn.disabled = true;
  elements.status.textContent = "Checking password…";
  try {
    const result = await callPromoApi("/dashboard/login", {
      body: { password: elements.password.value },
      includeAppCheck: false,
    });
    elements.password.value = "";
    sessionStorage.setItem("adminDashboardSession", result.token);
    await loadDashboard(result.token);
  } catch (error) {
    elements.error.textContent = error.message || "The password could not be checked.";
    elements.error.hidden = false;
    elements.status.textContent = "Enter the admin password to continue.";
    elements.signIn.disabled = false;
  }
});

elements.signOut.addEventListener("click", async () => {
  const token = sessionStorage.getItem("adminDashboardSession");
  if (token) {
    try {
      await callPromoApi("/dashboard/logout", { authorization: token, includeAppCheck: false });
    } catch {
      // Clear the local session even if the server is unreachable.
    }
  }
  sessionStorage.removeItem("adminDashboardSession");
  elements.signOut.hidden = true;
  elements.dashboard.hidden = true;
  elements.signInPanel.hidden = false;
  elements.status.textContent = "Your session has ended.";
  elements.password.focus();
});

const existingSession = sessionStorage.getItem("adminDashboardSession");
if (existingSession) {
  elements.signOut.hidden = false;
  loadDashboard(existingSession);
}
