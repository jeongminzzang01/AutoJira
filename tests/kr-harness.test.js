'use strict';
/* 시험 틀(tests/harness/load-index.js) 자체를 본다 — 화면 원본이 정말 vm 에서 돌고,
   요청이 빠짐없이 기록되는지. 이 틀이 틀리면 비교 시험(kr-version · kr-bulk · kr-maint · kr-create)이
   모두 헛것이 되므로 따로 확인한다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadIndex, readIndexScripts, makeElement } = require('./harness/load-index.js');

test('harness: 지금 index.html 의 인라인 스크립트와 lib 목록을 읽는다', () => {
    const { libs, inline } = readIndexScripts();
    assert.ok(libs.includes('lib/utils.js') && libs.includes('lib/subtask-move.js'));
    assert.match(inline, /async function jiraFetch\(/);
    assert.match(inline, /async function createNewVersion\(/);
});

test('harness: 정상 — 화면 원본 createNewVersion 이 보낸 지라 요청을 /jira-proxy 를 떼고 순서대로 남긴다', async () => {
    const h = loadIndex({
        dom: { newVersionName: 'M41_251127_정기점검', newVersionRelease: '2025-11-27' },
        responses: req => (req.method === 'POST' ? { status: 201, body: { id: '9', name: 'M41_251127_정기점검' } } : { status: 200, body: [] }),
    });
    h.signIn();
    await h.ctx.createNewVersion();
    await h.settle();
    assert.deepEqual(h.calls[0], { method: 'POST', path: '/rest/api/3/version', body: { name: 'M41_251127_정기점검', project: 'PM', releaseDate: '2025-11-27' } });
    assert.equal(h.calls[1].method, 'GET');   // 만든 뒤 목록 다시 그리기
    assert.equal(h.confirms.length, 1);        // 확인창은 '예' 로 넘어갔다
    assert.deepEqual(h.errors, []);
});

test('harness: 경계 — 없는 id 는 빈 요소, 값 하나만 적은 칸은 value / 체크 칸은 checked', () => {
    const h = loadIndex({ dom: { a: 'x', b: true, c: { value: 'v', dataset: { accountId: 'id-1' } } } });
    assert.equal(h.el('없는칸').value, '');
    assert.equal(h.el('없는칸').checked, false);
    assert.equal(h.el('a').value, 'x');
    assert.equal(h.el('b').checked, true);
    assert.equal(h.el('c').dataset.accountId, 'id-1');
    // 아무 속성이나 받고, 메서드는 받기만 한다
    const e = makeElement('z');
    e.foo = 1;
    assert.equal(e.foo, 1);
    assert.doesNotThrow(() => { e.addEventListener('x', () => {}); e.classList.add('on'); e.style.color = 'red'; });
    assert.equal(e.classList.contains('on'), true);
    assert.deepEqual([...e.querySelectorAll('a')], []);
});

test('harness: 경계 — 응답을 안 정하면 200 {} , 지라 설정이 없으면 원본이 지라를 부르지 않는다', async () => {
    const h = loadIndex({ dom: { newVersionName: 'X' } });
    await h.ctx.createNewVersion();        // signIn 안 함 → 'Jira 설정을 완료하세요'
    await h.settle();
    assert.equal(h.calls.length, 0);
    assert.ok(h.toasts.some(t => /Jira 설정/.test(t.msg)));
    h.signIn();
    const r = await h.ctx.jiraFetch('/rest/api/3/myself');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), {});
});

test('harness: 오류 — 응답 함수가 Error 를 주면 네트워크 오류로, 원본 jiraFetch 의 재시도가 그대로 돈다', async () => {
    let n = 0;
    // 화면은 뜰 때 /api/whoami 를 미리 묻는다 — 지라 요청만 센다
    const h = loadIndex({ responses: req => { if (req.api) return { status: 404, body: {} }; n++; return n < 3 ? new Error('끊김') : { status: 200, body: { ok: 1 } }; } });
    h.signIn();
    const r = await h.ctx.jiraFetch('/rest/api/3/issue/PM-1');
    assert.equal(r.status, 200);
    assert.equal(h.calls.length, 3);       // GET 은 네트워크 오류에 다시 보낸다
    const h2 = loadIndex({ responses: () => new Error('끊김') });
    h2.signIn();
    await assert.rejects(h2.ctx.jiraFetch('/rest/api/3/issue', { method: 'POST', body: '{}' }), /끊김/);
    assert.equal(h2.calls.length, 1);      // POST 는 다시 안 보낸다
});

test('harness: let 전역을 읽고 쓴다 (set/get)', () => {
    const h = loadIndex();
    h.set('jcTaskRows', { existing: ['줄1'], new: [], multi: [] });
    assert.deepEqual(h.get('jcTaskRows.existing'), ['줄1']);
    h.run('_cancelCreation=true');
    assert.equal(h.get('_cancelCreation'), true);
});

// (2026-12-12 QA 결함 8) CSV 따옴표 안 "" 는 따옴표 한 글자, 헤더 판단 · 일반 줄은 그대로
test('parseCsvText: 따옴표 안 "" 를 따옴표 한 글자로 읽는다', () => {
    const h = loadIndex({});
    assert.equal(h.ctx.parseCsvText('요약,설명\n"a ""b"" c",x'), 'a "b" c');
    assert.equal(h.ctx.parseCsvText('요약,설명\n[M43] 가,x\n[M43] 나,y'), '[M43] 가\n[M43] 나');
    assert.equal(h.ctx.parseCsvText('요약,설명\n"[M43] 가, 나",x'), '[M43] 가, 나');
});
