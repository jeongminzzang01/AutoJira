'use strict';
/* 정기점검 생성 (op: maint) — lib/kr-maint.js 가 화면 원본 createMaintAllTickets(+ fetchExistingMaintEpics)과
   같은 요청을 보내는지 (BR2.1). 이미 있는 것 건너뜀 · 날짜 경계(달 · 해 넘김) · 중간 실패 시 하위 skipped. */
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../lib/kr-maint.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch } = require('./fixtures/kr-jira.js');

const clone = x => JSON.parse(JSON.stringify(x));
const LABEL = '서버 / AOS, iOS, PC, OneStore 데이터 패치 빌드';

// 화면 주간 목록을 조금 손본다 — 제목 고침 · 직접 추가한 Sub/Task · 끈 Task · 보고자 · 와쳐
const WEEKLY_EDITS = `
weeklyState[0].subs[0]._title='[M40] 상품 리소스 (수정본)';
weeklyState[1].subs.push({name:'직접 추가 서브',labels:[],groups:[],comps:['UI'],watchers:['acc-w1'],watcherNames:{},enabled:true,_custom:true});
weeklyState[1].subs[2].enabled=false;
weeklyState[2].enabled=false;
weeklyState.push({category:'직접 추가 Task',enabled:true,assignee:'acc-t',assigneeName:'담당',reporter:'rep-task',labels:['UI'],groups:[],comps:['서버'],watchers:['acc-w2'],watcherNames:{},subs:[],_custom:true});
`;

const searchBy = ({ versionIssues = [], epics = [] } = {}) => req => {
    const jql = decodeURIComponent(req.path);
    if (/issuetype=Epic/.test(jql)) return { issues: epics, isLast: true };
    return { issues: versionIssues, isLast: true };
};

async function viaScreen({ dom, epics, edits = '', jira, before }) {
    const h = loadIndex({ dom, responses: fakeJira(jira()).respond });
    h.signIn();
    h.run('resetWeeklyState()');
    if (edits) h.run(edits);
    h.set('maintItems', clone(epics));
    const weekly = clone(h.get('weeklyState'));
    if (before) await before(h);
    await h.ctx.createMaintAllTickets();
    await h.settle();
    return { h, weekly };
}
async function viaLib(input, jiraOpts, ctxExtra = {}) {
    const rec = recordingFetch(fakeJira(jiraOpts).respond);
    const plan = await M.preview(input, { fetch: rec.fetch, ...ctxExtra });
    const previewCalls = rec.calls.splice(0);
    const result = await M.run(plan, { fetch: rec.fetch, ...ctxExtra });
    return { plan, result, previewCalls, calls: rec.calls };
}
const inputOf = (dom, epics, weekly, extra = {}) => ({
    version: dom.maintVersion, date: dom.maintDate, reporterId: dom.maintReporterId || '',
    autoDate: Boolean(dom.maintAutoPrefix && dom.maintAutoPrefix.checked), epics: clone(epics), weekly, ...extra,
});

test('maint 비교: 빌드 에픽 2 + 주간 Task · Sub (제목 고침 · 직접 추가 · 끈 줄 · 와쳐 · 그룹) — 요청 전체가 화면과 같다', async () => {
    const dom = { maintVersion: 'M41_251127_정기점검', maintDate: '2025-11-27', maintReporterId: 'rep-1', maintAutoPrefix: { checked: false } };
    const epics = [{ label: LABEL, checked: true, version: '' }, { label: 'App 빌드', checked: true, version: '' }];
    const jira = () => ({ search: searchBy() });
    const { h, weekly } = await viaScreen({ dom, epics, edits: WEEKLY_EDITS, jira });
    const lib = await viaLib(inputOf(dom, epics, weekly), jira());
    assert.deepEqual(lib.calls, h.calls);
    const posts = lib.calls.filter(c => c.method === 'POST');
    assert.deepEqual(posts.slice(0, 2).map(c => c.body.fields.summary), [`[M41] 11/27 1차 ${LABEL}_251124`, '[M41] 11/27 2차 App 빌드_251125']);
    assert.ok(posts.some(c => c.body.fields.summary === '[M41] 상품 리소스 (수정본)'));
    assert.ok(posts.some(c => c.body.fields.summary === '[M41] 직접 추가 서브'));
    assert.ok(!posts.some(c => /이벤트 종료/.test(c.body.fields.summary)));
    assert.equal(lib.result.failed.length, 0);
    assert.equal(lib.result.ok.length, posts.length);
    assert.ok(lib.previewCalls.every(c => c.method === 'GET'));           // BR1.2
    assert.deepEqual(lib.plan.request.length, posts.length);
});

