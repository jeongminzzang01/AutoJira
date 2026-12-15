'use strict';
/* 국내 지라 봇 API (KrJiraApi, 계약 C9 · 2026-11-25 U11) — 파트너봇이 국내 지라 6메뉴를 제안 → [실행] 으로 쓰는 길.

   무엇: mount(app, deps) 가 아래 주소를 붙인다.
     POST /api/kr/:op/preview   미리보기 — 주인 자격(지라자격)으로 읽기만(readOnlyGuard), 봇 입력을 채워(kr-input) lib preview → Plan.
                                Plan.input = 채운 값. 파트너봇은 이것을 제안에 저장해 실행 때 그대로 보낸다(BR4.1)
     POST /api/kr/:op/run       실행 시작 — { plan: { op, input }, proposalId }. 입력 거르기 → 누른 사람 지라 연결(C2) →
                                kr-runs/<proposalId>.json 배타 생성(있으면 409) → 202 { jobId } → 뒤에서 그 사람 자격으로 lib run
     GET  /api/kr/jobs/:id      작업 상태 { state: running · done · blocked · error, progress, result, code, error }
     GET  /api/kr/presets       프리셋 목록 [{ name, updatedAt, updatedBy }] — 지라를 부르지 않고 누구나 읽는다(BR5.1)
     GET  /api/kr/presets/:name 프리셋 하나 전체
     PUT  /api/kr/presets/:name 봇의 프리셋 저장 { fields, baseUpdatedAt } — 판 확인 · 서버 시각 · 저장한 사람(BR5.2)
     ops: bulk-create · maint · version · bulk-edit · subtask-move · subtask-undo
   왜:   쓰기는 봇 제안 → 요청한 사람의 [실행] 으로만(BR1.1), 그리고 누른 사람의 지라 계정으로 남아야 한다(BR2.1 — 주인 자격으로 떨어지지 않음).
         미리보기 · 실행 · 작업 상태 · 프리셋 저장은 이 PC 의 파트너봇(ServiceTrust C1)만 부른다(BR1.3) — 미리보기도 주인 자격으로 읽기 때문.
         오래 걸리는 생성(50줄 + 와쳐)은 '시작 POST → { jobId } → 상태 GET' 꼴(팀 규칙, BR2.3).
         지라가 401(토큰 거절)을 주면 그 뒤로는 보내지 않는다. 쓰기가 한 건도 성공하지 않았으면 blocked(token_rejected) 로 두고
         기록을 지워 연결을 다시 한 뒤 같은 제안을 누를 수 있게 한다. 한 건이라도 만들었으면 기록을 남겨 다시 실행을 막는다(중복 생성 막기).
   쓰는 법(server.js):
     require('./kr-api').mount(app, { ownerCred: 지라자격, configPath: CONFIG_PATH });
   deps(시험에서 바꿔 끼움): ownerCred() → { domain, email, token } · rawFetchFor({ domain, auth }) → (path, opts) → Response ·
     runsDir(기본 kr-runs/) · moveLogDir(기본 move-logs/) · configPath · now() → ms · sleep(ms)(재시도 기다림)
   토큰 · 비밀값은 응답 · 로그 · kr-runs 기록 어디에도 싣지 않는다. DELETE 주소는 없다.
   누른 사람 지라: 그 사람 PC 도우미(PM AGENT 중계)만 — 서버에 모은 연결 파일(jira-tokens.json) 길은 없앴다
   (2026-12-09 사용자: 모든 로그인 정보는 각자 로컬에). 없으면 공용 계정 쓰기가 켜져 있을 때만 주인 계정. */

