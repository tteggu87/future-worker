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
