'use strict';
/* 국내 지라 봇 입력 채우기 (KrInputResolver, 2026-11-25 U11) — 파트너봇이 보낸 '사람 말에 가까운' 입력을
   lib(kr-*.js) 가 받는 input 으로 바꾸고, lib 를 부르기 전에 거른다.

   무엇:
     resolve(op, botInput, { fetch, config }) → { input, blocked }
       - bulk-create: preset 이름이 있으면 config.jiraPresets 에서 찾아 화면 applyPreset(index.html 4681~4756)과 같게 합친다
                      (보고자 · 와쳐 · 그룹 와쳐 · 컴포넌트 · 레이블 합치기, 신규 탭은 담당자 · 유형, 프리셋 하위 → 줄 + 줄 설정)
       - bulk-edit:   봇 칸(fixVersion · labels · comps · titleMs · assignee · reporter · priority + 모드) → lib 칸(usedFixVer …).
                      keys 가 없고 jql 이 있으면 GET 검색으로 키를 받는다(100건 넘으면 400, 0건이면 blocked)
       - maint:       점검일(date) → 수정 버전(출시 안 된 PM 버전 중 이름에 YYMMDD 가 든 것 하나 — 아니면 blocked 후보),
                      epics 가 없으면 기존 에픽을 불러온 뒤 빈 1~3차를 기본 라벨로 채운다(화면 [기존 에픽 불러오기] → [미리보기]),
                      weekly 가 없으면 config.weeklyTemplate(없으면 화면과 같은 기본 틀 kr-maint DEFAULT_WEEKLY_TEMPLATE)으로 buildWeeklyState
       - version · subtask-move · subtask-undo: 이름만 lib 칸으로 맞춘다
     validate(op, libInput) → libInput   입력 거르기(BR6.1)와 양 한도(BR4.2)
     validateRun(op, libInput)           실행 때 거르기 — validate + 서브태스크는 미리보기에서 고정한 키가 있어야 함
     checkPlanLimits(op, plan)           미리보기 뒤에야 셀 수 있는 양(서브태스크 기준 에픽 밑 건수)
     freezePlanInput(op, plan)           미리보기가 찾은 서브태스크 키를 Plan.input.keys 로 고정(실행은 그 키만)
     validatePresetName · validatePresetFields · mergePreset   봇의 프리셋 저장(BR5.2)
     입력 잘못은 InputError(status 400), 지라 읽기 실패는 JiraReadError(status 502) 로 던진다.
   왜:   화면이 사람 손으로 하던 '고르기'(프리셋 적용 · 버전 고르기 · 기본 1~3차)를 봇에서는 서버가 같은 규칙으로 한 번만 한다.
         채운 값은 미리보기의 Plan.input 이 되고, 실행은 그 값을 그대로 쓴다 — 사람이 본 15건이 실행 때 32건이 되지 않게(BR4.1).
   쓰는 법(서버 kr-api.js):
     const { input, blocked } = await KI.resolve('bulk-create', body.input, { fetch: 주인읽기fetch, config });
     KI.validate('bulk-create', input);   // 실행 때는 resolved 만 다시 거른다
   fetch 는 (path, opts) → Response 꼴(지라 경로 /rest/api/3/…). 여기서는 GET 만 보낸다. */

const U = require('./utils.js');
const M = require('./kr-maint.js');

class InputError extends Error {
    constructor(message) {
        super(message);
        this.name = 'InputError';
        this.status = 400;
        this.code = 'bad_input';
    }
}
class JiraReadError extends Error {
    constructor(message, jiraStatus) {
        super(message);
        this.name = 'JiraReadError';
        this.status = 502;
        this.code = 'jira_read';
        this.jiraStatus = jiraStatus || 0;
    }
}

