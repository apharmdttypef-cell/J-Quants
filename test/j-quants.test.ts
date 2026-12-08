import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'fs';
import * as path from 'path';
import { JQuantsStack, validationRetentionDays } from '../lib/j-quants-stack';

// 共有パスワード(APP_PASSWORD)は廃止済み。スタックの合成に環境変数は不要
// (通知先メールはSSM Parameter Storeからデプロイ時に解決される)。

function synth() {
  const app = new cdk.App();
  const stack = new JQuantsStack(app, 'TestStack');
  return Template.fromStack(stack);
}

// テスト合成は1ファイルで何度も走ると遅い(全Lambdaをesbuildで束ねる)ので、
// 認証まわりの検証は1回の合成にまとめる。
describe('Cognito user authentication', () => {
  let template: Template;
  beforeAll(() => {
    template = synth();
  });

  test('the user pool is invite-only, email sign-in, protected from deletion, and retained', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      AdminCreateUserConfig: Match.objectLike({ AllowAdminCreateUserOnly: true }),
      UsernameAttributes: ['email'],
      DeletionProtection: 'ACTIVE',
      UserPoolTier: 'ESSENTIALS',
    });
    template.hasResource('AWS::Cognito::UserPool', { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' });
  });

  test('a V2 Pre Token Generation trigger adds email to the access token', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      LambdaConfig: {
        PreTokenGenerationConfig: { LambdaArn: Match.anyValue(), LambdaVersion: 'V2_0' },
      },
    });
    // Cognitoがトリガーを呼べること
    template.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 'cognito-idp.amazonaws.com',
    });
  });

  test('the SPA client uses the authorization code flow without a secret, and allows the CloudFront and local dev URLs', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email']),
      EnableTokenRevocation: true,
      PreventUserExistenceErrors: 'ENABLED',
      CallbackURLs: Match.arrayWith(['http://localhost:5173/']),
      LogoutURLs: Match.arrayWith(['http://localhost:5173/']),
    });
    // CloudFrontのドメインは合成時にはトークンなので、文字列化して含まれることを見る
    const clients = template.findResources('AWS::Cognito::UserPoolClient');
    const callbackJson = JSON.stringify(Object.values(clients).map((c) => (c as { Properties: { CallbackURLs: unknown } }).Properties.CallbackURLs));
    expect(callbackJson).toContain('FrontendDistribution');
  });

  test('the managed login domain uses the beta prefix and has default branding', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: 'jquants-beta-vqvfk',
      ManagedLoginVersion: 2,
    });
    // 新しいManaged Loginはブランディングが無いとログイン画面が表示されない
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', { UseCognitoProvidedValues: true });
  });

  const MCP_ROUTE_KEYS = [
    'POST /mcp', 'GET /mcp',
    'GET /.well-known/oauth-protected-resource', 'GET /.well-known/oauth-protected-resource/mcp',
    'GET /.well-known/oauth-authorization-server', 'GET /.well-known/openid-configuration',
  ];
  test('only the MCP and OAuth metadata routes skip the JWT authorizer', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', { AuthorizerType: 'JWT' });
    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map(
      (r) => (r as { Properties: { RouteKey: string; AuthorizationType?: string; AuthorizerId?: unknown } }).Properties);
    const open = routes.filter((p) => p.AuthorizationType !== 'JWT').map((p) => p.RouteKey).sort();
    expect(open).toEqual([...MCP_ROUTE_KEYS].sort());
    for (const p of routes.filter((r) => !MCP_ROUTE_KEYS.includes(r.RouteKey))) {
      expect(p.AuthorizationType).toBe('JWT');
      expect(p.AuthorizerId).toBeDefined();
    }
  });

  test('the Claude MCP client has a secret, the code flow, and the claude.ai callbacks', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'JQuantsClaudeMcpClient',
      GenerateSecret: true,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: Match.arrayWith(['openid', 'email']),
      CallbackURLs: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
      EnableTokenRevocation: true,
      PreventUserExistenceErrors: 'ENABLED',
    });
    // ブランディングはクライアントごとに要る(無いとログイン画面が出ない)
    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 2);
  });

  test('the MCP Lambda gets the Cognito settings and the allowed subs from SSM', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({
        USER_POOL_ID: Match.anyValue(), MCP_CLIENT_ID: Match.anyValue(), COGNITO_DOMAIN_URL: Match.anyValue(),
        MCP_ALLOWED_SUBS: Match.anyValue(), YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        GYAKUHIBU_FORECAST_TABLE_NAME: Match.anyValue(), GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
        MARGIN_BALANCE_TABLE_NAME: Match.anyValue(),
      }) },
    });
    const params = template.findParameters('*');
    expect(JSON.stringify(params)).toContain('/j-quants/mcp-allowed-subs');
  });

  test('outputs the MCP endpoint and client id', () => {
    expect(Object.keys(template.findOutputs('*'))).toEqual(expect.arrayContaining(['McpEndpoint', 'McpClientId']));
  });

  test('CORS accepts the Authorization header and no longer the shared-password header', () => {
    const apis = template.findResources('AWS::ApiGatewayV2::Api');
    const allowHeaders = Object.values(apis).flatMap(
      (a) => (a as { Properties: { CorsConfiguration?: { AllowHeaders?: string[] } } }).Properties.CorsConfiguration?.AllowHeaders ?? [],
    );
    expect(allowHeaders).toContain('Authorization');
    expect(allowHeaders).not.toContain('x-app-password');
  });

  test('the shared-password pieces are gone (CloudFront Basic auth, authorizer Lambda, password secret)', () => {
    template.resourceCountIs('AWS::CloudFront::Function', 0);
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    const names = Object.values(secrets).map((s) => (s as { Properties: { Name?: string } }).Properties.Name);
    expect(names).not.toContain('JQuantsAppPassword');
    const functions = template.findResources('AWS::Lambda::Function');
    expect(Object.keys(functions).some((id) => id.startsWith('AuthorizerFunction'))).toBe(false);
  });

  test('outputs what the frontend needs to configure the login', () => {
    const outputs = template.findOutputs('*');
    expect(Object.keys(outputs)).toEqual(expect.arrayContaining(['UserPoolId', 'UserPoolClientId', 'CognitoDomain']));
    expect(JSON.stringify(outputs.CognitoDomain.Value)).toContain('jquants-beta-vqvfk.auth.');
  });
});

test('creates the JQuantsStockPrices table with ticker/date key and RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsStockPrices',
    KeySchema: [
      { AttributeName: 'ticker', KeyType: 'HASH' },
      { AttributeName: 'date', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  });
  template.hasResource('AWS::DynamoDB::Table', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
  });
});

