# コード可読性・メンテナンス性向上リファクタリング計画

作成日: 2026-07-25

## 1. 目的

現在の Bot の外部挙動を維持しながら、次の状態へ段階的に移行する。

- `src/app.ts` に集中している責務を、役割と機能ごとの module に分離する
- command の検出・実行規則と依存関係を型で表現する
- 外部 I/O と domain logic を分離し、network や実プロセスなしで test できるようにする
- environment variable、永続化 data、外部 API response の境界を明示する
- `format`、`lint`、`typecheck`、`test`、`build` を信頼できる品質ゲートにする
- 新しい command や定期 job を、既存の巨大な entrypoint を編集せず追加できる構造にする

この計画の初期 phase は挙動維持を優先する。調査中に見つかった不具合や性能問題は、characterization test で現行挙動を可視化してから、別 commit で修正する。

## 2. 現状

### 2.1 規模と責務集中

- TypeScript は合計 2,666 行で、そのうち `src/app.ts` が 2,434 行を占める
- `src/app.ts` は以下をすべて担当している
  - environment 読み込み後の client 初期化
  - Nostr event の生成、署名、publish
  - relay subscription と command dispatch
  - 27 個の command 定義と handler
  - Redis、Meilisearch、strfry、複数 HTTP API へのアクセス
  - `memory.json` の同期 read/write
  - 5 種類の cron schedule
  - signal handling と process 終了
- command handler は共通の4引数を受け取るが、多くの handler では未使用引数が生じている
- module import 時に private key 変換、Redis client 生成、Sentry 初期化が行われ、logic の単体 import が難しい

### 2.2 型と依存関係

- application 固有の型が `src/@types/global.d.ts` の ambient type として暗黙に参照される
- command registry が `any[]` の tuple であり、要素の意味と handler signature が型で保証されない
- 外部 API response と Nostr tag の一部に計 12 箇所の explicit `any` がある
- `MemoryData` の deserialize 後に schema 検証がなく、空 object への type assertion で欠損値を補っている
- concrete client と mutable global state が handler から直接参照され、test double への差し替えができない
- Meilisearch の host と credential 相当値が source に直接記述されている

### 2.3 重複と読みづらさ

- command 判定時と各 handler 内で同じ regular expression を再評価している
- 通貨換算、期間別 event count、reply 生成・publish に重複がある
- 天気予報取得は geocoding、地域 code 解決、JMA API 呼び出し、整形を1関数で行っている
- command の表示名、pattern、help text、実行順序が別々の場所にあり、追加時の修正漏れが起きやすい
- 長い空 JSDoc が多く、型定義と重複する一方、command 実行規則など重要な理由は文書化されていない
- `src/lib/const.ts` に weather code data と reaction data が同居している

### 2.4 品質ゲートの baseline

2026-07-25 時点の確認結果:

- `tsc -p tsconfig.json --noEmit`: 成功
- `eslint --ext .ts src`: 86 errors
  - explicit `any`: 12
  - Prettier 差分: 72
  - 不要な escape: 2
- test file と `test` script: なし
- `.prettier.json` は Prettier が認識する設定名ではなく、実際の check は default 設定で動作している
- `start` script は `dist/app.js` を直接実行するが、生成物には shebang と実行権限がない
- README は概要1行のみで、開発手順、構成、command 追加手順、必要な外部 service が記載されていない

## 3. リファクタリング中に固定する挙動

次の項目は、先に characterization test を置き、意図的な仕様変更なしに変えない。

1. command registry の順序と複数 match 時の実行規則
   - `dice 2d6` が `REGEX_DICE_MULTI` と `REGEX_DICE_SINGLE` の両方に match するなど、現在の `wFlag` と boolean flag の組み合わせを test case にする
2. kind `1` と kind `42` の reply tag、thread root、`created_at` の組み立て
3. 返信安全判定の event age、pubkey ごとの cooldown、判定時に時刻を記録するタイミング
4. relay filter、subscription 開始時刻、Bot 自身の event を除外する条件
5. command message、alias、help の表示内容
6. `memory.json` の `[key, value][]` 形式と既存 field が欠損した data の読み込み
7. cron expression、日次集計範囲、timezone 前提
8. reminder の登録、一覧、削除、送信後の除去
9. Redis key、Meilisearch index、strfry filter
10. signal 受信時と定期保存時の永続化タイミング

実 network、relay、Redis、strfry を使う test は通常の unit test に含めず、adapter の smoke test として分離する。

## 4. 目標構造

最終的な directory は、次を基準にする。移行途中で必要以上に細分化せず、責務が確認できた単位で追加する。

