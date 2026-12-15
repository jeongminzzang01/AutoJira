'use strict';
/* 국내 지라 'Jira 생성' 메뉴 로직 (op: bulk-create) — 세 탭을 input.mode 로 나눈다.

   무엇: preview(input, ctx) → Plan, run(plan, ctx) → Result (계약 C8).
     mode 'existing' (기존 티켓에 추가): 상위 하나 밑에 하위를 만들고, [KEY] 로 시작하는 줄은 그 티켓을 상위 밑으로 옮긴다.
       { mode, projectKey?, parentKey, parentTitle?, childType, fixVersion?, priority, reporterId?,
         common: { comps, labels, watchers, groups }, rows: ['줄 글' | { text, settings }] }
       - 상위 유형에 맞춰 자식 유형을 고친다(에픽 밑 Sub-task → Task, 그 밖 밑 Task → Sub-task, Sub-task 밑은 못 만듦)
       - 수정버전을 비우면 상위의 수정버전을 물려받는다. 제목은 상위 제목의 [M##] 를 물려받는다(parentTitle)
     mode 'new' (신규 티켓 생성): 줄마다 유형(Epic · Task · Sub-task). 수정버전은 공통 고정, 제목에 그 [M##] 를 붙인다.
       { mode, projectKey?, fixVersion, parentKey?, priority, assigneeId?, assigneeName?, reporterId?,
         common: { comps, labels, watchers, groups }, rows: [{ text, type, settings? }] }
     mode 'clone' (복제): 상위 줄마다 만들고 그 밑에 딸린 줄을 만든다. 모든 줄은 새 수정버전 하나로.
       { mode, projectKey?, newVersion, rows: [{ isParent, srcKey, parentSrcKey, type, summary, assignee?, component: 'a,b', labels: 'x,y' }] }
     줄 설정(settings) = 화면 jcRowSettings 한 칸: { useCommonDefaults, assignee, assigneeName, reporter, reporterName, comps, labels, watchers, groups, description }
     만든 뒤 레이블 보정(PUT) · 와쳐 · 그룹 와쳐(Watchers / Watchers_Groups 필드)까지 화면과 같은 요청을 낸다.
     첨부(multipart)는 화면 몫 — Result.ok[].key 로 화면이 이어서 올린다.
   왜:   화면(index.html executeJiraCreate · parseTaskLines · createCloneTickets)과 봇(U11)이 같은 요청을 보내게.
         실행은 plan.input 만 보고 상위 유형 · 수정버전을 다시 읽어 계산한다(BR1.3). 상위가 실패하면 하위는 보내지 않는다.
   쓰는 법: const C = require('./kr-create.js');   // 브라우저: window.AutoJiraKrCreate
            const plan = await C.preview({ mode: 'existing', parentKey: 'PM-1', childType: 'Sub-task', priority: 'Medium', rows: ['UI'] }, { fetch });
            const result = await C.run(plan, { fetch, shouldCancel, onProgress }); */
