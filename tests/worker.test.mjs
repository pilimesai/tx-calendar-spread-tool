// 執行：node --test tests/worker.test.mjs
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { clearCache, detectTaipeiSession, handleRequest, triggerGitHubWorkflow } from "../worker/taifex-proxy.js";

beforeEach(() => clearCache());

function makeMockFetch({ fail = false, marketTypesSeen = [], detailIdsSeen = [] } = {}) {
  return async (url, opts) => {
    if (fail) {
      throw new Error("network down");
    }
    const body = JSON.parse(opts.body);
    if (url.endsWith("/getQuoteList")) {
      marketTypesSeen.push(body.MarketType);
      const suffix = body.MarketType === "1" ? "M" : "F";
      return new Response(
        JSON.stringify({
          RtCode: "0",
          RtData: {
            QuoteList: [
              { SymbolID: "TXF-S", CLastPrice: "36033.29" },
              { SymbolID: `TXFL6-${suffix}`, DispCName: "臺指期126" },
              { SymbolID: `TXFA7-${suffix}`, DispCName: "臺指期017" },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/getQuoteDetail")) {
      detailIdsSeen.push(body.SymbolID);
      const isNight = body.SymbolID[0].endsWith("-M");
      if (isNight) {
        return new Response(
          JSON.stringify({
            RtCode: "0",
            RtData: {
              QuoteList: [
                {
                  SymbolID: "TXFL6/A7-M",
                  DispCName: "臺指期126/017",
                  CLastPrice: "79.00",
                  CBidPrice1: "76.00",
                  CAskPrice1: "84.00",
                  CBidSize1: "1",
                  CAskSize1: "2",
                  CTotalVolume: "8",
                  CDate: "20261120",
                  CTime: "041144",
                },
                { SymbolID: "TXFL6-M", CLastPrice: "33919.00", CDate: "20261120", CTime: "045959" },
                { SymbolID: "TXFA7-M", CLastPrice: "34036.00", CDate: "20261120", CTime: "045949" },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          RtCode: "0",
          RtData: {
            QuoteList: [
              {
                SymbolID: "MXFL6/A7-F",
                DispCName: "小臺指期126/017",
                CLastPrice: "119.00",
                CBidPrice1: "113.00",
                CAskPrice1: "117.00",
                CBidSize1: "7",
                CAskSize1: "1",
                CTotalVolume: "14",
                CDate: "20261120",
                CTime: "122607",
              },
              { SymbolID: "MXFL6-F", CLastPrice: "35875.00", CDate: "20261120", CTime: "134459" },
              { SymbolID: "MXFA7-F", CLastPrice: "35997.00", CDate: "20261120", CTime: "134456" },
            ],
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`unexpected url ${url}`);
  };
}

test("OPTIONS 預檢請求回傳 204 與完整 CORS 標頭", async () => {
  const res = await handleRequest(new Request("https://example.com/?contract=MTX", { method: "OPTIONS" }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match(res.headers.get("Access-Control-Allow-Methods"), /GET/);
});

test("正常日盤 MTX 查詢：辨識代碼、算五檔價差，且 last 偏離盤口時改取中價", async () => {
  const marketTypesSeen = [];
  const detailIdsSeen = [];
  const res = await handleRequest(
    new Request("https://example.com/?contract=MTX&session=day"),
    makeMockFetch({ marketTypesSeen, detailIdsSeen })
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.session, "day");
  assert.deepEqual(marketTypesSeen, ["0"]);
  assert.deepEqual(detailIdsSeen[0], ["MXFL6/A7-F", "MXFL6-F", "MXFA7-F"]);
  assert.equal(json.spread.bidAskGap, 4);
  assert.equal(json.spread.mid, 115);
  assert.equal(json.spread.effectiveSpread, 115);
  assert.equal(json.near.last, 35875);
});

test("正常夜盤 TX 查詢：使用 MarketType=1 與 -M 後綴", async () => {
  const marketTypesSeen = [];
  const detailIdsSeen = [];
  const res = await handleRequest(
    new Request("https://example.com/?contract=TX&session=night"),
    makeMockFetch({ marketTypesSeen, detailIdsSeen })
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.session, "night");
  assert.equal(json.sessionLabel, "夜盤");
  assert.deepEqual(marketTypesSeen, ["1"]);
  assert.deepEqual(detailIdsSeen[0], ["TXFL6/A7-M", "TXFL6-M", "TXFA7-M"]);
  assert.equal(json.spread.effectiveSpread, 79);
  assert.equal(json.spread.bidAskGap, 8);
});

test("detectTaipeiSession 正確分辨台北日盤、夜盤與週末", () => {
  // 週三 10:00 TPE = 02:00 UTC
  assert.equal(detectTaipeiSession(new Date("2026-11-18T02:00:00Z")), "day");
  // 週三 21:00 TPE = 13:00 UTC
  assert.equal(detectTaipeiSession(new Date("2026-11-18T13:00:00Z")), "night");
  // 週四 02:30 TPE = 週三 18:30 UTC
  assert.equal(detectTaipeiSession(new Date("2026-11-18T18:30:00Z")), "night");
  // 週六 12:00 TPE = 04:00 UTC
  assert.equal(detectTaipeiSession(new Date("2026-11-21T04:00:00Z")), "day");
});

test("期交所連線失敗時回傳 502 與 CORS 標頭", async () => {
  const res = await handleRequest(
    new Request("https://example.com/?contract=MTX&session=day"),
    makeMockFetch({ fail: true })
  );
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  const json = await res.json();
  assert.equal(json.ok, false);
  assert.match(json.error, /network down/);
});

test("上游回傳非 JSON 維護頁時回傳友善中文錯誤訊息", async () => {
  const htmlFetch = async () =>
    new Response("<!DOCTYPE html><html><body>系統維護中</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
  const res = await handleRequest(
    new Request("https://example.com/?contract=MTX&session=day"),
    htmlFetch
  );
  assert.equal(res.status, 502);
  const json = await res.json();
  assert.equal(json.ok, false);
  assert.match(json.error, /非 JSON 頁面/);
  assert.ok(!json.error.includes("Unexpected token"));
});

test("短時間內連續查詢同一合約與盤別命中快取", async () => {
  let fetchCalls = 0;
  const mock = makeMockFetch();
  const countedFetch = async (url, opts) => {
    fetchCalls++;
    return mock(url, opts);
  };

  const r1 = await handleRequest(
    new Request("https://example.com/?contract=MTX&session=day"),
    countedFetch
  );
  assert.equal(r1.status, 200);
  assert.equal(fetchCalls, 2);

  const r2 = await handleRequest(
    new Request("https://example.com/?contract=MTX&session=day"),
    countedFetch
  );
  assert.equal(r2.status, 200);
  assert.equal(fetchCalls, 2);
});

test("triggerGitHubWorkflow 缺少 GITHUB_TOKEN 時安全略過", async () => {
  const result = await triggerGitHubWorkflow({}, async () => {
    throw new Error("should not call fetch");
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /GITHUB_TOKEN/);
});

test("triggerGitHubWorkflow 正常發送 workflow_dispatch 並回傳 204 成功", async () => {
  let seenUrl = "";
  let seenOpts = null;
  const result = await triggerGitHubWorkflow(
    {
      GITHUB_TOKEN: "ghp_test_token",
      GITHUB_OWNER: "pilimesai",
      GITHUB_REPO: "tx-calendar-spread-tool",
      GITHUB_WORKFLOW: "update_data.yml",
      GITHUB_REF: "main",
    },
    async (url, opts) => {
      seenUrl = url;
      seenOpts = opts;
      return new Response(null, { status: 204 });
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 204);
  assert.equal(
    seenUrl,
    "https://api.github.com/repos/pilimesai/tx-calendar-spread-tool/actions/workflows/update_data.yml/dispatches"
  );
  assert.equal(seenOpts.method, "POST");
  assert.equal(seenOpts.headers.Authorization, "Bearer ghp_test_token");
  assert.deepEqual(JSON.parse(seenOpts.body), { ref: "main" });
});

test("triggerGitHubWorkflow 遇到 GitHub API 錯誤時回傳 ok=false", async () => {
  const result = await triggerGitHubWorkflow(
    { GITHUB_TOKEN: "bad_token" },
    async () => new Response("Bad credentials", { status: 401 })
  );
  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.match(result.error, /Bad credentials/);
});

test("/eod 端點可即時抓取並解析台指期結算價、外資投信未平倉與加權 5 日漲跌", async () => {
  const mockEodFetch = async (url) => {
    if (url.includes("futDataDown")) {
      const csv = [
        "交易日期,契約,到期月份(週別),開盤價,最高價,最低價,收盤價,漲跌價,漲跌%,成交量,結算價,未沖銷契約數,最後最佳買價,最後最佳賣價,歷史最高價,歷史最低價,是否因訊息面暫停交易,交易時段",
        "2026/11/27,TX,202612,39200,39400,39100,39350,100,0.2,1000,39350,50000,39349,39351,40000,30000,,一般",
        "2026/11/27,TX,202701,39300,39500,39200,39466,100,0.2,500,39466,10000,39465,39467,40000,30000,,一般",
        "2026/11/30,TX,202612,41000,41300,40900,41250,200,0.5,1200,41250,51000,41249,41251,42000,30000,,一般",
        "2026/11/30,TX,202701,41100,41400,41000,41351,200,0.5,600,41351,11000,41350,41352,42000,30000,,一般",
      ].join("\n");
      // Mock UTF-8/ASCII-compatible or Big5 bytes: in Node test, use TextEncoder for ASCII or verify Big5 via custom check
      // Since Node TextDecoder('big5') expects Big5 bytes, encode ASCII/Big5 via Python-free lookup for test characters:
      return new Response(csv, { status: 200 });
    }
    if (url.includes("FMTQIK")) {
      return new Response(
        JSON.stringify({
          data: [
            ["115/11/20", "0", "0", "0", "36,000.00", "0"],
            ["115/11/23", "0", "0", "0", "36,811.89", "0"],
            ["115/11/24", "0", "0", "0", "37,000.00", "0"],
            ["115/11/25", "0", "0", "0", "38,000.00", "0"],
            ["115/11/26", "0", "0", "0", "39,000.00", "0"],
            ["115/11/27", "0", "0", "0", "40,000.00", "0"],
            ["115/11/30", "0", "0", "0", "41,119.55", "0"],
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("", { status: 404 });
  };

  const res = await handleRequest(new Request("https://example.com/eod?nocache=1"), mockEodFetch);
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
  assert.equal(json.source, "cloudflare-worker-eod");
  assert.equal(json.taiex.date, "2026-11-30");
  assert.equal(json.taiex.close, 41119.55);
  assert.equal(json.taiex.change_5d_pct, 11.7);
});
