import { webAddress } from '../shared/links';

/**
 * Reads the Markdown agents write into a small tree, which `Markdown.tsx` draws.
 *
 * Written here instead of using a library, because the page that shows it can also approve
 * commands on the user's computer, and the usual libraries bring dozens of packages along.
 * It covers what agents use: headings, paragraphs, nested bullet, numbered and task lists, code
 * blocks, tables, quotes, rules, and bold, italic, struck-through, code and links inside text.
 * It follows CommonMark and GitHub's additions, except where they would hide or change what the
 * agent meant. A stray sign is better than a wrong path or a missing warning:
 *
 * - Backslashes in Windows paths are kept (`C:\Users\me\.claude`), not read as escapes.
 * - `*` and `_` are kept in paths, patterns, names such as `__init__`, and products (`2*3`).
 * - A table row with too many cells keeps them all, and a "|" inside code does not split it. A
 *   line that does not look like the table's rows ends the table.
 * - `[a](b)` is a link only when `b` looks like an address or a file, so `rows[i](x)` stays.
 * - The first line of a code block is shown, unless it is just a language's name.
 * - `<br>` is a line break only in a table, where there is no other way to write one.
 * - Numbered items keep the numbers they were written with.
 * - A line break stays a line break, one `~` is not formatting, a paragraph of several lines
 *   does not become a heading, and two spaces are enough to nest a list in a numbered one.
 *
 * The text is untrusted. HTML is never interpreted (it stays visible as text), pictures become
 * links so nothing is loaded from elsewhere, and nesting is limited so a strange message cannot
 * build a tree deep enough to crash the page. All functions are pure.
 */

/** A piece of text inside a block. */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'break' }
  | { type: 'strong' | 'em' | 'del'; children: Inline[] }
  /** `href` is exactly what was written. Whether it may be opened is decided when it is drawn. */
  | { type: 'link'; href: string; children: Inline[] };

export interface ListItem {
  /** Set for a task list item (`- [x] …`). */
  checked?: boolean;
  /** The number the agent wrote, when counting on from the item before would give another one. */
  number?: number;
  children: Block[];
}

export type Align = 'left' | 'center' | 'right' | undefined;

/** A block of a message, from top to bottom. */
export type Block =
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'paragraph'; children: Inline[] }
  /** `note`: what stood on the opening line, when it is more than a language's name. */
  | { type: 'code'; text: string; note?: string }
  /** `loose`: there are blank lines between the items, so they get more space. */
  | { type: 'list'; ordered: boolean; start: number; loose: boolean; items: ListItem[] }
  | { type: 'quote'; children: Block[] }
  | { type: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: 'rule' }
  /** A message with too many parts, as it was written. */
  | { type: 'plain'; text: string };

/** Lists and quotes inside each other. Deeper ones are shown as plain paragraphs. */
const MAX_BLOCK_DEPTH = 8;
/** Bold, italic and struck-through inside each other. Deeper ones lose only their styling. */
const MAX_INLINE_DEPTH = 8;
/** Longest link text and link address looked for, so a row of brackets stays cheap to read. */
const MAX_LINK_PART = 2000;

/**
 * Most parts (blocks, items, cells, pieces of text) drawn for one message. Real messages have a
 * few hundred. One made only of signs could have many thousands, which would freeze the page.
 */
const MAX_PARTS = 6000;

/** Reads a whole message. */
export function parseMarkdown(text: string): Block[] {
  const blocks = parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'), 0);
  return countParts(blocks) > MAX_PARTS ? [{ type: 'plain', text }] : blocks;
}

/** Counts the objects and lists in a tree. Its depth is limited, so this can call itself. */
function countParts(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  let count = 1;
  for (const part of Object.values(value)) count += countParts(part);
  return count;
}

// ---------- Lines ----------

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/** Width of the white space a line starts with. A tab reaches the next multiple of four. */
function indentOf(line: string): number {
  let column = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === ' ') column += 1;
    else if (line[i] === '\t') column += 4 - (column % 4);
    else break;
  }
  return column;
}

