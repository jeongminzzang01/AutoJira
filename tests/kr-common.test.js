'use strict';
/* 공용 규칙 — 재시도(BR3.1) · 허용 요청 표(BR1.4) · 실행기(BR1.3 · BR3.2 · BR3.3).
   재시도는 화면 원본 jiraFetch 와 같은 횟수 · 같은 기다림인지 harness 로 직접 견준다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const JF = require('../lib/jira-fetch.js');
const R = require('../lib/kr-run.js');
const { loadIndex, makeResponse } = require('./harness/load-index.js');
const { fakeJira, recordingFetch } = require('./fixtures/kr-jira.js');

// 응답을 차례로 주는 raw fetch
function seqFetch(list) {
    const calls = [];
    const raw = async (path, opts = {}) => {
        calls.push({ path, method: String(opts.method || 'GET').toUpperCase(), opts });
        const r = list[Math.min(calls.length - 1, list.length - 1)];
        if (r instanceof Error) throw r;
        return makeResponse(r);
    };
    return { raw, calls };
}
const quiet = { warn() {} };

/* ── 재시도 ─────────────────────────────────────── */

test('재시도: 429 는 Retry-After(초) 를 지켜 다시 — 최대 30초로 자르고 3번까지', async () => {
    const sleeps = [];
    const { raw, calls } = seqFetch([
        { status: 429, headers: { 'Retry-After': '2' } },
        { status: 429, headers: { 'Retry-After': '120' } },
        { status: 429 },
        { status: 429 },
    ]);
    const f = JF.makeJiraFetch(raw, { sleep: async ms => sleeps.push(ms), logger: quiet });
    const r = await f('/rest/api/3/issue', { method: 'POST', body: '{}' });
    assert.equal(r.status, 429);              // 3번 다시 한 뒤 마지막 응답을 그대로 돌려준다
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [2000, 30000, 4000]);   // 헤더 없으면 2^n 초
});

test('재시도: POST 는 5xx · 네트워크 오류에 다시 안 함, GET 은 다시 함', async () => {
    const p = seqFetch([{ status: 503 }, { status: 200, body: { ok: 1 } }]);
    const fp = JF.makeJiraFetch(p.raw, { sleep: async () => {}, logger: quiet });
    assert.equal((await fp('/rest/api/3/issue', { method: 'POST' })).status, 503);
    assert.equal(p.calls.length, 1);

    const g = seqFetch([{ status: 502 }, { status: 500 }, { status: 200, body: {} }]);
    const sleeps = [];
    const fg = JF.makeJiraFetch(g.raw, { sleep: async ms => sleeps.push(ms), logger: quiet });
    assert.equal((await fg('/rest/api/3/issue/PM-1')).status, 200);
    assert.equal(g.calls.length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);

    const n = seqFetch([new Error('끊김')]);
    const fn = JF.makeJiraFetch(n.raw, { sleep: async () => {}, logger: quiet });
    await assert.rejects(fn('/rest/api/3/issue', { method: 'POST' }), /끊김/);
    assert.equal(n.calls.length, 1);
    const n2 = seqFetch([new Error('끊김')]);
    const fn2 = JF.makeJiraFetch(n2.raw, { sleep: async () => {}, logger: quiet });
    await assert.rejects(fn2('/rest/api/3/issue/PM-1', { method: 'PUT', body: '{}' }), /끊김/);
    assert.equal(n2.calls.length, 4);         // PUT 은 3번 더
});

test('재시도: noRetry 면 다시 안 하고, noRetry 칸은 아래 fetch 로 넘기지 않는다', async () => {
    const { raw, calls } = seqFetch([{ status: 429 }, { status: 200 }]);
    const f = JF.makeJiraFetch(raw, { sleep: async () => {}, logger: quiet });
    assert.equal((await f('/rest/api/3/user/bulk', { noRetry: true })).status, 429);
    assert.equal(calls.length, 1);
    assert.equal('noRetry' in calls[0].opts, false);
    assert.throws(() => JF.makeJiraFetch(null), /fetch 함수/);
});

