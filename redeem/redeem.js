import { callPromoApi } from "/scripts/promo-api.js";

let appCatalog = new Map();
const catalogUrl = document.querySelector('meta[name="cya-app-catalog"]')?.content || "/data/app-catalog.json";
const appCatalogReady = fetch(catalogUrl, { cache: "no-cache" })
  .then((response) => {
    if (!response.ok) throw new Error(`App catalog request failed (${response.status}).`);
    return response.json();
  })
  .then((catalog) => {
    if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.apps)) {
      throw new Error("The published app catalog has an unsupported format.");
    }
    appCatalog = new Map(catalog.apps.map((app) => [String(app.cyaAppId).toUpperCase(), app]));
  })
  .catch((error) => {
    console.error("Could not load the public app catalog.", error);
  });

const platformDetails = Object.freeze({
  ios: {
    label: "iOS",
    icon: "apple",
  },
  macos: {
    label: "macOS",
    icon: "apple",
  },
  android: {
    label: "Android",
    icon: "play",
  },
});

const canonicalMobileAppOrder = [
  "The Set Lighting App",
  "ScreenGlow Mobile",
  "Owner/Operator",
  "RDM-It",
  "OSC-It",
  "FalseColor+",
  "LuxLog",
];
const canonicalDesktopAppOrder = [
  "ScreenGlow Desktop",
  "Patch Parser",
];
const canonicalAppPresentationOrder = [
  ...canonicalMobileAppOrder,
  ...canonicalDesktopAppOrder,
];
const canonicalAppOrder = new Map(
  canonicalAppPresentationOrder.map((name, index) => [normalizeAppName(name), index]),
);
const canonicalAppCategory = new Map([
  ...canonicalMobileAppOrder.map((name) => [normalizeAppName(name), "mobile"]),
  ...canonicalDesktopAppOrder.map((name) => [normalizeAppName(name), "desktop"]),
]);

const appleIconPath =
  "M15.21 3.84c.98-1.19 1.63-2.84 1.45-4.49-1.42.06-3.14.95-4.15 2.14-.91 1.05-1.71 2.73-1.5 4.33 1.58.12 3.2-.8 4.2-1.98Zm1.43 2.34c-2.29-.13-4.23 1.3-5.32 1.3-1.12 0-2.82-1.23-4.66-1.19-2.39.04-4.6 1.39-5.83 3.54-2.51 4.34-.65 10.73 1.8 14.27 1.19 1.74 2.62 3.66 4.5 3.59 1.8-.07 2.49-1.15 4.67-1.15 2.17 0 2.8 1.15 4.69 1.11 1.95-.03 3.18-1.73 4.37-3.47 1.38-2.01 1.94-3.97 1.97-4.08-.04-.01-3.77-1.45-3.81-5.76-.03-3.6 2.94-5.32 3.08-5.4-1.68-2.45-4.27-2.72-5.46-2.76Z";

const elements = {
  initialState: document.querySelector("#state-initial"),
  validState: document.querySelector("#state-valid"),
  successState: document.querySelector("#state-success"),
  tokenForm: document.querySelector("#campaign-token-form"),
  tokenInput: document.querySelector("#campaign-token"),
  tokenError: document.querySelector("#token-error"),
  continueButton: document.querySelector("#continue-button"),
  campaignName: document.querySelector("#campaign-name"),
  campaignDescription: document.querySelector("#campaign-description"),
  appOptions: document.querySelector("#app-options"),
  platformFieldset: document.querySelector("#platform-fieldset"),
  platformOptions: document.querySelector("#platform-options"),
  redeemForm: document.querySelector("#redeem-form"),
  acknowledgement: document.querySelector("#one-time-acknowledgement"),
  redeemError: document.querySelector("#redeem-error"),
  revealButton: document.querySelector("#reveal-button"),
  successProductIcon: document.querySelector("#success-product-icon"),
  successProduct: document.querySelector("#success-product"),
  successPlatformIcon: document.querySelector("#success-platform-icon"),
  directRedeemAction: document.querySelector("#direct-redeem-action"),
  appleAppStoreRedeemLink: document.querySelector("#apple-app-store-redeem-link"),
  appleStoreIcon: document.querySelector("#apple-store-icon"),
  appleAppStoreName: document.querySelector("#apple-app-store-name"),
  googlePlayRedeemLink: document.querySelector("#google-play-redeem-link"),
  googlePlayStoreIcon: document.querySelector("#google-play-store-icon"),
  instructionsLink: document.querySelector("#platform-instructions-link"),
  revealedCode: document.querySelector("#revealed-code"),
  copyButton: document.querySelector("#copy-button"),
  copyStatus: document.querySelector("#copy-status"),
  serviceStatus: document.querySelector("#service-status"),
};

