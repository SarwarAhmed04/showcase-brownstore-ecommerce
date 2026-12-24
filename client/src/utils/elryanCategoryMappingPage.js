/**
 * Elryan Category Mapping page helpers.
 * Navigation, BrownStore taxonomy labels, and per-card picker state.
 * Picking a category never persists a mapping.
 */
import { placeOverviewFirst } from "./platformSectionOrder.js";
import { pickElryanCategoryState } from "./elryanSmartMappingSelect.js";
import {
  ELRYAN_BRAND_MAPPING_TAB,
  ELRYAN_COLOUR_MAPPING_TAB,
  ELRYAN_LEGACY_VALUE_MAPPING_TAB,
} from "./elryanValueMappingPage.js";

export const ELRYAN_CATEGORY_MAPPING_TAB = "elryanCategoryMapping";

/** Old Elryan category screens that now open the unified page. */
export const ELRYAN_LEGACY_CATEGORY_TABS = Object.freeze([
  "elryanCategories",
  "elryanSmartMapping",
  "mapping",
]);

export function isElryanLegacyCategoryTab(tab) {
  return ELRYAN_LEGACY_CATEGORY_TABS.includes(String(tab || ""));
}

/** Use only for the Elryan partner. Miswag still uses the generic mapping tab. */
export function resolveElryanPlatformTab(tab) {
  if (isElryanLegacyCategoryTab(tab)) return ELRYAN_CATEGORY_MAPPING_TAB;
  if (tab === ELRYAN_LEGACY_VALUE_MAPPING_TAB) return ELRYAN_BRAND_MAPPING_TAB;
  return tab;
}

export function isElryanCategoryMappingTab(tab) {
  return tab === ELRYAN_CATEGORY_MAPPING_TAB || isElryanLegacyCategoryTab(tab);
}

export function elryanPlatformSectionEntries() {
  return [
    ["connection", "elryanApiConnection"],
    [ELRYAN_CATEGORY_MAPPING_TAB, "elryanCategoryMappingTitle"],
    [ELRYAN_BRAND_MAPPING_TAB, "elryanBrandMappingTitle"],
    [ELRYAN_COLOUR_MAPPING_TAB, "elryanColourMappingTitle"],
    ["elryanWarrantyMapping", "elryanWarrantyMappingTitle"],
    ["elryanDimensionsMapping", "elryanDimensionsMappingTitle"],
    ["syncOne", "elryanSyncOneTitle"],
    ["syncAll", "elryanSyncAllTitle"],
  ];
}

/** One Category Mapping entry. The generic Category Setup item is omitted for Elryan only. */
export function withElryanSharedSections(elryanSections, sharedSections) {
  const elryan = Array.isArray(elryanSections) ? elryanSections : [];
  const shared = (Array.isArray(sharedSections) ? sharedSections : []).filter(
    ([id]) => id !== "mapping"
  );
  return placeOverviewFirst([...elryan, ...shared]);
}

/** Tabs rendered by ElryanPlatformHost, including retired category tab ids. */
export function isElryanHostTab(tab) {
  if (isElryanCategoryMappingTab(tab)) return true;
  const id = String(tab || "");
  return elryanPlatformSectionEntries().some(([sectionId]) => sectionId === id);
}

/**
 * Advanced Elryan sections stay hidden until their chunk loads.
 * A failed load keeps the shared admin sections usable.
 */
export function selectElryanSidebarSections({ elryanSections, error, sharedSections } = {}) {
  if (Array.isArray(elryanSections) && elryanSections.length) {
    return {
      status: "ready",
      sections: withElryanSharedSections(elryanSections, sharedSections),
    };
  }
  if (error) {
    return {
      status: "error",
      sections: Array.isArray(sharedSections) ? sharedSections : [],
    };
  }
  return { status: "loading", sections: [] };
}

/** Keep a real module error. Replace empty failures with a readable fallback. */
export function elryanLoadError(error, fallback) {
  if (error instanceof Error && String(error.message || "").trim()) return error;
  const failure = new Error(fallback);
  if (error != null) failure.cause = error;
  return failure;
}

export function locName(name, lang = "en") {
  if (!name) return "";
  if (typeof name === "string") return name.trim();
  const order = [lang, "en", "ku", "ar"];
  for (const key of order) {
    const value = name?.[key];
    if (value != null && String(value).trim()) return String(value).trim();
  }
  return "";
}

