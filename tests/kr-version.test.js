'use strict';
/* 수정버전 생성 (op: version) — lib/kr-version.js 가 화면 원본과 같은 요청을 보내는지 (BR2.1),
   미리보기는 읽기만 (BR1.2), 실행은 plan.input 으로 다시 만든다 (BR1.3). */
const test = require('node:test');
const assert = require('node:assert/strict');
const V = require('../lib/kr-version.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch, writesOf } = require('./fixtures/kr-jira.js');

const EXISTING = [{ id: '1', name: 'M41_251106_정기점검', released: false }];

async function viaLib(input, jiraOpts, ctxExtra = {}) {
    const rec = recordingFetch(fakeJira(jiraOpts).respond);
    const plan = await V.preview(input, { fetch: rec.fetch });
    const previewCalls = rec.calls.splice(0);
    const result = await V.run(plan, { fetch: rec.fetch, ...ctxExtra });
    return { plan, result, previewCalls, calls: rec.calls };
}

test('version 비교: 단건 — 화면 createNewVersion 과 같은 POST (이름 · 설명 앞뒤 공백 정리, 날짜)', async () => {
    const dom = { newVersionName: '  M41_251127_정기점검 ', newVersionDesc: ' 정기점검 버전 ', newVersionStart: '2025-11-20', newVersionRelease: '2025-11-27' };
    const h = loadIndex({ dom, responses: fakeJira({ versions: EXISTING }).respond });
    h.signIn();
    await h.ctx.createNewVersion();
    await h.settle();

    const lib = await viaLib({ mode: 'single', name: dom.newVersionName, description: dom.newVersionDesc, startDate: dom.newVersionStart, releaseDate: dom.newVersionRelease }, { versions: EXISTING });
    assert.deepEqual(writesOf(lib.calls), writesOf(h.calls));
    assert.equal(writesOf(lib.calls).length, 1);
    assert.deepEqual(lib.result.ok, [{ item: 'M41_251127_정기점검', key: null }]);
    assert.ok(lib.previewCalls.every(c => c.method === 'GET'));      // BR1.2
});

test('version 비교: 일괄 — 그 달 목요일마다, 이미 있는 것 · 뺀 것은 건너뜀 (화면 generate → create 와 같음)', async () => {
    const dom = { bulkVerMilestone: ' M41 ', bulkVerSuffix: '', bulkVerYear: '2025', bulkVerMonth: '11' };
    const h = loadIndex({ dom, responses: fakeJira({ versions: EXISTING }).respond });
    h.signIn();
    await h.ctx.generateBulkVersionList();
    // 화면에서 한 줄 체크를 푼 것과 같다
    h.run("bulkVersionItems.find(v=>v.name==='M41_251120_정기점검').checked=false");
    // vm 안 배열은 다른 realm 이라 바깥 배열로 옮겨 견준다
    const screenItems = Array.from(h.get('bulkVersionItems'), v => ({ name: v.name, date: v.date, exists: v.exists }));
    await h.ctx.createBulkVersions();
    await h.settle();

    const input = { mode: 'bulk', milestone: dom.bulkVerMilestone, suffix: '', year: 2025, month: 11, skip: ['M41_251120_정기점검'] };
    const lib = await viaLib(input, { versions: EXISTING });
    assert.deepEqual(writesOf(lib.calls), writesOf(h.calls));
    assert.deepEqual(writesOf(lib.calls).map(c => c.body.name), ['M41_251113_정기점검', 'M41_251127_정기점검']);
    // 미리보기 줄 = 화면 목록(뺀 줄 제외), 이미 있는 것은 note
    const shown = screenItems.filter(v => v.name !== 'M41_251120_정기점검');
    assert.deepEqual(lib.plan.items.map(i => i.summary), shown.map(v => v.name));
    assert.deepEqual(lib.plan.items.filter(i => i.note).map(i => i.summary), shown.filter(v => v.exists).map(v => v.name));
    assert.deepEqual(lib.result.skipped, [{ item: 'M41_251106_정기점검', reason: '이미 있는 버전' }]);
});

test('version 비교: 일괄 — 하나가 실패해도 나머지는 계속, 실패 이유는 지라 오류 글', async () => {
    const rules = [{ method: 'POST', when: r => r.body.name === 'M42_251204_점검', status: 400, body: { errors: { name: '이름이 잘못됨' } } }];
    const dom = { bulkVerMilestone: 'M42', bulkVerSuffix: '점검', bulkVerYear: '2025', bulkVerMonth: '12' };
    const h = loadIndex({ dom, responses: fakeJira({ rules }).respond });
    h.signIn();
    await h.ctx.generateBulkVersionList();
    await h.ctx.createBulkVersions();
    await h.settle();

    const lib = await viaLib({ mode: 'bulk', milestone: 'M42', suffix: '점검', year: 2025, month: 12 }, { rules });
    assert.deepEqual(writesOf(lib.calls), writesOf(h.calls));
    assert.deepEqual(lib.result.failed, [{ item: 'M42_251204_점검', reason: 'name: 이름이 잘못됨', status: 400 }]);
    assert.equal(lib.result.ok.length, 3);   // 12/11 · 12/18 · 12/25
    assert.ok(h.alerts.some(a => /M42_251204_점검/.test(a)));
});

test('version 경계: 단건 이름이 이미 있으면 미리보기 blocked · 실행은 보내지 않고 건너뜀', async () => {
    const lib = await viaLib({ mode: 'single', name: 'M41_251106_정기점검' }, { versions: EXISTING });
    assert.equal(lib.plan.blocked, '이미 있는 버전입니다: M41_251106_정기점검');
    assert.deepEqual(lib.plan.request, []);
    assert.deepEqual(writesOf(lib.calls), []);
    assert.deepEqual(lib.result.skipped, [{ item: 'M41_251106_정기점검', reason: '이미 있는 버전' }]);
});

test('version 오류: 빈 이름 · 마일스톤 없음 · 모르는 방식은 사람이 읽을 글로 던지고 지라를 부르지 않는다 (화면도 안 부름)', async () => {
    const h = loadIndex({ dom: { newVersionName: '   ' }, responses: fakeJira().respond });
    h.signIn();
    await h.ctx.createNewVersion();
    assert.deepEqual(h.calls, []);
    assert.ok(h.toasts.some(t => t.msg === '버전 이름을 입력하세요.'));

    const rec = recordingFetch(fakeJira().respond);
    await assert.rejects(V.preview({ mode: 'single', name: '  ' }, { fetch: rec.fetch }), /버전 이름을 입력하세요/);
    await assert.rejects(V.preview({ mode: 'bulk', year: 2025, month: 11 }, { fetch: rec.fetch }), /마일스톤을 입력하세요/);
    await assert.rejects(V.preview({ mode: 'bulk', milestone: 'M1', year: 2025, month: 13 }, { fetch: rec.fetch }), /연도 · 월/);
    await assert.rejects(V.preview({ mode: 'move' }, { fetch: rec.fetch }), /모르는 방식/);
    await assert.rejects(V.run({ op: 'version', input: { mode: 'single', name: '' } }, { fetch: rec.fetch }), /버전 이름/);
    assert.deepEqual(rec.calls, []);
});

test('version BR1.3: 봇이 plan.request 를 바꿔 넣어도 run 은 input 으로 다시 만든다', async () => {
    const rec = recordingFetch(fakeJira({ versions: [] }).respond);
    const plan = await V.preview({ mode: 'single', name: 'M50_정기점검' }, { fetch: rec.fetch });
    plan.request = [{ method: 'DELETE', path: '/rest/api/3/version/1' }, { method: 'POST', path: '/rest/api/3/issue', body: {} }];
    rec.calls.length = 0;
    const result = await V.run(plan, { fetch: rec.fetch });
    assert.deepEqual(rec.calls.map(c => `${c.method} ${c.path}`), ['GET /rest/api/3/project/PM/versions', 'POST /rest/api/3/version']);
    assert.equal(result.ok.length, 1);
});

test('version 경계: 버전 목록을 못 읽으면 확인 못 한 채 보내고(화면과 같음) 그렇다고 적는다 · 모두 뺐으면 blocked', async () => {
    const rules = [{ method: 'GET', status: 500, body: {} }];
    const lib = await viaLib({ mode: 'single', name: 'M60' }, { rules });
    assert.match(lib.plan.items[0].note, /확인하지 못했습니다/);
    assert.equal(lib.result.ok.length, 1);
    assert.match(lib.result.ok[0].note, /확인하지 않고 보냄/);

    const rec = recordingFetch(fakeJira().respond);
    const all = V.bulkVersionNames({ milestone: 'M1', year: 2025, month: 11 }).map(v => v.name);
    const plan = await V.preview({ mode: 'bulk', milestone: 'M1', year: 2025, month: 11, skip: all }, { fetch: rec.fetch });
    assert.equal(plan.blocked, '만들 버전이 없습니다 (모두 뺐습니다).');
});

test('version: getThursdays 는 화면 원본과 같다 (윤년 2월 · 목요일 다섯 번인 달)', () => {
    const h = loadIndex();
    for (const [y, m] of [[2024, 2], [2025, 1], [2025, 7], [2026, 12]]) {
        assert.deepEqual(V.getThursdays(y, m), [...h.ctx.getThursdays(y, m)], `${y}-${m}`);
    }
});