test('재시도: 화면 원본 jiraFetch 와 같은 횟수 · 같은 기다림 (429 → 5xx → 성공, POST 5xx)', async () => {
    const script = [
        { status: 429, headers: { 'Retry-After': '3' } },
        { status: 503 },
        { status: 200, body: { ok: true } },
    ];
    for (const method of ['GET', 'POST']) {
        let i = 0;
        const respond = req => (req.api ? { status: 404 } : script[Math.min(i++, script.length - 1)]);
        const h = loadIndex({ responses: respond });
        h.signIn();
        await h.settle();
        h.delays.length = 0;
        const orig = await h.ctx.jiraFetch('/rest/api/3/issue/PM-1', method === 'GET' ? {} : { method, body: '{}' });
        const origDelays = h.delays.slice();

        let j = 0;
        const rec = recordingFetch(() => script[Math.min(j++, script.length - 1)]);
        const mine = await rec.fetch('/rest/api/3/issue/PM-1', method === 'GET' ? {} : { method, body: '{}' });
        assert.equal(mine.status, orig.status, method);
        assert.equal(rec.calls.length, h.calls.length, method);
        assert.deepEqual(rec.sleeps, origDelays, method);
    }
});

/* ── 허용 요청 표 ───────────────────────────────── */

test('허용 표: op 마다 정해진 꼴만 통과 — 표 밖 · DELETE · 모르는 op 는 ForbiddenRequest', () => {
    const v = JF.guard('version');
    assert.equal(v('POST', '/rest/api/3/version'), true);
    assert.equal(v('GET', '/rest/api/3/project/PM/versions'), true);
    assert.throws(() => v('POST', '/rest/api/3/issue'), e => e.code === 'FORBIDDEN_REQUEST' && /허용 밖/.test(e.message));
    assert.throws(() => v('PUT', '/rest/api/3/version'), JF.ForbiddenRequest);
    const b = JF.guard('bulk-edit');
    assert.equal(b('PUT', '/rest/api/3/issue/PM-123'), true);
    assert.throws(() => b('PUT', '/rest/api/3/issue/PM-123?notifyUsers=false'), JF.ForbiddenRequest);   // 쓰기에 쿼리 없음
    for (const op of JF.OPS) {
        assert.throws(() => JF.guard(op)('DELETE', '/rest/api/3/issue/PM-1'), /DELETE/, op);
    }
    assert.throws(() => JF.guard('nope'), /모르는 작업/);
    assert.throws(() => JF.readOnlyGuard('maint')('POST', '/rest/api/3/issue'), /미리보기는 읽기만/);
    assert.equal(JF.readOnlyGuard('maint')('GET', '/rest/api/3/search/jql?jql=x'), true);
});

test('허용 표: guardFetch 는 표 밖 요청을 보내지 않고 거절한다', async () => {
    const { raw, calls } = seqFetch([{ status: 200 }]);
    const gf = JF.guardFetch(raw, JF.guard('subtask-undo'));
    await assert.rejects(gf('/rest/api/3/issue/PM-1', { method: 'DELETE' }), JF.ForbiddenRequest);
    assert.equal(calls.length, 0);
    assert.equal((await gf('/rest/api/3/bulk/queue/abc')).status, 200);
    assert.throws(() => JF.guardFetch(null, () => true), /ctx\.fetch/);
});

/* ── 실행기 ─────────────────────────────────────── */

const issuePost = (item, extra = {}) => ({ method: 'POST', path: '/rest/api/3/issue', body: { fields: { summary: item } }, item, ...extra });

test('실행기: 정상 — 앞 응답 키를 refs 로 끼우고, 레이블 보정 · 와쳐까지 화면과 같은 꼴로 보낸다', async () => {
    const fj = fakeJira();
    const rec = recordingFetch(fj.respond);
    const progress = [];
    const res = await R.runRequests([
        issuePost('상위'),
        issuePost('하위', {
            refs: [{ at: 'body.fields.parent.key', ref: 0, field: 'key' }],
            after: [{ type: 'labels', labels: ['UI'] }, { type: 'watchers', ids: ['u1', 'u1'], groups: ['MAD_PM'] }],
        }),
    ], { fetch: rec.fetch, onProgress: p => progress.push(p) }, JF.guard('bulk-create'));
    assert.deepEqual(res.ok.map(o => o.key), ['PM-1001', 'PM-1002']);
    assert.deepEqual(rec.calls[1].body.fields.parent, { key: 'PM-1001' });
    assert.deepEqual(rec.calls.slice(2).map(c => `${c.method} ${c.path}`), [
        'PUT /rest/api/3/issue/PM-1002',                                            // 레이블
        'GET /rest/api/3/field',                                                    // 와쳐 필드 찾기(한 번)
        'GET /rest/api/3/issue/PM-1002?fields=customfield_10100,customfield_10200', // 기존 와쳐
        'PUT /rest/api/3/issue/PM-1002',
    ]);
    assert.deepEqual(rec.calls[5].body, { fields: { customfield_10100: [{ accountId: 'u1' }], customfield_10200: [{ name: 'MAD_PM' }] } });
    assert.deepEqual(progress.map(p => [p.done, p.total, p.status]), [[1, 2, 'ok'], [2, 2, 'ok']]);
    assert.deepEqual(res.failed, []);
});