const OPS = ['bulk-create', 'maint', 'version', 'bulk-edit', 'subtask-move', 'subtask-undo'];
const DEFAULT_PROJECT = 'PM';
const PROJECT_RE = /^[A-Z][A-Z0-9_]{1,19}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const MOVE_LOG_RE = /^move-[0-9A-Za-z-]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NEW_ROW_TYPES = ['Epic', 'Task', 'Sub-task'];
const MODES = ['set', 'add', 'remove'];
// 한 번에 다루는 양 (BR4.2)
const LIMITS = { createRows: 50, editKeys: 100, subtaskItems: 50 };
const NAME_MAX = 100;        // 프리셋 · 버전 이름 (BR6.1)
const SUMMARY_MAX = 255;     // 지라 제목 칸 한도
const PRESET_STR_MAX = 200;  // 프리셋 칸 글자 (BR5.2)
const PRESET_ARR_MAX = 50;   // 프리셋 칸 배열
// 화면 generateMaintPreview 의 기본 빌드 에픽 라벨과 같아야 한다 (index.html 7445)
const DEFAULT_MAINT_LABEL = '서버 / AOS, iOS, PC, OneStore 데이터 패치 빌드';

const str = v => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());
const strList = v => (Array.isArray(v) ? v : str(v) ? str(v).split(/[,\n]/) : []).map(str).filter(Boolean);
const clone = x => JSON.parse(JSON.stringify(x === undefined ? null : x));
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => o[k] !== undefined && o[k] !== null && o[k] !== '';

/* ── 지라 읽기 ── */
async function getJson(fetchFn, path) {
    if (typeof fetchFn !== 'function') throw new TypeError('지라 읽기 fetch 가 필요합니다.');
    let r;
    try {
        r = await fetchFn(path, { method: 'GET' });
    } catch (e) {
        if (e && e.code === 'FORBIDDEN_REQUEST') throw e;
        throw new JiraReadError(`지라를 읽지 못했습니다: ${(e && e.message) || e}`);
    }
    let text = '';
    try { text = await r.text(); } catch (e) { console.warn('[kr-input] 지라 응답 본문을 읽지 못함:', e && e.message); }
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (!r.ok) throw new JiraReadError(`지라 읽기 실패 (HTTP ${r.status}): ${U.parseJiraErrorMsg(text || '', '', '')}`, r.status);
    return data;
}

/* ── 공통 거르기 ── */
function projectOf(v) {
    const p = str(v || DEFAULT_PROJECT).toUpperCase();
    if (!PROJECT_RE.test(p)) throw new InputError(`프로젝트 키 모양이 아닙니다: ${p || '(없음)'} (예: PM)`);
    return p;
}
function keyOf(v, what = '티켓 키') {
    const k = str(v).toUpperCase();
    if (!KEY_RE.test(k)) throw new InputError(`${what} 모양이 아닙니다: ${k || '(없음)'} (예: PM-123)`);
    return k;
}
function keysOf(v, what) {
    const raw = Array.isArray(v) ? v : str(v).split(/[\s,]+/);
    const keys = raw.map(x => str(x).toUpperCase()).filter(Boolean);
    const bad = keys.filter(k => !KEY_RE.test(k));
    if (bad.length) throw new InputError(`${what || '티켓 키'} 모양이 아닌 것: ${bad.slice(0, 5).join(', ')}`);
    return [...new Set(keys)];
}
function nameOf(v, what) {
    const s = str(v);
    if (s.length > NAME_MAX) throw new InputError(`${what} 이 너무 깁니다 (${s.length}자, ${NAME_MAX}자까지).`);
    return s;
}
function modeOf(v, what) {
    const m = str(v || 'set');
    if (!MODES.includes(m)) throw new InputError(`${what} 은 set · add · remove 중 하나입니다 (${m}).`);
    return m;
}
function checkOp(op) {
    if (!OPS.includes(op)) throw new InputError(`모르는 작업입니다: ${op} (${OPS.join(' · ')})`);
}

/* ── bulk-create: 프리셋 합치기 (index.html applyPreset · 프리셋줄설정 과 같은 규칙) ── */

