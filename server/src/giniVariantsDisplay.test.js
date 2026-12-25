import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  colorGroupCount,
  displayOptionList,
  sellableVariantCount,
} from "../../client/src/lib/giniVariantsDisplay.js";
import { planProductVariants } from "./utils/giniVariantPlan.js";

function watchProduct() {
  return {
    itemCode: "ECB-40BK-1ADF",
    price: 332000,
    variants: [
      {
        _id: "black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.webp", isMain: true }],
        sizes: [
          { _id: "black-medium", size: "medium", stockQuantity: 1 },
          { _id: "black-small", size: "small", stockQuantity: 10 },
        ],
      },
      {
        _id: "silver",
        color: { en: "Silver" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/silver.webp", isMain: true }],
        sizes: [
          { _id: "silver-medium", size: "medium", stockQuantity: 10 },
          { _id: "silver-small", size: "small", stockQuantity: 10 },
        ],
      },
      {
        _id: "blue",
        color: { en: "Blue" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.webp", isMain: true }],
        sizes: [{ _id: "blue-large", size: "large", stockQuantity: 10 }],
      },
      {
        _id: "white",
        color: { en: "White" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/white.webp", isMain: true }],
        sizes: [{ _id: "white-standard", size: "standard", stockQuantity: 10 }],
      },
    ],
  };
}

describe("Gini variant counter presentation", () => {
  it("counts four color groups and six sellable variants for the sparse watch shape", () => {
    const plan = planProductVariants(watchProduct());
    assert.equal(plan.shape, "color_size");
    assert.equal(plan.variantCount, 4);
    assert.equal(plan.childCount, 6);
    assert.equal(plan.rows.reduce((sum, row) => sum + (Number(row.stock) || 0), 0), 51);
    assert.equal(sellableVariantCount(plan), 6);
    assert.equal(colorGroupCount(plan), 4);
    assert.equal(displayOptionList(["Black", "Silver", "Blue", "White"]), "Black, Silver, Blue, White");
    assert.equal(displayOptionList(["medium", "small", "large", "standard"]), "Medium, Small, Large, Standard");
  });

  it("keeps color-only and size-only counters distinct", () => {
    const colorOnly = planProductVariants({
      itemCode: "COLOR-ONLY",
      price: 1000,
      variants: [
        { _id: "c1", color: { en: "Black" }, images: [{ url: "https://cdn.ibsher.com/a.png" }], sizes: [{ stockQuantity: 2 }] },
        { _id: "c2", color: { en: "Blue" }, images: [{ url: "https://cdn.ibsher.com/b.png" }], sizes: [{ stockQuantity: 3 }] },
      ],
    });
    assert.equal(colorOnly.shape, "color_only");
    assert.equal(sellableVariantCount(colorOnly), 2);
    assert.equal(colorGroupCount(colorOnly), 2);

    const sizeOnly = planProductVariants({
      itemCode: "SIZE-ONLY",
      price: 1000,
      variants: [
        {
          _id: "s1",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/a.png" }],
          sizes: [
            { _id: "s", size: "small", stockQuantity: 2 },
            { _id: "m", size: "medium", stockQuantity: 3 },
          ],
        },
      ],
    });
    assert.equal(sizeOnly.shape, "size_only");
    assert.equal(sellableVariantCount(sizeOnly), 2);
    assert.equal(colorGroupCount(sizeOnly), null);
  });
});
