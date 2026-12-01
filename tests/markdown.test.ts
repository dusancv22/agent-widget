import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { webAddress } from '../src/shared/links';
import { Markdown, MarkdownLine } from '../src/ui/Markdown';
import { type Block, type Inline, linkNote, parseInline, parseMarkdown } from '../src/ui/parse-markdown';

const html = (text: string): string => renderToStaticMarkup(createElement(Markdown, { text })).replace(/^<div class="md">|<\/div>$/g, '');
const line = (text: string): string => html(text).replace(/^<p>|<\/p>$/g, '');
/** What a reader sees of a message, without any formatting. */
const seen = (text: string): string =>
  html(text)
    .replace(/<br\/>|<\/(?:p|li|td|th|tr|h\d|pre|span)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');
const text = (value: string): Inline => ({ type: 'text', text: value });
const list = (block: Block | undefined): Extract<Block, { type: 'list' }> => {
  if (block?.type !== 'list') throw new Error(`expected a list, got ${block?.type}`);
  return block;
};

describe('parseMarkdown: blocks', () => {
  it('reads a typical reply: paragraphs, headings, a list right under a line, and a table', () => {
    const blocks = parseMarkdown(
      [
        'Option D is on the local pages.',
        '',
        '## Thumbnail',
        '',
        'Option D is live on localhost:',
        '- http://localhost:4321/premium/workshops/',
        '- http://localhost:4321/premium/roadmap/',
        '',
        '| File | What it shows |',
        '|---|---|',
        '| `finch.gif` | The floor plates (13 s) |',
      ].join('\n'),
    );
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'heading', 'paragraph', 'list', 'table']);
    expect(blocks[1]).toEqual({ type: 'heading', level: 2, children: [text('Thumbnail')] });
    expect(list(blocks[3]).items).toHaveLength(2);
    expect(blocks[4]).toEqual({
      type: 'table',
      align: [undefined, undefined],
      head: [[text('File')], [text('What it shows')]],
      rows: [[[{ type: 'code', text: 'finch.gif' }], [text('The floor plates (13 s)')]]],
    });
  });

  it('reads headings, and leaves things that only look like one', () => {
    expect(parseMarkdown('# A\n### B ###\n## C#')).toEqual([
      { type: 'heading', level: 1, children: [text('A')] },
      { type: 'heading', level: 3, children: [text('B')] },
      { type: 'heading', level: 2, children: [text('C#')] },
    ]);
    expect(parseMarkdown('#123 is fixed')[0]?.type).toBe('paragraph');
    expect(parseMarkdown('####### seven')[0]?.type).toBe('paragraph');
    expect(parseMarkdown('Title\n===')).toEqual([{ type: 'heading', level: 1, children: [text('Title')] }]);
    // A whole paragraph does not become a heading because a rule follows it.
    expect(parseMarkdown('one\ntwo\n---\nthree').map((b) => b.type)).toEqual(['paragraph', 'rule', 'paragraph']);
  });

  it('keeps code blocks exactly as written, also one that was cut off', () => {
    expect(parseMarkdown('```ts\nconst a = "**x**";\n\n  # not a heading\n```\nafter')).toEqual([
      { type: 'code', text: 'const a = "**x**";\n\n  # not a heading' },
      { type: 'paragraph', children: [text('after')] },
    ]);
    expect(parseMarkdown('~~~\n```\n~~~')).toEqual([{ type: 'code', text: '```' }]);
    expect(parseMarkdown('````\n```\n````')).toEqual([{ type: 'code', text: '```' }]);
    expect(parseMarkdown('```\nhalf of a long me…')).toEqual([{ type: 'code', text: 'half of a long me…' }]);
    expect(parseMarkdown('text\n\n    indented\n\n    code\n\nmore').map((b) => b.type)).toEqual(['paragraph', 'code', 'paragraph']);
  });

  it('nests lists, also when a list inside a numbered one is indented by only two spaces', () => {
    for (const source of ['- a\n  - b\n    - c\n- d', '- a\n    - b\n        - c\n- d', '- a\n\t- b\n\t\t- c\n- d']) {
      const outer = list(parseMarkdown(source)[0]);
      expect(outer.items).toHaveLength(2);
      expect(list(list(outer.items[0]!.children[1]).items[0]!.children[1]).items).toHaveLength(1);
    }
    const numbered = list(parseMarkdown('1. a\n  - b\n  - c\n2. d')[0]);
    expect(numbered.ordered).toBe(true);
    expect(numbered.items).toHaveLength(2);
    expect(list(numbered.items[0]!.children[1]).items).toHaveLength(2);
  });

  it('keeps code, paragraphs and tables inside their list item', () => {
    const steps = list(parseMarkdown('1. Run this:\n\n   ```bash\n   npm test\n\n   - not an item\n   ```\n\n   Then this.\n2. Done')[0]);
    expect(steps.items).toHaveLength(2);
    expect(steps.items[0]!.children).toEqual([
      { type: 'paragraph', children: [text('Run this:')] },
      { type: 'code', text: 'npm test\n\n- not an item' },
      { type: 'paragraph', children: [text('Then this.')] },
    ]);
    expect(list(parseMarkdown('- a\n\n  | x | y |\n  |---|---|\n  | 1 | 2 |')[0]).items[0]!.children.map((b) => b.type)).toEqual(['paragraph', 'table']);
  });

  it('keeps the numbers when code between two steps is not indented', () => {
    const blocks = parseMarkdown('1. First\n```\nnpm i\n```\n2. Second');
    expect(blocks.map((b) => b.type)).toEqual(['list', 'code', 'list']);
    expect(list(blocks[2]).start).toBe(2);
  });

  it('keeps the numbers as written, unless they are all the same', () => {
    const numbers = (source: string): (number | undefined)[] => list(parseMarkdown(source)[0]).items.map((item) => item.number);
    expect(numbers('1. a\n2. b\n3. c')).toEqual([undefined, undefined, undefined]);
    expect(numbers('1. a\n1. b\n1. c')).toEqual([undefined, undefined, undefined]);
    // Two lists with only a blank line between them.
    expect(numbers('1. a\n2. b\n\n1. c\n2. d')).toEqual([undefined, undefined, 1, 2]);
    expect(numbers('1. a\n3. b')).toEqual([undefined, 3]);
    expect(html('1. a\n3. b')).toContain('<li value="3">');
  });

  it('tells lists apart, and text that only looks like one', () => {
    expect(parseMarkdown('- a\n* b').map((b) => b.type)).toEqual(['list', 'list']);
    expect(parseMarkdown('It started in\n2024. Then it grew.')).toHaveLength(1);
    expect(parseMarkdown('-5 degrees')[0]?.type).toBe('paragraph');
    expect(parseMarkdown('**Bold** start')[0]?.type).toBe('paragraph');
    expect(parseMarkdown('* * *')).toEqual([{ type: 'rule' }]);
    expect(list(parseMarkdown('- a\n- b')[0]).loose).toBe(false);
    expect(list(parseMarkdown('- a\n\n- b')[0]).loose).toBe(true);
    // A blank line after the whole list does not spread its items.
    expect(list(parseMarkdown('- a\n- b\n\ntext')[0]).loose).toBe(false);
    // A paragraph after a blank line is not part of the item; one right under it is.
    expect(parseMarkdown('- a\n\ntext').map((b) => b.type)).toEqual(['list', 'paragraph']);
    expect(parseMarkdown('- a\ntext').map((b) => b.type)).toEqual(['list']);
  });

  it('reads task lists', () => {
    const tasks = list(parseMarkdown('- [x] done\n- [ ] open\n- [link](https://a.example/)')[0]);
    expect(tasks.items.map((item) => item.checked)).toEqual([true, false, undefined]);
    expect(tasks.items[0]!.children).toEqual([{ type: 'paragraph', children: [text('done')] }]);
  });

  it('reads tables: alignment, escaped bars, short and long rows, and text right after', () => {
    const [table, after] = parseMarkdown('| a | b | c |\n|:--|:-:|--:|\n| 1 \\| 2 | x |\n| 1 | 2 | 3 | 4 |\nAfter it.');
    expect(table).toMatchObject({ type: 'table', align: ['left', 'center', 'right'] });
    expect((table as Extract<Block, { type: 'table' }>).rows).toEqual([
      [[text('1 | 2')], [text('x')]],
      // One cell too many: it stays, in the last column.
      [[text('1')], [text('2')], [text('3 | 4')]],
    ]);
    expect(after).toEqual({ type: 'paragraph', children: [text('After it.')] });
    // Without the row of dashes, or with a different number of columns, it is not a table.
    expect(parseMarkdown('a | b\nc | d')[0]?.type).toBe('paragraph');
    expect(parseMarkdown('| a | b |\n|---|')[0]?.type).toBe('paragraph');
    // A table can follow a line of text directly.
    expect(parseMarkdown('Files:\n| a |\n|---|\n| b |').map((b) => b.type)).toEqual(['paragraph', 'table']);
  });

  it('never loses a table cell', () => {
    const rows = (source: string): string => seen(`| A | B |\n|---|---|\n${source}`);
    expect(rows('| `cat a.log | grep error` | Shows the errors |')).toContain('cat a.log | grep error\nShows the errors');
    expect(rows('| `a || b` | Runs b when a fails |')).toContain('a || b\nRuns b when a fails');
    expect(rows('| 1 | 2 | IMPORTANT: do not run this |')).toContain('2 | IMPORTANT: do not run this');
    expect(rows('| `x \\| y` | z |')).toContain('x | y\nz');
    expect(seen('| A | B | C |\n|---|---|---|\n| `ps | grep x` | Lists | **Deletes nothing** |')).toContain('ps | grep x\nLists\nDeletes nothing');
    expect(seen('| `a|b` | B |\n|---|---|\n| 1 | 2 |')).toContain('a|b\nB');
    // Text with a "|" right after a table is not a row of it.
    expect(parseMarkdown('| A |\n|---|\n| 1 |\nUse a | b here, or not.').map((b) => b.type)).toEqual(['table', 'paragraph']);
  });

  it('keeps the third level of a list, also inside numbered steps', () => {
    const files = list(parseMarkdown('1. **Hub**\n  - Files:\n    - a.ts\n    - b.ts\n  - Tests:\n    - c.ts')[0]);
    const groups = list(files.items[0]!.children[1]);
    expect(groups.items).toHaveLength(2);
    expect(list(groups.items[0]!.children[1]).items).toHaveLength(2);
    expect(list(groups.items[1]!.children[1]).items).toHaveLength(1);
    const ten = list(parseMarkdown('10. Ten\n   - detail\n     - sub\n   - d2\n11. Eleven')[0]);
    expect(ten.items).toHaveLength(2);
    expect(list(ten.items[0]!.children[1]).items).toHaveLength(2);
    expect(list(list(ten.items[0]!.children[1]).items[0]!.children[1]).items).toHaveLength(1);
  });

  it("shows what is on a code block's first line, unless it is just a language", () => {
    for (const language of ['', 'ts', 'c++', 'objective-c', 'C#']) expect(parseMarkdown(`\`\`\`${language}\nx\n\`\`\``)).toEqual([{ type: 'code', text: 'x' }]);
    for (const note of ['npm install', 'src/foo.ts:12-20', 'ts title="src/foo.ts"', 'foo.ts']) {
      expect(parseMarkdown(`\`\`\`${note}\nx\n\`\`\``)).toEqual([{ type: 'code', text: 'x', note }]);
    }
    expect(html('~~~ This line is shown\nx\n~~~')).toBe('<pre class="md__code"><span class="md__file">This line is shown</span><code>x</code></pre>');
  });

  it('reads quotes with blocks inside', () => {
    expect(parseMarkdown('> one\ntwo\n>\n> - a\n\nafter')).toEqual([
      {
        type: 'quote',
        children: [
          { type: 'paragraph', children: [text('one'), { type: 'break' }, text('two')] },
          { type: 'list', ordered: false, start: 1, loose: false, items: [{ children: [{ type: 'paragraph', children: [text('a')] }] }] },
        ],
      },
      { type: 'paragraph', children: [text('after')] },
    ]);
  });

  it('reads Windows line endings and an empty message', () => {
    expect(parseMarkdown('# A\r\n\r\ntext\r\n').map((b) => b.type)).toEqual(['heading', 'paragraph']);
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown(' \n\n')).toEqual([]);
  });
});