let validatedCampaign = null;
let revealedCode = null;
let codeCopied = false;

function setBusy(button, busy, busyLabel, readyLabel) {
  button.disabled = busy;
  button.textContent = busy ? busyLabel : readyLabel;
  button.setAttribute("aria-busy", String(busy));
}

function showError(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function normalizeAppName(name) {
  return String(name ?? "")
    .trim()
    .replace(/\s+\((?:ios|macos|android)\)$/i, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function appCategory(group) {
  const canonicalCategory = canonicalAppCategory.get(normalizeAppName(group.name));
  if (canonicalCategory) return canonicalCategory;
  return group.products.some((product) => product.platform === "ios" || product.platform === "android")
    ? "mobile"
    : "desktop";
}

function appGroups(products) {
  const groups = new Map();
  for (const product of products) {
    if (!platformDetails[product.platform]) continue;
    const key = String(product.cyaAppId ?? "").trim().toUpperCase();
    if (!key) continue;
    const metadata = appCatalog.get(key);
    if (!groups.has(key)) groups.set(key, { key, name: metadata?.name || product.name.trim(), products: [] });
    groups.get(key).products.push(product);
  }
  return [...groups.values()].sort((first, second) => {
    const firstOrder = canonicalAppOrder.get(normalizeAppName(first.name)) ?? Number.MAX_SAFE_INTEGER;
    const secondOrder = canonicalAppOrder.get(normalizeAppName(second.name)) ?? Number.MAX_SAFE_INTEGER;
    return firstOrder - secondOrder;
  });
}

function platformIcon(platform) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", platform === "apple" ? "0 -1 24 30" : "0 0 24 24");
  svg.setAttribute("class", `choice-icon choice-icon-${platform}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  if (platform === "apple") {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", appleIconPath);
    svg.append(path);
    return svg;
  }

  const paths = [
    ["#34a853", "M3.79 2.06 13.9 12 3.8 21.94a2.07 2.07 0 0 1-.3-1.1V3.17c0-.4.1-.78.29-1.11Z"],
    ["#4285f4", "M17.05 15.1 5.76 22 14.6 13.3l2.45 1.8Z"],
    ["#fbbc04", "M20.5 10.92c1.33.73 1.33 1.9 0 2.63l-3.44 2.1-2.82-2.07 2.81-2.77 3.45 2.11Z"],
    ["#ea4335", "M17.06 8.83 14.25 11.6 5.76 3.99l11.3 4.84Z"],
  ];
  for (const [fill, data] of paths) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("fill", fill);
    path.setAttribute("d", data);
    svg.append(path);
  }
  return svg;
}

function appInfoIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "app-info-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "9");
  circle.setAttribute("fill", "none");
  circle.setAttribute("stroke", "currentColor");
  circle.setAttribute("stroke-width", "2");
  svg.append(circle);

  const point = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  point.setAttribute("cx", "12");
  point.setAttribute("cy", "7.5");
  point.setAttribute("r", "1.2");
  point.setAttribute("fill", "currentColor");
  svg.append(point);

  const stem = document.createElementNS("http://www.w3.org/2000/svg", "path");
  stem.setAttribute("d", "M12 11v6");
  stem.setAttribute("fill", "none");
  stem.setAttribute("stroke", "currentColor");
  stem.setAttribute("stroke-linecap", "round");
  stem.setAttribute("stroke-width", "2");
  svg.append(stem);
  return svg;
}

function closeAppInfoPopovers(returnFocus = false) {
  const openButtons = elements.appOptions.querySelectorAll(
    '.app-info-button[aria-expanded="true"]',
  );
  for (const button of openButtons) {
    button.setAttribute("aria-expanded", "false");
    const popover = document.getElementById(button.getAttribute("aria-controls"));
    if (popover) popover.hidden = true;
    if (returnFocus) button.focus();
  }
}

function showState(state) {
  elements.initialState.hidden = state !== "initial";
  elements.validState.hidden = state !== "valid";
  elements.successState.hidden = state !== "success";
}

function renderPlatforms(group) {
  elements.platformOptions.replaceChildren();
  elements.platformFieldset.hidden = !group;
  if (!group) return;

  const order = ["ios", "macos", "android"];
  const products = [...group.products].sort(
    (first, second) => order.indexOf(first.platform) - order.indexOf(second.platform),
  );
  for (const [index, product] of products.entries()) {
    const details = platformDetails[product.platform];
    const label = document.createElement("label");
    label.className = "choice-option platform-option";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "product";
    input.value = String(product.id);
    input.checked = products.length === 1 && index === 0;
    const card = document.createElement("span");
    card.className = "choice-card platform-option-card";
    card.append(platformIcon(details.icon));
    const platform = document.createElement("span");
    platform.textContent = details.label;
    card.append(platform);
    label.append(input, card);
    elements.platformOptions.append(label);
  }
  updateRevealButton();
}

function renderApps(products) {
  const groups = appGroups(products);
  elements.appOptions.replaceChildren();
  const categoryGroups = new Map([
    ["mobile", groups.filter((group) => appCategory(group) === "mobile")],
    ["desktop", groups.filter((group) => appCategory(group) === "desktop")],
  ]);
  const showCategoryHeadings = [...categoryGroups.values()].every((category) => category.length > 0);
  const categoryOptions = new Map();

  elements.appOptions.classList.toggle("categorized", showCategoryHeadings);
  if (showCategoryHeadings) {
    for (const [category, title] of [["mobile", "Mobile apps:"], ["desktop", "Desktop apps:"]]) {
      const section = document.createElement("section");
      section.className = "app-category";
      const heading = document.createElement("h3");
      heading.className = "app-category-heading";
      heading.textContent = title;
      const options = document.createElement("div");
      options.className = "app-category-options";
      section.append(heading, options);
      elements.appOptions.append(section);
      categoryOptions.set(category, options);
    }
  }

  for (const [index, group] of groups.entries()) {
    const option = document.createElement("div");
    option.className = "app-choice";

    const label = document.createElement("label");
    label.className = "choice-option app-option";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "app";
    input.value = group.key;
    input.checked = groups.length === 1;

    const card = document.createElement("span");
    card.className = "choice-card app-option-card";
    const iconSource = appCatalog.get(group.key)?.icon;
    if (iconSource) {
      const icon = document.createElement("img");
      icon.className = "app-option-icon";
      icon.src = iconSource;
      icon.alt = "";
      icon.loading = "lazy";
      card.append(icon);
    } else {
      const fallback = document.createElement("span");
      fallback.className = "app-option-fallback";
      fallback.setAttribute("aria-hidden", "true");
      fallback.textContent = group.name.slice(0, 1).toLocaleUpperCase();
      card.append(fallback);
    }
    const name = document.createElement("span");
    name.className = "app-option-name";
    name.textContent = group.name;
    card.append(name);
    label.append(input, card);

    const infoButton = document.createElement("button");
    infoButton.className = "app-info-button";
    infoButton.type = "button";
    infoButton.setAttribute("aria-label", `About ${group.name}`);
    infoButton.setAttribute("aria-haspopup", "dialog");
    infoButton.setAttribute("aria-expanded", "false");
    infoButton.setAttribute("aria-controls", `app-info-${index}`);
    infoButton.append(appInfoIcon());

    const infoPopover = document.createElement("div");
    infoPopover.className = "app-info-popover";
    infoPopover.id = `app-info-${index}`;
    infoPopover.setAttribute("role", "dialog");
    infoPopover.setAttribute("aria-label", `About ${group.name}`);
    infoPopover.tabIndex = -1;
    infoPopover.hidden = true;
    infoPopover.textContent = appCatalog.get(group.key)?.description ?? "More information about this app is not available yet.";

    option.append(label, infoButton, infoPopover);
    const target = showCategoryHeadings
      ? categoryOptions.get(appCategory(group))
      : elements.appOptions;
    target.append(option);
  }

  const selected = groups.length === 1 ? groups[0] : null;
  renderPlatforms(selected);
  updateRevealButton();
}

function selectedProduct() {
  const selectedId = elements.redeemForm.elements.product?.value;
  return validatedCampaign?.products.find((product) => String(product.id) === selectedId) ?? null;
}

function updateRevealButton() {
  elements.revealButton.disabled = !elements.acknowledgement.checked || !selectedProduct();
}

elements.tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(elements.tokenError, "");
  const campaignToken = elements.tokenInput.value.trim();
  if (!campaignToken) {
    showError(elements.tokenError, "Enter the Token you were given.");
    elements.tokenInput.focus();
    return;
  }

  setBusy(elements.continueButton, true, "Checking…", "Continue");
  elements.serviceStatus.textContent = "Checking your Token…";
  try {
    validatedCampaign = await callPromoApi("/validate", { body: { campaignToken } });
    await appCatalogReady;
    if (!validatedCampaign.products?.length) {
      validatedCampaign = null;
      showError(
        elements.tokenError,
        "This Campaign currently has no available apps. Please try again later.",
      );
      return;
    }
    elements.campaignName.textContent = validatedCampaign.campaign.name;
    elements.campaignDescription.textContent = validatedCampaign.campaign.description || "";
    elements.campaignDescription.hidden = !validatedCampaign.campaign.description;
    elements.acknowledgement.checked = false;
    renderApps(validatedCampaign.products);
    updateRevealButton();
    showError(elements.redeemError, "");
    window.history.pushState(
      { redemptionStep: "products" },
      "",
      `${window.location.pathname}${window.location.search}#products`,
    );
    showState("valid");
    elements.appOptions.focus();
  } catch (error) {
    showError(elements.tokenError, error.message);
    elements.tokenInput.select();
  } finally {
    setBusy(elements.continueButton, false, "Checking…", "Continue");
    elements.serviceStatus.textContent = "";
  }
});

