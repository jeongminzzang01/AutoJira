'use strict';
/* 서브태스크 이동 · 변환 겉 함수 (op: subtask-move · subtask-undo) — lib/subtask-move.js 에 더한
   preview/run · undoPreview/undoRun 이 화면(smOpenConfirm → smRunConfirmed · smOpenUndo)이 기존 함수로 보내던
   요청과 같은지, report → Result(403 → aborted), 없는 기록 id 오류. */
const test = require('node:test');
const assert = require('node:assert/strict');
const SM = require('../lib/subtask-move.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch, writesOf } = require('./fixtures/kr-jira.js');

const clone = x => JSON.parse(JSON.stringify(x));
const sub = (key, summary, parent) => ({ key, fields: { summary, parent: { key: parent }, project: { key: 'PM', id: '100' }, issuetype: { subtask: true, name: '하위 작업', id: '10003' } } });
const task = (key, summary, parent) => ({ key, fields: { summary, ...(parent ? { parent: { key: parent } } : {}), project: { key: 'PM', id: '100' }, issuetype: { subtask: false, name: '작업', id: '10001', hierarchyLevel: 0 }, subtasks: [] } });
const issuesMove = () => ({ 'PM-11': sub('PM-11', '사운드 A', 'PM-10'), 'PM-12': sub('PM-12', '사운드 B', 'PM-10'), 'PM-13': sub('PM-13', '이미 거기', 'PM-900'), 'PM-900': task('PM-900', '새 부모') });

// 화면: 직접 고른 줄(manual) → [확인] → [실행]
async function viaScreen({ mode, keys, jira }) {
    const saved = [];
    const h = loadIndex({ dom: { smTargetKey: 'PM-900', smKeyword: '', smSourceKey: '' }, responses: fakeJira({ ...jira, api: req => { if (req.method === 'POST') saved.push(clone(req.body)); return { status: 200, body: { ok: true } }; } }).respond });
    h.signIn();
    h.set('_smMode', mode);
    h.set('_smRows', keys.map(k => ({ issue: clone(jira.issues[k]), manual: true, checked: true })));
    await h.ctx.smOpenConfirm();
    await h.ctx.smRunConfirmed();
    await h.settle();
    return { h, saved };
}
async function viaLib(input, jira, ctxExtra = {}) {
    const saved = [];
    const rec = recordingFetch(fakeJira(jira).respond);
    const ctx = { fetch: rec.fetch, saveLog: async e => { saved.push(clone(e)); }, sleep: async () => {}, ...ctxExtra };
    const plan = await SM.preview(input, ctx);
    const previewCalls = rec.calls.splice(0);
    const result = await SM.run(plan, ctx);
    return { plan, result, previewCalls, calls: rec.calls, saved };
}
const stripLog = e => ({ ...e, id: '-', ts: '-' });

test('subtask-move 비교: 이동 — 겉 run 이 화면(기존 executeMove)과 같은 요청 · 같은 이동 기록', async () => {
    // 화면은 이미 새 부모 아래인 줄(PM-13)을 고를 수 없게 막는다 — lib 에는 화면이 고를 수 있는 줄만 준다
    const s = await viaScreen({ mode: 'move', keys: ['PM-11', 'PM-12', 'PM-13'], jira: { issues: issuesMove() } });
    const lib = await viaLib({ mode: 'move', keys: ['PM-11', 'PM-12'], targetParentKey: 'PM-900' }, { issues: issuesMove() });
    assert.deepEqual(lib.calls, s.h.calls);                      // 다시 만든 미리보기 읽기 + PUT · 확인 GET
    assert.deepEqual(writesOf(lib.calls).map(c => c.path), ['/rest/api/3/issue/PM-11', '/rest/api/3/issue/PM-12']);
    assert.deepEqual(lib.saved.map(stripLog), s.saved.map(stripLog));
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-11', 'PM-12']);
    assert.match(lib.result.undo.logId, /^move-/);
    assert.ok(lib.previewCalls.every(c => c.method === 'GET'));
    assert.deepEqual(lib.plan.request.map(r => r.method), ['PUT', 'PUT']);
});

test('subtask-move 비교: 변환 — 벌크 이동 · 진행 조회 · 확인 GET 이 화면(기존 executeConvert)과 같다', async () => {
    const issues = () => ({ 'PM-21': task('PM-21', '태스크 1', 'PM-5'), 'PM-22': task('PM-22', '태스크 2', 'PM-5'), 'PM-900': task('PM-900', '새 부모') });
    const rules = () => [
        { method: 'GET', path: /issuetype\/project/, status: 200, body: [{ id: '10001', name: '작업', subtask: false }, { id: '10003', name: '하위 작업', subtask: true }] },
        { method: 'POST', path: /bulk\/issues\/move$/, status: 201, body: { taskId: 't-1' } },
        { method: 'GET', path: /bulk\/queue\/t-1$/, status: 200, body: { status: 'COMPLETE' } },
        { method: 'GET', path: /fields=parent,issuetype$/, status: 200, body: { fields: { issuetype: { subtask: true, id: '10003' }, parent: { key: 'PM-900' } } } },
    ];
    const keys = ['PM-21', 'PM-22'];
    const s = await viaScreen({ mode: 'convert', keys, jira: { issues: issues(), rules: rules() } });
    const lib = await viaLib({ mode: 'convert', keys, targetParentKey: 'PM-900' }, { issues: issues(), rules: rules() });
    assert.deepEqual(lib.calls, s.h.calls);
    assert.deepEqual(writesOf(lib.calls)[0].body.targetToSourcesMapping, { 'PM,10003,PM-900': { inferFieldDefaults: true, inferStatusDefaults: true, inferSubtaskTypeDefault: true, issueIdsOrKeys: keys } });
    assert.deepEqual(lib.plan.request[0].body, writesOf(lib.calls)[0].body);   // 미리보기에 보인 요청 = 실제 요청
    assert.deepEqual(lib.result.ok.map(o => o.key), keys);
    assert.deepEqual(lib.saved.map(stripLog), s.saved.map(stripLog));
});

test('subtask-move 오류: 403 이면 화면처럼 나머지는 손대지 않고 Result.aborted (status 403)', async () => {
    const rules = () => [{ method: 'PUT', path: /PM-11$/, status: 403, body: { errorMessages: ['권한 없음'] } }];
    const keys = ['PM-11', 'PM-12'];
    const s = await viaScreen({ mode: 'move', keys, jira: { issues: issuesMove(), rules: rules() } });
    const lib = await viaLib({ mode: 'move', keys, targetParentKey: 'PM-900' }, { issues: issuesMove(), rules: rules() });
    assert.deepEqual(lib.calls, s.h.calls);
    assert.equal(writesOf(lib.calls).length, 1);
    assert.equal(lib.result.aborted.status, 403);
    assert.match(lib.result.aborted.reason, /권한 부족\(403\).*PM-12/);
    assert.deepEqual(lib.result.failed.map(f => [f.item, f.status]), [['PM-11', 403]]);
    assert.deepEqual(lib.result.ok, []);
});

test('subtask-undo 비교: 기록 id 로 되돌리기 — 화면(smOpenUndo → undoMove)과 같은 요청, 원래 부모 없는 줄은 건너뜀', async () => {
    // 먼저 옮겨 기록을 만든다
    const moved = await viaLib({ mode: 'move', keys: ['PM-11', 'PM-12'], targetParentKey: 'PM-900' }, { issues: issuesMove() });
    const entry = clone(moved.saved.at(-1));
    entry.items.push({ key: 'PM-14', summary: '원래 부모 없음', fromParent: '', toParent: 'PM-900', status: 'moved' });
    const afterMove = () => { const i = issuesMove(); i['PM-11'].fields.parent = { key: 'PM-900' }; i['PM-12'].fields.parent = { key: 'PM-900' }; return i; };

    const savedScreen = [];
    const h = loadIndex({ responses: fakeJira({ issues: afterMove(), api: req => {
        if (req.method === 'GET') return { status: 200, body: [clone(entry)] };
        savedScreen.push(clone(req.body)); return { status: 200, body: { ok: true } };
    } }).respond });
    h.signIn();
    await h.ctx.smOpenUndo();
    await h.ctx.smRunConfirmed();
    await h.settle();

    const rec = recordingFetch(fakeJira({ issues: afterMove() }).respond);
    const savedLib = [];
    const ctx = { fetch: rec.fetch, readLog: async id => (id === entry.id ? clone(entry) : null), saveLog: async e => { savedLib.push(clone(e)); } };
    const plan = await SM.undoPreview({ logId: entry.id }, ctx);
    assert.deepEqual(rec.calls, []);                          // 미리보기는 기록만 읽는다
    assert.equal(plan.items.find(i => i.key === 'PM-14').note, '원래 부모 정보가 없어 건너뜀');
    const result = await SM.undoRun(plan, ctx);
    assert.deepEqual(rec.calls, h.calls);
    assert.deepEqual(writesOf(rec.calls).map(c => [c.path, c.body.fields.parent.key]), [['/rest/api/3/issue/PM-11', 'PM-10'], ['/rest/api/3/issue/PM-12', 'PM-10']]);
    assert.deepEqual(result.ok.map(o => o.key), ['PM-11', 'PM-12']);
    assert.deepEqual(result.skipped, [{ item: 'PM-14', reason: '원래 부모 정보 없음' }]);
    assert.deepEqual(savedLib.map(stripLog), savedScreen.map(stripLog));
    assert.equal(result.undo.logId, entry.id);
});

test('subtask 오류: 없는 기록 id · 잘못된 id · readLog 없음 · 입력 빠짐은 사람이 읽을 글로 던진다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const ctx = { fetch: rec.fetch, readLog: async () => null };
    await assert.rejects(SM.undoPreview({ logId: 'move-2026-11-25T00-00-00-000Z' }, ctx), /되돌릴 이동 기록이 없습니다/);
    await assert.rejects(SM.undoPreview({ logId: '../config' }, ctx), /id 가 잘못됐습니다/);
    await assert.rejects(SM.undoPreview({ logId: 'move-1' }, { fetch: rec.fetch }), /ctx\.readLog/);
    await assert.rejects(SM.undoRun({ op: 'subtask-undo', input: { logId: 'move-x' } }, ctx), /되돌릴 이동 기록이 없습니다/);
    await assert.rejects(SM.preview({ mode: 'move', keys: ['PM-1'] }, ctx), /새 부모/);
    await assert.rejects(SM.preview({ mode: 'move', targetParentKey: 'PM-9' }, ctx), /keys\) 또는 기준/);
    await assert.rejects(SM.preview({ mode: 'jump', keys: ['PM-1'], targetParentKey: 'PM-9' }, ctx), /모르는 방식/);
    await assert.rejects(SM.run({ op: 'subtask-undo', input: {} }, ctx), /다른 작업/);
    assert.deepEqual(rec.calls, []);
});