/** Removes up to `columns` of the white space a line starts with. */
function dedent(line: string, columns: number): string {
  let column = 0;
  let i = 0;
  while (i < line.length && column < columns) {
    if (line[i] === ' ') column += 1;
    else if (line[i] === '\t') column += 4 - (column % 4);
    else break;
    i += 1;
  }
  // A tab that reaches past the wanted column leaves the rest of its width behind.
  return ' '.repeat(Math.max(0, column - columns)) + line.slice(i);
}

interface Fence {
  mark: string;
  size: number;
  indent: number;
  /** The rest of the opening line. */
  info: string;
}

/** The line that opens a code block (``` or ~~~, optionally with a language), or undefined. */
function fenceOf(line: string): Fence | undefined {
  const indent = indentOf(line);
  const rest = line.trimStart();
  const mark = rest[0];
  if (indent > 3 || (mark !== '`' && mark !== '~')) return undefined;
  const size = runLength(rest, 0);
  if (size < 3 || (mark === '`' && rest.includes('`', size))) return undefined;
  return { mark, size, indent, info: rest.slice(size).trim() };
}

function closesFence(line: string, fence: Fence): boolean {
  const rest = line.trim();
  return indentOf(line) <= 3 && rest.length >= fence.size && rest[0] === fence.mark && runLength(rest, 0) === rest.length;
}

function headingOf(line: string): { level: number; text: string } | undefined {
  const rest = line.trim();
  if (rest[0] !== '#' || indentOf(line) > 3) return undefined;
  const level = runLength(rest, 0);
  if (level > 6 || (rest.length > level && rest[level] !== ' ' && rest[level] !== '\t')) return undefined;
  // Closing hash signs (`## Title ##`) are decoration.
  const text = rest.slice(level).trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  const closed = end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t';
  return { level, text: closed ? text.slice(0, end).trim() : text };
}

function isRule(line: string): boolean {
  const marks = line.replace(/[ \t]/g, '');
  return indentOf(line) <= 3 && marks.length >= 3 && '-*_'.includes(marks[0]!) && runLength(marks, 0) === marks.length;
}

function isQuote(line: string): boolean {
  return indentOf(line) <= 3 && line.trimStart()[0] === '>';
}

interface Marker {
  /** The bullet, or the sign after the number. Items of one list share it. */
  kind: string;
  ordered: boolean;
  start: number;
  indent: number;
  /** Column where the item's text starts. Lines indented this far belong to the item. */
  content: number;
  /** The rest of the first line. */
  text: string;
}

/** The start of a list item, or undefined. */
function markerOf(line: string): Marker | undefined {
  const rest = line.trimStart();
  const match = /^(?:([-*+])|(\d{1,9})([.)]))(?=[ \t]|$)/.exec(rest);
  if (!match || isRule(line)) return undefined;
  const indent = indentOf(line);
  const after = rest.slice(match[0].length);
  // Five or more spaces after the marker mean one space, then an indented code block.
  const gap = isBlank(after) || indentOf(after) > 4 ? 1 : indentOf(after);
  return {
    kind: match[1] ?? match[3]!,
    ordered: match[2] !== undefined,
    start: match[2] !== undefined ? Number(match[2]) : 1,
    indent,
    content: indent + match[0].length + gap,
    text: dedent(after, gap),
  };
}

/** True when the line starts a block that also ends a paragraph right above it. */
function interruptsParagraph(line: string): boolean {
  if (fenceOf(line) || headingOf(line) || isRule(line) || isQuote(line)) return true;
  const marker = markerOf(line);
  // A sentence may continue with a number ("… in\n2024. Then"), so only a list from 1 counts.
  return marker !== undefined && marker.indent <= 3 && marker.text.trim() !== '' && (!marker.ordered || marker.start === 1);
}

// ---------- Blocks ----------

