# 気象庁・国土地理院のデータの読み方

天気機能（`src/adapters/http/jma-weather.ts`、`location.ts`）が使うデータの覚え書きです。
確認日は2026-12-26です。

気象庁のホームページの内部で使われているJSONと画像で、**APIとしての仕様は公開されていません**。
この文書では次の2つを区別します。

- 【公式】 気象庁・国土地理院の説明ページに書かれていること（出典は末尾）
- 【観測】 実際の応答や、気象庁のページのJavaScriptを見て分かったこと。予告なく変わる可能性がある

URLは特に書かない限り `https://www.jma.go.jp/bosai/` からの相対です。

## 発表時刻

- 【公式】 府県天気予報は毎日5時・11時・17時に発表され、天気が急変したときは随時修正される
- 【公式】 週間天気予報は毎日11時と17時に発表され、対象は発表日の翌日から7日先まで
- 【観測】 fileは予定時刻より少し早く置き換わることがある（11時発表のfileの更新が10:46）。
  12時や13時の `reportDatetime` もある。`cache-control` は `max-age=60`
- このため次の発表時刻までcacheせず、5分で取り直す

## 区域とcode

`common/const/area.json`【観測】。上から `centers` > `offices` > `class10s` > `class15s` > `class20s` で、
各要素の `parent` をたどれます。

| 階層       | 内容【公式の用語】                         | 例                 |
| ---------- | ------------------------------------------ | ------------------ |
| `offices`  | 府県予報区。forecastのfile名               | `130000` 東京都    |
| `class10s` | 一次細分区域。天気・風・波・降水確率の単位 | `130010` 東京地方  |
| `class15s` | 市町村等をまとめた地域                     | `130011` 23区西部  |
| `class20s` | 二次細分区域。市区町村code 5桁 + 2桁       | `1310100` 千代田区 |

【観測】 注意が要る所:

- 分割された市町村は末尾が `00` ではない（仙台市東部・西部、北見市北見・常呂など89件）。
  `市区町村code + '00'` で探すと見つからない
- 政令指定都市は、区ごとに載っている市（神戸市・広島市など）と、市としてだけ載っている市
  （仙台市・横浜市など）がある。区がなければ市のcodeを使う
- 分割の境界は町名で決まる【公式】。一次細分区域まで変わる14市町村は、町名の表をcodeに持っている。
  仙台市青葉区の宮城総合支所の町名は市のページから補った。大津市北部の支所の町名は、市の
  地域分割表の検索結果の抜粋によるもので、元の資料は開けていない。
  豊田市東部は支所名の付く町（足助町・稲武町など）だけで、ほかの町は西部になる
- 北海道・沖縄県は1つの道県が複数の `offices` に分かれる。鹿児島県の奄美地方も別。
  小笠原諸島は東京都の `class10s` の1つ（`130040`）
- 十勝（`014030`）と奄美（`460040`）には予報も概況もfileがなく404になる。
  それぞれ `014100`（釧路・根室・十勝）と `460100`（鹿児島県）のfileに入っている
- fileの中の区域の並びはcode順とは限らない（`014100` は釧路・根室・十勝の順）。必ずcodeで引く

関連する表【観測】:

- `forecast/const/forecast_area.json`: `class10` → 気温の地点（`amedas`、先頭が代表）
- `forecast/const/week_area05.json`: `class10` → 使われうる週間予報の区域
- `forecast/const/week_area.json`: 週間予報の区域 → 気温の地点

## 予報 `forecast/data/forecast/<office>.json`

`[府県天気予報, 週間天気予報]` の配列です【観測】。それぞれ `timeSeries` があり、
要素ごとに `timeDefines`（時刻）と `areas`（区域ごとの値）が違います。値はすべて文字列で、欠けは空文字です。

### 府県天気予報

