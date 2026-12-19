import { Fragment } from 'react';
import { cx } from '@/lib/cx';
import { parseRichText, type Inline } from '@/lib/rich-text';

function Inlines({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((part, i) =>
        part.kind === 'code' ? (
          <code key={i} className="rounded-md bg-chip px-1.5 py-px font-mono text-[13px]">
            {part.text}
          </code>
        ) : part.kind === 'strong' ? (
          <strong key={i} className="font-semibold">
            {part.text}
          </strong>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        )
      )}
    </>
  );
}

/** Message text with the light formatting agents use; see `parseRichText`. */
export function RichText({ source, className }: { source: string; className?: string }) {
  return (
    <div className={cx('flex flex-col gap-2 break-words', className)}>
      {parseRichText(source).map((block, i) => {
        if (block.kind === 'code') {
          return (
            <pre key={i} className="overflow-x-auto rounded-[10px] bg-side px-3 py-2 font-mono text-[12.5px] leading-5">
              {block.text}
            </pre>
          );
        }
        if (block.kind === 'list') {
          const List = block.ordered ? 'ol' : 'ul';
          return (
            <List key={i} className={cx('flex flex-col gap-0.5 pl-5', block.ordered ? 'list-decimal' : 'list-disc')}>
              {block.items.map((item, j) => (
                <li key={j} className="pl-0.5">
                  <Inlines parts={item} />
                </li>
              ))}
            </List>
          );
        }
        return (
          <p key={i}>
            {block.lines.map((line, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                <Inlines parts={line} />
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