test('creates the JQuantsFinancialSummary table with ticker/discDate key and RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsFinancialSummary',
    KeySchema: [
      { AttributeName: 'ticker', KeyType: 'HASH' },
      { AttributeName: 'discDate', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  });
});

test('creates a private S3 bucket and CloudFront distribution for the frontend, with SPA fallback', () => {
  const template = synth();

  template.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: Match.objectLike({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
    }),
  });

  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: Match.objectLike({
      DefaultRootObject: 'index.html',
      CustomErrorResponses: Match.arrayWith([
        Match.objectLike({ ErrorCode: 404, ResponseCode: 200, ResponsePagePath: '/index.html' }),
      ]),
    }),
  });
});

test('does not create a JQuantsWatchlist table (watchlist feature removed)', () => {
  const template = synth();

  const resources = template.findResources('AWS::DynamoDB::Table');
  const tableNames = Object.values(resources).map((r) => (r as { Properties: { TableName: string } }).Properties.TableName);
  expect(tableNames).not.toContain('JQuantsWatchlist');
});

test('no longer keeps a J-Quants API key secret (nothing calls J-Quants)', () => {
  const template = synth();

  const secrets = template.findResources('AWS::SecretsManager::Secret');
  const names = Object.values(secrets).map((s) => (s as { Properties: { Name?: string } }).Properties.Name);
  expect(names).not.toContain('JQuantsApiKey');

  const functions = template.findResources('AWS::Lambda::Function');
  const envVars = Object.values(functions).flatMap((f) =>
    Object.keys((f as { Properties: { Environment?: { Variables?: Record<string, unknown> } } }).Properties.Environment?.Variables ?? {}),
  );
  expect(envVars).not.toContain('SECRET_ARN');
});

test('creates the price batch Lambda wired to the price/yutai tables (not financial, no J-Quants key) and a weekday morning schedule', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Runtime: 'nodejs22.x',
    Environment: {
      Variables: Match.exact({
        TABLE_NAME: Match.anyValue(),
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
      }),
    },
  });
  // SoftHompoは前営業日分を翌朝に公表する。平日JST 09:30 = UTC 00:30
  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(30 0 ? * MON-FRI *)',
    State: 'ENABLED',
    // 失敗時に7日分の取得を3回繰り返さない(取り直しは翌営業日に任せる)
    Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 0 } })],
  });
  template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
    FunctionName: { Ref: Match.stringLikeRegexp('PriceBatchFunction') },
    MaximumRetryAttempts: 0,
  });

  const rules = template.findResources('AWS::Events::Rule');
  const scheduleExpressions = Object.values(rules).map(
    (r) => (r as { Properties?: { ScheduleExpression?: string } }).Properties?.ScheduleExpression,
  );
  expect(scheduleExpressions).not.toContain('cron(0 9 * * ? *)');

  const policies = template.findResources('AWS::IAM::Policy');
  const priceBatchPolicies = Object.entries(policies).filter(([name]) => name.startsWith('PriceBatchFunction'));
  expect(priceBatchPolicies.length).toBeGreaterThan(0);
  const priceBatchCanReadSecret = priceBatchPolicies
    .flatMap(([, p]) => (p as { Properties: { PolicyDocument: { Statement: Array<{ Action: string | string[] }> } } }).Properties.PolicyDocument.Statement)
    .some((stmt) => (Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action]).includes('secretsmanager:GetSecretValue'));
  expect(priceBatchCanReadSecret).toBe(false);
});

test('notifies by email when the price batch fails two days in a row', () => {
  const template = synth();

  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Namespace: 'AWS/Lambda',
    MetricName: 'Errors',
    Statistic: 'Sum',
    Period: 86400,
    EvaluationPeriods: 2,
    DatapointsToAlarm: 2,
    Threshold: 1,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    TreatMissingData: 'notBreaching',
    AlarmDescription: '株価バッチ(SoftHompo)が2日連続で失敗',
    AlarmActions: [{ Ref: Match.stringLikeRegexp('JQuantsBatchAlarmTopic') }],
    Dimensions: [{ Name: 'FunctionName', Value: { Ref: Match.stringLikeRegexp('PriceBatchFunction') } }],
  });
});

test('no longer runs a financial summary batch, but keeps the table', () => {
  const template = synth();

  const functions = template.findResources('AWS::Lambda::Function');
  expect(Object.keys(functions).some((id) => id.startsWith('FinancialSummaryBatchFunction'))).toBe(false);
  const envVars = Object.values(functions).flatMap((f) =>
    Object.keys((f as { Properties: { Environment?: { Variables?: Record<string, unknown> } } }).Properties.Environment?.Variables ?? {}),
  );
  expect(envVars).not.toContain('FINANCIAL_TABLE_NAME');

  const rules = template.findResources('AWS::Events::Rule');
  const scheduleExpressions = Object.values(rules).map(
    (r) => (r as { Properties?: { ScheduleExpression?: string } }).Properties?.ScheduleExpression,
  );
  expect(scheduleExpressions).not.toContain('cron(0 11 ? * MON *)');

  template.hasResourceProperties('AWS::DynamoDB::Table', { TableName: 'JQuantsFinancialSummary' });
});

test('creates the HTTP API with the price and yutai routes', () => {
  const template = synth();

  template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
    ProtocolType: 'HTTP',
  });

  const routeKeys = [
    'GET /tickers/{ticker}/prices',
    'GET /yutai/{ticker}',
    'GET /yutai/{ticker}/margin-trend',
    'GET /yutai/forecast',
    'GET /yutai/{ticker}/forecast',
    'GET /yutai/tdnet-events',
  ];
  for (const routeKey of routeKeys) {
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: routeKey });
  }

  const routes = template.findResources('AWS::ApiGatewayV2::Route');
  const actualRouteKeys = Object.values(routes).map((r) => (r as { Properties: { RouteKey: string } }).Properties.RouteKey);
  expect(actualRouteKeys).not.toContain('GET /tickers');
  expect(actualRouteKeys).not.toContain('POST /tickers');
  expect(actualRouteKeys).not.toContain('DELETE /tickers/{ticker}');
  // 優待クロス一覧はGET /yutai/forecastに一本化した
  expect(actualRouteKeys).not.toContain('GET /yutai');
  // 財務サマリーは廃止した
  expect(actualRouteKeys).not.toContain('GET /tickers/{ticker}/summary');
});

test('creates the JQuantsYutaiMaster table with ticker key and RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsYutaiMaster',
    KeySchema: [{ AttributeName: 'ticker', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
  });
});