test('maint 비교: 이미 있는 에픽 · Task 는 건너뛰고, 있는 Task 밑에 빠진 Sub-task 만 더한다', async () => {
    const dom = { maintVersion: 'M41_251127_정기점검', maintDate: '2025-11-27', maintReporterId: '', maintAutoPrefix: { checked: false } };
    const epics = [{ label: LABEL, checked: true, version: '' }];
    const versionIssues = [
        { key: 'PM-400', fields: { summary: `[M41] 11/27 1차 ${LABEL}_251124`, issuetype: { name: '에픽' } } },
        { key: 'PM-500', fields: { summary: '[M41] 상품', issuetype: { name: '작업' }, subtasks: [{ key: 'PM-501', fields: { summary: '[M41] 상품 리소스' } }] } },
    ];
    const jira = () => ({ search: searchBy({ versionIssues }) });
    const { h, weekly } = await viaScreen({ dom, epics, jira });
    const lib = await viaLib(inputOf(dom, epics, weekly), jira());
    assert.deepEqual(lib.calls, h.calls);
    const subsOfExisting = lib.calls.filter(c => c.method === 'POST' && c.body.fields.parent && c.body.fields.parent.key === 'PM-500');
    assert.deepEqual(subsOfExisting.map(c => c.body.fields.summary), ['[M41] 상품 데이터 - 전체 서버', '[M41] 상품 데이터 - 신규 서버']);
    assert.deepEqual(lib.result.skipped.slice(0, 3).map(s => [s.type, s.key, s.reason]), [
        ['Epic', 'PM-400', '이미 있음'], ['Task', 'PM-500', '이미 있음'], ['Sub-task', 'PM-501', '이미 있음'],
    ]);
    assert.ok(lib.plan.items.some(i => i.key === 'PM-400' && /건너뜀/.test(i.note)));
});

test('maint 비교: 날짜 경계 — 1/1(목) 점검이면 1차 납품일은 지난해 12/29(월), 날짜 붙이기 · 수동 납품일', async () => {
    const dom = { maintVersion: 'M45_260101_정기점검', maintDate: '2026-01-01', maintReporterId: 'rep-1', maintAutoPrefix: { checked: true } };
    const epics = [
        { label: '데이터 패치', checked: true, version: '' },
        { label: '데이터 패치', checked: true, version: '' },
        { label: '데이터 패치', checked: true, version: '' },
        { label: 'App 빌드', checked: true, version: '', ordinal: 5, dateOverride: '2025-12-31' },
        { label: '안 만들 줄', checked: false, version: '' },
    ];
    const jira = () => ({ search: searchBy() });
    const { h, weekly } = await viaScreen({ dom, epics, jira });
    const lib = await viaLib(inputOf(dom, epics, weekly), jira());
    assert.deepEqual(lib.calls, h.calls);
    const epicTitles = lib.calls.filter(c => c.method === 'POST' && c.body.fields.issuetype.name === 'Epic').map(c => c.body.fields.summary);
    assert.deepEqual(epicTitles, [
        '[M45] 1/1 1차 데이터 패치_251229', '[M45] 1/1 2차 데이터 패치_251230', '[M45] 1/1 3차 데이터 패치_251231', '[M45] 1/1 5차 App 빌드_251231',
    ]);
    assert.ok(lib.calls.some(c => c.method === 'POST' && c.body.fields.summary === '[M45] 26/01/01 상품'));   // 날짜 붙이기
});

test('maint 오류: Task 가 실패하면 그 밑 Sub-task 는 보내지 않고 skipped, 다른 Task 는 계속 (화면과 같은 요청)', async () => {
    const dom = { maintVersion: 'M41_251127_정기점검', maintDate: '2025-11-27', maintReporterId: '', maintAutoPrefix: { checked: false } };
    const rules = [{ method: 'POST', when: r => r.body.fields.summary === '[M41] 이벤트', status: 400, body: { errors: { components: '없는 컴포넌트' } } }];
    const jira = () => ({ search: searchBy(), rules: rules.map(r => ({ ...r })) });
    const { h, weekly } = await viaScreen({ dom, epics: [], jira });
    const lib = await viaLib(inputOf(dom, [], weekly), jira());
    assert.deepEqual(lib.calls, h.calls);
    assert.deepEqual(lib.result.failed, [{ item: '[M41] 이벤트', reason: 'components: 없는 컴포넌트', status: 400 }]);
    const subSkips = lib.result.skipped.filter(s => s.reason === '상위 Task 생성 실패로 만들지 않음').map(s => s.item);
    assert.equal(subSkips.length, 6);
    assert.ok(subSkips.includes('[M41] 이벤트 리소스'));
    assert.ok(lib.result.ok.some(o => o.item === '[M41] 이벤트 종료' && o.type === 'Task'));
});