```text
src/
  app.ts                         # config と adapter を組み立てて startBot を呼ぶだけ
  config/
    environment.ts              # environment の読み込み・検証・型付け
  core/
    command.ts                  # CommandDefinition、CommandContext、CommandOutcome
    dispatcher.ts               # 順序付き match と実行規則
    state.ts                    # BotState、SystemState、UserState、default factory
    clock.ts                    # 時刻を差し替えるための最小 interface
  nostr/
    event-factory.ts            # event/tag の純粋な組み立てと署名
    reply-safety.ts             # cooldown 判定
  features/
    basic/                      # ping、dice、reaction、count、login bonus、time、help
    currency/                   # rate と換算
    reminder/                   # parse、state 更新、通知
    weather/                    # location、forecast、map、himawari、radar
    search/                     # Meilisearch 検索
    relay-stats/                # info、status、ranking
    access/                     # passport、push setting、reboot
  ports/
    publisher.ts
    memory-store.ts
    calculator.ts
    relay-query.ts
    external-services.ts
  adapters/
    nostr-relay.ts
    file-memory-store.ts
    strfry.ts
    expression-calculator.ts
    redis.ts
    meilisearch.ts
    http/
      geocoding.ts
      jma-weather.ts
      currency-rates.ts
      image-host.ts
  runtime/
    bot.ts                       # lifecycle の入口
    subscriptions.ts            # relay event 受付
    jobs.ts                      # cron job 登録
    shutdown.ts                  # idempotent な終了処理
  data/
    weather-codes.ts
    reactions.ts
```

依存方向は次の通りとする。

```text
app -> runtime / features / adapters
runtime -> core / ports / features
features -> core / ports / data
adapters -> ports / core types
core -> 外部 I/O に依存しない
```

`features` から `axios`、`Redis`、`MeiliSearch`、`child_process`、`fs`、concrete `Relay` を直接 import しない。DI container library は導入せず、constructor または plain object による明示的な引数渡しを使う。

### Command API

現在の意味不明瞭な tuple と boolean を、名前付きの型へ置き換える。

```ts
interface CommandDefinition<TMatch = unknown> {
  name: string
  match(content: string): TMatch | null
  runWhenAlreadyHandled: boolean
  handle(context: CommandContext, match: TMatch): Promise<CommandOutcome>
}

type CommandOutcome = 'handled' | 'skipped'
```

- `match` は parse 済み引数を返し、handler 内で同じ regular expression を再評価しない
- `runWhenAlreadyHandled` は現在の boolean flag の意味を明示する
- `CommandContext` は event、必要な state、reply API、feature port、`Clock`、random source を持つ
- command は原則として concrete client ではなく、目的を表す port を呼ぶ
- command registry から help entry を生成できる metadata を持たせ、pattern と help の乖離を防ぐ

## 5. 実施 phase

各 phase は単一目的の小さな commit に分ける。ファイル移動と挙動変更を同じ commit に混在させない。

### Phase 0: 開発基盤を信頼できる状態にする

目的: 以降の差分を機械的に検証できるようにする。

作業:

1. Prettier 設定を認識される名前へ変更し、ESLint と同じ規則を参照させる
2. static data の全面整形は logic 変更と分離した mechanical commit にする
3. ESLint の global を browser ではなく Node.js に合わせる
4. script を整理する
   - `format`
   - `format:check`
   - `lint`
   - `typecheck`
   - `test`
   - `build`
   - 上記をまとめる `check`
5. `start` を `node dist/app.js` に直し、build 後の起動方法を明示する
6. 既存の `tsx` と Node.js の `node:test` を使った test harness を追加し、不要な test framework dependency は増やさない
7. test file を `tsconfig` から一律除外せず、production build 用と test typecheck 用の対象を明確に分ける
8. GitHub Actions で Node.js 24、lockfile 固定 install、`check` を実行する

完了条件:

- formatter の設定元が一意である
- lint error が0件になるか、後続 phase で解消する項目だけが理由付きで一時的に明示される
- 空の test suite ではなく、最低1件の smoke test が実行される
- `typecheck`、`test`、`build` が local と CI で同じ script から実行できる

### Phase 1: Characterization test と純粋な core を作る

目的: 壊れやすい現行挙動を固定し、後続の移動を安全にする。

作業:

1. `currUnixtime` を `Clock` 経由にし、固定時刻で test 可能にする
2. `composeReplyPost`、`composePost`、`composeReaction` を `nostr/event-factory.ts` へ移す
3. `isSafeToReply` を state を明示的に受け取る module へ移す
4. command registry の現行順序と重複 match を table-driven test にする
5. `btc2sat`、`sat2btc`、`checkBool`、dice、ranking 集計などの純粋 logic を抽出して test する
6. `process.exit`、random、現在時刻を直接呼ぶ箇所に最小 interface を置く

