import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import web from '../rolesWeb.cjs';

test('the browser launcher serves the bundled console without a desktop renderer, then shuts down', async t => {
  const root = resolve(import.meta.dirname, '../..');
  const data = await mkdtemp(join(tmpdir(), 'workbench-web-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const terminal = new EventEmitter();
  const inputs = ['R', ''];
  terminal.question = async () => inputs.shift();
  let opened = 0, origin;
  const open = async url => {
    origin = new URL(url).origin;
    const response = await fetch(url, { redirect: 'manual' });
    assert.equal(response.status, 303);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const page = await fetch(origin + '/', { headers: { cookie } });
    const script = (await page.text()).match(/src="(\/assets\/index-[^"]+\.js)"/);
    assert.ok(script);
    const bundle = await (await fetch(origin + script[1], { headers: { cookie } })).text();
    for (const label of ['岗位独立', '自定义分组', '岗位模型与思考强度', '专业协作', '社区文化节四岗模板']) assert.ok(bundle.includes(label));
    opened++;
  };
  await web.serve({ root, terminal, demo: true, data, open });
  assert.equal(opened, 2);
  await assert.rejects(fetch(origin));
});

test('direct chat startup and reopen both land on daily chat with an authenticated page', async t => {
  const root = resolve(import.meta.dirname, '../..');
  const data = await mkdtemp(join(tmpdir(), 'workbench-daily-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const terminal = new EventEmitter();
  const inputs = ['R', ''];
  terminal.question = async () => inputs.shift();
  let opened = 0;
  await web.serve({ root, terminal, demo: true, data, chat: true, open: async url => {
    const session = await fetch(url, {redirect:'manual'});
    assert.equal(session.status,303);
    const location = session.headers.get('location');
    assert.equal(location,'/chat.html?project=our-future-daily');
    const headers = { cookie: session.headers.get('set-cookie').split(';')[0] };
    const page = await fetch(new URL(location, url), { headers });
    assert.equal(page.status,200);
    assert.match(await page.text(), /日常消息/);
    const script = await fetch(new URL('/chat.js',url),{headers});
    assert.equal(script.status,200);
    opened++;
  }});
  assert.equal(opened,2);
});