test('maint 비교: [기존 에픽 불러오기] 를 먼저 하면 기존 에픽을 앞에 두고, 같은 제목의 새 줄은 뺀다 (loadExistingEpics)', async () => {
    const dom = { maintVersion: 'M41_251127_정기점검', maintDate: '2025-11-27', maintReporterId: 'rep-1', maintAutoPrefix: { checked: false } };
    // 1차 줄은 기존 에픽과 제목이 같아 빠지고, 이미 정한 차수(2차)는 화면처럼 그대로 둔다
    const epics = [{ label: LABEL, checked: true, version: '' }, { label: 'App 빌드', checked: true, version: '' }];
    const existingEpic = { key: 'PM-700', fields: { summary: `[M41] 11/27 1차 ${LABEL}_251124`, issuetype: { name: '에픽' } } };
    const jira = () => ({ search: searchBy({ epics: [existingEpic], versionIssues: [existingEpic] }) });
    const { h, weekly } = await viaScreen({ dom, epics, jira, before: async hh => {
        hh.run('recalcMaintItems()');                // 화면은 줄을 더할 때마다 다시 센다
        await hh.ctx.fetchExistingMaintEpics();
    } });
    const lib = await viaLib(inputOf(dom, epics, weekly, { loadExistingEpics: true }), jira());
    assert.deepEqual(lib.calls, h.calls);
    const epicTitles = lib.calls.filter(c => c.method === 'POST' && c.body.fields.issuetype.name === 'Epic').map(c => c.body.fields.summary);
    assert.deepEqual(epicTitles, ['[M41] 11/27 2차 App 빌드_251125']);
    // 차수를 안 정한 줄(봇 입력)도 같다: 불러오기 전에 한 번 세어 1 · 2차를 받는다
    const merged = M.mergeExistingEpics([{ label: '새 줄', checked: true }], [existingEpic], dom.maintVersion, dom.maintDate);
    assert.deepEqual(merged.epics.map(e => [e.existing === true, e.ordinal]), [[true, 1], [false, 1]]);
    assert.equal(merged.loaded, 1);
});

test('maint 오류: 버전 없음 · 날짜 없음 · 만들 것 없음은 화면 문구로 던지고, 이미 있는지 못 읽으면 만들지 않는다', async () => {
    const weekly = M.buildWeeklyState([{ category: '상품', assignee: 'a', labels: [], groups: [], subs: [] }]);
    const rec = recordingFetch(fakeJira().respond);
    await assert.rejects(M.preview({ version: ' ', weekly }, { fetch: rec.fetch }), /수정버전이 비어 있어/);
    await assert.rejects(M.preview({ version: 'M41', epics: [{ label: 'x', checked: true }], weekly: [] }, { fetch: rec.fetch }), /업데이트 날짜가 없어/);
    await assert.rejects(M.preview({ version: 'M41', date: '2025-11-27', weekly: [] }, { fetch: rec.fetch }), /생성할 항목이 없습니다/);
    await assert.rejects(M.preview({ version: '', loadExistingEpics: true }, { fetch: rec.fetch }), /수정버전을 먼저/);
    assert.deepEqual(rec.calls, []);

    const fail = () => ({ rules: [{ method: 'GET', path: /search/, status: 500, body: {} }] });
    const dom = { maintVersion: 'M41', maintDate: '2025-11-27', maintAutoPrefix: { checked: false } };
    const { h } = await viaScreen({ dom, epics: [], jira: fail });
    assert.equal(h.calls.filter(c => c.method !== 'GET').length, 0);
    const lib = await viaLib({ version: 'M41', date: '2025-11-27', weekly }, fail());
    assert.match(lib.plan.blocked, /이미 있는지 확인하지 못했습니다/);
    assert.match(lib.result.aborted.reason, /만들지 않았습니다: 지라 검색 실패 \(500\)/);
    assert.equal(lib.calls.filter(c => c.method !== 'GET').length, 0);
});

test('maint 경계: 모두 이미 있으면 blocked · 방금 만든 것(ctx.recentlyMade)도 이미 있는 것으로 본다 · 취소', async () => {
    const weekly = M.buildWeeklyState([{ category: '상품', assignee: 'a', labels: [], groups: [], subs: [{ name: '리소스' }] }]);
    const input = { version: 'M41_x', date: '2025-11-27', weekly };
    const made = [{ key: 'PM-9', type: 'Task', summary: '[M41] 상품', parentKey: '', version: 'M41_x' }, { key: 'PM-10', type: 'Sub-task', summary: '[M41] 리소스', parentKey: 'PM-9', version: 'M41_x' }];
    const lib = await viaLib(input, { search: searchBy() }, { recentlyMade: made });
    assert.equal(lib.plan.blocked, '모두 이미 있습니다. 새로 만들 것이 없습니다.');
    assert.equal(lib.calls.filter(c => c.method === 'POST').length, 0);

    const rec = recordingFetch(fakeJira({ search: searchBy() }).respond);
    const plan = await M.preview(input, { fetch: rec.fetch });
    let n = 0;
    const res = await M.run(plan, { fetch: rec.fetch, shouldCancel: () => n++ >= 1 });
    assert.deepEqual(res.cancelled, { done: 1, remaining: 1 });
});

