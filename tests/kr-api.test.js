'use strict';
/* 국내 지라 봇 API (kr-api.js, U11 BR1.2 · BR1.3 · BR2.1 · BR2.2 · BR2.3 · BR5.1 · BR5.2).
   kr-api 를 임시 포트(0)의 진짜 HTTP 서버에 붙이고, 지라는 가짜(rawFetchFor 가 요청 · 자격을 기록)다.
   운영 파일은 건드리지 않는다 — config · kr-runs · move-logs · 내부 비밀값(PM_INTERNAL_SECRET_PATH)
   모두 tests/.tmp-krapi-<pid>/ 에 두고 끝에 지운다.
   express: autojira 에 깔려 있으면 그것, 없으면 같은 저장소 pm-agent/node_modules 의 것(작업본은 이쪽), 둘 다 없으면 작은 대역 라우터. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const APP_DIR = path.resolve(__dirname, '..');
const TMP = path.join(__dirname, `.tmp-krapi-${process.pid}`);
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.PM_INTERNAL_SECRET_PATH = path.join(TMP, 'internal-secret.json');

const serviceTrust = (() => { try { return require('../../../shared/service-trust'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; return require('../shared/service-trust'); } })(); // d:\AUTOJIRA 사본
const KA = require('../kr-api.js');
const { fakeJira } = require('./fixtures/kr-jira.js');
const { makeResponse } = require('./harness/load-index.js');

const CONFIG = path.join(TMP, 'config.json');
const RUNS = path.join(TMP, 'kr-runs');
const MOVES = path.join(TMP, 'move-logs');
const OWNER = { domain: 'example.atlassian.net', email: 'owner@madngine.com', token: 'OWNER-TOKEN-SECRET' };
const KIM = { slack: 'U0KIM0001', email: 'kim@madngine.com', token: 'USER-TOKEN-KIM-SECRET' };
const b64 = (e, t) => 'Basic ' + Buffer.from(`${e}:${t}`).toString('base64');
const OWNER_AUTH = b64(OWNER.email, OWNER.token);
const KIM_AUTH = b64(KIM.email, KIM.token);
const SECRETS = [OWNER.token, KIM.token, OWNER_AUTH.slice(6), KIM_AUTH.slice(6)];
const KIM_AGENT = `AGENT:${KIM.slack}`;   // 김정민은 자기 PC 도우미로 지라를 연결해 둔 사람 (서버엔 토큰 없음, 2026-12-09)

const PRESET = (extra = {}) => ({ name: 'UI 기본', issueType: 'Task', component: ['UI'], labels: ['UI'], watcherGroup: ['MAD_PM'], subtasks: [{ name: 'UI 리소스' }], updatedAt: 2000, updatedBy: '박정환', ...extra });
const writeConfig = c => fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2), 'utf8');
const readConfig = () => JSON.parse(fs.readFileSync(CONFIG, 'utf8'));

// 가짜 지라 — 시험마다 바꿔 끼운다. 모든 요청은 누구 자격으로 갔는지와 함께 남는다
const state = { jira: fakeJira(), calls: [] };
const rawFetchFor = cred => async (p, o = {}) => {
    const method = String(o.method || 'GET').toUpperCase();
    let body;
    if (o.body !== undefined) { try { body = JSON.parse(o.body); } catch (e) { body = o.body; } }
    state.calls.push({ auth: cred.auth, domain: cred.domain, method, path: p, body });
    const r = await state.jira.respond({ method, path: p, body, api: false });
    if (r instanceof Error) throw r;
    return makeResponse(r || {});
};
const sleeps = [];
// 각자 PC 도우미(2026-11-25) — 시험은 운영 PM AGENT 에 묻지 않는다. state.agent[슬랙ID] 로 정하고, 도우미 길의 요청은 auth 'AGENT:<슬랙ID>' 로 기록
// 공용 계정 쓰기(2026-11-26) — 기본 시험은 '각자만'(shared:false). 켠 경우는 따로 시험
// 모든 로그인은 각자 PC 에(2026-12-09) — 김정민은 기본으로 도우미가 붙어 있고 지라 연결도 해 둔 사람
const AGENT_BASE = { [KIM.slack]: { paired: true, online: true, jira: { name: '김정민' }, shared: false } };
const agentState = async (s) => (state.agent && state.agent[s]) || AGENT_BASE[s] || { paired: false, online: false, jira: null, shared: false };
const agentRawFetch = (s) => rawFetchFor({ domain: OWNER.domain, auth: `AGENT:${s}` });
const deps = { ownerCred: () => OWNER, rawFetchFor, agentState, agentRawFetch, runsDir: RUNS, moveLogDir: MOVES, configPath: CONFIG, sleep: async ms => { sleeps.push(ms); } };
const reset = (jira = fakeJira()) => { state.jira = jira; state.calls = []; };

/* ── express 고르기 ── */
function loadExpress() {
    for (const dir of [APP_DIR, path.resolve(APP_DIR, '..', '..', 'pm-agent')]) {
        try { return require(require.resolve('express', { paths: [dir] })); } catch (e) { /* 다음 자리 */ }
    }
    return null;
}
// express 가 없는 PC 용 작은 대역 — kr-api 가 쓰는 것(get · post · put · :이름 · JSON 본문 · status · json)만
function miniApp() {
    const routes = [];
    const add = m => (p, fn) => routes.push({ m, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });
    const app = { get: add('GET'), post: add('POST'), put: add('PUT'), use() {} };
    app.handler = (req, res) => {
        let raw = '';
        req.on('data', c => { raw += c; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://x');
            const hit = routes.find(r => r.m === req.method && r.re.test(url.pathname));
            res.status = c => { res.statusCode = c; return res; };
            res.json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
            if (!hit) return res.status(404).json({ error: 'no route' });
            req.params = Object.fromEntries(Object.entries(url.pathname.match(hit.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
            try { req.body = raw ? JSON.parse(raw) : {}; } catch (e) { return res.status(400).json({ error: 'bad json' }); }
            hit.fn(req, res);
        });
    };
    return app;
}
const EXPRESS = loadExpress();
function makeApp() {
    if (!EXPRESS) return miniApp();
    const app = EXPRESS();
    app.use(EXPRESS.json({ strict: false }));
    return app;
}

let api;
let base;
let server;
const logs = [];
const origLog = console.log;
const origWarn = console.warn;
test.before(async () => {
    console.log = (...a) => { logs.push(a.join(' ')); };
    console.warn = (...a) => { logs.push(a.join(' ')); };
    writeConfig({ proxyUrl: 'http://keep', jiraPresets: [PRESET(), { name: '빈 것', updatedAt: 5 }] });
    const app = makeApp();
    api = KA.mount(app, deps);
    server = EXPRESS ? http.createServer(app) : http.createServer(app.handler);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
    console.log = origLog;
    console.warn = origWarn;
    await new Promise(r => server.close(() => r()));
    fs.rmSync(TMP, { recursive: true, force: true });
});

const trusted = actor => ({ 'Content-Type': 'application/json', ...serviceTrust.headers(actor) });
async function call(method, p, body, headers = trusted()) {
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) : null, text };
}
const run = (op, input, proposalId, actor = KIM.slack) => call('POST', `/api/kr/${op}/run`, { plan: { op, input }, proposalId }, trusted(actor));
const job = id => call('GET', `/api/kr/jobs/${id}`);
const runFile = id => path.join(RUNS, `${id}.json`);
const noSecrets = (text, where) => SECRETS.forEach(s => assert.ok(!String(text).includes(s), `${where} 에 비밀값이 보임`));
const VERSION_IN = name => ({ mode: 'single', projectKey: 'PM', name });

/* ── 믿기 (BR1.3) ── */

test('kr-api 믿기: 이 PC 파트너봇이 아니면(비밀값 없음 · 틀림) 미리보기 · 실행 · 상태 · 프리셋 저장 모두 403 unknown_user, 지라 호출 0', async () => {
    reset();
    const none = { 'Content-Type': 'application/json' };
    const wrong = { 'Content-Type': 'application/json', 'X-PM-Internal': 'f'.repeat(64), 'X-PM-Actor': `slack:${KIM.slack}` };
    for (const h of [none, wrong]) {
        const rs = [
            await call('POST', '/api/kr/version/preview', { input: VERSION_IN('v1') }, h),
            await call('POST', '/api/kr/version/run', { plan: { op: 'version', input: VERSION_IN('v1') }, proposalId: 'A0000A1' }, h),
            await call('GET', '/api/kr/jobs/A0000A1', undefined, h),
            await call('PUT', '/api/kr/presets/UI%20%EA%B8%B0%EB%B3%B8', { fields: { labels: ['x'] }, baseUpdatedAt: 2000 }, h),
        ];
        for (const r of rs) assert.deepEqual([r.status, r.json.code], [403, 'unknown_user'], r.text);
    }
    // 믿을 만해도 누른 사람(X-PM-Actor)이 없으면 실행 · 저장은 403
    const noActor = await call('POST', '/api/kr/version/run', { plan: { op: 'version', input: VERSION_IN('v1') }, proposalId: 'A0000A1' }, trusted());
    assert.deepEqual([noActor.status, noActor.json.code], [403, 'unknown_user']);
    assert.deepEqual(state.calls, []);
    assert.equal(fs.existsSync(runFile('A0000A1')), false);
});

/* ── 미리보기 (BR1.2 · BR4.1) ── */

test('kr-api 미리보기: 주인 자격으로 GET 만 · Plan.input 은 채운 값(프리셋 하위 포함) · 막힘은 Plan.blocked', async () => {
    reset(fakeJira({ versions: [{ name: 'M41_251127_정기점검', released: false }], issues: { 'PM-100': { key: 'PM-100', fields: { summary: '[M41] 상품', issuetype: { name: '작업' }, fixVersions: [] } } } }));
    const v = await call('POST', '/api/kr/version/preview', { input: { name: 'M41_새것' } });
    assert.equal(v.status, 200, v.text);
    assert.equal(v.json.blocked, null);
    assert.deepEqual(v.json.input, { mode: 'single', projectKey: 'PM', name: 'M41_새것' });
    const dup = await call('POST', '/api/kr/version/preview', { input: { name: 'M41_251127_정기점검' } });
    assert.equal(dup.json.blocked, '이미 있는 버전입니다: M41_251127_정기점검');

    const c = await call('POST', '/api/kr/bulk-create/preview', { input: { mode: 'existing', parentKey: 'PM-100', preset: 'UI 기본', rows: ['상품 UI'] } });
    assert.equal(c.status, 200, c.text);
    assert.deepEqual(c.json.items.map(i => i.summary), ['[M41] 상품 UI', '[M41] UI 리소스']);
    assert.equal(c.json.input.rows[1].text, 'UI 리소스');
    assert.deepEqual(c.json.input.common.groups, ['MAD_PM']);
    assert.equal(c.json.input.parentTitle, '[M41] 상품');

    const m = await call('POST', '/api/kr/maint/preview', { input: { date: '2025-11-13', weekly: [] } });
    assert.match(m.json.blocked, /수정 버전을 정해 주세요/);
    assert.ok(state.calls.length > 0);
    assert.ok(state.calls.every(x => x.method === 'GET' && x.auth === OWNER_AUTH && x.domain === OWNER.domain), '미리보기는 주인 자격 GET 만');
    noSecrets(v.text + c.text + m.text, '미리보기 응답');
});

test('kr-api 미리보기 오류: 입력 오류 · 없는 프리셋 · 모르는 작업 · lib 입력 오류는 400(한국어), 지라 읽기 실패는 502, 한도 넘음 400', async () => {
    reset(fakeJira({ rules: [{ method: 'GET', path: /search\/jql/, status: 500, body: {} }] }));
    const cases = [
        ['bulk-create', { mode: 'new', fixVersion: 'v', rows: ['유형 없음'] }, 400, /유형이 없거나 틀립니다/],
        ['bulk-create', { mode: 'existing', parentKey: 'PM-1', preset: '없음', rows: ['a'] }, 400, /없는 프리셋/],
        ['bulk-create', { mode: 'existing', parentKey: 'PM-1', rows: Array.from({ length: 51 }, (_, i) => 'r' + i) }, 400, /50줄까지/],
        ['version', { mode: 'bulk', milestone: 'M1', year: 2025, month: 2.5 }, 400, /연도 · 월을 확인/],
        ['bulk-edit', { jql: 'project = PM', priority: 'High' }, 502, /지라 읽기 실패 \(HTTP 500\)/],
        ['nope', {}, 400, /모르는 작업/],
    ];
    for (const [op, input, status, re] of cases) {
        const r = await call('POST', `/api/kr/${op}/preview`, { input });
        assert.equal(r.status, status, `${op} ${r.text}`);
        assert.match(r.json.error, re);
    }
    assert.ok(state.calls.every(x => x.method === 'GET'));
    assert.deepEqual(sleeps.splice(0), [1000, 2000, 4000]);   // 5xx GET 은 jira-fetch 규칙대로 3번 다시(기다림은 대역)
});

test('kr-api 미리보기: 서브태스크 기준 에픽 밑 옮길 것이 50건 넘으면 400 (미리보기에서 센 수)', async () => {
    const subs = Array.from({ length: 51 }, (_, i) => ({ key: `PM-${200 + i}`, fields: { summary: '사운드', parent: { key: 'PM-5' }, project: { key: 'PM' }, issuetype: { subtask: true } } }));
    reset(fakeJira({
        issues: {
            'PM-5': { key: 'PM-5', fields: { summary: '에픽', issuetype: { name: 'Epic', hierarchyLevel: 1 }, project: { key: 'PM' } } },
            'PM-900': { key: 'PM-900', fields: { summary: '새 부모', issuetype: { name: '작업', subtask: false }, project: { key: 'PM' } } },
        },
        search: subs,
    }));
    const r = await call('POST', '/api/kr/subtask-move/preview', { input: { mode: 'move', fromParent: 'PM-5', keyword: '사운드', target: 'PM-900' } });
    assert.equal(r.status, 400, r.text);
    assert.match(r.json.error, /51건/);
});

/* ── 실행 (BR2.1 · BR2.2 · BR2.3) ── */

test('kr-api 실행: 지라 연결도 짝짓기도 없는 사람은 403 not_paired, 짝은 있는데 PC 도우미가 꺼짐 → agent_offline — 지라 호출 0 · 기록 안 만듦', async () => {
    reset();
    const r = await run('version', VERSION_IN('M41_x'), 'A00000B', 'U0NOLINK1');
    assert.deepEqual([r.status, r.json.code], [403, 'not_paired']);
    assert.match(r.json.error, /지라 연결/);
    state.agent = { U0NOLINK1: { paired: true, online: false, jira: null, shared: false } };
    const off = await run('version', VERSION_IN('M41_x'), 'A00000B', 'U0NOLINK1');
    assert.deepEqual([off.status, off.json.code], [403, 'agent_offline']);
    state.agent = null;
    assert.deepEqual(state.calls, []);
    assert.equal(fs.existsSync(runFile('A00000B')), false);
});

test('kr-api 실행: 공용 계정 쓰기를 켜 두면(2026-11-26 테스트 병행) 각자 연결이 없어도 공용 계정으로 실행 — 끄면 막힘', async () => {
    reset();
    state.agent = { U0NOLINK2: { paired: false, online: false, jira: null, shared: true } };
    const r = await run('version', VERSION_IN('M41_shared'), 'ABCDEF1', 'U0NOLINK2');
    assert.equal(r.status, 202);
    await api.waitIdle();
    const done = (await job('ABCDEF1')).json;
    state.agent = null;
    assert.equal(done.state, 'done');
    const writes = state.calls.filter((c) => c.method !== 'GET');
    assert.ok(writes.length >= 1 && writes.every((c) => c.auth === OWNER_AUTH), '쓰기는 공용(연결 설정) 계정');
    assert.ok(logs.some((l) => l.includes('ABCDEF1') && l.includes('공용 계정')));
    reset();
    const blocked = await run('version', VERSION_IN('M41_shared2'), 'ABCDEF2', 'U0NOLINK2');   // 기본(shared:false)
    assert.deepEqual([blocked.status, blocked.json.code], [403, 'not_paired']);
});

test('kr-api 실행: PC 도우미가 붙어 있으면 서버 토큰 없이 도우미 길로 — 지라 요청은 모두 그 사람 도우미 (2026-11-25)', async () => {
    reset();
    state.agent = { U0AGENT01: { paired: true, online: true, jira: { name: '도우미김' } } };
    const r = await run('version', VERSION_IN('M41_agent'), 'A0000A1', 'U0AGENT01');
    assert.equal(r.status, 202);
    await api.waitIdle();
    const done = (await job('A0000A1')).json;
    state.agent = null;
    assert.equal(done.state, 'done');
    const writes = state.calls.filter((c) => c.method !== 'GET');
    assert.ok(writes.length >= 1);
    assert.ok(writes.every((c) => c.auth === 'AGENT:U0AGENT01'), '쓰기는 모두 도우미 길');
    assert.ok(logs.some((l) => l.includes('A0000A1') && l.includes('내 PC 도우미')));
});

test('kr-api 실행: 202 jobId → 뒤에서 누른 사람 자격(주인 아님)으로 lib run → 상태 done · 결과 요약, 같은 제안 두 번째는 409', async () => {
    reset();
    const r = await run('version', VERSION_IN('M41_실행'), 'A1B2C3D');
    assert.deepEqual([r.status, r.json], [202, { jobId: 'A1B2C3D' }]);
    await api.waitIdle();
    const j = await job('A1B2C3D');
    assert.equal(j.status, 200);
    assert.equal(j.json.state, 'done');
    assert.equal(j.json.op, 'version');
    assert.deepEqual(j.json.result.ok.map(o => o.item), ['M41_실행']);
    assert.equal(j.json.result.writesOk, 1);
    assert.equal(j.json.actor, undefined);
    assert.ok(j.json.endedAt && j.json.startedAt);
    const post = state.calls.find(c => c.method === 'POST');
    assert.equal(post.path, '/rest/api/3/version');
    assert.ok(state.calls.every(c => c.auth === KIM_AGENT), '실행은 누른 사람 PC 도우미만 — 주인 자격으로 떨어지지 않음');
    assert.equal(post.domain, OWNER.domain);

    const n = state.calls.length;
    const again = await run('version', VERSION_IN('M41_실행'), 'A1B2C3D');
    assert.deepEqual([again.status, again.json.code], [409, 'already_run']);
    assert.equal(again.json.error, '이미 실행한 제안입니다.');
    assert.equal(state.calls.length, n);
    noSecrets(fs.readFileSync(runFile('A1B2C3D'), 'utf8') + j.text, 'kr-runs 기록 · 상태 응답');
});

test('kr-api 실행: 첫 요청부터 401 이면 blocked token_rejected · 기록 지움 → 연결 다시 한 뒤 같은 제안을 다시 실행할 수 있다', async () => {
    reset(fakeJira({ rules: [{ status: 401, body: { errorMessages: ['Unauthorized'] } }] }));
    const r = await run('version', VERSION_IN('M41_거절'), 'A0000C1');
    assert.equal(r.status, 202);
    await api.waitIdle();
    assert.equal(fs.existsSync(runFile('A0000C1')), false);
    const j = await job('A0000C1');
    assert.deepEqual([j.status, j.json.state, j.json.code], [200, 'blocked', 'token_rejected']);
    assert.ok(state.calls.filter(c => c.method !== 'GET').length === 0, '401 뒤로 쓰기를 보내지 않음');
    // 다시 연결했다 치고 같은 제안 다시
    reset();
    const again = await run('version', VERSION_IN('M41_거절'), 'A0000C1');
    assert.equal(again.status, 202);
    await api.waitIdle();
    assert.equal((await job('A0000C1')).json.state, 'done');
});

test('kr-api 실행: 몇 건 만든 뒤 401 이면 나머지는 안 보내고 done + aborted 401 — 기록이 남아 같은 제안은 409', async () => {
    reset(fakeJira({ rules: [{ method: 'POST', when: q => q.body.fields.summary === '[M41] b', status: 401, body: {} }] }));
    const input = { mode: 'new', projectKey: 'PM', fixVersion: 'M41_x', priority: 'Medium', common: { comps: [], labels: [], watchers: [], groups: [] }, rows: ['a', 'b', 'c'].map(text => ({ text, type: 'Task' })) };
    const r = await run('bulk-create', input, 'A0000D1');
    assert.equal(r.status, 202, r.text);
    await api.waitIdle();
    const j = await job('A0000D1');
    assert.equal(j.json.state, 'done');
    assert.deepEqual(j.json.result.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.deepEqual(j.json.result.ok.map(o => o.item), ['[M41] a']);
    assert.ok(j.json.result.writesOk >= 1);
    assert.equal(state.calls.filter(c => c.method === 'POST').length, 2);   // c 는 안 보냄
    assert.equal((await run('bulk-create', input, 'A0000D1')).status, 409);
});

test('kr-api 실행 입력: 나쁜 proposalId · 다른 작업 plan · 한도 넘음은 400 — 기록 안 만듦', async () => {
    reset();
    for (const id of ['A12345', '../x', 'a1b2c3d', 'A1B2C3DD', '']) {
        const r = await run('version', VERSION_IN('v'), id);
        assert.equal(r.status, 400, `${id} ${r.text}`);
        assert.match(r.json.error, /제안 id 모양/);
    }
    const wrongOp = await call('POST', '/api/kr/version/run', { plan: { op: 'maint', input: VERSION_IN('v') }, proposalId: 'A0000E1' }, trusted(KIM.slack));
    assert.match(wrongOp.json.error, /다른 작업/);
    const many = { keys: Array.from({ length: 101 }, (_, i) => `PM-${i + 1}`), usedPriority: true, priority: 'High' };
    const big = await run('bulk-edit', many, 'A0000E2');
    assert.deepEqual([big.status, /100건 넘음/.test(big.json.error)], [400, true]);
    const badKey = await run('subtask-move', { mode: 'move', keys: ['PM-1'], targetParentKey: 'PM-9/x' }, 'A0000E3');
    assert.equal(badKey.status, 400);
    assert.deepEqual(fs.existsSync(RUNS) ? fs.readdirSync(RUNS).filter(f => /A0000E/.test(f)) : [], []);
    assert.deepEqual(state.calls, []);
});

test('kr-api 실행: lib 이 던지면(401 아님) 상태 error · 없는 작업 404 · 나쁜 작업 id 400', async () => {
    reset();
    const input = { mode: 'new', fixVersion: 'M41_x', priority: 'Medium', rows: [{ text: 'a', type: 'Task', settings: { assigneeName: '이름만' } }] };
    assert.equal((await run('bulk-create', input, 'A0000F1')).status, 202);
    await api.waitIdle();
    const j = await job('A0000F1');
    assert.equal(j.json.state, 'error');
    assert.match(j.json.error, /이름만 있고 선택되지 않았습니다/);
    assert.deepEqual([(await job('A0FFFFF')).status, (await job('A0FFFFF')).json.code], [404, 'not_found']);
    assert.equal((await job('nope')).status, 400);
});

test('kr-api 서브태스크: 이동 기록(move-logs)을 남기고 결과에 기록 id → 되돌리기 미리보기는 그 기록으로, 없는 기록은 400', async () => {
    const sub = (key, parent) => ({ key, fields: { summary: '사운드', parent: { key: parent }, project: { key: 'PM', id: '100' }, issuetype: { subtask: true, name: '하위 작업' } } });
    reset(fakeJira({ issues: { 'PM-11': sub('PM-11', 'PM-10'), 'PM-900': { key: 'PM-900', fields: { summary: '새 부모', project: { key: 'PM', id: '100' }, issuetype: { subtask: false, name: '작업' } } } } }));
    const r = await run('subtask-move', { mode: 'move', keys: ['PM-11'], targetParentKey: 'PM-900' }, 'A0000A2');
    assert.equal(r.status, 202, r.text);
    await api.waitIdle();
    const j = await job('A0000A2');
    assert.equal(j.json.state, 'done', j.text);
    const logId = j.json.result.undo.logId;
    assert.match(logId, /^move-/);
    const saved = JSON.parse(fs.readFileSync(path.join(MOVES, `${logId}.json`), 'utf8'));
    assert.deepEqual(saved.items.map(i => [i.key, i.status]), [['PM-11', 'moved']]);
    const u = await call('POST', '/api/kr/subtask-undo/preview', { input: { logId } });
    assert.equal(u.status, 200, u.text);
    assert.deepEqual(u.json.items.map(i => [i.key, i.change.toParent]), [['PM-11', 'PM-10']]);
    const gone = await call('POST', '/api/kr/subtask-undo/preview', { input: { logId: 'move-2020-01-01T00-00-00-000Z' } });
    assert.equal(gone.status, 400);
    assert.match(gone.json.error, /되돌릴 이동 기록이 없습니다/);
});

test('kr-api 서브태스크 기준 에픽 제안: 미리보기가 찾은 키를 Plan.input.keys 로 고정 — 그사이 늘어난 것은 안 옮긴다, 고정 키 없는 실행은 400 (U11 점검 R-02)', async () => {
    const sub = key => ({ key, fields: { summary: `사운드 ${key}`, parent: { key: 'PM-5' }, project: { key: 'PM', id: '100' }, issuetype: { subtask: true, name: '하위 작업' } } });
    const issues = {
        'PM-5': { key: 'PM-5', fields: { summary: '에픽', issuetype: { name: 'Epic', hierarchyLevel: 1 }, project: { key: 'PM', id: '100' } } },
        'PM-900': { key: 'PM-900', fields: { summary: '새 부모', issuetype: { name: '작업', subtask: false }, project: { key: 'PM', id: '100' } } },
        'PM-301': sub('PM-301'), 'PM-302': sub('PM-302'),
    };
    const found = [issues['PM-301'], issues['PM-302']];
    reset(fakeJira({ issues, search: () => ({ issues: found.slice(), isLast: true }) }));
    const p = await call('POST', '/api/kr/subtask-move/preview', { input: { mode: 'move', fromParent: 'PM-5', keyword: '사운드', target: 'PM-900' } });
    assert.equal(p.status, 200, p.text);
    assert.deepEqual(p.json.input.keys, ['PM-301', 'PM-302']);
    assert.equal(p.json.input.sourceKey, 'PM-5');
    // 미리보기 뒤 기준 에픽 밑에 하나가 더 생김
    issues['PM-303'] = sub('PM-303');
    found.push(issues['PM-303']);
    state.calls = [];
    const r = await run('subtask-move', p.json.input, 'A0000C5');
    assert.equal(r.status, 202, r.text);
    await api.waitIdle();
    const j = await job('A0000C5');
    assert.equal(j.json.state, 'done', j.text);
    assert.deepEqual(state.calls.filter(c => c.method === 'PUT').map(c => c.path), ['/rest/api/3/issue/PM-301', '/rest/api/3/issue/PM-302']);
    assert.ok(!state.calls.some(c => /search\/jql/.test(c.path)), '실행은 다시 찾지 않는다');
    const log = JSON.parse(fs.readFileSync(path.join(MOVES, `${j.json.result.undo.logId}.json`), 'utf8'));
    assert.equal(log.sourceKey, 'PM-5');                                       // 이동 기록에는 기준이 남는다
    const loose = await run('subtask-move', { mode: 'move', targetParentKey: 'PM-900', sourceKey: 'PM-5', keyword: '사운드' }, 'A0000C6');
    assert.equal(loose.status, 400);
    assert.match(loose.json.error, /고정되지 않은 제안/);
});

test('kr-api 다시 켜짐: 실행 중이던 기록은 error(다시 켜져 멈춤), 30일 지난 기록 · 남은 tmp 는 지운다', async () => {
    fs.mkdirSync(RUNS, { recursive: true });
    fs.writeFileSync(runFile('A0000B1'), JSON.stringify({ proposalId: 'A0000B1', op: 'version', actor: KIM.slack, state: 'running', startedAt: '2026-11-25T00:00:00.000Z' }));
    fs.writeFileSync(runFile('A0000B2'), JSON.stringify({ proposalId: 'A0000B2', state: 'done' }));
    const old = new Date(Date.now() - 31 * 86400e3);
    fs.utimesSync(runFile('A0000B2'), old, old);
    fs.writeFileSync(path.join(RUNS, 'A0000B3.json.123.tmp'), '{');
    KA.mount(makeApp(), deps);   // 서버 시작과 같다
    const j = await job('A0000B1');
    assert.equal(j.json.state, 'error');
    assert.match(j.json.error, /다시 켜져 중간에 멈췄습니다/);
    assert.equal(fs.existsSync(runFile('A0000B2')), false);
    assert.equal(fs.existsSync(path.join(RUNS, 'A0000B3.json.123.tmp')), false);
    // 같은 제안 재실행은 여전히 막힘
    assert.equal((await run('version', VERSION_IN('v'), 'A0000B1')).status, 409);
});

/* ── 프리셋 (BR5.1 · BR5.2) ── */

test('kr-api 프리셋 읽기: 목록(이름 · 고친 때 · 고친 사람)과 한 개는 믿기 없이 읽고 지라를 부르지 않는다, 없는 이름 404', async () => {
    reset();
    writeConfig({ proxyUrl: 'http://keep', jiraPresets: [PRESET(), { name: '빈 것', updatedAt: 5 }] });
    const plain = { Accept: 'application/json' };
    const l = await call('GET', '/api/kr/presets', undefined, plain);
    assert.deepEqual(l.json, [{ name: 'UI 기본', updatedAt: 2000, updatedBy: '박정환' }, { name: '빈 것', updatedAt: 5, updatedBy: '' }]);
    const one = await call('GET', `/api/kr/presets/${encodeURIComponent('UI 기본')}`, undefined, plain);
    assert.deepEqual(one.json, PRESET());
    const none = await call('GET', `/api/kr/presets/${encodeURIComponent('없음')}`, undefined, plain);
    assert.deepEqual([none.status, none.json.code], [404, 'not_found']);
    assert.deepEqual(state.calls, []);
});

test('kr-api 프리셋 저장: 그사이 남이 고쳤으면 덮었음 알림 · 보낸 칸만 덮기 · 서버 시각 · 저장한 사람은 누른 사람 지라 이름', async () => {
    writeConfig({ proxyUrl: 'http://keep', jiraPresets: [PRESET(), { name: '빈 것', updatedAt: 5 }], jiraPresetsDeleted: [{ name: '지운 것', deletedAt: 3000 }] });
    const before = Date.now();
    const r = await call('PUT', `/api/kr/presets/${encodeURIComponent('UI 기본')}`, { fields: { labels: ['UI', '새'] }, baseUpdatedAt: 1000, actorName: '무시됨' }, trusted(KIM.slack));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.json.saved, r.json.overwroteOther, r.json.kind, r.json.by, r.json.created], [true, true, 'overwrote', '박정환', false]);
    const cfg = readConfig();
    const p = cfg.jiraPresets.find(x => x.name === 'UI 기본');
    assert.deepEqual(p.labels, ['UI', '새']);
    assert.deepEqual(p.component, ['UI']);                        // 안 보낸 칸은 그대로
    assert.equal(p.updatedBy, '김정민');
    assert.ok(p.updatedAt >= before);
    assert.equal('baseUpdatedAt' in p, false);
    assert.equal(cfg.proxyUrl, 'http://keep');
    assert.ok(cfg.jiraPresets.find(x => x.name === '빈 것'));

    // base 가 서버 것과 같아도(남이 안 고침) PUT 은 고친 것 — 시각을 늘 찍는다
    const same = await call('PUT', `/api/kr/presets/${encodeURIComponent('UI 기본')}`, { fields: { assigneeName: '김' }, baseUpdatedAt: p.updatedAt }, trusted(KIM.slack));
    assert.deepEqual([same.json.overwroteOther, same.json.kind], [false, null]);
    assert.ok(same.json.updatedAt > p.updatedAt);

    // 없던 이름은 새 프리셋, 지운 표에 있던 이름(그사이 지움)은 되살리며 알림
    const fresh = await call('PUT', `/api/kr/presets/${encodeURIComponent('새 프리셋')}`, { fields: { issueType: 'Epic' }, baseUpdatedAt: 0 }, trusted(KIM.slack));
    assert.deepEqual([fresh.json.created, fresh.json.overwroteOther], [true, false]);
    const back = await call('PUT', `/api/kr/presets/${encodeURIComponent('지운 것')}`, { fields: { labels: ['x'] }, baseUpdatedAt: 100 }, trusted(KIM.slack));
    assert.deepEqual([back.json.kind, back.json.overwroteOther], ['deleted', true]);
    const cfg2 = readConfig();
    assert.deepEqual(cfg2.jiraPresetsDeleted, []);
    assert.deepEqual(cfg2.jiraPresets.map(x => x.name), ['UI 기본', '빈 것', '새 프리셋', '지운 것']);
    assert.deepEqual(fs.readdirSync(TMP).filter(f => f.endsWith('.tmp')), []);   // tmp → rename 뒤 남은 것 없음
});