const fs = require('fs');
const path = require('path');
// 이 PC(d:\AUTOJIRA) 사본: 팀 저장소의 shared/ 가 두 칸 위에 없으므로 같이 받아 둔 ./shared 를 쓴다
const serviceTrust = (() => { try { return require('../../shared/service-trust'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; return require('./shared/service-trust'); } })();
const JF = require('./lib/jira-fetch.js');
const R = require('./lib/kr-run.js');
const U = require('./lib/utils.js');
const KI = require('./lib/kr-input.js');
const SM = require('./lib/subtask-move.js');

const LIBS = {
    'bulk-create': require('./lib/kr-create.js'),
    maint: require('./lib/kr-maint.js'),
    version: require('./lib/kr-version.js'),
    'bulk-edit': require('./lib/kr-bulk.js'),
    'subtask-move': { preview: SM.preview, run: SM.run },
    'subtask-undo': { preview: SM.undoPreview, run: SM.undoRun },
};
const PROPOSAL_RE = /^A[0-9A-F]{6}$/;            // 파트너봇 제안 id — 파일 이름이 되므로 꼴부터 본다(BR2.2)
const MOVE_LOG_RE = /^move-[0-9A-Za-z-]+$/;
const KEEP_DAYS = 30;                             // kr-runs 보관
const BLOCKED_MEMO_MS = 15 * 60e3;                // 지운 막힘 기록을 상태 주소가 알려 줄 동안
const RESULT_MAX = 1024 * 1024;                   // 기록의 결과 요약 한도(1MB)
const LIST_KEEP = 200;
const RESTARTED = '서버가 다시 켜져 중간에 멈췄습니다 — 국내 지라에서 만든 것을 확인해 주세요(같은 제안 재실행은 막힘).';

const log = (...a) => console.log('[kr-api]', ...a);
const clone = x => JSON.parse(JSON.stringify(x === undefined ? null : x));

/* ── 파일 (원자적 쓰기: tmp → rename) ── */
function writeJsonAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
    fs.renameSync(tmp, file);
}
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw new Error(`기록을 읽지 못했습니다 (${path.basename(file)}): ${e.message}`);
    }
}

/* ── 막힘 · 오류 응답 ── */
function httpError(status, error, code) {
    const e = new Error(error);
    e.httpStatus = status;
    if (code) e.code = code;
    return e;
}
function sendError(res, e, where) {
    let status = e.httpStatus || 500;
    if (!e.httpStatus && e instanceof KI.InputError) status = 400;
    if (!e.httpStatus && e instanceof KI.JiraReadError) status = 502;
    if (status >= 500) log(`${where} 실패:`, e.message);
    const body = { error: e.message || String(e) };
    if (e.code && typeof e.code === 'string' && status !== 500) body.code = e.code;
    res.status(status).json(body);
}
// 라우트 오류는 JSON 으로 — express 4 · 5 어느 쪽에서도 같게
const wrap = (where, fn) => async (req, res) => {
    try {
        await fn(req, res);
    } catch (e) {
        sendError(res, e, where);
    }
};
// 이 PC 의 파트너봇인가 (C1). needActor 면 누른 사람도 있어야 한다
function trustOf(req, needActor) {
    const t = serviceTrust.verify(req);
    if (!t.trusted) throw httpError(403, '이 주소는 이 PC 의 파트너봇만 부를 수 있습니다.', 'unknown_user');
    if (needActor && !t.actorSlackId) throw httpError(403, '누가 실행했는지 알 수 없습니다 (X-PM-Actor 없음).', 'unknown_user');
    return t;
}
function libOf(op) {
    const lib = LIBS[op];
    if (!lib) throw httpError(400, `모르는 작업입니다: ${op} (${Object.keys(LIBS).join(' · ')})`);
    return lib;
}

/* ── 지라 fetch ── */
const basicAuth = (email, token) => 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
function defaultRawFetchFor({ domain, auth }) {
    return (p, o = {}) => fetch(`https://${domain}${p}`, {
        ...o,
        headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json', ...(o.headers || {}) },
        signal: AbortSignal.timeout(60000),
    });
}
/* 누른 사람 PC 도우미 (2026-11-25 사용자: 지라 토큰을 서버로 모으지 말자 — 각자 PC 에 저장한 걸 불러오기).
   PM AGENT(core/agent-relay.js)에 상태를 묻고, 요청은 PM AGENT 중계로 그 사람 PC 에 맡긴다 — 여기엔 토큰이 없다 */
