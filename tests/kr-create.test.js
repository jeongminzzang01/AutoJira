'use strict';
/* Jira 생성 (op: bulk-create) — 기존 티켓에 추가 · 신규 티켓 생성 · 복제 세 탭이 화면 원본
   executeJiraCreate · createCloneTickets 와 같은 요청을 보내는지 (BR2.1). 계층(상위 → 하위 refs),
   필수 칸 빠짐 오류, 하나 실패해도 나머지는 계속. */
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../lib/kr-create.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch, writesOf, withoutScreenRefresh } = require('./fixtures/kr-jira.js');
// 화면은 다 만든 뒤 줄을 다시 그리며 자동완성 목록(컴포넌트 · 레이블 · 그룹)을 읽는다 — 그 읽기만 빼고 견준다
const sameRequests = (lib, h) => assert.deepEqual(lib.calls, withoutScreenRefresh(h.calls));

const clone = x => JSON.parse(JSON.stringify(x));
const parentIssue = (key, typeName, { summary = '[M41] 상품', fv = ['M41_251127_정기점검'], subtask = false } = {}) => ({
    key, fields: { summary, issuetype: { name: typeName, subtask }, fixVersions: fv.map(name => ({ name })) },
});
const COMMON = { comps: ['아트'], labels: ['기획데이터'], watchers: ['acc-w1', 'acc-w2'], groups: ['MAD_PM'] };

async function viaLib(input, jiraOpts, ctxExtra = {}) {
    const rec = recordingFetch(fakeJira(jiraOpts).respond);
    const plan = await C.preview(input, { fetch: rec.fetch });
    const previewCalls = rec.calls.splice(0);
    const result = await C.run(plan, { fetch: rec.fetch, ...ctxExtra });
    return { plan, result, previewCalls, calls: rec.calls };
}

/* ── 기존 티켓에 추가 ── */
function screenExisting({ dom, rows, settings = {}, common = COMMON, jira }) {
    const h = loadIndex({ dom, responses: fakeJira(jira).respond });
    h.signIn();
    h.set('jcActiveTab', 'existing');
    h.set('jcTaskRows', { existing: rows.slice(), new: [], multi: [] });
    h.set('jcRowSettings', clone(Object.fromEntries(Object.entries(settings).map(([oi, s]) => ['existing_' + oi, s]))));
    h.set('jcComps', common.comps.slice()); h.set('jcLabels', common.labels.slice());
    h.set('jcWatchers', common.watchers.slice()); h.set('jcGroupWatchers', common.groups.slice());
    return h;
}
const libRows = (rows, settings) => rows.map((text, oi) => (settings[oi] ? { text, settings: clone(settings[oi]) } : text));

test('bulk-create 비교 (기존 티켓에 추가): 상위가 작업이면 Task → Sub-task, 수정버전 물려받기, 줄 설정 · 공통값, [KEY] 줄은 옮기기', async () => {
    const dom = { jcExistingKey: 'PM-100', jcExistingTitle: { textContent: '[M41] 상품' }, jcExistingChildType: 'Task', jcExistingFixVer: '', jcExistingPriority: 'Medium', jcExistingReporterId: 'rep-1' };
    const rows = ['상품 리소스', '  ', '[PM-55] 옮길 티켓', '[M40] 데이터', '개별 줄'];
    const settings = {
        0: { useCommonDefaults: true, comps: ['UI'], reporter: 'rep-row', reporterName: '보고' },
        4: { useCommonDefaults: false, assignee: 'acc-9', assigneeName: '김', labels: ['개별'], comps: [], watchers: [], groups: ['G1'] },
    };
    const jira = () => ({ issues: { 'PM-100': parentIssue('PM-100', '작업') } });
    const h = screenExisting({ dom, rows, settings, jira: jira() });
    await h.ctx.executeJiraCreate();
    await h.settle();

    const input = { mode: 'existing', parentKey: 'PM-100', parentTitle: '[M41] 상품', childType: 'Task', fixVersion: '', priority: 'Medium', reporterId: 'rep-1', common: COMMON, rows: libRows(rows, settings) };
    const lib = await viaLib(input, jira());
    sameRequests(lib, h);
    const posts = lib.calls.filter(c => c.method === 'POST');
    assert.deepEqual(posts.map(c => [c.body.fields.summary, c.body.fields.issuetype.name]), [
        ['[M41] 상품 리소스', 'Sub-task'], ['[M41] [M40] 데이터', 'Sub-task'], ['[M41] 개별 줄', 'Sub-task'],
    ]);
    assert.deepEqual(posts[0].body.fields.fixVersions, [{ name: 'M41_251127_정기점검' }]);   // 물려받음
    assert.deepEqual(posts[0].body.fields.components, [{ name: 'UI' }]);
    assert.deepEqual(posts[2].body.fields.labels, ['개별']);
    assert.equal(posts[2].body.fields.reporter, undefined);   // 개별값만 줄은 공통 보고자를 안 쓴다
    assert.deepEqual(lib.calls.at(-1), { method: 'PUT', path: '/rest/api/3/issue/PM-55', body: { fields: { parent: { key: 'PM-100' } } } });
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-1001', 'PM-1002', 'PM-1003', 'PM-55']);
    assert.match(lib.result.ok[0].note, /Task 를 Sub-task 로/);
    assert.ok(lib.previewCalls.every(c => c.method === 'GET'));
});

