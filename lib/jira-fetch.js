'use strict';
/* 지라 요청 하나 보내기 — 재시도 규칙(BR3.1)과 메뉴별 허용 요청 표(BR1.4).

   무엇: makeJiraFetch(rawFetch) 는 index.html 의 jiraFetch 와 같은 재시도 규칙을 씌운 fetch 를 돌려준다.
         guard(op) 는 메뉴(op)마다 보내도 되는 요청 꼴(메서드 + 경로)을 확인하고, 표 밖이면 ForbiddenRequest 를 던진다.
   왜:   화면(jiraFetch)과 서버(U11 봇 실행)가 재시도 규칙을 따로 들고 있으면 어긋난다. 규칙은 여기 하나다.
         봇이 넘긴 plan 으로 아무 지라 쓰기나 나가지 않게, 실행(run)은 op 표 밖 요청을 보내지 않고 멈춘다.
         DELETE 는 어느 op 에도 없다(서브태스크 되돌리기도 bulk move 길만 쓴다).
   쓰는 법:
     화면:  const jf = AutoJiraFetch.makeJiraFetch((p, o) => fetch(base + '/jira-proxy' + p, { ...o, headers: { ...머리글, 'Content-Type': 'application/json', ...(o.headers || {}) } }));
     서버:  const jf = makeJiraFetch((p, o) => fetch('https://' + domain + p, { ...o, headers: { Authorization: … } }));
     실행:  const check = guard('version'); check('POST', '/rest/api/3/version');   // 표 밖이면 던짐
   재시도(지금 jiraFetch 와 같음):
     - 429: 모든 메서드 다시. Retry-After(초) 를 지키고, 없으면 2^n 초. 한 번 기다림은 최대 30초, 최대 3번
     - 5xx · 네트워크 오류: GET · HEAD · PUT · DELETE 만 다시(2^n 초). POST 는 다시 안 함(두 벌 생성 위험)
     - opts.noRetry === true 면 다시 안 함 */
