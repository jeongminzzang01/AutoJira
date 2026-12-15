'use strict';
/* 일괄 필드 수정 (op: bulk-edit) — lib/kr-bulk.js 가 화면 원본 runBulkEdit · previewBulkEdit 과 같은 요청을 보내는지 (BR2.1),
   실행 때 다시 읽어 계산하고 미리보기와 다르면 note (BR1.3), 원래 값을 undo 에 남기는지. */
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../lib/kr-bulk.js');
const { loadIndex } = require('./harness/load-index.js');
const { fakeJira, recordingFetch } = require('./fixtures/kr-jira.js');

const issue = (key, { summary, fv = [], labels = [], comps = [], assignee = '홍길동', reporter = '김보고', priority = 'Medium' }) => ({
    key,
    fields: {
        summary, labels,
        fixVersions: fv.map(name => ({ name })),
        components: comps.map(name => ({ name })),
        assignee: assignee ? { displayName: assignee } : null,
        reporter: reporter ? { displayName: reporter } : null,
        priority: priority ? { name: priority } : null,
    },
});
const ISSUES = () => ({
    'PM-1': issue('PM-1', { summary: '[M43] 상품 데이터', fv: ['M43_정기'], labels: ['기획데이터'], comps: ['UI', '서버'] }),
    'PM-2': issue('PM-2', { summary: '[m43] 이벤트 [M43]', fv: [], labels: [], comps: ['UI'] }),
    'PM-3': issue('PM-3', { summary: '태그 없는 제목', fv: ['M44_정기'], labels: ['밸런스'], comps: [] }),
});

// 화면 칸 (index.html 의 be* id) ← lib 입력
function domOf(input) {
    return {
        beKeys: Array.isArray(input.keys) ? input.keys.join('\n') : input.keys,
        beUseTitleMs: !!input.usedTitleMs, beTitleMsFrom: input.fromMs || '', beTitleMsTo: input.toMs || '',
        beUseFixVer: !!input.usedFixVer, beFixVerMode: input.fixVerMode || 'set', beFixVer: input.fixVerName || '',
        beUseLabels: !!input.usedLabels, beLabelsMode: input.labelsMode || 'set', beLabelInput: '',
        beUseComps: !!input.usedComps, beCompsMode: input.compsMode || 'set', beCompInput: '',
        beUseAssignee: !!input.usedAssignee, beAssigneeId: input.assigneeId || '', beAssignee: input.assigneeName || '',
        beUseReporter: !!input.usedReporter, beReporterId: input.reporterId || '', beReporter: input.reporterName || '',
        beUsePriority: !!input.usedPriority, bePriority: input.priority || '',
    };
}
async function viaScreen(input, jiraOpts, fn = 'runBulkEdit') {
    const h = loadIndex({ dom: domOf(input), responses: fakeJira(jiraOpts).respond });
    h.signIn();
    h.set('_beLabels', [...(input.labels || [])]);
    h.set('_beComps', [...(input.comps || [])]);
    await h.ctx[fn]();
    await h.settle();
    return h;
}
async function viaLib(input, jiraOpts, between) {
    const fj = fakeJira(jiraOpts);
    const rec = recordingFetch(fj.respond);
    const plan = await B.preview(input, { fetch: rec.fetch });
    const previewCalls = rec.calls.splice(0);
    if (between) between(jiraOpts);
    const result = await B.run(plan, { fetch: rec.fetch });
    return { plan, result, previewCalls, calls: rec.calls };
}

test('bulk-edit 비교: 제목 태그 · 수정버전 추가 · 레이블 추가 · 컴포넌트 제거 — 키마다 GET → PUT 순서 · 본문이 화면과 같다', async () => {
    const input = { keys: ['PM-1', 'PM-2', 'PM-3'], usedTitleMs: true, fromMs: '43', toMs: 'm44',
        usedFixVer: true, fixVerMode: 'add', fixVerName: 'M44_정기',
        usedLabels: true, labelsMode: 'add', labels: ['UI작업'], usedComps: true, compsMode: 'remove', comps: ['UI'] };
    const h = await viaScreen(input, { issues: ISSUES() });
    const lib = await viaLib(input, { issues: ISSUES() });
    assert.deepEqual(lib.calls, h.calls);                        // GET · PUT 전부, 순서까지
    assert.equal(lib.calls.filter(c => c.method === 'PUT').length, 3);
    assert.deepEqual(lib.calls[1].body.fields, {
        summary: '[M44] 상품 데이터', fixVersions: [{ name: 'M43_정기' }, { name: 'M44_정기' }],
        labels: ['기획데이터', 'UI작업'], components: [{ name: '서버' }],
    });
    assert.equal(lib.calls[3].body.fields.summary, '[M44] 이벤트 [M44]');   // 대소문자 무시 · 여러 개
    assert.equal('summary' in lib.calls[5].body.fields, false);           // 태그 없는 제목은 안 바꾼다
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-1', 'PM-2', 'PM-3']);
    assert.ok(lib.result.ok.every(o => !o.note));
    // 원래 값 (되돌리기용)
    assert.deepEqual(lib.result.undo.before['PM-1'], { summary: '[M43] 상품 데이터', fixVersions: [{ name: 'M43_정기' }], labels: ['기획데이터'], components: [{ name: 'UI' }, { name: '서버' }] });
    assert.deepEqual(lib.result.undo.notRead, []);
});

