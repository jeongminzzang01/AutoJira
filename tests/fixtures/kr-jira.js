'use strict';
/* 시험용 가짜 지라 — 화면 원본(harness)과 lib 에 **같은 응답**을 주려고 같이 쓴다.

   무엇: fakeJira(opts).respond(req) 가 { status, body } 를 돌려준다. 만든 티켓 키는 PM-1001 부터 차례로.
         recordingFetch(respond) 는 lib 쪽 ctx.fetch 로 쓸 기록 fetch(재시도 규칙을 씌움)를 만든다.
   왜:   비교 시험은 '같은 입력 · 같은 응답이면 같은 요청' 을 본다. 응답이 갈리면 비교가 헛것이 된다.
   쓰는 법:
     const a = fakeJira({ versions: [...] }), b = fakeJira({ versions: [...] });  // 원본용 · lib 용 따로(키 차례가 같게)
     const h = loadIndex({ responses: a.respond });
     const rec = recordingFetch(b.respond);  await lib.run(plan, { fetch: rec.fetch });  rec.calls
   rules: [{ method, path: RegExp, status, body, headers, times }] 가 먼저 걸린다(times 만큼만). */
const { makeJiraFetch } = require('../../lib/jira-fetch.js');
const { makeResponse } = require('../harness/load-index.js');

// 지라 필드 목록 — 와쳐 · 그룹 와쳐 커스텀 필드가 있다
const FIELDS = [
    { id: 'summary', name: 'Summary', custom: false },
    { id: 'customfield_10100', name: 'Watchers', custom: true },
    { id: 'customfield_10200', name: 'Watchers_Groups', custom: true },
];

function fakeJira({ versions = [], issues = {}, search = null, fields = FIELDS, rules = [], firstKey = 1001, project = 'PM', api = null } = {}) {
    let next = firstKey;
    const ruleState = rules.map(r => ({ ...r, left: r.times == null ? Infinity : r.times }));
    const made = [];
    function respond(req) {
        // 서버 주소(/api/…) — 시험이 api 응답을 주면 그것, 아니면 404
        if (req.api) return typeof api === 'function' ? api(req) : { status: 404, body: { error: 'api 없음' } };
        for (const r of ruleState) {
            if (r.left <= 0) continue;
            if (r.method && r.method !== req.method) continue;
            if (r.path && !r.path.test(req.path)) continue;
            if (r.when && !r.when(req)) continue;
            r.left--;
            if (r.error) return new Error(r.error);
            return { status: r.status, body: typeof r.body === 'function' ? r.body(req) : r.body, headers: r.headers };
        }
        const p = req.path;
        if (req.method === 'POST' && p === '/rest/api/3/issue') {
            const key = `${project}-${next++}`;
            made.push({ key, fields: req.body && req.body.fields });
            return { status: 201, body: { id: String(next), key, self: `https://example/rest/api/3/issue/${key}` } };
        }
        if (req.method === 'POST' && p === '/rest/api/3/version') {
            return { status: 201, body: { id: String(next++), name: req.body && req.body.name, project: req.body && req.body.project } };
        }
        if (req.method === 'GET' && /^\/rest\/api\/3\/project\/[^/]+\/versions/.test(p)) return { status: 200, body: versions };
        if (req.method === 'GET' && p === '/rest/api/3/field') return { status: 200, body: fields };
        // 화면이 다시 그리며 읽는 목록들 (lib 은 안 부른다) — 꼴만 맞춰 준다
        if (req.method === 'GET' && /^\/rest\/api\/3\/project\/[^/]+\/components/.test(p)) return { status: 200, body: [] };
        if (req.method === 'GET' && p.startsWith('/rest/api/3/label')) return { status: 200, body: { values: [] } };
        if (req.method === 'GET' && p.startsWith('/rest/api/3/groups/picker')) return { status: 200, body: { groups: [] } };
        if (req.method === 'GET' && p.startsWith('/rest/api/3/user/search')) return { status: 200, body: [] };
        if (req.method === 'GET' && p.startsWith('/rest/api/3/search/jql')) {
            const body = typeof search === 'function' ? search(req) : { issues: search || [], isLast: true };
            return { status: 200, body };
        }
        const m = p.match(/^\/rest\/api\/3\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)(\?.*)?$/);
        if (m && req.method === 'GET') {
            const it = issues[m[1]];
            return it ? { status: 200, body: it } : { status: 404, body: { errorMessages: ['이슈가 없습니다'] } };
        }
        if (m && req.method === 'PUT') {
            // 부모 옮기기는 기억한다 — 서브태스크 이동은 옮긴 뒤 다시 읽어 확인한다
            const it = issues[m[1]];
            if (it && req.body && req.body.fields && req.body.fields.parent) it.fields.parent = { ...req.body.fields.parent };
            return { status: 204, body: '' };
        }
        return { status: 200, body: {} };
    }
    return { respond, made };
}

// lib 쪽 ctx.fetch — 요청을 기록하고, 재시도 규칙(lib/jira-fetch.js)을 씌운다. 기다림은 바로 넘어간다
function recordingFetch(respond, { retry = true } = {}) {
    const calls = [];
    const sleeps = [];
    const raw = async (path, opts = {}) => {
        const method = String(opts.method || 'GET').toUpperCase();
        let body;
        if (opts.body !== undefined) { try { body = JSON.parse(opts.body); } catch (e) { body = opts.body; } }
        const req = { method, path, body, api: false };
        calls.push({ method, path, body });
        const r = await respond(req);
        if (r instanceof Error) throw r;
        return makeResponse(r || {});
    };
    const fetch = retry ? makeJiraFetch(raw, { sleep: async ms => { sleeps.push(ms); }, logger: { warn() {} } }) : raw;
    return { fetch, calls, sleeps };
}

// 비교용: 쓰기(GET 아닌 것)만. 화면은 만든 뒤 목록을 다시 그리느라 GET 을 더 보낸다
const writesOf = calls => calls.filter(c => c.method !== 'GET');
/* 비교용: 화면이 결과를 그린 뒤 자동완성 목록을 다시 채우려고 읽는 GET 을 뺀 것
   (버전 · 컴포넌트 · 레이블 · 그룹 · 사람 검색 — 업무 요청이 아니고, lib 은 부르지 않는다) */
const SCREEN_LISTS = /^\/rest\/api\/3\/(project\/[^/]+\/(versions|components)|label|groups\/picker|user\/search)(\?|$)/;
const withoutScreenRefresh = calls => calls.filter(c => !(c.method === 'GET' && SCREEN_LISTS.test(c.path)));

module.exports = { fakeJira, recordingFetch, writesOf, withoutScreenRefresh, FIELDS };