const PM_AGENT = process.env.PM_AGENT_URL || 'http://127.0.0.1:9000';
async function defaultAgentState(slackId) {
    try {
        const r = await fetch(`${PM_AGENT}/api/agent/state`, { headers: serviceTrust.headers(slackId), signal: AbortSignal.timeout(10000) });
        return r.ok ? await r.json() : { paired: false, online: false, jira: null };
    } catch (e) { log('도우미 상태 확인 실패:', e.message); return { paired: false, online: false, jira: null }; }
}
function defaultAgentRawFetch(slackId) {
    return async (p, o = {}) => {
        let body;
        try { body = o.body ? JSON.parse(o.body) : undefined; } catch { body = undefined; }
        const r = await fetch(`${PM_AGENT}/api/agent/jira`, {
            method: 'POST', headers: { ...serviceTrust.headers(slackId), 'content-type': 'application/json' },
            body: JSON.stringify({ method: o.method || 'GET', path: p, body }), signal: AbortSignal.timeout(90000),
        });
        const j = await r.json().catch(() => ({}));
        // 도우미가 꺼졌거나 연결이 없어졌으면(중간에) — 지라 503 처럼 돌려 그 줄만 실패로 남긴다
        if (!r.ok) return new Response(JSON.stringify({ errorMessages: [j.error || `PM AGENT 응답 ${r.status}`] }), { status: 503 });
        const status = Number(j.status) || 502;
        const headers = j.retryAfter ? { 'retry-after': String(j.retryAfter) } : {};
        return new Response(status === 204 || status === 205 || status === 304 ? null : (j.text || ''), { status, headers });
    };
}

/* 401 을 본 뒤로는 보내지 않고 던진다(status 401) · 성공한 쓰기(POST · PUT)를 센다.
   lib 마다 반복 꼴이 달라도(일괄 수정 · 서브태스크는 자체 반복) 같은 규칙으로 멈추고 '쓰기 0건' 을 가린다(BR2.1). */
function trackFetch(jiraFetch) {
    const t = { unauthorized: false, writesOk: 0 };
    t.fetch = async (p, o = {}) => {
        if (t.unauthorized) {
            const e = new Error('지라가 토큰을 거절해 남은 요청은 보내지 않았습니다.');
            e.status = 401;
            e.code = 'TOKEN_REJECTED';
            throw e;
        }
        const r = await jiraFetch(p, o);
        const m = String(o.method || 'GET').toUpperCase();
        if (r.status === 401) t.unauthorized = true;
        else if (r.ok && (m === 'POST' || m === 'PUT')) t.writesOk++;
        return r;
    };
    return t;
}

/* ── 결과 요약 (토큰 · 요청 본문 없음, 1MB 넘으면 줄 자름) ── */
function capResult(result) {
    const r = clone(result || {});
    if (JSON.stringify(r).length <= RESULT_MAX) return r;
    const truncated = {};
    for (const k of ['ok', 'failed', 'skipped']) {
        if (Array.isArray(r[k]) && r[k].length > LIST_KEEP) { truncated[k] = r[k].length; r[k] = r[k].slice(0, LIST_KEEP); }
    }
    const before = r.undo && r.undo.before;
    if (before && typeof before === 'object' && Object.keys(before).length > LIST_KEEP) {
        truncated.undo = Object.keys(before).length;
        r.undo.before = Object.fromEntries(Object.keys(before).slice(0, LIST_KEEP).map(k => [k, before[k]]));
    }
    if (JSON.stringify(r).length > RESULT_MAX) {
        for (const k of ['ok', 'failed', 'skipped']) {
            (r[k] || []).forEach(x => ['item', 'reason', 'note'].forEach(f => { if (x && typeof x[f] === 'string') x[f] = x[f].slice(0, 300); }));
        }
    }
    r.truncated = truncated;
    return r;
}