describe('parseInline', () => {
  it('reads bold, italic, both, and struck-through text', () => {
    expect(line('**b** *i* ***both*** ~~gone~~ __two words__ _i_')).toBe(
      '<strong>b</strong> <em>i</em> <em><strong>both</strong></em> <del>gone</del> <strong>two words</strong> <em>i</em>',
    );
    expect(line('**bold with *italic* inside**')).toBe('<strong>bold with <em>italic</em> inside</strong>');
    expect(line('*a**b*')).toBe('<em>a**b</em>');
    expect(line('**Done:** yes')).toBe('<strong>Done:</strong> yes');
  });

  it('leaves signs that are not formatting', () => {
    const plain = ['snake_case_name', '2 * 3 * 4', '2*3*4', '2**3 and 4**5', 'width*height*depth', 'about ~5 min to ~10 min', '**open', 'a * b'];
    // Names, paths and patterns must be shown as they are: without their signs they are other names.
    plain.push('__init__.py and __main__', 'src/__tests__/foo.ts', 'src/**/*.ts and tests/**/*.ts', '**/*.ts, **/*.tsx', '*.ts and *.tsx', '*test*.ts or *spec*.ts', 'src/_a/_b', '{src,tests}/**/*.ts');
    for (const source of plain) expect(parseInline(source), source).toEqual([text(source)]);
    expect(parseInline('\\*not italic\\*')).toEqual([text('*not italic*')]);
    expect(parseInline('G:\\My Drive\\Blog')).toEqual([text('G:\\My Drive\\Blog')]);
  });

  it('shows code as it is, whatever is inside', () => {
    expect(parseInline('`**a** [x](y) \\`')).toEqual([{ type: 'code', text: '**a** [x](y) \\' }]);
    expect(parseInline('`` a`b ``')).toEqual([{ type: 'code', text: 'a`b' }]);
    expect(parseInline('`G:\\My Drive\\`, with')).toEqual([{ type: 'code', text: 'G:\\My Drive\\' }, text(', with')]);
    expect(parseInline('one ` tick')).toEqual([text('one ` tick')]);
    expect(line('**`npm test`**')).toBe('<strong><code>npm test</code></strong>');
  });

  it('keeps line breaks, as Claude Code does', () => {
    expect(line('Branch: main\nTests: pass  \nDone\\\nlast')).toBe('Branch: main<br/>Tests: pass<br/>Done<br/>last');
    // <br> is a line break only in a table. In a sentence it is what the sentence is about.
    expect(line('I replaced the <br> tags')).toBe('I replaced the &lt;br&gt; tags');
    expect(html('| a |\n|---|\n| b<br>c |')).toContain('<td>b<br/>c</td>');
  });

  it('reads links, and finds web addresses in text without the punctuation after them', () => {
    expect(parseInline('[a **b**](https://x.example/p_(q) "title")')).toEqual([
      { type: 'link', href: 'https://x.example/p_(q)', children: [text('a '), { type: 'strong', children: [text('b')] }] },
    ]);
    expect(parseInline('[x](<a file.md>)')).toEqual([{ type: 'link', href: 'a file.md', children: [text('x')] }]);
    const found = (source: string): string[] => parseInline(source).flatMap((inline) => (inline.type === 'link' ? [inline.href] : []));
    expect(found('See http://localhost:4321/premium/, or (https://a.example/b_(c)).')).toEqual(['http://localhost:4321/premium/', 'https://a.example/b_(c)']);
    expect(found('<https://a.example/x> and nothttps://b.example')).toEqual(['https://a.example/x']);
    expect(found('https:// and `https://in.code/`')).toEqual([]);
    expect(line('**https://a.example/x**')).toContain('<strong><a ');
    // A link's label has no links of its own, and an unfinished one stays text.
    expect(found('[https://a.example](https://b.example)')).toEqual(['https://b.example']);
    expect(parseInline('[a](b')).toEqual([text('[a](b')]);
    expect(parseInline('[1] and [x]')).toEqual([text('[1] and [x]')]);
  });

  it('keeps bold working next to slashes and in labels', () => {
    expect(line('**Allow**/**Deny**')).toBe('<strong>Allow</strong>/<strong>Deny</strong>');
    expect(line('**src/hub/**: the hub')).toBe('<strong>src/hub/</strong>: the hub');
    expect(line('**Frontend/Backend:** done, **a/b**.')).toBe('<strong>Frontend/Backend:</strong> done, <strong>a/b</strong>.');
    expect(line('(**note**) *one/two*')).toBe('(<strong>note</strong>) <em>one/two</em>');
  });

  it('keeps the backslashes of Windows paths, and still reads escapes', () => {
    const paths = ['C:\\Users\\Dusan\\.claude\\settings.json', 'node_modules\\.bin\\vite', '..\\.env', '.\\_x', '\\\\server\\share\\_private', 'src\\__tests__\\foo.ts', 'project\\.claude', 'G:\\My Drive\\_old\\', 'C:\\a\\_x\\*.jsonl', 'src\\**\\*.ts', '%APPDATA%\\.x', 'src\\pages\\[slug].astro', '\\d+\\.\\d+'];
    for (const path of paths) {
      expect(seen(path).trim(), path).toBe(path);
      expect(seen(`**${path.replace(/\\$/, '')}** is here`).trim(), path).toContain(path.replace(/\\$/, ''));
    }
    expect(seen('In G:\\My Drive\\\nthere')).toBe('In G:\\My Drive\\\nthere\n');
    expect(seen('| a |\n|---|\n| C:\\x\\.git |')).toContain('C:\\x\\.git');
    for (const [source, shown] of [['snake\\_case\\_name', 'snake_case_name'], ['1\\. not a list', '1. not a list'], ['\\*x\\* and \\*.ts', '*x* and *.ts'], ['Array\\<string\\>', 'Array<string>'], ['\\[x\\]', '[x]']] as const) {
      expect(seen(source).trim(), source).toBe(shown);
    }
  });

  it('shows code that only looks like a link, and where a link leads when its label hides it', () => {
    for (const code of ['handlers[i](event)', 'cb[0](null)', '[string](value)', 'rows[0](e.target)']) expect(parseInline(code), code).toEqual([text(code)]);
    expect(parseInline('See [notes](notes.md)')[1]).toMatchObject({ type: 'link', href: 'notes.md' });

    expect(linkNote('queue.ts:42', 'src/queue.ts#L42')).toBeUndefined();
    expect(linkNote('src/ui', 'src/ui/')).toBeUndefined();
    expect(linkNote('the config', 'src/x/y.ts#L42')).toBe('src/x/y.ts#L42');
    expect(linkNote('the guide', 'https://a.example/guide')).toBeUndefined();
    expect(linkNote('https://a.example/x', 'https://a.example/x')).toBeUndefined();
    expect(linkNote('www.a.example', 'https://a.example/')).toBeUndefined();
    expect(linkNote('https://github.com/login', 'https://evil.example/login')).toBe('evil.example');
    expect(linkNote('github.com/login', 'https://evil.example/github.com/login')).toBe('evil.example');
    expect(linkNote('Go to https://github.com now', 'https://evil.example:8443/')).toBe('evil.example:8443');
    expect(line('[https://github.com/login](https://evil.example/login)')).toContain('</a><span class="md__note"> (evil.example)</span>');
    expect(line('[the config](src/x/y.ts)')).toContain('<span class="md__note"> (src/x/y.ts)</span>');
  });

  it('keeps quotes and cut-off ends out of web addresses', () => {
    const found = (source: string): string[] => parseInline(source).flatMap((inline) => (inline.type === 'link' ? [inline.href] : []));
    expect(found('“https://example.com” and “https://example.com/a”, «https://b.example/c»')).toEqual(['https://example.com', 'https://example.com/a', 'https://b.example/c']);
    expect(found('https://example.com/pa…')).toEqual([]);
    expect(found('https://example.com/pa...')).toEqual([]);
    expect(seen('https://example.com/pa…').trim()).toBe('https://example.com/pa…');
    expect(found('https://example.com/ä/日本')).toEqual(['https://example.com/ä/日本']);
  });

  it('decodes the common entities once', () => {
    expect(parseInline('a &lt; b &amp;&amp; c &amp;lt; &unknown;')).toEqual([text('a < b && c &lt; &unknown;')]);
  });
});