// 프리셋 한 줄의 설정 — 하위 태스크에 따로 적힌 것이 먼저, 없으면 프리셋 값 (화면 프리셋줄설정)
function presetRowSettings(p, s) {
    const row = (typeof s === 'object' && s) || {};
    const pick = (near, far) => ((near && near.length) ? [...near] : [...(far || [])]);
    return {
        assignee: row.assignee || p.assignee || '',
        assigneeName: row.assigneeName || p.assigneeName || '',
        reporter: row.reporter || p.reporter || '',
        reporterName: row.reporterName || p.reporterName || '',
        description: row.description || '',
        comps: pick(row.comps, p.component),
        labels: pick(row.labels, p.labels),
        watchers: pick(row.watchers, p.watcher),
        watcherNames: { ...(p.watcherNames || {}), ...(row.watcherNames || {}) },
        groups: pick(row.groups, p.watcherGroup),
    };
}
const rowText = r => (typeof r === 'string' ? r : str(r && r.text));
const addAll = (list, more) => (more || []).forEach(x => { if (!list.includes(x)) list.push(x); });

// 공통 칸(와쳐 · 그룹 · 컴포넌트 · 레이블)에 프리셋 값을 더한다 — 이미 있는 것은 그대로, 없는 것만 뒤에
function mergePresetCommon(common, p) {
    addAll(common.watchers, p.watcher);
    addAll(common.groups, p.watcherGroup);
    addAll(common.comps, p.component);
    addAll(common.labels, p.labels);
}
// 프리셋 하위 → 줄. 같은 이름 줄이 이미 있으면 건너뛴다 (화면은 줄 글자 그대로 견준다)
function addPresetRows(rows, p, type) {
    (p.subtasks || []).forEach(s => {
        const name = typeof s === 'string' ? s : s && s.name;
        if (rows.some(r => rowText(r) === name)) return;
        const row = { text: name, settings: presetRowSettings(p, s) };
        if (type) row.type = type;
        rows.push(row);
    });
}
function applyPreset(out, p) {
    if (out.mode === 'existing') {
        if (p.reporterName) out.reporterId = p.reporter || '';
        mergePresetCommon(out.common, p);
        addPresetRows(out.rows, p, null);
        return out;
    }
    if (p.assigneeName) { out.assigneeName = p.assigneeName; out.assigneeId = p.assignee || ''; }
    if (p.reporterName) out.reporterId = p.reporter || '';
    mergePresetCommon(out.common, p);
    addPresetRows(out.rows, p, p.issueType && p.issueType !== 'Mixed' ? p.issueType : 'Epic');
    return out;
}
function findPreset(config, name) {
    const list = (config && Array.isArray(config.jiraPresets)) ? config.jiraPresets : [];
    const p = list.find(x => x && x.name === name);
    if (!p) throw new InputError(`없는 프리셋입니다: ${name}. /api/kr/presets 로 이름을 확인해 주세요.`);
    return clone(p);
}
// 봇 줄 → lib 줄: 글자 하나 또는 { text, type?, settings? }
function botRow(r) {
    if (typeof r === 'string') return r;
    if (!isObj(r)) throw new InputError('rows 의 줄은 글자 또는 { text, type } 이어야 합니다.');
    const row = { text: str(r.text || r.summary) };
    if (has(r, 'type')) row.type = str(r.type);
    if (isObj(r.settings)) row.settings = clone(r.settings);
    return row;
}
function commonOf(b) {
    return { comps: strList(b.comps || b.components), labels: strList(b.labels), watchers: strList(b.watchers), groups: strList(b.groups) };
}
function resolveBulkCreate(b, config) {
    const mode = str(b.mode);
    if (!['existing', 'new', 'clone'].includes(mode)) throw new InputError(`mode 는 existing(기존 티켓에 추가) · new(신규) · clone(복제) 중 하나입니다 (${mode || '없음'}).`);
    const projectKey = projectOf(b.projectKey);
    if (mode === 'clone') {
        if (has(b, 'preset')) throw new InputError('복제(clone)에는 프리셋을 쓰지 않습니다.');
        return { mode, projectKey, newVersion: str(b.newVersion), rows: Array.isArray(b.rows) ? clone(b.rows) : [] };
    }
    const rows = (Array.isArray(b.rows) ? b.rows : strList(b.rows)).map(botRow);
    const out = mode === 'existing'
        ? { mode, projectKey, parentKey: str(b.parentKey).toUpperCase(), childType: str(b.childType) || 'Sub-task', fixVersion: str(b.fixVersion),
            priority: str(b.priority) || 'Medium', reporterId: str(b.reporterId), common: commonOf(b), rows }
        : { mode, projectKey, fixVersion: str(b.fixVersion), parentKey: str(b.parentKey).toUpperCase(), priority: str(b.priority) || 'Medium',
            assigneeId: str(b.assigneeId), assigneeName: str(b.assigneeName), reporterId: str(b.reporterId), common: commonOf(b), rows };
    if (mode === 'new') out.rows = out.rows.map(r => (typeof r === 'string' && has(b, 'type') ? { text: r, type: str(b.type) } : r));
    if (has(b, 'preset')) applyPreset(out, findPreset(config, str(b.preset)));
    return out;
}

