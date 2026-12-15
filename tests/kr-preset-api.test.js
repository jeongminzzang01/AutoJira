'use strict';
/* 프리셋 저장 API (POST /api/config) — 판 확인 · 서버가 찍는 시각 · conflicts 응답 (BR4.1 · AC3.5.3),
   그리고 전과 같은 것(옛 화면 탭 합치기 · 지운 표 · 다른 설정 보존 · 개인 칸 거르기).

   AUTOJIRA_CONFIG 로 임시 config 를 가리킨다 — 운영 config.json 은 건드리지 않는다.
   express 가 깔려 있으면 server.js 를 임시 포트(0)에 띄워 진짜 HTTP 로 보낸다.
   작업본처럼 node_modules 가 없으면 express · multer 자리에 작은 대역을 끼워 server.js 의 같은 라우트 함수를 직접 부른다
   (라우트 코드는 같은 것 — HTTP 겉만 다르다). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const APP_DIR = path.resolve(__dirname, '..');
const SERVER = path.join(APP_DIR, 'server.js');
const TMP_DIR = path.join(__dirname, `.tmp-preset-${process.pid}`);
const CONFIG = path.join(TMP_DIR, 'config.json');
fs.mkdirSync(TMP_DIR, { recursive: true });
process.env.AUTOJIRA_CONFIG = CONFIG;

function resolvable(name) {
    try { require.resolve(name, { paths: [APP_DIR] }); return true; } catch (e) { return false; }
}
// express 가 있으면 진짜 HTTP. multer 는 첨부 라우트에만 쓰여 없으면 대역으로 (이 시험은 첨부를 안 본다)
const REAL_HTTP = resolvable('express');
const NEED_STAND_IN = { express: !REAL_HTTP, multer: !resolvable('multer') };
function withStandIns(stand, fn) {
    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        if (parent && parent.filename === SERVER && NEED_STAND_IN[request]) return stand[request];
        return load.call(this, request, parent, isMain);
    };
    try { return fn(); } finally { Module._load = load; }
}

// express · multer 대역 — 라우트를 모아 두고, 요청 객체를 바로 넘긴다
function makeExpressStandIn() {
    const routes = [];
    const express = () => {
        const app = {
            use(...a) { routes.push({ method: 'USE', path: typeof a[0] === 'string' ? a[0] : '*', fns: a.filter(f => typeof f === 'function') }); return app; },
            get(p, ...fns) { [].concat(p).forEach(x => routes.push({ method: 'GET', path: x, fns })); return app; },
            post(p, ...fns) { routes.push({ method: 'POST', path: p, fns }); return app; },
            put(p, ...fns) { routes.push({ method: 'PUT', path: p, fns }); return app; },   // kr-api(U11)가 PUT 주소를 붙인다
            listen(port, host, cb) { if (cb) cb(); return { address: () => ({ port: 0 }), close: done => done && done() }; },
        };
        return app;
    };
    express.json = () => (req, res, next) => next();
    const multer = () => ({ single: () => (req, res, next) => next() });
    multer.memoryStorage = () => ({});
    return { express, multer, routes };
}

let call;      // (method, path, body) → { status, json }
let close = async () => {};
test.before(async () => {
    const stand = makeExpressStandIn();
    if (REAL_HTTP) {
        const { start } = withStandIns(stand, () => require(SERVER));
        const server = start(0, { quiet: true });
        await new Promise(r => server.once('listening', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        call = async (method, p, body) => {
            const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: r.status, json: await r.json() };
        };
        close = () => new Promise(r => server.close(() => r()));
        return;
    }
    withStandIns(stand, () => require(SERVER));
    call = (method, p, body) => new Promise((resolve, reject) => {
        const route = stand.routes.find(r => r.method === method && r.path === p);
        if (!route) return reject(new Error(`라우트 없음: ${method} ${p}`));
        const req = { method, url: p, headers: {}, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) };
        const res = {
            statusCode: 200,
            status(c) { this.statusCode = c; return this; },
            json(o) { resolve({ status: this.statusCode, json: JSON.parse(JSON.stringify(o)) }); },
            setHeader() {}, sendStatus(c) { resolve({ status: c, json: null }); },
        };
        Promise.resolve(route.fns[route.fns.length - 1](req, res)).catch(reject);
    });
});
test.after(async () => {
    await close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

const writeConfig = c => fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2), 'utf8');
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const P = (name, extra = {}) => ({ name, issueType: 'Task', labels: [], subtasks: [], ...extra });
const find = (cfg, name) => cfg.jiraPresets.find(p => p.name === name);

test(`preset API (${REAL_HTTP ? '진짜 HTTP' : 'express 대역'}): 그사이 남이 고친 것을 덮으면 conflicts 'overwrote', 시각 · 저장한 사람은 서버가 찍는다`, async () => {
    writeConfig({ proxyUrl: 'http://keep', jiraPresets: [P('A', { labels: ['UI'], updatedAt: 2000, updatedBy: '김정민' }), P('Z', { updatedAt: 5 })] });
    const before = Date.now();
    const r = await call('POST', '/api/config', {
        actorName: '송종윤', jiraToken: 'secret', jiraEmail: 'me@x',
        jiraPresets: [P('A', { labels: ['UI', '아트'], updatedAt: 1500, baseUpdatedAt: 1000 })],
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, conflicts: [{ name: 'A', kind: 'overwrote', by: '김정민', at: 2000 }] });
    const cfg = readConfig();
    const a = find(cfg, 'A');
    assert.deepEqual(a.labels, ['UI', '아트']);
    assert.ok(a.updatedAt >= before && a.updatedAt > 2000);
    assert.equal(a.updatedBy, '송종윤');
    assert.equal('baseUpdatedAt' in a, false);
    assert.ok(find(cfg, 'Z'));                                     // 다른 프리셋은 그대로
    assert.equal(cfg.proxyUrl, 'http://keep');                     // 다른 설정 보존 (전과 같음)
    for (const k of ['actorName', 'jiraToken', 'jiraEmail']) assert.equal(k in cfg, false, k);
});

test('preset API: 그사이 지운 것을 고쳐 저장하면 되살리고 conflicts \'deleted\', 지운 표에서 빠진다', async () => {
    writeConfig({ jiraPresets: [], jiraPresetsDeleted: [{ name: 'B', deletedAt: 3000 }] });
    const r = await call('POST', '/api/config', { jiraPresets: [P('B', { labels: ['새'], updatedAt: 7, baseUpdatedAt: 2500 })] });
    assert.deepEqual(r.json.conflicts, [{ name: 'B', kind: 'deleted', by: '', at: 3000 }]);
    const cfg = readConfig();
    assert.deepEqual(find(cfg, 'B').labels, ['새']);
    assert.deepEqual(cfg.jiraPresetsDeleted, []);
});

test('preset API 경계: 옛 화면 탭(base 없음)은 전과 똑같이 합친다 — 서버 것이 새로우면 서버 것, 지운 것은 안 되살아남, 시각 안 찍음', async () => {
    writeConfig({ jiraPresets: [P('A', { labels: ['서버'], updatedAt: 2000 })], jiraPresetsDeleted: [{ name: 'D', deletedAt: 200 }] });
    const r = await call('POST', '/api/config', { jiraPresets: [P('A', { labels: ['옛탭'], updatedAt: 1500 }), P('C', { updatedAt: 1234 }), P('D', { updatedAt: 100 })] });
    assert.deepEqual(r.json, { ok: true, conflicts: [] });
    const cfg = readConfig();
    assert.deepEqual(find(cfg, 'A').labels, ['서버']);
    assert.equal(find(cfg, 'C').updatedAt, 1234);
    assert.equal(find(cfg, 'D'), undefined);
    assert.deepEqual(cfg.jiraPresetsDeleted, [{ name: 'D', deletedAt: 200 }]);
});

test('preset API: 화면 시계가 늦어도 나중에 저장한 쪽이 남는다 · 고치지 않고 들고 온 프리셋은 남의 것을 덮지 않는다', async () => {
    writeConfig({ jiraPresets: [P('A', { labels: ['처음'], updatedAt: 2000, updatedBy: '' }), P('E', { labels: ['처음'], updatedAt: 2000 })] });
    // X: 맞는 시계로 A 를 고쳐 저장
    await call('POST', '/api/config', { actorName: 'X', jiraPresets: [P('A', { labels: ['X'], updatedAt: Date.now(), baseUpdatedAt: 2000 })] });
    // E 는 다른 사람이 고침
    await call('POST', '/api/config', { actorName: 'W', jiraPresets: [P('E', { labels: ['W'], updatedAt: 3000, baseUpdatedAt: 2000 })] });
    // Y: 시계가 한참 늦은 화면. X 보다 먼저 읽었고(base 2000) 나중에 저장. E 는 읽은 그대로 들고 옴
    const r = await call('POST', '/api/config', { actorName: 'Y', jiraPresets: [
        P('A', { labels: ['Y'], updatedAt: 1000, baseUpdatedAt: 2000 }),
        P('E', { labels: ['처음'], updatedAt: 2000, baseUpdatedAt: 2000 }),
    ] });
    assert.deepEqual(r.json.conflicts.map(c => [c.name, c.kind, c.by]), [['A', 'overwrote', 'X']]);
    const cfg = readConfig();
    assert.deepEqual(find(cfg, 'A').labels, ['Y']);           // 마지막 저장이 남음
    assert.equal(find(cfg, 'A').updatedBy, 'Y');
    assert.deepEqual(find(cfg, 'E').labels, ['W']);           // 들고 온 옛 사본이 W 의 것을 덮지 않음
});

test('preset API: 프리셋 없이 저장해도 전과 같다 (conflicts 는 빈 목록), 깨진 config 는 새로 쓴다', async () => {
    fs.writeFileSync(CONFIG, '{ 깨진 json', 'utf8');
    const r = await call('POST', '/api/config', { weeklyTemplateUpdatedAt: 't1' });
    assert.deepEqual(r.json, { ok: true, conflicts: [] });
    assert.deepEqual(readConfig(), { weeklyTemplateUpdatedAt: 't1' });
    const g = await call('GET', '/api/config');
    assert.deepEqual(g.json, { weeklyTemplateUpdatedAt: 't1' });
});

// (2026-12-12 QA 결함 2) 쓰다 끊겨 설정이 깨지지 않게 tmp 에 쓰고 rename 한다
test('preset API: 정상 저장은 tmp → rename (임시 파일이 남지 않음), 파일이 없으면 빈 설정에서 시작', async () => {
    fs.rmSync(CONFIG, { force: true });
    const r = await call('POST', '/api/config', { proxyUrl: 'http://ok' });
    assert.equal(r.status, 200);
    assert.deepEqual(readConfig(), { proxyUrl: 'http://ok' });
    assert.equal(fs.existsSync(CONFIG + '.tmp'), false);
});