必須 test:

- kind `1`、kind `42`、root tag あり／なしの event 生成
- 古い event、cooldown 内、cooldown 後、pubkey 違いの返信安全判定
- `dice 2d6`、単一 command、複数 keyword、help の dispatch 順序
- `checkBool` の全 alias と不正値
- ranking の件数順、上位20件、および現行の入力 array mutation を可視化する test。非破壊化は Phase 6 で行う

完了条件:

- core module の test が network と process global に依存せず通る
- event 生成と command dispatch の挙動差分が snapshot または明示 assertion で検出される

### Phase 2: State、config、application context を明示する

目的: ambient type、module-scope singleton、unchecked assertion を除去する。

作業:

1. `global.d.ts` の型を `core/state.ts` の `export` された型へ移す
2. `BotState` を `{ system, users }` として表現し、`"_"` key と union value の判定を file adapter 内へ閉じる
3. `createDefaultSystemState` と `createDefaultUserState` を追加する
4. legacy data の欠損 field を補完する normalize function を設ける。schema version の追加は既存形式を読み込める migration path と同時に行う
5. 現在の serialize 形式を維持する compatibility test を追加する
6. environment を `loadConfig(env)` で読み込み、必須値、URL、hex、optional service を起動時に検証する
7. Meilisearch の host、API key、index を environment へ移し、`sample.env` を更新する
8. Sentry、Redis、Meilisearch、private key の初期化を `app.ts` の composition root に限定する
9. source にある credential 相当値が有効な場合は、source から除去するだけでなく運用側で rotate する

完了条件:

- application 固有の ambient type がない
- 不正 config は利用箇所の深部ではなく起動時に、値を漏らさない error で失敗する
- module を import しても Bot 起動、network 接続、file write が発生しない
- 既存 `memory.json` fixture を新実装で round-trip できる

### Phase 3: 外部 I/O adapter を分離する

目的: handler から transport、process、storage の詳細を隠す。

作業:

1. Nostr publish と event 作成を `Publisher` と event factory に分ける
2. `fs` 操作を `FileMemoryStore` に移し、read、normalize、save を集約する
3. strfry の scan、count、metadata 取得を typed `RelayQuery` port にまとめる
4. calculatorを `Calculator` port に分離し、内部の式parserへ差し替え可能にする
5. geocoding、JMA、CoinGecko、image host、Meilisearch、Redis を adapter ごとに分離する
6. 外部 response は adapter 境界で必要最小限の DTO と runtime guard に変換し、feature 内へ `any` を持ち込まない
7. 既存の timeout、HTTP error、child process exit code を adapter 境界の typed error に正規化し、log と利用者向け message を分離する

初回移行では、同期 strfry 呼び出し、保存形式、利用者向け error message などの挙動を変えない。新しい timeout、非同期化、atomic write、retry は adapter test が整った後の hardening commit とする。

完了条件:

- `features` と `core` に `axios`、`fs`、`child_process`、concrete DB/search client の import がない
- adapter ごとに success、empty response、invalid response、timeout/error の test がある
- explicit `any` が `src` からなくなる

### Phase 4: Command を feature 単位で移行する

目的: `src/app.ts` から command の詳細を除去し、変更範囲を feature 内へ閉じる。

移行順:

1. low-risk: ping、dice、reaction、count、unixtime、blocktime、help
2. stateful: login bonus、currency、reminder
3. external API heavy: location、weather、search
4. relay data heavy: info、status、ranking
5. privileged/infrastructure: passport、push setting、reboot
6. unknown command と cooldown

各 group で行うこと:

- parse、use case、message formatting を分ける
- handler は `CommandContext` と typed match result だけを受け取る
- reply の組み立てと publish の定型処理を context API に寄せる
- command metadata に name、matcher、重複実行方針、help entry をまとめる
- 現行 message と state mutation を characterization test で比較する
- 移行が完了した group の旧コードを同じ commit で削除する

完了条件:

- registry に `any` tuple と位置依存の magic value がない
- command の追加手順が「feature handler と registry entry と test の追加」に限定される
- help と registry の対応を test できる
- `src/app.ts` に command implementation が残らない

### Phase 5: Subscription、cron、lifecycle を分離する

目的: Bot の起動・終了と定期処理を読みやすくし、個別に test できるようにする。

作業:

1. 名前への自動応答 subscription と command subscription を別 function にする
2. relay filter を定数化し、開始時刻を `Clock` から注入する
3. 日次 ranking、定期保存、通貨更新、reminder 配信、healthcheck を独立した job にする
4. `registerJobs` は schedule handle の disposer を返す
5. signal handling を idempotent な `shutdown` にまとめ、保存と relay/Redis close の順序を定義する
6. `process.exit` は runtime 境界だけで呼び、feature からは終了要求を返す
7. job test は fake clock、fake publisher、in-memory store を使用する

