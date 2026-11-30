# 專案規則

## 自動上傳 GitHub
每次修改這個專案的檔案後，完成並通過驗證（如 `node --test tests/engine.test.cjs tests/worker.test.mjs`）後，都要自動 commit 並推送到 GitHub，不用再問使用者：

```powershell
git add -A
git -c user.name=pilimesai -c user.email=pilimesai@users.noreply.github.com commit -m "<簡短描述這次改動>"
git push
```

- 遠端：https://github.com/pilimesai/tx-calendar-spread-tool（`main` 分支）
- 如果使用者已經設定全域的 `user.name` / `user.email`，就改用全域設定，不要加 `-c` 參數。
- 測試失敗時不要推送，先修好。
- 推送後執行 `git status -sb` 確認本機與 `origin/main` 同步，並在回覆中附上 commit 雜湊。

## 共用即時與盤後資料來源（所有新舊策略統一使用）
以後在此專案或相關策略新增任何新策略、新分頁或新指標，**一律共用同一個 Cloudflare Worker（`https://tx-spread-live-proxy.pilimesai.workers.dev`）與同一份合併後的 `market` 狀態**，不要各自重複抓取或依賴慢更新的 OpenAPI：
- **盤中即時報價**：`GET https://tx-spread-live-proxy.pilimesai.workers.dev/?contract=MTX|TX|TMF&session=auto|day|night`
- **最新盤後資料**：`GET https://tx-spread-live-proxy.pilimesai.workers.dev/eod`（強制重抓加 `?nocache=1`），涵蓋台指期近遠月結算價／MA10、外資淨空單、投信淨多單與 20 日趨勢、加權收盤與近 5 日漲跌幅，前端自動與 `data/market.json`（利率與除息清單）合併後供所有策略共用。