test('subtask-move 경계: 이동 기록을 못 남기면 아무것도 안 바꾼다 · 모두 이미 새 부모 아래면 blocked · 취소는 PUT 직전에', async () => {
    const failLog = await viaLib({ mode: 'move', keys: ['PM-11'], targetParentKey: 'PM-900' }, { issues: issuesMove() },
        { saveLog: async () => { throw new Error('이동 로그 저장 실패 (HTTP 500)'); } });
    assert.match(failLog.result.aborted.reason, /기록을 남기지 못해 아무것도 바꾸지 않았습니다/);
    assert.deepEqual(writesOf(failLog.calls), []);

    const none = await viaLib({ mode: 'move', keys: ['PM-13'], targetParentKey: 'PM-900' }, { issues: issuesMove() });
    assert.equal(none.plan.blocked, '이동할 항목이 없습니다.');
    assert.deepEqual(none.result.ok, []);
    assert.deepEqual(none.result.skipped, [{ item: 'PM-13', reason: '이미 새 부모 아래' }]);
    assert.equal(none.result.undo, null);

    let n = 0;
    const progress = [];
    const cancel = await viaLib({ mode: 'move', keys: ['PM-11', 'PM-12'], targetParentKey: 'PM-900' }, { issues: issuesMove() },
        { shouldCancel: () => n++ >= 1, onProgress: p => progress.push(p.status) });
    assert.deepEqual(writesOf(cancel.calls).map(c => c.path), ['/rest/api/3/issue/PM-11']);
    assert.deepEqual(cancel.result.cancelled, { done: 1, remaining: 1 });
    assert.deepEqual(cancel.result.failed, []);
    assert.deepEqual(progress, ['moved', 'failed']);
});

