// Cloudflare Worker: 여행 가이드의 "AI로 바로 채우기" 요청을 대신 Claude(Anthropic)에 보내 주는 작은 서버.
// 설정(Cloudflare 대시보드 → Worker → Settings → Variables and secrets):
//   Secret   ANTHROPIC_KEY    : console.anthropic.com 에서 만든 API 키(sk-ant-...)
//   Variable ALLOWED_ORIGINS  : 가이드 사이트 주소(쉼표로 여러 개), 예) https://아이디.github.io
//   Variable DAILY_LIMIT      : (선택) 사람(IP) 한 명당 하루 최대 횟수, 기본 20
//   Variable MODEL            : (선택) 기본 claude-haiku-5-5
//   Variable MODEL_TRIP       : (선택) "AI 일정 만들기"(여러 날 코스 짜기)에 쓸 모델, 기본 claude-haiku-5-5 (현민 님 12-12 결정)
//   Variable MODEL_PAID       : (선택) 앱 유료 사용자에게 쓸 모델, 기본 claude-haiku-5-5 (현민 님 12-12 00:12 "유료 사용자도 Haiku"). 유료 여부는 나중에 앱 로그인·결제 확인이 생기면 isPaid()에서 서버가 직접 확인해요(앱이 보낸 값은 믿지 않음). 지금은 모두 무료로 처리.
//   Variable TRIP_DAILY_LIMIT : (선택) 사람(IP) 한 명당 하루 "AI 일정 만들기" 최대 횟수, 기본 5
//   Variable TRIP_EFFORT      : (선택) "AI 일정 만들기" 생각 깊이 low|medium, 기본 low (12-12 현민 님 승인: 1회 1~2원 목표). 결과가 아쉬우면 medium
//   Variable DOC_DAILY_LIMIT  : (선택) 사람(IP) 한 명당 하루 "예약 확인서 사진 읽기" 최대 횟수, 기본 10. 사진은 읽기만 하고 서버에 저장하지 않아요
//   Secret   GOOGLE_KEY       : (구글 장소 검색·사진용) Google Cloud 에서 만든 키. Places API (New) 만 허용하도록 제한해 두세요.
//   Variable GOOGLE_DAILY_LIMIT : (선택) 사람(IP) 한 명당 하루 최대 구글 요청 수, 기본 300 (사진은 GOOGLE_PHOTO_LIMIT, 기본 600. 단 구글 사진은 기본으로 꺼져 있어요: CAP_PHOTO)
//   (경로 시간) 같은 GOOGLE_KEY 에 Routes API 도 허용해 주세요. 월 비용 한도 Variable ROUTE_BUDGET_KRW, 기본 50000(5만원) → 약 15,896번까지(무료 9천 + 유료 약 6,900번). CAP_ROUTE 를 넣으면 그 횟수가 우선
//   Variable CAP_SEARCH / CAP_AUTOCOMPLETE / CAP_DETAILS / CAP_RICH / CAP_PHOTO : (선택) 월 최대 횟수. 기본은 구글 월 무료 사용량의 90%
//   KV 연결 USAGE             : (선택) 월 사용량을 서버가 기억하게 하는 저장소. 없으면 서버가 쉬었다 깨어날 때 횟수가 초기화될 수 있어요
//   KV 연결 REVIEWS           : (별점·후기용) 장소별 별점·후기·방문 수 저장소. 없으면 USAGE 를 같이 쓰고, 둘 다 없으면 서버가 쉬면 사라져요
//   Variable REVIEW_DAILY_LIMIT : (선택) 사람(IP) 한 명당 하루 최대 별점·후기 저장 수, 기본 60
const MAX_PROMPT = 12000, MAX_PROMPT_TRIP = 45000, MAX_PROMPT_TOUR = 20000, MAX_IMAGE = 2200000; // MAX_IMAGE = base64 글자 수(약 1.6MB 사진)
const DEFAULT_TRIP_MODEL = "claude-haiku-5-5";
const DEFAULT_MODEL = "claude-haiku-5-5";
const DEFAULT_PAID_MODEL = "claude-haiku-5-5"; // 12-12 00:12 현민 님: 유료 사용자도 Haiku
// 유료 사용자 확인 자리: 결제·로그인 서버가 생기면 여기서 토큰을 확인해 true를 돌려주세요.
function isPaid(request, env) { return false; }
// 이름에 공백이나 대소문자 실수가 있어도 키를 찾아요.
function findKey(env) {
  if (env.ANTHROPIC_KEY) return env.ANTHROPIC_KEY;
  if (env.ANTHROPIC_API_KEY) return env.ANTHROPIC_API_KEY;
  for (const k of Object.keys(env)) {
    const n = String(k).trim().toUpperCase().replace(/[\s-]+/g, "_");
    if ((n === "ANTHROPIC_KEY" || n === "ANTHROPIC_API_KEY") && typeof env[k] === "string") return env[k];
  }
  return "";
}
const hits = new Map(); // 같은 서버 인스턴스 안에서만 세는 간단한 횟수 제한