(function (global) {
    const MAX_RETRIES = 3;
    const MAX_DELAY_MS = 30000;
    const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);
    const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function pickLogger(logger) {
        if (logger) return logger;
        if (global && global.AutoJiraLogger) return global.AutoJiraLogger;
        return { warn: (...a) => { if (typeof console !== 'undefined') console.warn('[AUTOJIRA]', ...a); } };
    }

    function retryAfterSeconds(r) {
        try {
            return parseInt(r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('Retry-After') : '', 10);
        } catch (e) {
            return NaN;
        }
    }

    // rawFetch(path, opts) → Response. 돌려주는 함수의 꼴도 같다 (path, opts) → Response
    function makeJiraFetch(rawFetch, { sleep = defaultSleep, logger } = {}) {
        if (typeof rawFetch !== 'function') throw new TypeError('makeJiraFetch: 지라로 보낼 fetch 함수가 필요합니다.');
        const log = pickLogger(logger);
        return async function jiraFetch(path, opts = {}) {
            const method = String(opts.method || 'GET').toUpperCase();
            const isIdempotent = IDEMPOTENT.has(method);
            const maxRetries = opts.noRetry === true ? 0 : MAX_RETRIES;
            const { noRetry: _drop, ...fetchOpts } = opts;
            for (let attempt = 0; ; attempt++) {
                let r;
                try {
                    r = await rawFetch(path, fetchOpts);
                } catch (err) {
                    // 네트워크 오류: idempotent 메서드만 다시
                    if (isIdempotent && attempt < maxRetries) {
                        const delay = Math.pow(2, attempt) * 1000;
                        log.warn(`네트워크 오류, ${delay}ms 뒤 다시 (${attempt + 1}/${maxRetries}):`, err && err.message);
                        await sleep(delay);
                        continue;
                    }
                    throw err;
                }
                // 429 요청 제한: 모든 메서드 다시 (Retry-After 우선)
                if (r.status === 429 && attempt < maxRetries) {
                    const ra = retryAfterSeconds(r);
                    const delay = (isNaN(ra) ? Math.pow(2, attempt) : ra) * 1000;
                    log.warn(`요청 제한(429), ${delay}ms 뒤 다시 (${attempt + 1}/${maxRetries})`);
                    await sleep(Math.min(delay, MAX_DELAY_MS));
                    continue;
                }
                // 5xx: idempotent 메서드만 다시 (POST 는 두 벌 생성 위험)
                if (r.status >= 500 && r.status < 600 && isIdempotent && attempt < maxRetries) {
                    const delay = Math.pow(2, attempt) * 1000;
                    log.warn(`지라 서버 오류 ${r.status}, ${delay}ms 뒤 다시 (${attempt + 1}/${maxRetries})`);
                    await sleep(delay);
                    continue;
                }
                return r;
            }
        };
    }

    /* ── 메뉴별 허용 요청 표 (BR1.4) ───────────────────────────────
       지금 화면 코드가 실제로 보내는 꼴만 적는다(2026-11-25 index.html 기준). 경로는 /rest/api/3 이다.
       읽기(GET)에는 ?쿼리 가 붙어도 된다. 쓰기는 쿼리 없이 정확한 꼴만. */
    const KEY = '[A-Za-z][A-Za-z0-9_]*-\\d+';
    const Q = '(\\?.*)?';
    const P = s => new RegExp('^/rest/api/3/' + s + '$');
    const RULES = {
        issueGet: ['GET', P('issue/' + KEY + Q)],
        issuePut: ['PUT', P('issue/' + KEY)],
        issuePost: ['POST', P('issue')],
        search: ['GET', P('search/jql' + Q)],
        fields: ['GET', P('field')],
        versionsGet: ['GET', P('project/[^/?#]+/versions' + Q)],
        versionPost: ['POST', P('version')],
        issuetypes: ['GET', P('issuetype/project' + Q)],
        bulkMove: ['POST', P('bulk/issues/move')],
        bulkQueue: ['GET', P('bulk/queue/[^/?#]+')],
    };
    const ALLOW = {
        version: ['versionsGet', 'versionPost'],
        'bulk-edit': ['issueGet', 'issuePut'],
        maint: ['search', 'fields', 'issueGet', 'issuePost', 'issuePut'],
        'bulk-create': ['issueGet', 'fields', 'issuePost', 'issuePut'],
        'subtask-move': ['issueGet', 'search', 'issuetypes', 'issuePut', 'bulkMove', 'bulkQueue'],
        'subtask-undo': ['issueGet', 'issuePut', 'bulkMove', 'bulkQueue'],
    };
    const OPS = Object.keys(ALLOW);

    class ForbiddenRequest extends Error {
        constructor(op, method, path, why) {
            super(`허용 밖 요청이라 보내지 않았습니다 (${op}: ${method} ${path})${why ? ' — ' + why : ''}`);
            this.name = 'ForbiddenRequest';
            this.code = 'FORBIDDEN_REQUEST';
            this.op = op;
            this.method = method;
            this.path = path;
        }
    }
    const isForbidden = e => Boolean(e && e.code === 'FORBIDDEN_REQUEST');

    // op 의 허용 표로 (method, path) 를 확인하는 함수. 표 밖이면 ForbiddenRequest 를 던진다
    function guard(op) {
        const names = ALLOW[op];
        if (!names) throw new ForbiddenRequest(String(op), '-', '-', '모르는 작업 종류');
        const rules = names.map(n => RULES[n]);
        return function check(method, path) {
            const m = String(method || 'GET').toUpperCase();
            const p = String(path || '');
            if (m === 'DELETE') throw new ForbiddenRequest(op, m, p, 'DELETE 는 어느 작업에도 없습니다');
            if (!rules.some(([rm, re]) => rm === m && re.test(p))) throw new ForbiddenRequest(op, m, p);
            return true;
        };
    }

    // 미리보기 확인: 읽기(GET)만 (BR1.2)
    function readOnlyGuard(op) {
        return function check(method, path) {
            const m = String(method || 'GET').toUpperCase();
            if (m !== 'GET') throw new ForbiddenRequest(op, m, String(path || ''), '미리보기는 읽기만 합니다');
            return true;
        };
    }

    // fetch 앞에 확인을 끼운다 — 표 밖이면 보내지 않고 던진다
    function guardFetch(fetchFn, check) {
        if (typeof fetchFn !== 'function') throw new TypeError('지라로 보낼 fetch 함수(ctx.fetch)가 필요합니다.');
        return function guardedFetch(path, opts = {}) {
            try {
                check(opts.method || 'GET', path);
            } catch (e) {
                return Promise.reject(e);
            }
            return fetchFn(path, opts);
        };
    }

    const api = { makeJiraFetch, guard, readOnlyGuard, guardFetch, ForbiddenRequest, isForbidden, OPS, ALLOW, MAX_RETRIES, MAX_DELAY_MS };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else if (global) global.AutoJiraFetch = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
