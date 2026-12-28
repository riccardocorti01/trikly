import { Box, Text } from 'ink';
import { t } from '../core/i18n.js';
import type {
  AgentRole,
  LiveActivity,
  LiveStep,
  ProviderId,
} from '../core/types.js';
import { Mascot, type MascotMood } from './Mascot.js';

export interface LiveStatusProps {
  mood: MascotMood;
  activity: LiveActivity;
  role: AgentRole;
  provider: ProviderId | null;
  elapsedMs: number;
  steps: LiveStep[];
  maxSteps?: number;
}

export function LiveStatus({
  mood,
  activity,
  role,
  provider,
  elapsedMs,
  steps,
  maxSteps = 5,
}: LiveStatusProps) {
  const visible = steps.slice(-maxSteps);
  const secs = (elapsedMs / 1000).toFixed(1);

  return (
    <Box flexDirection="column" paddingX={2} marginBottom={0}>
      <Box gap={1}>
        <Mascot mood={mood} variant="glyph" activity={activity} />
        <Text color="#c084fc" bold>
          {t('live.working')}
        </Text>
        {role !== 'default' ? (
          <Text color="#9333ea" bold>
            {`[${role}]`}
          </Text>
        ) : null}
        {provider ? <Text color="#a855f7">{provider}</Text> : null}
        <Text dimColor>{`${secs}s`}</Text>
      </Box>

      {visible.map((step, index) => {
        const isLast = index === visible.length - 1;
        const branch = isLast ? '└─' : '├─';
        const glyph =
          step.status === 'ok'
            ? '✓'
            : step.status === 'error'
              ? '✗'
              : '•';
        const glyphColor =
          step.status === 'ok'
            ? '#16a34a'
            : step.status === 'error'
              ? '#dc2626'
              : '#c084fc';
        const dur =
          typeof step.durationMs === 'number'
            ? ` ${(step.durationMs / 1000).toFixed(1)}s`
            : '';

        return (
          <Box key={step.id} gap={1} paddingLeft={1}>
            <Text dimColor>{branch}</Text>
            <Text color={glyphColor}>{glyph}</Text>
            <Text color={step.status === 'error' ? '#dc2626' : '#a855f7'} wrap="truncate-end">
              {step.label}
            </Text>
            {step.target ? (
              <Text dimColor wrap="truncate-end">
                {step.target}
              </Text>
            ) : null}
            {dur ? <Text dimColor>{dur}</Text> : null}
          </Box>
        );
      })}
    </Box>
  );
}
