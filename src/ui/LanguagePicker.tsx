import { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  SUPPORTED_LOCALES,
  t,
  type Locale,
} from '../core/i18n.js';

export interface LanguagePickerProps {
  currentLocale: Locale;
  onSelect: (locale: Locale) => void;
  onCancel: () => void;
}

export function LanguagePicker({
  currentLocale,
  onSelect,
  onCancel,
}: LanguagePickerProps) {
  const initialIndex = Math.max(
    0,
    SUPPORTED_LOCALES.findIndex((item) => item.code === currentLocale),
  );
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);

  useInput((_input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.upArrow) {
      setSelectedIndex((prev) =>
        prev <= 0 ? SUPPORTED_LOCALES.length - 1 : prev - 1,
      );
      return;
    }
    if (key.downArrow) {
      setSelectedIndex((prev) =>
        prev >= SUPPORTED_LOCALES.length - 1 ? 0 : prev + 1,
      );
      return;
    }
    if (key.return) {
      const chosen = SUPPORTED_LOCALES[selectedIndex];
      if (chosen) {
        onSelect(chosen.code);
      }
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="#9333ea"
      marginX={1}
      paddingX={2}
      paddingY={0}
    >
      <Text color="#c084fc" bold wrap="truncate-end">
        {t('lang.pickerTitle')}
      </Text>
      {SUPPORTED_LOCALES.map((item, idx) => {
        const active = idx === selectedIndex;
        const isCurrent = item.code === currentLocale;
        return (
          <Box key={item.code} gap={1}>
            <Text color={active ? '#c084fc' : '#9333ea'} bold={active}>
              {`${active ? '›' : ' '} ${item.code.padEnd(3)}`}
            </Text>
            <Text color={active ? '#a855f7' : undefined} bold={active}>
              {item.nativeName}
            </Text>
            {isCurrent ? <Text dimColor>{t('lang.current')}</Text> : null}
          </Box>
        );
      })}
      <Text dimColor wrap="truncate-end">
        {t('lang.pickerHint')}
      </Text>
    </Box>
  );
}