test('bulk-create 비교 (기존 티켓에 추가): 에픽 밑 Sub-task 는 Task 로, 하나 실패 · 옮기기 실패도 나머지는 계속', async () => {
    const dom = { jcExistingKey: 'PM-300', jcExistingTitle: { textContent: '시즌 에픽' }, jcExistingChildType: 'Sub-task', jcExistingFixVer: 'M42_정기', jcExistingPriority: 'High', jcExistingReporterId: '' };
    const rows = ['하나', '둘', '[PM-77] 옮기기', '셋'];
    const rules = [
        { method: 'POST', when: r => r.body.fields.summary === '둘', status: 400, body: { errors: { parent: 'hierarchy invalid' } } },
        { method: 'PUT', path: /PM-77$/, status: 403, body: { errorMessages: ['권한 없음'] } },
    ];
    const jira = () => ({ issues: { 'PM-300': parentIssue('PM-300', '에픽', { fv: [] }) }, rules: rules.map(r => ({ ...r })) });
    const h = screenExisting({ dom, rows, common: { comps: [], labels: [], watchers: [], groups: [] }, jira: jira() });
    await h.ctx.executeJiraCreate();
    await h.settle();
    const lib = await viaLib({ mode: 'existing', parentKey: 'PM-300', parentTitle: '시즌 에픽', childType: 'Sub-task', fixVersion: 'M42_정기', priority: 'High', rows }, jira());
    sameRequests(lib, h);
    assert.ok(lib.calls.filter(c => c.method === 'POST').every(c => c.body.fields.issuetype.name === 'Task'));
    assert.deepEqual(lib.result.failed.map(f => [f.item, f.status, f.row]), [['둘', 400, 1], ['[PM-77] 옮기기', 403, 2]]);   // row = 원래 줄 자리
    assert.equal(lib.result.failed[0].reason, '상위(PM-300)에 Task을(를) 자식으로 둘 수 없습니다. 자식 유형을 변경하세요.');
    assert.match(lib.result.failed[1].reason, /^이동 실패: 권한 없음/);
    assert.deepEqual(lib.result.ok.map(o => o.item), ['하나', '셋']);
});

