import assert from 'node:assert/strict';
import test from 'node:test';
import { hasSecretValue, redactSensitiveText, redactStructured } from '../dist/redact.js';

const mask = '[REDACTED_SECRET]';
const sample = 'example7';

test('short credentials in prefixed token keys are detected and masked', () => {
  const examples = [
    [`CONNECTOR_TOKEN=${sample}`, `CONNECTOR_TOKEN=${mask}`],
    [`const connector_token = "${sample}";`, `const connector_token = ${mask};`],
    [`"worker_token": "${sample}"`, `"worker_token": ${mask}`],
    [`/authorize?service_token=${sample}&continue=1`, `/authorize?service_token=${mask}&continue=1`]
  ];
  for (const [text, masked] of examples) {
    assert.equal(hasSecretValue(text), true);
    assert.equal(redactSensitiveText(text), masked);
  }
  assert.deepEqual(redactStructured({ output: examples.map(([text]) => text) }), {
    output: examples.map(([, masked]) => masked)
  });
});

test('token field references and public OAuth methods and pagination cursors stay readable', () => {
  const examples = [
    'CONNECTOR_TOKEN=process.env.WORKER_TOKEN',
    'CONNECTOR_TOKEN=replace-me',
    '"token_endpoint_auth_method": "client_secret_post"',
    'const token = identifier;',
    'const connector_token = tokenValue;',
    'const params = { pagination_token: nextCursor };',
    '/objects?pagination_token=nextpage&limit=2',
    `PROJECT_NAME="${sample}"`
  ];
  for (const text of examples) {
    assert.equal(hasSecretValue(text), false);
    assert.equal(redactSensitiveText(text), text);
  }
});

test('known safe call expressions in token assignments stay readable while real or quoted credentials stay masked', () => {
  const safeCalls = [
    'SECRET_TOKEN = re.compile(r"\\w+")',
    'FEATURE_TABLE_TOKEN = re.compile(r"\\|")',
    'API_TOKEN = os.getenv("API_TOKEN")',
    'API_TOKEN = os.environ.get("API_TOKEN")'
  ];
  for (const text of safeCalls) {
    assert.equal(hasSecretValue(text), false);
    assert.equal(redactSensitiveText(text), text);
  }

  const syntheticKey = ['sk', 'test1234567890'].join('-');
  assert.equal(hasSecretValue(`SECRET_TOKEN = re.compile("${syntheticKey}")`), true);
  assert.equal(
    redactSensitiveText(`SECRET_TOKEN = re.compile("${syntheticKey}")`),
    `SECRET_TOKEN = re.compile("${mask}")`
  );
  assert.equal(hasSecretValue('CONNECTOR_TOKEN="re.compile"'), true);
  assert.equal(redactSensitiveText('CONNECTOR_TOKEN="re.compile"'), `CONNECTOR_TOKEN=${mask}`);
  assert.equal(hasSecretValue('API_TOKEN = opaqueval123(arg)'), true);
});