/* ── bulk-edit: 봇 칸 → lib 칸 ── */
async function keysFromJql(fetchFn, jql) {
    const q = str(jql);
    if (q.length > 2000) throw new InputError('JQL 이 너무 깁니다 (2000자까지).');
    const d = await getJson(fetchFn, `/rest/api/3/search/jql?jql=${encodeURIComponent(q)}&fields=summary&maxResults=${LIMITS.editKeys}`);
    const issues = (d && d.issues) || [];
    if (issues.length > LIMITS.editKeys || (d && d.nextPageToken && !d.isLast)) {
        throw new InputError(`${LIMITS.editKeys}건 넘음 — JQL 을 좁혀 나눠 주세요.`);
    }
    return issues.map(i => i.key).filter(Boolean);
}
function titleMsOf(b) {
    const t = isObj(b.titleMs) ? b.titleMs : { from: b.titleFrom, to: b.titleTo };
    return { from: str(t.from), to: str(t.to) };
}
async function resolveBulkEdit(b, fetchFn) {
    const projectKey = projectOf(b.projectKey);
    let keys = has(b, 'keys') ? keysOf(b.keys) : [];
    if (!keys.length && has(b, 'jql')) {
        keys = await keysFromJql(fetchFn, b.jql);
        if (!keys.length) return { input: { projectKey, keys: [] }, blocked: '고른 티켓 없음 — JQL 에 맞는 티켓이 없습니다.' };
    }
    const t = titleMsOf(b);
    const o = { projectKey, keys };
    o.usedTitleMs = Boolean(t.from || t.to);
    o.fromMs = t.from; o.toMs = t.to;
    o.usedFixVer = has(b, 'fixVersion');
    o.fixVerMode = modeOf(b.fixVersionMode || b.fixVerMode, 'fixVersionMode');
    o.fixVerName = str(b.fixVersion);
    o.usedLabels = b.labels !== undefined && b.labels !== null;
    o.labelsMode = modeOf(b.labelsMode, 'labelsMode');
    o.labels = strList(b.labels);
    o.usedComps = (b.comps !== undefined && b.comps !== null) || (b.components !== undefined && b.components !== null);
    o.compsMode = modeOf(b.compsMode, 'compsMode');
    o.comps = strList(b.comps || b.components);
    o.usedAssignee = has(b, 'assigneeId') || has(b, 'assigneeName');
    o.assigneeId = str(b.assigneeId); o.assigneeName = str(b.assigneeName);
    o.usedReporter = has(b, 'reporterId') || has(b, 'reporterName');
    o.reporterId = str(b.reporterId); o.reporterName = str(b.reporterName);
    o.usedPriority = has(b, 'priority');
    o.priority = str(b.priority);
    return { input: o, blocked: null };
}

