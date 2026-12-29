import os from 'node:os';
import path from 'node:path';
import { useEffect, useState } from 'react';
import { Box, Text, useStdout } from 'ink';
import { t } from '../core/i18n.js';
import { APP_VERSION } from '../core/version.js';
import type { PermissionMode } from '../core/permissions.js';
import type {
  ProviderId,
  ProviderInfo,
  ProviderSelection,
} from '../core/types.js';
import { Mascot, type MascotMood } from './Mascot.js';

export interface HeaderProps {
  cwd: string;
  providers: ProviderInfo[];
  selectedProvider: ProviderSelection;
  activeProvider: ProviderId | null;
  autoApprove: boolean;
  permissionMode?: PermissionMode;
  mood: MascotMood;
  compact: boolean;
  statusText?: string;
  version?: string;
}

function formatCwd(cwd: string): string {
  const home = os.homedir();
  if (home && cwd.startsWith(home)) {
    const rest = cwd.slice(home.length);
    return rest.length > 0 ? `~${rest}` : '~';
  }
  return cwd;
}

function formatActiveLabel(
  selectedProvider: ProviderSelection,
  activeProvider: ProviderId | null,
): string {
  if (selectedProvider === 'auto') {
    return activeProvider ? `auto → ${activeProvider}` : 'auto';
  }
  return selectedProvider;
}

function getStatusColor(mood: MascotMood): string {
  switch (mood) {
    case 'thinking':
      return '#a855f7';
    case 'approval':
      return '#d97706';
    case 'error':
      return '#dc2626';
    case 'success':
      return '#16a34a';
    case 'idle':
      return '#7e22ce';
  }
}

function getCompactStatusBadge(mood: MascotMood): string | null {
  switch (mood) {
    case 'thinking':
      return '[busy]';
    case 'approval':
      return '[y/N]';
    case 'error':
      return '[err]';
    case 'success':
      return '[ok]';
    case 'idle':
      return null;
  }
}

export function Header({
  cwd,
  providers,
  selectedProvider,
  activeProvider,
  autoApprove,
  permissionMode,
  mood,
  compact,
  statusText = t('status.ready'),
  version = APP_VERSION,
}: HeaderProps) {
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

  const isNarrow = columns <= 100;
  const shortCwd = formatCwd(cwd);
  const displayDir = isNarrow ? path.basename(cwd) || '~' : shortCwd;
  const activeLabel = formatActiveLabel(selectedProvider, activeProvider);

  if (compact) {
    const statusColor = getStatusColor(mood);
    const shortStatus = getCompactStatusBadge(mood);
    const permBadge = permissionMode
      ? `[${permissionMode}]`
      : autoApprove
        ? '[auto]'
        : null;
    const permColor =
      permissionMode === 'auto' || (!permissionMode && autoApprove)
        ? '#d97706'
        : permissionMode === 'plan'
          ? '#9333ea'
          : '#a855f7';

    return (
      <Box
        borderStyle="single"
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderColor="#7e22ce"
        paddingX={1}
        flexWrap="nowrap"
        flexShrink={0}
        justifyContent="space-between"
      >
        <Box flexWrap="nowrap" gap={1} flexShrink={1}>
          <Box flexShrink={0}>
            <Mascot mood={mood} variant="compact" />
          </Box>
          <Box flexShrink={0}>
            <Text bold color="#9333ea" wrap="truncate-end">
              trikly
            </Text>
          </Box>
          <Box flexShrink={1}>
            <Text dimColor wrap="truncate-start">
              {displayDir}
            </Text>
          </Box>
          {isNarrow ? (
            shortStatus ? (
              <Box flexShrink={0}>
                <Text color={statusColor} wrap="truncate-end">
                  {shortStatus}
                </Text>
              </Box>
            ) : null
          ) : (
            <Box flexShrink={1}>
              <Text
                color={statusColor}
                dimColor={mood === 'idle'}
                wrap="truncate-end"
              >
                {`[${statusText}]`}
              </Text>
            </Box>
          )}
          {permBadge ? (
            <Box flexShrink={0}>
              <Text color={permColor} wrap="truncate-end">
                {permBadge}
              </Text>
            </Box>
          ) : null}
        </Box>

        <Box flexWrap="nowrap" flexShrink={0} gap={1} marginLeft={1}>
          {providers.map((provider) => {
            const connected = provider.status === 'connected';
            return (
              <Box key={provider.id} flexShrink={0}>
                <Text
                  color={connected ? '#16a34a' : 'gray'}
                  dimColor={!connected}
                  wrap="truncate-end"
                >
                  {`${connected ? '●' : '○'} ${provider.id}`}
                </Text>
              </Box>
            );
          })}
          {!isNarrow ? (
            <Box flexShrink={0}>
              <Text color="#a855f7" bold wrap="truncate-end">
                {activeLabel}
              </Text>
            </Box>
          ) : null}
        </Box>
      </Box>
    );
  }

  return (
    <Box
      borderStyle="round"
      borderColor="#9333ea"
      paddingX={2}
      paddingY={1}
      marginX={1}
      gap={3}
      alignItems="center"
    >
      <Box flexShrink={0}>
        <Mascot mood={mood} variant="full" />
      </Box>

      <Box flexDirection="column" gap={0}>
        <Box>
          <Text bold color="#9333ea">
            {'▀█▀ █▀█ █ █▄▀ █   █▄█'}
          </Text>
        </Box>
        <Box>
          <Text bold color="#a855f7">
            {' █  █▀▄ █ █ █ █▄▄  █ '}
          </Text>
          <Text dimColor>{` v${version}`}</Text>
        </Box>
        <Text dimColor wrap="truncate-end">
          {t('header.subtitle')}
        </Text>

        <Box marginTop={1} flexDirection="column">
          <Box>
            <Text dimColor>{'dir   '}</Text>
            <Text wrap="truncate-start">{shortCwd}</Text>
          </Box>
          <Box>
            <Text dimColor>{'cli   '}</Text>
            <Text>
              {providers.map((provider, idx) => {
                const connected = provider.status === 'connected';
                return (
                  <Text
                    key={provider.id}
                    color={connected ? '#16a34a' : 'gray'}
                    dimColor={!connected}
                  >
                    {`${idx > 0 ? '  ' : ''}${connected ? '●' : '○'} ${provider.id}`}
                  </Text>
                );
              })}
            </Text>
          </Box>
          <Box>
            <Text dimColor>{'mode  '}</Text>
            <Text color="#a855f7" bold>
              {activeLabel}
            </Text>
            {autoApprove ? <Text color="#d97706">{'  [auto-approve]'}</Text> : null}
          </Box>
        </Box>

        <Box marginTop={1}>
          <Text wrap="truncate-end">
            <Text color="#9333ea" bold>
              /help
            </Text>
            <Text dimColor>{' · '}</Text>
            <Text color="#9333ea" bold>
              /providers
            </Text>
            <Text dimColor>{' · '}</Text>
            <Text color="#9333ea" bold>
              /use &lt;cli&gt;
            </Text>
            <Text dimColor>{' · '}</Text>
            <Text color="#9333ea" bold>
              /undo
            </Text>
          </Text>
        </Box>
      </Box>
    </Box>
  );
}
