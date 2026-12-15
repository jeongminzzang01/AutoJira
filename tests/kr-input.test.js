'use strict';
/* 봇 입력 채우기 (lib/kr-input.js, U11 BR4.1 · BR4.2 · BR5.2 · BR6.1).
   프리셋 합치기는 화면 원본 applyPreset(index.html)을 harness 로 돌려 나온 줄 · 줄 설정 · 공통 칸과 견주고,
   그 뒤 [생성] 까지 이어 지라로 가는 요청이 같은지도 본다. 지라는 가짜(fakeJira)다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const KI = require('../lib/kr-input.js');
const C = require('../lib/kr-create.js');
const M = require('../lib/kr-maint.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch, withoutScreenRefresh } = require('./fixtures/kr-jira.js');

const clone = x => JSON.parse(JSON.stringify(x));
// 실제 config.json 의 프리셋 꼴 그대로 (이름 · 사람 id 는 시험용)
const PRESET = () => ({
    name: '신규 클래스 - 외형 제작', issueType: 'Task',
    assignee: 'acc-own', assigneeName: '김담당', reporter: 'acc-rep', reporterName: '김보고(MN)',
    component: ['아트', 'UI'], labels: ['아트'], watcher: ['acc-w1', 'acc-w0'], watcherNames: { 'acc-w1': '박와쳐' },
    watcherGroup: ['MAD_PM'],
    subtasks: [{ name: '원화 + 모델링', assignee: 'acc-s1', assigneeName: '갑' }, '애니메이션', { name: '기존 줄' }],
    updatedAt: 1000,
});
const CONFIG = () => ({ jiraPresets: [PRESET(), { name: '빈 프리셋', updatedAt: 1 }] });
const parentIssue = (key, typeName, summary = '[M41] 상품') => ({ key, fields: { summary, issuetype: { name: typeName, subtask: false }, fixVersions: [{ name: 'M41_251127_정기점검' }] } });
const isInputError = re => e => e instanceof KI.InputError && e.status === 400 && (!re || re.test(e.message));

/* ── bulk-create 프리셋 (화면 applyPreset 과 같게) ── */

test('kr-input 프리셋 (기존 티켓에 추가): 화면 applyPreset 과 같은 줄 · 줄 설정 · 공통 칸 · 보고자', async () => {
    const h = loadIndex({ dom: { jcExistingPreset: '0' } });
    h.set('presets', [PRESET()]);
    h.set('jcTaskRows', { existing: ['기존 줄', '따로'], new: [], multi: [] });
    h.set('jcComps', ['UI']); h.set('jcLabels', []); h.set('jcWatchers', ['acc-w0']); h.set('jcGroupWatchers', []);
    h.ctx.applyPreset('existing');
    await h.settle();

    const { input, blocked } = await KI.resolve('bulk-create', {
        mode: 'existing', parentKey: 'pm-100', preset: PRESET().name, rows: ['기존 줄', '따로'], comps: ['UI'], watchers: ['acc-w0'],
    }, { config: CONFIG() });
    assert.equal(blocked, null);
    const screenRows = clone(h.get('jcTaskRows')).existing;
    assert.deepEqual(input.rows.map(r => (typeof r === 'string' ? r : r.text)), screenRows);   // '기존 줄' 은 다시 안 더함
    const settings = clone(h.get('jcRowSettings'));
    input.rows.forEach((r, i) => assert.deepEqual(typeof r === 'string' ? undefined : r.settings, settings['existing_' + i], `줄 ${i}`));
    assert.deepEqual(input.common, { comps: clone(h.get('jcComps')), labels: clone(h.get('jcLabels')), watchers: clone(h.get('jcWatchers')), groups: clone(h.get('jcGroupWatchers')) });
    assert.equal(input.reporterId, h.el('jcExistingReporterId').value);
    assert.equal(input.parentKey, 'PM-100');
    assert.equal(input.priority, 'Medium');
});