elements.appOptions.addEventListener("change", (event) => {
  const input = event.target;
  if (!input.matches('input[name="app"]')) return;
  closeAppInfoPopovers();
  const group = appGroups(validatedCampaign?.products ?? []).find(
    (candidate) => candidate.key === input.value,
  );
  renderPlatforms(group);
});

elements.appOptions.addEventListener("click", (event) => {
  const button = event.target.closest(".app-info-button");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();

  const isOpen = button.getAttribute("aria-expanded") === "true";
  closeAppInfoPopovers();
  if (isOpen) return;

  button.setAttribute("aria-expanded", "true");
  const popover = document.getElementById(button.getAttribute("aria-controls"));
  if (popover) {
    popover.hidden = false;
    popover.focus();
  }
});

document.addEventListener("click", (event) => {
  const openButton = elements.appOptions.querySelector('.app-info-button[aria-expanded="true"]');
  if (openButton && !openButton.closest(".app-choice")?.contains(event.target)) {
    closeAppInfoPopovers();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!elements.appOptions.querySelector('.app-info-button[aria-expanded="true"]')) return;
  closeAppInfoPopovers(true);
});

elements.platformOptions.addEventListener("change", updateRevealButton);
elements.acknowledgement.addEventListener("change", updateRevealButton);

window.addEventListener("popstate", (event) => {
  if (event.state?.redemptionStep === "products" && validatedCampaign) {
    showState("valid");
    return;
  }

  elements.acknowledgement.checked = false;
  elements.revealButton.disabled = true;
  elements.appOptions.replaceChildren();
  elements.platformOptions.replaceChildren();
  elements.platformFieldset.hidden = true;
  showError(elements.redeemError, "");
  showState("initial");
});

