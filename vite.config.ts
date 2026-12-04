import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

// Production builds get a Content-Security-Policy that only allows this
// site's own files and the configured Supabase project. (Not applied in dev,
// where Vite needs inline scripts and websockets for hot reload.)
function contentSecurityPolicy(supabaseUrl: string | undefined): Plugin {
  let api = '';
  try {
    if (supabaseUrl) api = new URL(supabaseUrl).origin;
  } catch {
    /* a bad URL is reported by the app's setup screen */
  }
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self'${api ? ' ' + api : ''}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
  return {
    name: 'content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: policy }, injectTo: 'head-prepend' },
    ],
  };
}

// The base path is a build setting. The default './' emits relative asset
// URLs, which work both on a project Pages site (user.github.io/repo/) and
// on a custom domain root, so most setups never need to change it.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    root: 'web',
    envDir: '..',
    base: env.VITE_BASE_PATH || './',
    plugins: [react(), contentSecurityPolicy(env.VITE_SUPABASE_URL)],
    build: { outDir: '../dist', emptyOutDir: true },
    server: { port: 5173 },
  };
});