/* ── U11 (2026-11-25): saveLog 필수 · 403 은 상태 값으로 · 허용 밖 멈춤 · 401 (BR6.2 · BR2.1) ── */

test('subtask-move 겉: ctx.saveLog 가 없으면 run 은 지라를 부르지 않고 던진다 (되돌리기 기록 없는 이동 막기)', async () => {
    const rec = recordingFetch(fakeJira({ issues: issuesMove() }).respond);
    const plan = await SM.preview({ mode: 'move', keys: ['PM-11'], targetParentKey: 'PM-900' }, { fetch: rec.fetch });
    rec.calls.length = 0;
    await assert.rejects(SM.run(plan, { fetch: rec.fetch }), /ctx\.saveLog/);
    await assert.rejects(SM.run(plan, { fetch: rec.fetch, saveLog: '파일' }), /되돌리기 기록 없이/);
    assert.deepEqual(rec.calls, []);
});

test('subtask-move 겉: 키 PM-4031 의 400 은 403 이 아니다 — 남은 줄은 계속, 실패 status 는 응답 값', async () => {
    const issues = () => ({ ...issuesMove(), 'PM-4031': sub('PM-4031', '사운드 C', 'PM-10') });
    const rules = () => [{ method: 'PUT', path: /PM-4031$/, status: 400, body: { errorMessages: ['잘못된 값'] } }];
    const lib = await viaLib({ mode: 'move', keys: ['PM-4031', 'PM-12'], targetParentKey: 'PM-900' }, { issues: issues(), rules: rules() });
    assert.equal(lib.result.aborted, undefined);
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-12']);
    assert.deepEqual(lib.result.failed.map(f => [f.item, f.status]), [['PM-4031', 400]]);
    assert.match(lib.result.failed[0].reason, /PM-4031 이동: HTTP 400/);
    assert.equal(lib.result.writesOk, 1);
});

