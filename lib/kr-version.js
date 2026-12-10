'use strict';
/* 국내 지라 '수정버전 생성' 메뉴 로직 (op: version) — 단건 · 일괄(그 달 목요일마다).

   무엇: preview(input, ctx) → Plan, run(plan, ctx) → Result (계약 C8).
         input = { mode: 'single', projectKey?, name, description?, startDate?, releaseDate? }
               | { mode: 'bulk', projectKey?, milestone, suffix?, year, month, skip?: [버전 이름] }
         일괄 이름은 `<마일스톤>_<YYMMDD>_<접미사>` (접미사 없으면 '정기점검'), 출시일은 그 목요일.
   왜:   화면(index.html createNewVersion · generateBulkVersionList · createBulkVersions)과
         봇(U11)이 같은 규칙으로 같은 요청을 보내게 한 곳에 둔다. 비교 시험: tests/kr-version.test.js.
         이미 있는 버전은 미리보기에서 막고(blocked) 실행에서 건너뛴다. 실행은 버전 목록을 다시 읽어 판단한다(BR1.3).
         (화면 단건은 확인 없이 보내 지라가 400 으로 거절한다 — lib 는 보내지 않고 건너뜀. code-summary 참고)
         순서 바꾸기(drag → /version/{id}/move)는 화면에만 남긴다(봇 범위 밖).
   쓰는 법: const V = require('./kr-version.js');  // 브라우저: window.AutoJiraKrVersion
            const plan = await V.preview({ mode: 'bulk', milestone: 'M41', year: 2025, month: 11 }, { fetch });
            const result = await V.run(plan, { fetch, shouldCancel, onProgress }); */