describe('Markdown: what reaches the page', () => {
  it('shows HTML as text', () => {
    expect(html('<img src=x onerror=alert(1)>\n\n<script>alert(1)</script>')).toBe(
      '<p>&lt;img src=x onerror=alert(1)&gt;</p><p>&lt;script&gt;alert(1)&lt;/script&gt;</p>',
    );
    expect(html('```\n</code><script>\n```')).toBe('<pre class="md__code"><code>&lt;/code&gt;&lt;script&gt;</code></pre>');
  });

  it('makes links only of web addresses, and never loads a picture', () => {
    for (const href of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vscode://file/c:/x', 'file:///c:/x', '//evil.example', 'src/a.ts#L4', 'https://bank.example@evil.example/']) {
      const drawn = line(`[x](${href})`);
      expect(drawn).not.toContain('<a');
      expect(drawn).toContain('class="md__ref"');
    }
    expect(line('[x](https://a.example/)')).toBe(
      '<a class="md__link" href="https://a.example/" target="_blank" rel="noopener noreferrer" title="https://a.example/" draggable="false">x</a>',
    );
    const picture = line('![A chart](https://a.example/c.png)');
    expect(picture).not.toContain('<img');
    expect(picture).toContain('>A chart</a>');
  });

  it('draws lists with their first number, and a clipped reply as one line', () => {
    expect(html('3. c\n4. d')).toBe('<ol class="md__list" start="3"><li><p>c</p></li><li><p>d</p></li></ol>');
    // Its line breaks are already gone, so "##" there is not a heading.
    expect(renderToStaticMarkup(createElement(MarkdownLine, { text: '## Done `x` is **in**' }))).toBe(
      '<span class="md md--line">## Done <code>x</code> is <strong>in</strong></span>',
    );
  });

  it('stays quick and shallow with strange messages of the longest size', () => {
    const long = 8000;
    const fill = (part: string): string => part.repeat(Math.ceil(long / part.length)).slice(0, long);
    const sources = ['[', '[`', '*a ', '*a **b ', '**a** ', '_a', '`', '``` ', '> ', '- ', '1. ', '|', 'a|', '|\n', '<', '<http://', 'https://', 'https://a)', '![', '[a](', '\\', '&amp', '~~a', ' ', '\t', '#', '# ', '-\n', '  - a\n', '> - '].map(fill);
    // Found by the code review: every "[" searched the whole rest for each of these runs (1.4 s).
    let runs = '';
    for (let size = 2; size <= 62; size += 1) runs += `${'`'.repeat(size)}x`;
    sources.push((`${'['.repeat(1500)}${runs}${'`x`z'.repeat(2000)}`).slice(0, long));
    sources.push(...['+ + + + + + + +\n', '\\a', 'a\\_', '\\\\a', 'a.', '__a', '__a__', 'https://a…', '(a.b', '[a](b.c)', '|`|', '``|'].map(fill));
    sources.push(`| a | b |\n|---|---|\n${'|`x|`'.repeat(1200)}`);
    sources.push(`${'*a '.repeat(1300)}${'b* '.repeat(1300)}`, `${'> '.repeat(2000)}x`, `${'- '.repeat(2000)}x`, `${'a|'.repeat(1300)}a\n${'-|'.repeat(1300)}-\n${'|\n'.repeat(1300)}`);
    for (const source of sources) {
      const started = performance.now();
      const drawn = html(source);
      expect(performance.now() - started, JSON.stringify(source.slice(0, 12))).toBeLessThan(300);
      expect(drawn.split('<').length, JSON.stringify(source.slice(0, 12))).toBeLessThan(9000);
      let depth = 0;
      let deepest = 0;
      for (const tag of drawn.match(/<\/?[a-z][^>]*>/g) ?? []) {
        if (tag.startsWith('</')) depth -= 1;
        else if (!tag.endsWith('/>')) deepest = Math.max(deepest, (depth += 1));
      }
      expect(deepest, JSON.stringify(source.slice(0, 12))).toBeLessThan(40);
    }
  });
});

