import { callPromoApi } from "/scripts/promo-api.js";

const platformDetails = Object.freeze({
  ios: {
    label: "iOS",
    instructions: "Open the App Store, select your account, then choose Redeem Gift Card or Code.",
  },
  macos: {
    label: "macOS",
    instructions: "Open the App Store on your Mac, select your account, then choose Redeem Gift Card.",
  },
  android: {
    label: "Android",
    instructions: "Open Google Play, select your profile, then choose Payments & subscriptions and Redeem code.",
  },
});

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
  productFieldset: document.querySelector("#product-fieldset"),
  productOptions: document.querySelector("#product-options"),
  useAnotherToken: document.querySelector("#use-another-token"),
  redeemForm: document.querySelector("#redeem-form"),
  acknowledgement: document.querySelector("#one-time-acknowledgement"),
  redeemError: document.querySelector("#redeem-error"),
  revealButton: document.querySelector("#reveal-button"),
  successProduct: document.querySelector("#success-product"),
  successPlatform: document.querySelector("#success-platform"),
  instructions: document.querySelector("#platform-instructions"),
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

function showState(state) {
  elements.initialState.hidden = state !== "initial";
  elements.validState.hidden = state !== "valid";
  elements.successState.hidden = state !== "success";
}

function resetToInitial() {
  validatedCampaign = null;
  elements.tokenInput.value = "";
  elements.acknowledgement.checked = false;
  elements.revealButton.disabled = true;
  elements.productOptions.replaceChildren();
  showError(elements.tokenError, "");
  showError(elements.redeemError, "");
  showState("initial");
  elements.tokenInput.focus();
}

function renderProducts(products) {
  elements.productOptions.replaceChildren();
  for (const [index, product] of products.entries()) {
    const details = platformDetails[product.platform];
    if (!details) continue;

    const label = document.createElement("label");
    label.className = "product-option";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "product";
    input.value = String(product.id);
    input.checked = index === 0;
    const card = document.createElement("span");
    card.className = "product-option-card";
    const name = document.createElement("span");
    name.className = "product-option-name";
    name.textContent = product.name;
    const platform = document.createElement("span");
    platform.className = "product-option-platform";
    platform.textContent = details.label;
    card.append(name, platform);
    label.append(input, card);
    elements.productOptions.append(label);
  }
}

function selectedProduct() {
  const selectedId = elements.redeemForm.elements.product?.value;
  return validatedCampaign?.products.find((product) => String(product.id) === selectedId) ?? null;
}

elements.tokenForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(elements.tokenError, "");
  const campaignToken = elements.tokenInput.value.trim();
  if (!campaignToken) {
    showError(elements.tokenError, "Enter the Campaign Token you were given.");
    elements.tokenInput.focus();
    return;
  }

  setBusy(elements.continueButton, true, "Checking…", "Continue");
  elements.serviceStatus.textContent = "Checking your Campaign Token…";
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
    renderProducts(validatedCampaign.products);
    elements.acknowledgement.checked = false;
    elements.revealButton.disabled = true;
    showError(elements.redeemError, "");
    showState("valid");
    document.querySelector("#valid-heading").focus?.();
  } catch (error) {
    showError(elements.tokenError, error.message);
    elements.tokenInput.select();
  } finally {
    setBusy(elements.continueButton, false, "Checking…", "Continue");
    elements.serviceStatus.textContent = "";
  }
});

elements.acknowledgement.addEventListener("change", () => {
  elements.revealButton.disabled = !elements.acknowledgement.checked;
});

elements.useAnotherToken.addEventListener("click", resetToInitial);

elements.redeemForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError(elements.redeemError, "");
  if (!validatedCampaign || !elements.acknowledgement.checked) {
    showError(elements.redeemError, "Acknowledge the one-time display warning before revealing your code.");
    return;
  }
  const product = selectedProduct();
  if (!product) {
    showError(elements.redeemError, "Choose an available app before continuing.");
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
    elements.successPlatform.textContent = platformDetails[result.platform].label;
    elements.instructions.textContent = platformDetails[result.platform].instructions;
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
