# devlop-cron

`devlop`（private）の定期実行（cron）専用リポジトリ。

**目的**: GitHub Actions の従量課金を避けるため、本体 `devlop` から
**ソースを一切含まない curl だけの schedule ワークフロー**をこの公開リポへ分離する。
公開リポの GitHub Actions は分数無制限・無料。

各ワークフローは `https://portal.esco-duct.com/api/...` のエンドポイントを
`Authorization: Bearer ${{ secrets.CRON_SECRET }}` で叩くだけ。
業務ロジック・ソースコードはここには無く、本体 private リポに残る。

## セットアップ

このリポの Actions secret に本体と同じ `CRON_SECRET` を設定する:

```
gh secret set CRON_SECRET --repo esco-duct/devlop-cron
```

## 実行ログの出し方

このリポの実行ログは公開される。ポータルの応答は `cat` などでそのまま出さず、**件数と状態だけ**を `jq` で選んで出す。

- 数・真偽値・一覧の件数は `n`、`weekend` のような決まった状態名は `c` を通す。それ以外の文字は出ない。
- 例外は2つ。`sales-inbound-email` の再開日時と、`sansan-sync` の続き用の記号（どちらも手動の続き実行に使う）。
- 項目を足すときは、名前・メール・会社名・物件名・ファイル名・取引の金額・エラー文を選ばない。`c` を使う項目を増やすときは、テストの一覧にも足す。
- 失敗の理由は、ポータルの監視画面とサーバ側ログで確認する。
- 応答をファイルに受けて `HTTP` の番号で成否を決める形は変えない（失敗通知がこれを使う）。
- コメントや入力欄の説明も実行ログに出るため、人名を書かない。
- 変更したら `python3 -m unittest discover -s tests` を実行する（`tests/test_public_log_summary.py` が全ワークフローを確かめる）。

## ワークフロー一覧

