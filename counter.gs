/* SituWay 서버 (Google Apps Script)
   1) 실시간 승하차 알림 사용 횟수 카운터
      - Google 계정당 1회, 전체 LIMIT회까지
      - 앱이 보낸 Google 액세스 토큰으로 이메일을 확인해서 계정을 구분해요 (이메일은 이 스크립트 속성에만 저장)
   2) 카카오 길찾기 중계 (action: "kakao")
      - 카카오 REST API 키는 코드가 아니라 [프로젝트 설정] > [스크립트 속성]의 KAKAO_REST_KEY에만 넣어요
      - 자동차(카카오모빌리티)와 대중교통(카카오맵) 길찾기 두 가지만 중계해요
      - 같은 경로는 10분간 캐시하고, 하루 KAKAO_DAY_LIMIT회까지만 카카오에 요청해요 */
const LIMIT = 20;
const KAKAO_DAY_LIMIT = 3000;
/* 3) AI 대화 중계 (action: "gpt") — OpenAI 키는 스크립트 속성 OPENAI_API_KEY에만 넣어요.
      Google 계정 한 명당 GPT_USER_LIMIT 달러까지만 쓸 수 있어요 (실제 사용량으로 계산). */
const GPT_MODEL = "gpt-4o-mini";
const GPT_PRICE_IN = 0.15 / 1e6, GPT_PRICE_OUT = 0.6 / 1e6;
const GPT_USER_LIMIT = 1.0;

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents || "{}"); } catch (err) {}
  return handle_(body);
}

function doGet() {
  return handle_({ action: "status" });
}

function handle_(p) {
  const props = PropertiesService.getScriptProperties();
  const total = () => Number(props.getProperty("total") || 0);
  const out = o => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  if (p.action === "status") return out({ ok: true, total: total(), limit: LIMIT, left: Math.max(0, LIMIT - total()), kakao: !!props.getProperty("KAKAO_REST_KEY"), gpt: !!props.getProperty("OPENAI_API_KEY") });
  if (p.action === "kakao") return out(kakao_(p, props));
  if (p.action === "gpt") return out(gpt_(p, props));
  if (p.action !== "claim" && p.action !== "refund") return out({ ok: false, reason: "action" });
  const email = emailOf_(p.token);
  if (!email) return out({ ok: false, reason: "auth" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const key = "u:" + email.toLowerCase();
    if (p.action === "refund") {
      if (props.getProperty(key)) { props.deleteProperty(key); props.setProperty("total", String(Math.max(0, total() - 1))); }
      return out({ ok: true, left: Math.max(0, LIMIT - total()) });
    }
    if (props.getProperty(key)) return out({ ok: false, reason: "used", left: Math.max(0, LIMIT - total()) });
    if (total() >= LIMIT) return out({ ok: false, reason: "full", left: 0 });
    props.setProperty(key, new Date().toISOString());
    props.setProperty("total", String(total() + 1));
    return out({ ok: true, left: Math.max(0, LIMIT - total()) });
  } finally {
    lock.releaseLock();
  }
}

function emailOf_(token) {
  if (!token) return null;
  try {
    const r = UrlFetchApp.fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) return null;
    const j = JSON.parse(r.getContentText());
    return j.email && j.email_verified !== false ? j.email : null;
  } catch (err) {
    return null;
  }
}

/* 카카오 길찾기 중계: 좌표만 받아서 정해진 두 API만 불러요 */
function kakao_(p, props) {
  const key = props.getProperty("KAKAO_REST_KEY");
  if (!key) return { ok: false, reason: "nokey" };
  const n = v => Math.round(Number(v) * 1e6) / 1e6;
  const sx = n(p.sx), sy = n(p.sy), ex = n(p.ex), ey = n(p.ey);
  const inKr = (x, y) => x > 124 && x < 132 && y > 33 && y < 39;
  if (!inKr(sx, sy) || !inKr(ex, ey)) return { ok: false, reason: "coord" };
  let url;
  if (p.kind === "car") url = "https://apis-navi.kakaomobility.com/v1/directions?origin=" + sx + "," + sy + "&destination=" + ex + "," + ey + "&priority=RECOMMEND";
  else if (p.kind === "transit") url = "https://dapi.kakao.com/v2/routing/publictraffic?start_x=" + sx + "&start_y=" + sy + "&end_x=" + ex + "&end_y=" + ey;
  else return { ok: false, reason: "kind" };
  const cache = CacheService.getScriptCache(), ck = p.kind + ":" + [sx, sy, ex, ey].join(",");
  const hit = cache.get(ck);
  if (hit) return { ok: true, cached: true, data: JSON.parse(hit) };
  const day = "k:" + Utilities.formatDate(new Date(), "Asia/Seoul", "yyyyMMdd"), used = Number(props.getProperty(day) || 0);
  if (used >= KAKAO_DAY_LIMIT) return { ok: false, reason: "daily" };
  props.setProperty(day, String(used + 1));
  try {
    const r = UrlFetchApp.fetch(url, { headers: { Authorization: "KakaoAK " + key }, muteHttpExceptions: true });
    const code = r.getResponseCode(), text = r.getContentText();
    if (code !== 200) return { ok: false, reason: "kakao", status: code, msg: text.slice(0, 300) };
    const data = slim_(p.kind, JSON.parse(text));
    const js = JSON.stringify(data);
    if (js.length < 90000) cache.put(ck, js, 600);
    return { ok: true, data: data };
  } catch (err) {
    return { ok: false, reason: "fetch", msg: String(err).slice(0, 200) };
  }
}

