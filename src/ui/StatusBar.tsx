import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import { t } from '../core/i18n.js';
import type { PermissionMode } from '../core/permissions.js';

export interface StatusBarProps {
  busy: boolean;
  statusText: string;
  elapsedMs: number;
  waitingApproval?: boolean;
  hasError?: boolean;
  permissionMode?: PermissionMode;
}

export function StatusBar({
  busy,
  statusText,
  elapsedMs,
  waitingApproval = false,
  hasError = false,
  permissionMode,
}: StatusBarProps) {
  const seconds = (elapsedMs / 1000).toFixed(1);

  const textColor = waitingApproval
    ? '#d97706'
    : busy
      ? '#a855f7'
      : hasError
        ? '#dc2626'
        : 'gray';

  return (
    <Box justifyContent="space-between" paddingX={2}>
      <Box gap={1}>
        {busy ? (
          <Text color={waitingApproval ? '#d97706' : '#9333ea'}>
            <Spinner type="dots" />
          </Text>
        ) : hasError ? (
          <Text color="#dc2626">×</Text>
        ) : (
          <Text color="#16a34a">●</Text>
        )}
        <Text color={textColor} dimColor={!busy && !waitingApproval && !hasError}>
          {statusText}
        </Text>
        {busy ? <Text dimColor>{`${seconds}s`}</Text> : null}
        {permissionMode ? (
          <Text
            color={
              permissionMode === 'auto'
                ? '#d97706'
                : permissionMode === 'plan'
                  ? '#9333ea'
                  : '#a855f7'
            }
          >
            {`· ${permissionMode}`}
          </Text>
        ) : null}
      </Box>

      <Text dimColor wrap="truncate-end">
        {waitingApproval
          ? t('statusBar.approvalHint')
          : busy
            ? t('statusBar.busyHint')
            : t('statusBar.idleHint')}
      </Text>
    </Box>
  );
}
