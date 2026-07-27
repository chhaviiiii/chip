// Shared helpers. Deliberately tiny -- no framework, no build step.

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong.');
  return data;
}

// Identity is a random token per room in localStorage. That's enough to stop a
// double-submit and to let someone reopen the link later, without ever asking
// for a name or an email.
function tokenKey(roomId) {
  return `chip:${roomId}`;
}

function saveToken(roomId, token) {
  try {
    localStorage.setItem(tokenKey(roomId), token);
  } catch {
    /* private browsing -- the flow still works, they just can't come back to it */
  }
}

function loadToken(roomId) {
  try {
    return localStorage.getItem(tokenKey(roomId));
  } catch {
    return null;
  }
}

function ensureToken(roomId) {
  let token = loadToken(roomId);
  if (!token) {
    token = crypto.randomUUID().replace(/-/g, '');
    saveToken(roomId, token);
  }
  return token;
}
