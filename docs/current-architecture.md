# Current Architecture

更新日: 2026-12-31

## 概要

Botはcomposition root、runtime、feature、port、adapter、coreに分かれている。依存方向は内側のinterfaceへ向け、feature logicからtransportやstorageの実装詳細を参照しない。

```text
src/app.ts
  |
  +-- config/environment.ts
  +-- adapters/*
  +-- features/registry.ts
  `-- runtime/bot.ts
         |
         +-- runtime/subscriptions.ts
         +-- runtime/jobs.ts
         `-- runtime/shutdown.ts

features/* -> core/* + ports/* + data/*
adapters/* -> ports/* + external libraries
```

## Module境界

### `src/app.ts`

- environmentを検証する
- private key、HTTP client、relay、storageなどのconcrete adapterを構築する
- command registryを構築する
- `startBot` を呼ぶ

importしただけではBotの起動、network接続、file writeを行わない。

### `src/forget-after-restore.ts`

バックアップから戻したあと、botを起動する前に運用者が動かすcommand。設定とadapterを組み立て、`runtime/forgotten-accounts.ts` に渡し、数だけを書く。

### `src/core`

- `command.ts`: `CommandDefinition`、typed match、`CommandContext`
- `dispatcher.ts`: registry順序と `runWhenAlreadyHandled` の適用
- `state.ts`: `BotState` とlegacy dataのnormalize
- `note-text.ts`: 全角と半角、呼びかけの除去、秘密鍵の見分け
- `plain-text.ts`: 人が書いた短い文から、link・引用・hashtag・見えない文字を除くか、働かない形に変える
- `personal-data.ts`: 利用者ごとの記録を、数えたり消したりするための形と、1人分を消す `forgetPerson`。`わたしを忘れて` と復元したあとの消し直しの両方が使う
- `clock.ts`、`random.ts`: 時刻と乱数の差し替え境界
- `safe-error.ts`: logとSentryに残してよいerrorの項目だけを取り出す

外部I/O libraryをimportしない。

### `src/features`

- `basic`: ping、dice、reaction、count、login bonus、time、help、unknown
- `currency`: 通貨parse、rateの取得と使い回し、換算、message
- `reminder`: 登録、一覧、削除。答える前に保存し、1人20件・全体2000件・文は200文字まで受け付ける。`japanese-time.ts` が日本語の日時を読み（文の形を読む部分と、今の時刻から日時にする部分に分ける）、読めなければ `time.ts` がchronoで英語を読む。`repeat.ts` はくり返しの日時、`deadline.ts` は「明日18時まで」を読む
- `entries`: todoとメモ。`request.ts` が書き方を読み、`commands.ts` が答える前に保存する
- `choice`: 選んで、順番
- `nostr-id`: NostrのIDに書いてあることの読み取り。リレーには接続しない
- `calendar`: 次の祝日、祝日までの日数
- `personal-data`: わたしのデータ、わたしを忘れて。頼んだ人の名簿に書き、stateの記録を消して保存してから、Redisの記録を消し、消し終えたことも名簿に書く
- `weather`: location、forecast、map、himawari、radarのmessage
- `search`: calculator command、note検索
- `relay-stats`: info、status（結果を10分間共有）、ranking、載せる名前
- `access`: passport、push設定、reboot
- `registry.ts`: 35 commandの実行順と、`PersonalDataSource` の一覧

commandはconcrete `axios`、`Redis`、`fs`、`child_process`、`Relay` をimportしない。必要なI/Oはfactory引数としてportを受け取る。

### `src/ports`

- `Publisher`: reply、post、reaction
- `RelayClient`: connect、接続状態、publish、subscribe、close
- `RelayPublishError`: client終了、queue満杯／期限切れ、relay拒否のcode、retry可否、元cause
- `MemoryStore`: `BotState` のload/save
- `RelayQuery`: strfry scan/count/metadata
- `ForgottenList`: `わたしを忘れて` と頼んだ人の名簿
- external service interfaces: weather、currency、search、Redis相当のkey/valueなど

portは利用側の目的に合わせ、外部library固有のresponse型を公開しない。

### `src/adapters`