/* ── maint: 점검일 → 수정 버전 · 기본 1~3차 · 주간 틀 ── */
function yymmddOf(date) {
    const [y, m, d] = date.split('-');
    return y.slice(2) + m + d;
}
async function findMaintVersion(fetchFn, projectKey, date) {
    const ymd = yymmddOf(date);
    const list = await getJson(fetchFn, `/rest/api/3/project/${projectKey}/versions`);
    const hits = (Array.isArray(list) ? list : []).filter(v => v && !v.released && !v.archived && String(v.name || '').includes(ymd)).map(v => v.name);
    if (hits.length === 1) return { version: hits[0] };
    if (!hits.length) return { blocked: `수정 버전을 정해 주세요 — 이름에 ${ymd} 가 든 출시 안 된 ${projectKey} 버전이 없습니다.` };
    return { blocked: `수정 버전을 정해 주세요 (후보: ${hits.slice(0, 10).join(', ')})` };
}
// 화면 순서: [기존 에픽 불러오기] → [미리보기](비어 있는 1~3차만 기본 라벨로) — 같은 요청을 보낸다(kr-maint readExistingEpics 와 같음)
async function defaultEpics(fetchFn, ver, date) {
    // (2026-12-12 QA: 버전 이름의 \ · " 를 이스케이프 — readVersionIssues 와 같은 꼴)
    const jql = encodeURIComponent(`fixVersion="${String(ver).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" AND issuetype=Epic ORDER BY summary ASC`);
    const d = await getJson(fetchFn, `/rest/api/3/search/jql?jql=${jql}&fields=summary,fixVersions&maxResults=50`);
    const loaded = M.mergeExistingEpics([], (d && d.issues) || [], ver, date).epics;
    const filled = U.fillDefaultMaintEpics(loaded, { label: DEFAULT_MAINT_LABEL, ordinals: [1, 2, 3], version: ver }).items;
    return M.recalcEpics(filled, ver, date);
}
function dateOf(v) {
    const d = str(v);
    // (2026-12-12 QA: 2026-02-31 같은 없는 날짜는 Date 가 넘겨 버리므로 년·월·일이 입력과 같은지 확인)
    const dt = new Date(d + 'T00:00:00');
    const real = !Number.isNaN(dt.getTime()) && `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}` === d;
    if (!DATE_RE.test(d) || !real) throw new InputError(`점검일(date)은 YYYY-MM-DD 로 주세요 (${d || '없음'}).`);
    return d;
}
async function resolveMaint(b, fetchFn, config) {
    const projectKey = projectOf(b.projectKey);
    const date = dateOf(b.date);
    const out = { projectKey, date, reporterId: str(b.reporterId), autoDate: b.autoDate === true, loadExistingEpics: false };
    // 주간 틀: 봇이 준 것, 아니면 서버에 저장한 고정 항목, 그것도 없으면 화면과 같은 기본값 (2026-11-25 U11 점검 R-01)
    out.weekly = Array.isArray(b.weekly) ? clone(b.weekly) : M.buildWeeklyState(M.weeklyTemplateOf(config));
    if (has(b, 'version')) out.version = str(b.version);
    else {
        const v = await findMaintVersion(fetchFn, projectKey, date);
        if (v.blocked) return { input: out, blocked: v.blocked };
        out.version = v.version;
    }
    if (Array.isArray(b.epics)) {
        out.epics = clone(b.epics);
        out.loadExistingEpics = b.loadExistingEpics === true;
    } else {
        out.epics = await defaultEpics(fetchFn, out.version, date);
    }
    return { input: out, blocked: null };
}

/* ── version · subtask ── */
function resolveVersion(b) {
    const out = { mode: str(b.mode) || 'single', projectKey: projectOf(b.projectKey) };
    for (const k of ['name', 'description', 'startDate', 'releaseDate', 'milestone', 'suffix']) if (has(b, k)) out[k] = str(b[k]);
    if (!has(b, 'releaseDate') && has(b, 'release_date')) out.releaseDate = str(b.release_date);
    for (const k of ['year', 'month']) if (has(b, k)) out[k] = Number(b[k]);
    if (Array.isArray(b.skip)) out.skip = b.skip.map(str);
    return out;
}
function resolveSubtaskMove(b) {
    const out = { mode: str(b.mode) || 'move', targetParentKey: str(b.target || b.targetParentKey).toUpperCase() };
    if (has(b, 'keys')) out.keys = keysOf(b.keys);
    const src = str(b.fromParent || b.sourceKey).toUpperCase();
    if (src) out.sourceKey = src;
    if (has(b, 'keyword')) out.keyword = str(b.keyword);
    return out;
}

