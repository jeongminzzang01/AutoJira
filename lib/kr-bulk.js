'use strict';
/* 국내 지라 '일괄 필드 수정' 메뉴 로직 (op: bulk-edit) — 여러 티켓의 제목 태그 · 수정버전 · 레이블 · 컴포넌트 ·
   담당자 · 보고자 · 우선순위를 한 번에 바꾼다.

   무엇: preview(input, ctx) → Plan, run(plan, ctx) → Result (계약 C8).
         input = { keys: ['PM-1', …] | 'PM-1 PM-2 …',
                   usedTitleMs, fromMs, toMs,                       // 제목의 [M43] → [M44]
                   usedFixVer, fixVerMode: 'set'|'add'|'remove', fixVerName,
                   usedLabels, labelsMode, labels: [],  usedComps, compsMode, comps: [],
                   usedAssignee, assigneeId, assigneeName,  usedReporter, reporterId, reporterName,
                   usedPriority, priority }
         computeFieldUpdate(cur, input) 하나로 미리보기와 실행이 같은 계산을 한다(화면은 두 벌이었다).
   왜:   화면(index.html previewBulkEdit · runBulkEdit)과 봇(U11)이 같은 PUT 을 보내게.
         실행은 그때 지라 값을 다시 읽어 계산한다 — 미리보기 뒤 남이 바꾼 값을 낡은 값으로 덮지 않는다(BR1.3).
         다시 만든 요청이 미리보기 때와 다르면 그 줄에 note '미리보기 뒤 지라 값이 바뀜'.
         (plan.request 는 이 비교에만 읽고, 보내는 요청은 늘 input 과 지금 값으로 만든다)
         undo 에는 실행 때 읽은 원래 값(제목 · 수정버전 · 레이블 · 컴포넌트)을 지라 PUT 꼴로 남긴다.
         담당자 · 보고자 · 우선순위만 바꿀 때는 화면처럼 읽지 않으므로 원래 값이 없다 → undo.notRead 에 이름만.
   쓰는 법: const B = require('./kr-bulk.js');   // 브라우저: window.AutoJiraKrBulk
            const plan = await B.preview({ keys: ['PM-1'], usedLabels: true, labelsMode: 'add', labels: ['UI'] }, { fetch });
            const result = await B.run(plan, { fetch, shouldCancel, onProgress }); */
