/**
 * Cloudflare Worker：期交所即時報價轉發層（含 CORS 標頭）
 * 支援查詢台指期（TX / MTX / TMF）跨月價差複式單、近月、遠月與五檔委買委賣
 */

const TAIFEX_API = "https://mis.taifex.com.tw/futures/api";
const TAIFEX_FUT_CSV = "https://www.taifex.com.tw/cht/3/futDataDown";
const TAIFEX_INST_CSV = "https://www.taifex.com.tw/cht/3/futContractsDateDown";
const TWSE_FMTQIK = "https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK";

export const CONTRACT_CID = {
  TX: "TXF",
  MTX: "MXF",
  TMF: "TMF",
};

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store",
};

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

function parseNum(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

function formatDate(raw) {
  if (!raw || raw.length !== 8) return raw || "";
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
}

function formatTime(raw) {
  if (!raw || raw.length !== 6) return raw || "";
  return `${raw.slice(0, 2)}:${raw.slice(2, 4)}:${raw.slice(4, 6)}`;
}

/** 依台北時間判斷目前盤別（日盤 day / 夜盤 night） */
export function detectTaipeiSession(now = new Date()) {
  const tpe = new Date(now.getTime() + 8 * 3600000);
  const wd = tpe.getUTCDay(); // 0=日 .. 6=六
  const mins = tpe.getUTCHours() * 60 + tpe.getUTCMinutes();

  if (wd >= 1 && wd <= 5 && mins >= 14 * 60 + 55) return "night";
  if (wd >= 2 && wd <= 6 && mins <= 5 * 60 + 5) return "night";
  return "day";
}

/** 從 TXF QuoteList 抽出近月／遠月合約代碼與現貨指數 */
export function extractNearFarCodes(quoteList) {
  const codes = [];
  let spot = null;

  for (const q of quoteList || []) {
    const id = String(q?.SymbolID || "");
    if (id === "TXF-S") {
      spot = parseNum(q.CLastPrice);
      continue;
    }
    const m = id.match(/^TXF([A-L]\d)-(F|M)$/);
    if (m && !codes.includes(m[1])) {
      codes.push(m[1]);
    }
  }

  return {
    nearCode: codes[0] || null,
    farCode: codes[1] || null,
    spot,
  };
}

function parseLeg(q) {
  if (!q) return null;
  return {
    symbol: q.SymbolID || "",
    name: q.DispCName || "",
    last: parseNum(q.CLastPrice),
    bid: parseNum(q.CBidPrice1),
    ask: parseNum(q.CAskPrice1),
    bidSize: parseNum(q.CBidSize1),
    askSize: parseNum(q.CAskSize1),
    volume: parseNum(q.CTotalVolume),
    openInterest: parseNum(q.OpenInterest),
    date: formatDate(q.CDate),
    time: formatTime(q.CTime),
  };
}

/** 整理前端使用的標準化即時報價 */
export function buildLivePayload({ contract, session, spot, nearCode, farCode, detailList, fetchedAt }) {
  const cid = CONTRACT_CID[contract] || "MXF";
  const suffix = session === "night" ? "M" : "F";
  const spreadSymbol = `${cid}${nearCode}/${farCode}-${suffix}`;
  const nearSymbol = `${cid}${nearCode}-${suffix}`;
  const farSymbol = `${cid}${farCode}-${suffix}`;

  const byId = new Map((detailList || []).map((q) => [q.SymbolID, q]));
  const sq = byId.get(spreadSymbol);
  const nq = byId.get(nearSymbol);
  const fq = byId.get(farSymbol);

  const near = parseLeg(nq);
  const far = parseLeg(fq);

  const last = parseNum(sq?.CLastPrice);
  const bid = parseNum(sq?.CBidPrice1);
  const ask = parseNum(sq?.CAskPrice1);
  const bidSize = parseNum(sq?.CBidSize1);
  const askSize = parseNum(sq?.CAskSize1);
  const volume = parseNum(sq?.CTotalVolume);

  const bidAskGap = bid != null && ask != null ? Math.max(0, round2(ask - bid)) : null;
  const mid = bid != null && ask != null ? round1((bid + ask) / 2) : null;
  const impliedSpread = near?.last != null && far?.last != null ? round2(far.last - near.last) : null;

  let effectiveSpread = null;
  if (bid != null && ask != null) {
    effectiveSpread = last != null && last >= bid && last <= ask ? last : mid;
  } else if (last != null) {
    effectiveSpread = last;
  } else {
    effectiveSpread = impliedSpread;
  }

  return {
    ok: true,
    session,
    sessionLabel: session === "night" ? "夜盤" : "日盤",
    contract,
    spreadSymbol,
    spreadName: sq?.DispCName || `${contract} ${nearCode}/${farCode}`,
    date: formatDate(sq?.CDate) || near?.date || "",
    time: formatTime(sq?.CTime) || near?.time || "",
    spot,
    near,
    far,
    spread: {
      last,
      bid,
      ask,
      bidSize,
      askSize,
      bidAskGap,
      mid,
      impliedSpread,
      effectiveSpread,
      volume,
    },
    fetchedAt: fetchedAt || new Date().toISOString(),
  };
}

const CODE_TTL_MS = 10 * 60 * 1000;
const QUOTE_TTL_MS = 10 * 1000;
const EOD_TTL_MS = 5 * 60 * 1000;
const codeCache = new Map();
const quoteCache = new Map();
let eodCache = null;

export function clearCache() {
  codeCache.clear();
  quoteCache.clear();
  eodCache = null;
}

function taipeiDateParts(offsetDays = 0, now = new Date()) {
  const tpe = new Date(now.getTime() + 8 * 3600000 + offsetDays * 86400000);
  const y = tpe.getUTCFullYear();
  const m = String(tpe.getUTCMonth() + 1).padStart(2, "0");
  const d = String(tpe.getUTCDate()).padStart(2, "0");
  return { y, m, d, slash: `${y}/${m}/${d}`, compact: `${y}${m}${d}`, iso: `${y}-${m}-${d}` };
}

function parseCsvLines(text) {
  const rows = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        cols.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());
    rows.push(cols);
  }
  return rows;
}