test('creates the JQuantsMarginBalance table with ticker/date key', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsMarginBalance',
    KeySchema: [
      { AttributeName: 'ticker', KeyType: 'HASH' },
      { AttributeName: 'date', KeyType: 'RANGE' },
    ],
  });
});

test('creates the JQuantsGyakuhibuActual table with ticker/rightsDate key', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsGyakuhibuActual',
    KeySchema: [
      { AttributeName: 'ticker', KeyType: 'HASH' },
      { AttributeName: 'rightsDate', KeyType: 'RANGE' },
    ],
  });
});

test('creates the margin balance batch Lambda wired to the yutai and margin tables, on a weekday evening schedule without the J-Quants secret', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Timeout: 840, // 14 minutes in seconds
    Environment: {
      Variables: Match.exact({
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        MARGIN_BALANCE_TABLE_NAME: Match.anyValue(),
        REQUEST_INTERVAL_MS: '1000',
        MAX_DATES_PER_RUN: '40',
      }),
    },
  });
  // JST平日19:15 = UTC 10:15
  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(15 10 ? * MON-FRI *)',
    State: 'ENABLED',
    // 失敗時の非同期リトライ(既定2回)でtaisyaku.jpへの負荷が3倍になり、予測バッチの時刻まで
    // 長引きうるため再試行しない。取り直しは翌営業日の実行に任せる
    Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 0 } })],
  });
  // EventBridgeはLambdaを非同期invokeするため、Lambda側の非同期リトライ(既定2回)も無効にする
  template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
    FunctionName: { Ref: Match.stringLikeRegexp('MarginBalanceBatchFunction') },
    MaximumRetryAttempts: 0,
  });
  const rules = template.findResources('AWS::Events::Rule');
  const scheduleExpressions = Object.values(rules).map(
    (r) => (r as { Properties?: { ScheduleExpression?: string } }).Properties?.ScheduleExpression,
  );
  expect(scheduleExpressions).not.toContain('cron(30 8 ? * MON-FRI *)');

  const statements = Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([name]) => name.includes('MarginBalanceBatch'))
    .flatMap(
      ([, p]) =>
        (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: unknown }> } } })
          .Properties?.PolicyDocument?.Statement ?? [],
    )
    .map((stmt) => ({
      actions: Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [],
      resourceStr: JSON.stringify(stmt.Resource ?? ''),
    }));
  expect(statements.length).toBeGreaterThan(0);
  // J-Quantsのシークレットは読めない
  expect(statements.some((s) => s.actions.includes('secretsmanager:GetSecretValue'))).toBe(false);
  // 優待マスタは貸借区分(marginName)を更新するので読み書きできる
  const masterActions = statements.filter((s) => s.resourceStr.includes('YutaiMaster')).flatMap((s) => s.actions);
  expect(masterActions.some((a) => a.includes('Scan'))).toBe(true);
  expect(masterActions.some((a) => a.includes('UpdateItem'))).toBe(true);
  // 信用残テーブルは読み書きできる
  const marginActions = statements.filter((s) => s.resourceStr.includes('MarginBalance')).flatMap((s) => s.actions);
  expect(marginActions.some((a) => a.includes('BatchWriteItem'))).toBe(true);
  expect(marginActions.some((a) => a.includes('PutItem'))).toBe(true);
  expect(marginActions.some((a) => a.includes('GetItem'))).toBe(true);
});

test('notifies by email when the margin balance batch fails two days in a row', () => {
  const template = synth();

  template.resourceCountIs('AWS::SNS::Topic', 1);
  template.hasResourceProperties('AWS::SNS::Subscription', {
    Protocol: 'email',
  });
  template.hasResourceProperties('AWS::CloudWatch::Alarm', {
    Namespace: 'AWS/Lambda',
    MetricName: 'Errors',
    Statistic: 'Sum',
    Period: 86400,
    EvaluationPeriods: 2,
    DatapointsToAlarm: 2,
    Threshold: 1,
    ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    TreatMissingData: 'notBreaching',
    AlarmActions: [{ Ref: Match.stringLikeRegexp('JQuantsBatchAlarmTopic') }],
    Dimensions: [{ Name: 'FunctionName', Value: { Ref: Match.stringLikeRegexp('MarginBalanceBatchFunction') } }],
  });
});

test('reads the alarm email address from SSM Parameter Store and synthesizes without ALERT_EMAIL', () => {
  const saved = process.env.ALERT_EMAIL;
  try {
    delete process.env.ALERT_EMAIL;
    const template = synth();
    const json = template.toJSON();

    const params = Object.entries(json.Parameters ?? {}).filter(
      ([, p]: [string, any]) => p.Type === 'AWS::SSM::Parameter::Value<String>' && p.Default === '/j-quants/alert-email',
    );
    expect(params).toHaveLength(1);
    const [paramLogicalId] = params[0];

    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: { Ref: paramLogicalId },
    });

    // メールアドレスのリテラルがテンプレートに埋め込まれていない
    const subscriptions = Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::SNS::Subscription');
    for (const sub of subscriptions as any[]) {
      expect(typeof sub.Properties.Endpoint).toBe('object');
      expect(JSON.stringify(sub.Properties.Endpoint)).not.toContain('@');
    }
  } finally {
    if (saved === undefined) {
      delete process.env.ALERT_EMAIL;
    } else {
      process.env.ALERT_EMAIL = saved;
    }
  }
});

test('creates the gyakuhibu history batch Lambda wired to the rights-date/master/actual tables, on a daily schedule', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Environment: {
      Variables: Match.objectLike({
        GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
      }),
    },
  });
  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(0 10 * * ? *)',
    State: 'ENABLED',
  });
});

test('does not create a JQuantsYutaiRightsDate table (removed in favor of computed rights dates)', () => {
  const template = synth();

  const resources = template.findResources('AWS::DynamoDB::Table');
  const tableNames = Object.values(resources).map((r) => (r as { Properties: { TableName: string } }).Properties.TableName);
  expect(tableNames).not.toContain('JQuantsYutaiRightsDate');
});

test('creates the yutai-master-sync-batch Lambda with write access to the yutai master table and no schedule', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Environment: {
      Variables: Match.objectLike({ YUTAI_MASTER_TABLE_NAME: Match.anyValue() }),
    },
  });

  const rules = template.findResources('AWS::Events::Rule');
  const scheduleExpressions = Object.values(rules).map(
    (r) => (r as { Properties?: { ScheduleExpression?: string } }).Properties?.ScheduleExpression,
  );
  // yutai-master-sync-batch自体のスケジュールは存在しない。他バッチの3つのスケジュール
  // (price/margin-balance/gyakuhibu-history)+tdnet-watch+yutai-risk-precompute
  // +gyakuhibu-forecast+detail-sync(ステートマシン)の7つのみ。
  expect(scheduleExpressions.filter(Boolean)).toHaveLength(7);
});