test('subtask-move 겉: 허용 밖 요청이 나오면 그 줄은 보내지 않고 남은 줄도 멈춘다 (Result.aborted)', async () => {
    // 지라가 돌려준 키가 이상하면(경로가 섞임) 그 줄의 PUT 은 허용 표 밖이다
    const issues = () => ({ ...issuesMove(), 'PM-12': { ...sub('PM-12', '사운드 B', 'PM-10'), key: 'PM-12/x' }, 'PM-14': sub('PM-14', '사운드 D', 'PM-10') });
    const lib = await viaLib({ mode: 'move', keys: ['PM-11', 'PM-12', 'PM-14'], targetParentKey: 'PM-900' }, { issues: issues() });
    assert.deepEqual(writesOf(lib.calls).map(c => c.path), ['/rest/api/3/issue/PM-11']);
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-11']);
    assert.match(lib.result.aborted.reason, /허용 밖 요청.*PM-14/);
    assert.equal(lib.result.aborted.status, 0);
    assert.deepEqual(lib.saved.at(-1).items.map(i => i.status), ['moved', 'failed', 'aborted']);
});

test('subtask-move 겉: 토큰 거절(401)이면 Result.aborted 401 · 성공 0건', async () => {
    const rules = () => [{ method: 'PUT', status: 401, body: {} }];
    const lib = await viaLib({ mode: 'move', keys: ['PM-11', 'PM-12'], targetParentKey: 'PM-900' }, { issues: issuesMove(), rules: rules() });
    assert.deepEqual(lib.result.aborted, { reason: '지라 토큰 거절', status: 401 });
    assert.deepEqual(lib.result.ok, []);
    assert.equal(lib.result.writesOk, 0);
    assert.ok(lib.result.failed.every(f => f.status === 401));
});

test('subtask-move: 기존 함수 · 내보냄은 그대로 있고 겉만 더했다', () => {
    for (const name of ['buildPreview', 'executeMove', 'undoMove', 'buildConvertPreview', 'executeConvert', 'undoConvert', 'listCandidates', 'PERMISSION_HINT']) {
        assert.ok(name in SM, name);
    }
    for (const name of ['preview', 'run', 'undoPreview', 'undoRun', 'reportToResult']) assert.equal(typeof SM[name], 'function', name);
    // 화면처럼 이 파일만 실려도(jira-fetch · kr-run 없이) 뜨고, 겉을 부를 때만 필요하다
    const h = loadIndex();
    assert.equal(typeof h.ctx.AutoJiraSubtaskMove.executeMove, 'function');
});