test('실행기: 상위가 실패하면 그 키를 쓰는 하위는 보내지 않고 skipped, 나머지는 계속', async () => {
    const fj = fakeJira({ rules: [{ method: 'POST', when: r => r.body.fields.summary === '상위', status: 400, body: { errors: { summary: '너무 깁니다' } } }] });
    const rec = recordingFetch(fj.respond);
    const res = await R.runRequests([
        issuePost('상위'),
        issuePost('하위', { refs: [{ at: 'body.fields.parent.key', ref: 0 }], skipReason: '상위 생성 실패로 만들지 않음' }),
        issuePost('따로'),
    ], { fetch: rec.fetch }, JF.guard('bulk-create'));
    assert.deepEqual(res.failed, [{ item: '상위', reason: 'summary: 너무 깁니다', status: 400 }]);
    assert.deepEqual(res.skipped, [{ item: '하위', reason: '상위 생성 실패로 만들지 않음' }]);
    assert.deepEqual(res.ok.map(o => o.item), ['따로']);
    assert.equal(rec.calls.length, 2);        // 하위는 안 보냄
});

test('실행기: 취소 — 요청 전마다 shouldCancel 을 보고 멈춘다 (done · remaining)', async () => {
    const rec = recordingFetch(fakeJira().respond);
    let n = 0;
    const res = await R.runRequests([issuePost('a'), issuePost('b'), issuePost('c')],
        { fetch: rec.fetch, shouldCancel: () => n++ >= 1 }, JF.guard('bulk-create'));
    assert.deepEqual(res.cancelled, { done: 1, remaining: 2 });
    assert.equal(rec.calls.length, 1);
});

test('실행기: 허용 밖 요청이면 보내지 않고 그 자리에서 aborted, 403 은 abortOn403 일 때만 멈춘다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const res = await R.runRequests([issuePost('a'), { method: 'DELETE', path: '/rest/api/3/issue/PM-1', item: '지우기' }, issuePost('c')],
        { fetch: rec.fetch }, JF.guard('bulk-create'));
    assert.match(res.aborted.reason, /허용 밖/);
    assert.equal(rec.calls.length, 1);
    assert.deepEqual(res.ok.map(o => o.item), ['a']);

    const f403 = fakeJira({ rules: [{ method: 'PUT', status: 403, body: { errorMessages: ['권한 없음'] } }] });
    const put = k => ({ method: 'PUT', path: `/rest/api/3/issue/${k}`, body: { fields: {} }, item: k });
    const go = async abortOn403 => {
        const r2 = recordingFetch(f403.respond);
        return [await R.runRequests([put('PM-1'), put('PM-2')], { fetch: r2.fetch }, JF.guard('bulk-edit'), { abortOn403 }), r2];
    };
    const [stop, r2a] = await go(true);
    assert.deepEqual(stop.aborted, { reason: '권한 부족(403): 권한 없음', status: 403 });
    assert.equal(r2a.calls.length, 1);
    const [keep, r2b] = await go(false);
    assert.equal(keep.failed.length, 2);      // 부분 실패여도 계속
    assert.equal(r2b.calls.length, 2);
    assert.equal(keep.aborted, undefined);
});

test('실행기: 네트워크 오류는 그 건만 failed(status 0), ctx.fetch 가 없으면 바로 오류', async () => {
    const fj = fakeJira({ rules: [{ method: 'POST', times: 1, error: '연결 끊김' }] });
    const rec = recordingFetch(fj.respond);
    const res = await R.runRequests([issuePost('a'), issuePost('b')], { fetch: rec.fetch }, JF.guard('bulk-create'));
    assert.deepEqual(res.failed, [{ item: 'a', reason: '연결 끊김', status: 0 }]);
    assert.equal(res.ok.length, 1);
    await assert.rejects(R.runRequests([], {}, null), /ctx\.fetch/);
});

