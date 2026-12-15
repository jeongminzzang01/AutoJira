'use strict';
/* 국내 지라 '정기점검 생성' 메뉴 로직 (op: maint) — 빌드 에픽(1~3차 …) + 주간 Task · Sub-task 를 한 수정버전에 만든다.

   무엇: preview(input, ctx) → Plan, run(plan, ctx) → Result (계약 C8).
         input = { projectKey?, version, date: 'YYYY-MM-DD', reporterId?, autoDate?: 날짜를 Task 제목에 붙일지,
                   loadExistingEpics?: 그 버전의 기존 에픽을 먼저 불러와 차수를 비울지(화면 [기존 에픽 불러오기]),
                   epics: [{ label, checked, ordinal?, dateOverride?, existing?, jiraKey?, summary? }],   // 화면 maintItems
                   weekly: [{ category, enabled, assignee, reporter?, labels, comps, watchers, groups, _custom?,
                              subs: [{ name, enabled, assignee, reporter?, labels, comps, watchers, groups, _custom?, prefix?, _title? }] }] } // 화면 weeklyState
         계산은 화면 원본과 같다 — 에픽 제목 · 납품일(recalcMaintItems: 1차 월 · 2차 화 · 3차+ 수), Task · Sub 제목(_wkSubPfx · _wkFixTitle),
         이미 있는 것 가리기(utils.planMaintCreation — 같은 수정버전 안에서 같은 제목), 요청 본문(createMaintAllTickets).
         Task 가 실패하면 그 밑 Sub-task 는 보내지 않고 skipped(상위 Task 생성 실패로 만들지 않음).
   왜:   화면(index.html createMaintAllTickets · recalcMaintItems · fetchExistingMaintEpics)과 봇(U11)이 같은 요청을 보내게.
         실행은 미리보기 결과가 아니라 input 으로 이미 있는 것을 다시 읽어 계산한다(BR1.3).
         초안 보존(드래프트)은 화면 몫이다. 화면이 '방금 만든 것'(_maintMade)을 넘기려면 ctx.recentlyMade 에 준다.
         (날짜 'YYYY-MM-DD' 를 new Date(…) 로 읽는 곳은 화면과 같게 둔다 — 이 PC(KST)에서 같은 값이 나온다)
   쓰는 법: const M = require('./kr-maint.js');   // 브라우저: window.AutoJiraKrMaint
            const weekly = M.buildWeeklyState(M.weeklyTemplateOf(config));   // 서버 config.json 의 고정 항목, 없으면 화면과 같은 기본값
            const plan = await M.preview({ version: 'M41_251127_정기점검', date: '2025-11-27', epics: [{ label: '…', checked: true }], weekly }, { fetch });
            const result = await M.run(plan, { fetch, shouldCancel, onProgress }); */