function parseBlocks(lines: string[], depth: number): Block[] {
  const blocks: Block[] = [];
  const nests = depth < MAX_BLOCK_DEPTH;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    const fence = fenceOf(line);
    if (fence) {
      const code: string[] = [];
      i += 1;
      // A block that is never closed runs to the end, for example when a long message was cut.
      while (i < lines.length && !closesFence(lines[i]!, fence)) {
        code.push(dedent(lines[i]!, fence.indent));
        i += 1;
      }
      i += 1;
      // Agents sometimes put a file name or even the first command there.
      const isLanguage = /^(?:[A-Za-z][\w+#-]{0,19})?$/.test(fence.info);
      blocks.push({ type: 'code', text: code.join('\n'), ...(isLanguage ? {} : { note: fence.info }) });
      continue;
    }

    if (indentOf(line) >= 4) {
      const code: string[] = [];
      while (i < lines.length && (isBlank(lines[i]!) || indentOf(lines[i]!) >= 4)) {
        code.push(dedent(lines[i]!, 4));
        i += 1;
      }
      while (code.length > 0 && isBlank(code[code.length - 1]!)) code.pop();
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }

    const heading = headingOf(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, children: parseInline(heading.text) });
      i += 1;
      continue;
    }

    if (isRule(line)) {
      blocks.push({ type: 'rule' });
      i += 1;
      continue;
    }

    if (nests && isQuote(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const next = lines[i]!;
        if (isQuote(next)) inner.push(next.trimStart().slice(1).replace(/^ /, ''));
        // A paragraph in a quote may go on without the sign.
        else if (!isBlank(next) && !isBlank(inner[inner.length - 1] ?? '') && !interruptsParagraph(next)) inner.push(next);
        else break;
        i += 1;
      }
      blocks.push({ type: 'quote', children: parseBlocks(inner, depth + 1) });
      continue;
    }

    if (nests && markerOf(line)) {
      const { block, next } = parseList(lines, i, depth);
      blocks.push(block);
      i = next;
      continue;
    }

    const align = tableAt(lines, i);
    if (align) {
      const row = (text: string): Inline[][] => rowCells(text, align.length).map((cell) => parseInline(cell, { inCell: true }));
      const head = row(line);
      const rows: Inline[][][] = [];
      i += 2;
      // Unlike GitHub, a line without any "|", or without one at its start when the first row
      // has it, ends the table: it is text that follows it.
      const start = line.trim().startsWith('|') ? '|' : '';
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim().startsWith(start) && !interruptsParagraph(lines[i]!)) {
        rows.push(row(lines[i]!));
        i += 1;
      }
      blocks.push({ type: 'table', align, head, rows });
      continue;
    }

    const text = [line.trim()];
    i += 1;
    // A single line underlined with === or --- is a heading. Under several lines, which would
    // turn a whole paragraph into a heading, --- is taken as a rule instead.
    const under = lines[i] !== undefined && indentOf(lines[i]!) <= 3 ? lines[i]!.trim() : '';
    if (under.length >= 3 && (under[0] === '=' || under[0] === '-') && runLength(under, 0) === under.length) {
      blocks.push({ type: 'heading', level: under[0] === '=' ? 1 : 2, children: parseInline(text[0]!) });
      i += 1;
      continue;
    }
    while (i < lines.length && !isBlank(lines[i]!) && !interruptsParagraph(lines[i]!) && !tableAt(lines, i)) {
      text.push(lines[i]!.trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', children: parseInline(text.join('\n')) });
  }
  return blocks;
}

/** Reads the list that starts at line `from`. `next` is the first line after it. */
function parseList(lines: string[], from: number, depth: number): { block: Block; next: number } {
  const first = markerOf(lines[from]!)!;
  const items: ListItem[] = [];
  const numbers: number[] = [];
  let loose = false;
  let i = from;

  while (i < lines.length) {
    const marker = markerOf(lines[i]!);
    if (!marker || marker.kind !== first.kind || marker.ordered !== first.ordered || marker.indent > 3) break;

    // A task's box belongs to the first line only.
    const task = /^\[([ xX])\][ \t]+/.exec(marker.text);
    const body = [task ? marker.text.slice(task[0].length) : marker.text];
    /** The code block the item's lines are in, if any. */
    let fence = fenceOf(body[0]!);
    /** Lines indented this far belong to the item. */
    let content = marker.content;
    i += 1;

    while (i < lines.length) {
      const line = lines[i]!;
      const indent = indentOf(line);
      // Agents often indent a list inside a numbered one by two spaces, where CommonMark wants
      // three. Two are enough here, and from then on for the rest of the item, so that lists
      // inside that list keep their own level.
      if (!fence && indent >= marker.indent + 2 && indent < content && markerOf(line)) content = indent;
      if (isBlank(line) || indent >= content) {
        const own = dedent(line, content);
        if (!fence) fence = fenceOf(own);
        else if (closesFence(own, fence)) fence = undefined;
        body.push(own);
      } else {
        // A paragraph in the item may go on without the indent.
        const last = body[body.length - 1]!;
        const goesOn = !fence && !isBlank(last) && !headingOf(last) && !isRule(last) && !closedFenceLine(last);
        if (!goesOn || markerOf(line) || interruptsParagraph(line)) break;
        body.push(line.trimStart());
      }
      i += 1;
    }

    const full = body.length;
    while (body.length > 1 && isBlank(body[body.length - 1]!)) body.pop();
    const nextMarker = i < lines.length ? markerOf(lines[i]!) : undefined;
    if (full > body.length && nextMarker?.kind === first.kind) loose = true;

    numbers.push(marker.start);
    items.push({ ...(task ? { checked: task[1] !== ' ' } : {}), children: parseBlocks(body, depth + 1) });
  }
  // Two lists with only a blank line between them are read as one, which would number the second
  // one on from the first. "Use option 2" must mean the item the agent numbered 2, so the written
  // numbers are kept. The same number on every item ("1." "1." "1.") does mean "count for me".
  if (first.ordered && numbers.some((number) => number !== first.start)) {
    items.forEach((item, index) => {
      if (numbers[index] !== first.start + index) item.number = numbers[index];
    });
  }
  return { block: { type: 'list', ordered: first.ordered, start: first.start, loose, items }, next: i };
}