test('kr-api 프리셋 저장 오류: 칸 밖 · 너무 큼 · baseUpdatedAt 없음은 400, 누른 사람 없으면 403, 깨진 config 는 덮지 않고 500', async () => {
    writeConfig({ jiraPresets: [PRESET()] });
    const put = (body, h = trusted(KIM.slack), name = 'UI 기본') => call('PUT', `/api/kr/presets/${encodeURIComponent(name)}`, body, h);
    const bad = [
        [{ fields: { name: 'x' }, baseUpdatedAt: 2000 }, /고칠 수 없는 칸: name/],
        [{ fields: { labels: Array.from({ length: 51 }, (_, i) => 'l' + i) }, baseUpdatedAt: 2000 }, /51개입니다/],
        [{ fields: { labels: ['x'] } }, /baseUpdatedAt/],
        [{ fields: { labels: ['x'] }, baseUpdatedAt: 'abc' }, /baseUpdatedAt/],
        [{ fields: {} , baseUpdatedAt: 2000 }, /바꿀 칸이 없습니다/],
    ];
    for (const [body, re] of bad) {
        const r = await put(body);
        assert.equal(r.status, 400, r.text);
        assert.match(r.json.error, re);
    }
    assert.equal((await put({ fields: { labels: ['x'] }, baseUpdatedAt: 2000 }, trusted(), 'UI 기본')).status, 403);
    assert.equal((await put({ fields: { labels: ['x'] }, baseUpdatedAt: 0 }, trusted(KIM.slack), 'x'.repeat(101))).status, 400);
    assert.deepEqual(readConfig().jiraPresets, [PRESET()]);   // 하나도 안 바뀜
    fs.writeFileSync(CONFIG, '{ 깨진', 'utf8');
    const broken = await put({ fields: { labels: ['x'] }, baseUpdatedAt: 2000 });
    assert.equal(broken.status, 500);
    assert.match(broken.json.error, /config\.json\)이 깨져/);
    assert.equal(fs.readFileSync(CONFIG, 'utf8'), '{ 깨진');
    writeConfig({ jiraPresets: [PRESET()] });
});