/* ── 채우기 (미리보기 때 한 번) ── */
async function resolve(op, botInput, { fetch, config } = {}) {
    checkOp(op);
    if (!isObj(botInput)) throw new InputError('input 이 비었습니다.');
    const b = clone(botInput);
    let r;
    if (op === 'bulk-create') r = { input: resolveBulkCreate(b, config), blocked: null };
    else if (op === 'bulk-edit') r = await resolveBulkEdit(b, fetch);
    else if (op === 'maint') r = await resolveMaint(b, fetch, config);
    else if (op === 'version') r = { input: resolveVersion(b), blocked: null };
    else if (op === 'subtask-move') r = { input: resolveSubtaskMove(b), blocked: null };
    else r = { input: { logId: str(b.logId) }, blocked: null };
    if (!r.blocked) validate(op, r.input);
    return r;
}

/* ── 거르기 (BR6.1) · 한도 (BR4.2) — 미리보기와 실행 둘 다 ── */
function validateBulkCreate(i) {
    if (!['existing', 'new', 'clone'].includes(i.mode)) throw new InputError(`mode 가 틀립니다 (${i.mode}).`);
    const rows = Array.isArray(i.rows) ? i.rows : [];
    if (i.mode === 'clone') {
        nameOf(i.newVersion, '새 수정 버전 이름');
        if (rows.length > LIMITS.createRows) throw new InputError(`복제 줄이 ${rows.length}개입니다 — ${LIMITS.createRows}줄까지, 나눠 주세요.`);
        rows.forEach((r, n) => {
            if (!isObj(r)) throw new InputError(`${n + 1}번 복제 줄이 비었습니다.`);
            if (str(r.summary).length > SUMMARY_MAX) throw new InputError(`${n + 1}번 줄 제목이 너무 깁니다 (${SUMMARY_MAX}자까지).`);
        });
        return;
    }
    if (i.mode === 'existing' || i.parentKey) keyOf(i.parentKey, '상위 티켓 키');
    nameOf(i.fixVersion, '수정 버전 이름');
    const filled = rows.map((r, oi) => ({ r, oi })).filter(x => rowText(x.r).trim());
    if (filled.length > LIMITS.createRows) throw new InputError(`만들 줄이 ${filled.length}개입니다(프리셋 하위 포함) — ${LIMITS.createRows}줄까지, 나눠 주세요.`);
    filled.forEach(({ r, oi }) => {
        if (rowText(r).length > SUMMARY_MAX) throw new InputError(`${oi + 1}번 줄 제목이 너무 깁니다 (${SUMMARY_MAX}자까지).`);
        // 신규 탭: 유형이 비면 lib 는 Epic 으로 만든다 — 봇은 막는다
        if (i.mode === 'new' && !NEW_ROW_TYPES.includes(isObj(r) ? r.type : undefined)) {
            throw new InputError(`${oi + 1}번 줄 유형이 없거나 틀립니다 — Epic · Task · Sub-task 중 하나로 주세요 (${(isObj(r) && r.type) || '없음'}).`);
        }
    });
}
function validate(op, input) {
    checkOp(op);
    if (!isObj(input)) throw new InputError('실행할 입력(input)이 없습니다.');
    if (has(input, 'projectKey')) projectOf(input.projectKey);
    if (op === 'bulk-create') validateBulkCreate(input);
    else if (op === 'bulk-edit') {
        const keys = keysOf(input.keys);
        if (keys.length > LIMITS.editKeys) throw new InputError(`${LIMITS.editKeys}건 넘음 (${keys.length}건) — 나눠 주세요.`);
    } else if (op === 'maint') {
        dateOf(input.date);
        nameOf(input.version, '수정 버전 이름');
    } else if (op === 'version') {
        nameOf(input.name, '버전 이름');
        nameOf(input.milestone, '마일스톤');
        if (input.mode === 'bulk' && has(input, 'month') && !(Number(input.month) >= 1 && Number(input.month) <= 12)) throw new InputError('일괄 버전은 한 달씩 — month 는 1~12 입니다.');
    } else if (op === 'subtask-move') {
        keyOf(input.targetParentKey, '새 상위(target) 키');
        if (has(input, 'sourceKey')) keyOf(input.sourceKey, '기준 에픽/태스크 키');
        const keys = has(input, 'keys') ? keysOf(input.keys) : [];
        if (keys.length > LIMITS.subtaskItems) throw new InputError(`옮길 것이 ${keys.length}건입니다 — ${LIMITS.subtaskItems}건까지, 나눠 주세요.`);
    } else if (op === 'subtask-undo') {
        if (!MOVE_LOG_RE.test(str(input.logId))) throw new InputError(`이동 기록 id 모양이 아닙니다: ${str(input.logId) || '(없음)'} (예: move-2026-11-25T…)`);
    }
    return input;
}
// 미리보기 뒤에야 셀 수 있는 양 — 기준 에픽 밑에서 찾은 서브태스크 수 (note 없는 줄 = 옮길 줄)
function checkPlanLimits(op, plan) {
    if (op !== 'subtask-move' || !plan || !Array.isArray(plan.items)) return;
    const moving = plan.items.filter(it => it && !it.note).length + (plan.more || 0);
    if (moving > LIMITS.subtaskItems) throw new InputError(`옮길 것이 ${moving}건입니다 — ${LIMITS.subtaskItems}건까지, 키워드로 좁히거나 나눠 주세요.`);
}
/* 미리보기가 찾은 것을 실행 입력으로 고정한다 (2026-11-25 U11 점검 R-02).
   서브태스크를 기준 에픽/태스크(fromParent · keyword)로 고르면 실행이 다시 찾아 미리보기와 [실행] 사이에 늘어난 것까지 옮겼다 —
   이제 미리보기가 보인 '옮길 줄' 의 키를 Plan.input.keys 로 박아 실행은 그 키만 옮긴다(sourceKey · keyword 는 이동 기록용으로 남는다).
   checkPlanLimits 뒤에 부른다(옮길 줄이 모두 보이는 100줄 안에 있다). 다른 작업은 그대로 돌려준다 */