elements.redeemForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(elements.redeemError, "");
  if (!validatedCampaign || !elements.acknowledgement.checked) {
    showError(elements.redeemError, "Acknowledge the one-time display warning before revealing your code.");
    return;
  }
  const product = selectedProduct();
  if (!product) {
    showError(elements.redeemError, "Choose an available app and platform before continuing.");
    return;
  }

  setBusy(elements.revealButton, true, "Assigning your code…", "Reveal Promo Code");
  elements.serviceStatus.textContent = "Securely assigning your promo code…";
  try {
    const result = await callPromoApi("/redeem", {
      body: {
        campaignToken: validatedCampaign.campaignToken,
        productId: String(product.id),
        acknowledged: true,
      },
      limitedUseAppCheck: true,
    });
    revealedCode = result.code;
    codeCopied = false;
    elements.revealedCode.textContent = revealedCode;
    elements.successProduct.textContent = result.productName;
    const productIcon = appCatalog.get(String(result.cyaAppId ?? "").toUpperCase())?.icon;
    if (productIcon) {
      elements.successProductIcon.src = productIcon;
      elements.successProductIcon.hidden = false;
    } else {
      elements.successProductIcon.removeAttribute("src");
      elements.successProductIcon.hidden = true;
    }
    const platform = platformDetails[result.platform];
    elements.successPlatformIcon.replaceChildren(platformIcon(platform.icon));
    elements.directRedeemAction.hidden = !["ios", "macos", "android"].includes(result.platform);
    elements.appleAppStoreRedeemLink.hidden = !["ios", "macos"].includes(result.platform);
    elements.appleStoreIcon.replaceChildren(platformIcon("apple"));
    elements.appleAppStoreName.textContent =
      result.platform === "macos" ? "the Mac App Store" : "the App Store";
    elements.googlePlayRedeemLink.hidden = result.platform !== "android";
    elements.googlePlayStoreIcon.replaceChildren(platformIcon("play"));
    if (result.platform === "android") {
      const googlePlayRedeemUrl = new URL("https://play.google.com/redeem");
      googlePlayRedeemUrl.searchParams.set("code", revealedCode);
      elements.googlePlayRedeemLink.href = googlePlayRedeemUrl.toString();
    }
    const instructionsUrl = new URL("/promo_instructions.html", window.location.href);
    instructionsUrl.searchParams.set("platform", result.platform);
    elements.instructionsLink.href = instructionsUrl.toString();
    const instructionStore = {
      ios: "App Store (iOS)",
      macos: "App Store (macOS)",
      android: "Google Play",
    }[result.platform];
    elements.instructionsLink.textContent =
      `${instructionStore} redemption instructions (click here)`;
    elements.copyStatus.textContent = "";
    elements.tokenInput.value = "";
    validatedCampaign = null;
    showState("success");
    elements.revealedCode.focus();
  } catch (error) {
    showError(elements.redeemError, error.message);
    if (["already_redeemed", "redemption_limit_reached"].includes(error.code)) {
      elements.revealButton.disabled = true;
    }
  } finally {
    setBusy(elements.revealButton, false, "Assigning your code…", "Reveal Promo Code");
    elements.revealButton.disabled =
      !elements.acknowledgement.checked || !elements.successState.hidden;
    elements.serviceStatus.textContent = "";
  }
});

elements.copyButton.addEventListener("click", async () => {
  if (!revealedCode) return;
  try {
    await navigator.clipboard.writeText(revealedCode);
    codeCopied = true;
    elements.copyStatus.textContent = "Copied";
    elements.copyButton.textContent = "Copied";
    window.setTimeout(() => {
      elements.copyButton.textContent = "Copy Code";
    }, 1800);
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(elements.revealedCode);
    selection.removeAllRanges();
    selection.addRange(range);
    elements.copyStatus.textContent = "Select Copy from your browser to copy the highlighted code.";
  }
});

window.addEventListener("beforeunload", (event) => {
  if (revealedCode && !codeCopied) {
    event.preventDefault();
    event.returnValue = "";
  }
});
