'use strict';
/* 화면 원본(index.html)을 Node 에서 그대로 돌리는 시험 틀.

   무엇: 작업본의 **지금** index.html 에서 마지막 인라인 <script> 본문을 꺼내
         node:vm 컨텍스트에 lib/*.js(<script src="lib/…"> 순서 그대로)와 함께 올린다.
         DOM · localStorage · alert · confirm · setTimeout · fetch 는 가짜다.
   왜:   lib/kr-*.js 가 화면과 **같은 지라 요청**을 보내는지(NFR6, BR2.1) 확인하려면
         손으로 베낀 코드가 아니라 화면 원본을 돌려 나온 요청과 견줘야 한다.
         고정 판이 아니라 지금 판을 읽으므로, 화면이 바뀌어 요청이 달라지면 비교 시험이 깨져
         lib 를 맞추라고 알려 준다(2026-11-25 사용자: 화면 바꿔 끼우기는 2단계로, 기준은 그때그때 만든다).
   쓰는 법:
     const { loadIndex } = require('./harness/load-index.js');
     const h = loadIndex({ dom: { newVersionName: 'M41_정기점검' }, responses: req => ({ status: 200, body: {} }) });
     h.set('jcTaskRows', { existing: ['a'], new: [], multi: [] });   // let/const 전역에 값 넣기
     await h.ctx.createNewVersion();
     await h.settle();                                                // 기다리지 않는 뒷일(목록 다시 그리기)까지
     h.calls   // [{ method, path, body }] — /jira-proxy 를 뗀 지라 요청, 보낸 순서대로
   - jiraFetch 는 원본 그대로 쓴다(재시도 규칙까지 기준에 들어감). 그 아래 fetch 만 가짜다.
   - confirmAsync(화면 확인창)는 늘 '예' 로 바꿔 끼운다. 물은 글은 h.confirms 에 남는다.
   - 없는 id 는 빈 요소(값 '')를 돌려준다 — 화면 원본이 그런 칸을 읽어도 멈추지 않게. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP_DIR = path.resolve(__dirname, '..', '..');
const INDEX_PATH = path.join(APP_DIR, 'index.html');

// index.html 에서 <script src="lib/…"> 목록과 마지막 인라인 <script> 본문을 꺼낸다
function readIndexScripts(indexPath = INDEX_PATH) {
    const html = fs.readFileSync(indexPath, 'utf8');
    const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
    const libs = [];
    let inline = null;
    let m;
    while ((m = re.exec(html))) {
        const attrs = m[1] || '';
        const src = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
        if (src) libs.push(src[1]);
        else inline = m[2];
    }
    if (inline == null) throw new Error('index.html 에서 인라인 <script> 를 찾지 못했습니다: ' + indexPath);
    return { libs, inline };
}

// 빈 클래스 목록
function makeClassList() {
    const set = new Set();
    return {
        add: (...c) => c.forEach(x => set.add(x)),
        remove: (...c) => c.forEach(x => set.delete(x)),
        toggle: (c, force) => {
            const on = force === undefined ? !set.has(c) : Boolean(force);
            if (on) set.add(c); else set.delete(c);
            return on;
        },
        contains: c => set.has(c),
        get length() { return set.size; },
        toString: () => [...set].join(' '),
    };
}

// 요소 메서드 — 받기만 하고 아무 일도 안 한다(찾기는 빈 요소 · 빈 목록)
const ELEMENT_METHODS = {
    addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    appendChild(x) { return x; }, insertBefore(x) { return x; }, removeChild(x) { return x; },
    replaceChild(x) { return x; }, insertAdjacentHTML() {}, insertAdjacentElement(_, x) { return x; },
    append() {}, prepend() {}, after() {}, before() {}, replaceWith() {}, remove() {},
    focus() {}, blur() {}, click() {}, select() {}, scrollIntoView() {}, scrollTo() {},
    setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
    toggleAttribute() { return false; },
    querySelector() { return makeElement(''); }, querySelectorAll() { return []; },
    getElementsByTagName() { return []; }, getElementsByClassName() { return []; },
    closest() { return makeElement(''); }, contains() { return false; }, matches() { return false; },
    cloneNode() { return makeElement(''); },
    getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 }; },
    animate() { return { finished: Promise.resolve(), cancel() {} }; },
    showModal() {}, close() {}, setSelectionRange() {}, checkValidity() { return true; }, reportValidity() { return true; },
};
/* 형제 · 자식은 없음(null) — 화면은 `while(node){ node = node.nextSibling }` 로 자식을 지우므로
   빈 요소를 돌려주면 끝나지 않는다. 부모는 하나뿐인 뿌리 요소(그 부모는 null)를 돌려준다. */
const ELEMENT_NULL_LINKS = new Set(['firstChild', 'lastChild', 'nextSibling', 'previousSibling',
    'firstElementChild', 'lastElementChild', 'nextElementSibling', 'previousElementSibling', 'offsetParent']);
const ELEMENT_PARENT_LINKS = new Set(['parentNode', 'parentElement']);
let ROOT_ELEMENT = null;