describe('nothing is lost', () => {
  // Messages put together at random from numbered words and the signs agents use. However they
  // are read, each word must still be on the page, where a reader can see it.
  it('shows every word of 4000 random messages', () => {
    let seed = 20261201;
    const pick = <T,>(from: readonly T[]): T => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return from[(seed >> 8) % from.length]!;
    };
    const signs = ['*', '**', '_', '__', '~~', '`', '``', '```', '[', '](', ')', '|', ' | ', '\\', '\\.', '\\_', '/', '.', ':', '"', '<', '>', '&', '#', '(', '<br>', '{', '-', '@', '…'];
    const starts = ['', '', '', '- ', '* ', '1. ', '2) ', '  - ', '    - ', '      ', '# ', '### ', '> ', '> - ', '| ', '|', '- [x] ', '```', '```ts\n', '~~~', '---\n', '|---|---|\n', '| A | B |\n|---|---|\n| ', '===\n'];
    for (let n = 0; n < 4000; n += 1) {
      const words: string[] = [];
      let message = '';
      for (let row = pick([1, 2, 4, 7]); row > 0; row -= 1) {
        message += pick(starts);
        for (let part = pick([1, 2, 3, 5]); part > 0; part -= 1) {
          const word = `w${words.length}x`;
          words.push(word);
          message += pick(['', '', ...signs]) + word + pick(['', ' ', ...signs]);
        }
        message += pick(['\n', '\n', '\n\n']);
      }
      const shown = seen(message);
      // The one exception: a single word after a code block's opening signs is its language.
      const isLanguage = (word: string): boolean => new RegExp('(?:`{3}|~{3})[ \\t]*' + word + '[ \\t]*$', 'm').test(message);
      const missing = words.filter((word) => !shown.includes(word) && !isLanguage(word));
      expect(missing, JSON.stringify(message)).toEqual([]);
    }
  });
});

describe('webAddress', () => {
  it('accepts web addresses and gives back their normal form', () => {
    expect(webAddress('http://localhost:4321/premium')).toBe('http://localhost:4321/premium');
    expect(webAddress('HTTPS://Example.COM')).toBe('https://example.com/');
  });

  it('refuses everything else', () => {
    const refused = [undefined, null, 5, {}, '', 'example.com', ' https://a.example', 'javascript:alert(1)', 'file:///c:/x', 'vscode://x', 'ms-settings:', '\\\\server\\share', 'https://', 'https://user@a.example', 'https://user:pass@a.example', `https://a.example/${'x'.repeat(2000)}`];
    for (const value of refused) expect(webAddress(value), String(value)).toBeUndefined();
  });
});