(function (global) {
    const isNode = typeof module !== 'undefined' && module.exports;
    const U = isNode ? require('./utils.js') : global.AutoJiraUtils;
    const R = isNode ? require('./kr-run.js') : global.AutoJiraKrRun;
    const JF = isNode ? require('./jira-fetch.js') : global.AutoJiraFetch;

    const OP = 'bulk-edit';
    const MODES = new Set(['set', 'add', 'remove']);
    const PREVIEW_FIELDS = 'summary,fixVersions,labels,components,assignee,reporter,priority';
    const RUN_FIELDS = 'labels,components,fixVersions,summary';
    const NOTE_CHANGED = '미리보기 뒤 지라 값이 바뀜';

    // 마일스톤 라벨 정규화: "43", "M43", "m43", "[M43]" → "M43" (index.html normalizeMsTag 와 같음)
    function normalizeMsTag(s) {
        if (!s) return '';
        return String(s).trim().replace(/[[\]]/g, '').replace(/^m?/i, 'M').toUpperCase();
    }
    // 제목의 [from] 을 [to] 로 (index.html rewriteSummaryMs 와 같음)
    function rewriteSummaryMs(summary, fromMs, toMs) {
        if (!fromMs || !toMs) return summary;
        // (2026-12-12 QA: 태그는 글자 그대로 — 정규식 특수문자를 이스케이프)
        const rx = new RegExp('\\[' + String(fromMs).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\]', 'gi');
        return String(summary || '').replace(rx, `[${toMs}]`);
    }

    // 붙여 넣은 글 · 배열에서 키만 (화면 parseBeTextareaKeys 꼴). 순서는 지키고 겹친 것은 뺀다
    function parseKeys(keys) {
        const list = Array.isArray(keys) ? keys.map(k => String(k || '').trim().toUpperCase()) : (String(keys || '').match(/[A-Z][A-Z0-9_]+-\d+/g) || []).map(k => k.toUpperCase());
        return [...new Set(list.filter(k => /^[A-Z][A-Z0-9_]+-\d+$/.test(k)))];
    }

    const USED = ['usedTitleMs', 'usedFixVer', 'usedLabels', 'usedComps', 'usedAssignee', 'usedReporter', 'usedPriority'];

    // 입력 정리 + 화면 beCheckInputs 와 같은 검사. 잘못되면 던진다
    function normalizeInput(input) {
        const i = input || {};
        const o = { keys: parseKeys(i.keys) };
        USED.forEach(k => { o[k] = i[k] === true; });
        o.fromMs = normalizeMsTag(i.fromMs);
        o.toMs = normalizeMsTag(i.toMs);
        o.fixVerMode = i.fixVerMode || 'set';
        o.fixVerName = String(i.fixVerName || '');
        o.labelsMode = i.labelsMode || 'set';
        o.labels = Array.isArray(i.labels) ? i.labels.map(String) : [];
        o.compsMode = i.compsMode || 'set';
        o.comps = Array.isArray(i.comps) ? i.comps.map(String) : [];
        o.assigneeId = String(i.assigneeId || '');
        o.assigneeName = String(i.assigneeName || '');
        o.reporterId = String(i.reporterId || '');
        o.reporterName = String(i.reporterName || '');
        o.priority = String(i.priority || '');
        if (!o.keys.length) throw new Error('수정할 티켓을 검색·선택하거나 키를 붙여넣으세요.');
        if (!USED.some(k => o[k])) throw new Error('변경할 필드를 하나 이상 체크하세요.');
        for (const k of ['fixVerMode', 'labelsMode', 'compsMode']) {
            if (!MODES.has(o[k])) throw new Error(`${k} 는 set · add · remove 중 하나여야 합니다 (${o[k]}).`);
        }
        if (o.usedTitleMs && (!o.fromMs || !o.toMs)) throw new Error('제목 태그의 from/to 를 모두 입력하세요.');
        if (o.usedFixVer && !o.fixVerName) throw new Error('수정버전을 선택하세요. (제거도 어떤 버전을 뺄지 골라야 합니다)');
        const nm = { assignee: '담당자', reporter: '보고자' };
        for (const k of ['assignee', 'reporter']) {
            if (!o['used' + k[0].toUpperCase() + k.slice(1)] || o[k + 'Id']) continue;
            const name = o[k + 'Name'].trim();
            throw new Error(name ? `${nm[k]} "${name}" 는 목록에서 고른 사람이 아닙니다. 이름을 입력한 뒤 자동완성 목록에서 골라 주세요.` : `${nm[k]}를 검색해 목록에서 골라 주세요.`);
        }
        if (o.usedLabels && o.labelsMode !== 'set' && !o.labels.length) throw new Error('추가/제거할 레이블을 하나 이상 고르세요.');
        if (o.usedComps && o.compsMode !== 'set' && !o.comps.length) throw new Error('추가/제거할 컴포넌트를 하나 이상 고르세요.');
        if (o.usedPriority && !o.priority) throw new Error('우선순위를 고르세요.');
        return o;
    }

    // 지금 값을 읽어야 하는가 (화면 runBulkEdit 의 needCur 와 같음)
    function needsCurrent(o) {
        return o.usedTitleMs || (o.usedFixVer && o.fixVerMode !== 'set') || (o.usedLabels && o.labelsMode !== 'set') || (o.usedComps && o.compsMode !== 'set');
    }

    // 지라 이슈 응답 → 비교용 지금 값
    function currentOf(issue) {
        const f = (issue && issue.fields) || {};
        return {
            summary: f.summary || '',
            fixVersions: (f.fixVersions || []).map(v => v.name),
            labels: f.labels || [],
            components: (f.components || []).map(c => c.name),
            assignee: f.assignee ? f.assignee.displayName || '-' : '-',
            reporter: f.reporter ? f.reporter.displayName || '-' : '-',
            priority: f.priority ? f.priority.name || '-' : '-',
        };
    }

    const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    function listUpdate(mode, cur, picked) {
        if (mode === 'set') return picked.slice();
        if (mode === 'add') return [...new Set([...cur, ...picked])];
        return cur.filter(x => !picked.includes(x));
    }

    /* 한 티켓의 바꿀 칸. cur 는 currentOf 꼴(실행에서 needsCurrent 가 거짓이면 null).
       돌려줌: { fields: 지라 PUT 의 fields(화면 runBulkEdit 과 같은 꼴), change: 보이기용 {칸: {from, to, changed}}, changed } */
    function computeFieldUpdate(cur, o) {
        const fields = {};
        const change = {};
        if (o.usedTitleMs && cur) {
            const to = rewriteSummaryMs(cur.summary || '', o.fromMs, o.toMs);
            if (to !== cur.summary) fields.summary = to;
            change.summary = { from: cur.summary, to, changed: to !== cur.summary };
        }
        if (o.usedFixVer) {
            const arr = o.fixVerMode === 'set' ? (o.fixVerName ? [o.fixVerName] : []) : listUpdate(o.fixVerMode, cur.fixVersions, [o.fixVerName]);
            fields.fixVersions = arr.map(n => ({ name: n }));
            change.fixVersions = { from: cur ? cur.fixVersions : null, to: arr, changed: cur ? !sameSet(arr, cur.fixVersions) : true };
        }
        if (o.usedLabels) {
            const arr = o.labelsMode === 'set' ? o.labels.slice() : listUpdate(o.labelsMode, cur.labels, o.labels);
            fields.labels = arr;
            change.labels = { from: cur ? cur.labels : null, to: arr, changed: cur ? !sameSet(arr, cur.labels) : true };
        }
        if (o.usedComps) {
            const arr = o.compsMode === 'set' ? o.comps.slice() : listUpdate(o.compsMode, cur.components, o.comps);
            fields.components = arr.map(n => ({ name: n }));
            change.components = { from: cur ? cur.components : null, to: arr, changed: cur ? !sameSet(arr, cur.components) : true };
        }
        if (o.usedAssignee) {
            fields.assignee = { accountId: o.assigneeId };
            const to = o.assigneeName || '-';
            change.assignee = { from: cur ? cur.assignee : null, to, changed: cur ? to !== cur.assignee : true };
        }
        if (o.usedReporter) {
            fields.reporter = { accountId: o.reporterId };
            const to = o.reporterName || '-';
            change.reporter = { from: cur ? cur.reporter : null, to, changed: cur ? to !== cur.reporter : true };
        }
        if (o.usedPriority) {
            fields.priority = { name: o.priority };
            change.priority = { from: cur ? cur.priority : null, to: o.priority, changed: cur ? o.priority !== cur.priority : true };
        }
        return { fields, change, changed: Object.values(change).some(c => c.changed) };
    }

    const putOf = (key, fields) => ({ method: 'PUT', path: `/rest/api/3/issue/${key}`, body: { fields }, item: key });

    // 교체(set)로 목록을 비우면 그 칸이 모두 지워진다 — 화면은 한 번 더 묻는다. 미리보기 줄에 적어 둔다
    function clearWarning(o) {
        const w = [];
        if (o.usedLabels && o.labelsMode === 'set' && !o.labels.length) w.push('레이블을 모두 지웁니다');
        if (o.usedComps && o.compsMode === 'set' && !o.comps.length) w.push('컴포넌트를 모두 지웁니다');
        return w.join(' · ');
    }

    async function preview(input, ctx) {
        const o = normalizeInput(input);
        const s = R.previewSession(ctx, OP);
        const warn = clearWarning(o);
        const items = [];
        const request = [];
        let readFail = 0;
        for (const key of o.keys) {
            let res;
            try {
                res = await s.send({ method: 'GET', path: `/rest/api/3/issue/${key}?fields=${PREVIEW_FIELDS}` });
            } catch (e) {
                if (JF.isForbidden(e)) throw e;
                readFail++;
                items.push({ key, summary: '', change: {}, note: '조회 실패: ' + (e && e.message) });
                continue;
            }
            if (!res.ok || !res.data) {
                readFail++;
                items.push({ key, summary: '', change: {}, note: `조회 실패 (HTTP ${res.status})` });
                continue;
            }
            const cur = currentOf(res.data);
            const up = computeFieldUpdate(cur, o);
            const notes = [];
            if (!up.changed) notes.push('바뀔 것 없음');
            if (warn) notes.push(warn);
            items.push({ key, summary: cur.summary, change: up.change, note: notes.join(' · ') || null });
            if (Object.keys(up.fields).length) request.push(putOf(key, up.fields));
        }
        let blocked = null;
        if (readFail === o.keys.length) blocked = '고른 티켓을 하나도 읽지 못했습니다.';
        else if (!request.length) blocked = '변경될 항목이 없습니다. 옵션·값을 확인하세요.';
        return R.makePlan(OP, o, items, request, blocked);
    }

    // 미리보기 때 이 키로 보낼 예정이던 PUT 본문 (비교에만 쓴다)
    function previewedBody(plan, key) {
        const req = (Array.isArray(plan.request) ? plan.request : []).find(r => r && r.item === key);
        return req ? JSON.stringify(req.body) : null;
    }

    // 원래 값 (지라 PUT 꼴) — 실행 때 읽은 것 가운데 바꾸는 칸만
    function beforeOf(cur, o, fields) {
        if (!cur) return null;
        const b = {};
        if ('summary' in fields) b.summary = cur.summary;
        if (o.usedFixVer) b.fixVersions = cur.fixVersions.map(n => ({ name: n }));
        if (o.usedLabels) b.labels = cur.labels.slice();
        if (o.usedComps) b.components = cur.components.map(n => ({ name: n }));
        return Object.keys(b).length ? b : null;
    }

    async function run(plan, ctx) {
        const o = normalizeInput(R.inputOf(plan, OP));
        const check = JF.guard(OP);
        const s = R.session(ctx, check);
        const result = R.newResult();
        const before = {};
        const notRead = ['usedAssignee', 'usedReporter', 'usedPriority'].filter(k => o[k]).map(k => k.slice(4).toLowerCase());
        const total = o.keys.length;
        const needCur = needsCurrent(o);
        let done = 0;
        for (let i = 0; i < o.keys.length; i++) {
            const key = o.keys[i];
            if (R.cancelled(ctx)) { result.cancelled = { done, remaining: total - i }; break; }
            const step = status => { done++; R.progress(ctx, { done, total, item: key, status }); };
            try {
                let cur = null;
                if (needCur) {
                    const gr = await s.send({ method: 'GET', path: `/rest/api/3/issue/${key}?fields=${RUN_FIELDS}` });
                    if (!gr.ok || !gr.data) {
                        result.failed.push({ item: key, reason: `현재값 조회 실패 (HTTP ${gr.status}) — 수정하지 않음`, status: gr.status });
                        step('failed');
                        if (gr.status === 401) { result.aborted = { reason: R.TOKEN_REJECTED, status: 401 }; break; }
                        continue;
                    }
                    cur = currentOf(gr.data);
                }
                const up = computeFieldUpdate(cur, o);
                if (!Object.keys(up.fields).length) {
                    result.skipped.push({ item: key, reason: '변경할 내용 없음' });
                    step('skipped');
                    continue;
                }
                const req = putOf(key, up.fields);
                const pr = await s.send(req);
                if (pr.ok) {
                    const entry = { item: key, key };
                    const was = previewedBody(plan, key);
                    if (was !== null && was !== JSON.stringify(req.body)) entry.note = NOTE_CHANGED;
                    else if (was === null && plan.request && plan.request.length) entry.note = NOTE_CHANGED;
                    result.ok.push(entry);
                    const b = beforeOf(cur, o, up.fields);
                    if (b) before[key] = b;
                    step('ok');
                } else {
                    result.failed.push({ item: key, reason: U.parseJiraErrorMsg(pr.text || '', '', key), status: pr.status });
                    step('failed');
                    // 401 = 토큰 거절 — 남은 티켓은 보내지 않는다 (2026-11-25 U11 BR2.1, kr-run.runRequests 와 같은 규칙)
                    if (pr.status === 401) { result.aborted = { reason: R.TOKEN_REJECTED, status: 401 }; break; }
                }
            } catch (e) {
                if (JF.isForbidden(e)) { result.aborted = { reason: '허용 밖 요청: ' + e.message, status: 0 }; break; }
                if (e && e.status === 401) { result.aborted = { reason: R.TOKEN_REJECTED, status: 401 }; break; }
                result.failed.push({ item: key, reason: (e && e.message) || String(e), status: 0 });
                step('failed');
            }
        }
        result.undo = { op: OP, before, notRead };
        result.writesOk = result.ok.length;   // 성공한 PUT 수 (봇 서버의 '쓰기 0건 막힘' 가림)
        return result;
    }

    const api = { OP, preview, run, computeFieldUpdate, normalizeMsTag, rewriteSummaryMs, parseKeys, normalizeInput, needsCurrent, currentOf };
    if (isNode) module.exports = api;
    else if (global) global.AutoJiraKrBulk = api;
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