function cors(env, origin) {
  const list = String(env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim().replace(/\/$/, "")).filter(Boolean);
  const ok = !list.length || list.includes("*") || list.includes(origin);
  return { ok, headers: {
    "access-control-allow-origin": ok ? (origin || "*") : "null",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "vary": "Origin",
  } };
}
const json = (o, status, h) => new Response(JSON.stringify(o), { status, headers: { ...h, "content-type": "application/json; charset=utf-8" } });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Claude에 한 번 물어봐요. 항상 Response를 돌려주고(시간 초과면 504), 던지지 않아요.
// prompt = 글자 하나, 또는 { system, content } (일정 짜기 캐싱·사진 읽기)
async function claude(env, prompt, withEffort, task, paid) {
  const trip = task === "trip";
  const model = paid ? (env.MODEL_PAID || DEFAULT_PAID_MODEL) : trip ? (env.MODEL_TRIP || DEFAULT_TRIP_MODEL) : (env.MODEL || DEFAULT_MODEL);
  const msg = typeof prompt === "string" ? { content: prompt } : prompt;
  const body = { model, max_tokens: trip ? 8000 : 4096, messages: [{ role: "user", content: msg.content }] };
  if (msg.system) body.system = msg.system; // 고정 규칙·형식(cache_control) → 같은 규칙은 캐시에서 1/10 값으로 읽어요
  if (withEffort) body.output_config = { effort: trip ? (env.TRIP_EFFORT === "medium" ? "medium" : "low") : "low" }; // 12-12 비용 줄이기: 일정 짜기도 기본 low
  const headers = { "content-type": "application/json", "x-api-key": env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" };
  // Opus·Sonnet·Fable이 안전 검사로 답을 거절하면 서버에서 다른 모델로 이어서 답하게 해요(설정이 안 맞으면 아래 ask가 이것 없이 다시 보내요)
  if (withEffort && /^claude-(opus|sonnet|fable)-5/.test(model)) { headers["anthropic-beta"] = "server-side-fallback-2026-07-01"; body.fallbacks = "default"; }
  try {
    return await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(trip ? 110000 : 40000),
      headers,
      body: JSON.stringify(body),
    });
  } catch (e) { return new Response("{}", { status: 504 }); }
}
// 과부하(529)·일시 오류·한도(429)는 잠깐 쉬었다가 한 번 더, 설정이 안 맞으면(400) 설정 없이 다시 보내요.
async function ask(env, prompt, task, paid) {
  let r = await claude(env, prompt, true, task, paid);
  if (r.status === 400) { const r2 = await claude(env, prompt, false, task, paid); if (r2.ok) return r2; }
  if (r.status === 429 || r.status === 529 || r.status === 500 || r.status === 503 || (r.status === 504 && task !== "trip")) { await sleep(900); const r3 = await claude(env, prompt, true, task, paid); if (r3.ok) return r3; r = r3; }
  return r;
}
function why(status, msg) {
  if (status === 401) return "서버의 Claude 키가 맞지 않아요. 키를 다시 확인해 주세요.";
  if (status === 403) return "서버의 Claude 키에 권한이 없어요.";
  if (/credit balance|billing/i.test(msg || "")) return "서버의 Claude 크레딧이 부족해요. 충전이 필요해요.";
  if (status === 429) return "지금 요청이 몰렸어요. 잠시 뒤에 다시 해 주세요.";
  if (status === 529) return "Claude 서비스가 일시적으로 바빠요. 잠시 뒤에 다시 해 주세요.";
  if (status === 504) return "시간이 초과됐어요. 잠시 뒤에 다시 해 주세요.";
  return "AI 서비스 오류 (" + status + ")" + (msg ? ": " + msg : "");
}
const textOf = j => ((j && j.content) || []).filter(b => b && b.type === "text").map(b => b.text || "").join("");


