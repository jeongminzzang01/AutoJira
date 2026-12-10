'use strict';
/* 배선 (BR2.3 · AC3.7.2) — 화면이 싣는 lib 파일이 서버 정적 목록에 빠짐없이 있는지, 새 lib 가 Node require 와
   브라우저 전역(window.AutoJira*) 둘 다로 내보내는지, npm test 가 새 시험을 줍는지.
   1단계(2026-11-25)에는 새 lib/kr-*.js 를 화면에 아직 싣지 않는다(화면 바꿔 끼우기는 2단계).
   2단계에서 index.html 에 <script src="lib/kr-…"> 를 넣으면 아래 '실린 순서 · 정적 목록' 시험이 바로 그 배선을 본다. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readIndexScripts, APP_DIR } = require('./harness/load-index.js');

const read = f => fs.readFileSync(path.join(APP_DIR, f), 'utf8');

// server.js 의 정적 파일 목록 ['lib/…', …].forEach(
function serverStaticList() {
    const m = read('server.js').match(/\[([^\]]*)\]\.forEach\(\s*f\s*=>/);
    assert.ok(m, 'server.js 에서 정적 파일 목록을 찾지 못했습니다');
    return [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1]);
}

// 새 lib 와 그 전역 이름 · 앞에 실려야 하는 것
const NEW_LIBS = [
    { file: 'lib/jira-fetch.js', global: 'AutoJiraFetch', needs: [] },
    { file: 'lib/kr-run.js', global: 'AutoJiraKrRun', needs: ['lib/utils.js', 'lib/jira-fetch.js'] },
    { file: 'lib/kr-version.js', global: 'AutoJiraKrVersion', needs: ['lib/kr-run.js', 'lib/jira-fetch.js'] },
    { file: 'lib/kr-bulk.js', global: 'AutoJiraKrBulk', needs: ['lib/utils.js', 'lib/kr-run.js', 'lib/jira-fetch.js'] },
    { file: 'lib/kr-maint.js', global: 'AutoJiraKrMaint', needs: ['lib/utils.js', 'lib/kr-run.js', 'lib/jira-fetch.js'] },
    { file: 'lib/kr-create.js', global: 'AutoJiraKrCreate', needs: ['lib/utils.js', 'lib/kr-run.js', 'lib/jira-fetch.js'] },
];

test('wiring: index.html 이 싣는 lib 는 모두 server.js 정적 목록에 있고 파일도 있다', () => {
    const { libs } = readIndexScripts();
    const list = serverStaticList();
    assert.ok(libs.length >= 3);
    for (const f of libs) {
        assert.ok(list.includes(f), `${f} 가 server.js 정적 목록에 없습니다 — 화면에서 404`);
        assert.ok(fs.existsSync(path.join(APP_DIR, f)), `${f} 파일이 없습니다`);
    }
    for (const f of list) assert.ok(fs.existsSync(path.join(APP_DIR, f)), `정적 목록의 ${f} 파일이 없습니다`);
});

test('wiring: 화면에 실린 새 lib 는 필요한 lib 뒤에 실린다 (2단계 배선 검사 — 지금은 안 실림)', () => {
    const { libs } = readIndexScripts();
    for (const lib of NEW_LIBS) {
        const at = libs.indexOf(lib.file);
        if (at < 0) continue;   // 1단계: 아직 화면에 안 실음
        for (const need of lib.needs) {
            const n = libs.indexOf(need);
            assert.ok(n >= 0 && n < at, `${lib.file} 보다 먼저 ${need} 를 실어야 합니다`);
        }
    }
    // subtask-move 의 C8 겉은 jira-fetch · kr-run 을 부를 때 찾는다 — 둘 없이도 화면은 뜬다(kr-subtask-wrap 시험)
    assert.ok(libs.includes('lib/subtask-move.js'));
});

test('wiring: 새 lib 는 Node require 와 브라우저 전역(window.AutoJira*) 둘 다로 내보낸다', () => {
    // 브라우저처럼: module 이 없는 컨텍스트에 차례로 싣는다
    const ctx = vm.createContext({ console: { warn() {}, log() {} }, setTimeout, clearTimeout, URL, encodeURIComponent });
    vm.runInContext('this.window = this;', ctx);
    for (const f of ['lib/logger.js', 'lib/utils.js', ...NEW_LIBS.map(l => l.file), 'lib/subtask-move.js']) {
        vm.runInContext(read(f), ctx, { filename: f });
    }
    for (const lib of NEW_LIBS) {
        const viaNode = require(path.join(APP_DIR, lib.file));
        const viaBrowser = ctx[lib.global];
        assert.ok(viaBrowser, `${lib.file} 가 window.${lib.global} 로 안 나옵니다`);
        assert.deepEqual(Object.keys(viaBrowser).sort(), Object.keys(viaNode).sort(), lib.file);
        if (lib.file.startsWith('lib/kr-') && lib.file !== 'lib/kr-run.js') {
            assert.equal(typeof viaNode.preview, 'function', lib.file);
            assert.equal(typeof viaNode.run, 'function', lib.file);
            assert.match(lib.global, /^AutoJiraKr/);
        }
    }
    // 겉 함수도 전역에서 보인다
    assert.equal(typeof ctx.AutoJiraSubtaskMove.preview, 'function');
});

test('wiring: npm test 가 새 kr-*.test.js 를 줍는다 · 새 lib 에는 DELETE 를 보내는 곳이 없다', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.match(pkg.scripts.test, /node --test tests\/\*\.test\.js/);
    const tests = fs.readdirSync(path.join(APP_DIR, 'tests')).filter(f => /^kr-.*\.test\.js$/.test(f));
    assert.ok(tests.length >= 9, tests.join(','));
    for (const lib of NEW_LIBS) {
        assert.doesNotMatch(read(lib.file), /method:\s*['"]DELETE['"]/, `${lib.file} 에 DELETE 요청이 있습니다`);
    }
});
