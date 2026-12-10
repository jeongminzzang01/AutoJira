'use strict';

/*
 * 내부 호출 믿기 (ServiceTrust, 계약 C1) — 파트너봇이 PM AGENT(· autojira)에 "이 사람이 [실행] 을 눌렀다" 를 알리는 길.
 *
 * 왜: PM AGENT 의 네 쓰기(팀 할당 · 클론 정리 · TBD 정리 · 테스트 요청 가능)를 누른 사람 지라 계정으로 남기려면
 *     봇이 보낸 'X-PM-Actor: slack:<누른 사람>' 을 믿을 근거가 있어야 한다. 근거는 두 가지 —
 *     ① 이 PC 안(루프백)에서 온 요청 ② git 밖 비밀값 파일(pm-agent/config/internal-secret.json)의 값을 안다.
 *     사내망 다른 PC 에서 헤더를 꾸며도 ① 에서 막히고, 이 PC 에서도 비밀값 파일을 못 읽으면 ② 에서 막힌다.
 *     (2026-11-24 사용자: 다른 사람이 실행했을 때 내 이름으로 남으면 안 됨 — ADR-001)
 *
 * 쓰는 법:
 *   보내는 쪽(파트너봇)   fetch(url, { headers: { ...serviceTrust.headers(슬랙ID) } })
 *   받는 쪽(PM AGENT 등)  const t = serviceTrust.verify(req); if (t.trusted) t.actorSlackId …
 *
 * 비밀값 파일 { secretId, value(64자 hex), createdAt } 은 없을 때만 배타 생성한다(tmp 쓰기 → linkSync).
 * 세 앱이 동시에 처음 읽어도 한 값만 남는다 — 진 쪽은 EEXIST 를 받고 이긴 쪽 파일을 다시 읽는다.
 * 고친 시각(mtime)이 바뀌면 다시 읽는다 — 교체는 파일을 지우고 세 앱을 다시 켜면 된다.
 * 비밀값 · 헤더 값은 로그 · 응답에 절대 싣지 않는다.
 *
 * 시험에서는 PM_INTERNAL_SECRET_PATH 로 임시 폴더의 파일을 가리킨다(실제 파일을 건드리지 않게).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 저장소 맨 위/shared/ 에서 한 칸 위가 루트 — 실행본이든 작업본이든 제 자리의 pm-agent/config 를 쓴다
function secretPath() {
  return process.env.PM_INTERNAL_SECRET_PATH || path.resolve(__dirname, '..', 'pm-agent', 'config', 'internal-secret.json');
}

const HEX64 = /^[0-9a-f]{64}$/;
const ACTOR = /^slack:(U[A-Z0-9]{6,})$/;
const LOOPBACK = new Set(['127.0.0.1', '::1']);

let memo = null; // { file, mtimeMs, size, secret }

function parseSecret(text, file) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`내부 비밀값 파일이 깨졌습니다 (${file}) — 지우고 앱을 다시 켜면 새로 만듭니다.`); }
  if (!j || !HEX64.test(String(j.value || ''))) throw new Error(`내부 비밀값 파일의 값 모양이 아닙니다 (${file}) — 지우고 앱을 다시 켜면 새로 만듭니다.`);
  return { secretId: String(j.secretId || ''), value: j.value, createdAt: String(j.createdAt || '') };
}

// 없을 때만 만든다. 이미 누가 만들었으면(EEXIST) false — 부르는 쪽이 다시 읽는다
function createExclusive(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const secret = {
    secretId: crypto.randomBytes(4).toString('hex'),
    value: crypto.randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(secret, null, 2), { encoding: 'utf8', flag: 'wx' });
  try {
    fs.linkSync(tmp, file); // 원자적 배타 생성 — 내용이 다 쓰인 파일만 그 이름을 얻는다
    console.log(`[service-trust] 비밀값 새로 만듦 (id ${secret.secretId})`);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw new Error(`내부 비밀값 파일을 만들지 못했습니다 (${file}): ${e.message}`);
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { console.log(`[service-trust] 임시 파일을 못 지움 (${path.basename(tmp)}): ${e.message}`); }
  }
}

/* 비밀값 { secretId, value, createdAt } — 파일 고친 시각이 그대로면 묵혀 둔 값을 준다.
   파일이 없으면 만든다. 깨졌으면 던진다(값을 지어내지 않는다 — 다른 앱과 어긋나면 안 됨). */
function readSecret() {
  const file = secretPath();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let st;
    try { st = fs.statSync(file); } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`내부 비밀값 파일을 볼 수 없습니다 (${file}): ${e.message}`);
      createExclusive(file); // 이겼든 졌든 다시 읽는다
      continue;
    }
    if (memo && memo.file === file && memo.mtimeMs === st.mtimeMs && memo.size === st.size) return memo.secret;
    const secret = parseSecret(fs.readFileSync(file, 'utf8'), file);
    memo = { file, mtimeMs: st.mtimeMs, size: st.size, secret };
    return secret;
  }
  throw new Error(`내부 비밀값 파일을 만들거나 읽지 못했습니다 (${file})`);
}

// 보낼 때 붙이는 헤더. actor 가 없으면(화면 연결 중계처럼 '누가' 가 본문에 있는 호출) X-PM-Internal 만
function headers(actorSlackId) {
  const out = { 'X-PM-Internal': readSecret().value };
  if (actorSlackId) out['X-PM-Actor'] = `slack:${actorSlackId}`;
  return out;
}

const ipOf = (req) => String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '').replace(/%.*$/, '');
const sha = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();

/* 받은 요청을 믿을지 — { trusted, actorSlackId }.
   이 PC 안 + 비밀값이 같을 때만 trusted. 아니면 X-PM-Actor 는 무시한다(신원 없음). */
function verify(req) {
  const no = { trusted: false, actorSlackId: null };
  if (!LOOPBACK.has(ipOf(req))) return no;
  const h = (req && req.headers) || {};
  const given = h['x-pm-internal'];
  if (typeof given !== 'string' || !given) return no;
  let secret;
  try { secret = readSecret(); } catch (e) {
    console.log(`[service-trust] 비밀값을 못 읽어 내부 호출로 보지 않음: ${e.message}`);
    return no;
  }
  // 길이가 달라도 시간이 새지 않게 해시끼리 상수 시간 비교
  if (!crypto.timingSafeEqual(sha(given), sha(secret.value))) return no;
  const m = ACTOR.exec(String(h['x-pm-actor'] || ''));
  return { trusted: true, actorSlackId: m ? m[1] : null };
}

module.exports = { secretPath, readSecret, headers, verify };
