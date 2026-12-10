'use strict';
/* 프리셋 저장 판 확인 (BR4.1 · AC3.5.3) — utils.checkPresetVersion 순수 함수.
   서버 쪽 저장(시각 찍기 · conflicts 응답)은 kr-preset-api.test.js 가 본다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../lib/utils.js');

const P = (name, extra = {}) => ({ name, issueType: 'Task', labels: ['UI'], subtasks: [], ...extra });

test('preset: 고친 프리셋인데 그사이 남이 고쳤으면 overwrote (누가 · 언제), 서버보다 1ms 뒤를 floor 로', () => {
    const server = [P('A', { updatedAt: 2000, updatedBy: '김정민', labels: ['UI'] })];
    const [v] = U.checkPresetVersion(server, [], [P('A', { labels: ['UI', '아트'], updatedAt: 1500, baseUpdatedAt: 1000 })]);
    assert.deepEqual(v, { name: 'A', hasBase: true, base: 1000, changed: true, kind: 'overwrote', by: '김정민', at: 2000, floor: 2001 });
});

test('preset: 서버에 없고 그사이 지웠으면 deleted (되살림), 지운 표보다 늦게 읽었으면 판정 없이 새로 저장', () => {
    const tombs = [{ name: 'B', deletedAt: 3000 }, { name: 'B', deletedAt: 2800 }];
    const [late, fresh] = U.checkPresetVersion([], tombs, [P('B', { baseUpdatedAt: 2500, updatedAt: 9 }), P('C', { baseUpdatedAt: '0' })]);
    assert.equal(late.kind, 'deleted');
    assert.equal(late.at, 3000);
    assert.equal(late.floor, 3001);
    assert.equal(late.changed, true);
    assert.equal(fresh.kind, null);          // 새 프리셋 — 판정 없음
    assert.equal(fresh.changed, true);       // 그래도 시각은 서버가 찍는다
    const [after] = U.checkPresetVersion([], tombs, [P('B', { baseUpdatedAt: 3500, updatedAt: 1 })]);
    assert.equal(after.kind, null);
});

test('preset 경계: base 없음(옛 화면) · 읽은 그대로 들고 온 것(updatedAt === base) · 내용 같음은 판정도 시각 찍기도 없음', () => {
    const server = [P('A', { updatedAt: 2000, updatedBy: '김정민' })];
    const out = U.checkPresetVersion(server, [{ name: 'A', deletedAt: 1 }], [
        P('A', { labels: ['다름'], updatedAt: 999 }),                       // 옛 화면 탭
        P('A', { labels: ['다름'], updatedAt: 1000, baseUpdatedAt: 1000 }), // 고치지 않고 들고 옴
        P('A', { updatedAt: 1700, baseUpdatedAt: '1000', updatedBy: '딴사람' }), // 고쳤지만 내용이 서버와 같음 (문자열 base)
    ]);
    assert.deepEqual(out.map(v => [v.hasBase, v.base, v.changed, v.kind]), [[false, null, false, null], [true, 1000, false, null], [true, 1000, false, null]]);
});

test('preset 오류: 객체가 아닌 줄은 null, 숫자가 아닌 base 는 base 없음으로 본다', () => {
    const out = U.checkPresetVersion(null, null, [null, 'x', P('A', { baseUpdatedAt: 'abc' }), P('B', { baseUpdatedAt: '' })]);
    assert.equal(out[0], null);
    assert.equal(out[1], null);
    assert.equal(out[2].hasBase, false);
    assert.equal(out[3].hasBase, false);
    assert.deepEqual(U.checkPresetVersion([], [], undefined), []);
});

test('preset: 내용 견주기는 칸 순서 · 판 칸(updatedAt · updatedBy · baseUpdatedAt)을 보지 않는다', () => {
    const a = { name: 'A', labels: ['x'], watcher: { b: 1, a: 2 }, updatedAt: 1, updatedBy: 'p' };
    const b = { watcher: { a: 2, b: 1 }, updatedAt: 9, labels: ['x'], name: 'A', baseUpdatedAt: 3 };
    assert.equal(U.presetContentKey(a), U.presetContentKey(b));
    assert.notEqual(U.presetContentKey(a), U.presetContentKey({ ...b, labels: ['y'] }));
});
