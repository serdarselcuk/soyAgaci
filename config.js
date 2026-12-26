// Supabase project settings for the browser.
// The publishable/anon key is SAFE to commit and ship to browsers —
// Row Level Security (supabase/schema.sql) is what protects the data.
// NEVER put the service_role / secret key here.
//
// Environments: production by default. Open the app with ?env=qa to use
// the QA project (persisted in localStorage; ?env=prod switches back).
// QA shows a red banner so test data is never confused with real family.
const ENVIRONMENTS = {
  prod: {
    supabaseUrl: "https://tfzjblhqzmroleywjzme.supabase.co",
    supabaseAnonKey: "sb_publishable_HT_R92KfBjkmvCDe_UZmNA_rKSZET7i",
  },
  qa: {
    // Fill in after creating the soyAgaci-qa Supabase project:
    // Dashboard -> Project Settings -> API (URL + publishable/anon key).
    supabaseUrl: "",
    supabaseAnonKey: "",
  },
};
(function pickEnvironment() {
  const params = new URLSearchParams(window.location.search);
  let env = params.get("env");
  try {
    if (env === "qa" || env === "prod") localStorage.setItem("soyAgaciEnv", env);
    else env = localStorage.getItem("soyAgaciEnv") || "prod";
  } catch { env = env === "qa" ? "qa" : "prod"; }
  const chosen = ENVIRONMENTS[env] || ENVIRONMENTS.prod;
  window.FAMILY_TREE_CONFIG = { ...chosen, env };
  if (env === "qa") {
    document.addEventListener("DOMContentLoaded", () => {
      const banner = document.createElement("div");
      banner.textContent = chosen.supabaseUrl
        ? "🧪 QA ENVIRONMENT — test data only, not the real family tree"
        : "🧪 QA ENVIRONMENT — not configured yet (fill config.js qa URL/key)";
      banner.style.cssText =
        "background:#b71c1c;color:#fff;text-align:center;padding:8px;" +
        "font-weight:700;position:sticky;top:0;z-index:9999";
      document.body.prepend(banner);
    });
  }
})();
