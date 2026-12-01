import { type ReactElement, type ReactNode, memo } from 'react';
import { webAddress } from '../shared/links';
import { type Block, type Inline, type ListItem, linkNote, parseInline, parseMarkdown, plainText } from './parse-markdown';

/**
 * Draws what an agent wrote, with its headings, lists, tables and code. Everything becomes
 * React elements, never HTML, so nothing in a message can run or load anything.
 *
 * Only for reading. A permission prompt always shows its exact text, because formatting can
 * hide things (a link's address, for example).
 */
export const Markdown = memo(function Markdown({ text }: { text: string }): ReactElement {
  return <div className="md">{drawBlocks(parseMarkdown(text))}</div>;
});

/** One line of an agent's text, where its line breaks are already gone (a clipped last reply). */
export const MarkdownLine = memo(function MarkdownLine({ text }: { text: string }): ReactElement {
  return <span className="md md--line">{drawInlines(parseInline(text))}</span>;
});

// The pieces of a message never move on their own, so their position is a good enough key.

function drawBlocks(blocks: Block[]): ReactNode[] {
  return blocks.map((block, index) => <BlockView key={index} block={block} />);
}

function BlockView({ block }: { block: Block }): ReactElement {
  switch (block.type) {
    case 'heading': {
      // The thread's own title is an h3, so a message's headings start below it.
      const Tag = block.level <= 2 ? 'h4' : block.level === 3 ? 'h5' : 'h6';
      return <Tag className={`md__heading md__heading--${Math.min(block.level, 4)}`}>{drawInlines(block.children)}</Tag>;
    }
    case 'paragraph':
      return <p>{drawInlines(block.children)}</p>;
    case 'code':
      return (
        <pre className="md__code">
          {block.note && <span className="md__file">{block.note}</span>}
          <code>{block.text}</code>
        </pre>
      );
    case 'plain':
      return <p className="md__plain">{block.text}</p>;
    case 'list': {
      const className = `md__list${block.loose ? ' md__list--loose' : ''}`;
      const items = block.items.map((item, index) => <ItemView key={index} item={item} />);
      return block.ordered ? (
        <ol className={className} start={block.start}>
          {items}
        </ol>
      ) : (
        <ul className={className}>{items}</ul>
      );
    }
    case 'quote':
      return <blockquote className="md__quote">{drawBlocks(block.children)}</blockquote>;
    case 'table':
      return (
        <div className="md__table">
          <table>
            <thead>
              <tr>
                {block.head.map((cell, index) => (
                  <th key={index} style={{ textAlign: block.align[index] }}>
                    {drawInlines(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, index) => (
                    <td key={index} style={{ textAlign: block.align[index] }}>
                      {drawInlines(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'rule':
      return <hr className="md__rule" />;
  }
}

function ItemView({ item }: { item: ListItem }): ReactElement {
  if (item.checked === undefined) return <li value={item.number}>{drawBlocks(item.children)}</li>;
  return (
    <li className="md__task" value={item.number}>
      <span className={`md__check${item.checked ? ' md__check--on' : ''}`} role="img" aria-label={item.checked ? 'Done' : 'Not done'} />
      {drawBlocks(item.children)}
    </li>
  );
}

function drawInlines(inlines: Inline[]): ReactNode[] {
  return inlines.map((inline, index) => {
    switch (inline.type) {
      case 'text':
        return inline.text;
      case 'code':
        return <code key={index}>{inline.text}</code>;
      case 'break':
        return <br key={index} />;
      case 'strong':
        return <strong key={index}>{drawInlines(inline.children)}</strong>;
      case 'em':
        return <em key={index}>{drawInlines(inline.children)}</em>;
      case 'del':
        return <del key={index}>{drawInlines(inline.children)}</del>;
      case 'link':
        return (
          <Link key={index} href={inline.href} note={linkNote(plainText(inline.children), inline.href)}>
            {drawInlines(inline.children)}
          </Link>
        );
    }
  });
}

/**
 * A web address opens in the browser: the desktop widget may not leave the hub's page, so there
 * the shell opens it, after checking it again. Anything else, such as a file in the project,
 * is only marked, with its path as the tooltip.
 *
 * @param note shown after the link when its label alone would hide where it leads
 */
function Link({ href, note, children }: { href: string; note: string | undefined; children: ReactNode }): ReactElement {
  const address = webAddress(href);
  const after = note !== undefined && <span className="md__note"> ({note})</span>;
  if (!address) {
    return (
      <>
        <span className="md__ref" title={href}>
          {children}
        </span>
        {after}
      </>
    );
  }
  return (
    <>
      <a
        className="md__link"
        href={address}
        target="_blank"
        rel="noopener noreferrer"
        title={address}
        draggable={false}
        onClick={(event) => {
          if (!window.agentWidget) return;
          event.preventDefault();
          window.agentWidget.openLink(address);
        }}
      >
        {children}
      </a>
      {after}
    </>
  );
}
