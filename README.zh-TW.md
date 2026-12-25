# ChronosUI

> **Bring observability to native schedulers.**

[English](./README.md) | 繁體中文

[![CI](https://github.com/AugustusW/chronos-ui/actions/workflows/ci.yml/badge.svg)](https://github.com/AugustusW/chronos-ui/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/AugustusW/chronos-ui)](https://github.com/AugustusW/chronos-ui/releases/latest)
[![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-lightgrey.svg)](https://github.com/AugustusW/chronos-ui/releases/latest)

一個給你「已經在用」的排程器用的桌面控制中心——**crontab**（macOS/Linux）與 **Windows 工作排程器**。
不裝 daemon、不綁定、不用搬家。ChronosUI 不取代 cron / launchd / 工作排程器，而是讓它們**看得見**：
執行歷史、輸出側錄、耗時、隨手手動執行。

> 你已經有排程器了，缺的只是「看得見」。

<p align="center">
  <img src="assets/hero.gif" alt="ChronosUI — 探索、接管、執行原生排程器，並檢視執行紀錄" width="900">
  <br>
  <sub><a href="assets/hero.mp4">▶ 觀看高畫質版（MP4）</a></sub>
</p>

## 下載

👉 **下載最新版：https://github.com/AugustusW/chronos-ui/releases/latest**

- **macOS** — `.dmg`（已簽章 + 公證；Apple Silicon，macOS 13 以上）
- **Windows** — `.exe` 安裝檔（NSIS），Windows 10 以上。目前未簽章，首次開啟請點 *More info → Run anyway* 略過 SmartScreen。Windows 11 若開啟「**智慧型應用程式控制**」，通常會封鎖未簽章的安裝檔，而且無法只放行單一程式。

或[從原始碼建置](#開發)。

## 為什麼？

每個開發者最後都會累積一堆自動化：每日備份、AI agent、爬蟲、裝置同步、資料收集、清 log。
全部塞進 cron。幾個月後你 ssh 進機器、打開 `crontab -e`，然後愣住：*「這是哪個 job？還活著嗎？」*

ChronosUI 的存在，是因為「透過 ssh、log、`crontab` 管自動化」這個流程很糟——不是因為排程器不好。
它們其實很好，只是沒有 UI。

```text
沒有 ChronosUI                     有 ChronosUI
─────────────                     ───────────
ssh 進機器                         打開 app
crontab -e                        看到每個 job、上次執行 + 輸出
grep、tail -f、用猜的             隨手手動跑任何 job
vim、重來一遍                     翻執行歷史
「…這到底是哪個 job？」           完成
```

## 功能

- ✓ Dashboard 首頁：當日統計、失敗清單與即將執行的排程一眼掌握
- ✓ 探索你已經有的 cron / 工作排程器 job
- ✓ 無痛接管（不裝新 daemon，完全可還原）
- ✓ 隨手手動執行任何 job
- ✓ 執行歷史：側錄 stdout/stderr + 耗時
- ✓ 排程 job 失敗 / 逾時時發 Telegram 通知（即時，或彙整成 digest）
- ✓ 預設 SQLite，可選 PostgreSQL——隨時可在「設定」切換，既有資料會自動幫你搬移
- ✓ 跨平台（macOS、Windows；Linux 走 cron）

## 截圖

<p align="center">
  <img src="docs/screenshot-schedules.png" alt="ChronosUI 排程總覽畫面 — 依分類群組顯示已接管與未接管的 cron job，可執行、啟停、接管" width="800">
</p>

## 運作方式

ChronosUI 讀取你的原生排程器、用乾淨的 GUI 呈現。要記錄「排程自動跑」的輸出，它可以「接管」一個 job——
用一個隨附的小程式（`schedmgr`）把指令包起來——完全透明（相同工作目錄、環境變數、exit code），且一鍵可還原。
實際的 `crontab` 改寫方式記載在 [docs/crontab.md](docs/crontab.md)。

### 使用 PostgreSQL

不需要自己設計或建立任何資料表——ChronosUI 內建版本化 migration，會自動建表、自動升級 schema。只要準備三樣東西，然後在「設定 → Database」填連線表單：

1. 一個**空的** database（若指到已有資料的 database，切換會直接拒絕，避免誤蓋）。
2. 一個在該 database 有建表權限的帳號（例如 database owner）。
3. 連線資訊（host / port / database / 帳號 / 密碼）。

連線字串存放在 OS keychain（macOS）或僅限本人帳號可讀的檔案，不會出現在 cron 行或設定檔中。勾選「Copy existing SQLite data」會把 jobs、執行歷史與通知設定在單一交易內搬移；原本的 `chronos.db` 原地保留當備份，之後隨時可從同一個面板切回。

## macOS 權限

### macOS 為什麼會要求「管理電腦」權限？

第一次**接管或編輯 cron job** 時，macOS 會跳「ChronosUI 想要管理你的電腦…」。這**不危險**——這是 macOS 對「任何會動 crontab 的 app」的通用提示（cron 檔放在受保護的 `/var/at/tabs/`）。ChronosUI 只跑 `crontab -l` / `crontab -`，從不碰密碼、網路或系統設定。按一次 **允許** 即可。

批次 Telegram 通知不會觸發它（它走家目錄裡的 LaunchAgent）。若不小心按了 **不允許**，從終端機重置後重開即可：

```bash
tccutil reset All com.augustusw.chronos-ui
```

## 開發

```bash
git clone https://github.com/AugustusW/chronos-ui.git
cd chronos-ui
npm install --ignore-scripts   # 沒有需要編譯的東西
npm run dev      # 啟動 app
npm test         # 單元測試
npm run lint     # lint
npm run build    # 生產建置
```

需要 Node 22.13+（建議 24）。發佈流程見 [RELEASING.md](./RELEASING.md)。

## 狀態

1.0 之前（目前版本 0.8）。[功能](#功能)列出的項目都已包含在這一版。已知限制：

- **Windows**：安裝檔未簽章（第一次執行會出現 SmartScreen 警告；開啟智慧型應用程式控制時通常會被封鎖）；在 ChronosUI 以外修改工作的*觸發條件*偵測不到，修改*指令*則偵測得到。
- **Linux**：沒有打包版本，要從原始碼執行，搭配 cron。

Telegram 與 macOS 通知以外的整合還在陸續加入。歡迎 issue 與 PR。

## 授權

Apache-2.0，見 [LICENSE](./LICENSE) 與 [NOTICE](./NOTICE)。貢獻需 DCO sign-off（`git commit -s`），見 [CONTRIBUTING](./CONTRIBUTING.md)。

---

> 你不需要再多一個排程器。你需要的是看懂你已經有的那一個。