// 아무 속성이나 받는 가짜 요소. 값은 init(사례 입력 표)에서 온다
function makeElement(id, init) {
    const store = Object.create(null);
    Object.assign(store, {
        id: id || '', tagName: 'DIV', nodeName: 'DIV', nodeType: 1,
        value: '', checked: false, disabled: false, readOnly: false, hidden: false,
        textContent: '', innerHTML: '', innerText: '', className: '', title: '', type: '', name: '',
        selectedIndex: -1, scrollTop: 0, scrollHeight: 0, clientHeight: 0, offsetWidth: 0, offsetHeight: 0,
        options: [], children: [], childNodes: [], files: [],
        style: new Proxy({ cssText: '' }, {
            get: (t, k) => (k in t ? t[k] : ''),
            set: (t, k, v) => { t[k] = v; return true; },
        }),
        dataset: {},
        classList: makeClassList(),
    });
    if (init && typeof init === 'object' && !Array.isArray(init)) {
        for (const [k, v] of Object.entries(init)) {
            if (k === 'dataset') Object.assign(store.dataset, v);
            else store[k] = v;
        }
    } else if (init !== undefined) {
        // 값 하나만 적으면 value (체크 칸이면 true/false 를 checked 로)
        if (typeof init === 'boolean') store.checked = init;
        else store.value = String(init);
    }
    return new Proxy(store, {
        get(t, k) {
            if (k in t) return t[k];
            if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(ELEMENT_METHODS, k)) return ELEMENT_METHODS[k];
            if (ELEMENT_NULL_LINKS.has(k)) return null;
            if (ELEMENT_PARENT_LINKS.has(k)) {
                if (!ROOT_ELEMENT) ROOT_ELEMENT = makeElement('root', { parentNode: null, parentElement: null });
                return ROOT_ELEMENT;
            }
            return undefined;
        },
        set(t, k, v) { t[k] = v; return true; },
        has(t, k) { return k in t || Object.prototype.hasOwnProperty.call(ELEMENT_METHODS, k); },
    });
}

function makeStorage(seed) {
    const map = new Map(Object.entries(seed || {}).map(([k, v]) => [k, String(v)]));
    return {
        getItem: k => (map.has(String(k)) ? map.get(String(k)) : null),
        setItem: (k, v) => { map.set(String(k), String(v)); },
        removeItem: k => { map.delete(String(k)); },
        clear: () => map.clear(),
        key: i => [...map.keys()][i] ?? null,
        get length() { return map.size; },
        _dump: () => Object.fromEntries(map),
    };
}

// 가짜 응답
function makeResponse({ status = 200, body = {}, headers = {} } = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: String(status),
        headers: { get: n => (h.has(String(n).toLowerCase()) ? h.get(String(n).toLowerCase()) : null) },
        json: async () => JSON.parse(text),
        text: async () => text,
    };
}

function parseBody(b) {
    if (b === undefined || b === null) return undefined;
    if (typeof b !== 'string') return '[non-json body]';
    try { return JSON.parse(b); } catch (e) { return b; }
}

/* loadIndex({ dom, responses, storage, indexPath })
   dom:       { id: 값 | { value, checked, textContent, dataset, … } }
   responses: (req) => { status, body, headers } | Promise — req = { method, path, body, url, api }
              api=true 는 /jira-proxy 가 아닌 서버 주소(/api/config 등)
   storage:   localStorage 처음 값 */
