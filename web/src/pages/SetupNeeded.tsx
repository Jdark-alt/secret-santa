export function SetupNeeded() {
  return (
    <div className="app app-bare">
      <main className="narrow">
        <div className="card">
          <h1>Almost there</h1>
          <p>
            This build has no backend configured. Set <code>VITE_SUPABASE_URL</code> and{' '}
            <code>VITE_SUPABASE_ANON_KEY</code> (in <code>.env.local</code> for local development, or as GitHub Actions
            variables for the deployed site) and rebuild.
          </p>
          <p>See <code>docs/SETUP.md</code> in the repository for the full walkthrough.</p>
        </div>
      </main>
    </div>
  );
}
