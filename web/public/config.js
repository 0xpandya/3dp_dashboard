// Quick Print runtime configuration.
// The GitHub Pages workflow overwrites this file from the repository variables
// SUPABASE_URL and SUPABASE_ANON_KEY (Settings -> Secrets and variables -> Actions -> Variables).
// Leave both empty to run the built-in demo mode (no backend, simulated printers).
// Only the PUBLIC anon key belongs here: never the service-role key.
window.QUICKPRINT_CONFIG = {
  supabaseUrl: "",
  supabaseAnonKey: "",
};
