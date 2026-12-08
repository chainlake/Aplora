import type { AgentMessage } from './types';

function sanitizeFilename(title: string): string {
  const trimmed = title.trim() || 'agent-chat';
  return trimmed
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
}

/**
 * Renders one message (and its tool calls / charts) as a markdown section.
 * Tool call detail is summarized, not dumped verbatim — this mirrors what
 * the Ask-AI panel shows collapsed by default, not the full trace.
 */
function messageToMarkdown(message: AgentMessage): string {
  const speaker = message.role === 'user' ? 'User' : 'Assistant';
  const lines: string[] = [`### ${speaker}`, '', message.content.trim() || '_(no text)_'];

  if (message.toolCalls?.length) {
    lines.push('', '**Tools used:**');
    for (const call of message.toolCalls) {
      const status = call.status === 'failed' ? ' (failed)' : '';
      const summary = call.summary ? ` — ${call.summary}` : '';
      lines.push(`- \`${call.name}\`${status}${summary}`);
    }
  }

  if (message.chartSpecs?.length) {
    lines.push('', '**Charts generated:**');
    for (const chart of message.chartSpecs) {
      lines.push(`- ${chart.title ?? chart.chartType}`);
      if (chart.sourceSql) {
        lines.push('', '  ```sql', `  ${chart.sourceSql.replace(/\n/g, '\n  ')}`, '  ```');
      }
    }
  }

  return lines.join('\n');
}

export function threadToMarkdown(title: string, messages: AgentMessage[]): string {
  const header = `# ${title || 'Agent chat'}\n\nExported ${new Date().toLocaleString()}`;
  const body = messages.map(messageToMarkdown).join('\n\n---\n\n');
  return `${header}\n\n---\n\n${body}\n`;
}

/** Triggers a browser download of the thread as a `.md` file. */
export function downloadThreadAsMarkdown(title: string, messages: AgentMessage[]): void {
  const markdown = threadToMarkdown(title, messages);
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${sanitizeFilename(title)}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