test('bulk-edit 비교: 교체(set) · 담당자 · 보고자 · 우선순위만이면 화면처럼 지금 값을 읽지 않고 PUT 만', async () => {
    const input = { keys: 'PM-1, PM-3', usedFixVer: true, fixVerMode: 'set', fixVerName: 'M45_정기',
        usedAssignee: true, assigneeId: 'acc-1', assigneeName: '손정아', usedReporter: true, reporterId: 'acc-2', reporterName: '송종윤',
        usedPriority: true, priority: 'High' };
    const h = await viaScreen(input, { issues: ISSUES() });
    const lib = await viaLib(input, { issues: ISSUES() });
    assert.deepEqual(lib.calls, h.calls);
    assert.deepEqual(lib.calls.map(c => c.method), ['PUT', 'PUT']);
    assert.deepEqual(lib.calls[0].body.fields, { fixVersions: [{ name: 'M45_정기' }], assignee: { accountId: 'acc-1' }, reporter: { accountId: 'acc-2' }, priority: { name: 'High' } });
    assert.deepEqual(lib.result.undo.notRead, ['assignee', 'reporter', 'priority']);
    // 미리보기는 읽기만(BR1.2) — 화면 previewBulkEdit 과 같은 GET
    const hp = await viaScreen(input, { issues: ISSUES() }, 'previewBulkEdit');
    assert.deepEqual(lib.previewCalls, hp.calls);
    assert.ok(lib.previewCalls.every(c => c.method === 'GET'));
});

test('bulk-edit 경계: 제목만 바꾸는데 태그가 없는 티켓은 PUT 없이 건너뜀 (화면과 같음), 레이블 교체를 비우면 미리보기에 경고', async () => {
    const input = { keys: ['PM-3'], usedTitleMs: true, fromMs: 'M43', toMs: 'M44' };
    const h = await viaScreen(input, { issues: ISSUES() });
    const lib = await viaLib(input, { issues: ISSUES() });
    assert.deepEqual(lib.calls, h.calls);
    assert.deepEqual(lib.calls.map(c => c.method), ['GET']);
    assert.deepEqual(lib.result.skipped, [{ item: 'PM-3', reason: '변경할 내용 없음' }]);
    assert.equal(lib.plan.blocked, '변경될 항목이 없습니다. 옵션·값을 확인하세요.');

    const clear = await viaLib({ keys: ['PM-1'], usedLabels: true, labelsMode: 'set', labels: [] }, { issues: ISSUES() });
    assert.match(clear.plan.items[0].note, /레이블을 모두 지웁니다/);
    assert.deepEqual(clear.calls.at(-1).body.fields, { labels: [] });
});

test('bulk-edit BR1.3: 미리보기 뒤 지라 값이 바뀌면 실행은 새 값으로 계산하고 note 를 단다', async () => {
    const opts = { issues: ISSUES() };
    const lib = await viaLib({ keys: ['PM-1', 'PM-3'], usedLabels: true, labelsMode: 'add', labels: ['새것'] }, opts, o => {
        o.issues['PM-1'].fields.labels = ['기획데이터', '남이붙임'];   // 미리보기 뒤 다른 사람이 붙인 레이블
    });
    assert.deepEqual(lib.calls[1].body.fields.labels, ['기획데이터', '남이붙임', '새것']);   // 남의 값을 지우지 않는다
    assert.equal(lib.result.ok[0].note, '미리보기 뒤 지라 값이 바뀜');
    assert.equal(lib.result.ok[1].note, undefined);
});

test('bulk-edit 오류: 지금 값 조회 실패 · PUT 실패는 그 키만 실패, 나머지는 계속 (화면과 같은 요청)', async () => {
    const rules = [
        { method: 'GET', path: /PM-2\?/, status: 404, body: { errorMessages: ['없음'] } },
        { method: 'PUT', path: /PM-3$/, status: 400, body: { errors: { labels: '레이블에 공백 불가' } } },
    ];
    const input = { keys: ['PM-1', 'PM-2', 'PM-3'], usedLabels: true, labelsMode: 'remove', labels: ['기획데이터'] };
    const h = await viaScreen(input, { issues: ISSUES(), rules: rules.map(r => ({ ...r })) });
    const lib = await viaLib(input, { issues: ISSUES(), rules: rules.map(r => ({ ...r })) });
    assert.deepEqual(lib.calls, h.calls);
    assert.deepEqual(lib.calls.filter(c => c.method === 'PUT').map(c => c.path), ['/rest/api/3/issue/PM-1', '/rest/api/3/issue/PM-3']);
    assert.deepEqual(lib.result.ok.map(o => o.key), ['PM-1']);
    assert.deepEqual(lib.result.failed, [
        { item: 'PM-2', reason: '현재값 조회 실패 (HTTP 404) — 수정하지 않음', status: 404 },
        { item: 'PM-3', reason: 'labels: 레이블에 공백 불가', status: 400 },
    ]);
});

