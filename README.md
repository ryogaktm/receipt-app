# レシート帳（Cloudflare 版）

レシートの画像や Word を AI（Claude）で読み取り、カレンダー・一覧・よく買うものにまとめるアプリです。
Cloudflare 上で動くので、パソコンを起動していなくても、スマホからでも使えます。

- **Worker（`src/index.js`）**：データの保存（D1）、ファイルの保存（R2）、Claude API への中継、ログインの確認、古い画像の自動削除
- **画面（`public/`）**：カレンダー・一覧・よく買うもの・取り込み・手動登録。画像の縮小や、何枚かを1枚にまとめる処理、Word の文字の取り出しはブラウザの中で行います
- **ログイン**：Cloudflare Access。自分のメールアドレスに届くコードで入ります。Access の設定がないうちは、データを一切見せずに止まる作りです

---

## 準備（最初の1回だけ）

### 1. GitHub に置く

1. GitHub で **Private** のリポジトリを作ります（例：`receipt-app`）
2. このフォルダの中身を push します

```
git init
git add .
git commit -m "first commit"
git branch -M main
git remote add origin https://github.com/あなたのユーザー名/receipt-app.git
git push -u origin main
```

`.dev.vars`（API キー）、`node_modules/`、`.wrangler/` は `.gitignore` で上がらないようにしてあります。

### 2. データベース（D1）と画像の置き場所（R2）を作る

Cloudflare のダッシュボードで作ります。

1. **D1**：「ストレージとデータベース」→「D1 SQL データベース」→「作成」。名前は `receipt-db`
2. できたデータベースの **データベース ID** をコピーし、`wrangler.jsonc` の `"ここにD1のIDを貼る"` と置き換えます
3. **R2**：「R2 オブジェクトストレージ」→「バケットを作成」。名前は `receipt-files`
   - R2 は無料枠の範囲でも、最初に支払い方法の登録を求められることがあります

表は、最初に開いたときに自動で作られます。

### 3. Worker を作って、GitHub とつなぐ

1. 「Workers & Pages」→「作成」→「リポジトリをインポート」（Import a repository）で、手順1のリポジトリを選びます
2. デプロイのコマンドは `npx wrangler deploy` のまま、デプロイします
3. 以降は、GitHub に push するたびに自動で公開が更新されます

### 4. API キーを登録する

Worker の「設定」→「変数とシークレット」→「追加」で、次を登録します。

- 種類：**シークレット**
- 名前：`ANTHROPIC_API_KEY`
- 値：Claude Console で作ったキー（`sk-ant-`…）

`wrangler.jsonc` には書かないでください（GitHub に上がってしまいます）。

### 5. ログイン（Cloudflare Access）を設定する

1. Cloudflare の「Zero Trust」を開きます（初回はチーム名を決めます。無料プランで足ります）
2. 「Access」→「アプリケーション」→「追加」→「セルフホスト」
   - ドメイン：Worker のアドレス（例：`receipt-app.あなたのサブドメイン.workers.dev`）
   - ポリシー：「許可」、ルールは「メール」に自分のメールアドレス
3. 作ったアプリの **Application Audience (AUD) タグ** をコピーします
4. Zero Trust の「設定」で、**チームドメイン**（`○○.cloudflareaccess.com`）を確認します
5. `wrangler.jsonc` の `ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` に入れて、GitHub に push します

これで、Worker のアドレスを開くとメールのコードでのログインが求められ、自分だけが使えるようになります。
アプリ自身もログインの証明（署名）を毎回確かめているので、Access を通らないアドレス（プレビュー用のアドレスなど）からは、データを読めません。

---

## 使い方

1. **取り込み** タブで、レシートの画像・Word をドラッグします（スマホは「ファイルを選ぶ」から写真を選べます）
2. 「読み取りを開始」を押します
   - **まとめて読み取る（半額）**：短いレシートは最大4枚を1枚の画像にまとめて送ります。数分〜数時間後に「結果を確認」で取り込みます。合計が合わなかったものは、自動で1枚ずつ読み直します（もう一度「結果を確認」を押すと取り込まれます）
   - **すぐ読み取る**：1枚ずつその場で読み取ります