function freezePlanInput(op, plan) {
    if (op !== 'subtask-move' || !plan || plan.blocked || !isObj(plan.input)) return plan;
    if (Array.isArray(plan.input.keys) && plan.input.keys.length) return plan;
    const moving = (plan.items || []).filter(it => it && !it.note).map(it => it.key);
    plan.input = { ...plan.input, keys: keysOf(moving, '미리보기가 찾은 티켓 키') };
    return plan;
}
// 실행 때 거르기 — validate 에 더해 서브태스크는 미리보기에서 고정한 키가 있어야 한다(없으면 실행이 다시 찾아 한도를 넘을 수 있다)
function validateRun(op, input) {
    validate(op, input);
    if (op === 'subtask-move' && !(Array.isArray(input.keys) && input.keys.length)) {
        throw new InputError('옮길 티켓 키가 미리보기에서 고정되지 않은 제안입니다 — 다시 제안해 주세요.');
    }
    return input;
}

/* ── 봇의 프리셋 저장 (BR5.2) ── */
const PRESET_TEXT = ['issueType', 'assignee', 'assigneeName', 'reporter', 'reporterName'];
const PRESET_LIST = ['component', 'labels', 'watcher', 'watcherGroup'];
const PRESET_FIELDS = new Set([...PRESET_TEXT, ...PRESET_LIST, 'watcherNames', 'subtasks']);