/**
 * Category → Subcategory → Collection from BrownStore fields.
 * Missing levels are skipped. Nothing is invented when a name is absent.
 */
export function brownStoreTaxonomyPath(row, lang = "en") {
  const parts = [
    locName(row?.brownCategoryName, lang),
    locName(row?.brownSubCategoryName, lang),
    locName(row?.brownCollectionName, lang),
  ].filter(Boolean);
  if (parts.length) return parts.join(" → ");
  return String(row?.taxonomyPath || "").trim();
}

export function reviewBrownStorePath(brownStore, lang = "en") {
  if (!brownStore) return "";
  const parts = [
    locName(brownStore.categoryName, lang),
    locName(brownStore.subCategoryName, lang),
    locName(brownStore.collectionName, lang),
  ].filter(Boolean);
  if (parts.length) return parts.join(" → ");
  return String(brownStore.taxonomyPath || "").trim();
}

export function unmappedCollectionCount(counts) {
  const total = Number(counts?.collections);
  const mapped = Number(counts?.mapped);
  if (!Number.isFinite(total) || !Number.isFinite(mapped)) return null;
  return Math.max(0, total - mapped);
}

/**
 * Row status for one collection.
 * A saved category that still matches the selection is Confirmed, including after reload.
 * Changing the selection clears Confirmed until that collection is saved again.
 */
export function elryanCategoryRowStatus({ savedId = "", selectedId = "", error = "" } = {}) {
  if (String(error || "").trim()) return "error";
  if (String(selectedId || "").trim() !== String(savedId || "").trim()) return "unsaved";
  if (String(savedId || "").trim()) return "confirmed";
  return "empty";
}

export const EMPTY_ELRYAN_CARD_DRAFT = Object.freeze({
  pickedCategoryId: "",
  pickSource: "",
  pickedSnapshot: null,
  review: null,
  overwriteAck: false,
  message: "",
  error: "",
});

export function cardDraft(drafts, collectionId) {
  const current = drafts?.[collectionId];
  if (!current) return EMPTY_ELRYAN_CARD_DRAFT;
  return current;
}

/** Only one picker stays open. Opening the same card again collapses it. */
export function toggleElryanPicker(openId, collectionId) {
  const id = String(collectionId || "");
  if (!id) return "";
  return String(openId || "") === id ? "" : id;
}

export function manualSearchBelongsTo(manualFor, collectionId) {
  return Boolean(manualFor) && String(manualFor) === String(collectionId || "");
}

export function searchHitsForCollection({ manualFor, collectionId, categories } = {}) {
  if (!manualSearchBelongsTo(manualFor, collectionId)) return [];
  return Array.isArray(categories) ? categories : [];
}

/**
 * Fill the selected category on one collection card.
 * Does not save, and does not touch any other collection's draft.
 */
export function pickCategoryOnCard(drafts, collectionId, category, source) {
  const id = String(collectionId || "");
  const prev = { ...EMPTY_ELRYAN_CARD_DRAFT, ...cardDraft(drafts, id) };
  const next = pickElryanCategoryState(prev, {
    categoryId: category?.categoryId,
    source,
    snapshot: category,
  });
  if (!next.pickedCategoryId) {
    return {
      drafts: {
        ...(drafts || {}),
        [id]: { ...prev, error: "category_required" },
      },
      autoSave: false,
      saved: false,
      picked: false,
      collectionId: id,
    };
  }
  return {
    drafts: {
      ...(drafts || {}),
      [id]: {
        ...prev,
        ...next,
        message: next.changed ? "" : prev.message,
        error: "",
      },
    },
    autoSave: false,
    saved: false,
    picked: true,
    collectionId: id,
  };
}

/** Keep the success or read-back warning on this card. Other cards stay as they were. */
export function applySaveToCardDraft(drafts, collectionId, result = {}) {
  const id = String(collectionId || "");
  const confirmed = result.claimedSuccess === true;
  return {
    ...(drafts || {}),
    [id]: {
      pickedCategoryId: "",
      pickSource: "",
      pickedSnapshot: null,
      review: null,
      overwriteAck: false,
      message: confirmed ? String(result.message || "") : "",
      error: confirmed ? "" : String(result.warning || ""),
    },
  };
}
