import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { filterSlashCommands } from '../core/commands.js';
import { extractFileMentions } from '../core/context.js';
import { t } from '../core/i18n.js';

export interface PromptInputProps {
  disabled?: boolean;
  placeholder?: string;
  history: string[];
  onSubmit: (value: string) => void;
}

export function PromptInput({
  disabled = false,
  placeholder = t('prompt.placeholder'),
  history,
  onSubmit,
}: PromptInputProps) {
  const [value, setValue] = useState('');
  const [cursor, setCursor] = useState(0);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);

  const suggestions = useMemo(
    () => (disabled || menuDismissed ? [] : filterSlashCommands(value, 6)),
    [disabled, menuDismissed, value],
  );
  const showMenu = suggestions.length > 0;
  const pinnedMentions = useMemo(
    () => (disabled || showMenu ? [] : extractFileMentions(value)),
    [disabled, showMenu, value],
  );

  useEffect(() => {
    setMenuIndex(0);
  }, [value]);

  useInput(
    (input, key) => {
      if (disabled) return;
      if (key.ctrl && input === 'c') return;

      if (showMenu && key.escape) {
        setMenuDismissed(true);
        return;
      }

      if (showMenu && key.tab) {
        const selected = suggestions[menuIndex];
        if (selected) {
          const completed = selected.args ? `${selected.name} ` : selected.name;
          setValue(completed);
          setCursor(completed.length);
          setMenuDismissed(false);
        }
        return;
      }

      if (key.return) {
        if (showMenu) {
          const selected = suggestions[menuIndex];
          const trimmed = value.trim();
          const exactMatch = selected && selected.name === trimmed;
          if (selected && !exactMatch) {
            if (selected.args) {
              const completed = `${selected.name} `;
              setValue(completed);
              setCursor(completed.length);
              setMenuDismissed(false);
              return;
            }
            onSubmit(selected.name);
            setValue('');
            setCursor(0);
            setHistoryIndex(null);
            setDraft('');
            setMenuDismissed(false);
            return;
          }
        }

        const trimmed = value.trim();
        if (trimmed.length > 0) {
          onSubmit(trimmed);
        }
        setValue('');
        setCursor(0);
        setHistoryIndex(null);
        setDraft('');
        setMenuDismissed(false);
        return;
      }

      if (key.upArrow) {
        if (showMenu) {
          setMenuIndex((prev) =>
            prev <= 0 ? suggestions.length - 1 : prev - 1,
          );
          return;
        }
        if (history.length === 0) return;
        const nextIdx =
          historyIndex === null
            ? history.length - 1
            : Math.max(0, historyIndex - 1);
        if (historyIndex === null) {
          setDraft(value);
        }
        const entry = history[nextIdx] ?? '';
        setHistoryIndex(nextIdx);
        setValue(entry);
        setCursor(entry.length);
        return;
      }

      if (key.downArrow) {
        if (showMenu) {
          setMenuIndex((prev) =>
            prev >= suggestions.length - 1 ? 0 : prev + 1,
          );
          return;
        }
        if (historyIndex === null) return;
        const nextIdx = historyIndex + 1;
        if (nextIdx >= history.length) {
          setHistoryIndex(null);
          setValue(draft);
          setCursor(draft.length);
        } else {
          const entry = history[nextIdx] ?? '';
          setHistoryIndex(nextIdx);
          setValue(entry);
          setCursor(entry.length);
        }
        return;
      }

      if (key.leftArrow) {
        setCursor((prev) => Math.max(0, prev - 1));
        return;
      }

      if (key.rightArrow) {
        setCursor((prev) => Math.min(value.length, prev + 1));
        return;
      }

      if (key.backspace || key.delete) {
        if (cursor > 0) {
          setValue((prev) => prev.slice(0, cursor - 1) + prev.slice(cursor));
          setCursor((prev) => prev - 1);
          setMenuDismissed(false);
        }
        return;
      }

      if (key.ctrl || key.meta || key.escape || key.tab) {
        return;
      }

      if (input.length > 0) {
        const clean = input.replace(/\r?\n/g, ' ');
        setValue((prev) => prev.slice(0, cursor) + clean + prev.slice(cursor));
        setCursor((prev) => prev + clean.length);
        setMenuDismissed(false);
      }
    },
    { isActive: !disabled },
  );

  const beforeCursor = value.slice(0, cursor);
  const atCursor = value[cursor] ?? ' ';
  const afterCursor = value.slice(cursor + 1);

  return (
    <Box flexDirection="column">
      {showMenu ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor="#7e22ce"
          marginX={1}
          paddingX={1}
        >
          {suggestions.map((cmd, idx) => {
            const active = idx === menuIndex;
            const label = cmd.args ? `${cmd.name} ${cmd.args}` : cmd.name;
            return (
              <Box key={cmd.name} gap={2}>
                <Text color={active ? '#c084fc' : '#9333ea'} bold={active}>
                  {`${active ? '›' : ' '} ${label.padEnd(28)}`}
                </Text>
                <Text
                  dimColor={!active}
                  color={active ? '#a855f7' : undefined}
                  wrap="truncate-end"
                >
                  {cmd.description}
                </Text>
              </Box>
            );
          })}
        </Box>
      ) : null}

      {!showMenu && pinnedMentions.length > 0 ? (
        <Box paddingX={2}>
          <Text color="#a855f7" dimColor wrap="truncate-end">
            {t('prompt.pinnedHint', { files: pinnedMentions.join(', ') })}
          </Text>
        </Box>
      ) : null}

      <Box
        borderStyle="round"
        borderColor={disabled ? 'gray' : '#7e22ce'}
        marginX={1}
        paddingX={1}
      >
        <Text color={disabled ? 'gray' : '#9333ea'} bold>
          {'❯ '}
        </Text>
        {disabled ? (
          <Text dimColor>{t('status.waitingInput')}</Text>
        ) : value.length === 0 ? (
          <Box>
            <Text inverse> </Text>
            <Text dimColor>{placeholder}</Text>
          </Box>
        ) : (
          <Text>
            {beforeCursor}
            <Text inverse>{atCursor}</Text>
            {afterCursor}
          </Text>
        )}
      </Box>
    </Box>
  );
}