test('creates the yutai-tdnet-watch-batch Lambda on a weekly Monday schedule', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(0 12 ? * MON *)',
    State: 'ENABLED',
  });
});

test('creates the yutai-risk-precompute-batch Lambda with read/write access to the yutai master table and a daily schedule after price-batch', () => {
  const template = synth();

  // Verify the Lambda function exists with exact environment variables (not a superset like ReferenceApiFunction).
  // Use Match.exact() to ensure only these three env vars are present, distinguishing it from ReferenceApiFunction
  // which has many more env vars (GYAKUHIBU_ACTUAL_TABLE_NAME, MARGIN_BALANCE_TABLE_NAME, YUTAI_TDNET_EVENT_TABLE_NAME).
  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Timeout: 840, // 14 minutes in seconds
    Environment: {
      Variables: Match.exact({
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        TABLE_NAME: Match.anyValue(),
        GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
      }),
    },
  });

  // Verify the EventBridge schedule rule exists with the correct timing (09:20 UTC = JST 18:20。前営業日の終値を使う).
  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(20 9 * * ? *)',
    State: 'ENABLED',
  });

  // Verify IAM policies exist that grant DynamoDB permissions for the tables accessed by this Lambda.
  // The grantReadWriteData() and grantReadData() methods create AWS::IAM::Policy resources with the necessary permissions.
  const policies = template.findResources('AWS::IAM::Policy');
  const policyEntries = Object.entries(policies);

  // Find policies that grant read/write access to the yutai master table (PutItem, UpdateItem, etc.)
  // and read access to margin balance and stock prices tables (GetItem, Query, etc.)
  const hasYutaiWriteAccess = policyEntries.some(([name, p]) => {
    // Policy names that include "YutaiRiskPrecompute" are specifically for this Lambda
    if (!name.includes('YutaiRiskPrecompute')) return false;

    const statements = (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } }).Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasWriteActions = actions.some(
        (action) => action && (action.includes('PutItem') || action.includes('UpdateItem') || action.includes('DeleteItem')),
      );
      const hasYutaiMasterResource = JSON.stringify(stmt.Resource || '').includes('YutaiMaster');
      return hasWriteActions && hasYutaiMasterResource;
    });
  });
  expect(hasYutaiWriteAccess).toBe(true);

  const hasMarginStockReadAccess = policyEntries.some(([name, p]) => {
    // Policy names that include "YutaiRiskPrecompute" are specifically for this Lambda
    if (!name.includes('YutaiRiskPrecompute')) return false;

    const statements = (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } }).Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasReadActions = actions.some(
        (action) => action && (action.includes('GetItem') || action.includes('Query') || action.includes('Scan') || action.includes('BatchGetItem')),
      );
      const resourceStr = JSON.stringify(stmt.Resource || '');
      return hasReadActions && resourceStr.includes('StockPrices');
    });
  });
  expect(hasMarginStockReadAccess).toBe(true);

  // 信用残テーブルはもう読まない
  const touchesMarginBalance = policyEntries
    .filter(([name]) => name.includes('YutaiRiskPrecompute'))
    .flatMap(([, p]) => (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Resource?: unknown }> } } }).Properties?.PolicyDocument?.Statement ?? [])
    .some((stmt) => JSON.stringify(stmt.Resource ?? '').includes('MarginBalance'));
  expect(touchesMarginBalance).toBe(false);

  // 逆日歩実績テーブルは読み取りのみ(前回逆日歩の集計用)。書き込みは付けない。
  const actualStatements = policyEntries
    .filter(([name]) => name.includes('YutaiRiskPrecompute'))
    .flatMap(([, p]) => (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: unknown }> } } }).Properties?.PolicyDocument?.Statement ?? [])
    .filter((stmt) => JSON.stringify(stmt.Resource ?? '').includes('GyakuhibuActual'));
  const actualActions = actualStatements.flatMap((stmt) => (Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : []));
  expect(actualActions.some((a) => a.includes('Query'))).toBe(true);
  expect(actualActions.some((a) => a.includes('PutItem') || a.includes('UpdateItem') || a.includes('DeleteItem'))).toBe(false);

  // 貸借区分はマスタから読むだけなので、J-Quants APIキーのシークレットは読まない
  const canReadApiKey = policyEntries
    .filter(([name]) => name.includes('YutaiRiskPrecompute'))
    .flatMap(([, p]) => (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: unknown }> } } }).Properties?.PolicyDocument?.Statement ?? [])
    .some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      return actions.includes('secretsmanager:GetSecretValue');
    });
  expect(canReadApiKey).toBe(false);
});

test('creates the JQuantsGyakuhibuForecast table (ticker only key) with RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsGyakuhibuForecast',
    KeySchema: [{ AttributeName: 'ticker', KeyType: 'HASH' }],
    BillingMode: 'PAY_PER_REQUEST',
  });
  template.hasResource('AWS::DynamoDB::Table', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
  });
});

test('creates the gyakuhibu-forecast-batch Lambda wired to master/actual/margin/forecast tables, on a daily schedule after gyakuhibu-history-batch', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Runtime: 'nodejs22.x',
    Timeout: 840, // 14 minutes in seconds
    Environment: {
      Variables: Match.exact({
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
        MARGIN_BALANCE_TABLE_NAME: Match.anyValue(),
        GYAKUHIBU_FORECAST_TABLE_NAME: Match.anyValue(),
      }),
    },
  });

  // GyakuhibuHistoryBatchSchedule(daily 10:00 UTC)の後、JST 19:40 = UTC 10:40。
  template.hasResourceProperties('AWS::Events::Rule', {
    ScheduleExpression: 'cron(40 10 * * ? *)',
    State: 'ENABLED',
  });

  const policies = template.findResources('AWS::IAM::Policy');
  const policyEntries = Object.entries(policies);

  const hasForecastWriteAccess = policyEntries.some(([name, p]) => {
    if (!name.includes('GyakuhibuForecastBatch')) return false;

    const statements = (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } }).Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasWriteActions = actions.some(
        (action) => action && (action.includes('PutItem') || action.includes('UpdateItem') || action.includes('DeleteItem')),
      );
      const hasForecastResource = JSON.stringify(stmt.Resource || '').includes('GyakuhibuForecast');
      return hasWriteActions && hasForecastResource;
    });
  });
  expect(hasForecastWriteAccess).toBe(true);

  const hasReadAccessToInputs = policyEntries.some(([name, p]) => {
    if (!name.includes('GyakuhibuForecastBatch')) return false;

    const statements = (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } }).Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasReadActions = actions.some(
        (action) => action && (action.includes('GetItem') || action.includes('Query') || action.includes('Scan') || action.includes('BatchGetItem')),
      );
      const resourceStr = JSON.stringify(stmt.Resource || '');
      const hasInputResource =
        resourceStr.includes('YutaiMaster') || resourceStr.includes('GyakuhibuActual') || resourceStr.includes('MarginBalance');
      return hasReadActions && hasInputResource;
    });
  });
  expect(hasReadAccessToInputs).toBe(true);
});

