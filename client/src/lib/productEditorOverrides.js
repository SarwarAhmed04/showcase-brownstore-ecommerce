export function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export function formatGrouped(value) {
  const digits = digitsOnly(value);
  if (!digits) return "";
  return String(BigInt(digits)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function parseGrouped(value) {
  const digits = digitsOnly(value);
  return digits ? Number(digits) : 0;
}

export function emptyLoc() {
  return { ku: "", en: "", ar: "" };
}

export function fromLoc(value) {
  return {
    ku: String(value?.ku || ""),
    en: String(value?.en || ""),
    ar: String(value?.ar || ""),
  };
}

export function locEqual(a, b) {
  return (a?.ku || "") === (b?.ku || "") && (a?.en || "") === (b?.en || "") && (a?.ar || "") === (b?.ar || "");
}

export function warrantyFromValue(value) {
  if (value == null || value === "") return emptyLoc();
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    return { ku: text, en: text, ar: text };
  }
  if (typeof value === "object") {
    if (value.ku || value.en || value.ar) return fromLoc(value);
    const text = value.value || value.text || value.label || "";
    if (text !== "") {
      const s = String(text);
      return { ku: s, en: s, ar: s };
    }
  }
  return emptyLoc();
}

export function colorText(color) {
  if (!color) return "";
  if (typeof color === "string") return color;
  return color.en || color.ku || color.ar || "";
}

function genuineTranslation(value, english) {
  const text = String(value || "").trim();
  const en = String(english || "").trim();
  if (!text) return "";
  if (en && text === en) return "";
  return text;
}

export function semanticColor(color, text) {
  const source = color && typeof color === "object" ? color : { en: typeof color === "string" ? color : "" };
  const en = String(text ?? source.en ?? source.ku ?? source.ar ?? "").trim();
  return {
    en,
    ku: genuineTranslation(source.ku, source.en || en),
    ar: genuineTranslation(source.ar, source.en || en),
  };
}

export function persistColor(text, previous, sourceColor) {
  const en = String(text || "").trim();
  const prev = previous && typeof previous === "object" ? previous : {};
  const src = sourceColor && typeof sourceColor === "object" ? sourceColor : {};
  return {
    ...((previous && typeof previous === "object") ? previous : {}),
    en,
    ku: genuineTranslation(prev.ku, prev.en) || genuineTranslation(src.ku, src.en) || "",
    ar: genuineTranslation(prev.ar, prev.en) || genuineTranslation(src.ar, src.en) || "",
  };
}

export function canonicalImageUrl(url) {
  let raw = String(url || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      raw = `${parsed.pathname}${parsed.search}`;
    } catch {
      return raw;
    }
  }
  raw = raw.replace(/^\/api\/media(?=\/|$)/, "").replace(/^\/media(?=\/|$)/, "");
  if (raw && !raw.startsWith("/")) raw = `/${raw}`;
  return raw;
}

function imageUrls(images) {
  return (Array.isArray(images) ? images : [])
    .map((img) => (typeof img === "string" ? img : img?.url))
    .filter(Boolean);
}

function formImageUrls(row) {
  if (row?.imageText != null) {
    return String(row.imageText || "")
      .split("\n")
      .map((url) => url.trim())
      .filter(Boolean);
  }
  return imageUrls(row?.images);
}

function canonicalImages(urls) {
  return urls.map(canonicalImageUrl).filter(Boolean);
}

function sourceImageByCanonical(sourceVariants = []) {
  const map = new Map();
  for (const variant of sourceVariants) {
    for (const url of imageUrls(variant.images)) {
      const key = canonicalImageUrl(url);
      if (key && !map.has(key)) map.set(key, url);
    }
  }
  return map;
}

function sizeId(size) {
  return String(size?._id || size?.id || size?.sizeId || "");
}

function variantId(variant) {
  return String(variant?._id || variant?.id || variant?.variantId || "");
}