test('bulk-edit 오류: 입력 검사는 화면 문구 그대로 던지고 지라를 부르지 않는다', async () => {
    const rec = recordingFetch(fakeJira().respond);
    const bad = [
        [{ keys: '' , usedLabels: true }, /수정할 티켓/],
        [{ keys: ['PM-1'] }, /하나 이상 체크/],
        [{ keys: ['PM-1'], usedTitleMs: true, fromMs: '43' }, /from\/to/],
        [{ keys: ['PM-1'], usedFixVer: true, fixVerMode: 'remove' }, /수정버전을 선택/],
        [{ keys: ['PM-1'], usedAssignee: true, assigneeName: '홍' }, /"홍" 는 목록에서 고른 사람이 아닙니다/],
        [{ keys: ['PM-1'], usedReporter: true }, /보고자를 검색해/],
        [{ keys: ['PM-1'], usedComps: true, compsMode: 'add' }, /컴포넌트를 하나 이상/],
        [{ keys: ['PM-1'], usedLabels: true, labelsMode: 'swap' }, /set · add · remove/],
    ];
    for (const [input, re] of bad) await assert.rejects(B.preview(input, { fetch: rec.fetch }), re);
    assert.deepEqual(rec.calls, []);
    const h = await viaScreen({ keys: ['PM-1'], usedTitleMs: true, fromMs: '43' }, { issues: ISSUES() });
    assert.deepEqual(h.calls, []);
    assert.ok(h.toasts.some(t => /from\/to/.test(t.msg)));
});

test('bulk-edit: 취소하면 남은 키는 보내지 않는다 · 봇이 plan.request 를 바꿔도 input 으로 다시 만든다', async () => {
    const rec = recordingFetch(fakeJira({ issues: ISSUES() }).respond);
    const plan = await B.preview({ keys: ['PM-1', 'PM-2', 'PM-3'], usedPriority: true, priority: 'Low' }, { fetch: rec.fetch });
    plan.request = [{ method: 'PUT', path: '/rest/api/3/issue/PM-999', body: { fields: { summary: '해킹' } }, item: 'PM-999' }];
    rec.calls.length = 0;
    let n = 0;
    const res = await B.run(plan, { fetch: rec.fetch, shouldCancel: () => n++ >= 2 });
    assert.deepEqual(rec.calls.map(c => c.path), ['/rest/api/3/issue/PM-1', '/rest/api/3/issue/PM-2']);
    assert.deepEqual(res.cancelled, { done: 2, remaining: 1 });
    assert.ok(!rec.calls.some(c => /PM-999/.test(c.path)));
});

test('bulk-edit: normalizeMsTag · rewriteSummaryMs 는 화면 원본과 같다', () => {
    const h = loadIndex();
    for (const s of ['43', 'M43', 'm43', '[M43]', ' [m7] ', '', 'X1']) assert.equal(B.normalizeMsTag(s), h.ctx.normalizeMsTag(s), s);
    for (const [s, f, t] of [['[M43] a [m43]', 'M43', 'M44'], ['a', 'M1', 'M2'], ['[M43] a', '', 'M44']]) {
        assert.equal(B.rewriteSummaryMs(s, f, t), h.ctx.rewriteSummaryMs(s, f, t));
    }
    assert.deepEqual(B.parseKeys('pm-1 PM-2, PM-2 x-1'), ['PM-2']);   // 화면처럼 대문자 키만
    assert.deepEqual(B.parseKeys(['pm-1', 'PM-2', 'PM-2', '']), ['PM-1', 'PM-2']);
});

// (2026-12-12 QA 결함 7) 제목 태그 from 은 글자 그대로 — 정규식 특수문자 이스케이프 (화면 짝도 같은 결과)
test('rewriteSummaryMs: from 의 정규식 글자는 글자 그대로 (M4. 가 [M43] 을 안 바꿈 · M( 가 던지지 않음 · 대소문자 무시는 유지)', () => {
    assert.equal(B.rewriteSummaryMs('[M43] 제목', 'M4.', 'M9'), '[M43] 제목');
    assert.doesNotThrow(() => B.rewriteSummaryMs('[M43] 제목', 'M(', 'M9'));
    assert.equal(B.rewriteSummaryMs('[M4.] 제목', 'M4.', 'M9'), '[M9] 제목');
    assert.equal(B.rewriteSummaryMs('[m43] 제목', 'M43', 'M9'), '[M9] 제목');
    const h = loadIndex({});
    assert.equal(h.ctx.rewriteSummaryMs('[M43] 제목', 'M4.', 'M9'), '[M43] 제목');
    assert.doesNotThrow(() => h.ctx.rewriteSummaryMs('[M43] 제목', 'M(', 'M9'));
});
