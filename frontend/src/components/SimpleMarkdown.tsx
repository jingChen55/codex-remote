import { Fragment, ReactNode } from 'react';

interface SimpleMarkdownProps {
  text: string;
}

function renderInline(line: string) {
  const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={i} className="md-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={i}>{part}</Fragment>;
  });
}

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length > 2;
}

function isTableDivider(line: string): boolean {
  const t = line.trim();
  return /^\|[\s:|-]+\|$/.test(t);
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .slice(1, -1)
    .split('|')
    .map((c) => c.trim());
}

/** Lightweight zero-dependency Markdown renderer (headings, lists, code blocks, tables). */
export function SimpleMarkdown({ text }: SimpleMarkdownProps) {
  const blocks = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className="md-body">
      {blocks.map((block, bIdx) => {
        if (block.startsWith('```') && block.endsWith('```')) {
          const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
          return (
            <pre key={bIdx} className="md-code-block">
              <code>{inner}</code>
            </pre>
          );
        }

        const lines = block.split('\n');
        const nodes: ReactNode[] = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const trimmed = line.trim();
          if (!trimmed) {
            nodes.push(<div key={`sp_${i}`} style={{ height: 6 }} />);
            continue;
          }

          // Render Markdown tables cleanly
          if (isTableRow(trimmed) && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
            const headers = parseTableCells(trimmed);
            const rows: string[][] = [];
            i += 2;
            while (i < lines.length && isTableRow(lines[i])) {
              rows.push(parseTableCells(lines[i]));
              i++;
            }
            i--;
            nodes.push(
              <div key={`tbl_${i}`} className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {headers.map((h, hIdx) => (
                        <th key={hIdx}>{renderInline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, rIdx) => (
                      <tr key={rIdx}>
                        {r.map((cell, cIdx) => (
                          <td key={cIdx}>{renderInline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>,
            );
            continue;
          }

          if (trimmed.startsWith('### ')) {
            nodes.push(
              <h4 key={`h4_${i}`} className="md-h4">
                {renderInline(trimmed.slice(4))}
              </h4>,
            );
            continue;
          }
          if (trimmed.startsWith('## ')) {
            nodes.push(
              <h3 key={`h3_${i}`} className="md-h3">
                {renderInline(trimmed.slice(3))}
              </h3>,
            );
            continue;
          }
          if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
            nodes.push(
              <div key={`li_${i}`} className="md-li">
                <span className="md-bullet">•</span>
                <span>{renderInline(trimmed.slice(2))}</span>
              </div>,
            );
            continue;
          }
          nodes.push(
            <p key={`p_${i}`} className="md-p">
              {renderInline(line)}
            </p>,
          );
        }
        return <div key={bIdx}>{nodes}</div>;
      })}
    </div>
  );
}