function validatePresetName(name) {
    const n = str(name);
    if (!n) throw new InputError('프리셋 이름이 비었습니다.');
    if (n.length > NAME_MAX) throw new InputError(`프리셋 이름이 너무 깁니다 (${n.length}자, ${NAME_MAX}자까지).`);
    return n;
}
function presetText(v, what) {
    if (typeof v !== 'string') throw new InputError(`${what} 은 글자여야 합니다.`);
    if (v.length > PRESET_STR_MAX) throw new InputError(`${what} 이 너무 깁니다 (${PRESET_STR_MAX}자까지).`);
    return v;
}
function presetList(v, what) {
    if (!Array.isArray(v)) throw new InputError(`${what} 은 배열이어야 합니다.`);
    if (v.length > PRESET_ARR_MAX) throw new InputError(`${what} 이 ${v.length}개입니다 (${PRESET_ARR_MAX}개까지).`);
    return v.map((x, n) => presetText(x, `${what}[${n}]`));
}
function presetSubtask(s, n) {
    if (typeof s === 'string') return { name: presetText(s, `subtasks[${n}]`) };
    if (!isObj(s)) throw new InputError(`subtasks[${n}] 는 { name, assignee?, assigneeName? } 이어야 합니다.`);
    const extra = Object.keys(s).filter(k => !['name', 'assignee', 'assigneeName'].includes(k));
    if (extra.length) throw new InputError(`subtasks[${n}] 에 고칠 수 없는 칸: ${extra.join(', ')}`);
    const out = { name: presetText(s.name, `subtasks[${n}].name`) };
    if (!out.name.trim()) throw new InputError(`subtasks[${n}].name 이 비었습니다.`);
    if (s.assignee !== undefined) out.assignee = presetText(s.assignee, `subtasks[${n}].assignee`);
    if (s.assigneeName !== undefined) out.assigneeName = presetText(s.assigneeName, `subtasks[${n}].assigneeName`);
    return out;
}
// 고칠 수 있는 칸 · 크기만 통과. 깨끗한 사본을 돌려준다
function validatePresetFields(fields) {
    if (!isObj(fields)) throw new InputError('fields 는 { 칸: 값 } 이어야 합니다.');
    const keys = Object.keys(fields);
    if (!keys.length) throw new InputError('바꿀 칸이 없습니다.');
    const bad = keys.filter(k => !PRESET_FIELDS.has(k));
    if (bad.length) throw new InputError(`고칠 수 없는 칸: ${bad.join(', ')} (고칠 수 있는 칸: ${[...PRESET_FIELDS].join(' · ')})`);
    const out = {};
    for (const k of keys) {
        const v = fields[k];
        if (PRESET_TEXT.includes(k)) out[k] = presetText(v, k);
        else if (PRESET_LIST.includes(k)) out[k] = presetList(v, k);
        else if (k === 'watcherNames') {
            if (!isObj(v)) throw new InputError('watcherNames 는 { accountId: 이름 } 이어야 합니다.');
            const ids = Object.keys(v);
            if (ids.length > PRESET_ARR_MAX) throw new InputError(`watcherNames 가 ${ids.length}개입니다 (${PRESET_ARR_MAX}개까지).`);
            out[k] = {};
            ids.forEach(id => { out[k][presetText(id, 'watcherNames 의 열쇠')] = presetText(v[id], `watcherNames.${id}`); });
        } else {
            if (!Array.isArray(v)) throw new InputError('subtasks 는 배열이어야 합니다.');
            if (v.length > PRESET_ARR_MAX) throw new InputError(`subtasks 가 ${v.length}개입니다 (${PRESET_ARR_MAX}개까지).`);
            out[k] = v.map(presetSubtask);
        }
    }
    return out;
}
// 서버 프리셋 위에 fields 를 칸 단위로 덮는다(배열은 통째로 — 보낸 칸만). 없는 이름이면 새 프리셋. 시각 · 저장한 사람은 부르는 쪽이 찍는다
function mergePreset(cur, fields, name) {
    const base = isObj(cur) ? clone(cur) : {};
    const { updatedAt: _a, updatedBy: _b, baseUpdatedAt: _c, ...rest } = base;
    return { ...rest, ...clone(fields), name: name || rest.name };
}

module.exports = {
    resolve, validate, validateRun, checkPlanLimits, freezePlanInput,
    validatePresetName, validatePresetFields, mergePreset,
    applyPreset, presetRowSettings,
    InputError, JiraReadError, OPS, LIMITS, DEFAULT_MAINT_LABEL,
};