/* ── 신규 티켓 생성 ── */
test('bulk-create 비교 (신규): 줄마다 유형, 수정버전 [M##] 붙이기, 공통 담당자 · 줄 설명, Sub-task 는 상위 확인(noRetry) 뒤 상위 밑으로', async () => {
    const dom = { jcNewFixVer: 'M41_251127_정기점검', jcNewParentKey: 'PM-200', jcNewPriority: 'High',
        jcNewAssignee: { value: '손정아', dataset: { accountId: 'acc-common' } }, jcNewReporterId: 'rep-1' };
    const texts = ['에픽 하나', '', '태스크 둘', '서브 셋', '[M40] 서브 넷'];
    const types = ['Epic', 'Epic', 'Task', 'Sub-task', 'Sub-task'];
    const settings = { 2: { useCommonDefaults: false, labels: ['L'], description: '설명 있음' }, 3: { assignee: 'acc-3', assigneeName: '셋', watchers: ['acc-x'] } };
    const common = { comps: ['서버'], labels: [], watchers: [], groups: ['NCKR_UI팀'] };
    const jira = () => ({ issues: { 'PM-200': parentIssue('PM-200', 'Task') } });
    const h = loadIndex({ dom, responses: fakeJira(jira()).respond });
    h.signIn();
    h.set('jcActiveTab', 'new');
    h.set('jcTaskRows', { existing: [], new: [], multi: texts.slice() });
    h.set('jcMultiTypes', types.slice());
    h.set('jcRowSettings', clone(Object.fromEntries(Object.entries(settings).map(([oi, s]) => ['multi_' + oi, s]))));
    h.set('jcNewComps', common.comps.slice()); h.set('jcNewLabels', common.labels.slice());
    h.set('jcNewWatchers', common.watchers.slice()); h.set('jcNewGroupWatchers', common.groups.slice());
    await h.ctx.executeJiraCreate();
    await h.settle();

    const input = { mode: 'new', fixVersion: dom.jcNewFixVer, parentKey: 'PM-200', priority: 'High', assigneeId: 'acc-common', assigneeName: '손정아', reporterId: 'rep-1', common,
        rows: texts.map((text, oi) => ({ text, type: types[oi], settings: settings[oi] ? clone(settings[oi]) : undefined })) };
    const lib = await viaLib(input, jira());
    sameRequests(lib, h);
    assert.equal(lib.calls[0].path, '/rest/api/3/issue/PM-200?fields=issuetype,summary');
    const posts = lib.calls.filter(c => c.method === 'POST');
    assert.deepEqual(posts.map(c => c.body.fields.summary), ['[M41] 에픽 하나', '[M41] 태스크 둘', '[M41] 서브 셋', '[M40] 서브 넷']);
    assert.equal(posts[1].body.fields.assignee, undefined);              // 개별값만 + 담당 없음
    assert.equal(posts[1].body.fields.description.content[0].content[0].text, '설명 있음');
    assert.deepEqual(posts[2].body.fields.parent, { key: 'PM-200' });
    assert.deepEqual(posts[0].body.fields.assignee, { accountId: 'acc-common' });
});

/* ── 복제 ── */
test('bulk-create 비교 (복제): 상위 → 딸린 줄 순서, 모든 줄 새 수정버전, 상위 실패면 딸린 줄은 보내지 않고 skipped', async () => {
    const rows = [
        { type: 'Task', summary: '[M42] 시즌패스', assignee: '', assigneeName: '', version: 'old', component: 'UI, 서버', labels: '기획데이터,UI', isParent: true, _srcKey: 'PM-1' },
        { type: 'Sub-task', summary: '[M42] 시즌패스 - 데이터', assignee: 'acc-1', assigneeName: '갑', version: 'old', component: '', labels: '', isParent: false, _parentSrcKey: 'PM-1' },
        { type: 'Task', summary: '[M42] 이벤트', assignee: 'acc-2', assigneeName: '을', version: '', component: '', labels: 'UI', isParent: true, _srcKey: 'PM-2' },
        { type: 'Sub-task', summary: '[M42] 이벤트 - 리소스', assignee: '', assigneeName: '', version: '', component: '', labels: '', isParent: false, _parentSrcKey: 'PM-2' },
        { type: 'Sub-task', summary: '[M42] 시즌패스 - 새 작업', assignee: '', assigneeName: '', version: 'old', component: '', labels: '아트', isParent: false, _parentSrcKey: 'PM-1' },
        { type: 'Sub-task', summary: '[M42] 상위 없는 줄', assignee: '', assigneeName: '', version: '', component: '', labels: '', isParent: false, _parentSrcKey: 'PM-9' },
    ];
    const rules = [{ method: 'POST', when: r => r.body.fields.summary === '[M42] 이벤트', status: 400, body: { errors: { assignee: '담당자 없음' } } }];
    const jira = () => ({ rules: rules.map(r => ({ ...r })) });
    const h = loadIndex({ dom: { cloneNewVersion: ' M43_정기 ' }, responses: fakeJira(jira()).respond });
    h.signIn();
    h.set('cloneEditRows', clone(rows));
    await h.ctx.createCloneTickets();
    await h.settle();

    const lib = await viaLib({ mode: 'clone', newVersion: ' M43_정기 ', rows: clone(rows) }, jira());
    sameRequests(lib, h);
    assert.ok(writesOf(lib.calls).filter(c => c.method === 'POST').every(c => c.body.fields.fixVersions[0].name === 'M43_정기'));
    assert.deepEqual(lib.calls.find(c => c.body && c.body.fields.summary === '[M42] 시즌패스').body.fields.components, [{ name: 'UI' }, { name: '서버' }]);
    assert.deepEqual(lib.result.ok.map(o => o.item), ['[M42] 시즌패스', '[M42] 시즌패스 - 데이터', '[M42] 시즌패스 - 새 작업']);
    assert.deepEqual(lib.result.skipped, [
        { item: '[M42] 이벤트 - 리소스', reason: '상위([M42] 이벤트) 생성 실패로 만들지 않음' },
        { item: '[M42] 상위 없는 줄', reason: '딸린 상위 줄이 없어 만들지 않음' },
    ]);
    assert.equal(lib.result.failed[0].reason, 'assignee: 담당자 없음');
    assert.deepEqual(lib.previewCalls, []);   // 복제 미리보기는 지라를 안 부른다
});