test('와쳐: 필드 목록을 못 받으면 매번 다시 묻고(화면과 같음) 실패를 알린다 · 기존 와쳐와 합친다', async () => {
    const fj = fakeJira({ rules: [{ method: 'GET', path: /\/field$/, status: 500, body: {} }] });
    const rec = recordingFetch(fj.respond, { retry: false });
    const s = R.session({ fetch: rec.fetch }, JF.guard('maint'));
    const w = await R.applyWatchers(s.send, 'PM-1', ['u1'], ['G'], s.cache);
    assert.equal(w.ok, false);
    assert.match(w.error, /Watchers 커스텀 필드/);
    assert.equal(rec.calls.filter(c => c.path === '/rest/api/3/field').length, 2);

    const fj2 = fakeJira({ issues: { 'PM-2': { key: 'PM-2', fields: { customfield_10100: [{ accountId: 'old' }], customfield_10200: [{ name: 'G0' }] } } } });
    const rec2 = recordingFetch(fj2.respond);
    const s2 = R.session({ fetch: rec2.fetch }, JF.guard('maint'));
    assert.deepEqual(await R.applyWatchers(s2.send, 'PM-2', ['u1'], [], s2.cache), { ok: true });
    assert.deepEqual(rec2.calls.at(-1).body.fields.customfield_10100, [{ accountId: 'old' }, { accountId: 'u1' }]);
    assert.deepEqual(await R.applyWatchers(s2.send, 'PM-2', [], [], s2.cache), { ok: true });   // 줄 것 없으면 아무것도 안 보냄
});

/* ── U11 (2026-11-25): 401 멈춤 · writesOk · 허용 밖 → aborted (BR2.1 · BR6.2) ── */