| ファイル | スケジュール (UTC) | 叩く先 |
|---|---|---|
| cad-import-sync | `41 0-10 * * 1-5`（平日毎時 JST9-19） | `/api/escoboard/cad-import/sync?apply=true` |
| action-plan-kpi-sync | `23 16 * * *`（JST 01:23） | `/api/actionplan/cron/kpi-sync` |
| action-plan-record-reminders | `27 0 * * 1-5`（平日 JST 09:27） | `/api/actionplan/cron/record-reminders` |
| action-plan-reminders | `33 0 * * 1`（JST 09:33） / `39 0 5 * *`（JST 09:39） | `/api/actionplan/cron/reminders` |
| erp-notifications | `37 23 * * *`（JST 08:37） | `/api/erp/cron/notifications` |
| erp-ai-proposals | `3 22 * * *`（JST 07:03） | `/api/erp/cron/ai-proposals` |
| cashflow-autofill | `13 22 * * *`（JST 07:13） | `/api/cashflow/board/autofill/cron` |
| sales-coach-draft | `13 16 * * *`（JST 01:13） | `/api/sales/coach-draft`（営業コーチの指示の下書きをAIで作り確認者へTeams通知。土日祝・AI切の日はサーバ側でskip。件数のみ出力） |
| sales-plaud-sync | `17,47 23 * * *`・`17,47 0-12 * * *`・`17 13 * * *`（JST 08:17〜22:17 の30分ごと・毎日） | `/api/sales/plaud-sync`（営業の Plaud 録音の要約を各自の Plaud（公式MCP）から取り /sales/recordings の確認待ちへ入れる。トークン7日切れ対策で土日も実行。暗号鍵なし・取込切・実行中はサーバ側で skipped の200。件数のみ出力） |
| erp-sf-sync | `45 20 * * *`（JST 05:45） | `/api/erp/sf-sync` |
| estimate-intake-sync | `7 21 * * *`（JST 06:07） | `/api/estimate/intake/sync` |
| teams-news-sync | `21 13 * * 1-5`（平日 JST 22:21） | `/api/admin/notifications/teams-sync` |
| crm-sync | `31 21 * * *`（JST 06:31） | `/api/crm/sync` |
| crm-alerts | 手動のみ（2026-12-22 に定期実行を停止。後継は sales-alerts） | `/api/crm/alerts/run` |
| nippo-submission-status | `57 12 * * 1-5`（平日 JST 21:57） | `/api/nippo/cron/submission-status` |
| hyoka-reminders | `15 0 * * *`（毎日 JST 09:15） | `/api/hyoka/reminders`（`?dryRun=1` で疎通確認可） |
| access-log-prune | `20 18 * * *`（毎日 JST 03:20） | `/api/admin/usage/prune`（POST・閲覧ログ90日削除） |
| rules-ledger-escalate | `5 23 * * *`（毎日 JST 08:05） | `/api/rules-ledger/cron/escalate` |
| urgent-escalation-remind | `7 * * * *`（毎時07分） | `/api/urgent-escalation/cron/remind` |
| worklist-generate | `17 20 * * *`（JST 05:17） | `/api/worklist/cron/generate`（今日やることの日次生成・冪等） |
| dsc-tentative-hold-expire | `43 21 * * *`（JST 06:43） | `/api/dsc/tentative-holds/expire`（POST・期限切れ仮押さえの自動解除・冪等） |
| feedback-digest | `37 20 * * 0-4`（JST 平日 05:37） | `/api/feedback/digest`（POST・未対応フィードバックのAI判断待ち一覧を社長のTeams個人チャットへ。土日祝はサーバ側でskip） |
| sales-alerts | 平日 8:00 JST（UTC 23:00）の定期実行＋手動（dry_run の既定は true）。起動元は GitHub のこの 1 本で、Azure には置いていない（置く時は `azure-functions/src/functions-off/salesAlerts.js` を戻し、同じ日にここの schedule を外す） | POST `/api/sales/cron/alerts?kind=stage0・stage5・inactivity30`（件数・状態のみ出力） |
| sales-mail-capture | `23 0-11 * * 1-5`（平日毎時 JST 09:23-20:23）＋手動 | GET `/api/sales/mail-capture`（営業担当者の Outlook の受信・送信済みから顧客に紐付くメールを /sales の活動に取込・件数のみ出力。資格情報が未設定の間は skipped の200） |
| erp-order-intake | `4,19,34,49 23 * * 0-4`・`4,19,34,49 0-10 * * 1-5`・`4 11 * * 1-5`（平日 JST 08:04-20:04 の15分ごと）＋手動 | GET `/api/erp/cron/order-intake`（EEN内勤AI: 内勤の受信箱・fax@ の注文メール/FAX を仕分けて受注の下書き(AI提案)を作る。仕入先・客先へは送らない。会社設定 OFF の間は AI を呼ばず skipped の200。件数のみ出力） |
| erp-spot-intake | `7,22,37,52 23 * * 0-4`・`7,22,37,52 0-10 * * 1-5`・`7 11 * * 1-5`（平日 JST 08:07-20:07 の15分ごと）＋手動 | GET `/api/erp/cron/spot-intake`（EEN内勤AI化 ①: 画面で登録した Teams のスポット・サンプル依頼チャネルの新しい投稿と返信を読んで数える。Teams・EEN伝票へは書かない。読み取り設定 OFF の間は Graph を呼ばず skipped の200。AI設定(既定 OFF)が ON なら月の上限の中で項目に分ける。件数のみ出力） |
| sf-archive-import | `19 17 * * *`（JST 02:19）＋手動（dry_run 可） | POST `/api/sf-archive/cron/import`（全種別・partial 検知・error 非出力） |
| genba-intake-retention | `29 18 * * *`（JST 03:29） | GET `/api/genba-intake/cron/retention`（未発注依頼の図面を到着183日で削除・1回200件まで。**2026-12-07 から予行(DRY_RUN=1)へ戻した**（社長承認 Q-126）。本番削除へ戻す時は下の切替手順を参照） |

> エンドポイント・スケジュールの正典は本体 `devlop` の運用方針に従う。
> 変更時は本表とワークフローを同期すること。

**genba-intake-retention の注意**: 削除した図面は元に戻せない。戻し方は `DRY_RUN="1"` に戻すことで、以後の削除が止まるだけ（消えた図面は復元されない）。
削除に失敗した図面が1件でもある（応答の `failed` が 0 より大きい）か、応答が想定外のときは、ワークフローが失敗として終わり Teams「⚙インフラ運用」へ通知される。

### genba-intake-retention：件数確認 → 本番削除への切替手順

前提：このジョブのマージは devlop#1712（入口の追加）が本番反映された後に行うこと（反映前は404で失敗通知が飛ぶ）。

1. 当面は dryRun（件数を数えるだけ・何も消さない）で毎日動く。
2. Actions の実行ログで件数を確認する（手動実行は Actions タブの Run workflow）。
3. 担当者が件数を見て OK を出したら、ワークフローの `DRY_RUN="1"` を `DRY_RUN="0"` に変える1行の PR を作ってマージする。
4. 元に戻す（止める）ときは `"1"` に戻す。

## 死活監視・Graph購読更新（Azure Functions 並走・2026-09-14〜）

`uptime-check.yml` / `renew-subscriptions.yml` は GitHub Actions の schedule 遅延
（アカウント側の事象で自力調整不可・実測は15分設定でも実際2〜4時間間隔）の影響を受けるため、
同じ役割を持つ Azure Functions アプリを [`azure-functions/`](azure-functions/) に用意し**並走**させている
（2026-09-14 社長決定）。旧 GitHub Actions 2本は削除しない（Azure側の安定を見届けてから別途削除）。

詳細は [`azure-functions/README.md`](azure-functions/README.md) を参照。