/* ── 오류 · 경계 ── */
test('bulk-create 오류: 필수 칸 빠짐은 화면 문구로 던지고 지라를 부르지 않는다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const bad = [
        [{ mode: 'existing', rows: ['a'] }, /상위 티켓을 선택하세요/],
        [{ mode: 'existing', parentKey: 'PM-1', rows: ['  '] }, /추가할 태스크/],
        [{ mode: 'new', rows: [{ text: 'a', type: 'Epic' }] }, /수정버전을 선택하세요/],
        [{ mode: 'new', fixVersion: 'M1', rows: [] }, /생성할 티켓을 추가하세요/],
        [{ mode: 'new', fixVersion: 'M1', assigneeName: '손', rows: [{ text: 'a' }] }, /공통 담당자 '손' 를 목록에서/],
        [{ mode: 'new', fixVersion: 'M1', rows: [{ text: 'a', type: 'Sub-task' }] }, /하위 작업 1건에 상위 티켓이 없습니다/],
        [{ mode: 'new', fixVersion: 'M1', rows: [{ text: 'a', type: 'Task', settings: { assigneeName: '이름만' } }] }, /1번 줄의 담당자\/보고자가 이름만/],
        [{ mode: 'clone', rows: [{ isParent: true, summary: 'x', type: 'Task' }] }, /새 수정버전을 선택하세요/],
        [{ mode: 'clone', newVersion: 'M1', rows: [] }, /복제할 줄이 없습니다/],
        [{ mode: 'csv' }, /모르는 탭/],
    ];
    for (const [input, re] of bad) await assert.rejects(C.preview(input, { fetch: rec.fetch }), re);
    assert.deepEqual(rec.calls, []);
    // 화면도 같은 경우에 지라에 쓰지 않는다
    const h = loadIndex({ dom: { jcNewFixVer: '' }, responses: fakeJira().respond });
    h.signIn();
    h.set('jcActiveTab', 'new');
    h.set('jcTaskRows', { existing: [], new: [], multi: ['a'] });
    await h.ctx.executeJiraCreate();
    assert.deepEqual(h.calls, []);
    assert.ok(h.toasts.some(t => /수정버전을 선택하세요/.test(t.msg)));
});