function loadIndex({ dom = {}, responses, storage, indexPath } = {}) {
    const { libs, inline } = readIndexScripts(indexPath);
    const calls = [];      // 지라 요청 (/jira-proxy 뗀 경로)
    const apiCalls = [];   // 그 밖의 서버 요청
    const alerts = [];
    const confirms = [];
    const toasts = [];
    const errors = [];     // 타이머 안에서 난 오류 (시험이 터지지 않게 모아 둔다)
    const elements = new Map();
    const pending = new Set();
    const respond = typeof responses === 'function' ? responses : () => ({ status: 200, body: {} });

    const getElementById = id => {
        if (!elements.has(id)) elements.set(id, makeElement(id, dom[id]));
        return elements.get(id);
    };
    const document = {
        getElementById,
        querySelector: () => makeElement(''),
        querySelectorAll: () => [],
        getElementsByClassName: () => [],
        getElementsByTagName: () => [],
        createElement: tag => makeElement('', { tagName: String(tag).toUpperCase(), nodeName: String(tag).toUpperCase() }),
        createTextNode: t => makeElement('', { textContent: String(t) }),
        createDocumentFragment: () => makeElement(''),
        addEventListener() {}, removeEventListener() {},
        body: makeElement('body'), head: makeElement('head'), documentElement: makeElement('html'),
        activeElement: null, readyState: 'complete', hidden: false, visibilityState: 'visible', cookie: '',
    };

    // 타이머는 '바로' — 다음 차례(setImmediate)에 돌린다. 오류는 errors 에 모은다
    const timers = new Map();
    const delays = [];     // 걸어 둔 타이머의 ms (재시도 기다림 비교용)
    let timerSeq = 0;
    const setTimeoutFake = (fn, ms, ...args) => {
        const id = ++timerSeq;
        delays.push(Number(ms) || 0);
        const h = setImmediate(() => {
            timers.delete(id);
            if (typeof fn !== 'function') return;
            try {
                const r = fn(...args);
                if (r && typeof r.then === 'function') r.then(undefined, e => errors.push(e));
            } catch (e) { errors.push(e); }
        });
        timers.set(id, h);
        return id;
    };
    const clearTimeoutFake = id => { const h = timers.get(id); if (h) { clearImmediate(h); timers.delete(id); } };

    const fetchFake = async (url, opts = {}) => {
        const u = String(url);
        const method = String(opts.method || 'GET').toUpperCase();
        const i = u.indexOf('/jira-proxy');
        const api = i < 0;
        const req = { method, path: api ? u : u.slice(i + '/jira-proxy'.length), body: parseBody(opts.body), url: u, api };
        (api ? apiCalls : calls).push({ method: req.method, path: req.path, body: req.body });
        const p = Promise.resolve().then(() => respond(req)).then(r => {
            if (r instanceof Error) throw r;   // 네트워크 오류 흉내
            return makeResponse(r || {});
        });
        pending.add(p);
        p.then(() => pending.delete(p), () => pending.delete(p));
        return p;
    };

    const location = { protocol: 'http:', host: '127.0.0.1:3004', hostname: '127.0.0.1', port: '3004',
        origin: 'http://127.0.0.1:3004', pathname: '/', search: '', hash: '', href: 'http://127.0.0.1:3004/', reload() {} };

    const sandbox = {
        document, location,
        localStorage: makeStorage(storage), sessionStorage: makeStorage(),
        navigator: { userAgent: 'node-harness', language: 'ko-KR', clipboard: { writeText: async () => {} } },
        history: { pushState() {}, replaceState() {}, back() {} },
        console: { log() {}, info() {}, debug() {}, warn() {}, error() {} },
        alert: msg => { alerts.push(String(msg)); },
        confirm: () => true,
        prompt: () => null,
        setTimeout: setTimeoutFake, clearTimeout: clearTimeoutFake,
        setInterval: () => 0, clearInterval() {},
        requestAnimationFrame: fn => setTimeoutFake(fn), cancelAnimationFrame: clearTimeoutFake,
        queueMicrotask,
        fetch: fetchFake,
        URL, URLSearchParams, Blob, FormData, TextEncoder, TextDecoder, AbortController, AbortSignal,
        btoa, atob, structuredClone,
        getComputedStyle: () => new Proxy({}, { get: () => '' }),
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
        addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
        open() { return null; }, scrollTo() {},
        innerWidth: 1400, innerHeight: 1000, devicePixelRatio: 1,
        Event: class Event { constructor(type) { this.type = type; } },
        CustomEvent: class CustomEvent { constructor(type, o) { this.type = type; this.detail = o && o.detail; } },
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext('this.window = this; this.self = this; this.top = this; this.parent = this; this.globalThis = this;', ctx);

    for (const src of libs) {
        const file = path.join(APP_DIR, src.replace(/^\.?\//, ''));
        vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    }
    vm.runInContext(inline, ctx, { filename: INDEX_PATH + '#inline' });

    // 화면 확인창은 늘 '예' 로. 물은 글은 남긴다
    ctx.confirmAsync = async msg => { confirms.push(String(msg)); return true; };
    ctx.showToast = (msg, type) => { toasts.push({ msg: String(msg), type: type || 'info' }); };

    const h = {
        ctx, calls, apiCalls, alerts, confirms, toasts, errors, libs, delays,
        el: getElementById,
        // let/const 전역(예: jcTaskRows)을 읽고 쓴다 — window 에 붙지 않아 컨텍스트 안에서 돌린다
        run: code => vm.runInContext(code, ctx),
        get: name => vm.runInContext(name, ctx),
        set(name, value) {
            ctx.__harnessValue = value;
            vm.runInContext(`${name} = globalThis.__harnessValue; delete globalThis.__harnessValue;`, ctx);
        },
        // 서버가 자격을 들고 있는 상태(화면이 /api/me 로 받는 것)를 흉내 — 지라 설정 검사를 통과시킨다
        signIn(projectKey = 'PM') {
            ctx.localStorage.setItem('jiraProjectKey', projectKey);
            vm.runInContext("서버자격={ok:true,domain:'example.atlassian.net',email:'tester@example.com',어디서:'시험'};", ctx);
        },
        // 기다리지 않고 던진 뒷일(목록 다시 그리기 등)이 끝날 때까지
        async settle(rounds = 20) {
            for (let i = 0; i < rounds; i++) {
                await new Promise(r => setImmediate(r));
                if (pending.size) await Promise.allSettled([...pending]);
            }
        },
    };
    return h;
}

module.exports = { loadIndex, readIndexScripts, makeElement, makeResponse, INDEX_PATH, APP_DIR };
