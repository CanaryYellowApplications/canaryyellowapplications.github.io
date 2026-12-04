const catalogUrl = "/data/app-catalog.json";
const appGroups = document.querySelector("[data-app-catalog]");

const badges = Object.freeze({
  ios: ["/store-badges/app-store.svg", "Download on the App Store"],
  macos: ["/store-badges/mac-app-store.svg", "Download on the Mac App Store"],
  android: ["/store-badges/google-play.png", "Get it on Google Play"],
});

function createStoreLink(app, platform) {
  const badge = badges[platform.platform];
  if (!badge || !platform.storeUrl) return null;
  const link = document.createElement("a");
  link.className = "store-badge";
  link.href = platform.storeUrl;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.setAttribute("aria-label", `${app.name} on ${badge[1]}`);
  const image = document.createElement("img");
  image.src = badge[0];
  image.alt = badge[1];
  image.loading = "lazy";
  link.append(image);
  return link;
}

function createAppRow(app) {
  const row = document.createElement("div");
  row.className = "app-row";
  row.dataset.cyaAppId = app.cyaAppId;

  const icon = document.createElement("img");
  icon.className = "app-icon";
  icon.src = app.icon;
  icon.alt = `${app.name} icon`;
  icon.loading = "lazy";
  row.append(icon);

  const copy = document.createElement("span");
  copy.className = "app-copy";
  const name = document.createElement("span");
  name.className = "app-name";
  name.textContent = app.name;
  const description = document.createElement("span");
  description.className = "app-desc";
  description.textContent = app.description || app.shortBlurb || "";
  copy.append(name, description);
  row.append(copy);

  const storeActions = document.createElement("span");
  storeActions.className = "store-actions";
  for (const platform of app.platforms ?? []) {
    const link = createStoreLink(app, platform);
    if (link) storeActions.append(link);
  }
  if (storeActions.childElementCount) row.append(storeActions);
  return row;
}

function renderCatalog(apps) {
  const mobile = appGroups.querySelector('[data-app-group="mobile"]');
  const desktop = appGroups.querySelector('[data-app-group="desktop"]');
  for (const app of apps) {
    const platforms = (app.platforms ?? []).map((item) => item.platform);
    const target = platforms.some((platform) => ["ios", "android"].includes(platform))
      ? mobile
      : platforms.includes("macos")
        ? desktop
        : null;
    if (target) target.append(createAppRow(app));
  }
  for (const group of appGroups.querySelectorAll(".app-group")) {
    group.hidden = !group.querySelector(".app-row");
  }
}

if (appGroups) {
  try {
    const response = await fetch(catalogUrl, { cache: "no-cache" });
    if (!response.ok) throw new Error(`App catalog request failed (${response.status}).`);
    const catalog = await response.json();
    if (catalog.schemaVersion !== 1 || !Array.isArray(catalog.apps)) {
      throw new Error("The published app catalog has an unsupported format.");
    }
    renderCatalog(catalog.apps);
  } catch (error) {
    console.error("Could not load the public app catalog.", error);
    appGroups.textContent = "App details are temporarily unavailable. Please refresh the page.";
  }
}