test('bulk-create 경계: 상위가 하위 작업이면 만들지 않는다 — 미리보기 blocked · 실행 aborted (화면도 POST 없음)', async () => {
    const jira = () => ({ issues: { 'PM-9': parentIssue('PM-9', '하위 작업', { subtask: true }) } });
    const ex = await viaLib({ mode: 'existing', parentKey: 'PM-9', childType: 'Sub-task', priority: 'Medium', rows: ['a'] }, jira());
    assert.equal(ex.plan.blocked, 'Sub-task 아래에는 하위 항목을 생성할 수 없습니다.');
    assert.equal(ex.result.aborted.reason, 'Sub-task 아래에는 하위 항목을 생성할 수 없습니다.');
    assert.deepEqual(writesOf(ex.calls), []);
    const nw = await viaLib({ mode: 'new', fixVersion: 'M1', parentKey: 'PM-9', priority: 'Medium', rows: [{ text: 'a', type: 'Sub-task' }] }, jira());
    assert.match(nw.plan.blocked, /하위 작업이라 그 밑에 또 하위 작업을/);
    assert.match(nw.result.aborted.reason, /하위 작업이라/);
    assert.deepEqual(writesOf(nw.calls), []);
    const h = screenExisting({ dom: { jcExistingKey: 'PM-9', jcExistingChildType: 'Sub-task', jcExistingPriority: 'Medium' }, rows: ['a'], jira: jira() });
    await h.ctx.executeJiraCreate();
    assert.deepEqual(writesOf(h.calls), []);
    // 상위를 못 찾으면(신규 탭) 막는다
    const gone = await viaLib({ mode: 'new', fixVersion: 'M1', parentKey: 'PM-404', priority: 'Medium', rows: [{ text: 'a', type: 'Sub-task' }] }, {});
    assert.equal(gone.plan.blocked, '상위 티켓 PM-404 을(를) 찾지 못했습니다.');
});

test('bulk-create: 취소하면 남은 줄은 보내지 않는다 · 봇이 plan.request 를 바꿔도 input 으로 다시 만든다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const plan = await C.preview({ mode: 'new', fixVersion: 'M1', priority: 'Low', rows: [{ text: 'a', type: 'Task' }, { text: 'b', type: 'Task' }, { text: 'c', type: 'Task' }] }, { fetch: rec.fetch });
    plan.request = [{ method: 'PUT', path: '/rest/api/3/issue/PM-1', body: { fields: { summary: 'x' } } }];
    let n = 0;
    const res = await C.run(plan, { fetch: rec.fetch, shouldCancel: () => n++ >= 1 });
    // a 만 보냈다 (레이블 · 와쳐가 없으니 뒤따르는 PUT 도 없다)
    assert.deepEqual(rec.calls.map(c => `${c.method} ${c.path}`), ['POST /rest/api/3/issue']);
    assert.ok(!rec.calls.some(c => c.path === '/rest/api/3/issue/PM-1'));
    assert.equal(res.ok.length, 1);
    assert.deepEqual(res.cancelled, { done: 1, remaining: 2 });
});

test('bulk-create: parseTaskLines · buildFullTitle · applyMilestonePrefix 는 화면 원본과 같다', () => {
    const rows = ['  [M40] 데이터', '', '[PM-12]', '[PM-13] 이름 있음', 'UI', '[pm-1] 소문자'];
    const h = loadIndex({ dom: { jcExistingTitle: { textContent: '[M41] 상위' }, jcNewFixVer: 'm42_정기' } });
    h.set('jcTaskRows', { existing: rows.slice(), new: [], multi: [] });
    assert.deepEqual(C.parseTaskLines(rows, '[M41] 상위'), clone(h.ctx.parseTaskLines('existing')));
    for (const [p, c] of [['[M41] a', 'b'], ['[m41] a', 'b'], ['a', '[PM-1] b'], ['x', '']]) assert.equal(C.buildFullTitle(p, c), h.ctx.buildFullTitle(p, c));
    for (const t of ['제목', '[M40] 제목', '[m40] 제목', '  ']) assert.equal(C.applyMilestonePrefix(t, 'm42_정기'), h.ctx.applyMilestonePrefix(t));
    assert.equal(C.applyMilestonePrefix('제목', ''), '제목');
    assert.deepEqual(C.correctChild('', 'Task'), { childType: 'Task', note: null });
    assert.deepEqual(C.correctChild('Story', 'Sub-task'), { childType: 'Sub-task', note: null });
});