- `nostr-relay.ts`: Nostr transportの公開façadeとtransport生成
- `relay-connection-supervisor.ts`: 接続状態、backoff、generation管理
- `relay-subscription-registry.ts`: overlap再購読とevent ID dedupe
- `relay-publish-queue.ts`: publishの上限、TTL、retry、優先するeventの順番
- `nostr-publisher.ts`: eventのpublish port実装
- `sqlite-memory-store.ts`: `BotState` の保存先。記録のない利用者は保存しない
- `forgotten-list-file.ts`: 頼んだ人の名簿。公開鍵のHMACと、頼んだ時刻、消し終えた時刻を、足すだけのファイルに書き、diskに届いてから戻る
- `file-memory-store.ts`: 旧JSON形式の読込とnormalize（初回起動時の取込元）
- `task-queue.ts`: 同時実行数と待ち行列の長さに上限のある実行係。strfry、計算、地図画像の作成で使う
- `strfry.ts`: timeout付き非同期process実行。同時に4つまで動かし、定時のrankingを先にする
- `expression-calculator.ts`: tokenize、式parse、任意精度decimal計算。`worker-calculator.ts` が別threadで動かし、1秒で打ち切る
- `redis.ts`: optional service。つながらないときは3秒以内に失敗させる
- `error-reporter.ts`: 記録したerrorをSentryへ送る。要求の中身とURLのpathは送らない
- `http/*`: external API responseのvalidationとDTO変換。`http/argus-search.ts` はsearch.yabu.me（Argus）のnote検索で、rate limitと拒否理由を `NoteSearchResult` に変換する。`http/image-host.ts` はBlossom serverへの画像upload。`http/jma-weather.ts` は気象庁の予報・天気図・雨雲・ひまわり（dataの読み方は [jma-data.md](./jma-data.md)）、`http/tile-map.ts` は地図tileの合成。`http/holidays.ts` は内閣府の祝日一覧（Shift_JISのcsv）で、取得できなければ `src/data/holidays.ts` の控えを使う

外部responseはadapter境界で `unknown` として受け、必要なfieldを検証する。

### `src/runtime`

- `bot.ts`: connect、state load、job／subscription登録、signal wiring
- `subscriptions.ts`: 名前応答とcommand eventの処理
- `deliveries.ts`: 時刻が来たreminder、くり返し、todoを、送る文と送ったあとの処理にまとめる
- `reminder-deletions.ts`: 元のnoteの削除（kind 5）によるreminder、くり返し、todo、メモの取り除きと、削除の履歴の読み直し
- `forgotten-accounts.ts`: 戻したバックアップのstateとRedisから、頼んだ人の記録をもう一度消す。コピーの時刻と頼みの時刻を比べる
- `handled-events.ts`: 受け付ける日時の範囲と、答え終えた先の日時のeventの記録
- `jobs.ts`: ranking、state保存、reminder、healthcheck
- `shutdown.ts`: job停止とdrain、保存、relay／Redis closeを一度だけ行う

cron jobはjob名、timezone、`noOverlap: true` を明示して登録し、非同期処理の完了まで次回実行を重複させない。失敗時はjob名とscheduleを含むlogを出力する。

shutdownは新規jobを停止し、実行中のevent handlerとjobを共通の期限で最大5秒待ってから最終stateを保存し、relayとoptional serviceを閉じる。drainがtimeoutした場合は未完了job名を記録してcleanupを継続する。

各cleanup stepは失敗を分離し、先行stepが失敗しても後続のcloseまで必ず試行する。失敗はstep名と元errorを保持し、全step終了後に単一の `AggregateError` としてcallerへ返す。

## Relay connection lifecycle

`NostrRelayClient` がrelay connectionの単一所有者になる。`nostr-tools` の自動再接続は無効にし、`idle`、`connecting`、`connected`、`backoff`、`closed` の状態遷移をadapterで管理する。