function mount(app, deps = {}) {
    const ownerCred = deps.ownerCred || (() => ({}));
    const rawFetchFor = deps.rawFetchFor || defaultRawFetchFor;
    const agentState = deps.agentState || defaultAgentState;
    const agentRawFetch = deps.agentRawFetch || defaultAgentRawFetch;
    const runsDir = deps.runsDir || path.join(__dirname, 'kr-runs');
    const moveLogDir = deps.moveLogDir || path.join(__dirname, 'move-logs');
    const configPath = deps.configPath || path.join(__dirname, 'config.json');
    const now = deps.now || (() => Date.now());
    const retryOpts = deps.sleep ? { sleep: deps.sleep } : undefined;   // 지라 429 · 5xx 재시도 기다림 (시험은 바로 넘김)
    const iso = () => new Date(now()).toISOString();
    const running = new Set();             // 뒤에서 도는 작업 (시험의 waitIdle)
    const blockedMemo = new Map();          // 지운 막힘 기록: proposalId → { 기록, at }

    const runFile = id => path.join(runsDir, `${id}.json`);
    function readConfig() {
        if (!fs.existsSync(configPath)) return {};
        try {
            return JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
        } catch (e) {
            throw httpError(500, `설정 파일(config.json)이 깨져 읽지 못했습니다: ${e.message}`);
        }
    }
    function ownerFetch(op) {
        const c = ownerCred() || {};
        if (!c.domain || !c.email || !c.token) throw httpError(500, '국내 지라 도구에 지라 자격이 없습니다 (PM AGENT ▸ 연결 설정).');
        const raw = rawFetchFor({ domain: c.domain, auth: basicAuth(c.email, c.token) });
        return JF.guardFetch(JF.makeJiraFetch(raw, retryOpts), JF.readOnlyGuard(op));   // 미리보기는 GET 만 (BR1.2)
    }

    /* ── 이동 기록 (서브태스크 이동 · 되돌리기) — server.js /api/move-log 와 같은 폴더 · 같은 꼴 ── */
    function readLog(id) {
        if (!MOVE_LOG_RE.test(String(id || ''))) return null;
        return readJson(path.join(moveLogDir, `${id}.json`));
    }
    function saveLog(entry) {
        if (!entry || !MOVE_LOG_RE.test(String(entry.id || ''))) throw new Error('이동 기록 id 가 잘못됐습니다.');
        fs.mkdirSync(moveLogDir, { recursive: true });
        writeJsonAtomic(path.join(moveLogDir, `${entry.id}.json`), entry);
    }

    /* ── 작업 기록 kr-runs/<proposalId>.json ── */
    function updateRun(id, patch) {
        try {
            const cur = readJson(runFile(id));
            if (!cur) return;
            writeJsonAtomic(runFile(id), { ...cur, ...patch });
        } catch (e) {
            log(`작업 기록 고치기 실패 ${id}:`, e.message);
        }
    }
    function blockRun(id, code, message) {
        const rec = readJson(runFile(id)) || { proposalId: id };
        blockedMemo.set(id, { rec: { ...rec, state: 'blocked', code, error: message, endedAt: iso() }, at: now() });
        try {
            fs.unlinkSync(runFile(id));   // 다시 연결한 뒤 같은 제안을 다시 누를 수 있게 (BR2.1 · BR2.2 — 기록을 지우는 유일한 때)
        } catch (e) {
            log(`막힘 기록 지우기 실패 ${id}:`, e.message);
        }
    }
    // 서버 시작 때: 30일 지난 기록 지우기 · 실행 중이던 것은 error(다시 켜져 멈춤) (BR2.3)
    function cleanupRuns() {
        let files = [];
        try {
            files = fs.readdirSync(runsDir);
        } catch (e) {
            if (e.code !== 'ENOENT') log('kr-runs 를 볼 수 없음:', e.message);
            return;
        }
        for (const f of files) {
            const file = path.join(runsDir, f);
            try {
                if (f.endsWith('.tmp')) { fs.unlinkSync(file); continue; }
                if (!f.endsWith('.json')) continue;
                if (now() - fs.statSync(file).mtimeMs > KEEP_DAYS * 86400e3) { fs.unlinkSync(file); continue; }
                const rec = readJson(file);
                if (rec && rec.state === 'running') writeJsonAtomic(file, { ...rec, state: 'error', error: RESTARTED, endedAt: iso() });
            } catch (e) {
                log(`kr-runs 정리 실패 ${f}:`, e.message);
            }
        }
    }

    async function runJob({ op, input, id, raw }) {
        const tracker = trackFetch(JF.makeJiraFetch(raw, retryOpts));
        const ctx = {
            fetch: tracker.fetch, saveLog, readLog,
            onProgress: p => updateRun(id, { progress: { done: p.done, total: p.total } }),
        };
        const tokenRejected = () => tracker.unauthorized && tracker.writesOk === 0;
        let result;
        try {
            result = await libOf(op).run({ op, input }, ctx);
        } catch (e) {
            if (tokenRejected()) return blockRun(id, 'token_rejected', '지라가 연결된 토큰을 거절했습니다 — 다시 연결한 뒤 [실행] 을 다시 눌러 주세요.');
            log(`실행 오류 ${op} ${id}:`, e.message);
            return updateRun(id, { state: 'error', error: e.message || String(e), endedAt: iso() });
        }
        if (tokenRejected()) return blockRun(id, 'token_rejected', '지라가 연결된 토큰을 거절했습니다 — 다시 연결한 뒤 [실행] 을 다시 눌러 주세요.');
        const summary = capResult({ ...result, writesOk: tracker.writesOk });
        log(`실행 끝 ${op} ${id}: 성공 ${(result.ok || []).length} · 실패 ${(result.failed || []).length}${result.aborted ? ' · 멈춤' : ''}`);
        updateRun(id, { state: 'done', endedAt: iso(), result: summary });
    }

    /* ── 미리보기 ── */
    app.post('/api/kr/:op/preview', wrap('미리보기', async (req, res) => {
        trustOf(req, false);
        const op = req.params.op;
        const lib = libOf(op);
        const body = req.body || {};
        const fetchFn = ownerFetch(op);
        const { input, blocked } = await KI.resolve(op, body.input, { fetch: fetchFn, config: readConfig() });
        if (blocked) return res.json(R.makePlan(op, input, [], [], blocked));
        let plan;
        try {
            plan = await lib.preview(input, { fetch: fetchFn, readLog });
        } catch (e) {
            if (JF.isForbidden(e)) throw e;                       // 미리보기가 쓰려 했다 — 고칠 곳(500)
            if (e instanceof KI.InputError || e instanceof KI.JiraReadError) throw e;
            throw httpError(400, e.message || String(e));        // lib 의 입력 오류는 사람이 읽을 글
        }
        KI.checkPlanLimits(op, plan);
        KI.freezePlanInput(op, plan);   // 서브태스크: 미리보기가 찾은 키만 실행하게 (U11 점검 R-02)
        res.json(plan);
    }));

    /* ── 실행 시작 ── */
    app.post('/api/kr/:op/run', wrap('실행', async (req, res) => {
        const t = trustOf(req, true);
        const op = req.params.op;
        libOf(op);
        const body = req.body || {};
        const id = String(body.proposalId || '');
        if (!PROPOSAL_RE.test(id)) throw httpError(400, `제안 id 모양이 아닙니다: ${id.slice(0, 20) || '(없음)'}`);
        const plan = body.plan || {};
        if (plan.op && plan.op !== op) throw httpError(400, `다른 작업의 미리보기입니다 (${plan.op} ≠ ${op}).`);
        const input = KI.validateRun(op, plan.input);   // 채우기는 미리보기 때 끝났다 — 거르기 · 한도만 다시(BR4.1, 서브태스크는 고정한 키 필수)
        // 누른 사람 PC 도우미만 — 서버에 모은 토큰 길은 없앴다(2026-12-09)
        const ag = await agentState(t.actorSlackId);
        const viaAgent = !!(ag && ag.online && ag.jira);
        // 공용 계정 쓰기(2026-11-26 사용자: 테스트하면서 병행) — 각자 연결이 없으면 막지 않고 공용(PM AGENT 연결 설정) 계정으로. 끄면 아래처럼 막는다
        const viaShared = !viaAgent && !!(ag && ag.shared !== false && ownerCred() && ownerCred().email && ownerCred().token);
        if (!viaAgent && !viaShared) {
            // 비상 스위치 — 각자 PC 도우미를 안 쓰고 공용 계정만(2026-12-09). 공용 계정 쓰기가 꺼져 있으면 여기서 막힌다
            if (ag && ag.mode === 'server') throw httpError(403, 'PM AGENT 비상 스위치가 켜져 있어 각자 PC 지라를 쓰지 않아요 — 공용 계정 쓰기를 켜거나 비상 스위치를 되돌려야 해요(송종윤 PC).', 'need_link');
            if (ag && ag.paired && !ag.online) throw httpError(403, '내 PC 의 PM AGENT 도우미가 꺼져 있어요 — PC 를 켜 두고(절전 X) 다시 눌러 주세요.', 'agent_offline');
            if (!ag || !ag.paired) throw httpError(403, '내 PC 의 PM AGENT 도우미가 꺼져 있거나 아직 슬랙과 짝짓지 않았어요 — PC 를 켜 두고, 처음이면 슬랙에서 @pm_agent_assist 지라 연결 (내 PC 에 입력 창이 떠요).', 'not_paired');
            throw httpError(403, '지라 연결부터 해 주세요 — 슬랙에서 @pm_agent_assist 지라 연결 (내 PC 에 입력 창이 떠요).', 'need_link');
        }
        const domain = (ownerCred() || {}).domain;
        if (!domain) throw httpError(500, '국내 지라 도구에 지라 주소가 없습니다 (PM AGENT ▸ 연결 설정).');
        fs.mkdirSync(runsDir, { recursive: true });
        const rec = { proposalId: id, op, actor: t.actorSlackId, state: 'running', progress: { done: 0, total: 0 }, startedAt: iso() };
        try {
            fs.writeFileSync(runFile(id), JSON.stringify(rec, null, 1), { encoding: 'utf8', flag: 'wx' });   // 배타 생성 — 두 번째는 409 (BR2.2)
        } catch (e) {
            if (e.code === 'EEXIST') throw httpError(409, '이미 실행한 제안입니다.', 'already_run');
            throw e;
        }
        blockedMemo.delete(id);
        log(`실행 시작 ${op} ${id} (누른 사람 ${t.actorSlackId}, ${viaAgent ? '내 PC 도우미' : '공용 계정(각자 연결 없음)'})`);
        const raw = viaAgent ? agentRawFetch(t.actorSlackId)
            : rawFetchFor({ domain, auth: 'Basic ' + Buffer.from(`${ownerCred().email}:${ownerCred().token}`).toString('base64') });
        const job = runJob({ op, input, id, raw })
            .catch(e => { log(`작업 마무리 실패 ${id}:`, e.message); updateRun(id, { state: 'error', error: e.message, endedAt: iso() }); })
            .finally(() => running.delete(job));
        running.add(job);
        res.status(202).json({ jobId: id });
    }));

    /* ── 작업 상태 ── */
    app.get('/api/kr/jobs/:id', wrap('작업 상태', async (req, res) => {
        trustOf(req, false);
        const id = String(req.params.id || '');
        if (!PROPOSAL_RE.test(id)) throw httpError(400, '작업 id 모양이 아닙니다.');
        let rec = readJson(runFile(id));
        if (!rec) {
            const m = blockedMemo.get(id);
            if (m && now() - m.at < BLOCKED_MEMO_MS) rec = m.rec;
        }
        if (!rec) throw httpError(404, '없는 작업입니다 (지운 기록이거나 이 서버가 시작하지 않은 작업).', 'not_found');
        const { actor: _actor, ...shown } = rec;
        res.json({ jobId: id, ...shown });
    }));

    /* ── 프리셋 읽기 (지라 안 부름, 누구나) ── */
    app.get('/api/kr/presets', wrap('프리셋 목록', async (req, res) => {
        const list = (readConfig().jiraPresets || []).filter(p => p && typeof p === 'object');
        res.json(list.map(p => ({ name: p.name || '', updatedAt: p.updatedAt || 0, updatedBy: p.updatedBy || '' })));
    }));
    app.get('/api/kr/presets/:name', wrap('프리셋 읽기', async (req, res) => {
        const name = String(req.params.name || '');
        const p = (readConfig().jiraPresets || []).find(x => x && x.name === name);
        if (!p) throw httpError(404, `없는 프리셋입니다: ${name}`, 'not_found');
        res.json(p);
    }));

    /* ── 프리셋 저장 (봇) — 읽기 · 판정 · 합치기 · 쓰기를 await 없는 한 동기 구간에서 (BR5.2) ── */
    app.put('/api/kr/presets/:name', wrap('프리셋 저장', async (req, res) => {
        const t = trustOf(req, true);
        const name = KI.validatePresetName(req.params.name);
        const body = req.body || {};
        const fields = KI.validatePresetFields(body.fields);
        const base = Number(body.baseUpdatedAt);
        if (body.baseUpdatedAt === undefined || body.baseUpdatedAt === null || body.baseUpdatedAt === '' || !Number.isFinite(base)) {
            throw httpError(400, 'baseUpdatedAt(제안 때 읽은 프리셋의 updatedAt, 없던 프리셋이면 0)이 필요합니다.');
        }
        // 저장한 사람 이름 — 그 사람 PC 도우미가 알려 준 지라 이름(없으면 봇이 보낸 슬랙 이름)
        const ag = await agentState(t.actorSlackId);
        const by = String((ag && ag.jira && ag.jira.name) || body.actorName || t.actorSlackId).trim().slice(0, 80);
        // ── 여기부터 await 없음 ──
        const cfg = readConfig();
        const presets = Array.isArray(cfg.jiraPresets) ? cfg.jiraPresets : [];
        const cur = presets.find(p => p && p.name === name) || null;
        const merged = KI.mergePreset(cur, fields, name);
        const [v] = U.checkPresetVersion(presets, cfg.jiraPresetsDeleted || [], [{ ...merged, baseUpdatedAt: base }]);
        // PUT 은 늘 '고친 것' — updatedAt 이 base 와 같아도 서버 시각을 찍는다 (U10 점검 Minor 7)
        const stamped = { ...merged, updatedAt: Math.max(now(), v.floor), updatedBy: by };
        const next = cur ? presets.map(p => (p === cur ? stamped : p)) : [...presets, stamped];
        const r = U.reconcilePresets({ presets: [next], deleted: [cfg.jiraPresetsDeleted || []] });
        writeJsonAtomic(configPath, { ...cfg, jiraPresets: r.presets, jiraPresetsDeleted: r.deleted });
        // ── 여기까지 ──
        if (v.kind) log(`프리셋 판 겹침 ${name}: ${v.kind}${v.by ? ` (${v.by})` : ''}`);
        res.json({ saved: true, overwroteOther: Boolean(v.kind), kind: v.kind || null, by: v.by || '', created: !cur, updatedAt: stamped.updatedAt });
    }));

    cleanupRuns();
    return {
        runsDir,
        cleanupRuns,
        // 시험용: 뒤에서 도는 작업이 다 끝날 때까지
        waitIdle: async () => { while (running.size) await Promise.allSettled([...running]); },
    };
}

module.exports = { mount, trackFetch, capResult, PROPOSAL_RE };
