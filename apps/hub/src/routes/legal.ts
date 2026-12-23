import type { Express, Request, Response } from 'express';

const LEGAL_STYLE = `
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #faf8f5; color: #1f1d1a; line-height: 1.65; }
  main { max-width: 720px; margin: 48px auto; padding: 0 24px 64px; }
  header { border-bottom: 1px solid #e6e0d6; padding-bottom: 16px; margin-bottom: 28px; }
  h1 { font-size: 1.9rem; margin: 0 0 6px; letter-spacing: -0.02em; }
  h2 { font-size: 1.15rem; margin: 28px 0 8px; }
  p, li { color: #3a352f; font-size: 0.98rem; }
  .meta { color: #746c63; font-size: 0.88rem; }
  a { color: #b4532a; }
  footer { margin-top: 40px; padding-top: 16px; border-top: 1px solid #e6e0d6; font-size: 0.88rem; color: #746c63; }
`.trim();

function renderLegalPage(title: string, updated: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Council It</title>
  <style>${LEGAL_STYLE}</style>
</head>
<body>
  <main>
    <header>
      <h1>${title}</h1>
      <div class="meta">Council It (councilit.ai / councilit.com) · Last updated ${updated}</div>
    </header>
    ${bodyHtml}
    <footer>
      <a href="/">Back to Council It</a> · <a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a>
    </footer>
  </main>
</body>
</html>`;
}

const PRIVACY_HTML = renderLegalPage(
  'Privacy Policy',
  'December 22, 2026',
  `
    <p>Council It is a private, workspace-isolated multi-agent decision platform. This policy explains what data Council It collects, how it is used, and how you can revoke access or delete your data.</p>
    <h2>1. Information We Collect</h2>
    <ul>
      <li><strong>Sign-In Identity:</strong> When you sign in with Google or Email Magic Link, Council It receives your verified email address, display name, and profile picture (Google Sign-In only) to authenticate your session, enforce workspace access controls, and attribute your council actions, votes, and acceptances.</li>
      <li><strong>Workspace Content:</strong> Decision briefs, constraints, attachments, AI seat proposals, critiques, drafts, and optional outcome tags that you submit are stored in workspace-scoped Postgres records isolated by workspace access controls.</li>
      <li><strong>Optional Google Docs Export:</strong> If you explicitly connect Google Docs for a workspace, Council It requests only the narrow <code>drive.file</code> scope (to create and update Google Docs you export) and the <code>email</code> scope (to verify workspace account isolation). Refresh tokens are encrypted at rest (AES-256-GCM) and strictly isolated per workspace.</li>
    </ul>
    <h2>2. How Data Is Used</h2>
    <ul>
      <li>Council It sends council prompts only to the AI seats configured for your council or workspace (hosted APIs on private zero-training API tiers, opt-in gateway providers, connected MCP seats, or your local offline Ollama runner).</li>
      <li>We never sell your data, share workspace data across workspaces, or use your council content to train AI models.</li>
      <li><code>confidential</code> councils automatically disable live web search grounding and block public share links.</li>
    </ul>
    <h2>3. Data Retention &amp; Revocation</h2>
    <p>Session cookies expire after 7 days and can be ended immediately via Sign Out. You can revoke Google Sign-In or Google Docs access at any time from your <a href="https://myaccount.google.com/permissions" rel="noopener noreferrer">Google Account Permissions</a> page or request workspace deletion from your Hub administrator.</p>
  `,
);

const TERMS_HTML = renderLegalPage(
  'Terms of Service',
  'December 22, 2026',
  `
    <p>By accessing or using Council It (<code>councilit.ai</code> / <code>councilit.com</code>), you agree to these terms.</p>
    <h2>1. Authorized Use</h2>
    <p>Access is restricted to authorized workspace members provisioned by the Hub administrator. You are responsible for ensuring you have rights to any briefs, documents, or URLs you submit to a council.</p>
    <h2>2. Human-in-the-Loop Decision Outputs</h2>
    <p>Council It produces AI-assisted decision briefs, critiques, and recommendations for informational support only. Accepting a draft approves the text record only and never authorizes external spending, purchases, emails, bookings, or legal commitments. You remain solely responsible for verifying facts and making final decisions.</p>
    <h2>3. Availability &amp; Liability</h2>
    <p>Council It is provided &ldquo;as is&rdquo; without warranties of uninterrupted availability or accuracy. Third-party model providers and connected tools remain subject to their respective terms.</p>
    <h2>4. Contact</h2>
    <p>Questions or requests regarding these terms may be directed to your Hub administrator.</p>
  `,
);

export function mountLegalRoutes(app: Express): void {
  const sendHtml = (html: string) => (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.status(200).send(html);
  };
  app.get('/privacy', sendHtml(PRIVACY_HTML));
  app.get('/terms', sendHtml(TERMS_HTML));
}
