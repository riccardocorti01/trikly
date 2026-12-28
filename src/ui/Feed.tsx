import { useEffect, useState } from 'react';
import { Box, Text, useStdout } from 'ink';
import { t } from '../core/i18n.js';
import type { FeedItem, SystemTone } from '../core/types.js';
import { DiffView } from './DiffView.js';

export interface FeedProps {
  items: FeedItem[];
  maxToolOutputLines?: number;
}

function getToneMeta(tone: SystemTone): { color: string; glyph: string } {
  switch (tone) {
    case 'success':
      return { color: '#16a34a', glyph: '✓' };
    case 'warning':
      return { color: '#d97706', glyph: '!' };
    case 'error':
      return { color: '#dc2626', glyph: '×' };
    case 'info':
      return { color: '#a855f7', glyph: '·' };
  }
}

function truncateLines(text: string, maxLines: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) {
    return text;
  }
  return `${lines.slice(0, maxLines).join('\n')}\n${t('feed.omittedLines', { count: lines.length - maxLines })}`;
}

function wrapLineWithIndent(
  content: string,
  firstPrefix: string,
  contPrefix: string,
  maxWidth: number,
): string[] {
  const words = content.split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) {
    return [firstPrefix.trimEnd()];
  }

  const lines: string[] = [];
  let current = firstPrefix;
  let isFirstLine = true;

  for (const word of words) {
    const prefix = isFirstLine ? firstPrefix : contPrefix;
    if (current === prefix) {
      current += word;
      continue;
    }
    if (current.length + 1 + word.length <= maxWidth) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      isFirstLine = false;
      current = `${contPrefix}${word}`;
    }
  }

  if (current.trim().length > 0) {
    lines.push(current);
  }
  return lines;
}

export function formatAssistantText(raw: string, maxWidth: number): string {
  const safeWidth = Math.max(20, Math.floor(maxWidth));
  const rawLines = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

  // 1. Merge orphan bullet markers ("-", "*", "•") with the next non-empty line
  const merged: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i] ?? '';
    const orphanMatch = line.match(/^(\s*)([-*•])\s*$/);
    if (orphanMatch) {
      const indent = orphanMatch[1] ?? '';
      const marker = orphanMatch[2] ?? '-';
      let j = i + 1;
      while (j < rawLines.length && (rawLines[j] ?? '').trim().length === 0) {
        j += 1;
      }
      if (j < rawLines.length) {
        merged.push(`${indent}${marker} ${(rawLines[j] ?? '').trim()}`);
        i = j;
        continue;
      }
    }
    merged.push(line);
  }

  // 2. Wrap paragraphs & bullets with consistent hanging indentation (skip fenced code blocks)
  const out: string[] = [];
  let inCodeBlock = false;

  for (const line of merged) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      out.push(line);
      continue;
    }
    if (inCodeBlock || trimmed.length === 0) {
      out.push(line);
      continue;
    }

    const bulletMatch = line.match(/^(\s*)([-*•]|\d+\.)\s+(.*)$/);
    if (bulletMatch) {
      const indent = bulletMatch[1] ?? '';
      const marker = bulletMatch[2] ?? '-';
      const body = bulletMatch[3] ?? '';
      const firstPrefix = `${indent}${marker} `;
      const contPrefix = ' '.repeat(firstPrefix.length);
      out.push(...wrapLineWithIndent(body, firstPrefix, contPrefix, safeWidth));
      continue;
    }

    const leadMatch = line.match(/^(\s*)(.*)$/);
    const indent = leadMatch?.[1] ?? '';
    const body = leadMatch?.[2] ?? line;
    if (line.length <= safeWidth) {
      out.push(line);
    } else {
      out.push(...wrapLineWithIndent(body, indent, indent, safeWidth));
    }
  }

  return out.join('\n');
}