test('kr-input 프리셋 (신규): 화면처럼 담당자 · 보고자 · 유형(Task, Mixed 면 Epic)을 채운다', async () => {
    for (const issueType of ['Task', 'Mixed']) {
        const preset = { ...PRESET(), issueType };
        const h = loadIndex({ dom: { jcNewPreset: '0' } });
        h.set('presets', [preset]);
        h.set('jcTaskRows', { existing: [], new: [], multi: ['에픽 하나'] });
        h.set('jcMultiTypes', ['Epic']);
        h.ctx.applyPreset('new');
        await h.settle();
        const { input } = await KI.resolve('bulk-create', {
            mode: 'new', fixVersion: 'M41_251127_정기점검', preset: preset.name, rows: [{ text: '에픽 하나', type: 'Epic' }],
        }, { config: { jiraPresets: [preset] } });
        assert.deepEqual(input.rows.map(r => r.text), clone(h.get('jcTaskRows')).multi, issueType);
        assert.deepEqual(input.rows.map(r => r.type), clone(h.get('jcMultiTypes')), issueType);
        const settings = clone(h.get('jcRowSettings'));
        input.rows.slice(1).forEach((r, i) => assert.deepEqual(r.settings, settings['multi_' + (i + 1)]));
        assert.equal(input.assigneeName, h.el('jcNewAssignee').value);
        assert.equal(input.assigneeId, h.el('jcNewAssignee').dataset.accountId);
        assert.equal(input.reporterId, h.el('jcNewReporterId').value);
        assert.deepEqual(input.common.comps, clone(h.get('jcNewComps')));
        assert.deepEqual(input.common.groups, clone(h.get('jcNewGroupWatchers')));
    }
});

test('kr-input 프리셋 → 생성 요청: 화면 [프리셋 적용] → [생성] 과 봇 채우기 → lib 미리보기 · 실행이 지라에 같은 요청', async () => {
    const dom = { jcExistingPreset: '0', jcExistingKey: 'PM-100', jcExistingTitle: { textContent: '[M41] 상품' }, jcExistingChildType: 'Sub-task',
        jcExistingFixVer: '', jcExistingPriority: 'Medium', jcExistingReporterId: '' };
    const jira = () => ({ issues: { 'PM-100': parentIssue('PM-100', '작업') } });
    const h = loadIndex({ dom, responses: fakeJira(jira()).respond });
    h.signIn();
    h.set('presets', [PRESET()]);
    h.set('jcActiveTab', 'existing');
    h.set('jcTaskRows', { existing: ['따로'], new: [], multi: [] });
    h.set('jcComps', []); h.set('jcLabels', []); h.set('jcWatchers', []); h.set('jcGroupWatchers', []);
    h.ctx.applyPreset('existing');
    await h.ctx.executeJiraCreate();
    await h.settle();

    const { input } = await KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-100', preset: PRESET().name, rows: ['따로'] }, { config: CONFIG() });
    const rec = recordingFetch(fakeJira(jira()).respond);
    const plan = await C.preview(input, { fetch: rec.fetch });
    rec.calls.length = 0;
    await C.run(plan, { fetch: rec.fetch });
    assert.deepEqual(rec.calls, withoutScreenRefresh(h.calls));
    assert.equal(rec.calls.filter(c => c.method === 'POST').length, 4);   // 따로 + 프리셋 하위 3
});

test('kr-input 프리셋 오류: 없는 프리셋 · 복제에 프리셋 · 모르는 mode 는 400, 줄 꼴이 틀려도 400', async () => {
    const config = CONFIG();
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', preset: '없는 것', rows: ['a'] }, { config }), isInputError(/없는 프리셋/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', preset: 'x', rows: ['a'] }, {}), isInputError(/없는 프리셋/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'clone', preset: '빈 프리셋', newVersion: 'v', rows: [] }, { config }), isInputError(/복제/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'csv' }, { config }), isInputError(/mode 는/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', rows: [3] }, { config }), isInputError(/줄은 글자/));
    await assert.rejects(KI.resolve('bulk-create', null, { config }), isInputError(/input 이 비었/));
    await assert.rejects(KI.resolve('delete-all', {}, {}), isInputError(/모르는 작업/));
});

/* ── bulk-create 거르기 (BR6.1) · 한도 (BR4.2) ── */

