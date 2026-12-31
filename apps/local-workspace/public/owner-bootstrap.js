(() => {
  const byId = id => document.getElementById(id);
  const status = byId('status');
  const login = byId('login');
  const select = byId('project');
  const prepare = byId('prepare');
  const review = byId('review');
  const pairing = byId('pairing');
  const checkbox = byId('confirm-pairing');
  const confirm = byId('confirm');
  const result = byId('result');
  let csrf = null;
  let pending = null;

  async function api(url, options = {}) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options,
      headers: { ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...(options.method === 'POST' ? { 'x-ec-csrf': csrf ?? '' } : {}), ...(options.headers ?? {}) } });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.code || `HTTP_${response.status}`);
    return body;
  }

  function showPairing(value) {
    pairing.replaceChildren();
    const rows = [
      ['Project', `${value.projectName} (${value.projectId})`],
      ['Repository root', value.repositoryRoot],
      ['GitHub account', value.githubPrincipalId],
      ['Initial role', value.role],
      ['Challenge expiry', new Date(pending.expiresAt).toLocaleString()],
    ];
    for (const [term, text] of rows) {
      const dt = document.createElement('dt'); dt.textContent = term;
      const dd = document.createElement('dd'); dd.textContent = text;
      pairing.append(dt, dd);
    }
    review.hidden = false;
  }

  async function initialize() {
    try {
      const session = await api('/api/auth/github/session');
      if (!session.authenticated) {
        status.textContent = 'A current GitHub sign-in is required. This page will not start authentication automatically.';
        login.hidden = false;
        return;
      }
      csrf = session.csrf;
      status.textContent = `Signed in as ${session.principalId}. Review the repository and account pairing before confirming.`;
      const { projects } = await api('/api/projects');
      for (const project of projects) {
        const option = document.createElement('option');
        option.value = project.id;
        option.textContent = `${project.name} — ${project.repositoryPath}`;
        select.append(option);
      }
      select.disabled = projects.length === 0;
      prepare.disabled = projects.length === 0;
    } catch (error) { status.textContent = `Setup unavailable: ${error.message}`; }
  }

  prepare.addEventListener('click', async () => {
    prepare.disabled = true; result.textContent = ''; review.hidden = true; pending = null;
    try {
      pending = await api(`/api/projects/${encodeURIComponent(select.value)}/owner-bootstrap/challenge`, {
        method: 'POST', body: '{}',
      });
      showPairing(pending.pairing);
      status.textContent = 'Check every field below. Nothing is enrolled until you confirm this exact pairing.';
    } catch (error) { result.textContent = `Pairing could not be prepared: ${error.message}`; }
    finally { prepare.disabled = false; }
  });

  checkbox.addEventListener('change', () => { confirm.disabled = !checkbox.checked; });
  confirm.addEventListener('click', async () => {
    if (!pending || !checkbox.checked) return;
    confirm.disabled = true;
    try {
      const enrolled = await api(`/api/projects/${encodeURIComponent(pending.pairing.projectId)}/owner-bootstrap/confirm`, {
        method: 'POST', body: JSON.stringify({ challenge: pending.challenge, intentDigest: pending.intentDigest, confirm: true }),
      });
      review.hidden = true;
      result.textContent = `Initial OWNER enrollment recorded for ${enrolled.principalId}. Audit event: ${enrolled.auditEventId}. Execution authorization: not granted.`;
      status.textContent = 'Owner enrollment complete.';
      pending = null;
    } catch (error) {
      result.textContent = `Enrollment failed closed: ${error.message}. Prepare a new pairing if still eligible.`;
      pending = null;
    } finally { confirm.disabled = true; checkbox.checked = false; }
  });

  initialize();
})();
