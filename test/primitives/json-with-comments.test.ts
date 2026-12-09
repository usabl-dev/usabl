import ts from 'typescript';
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
      '{"a": 1,,}',
      '[,]',
    ]) {
      expect(parseJsonWithComments(text)).toBeNull();
    }
  });

  // Each text below is a valid tsconfig: TypeScript reads it with no error. The reader must give
  // the value TypeScript gives. A config it cannot read is a coverage gap, so a false error blocks a
  // team whose config is fine.
  describe('reads what TypeScript reads', () => {
    const typescriptReads = (text: string): unknown => {
      const read = ts.parseConfigFileTextToJson('tsconfig.json', text);
      expect(read.error).toBeUndefined();
      return read.config;
    };
    const readsAsTypescript = (text: string): void => {
      expect(parseJsonWithComments(text)).toEqual({ value: typescriptReads(text) });
    };

    it('an empty file, or one that holds only white space', () => {
      readsAsTypescript('');
      readsAsTypescript(' \n\t\r\n');
    });

    it('a file that holds only comments', () => {
      readsAsTypescript('// only a comment');
      readsAsTypescript('/* only a comment */\n// and another\n');
    });

    it('a no-break space between tokens', () => {
      readsAsTypescript('{ "compilerOptions": {"baseUrl": "."}}');
    });

    it('a form feed between tokens', () => {
      readsAsTypescript('{\f"compilerOptions": {"baseUrl": "."}\f}');
    });

    it('a \\x41 style escape in a string', () => {
      readsAsTypescript(String.raw`{"compilerOptions": {"paths": {"@\x41/*": ["src/\x41/*"]}}}`);
    });

    it('the other spaces and escapes TypeScript reads', () => {
      readsAsTypescript('{\v"a": 　﻿"b"\u0085}');
      readsAsTypescript(String.raw`{"a": "\v \' \q \0 \u{41} \u{1F600} 😀 \ud83d"}`);
      readsAsTypescript('{"a": "line \\\ncontinued \\\r\nand \\ here"}');
      readsAsTypescript('{"a": "a raw\ttab and a raw line separator"}');
    });

    it('the number forms TypeScript reads', () => {
      readsAsTypescript('{"a": 0x1F, "b": 0o17, "c": 0B101, "d": .5, "e": 1., "f": 1_000, "g": 1.e3, "h": 0x1_F}');
      readsAsTypescript('{"a": [1e3, 2.5E-1, 0, 0.0, 10, 123456789012345678901234567890, 1e999]}');
    });

    it('a minus sign apart from its number', () => {
      readsAsTypescript('{"a": - 1, "b": -\n/* note */ .5, "c": -0x10}');
    });

    it('gives an error where TypeScript reports one', () => {
      for (const text of [
        String.raw`{"a": "\1"}`,
        String.raw`{"a": "\8"}`,
        String.raw`{"a": "\x4"}`,
        String.raw`{"a": "\u12"}`,
        String.raw`{"a": "\u{110000}"}`,
        String.raw`{"a": "\u{41"}`,
        String.raw`{"a": "\u{}"}`,
        '{"a": "ends with a backslash \\',
        '{"a": "a raw\nline feed"}',
        "{'a': 1}",
        '{"a": 01}',
        '{"a": 08}',
        '{"a": 1n}',
        '{"a": 1__0}',
        '{"a": 1_}',
        '{"a": 0x}',
        '{"a": 1e}',
        '{"a": 1a}',
        '{"a": +1}',
        '{"a": - "b"}',
        '{"a": 1.2.3}',
      ]) {
        expect(ts.parseConfigFileTextToJson('tsconfig.json', text).error).toBeDefined();
        expect(parseJsonWithComments(text)).toBeNull();
      }
    });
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
