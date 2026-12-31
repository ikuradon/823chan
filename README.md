# やぶみちゃん

Nostr relay上で応答、天気、リマインダ、祝日、通貨換算、relay統計などを提供するBotです。

## 必要環境

- Node.js 24以降
- pnpm 9.14.4
- strfry executableと参照対象のrelay database

機能に応じて次のserviceも必要です。

- Redis: passport、push通知設定
- [search.yabu.me](https://search.yabu.me/)（Argus）: note検索
- [Blossom](https://github.com/hzrd149/blossom) server（既定は `https://yabu.me`）: ひまわり・雨雲画像
- Sentry: error収集

## Setup

```sh
corepack enable
pnpm install --frozen-lockfile
cp sample.env .env
```

`.env` の `PRIVATE_KEY_HEX` には64桁のhex秘密鍵を設定してください。source codeへ秘密鍵やAPI keyを記載しないでください。

主なenvironment variable:

| Key                   | 用途                   | 必須条件                                                  |
| --------------------- | ---------------------- | --------------------------------------------------------- |
| `PRIVATE_KEY_HEX`     | BotのNostr秘密鍵       | 常に必須                                                  |
| `RELAY_URL`           | 接続先relay            | 未指定時は `wss://yabu.me`                                |
| `ADMIN_HEX`           | rebootを許可する公開鍵 | rebootを使う場合                                          |
| `STATE_DB_FILE`       | state保存先（SQLite）  | 未指定時は `./memory.sqlite`                              |
| `MEMORY_FILE`         | 旧JSON state（取込元） | 未指定時は `./memory.json`                                |
| `FORGOTTEN_LIST_FILE` | 忘れた人の名簿         | 未指定時は `STATE_DB_FILE` と同じ場所の `forgotten.jsonl` |
| `FORGOTTEN_LIST_KEY`  | 名簿に使う64桁のhex    | バックアップをとる場合                                    |
| `BACKUP_KEPT_DAYS`    | バックアップを残す日数 | バックアップをとる場合                                    |
| `STRFRY_EXEC_PATH`    | strfry executable      | relay統計を使う場合                                       |
| `REDIS_URL`           | Redis接続先            | passport／push設定を使う場合                              |
| `SEARCH_API_URL`      | note検索のservice      | 未指定時は `https://search.yabu.me`                       |
| `BLOSSOM_SERVER_URL`  | 画像を置くserver       | 未指定時は `https://yabu.me`                              |
| `HEALTHCHECK_URL`     | 定期healthcheck先      | 任意                                                      |
| `SENTRY_URL`          | Sentry DSN             | 任意                                                      |
| `TZ`                  | timezoneとcron基準     | 未指定時は `Asia/Tokyo`                                   |

全項目は [sample.env](./sample.env) を参照してください。

note検索（`search` command）は `SEARCH_API_URL` の `POST /api/search` に `kind:1 (<キーワード>)` を送ります。公開serviceなのでAPI keyは要りません。空白で区切った語はANDで探し（以前のMeilisearchのようなphrase一致ではありません）、`OR` や `-語` も使えます。
以前のMeilisearch用の `MEILISEARCH_HOST`／`MEILISEARCH_API_KEY`／`MEILISEARCH_INDEX` は使われません。`.env` に残っていると起動時に `[config] ... は使われなくなりました` と出るので、削除してください。
検索serviceのrate limitは送信元IPごとなので、botは同時に2件、1分に10件までしか送らず、429を受けたら `Retry-After` の間は問い合わせません。よく使われる語だけの検索（422 `query_too_expensive`）、429、接続できない場合は、それぞれ理由を返信します。
ひまわり・雨雲画像は `BLOSSOM_SERVER_URL` へBlossom（BUD-02 `PUT /upload`）で送ります。認可tokenは `PRIVATE_KEY_HEX` の鍵で署名するので、serverがbotの公開鍵からのuploadを受け付ける必要があります。
以前のChevereto用の `CHEVERETO_BASE_URL`／`CHEVERETO_API_KEY`／`CHEVERETO_ALBUM_ID` も使われません。残っていると同じように起動時に知らせるので、削除してください。
`STATE_DB_FILE` と `MEMORY_FILE` は空（空白のみを含む）にすると既定値を使います。値は前後の空白も含めて書いたとおりのpathとして扱います。`STATE_DB_FILE` に `:memory:` や `file:` URIは指定できません（再起動でstateが消えるため）。

### stateの保存とJSONからの移行

stateは `STATE_DB_FILE` のSQLite（Node標準の `node:sqlite`）に保存します。
起動時にSQLiteが未初期化で `MEMORY_FILE` が存在すれば、その内容を一度だけ取り込みます。
元のJSONファイルは変更・削除しません。取込元と日時はSQLiteの `meta` tableに記録されます。
取り込み後にJSONを更新しても再取り込みはされません。やり直す場合はbotを停止し、
`STATE_DB_FILE` に指定したfile（既定は `memory.sqlite`）と、同じ名前に `-wal`／`-shm` の付いたfileを削除してから起動してください。
旧JSONが読めない（権限がない、directoryであるなど）ときは、空のstateで移行済みにせず起動を止めます。

バックアップも `STATE_DB_FILE` に指定したfileが対象です（以下は既定の `memory.sqlite` の例）。

- 稼働中: `sqlite3 memory.sqlite ".backup backup.sqlite"` のようにSQLiteのbackup APIを使う。
- 停止後: 本体（`memory.sqlite`）だけのコピーで足りるのは、botが正常に終了して接続を閉じ、`-wal` の内容が本体へ反映された場合に限ります。
  強制終了（SIGKILLなど）のあとは `-wal`／`-shm` が残っているので、同じ名前の3つのfileをまとめてコピーするか、backup APIを使ってください。

WAL modeのため、稼働中に本体だけをコピーすると `-wal` にある最新の変更が欠けます。

### 復元したあと

バックアップから戻すと、そのあとに `わたしを忘れて はい` で消した記録も戻ります。botを起動する前に、次の順で消し直してください。

1. botと定期のバックアップを止めたまま、`STATE_DB_FILE` を戻す。前のfileの `-wal`／`-shm` が残っていれば、混ざらないように先に別の場所へ移す。Redisも失ったなら、Redisも戻す
2. `FORGOTTEN_LIST_FILE` には、残っているうちでいちばん新しい名簿を置く。stateと同じ日の古い名簿では、そのあとの頼みが抜ける。続けて使うので、消さない
3. `pnpm run build` のあと、`node dist/forget-after-restore.js --dry-run` で人数を確かめる。何も消さない
4. `--dry-run` を外して動かす。`終わりました` と出たら、botを起動する

`REDIS_URL` があるときは、どちらかを必ず付けます。

- `--redis-copied-at=2026-01-02T03:04:05+09:00`: Redisも戻した。バックアップの中身がいつのものかを書く。その場でsnapshotを作ったなら始めた日時、すでにあった `dump.rdb` をコピーしたなら、元のfileの更新日時（書き終えた時）より10分ほど前。コピーしたfileの日時は、コピーした時に変わっていることがある。遅く書くと、消し残しが出る
- `--without-redis`: Redisは戻していない。Redisには触らない

記録の多くは作った時刻を持たないので、コピーの時刻で見分けます。頼みより前のコピー（同じ時刻や、時刻の分からないものを含む）なら、その人の記録を全部消します。頼みよりあとのコピーなら、残っているのは戻ってきてからの記録（「まだ何も消えていません」と答えた人は、もとの記録）なので、そのまま残します。stateのコピーの時刻は、保存のたびにstateへ書く `saved_at` で分かります。

Redisの記録はstateを保存したあとに消すので、頼みの時刻ではなく、名簿に残る消し終えた時刻（`done`）と比べます。コピーがそれより確かに新しいときだけ、そのまま残します。消し残しや急な停止で `done` がなければ、Redisのコピーがいつのものでも消します。戻ってきた人が、通知の設定をやり直すことになる場合もあります。

消す前にbotを起動すると、`saved_at` が進んで見分けられなくなります。そのときは、もう一度バックアップから戻してください。出力の「stateを最後に保存した日時」がバックアップの日時より新しければ、先にbotが動いています。

このcommandは `saved_at` を進めないので、もっと新しい名簿が見つかれば、botを起動する前なら何度でもやり直せます。

## 開発command

```sh
pnpm run dev
pnpm run format
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run test:integration
pnpm run build
pnpm run check
pnpm run start
pnpm run forget-after-restore
```

- `dev`: TypeScript entrypointを直接起動
- `check`: format、lint、typecheck、test、buildを順番に検証
- `test:integration`: 実serviceへのread-only smoke test。通常の `check` には含まれない
- `start`: build済みの `dist/app.js` をNode.jsで起動
- `forget-after-restore`: バックアップから戻したあとの消し直し（[復元したあと](#復元したあと)）

通常の変更では `pnpm run check` が成功することを完了条件にします。実relay、Redis、検索service、strfry、外部HTTP APIを使う検証はunit testと分離してください。

relayの切断・再接続testは、test process内で`127.0.0.1`のephemeral portに一時relayを起動して実行します。外部relay URLや本番秘密鍵は使用しません。

integration対象は `INTEGRATION_TARGETS` のcomma区切りで選択できます。

```sh
INTEGRATION_TARGETS=http,relay pnpm run test:integration
```

利用可能な値は `http`、`process`、`relay`、`search`、`redis`、`healthcheck` です。image uploadとrelay publishはdataを書き込むため、このsmoke testでは行いません。

## 電卓

`calc <式>` は外部processを使わず、application内で式をparseして計算します。小数演算は40桁の精度で行います。

- 演算子: `+`、`-`、`*`、`/`、`%`、`^`、`**`、`!`
- 定数: `pi`／`π`、`e`、`tau`、`phi`
- 基本関数: `abs`、`sqrt`、`cbrt`、`pow`、`factorial`
- 三角関数: `sin`、`cos`、`tan`、`asin`、`acos`、`atan`、`atan2`
- 双曲線関数: `sinh`、`cosh`、`tanh`、`asinh`、`acosh`、`atanh`
- 指数・対数: `exp`、`ln`、`log`、`log10`、`log2`
- 丸め: `floor`、`ceil`、`trunc`、`round`
- 集約など: `min`、`max`、`sum`、`avg`、`hypot`、`clamp`、`sign`
- 変換: `rad`、`deg`、`percent`、`mod`

三角関数の角度はradianです。`rad(180)` と `deg(pi)` でdegreeとの変換ができます。`bc -l` で使われていた `s`、`c`、`a`、`l`、`e` も、それぞれ `sin`、`cos`、`atan`、`ln`、`exp` のaliasとして利用できます。

## リマインダの日時

`remind <いつ>!!!<文>` のほか、`remind 明日の7時 ゴミ出し`、`10分後に教えて ラーメン` のように書けます。答えには、読み取った日時を曜日つきで書きます。

- 長さ: `10分後`、`1時間半後`、`3日後の9時`、`2週間後`、`1か月後`
- 日: `今日`、`明日`、`明後日`、`金曜`、`来週の月曜`（週は月曜から）、`1月10日`、`1/10`、`来月10日`、`月末`
- 時刻: `7時`、`7時半`、`19:30`、`午後3時`、`朝7時`、`夜8時`、`正午`、`25時`。全角の数字と漢数字も読む
- 時刻のない日付は9:00、`朝` は7:00、`昼` は12:00、`夕方` は17:00、`夜` は20:00
- 時刻だけなら次に来るその時刻、曜日だけなら次に来るその曜日。年のない日付が90日より前に過ぎていれば来年
- 午前か午後か分からない `3時`、過ぎた日時、読めない日時は登録せず、書き方を答える
- `!!!` を使わないとき、続く文が日時の続きに見えれば（`明日 ゴミ出し 7時`）登録せず、書き方を答える
- 英語の書き方（`tomorrow 7:00`、`in 10 minutes`）も使える

## くり返しのリマインダ

`remind 毎週月曜の8時 ゴミ出し`、`毎朝7時に教えて 薬` のように書けます。一覧と削除は `remind list` と `remind del` です。

- 日: `毎日`、`毎朝`、`毎晩`、`平日`（月曜から金曜。祝日も含む）、`毎週月曜`、`毎週月・木`、`毎月10日`、`毎月末`。その日のない月は、最後の日にする
- 時刻の読み方は上と同じ。ただし `8時` は、書いた時刻によらず午前8時とみなす
- botが止まっていた間の分は、次に動いたときに1度だけ送る
- 登録した人が3か月botに話しかけなければ、最後と伝える。次の日時までに話しかければ続き、お話がなければ、次からは送らない。話しかけるのは何でもよく、`やぶみちゃん` と名前を呼ぶだけでもよい

## todoとメモ

- `todo 牛乳を買う`、`todo`（一覧）、`todo 1`、`todo 1 できた`、`todo 1 消して`
- `todo 明日18時まで 牛乳を買う`: その時刻に1度だけ知らせる。`まで` のない日時は、文の一部とみなす
- `メモ Wi-Fiの型番は〇〇`、`メモ`（一覧）、`メモ 1`（全部読む）、`メモ 探して 型番`、`メモ 1 消して`
- 番号は人ごとに1から増え、使い回さない。一覧を見たあとに中身が変わっても、番号が別のものを指すことはない
- 一覧は10件ずつ。`todo 一覧 2` で続きを見る
- 投稿と答えをだれでも読めることを、最初の1度だけ伝える
- 本人の文にあるlink、`nostr:`、`#` は、言葉を残したまま、働かない形にして見せる（くり返しのリマインダも同じ）

## 利用者の記録

`わたしのデータ` は、聞いた本人について覚えていることの種類と数を答えます。`わたしを忘れて はい` は、カウント、ログインボーナス、リマインダ、todo、メモ、番号とお知らせ済みの印、通知の設定、許可証を消します。待ち時間の記録は10分で消えます。公開された投稿とlogは残ります。
`BACKUP_KEPT_DAYS` を設定すると、消したときの答えで、暗号化した控えにその日数まで残ることも伝えます。バックアップをとっているときだけ、実際に残す日数を設定してください。

`FORGOTTEN_LIST_KEY` を設定すると、頼んだ人を `FORGOTTEN_LIST_FILE` に1行ずつ足します。書き終えてから記録を消し、書けなければ何も消しません。Redisまで全部消し終えたら、終えた時刻を添えた行をもう1つ足します。設定がなければ名簿を残さず、起動時に一度知らせます。

```json
{"h":"<公開鍵（小文字のhex 64桁の文字列）のHMAC-SHA256>","at":<頼んだ時刻のunix秒>}
{"h":"<同じ>","at":<同じ>,"done":<消し終えた時刻のunix秒>}
```

鍵は `openssl rand -hex 32` で作り、`PRIVATE_KEY_HEX` とは別にしてください。変えると、それまでの行がだれのものか分からなくなります。名簿はstateと一緒にバックアップし、鍵は別の場所にも保管してください。

取込元のJSON（`MEMORY_FILE`）とbackupは書き換えないので、要らなくなったものは手で消してください。

利用者ごとの記録を持つ機能を足すときは、`PersonalDataSource`（`src/core/personal-data.ts`）を用意して `src/features/registry.ts` の `personalDataSources` に加えてください。

## 祝日の一覧

`次の祝日` と `GWまであと何日` は、内閣府の一覧を聞かれたときに取得し、1週間使い回します。取得できないときは `src/data/holidays.ts` の控えを使います。新しい年の一覧が公開されたら、控えも更新してください。

出典: [「国民の祝日について」（内閣府）](https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html) の一覧を加工して作成。[公共データ利用規約（第1.0版）](https://www.digital.go.jp/resources/open_data/public_data_license_v1.0)

## Architecture

現在の責務境界は [docs/current-architecture.md](./docs/current-architecture.md) に記載しています。

```text
app -> runtime / features / adapters
runtime -> core / ports / features
features -> core / ports / data
adapters -> ports / core types
```

- `core`: state、command dispatch、clockなど外部I/Oに依存しない処理
- `features`: command parse、use case、message formatting
- `ports`: featureとruntimeが必要とするinterface
- `adapters`: relay、file、HTTP（検索serviceを含む）、Redis、strfry、内部式calculator
- `runtime`: subscription、cron、shutdown、Bot lifecycle
- `app.ts`: configとadapterを組み立てるcomposition root

## Commandを追加する

1. 対象の `src/features/<feature>/commands.ts` に `defineCommand` を使ったcommandを追加する
2. 必要な外部I/Oは `ports` に目的を表すinterfaceを定義し、`adapters` で実装する
3. `src/features/registry.ts` で実行順を明示する
4. `help` に表示するcommandには `help` metadata（見出し、書き方、説明）を設定する。答えが長くならないよう、似たものは1行にまとめる
5. parser、handler、重複match、利用者向けmessageのtestを追加する
6. `pnpm run check` を実行する

commandの実行順と `runWhenAlreadyHandled` は外部挙動です。既存commandとの重複matchを確認せず順序を変更しないでください。

## 上限と保存期間

- 計算: 1秒で打ち切る
- strfry: 同時に4つまで。`status` の結果は10分間、全員で共有する
- 雨雲・ひまわりの画像: 新しく作るのは1分に10枚まで。作ってある画像は数えない
- 為替: 聞かれたときに取得し、10分間使い回す
- リマインダ: 新しく受け付けるのは1人20件、全体で2000件まで。文は200文字まで（絵文字も1文字）。元のnoteを本人が削除（kind 5）したら取り除く
- くり返しのリマインダ: 1人5件、全体で300件まで
- todoとメモ: 1人30件ずつ、合わせて全体で2000件まで。文は200文字まで。元のnoteを本人が削除したら取り除く
- `選んで`・`順番`: 候補は20個、1つ30文字まで。link、ID、`#` は除く
- 祝日の一覧: 聞かれたときに取得し、1週間使い回す。失敗したら1時間は取得し直さない
- 秘密鍵（nsec）が書いてあるリマインダ、todo、メモと `これなに` には、中身を保存も返信もせず、知らせる文だけを返す
- 15分より先の日時のeventには答えない
- Redis: `passport-<pubkey>` は有効期限の1日後に消える。`push-<pubkey>-<kind>` は利用者の設定なので期限をつけない
- logとSentry: 投稿の本文、要求の中身、URLのpathは残さない

## State

stateは `STATE_DB_FILE` のSQLiteに保存されます（`meta`／`system_state`／`reminders`／`repeating_reminders`／`entries`／`users`／`people` table、`PRAGMA user_version` でschemaを管理）。`MEMORY_FILE` の `memory.json` は初回起動時の取込元にすぎず、取り込み後は更新されないため最新のstateではありません。旧JSONは `[key, value][]` 形式で、schema versionがないdataはversion 0として読み込み、現行version 1へnormalizeされます。application内では次の型として扱います。

```ts
interface BotState {
  system: SystemState
  users: Map<string, UserState>
}
```

`users` に保存するのは、カウント・ログインボーナス・残っている待ち時間・`people` の記録のある利用者だけです。`people` には、todoとメモの番号、お知らせ済みの印、最後に話しかけた時刻（くり返しのリマインダがある人だけ更新）が入ります。

表を足すだけのときは `user_version` を上げません。上げると、前の版に戻したときに起動しなくなります。

保存は1つのtransactionで全tableを書き換えるため、途中で失敗しても前回の状態が残ります。接続は終了処理の最後に閉じます。stateの形や取り込み処理を変更する場合は、`src/adapters/fixtures/legacy-memory.json`（実dataの形を保った匿名fixture）を使ったload/save compatibility testを先に追加してください。
