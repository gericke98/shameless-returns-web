"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_LOCALE, dictionaries, type Dictionary, type PortalLocale } from ".";

const LocaleContext = createContext<PortalLocale>(DEFAULT_LOCALE);

export const LocaleProvider = ({
  locale,
  children,
}: {
  locale: PortalLocale;
  children: ReactNode;
}) => <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;

export const useLocale = (): PortalLocale => useContext(LocaleContext);

/** The active dictionary. Usage: const t = useT(); ... {t.second.title} */
export const useT = (): Dictionary => dictionaries[useContext(LocaleContext)];
