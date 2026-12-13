import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEnv } from './env.js';

const valid = {
  MONGODB_URI: 'mongodb://localhost:27017/test',
  JWT_SECRET: 'x'.repeat(64),
};

test('validateEnv rejects missing MONGODB_URI', () => {
  assert.throws(() => validateEnv({ JWT_SECRET: valid.JWT_SECRET }), /MONGODB_URI/);
});

test('validateEnv rejects missing JWT_SECRET', () => {
  assert.throws(() => validateEnv({ MONGODB_URI: valid.MONGODB_URI }), /JWT_SECRET/);
});

test('validateEnv rejects short JWT_SECRET', () => {
  assert.throws(() => validateEnv({ ...valid, JWT_SECRET: 'short' }), /JWT_SECRET/);
});

test('validateEnv requires CLIENT_URL in production', () => {
  assert.throws(() => validateEnv({ ...valid, NODE_ENV: 'production' }), /CLIENT_URL/);
});

test('validateEnv accepts a complete env', () => {
  assert.equal(validateEnv(valid), true);
  assert.equal(validateEnv({ ...valid, NODE_ENV: 'production', CLIENT_URL: 'https://example.com' }), true);
});