/** True for a line made only of a code block's closing marks. Text after it is a new paragraph. */
function closedFenceLine(line: string): boolean {
  const rest = line.trim();
  return rest.length >= 3 && (rest[0] === '`' || rest[0] === '~') && runLength(rest, 0) === rest.length;
}

/**
 * The cells of a table row.
 * @param keepCode a "|" inside code does not split. Strictly it should be written as "\|"
 *   there too, but agents forget that.
 */
function splitRow(line: string, keepCode = false): string[] {
  const row = line.trim();
  const ticks = keepCode ? tickRuns(row) : undefined;
  const cells: string[] = [];
  let cell = '';
  for (let i = row[0] === '|' ? 1 : 0; i < row.length; i += 1) {
    if (ticks && row[i] === '`') {
      const size = runLength(row, i);
      const close = closingTicks(ticks, i + size, size);
      const end = close >= 0 ? close + size : i + size;
      cell += row.slice(i, end).replace(/\\\|/g, '|');
      i = end - 1;
    } else if (row[i] === '\\' && row[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (row[i] === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += row[i];
    }
  }
  // Text after the last "|" is a cell; nothing after it means the row was closed.
  if (cell.trim() !== '') cells.push(cell.trim());
  return cells;
}

/** A row's cells for a table with this many columns. Nothing is left out: cells too many end up in the last one. */
function rowCells(line: string, columns: number): string[] {
  let cells = splitRow(line);
  if (cells.length > columns) cells = splitRow(line, true);
  while (cells.length > columns && cells[cells.length - 1] === '') cells.pop();
  return cells.length > columns ? [...cells.slice(0, columns - 1), cells.slice(columns - 1).join(' | ')] : cells;
}

/** The column alignments when a table starts at line `at` (a row, then a row of dashes). */
function tableAt(lines: string[], at: number): Align[] | undefined {
  const head = lines[at]!;
  const dashes = lines[at + 1];
  if (!head.includes('|') || dashes === undefined || !dashes.includes('-') || indentOf(dashes) > 3) return undefined;
  if (!/^[ \t|:-]+$/.test(dashes)) return undefined;
  const cells = splitRow(dashes);
  if (cells.length === 0 || !cells.every((cell) => /^:?-+:?$/.test(cell))) return undefined;
  if (splitRow(head).length !== cells.length && splitRow(head, true).length !== cells.length) return undefined;
  return cells.map((cell) => {
    if (cell.endsWith(':')) return cell.startsWith(':') ? 'center' : 'right';
    return cell.startsWith(':') ? 'left' : undefined;
  });
}

// ---------- Text inside a block ----------

/** A run of `*`, `_` or `~~` that may open or close emphasis. */
interface Run {
  type: 'run';
  mark: string;
  /** Signs not used yet. */
  size: number;
  /** Signs in the run as written. */
  length: number;
  opens: boolean;
  closes: boolean;
}

type Piece = Inline | Run;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: String.fromCharCode(160) };

/**
 * Reads the text inside a block.
 *
 * A line break stays a line break, as in Claude Code's own panel. CommonMark would make it a
 * space, which runs lines such as "Branch: main" and "Tests: pass" together.
 *
 * @param options.inLink the text is a link's label, so it contains no links of its own
 * @param options.inCell the text is a table cell, where `<br>` is the only way to write a line break
 */
export function parseInline(text: string, { inLink = false, inCell = false }: { inLink?: boolean; inCell?: boolean } = {}): Inline[] {
  const pieces: Piece[] = [];
  const ticks = tickRuns(text);
  const brackets = bracketPairs(text, ticks);
  let plain = '';
  /** Where the current word ends, and whether its backslashes belong to a path. */
  let wordEnd = 0;
  let inPath = false;
  const push = (piece: Piece): void => {
    if (plain) pieces.push({ type: 'text', text: plain });
    plain = '';
    pieces.push(piece);
  };
  /** The match of a sticky pattern at this position. */
  const at = (pattern: RegExp, position: number): RegExpExecArray | null => {
    pattern.lastIndex = position;
    return pattern.exec(text);
  };

  let i = 0;
  while (i < text.length) {
    const c = text[i]!;

    if (i >= wordEnd) {
      const word = at(/[^\s`]+/y, i)?.[0] ?? '';
      wordEnd = i + Math.max(1, word.length);
      // A path with a space goes on in the next word ("G:\My Drive\_old").
      if (word) inPath = word.includes('\\') && (inPath || isWindowsPath(word));
    }
    if (c === '\n' || (c === '\\' && text[i + 1] === '\n')) {
      if (c === '\\' && inPath) plain += c;
      plain = plain.trimEnd();
      push({ type: 'break' });
      i += c === '\n' ? 1 : 2;
      continue;
    }
    if (c === '\\' && !inPath && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')) {
      plain += text[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') {
      const size = runLength(text, i);
      const end = closingTicks(ticks, i + size, size);
      if (end >= 0) push({ type: 'code', text: codeText(text.slice(i + size, end)) });
      else plain += text.slice(i, i + size);
      i = end >= 0 ? end + size : i + size;
      continue;
    }
    if (!inLink && (c === '[' || (c === '!' && text[i + 1] === '['))) {
      const open = c === '!' ? i + 1 : i;
      const link = readLink(text, open, brackets.get(open));
      if (link && isTarget(link.href, text[i - 1] ?? '')) {
        // A picture becomes a link with its description: nothing is loaded from elsewhere.
        const label = link.label.trim() === '' ? link.href : link.label;
        push({ type: 'link', href: link.href, children: parseInline(label, { inLink: true }) });
        i = link.end;
        continue;
      }
    }
    if (c === '<') {
      const line = inCell ? at(/<br ?\/?>/iy, i) : null;
      if (line) {
        push({ type: 'break' });
        i += line[0].length;
        continue;
      }
      const address = inLink ? null : at(/<(https?:\/\/[^\s<>]+)>/iy, i);
      if (address) {
        push({ type: 'link', href: address[1]!, children: [{ type: 'text', text: address[1]! }] });
        i += address[0].length;
        continue;
      }
    }
    if ((c === 'h' || c === 'H') && !inLink && !isWordSign(text[i - 1])) {
      // Curly quotes, "…" and other signs outside plain English end an address, as do
      // characters that cannot be seen.
      const address = at(/https?:\/\/(?:(?![<>`])[!-~]|(?![\p{P}\p{C}])[^\s -~])+/iuy, i);
      const href = address ? trimAddress(address[0]) : '';
      // Followed by dots, it was cut short and would lead somewhere else.
      const cut = /^(?:…|\.\.\.)/.test(text.slice(i + href.length, i + href.length + 3));
      if (cut) {
        plain += href;
        i += href.length;
        continue;
      }
      if (href && !/^https?:\/\/$/i.test(href)) {
        push({ type: 'link', href, children: [{ type: 'text', text: href }] });
        i += href.length;
        continue;
      }
    }
    if (c === '&') {
      const entity = at(/&(amp|lt|gt|quot|apos|nbsp|#39);/y, i);
      if (entity) {
        plain += ENTITIES[entity[1]!] ?? entity[0];
        i += entity[0].length;
        continue;
      }
    }
    if (c === '_' && !isWordSign(text[i - 1])) {
      // A name such as __init__ or __tests__, rather than bold.
      const name = at(/__[a-z][a-z0-9_]*__(?![\p{L}\p{N}_])/uy, i);
      if (name) {
        plain += name[0];
        i += name[0].length;
        continue;
      }
    }
    if (c === '*' || c === '_' || c === '~') {
      const size = runLength(text, i);
      // One "~" usually means "about", so only a pair strikes text through.
      if (c === '~' && size !== 2) plain += text.slice(i, i + size);
      else push({ type: 'run', mark: c, size, length: size, ...flanks(text, i, size) });
      i += size;
      continue;
    }
    plain += c;
    i += 1;
  }
  if (plain) pieces.push({ type: 'text', text: plain });
  return joinEmphasis(pieces);
}

/** How many times the character at `from` is repeated. */
function runLength(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] === text[from]) end += 1;
  return end - from;
}

