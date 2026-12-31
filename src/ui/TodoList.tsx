import { Box, Text } from 'ink';
import { t } from '../core/i18n.js';
import type { TodoItem, TodoListState } from './todoTracker.js';

export interface TodoListProps {
  state: TodoListState;
  maxVisible?: number;
}

export function selectVisibleItems(
  items: readonly TodoItem[],
  maxVisible: number,
): { visible: TodoItem[]; hiddenCount: number } {
  if (items.length <= maxVisible) {
    return { visible: [...items], hiddenCount: 0 };
  }
  const activeIdx = items.findIndex((i) => i.status === 'in_progress');
  const start =
    activeIdx >= 0
      ? Math.max(0, Math.min(activeIdx - 1, items.length - maxVisible))
      : Math.max(0, items.length - maxVisible);
  const visible = items.slice(start, start + maxVisible);
  return {
    visible,
    hiddenCount: items.length - visible.length,
  };
}

function statusGlyph(status: TodoItem['status']): { glyph: string; color: string } {
  switch (status) {
    case 'completed':
      return { glyph: '✓', color: '#16a34a' };
    case 'in_progress':
      return { glyph: '◐', color: '#c084fc' };
    case 'failed':
      return { glyph: '✗', color: '#dc2626' };
    case 'pending':
      return { glyph: '○', color: '#7e22ce' };
  }
}

export function TodoList({ state, maxVisible = 5 }: TodoListProps) {
  if (state.items.length === 0) {
    return null;
  }

  const { visible, hiddenCount } = selectVisibleItems(
    state.items,
    Math.max(2, maxVisible),
  );
  const { completed, failed, total } = state.counts;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="#7e22ce"
      paddingX={1}
      marginBottom={0}
      flexShrink={0}
    >
      <Box justifyContent="space-between" gap={1} flexWrap="nowrap">
        <Box gap={1} flexShrink={1} minWidth={0} flexWrap="nowrap">
          <Box flexShrink={0}>
            <Text color="#c084fc" bold>
              TODO
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text color="#a855f7" bold>
              {`[${state.stage}]`}
            </Text>
          </Box>
          <Text dimColor wrap="truncate-end">
            {state.title}
          </Text>
        </Box>
        <Box gap={1} flexShrink={0} flexWrap="nowrap">
          <Text color="#16a34a">{`${completed}/${total}`}</Text>
          {failed > 0 ? <Text color="#dc2626">{`(${failed} err)`}</Text> : null}
        </Box>
      </Box>

      {visible.map((item) => {
        const { glyph, color } = statusGlyph(item.status);
        const dur =
          typeof item.durationMs === 'number'
            ? `${(item.durationMs / 1000).toFixed(1)}s`
            : '';
        return (
          <Box key={item.id} gap={1} flexWrap="nowrap">
            <Box flexShrink={0}>
              <Text color={color} bold={item.status === 'in_progress'}>
                {glyph}
              </Text>
            </Box>
            <Box flexShrink={1} minWidth={0} gap={1} flexWrap="nowrap">
              <Text
                color={
                  item.status === 'failed'
                    ? '#dc2626'
                    : item.status === 'in_progress'
                      ? '#e9d5ff'
                      : item.status === 'completed'
                        ? '#a855f7'
                        : undefined
                }
                dimColor={item.status === 'pending'}
                bold={item.status === 'in_progress'}
                wrap="truncate-end"
              >
                {item.label}
              </Text>
              {item.detail ? (
                <Text dimColor wrap="truncate-end">
                  {item.detail}
                </Text>
              ) : null}
            </Box>
            {dur ? (
              <Box flexShrink={0}>
                <Text dimColor>{dur}</Text>
              </Box>
            ) : null}
          </Box>
        );
      })}

      {hiddenCount > 0 ? (
        <Text dimColor wrap="truncate-end">
          {t('todo.more', { count: hiddenCount })}
        </Text>
      ) : null}
    </Box>
  );
}
