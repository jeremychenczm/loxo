import { describe, expect, it } from 'vitest';
import { parseInline, parseRichText } from './rich-text';

describe('parseInline', () => {
  it('finds inline code and bold', () => {
    expect(parseInline('Reads `expiresAt` from **the API**.')).toEqual([
      { kind: 'text', text: 'Reads ' },
      { kind: 'code', text: 'expiresAt' },
      { kind: 'text', text: ' from ' },
      { kind: 'strong', text: 'the API' },
      { kind: 'text', text: '.' },
    ]);
  });

  it('leaves a lone backtick or empty markers alone', () => {
    expect(parseInline('a ` b ** c')).toEqual([{ kind: 'text', text: 'a ` b ** c' }]);
    expect(parseInline('``')).toEqual([{ kind: 'text', text: '``' }]);
  });

  it('never reads HTML', () => {
    expect(parseInline('<b>hi</b>')).toEqual([{ kind: 'text', text: '<b>hi</b>' }]);
  });
});

describe('parseRichText', () => {
  it('splits paragraphs on blank lines and keeps line breaks inside one', () => {
    const blocks = parseRichText('one\ntwo\n\nthree');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ kind: 'paragraph', lines: [[{ kind: 'text', text: 'one' }], [{ kind: 'text', text: 'two' }]] });
  });

  it('groups bullet and numbered items into lists', () => {
    const blocks = parseRichText('The form is updated:\n- Reads it\n- Adds a test\n1. first\n2. second\nDone.');
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'list', 'paragraph']);
    expect(blocks[1]).toMatchObject({ kind: 'list', ordered: false, items: [[{ text: 'Reads it' }], [{ text: 'Adds a test' }]] });
    expect(blocks[2]).toMatchObject({ kind: 'list', ordered: true });
  });

  it('keeps fenced code verbatim, even when the fence is never closed', () => {
    expect(parseRichText('Run:\n```sh\nnpm test\n- not a list\n```\nok')).toEqual([
      { kind: 'paragraph', lines: [[{ kind: 'text', text: 'Run:' }]] },
      { kind: 'code', text: 'npm test\n- not a list' },
      { kind: 'paragraph', lines: [[{ kind: 'text', text: 'ok' }]] },
    ]);
    expect(parseRichText('```\nopen')).toEqual([{ kind: 'code', text: 'open' }]);
  });

  it('handles Windows line endings', () => {
    expect(parseRichText('a\r\n\r\nb')).toHaveLength(2);
  });
});