async function postBig5Csv(url, params, fetchImpl) {
  const body = new URLSearchParams(params).toString();
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "Mozilla/5.0 (tx-spread-live-proxy)",
    },
    body,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const txt = new TextDecoder("big5").decode(buf);
  if (txt.toLowerCase().includes("<html")) {
    throw new Error("期交所回傳非 CSV 頁面");
  }
  return parseCsvLines(txt);
}

async function fetchEodTx(fetchImpl, now) {
  const start = taipeiDateParts(-25, now).slash;
  const end = taipeiDateParts(0, now).slash;
  const rows = await postBig5Csv(
    TAIFEX_FUT_CSV,
    { down_type: "1", commodity_id: "TX", queryStartDate: start, queryEndDate: end },
    fetchImpl
  );

  const byDate = new Map();
  for (const r of rows) {
    if (r.length < 18) continue;
    if (r[1] !== "TX" || r[17] !== "一般") continue;
    const ym = r[2];
    if (!/^\d{6}$/.test(ym)) continue;
    const isoDt = r[0].replace(/\//g, "-");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDt)) continue;
    const settle = parseNum(r[10]);
    const close = parseNum(r[6]);
    const p = settle != null && settle > 0 ? settle : close;
    if (p == null || p <= 0) continue;
    if (!byDate.has(isoDt)) byDate.set(isoDt, {});
    byDate.get(isoDt)[ym] = p;
  }

  const sortedDates = [...byDate.keys()].sort();
  let latest = null;
  for (let i = sortedDates.length - 1; i >= 0; i--) {
    const dt = sortedDates[i];
    const quotes = byDate.get(dt);
    const months = Object.keys(quotes).sort();
    if (months.length >= 2) {
      const nearM = months[0];
      const farM = months[1];
      latest = {
        date: dt.replace(/-/g, ""),
        near_month: nearM,
        far_month: farM,
        near_price: quotes[nearM],
        far_price: quotes[farM],
        spread: round2(quotes[farM] - quotes[nearM]),
      };
      break;
    }
  }
  if (!latest) throw new Error("找不到最新台指期近遠月結算價");

  const recent = [];
  for (const dt of sortedDates) {
    const quotes = byDate.get(dt);
    if (quotes[latest.near_month] != null && quotes[latest.far_month] != null) {
      recent.push({
        date: dt,
        spread: round2(quotes[latest.far_month] - quotes[latest.near_month]),
      });
    }
  }
  const last10 = recent.slice(-10);
  if (last10.length > 0) {
    const sum = last10.reduce((acc, item) => acc + item.spread, 0);
    latest.ma10_spread = round2(sum / last10.length);
    latest.ma10_days = last10.length;
    latest.recent_spreads = last10;
  }
  return latest;
}

async function fetchEodInstitutional(fetchImpl, now, endIsoDate = null) {
  let endDate = now;
  if (endIsoDate && /^\d{4}-\d{2}-\d{2}$/.test(endIsoDate)) {
    endDate = new Date(`${endIsoDate}T04:00:00Z`);
  }

  let rows = null;
  let lastErr = null;
  for (const backDays of [0, -1, -2, -3]) {
    const start = taipeiDateParts(backDays - 50, endDate).slash;
    const end = taipeiDateParts(backDays, endDate).slash;
    try {
      rows = await postBig5Csv(
        TAIFEX_INST_CSV,
        { queryStartDate: start, queryEndDate: end, commodityId: "TXF" },
        fetchImpl
      );
      if (rows && rows.length > 1) break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!rows) throw lastErr || new Error("無法取得期交所三大法人 CSV");

  const byDate = new Map();
  for (const r of rows) {
    if (r.length < 14) continue;
    if (r[1] !== "臺股期貨") continue;
    const isoDt = r[0].replace(/\//g, "-");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDt)) continue;
    const oiNet = parseNum(r[13]);
    if (oiNet == null) continue;
    const net = Math.trunc(oiNet);
    if (!byDate.has(isoDt)) byDate.set(isoDt, {});
    const entry = byDate.get(isoDt);
    if (r[2] === "外資及陸資") {
      entry.foreign = { date: isoDt.replace(/-/g, ""), oi_net: net, net_short: Math.max(0, -net) };
    } else if (r[2] === "投信") {
      entry.trust = { date: isoDt.replace(/-/g, ""), oi_net: net, net_long: Math.max(0, net) };
    }
  }

  const sortedDates = [...byDate.keys()].sort();
  let foreign = null;
  let trust = null;
  for (let i = sortedDates.length - 1; i >= 0; i--) {
    const entry = byDate.get(sortedDates[i]);
    if (entry.foreign && entry.trust) {
      foreign = entry.foreign;
      trust = { ...entry.trust };
      break;
    }
  }
  if (!foreign || !trust) throw new Error("找不到最新外資與投信台指期未平倉");

  const trustSeries = sortedDates
    .filter((dt) => byDate.get(dt).trust)
    .map((dt) => ({ date: dt, net_long: byDate.get(dt).trust.net_long }));

  if (trustSeries.length >= 10) {
    const prevIdx = Math.max(0, trustSeries.length - 21);
    const curItem = trustSeries[trustSeries.length - 1];
    const baseItem = trustSeries[prevIdx];
    const trendDays = trustSeries.length - 1 - prevIdx;
    const change20d = curItem.net_long - baseItem.net_long;
    trust.prev_20d_date = baseItem.date;
    trust.prev_20d_net_long = baseItem.net_long;
    trust.change_20d = change20d;
    trust.change_20d_pct = baseItem.net_long > 0 ? round2((change20d / baseItem.net_long) * 100) : null;
    trust.trend_days = trendDays;
  }

  return { foreign, trust };
}

async function fetchEodTaiex(fetchImpl, now) {
  const cur = taipeiDateParts(0, now);
  const curYm = `${cur.y}${cur.m}`;
  const prevMonthDate = new Date(Date.UTC(cur.y, Number(cur.m) - 2, 1));
  const prevYm = `${prevMonthDate.getUTCFullYear()}${String(prevMonthDate.getUTCMonth() + 1).padStart(2, "0")}`;

  const fetchMonth = async (ym) => {
    const res = await fetchImpl(`${TWSE_FMTQIK}?date=${ym}01&response=json`, {
      headers: { "User-Agent": "Mozilla/5.0 (tx-spread-live-proxy)", Accept: "application/json" },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data : [];
  };

  const [prevRows, curRows] = await Promise.all([
    fetchMonth(prevYm).catch(() => []),
    fetchMonth(curYm).catch(() => []),
  ]);

  const byDate = new Map();
  for (const r of [...prevRows, ...curRows]) {
    if (!Array.isArray(r) || r.length < 5) continue;
    const m = String(r[0]).trim().match(/^(\d{2,3})\/(\d{2})\/(\d{2})$/);
    if (!m) continue;
    const iso = `${Number(m[1]) + 1911}-${m[2]}-${m[3]}`;
    const close = parseNum(r[4]);
    if (close != null && close > 0) byDate.set(iso, close);
  }

  const dates = [...byDate.keys()].sort();
  if (dates.length < 6) throw new Error("加權指數歷史日數不足");

  const latestDt = dates[dates.length - 1];
  const baseDt = dates[dates.length - 6];
  const latestClose = byDate.get(latestDt);
  const baseClose = byDate.get(baseDt);

  const recent5d = [];
  const startIdx = Math.max(5, dates.length - 5);
  for (let i = startIdx; i < dates.length; i++) {
    const dt = dates[i];
    const bDt = dates[i - 5];
    const c = byDate.get(dt);
    const bc = byDate.get(bDt);
    recent5d.push({ date: dt, change_5d_pct: round2(((c - bc) / bc) * 100) });
  }

  return {
    date: latestDt,
    close: round2(latestClose),
    base_date: baseDt,
    base_close: round2(baseClose),
    change_5d_pct: round2(((latestClose - baseClose) / baseClose) * 100),
    recent_5d_changes: recent5d,
  };
}

export async function handleEodRequest(request, fetchImpl = fetch, now = new Date()) {
  const url = new URL(request.url);
  const bypassCache = url.searchParams.get("nocache") === "1";
  const ts = now.getTime();
  if (!bypassCache && eodCache && ts - eodCache.ts < EOD_TTL_MS) {
    return jsonResponse(eodCache.payload, 200);
  }

  const [txRes, taiexRes] = await Promise.allSettled([
    fetchEodTx(fetchImpl, now),
    fetchEodTaiex(fetchImpl, now),
  ]);

  const txIsoDate =
    txRes.status === "fulfilled" && /^\d{8}$/.test(txRes.value?.date || "")
      ? `${txRes.value.date.slice(0, 4)}-${txRes.value.date.slice(4, 6)}-${txRes.value.date.slice(6, 8)}`
      : null;

  const [instRes] = await Promise.allSettled([
    fetchEodInstitutional(fetchImpl, now, txIsoDate),
  ]);

  const errors = [];
  const payload = {
    ok: true,
    source: "cloudflare-worker-eod",
    generated_at: new Date(ts).toISOString(),
    errors,
  };

  if (txRes.status === "fulfilled") {
    payload.tx = txRes.value;
  } else {
    errors.push(`tx: ${txRes.reason?.message || txRes.reason}`);
  }

  if (instRes.status === "fulfilled") {
    payload.foreign = instRes.value.foreign;
    payload.trust = instRes.value.trust;
  } else {
    errors.push(`institutional: ${instRes.reason?.message || instRes.reason}`);
  }

  if (taiexRes.status === "fulfilled") {
    payload.taiex = taiexRes.value;
  } else {
    errors.push(`taiex: ${taiexRes.reason?.message || taiexRes.reason}`);
  }

  if (!payload.tx && !payload.foreign && !payload.taiex) {
    payload.ok = false;
    return jsonResponse(payload, 502);
  }

  eodCache = { ts, payload };
  return jsonResponse(payload, 200);
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

async function postTaifex(endpoint, payload, fetchImpl) {
  const res = await fetchImpl(`${TAIFEX_API}/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      "User-Agent": "Mozilla/5.0 (tx-spread-live-proxy)",
      Origin: "https://mis.taifex.com.tw",
      Referer: "https://mis.taifex.com.tw/futures/",
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new Error(`期交所回傳非 JSON 頁面（HTTP ${res.status}），可能正在系統維護中`);
  }
  if (!res.ok) {
    throw new Error(`期交所回應 HTTP ${res.status}`);
  }
  if (data?.RtCode !== "0") {
    throw new Error(data?.RtMsg || `期交所錯誤碼 ${data?.RtCode ?? "unknown"}`);
  }
  return data?.RtData?.QuoteList || [];
}

function hasAnyQuote(payload) {
  const s = payload.spread;
  return (
    s.effectiveSpread != null ||
    s.bid != null ||
    s.ask != null ||
    payload.near?.last != null
  );
}

async function getSessionCodes(session, fetchImpl) {
  const now = Date.now();
  const cached = codeCache.get(session);
  if (cached && now - cached.ts < CODE_TTL_MS) {
    return cached.value;
  }

  const marketType = session === "night" ? "1" : "0";
  const quoteList = await postTaifex(
    "getQuoteList",
    {
      MarketType: marketType,
      SymbolType: "F",
      KindID: "1",
      CID: "TXF",
      ExpireMonth: "",
      RowSize: "全部",
      PageNo: "",
      SortColumn: "",
      AscDesc: "A",
    },
    fetchImpl
  );

  const value = extractNearFarCodes(quoteList);
  if (!value.nearCode || !value.farCode) {
    throw new Error("無法識別近月與遠月台指期合約代碼");
  }
  codeCache.set(session, { ts: now, value });
  return value;
}

async function fetchSessionPayload(contract, session, fetchImpl) {
  const cacheKey = `${contract}:${session}`;
  const now = Date.now();
  const cachedQuote = quoteCache.get(cacheKey);
  if (cachedQuote && now - cachedQuote.ts < QUOTE_TTL_MS) {
    return cachedQuote.payload;
  }

  const { nearCode, farCode, spot } = await getSessionCodes(session, fetchImpl);
  const cid = CONTRACT_CID[contract];
  const suffix = session === "night" ? "M" : "F";
  const detailList = await postTaifex(
    "getQuoteDetail",
    {
      SymbolID: [
        `${cid}${nearCode}/${farCode}-${suffix}`,
        `${cid}${nearCode}-${suffix}`,
        `${cid}${farCode}-${suffix}`,
      ],
    },
    fetchImpl
  );

  const payload = buildLivePayload({ contract, session, spot, nearCode, farCode, detailList });
  quoteCache.set(cacheKey, { ts: now, payload });
  return payload;
}

export async function handleRequest(request, fetchImpl = fetch) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  if (url.pathname === "/eod" || url.pathname === "/market") {
    return handleEodRequest(request, fetchImpl);
  }

  const contract = (url.searchParams.get("contract") || "MTX").toUpperCase();
  if (!CONTRACT_CID[contract]) {
    return jsonResponse({ ok: false, error: `不支援的商品規格：${contract}` }, 400);
  }

  const sessionParam = (url.searchParams.get("session") || "auto").toLowerCase();
  if (!["auto", "day", "night"].includes(sessionParam)) {
    return jsonResponse({ ok: false, error: `不支援的盤別參數：${sessionParam}` }, 400);
  }

  try {
    const initialSession = sessionParam === "auto" ? detectTaipeiSession() : sessionParam;
    let payload = await fetchSessionPayload(contract, initialSession, fetchImpl);

    if (sessionParam === "auto" && initialSession === "night" && !hasAnyQuote(payload)) {
      payload = await fetchSessionPayload(contract, "day", fetchImpl);
    }

    return jsonResponse(payload, 200);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: err?.message || "抓取期交所即時報價失敗" },
      502
    );
  }
}

/** 透過 GitHub workflow_dispatch 準時觸發盤後資料更新 */
export async function triggerGitHubWorkflow(env = {}, fetchImpl = fetch) {
  const token = env.GITHUB_TOKEN;
  if (!token) {
    console.error(JSON.stringify({ event: "cron_trigger_skipped", reason: "missing_GITHUB_TOKEN" }));
    return { ok: false, status: 0, error: "缺少 GITHUB_TOKEN 環境密鑰" };
  }

  const owner = env.GITHUB_OWNER || "pilimesai";
  const repo = env.GITHUB_REPO || "tx-calendar-spread-tool";
  const workflow = env.GITHUB_WORKFLOW || "update_data.yml";
  const ref = env.GITHUB_REF || "main";

  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "tx-spread-live-proxy",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ ref }),
  });

  if (res.status === 204 || res.ok) {
    console.log(JSON.stringify({ event: "cron_trigger_ok", owner, repo, workflow, ref, status: res.status }));
    return { ok: true, status: res.status };
  }

  const detail = await res.text().catch(() => "");
  console.error(JSON.stringify({ event: "cron_trigger_failed", owner, repo, workflow, status: res.status, detail }));
  return { ok: false, status: res.status, error: detail || `GitHub API HTTP ${res.status}` };
}

export default {
  fetch(request) {
    return handleRequest(request, fetch);
  },
  scheduled(controller, env, ctx) {
    console.log(JSON.stringify({ event: "cron_fired", cron: controller?.cron, scheduledTime: controller?.scheduledTime }));
    ctx.waitUntil(triggerGitHubWorkflow(env, fetch));
  },
};