/** True for a letter, a digit or an underscore. */
function isWordSign(sign: string | undefined): boolean {
  return sign !== undefined && /[\p{L}\p{N}_]/u.test(sign);
}

/**
 * True when a word's backslashes belong to a Windows path or pattern. Elsewhere a backslash
 * before a sign is an escape, as in `snake\_case` or `1\.`, and is not shown.
 */
function isWindowsPath(word: string): boolean {
  return (
    /(?:^|[^A-Za-z0-9])[A-Za-z]:\\/.test(word) || // C:\Users
    /\\\\[\w.$-]+\\/.test(word) || // \\server\share
    /(?:^|[^\w.])(?:\.{1,2}|~)\\/.test(word) || // ..\.env
    /[\w)\]}%]\\[A-Za-z0-9]/.test(word) || // src\__tests__\a.ts
    /[A-Za-z_)\]}%]\\\.[A-Za-z_]/.test(word) || // project\.claude
    /[\w)\]}%]\\\*(?:\*|\.[A-Za-z])/.test(word) // logs\*.txt
  );
}

/**
 * False for code that only looks like a link, such as `handlers[i](event)`.
 * @param before the sign in front of the link
 */
function isTarget(href: string, before: string): boolean {
  if (/[/\\]|^[a-z][a-z0-9+.-]*:|^#/i.test(href)) return true;
  // A file name. Right after a name, as in `rows[0](e.target)`, it is code.
  return /\.[A-Za-z0-9]{1,8}(?:[#?:]|$)/.test(href) && !isWordSign(before) && before !== ')' && before !== ']';
}

/**
 * Where each run of backticks starts, by its length. Looking for a closing run in the text
 * itself would start over for every opening one, which took seconds for a strange message.
 */
function tickRuns(text: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  let at = text.indexOf('`');
  while (at >= 0) {
    const size = runLength(text, at);
    const starts = runs.get(size);
    if (starts) starts.push(at);
    else runs.set(size, [at]);
    at = text.indexOf('`', at + size);
  }
  return runs;
}

/** Where the first run of exactly `size` backticks at or after `from` starts, or -1. */
function closingTicks(ticks: Map<number, number[]>, from: number, size: number): number {
  const starts = ticks.get(size) ?? [];
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (starts[middle]! < from) low = middle + 1;
    else high = middle;
  }
  return starts[low] ?? -1;
}

/** What is inside a code span. One space on both sides only keeps it apart from backticks. */
function codeText(raw: string): string {
  const text = raw.replace(/\n/g, ' ');
  return text.length > 2 && text.startsWith(' ') && text.endsWith(' ') && !isBlank(text) ? text.slice(1, -1) : text;
}

/** Removes punctuation that follows an address in a sentence, and brackets it did not open. */
function trimAddress(address: string): string {
  const open = { ')': 0, ']': 0 };
  for (const c of address) {
    if (c === '(') open[')'] += 1;
    else if (c === '[') open[']'] += 1;
    else if (c === ')' || c === ']') open[c] -= 1;
  }
  let end = address.length;
  while (end > 0) {
    const c = address[end - 1]!;
    if ((c === ')' || c === ']') && open[c] < 0) open[c] += 1;
    else if (!'?!.,:;*_~\'"|'.includes(c)) break;
    end -= 1;
  }
  return address.slice(0, end);
}

/**
 * Where each "[" is closed, when it is. Brackets in code and escaped ones do not count. Done once
 * for the whole text: searching again from every "[" was slow for a text full of them.
 */
function bracketPairs(text: string, ticks: Map<number, number[]>): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '\\') i += 1;
    else if (c === '`') {
      const size = runLength(text, i);
      const end = closingTicks(ticks, i + size, size);
      i = (end >= 0 ? end + size : i + size) - 1;
    } else if (c === '[') open.push(i);
    else if (c === ']') {
      const from = open.pop();
      if (from !== undefined) pairs.set(from, i);
    }
  }
  return pairs;
}

