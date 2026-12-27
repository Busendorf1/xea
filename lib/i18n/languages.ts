// 100% CLIENT-SAFE: Language registry & preference persistence for Paayh.

export type LanguageCode =
  | "en"
  | "pcm"
  | "yo"
  | "ig"
  | "ha"
  | "fr"
  | "es"
  | "pt"
  | "ar"
  | "sw"
  | "de"
  | "zh-CN"
  | "zh-TW"
  | "hi"
  | "ja"
  | "ko"
  | "it"
  | "nl"
  | "pl"
  | "tr"
  | "ru"
  | "uk"
  | "id";

export type LanguageStatus = "available" | "beta" | "coming_soon";

export interface PaayhLanguage {
  code: LanguageCode;
  name: string;
  nativeName: string;
  regionLabel: string;
  dir: "ltr" | "rtl";
  status: LanguageStatus;
  translationMethod: string;
}

export const LANGUAGE_STORAGE_KEY = "paayh_language";
export const LANGUAGE_CHANGED_EVENT = "paayh:language_changed";

export const PAAYH_LANGUAGES: ReadonlyArray<PaayhLanguage> = [
  {
    code: "en",
    name: "English",
    nativeName: "English",
    regionLabel: "Global",
    dir: "ltr",
    status: "available",
    translationMethod: "Primary authored language",
  },
  {
    code: "pcm",
    name: "Nigerian Pidgin",
    nativeName: "Naijá Pidgin",
    regionLabel: "Nigeria / West Africa",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta)",
  },
  {
    code: "yo",
    name: "Yoruba",
    nativeName: "Yorùbá",
    regionLabel: "Nigeria / Benin",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta — native review welcome)",
  },
  {
    code: "ig",
    name: "Igbo",
    nativeName: "Asụsụ Igbo",
    regionLabel: "Nigeria",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta — native review welcome)",
  },
  {
    code: "ha",
    name: "Hausa",
    nativeName: "Harshen Hausa",
    regionLabel: "Nigeria / West Africa",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta — native review welcome)",
  },
  {
    code: "fr",
    name: "French",
    nativeName: "Français",
    regionLabel: "Global / West & Central Africa",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta)",
  },
  {
    code: "es",
    name: "Spanish",
    nativeName: "Español",
    regionLabel: "Global / Americas / Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta)",
  },
  {
    code: "pt",
    name: "Portuguese",
    nativeName: "Português",
    regionLabel: "Brazil / Angola / Mozambique",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta)",
  },
  {
    code: "ar",
    name: "Arabic",
    nativeName: "العربية",
    regionLabel: "MENA (Right-to-left)",
    dir: "rtl",
    status: "beta",
    translationMethod: "Offline static UI dictionary + RTL direction (beta)",
  },
  {
    code: "sw",
    name: "Swahili",
    nativeName: "Kiswahili",
    regionLabel: "East Africa",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline static UI dictionary (beta)",
  },
  {
    code: "de",
    name: "German",
    nativeName: "Deutsch",
    regionLabel: "Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "zh-CN",
    name: "Chinese (Simplified)",
    nativeName: "简体中文",
    regionLabel: "Asia / Global",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "zh-TW",
    name: "Chinese (Traditional)",
    nativeName: "繁體中文",
    regionLabel: "Taiwan / Hong Kong / Global",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "hi",
    name: "Hindi",
    nativeName: "हिन्दी",
    regionLabel: "South Asia",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "ja",
    name: "Japanese",
    nativeName: "日本語",
    regionLabel: "Japan / Asia",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "ko",
    name: "Korean",
    nativeName: "한국어",
    regionLabel: "Korea / Asia",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "it",
    name: "Italian",
    nativeName: "Italiano",
    regionLabel: "Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "nl",
    name: "Dutch",
    nativeName: "Nederlands",
    regionLabel: "Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "pl",
    name: "Polish",
    nativeName: "Polski",
    regionLabel: "Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "tr",
    name: "Turkish",
    nativeName: "Türkçe",
    regionLabel: "Turkey / MENA / Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "ru",
    name: "Russian",
    nativeName: "Русский",
    regionLabel: "Eastern Europe / Central Asia",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "uk",
    name: "Ukrainian",
    nativeName: "Українська",
    regionLabel: "Europe",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
  {
    code: "id",
    name: "Indonesian",
    nativeName: "Bahasa Indonesia",
    regionLabel: "Southeast Asia",
    dir: "ltr",
    status: "beta",
    translationMethod: "Offline UI dictionary + DeepL content translation (beta)",
  },
];

export function isSelectableLanguageStatus(status: LanguageStatus): boolean {
  return status === "available" || status === "beta";
}

export function getLanguageByCode(code?: string | null): PaayhLanguage {
  const match = PAAYH_LANGUAGES.find((lang) => lang.code === code);
  return match || PAAYH_LANGUAGES[0];
}

export function getSavedLanguageCode(): LanguageCode {
  if (typeof window === "undefined") return "en";
  try {
    const saved = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (saved) {
      const lang = PAAYH_LANGUAGES.find(
        (l) => l.code === saved && isSelectableLanguageStatus(l.status)
      );
      if (lang) return lang.code;
    }
  } catch {
    // ignore storage errors
  }
  return "en";
}

export function saveLanguageCode(code: LanguageCode): boolean {
  const lang = getLanguageByCode(code);
  if (!isSelectableLanguageStatus(lang.status)) return false;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, lang.code);
      document.documentElement.lang = lang.code;
      document.documentElement.dir = lang.dir;
      window.dispatchEvent(
        new CustomEvent(LANGUAGE_CHANGED_EVENT, {
          detail: { code: lang.code, dir: lang.dir },
        })
      );
    } catch {
      // ignore storage errors
    }
  }
  return true;
}
