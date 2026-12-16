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
/* 4) 사용성 평가 결과 저장 (action: "evalSave")
      - 참여자 기기에서 평가 기록을 보내면 이 스크립트 계정 드라이브의 "SituWay 사용성 평가 데이터" 폴더에 저장해요
      - 원자료: "SituWay 평가 원자료" 폴더에 세션마다 JSON 파일 1개 (덮어쓰기)
      - 수합용: "SituWay 사용성 평가 응답" 스프레드시트 (학습자_과업 / 학습자_설문 / 클릭로그 / 전문가_문제 / 전문가_평정 탭) */
const EVAL_ROOT_NAME = "SituWay 사용성 평가 데이터";   // 이 스크립트 계정의 내 드라이브에 만들어요
const EVAL_SHARE_WITH = "futuremoon@snu.ac.kr";        // 이 계정에 편집자로 공유해요 (학교 드라이브에 바로가기를 두기 위해)
const EVAL_SHEET_NAME = "SituWay 사용성 평가 응답";
const EVAL_RAW_FOLDER = "SituWay 평가 원자료";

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
  if (p.action === "evalSave") return out(evalSave_(p));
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


/* ---------- 사용성 평가 결과 저장 ---------- */
function evalSave_(p) {
  const r = p.result, sid = String(p.sid || "").replace(/[^\w-]/g, "").slice(0, 40);
  if (!r || !sid || (r.role !== "learner" && r.role !== "expert")) return { ok: false, reason: "data" };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const root = evalRoot_();
    const raw = subFolder_(root, EVAL_RAW_FOLDER);
    const pid = String(r.pid || "anon").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 40);
    const fname = `${r.role === "expert" ? "전문가" : "학습자"}_${pid}_${sid}.json`;
    const body = JSON.stringify(r, null, 2);
    const old = raw.getFilesByName(fname);
    if (old.hasNext()) old.next().setContent(body); else raw.createFile(fname, body, "application/json");

    const ss = evalBook_(root), now = new Date();
    const kst = v => v ? Utilities.formatDate(new Date(v), "Asia/Seoul", "yyyy-MM-dd HH:mm:ss") : "";
    const head = [sid, r.pid, kst(r.startedAt), kst(r.endedAt)];
    const det = l => JSON.stringify(Object.fromEntries(Object.entries(l).filter(([k]) => ["a", "at", "scr"].indexOf(k) < 0)));
    if (r.role === "learner") {
      const bg = r.background || {};
      putRows_(ss, "학습자_과업", ["세션", "참여자", "시작", "종료", "출퇴근 수단", "과업", "과업 이름", "상태", "자동 판정", "시간(초)", "제한 초과", "누른 횟수", "빈 곳 누름", "같은 곳 반복 누름", "연달아 누름(1.5초 안)", "가장 많이 반복한 곳", "되돌아가기", "처음 누른 곳", "가장 오래 머문 화면", "SEQ", "ASQ1", "ASQ2", "ASQ3", "ASQ 평균", "메모", "저장 시각"], sid,
        (r.tasks || []).map(t => head.concat([bg.commute || "", t.id, t.name, t.status, t.autoCheck || "", t.seconds, t.overLimit ? "예" : "", t.clicks, t.deadTaps, t.repeats, t.rapidRepeats, t.topRepeat, t.backs, t.firstTap, t.longestScreen, t.seq, (t.asq || [])[0], (t.asq || [])[1], (t.asq || [])[2], t.asqMean, t.note, kst(now)])));
      const sc = r.scores || {}, use = sc.use || [], open = r.open || [];
      putRows_(ss, "학습자_설문", ["세션", "참여자", "시작", "종료", "출퇴근 수단", "직장 경험", "업무 영어 사용", "영어 앱 사용 경험", "기기", "SUS", "UEQ 실용", "UEQ 즐거움", "TAM 유용성", "TAM 사용 용이성", "학습 경험 1 (출퇴근 중 실제 사용)", "학습 경험 2 (구간별 학습 방식 적합)", "학습 경험 3 (일정 연결 이해)", "의견 1 (헷갈리거나 불편했던 점)", "의견 2 (가장 쓰고 싶은 기능)", "의견 3 (빼거나 단순화할 기능)", "의견 4 (기타 제안)", "인터뷰 녹음 동의", "저장 시각"], sid,
        [head.concat([bg.commute, bg.work, bg.english, bg.app, bg.device, sc.sus, sc.ueqPragmatic, sc.ueqHedonic, sc.tamPU, sc.tamPEOU, (use[0] || {}).v, (use[1] || {}).v, (use[2] || {}).v, (open[0] || {}).answer, (open[1] || {}).answer, (open[2] || {}).answer, (open[3] || {}).answer, r.consent && r.consent.interviewAudio ? "예" : "아니요", kst(now)])]);
      const logs = [], times = [];
      (r.tasks || []).forEach(t => {
        (t.log || []).forEach(l => logs.push([sid, r.pid, t.id, kst(l.at), l.dead ? "(빈 곳 누름)" : l.a, l.scr || "", l.el || "", det(l)]));
        Object.keys(t.screenSeconds || {}).forEach(k => times.push([sid, r.pid, bg.commute || "", t.id, k, t.screenSeconds[k]]));
      });
      putRows_(ss, "클릭로그", ["세션", "참여자", "과업", "시각", "동작", "화면", "누른 곳(빈 곳일 때)", "세부"], sid, logs);
      putRows_(ss, "화면별시간", ["세션", "참여자", "출퇴근 수단", "과업", "화면", "머문 시간(초)"], sid, times);
    } else {
      putRows_(ss, "전문가_문제", ["세션", "참여자", "시작", "종료", "원칙", "심각도", "화면", "문제", "개선 제안", "기록 시각", "저장 시각"], sid,
        (r.heuristics || []).map(x => head.concat([x.principle, x.severity, x.screen, x.problem, x.fix, kst(x.at), kst(now)])));
      putRows_(ss, "전문가_평정", ["세션", "참여자", "시작", "종료", "구분", "항목", "평정(1~4)", "3점 이상", "근거·의견", "저장 시각"], sid,
        (r.designPrinciples || []).map(x => head.concat(["설계 원리", x.principle, x.rating, x.rating == null ? "" : (x.rating >= 3 ? 1 : 0), x.note, kst(now)]))
          .concat((r.eduMeaning || []).map(x => head.concat(["교육적 의미", x.item, x.rating, x.rating == null ? "" : (x.rating >= 3 ? 1 : 0), x.note, kst(now)])))
          .concat((r.criteriaValidity || []).map(x => head.concat(["기준 타당도", x.task, x.rating, x.rating == null ? "" : (x.rating >= 3 ? 1 : 0), x.note, kst(now)])))
          .concat((r.interview || []).map(x => head.concat(["인터뷰", x.question, "", "", x.answer, kst(now)]))));
      putRows_(ss, "클릭로그", ["세션", "참여자", "과업", "시각", "동작", "화면", "누른 곳(빈 곳일 때)", "세부"], sid,
        (r.clickLog || []).map(l => [sid, r.pid, "전문가", kst(l.at), l.dead ? "(빈 곳 누름)" : l.a, l.scr || "", l.el || "", det(l)]));
    }
    return { ok: true, at: now.toISOString(), file: fname };
  } catch (err) {
    return { ok: false, reason: "drive", msg: String(err).slice(0, 200) };
  } finally {
    lock.releaseLock();
  }
}
function evalRoot_() {
  const props = PropertiesService.getScriptProperties(), id = props.getProperty("EVAL_ROOT_ID");
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) {} }
  const it = DriveApp.getRootFolder().getFoldersByName(EVAL_ROOT_NAME);
  const f = it.hasNext() ? it.next() : DriveApp.createFolder(EVAL_ROOT_NAME);
  props.setProperty("EVAL_ROOT_ID", f.getId());
  return f;
}
function subFolder_(root, name) { const it = root.getFoldersByName(name); return it.hasNext() ? it.next() : root.createFolder(name); }
function evalBook_(root) {
  const id = PropertiesService.getScriptProperties().getProperty("EVAL_SHEET_ID");
  if (id) { try { return SpreadsheetApp.openById(id); } catch (e) {} }
  const it = root.getFilesByName(EVAL_SHEET_NAME);
  let ss;
  if (it.hasNext()) ss = SpreadsheetApp.open(it.next());
  else { ss = SpreadsheetApp.create(EVAL_SHEET_NAME); DriveApp.getFileById(ss.getId()).moveTo(root); }
  PropertiesService.getScriptProperties().setProperty("EVAL_SHEET_ID", ss.getId());
  return ss;
}
/* 같은 세션의 이전 줄을 지우고 새 줄로 바꿔요 (첫 칸 = 세션) */
function putRows_(ss, name, header, sid, rows) {
  let sh = ss.getSheetByName(name);
  if (!sh) { sh = ss.insertSheet(name); ["Sheet1", "시트1"].forEach(n => { const d = ss.getSheetByName(n); if (d && ss.getSheets().length > 1 && d.getLastRow() === 0) ss.deleteSheet(d); }); }
  const old = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues().filter(x => String(x[0]) !== sid) : [];
  const all = old.concat(rows.map(x => x.map(v => v == null ? "" : v)));
  const w = Math.max(header.length, ...all.map(x => x.length));
  const pad = x => { const a = x.slice(); while (a.length < w) a.push(""); return a; };
  sh.clearContents();
  sh.getRange(1, 1, 1 + all.length, w).setValues([pad(header)].concat(all.map(pad)));
  sh.setFrozenRows(1); sh.getRange(1, 1, 1, w).setFontWeight("bold");
}
/* 처음 한 번 편집기에서 실행해 드라이브·스프레드시트 권한을 허용해요 */
function 평가저장_권한허용() {
  const root = evalRoot_();
  subFolder_(root, EVAL_RAW_FOLDER);
  const ss = evalBook_(root);
  if (EVAL_SHARE_WITH) root.addEditor(EVAL_SHARE_WITH);
  Logger.log("폴더: " + root.getUrl() + " (id " + root.getId() + ")");
  Logger.log("스프레드시트: " + ss.getUrl());
}
