// 100% CLIENT-SAFE: Offline UI chrome translations for Bookmark Pinning & Delivery Extension.
// Aligned with xea-mobile parity dictionaries (pcm, yo, ig, ha, fr, es, pt, ar, sw).

import type { LanguageCode } from "./languages";

export interface PinAndExtendOverrideMap {
  "bookmarks.pinned"?: string;
  "bookmarks.pin"?: string;
  "bookmarks.pinning"?: string;
  "bookmarks.unpin"?: string;
  "bookmarks.unpinning"?: string;
  "bookmarks.pinNewestHint"?: string;
  "bookmarks.pinUnavailable"?: string;
  "bookmarks.pinClearing"?: string;
  "bookmarks.pinUpdating"?: string;
  "bookmarks.pinLimitError"?: string;
  "bookmarks.pinTitle"?: string;
  "bookmarks.unpinTitle"?: string;
  "bookmarks.unpinnedSpaceCleared"?: string;
  "myads.extendBroaden"?: string;
}

export const PIN_EXTEND_BETA_DICTIONARIES: Partial<
  Record<LanguageCode, PinAndExtendOverrideMap>
> = {
  "pcm": {
    "bookmarks.pin": "Pin Am",
    "bookmarks.pinning": "Dey pin...",
    "bookmarks.unpin": "Remove Pin",
    "bookmarks.unpinning": "Dey remove pin...",
    "bookmarks.pinNewestHint": "Newest pin go show for top",
    "bookmarks.pinUnavailable": "Pinned bookmark (no dey available)",
    "bookmarks.pinClearing": "Dey clear...",
    "bookmarks.pinUpdating": "Dey update...",
    "bookmarks.pinLimitError": "You fit pin reach 3 bookmarks. Remove one below to make space.",
    "bookmarks.pinTitle": "Pin dis bookmark for top (max 3)",
    "bookmarks.unpinTitle": "Remove dis bookmark from top",
    "bookmarks.unpinnedSpaceCleared": "Pin don comot. Space don clear for next pin.",
  },
  "yo": {
    "bookmarks.pin": "Lẹ̀ mọ́",
    "bookmarks.pinning": "Ń lẹ̀ mọ́...",
    "bookmarks.unpin": "Yọ kúrò",
    "bookmarks.unpinning": "Ń yọ kúrò...",
    "bookmarks.pinNewestHint": "Èyí tó ṣẹ̀ṣẹ̀ lẹ̀ mọ́ máa wà lókè",
    "bookmarks.pinUnavailable": "Àmì-ìwé tí a lẹ̀ mọ́ (kò sí)",
    "bookmarks.pinClearing": "Ń nu kúrò...",
    "bookmarks.pinUpdating": "Ń ṣàtúnṣe...",
    "bookmarks.pinLimitError": "O lè lẹ̀ àmì-ìwé 3 péré. Yọ ọ̀kan kúrò ní ìsàlẹ̀ láti ṣí àyè.",
    "bookmarks.pinTitle": "Lẹ̀ àmì-ìwé yìí sí òkè (tó 3)",
    "bookmarks.unpinTitle": "Yọ àmì-ìwé yìí kúrò lókè",
    "bookmarks.unpinnedSpaceCleared": "A ti yọ àmì-ìwé kúrò. Àyè ti ṣí fún èyí tó kàn.",
  },
  "ig": {
    "bookmarks.pin": "Kụnye",
    "bookmarks.pinning": "Na-akụnye...",
    "bookmarks.unpin": "Wepụ",
    "bookmarks.unpinning": "Na-ewepụ...",
    "bookmarks.pinNewestHint": "Nke kacha ọhụrụ ga-apụta n'elu",
    "bookmarks.pinUnavailable": "Akara akụnyere (adịghị)",
    "bookmarks.pinClearing": "Na-ekpochapụ...",
    "bookmarks.pinUpdating": "Na-emelite...",
    "bookmarks.pinLimitError": "Ị nwere ike ịkụnye akara 3. Wepụ otu n'okpuru ka ị nwee ohere.",
    "bookmarks.pinTitle": "Kụnye akara a n'elu (ruo 3)",
    "bookmarks.unpinTitle": "Wepụ akara a n'elu",
    "bookmarks.unpinnedSpaceCleared": "Ewepụla akara. Ohere dị maka nke ọzọ.",
  },
  "ha": {
    "bookmarks.pin": "Maƙala",
    "bookmarks.pinning": "Ana maƙalawa...",
    "bookmarks.unpin": "Cire maƙala",
    "bookmarks.unpinning": "Ana cirewa...",
    "bookmarks.pinNewestHint": "Sabuwar maƙala za ta bayyana a sama",
    "bookmarks.pinUnavailable": "Alamar da aka maƙala (ba ta nan)",
    "bookmarks.pinClearing": "Ana sharewa...",
    "bookmarks.pinUpdating": "Ana sabuntawa...",
    "bookmarks.pinLimitError": "Za ka iya maƙala alamomi 3 kawai. Cire ɗaya a ƙasa don samun sarari.",
    "bookmarks.pinTitle": "Maƙala wannan alama a sama (har 3)",
    "bookmarks.unpinTitle": "Cire wannan alama daga sama",
    "bookmarks.unpinnedSpaceCleared": "An cire alama. An buɗe sarari ga ta gaba.",
  },
  "fr": {
    "bookmarks.pin": "Épingler",
    "bookmarks.pinning": "Épinglage...",
    "bookmarks.unpin": "Désépingler",
    "bookmarks.unpinning": "Désépinglage...",
    "bookmarks.pinNewestHint": "L'épingle la plus récente apparaît en haut",
    "bookmarks.pinUnavailable": "Favori épinglé (indisponible)",
    "bookmarks.pinClearing": "Nettoyage...",
    "bookmarks.pinUpdating": "Mise à jour...",
    "bookmarks.pinLimitError": "Vous pouvez épingler jusqu'à 3 favoris. Désépinglez-en un ci-dessous pour libérer de la place.",
    "bookmarks.pinTitle": "Épingler ce favori en haut (max 3)",
    "bookmarks.unpinTitle": "Désépingler ce favori du haut",
    "bookmarks.unpinnedSpaceCleared": "Favori désépinglé. Une place est libre.",
  },
  "es": {
    "bookmarks.pin": "Fijar",
    "bookmarks.pinning": "Fijando...",
    "bookmarks.unpin": "Desfijar",
    "bookmarks.unpinning": "Desfijando...",
    "bookmarks.pinNewestHint": "El elemento fijado más reciente aparece arriba",
    "bookmarks.pinUnavailable": "Guardado fijado (no disponible)",
    "bookmarks.pinClearing": "Liberando...",
    "bookmarks.pinUpdating": "Actualizando...",
    "bookmarks.pinLimitError": "Puedes fijar hasta 3 guardados. Desfija uno abajo para liberar espacio.",
    "bookmarks.pinTitle": "Fijar este guardado arriba (máx. 3)",
    "bookmarks.unpinTitle": "Desfijar este guardado de arriba",
    "bookmarks.unpinnedSpaceCleared": "Guardado desfijado. Espacio liberado para el siguiente.",
  },
  "pt": {
    "bookmarks.pin": "Fixar",
    "bookmarks.pinning": "Fixando...",
    "bookmarks.unpin": "Desafixar",
    "bookmarks.unpinning": "Desafixando...",
    "bookmarks.pinNewestHint": "O item fixado mais recente aparece no topo",
    "bookmarks.pinUnavailable": "Favorito fixado (indisponível)",
    "bookmarks.pinClearing": "Liberando...",
    "bookmarks.pinUpdating": "Atualizando...",
    "bookmarks.pinLimitError": "Você pode fixar até 3 favoritos. Desafixe um abaixo para liberar espaço.",
    "bookmarks.pinTitle": "Fixar este favorito no topo (máx. 3)",
    "bookmarks.unpinTitle": "Desafixar este favorito do topo",
    "bookmarks.unpinnedSpaceCleared": "Favorito desafixado. Espaço liberado para o próximo.",
  },
  "ar": {
    "bookmarks.pin": "تثبيت",
    "bookmarks.pinning": "جارٍ التثبيت...",
    "bookmarks.unpin": "إلغاء التثبيت",
    "bookmarks.unpinning": "جارٍ الإلغاء...",
    "bookmarks.pinNewestHint": "أحدث عنصر مثبّت يظهر في الأعلى",
    "bookmarks.pinUnavailable": "علامة مثبّتة (غير متاحة)",
    "bookmarks.pinClearing": "جارٍ التفريغ...",
    "bookmarks.pinUpdating": "جارٍ التحديث...",
    "bookmarks.pinLimitError": "يمكنك تثبيت حتى 3 عناصر. ألغِ تثبيت أحدها أدناه لإتاحة مساحة.",
    "bookmarks.pinTitle": "تثبيت هذا العنصر في الأعلى (بحد أقصى 3)",
    "bookmarks.unpinTitle": "إلغاء تثبيت هذا العنصر من الأعلى",
    "bookmarks.unpinnedSpaceCleared": "تم إلغاء التثبيت وتوفير مساحة للتثبيت التالي.",
  },
  "sw": {
    "bookmarks.pin": "Bandika",
    "bookmarks.pinning": "Inabandika...",
    "bookmarks.unpin": "Bandua",
    "bookmarks.unpinning": "Inabandua...",
    "bookmarks.pinNewestHint": "Kibandiko kipya zaidi kinaonekana juu",
    "bookmarks.pinUnavailable": "Alamisho iliyobandikwa (haipatikani)",
    "bookmarks.pinClearing": "Inasafisha...",
    "bookmarks.pinUpdating": "Inasasisha...",
    "bookmarks.pinLimitError": "Unaweza kubandika hadi alamisho 3. Bandua moja chini ili kupata nafasi.",
    "bookmarks.pinTitle": "Bandika alamisho hii juu (hadi 3)",
    "bookmarks.unpinTitle": "Bandua alamisho hii kutoka juu",
    "bookmarks.unpinnedSpaceCleared": "Alamisho imebanduliwa. Nafasi ipo kwa inayofuata.",
  },
};
