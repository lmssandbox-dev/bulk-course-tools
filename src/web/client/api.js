// Calls to /app/api with the launch token of this page.
const token = new URLSearchParams(location.search).get('ltik');

export class ApiError extends Error {
  constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

async function call(path, options = {}) {
  let res;
  try { res = await fetch(`/app/api${path}`, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } }); }
  catch { throw new ApiError(0, 'offline', 'The server did not answer. Check your connection and try again.'); }
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new ApiError(401, 'session', 'Your session ended. Open this tool again from Brightspace.');
  throw new ApiError(res.status, body.error, body.message ?? 'Something went wrong. Try again.');
}

export const get = async (path, query = {}) => {
  const search = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== ''));
  return (await call(search.size ? `${path}?${search}` : path)).json();
};
export const post = async (path, body = {}) => (await call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

export async function upload(tool, file, fields) {
  const form = new FormData();
  form.set('file', file);
  for (const [key, value] of Object.entries(fields)) for (const item of [value].flat()) form.append(key, item);
  return (await call(`/tools/${tool}/jobs`, { method: 'POST', body: form })).json();
}

export function save(blob, name) {
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
export async function download(path, name) { save(await (await call(path)).blob(), name); }