test('실행기 401: 첫 요청이 토큰 거절이면 남은 요청은 보내지 않고 aborted { 지라 토큰 거절, 401 }, writesOk 0', async () => {
    const fj = fakeJira({ rules: [{ method: 'POST', status: 401, body: { errorMessages: ['Unauthorized'] } }] });
    const rec = recordingFetch(fj.respond);
    const res = await R.runRequests([issuePost('a'), issuePost('b'), issuePost('c')], { fetch: rec.fetch }, JF.guard('bulk-create'));
    assert.deepEqual(res.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.equal(rec.calls.length, 1);
    assert.equal(res.writesOk, 0);
    assert.deepEqual(res.failed.map(f => [f.item, f.status]), [['a', 401]]);
    assert.deepEqual(res.ok, []);
});

test('실행기 401: 몇 건 만든 뒤 401 이면 그 자리에서 멈추고 writesOk 는 성공한 쓰기(뒤따르는 PUT 포함) 수', async () => {
    const fj = fakeJira({ rules: [{ method: 'POST', when: r => r.body.fields.summary === 'b', status: 401, body: {} }] });
    const rec = recordingFetch(fj.respond);
    const res = await R.runRequests([issuePost('a', { after: [{ type: 'labels', labels: ['UI'] }] }), issuePost('b'), issuePost('c')],
        { fetch: rec.fetch }, JF.guard('bulk-create'));
    assert.deepEqual(rec.calls.map(c => c.method), ['POST', 'PUT', 'POST']);   // c 는 안 보냄
    assert.equal(res.writesOk, 2);                                             // POST a + 레이블 PUT
    assert.deepEqual(res.ok.map(o => o.key), ['PM-1001']);
    assert.equal(res.aborted.status, 401);
});

test('실행기 401: 앞서 401 을 본 서버 fetch 가 보내지 않고 던지면(status 401) 그 줄도 failed 가 아니라 aborted', async () => {
    const throwing = async () => { const e = new Error('지라 토큰이 거절되어 보내지 않았습니다'); e.status = 401; throw e; };
    const res = await R.runRequests([issuePost('a'), issuePost('b')], { fetch: throwing }, JF.guard('bulk-create'));
    assert.deepEqual(res.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.deepEqual(res.failed, []);
    assert.equal(res.writesOk, 0);
});

test('메뉴 run: 허용 밖 요청은 예외가 아니라 Result.aborted (version · bulk-create · maint), 지라에 쓰지 않는다', async () => {
    const V = require('../lib/kr-version.js');
    const C = require('../lib/kr-create.js');
    const M = require('../lib/kr-maint.js');
    // version: 프로젝트 키에 '/' — 버전 목록 읽기가 허용 표 밖
    const r1 = recordingFetch(fakeJira().respond);
    const v = await V.run({ op: 'version', input: { mode: 'single', projectKey: 'P/X', name: 'M41_정기' } }, { fetch: r1.fetch });
    assert.match(v.aborted.reason, /^허용 밖 요청: /);
    assert.equal(v.writesOk, 0);
    assert.deepEqual(r1.calls, []);
    // bulk-create: 상위 키에 경로가 섞임 — 상위 읽기가 허용 표 밖
    const r2 = recordingFetch(fakeJira().respond);
    const c = await C.run({ op: 'bulk-create', input: { mode: 'existing', parentKey: 'PM-1/x', priority: 'Medium', rows: ['a'] } }, { fetch: r2.fetch });
    assert.match(c.aborted.reason, /허용 밖 요청/);
    assert.deepEqual(r2.calls, []);
    // maint: 허용 표를 잠깐 '모두 막음' 으로 바꿔 이미 있는지 읽기에서 막히게
    const orig = JF.guard;
    JF.guard = op => (m, p) => { throw new JF.ForbiddenRequest(op, m, p, '시험'); };
    try {
        const r3 = recordingFetch(fakeJira().respond);
        const m = await M.run({ op: 'maint', input: { version: 'M41_251127_정기점검', date: '2025-11-27', epics: [{ label: 'x', checked: true }], weekly: [] } }, { fetch: r3.fetch });
        assert.match(m.aborted.reason, /허용 밖 요청/);
        assert.deepEqual(r3.calls, []);
    } finally {
        JF.guard = orig;
    }
    // 입력 오류는 전처럼 던진다
    await assert.rejects(V.run({ op: 'version', input: { mode: 'single', name: '' } }, { fetch: r1.fetch }), /버전 이름/);
});

test('메뉴 run 401: 정기점검은 이미 있는지 읽기가 401 이면 aborted 401, 일괄 수정은 첫 401 에서 남은 티켓을 멈춘다', async () => {
    const M = require('../lib/kr-maint.js');
    const B = require('../lib/kr-bulk.js');
    const r1 = recordingFetch(fakeJira({ rules: [{ method: 'GET', path: /search\/jql/, status: 401, body: {} }] }).respond);
    const m = await M.run({ op: 'maint', input: { version: 'M41_251127_정기점검', date: '2025-11-27', epics: [{ label: 'x', checked: true }], weekly: [] } }, { fetch: r1.fetch });
    assert.deepEqual(m.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.ok(r1.calls.every(c => c.method === 'GET'));
    const r2 = recordingFetch(fakeJira({ rules: [{ method: 'PUT', status: 401, body: {} }] }).respond);
    const b = await B.run({ op: 'bulk-edit', input: { keys: ['PM-1', 'PM-2', 'PM-3'], usedPriority: true, priority: 'High' } }, { fetch: r2.fetch });
    assert.deepEqual(b.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.equal(r2.calls.length, 1);
    assert.equal(b.writesOk, 0);
    // 던진 401(보내지 않음)도 같은 멈춤
    const throwing = async () => { const e = new Error('보내지 않음'); e.status = 401; throw e; };
    const b2 = await B.run({ op: 'bulk-edit', input: { keys: ['PM-1', 'PM-2'], usedPriority: true, priority: 'High' } }, { fetch: throwing });
    assert.equal(b2.aborted.status, 401);
    assert.deepEqual(b2.failed, []);
});

test('미리보기 세션은 쓰기를 거절하고, makePlan 은 100줄까지만 보인다 · inputOf 는 plan.input 만 쓴다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const s = R.previewSession({ fetch: rec.fetch }, 'version');
    await assert.rejects(s.send({ method: 'POST', path: '/rest/api/3/version', body: {} }), /미리보기는 읽기만/);
    assert.equal(rec.calls.length, 0);
    const items = Array.from({ length: 130 }, (_, i) => ({ key: null, summary: 's' + i, change: {}, note: null }));
    const plan = R.makePlan('version', { a: 1 }, items, [{ method: 'POST', path: '/x' }]);
    assert.equal(plan.items.length, 100);
    assert.equal(plan.more, 30);
    assert.equal(plan.blocked, null);
    assert.deepEqual(R.inputOf(plan, 'version'), { a: 1 });
    assert.throws(() => R.inputOf({ ...plan, op: 'maint' }, 'version'), /다른 작업/);
    assert.throws(() => R.inputOf({ op: 'version' }, 'version'), /입력\(input\)이 없습니다/);
    assert.throws(() => R.inputOf(null, 'version'), /미리보기\(plan\)가 없습니다/);
});
