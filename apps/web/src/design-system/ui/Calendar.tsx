import { DayPicker, type DayPickerProps } from "react-day-picker";
import {
  de,
  enUS,
  es,
  fr,
  ja,
  ko,
  ptBR,
  ru,
  zhCN,
  zhTW,
} from "react-day-picker/locale";
import type { SupportedLocale } from "@bubai/i18n";
import { useLocale } from "../../shared/i18n";
import { CaretLeftIcon, CaretRightIcon } from "../icons";

const DAY_PICKER_LOCALE_MAP: Record<SupportedLocale, typeof enUS> = {
  en: enUS,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  ja,
  ko,
  es,
  fr,
  de,
  "pt-BR": ptBR,
  ru,
};

/** DayPicker owns date arithmetic, roving focus and calendar keyboard navigation. */
export function Calendar(props: DayPickerProps) {
  const { locale } = useLocale();
  const dayPickerLocale = DAY_PICKER_LOCALE_MAP[locale] ?? enUS;

  return (
    <DayPicker
      showOutsideDays
      locale={dayPickerLocale}
      {...props}
      className="buzz-calendar"
      components={{
        Chevron: ({ orientation }) =>
          orientation === "left" ? (
            <CaretLeftIcon size={16} aria-hidden="true" />
          ) : (
            <CaretRightIcon size={16} aria-hidden="true" />
          ),
      }}
    />
  );
}