test('does not pass TSE_MARGIN_FEATURES_ENABLED to any Lambda', () => {
  const template = synth();

  const functions = Object.values(template.findResources('AWS::Lambda::Function'));
  expect(functions.length).toBeGreaterThan(0);
  for (const fn of functions) {
    const variables = (fn as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } }).Properties?.Environment?.Variables ?? {};
    expect(Object.keys(variables)).not.toContain('TSE_MARGIN_FEATURES_ENABLED');
  }
});

test('cdk.json no longer carries the tseMarginFeatures context flag', () => {
  const cdkJson = JSON.parse(readFileSync(path.join(__dirname, '..', 'cdk.json'), 'utf-8'));
  expect(cdkJson.context.tseMarginFeatures).toBeUndefined();
});

test('creates the JQuantsYutaiTdnetEvent table with pk/eventId key and RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::DynamoDB::Table', {
    TableName: 'JQuantsYutaiTdnetEvent',
    KeySchema: [
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'eventId', KeyType: 'RANGE' },
    ],
    BillingMode: 'PAY_PER_REQUEST',
  });
  template.hasResource('AWS::DynamoDB::Table', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
  });
});

test('yutai-tdnet-watch-batch has read access to the yutai master table and write access to the tdnet event table', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Environment: {
      // Use Match.exact() to pin this to YutaiTdnetWatchBatchFunction specifically: ReferenceApiFunction
      // also has both of these env vars (among many more), so Match.objectLike would spuriously pass
      // even if YutaiTdnetWatchBatchFunction itself lost the env var entirely.
      Variables: Match.exact({
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        YUTAI_TDNET_EVENT_TABLE_NAME: Match.anyValue(),
      }),
    },
  });

  const policies = template.findResources('AWS::IAM::Policy');
  const policyEntries = Object.entries(policies);

  const hasMasterReadAccess = policyEntries.some(([name, p]) => {
    if (!name.includes('YutaiTdnetWatchBatch')) return false;
    const statements =
      (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } })
        .Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasReadActions = actions.some((action) => action && (action.includes('GetItem') || action.includes('Query')));
      const hasMasterResource = JSON.stringify(stmt.Resource || '').includes('YutaiMaster');
      return hasReadActions && hasMasterResource;
    });
  });
  expect(hasMasterReadAccess).toBe(true);

  const hasEventWriteAccess = policyEntries.some(([name, p]) => {
    if (!name.includes('YutaiTdnetWatchBatch')) return false;
    const statements =
      (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } })
        .Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasWriteActions = actions.some((action) => action && action.includes('PutItem'));
      const hasEventResource = JSON.stringify(stmt.Resource || '').includes('YutaiTdnetEvent');
      return hasWriteActions && hasEventResource;
    });
  });
  expect(hasEventWriteAccess).toBe(true);
});

test('reference-api has read access to the tdnet event table', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Environment: {
      Variables: Match.objectLike({
        YUTAI_TDNET_EVENT_TABLE_NAME: Match.anyValue(),
        TABLE_NAME: Match.anyValue(),
      }),
    },
  });

  const policies = template.findResources('AWS::IAM::Policy');
  const hasEventReadAccess = Object.entries(policies).some(([name, p]) => {
    if (!name.includes('ReferenceApi')) return false;
    const statements =
      (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } })
        .Properties?.PolicyDocument?.Statement || [];
    return statements.some((stmt) => {
      const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
      const hasReadActions = actions.some((action) => action && (action.includes('GetItem') || action.includes('Query')));
      const hasEventResource = JSON.stringify(stmt.Resource || '').includes('YutaiTdnetEvent');
      return hasReadActions && hasEventResource;
    });
  });
  expect(hasEventReadAccess).toBe(true);
});

test('the yutai detail sync Lambda has the yutai master table and a long timeout', () => {
  const template = synth();

  // Timeout/MemorySize/Environmentは既存の兄弟Lambdaも同じ値を持つため、プロパティだけの
  // 照合では新Lambdaが無くても通ってしまう。論理IDの接頭辞(CDKがハッシュを付ける)で
  // 対象を特定してから検証する。
  const functions = template.findResources('AWS::Lambda::Function');
  const detailSync = Object.entries(functions).filter(([logicalId]) =>
    logicalId.startsWith('YutaiDetailSyncBatchFunction'),
  );
  expect(detailSync).toHaveLength(1);

  const props = detailSync[0][1].Properties;
  expect(props.Timeout).toBe(840);
  expect(props.MemorySize).toBe(256);
  expect(props.Handler).toBe('index.handler');
  expect(props.Environment.Variables.YUTAI_MASTER_TABLE_NAME.Ref).toMatch(/YutaiMasterTable/);
  // kabuyutai.comへの1リクエスト/秒はLambda内の待機だけでなく同時実行数でも担保する。
  // 2つ目の実行(運用者の重複起動や実行中の単一銘柄モード)が走ると秒2リクエストに
  // なるため、ここは必ず1。
  expect(props.ReservedConcurrentExecutions).toBe(1);
});