test('kr-input 거르기: 신규 줄 유형이 없거나 틀리면 400 (lib 는 비면 Epic 으로 만든다 — 봇은 막는다), 공통 type 은 줄에 채운다', async () => {
    const base = { mode: 'new', fixVersion: 'M41_x' };
    await assert.rejects(KI.resolve('bulk-create', { ...base, rows: ['유형 없음'] }, {}), isInputError(/1번 줄 유형이 없거나 틀립니다/));
    await assert.rejects(KI.resolve('bulk-create', { ...base, rows: [{ text: 'a', type: 'Epic' }, { text: 'b', type: 'Story' }] }, {}), isInputError(/2번 줄 유형.*Story/));
    const ok = await KI.resolve('bulk-create', { ...base, type: 'Task', rows: ['a', 'b'] }, {});
    assert.deepEqual(ok.input.rows, [{ text: 'a', type: 'Task' }, { text: 'b', type: 'Task' }]);
    assert.equal(ok.input.projectKey, 'PM');
});

test('kr-input 거르기: 나쁜 projectKey · 상위 키 · 너무 긴 이름 · 줄 50개 넘음(프리셋 하위 포함)은 400', async () => {
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', projectKey: 'pm/../x', parentKey: 'PM-1', rows: ['a'] }, {}), isInputError(/프로젝트 키/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1/x', rows: ['a'] }, {}), isInputError(/상위 티켓 키 모양/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', rows: ['a'] }, {}), isInputError(/상위 티켓 키/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'new', fixVersion: 'v'.repeat(101), rows: [{ text: 'a', type: 'Epic' }] }, {}), isInputError(/100자까지/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', rows: ['가'.repeat(256)] }, {}), isInputError(/제목이 너무 깁니다/));
    const rows48 = Array.from({ length: 48 }, (_, i) => `줄 ${i}`);
    await assert.rejects(KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', preset: PRESET().name, rows: rows48 }, { config: CONFIG() }), isInputError(/51개입니다\(프리셋 하위 포함\)/));
    const fifty = await KI.resolve('bulk-create', { mode: 'existing', parentKey: 'PM-1', rows: Array.from({ length: 50 }, (_, i) => `줄 ${i}`) }, {});
    assert.equal(fifty.input.rows.length, 50);
    const cloneRows = Array.from({ length: 51 }, (_, i) => ({ isParent: true, srcKey: 'PM-' + i, type: 'Task', summary: 's' }));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'clone', newVersion: 'v', rows: cloneRows }, {}), isInputError(/50줄까지/));
    await assert.rejects(KI.resolve('bulk-create', { mode: 'clone', newVersion: 'v', rows: [null] }, {}), isInputError(/복제 줄이 비었/));
});

/* ── bulk-edit ── */

test('kr-input bulk-edit: 봇 칸 → lib 칸(used* · 모드), 키는 대문자 · 겹침 제거 — lib normalizeInput 을 통과한다', async () => {
    const { input } = await KI.resolve('bulk-edit', {
        keys: 'pm-1, PM-2 pm-1', fixVersion: 'M41_x', fixVersionMode: 'add', labels: ['UI'], labelsMode: 'remove',
        titleMs: { from: 'M40', to: 'M41' }, assigneeId: 'acc-1', assigneeName: '갑', priority: 'High',
    }, {});
    assert.deepEqual(input.keys, ['PM-1', 'PM-2']);
    assert.equal(input.usedFixVer, true); assert.equal(input.fixVerMode, 'add'); assert.equal(input.fixVerName, 'M41_x');
    assert.equal(input.usedLabels, true); assert.equal(input.labelsMode, 'remove'); assert.deepEqual(input.labels, ['UI']);
    assert.equal(input.usedComps, false);
    assert.equal(input.usedTitleMs, true); assert.equal(input.fromMs, 'M40'); assert.equal(input.toMs, 'M41');
    assert.equal(input.usedAssignee, true); assert.equal(input.usedReporter, false);
    assert.equal(input.usedPriority, true); assert.equal(input.priority, 'High');
    const B = require('../lib/kr-bulk.js');
    assert.doesNotThrow(() => B.normalizeInput(input));
    await assert.rejects(KI.resolve('bulk-edit', { keys: ['PM-1'], labels: ['x'], labelsMode: 'swap' }, {}), isInputError(/set · add · remove/));
    await assert.rejects(KI.resolve('bulk-edit', { keys: ['PM-1', 'NOPE'], priority: 'High' }, {}), isInputError(/NOPE/));
    const many = Array.from({ length: 101 }, (_, i) => `PM-${i + 1}`);
    await assert.rejects(KI.resolve('bulk-edit', { keys: many, priority: 'High' }, {}), isInputError(/100건 넘음/));
});

