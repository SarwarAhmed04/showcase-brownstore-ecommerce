/**
 * Read-only comparison of deployed pilot source against recorded hashes.
 * The recorded values are the last committed repository bytes and, where both
 * existing staging packages agree, that shared package hash.
 * Ownership Phase C working-tree bytes are not a recorded production hash.
 * This module does not write, copy, or replace files.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RECORDED_PILOT_HASHES = Object.freeze({
  "src/services/giniSkuCreate.js": Object.freeze({
    committed: "cff0667f7171a880b509571344321f478c2d790b6ac53613e0bd44b6f46701b1",
    stagingPackage: "28472a0162da010842c680149ffebaf6fae90c5b2857b0a50ac6fcc2efc12777",
  }),
  "src/services/giniProductUpdate.js": Object.freeze({
    committed: "13ad66039ed1e2a6a7ce715e3ccec7670ceac9836f8415b8b30708c29570e349",
    stagingPackage: "",
  }),
  "src/services/giniImageReplacement.js": Object.freeze({
    committed: "f23629282783d29783fad2f93e7dc723548b8f8cdb2df500bbca41d0bafce0b6",
    stagingPackage: "",
  }),
  "src/services/giniResync.js": Object.freeze({
    committed: "1f3ec86313d2c9138068c01523e087eb6780906b201d4cb4a2a904304da22ddc",
    stagingPackage: "",
  }),
  "src/services/giniSyncAll.js": Object.freeze({
    committed: "49a2dcebfe9d962a4bfdcc7953f81caea39a72729bcefbb4c285b0aab84fca62",
    stagingPackage: "",
  }),
  "src/services/giniSyncOne.js": Object.freeze({
    committed: "7414814b57946b69f2c2e3df874b094e22402fa669d90255b23b056e985d08be",
    stagingPackage: "7414814b57946b69f2c2e3df874b094e22402fa669d90255b23b056e985d08be",
  }),
  "src/services/giniUnifiedSync.js": Object.freeze({
    committed: "e243872dbf12e4de906154e633aad87ebe9f0d0cb13524e61ef0b1786353c985",
    stagingPackage: "",
  }),
  "src/services/giniVariantSync.js": Object.freeze({
    committed: "132f209ebb7ee4b8afd8fe1e4f5784340ca6a9916c871c1d3909cffce1a1abb4",
    stagingPackage: "",
  }),
  "src/services/giniVariantPricePatch.js": Object.freeze({
    committed: "1fc8226602bbc89e45a863c1d3081276dd3e532943a45e313015457b9fd22750",
    stagingPackage: "",
  }),
  "src/services/giniVariantStockPatch.js": Object.freeze({
    committed: "35eba29b631b8c04fac27736fc3699f75c7708168890c6c0ee626e769633f7d7",
    stagingPackage: "",
  }),
  "src/services/giniConnection.js": Object.freeze({
    committed: "d9ede0de14930530e79b8c9775689d643ff3f4878104935677b0a4161aa40a57",
    stagingPackage: "d9ede0de14930530e79b8c9775689d643ff3f4878104935677b0a4161aa40a57",
  }),
  "src/routes/giniConnection.js": Object.freeze({
    committed: "a269634fc436aa966992e9eccd4118edef20c4e8cd444325f38249c894392dc0",
    stagingPackage: "",
  }),
  "src/index.js": Object.freeze({
    committed: "848f46c4f301fb7f31da93d143534081e7ebb86c3410d75d202d968b25d47e08",
    stagingPackage: "",
  }),
  "src/scripts/giniPilotHashDiagnostic.js": Object.freeze({
    committed: "a558753508aa700ce37cbecebb46eaf7b07b05fc2da41223f49ecc29fac55fb9",
    stagingPackage: "",
  }),
  "src/scripts/giniPilotUpdateConfirmation.js": Object.freeze({
    committed: "2abb66f3e7baf7b412052799cb71d2f8fa3f38daeb3774555b4b708066dd0699",
    stagingPackage: "",
  }),
  "src/scripts/giniAlternativePricePilot.js": Object.freeze({
    committed: "4750de60fdc30f267708d5670e83daaac6cb22e9f338beb9faf55211f2e86356",
    stagingPackage: "",
  }),
  "src/scripts/giniAlternativePricePilotLive.js": Object.freeze({
    committed: "3356b56bf412e578638906a138c0ccd904406eac5d59bcd9e9ec9f94ea0f8a49",
    stagingPackage: "",
  }),
  "src/scripts/giniOwnershipIndexMigration.js": Object.freeze({
    committed: "0f9619f3f7e58dab9615a5fb04d1146cc4d5eddaee70f8ac3bd25c106309b193",
    stagingPackage: "",
  }),
  "src/utils/giniOwnershipIndexMigrationRun.js": Object.freeze({
    committed: "ea6ce5f59cd6c6dc514729fa0984115dd0e22146daf7b66181b0f0dd787a3c46",
    stagingPackage: "",
  }),
  "src/utils/giniSkuCreateGates.js": Object.freeze({
    committed: "559f7a3bf5955b3bd29cc04f31b28d3956685b7cb5a2fcf33bedc22eabed90a6",
    stagingPackage: "37808531b705e6f08ec9a3db3281472a02f1f7924cd2bda3bbef16be8ca9d68d",
  }),
  "src/models/GiniVariantParentOwner.js": Object.freeze({
    committed: "1067bd8c65f14a31d0f37b82b5a9ea14c5561c8b5e5273d7f771382671f32cda",
    stagingPackage: "1067bd8c65f14a31d0f37b82b5a9ea14c5561c8b5e5273d7f771382671f32cda",
  }),
});

const PRESERVED_STAGE_NAMES = new Set([
  "brownstore-ownership-topology",
  "brownstore-limited-reconcile",
  "brownstore-grant-dry-run",
]);

export function describePilotHashCompare() {
  return Object.freeze({
    executed: false,
    connects: false,
    readsDeployedFiles: false,
    filesReplaced: false,
    writes: 0,
    fileCount: Object.keys(RECORDED_PILOT_HASHES).length,
    phaseCUsedAsRecorded: false,
  });
}

export function formatRecordedPilotHashes() {
  const lines = [
    "# Recorded pilot source hashes.",
    "# committed: last committed repository bytes.",
    "# staging-package: hash shared by brownstore-limited-reconcile and brownstore-grant-dry-run.",
    "# An empty staging-package value means those packages do not both contain that file.",
    "# Ownership Phase C working-tree bytes are not recorded here.",
  ];
  for (const [file, recorded] of Object.entries(RECORDED_PILOT_HASHES)) {
    lines.push(`committed ${recorded.committed} ${file}`);
    lines.push(`staging-package ${recorded.stagingPackage} ${file}`);
  }
  return `${lines.join("\n")}\n`;
}

function refusal(code) {
  return Object.freeze({
    refused: true,
    code,
    connects: false,
    filesReplaced: false,
    writes: 0,
    phaseCUsedAsRecorded: false,
    exitCode: 3,
  });
}

function safeRelative(file) {
  if (typeof file !== "string" || file.length === 0 || file.length > 240) return "";
  if (file.includes("\\") || file.startsWith("/") || file.split("/").includes("..")) return "";
  return file;
}

export function compareDeployedPilotSources(root, io = fs) {
  const text = String(root || "").trim();
  if (!text || !path.isAbsolute(text)) return refusal("server_root_required");
  const resolved = path.resolve(text);
  if (PRESERVED_STAGE_NAMES.has(path.basename(resolved))) return refusal("preserved_directory");
  let rootStat;
  try {
    rootStat = io.lstatSync(resolved);
  } catch {
    return refusal("server_root_unreadable");
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return refusal("server_root_unreadable");
  const files = [];
  let mismatchCount = 0;
  let recordedDifferenceCount = 0;
  for (const [file, recorded] of Object.entries(RECORDED_PILOT_HASHES)) {
    const relative = safeRelative(file);
    if (!relative) return refusal("recorded_path_rejected");
    const full = path.resolve(resolved, relative);
    if (full !== path.join(resolved, relative)) return refusal("recorded_path_rejected");
    const committed = recorded.committed;
    const stagingPackage = recorded.stagingPackage || "";
    const sourcesDiffer = Boolean(stagingPackage) && stagingPackage !== committed;
    if (sourcesDiffer) recordedDifferenceCount += 1;
    let deployed = "";
    try {
      const stat = io.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) deployed = "";
      else deployed = createHash("sha256").update(io.readFileSync(full)).digest("hex");
    } catch {
      deployed = "";
    }
    const committedMatch = deployed !== "" && deployed === committed;
    const stagingMatch = stagingPackage ? deployed !== "" && deployed === stagingPackage : null;
    const matched = committedMatch || stagingMatch === true;
    if (!matched || sourcesDiffer) mismatchCount += 1;
    files.push(Object.freeze({
      file,
      deployed: deployed || null,
      committed,
      stagingPackage: stagingPackage || null,
      committedMatch,
      stagingMatch,
      recordedSourcesDiffer: sourcesDiffer,
    }));
  }
  return Object.freeze({
    refused: false,
    code: mismatchCount ? "pilot_hash_review" : "pilot_hashes_match",
    connects: false,
    filesReplaced: false,
    writes: 0,
    phaseCUsedAsRecorded: false,
    fileCount: files.length,
    mismatchCount,
    recordedDifferenceCount,
    files: Object.freeze(files),
    exitCode: mismatchCount ? 3 : 0,
  });
}
