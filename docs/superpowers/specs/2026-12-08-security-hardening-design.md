# セキュリティの見直しと対応(2026-12-08)

ソース一式を見直し、穴ではないが守りを足すべき点を直した。データ取得APIはすべてCognitoのJWTで守られ、
書き込みAPIは無い。MCPは許可したsubだけを通す(空なら誰も通さない)。この前提は変えていない。

## 対応したこと

| 項目 | 内容 | 場所 |
|---|---|---|
| フロントの依存の脆弱性 | react-router-dom 7.18.2 → 7.18.7、vite 8.2.1 → 8.2.6(どちらも公開から2週間以上の版)。nanoid・source-map-jsも修正版へ。`npm audit` 0件 | frontend/package.json |
| 配信のセキュリティヘッダー | CloudFrontのResponseHeadersPolicyでCSP・HSTS(1年、サブドメイン込み)・X-Frame-Options DENY・nosniff・Referrer-Policy(strict-origin-when-cross-origin)を返す | lib/j-quants-stack.ts `frontendContentSecurityPolicy` |
| APIの回数上限 | ログインが要るルートは毎秒50件・バースト100件、ログイン不要のMCP・OAuthメタデータのルートは毎秒5件・バースト10件 | lib/j-quants-stack.ts `API_THROTTLE` `MCP_THROTTLE` |
| ログの保存期間 | 全Lambdaのロググループ(既存の`/aws/lambda/<関数名>`)を1年に | lib/j-quants-stack.ts `LAMBDA_LOG_RETENTION` |
| 銘柄コードのエスケープ | フロントのAPI呼び出しで銘柄コードを`encodeURIComponent`する | frontend/src/api/client.ts |
| 精度検証バケットの保持日数 | 2026-12-31を過ぎると日数が0以下になり、synth(デプロイ・CDKテスト)が止まる問題を、最低1日にして回避 | lib/j-quants-stack.ts `validationRetentionDays` |

### CSPの中身と理由

- `script-src 'self'`: スクリプトは自分の配信物だけ。トークンはsessionStorageにあるので、外部スクリプトを読ませないことが一番効く。
- `connect-src`: API(`*.execute-api.<region>.amazonaws.com`)、OIDCのメタデータ(`cognito-idp.<region>.amazonaws.com`)、トークン交換(Cognitoのドメイン)。
  APIのURLをそのまま書かないのは、APIのCORSがCloudFrontのドメインを参照しており循環参照になるため。
- `style-src 'unsafe-inline'`: Radixのポップアップなどが`<style>`を差し込むことがあるため。フォントはGoogle Fonts。
- `frame-ancestors 'none'`・`object-src 'none'`・`base-uri 'self'`・`form-action 'self'`。

確認: 本番ビルドをローカルで配信し、同じCSPヘッダーを付けて全5ページ(PC幅・スマホ幅)と、未ログイン時のCognitoへの
遷移をEdgeで開いた。CSP違反は0件で、フォントも読み込まれた。わざと厳しいCSPにするとフォントが止まることも確かめた。
ログイン後のトークン交換(Cognitoのドメインへのfetch)は本番でしか確かめられない。

### 回数上限の値

上限はルートごとに別々に数えられ、JWTの検証より前にかかる(偽のトークンでの連打も数に入る)。
最初は全ルート毎秒10件にしたが、それだと第三者が偽トークンで一覧APIを連打するだけで正規の利用者を429で
締め出せてしまう(上限が無ければ偽トークンは401で弾かれるだけで料金もかからない)と自動レビューで指摘された。
そこで、ログインが要るルートは暴走時の料金の歯止めとして高め(毎秒50件・バースト100件)にし、
認証前のリクエストでもLambdaまで届くMCPとOAuthメタデータのルートだけを毎秒5件・バースト10件にした。
ルートが別なので、MCPが連打されても画面のAPIは止まらない。超えるとAPI Gatewayが429を返す(Lambdaは呼ばれない)。
IPごとの上限(WAF)はHTTP APIに直接付けられず、CloudFrontを前に置く必要があるので見送った。

### ログの保存期間

`logRetention`プロパティは非推奨で、`logGroup`に差し替えると既存のログとは別のロググループになるため、
既存のロググループに保存期間を付ける`logs.LogRetention`を関数ごとに置いた。1年より古いログは消える。

## 見送ったこと

- **CDK(ルート)の依存の脆弱性**: aws-cdk-lib同梱のminimatch・brace-expansion。最新の2.278.0でも残る。
  デプロイの準備(synth)時に動くだけで本番では動かない。jest周りの開発用依存の指摘も同様にテスト時だけ。
  `npm audit fix`はロックファイルが2,300行変わるので見送った。
- **本番のログイン設定・CORSに残る`localhost:5173`**: 悪用にはその人自身のログインが要るので実害はほぼない。
  分けるなら本番用と開発用でアプリクライアントを分ける。
- **MFA**: 招待制のベータなので必須にしない。管理者だけ任意で有効にする案はある。
- **フロントのバンドル分割**: 500KB超の警告。チャート部分の遅延読み込みでスマホの初回表示を速くできる(セキュリティではない)。
