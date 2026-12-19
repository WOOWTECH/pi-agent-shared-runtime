# 初期開發環境實測與能力清單

> 歷史紀錄：以下開發機實測不等同目前實際部署環境的實機驗收。舊版曾測試插件工具橋接；目前共用範圍收斂為 skills 與 Pi Web 全域 MCP。

此檔保留初期開發機驗證，不代表測試主機目前的配置。最新實機 GUI 結果與已修復問題見 [GUI-E2E.md](GUI-E2E.md)。

日期：2026-10-11；環境 Pi Web 0.10.0。此報告不含憑證、帳戶資料或遠端文件內容。

## 驗證結果

- 15 個自動化測試通過，包括 SDK 真實 bridge 的 permission block、參數驗證、result hook、技能移除、循環連結防護及一次性對話。
- 真實 Pi Web PTY：Codex 0.162.1、Claude Code 2.1.296 均能開啟 TUI，無 command not found。
- 兩個 CLI 已登入；安裝器 installed=false，沒有升級或重裝。
- Codex 實際模型回覆 PI_SHARED_CODEX_OK。Claude 模型呼叫在此輪未能完成驗證。
- MCP bridge 成功唯讀載入 Skill，並唯讀呼叫了兩個外部服務的工具。
- 全域 pi_global_mcp 成功連線一個外部 MCP 服務並列出其工具；未執行該服務的任務。
- 真實初始化對話已建立；重複 boot 沿用同一個對話 id，未新增對話。
- 本機啟動 launcher 已安裝，來源監控 daemon 已運行；沒有重啟目前 Pi Web，因此完整服務重啟不是本次實測項目。

## 目前共享技能

共 38 個；來源保持 Pi 設定，未為本插件下載示例技能。技能名稱不在此列出，實際清單取決於該機的 Pi 設定。

## 共用邊界

Pi 原生 plugins/extensions 與其工具不由 bridge 載入或轉換。它們可能依賴 Pi UI、session、provider 或專屬權限生命週期，跨代理分享不穩定。由 Pi Web 全域 MCP 設定提供的 servers 則可透過 MCP bridge 共用。

Pi Web 全域 MCP API 寫入 `$PI_CODING_AGENT_DIR/mcp.json`（未設定時為 `~/.pi/agent/mcp.json`）；Pi、Claude Code、Codex 的共用 runtime 讀取同一設定來源。bridge 只輸出 `pi_global_*` 工具，不載入 extensions。Skills 由 Pi settings/packages 發現，Claude/Codex 以受管連結讀取同一份 skill 內容。

## 全域 MCP（開發機歷史實測）

- 一個需 OAuth 的遠端 MCP：配置已共享；本次未完成 OAuth 遠端呼叫驗證
- 另一個遠端 MCP：已測試連線並列出其工具

## 已知限制與未完成遠端驗證

- 6 個同名技能在 Claude / agents / Codex 各有既有項目，共 18 個衝突。保留使用者內容，因此初始化為 partial；其他技能已同步。
- 某個外部服務的 Pi extension 狀態不代表其全域 MCP 可呼叫；需在 Pi Web 全域 MCP 中配置並單獨驗證。
- 某個遠端 MCP 的 endpoint 先前回應 404；另一個服務的直接工具本次唯讀實測成功。
- 某個 REST 插件先前缺少 token；對應的全域 MCP OAuth 是否完成須在登入後另測。
- 舊版曾將 GitHub、web access、subagents、workflow 等 Pi extension 工具載入 bridge；目前已排除，這些舊測試不代表仍會共享。
- Pi UI、快捷鍵、provider 及對話編排不在 Claude/Codex 共用範圍。
- 首次對話是 boot worker 確定性處理後由 Pi 模型回報；需要 Pi 模型憑證，Claude/Codex 的登入保持獨立。
- 只自動移除本插件 ownership 記錄中的技能連結；既有使用者自行建立的連結不接管。

## 可重跑驗證

```bash
npm test
node tests/live-probe.mjs
```

後者是明確的 live integration probe，會使用目前 Pi settings 與認證：先呼叫 `pi_shared_status`，再依序呼叫 `PI_SHARED_LIVE_PROBE_CALLS` 列出的唯讀工具（JSON 陣列，每項是 `[工具名稱, 參數物件]`），結果只記錄成功與否與內容大小。舊的 Pi Web 終端 probe 依賴已移除的介面、無法執行，已刪除。

## 2026-11-21 extension-free resource scan regression

The original `8e143a6` source failed all 10 real extension sentinel cases: resource discovery imported user extensions, inherited bridge mode loaded an adapter during scans, and worker flags reached provider children. The corrected source passes all 10. The sentinels execute at module import and extension activation for global, package and project sources. Coverage includes CLI global/workspace sync, initialize, boot, watcher refresh, both run-cli children using an ordinary Pi SDK loader, and explicit bridge creation without changing caller flags.

Verification: SDK 1.0.0 full suite 61/61; SDK 1.4.0 focused extension/authority/boundary/bridge/adapter suite 21/21. The adapter test performs a real stdio MCP call; the full suite also exercises shared-memory MCP through the bridge. The GUI activation test uses the normal SDK extension loader because `loadResources()` is now an extension-free discovery API. These tests do not constitute image-level or live-provider acceptance.