test('kr-input bulk-edit JQL: GET 검색으로 키를 받는다 — 0건은 blocked, 100건 넘으면(또는 다음 쪽이 있으면) 400', async () => {
    const issues = n => Array.from({ length: n }, (_, i) => ({ key: `PM-${i + 1}`, fields: { summary: 's' } }));
    const three = recordingFetch(fakeJira({ search: issues(3) }).respond);
    const r3 = await KI.resolve('bulk-edit', { jql: 'project = PM AND fixVersion = "M41"', priority: 'High' }, { fetch: three.fetch });
    assert.deepEqual(r3.input.keys, ['PM-1', 'PM-2', 'PM-3']);
    assert.equal(three.calls.length, 1);
    assert.equal(three.calls[0].method, 'GET');
    assert.match(decodeURIComponent(three.calls[0].path), /search\/jql\?jql=project = PM AND fixVersion = "M41"&fields=summary&maxResults=100/);

    const zero = await KI.resolve('bulk-edit', { jql: 'x', priority: 'High' }, { fetch: recordingFetch(fakeJira({ search: [] }).respond).fetch });
    assert.equal(zero.blocked, '고른 티켓 없음 — JQL 에 맞는 티켓이 없습니다.');
    await assert.rejects(KI.resolve('bulk-edit', { jql: 'x', priority: 'High' }, { fetch: recordingFetch(fakeJira({ search: issues(101) }).respond).fetch }), isInputError(/100건 넘음/));
    const paged = recordingFetch(fakeJira({ search: () => ({ issues: issues(100), nextPageToken: 't2', isLast: false }) }).respond);
    await assert.rejects(KI.resolve('bulk-edit', { jql: 'x', priority: 'High' }, { fetch: paged.fetch }), isInputError(/100건 넘음/));
    await assert.rejects(KI.resolve('bulk-edit', { jql: 'x'.repeat(2001) }, { fetch: paged.fetch }), isInputError(/JQL 이 너무 깁니다/));
    // keys 가 있으면 JQL 은 안 쓴다
    const both = recordingFetch(fakeJira({ search: issues(3) }).respond);
    const rk = await KI.resolve('bulk-edit', { keys: ['PM-9'], jql: 'x', priority: 'High' }, { fetch: both.fetch });
    assert.deepEqual(rk.input.keys, ['PM-9']);
    assert.equal(both.calls.length, 0);
});

test('kr-input 지라 읽기 실패: HTTP 오류 · 끊김은 JiraReadError(502)', async () => {
    const r500 = recordingFetch(fakeJira({ rules: [{ method: 'GET', status: 400, body: { errorMessages: ['JQL 문법 오류'] } }] }).respond, { retry: false });
    await assert.rejects(KI.resolve('bulk-edit', { jql: 'x', priority: 'High' }, { fetch: r500.fetch }),
        e => e instanceof KI.JiraReadError && e.status === 502 && e.jiraStatus === 400 && /JQL 문법 오류/.test(e.message));
    const down = async () => { throw new Error('연결 끊김'); };
    await assert.rejects(KI.resolve('maint', { date: '2025-11-27', weekly: [] }, { fetch: down }), e => e instanceof KI.JiraReadError && /연결 끊김/.test(e.message));
});

/* ── maint ── */

const VERSIONS = [
    { name: 'M41_251127_정기점검', released: false },
    { name: 'M40_251120_정기점검', released: true },
    { name: 'M41_251204_정기점검', released: false },
];