完了条件:

- cron callback 本体に長い business logic がない
- 起動途中の失敗と signal 受信時に同じ cleanup path が使われる
- schedule、filter、集計期間を unit test で確認できる
- `src/app.ts` は config load、adapter 構築、`startBot` 呼び出し、top-level error handling のみになる

### Phase 6: 重複除去、hardening、文書化

目的: 新しい境界を利用して、挙動変更をレビュー可能な単位で行う。

候補:

1. 日・週・月・全期間の strfry count 重複を query builder にまとめる
2. 通貨換算を共通の rate model と formatter にまとめる
3. weather 地域 code 解決と forecast 整形を小さな pure function に分ける
4. strfry の同期呼び出しを timeout 付き非同期 API にする
5. memory 保存を temporary file + rename による atomic write にする
6. publish error を握りつぶさず、retry 可否と command 成否を区別する
7. 外部 HTTP request に一貫した timeout と error normalization を付ける
8. `generateRanking` などの入力 mutation を除去する
9. 空 JSDoc を削除し、公開 interface と非自明な判断理由だけを文書化する
10. README に setup、environment、外部 service、開発 command、architecture、command 追加手順を記載する
11. stale な VS Code launch target を実際の entrypoint に更新する

hardening は1項目ずつ、失敗を再現する testを先に追加してから修正する。

## 6. Phase ごとの検証

通常の commit 前検証:

```sh
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run build
```

boundary を変更した phase では追加で次を実施する。

- build 済み entrypoint の短時間 smoke test
- fake relay による subscription filter と publish event の検証
- legacy memory fixture の load/save compatibility test
- command registry の全 entry を列挙する table-driven test
- `sample.env` と config schema の key 一致 test

実 service を必要とする検証は opt-in integration script とし、通常の unit test から分離する。

- relay 接続・publish
- Redis read/write
- Meilisearch query
- strfry scan/count
- JMA、geocoding、CoinGecko、image host

## 7. 全体完了条件

- `src/app.ts` は composition root に限定され、command、cron、HTTP、永続化の実装を含まない
- command registry、state、external response に explicit `any` がない
- application 固有の型が module import で明示される
- command の順序、重複 match、alias、help の整合性が test で保護される
- event tag、relay filter、cron、legacy memory 互換が test で保護される
- feature logic が実 network、file、process なしで test できる
- concrete I/O dependency は `adapters` と composition root に閉じている
- formatter、lint、typecheck、test、build がすべて成功する
- README だけで local 開発と新規 command 追加の流れを再現できる

## 8. 別 commit で扱う既知の注意点

以下は調査中に見つかったが、構造移行へ混ぜず、test で現行挙動を確認してから修正する。

- readiness message の duration は秒同士の差をさらに `1000` で割っている
- publish failure が catch され、caller から成功と区別できない
- 一部 HTTP error handler は `error.response` がない場合に二次 error を起こし得る
- strfry の同期呼び出しが event loop を block する
- metadata と memory data の `JSON.parse` failure が局所的に扱われていない
- `checkBool` の不正値で利用者向け reply なしに command 処理が終了する
- `generateRanking` が引数の array を `splice` で変更する
- `exit` と signal handler で memory 保存が重複し得る
- external API response の配列 index と field 存在を前提にした箇所がある

これらは「refactor に伴うついで修正」にはせず、再現 test、修正、検証を単一目的 commit に閉じる。

## 9. 実施結果

2026-07-25 に Phase 0〜6 を実施し、全体完了条件を満たした。

- `src/app.ts` を 103 行の composition root に縮小し、module import だけでは Bot が起動しない構造にした
- 27 command を typed registry と feature module に分割し、順序、alias、重複 match、help、代表的な応答を test で固定した
- state schema、legacy migration、config validation、port、adapter、runtime lifecycle を明示した
- event tag、relay filter、cron schedule、legacy memory 互換、起動失敗・signal 時の cleanup を test で保護した
- concrete I/O を adapter と composition root に閉じ、architecture test で依存境界を検査した
- 既知の注意点をそれぞれ局所化・修正し、回帰 test を追加した
- 実 service の確認用に、書き込みを行わない opt-in の `scripts/integration-smoke.ts` を追加した
- README と architecture 文書に setup、environment、開発 command、command 追加手順を記載した

最終検証では `pnpm run check` が成功し、formatter、lint、typecheck、74 test、build がすべて通過した。さらに build 済み `dist/app.js` の構文確認と副作用なし import、未解決 path alias がないこと、`git diff --check` を確認した。