test('the detail sync bucket relies on the CDK default Lambda retrier only', () => {
  // LambdaInvokeはコンストラクタでLambdaのサービス例外用のリトライヤー(2秒 × 6回)を
  // 登録する。Step Functionsは最初に一致したリトライヤーだけを使うため、同じエラー名を
  // 後ろに足しても死蔵される。独自Retryを足し直さないようここで形を固定する。
  // なおLambda自体のタイムアウトはLambda.Unknownとして出て、どのリトライヤーにも
  // 一致しない(タイムアウトしたバケットは再試行されず、後続バケットも走らない)。
  const template = synth();
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  const joined = Object.values(machines)[0].Properties.DefinitionString['Fn::Join'][1]
    .map((part: unknown) => (typeof part === 'string' ? part : 'X'))
    .join('');
  // バケットのタスクはMapのItemProcessorの中にある(トップレベルのStatesにはMapだけ)。
  const map = JSON.parse(joined).States.YutaiDetailSyncBuckets;
  const bucket = map.ItemProcessor.States.YutaiDetailSyncBucket;

  expect(bucket.Retry).toEqual([
    {
      ErrorEquals: [
        'Lambda.ClientExecutionTimeoutException',
        'Lambda.ServiceException',
        'Lambda.AWSLambdaException',
        'Lambda.SdkClientException',
      ],
      IntervalSeconds: 2,
      MaxAttempts: 6,
      BackoffRate: 2,
    },
  ]);
});

test('the detail sync state machine fans out to nine code-prefix buckets one at a time', () => {
  const template = synth();

  // 並列にするとkabuyutai.comへ秒9リクエストを送ることになり、各Lambda内の
  // 1リクエスト/秒ガードが無意味になる。Mapは15分制限の回避だけが目的なので
  // MaxConcurrencyは必ず1でなければならない。
  template.resourceCountIs('AWS::StepFunctions::StateMachine', 1);
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  // DefinitionStringはFn::Joinになり、JSON.stringifyすると二重にエスケープされる
  // (実測: {\\\"codePrefix\\\":\\\"1\\\"})。エスケープ形に依存しないよう、Joinの文字列片を
  // 連結してJSONとして読み戻し、中身を直接検証する(Ref/GetAttは文字列内の穴埋めなので
  // 仮の文字列に置き換えてよい)。
  const joined = Object.values(machines)[0].Properties.DefinitionString['Fn::Join'][1]
    .map((part: unknown) => (typeof part === 'string' ? part : 'X'))
    .join('');
  const definition = JSON.parse(joined);
  const map = definition.States.YutaiDetailSyncBuckets;

  expect(map.Type).toBe('Map');
  expect(map.MaxConcurrency).toBe(1);

  // バケットはPassで注入してItemsPathで参照する。Itemsフィールドを使うと、synthも
  // このテストも通るのにStep Functions側が作成を拒否する(JSONata専用のため。
  // 2026-10-02に実際のデプロイで判明)。QueryLanguageを指定していない=JSONPathなので、
  // Itemsが現れていないこと自体をここで固定する。
  expect(map.ItemsPath).toBe('$.buckets');
  expect(map.Items).toBeUndefined();
  expect(definition.States.YutaiDetailSyncSeed.Result.buckets).toEqual(
    ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((codePrefix) => ({ codePrefix })),
  );
});

test('the detail sync Lambda is not scheduled directly (the weekly rule targets the state machine)', () => {
  // Lambda関数そのものにはEventBridgeのルールを直接付けない。週次のルール
  // (YutaiDetailSyncSchedule、火曜 JST 21:00)はステートマシンを起動し、ステートマシンが
  // 9バケットを直列に処理するため、kabuyutai.comへの1秒1リクエストの上限が守られる。
  const template = synth();
  // 関数が存在しないと「含まない」が自明に成り立つため、先に存在を確認する。
  const functionIds = Object.keys(template.findResources('AWS::Lambda::Function'));
  expect(functionIds.some((id) => id.startsWith('YutaiDetailSyncBatchFunction'))).toBe(true);
  const rules = template.findResources('AWS::Events::Rule');
  const targets = Object.values(rules).flatMap((rule) => rule.Properties.Targets ?? []);
  const targetArns = JSON.stringify(targets);
  expect(targetArns).not.toContain('YutaiDetailSyncBatchFunction');
});

test('runs the detail sync state machine every Tuesday at JST 21:00, the day after the TDnet watch', () => {
  // TDnetバッチ(月曜 UTC 12:00)がconditionCheckedAtを消した銘柄を翌日に取り直す。
  // 対象選定(未取得 or 90日超)はハンドラ側なので、入力は空でよい。
  const template = synth();
  const machines = template.findResources('AWS::StepFunctions::StateMachine');
  const machineId = Object.keys(machines)[0];

  const rules = Object.values(template.findResources('AWS::Events::Rule')) as Array<{
    Properties: { ScheduleExpression?: string; State?: string; Targets?: Array<{ Arn?: unknown }> };
  }>;
  const rule = rules.find((r) => r.Properties.ScheduleExpression === 'cron(0 12 ? * TUE *)');
  expect(rule).toBeDefined();
  expect(rule!.Properties.State).toBe('ENABLED');
  expect(rule!.Properties.Targets).toHaveLength(1);
  expect(rule!.Properties.Targets![0].Arn).toEqual({ Ref: machineId });
});

test('creates the gyakuhibu validation bucket with Object Lock (Governance, retain until 2026-12-31), versioning, and RETAIN policy', () => {
  const template = synth();

  template.hasResourceProperties('AWS::S3::Bucket', {
    ObjectLockEnabled: true,
    ObjectLockConfiguration: Match.objectLike({
      ObjectLockEnabled: 'Enabled',
      Rule: Match.objectLike({
        DefaultRetention: Match.objectLike({
          Mode: 'GOVERNANCE',
        }),
      }),
    }),
    VersioningConfiguration: Match.objectLike({ Status: 'Enabled' }),
    PublicAccessBlockConfiguration: Match.objectLike({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    }),
    BucketEncryption: Match.objectLike({
      ServerSideEncryptionConfiguration: Match.arrayWith([
        Match.objectLike({ ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'AES256' }) }),
      ]),
    }),
  });
  template.hasResource('AWS::S3::Bucket', {
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
  });
});

