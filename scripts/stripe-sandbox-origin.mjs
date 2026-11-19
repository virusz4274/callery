import assert from 'node:assert/strict';

const sandboxOrigin = 'https://billing-test.getcallery.com';

export function stripeSandboxOrigin(value) {
  const url = typeof value === 'string' && URL.parse(value);
  assert.ok(url?.origin === sandboxOrigin, `This diagnostic is authorized only for ${sandboxOrigin}.`);
  assert.equal(url.href, `${sandboxOrigin}/`, 'Supply the application origin without a path, query or credentials.');
  return sandboxOrigin;
}