test('kr-input maint: 점검일 → 출시 안 된 PM 버전 하나, 기본 1~3차(이미 있는 차수는 빼고) · 주간 틀은 config.weeklyTemplate', async () => {
    const existing = [{ key: 'PM-50', fields: { summary: '[M41] 11/27 1차 서버 / AOS, iOS, PC, OneStore 데이터 패치 빌드_251124' } }];
    const tpl = [{ category: '이벤트 종료', on: true, assignee: 'acc-t', labels: ['기획데이터'], subs: [{ name: '출석', suggestId: 'acc-s', suggestName: '을' }, { name: '끔', on: false }] }];
    const rec = recordingFetch(fakeJira({ versions: VERSIONS, search: existing }).respond);
    const { input, blocked } = await KI.resolve('maint', { date: '2025-11-27' }, { fetch: rec.fetch, config: { weeklyTemplate: tpl } });
    assert.equal(blocked, null);
    assert.equal(input.version, 'M41_251127_정기점검');
    assert.equal(input.loadExistingEpics, false);
    assert.deepEqual(input.epics.map(e => [e.existing === true, e.ordinal]), [[true, 1], [false, 2], [false, 3]]);
    assert.ok(input.epics.filter(e => !e.existing).every(e => e.label === KI.DEFAULT_MAINT_LABEL && /^\[M41\] 11\/27 [23]차 /.test(e.summary)));
    assert.deepEqual(input.weekly, M.buildWeeklyState(tpl));
    assert.ok(rec.calls.every(c => c.method === 'GET'));
    // 채운 값으로 lib 미리보기가 돈다 (1차는 기존이라 안 만든다)
    const plan = await M.preview(input, { fetch: recordingFetch(fakeJira({ search: [] }).respond).fetch });
    assert.equal(plan.blocked, null);
    assert.deepEqual(plan.items.filter(i => i.change.type === 'Epic').map(i => i.summary.match(/(\d)차/)[1]), ['2', '3']);
});

test('kr-input maint: 버전 없음 · 여럿이면 blocked(후보), 주간 틀이 서버에 없으면 화면과 같은 기본 틀, 날짜 꼴이 틀리면 400', async () => {
    const tplCfg = { weeklyTemplate: [{ category: 'x', subs: [] }] };
    const none = await KI.resolve('maint', { date: '2025-11-13' }, { fetch: recordingFetch(fakeJira({ versions: VERSIONS }).respond).fetch, config: tplCfg });
    assert.match(none.blocked, /수정 버전을 정해 주세요 — 이름에 251113 가 든 출시 안 된 PM 버전이 없습니다/);
    const two = [...VERSIONS, { name: 'M41_251127_핫픽스', released: false }, { name: 'X_251127_old', archived: true }];
    const many = await KI.resolve('maint', { date: '2025-11-27' }, { fetch: recordingFetch(fakeJira({ versions: two }).respond).fetch, config: tplCfg });
    assert.equal(many.blocked, '수정 버전을 정해 주세요 (후보: M41_251127_정기점검, M41_251127_핫픽스)');
    // 운영 config.json 처럼 weeklyTemplate 이 없으면 막지 않고 화면 기본 틀(WEEKLY_TEMPLATE 과 같은 lib 값)로 (U11 점검 R-01)
    for (const config of [{}, { weeklyTemplate: [] }, undefined]) {
        const noTpl = recordingFetch(fakeJira({ versions: VERSIONS }).respond);
        const nt = await KI.resolve('maint', { date: '2025-11-27' }, { fetch: noTpl.fetch, config });
        assert.equal(nt.blocked, null);
        assert.equal(nt.input.version, 'M41_251127_정기점검');
        assert.deepEqual(nt.input.weekly, M.buildWeeklyState(M.DEFAULT_WEEKLY_TEMPLATE));
        assert.equal(nt.input.weekly.length, 5);
    }
    for (const date of ['2025/11/27', '2025-13-45', '', undefined]) {
        await assert.rejects(KI.resolve('maint', { date, weekly: [] }, { config: tplCfg }), isInputError(/YYYY-MM-DD/));
    }
    // 버전 · 에픽 · weekly 를 주면 그대로 (지라를 안 읽는다)
    const given = recordingFetch(fakeJira().respond);
    const g = await KI.resolve('maint', { date: '2025-11-27', version: 'M41_x', epics: [{ label: 'a', checked: true }], weekly: [], loadExistingEpics: true }, { fetch: given.fetch });
    assert.deepEqual([g.input.version, g.input.epics.length, g.input.weekly, g.input.loadExistingEpics], ['M41_x', 1, [], true]);
    assert.equal(given.calls.length, 0);
});

