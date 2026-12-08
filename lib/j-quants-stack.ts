import * as path from 'path';
import * as cdk from 'aws-cdk-lib/core';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatch_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';
import * as stepfunctions_tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as scheduler_targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import { Construct } from 'constructs';

// Cognito Managed Loginのドメイン(プレフィックス)。ログイン画面のURLとして利用者全員に
// 見えるので、アカウントIDなどは含めない。リージョン内で一意である必要がある。
const COGNITO_DOMAIN_PREFIX = 'jquants-beta-vqvfk';

// バッチ失敗の通知先メールアドレスを置くSSM Parameter Store(String)のパラメータ名。
export const ALERT_EMAIL_PARAMETER_NAME = '/j-quants/alert-email';

// 逆日歩予測MCPに入れてよいCognito subの許可リスト(カンマ区切り。'none'なら誰も通さない)を置くSSMパラメータ名。
export const MCP_ALLOWED_SUBS_PARAMETER_NAME = '/j-quants/mcp-allowed-subs';

// Lambdaのログ(CloudWatch Logs)の保存期間。ログには呼び出し元のCognito subも残るので無期限にしない。
export const LAMBDA_LOG_RETENTION = logs.RetentionDays.ONE_YEAR;

// API Gatewayの呼び出し上限。上限はルートごとに別々に数えられ、JWTの検証より前にかかる
// (偽のトークンでの連打も数に入る)。そのため、ログインが要るルートの上限を低くすると、第三者が
// 偽トークンで連打するだけで正規の利用者を429で締め出せてしまう。ログインが要るルートは
// 暴走時の料金の歯止めとして高めにし、認証前のリクエストでもLambdaまで届くMCPとOAuthメタデータの
// ルートだけを低く抑える(ルートが別なので、MCPが連打されても画面のAPIは止まらない)。
export const API_THROTTLE = { rateLimit: 50, burstLimit: 100 };
export const MCP_THROTTLE = { rateLimit: 5, burstLimit: 10 };