// ---------- 구글 장소 중계 (Places API New). 키는 서버에만 있고, 페이지는 이 서버에만 요청해요 ----------
const GBASE = "https://places.googleapis.com/v1";
const ID_RE = /^[A-Za-z0-9_-]{10,200}$/, PHOTO_RE = /^places\/[A-Za-z0-9_-]{10,200}\/photos\/[A-Za-z0-9_-]{10,500}$/;
function gkey(env) {
  if (env.GOOGLE_KEY) return env.GOOGLE_KEY;
  for (const k of Object.keys(env)) { const n = String(k).trim().toUpperCase().replace(/[\s-]+/g, "_"); if ((n === "GOOGLE_KEY" || n === "GOOGLE_MAPS_KEY" || n === "GOOGLE_API_KEY") && typeof env[k] === "string") return env[k]; }
  return "";
}
function overLimit(env, ip, kind) {
  const day = new Date().toISOString().slice(0, 10), hk = kind + "|" + day + "|" + ip;
  const lim = kind === "rv" ? (parseInt(env.REVIEW_DAILY_LIMIT || "60", 10) || 60) : parseInt(kind === "gp" ? (env.GOOGLE_PHOTO_LIMIT || "600") : (env.GOOGLE_DAILY_LIMIT || "300"), 10) || 300;
  if ((hits.get(hk) || 0) >= lim) return true;
  if (hits.size > 5000) hits.clear();
  hits.set(hk, (hits.get(hk) || 0) + 1); return false;
}
// ---------- 구글 월 무료 사용량 지키기 ----------
// 구글의 월 무료 사용량(검색 5천, 자동완성 1만, 상세 5천, 평점·시간 포함 상세 1천, 사진 1천)의 90%까지만 쓰고 멈춰요.
// 하루에는 한 달 평균의 3배까지만 쓰게 해서, 하루에 한 달치를 다 쓰는 일을 막아요.
const FREE_CAP = { search: 4500, autocomplete: 9000, details: 4500, rich: 900, photo: 0, weather: 9000, route: 9000, pid: 100000 }; // pid = Text Search IDs Only(무료·무제한 SKU), 안전용 상한만 // 사진은 구글 것을 쓰지 않고 직접 저장한 사진을 쓰기로 해서 기본 0(차단). 쓰려면 CAP_PHOTO 를 넣어요
const memUse = {};
// 경로(Routes API)는 횟수 대신 "한 달 비용 한도"로 막아요(2026-12-12 현민 님: 월 5만원).
//   한도 횟수 = 무료분(9,000, 무료 1만에서 여유 1천) + 5만원으로 살 수 있는 횟수(1천 건에 5달러, 1달러 = 1,450원 가정)
//   = 9,000 + 6,896 ≈ 15,896번. Variable ROUTE_BUDGET_KRW(기본 50000), KRW_PER_USD(기본 1450)으로 바꿀 수 있어요. CAP_ROUTE 를 넣으면 그 숫자가 우선이에요.
function routeCap(env) { const krw = parseFloat(env.ROUTE_BUDGET_KRW || "50000"), fx = parseFloat(env.KRW_PER_USD || "1450"); const paid = (krw > 0 && fx > 0) ? Math.floor(krw / fx / 5 * 1000) : 0; return FREE_CAP.route + paid; }
function capOf(env, sku) { const v = parseInt(env["CAP_" + sku.toUpperCase()], 10); return v >= 0 ? v : (sku === "route" ? routeCap(env) : FREE_CAP[sku]); }
async function loadUse(env, month) {
  let st = null;
  if (env.USAGE) { try { st = await env.USAGE.get("u|" + month, "json"); } catch (e) {} }
  return st || memUse[month] || { m: {}, day: "", d: {} };
}
// 허용되면 null, 막히면 안내 문구를 돌려줘요 (허용될 때 횟수를 1 올려요).
async function useQuota(env, sku) {
  const now = new Date(), month = now.toISOString().slice(0, 7), day = now.toISOString().slice(0, 10);
  const dim = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const cap = capOf(env, sku), dayCap = Math.max(1, Math.ceil(cap / dim * 3));
  const st = await loadUse(env, month);
  if (st.day !== day) { st.day = day; st.d = {}; }
  if ((st.m[sku] || 0) >= cap) return sku === "route" ? "이번 달 경로 시간 사용 한도를 다 썼어요. 다음 달에 다시 쓸 수 있어요." : "이번 달 구글 무료 사용량을 다 썼어요. 다음 달에 다시 쓸 수 있어요.";
  if ((st.d[sku] || 0) >= dayCap) return "오늘 구글 무료 사용량을 다 썼어요. 내일 다시 해 주세요.";
  st.m[sku] = (st.m[sku] || 0) + 1; st.d[sku] = (st.d[sku] || 0) + 1;
  memUse[month] = st;
  if (env.USAGE) { try { await env.USAGE.put("u|" + month, JSON.stringify(st), { expirationTtl: 3456000 }); } catch (e) {} }
  return null;
}
async function usageReport(env) {
  const month = new Date().toISOString().slice(0, 7), st = await loadUse(env, month), out = {};
  for (const k of Object.keys(FREE_CAP)) out[k] = { used: st.m[k] || 0, cap: capOf(env, k) };
  return { month, kv: !!env.USAGE, usage: out };
}
async function gfetch(url, key, mask, body) {
  try {
    const h = { "x-goog-api-key": key, "x-goog-fieldmask": mask };
    if (body) h["content-type"] = "application/json";
    const r = await fetch(url, { method: body ? "POST" : "GET", headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
    let j = null; try { j = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, j };
  } catch (e) { return { ok: false, status: 504, j: null }; }
}
function gwhy(r) {
  const m = r.j && r.j.error && r.j.error.message ? String(r.j.error.message).slice(0, 140) : "";
  if (r.status === 403 || r.status === 401) return "구글 키 설정을 확인해 주세요 (Places API (New) 사용 설정, 결제 등록, 키 제한). " + m;
  if (r.status === 429) return "구글 요청이 몰렸어요. 잠시 뒤에 다시 해 주세요.";
  if (r.status === 504) return "구글 응답이 늦어요. 잠시 뒤에 다시 해 주세요.";
  return "구글 오류 (" + r.status + ")" + (m ? ": " + m : "");
}
const llOf = p => p && p.location && isFinite(p.location.latitude) ? [Math.round(p.location.latitude * 1e6) / 1e6, Math.round(p.location.longitude * 1e6) / 1e6] : null;
const bias = b => (b && isFinite(b.lat) && isFinite(b.lng)) ? { circle: { center: { latitude: +b.lat, longitude: +b.lng }, radius: Math.min(50000, Math.max(500, +b.radius || 20000)) } } : undefined;
const clip = (s, n) => String(s || "").slice(0, n);

// 12-18 구글 지도 공유 링크(maps.app.goo.gl)를 따라가서 최종 주소의 좌표·이름을 읽어 줘요. 구글 키·API 안 써요(공개 링크의 이동 주소만 확인). 구글 주소로만 따라가고 5번까지만 이동해요.
const EXP_START = /^(maps\.app\.goo\.gl|goo\.gl)$/;
const EXP_HOP = /^(maps\.app\.goo\.gl|goo\.gl|(www\.|maps\.|consent\.)?google\.[a-z.]+)$/;
function expLL(raw) {
  let t = String(raw || ""); for (let i = 0; i < 3; i++) { try { const d = decodeURIComponent(t); if (d === t) break; t = d; } catch (e) { break; } }
  let m = /!3d(-?\d{1,3}\.\d+)!4d(-?\d{1,3}\.\d+)/.exec(t) || /@(-?\d{1,3}\.\d+),(-?\d{1,3}\.\d+)/.exec(t) || /[?&](?:q|query|ll|center|destination)=(-?\d{1,3}\.\d+)(?:,|%2C)\s*(-?\d{1,3}\.\d+)/i.exec(t);
  if (!m) return null; const a = +m[1], b = +m[2]; return (Math.abs(a) <= 90 && Math.abs(b) <= 180) ? [a, b] : null;
}
function expName(u) { const m = /\/maps\/place\/([^/@?]+)/.exec(u); if (!m) return ""; try { return decodeURIComponent(m[1].replace(/\+/g, " ")).slice(0, 80); } catch (e) { return ""; } }
async function expandLink(raw) {
  let u; try { u = new URL(String(raw || "").trim()); } catch (e) { return { status: 400, out: { error: "링크를 읽지 못했어요." } }; }
  if (u.protocol !== "https:" || !EXP_START.test(u.hostname) || (u.hostname === "goo.gl" && !/^\/maps/.test(u.pathname))) return { status: 400, out: { error: "구글 지도 공유 링크만 풀 수 있어요." } };
  let cur = u.toString(), body = "";
  for (let i = 0; i < 6; i++) {
    let r; try { r = await fetch(cur, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36", "accept-language": "ko,en;q=0.8" } }); } catch (e) { return { status: 502, out: { error: "링크를 여는 데 실패했어요." } }; }
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) {
      let nx; try { nx = new URL(loc, cur); } catch (e) { break; }
      if (!EXP_HOP.test(nx.hostname)) break;
      cur = nx.toString(); const ll0 = expLL(cur); if (ll0) return { status: 200, out: { ll: ll0, url: cur, name: expName(cur) } };
      continue;
    }
    if (r.status === 200) { try { body = (await r.text()).slice(0, 300000); } catch (e) {} }
    break;
  }
  const ll = expLL(cur) || expLL(body);
  if (!ll) return { status: 200, out: { ll: null, url: cur, name: expName(cur), error: "이 링크에서는 위치를 찾지 못했어요." } };
  return { status: 200, out: { ll, url: cur, name: expName(cur) } };
}

async function google(op, body, env) {
  const key = gkey(env); if (!key) return { status: 500, out: { error: "서버에 구글 키(GOOGLE_KEY)가 설정되지 않았어요." } };
  if (op === "search") {
    const q = clip(body.q, 160); if (!q) return { status: 400, out: { error: "검색어가 비었어요." } };
    const qe = await useQuota(env, "search"); if (qe) return { status: 429, out: { error: qe } };
    const req = { textQuery: q, languageCode: "ko", maxResultCount: Math.min(10, Math.max(1, parseInt(body.n, 10) || 5)) };
    const lb = bias(body.bias); if (lb) req.locationBias = lb;
    const r = await gfetch(GBASE + "/places:searchText", key, "places.id,places.displayName,places.formattedAddress,places.location,places.types", req);
    if (!r.ok) return { status: 502, out: { error: gwhy(r) } };
    return { status: 200, out: { places: ((r.j && r.j.places) || []).map(p => ({ id: p.id, name: (p.displayName && p.displayName.text) || "", address: p.formattedAddress || "", ll: llOf(p), types: (p.types || []).slice(0, 4) })) } };
  }
  if (op === "pid") { // 12-19 카드에 구글 place_id만 붙이기: Text Search IDs Only(field mask places.id = 무료 SKU). 우리 좌표 주변 사각형으로 제한해서, 결과가 나오면 위치도 맞는 것. 구글 좌표·이름·주소는 받지 않아요
    const list = Array.isArray(body.items) ? body.items.slice(0, 25) : [{ q: body.q, ll: body.ll, r: body.r }];
    const out = [];
    for (const it of list) {
      const q = clip(it && it.q, 160), ll = it && it.ll;
      if (!q || !Array.isArray(ll) || !isFinite(ll[0]) || !isFinite(ll[1]) || Math.abs(ll[0]) > 85 || Math.abs(ll[1]) > 180) { out.push({ pid: "", n: 0, error: "q·ll 필요" }); continue; }
      const qe = await useQuota(env, "pid"); if (qe) { out.push({ pid: "", n: 0, error: qe }); break; }
      const rm = Math.min(1000, Math.max(50, parseInt(it.r, 10) || 200)), lat = +ll[0], lng = +ll[1];
      const dla = rm / 111320, dln = rm / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
      const req = { textQuery: q, maxResultCount: 2, locationRestriction: { rectangle: { low: { latitude: lat - dla, longitude: lng - dln }, high: { latitude: lat + dla, longitude: lng + dln } } } };
      const r = await gfetch(GBASE + "/places:searchText", key, "places.id", req);
      if (!r.ok) { out.push({ pid: "", n: 0, error: gwhy(r) }); if (r.status === 403 || r.status === 401 || r.status === 429) break; continue; }
      const ps = (r.j && r.j.places) || [];
      out.push({ pid: ps[0] ? String(ps[0].id || "") : "", n: ps.length });
    }
    return { status: 200, out: { items: out } };
  }
  if (op === "autocomplete") {
    const input = clip(body.input, 120); if (input.length < 2) return { status: 200, out: { items: [] } };
    const qe = await useQuota(env, "autocomplete"); if (qe) return { status: 429, out: { error: qe } };
    const req = { input, languageCode: "ko" }; const lb = bias(body.bias); if (lb) req.locationBias = lb;
    if (typeof body.session === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(body.session)) req.sessionToken = body.session;
    const r = await gfetch(GBASE + "/places:autocomplete", key, "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat", req);
    if (!r.ok) return { status: 502, out: { error: gwhy(r) } };
    return { status: 200, out: { items: ((r.j && r.j.suggestions) || []).filter(x => x.placePrediction).slice(0, 6).map(x => { const pp = x.placePrediction, sf = pp.structuredFormat || {}; return { id: pp.placeId, name: (sf.mainText && sf.mainText.text) || "", sub: (sf.secondaryText && sf.secondaryText.text) || "" }; }) } };
  }
  if (op === "details") {
    const id = String(body.id || ""); if (!ID_RE.test(id)) return { status: 400, out: { error: "장소 ID가 올바르지 않아요." } };
    const rich = !!body.rich;
    const qe = await useQuota(env, rich ? "rich" : "details"); if (qe) return { status: 429, out: { error: qe } };
    const mask = "id,displayName,formattedAddress,location,googleMapsUri" + (rich ? ",rating,userRatingCount,regularOpeningHours.weekdayDescriptions" : "");
    const r = await gfetch(GBASE + "/places/" + id + "?languageCode=ko", key, mask);
    if (!r.ok) return { status: 502, out: { error: gwhy(r) } };
    const p = r.j || {};
    return { status: 200, out: { id: p.id || id, name: (p.displayName && p.displayName.text) || "", address: p.formattedAddress || "", ll: llOf(p), url: p.googleMapsUri || "",
      rating: p.rating || null, reviews: p.userRatingCount || null, hours: (p.regularOpeningHours && p.regularOpeningHours.weekdayDescriptions) || null,
      photos: [] } };
  }
  if (op === "route") { // 구글 경로 시간 (Routes API computeRoutes, 기본 기능만 = Essentials). 결과는 서버에 저장하지 않아요(약관)
    const pt = a => Array.isArray(a) && a.length === 2 && isFinite(a[0]) && isFinite(a[1]) && Math.abs(a[0]) <= 90 && Math.abs(a[1]) <= 180 ? { location: { latLng: { latitude: +a[0], longitude: +a[1] } } } : null;
    const o = pt(body.from), d = pt(body.to); if (!o || !d) return { status: 400, out: { error: "출발·도착 좌표가 올바르지 않아요." } };
    // 2026-12-12 현민 님: 구글은 대중교통일 때만 불러요(걷기·차·자전거는 앱이 직접 계산). 직선 1km 안 짧은 구간도 안 불러요.
    if (body.mode && body.mode !== "transit") return { status: 400, out: { error: "구글 경로는 대중교통일 때만 써요." } };
    const mode = "TRANSIT";
    { const R = 6371000, r = Math.PI / 180, la1 = +body.from[0] * r, la2 = +body.to[0] * r, dl = la2 - la1, dn = (+body.to[1] - +body.from[1]) * r; const h = Math.sin(dl / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dn / 2) ** 2; if (2 * R * Math.asin(Math.sqrt(h)) < 1000) return { status: 200, out: { none: true, short: true } }; }
    const qe = await useQuota(env, "route"); if (qe) return { status: 429, out: { error: qe } };
    const req = { origin: o, destination: d, travelMode: mode, languageCode: "ko", units: "METRIC" };
    if (mode === "DRIVE") req.routingPreference = "TRAFFIC_UNAWARE"; // 교통 반영은 Pro 요금이라 끔
    const t = Date.parse(body.at || ""); if (mode === "TRANSIT" && isFinite(t) && t > Date.now() - 6e4 && t < Date.now() + 100 * 864e5) req.departureTime = new Date(t).toISOString();
    const mask = "routes.duration,routes.distanceMeters" + (mode === "TRANSIT" ? ",routes.legs.steps.travelMode,routes.legs.steps.staticDuration,routes.legs.steps.transitDetails.transitLine.nameShort,routes.legs.steps.transitDetails.transitLine.vehicle.type,routes.legs.steps.transitDetails.stopCount" : "");
    const r = await gfetch("https://routes.googleapis.com/directions/v2:computeRoutes", key, mask, req);
    if (!r.ok) return { status: 502, out: { error: gwhy(r).replace("Places API (New)", "Routes API") } };
    const rt = r.j && r.j.routes && r.j.routes[0]; if (!rt) return { status: 200, out: { none: 1 } };
    const sec = x => parseInt(String(x || "0").replace("s", ""), 10) || 0;
    const steps = []; ((rt.legs && rt.legs[0] && rt.legs[0].steps) || []).forEach(st => {
      const td = st.transitDetails, k = td ? "t" : "w", m = Math.round(sec(st.staticDuration) / 60), last = steps[steps.length - 1];
      if (!td && last && last.k === "w") { last.min += m; return; }
      steps.push(td ? { k, min: m, line: clip(td.transitLine && td.transitLine.nameShort, 20), v: clip(td.transitLine && td.transitLine.vehicle && td.transitLine.vehicle.type, 20), stops: td.stopCount || 0 } : { k, min: m });
    });
    return { status: 200, out: { min: Math.round(sec(rt.duration) / 60), m: rt.distanceMeters || 0, mode: body.mode || "transit", steps: steps.slice(0, 12) } };
  }
  return { status: 400, out: { error: "알 수 없는 요청이에요." } };
}

// ---------- 날씨 (Google Weather API). 같은 지역(약 10km)은 3시간 동안 저장해 두고 모든 사용자에게 같은 값을 줘요 ----------
// 월 무료 1만 회의 90%(9천 회)까지만 구글에 요청해요. KV(USAGE)를 연결하면 서버 인스턴스가 바뀌어도 저장이 유지돼요.
const wxMem = new Map();
const WX_TTL = 3 * 3600;
const WX_RE = /^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/;
async function weather(u, env, hdr) {
  const m = WX_RE.exec(String(u.searchParams.get("wx") || "").replace(/\s+/g, ""));
  if (!m) return json({ error: "좌표가 올바르지 않아요." }, 400, hdr);
  const la = Math.round(+m[1] * 10) / 10, ln = Math.round(+m[2] * 10) / 10;
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return json({ error: "좌표가 올바르지 않아요." }, 400, hdr);
  const ck = "wx|" + la.toFixed(1) + "," + ln.toFixed(1), now = Date.now();
  const mem = wxMem.get(ck); if (mem && now - mem.t < WX_TTL * 1000) return json(mem.v, 200, { ...hdr, "cache-control": "public, max-age=1800" });
  if (env.USAGE) { try { const kv = await env.USAGE.get(ck, "json"); if (kv && kv.days) { wxMem.set(ck, { t: now, v: kv }); return json(kv, 200, { ...hdr, "cache-control": "public, max-age=1800" }); } } catch (e) {} }
  const key = gkey(env); if (!key) return json({ error: "서버에 구글 키(GOOGLE_KEY)가 설정되지 않았어요." }, 500, hdr);
  const qe = await useQuota(env, "weather"); if (qe) return json({ error: qe }, 429, hdr);
  let r, j = null;
  try {
    r = await fetch("https://weather.googleapis.com/v1/forecast/days:lookup?location.latitude=" + la + "&location.longitude=" + ln + "&days=10&pageSize=10&languageCode=ko",
      { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15000) });
    j = await r.json().catch(() => null);
  } catch (e) { return json({ error: "구글 날씨 응답이 늦어요." }, 504, hdr); }
  if (!r.ok) { const msg = j && j.error && j.error.message ? String(j.error.message).slice(0, 140) : ""; return json({ error: (r.status === 403 ? "구글 키에서 Weather API 사용 설정을 확인해 주세요. " : "구글 날씨 오류 (" + r.status + ") ") + msg }, 502, hdr); }
  const pad = n => String(n).padStart(2, "0");
  const days = ((j && j.forecastDays) || []).map(f => {
    const dd = f.displayDate || {}, dt = f.daytimeForecast || {}, wc = dt.weatherCondition || {}, pr = dt.precipitation && dt.precipitation.probability;
    return { d: dd.year ? dd.year + "-" + pad(dd.month) + "-" + pad(dd.day) : "", hi: f.maxTemperature ? Math.round(f.maxTemperature.degrees) : null, lo: f.minTemperature ? Math.round(f.minTemperature.degrees) : null,
      ty: wc.type || "", tx: (wc.description && wc.description.text) || "", pp: pr && isFinite(pr.percent) ? pr.percent : null };
  }).filter(x => x.d);
  const v = { at: new Date().toISOString(), ll: [la, ln], days };
  wxMem.set(ck, { t: now, v }); if (wxMem.size > 2000) wxMem.clear();
  if (env.USAGE) { try { await env.USAGE.put(ck, JSON.stringify(v), { expirationTtl: WX_TTL }); } catch (e) {} }
  return json(v, 200, { ...hdr, "cache-control": "public, max-age=1800" });
}
// 사진: <img src=".../?photo=places/…/photos/…&w=400"> 로 쓰면 키 없이 구글 사진 주소로 넘겨 줘요.
async function gphoto(url, env, hdr, ip) {
  const name = url.searchParams.get("photo") || "", w = Math.min(1200, Math.max(80, parseInt(url.searchParams.get("w"), 10) || 400));
  if (!PHOTO_RE.test(name)) return new Response("bad photo", { status: 400, headers: hdr });
  const key = gkey(env); if (!key) return new Response("no key", { status: 500, headers: hdr });
  if (overLimit(env, ip, "gp")) return new Response("limit", { status: 429, headers: hdr });
  if (await useQuota(env, "photo")) return new Response("photo off or monthly limit", { status: 429, headers: hdr });
  try {
    const r = await fetch(GBASE + "/" + name + "/media?maxWidthPx=" + w + "&skipHttpRedirect=true", { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15000) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || !j.photoUri) return new Response("photo error " + r.status, { status: 502, headers: hdr });
    return new Response(null, { status: 302, headers: { ...hdr, location: j.photoUri, "cache-control": "private, max-age=3600" } });
  } catch (e) { return new Response("timeout", { status: 504, headers: hdr }); }
}

// ---------- 장소 별점·후기·방문 수 ----------
// 장소 키 = 좌표(소수 3자리) 또는 이름. 사람 구분은 브라우저가 만든 무작위 번호(uid)만 써요(이름·이메일 없음).
// 한 장소의 기록을 KV 한 칸에 모아 둬요. 동시에 저장하면 드물게 하나가 빠질 수 있어요(사용자가 많아지면 D1·Durable Object로 옮기기).
const RV_KEY_RE = /^[^\u0000-\u001f<>]{2,120}$/, RV_UID_RE = /^[a-z0-9]{12,40}$/, RV_MAX_USERS = 1500;
const rvMem = new Map();
function rvStore(env) { return env.REVIEWS || env.USAGE || null; }
async function rvLoad(env, k) {
  const st = rvStore(env);
  if (st) { try { const v = await st.get("rv|" + k, "json"); if (v && v.u) return v; } catch (e) {} }
  return rvMem.get(k) || { u: {} };
}
async function rvSave(env, k, v) {
  rvMem.set(k, v); if (rvMem.size > 3000) rvMem.clear();
  const st = rvStore(env); if (st) { try { await st.put("rv|" + k, JSON.stringify(v)); } catch (e) {} }
}
function rvSum(v, uid) {
  const a = Object.entries(v.u || {}), rs = a.filter(([, x]) => x.r >= 1);
  const avg = rs.length ? Math.round(rs.reduce((t, [, x]) => t + x.r, 0) / rs.length * 10) / 10 : 0;
  const cm = a.filter(([, x]) => x.t).sort((p, q) => q[1].d - p[1].d).slice(0, 30).map(([id, x]) => ({ r: x.r || 0, t: x.t, d: x.d, me: id === uid }));
  return { avg, n: rs.length, visits: a.filter(([, x]) => x.v || x.r >= 1).length, cm, mine: uid && v.u[uid] ? v.u[uid] : null };
}
async function reviewGet(u, env, hdr) {
  const k = String(u.searchParams.get("rv") || "").trim(), uid = String(u.searchParams.get("uid") || "");
  if (!RV_KEY_RE.test(k)) return json({ error: "장소 키가 올바르지 않아요." }, 400, hdr);
  return json(rvSum(await rvLoad(env, k), RV_UID_RE.test(uid) ? uid : ""), 200, { ...hdr, "cache-control": "no-store" });
}
async function reviewPost(body, env, hdr, ip) {
  const k = String(body.rv || "").trim(), uid = String(body.uid || "");
  if (!RV_KEY_RE.test(k) || !RV_UID_RE.test(uid)) return json({ error: "요청이 올바르지 않아요." }, 400, hdr);
  if (overLimit(env, ip, "rv")) return json({ error: "오늘 저장 횟수를 넘었어요." }, 429, hdr);
  const r = Math.max(0, Math.min(5, Math.round(+body.r || 0)));
  const t = String(body.t || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  const vis = !!body.v;
  const v = await rvLoad(env, k);
  if (!r && !t && !vis) delete v.u[uid];
  else v.u[uid] = { r, t, v: vis ? 1 : 0, d: Date.now() };
  const ids = Object.keys(v.u);
  if (ids.length > RV_MAX_USERS) ids.sort((a, b) => v.u[a].d - v.u[b].d).slice(0, ids.length - RV_MAX_USERS).forEach(id => delete v.u[id]);
  await rvSave(env, k, v);
  return json(rvSum(v, uid), 200, hdr);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const c = cors(env, origin);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: c.headers });
    if (req.method === "GET") {
      const u0 = new URL(req.url);
      if (u0.searchParams.has("photo")) { // 구글 사진은 허용된 사이트에서만
        const ref = req.headers.get("Referer") || ""; let ro = ""; try { ro = ref ? new URL(ref).origin : ""; } catch (e) {}
        if (ro && !cors(env, ro).ok) return new Response("forbidden", { status: 403 });
        return gphoto(u0, env, { "access-control-allow-origin": "*" }, req.headers.get("CF-Connecting-IP") || "?");
      }
      if (u0.searchParams.has("wx")) { // 날씨: 허용된 사이트에서만
        if (origin && !c.ok) return json({ error: "허용되지 않은 사이트예요." }, 403, c.headers);
        return weather(u0, env, c.headers);
      }
      if (u0.searchParams.has("rv")) { // 장소 별점·후기 보기: 허용된 사이트에서만
        if (origin && !c.ok) return json({ error: "허용되지 않은 사이트예요." }, 403, c.headers);
        return reviewGet(u0, env, c.headers);
      }
      if (u0.searchParams.has("usage")) return json(await usageReport(env), 200, c.headers); // 이번 달 구글 사용량 확인
      if (u0.searchParams.has("gtest")) { // 점검: 구글 키가 있는지, 장소 검색이 되는지 (키 값은 보여 주지 않아요)
        const gk = gkey(env); if (!gk) return json({ ok: false, error: "GOOGLE_KEY 없음" }, 200, c.headers);
        const g = await google("search", { q: "Sagrada Familia Barcelona", n: 1 }, env);
        return json({ ok: g.status === 200, status: g.status, first: g.out.places ? g.out.places[0] : null, error: g.out.error || "" }, 200, c.headers);
      }
      const key = findKey(env);
      if (new URL(req.url).searchParams.has("test")) { // 점검: 짧은 질문을 보내 상태와 걸린 시간을 알려 줘요.
        if (!key) return json({ ok: false, error: "키 없음" }, 200, c.headers);
        const t0 = Date.now(); const r = await ask({ ...env, ANTHROPIC_KEY: key }, "안녕이라고만 답해 줘.");
        let note = ""; try { const j = await r.json(); note = (j.error && j.error.message ? String(j.error.message) : textOf(j)).slice(0, 80); } catch (e) {}
        return json({ ok: r.ok, model: env.MODEL || DEFAULT_MODEL, status: r.status, ms: Date.now() - t0, note }, 200, c.headers);
      }
      // 상태 확인용: 값은 보여 주지 않고, 키가 있는지와 설정 이름만 알려 줘요.
      return json({ ok: true, hasKey: !!key, bindingNames: Object.keys(env), model: env.MODEL || DEFAULT_MODEL }, 200, c.headers);
    }
    if (req.method !== "POST") return json({ error: "POST만 받아요." }, 405, c.headers);
    if (!c.ok) return json({ error: "허용되지 않은 사이트예요." }, 403, c.headers);
    let body; try { body = await req.json(); } catch (e) { return json({ error: "요청을 읽지 못했어요." }, 400, c.headers); }
    if (body && typeof body.rv === "string") return reviewPost(body, env, c.headers, req.headers.get("CF-Connecting-IP") || "?"); // 장소 별점·후기 저장
    if (body && typeof body.op === "string") { // 구글 장소 검색·상세·자동완성
      const ip0 = req.headers.get("CF-Connecting-IP") || "?";
      if (overLimit(env, ip0, "g")) return json({ error: "오늘 구글 검색 횟수를 넘었어요." }, 429, c.headers);
      if (body.op === "expand") { const x = await expandLink(body.url); return json(x.out, x.status, c.headers); } // 12-18 공유 링크 풀기 (키 필요 없음)
      const g = await google(body.op, body, env);
      return json(g.out, g.status, c.headers);
    }
    const key = findKey(env);
    if (!key) return json({ error: "서버에 AI 키가 설정되지 않았어요. (설정된 이름: " + Object.keys(env).join(", ") + ")" }, 500, c.headers);
    env = { ...env, ANTHROPIC_KEY: key };

    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const day = new Date().toISOString().slice(0, 10), hk = day + "|" + ip, limit = parseInt(env.DAILY_LIMIT || "20", 10) || 20;
    if ((hits.get(hk) || 0) >= limit) return json({ error: "오늘 사용 횟수를 넘었어요." }, 429, c.headers);
    if (hits.size > 5000) hits.clear();

    const prompt = body && typeof body.prompt === "string" ? body.prompt : "";
    const task0 = body && typeof body.task === "string" ? body.task : "";
    const task = task0 === "trip" ? "trip" : "";
    const str = v => typeof v === "string" ? v : "";
    const fixed = task ? str(body.fixed) : "", stable = task ? str(body.stable) : "";
    const maxLen = task ? MAX_PROMPT_TRIP : task0 === "tour" ? MAX_PROMPT_TOUR : MAX_PROMPT;
    if (!prompt || prompt.length + fixed.length + stable.length > maxLen) return json({ error: "요청문이 비었거나 너무 길어요." }, 400, c.headers);
    let msg = prompt;
    if (task && fixed) { // 12-12 프롬프트 캐싱: 고정 규칙(system) + 날짜 틀·후보 카드(다시 만들기 때 같음) 뒤에 캐시 표시
      const content = [];
      if (stable) content.push({ type: "text", text: stable, cache_control: { type: "ephemeral" } });
      content.push({ type: "text", text: prompt });
      msg = { system: [{ type: "text", text: fixed, cache_control: { type: "ephemeral" } }], content };
    }
    if (task0 === "doc") { // 12-12 예약 확인서 사진 읽기(Haiku). 사진은 이 요청 안에서만 쓰고 저장하지 않아요
      const im = body.image || {}, mt = str(im.media_type), data = str(im.data);
      if (!/^image\/(jpeg|png|webp)$/.test(mt) || !data || data.length > MAX_IMAGE || !/^[A-Za-z0-9+/=]+$/.test(data.slice(0, 200))) return json({ error: "사진을 읽지 못했어요. JPG·PNG 사진으로 다시 올려 주세요." }, 400, c.headers);
      const dk = hk + "|doc", dl = parseInt(env.DOC_DAILY_LIMIT || "10", 10) || 10;
      if ((hits.get(dk) || 0) >= dl) return json({ error: "오늘 사진 읽기 횟수(" + dl + "번)를 다 썼어요. 내일 다시 하거나 글을 붙여넣어 주세요." }, 429, c.headers);
      hits.set(dk, (hits.get(dk) || 0) + 1);
      msg = { content: [{ type: "image", source: { type: "base64", media_type: mt, data } }, { type: "text", text: prompt }] };
    }
    if (task) { const tk = hk + "|trip", tl = parseInt(env.TRIP_DAILY_LIMIT || "5", 10) || 5; if ((hits.get(tk) || 0) >= tl) return json({ error: "오늘 AI 일정 만들기 횟수(" + tl + "번)를 다 썼어요. 내일 다시 해 주세요." }, 429, c.headers); hits.set(tk, (hits.get(tk) || 0) + 1); }
    hits.set(hk, (hits.get(hk) || 0) + 1);

    const r = await ask(env, msg, task, isPaid(req, env));
    let j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) {
      const m = j && j.error && j.error.message ? String(j.error.message).slice(0, 120) : "";
      return json({ error: why(r.status, m) }, r.status === 429 ? 429 : 502, c.headers);
    }
    if (j && j.stop_reason === "refusal") return json({ error: "AI가 이 요청에는 답하지 않았어요. 내용을 바꿔서 다시 해 주세요." }, 502, c.headers);
    const text = textOf(j);
    if (!text) return json({ error: "AI가 빈 답을 줬어요." }, 502, c.headers);
    return json({ text }, 200, c.headers);
  },
};
