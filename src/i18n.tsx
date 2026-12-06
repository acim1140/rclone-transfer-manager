import { createContext, useContext, useMemo, type ReactNode } from "react";
import { messages, backendMessages, backendErrorPrefixes, type Message } from "./translations";

export type Language = "en" | "id" | "system";
type Values = Record<string, string | number>;

export function resolveLocale(language: Language) {
  if (language !== "system") return language === "id" ? "id-ID" : "en-US";
  for (const preference of navigator.languages) {
    const base = preference.toLowerCase().split("-")[0];
    if (base === "id" || base === "en") return preference;
  }
  return "en-US";
}

function createI18n(locale: string) {
  const indonesian = locale.toLowerCase().startsWith("id");
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const seconds = new Intl.NumberFormat(locale, { style: "unit", unit: "second" });
  const minutes = new Intl.NumberFormat(locale, { style: "unit", unit: "minute" });
  const hours = new Intl.NumberFormat(locale, { style: "unit", unit: "hour" });
  function t(key: Message, values: Values = {}) {
    return messages[key][indonesian ? 1 : 0].replace(/\{(\w+)\}/g, (placeholder, name: string) => {
      const value = values[name];
      return typeof value === "number" ? number.format(value) : value ?? placeholder;
    });
  }
  function error(message: string) {
    if (!indonesian) return message;
    if (Object.hasOwn(backendMessages, message)) return backendMessages[message];
    return backendErrorPrefixes.find(([prefix]) => message.startsWith(prefix))?.[1] ?? message;
  }
  function bytes(value?: number | null) {
    if (value == null || value < 0 || !Number.isFinite(value)) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    const index = value === 0 ? 0 : Math.max(0, Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024))));
    return number.format(value / 1024 ** index) + " " + units[index];
  }
  function dateTime(value: number | string) {
    const parsed = new Date(value);
    return !value || Number.isNaN(parsed.valueOf()) || parsed.getFullYear() < 1900 ? "—" : date.format(parsed);
  }
  function duration(value: number | null) {
    if (value == null || !Number.isFinite(value) || value < 0) return "—";
    const s = Math.round(value);
    if (s < 60) return seconds.format(s);
    if (s < 3600) return minutes.format(Math.floor(s / 60)) + " " + seconds.format(s % 60);
    return hours.format(Math.floor(s / 3600)) + " " + minutes.format(Math.floor(s % 3600 / 60));
  }
  return { t, error, bytes, dateTime, duration, number, percent, locale, indonesian };
}

const I18n = createContext(createI18n("en-US"));

export function I18nProvider({ language, children }: { language: Language; children: ReactNode }) {
  const locale = resolveLocale(language);
  const value = useMemo(() => createI18n(locale), [locale]);
  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export const useI18n = () => useContext(I18n);