- 初回接続と再接続は指数backoffとfull jitterを使い、成功するまで継続する
- shutdownはbackoff timer、subscription、接続待機、publish待機を終了する
- subscriptionは再接続時に直近60秒を上限として5秒overlapし（削除の履歴を除く）、event IDをTTL付きでdedupeする
- 切断中publishはmemory上の上限100件、TTL 60秒のqueueで保持する。リマインダとrankingは先に送り、上限も別に100件数える
- transport errorとtimeoutだけ同じ署名済みeventをretryし、relayの明示的な拒否はcallerへ返す
- 接続は生きていて1つのeventにだけ応答がないときは、そのeventを後ろへ回し、3回であきらめる。続けて2つのeventに応答がなければつなぎ直す
- publishの一時障害は接続状態、OS／network error code、message fallbackの順に分類する
- active transportの一時障害は該当generationだけを終了し、backoff後の新connectionからqueueを再送する
- healthcheckはrelayが`connected`の場合だけ成功pingを送信する

subscriptionのEOSEは再接続ごとに発生し得るため、利用者向けの「準備完了」投稿はruntime側で初回の一度だけに制限する。

くり返しは送り終えると今より後の次の日時に進み、todoはお知らせ済みの印をつけて残る。reminder配信はreminder単位で成功／失敗を記録し、成功分だけstateから除去して即時保存する。失敗分はstateへ残し、次回jobでretryする。50件ずつ送り、まだ試していないものを先にする。relayが断ったものと、起動してから1日送れなかったものは取り除く。元のnoteを本人が削除したreminderも取り除く。接続するたびに、そのとき残っているreminderについて削除の履歴を期間を限らずに読み、読み終える（EOSE）まで配信を待つ。読み終えた購読は次の接続まで開いておく。relayが応答しないときは接続から30秒で配信を始める。配信の途中で切断し、publishのqueueに残っていたreminderは、この確認を待たずに再接続後すぐ送る。

## State ownership

`BotState` はruntimeが所有し、command contextへ対象の `SystemState` と `UserState` を渡す。永続化形式に存在する特殊key `"_"` は旧JSONの読込の外へ漏らさない。schema versionがないlegacy dataはversion 0として読み込み、現行version 1へnormalizeする。未来versionはdata破損を避けるため起動時に拒否する。

```text
BotState
  system: SystemState
  users: Map<pubkey, UserState>
```

command処理の前に `UserState` をusers mapへ入れ、続けて来たeventでも同じものを使う。答え終えた先の日時のeventは `meta` tableにJSONで保存し、日時が先のものは答える前に保存する。schema versionは変わらない。くり返しのreminderがある人の、最後に話しかけた時刻は `UserState` に残す。cron jobは `SystemState` のreminder、くり返し、todoを、換算commandはcurrency（聞かれたときに取得し10分間使い回す）を更新する。

botがstateを保存するたびに、時刻を `meta` tableの `saved_at` に残す。`わたしを忘れて` は、名簿に書いてから保存するまで途中で待たないので、`saved_at` が頼みより新しいコピーでは、もう消し終えている（保存に失敗したときは元に戻し、消えていないと答える）。Redisは保存のあとに消すので、名簿に別に書く、消し終えた時刻と比べる。

## Command dispatch

`defineCommand` はfeature固有のtyped match結果をclosureへ閉じ、registryから型消去された安全な `CommandDefinition` を返す。

dispatcherは次の順で処理する。

1. registry順に `match(content)` を評価
2. 未matchなら次へ進む
3. 既に処理済みで `runWhenAlreadyHandled` がfalseならskip
4. handlerの `handled`／`skipped` で現在のoutcomeを更新
5. 最終outcomeが `skipped` の場合だけunknown handlerを実行

このoutcome更新は旧 `wFlag` の挙動を維持するため、後続commandの `skipped` で上書きされる。

## Test strategy

- core／feature: fake clock、random、portでpure logicとmessageを検証
- adapter: calculatorの演算・構文・上限、外部serviceのsuccess、empty、invalid response、process／HTTP errorを検証
- runtime: fake relay、publisher、memory storeでfilter、job、healthcheck、shutdownを検証
- relay adapter: fake transportで初回接続失敗、再接続、overlap再購読、dedupe、publish queue、TTL、shutdownを検証
- relay WebSocket integration: test process内で`127.0.0.1`のephemeral portに一時NIP-01 relayを起動し、再購読、ACK前切断、backoff中shutdownを検証する。外部relay URLと本番秘密鍵は使用しない
- integration: 実relay、Redis、検索service、strfry、外部HTTP APIはopt-inで実施

通常の品質ゲートは `pnpm run check` とする。
