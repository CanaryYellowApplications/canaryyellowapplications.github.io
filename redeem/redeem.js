import { callPromoApi } from "/scripts/promo-api.js";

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

const appIcons = Object.freeze({
  "the set lighting app": "/app-icons/the-set-lighting-app.png",
  "screenglow mobile": "/app-icons/screenglow-mobile.png",
  "rdm-it": "/app-icons/rdm-it.png",
  "falsecolor+": "/app-icons/falsecolor-plus.png",
  luxlog: "/app-icons/luxlog.png",
  "screenglow desktop": "/app-icons/screenglow-desktop.png",
  "patch parser": "/app-icons/patch-parser.png",
});

const appDescriptions = Object.freeze({
  "the set lighting app":
    "Set Lighting pocket resource. All the digital tools the modern Set Lighting Technician will need in the field and back in the truck. Databases! Formulas! Diagnostics! Reference Materials!",
  "screenglow mobile":
    "Mobile device luminaire. Fully functional tool for filmmakers to use their iOS device screen as a lighting device. Useful for both illumination from the display and as a screen chroma key. Modes include CCT, RGB, HSL, Party FX, TV FX, and DMX control via Art-Net or sACN traffic on the connected network.",
  "rdm-it":
    "Field controller and diagnostics for set lighting technicians. Discover RDM devices, inspect and configure responder settings, and troubleshoot Art-Net gateways and RDMnet networks.",
  "falsecolor+":
    "Image analytics. Analyze and export any image with tools like False Color, Zebra, Histogram, Waveform, Vectorscope, and Zone Analysis, with support for adding and managing LUTs.",
  luxlog:
    "Lighting Setup Logger. Keep track of every detail of your lighting setup. Includes inputs for illuminant color, brightness, DMX, modifiers, and positions, as well as camera settings, attachments, and more.",
  "screenglow desktop":
    "Desktop Screen Luminaire. Fully functional tool for filmmakers to use their Mac screen as a lighting device. Useful for both illumination from the display and as a screen chroma key. Modes include CCT, RGB, HSL, Party FX, TV FX, and DMX control via Art-Net or sACN traffic on the connected network. Overlays include tracking marks and corner marks, plus display masks at various aspect ratios.",
  "patch parser":
    "Lighting Patch Utility. Import lighting patch data from many popular lighting consoles and platforms, then export clean patch documents in formats including PDF, CSV, HTML, JSON, and XLSX.",
});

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

function normalizedAppName(name) {
  return String(name ?? "").trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

function appGroups(products) {
  const groups = new Map();
  for (const product of products) {
    if (!platformDetails[product.platform]) continue;
    const key = normalizedAppName(product.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { key, name: product.name.trim(), products: [] });
    groups.get(key).products.push(product);
  }
  return [...groups.values()];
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
    const iconSource = appIcons[group.key];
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
    infoPopover.textContent =
      appDescriptions[group.key] ?? "More information about this app is not available yet.";

    option.append(label, infoButton, infoPopover);
    elements.appOptions.append(option);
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
    (elements.appOptions.querySelector('input[name="app"]:checked') ??
      elements.appOptions.querySelector('input[name="app"]'))?.focus();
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

  setBusy(elements.revealButton, true, "Assigning your code…", "Reveal My Promo Code");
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
    const productIcon = appIcons[normalizedAppName(result.productName)];
    if (productIcon) {
      elements.successProductIcon.src = productIcon;
      elements.successProductIcon.hidden = false;
    } else {
      elements.successProductIcon.removeAttribute("src");
      elements.successProductIcon.hidden = true;
    }
    const platform = platformDetails[result.platform];
    elements.successPlatformIcon.replaceChildren(platformIcon(platform.icon));
    const instructionsUrl = new URL("/promo_instructions.html", window.location.href);
    instructionsUrl.searchParams.set("platform", result.platform);
    elements.instructionsLink.href = instructionsUrl.toString();
    elements.instructionsLink.textContent =
      `${platform.label} redemption instructions (click here)`;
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
    setBusy(elements.revealButton, false, "Assigning your code…", "Reveal My Promo Code");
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
