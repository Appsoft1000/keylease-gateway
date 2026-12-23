import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Keeps docs/event-schema.md in step with the events the contract publishes, by
// reading both as text.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n');

/** Text between the bracket at `open` and its match, exclusive. */
function bracketed(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if ('([{'.includes(source[i])) depth += 1;
    if (')]}'.includes(source[i])) depth -= 1;
    if (depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`unbalanced bracket at offset ${open}`);
}

/** Split on commas that are not nested in brackets; ignores a trailing comma. */
function splitTopLevel(text) {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if ('([{'.includes(char)) depth += 1;
    if (')]}'.includes(char)) depth -= 1;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/** 'value' for a bare value, otherwise the number of tuple or map fields. */
function shape(text) {
  if (text.startsWith('(')) return `tuple of ${splitTopLevel(bracketed(text, 0)).length}`;
  if (text.startsWith('{')) return `map of ${splitTopLevel(bracketed(text, 0)).length}`;
  return 'value';
}

/** Every event published in lib.rs, as { name, topics, data }. */
function publishedEvents(source) {
  return [...source.matchAll(/\.publish\(/g)].flatMap((match) => {
    const call = bracketed(source, match.index + match[0].length - 1);
    const [topicTuple, dataArg, ...rest] = splitTopLevel(call);
    if (!topicTuple?.startsWith('(') || dataArg === undefined || rest.length > 0) {
      throw new Error(`cannot read publish(${call})`);
    }
    const topics = splitTopLevel(bracketed(topicTuple, 0));
    const before = source.slice(0, match.index);

    const symbol = /^Symbol::new\(\s*&?env,\s*(?:"(\w+)"|(\w+))\s*,?\s*\)$/.exec(topics[0]);
    if (symbol === null) throw new Error(`cannot read event name from ${topics[0]}`);
    let names = [symbol[1]];
    if (symbol[2] !== undefined) {
      // The name is a local: `let event = if paused { "paused" } else { ... };`
      const start = before.lastIndexOf(`let ${symbol[2]} = `);
      const binding = start === -1 ? '' : source.slice(start, source.indexOf(';', start));
      names = [...binding.matchAll(/"(\w+)"/g)].map(([, name]) => name);
      if (names.length === 0) throw new Error(`cannot resolve event name ${symbol[2]}`);
    }

    let data = shape(dataArg);
    if (dataArg === 'data') {
      // A map built field by field just above the publish call.
      const start = before.lastIndexOf('let mut data: Map<');
      if (start === -1) throw new Error('cannot resolve the data map');
      data = `map of ${[...before.slice(start).matchAll(/\bdata\.set\(/g)].length}`;
    }
    return names.map((name) => ({ name, topics: topics.length, data }));
  });
}

/** Rows of the first table under `## <heading>`, as arrays of cells. */
function tableRows(doc, heading) {
  const section = doc.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0];
  if (section === undefined) throw new Error(`section "${heading}" not found`);
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

const unquote = (cell) => cell.replace(/^`|`$/g, '');
const byName = (a, b) => a.name.localeCompare(b.name);

describe('docs/event-schema.md', () => {
  const source = read('contracts/keylease-core/src/lib.rs');
  const doc = read('docs/event-schema.md');
  const published = publishedEvents(source);
  const documented = tableRows(doc, 'Events').map(([name, topics, data]) => ({
    name: unquote(name),
    topicNames: splitTopLevel(bracketed(unquote(topics), 0)),
    data: shape(unquote(data)),
  }));

  it('documents exactly the events the contract publishes, with their shapes', () => {
    expect(published.length).toBeGreaterThan(0);
    expect(
      documented
        .map(({ name, topicNames, data }) => ({ name, topics: topicNames.length, data }))
        .sort(byName),
    ).toEqual([...published].sort(byName));
  });

  it('puts the event name in the first topic of every row', () => {
    for (const { name, topicNames } of documented) expect(topicNames[0]).toBe(name);
  });

  it('says when every event fires', () => {
    expect(tableRows(doc, 'When each event fires').map(([name]) => unquote(name))).toEqual(
      documented.map(({ name }) => name),
    );
  });

  it('names the contract version it describes', () => {
    const version = /^version = "([^"]+)"/m.exec(
      read('contracts/keylease-core/Cargo.toml'),
    )?.[1];
    expect(doc).toContain(`contract source version \`${version}\``);
  });

  it('is linked from the README event section', () => {
    expect(read('README.md')).toContain('](./docs/event-schema.md)');
  });
});