/**
 * Reads `[label](address "title")`, or undefined when it is not a link.
 * @param from the opening bracket
 * @param i the bracket that closes it, if any
 */
function readLink(text: string, from: number, i: number | undefined): { label: string; href: string; end: number } | undefined {
  if (i === undefined || i - from > MAX_LINK_PART || text[i + 1] !== '(') return undefined;
  const label = text.slice(from + 1, i);
  // Everything up to the closing bracket is short, so a fixed part of the text is enough.
  const rest = text.slice(i + 2, i + 2 + MAX_LINK_PART);

  let href = '';
  let at = 0;
  while (rest[at] === ' ') at += 1;
  if (rest[at] === '<') {
    const close = rest.indexOf('>', at);
    if (close < 0) return undefined;
    href = rest.slice(at + 1, close);
    at = close + 1;
  } else {
    let brackets = 0;
    for (; at < rest.length; at += 1) {
      const c = rest[at]!;
      if (c === ' ' || c === '\n' || (c === ')' && brackets === 0)) break;
      if (c === '(') brackets += 1;
      if (c === ')') brackets -= 1;
      if (c === '\\' && (rest[at + 1] === '(' || rest[at + 1] === ')')) at += 1;
      href += rest[at];
    }
  }
  const title = /^ +(?:"[^"\n]*"|'[^'\n]*')/.exec(rest.slice(at));
  if (title) at += title[0].length;
  while (rest[at] === ' ') at += 1;
  if (rest[at] !== ')' || href === '' || href.includes('\n')) return undefined;
  return { label, href, end: i + 2 + at + 1 };
}