/* ── version · subtask ── */

test('kr-input version · subtask: 칸 이름만 맞추고 거른다 (키 · 이동 기록 id · 50건 한도)', async () => {
    const v = await KI.resolve('version', { mode: 'bulk', milestone: 'M41', year: '2025', month: '11', suffix: '정기점검' }, {});
    assert.deepEqual(v.input, { mode: 'bulk', projectKey: 'PM', milestone: 'M41', suffix: '정기점검', year: 2025, month: 11 });
    const s = await KI.resolve('version', { name: 'M41_정기', release_date: '2025-11-27' }, {});
    assert.deepEqual(s.input, { mode: 'single', projectKey: 'PM', name: 'M41_정기', releaseDate: '2025-11-27' });
    await assert.rejects(KI.resolve('version', { name: 'x'.repeat(101) }, {}), isInputError(/버전 이름 이 너무 깁니다/));
    await assert.rejects(KI.resolve('version', { mode: 'bulk', milestone: 'M41', year: 2025, month: 13 }, {}), isInputError(/한 달씩/));

    const m = await KI.resolve('subtask-move', { mode: 'convert', fromParent: 'pm-5', keyword: '사운드', target: 'pm-900' }, {});
    assert.deepEqual(m.input, { mode: 'convert', targetParentKey: 'PM-900', sourceKey: 'PM-5', keyword: '사운드' });
    const k = await KI.resolve('subtask-move', { keys: ['pm-1', 'PM-2'], target: 'PM-9' }, {});
    assert.deepEqual(k.input.keys, ['PM-1', 'PM-2']);
    await assert.rejects(KI.resolve('subtask-move', { keys: ['PM-1'] }, {}), isInputError(/새 상위\(target\) 키/));
    await assert.rejects(KI.resolve('subtask-move', { fromParent: 'PM-1/../x', target: 'PM-9' }, {}), isInputError(/기준 에픽/));
    const many = Array.from({ length: 51 }, (_, i) => `PM-${i + 1}`);
    await assert.rejects(KI.resolve('subtask-move', { keys: many, target: 'PM-9' }, {}), isInputError(/50건까지/));

    const u = await KI.resolve('subtask-undo', { logId: 'move-2026-11-25T01-02-03-000Z' }, {});
    assert.deepEqual(u.input, { logId: 'move-2026-11-25T01-02-03-000Z' });
    await assert.rejects(KI.resolve('subtask-undo', { logId: '../config' }, {}), isInputError(/이동 기록 id/));
});

test('kr-input validate · checkPlanLimits: 실행 때 resolved 를 다시 거른다, 미리보기에서 센 옮길 줄 50건 넘음은 400', () => {
    assert.throws(() => KI.validate('bulk-edit', null), isInputError(/입력\(input\)이 없습니다/));
    assert.throws(() => KI.validate('bulk-edit', { projectKey: 'PM X', keys: ['PM-1'] }), isInputError(/프로젝트 키/));
    assert.throws(() => KI.validate('maint', { date: '2025-11-27', version: 'v'.repeat(101) }), isInputError(/100자까지/));
    assert.deepEqual(KI.validate('subtask-undo', { logId: 'move-1' }), { logId: 'move-1' });
    const items = n => Array.from({ length: n }, (_, i) => ({ key: `PM-${i}`, summary: '', change: {}, note: null }));
    assert.throws(() => KI.checkPlanLimits('subtask-move', { items: items(51), more: 0 }), isInputError(/51건/));
    assert.doesNotThrow(() => KI.checkPlanLimits('subtask-move', { items: [...items(50), { key: 'PM-x', note: '이미 새 부모 아래 — 건너뜀' }] }));
    assert.doesNotThrow(() => KI.checkPlanLimits('bulk-edit', { items: items(200) }));
});

