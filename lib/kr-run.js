'use strict';
/* 국내 지라 메뉴 실행기 — 여러 건을 차례로 보내고 성공 · 실패 · 건너뜀 · 취소 · 중단을 나눠 돌려준다.

   무엇: runRequests(requests, ctx, guardFn) 는 요청 목록을 순서대로 보낸다.
         - refs: 앞 요청의 응답 값(예: 만든 상위 키)을 뒤 요청의 경로 · 본문에 끼운다 (BR1.3)
         - 앞 요청이 실패하면 그 값을 쓰는 뒤 요청은 보내지 않고 skipped(이유: 상위 실패)
         - ctx.shouldCancel() 이 참이면 멈추고 Result.cancelled = { done, remaining } (BR3.3)
         - 허용 표 밖 요청이면 보내지 않고 멈추고 Result.aborted (BR1.4). 403 은 opts.abortOn403 일 때만 멈춤 (BR3.2)
         - 지라 401(토큰 거절)이면 그 자리에서 나머지를 멈추고 Result.aborted { reason: '지라 토큰 거절', status: 401 }
           (2026-11-25 U11 BR2.1: 봇 실행은 누른 사람 토큰으로 간다 — 거절된 토큰으로 남은 줄을 계속 보내지 않는다)
         - Result.writesOk = 성공한 쓰기(POST · PUT, 뒤따르는 레이블 · 와쳐 PUT 포함) 수. 봇 서버가 '쓰기 0건 막힘' 을 가린다
         - 하나 실패해도 나머지는 계속 (지금 화면과 같음). 실패 이유는 parseJiraErrorMsg 꼴
         그 밖에 메뉴 lib 가 같이 쓰는 것: sendRequest · ensureLabels · applyWatchers(와쳐 · 그룹 와쳐) · newResult.
   왜:   메뉴마다 같은 '여러 건 보내기' 를 따로 짜면 결과 꼴과 취소 · 중단 처리가 어긋난다.
         와쳐 지정은 화면 원본(applyWatchersToIssue)과 같은 요청 순서를 내야 비교 시험(BR2.1)이 맞는다.
   쓰는 법:
     const R = require('./kr-run.js');   // 브라우저: window.AutoJiraKrRun
     const result = await R.runRequests([
         { method: 'POST', path: '/rest/api/3/issue', body: { fields: {…} }, item: '상위' },
         { method: 'POST', path: '/rest/api/3/issue', body: { fields: { parent: { key: null } } }, item: '하위',
           refs: [{ at: 'body.fields.parent.key', ref: 0, field: 'key' }], after: [{ type: 'labels', labels: ['UI'] }] },
     ], { fetch: jiraFetch, shouldCancel, onProgress }, guard('bulk-create'));
   요청 한 건 꼴: { method, path, body?, item, key?, refs?, after?, note?, skipReason?, failType?, failParent?, failPrefix? }
     after: 만든 뒤 이어서 할 일 — { type: 'labels', labels } (레이블 보정) · { type: 'watchers', ids, groups, report } */