| `timeSeries` | 値                                        | 区域             | `timeDefines`                                                         |
| ------------ | ----------------------------------------- | ---------------- | --------------------------------------------------------------------- |
| 0            | `weatherCodes` `weathers` `winds` `waves` | `class10`        | 先頭は発表時刻、以降は0時。5時は2日分、11時と17時は3日分              |
| 1            | `pops`                                    | `class10`        | 6時間ごと。5時は7個、11時は6個、17時は5個                             |
| 2            | `temps`                                   | 地点（`amedas`） | 5時・11時は今日9時、今日0時、明日0時、明日9時。17時は明日0時、明日9時 |

- 【公式】 降水確率は6時間ごとに1mm以上の雨か雪が降る確率
- 【観測】 気温の時刻は、0時が朝の最低気温、9時が日中の最高気温を表す
- 【観測】 当日0時の気温は最低気温ではない（5時発表では最高気温と同じ値）。気象庁のページも表示しない
- 【観測】 気温の地点は一次細分区域と数も順番も違う
- 【観測】 地点が2つ以上あるのは142の一次細分区域のうち20だけ（津軽の青森・深浦・弘前など）。
  同じ区域の中で最も近い地点を使う。位置と市町村は `amedas/const/amedastable.json` と
  地域気象観測所一覧から `src/data/forecast-points.ts` に写してある。表にあって値のない地点
  （`63576`、`73136`）もある
- 【観測】 市町村ごとの予報はない。地域時系列予報（`jmatile/data/wdist/VPFD/<class10>.json`）も
  一次細分区域ごと
- 【観測】 3日目（明後日）は天気だけで、降水確率と気温がない。週間天気予報には両方ある

### 週間天気予報

| `timeSeries` | 値                                    | 区域             |
| ------------ | ------------------------------------- | ---------------- |
| 0            | `weatherCodes` `pops` `reliabilities` | 週間予報の区域   |
| 1            | `tempsMin` `tempsMax` とその上下の幅  | 地点（`amedas`） |

- 【公式】 信頼度A・B・Cは3日目以降に付く。明日と明後日は府県天気予報の内容になる
- 【観測】 そのため `reliabilities` は先頭の2日、`pops` と気温は先頭の1日が空文字
- 【公式】 週間予報は府県単位が基本で、東京都と鹿児島県は常に、ほかの一部の県は季節を限って細分する
- 【観測】 区域は一次細分区域より少ないことがある（2026-12-26の福島県は中通り・浜通りと会津の2つ）
- 【観測】 5時から11時までは、前日17時発表のものが入っている。0時から5時までは府県天気予報も
  前日17時発表なので、先頭の行は昨日になる

### 天気code

【観測】 `weatherCodes` は3桁で、118種類の名前は気象庁のページのJavaScriptにあります。
`src/features/weather/` の表はこれと同じです。

## 概況 `forecast/data/overview_forecast/<office>.json`

【観測】 `text` が本文です。十勝と奄美は上と同じく `014100` と `460100` に含まれます。

## 天気図 `weather_map/data/list.json`

【観測】 `near`（日本周辺）、`near_monochrome`、`asia`、`asia_monochrome` があり、それぞれ
`now`（実況）、`ft24`、`ft48`（予想）のfile名を持ちます。`now` は古い順で、最後が最新です。
画像は `weather_map/data/png/<file>` です。

## ひまわりと雨雲のtile

|              | ひまわり                                                         | 雨雲（ナウキャスト）                                               |
| ------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| 時刻の一覧   | `himawari/data/satimg/targetTimes_fd.json`                       | `jmatile/data/nowc/targetTimes_N1.json`                            |
| 間隔【観測】 | 10分ごと、12時間分                                               | 5分ごと、3時間分                                                   |
| 並び【観測】 | 古い順（最後が最新）                                             | 新しい順（先頭が最新）                                             |
| tile         | `himawari/data/satimg/<base>/fd/<valid>/B13/TBB/{z}/{x}/{y}.jpg` | `jmatile/data/nowc/<base>/none/<valid>/surf/hrpns/{z}/{x}/{y}.png` |