function semanticSize(size) {
  return {
    id: sizeId(size),
    size: String(size?.label || size?.size || size?.name || "").trim(),
    stockQuantity: Number(size?.stockQuantity) || 0,
    sku: String(size?.sku || ""),
  };
}

function semanticVariant(row) {
  return {
    id: variantId(row),
    color: semanticColor(row?.color, row?.colorText),
    images: canonicalImages(formImageUrls(row)),
    sizes: (row?.sizes || []).map(semanticSize).sort((a, b) => a.id.localeCompare(b.id) || a.size.localeCompare(b.size)),
    sku: String(row?.sku || ""),
    price: row?.price == null || row?.price === "" ? null : Number(row.price),
  };
}

export function variantsSemanticallyEqual(left = [], right = []) {
  const a = (left || []).map(semanticVariant).sort((x, y) => x.id.localeCompare(y.id) || x.color.en.localeCompare(y.color.en));
  const b = (right || []).map(semanticVariant).sort((x, y) => x.id.localeCompare(y.id) || x.color.en.localeCompare(y.color.en));
  return JSON.stringify(a) === JSON.stringify(b);
}

function persistSize(size) {
  const next = { ...(size && typeof size === "object" ? size : {}) };
  delete next.label;
  next.size = size?.label || size?.size || size?.name || "";
  next.stockQuantity = Number(size?.stockQuantity) || 0;
  return next;
}

export function persistVariants(rows = [], sourceVariants = []) {
  const sourceById = new Map((sourceVariants || []).map((variant) => [variantId(variant), variant]));
  const images = sourceImageByCanonical(sourceVariants);
  return (rows || []).map((row) => {
    const source = sourceById.get(variantId(row)) || {};
    const urls = formImageUrls(row);
    const next = { ...(row && typeof row === "object" ? row : {}) };
    delete next.colorText;
    delete next.imageText;
    next.color = persistColor(row?.colorText ?? colorText(row?.color), row?.color, source.color);
    next.images = urls.map((url, index) => ({
      url: images.get(canonicalImageUrl(url)) || url,
      isMain: index === 0,
    }));
    next.sizes = (row?.sizes || []).map(persistSize);
    if (source._id && !next._id) next._id = source._id;
    return next;
  });
}

export function variantsFromProduct(product) {
  return (product?.variants || []).map((variant) => ({
    ...variant,
    colorText: colorText(variant.color),
    imageText: imageUrls(variant.images).join("\n"),
    sizes: (variant.sizes || []).map((size) => ({
      ...size,
      label: size.size || size.name || size.label || "",
      stockQuantity: Number(size.stockQuantity) || 0,
    })),
  }));
}

export function formFromProduct(product) {
  if (!product) {
    return {
      name: emptyLoc(),
      description: emptyLoc(),
      sku: "",
      price: "",
      discountPrice: "",
      stock: 0,
      outOfStock: false,
      isActive: true,
      brand: emptyLoc(),
      badge: "",
      warranty: emptyLoc(),
      keywords: "",
      is_featured: false,
      is_new_arrival: false,
      is_best_seller: false,
      variants: [],
    };
  }
  return {
    name: fromLoc(product.name),
    description: fromLoc(product.description),
    sku: product.sku || "",
    price: formatGrouped(product.sellingPrice ?? product.price ?? 0),
    discountPrice: formatGrouped(product.discountPrice || 0),
    stock: product.stock ?? 0,
    outOfStock: Boolean(product.outOfStock),
    isActive: product.isActive !== false,
    brand: fromLoc(product.brand?.name),
    badge: product.badge || "",
    warranty: warrantyFromValue(product.warranty),
    keywords: Array.isArray(product.keyword) ? product.keyword.join(", ") : "",
    is_featured: Boolean(product.is_featured),
    is_new_arrival: Boolean(product.is_new_arrival),
    is_best_seller: Boolean(product.is_best_seller),
    variants: variantsFromProduct(product),
  };
}

function jsonEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function keywordsFromForm(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function preserved(existingValue, fallback = null) {
  return existingValue === undefined ? fallback : existingValue;
}

export function buildOverridePatch(product, form, { includePrice = true, includeActive = true, baseline } = {}) {
  const source = product?.source || {};
  const existing = product?.overrides || {};
  const opened = baseline || formFromProduct(product);
  const patch = {};

  if (form.sku === opened.sku) patch.sku = preserved(existing.sku);
  else patch.sku = form.sku !== (source.sku || source.itemCode || "") ? form.sku || null : null;

  if (includePrice) {
    const price = parseGrouped(form.price);
    const discount = parseGrouped(form.discountPrice);
    const sourcePrice = Number(source.sellingPrice ?? source.price ?? 0);
    const sourceDiscount = Number(source.discountPrice || 0);
    if (parseGrouped(form.price) === parseGrouped(opened.price)) patch.price = preserved(existing.price);
    else patch.price = price !== sourcePrice ? price : null;
    if (parseGrouped(form.discountPrice) === parseGrouped(opened.discountPrice)) {
      patch.discountPrice = preserved(existing.discountPrice);
    } else {
      patch.discountPrice = discount !== sourceDiscount ? discount || null : null;
    }
  }

  if (Number(form.stock) === Number(opened.stock)) patch.stock = preserved(existing.stock);
  else patch.stock = Number(source.stock) === Number(form.stock) ? null : Number(form.stock);

  if (Boolean(form.outOfStock) === Boolean(opened.outOfStock)) {
    patch.outOfStock = existing.outOfStock === true;
  } else {
    patch.outOfStock = Boolean(form.outOfStock);
  }

  if (includeActive) {
    if (Boolean(form.isActive) === Boolean(opened.isActive)) patch.isActive = preserved(existing.isActive);
    else if (form.isActive === Boolean(source.isActive !== false)) patch.isActive = null;
    else patch.isActive = Boolean(form.isActive);
  }

  if (locEqual(form.name, opened.name)) patch.name = preserved(existing.name);
  else patch.name = locEqual(form.name, source.name) ? null : form.name;

  if (locEqual(form.description, opened.description)) patch.description = preserved(existing.description);
  else patch.description = locEqual(form.description, source.description) ? null : form.description;

  const sourceBrand = fromLoc(source.brand?.name);
  if (locEqual(form.brand, opened.brand)) patch.brand = preserved(existing.brand);
  else patch.brand = locEqual(form.brand, sourceBrand) ? null : { ...(source.brand || {}), name: form.brand };

  if ((form.badge || "") === (opened.badge || "")) patch.badge = preserved(existing.badge);
  else patch.badge = (form.badge || "") === (source.badge || "") ? null : form.badge || null;

  const keywords = keywordsFromForm(form.keywords);
  const openedKeywords = keywordsFromForm(opened.keywords);
  const sourceKeywords = Array.isArray(source.keyword) ? source.keyword : [];
  if (jsonEqual(keywords, openedKeywords)) patch.keyword = Array.isArray(existing.keyword) ? existing.keyword : null;
  else patch.keyword = jsonEqual(keywords, sourceKeywords) ? null : keywords;

  if (locEqual(form.warranty, opened.warranty)) patch.warranty = preserved(existing.warranty);
  else patch.warranty = locEqual(form.warranty, warrantyFromValue(source.warranty)) ? null : form.warranty;

  for (const flag of ["is_featured", "is_new_arrival", "is_best_seller"]) {
    if (Boolean(form[flag]) === Boolean(opened[flag])) patch[flag] = preserved(existing[flag]);
    else patch[flag] = Boolean(form[flag]) === Boolean(source[flag]) ? null : Boolean(form[flag]);
  }

  if (variantsSemanticallyEqual(form.variants || [], opened.variants || [])) {
    patch.variants = Array.isArray(existing.variants) ? existing.variants : null;
  } else {
    const nextVariants = persistVariants(form.variants || [], source.variants || product?.variants || []);
    patch.variants = variantsSemanticallyEqual(nextVariants, source.variants || []) ? null : nextVariants;
  }
  return patch;
}
