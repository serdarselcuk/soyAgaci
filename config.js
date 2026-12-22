// Supabase project settings for the browser.
// The publishable/anon key is SAFE to commit and ship to browsers —
// Row Level Security (supabase/schema.sql) is what protects the data.
// NEVER put the service_role / secret key here.
//
// Fill these in from Supabase Dashboard -> Project Settings -> API,
// then this app switches from demo mode to live mode automatically.
window.FAMILY_TREE_CONFIG = {
  supabaseUrl: "",      // e.g. "https://abcdefghijkl.supabase.co"
  supabaseAnonKey: "",  // publishable key, starts with "sb_publishable_" or "eyJ…"
};