(function (global) {
    const isNode = typeof module !== 'undefined' && module.exports;
    const R = isNode ? require('./kr-run.js') : global.AutoJiraKrRun;
    const JF = isNode ? require('./jira-fetch.js') : global.AutoJiraFetch;

    const OP = 'version';
    const DEFAULT_PROJECT = 'PM';
    const DEFAULT_SUFFIX = '정기점검';

    // 그 달의 목요일 날짜들 (index.html getThursdays 와 같음)
    function getThursdays(y, m) {
        const r = [];
        const d = new Date(y, m - 1, 1);
        while (d.getMonth() === m - 1) {
            if (d.getDay() === 4) r.push(d.getDate());
            d.setDate(d.getDate() + 1);
        }
        return r;
    }

    // 일괄 이름 · 날짜 (index.html generateBulkVersionList 와 같음)
    function bulkVersionNames({ milestone, suffix, year, month }) {
        const ms = String(milestone || '').trim();
        const sfx = String(suffix || '').trim() || DEFAULT_SUFFIX;
        const y = Number(year);
        const m = Number(month);
        return getThursdays(y, m).map(d => {
            const mm = String(m).padStart(2, '0');
            const dd = String(d).padStart(2, '0');
            const yy = String(y).slice(2);
            return { name: `${ms}_${yy}${mm}${dd}_${sfx}`, date: `${y}-${mm}-${dd}` };
        });
    }

    // 입력을 정리한다. 잘못되면 사람이 읽을 글로 던진다
    function normalizeInput(input) {
        const i = input || {};
        const mode = i.mode === 'bulk' ? 'bulk' : i.mode === 'single' || i.mode == null ? 'single' : null;
        if (!mode) throw new Error(`수정버전: 모르는 방식입니다 (${i.mode}). single 또는 bulk 로 주세요.`);
        const projectKey = String(i.projectKey || DEFAULT_PROJECT).trim();
        if (mode === 'single') {
            const name = String(i.name || '').trim();
            if (!name) throw new Error('버전 이름을 입력하세요.');
            const out = { mode, projectKey, name };
            const description = String(i.description || '').trim();
            if (description) out.description = description;
            if (i.startDate) out.startDate = String(i.startDate);
            if (i.releaseDate) out.releaseDate = String(i.releaseDate);
            return out;
        }
        const milestone = String(i.milestone || '').trim();
        if (!milestone) throw new Error('마일스톤을 입력하세요.');
        const year = Number(i.year);
        const month = Number(i.month);
        if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new Error('연도 · 월을 확인하세요.');
        if (!getThursdays(year, month).length) throw new Error('해당 월에 목요일이 없습니다.');
        return { mode, projectKey, milestone, suffix: String(i.suffix || '').trim(), year, month, skip: Array.isArray(i.skip) ? i.skip.map(String) : [] };
    }

    // 만들 버전 후보 — { name, body }
    function candidates(input) {
        if (input.mode === 'single') {
            const body = { name: input.name, project: input.projectKey };
            if (input.description) body.description = input.description;
            if (input.startDate) body.startDate = input.startDate;
            if (input.releaseDate) body.releaseDate = input.releaseDate;
            return [{ name: input.name, body }];
        }
        const skip = new Set(input.skip);
        return bulkVersionNames(input)
            .filter(v => !skip.has(v.name))
            .map(v => ({ name: v.name, body: { name: v.name, project: input.projectKey, releaseDate: v.date } }));
    }

    // 프로젝트 버전 이름들. 못 읽으면 null (화면도 못 읽으면 빈 목록으로 보고 진행한다)
    async function readVersionNames(send, projectKey) {
        try {
            const r = await send({ method: 'GET', path: '/rest/api/3/project/' + projectKey + '/versions' });
            if (r.ok && Array.isArray(r.data)) return new Set(r.data.map(v => v.name));
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            if (typeof console !== 'undefined') console.warn('[AUTOJIRA] 버전 목록 조회 실패:', e && e.message);
        }
        return null;
    }

    const toRequest = c => ({ method: 'POST', path: '/rest/api/3/version', body: c.body, item: c.name });

    async function preview(input, ctx) {
        const inp = normalizeInput(input);
        const s = R.previewSession(ctx, OP);
        const have = await readVersionNames(s.send, inp.projectKey);
        const list = candidates(inp);
        const items = list.map(c => ({
            key: null,
            summary: c.name,
            change: { ...c.body },
            note: have == null ? '버전 목록을 읽지 못해 이미 있는지 확인하지 못했습니다' : have.has(c.name) ? '이미 있음 — 건너뜀' : null,
        }));
        const todo = list.filter(c => !(have && have.has(c.name)));
        let blocked = null;
        if (!list.length) blocked = '만들 버전이 없습니다 (모두 뺐습니다).';
        else if (!todo.length) blocked = inp.mode === 'single' ? `이미 있는 버전입니다: ${inp.name}` : '모두 이미 있는 버전입니다.';
        return R.makePlan(OP, inp, items, todo.map(toRequest), blocked);
    }

    async function runPlan(plan, ctx) {
        const inp = normalizeInput(R.inputOf(plan, OP));   // plan.request 는 보지 않는다
        const check = JF.guard(OP);
        const s = R.session(ctx, check);
        const have = await readVersionNames(s.send, inp.projectKey);
        const list = candidates(inp);
        const skipped = list.filter(c => have && have.has(c.name)).map(c => ({ item: c.name, reason: '이미 있는 버전' }));
        const todo = list.filter(c => !(have && have.has(c.name)));
        const result = await R.runRequests(todo.map(toRequest), ctx, check);
        result.skipped = skipped.concat(result.skipped);
        if (have == null) result.ok.forEach(o => { o.note = '버전 목록을 읽지 못해 이미 있는지 확인하지 않고 보냄'; });
        return result;
    }
    // 허용 밖 요청은 예외가 아니라 Result.aborted 로 돌려준다 (2026-11-25 U11 BR6.2 — 봇 서버가 결과 글로 알린다)
    const run = R.catchForbidden(runPlan);

    const api = { OP, preview, run, getThursdays, bulkVersionNames, normalizeInput };
    if (isNode) module.exports = api;
    else if (global) global.AutoJiraKrVersion = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