/* ── 그 밖 ── */

test('kr-api trackFetch: 401 을 본 뒤로는 보내지 않고 status 401 로 던진다, 성공한 POST · PUT 만 센다', async () => {
    const seen = [];
    const answers = [200, 201, 204, 400, 401, 200];
    const t = KA.trackFetch(async (p, o = {}) => { seen.push(p); return makeResponse({ status: answers[seen.length - 1] }); });
    await t.fetch('/a');                              // GET 200 — 안 셈
    await t.fetch('/b', { method: 'POST' });          // 201
    await t.fetch('/c', { method: 'PUT' });           // 204
    await t.fetch('/d', { method: 'POST' });          // 400 — 안 셈
    await t.fetch('/e', { method: 'PUT' });           // 401
    await assert.rejects(t.fetch('/f'), e => e.status === 401 && e.code === 'TOKEN_REJECTED');
    assert.deepEqual(seen, ['/a', '/b', '/c', '/d', '/e']);
    assert.deepEqual([t.unauthorized, t.writesOk], [true, 2]);
});

test('kr-api capResult: 1MB 넘는 결과는 줄을 200개로 자르고 몇 개였는지 truncated 에 남긴다', () => {
    const long = 'x'.repeat(400);
    const big = { ok: Array.from({ length: 3000 }, (_, i) => ({ item: `${long}${i}`, key: `PM-${i}` })), failed: [], skipped: [], undo: { before: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`PM-${i}`, { labels: [long] }])) } };
    const r = KA.capResult(big);
    assert.equal(r.ok.length, 200);
    assert.deepEqual(r.truncated, { ok: 3000, undo: 300 });
    assert.ok(JSON.stringify(r).length < 1024 * 1024);
    const small = KA.capResult({ ok: [{ item: 'a', key: 'PM-1' }] });
    assert.equal(small.truncated, undefined);
    assert.ok(KA.PROPOSAL_RE.test('A0F9E1C') && !KA.PROPOSAL_RE.test('a0f9e1c'));
});

test('kr-api 로그 · 응답에 토큰 · 비밀값이 없다 (주인 · 누른 사람 토큰 · 내부 비밀값)', () => {
    const secret = serviceTrust.readSecret().value;
    const all = logs.join('\n');
    noSecrets(all, '로그');
    assert.ok(!all.includes(secret), '로그에 내부 비밀값');
    assert.ok(logs.some(l => /\[kr-api\] 실행 시작 version A1B2C3D \(누른 사람 U0KIM0001, 내 PC 도우미\)/.test(l)), all.slice(0, 500));
});