export function Feed({ items, maxToolOutputLines = 6 }: FeedProps) {
  const { stdout } = useStdout();
  const [columns, setColumns] = useState<number>(stdout.columns ?? 80);

  useEffect(() => {
    const handleResize = () => {
      setColumns(stdout.columns ?? 80);
    };
    handleResize();
    stdout.on('resize', handleResize);
    return () => {
      stdout.off('resize', handleResize);
    };
  }, [stdout]);

  if (items.length === 0) {
    return null;
  }

  const feedWidth = Math.max(24, columns - 4);
  const assistantBodyWidth = Math.max(20, feedWidth - 6);

  return (
    <Box
      flexDirection="column"
      gap={1}
      paddingX={2}
      paddingBottom={1}
      flexGrow={1}
      minWidth={0}
      width={feedWidth}
    >
      {items.map((item, index) => {
        const isLast = index === items.length - 1;
        switch (item.kind) {
          case 'user': {
            const lines = item.text.split(/\r?\n/);
            return (
              <Box
                key={item.id}
                flexDirection="column"
                marginBottom={isLast ? 1 : 0}
              >
                {lines.map((line, idx) => (
                  <Box key={idx} flexDirection="row">
                    <Text color="#9333ea" bold>
                      {'▎ '}
                    </Text>
                    <Text bold>{line}</Text>
                  </Box>
                ))}
              </Box>
            );
          }

          case 'assistant': {
            const formatted = formatAssistantText(
              item.text,
              assistantBodyWidth,
            );
            return (
              <Box
                key={item.id}
                flexDirection="column"
                marginBottom={isLast ? 1 : 0}
                minWidth={0}
              >
                <Box gap={1}>
                  <Text color="#a855f7" bold>
                    ◆ {item.provider}
                  </Text>
                  {item.role && item.role !== 'default' ? (
                    <Text color="#9333ea" bold>
                      [{item.role}]
                    </Text>
                  ) : null}
                  {item.streaming ? (
                    <Text dimColor>{t('status.streaming')}</Text>
                  ) : null}
                </Box>
                <Box
                  paddingLeft={2}
                  flexDirection="column"
                  flexGrow={1}
                  minWidth={0}
                >
                  <Text>{formatted}</Text>
                </Box>
              </Box>
            );
          }

          case 'tool': {
            const limit = item.ok
              ? maxToolOutputLines
              : Math.max(maxToolOutputLines, 12);
            return (
              <Box
                key={item.id}
                flexDirection="column"
                marginBottom={isLast ? 1 : 0}
              >
                <Box gap={1}>
                  <Text dimColor>{'  ↳'}</Text>
                  <Text color="#9333ea">{item.name}</Text>
                  {item.summary ? <Text dimColor>{item.summary}</Text> : null}
                  <Text color={item.ok ? '#16a34a' : '#dc2626'}>
                    {item.ok ? '✓' : '✗'}
                  </Text>
                </Box>
                {item.diff ? (
                  <Box paddingLeft={4} marginTop={0}>
                    <DiffView diff={item.diff} />
                  </Box>
                ) : null}
                {item.output ? (
                  <Box paddingLeft={4}>
                    <Text
                      dimColor={item.ok}
                      color={item.ok ? undefined : '#dc2626'}
                    >
                      {truncateLines(item.output, limit)}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          }

          case 'system': {
            const meta = getToneMeta(item.tone);
            return (
              <Box
                key={item.id}
                flexDirection="column"
                marginBottom={isLast ? 1 : 0}
              >
                <Box gap={1}>
                  <Text color={meta.color}>{meta.glyph}</Text>
                  <Text
                    color={item.tone === 'info' ? undefined : meta.color}
                    dimColor={item.tone === 'info'}
                  >
                    {item.text}
                  </Text>
                </Box>
                {item.diff ? (
                  <Box paddingLeft={2}>
                    <DiffView diff={item.diff} />
                  </Box>
                ) : null}
              </Box>
            );
          }

          case 'trace_summary': {
            const time = (item.durationMs / 1000).toFixed(1);
            return (
              <Box key={item.id} gap={1} marginBottom={isLast ? 1 : 0}>
                <Text color={item.ok ? '#16a34a' : '#dc2626'}>
                  {item.ok ? '✓' : '✗'}
                </Text>
                <Text dimColor wrap="truncate-end">
                  {t('live.summary', { time, count: item.stepCount })}
                </Text>
              </Box>
            );
          }
        }
      })}
    </Box>
  );
}
