import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';

/** A run of text and how it is emphasized. */
export interface MarkdownSpan {
    readonly text: string;
    readonly style?: 'bold' | 'italic' | 'code';
}

export type MarkdownBlock =
    | { readonly kind: 'paragraph'; readonly lines: readonly MarkdownSpan[][] }
    | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly MarkdownSpan[][] };

const bulletPattern = /^\s*[-*•]\s+(.*)$/;
const numberedPattern = /^\s*\d+[.)]\s+(.*)$/;
const headingPattern = /^\s*#{1,6}\s+(.*)$/;
const inlinePattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/;

/** Splits a line into plain and emphasized runs. Unclosed markers stay as text, as while a response streams in. */
export function markdownSpans(line: string): MarkdownSpan[] {
    return line
        .split(inlinePattern)
        .filter(Boolean)
        .map((part): MarkdownSpan => {
            if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
                return { text: part.slice(2, -2), style: 'bold' };
            }
            if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
                return { text: part.slice(1, -1), style: 'code' };
            }
            if (part.length > 2 && part.startsWith('*') && part.endsWith('*')) {
                return { text: part.slice(1, -1), style: 'italic' };
            }
            return { text: part };
        });
}

/**
 * Parses the Markdown that language models write even when asked not to: paragraphs, bullet and numbered lists,
 * bold, italics and code. Headings become bold lines. Anything else stays as text.
 */
export function markdownBlocks(text: string): MarkdownBlock[] {
    const blocks: MarkdownBlock[] = [];
    let current:
        | { kind: 'paragraph'; lines: MarkdownSpan[][] }
        | { kind: 'list'; ordered: boolean; items: MarkdownSpan[][] }
        | undefined;
    for (const line of text.split('\n')) {
        if (!line.trim()) {
            current = undefined;
            continue;
        }
        const bullet = bulletPattern.exec(line);
        const numbered = bullet ? null : numberedPattern.exec(line);
        const item = bullet ?? numbered;
        if (item) {
            const ordered = numbered !== null;
            if (current?.kind !== 'list' || current.ordered !== ordered) {
                current = { kind: 'list', ordered, items: [] };
                blocks.push(current);
            }
            current.items.push(markdownSpans(item[1]));
            continue;
        }
        const heading = headingPattern.exec(line);
        const spans = heading
            ? [{ text: heading[1].replace(/\*\*/g, ''), style: 'bold' as const }]
            : markdownSpans(line.trim());
        if (current?.kind === 'list' && /^\s+/.test(line)) {
            current.items[current.items.length - 1].push({ text: ' ' }, ...spans); // A wrapped list item
            continue;
        }
        if (current?.kind !== 'paragraph' || heading) {
            current = { kind: 'paragraph', lines: [] };
            blocks.push(current);
        }
        current.lines.push(spans);
        if (heading) current = undefined;
    }
    return blocks;
}

function Spans({ spans }: { spans: readonly MarkdownSpan[] }) {
    return spans.map(({ text, style }, i) => {
        switch (style) {
            case 'bold':
                return <strong key={i}>{text}</strong>;
            case 'italic':
                return <em key={i}>{text}</em>;
            case 'code':
                return (
                    <Box key={i} component="code" sx={{ fontFamily: 'monospace' }}>
                        {text}
                    </Box>
                );
            default:
                return text;
        }
    });
}

/** Shows a model's response with the Markdown it uses, without interpreting any HTML in it. */
export default function AiMarkdown({ text }: { text: string }) {
    return (
        <Box sx={{ '& > :not(:first-of-type)': { mt: 1 } }}>
            {markdownBlocks(text).map((block, i) =>
                block.kind === 'paragraph' ? (
                    <Typography key={i} variant="body2">
                        {block.lines.map((line, j) => (
                            <span key={j}>
                                {j > 0 && <br />}
                                <Spans spans={line} />
                            </span>
                        ))}
                    </Typography>
                ) : (
                    <Box key={i} component={block.ordered ? 'ol' : 'ul'} sx={{ my: 0, pl: 2.5 }}>
                        {block.items.map((item, j) => (
                            <Typography key={j} component="li" variant="body2">
                                <Spans spans={item} />
                            </Typography>
                        ))}
                    </Box>
                )
            )}
        </Box>
    );
}