test('creates the ForecastSnapshotFunction wired to master/actual/price tables, and the validation bucket, with no schedule of its own', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Runtime: 'nodejs22.x',
    Timeout: 840, // 14 minutes in seconds
    MemorySize: 512,
    Environment: {
      Variables: Match.objectLike({
        YUTAI_MASTER_TABLE_NAME: Match.anyValue(),
        GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
        STOCK_PRICES_TABLE_NAME: Match.anyValue(),
        VALIDATION_BUCKET_NAME: Match.anyValue(),
      }),
    },
  });

  // 対象銘柄はマスタのmarginNameで絞るので、J-Quants APIキーは渡さない
  const snapshotFn = Object.entries(template.findResources('AWS::Lambda::Function')).find(([name]) =>
    name.includes('ForecastSnapshotFunction'),
  );
  expect(snapshotFn).toBeDefined();
  expect(
    (snapshotFn![1] as { Properties: { Environment: { Variables: Record<string, unknown> } } }).Properties.Environment.Variables,
  ).not.toHaveProperty('SECRET_ARN');

  const policies = template.findResources('AWS::IAM::Policy');
  const policyEntries = Object.entries(policies);

  function hasStatement(namePrefix: string, predicate: (actions: string[], resourceStr: string) => boolean): boolean {
    return policyEntries.some(([name, p]) => {
      if (!name.includes(namePrefix)) return false;
      const statements =
        (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } })
          .Properties?.PolicyDocument?.Statement || [];
      return statements.some((stmt) => {
        const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
        const resourceStr = JSON.stringify(stmt.Resource || '');
        return predicate(actions, resourceStr);
      });
    });
  }

  const hasReadAccess = (resourceKeyword: string) =>
    hasStatement(
      'ForecastSnapshotFunction',
      (actions, resourceStr) =>
        actions.some((a) => a.includes('GetItem') || a.includes('Query') || a.includes('Scan')) && resourceStr.includes(resourceKeyword),
    );
  expect(hasReadAccess('YutaiMaster')).toBe(true);
  expect(hasReadAccess('GyakuhibuActual')).toBe(true);
  expect(hasReadAccess('StockPrices')).toBe(true);

  // J-Quants APIキーのシークレットは読まない
  expect(hasStatement('ForecastSnapshotFunction', (actions) => actions.some((a) => a.includes('secretsmanager:GetSecretValue')))).toBe(
    false,
  );

  expect(
    hasStatement(
      'ForecastSnapshotFunction',
      (actions, resourceStr) => actions.some((a) => a.includes('PutObject')) && resourceStr.includes('GyakuhibuValidationBucket'),
    ),
  ).toBe(true);
  expect(
    hasStatement(
      'ForecastSnapshotFunction',
      (actions, resourceStr) => actions.some((a) => a.includes('GetObject')) && resourceStr.includes('GyakuhibuValidationBucket'),
    ),
  ).toBe(true);

  // Task 2の時点ではスケジュールを追加しない(EventBridge SchedulerでのTask 3の対象)。
  // 既存7スケジュール(price/margin-balance/gyakuhibu-history/
  // tdnet-watch/yutai-risk-precompute/gyakuhibu-forecast/detail-sync)から増えていないことを確認する。
  const rules = template.findResources('AWS::Events::Rule');
  const scheduleExpressions = Object.values(rules).map(
    (r) => (r as { Properties?: { ScheduleExpression?: string } }).Properties?.ScheduleExpression,
  );
  expect(scheduleExpressions.filter(Boolean)).toHaveLength(7);
});

test('schedules the two one-time forecast validation snapshots via EventBridge Scheduler at the correct JST wall-clock times', () => {
  const template = synth();

  // scheduler.ScheduleExpression.at(date, timeZone)は「dateのtoISOString()の数字」をat(...)
  // リテラルにそのまま埋め込み、timeZoneはその数字をどのタイムゾーンの現地時刻として解釈
  // するかを別途指定する。つまりScheduleExpressionの文字列自体はJSTの壁時計表記(00:00/15:00)
  // のまま、Timezoneフィールドで'Asia/Tokyo'を指定して初めて正しい実時刻(UTC 15:00/06:00)に
  // なる。この2つが揃っていることを確認しないと、UTC変換を誤って9時間ずれるバグ
  // (実装時に発見・修正済み)を再発検知できない。
  // スナップショットAは当初9/25 20:00 JST予定だったが、デプロイ自体が20:00頃になる見込みの
  // ため9/26 00:00 JST(=9/25の「24:00」)に後ろ倒しした(ユーザー指示、2026-09-25)。
  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'at(2026-09-26T00:00:00)',
    ScheduleExpressionTimezone: 'Asia/Tokyo',
    Target: Match.objectLike({
      Input: Match.serializedJson(
        Match.objectLike({
          rightsDate: '2026-09-28',
          asofLabel: '2026-09-26T0000JST',
          variant: 'final',
          asofDate: '2026-09-24',
        }),
      ),
    }),
  });

  // スナップショットBは当初variant:'prelim'を想定していたが、9/25リハーサルで同日分の
  // 品貸料率が常に空欄(確報は翌営業日)であることが再現確認されたため、per-tickerの
  // 確報/速報フォールバックは実装せず「常にfinal(確報)を待つ」に単純化した。
  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'at(2026-09-28T15:00:00)',
    ScheduleExpressionTimezone: 'Asia/Tokyo',
    Target: Match.objectLike({
      Input: Match.serializedJson(
        Match.objectLike({
          rightsDate: '2026-09-28',
          asofLabel: '2026-09-28T1500JST',
          variant: 'final',
          asofDate: '2026-09-25',
        }),
      ),
    }),
  });

  // 合計のAWS::Scheduler::Scheduleリソース数(2→4)の確認はTask 2で追加した
  // 「schedules the two one-time actuals-fetch runs...」テストが担う。このテストは
  // スナップショットA/Bの2つのプロパティ検証にスコープを絞る。
});

test('creates the ForecastActualsFunction wired to the actual table and the validation bucket (read+write)', () => {
  const template = synth();

  template.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.handler',
    Runtime: 'nodejs22.x',
    Timeout: 840, // 14 minutes in seconds
    MemorySize: 512,
    Environment: {
      Variables: Match.objectLike({
        VALIDATION_BUCKET_NAME: Match.anyValue(),
        GYAKUHIBU_ACTUAL_TABLE_NAME: Match.anyValue(),
      }),
    },
  });

  const policies = template.findResources('AWS::IAM::Policy');
  const policyEntries = Object.entries(policies);

  function hasStatement(namePrefix: string, predicate: (actions: string[], resourceStr: string) => boolean): boolean {
    return policyEntries.some(([name, p]) => {
      if (!name.includes(namePrefix)) return false;
      const statements =
        (p as { Properties?: { PolicyDocument?: { Statement?: Array<{ Action?: string[] | string; Resource?: any }> } } })
          .Properties?.PolicyDocument?.Statement || [];
      return statements.some((stmt) => {
        const actions = Array.isArray(stmt.Action) ? stmt.Action : stmt.Action ? [stmt.Action] : [];
        const resourceStr = JSON.stringify(stmt.Resource || '');
        return predicate(actions, resourceStr);
      });
    });
  }

  expect(
    hasStatement(
      'ForecastActualsFunction',
      (actions, resourceStr) =>
        actions.some((a) => a.includes('GetItem') || a.includes('Query') || a.includes('Scan')) &&
        resourceStr.includes('GyakuhibuActual'),
    ),
  ).toBe(true);

  expect(
    hasStatement(
      'ForecastActualsFunction',
      (actions, resourceStr) => actions.some((a) => a.includes('PutObject')) && resourceStr.includes('GyakuhibuValidationBucket'),
    ),
  ).toBe(true);
  expect(
    hasStatement(
      'ForecastActualsFunction',
      (actions, resourceStr) => actions.some((a) => a.includes('GetObject')) && resourceStr.includes('GyakuhibuValidationBucket'),
    ),
  ).toBe(true);
});

