import ReactMarkdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';

const ALLOWED_ELEMENTS = [
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'code',
  'pre',
  'ul',
  'ol',
  'li',
];

export function MarkdownContent({ content }: { content: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        skipHtml
        allowedElements={ALLOWED_ELEMENTS}
        unwrapDisallowed
        remarkPlugins={[remarkBreaks]}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