test('kr-input freezePlanInput · validateRun: 서브태스크를 기준 에픽으로 고르면 미리보기의 옮길 줄 키를 고정, 실행은 고정 키 없으면 400 (U11 점검 R-02)', () => {
    const plan = {
        op: 'subtask-move', blocked: null, more: 0,
        input: { mode: 'move', targetParentKey: 'PM-900', keys: [], sourceKey: 'PM-5', keyword: '사운드' },
        items: [
            { key: 'PM-301', summary: '사운드 1', change: { fromParent: 'PM-5', toParent: 'PM-900' }, note: null },
            { key: 'PM-302', summary: '사운드 2', change: { fromParent: 'PM-5', toParent: 'PM-900' }, note: null },
            { key: 'PM-399', summary: '이미', change: {}, note: '이미 새 부모 아래 — 건너뜀' },
        ],
    };
    const frozen = KI.freezePlanInput('subtask-move', clone(plan));
    assert.deepEqual(frozen.input, { mode: 'move', targetParentKey: 'PM-900', keys: ['PM-301', 'PM-302'], sourceKey: 'PM-5', keyword: '사운드' });
    assert.deepEqual(KI.validateRun('subtask-move', frozen.input), frozen.input);
    // 키를 직접 준 제안 · 막힌 미리보기 · 다른 작업은 그대로
    const direct = { ...clone(plan), input: { ...plan.input, keys: ['PM-301'] } };
    assert.deepEqual(KI.freezePlanInput('subtask-move', clone(direct)).input.keys, ['PM-301']);
    assert.deepEqual(KI.freezePlanInput('subtask-move', { ...clone(plan), blocked: '이동할 항목이 없습니다.' }).input.keys, []);
    const other = { op: 'version', input: { name: 'v' }, items: [] };
    assert.equal(KI.freezePlanInput('version', other), other);
    // 고정 키가 없거나 51건이면 실행 400, 지라가 돌려준 키가 이상하면 미리보기에서 400
    assert.throws(() => KI.validateRun('subtask-move', plan.input), isInputError(/고정되지 않은 제안/));
    const many = { ...plan.input, keys: Array.from({ length: 51 }, (_, i) => `PM-${i + 1}`) };
    assert.throws(() => KI.validateRun('subtask-move', many), isInputError(/50건까지/));
    const odd = clone(plan);
    odd.items[0].key = 'PM-301/x';
    assert.throws(() => KI.freezePlanInput('subtask-move', odd), isInputError(/PM-301\/X/));
    assert.deepEqual(KI.validateRun('version', { mode: 'single', name: 'v' }), { mode: 'single', name: 'v' });
});

/* ── 프리셋 저장 (BR5.2) ── */

test('kr-input 프리셋 칸: 고칠 수 있는 칸만 · 글자 200자 · 배열 50개 · 하위는 name/assignee/assigneeName 만', () => {
    const ok = KI.validatePresetFields({ labels: ['UI', '아트'], assigneeName: '김', subtasks: ['원화', { name: '모델링', assignee: 'acc-1' }], watcherNames: { 'acc-1': '갑' } });
    assert.deepEqual(ok, { labels: ['UI', '아트'], assigneeName: '김', subtasks: [{ name: '원화' }, { name: '모델링', assignee: 'acc-1' }], watcherNames: { 'acc-1': '갑' } });
    const bad = [
        [{ name: '다른 이름' }, /고칠 수 없는 칸: name/],
        [{ updatedAt: 1 }, /고칠 수 없는 칸: updatedAt/],
        [{}, /바꿀 칸이 없습니다/],
        [[], /fields 는/],
        [{ labels: 'UI' }, /labels 은 배열/],
        [{ labels: Array.from({ length: 51 }, (_, i) => 'l' + i) }, /51개입니다/],
        [{ assigneeName: '가'.repeat(201) }, /200자까지/],
        [{ issueType: 3 }, /issueType 은 글자/],
        [{ subtasks: [{ name: 'a', labels: [] }] }, /subtasks\[0\] 에 고칠 수 없는 칸: labels/],
        [{ subtasks: [{ name: ' ' }] }, /name 이 비었습니다/],
        [{ subtasks: [7] }, /subtasks\[0\] 는/],
        [{ subtasks: 'a' }, /subtasks 는 배열/],
        [{ watcherNames: ['x'] }, /watcherNames 는/],
    ];
    for (const [f, re] of bad) assert.throws(() => KI.validatePresetFields(f), isInputError(re), JSON.stringify(f));
    assert.equal(KI.validatePresetName('  UI 기본 '), 'UI 기본');
    assert.throws(() => KI.validatePresetName(' '), isInputError(/비었습니다/));
    assert.throws(() => KI.validatePresetName('x'.repeat(101)), isInputError(/100자까지/));
});