test('schedules the two one-time actuals-fetch runs via EventBridge Scheduler at the correct JST wall-clock times', () => {
  const template = synth();

  // ForecastSnapshotA/Bと同じ仕組み: scheduler.ScheduleExpression.at(date, timeZone)は
  // dateのtoISOString()の数字をat(...)リテラルにそのまま埋め込み、timeZoneはその数字を
  // どのタイムゾーンの現地時刻として解釈するかを別途指定する。ScheduleExpressionの文字列
  // 自体はJSTの壁時計表記(20:00)のまま、Timezoneフィールドで'Asia/Tokyo'を指定して初めて
  // 正しい実時刻(UTC 11:00)になる。この2つが揃っていることを確認しないと、UTC変換を
  // 誤って9時間ずれるバグを再発検知できない。
  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'at(2026-09-29T20:00:00)',
    ScheduleExpressionTimezone: 'Asia/Tokyo',
    Target: Match.objectLike({
      Input: Match.serializedJson(
        Match.objectLike({
          rightsDate: '2026-09-28',
          fetchedLabel: '2026-09-29T2000JST',
        }),
      ),
    }),
  });

  template.hasResourceProperties('AWS::Scheduler::Schedule', {
    ScheduleExpression: 'at(2026-10-02T20:00:00)',
    ScheduleExpressionTimezone: 'Asia/Tokyo',
    Target: Match.objectLike({
      Input: Match.serializedJson(
        Match.objectLike({
          rightsDate: '2026-09-28',
          fetchedLabel: '2026-10-02T2000JST',
        }),
      ),
    }),
  });

  const schedules = template.findResources('AWS::Scheduler::Schedule');
  expect(Object.keys(schedules)).toHaveLength(4);
});

test('the validation bucket retention counts days to 2026-12-31 JST, and stays at least one day afterwards', () => {
  expect(validationRetentionDays(new Date('2026-12-08T12:00:00+09:00'))).toBe(24);
  expect(validationRetentionDays(new Date('2026-12-31T12:00:00+09:00'))).toBe(1);
  // 期限後もsynthが止まらない(Object Lockは1日未満を受け付けない)
  expect(validationRetentionDays(new Date('2027-01-01T00:00:01+09:00'))).toBe(1);
  expect(validationRetentionDays(new Date('2027-06-01T00:00:00+09:00'))).toBe(1);
});

// 1回の合成でまとめて確認する(全Lambdaをesbuildで束ねるので合成は遅い)。
describe('security hardening', () => {
  let template: Template;
  beforeAll(() => {
    template = synth();
  });

  test('CloudFront returns CSP, HSTS, frame-deny, nosniff and a referrer policy', () => {
    template.hasResourceProperties('AWS::CloudFront::ResponseHeadersPolicy', {
      ResponseHeadersPolicyConfig: Match.objectLike({
        SecurityHeadersConfig: {
          ContentSecurityPolicy: { ContentSecurityPolicy: Match.anyValue(), Override: true },
          StrictTransportSecurity: { AccessControlMaxAgeSec: 31536000, IncludeSubdomains: true, Override: true },
          FrameOptions: { FrameOption: 'DENY', Override: true },
          ContentTypeOptions: { Override: true },
          ReferrerPolicy: { ReferrerPolicy: 'strict-origin-when-cross-origin', Override: true },
        },
      }),
    });
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ ResponseHeadersPolicyId: Match.anyValue() }),
      }),
    });
  });

  test('the CSP only allows our own scripts and the API, Cognito and Google Fonts hosts', () => {
    const policies = template.findResources('AWS::CloudFront::ResponseHeadersPolicy');
    const csp = JSON.stringify(
      Object.values(policies)[0].Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig.ContentSecurityPolicy
        .ContentSecurityPolicy,
    );
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain('https://*.execute-api.');
    expect(csp).toContain('https://cognito-idp.');
    expect(csp).toContain('https://jquants-beta-vqvfk.auth.');
    expect(csp).toContain('https://fonts.googleapis.com');
    expect(csp).toContain('font-src https://fonts.gstatic.com');
    expect(csp).not.toContain('unsafe-eval');
  });

  test('the login routes get a high cost cap, and only the routes without login are throttled low', () => {
    // 上限はJWT検証より前にかかるので、ログインが要るルートを低くすると偽トークンの連打で締め出せてしまう
    const mcpLimit = { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 10 };
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 },
      RouteSettings: {
        'POST /mcp': mcpLimit,
        'GET /mcp': mcpLimit,
        'GET /.well-known/oauth-protected-resource': mcpLimit,
        'GET /.well-known/oauth-protected-resource/mcp': mcpLimit,
        'GET /.well-known/oauth-authorization-server': mcpLimit,
        'GET /.well-known/openid-configuration': mcpLimit,
      },
    });
    // RouteSettingsが参照するルートより後にステージを作る
    const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'))[0];
    expect(stage.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/^JQuantsApiPOSTmcp/)]));
  });

  test('every app Lambda keeps its logs for one year', () => {
    const functions = template.findResources('AWS::Lambda::Function');
    const retentions = Object.values(template.findResources('Custom::LogRetention'));
    expect(retentions.length).toBeGreaterThanOrEqual(13);
    for (const r of retentions) expect(r.Properties.RetentionInDays).toBe(365);
    // LogRetentionの対象はアプリのLambdaすべて(CDKが作る補助Lambdaを除く)
    const targeted = new Set(retentions.map((r) => JSON.stringify(r.Properties.LogGroupName)));
    const appFunctionIds = Object.entries(functions)
      .filter(([, f]) => !JSON.stringify(f.Properties.Handler ?? '').includes('__entrypoint__'))
      .filter(([id]) => !id.startsWith('LogRetention') && !id.startsWith('CustomS3AutoDeleteObjects'))
      .map(([id]) => id);
    expect(appFunctionIds.length).toBe(retentions.length);
    for (const id of appFunctionIds) {
      expect([...targeted].some((name) => name.includes(`"Ref":"${id}"`))).toBe(true);
    }
  });
});
