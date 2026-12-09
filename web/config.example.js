// Copy to config.js and fill in from Supabase Dashboard > Project Settings > API Keys.
// Use the PUBLISHABLE key (sb_publishable_…). It is designed to be public: row-level security protects the data.
// Never put a secret key (sb_secret_…) or the legacy service_role key here.
window.SOCLISTEN_CONFIG = {
  supabaseUrl: "https://<your-project-ref>.supabase.co",
  supabasePublishableKey: "sb_publishable_<your-key>",
};