(function (global) {
    const isNode = typeof module !== 'undefined' && module.exports;
    const U = isNode ? require('./utils.js') : global.AutoJiraUtils;
    const JF = isNode ? require('./jira-fetch.js') : global.AutoJiraFetch;

    function pickLogger() {
        if (global && global.AutoJiraLogger) return global.AutoJiraLogger;
        return { warn: (...a) => { if (typeof console !== 'undefined') console.warn('[AUTOJIRA]', ...a); } };
    }
    const log = pickLogger();

    function newResult() {
        return { ok: [], failed: [], skipped: [] };
    }

    // 응답 본문을 한 번만 읽는다 (진짜 Response 는 두 번 못 읽는다)
    async function readResponse(r) {
        let text = '';
        try {
            text = typeof r.text === 'function' ? await r.text() : '';
        } catch (e) {
            log.warn('지라 응답 본문을 읽지 못함:', e && e.message);
        }
        let data = null;
        if (text) {
            try { data = JSON.parse(text); } catch (e) { data = null; }
        }
        return { ok: Boolean(r.ok), status: r.status, data, text };
    }

    // 요청 한 건. 허용 표 확인(guardFn) 뒤 보낸다. 허용 밖이면 ForbiddenRequest 를 던진다
    async function sendRequest(fetchFn, req, guardFn) {
        const method = String(req.method || 'GET').toUpperCase();
        if (guardFn) guardFn(method, req.path);
        const opts = { method };
        if (req.body !== undefined) opts.body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
        if (req.noRetry) opts.noRetry = true;
        const r = await fetchFn(req.path, opts);
        return readResponse(r);
    }

    // 'body.fields.parent.key' 같은 자리에 값을 넣는다
    function setAt(target, at, value) {
        const parts = String(at).split('.');
        let o = target;
        for (let i = 0; i < parts.length - 1; i++) {
            if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
            o = o[parts[i]];
        }
        o[parts[parts.length - 1]] = value;
    }

    // refs 를 앞 응답 값으로 채운 요청 사본. 앞 요청이 성공하지 않았으면 blockedBy 에 그 순번
    function resolveRefs(req, states) {
        if (!req.refs || !req.refs.length) return { req, blockedBy: null };
        const copy = JSON.parse(JSON.stringify({ method: req.method, path: req.path, body: req.body }));
        for (const ref of req.refs) {
            const st = states[ref.ref];
            if (!st || st.status !== 'ok' || !st.data || st.data[ref.field || 'key'] == null) return { req, blockedBy: ref.ref };
            const value = st.data[ref.field || 'key'];
            if (ref.at === 'path') copy.path = String(copy.path).replace('{ref}', value);
            else setAt(copy, ref.at, value);
        }
        return { req: { ...req, ...copy }, blockedBy: null };
    }

    /* ── 레이블 보정 · 와쳐 (index.html ensureLabels · applyWatchersToIssue 와 같은 요청) ── */

    // 만든 뒤 레이블을 한 번 더 넣는다. 실패해도 티켓은 만들어졌으므로 알림만(화면도 삼키고 로그만 남긴다)
    async function ensureLabels(send, issueKey, labels) {
        if (!labels || !labels.length) return '';
        try {
            await send({ method: 'PUT', path: `/rest/api/3/issue/${issueKey}`, body: { fields: { labels } } });
            return '';
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            log.warn('레이블 설정 실패:', e && e.message);
            return '레이블 보정 실패: ' + (e && e.message);
        }
    }

    // 와쳐 필드 id 는 한 번 실행 안에서만 기억한다 (화면은 페이지가 열려 있는 동안 기억 — 실패는 기억 안 함)
    function newWatcherCache() {
        return { allFields: null, watchersField: null, groupsField: null };
    }
    async function fetchAllFields(send, cache) {
        if (cache.allFields) return cache.allFields;
        try {
            const r = await send({ method: 'GET', path: '/rest/api/3/field' });
            if (r.ok && Array.isArray(r.data)) { cache.allFields = r.data; return cache.allFields; }
            log.warn('필드 목록 조회 실패: HTTP', r.status);
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            log.warn('필드 목록 조회 실패:', e && e.message);
        }
        return null;
    }
    async function watchersFieldId(send, cache) {
        if (cache.watchersField) return cache.watchersField;
        const fields = await fetchAllFields(send, cache);
        if (!fields) return '';
        const f = fields.find(x => x.custom && !/group|그룹/i.test(x.name) && (x.name === 'Watchers' || x.name === '관찰자' || /^watchers?$/i.test(x.name)));
        if (f) cache.watchersField = f.id;
        return cache.watchersField || '';
    }
    async function groupsFieldId(send, cache) {
        if (cache.groupsField) return cache.groupsField;
        const fields = await fetchAllFields(send, cache);
        if (!fields) return '';
        const f = fields.find(x => x.custom && (/watchers?[\s_-]*groups?/i.test(x.name) || /관찰자[\s_-]*그룹/i.test(x.name) || x.name === 'Watchers_Groups' || x.name === '관찰자_그룹'));
        if (f) cache.groupsField = f.id;
        return cache.groupsField || '';
    }
    // 개별 와쳐는 Watchers 필드, 그룹은 Watchers_Groups 필드에 기존 값과 합쳐 넣는다. 돌려줌 {ok, error?}
    async function applyWatchers(send, issueKey, individualIds, groups, cache) {
        const ids = [...new Set((individualIds || []).filter(Boolean))];
        const grps = [...new Set((groups || []).filter(Boolean))];
        if (!ids.length && !grps.length) return { ok: true };
        const wField = await watchersFieldId(send, cache);
        const gField = await groupsFieldId(send, cache);
        if (ids.length && !wField) { const error = 'Watchers 커스텀 필드를 찾을 수 없습니다'; log.warn(error); return { ok: false, error }; }
        if (grps.length && !gField) { const error = 'Watchers_Groups 커스텀 필드를 찾을 수 없습니다'; log.warn(error); return { ok: false, error }; }
        const queryFields = [wField, gField].filter(Boolean).join(',');
        let existingIds = [];
        let existingGroups = [];
        if (queryFields) {
            try {
                const r = await send({ method: 'GET', path: `/rest/api/3/issue/${issueKey}?fields=${queryFields}` });
                if (r.ok && r.data) {
                    if (wField) { const v = r.data.fields && r.data.fields[wField]; if (Array.isArray(v)) existingIds = v.map(u => u.accountId).filter(Boolean); }
                    if (gField) { const v = r.data.fields && r.data.fields[gField]; if (Array.isArray(v)) existingGroups = v.map(g => g.name).filter(Boolean); }
                }
            } catch (e) {
                if (JF.isForbidden(e)) throw e;
                log.warn('기존 와쳐 조회 실패:', e && e.message);
            }
        }
        const fields = {};
        if (ids.length) fields[wField] = [...new Set([...existingIds, ...ids])].map(id => ({ accountId: id }));
        if (grps.length) fields[gField] = [...new Set([...existingGroups, ...grps])].map(name => ({ name }));
        try {
            const r = await send({ method: 'PUT', path: `/rest/api/3/issue/${issueKey}`, body: { fields } });
            if (!r.ok) { const error = `Watchers/Groups 업데이트 실패: ${String(r.text || '').slice(0, 200)}`; log.warn(error); return { ok: false, error }; }
            return { ok: true };
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            const error = `Watchers/Groups 업데이트 실패: ${e && e.message}`;
            log.warn(error);
            return { ok: false, error };
        }
    }

    // 만든 뒤 이어서 할 일 — 돌려주는 글은 Result.ok[].note 에 붙는다
    async function runAfter(step, key, send, cache) {
        if (step.type === 'labels') return ensureLabels(send, key, step.labels);
        if (step.type === 'watchers') {
            const w = await applyWatchers(send, key, step.ids, step.groups, cache);
            return w.ok ? '' : `와쳐 지정 실패(티켓은 만들어짐): ${w.error || '지정 실패'}`;
        }
        throw new Error(`모르는 후속 작업: ${step.type}`);
    }

    function progress(ctx, info) {
        if (typeof ctx.onProgress !== 'function') return;
        try {
            ctx.onProgress(info);
        } catch (e) {
            log.warn('진행 표시 실패:', e && e.message);
        }
    }

    function cancelled(ctx) {
        return typeof ctx.shouldCancel === 'function' && Boolean(ctx.shouldCancel());
    }

    // 실행 세션: 같은 fetch · 허용 표 · 와쳐 기억을 한 실행 안에서 함께 쓴다
    function session(ctx, guardFn) {
        if (!ctx || typeof ctx.fetch !== 'function') throw new TypeError('ctx.fetch(지라로 보낼 함수)가 필요합니다.');
        const send = req => sendRequest(ctx.fetch, req, guardFn);
        return { send, cache: newWatcherCache(), ctx };
    }

    // 실패 이유 — 지라 오류 JSON 을 사람이 읽을 짧은 글로
    function failReason(res, req) {
        return U.parseJiraErrorMsg(res.text || '', (req && req.failType) || '', (req && req.failParent) || '');
    }

    // 요청에 원래 줄 자리(row)가 있으면 결과에도 싣는다 — 화면이 줄마다 오류를 붙일 수 있게
    const withRow = (entry, base) => (base.row !== undefined ? { ...entry, row: base.row } : entry);

    const WRITE_METHODS = new Set(['POST', 'PUT']);
    const TOKEN_REJECTED = '지라 토큰 거절';
    const isUnauthorized = e => Boolean(e && e.status === 401);

    // 허용 밖 요청으로 멈춘 결과 — 메뉴 lib 의 run 바깥에서 ForbiddenRequest 를 잡아 돌려줄 때 (BR6.2)
    function forbiddenResult(e) {
        const r = newResult();
        r.aborted = { reason: '허용 밖 요청: ' + ((e && e.message) || ''), status: 0 };
        r.writesOk = 0;
        return r;
    }

    // run 을 감싼다: 안에서 던진 ForbiddenRequest 를 예외가 아니라 Result.aborted 로 (BR6.2). 그 밖 오류는 그대로 던진다
    function catchForbidden(runFn) {
        return async function guardedRun(plan, ctx) {
            try {
                return await runFn(plan, ctx);
            } catch (e) {
                if (!JF.isForbidden(e)) throw e;
                log.warn('허용 밖 요청이라 실행을 멈춤:', e.message);
                return forbiddenResult(e);
            }
        };
    }

    async function runRequests(requests, ctx, guardFn, opts = {}) {
        const s0 = session(ctx, guardFn);
        let writesOk = 0;
        // 성공한 쓰기를 센다 (뒤따르는 레이블 · 와쳐 PUT 까지 — 모두 같은 send 를 지난다)
        const countingSend = async req => {
            const r = await s0.send(req);
            if (r.ok && WRITE_METHODS.has(String(req.method || 'GET').toUpperCase())) writesOk++;
            return r;
        };
        const s = { ...s0, send: countingSend };
        const result = newResult();
        const push = (list, entry, base) => result[list].push(withRow(entry, base));
        const states = new Array(requests.length);
        const total = requests.length;
        let done = 0;
        for (let i = 0; i < requests.length; i++) {
            const base = requests[i];
            if (cancelled(ctx)) { result.cancelled = { done, remaining: total - i }; break; }
            const { req, blockedBy } = resolveRefs(base, states);
            if (blockedBy !== null) {
                states[i] = { status: 'skipped' };
                push('skipped', { item: base.item, reason: base.skipReason || '상위 실패' }, base);
                done++;
                progress(ctx, { done, total, item: base.item, status: 'skipped' });
                continue;
            }
            let res;
            try {
                res = await s.send(req);
            } catch (e) {
                if (JF.isForbidden(e)) {
                    states[i] = { status: 'aborted' };
                    result.aborted = { reason: '허용 밖 요청: ' + e.message, status: 0 };
                    break;
                }
                if (isUnauthorized(e)) {
                    // 앞에서 401 을 본 fetch 가 보내지 않고 던진 경우 — 이 줄도 보내지 않았다
                    states[i] = { status: 'aborted' };
                    result.aborted = { reason: TOKEN_REJECTED, status: 401 };
                    break;
                }
                states[i] = { status: 'failed' };
                push('failed', { item: base.item, reason: (e && e.message) || String(e), status: 0 }, base);
                done++;
                progress(ctx, { done, total, item: base.item, status: 'failed' });
                continue;
            }
            if (res.ok) {
                states[i] = { status: 'ok', data: res.data };
                const key = (res.data && res.data.key) || base.key || null;
                const entry = { item: base.item, key };
                const notes = [];
                try {
                    for (const step of base.after || []) {
                        const note = await runAfter(step, key, s.send, s.cache);
                        if (note) notes.push(note);
                    }
                } catch (e) {
                    if (!JF.isForbidden(e) && !isUnauthorized(e)) throw e;
                    if (notes.length) entry.note = notes.join(' / ');
                    push('ok', entry, base);
                    result.aborted = isUnauthorized(e) ? { reason: TOKEN_REJECTED, status: 401 } : { reason: '허용 밖 요청: ' + e.message, status: 0 };
                    break;
                }
                if (base.note) notes.unshift(base.note);
                if (notes.length) entry.note = notes.join(' / ');
                push('ok', entry, base);
                done++;
                progress(ctx, { done, total, item: base.item, status: 'ok' });
            } else {
                states[i] = { status: 'failed' };
                const reason = (base.failPrefix || '') + failReason(res, base);
                push('failed', { item: base.item, reason, status: res.status }, base);
                done++;
                progress(ctx, { done, total, item: base.item, status: 'failed' });
                if (res.status === 401) {
                    result.aborted = { reason: TOKEN_REJECTED, status: 401 };
                    break;
                }
                if (res.status === 403 && opts.abortOn403) {
                    result.aborted = { reason: '권한 부족(403): ' + reason, status: 403 };
                    break;
                }
            }
        }
        // 멈춘 뒤 남은 것: 취소 · 중단이면 따로 적고(cancelled/aborted), skipped 에는 넣지 않는다
        result.writesOk = writesOk;
        return result;
    }

    // 미리보기용: 읽기(GET)만 보내는 send. 쓰기가 섞이면 던진다 (BR1.2)
    function previewSession(ctx, op) {
        return session(ctx, JF.readOnlyGuard(op));
    }

    // Plan 꼴 (계약 C8). 보이기는 100줄까지
    const PLAN_MAX_ITEMS = 100;
    function makePlan(op, input, items, request, blocked) {
        const shown = items.slice(0, PLAN_MAX_ITEMS);
        return {
            op,
            items: shown,
            more: Math.max(0, items.length - shown.length),
            blocked: blocked || null,
            input: JSON.parse(JSON.stringify(input === undefined ? null : input)),
            request: request || [],
        };
    }

    // run 이 받은 plan 에서 입력만 꺼낸다 — plan.request 는 읽지 않는다 (BR1.3)
    function inputOf(plan, op) {
        if (!plan || typeof plan !== 'object') throw new Error('실행할 미리보기(plan)가 없습니다.');
        if (plan.op && plan.op !== op) throw new Error(`다른 작업의 미리보기입니다 (${plan.op} ≠ ${op}).`);
        if (!plan.input || typeof plan.input !== 'object') throw new Error('미리보기에 입력(input)이 없습니다 — 미리보기를 다시 만드세요.');
        return plan.input;
    }

    const api = {
        newResult, readResponse, sendRequest, resolveRefs, setAt,
        ensureLabels, applyWatchers, newWatcherCache, runAfter,
        session, previewSession, runRequests, failReason, cancelled, progress,
        makePlan, inputOf, PLAN_MAX_ITEMS,
        forbiddenResult, catchForbidden, TOKEN_REJECTED,
    };
    if (isNode) module.exports = api;
    else if (global) global.AutoJiraKrRun = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