(function (global) {
    const isNode = typeof module !== 'undefined' && module.exports;
    const U = isNode ? require('./utils.js') : global.AutoJiraUtils;
    const R = isNode ? require('./kr-run.js') : global.AutoJiraKrRun;
    const JF = isNode ? require('./jira-fetch.js') : global.AutoJiraFetch;

    const OP = 'maint';
    const DEFAULT_PROJECT = 'PM';
    // 기본 담당자 — index.html DEFAULT_ASSIGNEE(손정아)와 같아야 한다 (kr-maint.test.js 가 견준다)
    const DEFAULT_ASSIGNEE = '614be51f47a8b5006f90954b';
    const DEFAULT_ASSIGNEE_NAME = '손정아';
    /* 주간 고정 항목 기본값 — index.html WEEKLY_TEMPLATE 과 같아야 한다 (kr-maint.test.js 가 harness 로 견준다 — 화면이 바뀌면 깨진다).
       서버 config.json 에 weeklyTemplate 이 없으면 화면(getWeeklyTemplate)처럼 이것을 쓴다.
       (2026-11-25 U11 점검 R-01: 운영 config.json 에 weeklyTemplate 이 없어 봇 정기점검이 늘 막히던 것) */
    const KR_UI = '712020:3524fa82-3a5d-4529-bcf2-4c7145877718';   // 곽아름 — 리소스 줄 추천 담당
    const DEFAULT_WEEKLY_TEMPLATE = [
        { category: '상품', enabled: true, assignee: DEFAULT_ASSIGNEE, labels: ['기획데이터', '밸런스'], groups: ['NCKR_밸런스팀', 'MAD_PM'],
            subs: [
                { name: '상품 리소스', labels: ['UI', '기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀', 'NCKR_UI팀'], suggestName: '곽아름', suggestId: KR_UI },
                { name: '상품 데이터 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
                { name: '상품 데이터 - 신규 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
            ] },
        { category: '이벤트', enabled: true, assignee: DEFAULT_ASSIGNEE, labels: ['기획데이터', '밸런스'], groups: ['NCKR_밸런스팀', 'MAD_PM'],
            subs: [
                { name: '이벤트 리소스', labels: ['UI', '기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀', 'NCKR_UI팀'], suggestName: '곽아름', suggestId: KR_UI },
                { name: '제작 이벤트 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
                { name: '출석 이벤트 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
                { name: '특별 이벤트 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
                { name: '시즌 패스 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
                { name: '미션 이벤트 - 전체 서버', labels: ['기획데이터'], groups: ['MAD_PM', 'NCKR_밸런스팀'] },
            ] },
        { category: '이벤트 종료', enabled: true, assignee: DEFAULT_ASSIGNEE, labels: ['기획데이터', '밸런스'], groups: ['NCKR_밸런스팀', 'MAD_PM'], subs: [] },
        { category: '정기점검 공지용 확률 갱신', enabled: true, assignee: DEFAULT_ASSIGNEE, labels: ['기획데이터', '밸런스'], groups: ['NCKR_밸런스팀', 'MAD_PM'], subs: [] },
        { category: '월드 콘텐츠 매칭 및 시즌 데이터', enabled: true, assignee: DEFAULT_ASSIGNEE, labels: ['밸런스', '시스템'], groups: ['NCKR_밸런스팀', 'MAD_PM', 'NCKR_시스템팀'], subs: [] },
    ];
    // 쓸 고정 항목 — 서버에 저장한 것(config.weeklyTemplate)이 있으면 그것, 없으면 기본값 (화면 getWeeklyTemplate 과 같음). 늘 사본
    function weeklyTemplateOf(config) {
        const saved = config && config.weeklyTemplate;
        return clone(Array.isArray(saved) && saved.length ? saved : DEFAULT_WEEKLY_TEMPLATE);
    }
    const SEARCH_PAGES = 30;
    const DESC = () => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: '-' }] }] });
    const WHY_EXISTS = '이미 있음';
    const WHY_DUP = '목록에 같은 제목이 또 있음';
    const WHY_PARENT = '상위 Task 생성 실패로 만들지 않음';

    const clone = x => JSON.parse(JSON.stringify(x === undefined ? null : x));

    /* ── 고정 항목 → 이번 주 목록 (index.html buildWeeklyState 와 같음) ── */
    function buildWeeklyState(tpl) {
        return clone(tpl || []).map(t => ({
            ...t, enabled: t.on !== false,
            subs: (t.subs || []).map(s => ({ ...s, enabled: s.on !== false, assignee: s.suggestId || DEFAULT_ASSIGNEE, assigneeName: s.suggestName || DEFAULT_ASSIGNEE_NAME })),
        }));
    }

    /* ── 날짜 · 마일스톤 (index.html syncMaintBase · recalcMaintItems 와 같음) ── */
    function baseOf(version, date) {
        const ver = String(version || '').trim();
        const d = String(date || '');
        const thurDate = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + 'T00:00:00') : null;
        const ms = ver.match(/^(M\d+)/i);
        return { ver, date: d, thurDate, milestone: ms ? ms[1] : '' };
    }

    // 에픽 줄 제목 · 납품일 · 차수를 다시 셈한다. 받은 목록은 건드리지 않고 새 목록을 돌려준다
    function recalcEpics(epics, version, date) {
        const base = baseOf(version, date);
        const items = clone(epics || []);
        items.forEach(item => { if (!item.existing) item.version = base.ver; });
        items.forEach(item => {
            if (item.existing && item.ordinal === undefined) {
                const m = (item.summary || '').match(/(\d+)차/);
                item.ordinal = m ? parseInt(m[1], 10) : null;
            }
        });
        const used = new Set();
        items.forEach(item => { if (item.ordinal) used.add(item.ordinal); });
        let next = 1;
        items.forEach(item => {
            if (!item.existing && !item.ordinal) {
                while (used.has(next)) next++;
                item.ordinal = next;
                used.add(next);
                next++;
            }
        });
        let updateMm = '';
        let updateDd = '';
        if (base.date) {
            const uDate = new Date(base.date);
            updateMm = uDate.getMonth() + 1;
            updateDd = uDate.getDate();
        } else if (base.thurDate) {
            updateMm = base.thurDate.getMonth() + 1;
            updateDd = base.thurDate.getDate();
        }
        items.forEach(item => {
            if (item.existing) return;
            const ord = item.ordinal || 1;
            let d;
            if (item.dateOverride && /^\d{4}-\d{2}-\d{2}$/.test(item.dateOverride)) d = new Date(item.dateOverride + 'T00:00:00');
            else if (base.thurDate) {
                const dayOffset = Math.min(ord - 1, 2);   // 1→월, 2→화, 3+→수
                d = new Date(base.thurDate);
                d.setDate(d.getDate() - 3 + dayOffset);
            } else d = new Date();
            const yy = String(d.getFullYear()).slice(2);
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const prefix = base.milestone ? `[${base.milestone}] ` : '';
            item.summary = `${prefix}${updateMm}/${updateDd} ${ord}차 ${item.label}_${yy}${mm}${dd}`;
            item.date = `${d.getFullYear()}-${mm}-${dd}`;
        });
        return items;
    }

    // 차수 기준 정렬: 기존 먼저(없음 → 1차 → …), 그다음 신규 (index.html sortMaintItems 와 같음)
    function sortEpics(items) {
        return items.slice().sort((a, b) => {
            if (!!a.existing !== !!b.existing) return a.existing ? -1 : 1;
            const ao = a.ordinal == null ? -1 : a.ordinal;
            const bo = b.ordinal == null ? -1 : b.ordinal;
            if (ao !== bo) return ao - bo;
            return (a.date || '').localeCompare(b.date || '');
        });
    }

    // [기존 에픽 불러오기] 결과를 목록에 합친다 (index.html fetchExistingMaintEpics 와 같음). 지라 검색 결과 issues 를 받는다
    function mergeExistingEpics(epics, issues, version, date) {
        const base = baseOf(version, date);
        // 화면 목록은 늘 다시 센 제목을 들고 있다 — 봇이 준 목록(제목 없음)도 같게 한 번 센 뒤 견준다(다시 세도 같은 값)
        const list = epics && epics.length ? recalcEpics(epics, base.ver, base.date) : [];
        const have = new Set(list.filter(v => v.existing).map(v => v.jiraKey));
        const loaded = [];
        (issues || []).forEach(issue => {
            if (have.has(issue.key)) return;
            const summary = (issue.fields && issue.fields.summary) || '';
            const labelMatch = summary.match(/\d+차\s+(.+)$/);
            const dateMatch = summary.match(/(\d{1,2})\/(\d{1,2})/);
            let epicDate = '';
            if (dateMatch && base.thurDate) epicDate = `${base.thurDate.getFullYear()}-${String(dateMatch[1]).padStart(2, '0')}-${String(dateMatch[2]).padStart(2, '0')}`;
            loaded.push({ label: labelMatch ? labelMatch[1] : summary, checked: true, version: base.ver, existing: true, jiraKey: issue.key, summary, date: epicDate });
        });
        const front = [...list.filter(v => v.existing), ...loaded];
        const sameTitle = new Set(front.map(v => U.normSummary(v.summary)));
        const rest = list.filter(v => !v.existing && !sameTitle.has(U.normSummary(v.summary)));
        let items = recalcEpics([...front, ...rest], base.ver, base.date);
        items = sortEpics(items);
        items = recalcEpics(items, base.ver, base.date);
        return { epics: items, loaded: loaded.length, dropped: list.filter(v => !v.existing).length - rest.length };
    }

    /* ── 제목 (index.html _wkSubPfx · _wkFixTitle · createMaintAllTickets 와 같음) ── */
    const MS_RE = /^\[M\d+\]\s*/i;
    function subPrefix(s, prefix) {
        const p = s.prefix == null ? prefix : s.prefix;
        return prefix && /^\[M\d+\]\s*$/i.test(p) ? prefix : p;
    }
    function fixTitle(t, prefix) {
        return prefix && MS_RE.test(t) ? t.replace(MS_RE, prefix) : t;
    }
    function ymdSlash(date) {
        if (!date) return '';
        const d = new Date(date);
        return `${String(d.getFullYear()).slice(2)}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
    }

    // 입력 → 만들 것(제목까지). 잘못되면 화면 문구로 던진다
    function wantOf(input) {
        const i = input || {};
        const ver = String(i.version || '').trim();
        if (!ver) throw new Error('수정버전이 비어 있어 만들지 않았습니다. 「기본 정보」에서 수정버전을 골라 주세요.');
        const date = String(i.date || '');
        const epicsIn = Array.isArray(i.epics) ? i.epics : [];
        const epics = epicsIn.length ? recalcEpics(epicsIn, ver, date) : [];
        if (!date && epics.some(it => !it.existing && it.checked)) throw new Error('업데이트 날짜가 없어 만들지 않았습니다. 빌드 에픽 제목 · 납품일을 정할 수 없습니다.');
        const m = ver.match(/^(M\d+)/i);
        const prefix = m ? `[${m[1]}] ` : '';
        const taskDateStr = i.autoDate === true ? ymdSlash(date) : '';
        const head = prefix + (taskDateStr ? taskDateStr + ' ' : '');
        const epicWant = epics.filter(it => !it.existing && it.checked).map(it => {
            let s = it.summary || it.label || '';
            if (prefix && !s.match(/^\[M\d+\]/i)) s = prefix + s;
            return { summary: s, item: it };
        });
        const weekly = Array.isArray(i.weekly) ? i.weekly : [];
        const taskWant = weekly.filter(t => t && t.enabled).map(task => ({
            summary: head + task.category,
            task,
            subs: (task.subs || []).filter(s => s && s.enabled).map(sub => {
                const auto = sub._custom ? subPrefix(sub, prefix) + sub.name : head + sub.name;
                const title = (!sub._custom && typeof sub._title === 'string' && sub._title.length > 0) ? fixTitle(sub._title, prefix) : auto;
                return { summary: title, sub };
            }),
        }));
        if (!epicWant.length && !taskWant.length) throw new Error('생성할 항목이 없습니다.');
        return { ver, date, epics, epicWant, taskWant, reporterId: String(i.reporterId || ''), projectKey: String(i.projectKey || DEFAULT_PROJECT) };
    }

    // 이 수정버전에 든 티켓 전부 (읽기만). 다 못 읽으면 던진다 — 반쯤 보고 만들면 겹친다
    async function readVersionIssues(send, projectKey, ver) {
        const jql = `project=${projectKey} AND fixVersion="${ver.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
        const all = [];
        let token = '';
        for (let page = 0; page < SEARCH_PAGES; page++) {
            const q = `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary,issuetype,parent,subtasks&maxResults=100` + (token ? `&nextPageToken=${encodeURIComponent(token)}` : '');
            const r = await send({ method: 'GET', path: q });
            if (!r.ok) { const e = new Error(`지라 검색 실패 (${r.status})`); e.status = r.status; throw e; }
            const d = r.data || {};
            all.push(...(d.issues || []));
            if (d.isLast || !d.nextPageToken) return all;
            token = d.nextPageToken;
        }
        throw new Error('이 수정버전에 티켓이 너무 많아 다 읽지 못했습니다');
    }

    // [기존 에픽 불러오기] 의 검색 (index.html fetchExistingMaintEpics 와 같은 요청)
    async function readExistingEpics(send, ver) {
        // (2026-12-12 QA: 버전 이름의 \ · " 를 이스케이프 — readVersionIssues 와 같은 꼴)
        const jql = encodeURIComponent(`fixVersion="${String(ver).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" AND issuetype=Epic ORDER BY summary ASC`);
        const r = await send({ method: 'GET', path: `/rest/api/3/search/jql?jql=${jql}&fields=summary,fixVersions&maxResults=50` });
        if (!r.ok) throw new Error('기존 에픽 검색 실패: ' + String(r.text || r.status).slice(0, 200));
        return (r.data && r.data.issues) || [];
    }

    // 입력 정리 + (원하면) 기존 에픽 불러오기 → 만들 것
    async function prepare(input, send) {
        let inp = clone(input || {});
        if (inp.loadExistingEpics) {
            const ver = String(inp.version || '').trim();
            if (!ver) throw new Error('수정버전을 먼저 입력하세요.');
            const issues = await readExistingEpics(send, ver);
            if (issues.length) inp = { ...inp, epics: mergeExistingEpics(inp.epics, issues, ver, inp.date).epics };
        }
        return { inp, want: wantOf(inp) };
    }

    // 만들 것 + 이미 있는 것 → 요청 목록 · 건너뜀
    function buildRequests(want, existing) {
        const plan = U.planMaintCreation({ epics: want.epicWant, tasks: want.taskWant }, existing);
        const why = dup => (dup ? WHY_DUP : WHY_EXISTS);
        const reqs = [];
        const skipped = [];
        const fv = [{ name: want.ver }];
        const project = { key: want.projectKey };
        for (const e of plan.epics) {
            if (e.existingKey || e.dupInRun) { skipped.push({ item: e.summary, reason: why(e.dupInRun), key: e.existingKey || '', type: 'Epic' }); continue; }
            const fields = { project, summary: e.summary, issuetype: { name: 'Epic' }, priority: { name: 'High' }, description: DESC() };
            fields.fixVersions = fv;
            if (want.reporterId) fields.reporter = { accountId: want.reporterId };
            reqs.push({ method: 'POST', path: '/rest/api/3/issue', body: { fields }, item: e.summary, type: 'Epic' });
        }
        for (const t of plan.tasks) {
            const task = t.task;
            if (t.dupInRun) {
                skipped.push({ item: t.summary, reason: why(true), key: '', type: 'Task' });
                t.subs.forEach(s => skipped.push({ item: s.summary, reason: why(true), key: '', type: 'Sub-task' }));
                continue;
            }
            let parentRef = null;
            if (t.existingKey) {
                skipped.push({ item: t.summary, reason: why(false), key: t.existingKey, type: 'Task' });
            } else {
                const fields = { project, summary: t.summary, issuetype: { name: 'Task' }, priority: { name: 'Medium' }, description: DESC() };
                fields.fixVersions = fv;
                if (task.assignee) fields.assignee = { accountId: task.assignee };
                const rep = task.reporter || want.reporterId;
                if (rep) fields.reporter = { accountId: rep };
                if (task.labels && task.labels.length) fields.labels = task.labels;
                if (task.comps && task.comps.length) fields.components = task.comps.map(c => ({ name: c }));
                const after = [];
                if (task.labels && task.labels.length) after.push({ type: 'labels', labels: task.labels });
                after.push({ type: 'watchers', ids: task.watchers || [], groups: task.groups || [] });
                parentRef = reqs.length;
                reqs.push({ method: 'POST', path: '/rest/api/3/issue', body: { fields }, item: t.summary, type: 'Task', after });
            }
            for (const s of t.subs) {
                const sub = s.sub;
                if (s.existingKey || s.dupInRun) { skipped.push({ item: s.summary, reason: why(s.dupInRun), key: s.existingKey || '', type: 'Sub-task' }); continue; }
                const fields = { project, summary: s.summary, issuetype: { name: 'Sub-task' }, parent: { key: t.existingKey || null }, priority: { name: 'Medium' }, description: DESC() };
                fields.fixVersions = fv;
                fields.assignee = { accountId: sub.assignee || DEFAULT_ASSIGNEE };
                const rep = sub.reporter || want.reporterId;
                if (rep) fields.reporter = { accountId: rep };
                if (sub.labels && sub.labels.length) fields.labels = sub.labels;
                if (sub.comps && sub.comps.length) fields.components = sub.comps.map(c => ({ name: c }));
                const after = [];
                if (sub.labels && sub.labels.length) after.push({ type: 'labels', labels: sub.labels });
                after.push({ type: 'watchers', ids: sub.watchers || [], groups: sub.groups || [] });
                const req = { method: 'POST', path: '/rest/api/3/issue', body: { fields }, item: s.summary, type: 'Sub-task', after, skipReason: WHY_PARENT };
                if (parentRef !== null) req.refs = [{ at: 'body.fields.parent.key', ref: parentRef, field: 'key' }];
                reqs.push(req);
            }
        }
        return { reqs, skipped };
    }

    async function existingOf(send, want, recentlyMade) {
        const issues = await readVersionIssues(send, want.projectKey, want.ver);
        const made = (Array.isArray(recentlyMade) ? recentlyMade : []).filter(x => x && x.version === want.ver);
        return U.flattenIssuesForMaint(issues).concat(made);
    }

    const itemOf = r => ({
        key: null,
        summary: r.item,
        change: { type: r.type, parent: r.body.fields.parent ? (r.body.fields.parent.key || '(새 Task)') : null, fixVersion: r.body.fields.fixVersions[0].name },
        note: null,
    });

    async function preview(input, ctx) {
        const s = R.previewSession(ctx, OP);
        const { want } = await prepare(input, s.send);
        let existing;
        try {
            existing = await existingOf(s.send, want, ctx && ctx.recentlyMade);
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            return R.makePlan(OP, input, [], [], `이미 있는지 확인하지 못했습니다: ${e.message}`);
        }
        const { reqs, skipped } = buildRequests(want, existing);
        const items = [
            ...reqs.map(itemOf),
            ...skipped.map(k => ({ key: k.key || null, summary: k.item, change: { type: k.type }, note: k.reason + ' — 건너뜀' })),
        ];
        const blocked = reqs.length ? null : '모두 이미 있습니다. 새로 만들 것이 없습니다.';
        return R.makePlan(OP, input, items, reqs.map(r => ({ method: r.method, path: r.path, body: r.body, refs: r.refs || [] })), blocked);
    }

    async function runPlan(plan, ctx) {
        const check = JF.guard(OP);
        const s = R.session(ctx, check);
        const { want } = await prepare(R.inputOf(plan, OP), s.send);
        let existing;
        try {
            existing = await existingOf(s.send, want, ctx && ctx.recentlyMade);
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            const result = R.newResult();
            // 401 은 토큰 거절 — 봇 서버가 '연결 다시' 로 안내한다 (U11 BR2.1)
            result.aborted = e.status === 401
                ? { reason: R.TOKEN_REJECTED, status: 401 }
                : { reason: `이미 있는지 확인하지 못해 만들지 않았습니다: ${e.message}`, status: 0 };
            result.writesOk = 0;
            return result;
        }
        const { reqs, skipped } = buildRequests(want, existing);
        const result = await R.runRequests(reqs, ctx, check);
        // 화면이 '방금 만든 것' 으로 기억할 수 있게 유형 · 상위를 붙인다
        const byItem = new Map(reqs.map(r => [r.item, r]));
        result.ok.forEach(o => { const r = byItem.get(o.item); if (r) o.type = r.type; });
        result.skipped = skipped.map(k => ({ item: k.item, reason: k.reason, key: k.key, type: k.type })).concat(result.skipped);
        return result;
    }
    // 허용 밖 요청은 예외가 아니라 Result.aborted 로 돌려준다 (2026-11-25 U11 BR6.2)
    const run = R.catchForbidden(runPlan);

    const api = {
        OP, DEFAULT_ASSIGNEE, DEFAULT_WEEKLY_TEMPLATE, weeklyTemplateOf, preview, run,
        buildWeeklyState, recalcEpics, sortEpics, mergeExistingEpics, wantOf, buildRequests, subPrefix, fixTitle,
    };
    if (isNode) module.exports = api;
    else if (global) global.AutoJiraKrMaint = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