/** Whether a run of signs can open or close emphasis, by what is on either side of it. */
function flanks(text: string, from: number, size: number): { opens: boolean; closes: boolean } {
  // Characters outside the basic range, such as most emoji, take two places.
  const before = Array.from(text.slice(Math.max(0, from - 2), from)).pop() ?? ' ';
  const after = Array.from(text.slice(from + size, from + size + 2))[0] ?? ' ';
  if (isLiteral(text[from]!, size, before, after)) return { opens: false, closes: false };
  // "__init__.py" and "*test*.ts": what follows belongs to the name.
  const inName = /^\.[A-Za-z0-9]/.test(text.slice(from + size, from + size + 2));
  const spaceBefore = /\s/u.test(before);
  const spaceAfter = /\s/u.test(after);
  const signBefore = /[\p{P}\p{S}]/u.test(before);
  const signAfter = /[\p{P}\p{S}]/u.test(after);
  const left = !spaceAfter && (!signAfter || spaceBefore || signBefore);
  const right = !inName && !spaceBefore && (!signBefore || spaceAfter || signAfter);
  // Underscores inside a word, as in snake_case, are part of the word.
  if (text[from] === '_') return { opens: left && (!right || signBefore), closes: right && (!left || signAfter) };
  return { opens: left, closes: right };
}