- 時刻はUTCの `yyyyMMddHHmmss`【観測】
- 雨雲のデータがあるのは**偶数のzoom（6・8・10）だけ**。7や9もHTTP 200だが、雨が降っていても
  透明な画像が返る【観測】。zoom 9の地図にはzoom 8のtileを2倍にして重ねる
- 【公式】 降水ナウキャストの解像度は、高解像度のもので250m（30分先まで）
- 重ねる地図【観測】: 海岸線 `https://www.jma.go.jp/tile/jma/sat/{z}/{x}/{y}.png`、
  淡色地図 `https://www.jma.go.jp/tile/gsi/pale/{z}/{x}/{y}.png`、
  `jmatile/data/map/none/none/none/surf/mask/{z}/{x}/{y}.png`
- 期限を過ぎた時刻のtileは404になる【観測】

## 国土地理院の住所検索と逆geocoder

どちらも地理院地図の内部で使われているもので、仕様は公開されていません。以下はすべて【観測】です。

`https://msearch.gsi.go.jp/address-search/AddressSearch?q=<地名>`

- 関連度順ではない。住所（`dataSource` がない）が都道府県code順に並び、
  その後に駅・施設・自然地名（`dataSource` がある）が続く
- 表記の揺れや部分一致も返る。「大阪」の先頭は「福島県二本松市大坂」、
  「東京」の先頭は「北海道札幌市東区」。**先頭を使ってはいけない**
- 「佐渡」「対馬」「釧路」の結果には市が入らない。「佐渡市」なら入る
- 件数の上限は見当たらない（「津」は9091件）

`https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress?lon=<経度>&lat=<緯度>`

- `{"results":{"muniCd":"01101","lv01Nm":"…"}}`。政令指定都市では区のcode。`lv01Nm` は町名で、ないときは `−`
- 海上など市区町村のない所では `{}`

## 利用条件

- 【公式】 気象庁ホームページの内容は公共データ利用規約（第1.0版）に準拠した条件で使える。出典を
  「出典：気象庁ホームページ（当該ページのURL）」のように書き、加工したときは
  「気象庁「図・写真等の名称」（当該ページのURL）を加工して作成」のようにそのことも書く。
  加工したものを国が作ったかのように見せてはいけない。内容やURLは予告なく変わる
- 【公式】 地理院タイル（淡色地図）は、softwareでその都度読み込んで使うなら、出典
  （「国土地理院」または「地理院タイル」）と地理院タイル一覧へのリンクだけでよく、申請は要らない
- 画像の右下に両方の出典を載せている。文字は輪郭のSVG（`src/data/map-credits.ts`）なので、
  実行環境のfontに左右されない。文言は `scripts/draw-map-credits.py` で変える

## 出典

- 天気予報: https://www.jma.go.jp/jma/kishou/know/kurashi/yoho.html
- 週間天気予報: https://www.jma.go.jp/jma/kishou/know/kurashi/shukan.html
- 高解像度降水ナウキャスト: https://www.jma.go.jp/jma/kishou/know/kurashi/highres_nowcast.html
- 分割された市町村の一覧: https://www.jma.go.jp/jma/kishou/know/yougo_hp/shichoson_ichiran.html
- 仙台市宮城総合支所の所管区域: https://www.city.sendai.jp/aoba-kusesuishin/aobaku/shokai/profile/shokankuiki.html
- 発表区域: https://www.jma.go.jp/jma/kishou/know/saibun/index.html
- 地域気象観測所一覧: https://www.jma.go.jp/jma/kishou/know/amedas/ame_master.zip
- 気象庁ホームページの利用規約: https://www.jma.go.jp/jma/kishou/info/coment.html
- 地理院tile一覧: https://maps.gsi.go.jp/development/ichiran.html