3. 読み取った画像は `receipts/年-月/日付_店名_金額.jpg` の名前で R2 に整理され、90日後に自動で削除されます（データは残ります）
4. 読み取れなかったものや、レシートではない Word は、捨てずに一覧の「その他」に残します（Word は中身を画像にしたものも残します）

### パソコンのフォルダから自動で送る（rclone）

ScanSnap が保存するパソコンのフォルダを、10分ごとに R2 の `inbox/` へ送ります（パソコンが起動している間だけ）。ファイルは `tools/pc-sync/` にあります。

1. Cloudflare の「R2」→「API トークンを管理」→「アカウント API トークンを作成」
   - 名前：`receipt-sync`、権限：**オブジェクトの読み取りと書き込み**、バケット：**receipt-files だけ**
   - 作成後に表示される **アクセスキー ID** と **シークレットアクセスキー** を控える（一度しか表示されません）
2. rclone を入れる：コマンドプロンプトで `winget install Rclone.Rclone`
3. 新しいコマンドプロンプトで `tools\pc-sync\setup-sync.bat` を実行し、キー2つと ScanSnap の保存フォルダを入力する
4. 以降は10分ごとに自動で送られます。送ったファイルは、そのフォルダの中の `sent` に移ります（`outbox` は送信待ち）
5. 届いたものは、アプリの「取り込み」→「取り込み待ちを確認」→「読み取りを開始」で読み取ります

止めるときは `stop-sync.bat`、記録は `sync.log` です。

### ScanSnap から自動で送る（NAS の Cloud Sync）

ScanSnap の保存先を NAS のフォルダにして、Synology の **Cloud Sync** で R2 の `inbox/` に送ると、スキャンするだけで取り込み待ちに入ります。

1. Cloudflare の「R2」→「API トークンを管理」→「API トークンを作成」
   - 権限：オブジェクトの読み取りと書き込み、対象は `receipt-files` だけ
   - 表示される **アクセスキー ID**・**シークレットアクセスキー**・**エンドポイント**（`https://○○.r2.cloudflarestorage.com`）を控えます
2. Synology の Cloud Sync で、クラウドの種類に **S3 ストレージ**（カスタム）を選び、控えた値を入れます
   - バケット：`receipt-files`、リモートのフォルダ：`inbox`
   - 同期の方向：**ローカルの変更のみアップロード**
   - 「元のフォルダで削除してもクラウド側は削除しない」設定にします
3. ScanSnap の保存先を、その NAS のフォルダにします

アプリの「取り込み待ちを確認」を押すと、届いたファイルが表示されます。

---

## 設定（`wrangler.jsonc` の `vars`）

| 名前 | 初期値 | 内容 |
|---|---|---|
| `IMAGE_KEEP_DAYS` | 90 | 読み取り済みの画像を残す日数（0 = 削除しない） |
| `RECEIPTS_PER_IMAGE` | 4 | まとめて読み取りで、1枚の画像に並べる最大枚数（1 = まとめない） |
| `GROUP_CELL_WIDTH` | 380 | まとめるときのレシート1枚の幅。読み直しが多ければ 460 などに |
| `IMAGE_MAX_SIDE` | 1200 | 1枚で読むときの画像の長辺 |
| `CLAUDE_MODEL` | Haiku 4.5 | 読み取りに使うモデル |

変えたら GitHub に push すると反映されます。

## 手元で試す

```
npm install
cp .dev.vars.example .dev.vars   # API キーを書く
npm run dev                      # http://localhost:8787
```

手元ではログインを通さず（`DEV_NO_AUTH=1`）、D1・R2 もパソコンの中の仮のものを使います。

## 前の版（パソコンで動かす Python 版）との違い

- フォルダを直接読む代わりに、画面へのドラッグか、R2 の `inbox/` に送る形になりました
- Claude Code 経由の読み取りはなくなり、API キーでの読み取りだけになりました
- HEIC（iPhone の写真の形式）は、Safari 以外のブラウザでは開けません。JPEG で保存するか、Safari から入れてください
