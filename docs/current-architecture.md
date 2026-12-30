# Current Architecture

更新日: 2026-07-25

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

### `src/core`

- `command.ts`: `CommandDefinition`、typed match、`CommandContext`
- `dispatcher.ts`: registry順序と `runWhenAlreadyHandled` の適用
- `state.ts`: `BotState` とlegacy dataのnormalize
- `clock.ts`、`random.ts`: 時刻と乱数の差し替え境界

外部I/O libraryをimportしない。

### `src/features`

- `basic`: ping、dice、reaction、count、login bonus、time、help、unknown
- `currency`: 通貨parse、rateの取得と使い回し、換算、message
- `reminder`: 登録、一覧、削除
- `weather`: location、forecast、map、himawari、radarのmessage
- `search`: calculator command、note検索
- `relay-stats`: info、status、ranking
- `access`: passport、push設定、reboot
- `registry.ts`: 27 commandの実行順

commandはconcrete `axios`、`Redis`、`fs`、`child_process`、`Relay` をimportしない。必要なI/Oはfactory引数としてportを受け取る。

### `src/ports`

- `Publisher`: reply、post、reaction
- `RelayClient`: connect、接続状態、publish、subscribe、close
- `RelayPublishError`: client終了、queue満杯／期限切れ、relay拒否のcode、retry可否、元cause
- `MemoryStore`: `BotState` のload/save
- `RelayQuery`: strfry scan/count/metadata
- external service interfaces: weather、currency、search、Redis相当のkey/valueなど

portは利用側の目的に合わせ、外部library固有のresponse型を公開しない。

### `src/adapters`

- `nostr-relay.ts`: Nostr transportの公開façadeとtransport生成
- `relay-connection-supervisor.ts`: 接続状態、backoff、generation管理
- `relay-subscription-registry.ts`: overlap再購読とevent ID dedupe
- `relay-publish-queue.ts`: publishの上限、TTL、retry
- `nostr-publisher.ts`: eventのpublish port実装
- `file-memory-store.ts`: legacy形式の読込、normalize、atomic save
- `strfry.ts`: timeout付き非同期process実行
- `expression-calculator.ts`: tokenize、式parse、任意精度decimal計算
- `redis.ts`: optional service
- `http/*`: external API responseのvalidationとDTO変換。`http/argus-search.ts` はsearch.yabu.me（Argus）のnote検索で、rate limitと拒否理由を `NoteSearchResult` に変換する。`http/image-host.ts` はBlossom serverへの画像upload。`http/jma-weather.ts` は気象庁の予報・天気図・雨雲・ひまわり（dataの読み方は [jma-data.md](./jma-data.md)）、`http/tile-map.ts` は地図tileの合成

外部responseはadapter境界で `unknown` として受け、必要なfieldを検証する。

### `src/runtime`

- `bot.ts`: connect、state load、job／subscription登録、signal wiring
- `subscriptions.ts`: 名前応答とcommand event処理
- `jobs.ts`: ranking、state保存、reminder、healthcheck
- `shutdown.ts`: job停止とdrain、保存、relay／Redis closeを一度だけ行う

cron jobはjob名、timezone、`noOverlap: true` を明示して登録し、非同期処理の完了まで次回実行を重複させない。失敗時はjob名とscheduleを含むlogを出力する。

shutdownは新規jobを停止し、実行中jobを最大10秒drainしてから最終stateを保存し、relayとoptional serviceを閉じる。drainがtimeoutした場合は未完了job名を記録してcleanupを継続する。

各cleanup stepは失敗を分離し、先行stepが失敗しても後続のcloseまで必ず試行する。失敗はstep名と元errorを保持し、全step終了後に単一の `AggregateError` としてcallerへ返す。

## Relay connection lifecycle

`NostrRelayClient` がrelay connectionの単一所有者になる。`nostr-tools` の自動再接続は無効にし、`idle`、`connecting`、`connected`、`backoff`、`closed` の状態遷移をadapterで管理する。

- 初回接続と再接続は指数backoffとfull jitterを使い、成功するまで継続する
- shutdownはbackoff timer、subscription、接続待機、publish待機を終了する
- subscriptionは再接続時に直近60秒を上限として5秒overlapし、event IDをTTL付きでdedupeする
- 切断中publishはmemory上の上限100件、TTL 60秒のqueueで保持する
- transport errorとtimeoutだけ同じ署名済みeventをretryし、relayの明示的な拒否はcallerへ返す
- publishの一時障害は接続状態、OS／network error code、message fallbackの順に分類する
- active transportの一時障害は該当generationだけを終了し、backoff後の新connectionからqueueを再送する
- healthcheckはrelayが`connected`の場合だけ成功pingを送信する

subscriptionのEOSEは再接続ごとに発生し得るため、利用者向けの「準備完了」投稿はruntime側で初回の一度だけに制限する。

reminder配信はreminder単位で成功／失敗を記録し、成功分だけstateから除去して即時保存する。失敗分はstateへ残し、次回jobでretryする。

## State ownership

`BotState` はruntimeが所有し、command contextへ対象の `SystemState` と `UserState` を渡す。永続化形式に存在する特殊key `"_"` は `FileMemoryStore` の外へ漏らさない。schema versionがないlegacy dataはversion 0として読み込み、現行version 1へnormalizeする。未来versionはdata破損を避けるため起動時に拒否する。

```text
BotState
  system: SystemState
  users: Map<pubkey, UserState>
```

command処理後は同じ `UserState` をusers mapへ戻す。cron jobは `SystemState` のreminderを、換算commandはcurrency（聞かれたときに取得し10分間使い回す）を更新する。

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
