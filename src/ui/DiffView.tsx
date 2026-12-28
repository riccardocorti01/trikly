import { Box, Text } from 'ink';
import { t } from '../core/i18n.js';

export interface DiffViewProps {
  diff: string;
  maxLines?: number;
}

export function DiffView({ diff, maxLines = 40 }: DiffViewProps) {
  const allLines = diff.split(/\r?\n/);
  const visible = allLines.slice(0, maxLines);
  const remaining = allLines.length - visible.length;

  return (
    <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
      {visible.map((line, index) => {
        if (
          line.startsWith('+++') ||
          line.startsWith('---') ||
          line.startsWith('===')
        ) {
          return (
            <Text key={index} dimColor>
              {line}
            </Text>
          );
        }
        if (line.startsWith('@@')) {
          return (
            <Text key={index} color="#a855f7">
              {line}
            </Text>
          );
        }
        if (line.startsWith('+')) {
          return (
            <Text key={index} color="green">
              {line}
            </Text>
          );
        }
        if (line.startsWith('-')) {
          return (
            <Text key={index} color="red">
              {line}
            </Text>
          );
        }
        return (
          <Text key={index} color="gray">
            {line}
          </Text>
        );
      })}
      {remaining > 0 ? (
        <Text dimColor>{t('diff.moreLines', { count: remaining })}</Text>
      ) : null}
    </Box>
  );
}
