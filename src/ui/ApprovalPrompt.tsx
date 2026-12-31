import { Box, Text, useInput } from 'ink';
import { getLocale, t, type Locale } from '../core/i18n.js';
import { redactSecrets } from '../core/secrets.js';
import type { PendingApproval, PendingApprovalInput } from '../core/types.js';
import { DiffView } from './DiffView.js';

export interface ApprovalActionSummary {
  actionLabel: string;
  target: string;
  detailLines: string[];
}

/**
 * Pure helper extracting exact action, affected target/files, and bounded
 * secret-redacted details from any PendingApproval so the user always knows
 * what Trikly wants to execute before pressing Y or N/Enter/Esc.
 */
export function describeApprovalAction(
  approval: PendingApprovalInput,
  maxPreviewLines = 10,
): ApprovalActionSummary {
  const cap = Math.max(2, maxPreviewLines);
  switch (approval.kind) {
    case 'edit':
      return {
        actionLabel: t('approval.kind.edit'),
        target: redactSecrets(approval.filePath),
        detailLines: approval.summary ? [redactSecrets(approval.summary)] : [],
      };
    case 'command':
      return {
        actionLabel: t('approval.kind.command'),
        target: redactSecrets(`$ ${approval.command}`),
        detailLines: [redactSecrets(`cwd: ${approval.cwd}`)],
      };
    case 'commit':
      return {
        actionLabel: t('approval.kind.commit'),
        target: redactSecrets(approval.message),
        detailLines: [
          approval.stageAll
            ? t('approval.commitStageAll')
            : t('approval.commitStagedOnly'),
          ...(approval.statusSummary
            ? redactSecrets(approval.statusSummary).split('\n').slice(0, cap)
            : []),
        ],
      };
    case 'trust':
      return {
        actionLabel: t('approval.kind.trust'),
        target: redactSecrets(approval.cwd),
        detailLines: [
          redactSecrets(
            t('approval.trustHint', {
              count: approval.hooksCount,
              cwd: approval.cwd,
            }),
          ),
        ],
      };
    case 'plan': {
      const rawLines = redactSecrets(approval.preview)
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      const truncated = rawLines.length > cap;
      const lines = truncated
        ? [...rawLines.slice(0, cap), `… (+${rawLines.length - cap})`]
        : rawLines;
      return {
        actionLabel: t('approval.kind.plan', { count: approval.taskCount }),
        target: redactSecrets(approval.summary),
        detailLines: lines,
      };
    }
    case 'skill':
      return {
        actionLabel: t('approval.kind.skill'),
        target: redactSecrets(approval.skillName),
        detailLines: [
          redactSecrets(approval.summary),
          ...(approval.findingsCount > 0 ? [t('approval.skillWarnings')] : []),
        ],
      };
  }
}

/**
 * Resolves a keypress in ApprovalPrompt into an approval decision:
 * - 'y' universally approves;
 * - 's' ("sì") approves only when the active locale is Italian ('it');
 * - 'n', Enter, and Esc universally reject (fail-safe);
 * - any other key returns null (ignored).
 */
export function resolveApprovalKey(
  input: string,
  key: { return?: boolean; escape?: boolean },
  locale: Locale = getLocale(),
): boolean | null {
  const normalized = input.toLowerCase();
  if (normalized === 'y' || (locale === 'it' && normalized === 's')) {
    return true;
  }
  if (normalized === 'n' || key.return || key.escape) {
    return false;
  }
  return null;
}

export interface ApprovalPromptProps {
  approval: PendingApproval;
  maxLines?: number;
}

export function ApprovalPrompt({
  approval,
  maxLines = 10,
}: ApprovalPromptProps) {
  useInput((input, key) => {
    const decision = resolveApprovalKey(input, key);
    if (decision !== null) {
      approval.resolve(decision);
    }
  });

  const info = describeApprovalAction(approval, maxLines);

  return (
    <Box
      flexDirection="column"
      borderStyle="double"
      borderColor="yellow"
      paddingX={1}
      paddingY={0}
      marginTop={1}
      marginBottom={0}
      flexShrink={0}
    >
      {/* Single-line header safe for 80x24 terminals */}
      <Box flexWrap="nowrap">
        <Text color="yellow" bold wrap="truncate-end">
          {`⚠ ${t('approval.banner')} · ${info.actionLabel}`}
        </Text>
      </Box>

      {/* Action target & bounded details zone */}
      <Box flexDirection="column" marginTop={0} marginBottom={0}>
        <Text color="#c084fc" bold wrap="truncate-end">
          {`${t('approval.actionLabel')}: ${info.target}`}
        </Text>

        {approval.kind === 'edit' ? (
          <Box flexDirection="column" marginTop={0}>
            <DiffView diff={redactSecrets(approval.diff)} maxLines={maxLines} />
          </Box>
        ) : (
          info.detailLines.map((line, idx) => (
            <Text
              key={`${approval.kind}-detail-${idx}`}
              color={
                approval.kind === 'skill'
                  ? approval.findingsCount > 0
                    ? '#dc2626'
                    : '#16a34a'
                  : approval.kind === 'trust'
                    ? '#d97706'
                    : undefined
              }
              dimColor={approval.kind !== 'skill' && approval.kind !== 'trust'}
              wrap="truncate-end"
            >
              {line}
            </Text>
          ))
        )}
      </Box>

      {/* Distinct fail-safe Y / N+Enter+Esc action bar */}
      <Box marginTop={1} gap={2} flexWrap="nowrap">
        <Box flexShrink={0}>
          <Text bold color="#16a34a">
            {t('approval.btnApprove')}
          </Text>
        </Box>
        <Box flexShrink={0}>
          <Text bold color="#dc2626">
            {t('approval.btnReject')}
          </Text>
        </Box>
        <Text dimColor wrap="truncate-end">
          {t('approval.proceed')}
        </Text>
      </Box>
    </Box>
  );
}
