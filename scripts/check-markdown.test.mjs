import { describe, expect, it } from 'vitest';
import { checkMarkdown, splitTableRow } from './check-markdown.mjs';

describe('splitTableRow', () => {
  it('splits cells and ignores escaped pipes and code spans', () => {
    expect(splitTableRow('| a | b \\| c | `x|y` |')).toEqual(['a', 'b | c', '`x|y`']);
    expect(splitTableRow('a | b')).toEqual(['a', 'b']);
  });
});

describe('checkMarkdown', () => {
  it('accepts a consistent table, closed fence and existing link', () => {
    const md = [
      '# Title',
      '',
      '| A | B |',
      '| :--- | ---: |',
      '| 1 | 2 |',
      '',
      '```bash',
      'echo "| not | a | table |"  ',
      '```',
      '',
      'See [guide](./docs/guide.md) and [site](https://example.com).',
    ].join('\n');
    // Trailing spaces inside the fence still count; remove them here.
    expect(checkMarkdown(md.replace('  \n```', '\n```'), () => true)).toEqual([]);
  });

  it('reports table row and separator width mismatches with lines', () => {
    const md = ['| A | B | C |', '| --- | --- |', '| 1 | 2 |'].join('\n');
    const issues = checkMarkdown(md);
    expect(issues).toContainEqual({
      line: 2,
      message: 'table separator has 2 cell(s), header has 3',
    });
    expect(issues).toContainEqual({
      line: 3,
      message: 'table row has 2 cell(s), header has 3',
    });
  });

  it('reports invalid separator cells', () => {
    const md = ['| A | B |', '| -- | -x- |', '| 1 | 2 |'].join('\n');
    const messages = checkMarkdown(md).map((i) => i.message);
    expect(messages).toContain('invalid table separator cell "--" (want ---, :---, ---: or :---:)');
    expect(messages).toContain('invalid table separator cell "-x-" (want ---, :---, ---: or :---:)');
  });

  it('reports unclosed fences, trailing whitespace and broken links', () => {
    const md = ['text  ', '[missing](./nope.md)', '```js', 'code'].join('\n');
    expect(checkMarkdown(md, () => false)).toEqual([
      { line: 1, message: 'trailing whitespace' },
      { line: 2, message: 'broken relative link: ./nope.md' },
      { line: 3, message: 'unclosed fenced code block' },
    ]);
  });

  it('does not treat pipes inside fenced blocks as tables', () => {
    const md = ['~~~', '| A |', '| --- | --- |', '~~~'].join('\n');
    expect(checkMarkdown(md)).toEqual([]);
  });
});
