import { describe, expect, it, vi } from 'vitest';
import {
  assertSafeNavigationChain,
  assertSafeTargetUrl,
  isBlockedIp,
} from '../src/security/ssrf.js';

const publicLookup = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);

describe('security/ssrf', () => {
  it('blocks non-http(s) schemes even when private targets are allowed', async () => {
    await expect(
      assertSafeTargetUrl('file:///etc/passwd', { allowPrivateTargets: true }),
    ).rejects.toThrow(/Unsupported URL scheme/);
    await expect(
      assertSafeTargetUrl('javascript:alert(1)', { allowPrivateTargets: true }),
    ).rejects.toThrow(/Unsupported URL scheme/);
    await expect(assertSafeTargetUrl('ftp://example.com')).rejects.toThrow(
      /Unsupported URL scheme/,
    );
  });

  it('blocks localhost, 127.0.0.1, 169.254.169.254, 10.x, 192.168.x, and IPv6 loopback', async () => {
    const blockedUrls = [
      'http://localhost:3000',
      'http://app.localhost/login',
      'http://127.0.0.1:8080',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://172.16.4.2/',
      'http://192.168.1.10/',
      'http://[::1]:8080/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:a9fe:a9fe]/',
      'http://metadata.google.internal/computeMetadata/v1/',
    ];

    for (const url of blockedUrls) {
      await expect(
        assertSafeTargetUrl(url, { allowPrivateTargets: false }),
      ).rejects.toThrow(/blocked/i);
    }

    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:4700:4700::1111')).toBe(false);
  });

  it('allows private targets when ALLOW_PRIVATE_TARGETS is enabled', async () => {
    const parsed = await assertSafeTargetUrl('http://127.0.0.1:3000/test', {
      allowPrivateTargets: true,
    });
    expect(parsed.hostname).toBe('127.0.0.1');
  });

  it('rejects DNS names resolving to private or loopback IPs', async () => {
    await expect(
      assertSafeTargetUrl('https://rebind.example.com', {
        allowPrivateTargets: false,
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow(/blocked IP/i);

    await expect(
      assertSafeTargetUrl('https://dual.example.com', {
        allowPrivateTargets: false,
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(/blocked IP/i);

    const ok = await assertSafeTargetUrl('https://example.com', {
      allowPrivateTargets: false,
      lookup: publicLookup,
    });
    expect(ok.hostname).toBe('example.com');
  });

  it('re-checks redirect targets and blocks redirects to private IPs', async () => {
    const fetchFn = vi.fn(async (url) => {
      if (url.startsWith('https://example.com')) {
        return {
          status: 302,
          headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
        };
      }
      return { status: 200, headers: new Headers() };
    });

    await expect(
      assertSafeNavigationChain('https://example.com/start', {
        allowPrivateTargets: false,
        lookup: publicLookup,
        fetchFn,
      }),
    ).rejects.toThrow(/blocked/i);
  });
});
