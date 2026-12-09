import { describe, expect, it } from 'vitest';
import { parseJsonWithComments } from '../../src/primitives/json-with-comments.js';

// A tsconfig or jsconfig is JSON that may hold comments and trailing commas, and most real ones
// hold a comment. JSON.parse refuses both.
describe('parseJsonWithComments', () => {
  it('reads plain JSON as JSON.parse does', () => {
    expect(parseJsonWithComments('{"a": [1, 2, {"b": null}], "c": "d"}')).toEqual({
      value: { a: [1, 2, { b: null }], c: 'd' },
    });
  });

  it('drops line comments', () => {
    const text = '{\n  // the compiler options\n  "compilerOptions": { "baseUrl": "." } // trailing note\n}\n// end';
    expect(parseJsonWithComments(text)).toEqual({ value: { compilerOptions: { baseUrl: '.' } } });
  });

  // TypeScript ends a line comment at a carriage return, U+2028, or U+2029 too, so the text after
  // one of them is read. Reading it as part of the comment would drop the aliases it holds.
  it('ends a line comment at every line break TypeScript knows', () => {
    for (const lineBreak of ['\n', '\r', '\r\n', ' ', ' ']) {
      const text = `{"compilerOptions":{"paths":{"@a/*":["src/a/*"], // old${lineBreak}"@b/*":["src/b/*"]\n}}}`;
      expect(parseJsonWithComments(text)).toEqual({
        value: { compilerOptions: { paths: { '@a/*': ['src/a/*'], '@b/*': ['src/b/*'] } } },
      });
    }
  });

  it('drops block comments, on one line or many', () => {
    const text = '/* header\n * more\n */{"a": /* inline */ 1, /**/"b": 2}';
    expect(parseJsonWithComments(text)).toEqual({ value: { a: 1, b: 2 } });
  });

  it('drops a trailing comma in an object and in an array', () => {
    const text = '{"paths": {"@/*": ["src/*",],}, "list": [1, 2 ,\n],}';
    expect(parseJsonWithComments(text)).toEqual({ value: { paths: { '@/*': ['src/*'] }, list: [1, 2] } });
  });

  it('drops a trailing comma that a comment follows', () => {
    const text = '{"a": 1, // last\n /* still last */ }';
    expect(parseJsonWithComments(text)).toEqual({ value: { a: 1 } });
  });

  it('leaves string contents alone, even when they look like a comment or a trailing comma', () => {
    const text = '{"@app/*": ["src/*"], "url": "http://example.test/a", "glob": "src/**/*.ts", "odd": ",}", "also": ",]"}';
    expect(parseJsonWithComments(text)).toEqual({
      value: { '@app/*': ['src/*'], url: 'http://example.test/a', glob: 'src/**/*.ts', odd: ',}', also: ',]' },
    });
  });

  it('reads an escaped quote and an escaped backslash inside a string', () => {
    const text = String.raw`{"a": "say \"hi\" // not a comment", "b": "ends with a backslash \\", "c": 1,}`;
    expect(parseJsonWithComments(text)).toEqual({
      value: { a: 'say "hi" // not a comment', b: 'ends with a backslash \\', c: 1 },
    });
  });

  it('skips a byte order mark at the start', () => {
    expect(parseJsonWithComments('﻿{"a": 1}')).toEqual({ value: { a: 1 } });
  });

  it('keeps two values that only a comment separates apart, so they never join into one', () => {
    expect(parseJsonWithComments('{"a": 1/**/2}')).toBeNull();
  });

  it('returns null for a file that is truly broken, and never throws', () => {
    for (const text of [
      '{"a": 1',
      '{"a": }',
      '{"a": "never closed}',
      '{"a": 1 /* never closed',
      '{a: 1}',
      '',
      '// only a comment',
      '{"a": 1,,}',
      '[,]',
    ]) {
      expect(parseJsonWithComments(text)).toBeNull();
    }
  });

  it('reads a large file of many comments, strings, and commas', () => {
    const entries: string[] = [];
    for (let index = 0; index < 20000; index += 1) {
      entries.push(`/* ${index} */ "k${index}": "v // ${index} /* ,}", // note ${index}\n`);
    }
    const parsed = parseJsonWithComments(`{${entries.join('')}}`);
    expect(parsed).not.toBeNull();
    const value = parsed?.value as Record<string, string>;
    expect(Object.keys(value)).toHaveLength(20000);
    expect(value['k19999']).toBe('v // 19999 /* ,}');
  });

  it('returns null for a large block comment that never closes', () => {
    expect(parseJsonWithComments(`{"a": 1 ${'/*'.repeat(200000)}`)).toBeNull();
    expect(parseJsonWithComments(`{"a": "${'\\"'.repeat(200000)}`)).toBeNull();
  });
});
