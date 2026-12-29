import { Component, lazy, Suspense, type ReactNode } from 'react';

const Plain = ({ text, className }: { text: string; className?: string }) => <div className={className}>{text}</div>;

// The Markdown parser is the largest dependency in the client, and only the task drawer needs it,
// so it loads as its own chunk. Until it arrives — or if its chunk is gone after an update — the
// text stays plain text so opening a task never blanks the board or triggers a reload.
const Markdown = lazy(() => import('./Markdown.js').then((m) => ({ default: m.Markdown }), () => ({ default: Plain })));

class PlainOnError extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/** Task text (spec, acceptance criteria, plan) rendered as Markdown, falling back to plain text on failure. */
export function TaskText({ text, className }: { text: string; className?: string }) {
  const plain = <Plain text={text} {...(className ? { className } : {})} />;
  return (
    <PlainOnError fallback={plain}>
      <Suspense fallback={plain}>
        <Markdown text={text} {...(className ? { className } : {})} />
      </Suspense>
    </PlainOnError>
  );
}
