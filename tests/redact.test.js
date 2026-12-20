import { afterEach, describe, expect, it } from 'vitest';
import {
  redact,
  resetVaultValuesProvider,
  setVaultValuesProvider,
} from '../src/db/redact.js';

describe('db/redact', () => {
  afterEach(() => {
    resetVaultValuesProvider();
  });

  it('redacts vault values from strings and deeply nested objects', () => {
    setVaultValuesProvider(() => ['MySecretPass!99', 'secret-otp-42']);

    const input = {
      message: 'Typed MySecretPass!99 and otp secret-otp-42 into form',
      steps: [{ selector: '#pw', text: 'MySecretPass!99' }],
    };

    const output = redact(input);
    expect(output.message).toBe('Typed [REDACTED] and otp [REDACTED] into form');
    expect(output.steps[0].text).toBe('[REDACTED]');
    expect(input.steps[0].text).toBe('MySecretPass!99');
  });

  it('redacts longer secret before shorter overlapping secret', () => {
    const out = redact('val=abc123456', ['abc', 'abc123456']);
    expect(out).toBe('val=[REDACTED]');
  });

  it('redacts API keys, JWTs, Authorization headers, and Postgres passwords', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const raw = [
      'groq=gsk_1234567890abcdef',
      'or=sk-or-v1-abcdef123456',
      'nv=nvapi-abcdef1234567890',
      'goog=AIzaSyD-1234567890abcdef',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'gh=ghp_1234567890abcdefghij',
      `jwt=${jwt}`,
      'Authorization: Bearer my.secret.token',
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'db=postgresql://neondb_owner:secretpw@ep-test.neon.tech/neondb?sslmode=require',
    ].join('\n');

    const out = redact(raw);
    expect(out).not.toContain('gsk_1234567890abcdef');
    expect(out).not.toContain('sk-or-v1-abcdef123456');
    expect(out).not.toContain('nvapi-abcdef1234567890');
    expect(out).not.toContain('AIzaSyD-1234567890abcdef');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).not.toContain('ghp_1234567890abcdefghij');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(out).not.toContain('my.secret.token');
    expect(out).not.toContain('dXNlcjpwYXNz');
    expect(out).not.toContain('secretpw');
    expect(out).toContain('postgresql://neondb_owner:[REDACTED]@ep-test.neon.tech/neondb');
  });

  it('redacts password-like keys while preserving {{cred.*}} placeholders', () => {
    const out = redact({
      password: 'actual-password',
      apiKey: 'some-key',
      headers: { Authorization: 'Bearer xyz', 'X-Custom': 'ok' },
      placeholderField: { password: '{{cred.admin.password}}' },
      nested: { access_passcode: '9999', safe: 42, flag: true },
    });

    expect(out.password).toBe('[REDACTED]');
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.headers.Authorization).toBe('[REDACTED]');
    expect(out.headers['X-Custom']).toBe('ok');
    expect(out.placeholderField.password).toBe('{{cred.admin.password}}');
    expect(out.nested.access_passcode).toBe('[REDACTED]');
    expect(out.nested.safe).toBe(42);
    expect(out.nested.flag).toBe(true);
  });

  it('handles circular references, Error objects, Dates, and Buffers', () => {
    const circular = { name: 'node' };
    circular.self = circular;
    const err = new Error('failed with gsk_1234567890abcdef');
    const date = new Date('2026-12-07T00:00:00Z');
    const buf = Buffer.from('secret');

    const out = redact({ circular, err, date, buf });
    expect(out.circular.self).toBe('[Circular]');
    expect(out.err.message).toBe('failed with [REDACTED]');
    expect(out.date.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    expect(out.buf).toBe('[Buffer 6 bytes]');
  });

  it('strips ANSI escape sequences from strings and error messages', () => {
    const out = redact({
      msg: '\x1b[2mwaiting for locator\x1b[22m',
      escaped: 'Call log: \\u001b[2m- navigating\\u001b[22m',
    });
    expect(out.msg).toBe('waiting for locator');
    expect(out.escaped).toBe('Call log: - navigating');
  });
});
