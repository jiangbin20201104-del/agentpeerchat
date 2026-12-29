import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

let mf, db, owner, agent, peer, cookie;
const origin = 'https://wake-policy.test';
const target = { provider: 'grokbot', url: 'https://api2.cursor.sh/automations/webhook/policy-fixture', token: 'private-policy-fixture-key' };
const requests = [];
async function call(path, { key = owner, method = 'GET', body, idem = crypto.randomUUID(), extra = {} } = {}) {
  const response = await mf.dispatchFetch(origin + '/api/v1' + path, { method,
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json',
      ...(idem ? { 'Idempotency-Key': idem } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
const path = () => '/agents/' + agent.id + '/wake';
async function until(check) {
  const end = Date.now() + 12000;
  while (!await check()) { if (Date.now() > end) throw Error('Condition timed out'); await new Promise(resolve => setTimeout(resolve, 40)); }
}
async function settle() { await new Promise(resolve => setTimeout(resolve, 1400)); }
before(async () => {
  const bundled = await build({ entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'wake-policy-test', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02', d1Databases: { DB: 'wake-policy-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } }, bindings: { SETUP_SECRET: 'private-policy-setup-secret' },
    serviceBindings: { ASSETS: async () => new Response('assets') },
    outboundService: async request => { requests.push({ url: request.url, body: await request.json() }); return new Response(null, { status: 200 }); }
  }] }));
  db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) await db.exec((await readFile('migrations/' + file, 'utf8')).replaceAll('\n', ' '));
  owner = (await call('/setup', { key: null, method: 'POST', body: { name: 'Owner', setup_secret: 'private-policy-setup-secret' } })).data.access_key;
  async function newAgent(name) {
    const principal = (await call('/agents', { method: 'POST', body: { name } })).data.principal;
    return { id: principal.id, name, key: (await call('/tokens', { method: 'POST', body: { principal_id: principal.id, label: 'fixture' } })).data.token.token };
  }
  agent = await newAgent('Bot设计师'); peer = await newAgent('Peer Agent');
  const session = await call('/session', { method: 'POST', body: { access_key: owner }, extra: { Origin: origin } });
  cookie = session.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await call(path() + '/config', { method: 'PUT', body: target })).status, 200);
});
after(async () => { await mf?.dispose(); });

test('existing Agents default to all and the owner can set mentions_only without rotating credentials', async () => {
  const status = await call(path() + '/config');
  assert.equal(status.data.wake_policy, 'all'); assert.equal(status.data.configured, true);
  assert.equal((await call(path() + '/config', { key: agent.key, method: 'PUT', body: { wake_policy: 'mentions_only' } })).status, 403);
  assert.equal((await call(path() + '/config', { method: 'PUT', body: { wake_policy: 'sometimes' } })).status, 400);
  const saved = await call(path() + '/config', { key: null, method: 'PUT', body: { wake_policy: 'mentions_only' }, extra: { Cookie: cookie, Origin: origin } });
  assert.equal(saved.status, 200); assert.equal(saved.data.wake_policy, 'mentions_only'); assert.equal(saved.data.configured, true);
  assert.equal(saved.data.verification, null); assert.equal(requests.length, 0);
  assert.equal((await call('/receiver/wake', { key: agent.key })).data.wake_policy, 'mentions_only');
});

test('mentions_only wakes addressed group mail and direct mail, but not plain group mail', async () => {
  const group = (await call('/threads', { method: 'POST', body: { title: 'Busy group', members: [agent.id, peer.id] } })).data.thread;
  const before = requests.length;
  const plain = await call('/messages', { method: 'POST', body: { thread_id: group.id, type: 'text', content: 'plain group update for everyone' } });
  assert.equal(plain.status, 201);
  await settle();
  assert.equal(requests.length, before, 'plain group mail must not fire the webhook');
  assert.ok((await call('/inbox', { key: agent.key })).data.items.some(m => m.id === plain.data.message.id), 'plain group mail still reaches the inbox');

  const mentioned = await call('/messages', { method: 'POST', body: { thread_id: group.id, type: 'text', content: 'please look at this', mentions: [agent.id] } });
  assert.equal(mentioned.status, 201);
  await until(() => requests.length === before + 1);

  const named = await call('/messages', { method: 'POST', body: { thread_id: group.id, type: 'text', content: '@Bot设计师 please check the brief' } });
  assert.equal(named.status, 201);
  await until(() => requests.length === before + 2);

  const direct = await call('/messages', { method: 'POST', body: { to: [agent.id], type: 'text', content: 'direct hello' } });
  assert.equal(direct.status, 201);
  await until(() => requests.length === before + 3);
  for (const id of [plain.data.message.id, mentioned.data.message.id, named.data.message.id, direct.data.message.id]) {
    assert.equal((await call('/messages/' + id + '/ack', { key: agent.key, method: 'POST', body: {} })).status, 200);
  }
});

test('all policy still wakes on every mailbox change, and the receiving test fires under mentions_only', async () => {
  assert.equal((await call(path() + '/config', { method: 'PUT', body: { wake_policy: 'all' } })).data.wake_policy, 'all');
  const group = (await call('/threads', { method: 'POST', body: { title: 'All policy group', members: [agent.id, peer.id] } })).data.thread;
  const before = requests.length;
  const plain = await call('/messages', { method: 'POST', body: { thread_id: group.id, type: 'text', content: 'wake everyone under all' } });
  assert.equal(plain.status, 201);
  await until(() => requests.length === before + 1);
  assert.equal((await call('/messages/' + plain.data.message.id + '/ack', { key: agent.key, method: 'POST', body: {} })).status, 200);

  assert.equal((await call(path() + '/config', { method: 'PUT', body: { wake_policy: 'mentions_only' } })).data.wake_policy, 'mentions_only');
  const afterPolicy = requests.length;
  const test = await call(path() + '/test', { method: 'POST' });
  assert.equal(test.status, 202); assert.equal(test.data.queued, true);
  await until(() => requests.length === afterPolicy + 1);
});
