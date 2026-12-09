import { describe, expect, it } from 'vitest';
import {
  credentialKeyWords,
  ELEMENT_KEY_RULE,
  PERCENT_DECODE_PASSES,
  SCREEN_ID_KEY_RULE,
} from '../../src/primitives/credential-query.js';

const RULES = { screenId: SCREEN_ID_KEY_RULE, elementKey: ELEMENT_KEY_RULE } as const;

describe('credentialKeyWords with the screen id rule', () => {
  it('finds each of the credential words as a whole key, in any case', () => {
    for (const key of ['token', 'sig', 'key', 'code', 'session', 'TOKEN', 'Session', 'auth', 'sid', 'jwt']) {
      expect(credentialKeyWords(`orders?${key}=SECRETPOISON`, SCREEN_ID_KEY_RULE)).toEqual([key.toLowerCase()]);
    }
  });

  it('finds a short word that is one part of a longer key', () => {
    expect(credentialKeyWords('orders?apiKey=SECRETPOISON', SCREEN_ID_KEY_RULE)).toEqual(['apikey', 'key']);
    expect(credentialKeyWords('orders?auth.code=SECRETPOISON', SCREEN_ID_KEY_RULE)).toEqual(['auth', 'code']);
  });

  it('refuses the short words in ordinary keys too, because a team writes its own screen ids', () => {
    expect(credentialKeyWords('list?sort_key=name', SCREEN_ID_KEY_RULE)).toEqual(['key']);
    expect(credentialKeyWords('list?sortKey=name', SCREEN_ID_KEY_RULE)).toEqual(['key']);
    expect(credentialKeyWords('docs?keyId=3', SCREEN_ID_KEY_RULE)).toEqual(['key']);
    expect(credentialKeyWords('cart?promo_code=X', SCREEN_ID_KEY_RULE)).toEqual(['code']);
  });
});

describe('credentialKeyWords with the element key rule', () => {
  it('finds the long words anywhere in a key, across separators', () => {
    expect(credentialKeyWords('a[href="/r?access_token=SECRETPOISON"]', ELEMENT_KEY_RULE)).toEqual(['token']);
    expect(credentialKeyWords('a[href="/r?api_key=SECRETPOISON"]', ELEMENT_KEY_RULE)).toEqual(['apikey']);
    expect(credentialKeyWords('a[href="/r?sessionid=SECRETPOISON"]', ELEMENT_KEY_RULE)).toEqual(['session']);
    expect(credentialKeyWords('a[href="/r?x-amz-signature=SECRETPOISON"]', ELEMENT_KEY_RULE)).toEqual(['signature']);
    expect(credentialKeyWords('a[href="/r?client_secret=SECRETPOISON"]', ELEMENT_KEY_RULE)).toEqual(['secret']);
  });

  it('leaves the short words alone, so ordinary links in markup are written', () => {
    for (const key of ['sort_key', 'sortKey', 'keyId', 'promo_code', 'code', 'key', 'sid', 'auth', 'sig', 'jwt']) {
      expect(credentialKeyWords(`a[href="/r?${key}=AB12"]`, ELEMENT_KEY_RULE)).toEqual([]);
    }
  });
});