(function (global) {
    const isNode = typeof module !== 'undefined' && module.exports;
    const U = isNode ? require('./utils.js') : global.AutoJiraUtils;
    const R = isNode ? require('./kr-run.js') : global.AutoJiraKrRun;
    const JF = isNode ? require('./jira-fetch.js') : global.AutoJiraFetch;

    const OP = 'bulk-create';
    const DEFAULT_PROJECT = 'PM';
    const ISSUE = '/rest/api/3/issue';
    const doc = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
    const clone = x => JSON.parse(JSON.stringify(x === undefined ? null : x));
    const arr = v => (Array.isArray(v) ? v.map(String) : []);

    /* ── 제목 (index.html buildFullTitle · parseTaskLines · applyMilestonePrefix 와 같음) ── */
    // 상위 제목의 [M##] 를 하위 제목에 붙인다. [KEY] 로 시작하면 그대로 (화면 인라인 판 — 대소문자 구분)
    function buildFullTitle(parentTitle, childInput) {
        if (!childInput) return parentTitle;
        if (childInput.match(/^\[([A-Z]+-\d+)\]/)) return childInput;
        const msMatch = String(parentTitle || '').match(/^\[M\d+\]/);
        const prefix = msMatch ? msMatch[0] + ' ' : '';
        return `${prefix}${childInput}`;
    }
    const rowText = r => (typeof r === 'string' ? r : String((r && r.text) || ''));
    // oi = 원래 자리 (빈 줄까지 센다 — 줄 설정이 그 자리로 매여 있다)
    function parseTaskLines(rows, parentTitle) {
        return (rows || []).map((r, oi) => ({ v: rowText(r), oi })).filter(x => x.v.trim()).map(({ v, oi }) => {
            const line = v.trim();
            const m = line.match(/^\[([A-Z]+-\d+)\]\s*(.*)/);
            if (m) return { key: m[1], name: m[2] || m[1], existing: true, oi };
            return { key: null, name: buildFullTitle(parentTitle || '', line), existing: false, oi };
        });
    }
    function milestonePrefixOf(version) {
        const m = String(version || '').match(/^(M\d+)/i);
        return m ? `[${m[1]}] ` : '';
    }
    function applyMilestonePrefix(title, version) {
        const prefix = milestonePrefixOf(version);
        if (!prefix || !title.trim()) return title;
        if (title.match(/^\[M\d+\]\s*/)) return title;
        return prefix + title;
    }

    // 줄 설정 + 공통값 → 이 줄에 쓸 값 (화면 executeJiraCreate 의 useComps · useLabels · … 와 같음)
    function rowValues(rs, common, commonAssignee, commonReporter) {
        const useCommon = !rs || rs.useCommonDefaults !== false;
        const pick = (own, com) => (useCommon ? (own && own.length ? own : com) : (own || []));
        return {
            useCommon,
            comps: pick(rs && rs.comps, common.comps),
            labels: pick(rs && rs.labels, common.labels),
            watchers: pick(rs && rs.watchers, common.watchers),
            groups: pick(rs && rs.groups, common.groups),
            assignee: (rs && rs.assignee) || (useCommon ? commonAssignee : ''),
            reporter: (rs && rs.reporter) || (useCommon ? commonReporter : ''),
            description: (rs && rs.description) || '-',
        };
    }
    const settingsOf = r => (r && typeof r === 'object' && r.settings) || null;
    // 줄 설정에 이름만 있고 고른 계정이 없는 줄 (1부터 센 번호) — 화면 jcNameOnlyRows
    function nameOnlyRows(rows, oiList) {
        return oiList.filter(oi => {
            const rs = settingsOf(rows[oi]);
            return rs && ((rs.assigneeName && !rs.assignee) || (rs.reporterName && !rs.reporter));
        }).map(oi => oi + 1);
    }
    const commonOf = c => ({ comps: arr(c && c.comps), labels: arr(c && c.labels), watchers: arr(c && c.watchers), groups: arr(c && c.groups) });
    const afterOf = v => {
        const after = [];
        if (v.labels.length) after.push({ type: 'labels', labels: v.labels });
        after.push({ type: 'watchers', ids: v.watchers, groups: v.groups });
        return after;
    };

    /* ── 입력 검사 ── */
    function normalizeInput(input) {
        const i = clone(input || {});
        const mode = i.mode;
        if (!['existing', 'new', 'clone'].includes(mode)) throw new Error(`티켓 생성: 모르는 탭입니다 (${mode}). existing · new · clone 중 하나로 주세요.`);
        i.projectKey = String(i.projectKey || DEFAULT_PROJECT);
        i.rows = Array.isArray(i.rows) ? i.rows : [];
        if (mode === 'existing') {
            i.parentKey = String(i.parentKey || '').trim();
            if (!i.parentKey) throw new Error('상위 티켓을 선택하세요.');
            if (!parseTaskLines(i.rows, '').length) throw new Error('추가할 태스크를 입력하세요.');
            i.childType = String(i.childType || 'Sub-task');
            i.common = commonOf(i.common);
        } else if (mode === 'new') {
            i.fixVersion = String(i.fixVersion || '');
            if (!i.fixVersion) throw new Error('수정버전을 선택하세요 (전체 공통 고정값).');
            if (!i.rows.some(r => rowText(r).trim())) throw new Error('생성할 티켓을 추가하세요.');
            if (String(i.assigneeName || '').trim() && !i.assigneeId) throw new Error(`공통 담당자 '${String(i.assigneeName).trim()}' 를 목록에서 골라 주세요. (적기만 하면 배정되지 않습니다)`);
            i.parentKey = String(i.parentKey || '').trim();
            i.common = commonOf(i.common);
        } else {
            i.newVersion = String(i.newVersion || '').trim();
            if (!i.rows.length) throw new Error('복제할 줄이 없습니다. 원본 티켓을 불러오세요.');
            if (!i.newVersion) throw new Error('새 수정버전을 선택하세요.');
        }
        return i;
    }
    const nameOnlyError = list => new Error(`${list.join(', ')}번 줄의 담당자/보고자가 이름만 있고 선택되지 않았습니다. 줄 설정(▼)에서 목록으로 다시 골라 주세요.`);

    /* ── 탭: 기존 티켓에 추가 ── */
    // 상위 유형에 맞춘 자식 유형. 못 만드는 경우 { error }
    function correctChild(parentType, childType) {
        const norm = U.normalizeIssueType(parentType);
        if (!norm) return { childType, note: null };
        if (norm === 'Sub-task') return { error: 'Sub-task 아래에는 하위 항목을 생성할 수 없습니다.' };
        if (norm === 'Epic' && childType === 'Sub-task') return { childType: 'Task', note: `상위가 Epic 이라 Sub-task 를 Task 로 바꿈` };
        if (norm !== 'Epic' && childType === 'Task') return { childType: 'Sub-task', note: `상위가 ${parentType} 이라 Task 를 Sub-task 로 바꿈` };
        return { childType, note: null };
    }

    // 상위 정보 → 요청 목록 (화면과 같은 순서: 새로 만들기 전부 → [KEY] 옮기기)
    function existingRequests(inp, parent) {
        const tasks = parseTaskLines(inp.rows, inp.parentTitle || '');
        const fix = correctChild(parent.type, inp.childType);
        if (fix.error) return { error: fix.error };
        const childType = fix.childType;
        const newTasks = tasks.filter(t => !t.existing);
        const moveTasks = tasks.filter(t => t.existing);
        const bad = nameOnlyRows(inp.rows, newTasks.map(t => t.oi));
        if (bad.length) throw nameOnlyError(bad);
        const reqs = [];
        for (const t of newTasks) {
            const v = rowValues(settingsOf(inp.rows[t.oi]), inp.common, '', inp.reporterId || '');
            const rs = settingsOf(inp.rows[t.oi]);
            const fields = { project: { key: inp.projectKey }, summary: t.name, issuetype: { name: childType }, parent: { key: inp.parentKey }, priority: { name: String(inp.priority || '') }, description: doc('-') };
            if (v.comps.length) fields.components = v.comps.map(c => ({ name: c }));
            if (v.labels.length) fields.labels = v.labels;
            if (rs && rs.assignee) fields.assignee = { accountId: rs.assignee };
            if (v.reporter) fields.reporter = { accountId: v.reporter };
            if (inp.fixVersion) fields.fixVersions = [{ name: inp.fixVersion }];
            else if (parent.fixVersions && parent.fixVersions.length) fields.fixVersions = parent.fixVersions;
            reqs.push({ method: 'POST', path: ISSUE, body: { fields }, item: t.name, after: afterOf(v), failType: childType, failParent: inp.parentKey, row: t.oi });
        }
        for (const t of moveTasks) {
            reqs.push({ method: 'PUT', path: `${ISSUE}/${t.key}`, body: { fields: { parent: { key: inp.parentKey } } }, item: `[${t.key}] ${t.name}`, key: t.key,
                note: '이동', failType: childType, failParent: inp.parentKey, failPrefix: '이동 실패: ', row: t.oi });
        }
        return { reqs, childType, note: fix.note };
    }

    // 상위 티켓 읽기 (run: 화면과 같은 칸만 · preview: 제목까지)
    async function readParent(send, key, fields) {
        try {
            const r = await send({ method: 'GET', path: `${ISSUE}/${key}?fields=${fields}` });
            if (r.ok && r.data) {
                const f = r.data.fields || {};
                return { found: true, type: (f.issuetype && f.issuetype.name) || '', summary: f.summary || '', fixVersions: (f.fixVersions || []).map(v => ({ name: v.name })) };
            }
            return { found: false, status: r.status, type: '', fixVersions: [] };
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            if (typeof console !== 'undefined') console.warn('[AUTOJIRA] 상위 티켓 조회 실패:', e && e.message);
            return { found: false, status: 0, type: '', fixVersions: [] };
        }
    }

    /* ── 탭: 신규 티켓 생성 ── */
    // 하위 작업을 받을 수 있는 상위인가 (화면 상위가받을수있나 — 못 물어봤으면 막지 않는다)
    async function canBeParent(send, key) {
        try {
            const r = await send({ method: 'GET', path: `${ISSUE}/${encodeURIComponent(key)}?fields=issuetype,summary`, noRetry: true });
            if (!r.ok) return { ok: false, message: `상위 티켓 ${key} 을(를) 찾지 못했습니다.` };
            const t = (r.data && r.data.fields && r.data.fields.issuetype) || {};
            if (t.subtask) return { ok: false, message: `${key} 은(는) 하위 작업이라 그 밑에 또 하위 작업을 둘 수 없습니다.` };
            return { ok: true, summary: (r.data.fields && r.data.fields.summary) || '' };
        } catch (e) {
            if (JF.isForbidden(e)) throw e;
            return { ok: true, summary: '' };
        }
    }
    function newRows(inp) {
        const picked = [];
        inp.rows.forEach((r, oi) => { const t = rowText(r).trim(); if (t) picked.push({ oi, raw: t, type: (r && r.type) || 'Epic' }); });
        return picked;
    }
    function newRequests(inp) {
        const rows = newRows(inp);
        const bad = nameOnlyRows(inp.rows, rows.map(r => r.oi));
        if (bad.length) throw nameOnlyError(bad);
        const subCount = rows.filter(r => r.type === 'Sub-task').length;
        if (subCount && !inp.parentKey) throw new Error(`하위 작업 ${subCount}건에 상위 티켓이 없습니다. 위의 「상위 티켓」을 채워 주세요.`);
        const reqs = rows.map(r => {
            const name = applyMilestonePrefix(r.raw, inp.fixVersion);
            const v = rowValues(settingsOf(inp.rows[r.oi]), inp.common, inp.assigneeId || '', inp.reporterId || '');
            const fields = { project: { key: inp.projectKey }, summary: name, issuetype: { name: r.type }, priority: { name: String(inp.priority || '') }, fixVersions: [{ name: inp.fixVersion }], description: doc(v.description) };
            if (v.comps.length) fields.components = v.comps.map(c => ({ name: c }));
            if (v.labels.length) fields.labels = v.labels;
            if (v.assignee) fields.assignee = { accountId: v.assignee };
            if (v.reporter) fields.reporter = { accountId: v.reporter };
            if (r.type === 'Sub-task' && inp.parentKey) fields.parent = { key: inp.parentKey };
            return { method: 'POST', path: ISSUE, body: { fields }, item: name, after: afterOf(v), failType: r.type, failParent: inp.parentKey || '', row: r.oi };
        });
        return { reqs, needParentCheck: subCount > 0 };
    }

    /* ── 탭: 복제 ── */
    const splitList = s => String(s || '').split(',').filter(x => x.trim());
    function cloneRequests(inp) {
        const project = { key: inp.projectKey };
        const rows = inp.rows.map(r => ({ ...r, version: inp.newVersion }));   // 모든 줄을 새 수정버전 하나로
        const srcOf = r => r.srcKey !== undefined ? r.srcKey : r._srcKey;
        const parentSrcOf = r => r.parentSrcKey !== undefined ? r.parentSrcKey : r._parentSrcKey;
        const parents = rows.filter(r => r.isParent);
        const reqs = [];
        const skipped = [];
        const taken = new Set();
        for (const p of parents) {
            const pf = { project, issuetype: { name: p.type }, summary: p.summary, description: doc(p.summary), priority: { name: 'Medium' } };
            if (p.version) pf.fixVersions = [{ name: p.version }];
            if (p.assignee) pf.assignee = { accountId: p.assignee };
            if (p.component) pf.components = p.component.split(',').filter(s => s.trim()).map(c => ({ name: c.trim() }));
            if (p.labels) pf.labels = splitList(p.labels);
            const pIdx = reqs.length;
            const pAfter = p.labels && splitList(p.labels).length ? [{ type: 'labels', labels: splitList(p.labels) }] : [];
            reqs.push({ method: 'POST', path: ISSUE, body: { fields: pf }, item: p.summary, after: pAfter });
            // (2026-12-12 QA: 상위 srcKey 가 비면 undefined === undefined 로 모든 상위에 붙던 것 — 비면 짝짓지 않는다)
            const pSrc = srcOf(p);
            rows.filter(r => !r.isParent && pSrc != null && pSrc !== '' && parentSrcOf(r) === pSrc).forEach(c => {
                taken.add(c);
                const cf = { project, issuetype: { name: c.type || 'Sub-task' }, summary: c.summary, description: doc(c.summary), parent: { key: null }, priority: { name: 'Medium' } };
                if (c.version) cf.fixVersions = [{ name: c.version }];
                if (c.assignee) cf.assignee = { accountId: c.assignee };
                if (c.component) cf.components = c.component.split(',').filter(s => s.trim()).map(x => ({ name: x.trim() }));
                if (c.labels) cf.labels = splitList(c.labels);
                const cAfter = c.labels && splitList(c.labels).length ? [{ type: 'labels', labels: splitList(c.labels) }] : [];
                reqs.push({ method: 'POST', path: ISSUE, body: { fields: cf }, item: c.summary, after: cAfter,
                    refs: [{ at: 'body.fields.parent.key', ref: pIdx, field: 'key' }], skipReason: `상위(${p.summary}) 생성 실패로 만들지 않음` });
            });
        }
        rows.filter(r => !r.isParent && !taken.has(r)).forEach(r => skipped.push({ item: r.summary, reason: '딸린 상위 줄이 없어 만들지 않음' }));
        return { reqs, skipped };
    }

    /* ── 미리보기 · 실행 ── */
    const itemOf = (r, extraNote) => ({
        key: r.key || null,
        summary: r.item,
        change: r.method === 'PUT'
            ? { move: true, parent: r.body.fields.parent.key }
            : { type: r.body.fields.issuetype.name, parent: r.body.fields.parent ? r.body.fields.parent.key || '(새 상위)' : null,
                fixVersions: (r.body.fields.fixVersions || []).map(v => v.name), assignee: r.body.fields.assignee ? r.body.fields.assignee.accountId : null,
                reporter: r.body.fields.reporter ? r.body.fields.reporter.accountId : null, labels: r.body.fields.labels || [],
                components: (r.body.fields.components || []).map(c => c.name),
                watchers: ((r.after || []).find(a => a.type === 'watchers') || {}).ids || [],
                groups: ((r.after || []).find(a => a.type === 'watchers') || {}).groups || [] },
        note: extraNote || null,
    });
    const publicRequest = r => ({ method: r.method, path: r.path, body: r.body, refs: r.refs || [] });

    async function preview(input, ctx) {
        const inp = normalizeInput(input);
        const s = R.previewSession(ctx, OP);
        if (inp.mode === 'existing') {
            const parent = await readParent(s.send, inp.parentKey, 'summary,issuetype,fixVersions');
            if (!inp.parentTitle && parent.summary) inp.parentTitle = parent.summary;   // 화면은 상위를 고를 때 제목을 받아 둔다
            const built = existingRequests(inp, parent);
            if (built.error) return R.makePlan(OP, inp, [], [], built.error);
            const items = built.reqs.map(r => itemOf(r, r.method === 'PUT' ? '기존 티켓을 이 상위 밑으로 옮김' : built.note));
            // 상위를 못 읽어도 화면처럼 막지는 않는다(유형 보정 · 수정버전 물려받기만 빠진다)
            const plan = R.makePlan(OP, inp, items, built.reqs.map(publicRequest), null);
            if (!parent.found) plan.items.forEach(it => { if (!it.note) it.note = '상위 티켓을 읽지 못해 유형 · 수정버전을 확인하지 못했습니다'; });
            return plan;
        }
        if (inp.mode === 'new') {
            const built = newRequests(inp);
            if (built.needParentCheck) {
                const ok = await canBeParent(s.send, inp.parentKey);
                if (!ok.ok) return R.makePlan(OP, inp, [], [], ok.message);
            }
            return R.makePlan(OP, inp, built.reqs.map(r => itemOf(r)), built.reqs.map(publicRequest), null);
        }
        const built = cloneRequests(inp);
        const items = built.reqs.map(r => itemOf(r)).concat(built.skipped.map(k => ({ key: null, summary: k.item, change: {}, note: k.reason })));
        return R.makePlan(OP, inp, items, built.reqs.map(publicRequest), built.reqs.length ? null : '만들 줄이 없습니다.');
    }

    async function runPlan(plan, ctx) {
        const inp = normalizeInput(R.inputOf(plan, OP));
        const check = JF.guard(OP);
        const s = R.session(ctx, check);
        const abortWith = reason => { const r = R.newResult(); r.aborted = { reason, status: 0 }; return r; };
        let reqs;
        let skipped = [];
        let note = null;
        if (inp.mode === 'existing') {
            // 화면처럼 상위의 유형 · 수정버전만 다시 읽는다 (제목은 입력의 parentTitle)
            const parent = await readParent(s.send, inp.parentKey, 'fixVersions,issuetype');
            const built = existingRequests(inp, parent);
            if (built.error) return abortWith(built.error);
            reqs = built.reqs;
            note = built.note;
        } else if (inp.mode === 'new') {
            const built = newRequests(inp);
            if (built.needParentCheck) {
                const ok = await canBeParent(s.send, inp.parentKey);
                if (!ok.ok) return abortWith(ok.message);
            }
            reqs = built.reqs;
        } else {
            const built = cloneRequests(inp);
            reqs = built.reqs;
            skipped = built.skipped;
        }
        const result = await R.runRequests(reqs, ctx, check);
        if (note) result.ok.forEach(o => { if (!o.note) o.note = note; });
        result.skipped = result.skipped.concat(skipped);
        return result;
    }
    // 허용 밖 요청은 예외가 아니라 Result.aborted 로 돌려준다 (2026-11-25 U11 BR6.2)
    const run = R.catchForbidden(runPlan);

    const api = { OP, preview, run, parseTaskLines, buildFullTitle, applyMilestonePrefix, rowValues, correctChild, normalizeInput };
    if (isNode) module.exports = api;
    else if (global) global.AutoJiraKrCreate = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
