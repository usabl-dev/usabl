import { describe, expect, it } from 'vitest';
import { credentialQueryKeys } from '../../src/primitives/credential-query.js';

describe('credentialQueryKeys', () => {
  it('finds each of the credential words as a whole query key, in any case', () => {
    for (const key of ['token', 'sig', 'key', 'code', 'session', 'TOKEN', 'Session', 'auth', 'sid', 'jwt']) {
      expect(credentialQueryKeys(`orders?${key}=SECRETPOISON`)).toEqual([key]);
    }
  });

  it('finds a word that is one part of a longer key', () => {
    for (const key of ['api_key', 'access_token', 'apiKey', 'x-amz-signature', 'auth.code', 'sessionId']) {
      expect(credentialQueryKeys(`orders?${key}=SECRETPOISON`)).toEqual([key]);
    }
  });

  it('finds the long words inside a joined key', () => {
    for (const key of ['sessionid', 'accesstoken', 'xsrftoken', 'clientsecret', 'apikey', 'userpassword']) {
      expect(credentialQueryKeys(`orders?${key}=SECRETPOISON`)).toEqual([key]);
    }
  });

  it('leaves ordinary keys alone, including ones that only contain a short word', () => {
    for (const key of ['page', 'view', 'keyboard', 'zipcode', 'design', 'monkey', 'q', 'sort']) {
      expect(credentialQueryKeys(`orders?${key}=1`)).toEqual([]);
    }
  });

  it('reads every key of the query and reports each credential-like one once, in order', () => {
    expect(credentialQueryKeys('orders?view=1&token=SECRETPOISON;code=SECRETPOISON&token=SECRETPOISON')).toEqual([
      'token',
      'code',
    ]);
  });

  it('reads a key with no value, and a percent-encoded key', () => {
    expect(credentialQueryKeys('orders?token')).toEqual(['token']);
    expect(credentialQueryKeys('orders?%74oken=SECRETPOISON')).toEqual(['%74oken']);
  });

  it('reads a query inside a selector and stops at the quote that ends it', () => {
    expect(credentialQueryKeys('a[href$="report?session=SECRETPOISON"]>span')).toEqual(['session']);
    expect(credentialQueryKeys('a[href$="report?view=1"][data-token=SECRETPOISON]')).toEqual([]);
  });

  it('reads a query after a hash route', () => {
    expect(credentialQueryKeys('http://127.0.0.1:5173/#/jobs?token=SECRETPOISON')).toEqual(['token']);
  });

  it('finds nothing in text without a query', () => {
    expect(credentialQueryKeys('clusters')).toEqual([]);
    expect(credentialQueryKeys('rule-token=SECRETPOISON')).toEqual([]);
    expect(credentialQueryKeys('')).toEqual([]);
  });

  it('never returns a value', () => {
    const keys = credentialQueryKeys('orders?token=SECRETPOISON&key=SECRETPOISON');
    expect(keys.join(' ')).not.toContain('SECRETPOISON');
  });
});