test('kr-input 프리셋 합치기: 서버 것 위에 보낸 칸만 덮고(배열은 통째로) 시각 · 저장한 사람은 떼어 낸다, 없는 이름은 새 프리셋', () => {
    const cur = PRESET();
    cur.updatedBy = '김정민';
    const merged = KI.mergePreset(cur, { labels: ['새'], subtasks: [{ name: '하나' }] }, cur.name);
    assert.deepEqual(merged.labels, ['새']);
    assert.deepEqual(merged.subtasks, [{ name: '하나' }]);
    assert.deepEqual(merged.component, ['아트', 'UI']);            // 안 보낸 칸은 그대로
    assert.equal('updatedAt' in merged, false);
    assert.equal('updatedBy' in merged, false);
    assert.equal(cur.labels[0], '아트');                            // 받은 것은 안 바꾼다
    assert.deepEqual(KI.mergePreset(null, { issueType: 'Task' }, '새 프리셋'), { issueType: 'Task', name: '새 프리셋' });
});

// (2026-12-12 QA 결함 4 · 6 · 5) 없는 날짜 · 버전 이름 이스케이프 · 복제 하위의 짝
test('kr-input: 없는 날짜 2026-02-31 은 InputError, 정상 날짜는 통과', () => {
    assert.throws(() => KI.validate('maint', { projectKey: 'PM', date: '2026-02-31', version: 'M1_x' }), KI.InputError);
    assert.throws(() => KI.validate('maint', { projectKey: 'PM', date: '2026-13-01', version: 'M1_x' }), KI.InputError);
    KI.validate('maint', { projectKey: 'PM', date: '2026-02-26', version: 'M1_x' });
    KI.validate('maint', { projectKey: 'PM', date: '2028-02-29', version: 'M1_x' });   // 윤일
});
test('kr-input: 기존 에픽 검색 JQL 이 버전 이름의 따옴표 · 역슬래시를 이스케이프한다', async () => {
    const jqls = [];
    const fetch = async p => {
        const m = p.match(/jql=([^&]+)/);
        if (m) jqls.push(decodeURIComponent(m[1]));
        return { ok: true, status: 200, text: async () => JSON.stringify(p.includes('/versions') ? [] : { issues: [], isLast: true }) };
    };
    await KI.resolve('maint', { date: '2026-12-10', version: 'M50_"x"\\y' }, { fetch, config: {} });
    const epic = jqls.find(q => /issuetype=Epic/.test(q));
    assert.ok(epic, 'Epic 검색을 못 봄: ' + JSON.stringify(jqls));
    assert.ok(epic.includes('M50_\\"x\\"\\\\y'), '이스케이프 없음: ' + epic);
});
test('kr-input clone: 잇는 키가 없는 하위 줄은 모든 상위 밑에 복제되지 않는다', async () => {
    const { input } = await KI.resolve('bulk-create', { mode: 'clone', newVersion: 'M50_x', rows: [
        { isParent: true, type: 'Epic', summary: 'P1' },
        { isParent: true, type: 'Epic', summary: 'P2' },
        { isParent: false, type: 'Sub-task', summary: 'child' },
    ] }, { config: {} });
    const plan = await C.preview(input, { fetch: async () => { throw new Error('clone 미리보기는 지라를 부르지 않는다'); } });
    assert.equal(plan.items.filter(i => i.summary === 'child' && !i.note).length, 0);
});
