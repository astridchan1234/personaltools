// The credentials check shared by the backup tests (tests/backupsafe.cjs, tests/backupstream.cjs): settings and stores
// seeded with SECRET values, and `leaks`, which finds every place in a backup that holds one.
// Names that look like a credential and are not one (the test's own list: a new one must be added here on purpose).
const SAFE = new Set(['volumeKeys', 'key' /* a book record's file key, a custom service's emptied key (checked empty) */]);
const RX = /key|token|secret|pass|auth|cookie|refresh/i;
/** Every place in a backup that holds a credential: a value with SECRET in it anywhere, or a credential-like name with a value. */
function leaks(v, at = '$', out = []) {
  if (typeof v === 'string') { if (/SECRET/.test(v)) out.push(at); return out; }
  if (Array.isArray(v)) { v.forEach((x, i) => leaks(x, `${at}[${i}]`, out)); return out; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
    if (RX.test(k) && !SAFE.has(k) && x !== '' && x !== undefined && x !== null && !(at.includes('.books[') && /^(key)$/.test(k))) out.push(`${at}.${k}`);
    if (k === 'key' && at.includes('customApis') && x) out.push(`${at}.${k}`);
    leaks(x, `${at}.${k}`, out);
  }
  return out;
}
const SETTINGS = { fontSize: 23, aiProvider: 'custom', aiCustomId: 'c1', aiKey: 'SECRET-aikey', aiBaseUrl: 'https://api.example/v1', localServer: 'http://127.0.0.1:8080/v1?api_key=SECRET-local',
  aiCustomApis: [{ id: 'c1', name: 'Mine', style: 'openai', base: 'https://api.example/v1', key: 'SECRET-custom', model: 'm1', headers: 'Authorization: Bearer SECRET-header' }, { id: 'c2', name: 'Other', style: 'anthropic', base: 'https://u:SECRET-pw@other.example', key: 'SECRET-c2', model: 'm2' }],
  syncProvider: 'webdav', syncDropboxKey: 'SECRET-appkey', syncDropboxRefresh: 'SECRET-refresh', syncWebdavUrl: 'https://bob:SECRET-pw@dav.example/kr', syncWebdavUser: 'bob-SECRET', syncWebdavPass: 'SECRET-davpass', futureApiToken: 'SECRET-future' };
const LOCAL_SECRETS = { 'kr.anilist.token': 'SECRET-al', 'kr.opds': JSON.stringify([{ id: 'o', name: 'Cat', url: 'https://opds.example', user: 'me', pass: 'SECRET-opds' }]), 'kr.shamelalink.tokens': 'SECRET-sl', 'kr.ext.store.x': JSON.stringify({ cookie: 'SECRET-cookie' }), 'kr.dbx.access': JSON.stringify({ token: 'SECRET-dbx' }) };

module.exports = { SAFE, RX, leaks, SETTINGS, LOCAL_SECRETS };