/** True for signs that are part of a path, a pattern or a product, going by what is on either side. */
function isLiteral(mark: string, size: number, before: string, after: string): boolean {
  if (mark === '~') return false;
  const slashBefore = before === '/' || before === '\\';
  const slashAfter = after === '/' || after === '\\';
  // src/_private, src/*.ts. Two stars may be bold there (**Allow**/**Deny**, **src/hub/**).
  if (mark === '_' || size === 1) {
    if (slashBefore || slashAfter) return true;
  } else if (slashAfter && /[\s/\\([{"',]/.test(before)) {
    return true; // **/*.ts, src/**/*.ts
  }
  // 2*3, 2**3, width*height
  return mark === '*' && (size === 1 ? isWordSign(before) && isWordSign(after) : /\d/.test(before) && /\d/.test(after));
}

/** Pairs up the runs, as CommonMark does: each closing run with the nearest fitting opening one. */
function joinEmphasis(pieces: Piece[]): Inline[] {
  /** How deeply emphasis is nested in each piece made here. */
  const depths = new Map<Piece, number>();
  let at = 0;
  while (at < pieces.length) {
    const closer = pieces[at]!;
    if (closer.type !== 'run' || !closer.closes) {
      at += 1;
      continue;
    }
    let from = at - 1;
    while (from >= 0 && !pairs(pieces[from]!, closer)) from -= 1;
    const opener = pieces[from];
    if (opener?.type !== 'run') {
      at += 1;
      continue;
    }
    const used = opener.size >= 2 && closer.size >= 2 ? 2 : 1;
    const between = pieces.slice(from + 1, at);
    const children = plainRuns(between);
    let depth = 1;
    for (const piece of between) depth = Math.max(depth, (depths.get(piece) ?? 0) + 1);
    opener.size -= used;
    closer.size -= used;

    const joined: Piece[] = [];
    if (opener.size > 0) joined.push(opener);
    if (depth > MAX_INLINE_DEPTH) {
      for (const child of children) joined.push(child);
    } else {
      const wrapped: Inline = { type: closer.mark === '~' ? 'del' : used === 2 ? 'strong' : 'em', children };
      depths.set(wrapped, depth);
      joined.push(wrapped);
    }
    const next = from + joined.length;
    if (closer.size > 0) joined.push(closer);
    pieces.splice(from, at - from + 1, ...joined);
    at = next;
  }
  return plainRuns(pieces);
}

/** True when `piece` is a run that opens what `closer` closes. */
function pairs(piece: Piece, closer: Run): boolean {
  if (piece.type !== 'run' || !piece.opens || piece.mark !== closer.mark) return false;
  // CommonMark's "rule of three", which keeps `*a**b*` from pairing across its halves.
  const either = piece.closes || closer.opens;
  return !(either && (piece.length + closer.length) % 3 === 0 && (piece.length % 3 !== 0 || closer.length % 3 !== 0));
}

/** Turns runs that paired with nothing back into text, and joins neighbouring texts. */
function plainRuns(pieces: Piece[]): Inline[] {
  const result: Inline[] = [];
  for (const piece of pieces) {
    const inline: Inline = piece.type === 'run' ? { type: 'text', text: piece.mark.repeat(piece.size) } : piece;
    const last = result[result.length - 1];
    if (inline.type === 'text' && last?.type === 'text') result[result.length - 1] = { type: 'text', text: last.text + inline.text };
    else result.push(inline);
  }
  return result;
}

/** The text in inline pieces, without its formatting. */
export function plainText(inlines: Inline[]): string {
  return inlines.map((inline) => ('children' in inline ? plainText(inline.children) : 'text' in inline ? inline.text : ' ')).join('');
}

/**
 * What to show beside a link, so that its label does not hide where it leads. Tooltips are not
 * enough: a phone has none.
 *
 * - A web link whose label names another site ("github.com/login" that goes to evil.example):
 *   the site it really goes to.
 * - A file, or anything else that cannot be opened from here, when the label does not have its
 *   name: the whole path.
 */
export function linkNote(label: string, href: string): string | undefined {
  const address = webAddress(href);
  if (!address) {
    const path = href.replace(/[#?].*$/, '').replace(/:\d+(?:[:-]\d+)*$/, '');
    const name = path.split(/[/\\]/).filter(Boolean).pop();
    return name !== undefined && label.includes(name) ? undefined : href;
  }
  const claimed = /https?:\/\/([^\s/?#]+)/i.exec(label)?.[1] ?? /^((?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?::\d+)?(?:[/?#]\S*)?$/u.exec(label.trim())?.[1];
  if (claimed === undefined) return undefined;
  const { host, hostname } = new URL(address);
  const bare = (name: string): string => name.toLowerCase().replace(/^www\./, '');
  return bare(claimed) === bare(host) || bare(claimed) === bare(hostname) ? undefined : host;
}
