import { Box, Text, useInput } from 'ink';
import { t } from '../core/i18n.js';
import type { PendingApproval } from '../core/types.js';
import { DiffView } from './DiffView.js';

export interface ApprovalPromptProps {
  approval: PendingApproval;
}

export function ApprovalPrompt({ approval }: ApprovalPromptProps) {
  useInput((input, key) => {
    const normalized = input.toLowerCase();
    if (normalized === 'y' || normalized === 's') {
      approval.resolve(true);
      return;
    }
    if (normalized === 'n' || key.return || key.escape) {
      approval.resolve(false);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor="yellow"
      paddingX={1}
      marginY={0}
    >
      <Text color="yellow" bold wrap="truncate-end">
        {approval.kind === 'edit'
          ? t('approval.editTitle', { file: approval.filePath })
          : approval.kind === 'command'
            ? t('approval.commandTitle')
            : approval.kind === 'commit'
              ? t('approval.commitTitle')
              : approval.kind === 'trust'
                ? t('approval.trustTitle')
                : approval.kind === 'plan'
                  ? t('approval.planTitle', { count: approval.taskCount })
                  : t('approval.skillTitle', { name: approval.skillName })}
      </Text>

      {approval.kind === 'edit' ? (
        <Box flexDirection="column" marginTop={0}>
          <DiffView diff={approval.diff} maxLines={30} />
        </Box>
      ) : approval.kind === 'command' ? (
        <Box flexDirection="column" marginTop={0}>
          <Text>
            <Text color="#a855f7" bold>
              $ {approval.command}
            </Text>
          </Text>
          <Text dimColor>cwd: {approval.cwd}</Text>
        </Box>
      ) : approval.kind === 'commit' ? (
        <Box flexDirection="column" marginTop={0}>
          <Text color="#a855f7" bold>
            {approval.message}
          </Text>
          <Text dimColor wrap="truncate-end">
            {approval.stageAll
              ? t('approval.commitStageAll')
              : t('approval.commitStagedOnly')}
          </Text>
          {approval.statusSummary ? (
            <Text dimColor>{approval.statusSummary}</Text>
          ) : null}
        </Box>
      ) : approval.kind === 'trust' ? (
        <Box flexDirection="column" marginTop={0}>
          <Text color="#d97706" wrap="truncate-end">
            {t('approval.trustHint', {
              count: approval.hooksCount,
              cwd: approval.cwd,
            })}
          </Text>
        </Box>
      ) : approval.kind === 'plan' ? (
        <Box flexDirection="column" marginTop={0}>
          <Text color="#a855f7" bold>
            {approval.summary}
          </Text>
          <Text dimColor>{approval.preview}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={0}>
          <Text color={approval.findingsCount > 0 ? '#dc2626' : '#16a34a'}>
            {approval.summary}
          </Text>
          {approval.findingsCount > 0 ? (
            <Text dimColor wrap="truncate-end">
              {t('approval.skillWarnings')}
            </Text>
          ) : null}
        </Box>
      )}

      <Box marginTop={0} gap={1}>
        <Text bold color="yellow">
          {t('approval.proceed')}
        </Text>
        <Text dimColor wrap="truncate-end">
          {t('approval.keys')}
        </Text>
      </Box>
    </Box>
  );
}
