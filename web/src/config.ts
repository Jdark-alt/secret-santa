// Build-time configuration. Everything here is public (it ships in the
// bundle); secrets live only in Supabase Edge Function secrets.
const env = import.meta.env;

const list = (v: string | undefined) =>
  (v ?? '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

export const config = {
  supabaseUrl: (env.VITE_SUPABASE_URL ?? '').replace(/\/+$/, ''),
  anonKey: env.VITE_SUPABASE_ANON_KEY ?? '',
  allowedDomains: list(env.VITE_ALLOWED_EMAIL_DOMAINS),
  appName: env.VITE_APP_NAME || 'Secret Santa',
  defaultCurrency: (env.VITE_DEFAULT_CURRENCY || 'GBP').toUpperCase(),
  privacyContact: env.VITE_PRIVACY_CONTACT || 'the app admin',
};

export const isConfigured = Boolean(config.supabaseUrl && config.anonKey);