/* 응답을 앱에 필요한 만큼만 줄여요 */
function slim_(kind, j) {
  const r5 = v => Math.round(v * 1e5) / 1e5;
  if (kind === "car") {
    const rt = j.routes && j.routes[0];
    if (!rt || rt.result_code !== 0) return { found: false };
    const path = [];
    (rt.sections || []).forEach(sc => (sc.roads || []).forEach(rd => { for (let i = 0; i < rd.vertexes.length; i += 6) path.push([r5(rd.vertexes[i + 1]), r5(rd.vertexes[i])]); }));
    return { found: true, sec: rt.summary.duration, m: rt.summary.distance, path: path };
  }
  const routes = (j.routes || []).slice(0, 3).map(r => {
    const pr0 = r.properties || {};
    return {
      type: pr0.type, sec: pr0.totalTime, m: pr0.totalDistance, transfers: pr0.transfers, fare: pr0.fare,
      steps: (r.steps || []).map(st => {
        const pr = st.properties || {}, pts = (st.path && st.path.points) || [], keep = [];
        const step = Math.max(1, Math.floor(pts.length / 40));
        for (let i = 0; i < pts.length; i += step) keep.push([r5(pts[i][1]), r5(pts[i][0])]);
        if (pts.length) { const l = pts[pts.length - 1]; keep.push([r5(l[1]), r5(l[0])]); }
        return { type: pr.type, sec: pr.time, m: pr.distance, guidance: pr.guidance, stops: (pr.stops || []).map(x => x.name), vehicles: (pr.vehicles || []).map(v => ({ type: v.type, name: v.name })), path: keep };
      })
    };
  });
  return { status: j.status, routes: routes };
}

/* AI 대화 중계: Google 계정마다 사용 금액을 쌓고, 한도에 닿으면 막아요 */
function gpt_(p, props) {
  const key = props.getProperty("OPENAI_API_KEY");
  if (!key) return { ok: false, reason: "nokey" };
  const email = emailOf_(p.token);
  if (!email) return { ok: false, reason: "auth" };
  const ukey = "g:" + email.toLowerCase();
  const used = Number(props.getProperty(ukey) || 0);
  if (p.check) return { ok: true, used: used, limit: GPT_USER_LIMIT };
  if (used >= GPT_USER_LIMIT) return { ok: false, reason: "limit", used: used, limit: GPT_USER_LIMIT };
  const msgs = (Array.isArray(p.messages) ? p.messages : []).slice(-24).map((m, i) => ({
    role: m.role === "assistant" ? "assistant" : (i === 0 && m.role === "system") ? "system" : "user",
    content: String(m.content || "").slice(0, i === 0 ? 6000 : 1500)
  })).filter(m => m.content);
  if (!msgs.length) return { ok: false, reason: "empty" };
  const body = { model: GPT_MODEL, messages: msgs, max_tokens: Math.min(Number(p.max) || 300, 700), temperature: 0.7 };
  if (p.json) body.response_format = { type: "json_object" };
  try {
    const r = UrlFetchApp.fetch("https://api.openai.com/v1/chat/completions", { method: "post", contentType: "application/json", headers: { Authorization: "Bearer " + key }, payload: JSON.stringify(body), muteHttpExceptions: true });
    const code = r.getResponseCode(), j = JSON.parse(r.getContentText() || "{}");
    if (code !== 200) return { ok: false, reason: "openai", status: code, msg: (j.error && j.error.message || "").slice(0, 200) };
    const u = j.usage || {}, cost = (u.prompt_tokens || 0) * GPT_PRICE_IN + (u.completion_tokens || 0) * GPT_PRICE_OUT;
    const lock = LockService.getScriptLock(); lock.waitLock(10000);
    let now;
    try { now = Number(props.getProperty(ukey) || 0) + cost; props.setProperty(ukey, String(now)); } finally { lock.releaseLock(); }
    const text = j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : "";
    return { ok: true, text: text, used: now, limit: GPT_USER_LIMIT };
  } catch (err) {
    return { ok: false, reason: "fetch", msg: String(err).slice(0, 200) };
  }
}