test('maint: 기본 담당자 · 고정 항목 → 주간 목록 · 에픽 계산은 화면 원본과 같다', () => {
    const h = loadIndex();
    assert.equal(M.DEFAULT_ASSIGNEE, h.get('DEFAULT_ASSIGNEE'));
    const tpl = clone(h.get('WEEKLY_TEMPLATE'));
    tpl[1].on = false;
    tpl[0].subs[1].on = false;
    assert.deepEqual(M.buildWeeklyState(tpl), clone(h.ctx.buildWeeklyState(tpl)));
    // recalcMaintItems: 화면 칸(maintDate · maintVersion)을 읽어 줄을 고친다
    const items = [{ label: 'A', checked: true }, { label: '기존', existing: true, summary: '[M41] 11/27 2차 기존_251125', jiraKey: 'PM-1' }, { label: 'B', checked: true, dateOverride: 'bad' }];
    const h2 = loadIndex({ dom: { maintDate: '2025-12-04', maintVersion: 'm42_251204' } });
    h2.set('maintItems', clone(items));
    h2.run('recalcMaintItems()');
    assert.deepEqual(M.recalcEpics(items, 'm42_251204', '2025-12-04'), clone(h2.get('maintItems')));
    assert.equal(M.subPrefix({ prefix: '[M40] ' }, '[M41] '), '[M41] ');
    assert.equal(M.subPrefix({ prefix: '직접' }, '[M41] '), '직접');
    assert.equal(M.fixTitle('[M40] 제목', ''), '[M40] 제목');
});

test('maint 기본 고정 항목: lib DEFAULT_WEEKLY_TEMPLATE 이 지금 화면의 WEEKLY_TEMPLATE 과 같다 (화면이 바뀌면 깨진다 — U11 점검 R-01)', () => {
    const h = loadIndex();
    const screen = clone(h.get('WEEKLY_TEMPLATE'));
    assert.deepEqual(clone(M.DEFAULT_WEEKLY_TEMPLATE), screen);
    // 서버에 저장한 고정 항목이 없을 때 쓰는 틀도 화면 getWeeklyTemplate 과 같다 (화면은 weeklyTemplateSaved 가 null)
    assert.deepEqual(M.weeklyTemplateOf({}), clone(h.ctx.getWeeklyTemplate()));
    assert.deepEqual(M.buildWeeklyState(M.weeklyTemplateOf(null)), clone(h.ctx.buildWeeklyState()));
    // 저장한 것이 있으면 그것 · 빈 배열은 없는 것으로 (화면과 같음) · 늘 사본
    const saved = [{ category: '저장한 것', subs: [] }];
    assert.deepEqual(M.weeklyTemplateOf({ weeklyTemplate: saved }), saved);
    assert.notEqual(M.weeklyTemplateOf({ weeklyTemplate: saved }), saved);
    assert.deepEqual(M.weeklyTemplateOf({ weeklyTemplate: [] }), screen);
    M.weeklyTemplateOf({})[0].category = '바꿈';
    assert.equal(M.DEFAULT_WEEKLY_TEMPLATE[0].category, '상품');
});

// (2026-12-12 QA 결함 6) 기존 에픽 검색 JQL 이 버전 이름의 따옴표 · 역슬래시를 이스케이프 (화면 짝 fetchExistingMaintEpics 도 같은 꼴)
test('maint 기존 에픽 불러오기: 버전 이름의 " · \ 를 이스케이프해 검색한다', async () => {
    const jqls = [];
    const fetch = async p => {
        const m = p.match(/jql=([^&]+)/);
        if (m) jqls.push(decodeURIComponent(m[1]));
        return { ok: true, status: 200, text: async () => JSON.stringify(p.includes('/versions') ? [] : { issues: [], isLast: true }) };
    };
    await M.preview({ version: 'M50_"x"\\y', date: '2026-12-10', loadExistingEpics: true, epics: [], weekly: [] }, { fetch }).catch(e => console.log('[test] maint 미리보기 오류(검색 JQL 만 본다):', e.message));
    const epic = jqls.find(q => /issuetype=Epic/.test(q));
    assert.ok(epic, 'Epic 검색을 못 봄: ' + JSON.stringify(jqls));
    assert.ok(epic.includes('M50_\\"x\\"\\\\y'), epic);
});