// フロント(CloudFront)が返すContent-Security-Policy。ログインのトークンをsessionStorageに置いているので、
// 万一スクリプトを差し込まれても外へ送れず、外部のスクリプトも読み込めないようにする。
// 接続先はAPI(execute-api)とCognito(OIDCメタデータ・トークン交換)、フォントはGoogle Fonts。
// APIのURLはAPI側がCloudFrontのドメインをCORSに使うため(循環参照になる)ここでは参照せず、
// リージョン内のexecute-apiをワイルドカードで許可する。
// style-srcの'unsafe-inline'はRadix(ポップアップ)などが<style>を差し込むことがあるため。
export function frontendContentSecurityPolicy(region: string, cognitoDomainPrefix: string): string {
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    "img-src 'self' data:",
    `connect-src 'self' https://*.execute-api.${region}.amazonaws.com https://cognito-idp.${region}.amazonaws.com ` +
      `https://${cognitoDomainPrefix}.auth.${region}.amazoncognito.com`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

// 精度検証バケットの既定の保持日数(デプロイ時点から2026-12-31 JSTの終わりまで)。保持期限は
// 書き込み時に各オブジェクトへ固定されるので、この値が変わっても既存のスナップショットの保護は変わらない。
// 期限を過ぎると日数が0以下になり、Object Lockは1日未満を受け付けずsynth(とデプロイ・テスト)が
// 止まるので、最低1日にする。
export function validationRetentionDays(now: Date): number {
  const msPerDay = 24 * 60 * 60 * 1000;
  const days = Math.ceil((new Date('2026-12-31T23:59:59+09:00').getTime() - now.getTime()) / msPerDay);
  return Math.max(1, days);
}

export class JQuantsStack extends cdk.Stack {
  public readonly stockPricesTable: dynamodb.Table;
  public readonly financialSummaryTable: dynamodb.Table;
  public readonly yutaiMasterTable: dynamodb.Table;
  public readonly marginBalanceTable: dynamodb.Table;
  public readonly gyakuhibuActualTable: dynamodb.Table;
  public readonly gyakuhibuForecastTable: dynamodb.Table;
  public readonly yutaiTdnetEventTable: dynamodb.Table;
  public readonly gyakuhibuValidationBucket: s3.Bucket;
  public readonly batchAlarmTopic: sns.Topic;
  public readonly api: apigwv2.HttpApi;
  public readonly frontendBucket: s3.Bucket;
  public readonly distribution: cloudfront.Distribution;

  public readonly userPool: cognito.UserPool;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // バッチ失敗の通知先メールアドレスはSSM Parameter Store(/j-quants/alert-email)に置き、
    // デプロイ時にCloudFormationが解決する。コード・テンプレートにアドレスは含めず、
    // cdk deployに環境変数は不要。パラメータが無いとデプロイは失敗する(アドレスは必須)。
    // 変更: aws ssm put-parameter --name /j-quants/alert-email --type String --value <addr> --overwrite
    // のあと npx cdk deploy(Git Bashでは先頭にMSYS_NO_PATHCONV=1を付ける。付けないとパス変換される)。
    // 購読が作り直されると確認メールが届くので、リンクを踏むまで通知は届かない。
    const alertEmail = ssm.StringParameter.valueForStringParameter(this, ALERT_EMAIL_PARAMETER_NAME);

    // バッチの連続失敗通知用トピック。今は信用残バッチだけが使うが、他のバッチの
    // 連続失敗通知にも使い回す。初回デプロイ後に届く確認メールのリンクを踏むまで通知は届かない。
    this.batchAlarmTopic = new sns.Topic(this, 'JQuantsBatchAlarmTopic');
    this.batchAlarmTopic.addSubscription(new subscriptions.EmailSubscription(alertEmail));

    // J-Quants Freeプランは過去2年分を12週間遅延で配信する(直近12週間分は取得不可)。
    // 蓄積データはスタック destroy 時も残す(RETAIN + PITR)。
    this.stockPricesTable = new dynamodb.Table(this, 'JQuantsStockPricesTable', {
      tableName: 'JQuantsStockPrices',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'date', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 財務サマリーは2026-10に廃止した(取得・API・表示とも)。データは消さずに残している。
    // 開示は四半期ごとで頻度は低いが、価格データと同じ理由(Freeプランは
    // 直近12週間分は取得できない)でRETAIN + PITRにする。
    this.financialSummaryTable = new dynamodb.Table(this, 'JQuantsFinancialSummaryTable', {
      tableName: 'JQuantsFinancialSummary',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'discDate', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 優待マスタ本体(権利日以外)。書き込みはアプリ外(別途スクリプト等でDynamoDB
    // へ直接投入)で行う前提。アプリのUIからは読み取り専用。
    this.yutaiMasterTable = new dynamodb.Table(this, 'JQuantsYutaiMasterTable', {
      tableName: 'JQuantsYutaiMaster',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 日証金の貸借取引残高(taisyaku.jp)。トレンドグラフと現在需給予測に使う。貸借判定は`marginName`。
    this.marginBalanceTable = new dynamodb.Table(this, 'JQuantsMarginBalanceTable', {
      tableName: 'JQuantsMarginBalance',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'date', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // taisyaku.jp(日本証券金融公式サイト)から取得した、過去の権利日ごとの
    // 実績逆日歩。直近3年分のみ存在しうる(それより古いデータはtaisyaku.jp非公開)。
    this.gyakuhibuActualTable = new dynamodb.Table(this, 'JQuantsGyakuhibuActualTable', {
      tableName: 'JQuantsGyakuhibuActual',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'rightsDate', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 逆日歩予測(gyakuhibu-forecast-batch)の日次事前計算結果。銘柄行 + 全銘柄横断の
    // プール曲線行(ticker='_POOL_')。毎日全件再計算される派生データでRETAIN必須ではないが、
    // 他テーブルと運用を揃える。
    this.gyakuhibuForecastTable = new dynamodb.Table(this, 'JQuantsGyakuhibuForecastTable', {
      tableName: 'JQuantsGyakuhibuForecast',
      partitionKey: { name: 'ticker', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // TDnet監視バッチ(yutai-tdnet-watch-batch)が検知した優待関連イベント(開始/変更/廃止)の記録。
    // 全件を1パーティションにまとめ(pk固定値'ALL')、eventId(ソートキー)の先頭に開示日を
    // 埋め込むことで、Query+ScanIndexForward:falseだけで日付降順の一覧が取れるようにする
    // (docs/superpowers/specs/2026-09-20-yutai-tdnet-event-design.md)。
    this.yutaiTdnetEventTable = new dynamodb.Table(this, 'JQuantsYutaiTdnetEventTable', {
      tableName: 'JQuantsYutaiTdnetEvent',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'eventId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // 逆日歩予測の精度検証(2026-09-28権利付き最終日)用。予測を凍結後に書き換えられない
    // ことを保証するためObject Lock(Governanceモード)を使う。保持期限は検証プロジェクトの
    // 区切りとして2026-12-31固定(docs/superpowers/specs/2026-09-24-gyakuhibu-forecast-validation-design.md)。
    // Lambdaロールには s3:BypassGovernanceRetention を付与しない(誤って上書き・削除できないように)。
    this.gyakuhibuValidationBucket = new s3.Bucket(this, 'GyakuhibuValidationBucket', {
      objectLockEnabled: true,
      objectLockDefaultRetention: s3.ObjectLockRetention.governance(
        cdk.Duration.days(validationRetentionDays(new Date())),
      ),
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const priceBatchFn = new nodejs.NodejsFunction(this, 'PriceBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'price-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      // SoftHompoの日次ファイル(東証全銘柄分)を直近7日分取り、優待銘柄の行だけ書く。
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      // 失敗時に7日分の取得を3回繰り返して個人サイトへの負荷が増えるのを避けるため、Lambdaの非同期リトライ
      // (既定2回)を無効にする。取り直しは翌営業日の7日分の取り直しに任せる
      retryAttempts: 0,
      // AWS SDK v3はNode.js 20系ランタイムに同梱されているためバンドルしない
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        TABLE_NAME: this.stockPricesTable.tableName,
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
      },
    });

    this.stockPricesTable.grantWriteData(priceBatchFn);
    this.yutaiMasterTable.grantReadData(priceBatchFn);

    // SoftHompoは前営業日分を翌営業日の朝(8:30ごろ)に公表する。平日JST 09:30 = UTC 00:30。
    new events.Rule(this, 'PriceBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '30', hour: '0', weekDay: 'MON-FRI' }),
      targets: [new targets.LambdaFunction(priceBatchFn, { retryAttempts: 0 })],
    });

    // 2日連続で失敗(エラーが出た日が2日続く)したらメールで知らせる。実行が無い日は欠測扱いで正常。
    new cloudwatch.Alarm(this, 'PriceBatchErrorsAlarm', {
      metric: priceBatchFn.metricErrors({ period: cdk.Duration.days(1), statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: '株価バッチ(SoftHompo)が2日連続で失敗',
    }).addAlarmAction(new cloudwatch_actions.SnsAction(this.batchAlarmTopic));

    const marginBalanceBatchFn = new nodejs.NodejsFunction(this, 'MarginBalanceBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'margin-balance-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      // EventBridgeからの非同期invokeでLambdaが関数エラー時に自動で再実行する既定(2回)を無効にする。
      // ターゲット側のretryAttemptsとは別の設定(下のスケジュールのコメント参照)
      retryAttempts: 0,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        MARGIN_BALANCE_TABLE_NAME: this.marginBalanceTable.tableName,
        REQUEST_INTERVAL_MS: '1000',
        MAX_DATES_PER_RUN: '40',
      },
    });

    // 貸借区分(marginName)をtaisyaku.jpのCSVから更新するため、優待マスタは読み書き
    this.yutaiMasterTable.grantReadWriteData(marginBalanceBatchFn);
    this.marginBalanceTable.grantReadWriteData(marginBalanceBatchFn);

    // taisyaku.jpの公表時刻は未確定(Task 0)。JST平日19:15 = UTC 10:15。毎回カーソル日を取り直して
    // 遅れた公表・訂正を拾う。GyakuhibuHistoryBatchSchedule(UTC 10:00、同じtaisyaku.jpを叩く)の15分後に
    // 開始する(別セッションなので実行が重なっても負荷が増えるだけ)。GyakuhibuForecastBatchSchedule(UTC 10:40)
    // より前に終わる時刻(タイムアウト14分で最遅10:29)。
    // リトライは2層あり、どちらも無効にする。(1) EventBridgeの配信リトライ(ターゲットのretryAttempts)は
    // Lambdaへの配信失敗時の再送だけを止める。(2) EventBridgeはLambdaを非同期invokeするので、関数エラー時の
    // Lambda側の非同期リトライ(既定2回)は関数のretryAttempts(EventInvokeConfig)で止める。これを残すと
    // 失敗した回が最大3回走り、taisyaku.jpへの負荷が3倍になって予測バッチの時刻を越えうる。
    // 取り直しは翌営業日の実行に任せる(カーソル日から取り直すので取りこぼさない)。
    new events.Rule(this, 'MarginBalanceBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '15', hour: '10', weekDay: 'MON-FRI' }),
      targets: [new targets.LambdaFunction(marginBalanceBatchFn, { retryAttempts: 0 })],
    });

    // 2日連続で失敗(エラーが出た日が2日続く)したらメールで知らせる。実行が無い日は欠測扱いで正常。
    new cloudwatch.Alarm(this, 'MarginBalanceBatchErrorsAlarm', {
      metric: marginBalanceBatchFn.metricErrors({ period: cdk.Duration.days(1), statistic: 'Sum' }),
      threshold: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: '信用残バッチ(taisyaku.jp)が2日連続で失敗',
    }).addAlarmAction(new cloudwatch_actions.SnsAction(this.batchAlarmTopic));

    const gyakuhibuHistoryBatchFn = new nodejs.NodejsFunction(this, 'GyakuhibuHistoryBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'gyakuhibu-history-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
      },
    });

    this.yutaiMasterTable.grantReadData(gyakuhibuHistoryBatchFn);
    this.gyakuhibuActualTable.grantReadWriteData(gyakuhibuHistoryBatchFn);

    new events.Rule(this, 'GyakuhibuHistoryBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '10' }),
      targets: [new targets.LambdaFunction(gyakuhibuHistoryBatchFn)],
    });

    const yutaiMasterSyncBatchFn = new nodejs.NodejsFunction(this, 'YutaiMasterSyncBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'yutai-master-sync-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      // kabuyutai.comの月別一覧ページ(12ヶ月×数ページ)を礼儀正しい間隔で走査するため長め。
      // EventBridgeスケジュールは持たず、初回構築時・取りこぼし確認時に手動invokeする運用。
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
      },
    });

    this.yutaiMasterTable.grantWriteData(yutaiMasterSyncBatchFn);

    const yutaiTdnetWatchBatchFn = new nodejs.NodejsFunction(this, 'YutaiTdnetWatchBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'yutai-tdnet-watch-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        YUTAI_TDNET_EVENT_TABLE_NAME: this.yutaiTdnetEventTable.tableName,
      },
    });

    this.yutaiMasterTable.grantWriteData(yutaiTdnetWatchBatchFn);
    // 新規登録(start) vs 既存更新(update)の判定にJQuantsYutaiMasterの既存有無を読むため、
    // write専用だったこのLambdaにread権限も追加する。
    this.yutaiMasterTable.grantReadData(yutaiTdnetWatchBatchFn);
    this.yutaiTdnetEventTable.grantWriteData(yutaiTdnetWatchBatchFn);

    // TDnetの直近開示から株主優待関連の新設・変更・廃止を検知する。既存の週次バッチ
    // (MarginBalanceBatchSchedule: 平日10:15 UTC)と重ならない時間帯。JST 月曜21:00 = UTC 月曜12:00。
    new events.Rule(this, 'YutaiTdnetWatchBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '12', weekDay: 'MON' }),
      targets: [new targets.LambdaFunction(yutaiTdnetWatchBatchFn)],
    });

    const yutaiRiskPrecomputeBatchFn = new nodejs.NodejsFunction(this, 'YutaiRiskPrecomputeBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'yutai-risk-precompute-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        TABLE_NAME: this.stockPricesTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
      },
    });

    this.yutaiMasterTable.grantReadWriteData(yutaiRiskPrecomputeBatchFn);
    this.stockPricesTable.grantReadData(yutaiRiskPrecomputeBatchFn);
    this.gyakuhibuActualTable.grantReadData(yutaiRiskPrecomputeBatchFn);

    // 優待一覧の最大逆日歩などを事前計算し、reference-apiでの逐次クエリ(銘柄数に比例して
    // 増える)を無くす。JST 18:20 = UTC 09:20。前営業日の終値を使う(終値は平日JST 09:30のPriceBatchFunctionが書く)。
    // 株価からRSI(14)も計算して優待マスタに書き戻す。
    new events.Rule(this, 'YutaiRiskPrecomputeBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '20', hour: '9' }),
      targets: [new targets.LambdaFunction(yutaiRiskPrecomputeBatchFn)],
    });

    const yutaiDetailSyncBatchFn = new nodejs.NodejsFunction(this, 'YutaiDetailSyncBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'yutai-detail-sync-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      // 1銘柄1リクエスト/秒。最大バケット(3000台・274件)で約5分なので14分で足りる
      // (待機はページ取得と並行に数えるので、1件あたり約1秒。lambda/yutai-detail-sync-batch
      // の待機計算を参照)。残り時間が尽きる手前でハンドラ側が打ち切るため、
      // タイムアウトには到達しない設計。
      timeout: cdk.Duration.minutes(14),
      memorySize: 256,
      // kabuyutai.comへの1リクエスト/秒という上限を構造として担保する。Mapは直列なので
      // 設計どおりの経路では多重起動しないが、失敗したと思った実行を運用者が重ねて
      // 起動した場合や、実行中に単一銘柄モードを手で叩いた場合に秒2リクエストになる。
      // 2つ目の呼び出しはLambda.TooManyRequestsExceptionとして表に出る(黙って倍速に
      // ならない)。
      reservedConcurrentExecutions: 1,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
      },
    });

    this.yutaiMasterTable.grantReadWriteData(yutaiDetailSyncBatchFn);

    // 1,642銘柄を1リクエスト/秒で直列処理すると約33分かかり、Lambdaの15分制限を
    // 超える。銘柄コード先頭1桁で9バケットに分けて1つずつ回す。
    //
    // maxConcurrencyは必ず1。並列にするとkabuyutai.comへ秒9リクエストを送ることに
    // なり、各Lambda内の1リクエスト/秒ガードが無意味になる。Mapは15分制限の回避の
    // ためだけに使っており、速くするためではない。
    const detailSyncBucket = new stepfunctions_tasks.LambdaInvoke(this, 'YutaiDetailSyncBucket', {
      lambdaFunction: yutaiDetailSyncBatchFn,
      payload: stepfunctions.TaskInput.fromJsonPathAt('$'),
      // バケットの戻り値を次の状態に渡さない(Step Functionsのペイロード上限に
      // 無駄にカウントされないようにする)。
      resultPath: stepfunctions.JsonPath.DISCARD,
    });

    // リトライはLambdaInvokeがコンストラクタで登録する既定のリトライヤー
    // (Lambda.ClientExecutionTimeoutException / ServiceException / AWSLambdaException /
    // SdkClientException を2秒 × 6回)に任せる。Step Functionsは最初に一致した
    // リトライヤーだけを使うため、ここで同じエラー名を並べても後ろに置かれて効かない。
    //
    // 一方、Lambda自体のタイムアウトはLambda.Unknownとして表に出て、どのリトライヤーにも
    // 一致しない。タイムアウトしたバケットは実行ごと失敗し、後続のバケットは走らない
    // (運用上はステートマシンを再実行する。conditionCheckedAtにより冪等なので
    // 成功済みの銘柄は取り直されない)。ハンドラ側が残り時間で自分を打ち切るのは
    // このためで、retryOnServiceExceptions: falseにはしない — falseにすると
    // 誰も検討していない30秒 × 3回のポリシーが代わりに有効になる。
    // バケットの一覧はPassステートで状態に注入し、MapはItemsPathで参照する。
    // `ProvideItems.jsonArray`(Itemsフィールド)はJSONata専用で、既定のJSONPathでは
    // サービス側が「The QueryLanguage is set to 'JSONPath', but field 'Items' is only
    // supported for the 'JSONata' QueryLanguage」で作成を拒否する(2026-10-02に実際の
    // デプロイで判明)。synthもCDKのユニットテストも通ってしまうため、ここはCDKのAPIが
    // 存在するかではなくStep Functions側のスキーマに合わせる必要がある。
    const detailSyncSeed = new stepfunctions.Pass(this, 'YutaiDetailSyncSeed', {
      // 1000台〜9000台。再実行はconditionCheckedAtにより冪等で、成功済みの銘柄は
      // 取り直されない。
      result: stepfunctions.Result.fromObject({
        buckets: ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((codePrefix) => ({ codePrefix })),
      }),
    });

    const detailSyncMap = new stepfunctions.Map(this, 'YutaiDetailSyncBuckets', {
      itemsPath: '$.buckets',
      maxConcurrency: 1,
    });
    detailSyncMap.itemProcessor(detailSyncBucket);

    const detailSyncStateMachine = new stepfunctions.StateMachine(this, 'YutaiDetailSyncStateMachine', {
      stateMachineName: 'JQuantsYutaiDetailSync',
      definitionBody: stepfunctions.DefinitionBody.fromChainable(detailSyncSeed.next(detailSyncMap)),
      // 9バケット直列で約33分。リトライ込みでも余裕を持たせる。
      timeout: cdk.Duration.hours(2),
    });

    // TDnetバッチ(YutaiTdnetWatchBatchSchedule: 月曜 UTC 12:00)がconditionCheckedAtを消した銘柄を、
    // 翌日に取り直す。JST 火曜21:00 = UTC 火曜12:00で、kabuyutai.comを叩く他の処理と重ならない。
    // 対象選定(未取得 or 90日超)はハンドラ側なので入力は空でよい。通常週は数十件で1分程度、
    // 90日のクールダウンが一斉に切れる週は全件(約33分)になるが、ステートマシンのタイムアウト(2時間)に収まる。
    new events.Rule(this, 'YutaiDetailSyncSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '12', weekDay: 'TUE' }),
      targets: [new targets.SfnStateMachine(detailSyncStateMachine)],
    });

    const gyakuhibuForecastBatchFn = new nodejs.NodejsFunction(this, 'GyakuhibuForecastBatchFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'gyakuhibu-forecast-batch', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 1024,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
        MARGIN_BALANCE_TABLE_NAME: this.marginBalanceTable.tableName,
        GYAKUHIBU_FORECAST_TABLE_NAME: this.gyakuhibuForecastTable.tableName,
      },
    });

    this.yutaiMasterTable.grantReadData(gyakuhibuForecastBatchFn);
    this.gyakuhibuActualTable.grantReadData(gyakuhibuForecastBatchFn);
    this.marginBalanceTable.grantReadData(gyakuhibuForecastBatchFn);
    this.gyakuhibuForecastTable.grantWriteData(gyakuhibuForecastBatchFn);

    // 逆日歩実績(GyakuhibuHistoryBatchSchedule: 毎日10:00 UTC)の後、信用残バッチ(MarginBalanceBatchSchedule:
    // 平日10:15 UTC)の後に走るので当日までの残高を使う。JST 19:40 = UTC 10:40。
    new events.Rule(this, 'GyakuhibuForecastBatchSchedule', {
      schedule: events.Schedule.cron({ minute: '40', hour: '10' }),
      targets: [new targets.LambdaFunction(gyakuhibuForecastBatchFn)],
    });

    const referenceApiFn = new nodejs.NodejsFunction(this, 'ReferenceApiFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'reference-api', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        TABLE_NAME: this.stockPricesTable.tableName,
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        MARGIN_BALANCE_TABLE_NAME: this.marginBalanceTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
        GYAKUHIBU_FORECAST_TABLE_NAME: this.gyakuhibuForecastTable.tableName,
        YUTAI_TDNET_EVENT_TABLE_NAME: this.yutaiTdnetEventTable.tableName,
      },
    });

    this.stockPricesTable.grantReadData(referenceApiFn);
    this.yutaiMasterTable.grantReadData(referenceApiFn);
    this.marginBalanceTable.grantReadData(referenceApiFn);
    this.gyakuhibuActualTable.grantReadData(referenceApiFn);
    this.gyakuhibuForecastTable.grantReadData(referenceApiFn);
    this.yutaiTdnetEventTable.grantReadData(referenceApiFn);

    const referenceApiIntegration = new HttpLambdaIntegration('ReferenceApiIntegration', referenceApiFn);

    // 逆日歩予測の精度検証(2026-09-28権利付き最終日)用スナップショットLambda。既存の
    // 日次予測バッチ(gyakuhibuForecastBatchFn)とは完全に独立した別系統(lambda/gyakuhibu-forecast-validation/)。
    // taisyaku.jpへの1銘柄1秒ペースの逐次フェッチ(約303銘柄・6分強、Task 0実測)を
    // 見込んでtimeoutは既存バッチと同じ14分に余裕を持たせる。
    const gyakuhibuForecastSnapshotFn = new nodejs.NodejsFunction(this, 'ForecastSnapshotFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'gyakuhibu-forecast-validation', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 512,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
        STOCK_PRICES_TABLE_NAME: this.stockPricesTable.tableName,
        VALIDATION_BUCKET_NAME: this.gyakuhibuValidationBucket.bucketName,
      },
    });

    this.yutaiMasterTable.grantReadData(gyakuhibuForecastSnapshotFn);
    this.gyakuhibuActualTable.grantReadData(gyakuhibuForecastSnapshotFn);
    this.stockPricesTable.grantReadData(gyakuhibuForecastSnapshotFn);
    this.gyakuhibuValidationBucket.grantPut(gyakuhibuForecastSnapshotFn);
    this.gyakuhibuValidationBucket.grantRead(gyakuhibuForecastSnapshotFn);

    // scheduler.ScheduleExpression.at(date, timeZone)はdate.toISOString()の文字列(常にUTC
    // 表記)をそのままat(...)リテラルとして使い、timeZoneは「そのリテラルの数字をどのタイム
    // ゾーンの現地時刻として解釈するか」を別途指定する仕組み。つまりdateには「望む現地時刻の
    // 数字をUTCとして偽装したもの」を渡す必要がある(例: JST 20:00を表すには'+09:00'ではなく
    // 'Z'を使い、20:00という数字そのものをUTC表記に埋め込む)。'+09:00'を使うと
    // toISOString()が実時刻のUTC変換(11:00Z)を返してしまい、そこにtimeZone: ASIA_TOKYOを
    // 付けると「JST 11:00」に化けてしまう(意図の20:00から9時間ずれる)。実際に
    // new Date('2026-09-25T20:00:00+09:00').toISOString()が'2026-09-25T11:00:00.000Z'に
    // なることをnode -eで確認済み。
    //
    // スナップショットA(本命判断ポイント)。設計書は9/25 20:00 JSTを想定していたが、デプロイ
    // 自体が20:00頃になる見込みのため、デプロイとの余裕を確保して9/26 00:00 JST(=9/25の
    // 「24:00」)に後ろ倒しした(ユーザー指示、2026-09-25)。rightsDate/variant/asofDateは
    // 変更しない(見る対象データは9/24確報のまま、発火時刻だけをずらす)。9/25終値は
    // Task 0実測で18:03〜18:04 JST頃に反映済みなので、この変更後もタイミング上の余裕は
    // むしろ広がる。1回限りの実行。
    new scheduler.Schedule(this, 'ForecastSnapshotAScheduler', {
      schedule: scheduler.ScheduleExpression.at(new Date('2026-09-26T00:00:00Z'), cdk.TimeZone.ASIA_TOKYO),
      target: new scheduler_targets.LambdaInvoke(gyakuhibuForecastSnapshotFn, {
        input: scheduler.ScheduleTargetInput.fromObject({
          rightsDate: '2026-09-28',
          asofLabel: '2026-09-26T0000JST',
          runId: 'run=1',
          variant: 'final',
          asofDate: '2026-09-24',
        }),
      }),
    });

    // スナップショットB(参考上限、9/28 15:00 JST)。1回限りの実行。
    // 設計書は「9/25確報が15:00時点で出ていれば確報、無ければ速報」という per-ticker
    // フォールバックを想定していたが、9/25(金)夜のリハーサルで実際にticker 9024他307銘柄の
    // 生CSVを確認した結果、当日分の品貸料率・応札ランクは常に空欄(確報は翌営業日になって
    // 初めて入る)ことが再現確認された。9/25の次の営業日は9/28そのものであり、
    // 9/28 11:30〜16:00頃の確報ウィンドウに間に合う想定のため、per-ticker
    // フォールバックは実装せず「常に確報(final)を待つ」に単純化する(ユーザー指示、
    // 2026-09-25、リハーサル結果を報告した上で確認済み)。asofDateは9/25のまま変更しない。
    new scheduler.Schedule(this, 'ForecastSnapshotBScheduler', {
      schedule: scheduler.ScheduleExpression.at(new Date('2026-09-28T15:00:00Z'), cdk.TimeZone.ASIA_TOKYO),
      target: new scheduler_targets.LambdaInvoke(gyakuhibuForecastSnapshotFn, {
        input: scheduler.ScheduleTargetInput.fromObject({
          rightsDate: '2026-09-28',
          asofLabel: '2026-09-28T1500JST',
          runId: 'run=1',
          variant: 'final',
          asofDate: '2026-09-25',
        }),
      }),
    });

    const gyakuhibuForecastActualsFn = new nodejs.NodejsFunction(this, 'ForecastActualsFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'gyakuhibu-forecast-actuals', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.minutes(14),
      memorySize: 512,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        VALIDATION_BUCKET_NAME: this.gyakuhibuValidationBucket.bucketName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
      },
    });

    this.gyakuhibuActualTable.grantReadData(gyakuhibuForecastActualsFn);
    this.gyakuhibuValidationBucket.grantPut(gyakuhibuForecastActualsFn);
    this.gyakuhibuValidationBucket.grantRead(gyakuhibuForecastActualsFn);

    // 実績取得(1回目、2026-09-29 20:00 JST)。1回限りの実行。
    // scheduler.ScheduleExpression.at(date, timeZone)はdate.toISOString()の数字を
    // そのままat(...)リテラルに埋め込み、timeZoneは「その数字をどのタイムゾーンの
    // 現地時刻として解釈するか」を別途指定する仕組み(Task 3(旧)で実装・検証済み)。
    // 望む現地時刻の数字をそのままUTCとして書く('Z'サフィックス、'+09:00'は使わない)。
    new scheduler.Schedule(this, 'ForecastActualsFirstScheduler', {
      schedule: scheduler.ScheduleExpression.at(new Date('2026-09-29T20:00:00Z'), cdk.TimeZone.ASIA_TOKYO),
      target: new scheduler_targets.LambdaInvoke(gyakuhibuForecastActualsFn, {
        input: scheduler.ScheduleTargetInput.fromObject({
          rightsDate: '2026-09-28',
          fetchedLabel: '2026-09-29T2000JST',
        }),
      }),
    });

    // 実績再取得(確報修正・再現性の確認、2026-10-02 20:00 JST)。1回限りの実行。
    new scheduler.Schedule(this, 'ForecastActualsRefetchScheduler', {
      schedule: scheduler.ScheduleExpression.at(new Date('2026-10-02T20:00:00Z'), cdk.TimeZone.ASIA_TOKYO),
      target: new scheduler_targets.LambdaInvoke(gyakuhibuForecastActualsFn, {
        input: scheduler.ScheduleTargetInput.fromObject({
          rightsDate: '2026-09-28',
          fetchedLabel: '2026-10-02T2000JST',
        }),
      }),
    });

    // ビルド成果物を置くだけの静的ホスティング用バケット。セーブデータ等の
    // 永続資産ではないため、他テーブルと違いdestroy時に消えて構わない。
    this.frontendBucket = new s3.Bucket(this, 'FrontendBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
    });

    // 静的ファイルは公開で配信する。バンドルに秘密情報は無く、データは全てAPI側
    // (Cognito JWT authorizer)で守っている。
    // セキュリティ用のレスポンスヘッダー(CSP・HSTS・埋め込み禁止・MIME判定の固定・Referrer)を付ける。
    const frontendHeadersPolicy = new cloudfront.ResponseHeadersPolicy(this, 'FrontendSecurityHeaders', {
      comment: 'J-Quants frontend security headers',
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: frontendContentSecurityPolicy(this.region, COGNITO_DOMAIN_PREFIX),
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        contentTypeOptions: { override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
      },
    });
    this.distribution = new cloudfront.Distribution(this, 'FrontendDistribution', {
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.frontendBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        responseHeadersPolicy: frontendHeadersPolicy,
      },
      // SPA(React Router)のクライアントサイドルーティングのため、
      // 存在しないパスもindex.htmlにフォールバックさせる。
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html' },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });

    // ユーザー別認証(管理者が招待した友人だけが使えるベータ)。
    // 設計: docs/superpowers/specs/2026-10-07-cognito-auth-design.md
    const frontendUrl = `https://${this.distribution.distributionDomainName}/`;
    const localDevUrl = 'http://localhost:5173/';

    // 招待済みユーザーはスタックを作り直しても残す(RETAIN + 削除保護)。
    this.userPool = new cognito.UserPool(this, 'JQuantsUserPool', {
      userPoolName: 'JQuantsUsers',
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      userInvitation: {
        emailSubject: 'J-Quants株価ビューア(ベータ)への招待',
        emailBody:
          'J-Quants株価ビューア(ベータ)に招待されました。<br><br>' +
          'ログインID: {username}<br>仮パスワード: {####}<br><br>' +
          `${frontendUrl} を開いてログインし、初回ログイン時に新しいパスワードを設定してください。`,
      },
    });

    // アクセストークンにemailを足す(既定ではIDトークンにしか入らない)。
    // V2トリガーはEssentialsプラン以上で使える。
    const preTokenGenerationFn = new nodejs.NodejsFunction(this, 'PreTokenGenerationFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'pre-token-generation', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(5),
      memorySize: 128,
      bundling: { externalModules: ['@aws-sdk/*'] },
    });
    this.userPool.addTrigger(
      cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
      preTokenGenerationFn,
      cognito.LambdaVersion.V2_0,
    );

    this.userPool.addDomain('JQuantsUserPoolDomain', {
      cognitoDomain: { domainPrefix: COGNITO_DOMAIN_PREFIX },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    // SPA向け: 認可コード+PKCE、クライアントシークレットなし。
    const userPoolClient = this.userPool.addClient('JQuantsWebClient', {
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [frontendUrl, localDevUrl],
        logoutUrls: [frontendUrl, localDevUrl],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(7),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });

    // 新しいManaged Loginはブランディングが無いとログイン画面が表示されない。
    new cognito.CfnManagedLoginBranding(this, 'JQuantsManagedLoginBranding', {
      userPoolId: this.userPool.userPoolId,
      clientId: userPoolClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    // claude.aiのカスタムコネクタ(逆日歩予測MCP)用。claude.aiはサーバー側でトークン交換するので
    // シークレットありのconfidentialクライアントにする。CognitoはDynamic Client Registration非対応のため、
    // クライアントIDとシークレットはコネクタの詳細設定に手で入れる。
    const mcpClient = this.userPool.addClient('JQuantsClaudeMcpClient', {
      userPoolClientName: 'JQuantsClaudeMcpClient',
      generateSecret: true,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(7),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
    });
    new cognito.CfnManagedLoginBranding(this, 'JQuantsClaudeMcpManagedLoginBranding', {
      userPoolId: this.userPool.userPoolId,
      clientId: mcpClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });

    const cognitoDomainUrl = `https://${COGNITO_DOMAIN_PREFIX}.auth.${cdk.Aws.REGION}.amazoncognito.com`;
    const mcpServerFn = new nodejs.NodejsFunction(this, 'McpServerFunction', {
      entry: path.join(__dirname, '..', 'lambda', 'mcp-server', 'index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      bundling: { externalModules: ['@aws-sdk/*'] },
      environment: {
        USER_POOL_ID: this.userPool.userPoolId,
        MCP_CLIENT_ID: mcpClient.userPoolClientId,
        COGNITO_DOMAIN_URL: cognitoDomainUrl,
        // 自分のCognito subだけを通す(データ規約上、個人利用に限るため)。カンマ区切り。'none'なら誰も通さない。
        MCP_ALLOWED_SUBS: ssm.StringParameter.valueForStringParameter(this, MCP_ALLOWED_SUBS_PARAMETER_NAME),
        YUTAI_MASTER_TABLE_NAME: this.yutaiMasterTable.tableName,
        GYAKUHIBU_FORECAST_TABLE_NAME: this.gyakuhibuForecastTable.tableName,
        GYAKUHIBU_ACTUAL_TABLE_NAME: this.gyakuhibuActualTable.tableName,
        MARGIN_BALANCE_TABLE_NAME: this.marginBalanceTable.tableName,
      },
    });
    this.yutaiMasterTable.grantReadData(mcpServerFn);
    this.gyakuhibuForecastTable.grantReadData(mcpServerFn);
    this.gyakuhibuActualTable.grantReadData(mcpServerFn);
    this.marginBalanceTable.grantReadData(mcpServerFn);
    const mcpIntegration = new HttpLambdaIntegration('McpServerIntegration', mcpServerFn);

    // 全ルートでアクセストークンの署名・有効期限・client_idを検証する(Lambda不要)。
    // IDは旧Lambdaオーソライザー('ApiAuthorizer')と変える。同じIDだとCloudFormationが既存の
    // オーソライザーをJWT型へその場で更新しようとし、旧設定のキャッシュTTL(JWTでは使えない)
    // が残って失敗するため、別リソースとして作り直させる。
    const apiAuthorizer = new HttpUserPoolAuthorizer('CognitoAuthorizer', this.userPool, {
      userPoolClients: [userPoolClient],
    });

    // フロント(CloudFront配信)からのブラウザアクセスのみ許可。ローカル開発用にVite既定ポートも許可する。
    this.api = new apigwv2.HttpApi(this, 'JQuantsApi', {
      apiName: 'JQuants Reference API',
      defaultAuthorizer: apiAuthorizer,
      corsPreflight: {
        allowOrigins: [`https://${this.distribution.distributionDomainName}`, 'http://localhost:5173'],
        allowMethods: [apigwv2.CorsHttpMethod.GET],
        allowHeaders: ['Content-Type', 'Authorization'],
      },
    });
    // HttpApiが作る既定ステージ($default)は回数上限を受け取らないので、L1で全ルートの既定値を設定する
    // (MCPのルートは下で個別に低くする)。
    const defaultStage = this.api.defaultStage?.node.defaultChild as apigwv2.CfnStage;
    defaultStage.defaultRouteSettings = {
      throttlingRateLimit: API_THROTTLE.rateLimit,
      throttlingBurstLimit: API_THROTTLE.burstLimit,
    };

    this.api.addRoutes({
      path: '/tickers/{ticker}/prices',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });
    // 優待クロス一覧はGET /yutai/forecastに一本化した(旧GET /yutaiは2026-10に削除)。
    this.api.addRoutes({
      path: '/yutai/tdnet-events',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });
    this.api.addRoutes({
      path: '/yutai/{ticker}',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });
    this.api.addRoutes({
      path: '/yutai/{ticker}/margin-trend',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });
    this.api.addRoutes({
      path: '/yutai/forecast',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });
    this.api.addRoutes({
      path: '/yutai/{ticker}/forecast',
      methods: [apigwv2.HttpMethod.GET],
      integration: referenceApiIntegration,
    });

    // MCPとOAuthメタデータはオーソライザー無し。認証はLambda内で行う(JWTオーソライザーは401に
    // WWW-Authenticateを付けられず、claude.aiのOAuth検出が始まらないため)。
    const noAuth = new apigwv2.HttpNoneAuthorizer();
    const noAuthRoutes = this.api.addRoutes({ path: '/mcp', methods: [apigwv2.HttpMethod.POST, apigwv2.HttpMethod.GET], integration: mcpIntegration, authorizer: noAuth });
    for (const metadataPath of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
    ]) {
      noAuthRoutes.push(...this.api.addRoutes({ path: metadataPath, methods: [apigwv2.HttpMethod.GET], integration: mcpIntegration, authorizer: noAuth }));
    }
    // ログイン不要のルート(認証前でもLambdaまで届く)だけ低い上限にする。ステージが参照するルートが
    // 先に作られている必要があるので、ステージをルートの後に作らせる。
    // HttpRouteはルートキーを公開しないので、L1(CfnRoute)のrouteKey('POST /mcp'など)を使う。
    defaultStage.routeSettings = Object.fromEntries(noAuthRoutes.map((route) => [
      (route.node.defaultChild as apigwv2.CfnRoute).routeKey,
      { ThrottlingRateLimit: MCP_THROTTLE.rateLimit, ThrottlingBurstLimit: MCP_THROTTLE.burstLimit },
    ]));
    for (const route of noAuthRoutes) defaultStage.node.addDependency(route);

    // 全Lambdaのロググループ(/aws/lambda/<関数名>、Lambdaが自動で作った既存のもの)に保存期間を設定する。
    // logRetentionプロパティは非推奨で、logGroupに差し替えると既存のログと別のロググループになるため、
    // 既存のロググループに保存期間を付けるLogRetentionを関数ごとに置く。
    // LogRetention自身もLambdaを作るので、先に一覧を取ってから置く。
    const appFunctions = this.node.findAll().filter((c): c is lambda.Function => c instanceof lambda.Function);
    for (const fn of appFunctions) {
      new logs.LogRetention(fn, 'LogRetention', {
        logGroupName: `/aws/lambda/${fn.functionName}`,
        retention: LAMBDA_LOG_RETENTION,
      });
    }

    new cdk.CfnOutput(this, 'ApiEndpoint', { value: this.api.apiEndpoint });
    new cdk.CfnOutput(this, 'FrontendUrl', { value: `https://${this.distribution.distributionDomainName}` });
    new cdk.CfnOutput(this, 'FrontendBucketName', { value: this.frontendBucket.bucketName });
    new cdk.CfnOutput(this, 'GyakuhibuValidationBucketName', { value: this.gyakuhibuValidationBucket.bucketName });
    new cdk.CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    // フロントの.env(VITE_COGNITO_*)に設定する値。
    new cdk.CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'CognitoDomain', { value: cognitoDomainUrl });
    new cdk.CfnOutput(this, 'McpEndpoint', { value: `${this.api.apiEndpoint}/mcp` });
    new cdk.CfnOutput(this, 'McpClientId', { value: mcpClient.userPoolClientId });
  }
}