describe('credentialKeyWords reads every place a URL parameter can be', () => {
  for (const [field, rule] of Object.entries(RULES)) {
    it(`leaves ordinary keys alone (${field})`, () => {
      for (const key of ['page', 'view', 'keyboard', 'zipcode', 'design', 'monkey', 'q', 'sort']) {
        expect(credentialKeyWords(`orders?${key}=1`, rule)).toEqual([]);
      }
    });

    it(`reads the fragment (${field})`, () => {
      expect(credentialKeyWords('orders#access_token=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?view=1#access_token=SECRETPOISON&state=1', rule)).toEqual(['token']);
      expect(credentialKeyWords('http://127.0.0.1:5173/#/jobs?token=SECRETPOISON', rule)).toEqual(['token']);
    });

    it(`reads path parameters (${field})`, () => {
      expect(credentialKeyWords('/app;jsessionid=SECRETPOISON', rule)).toEqual(['session']);
      expect(credentialKeyWords('/app;jsessionid=SECRETPOISON?view=1', rule)).toEqual(['session']);
    });

    it(`does not read a CSS id or class as a parameter (${field})`, () => {
      expect(credentialKeyWords('main>input#session-timeout', rule)).toEqual([]);
      expect(credentialKeyWords('a#token-link.token', rule)).toEqual([]);
    });

    it(`decodes percent escapes until the text stops changing (${field})`, () => {
      expect(credentialKeyWords('orders?%74oken=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?%2574oken=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?%252574oken=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?%54OKEN=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders%3Ftoken%3DSECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders%23access_token%3DSECRETPOISON', rule)).toEqual(['token']);
    });

    it(`decodes as many times as its small fixed limit allows (${field})`, () => {
      let key = 'token';
      for (let pass = 0; pass < PERCENT_DECODE_PASSES; pass += 1) key = key.replace(/%/g, '%25').replace(/^t/, '%74');
      expect(credentialKeyWords(`orders?${key}=SECRETPOISON`, rule)).toEqual(['token']);
      expect(PERCENT_DECODE_PASSES).toBeLessThanOrEqual(8);
    });

    it(`reads a value that is itself a URL, plain or encoded (${field})`, () => {
      expect(credentialKeyWords('login?next=/cb?token=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('login?next=%2Fcb%3Ftoken%3DSECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('login?next=https%3A%2F%2Fidp.example%2Fcb%23access_token%3DSECRETPOISON', rule)).toEqual(['token']);
    });

    it(`reads the forms a selector or a browser writes (${field})`, () => {
      expect(credentialKeyWords('a#cb\\?token\\=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('a[href$="report?session=SECRETPOISON"]>span', rule)).toEqual(['session']);
      expect(credentialKeyWords('orders?access+token=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?token[]=SECRETPOISON', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?token', rule)).toEqual(['token']);
      expect(credentialKeyWords('orders?view=1&amp;token=SECRETPOISON', rule)).toEqual(['token']);
    });

    it(`does not throw on a broken escape (${field})`, () => {
      expect(credentialKeyWords('orders?token=%E0%A4%A&x=%', rule)).toEqual(['token']);
    });

    it(`finds nothing in text without a URL parameter (${field})`, () => {
      expect(credentialKeyWords('clusters', rule)).toEqual([]);
      expect(credentialKeyWords('rule-token=SECRETPOISON', rule)).toEqual([]);
      expect(credentialKeyWords('', rule)).toEqual([]);
    });
  }
});

describe('credentialKeyWords returns only words from its rule', () => {
  const hostile = [
    'orders?token=SECRETPOISON',
    'orders?token%3DSECRETPOISON',
    'orders?api_key/SECRETPOISON',
    'orders?SECRETPOISON_token',
    'orders?tokenSECRETPOISON=1',
    'orders#access_token=SECRETPOISON',
    '/app;jsessionid=SECRETPOISON',
    'login?next=%2Fcb%3Ftoken%3DSECRETPOISON',
    'a[href="/r?token=https://idp.example/cb?session_SECRETPOISON"]',
  ];

  for (const [field, rule] of Object.entries(RULES)) {
    it(`never returns text from the input (${field})`, () => {
      const allowed = new Set([...rule.anywhere, ...rule.wholeWord]);
      for (const text of hostile) {
        const words = credentialKeyWords(text, rule);
        expect(words.length).toBeGreaterThan(0);
        for (const word of words) expect(allowed.has(word)).toBe(true);
      }
    });
  }

  it('reports each word once, in sorted order', () => {
    expect(credentialKeyWords('orders?view=1&token=SECRETPOISON;code=SECRETPOISON&token=SECRETPOISON', SCREEN_ID_KEY_RULE)).toEqual([
      'code',
      'token',
    ]);
  });
});
