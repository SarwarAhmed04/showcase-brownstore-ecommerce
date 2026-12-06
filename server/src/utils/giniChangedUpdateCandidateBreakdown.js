/**
 * Aggregate detail for local price and quantity candidates only.
 * Blocker codes overlap. Passing local checks is not update authorization.
 */
const UPDATE_CANDIDATES = new Set(["local_price", "local_quantity", "local_price_and_quantity"]);

export function isLocalUpdateCandidate(row) {
  return UPDATE_CANDIDATES.has(row?.candidate);
}

export function emptyCandidateBreakdown() {
  return {
    totalCandidates: 0,
    priceOnly: 0,
    quantityOnly: 0,
    priceAndQuantity: 0,
    withAnyLocalBlocker: 0,
    withMultipleBlockers: 0,
    withProvenDuplicate: 0,
    withUnresolvedOwnership: 0,
    missingCategoryMapping: 0,
    inactiveProducts: 0,
    protectedVariants: 0,
    passingKnownLocalChecks: 0,
    requiringOwnershipVerification: 0,
    blockerCodes: {},
  };
}

function uniqueCodes(blockers) {
  const codes = [];
  for (const code of blockers || []) {
    const text = String(code || "");
    if (text && !codes.includes(text)) codes.push(text);
  }
  return codes;
}

/** Count one classified row only when it is a local price or quantity candidate. */
export function accumulateCandidateBreakdown(state, row) {
  if (!state || !isLocalUpdateCandidate(row)) return state;
  state.totalCandidates += 1;
  if (row.candidate === "local_price") state.priceOnly += 1;
  else if (row.candidate === "local_quantity") state.quantityOnly += 1;
  else state.priceAndQuantity += 1;

  const blockers = uniqueCodes(row.blockers);
  if (row.locallyBlocked) state.withAnyLocalBlocker += 1;
  if (blockers.length > 1) state.withMultipleBlockers += 1;
  for (const code of blockers) state.blockerCodes[code] = (state.blockerCodes[code] || 0) + 1;
  if (row.duplicateOwnership === "duplicate") state.withProvenDuplicate += 1;
  if (row.duplicateOwnership === "unresolved") state.withUnresolvedOwnership += 1;
  if (row.missingMapping || blockers.includes("missing_mapping")) state.missingCategoryMapping += 1;
  if (blockers.includes("product_inactive")) state.inactiveProducts += 1;
  if (blockers.includes("variant_parent_protected")) state.protectedVariants += 1;
  if (!row.locallyBlocked) state.passingKnownLocalChecks += 1;
  if (row.duplicateOwnership === "unresolved") state.requiringOwnershipVerification += 1;
  return state;
}

export function candidateBreakdownReport(state) {
  const source = state || emptyCandidateBreakdown();
  const blockerCodes = Object.fromEntries(Object.entries(source.blockerCodes).sort(([left], [right]) => left.localeCompare(right)));
  return {
    readOnly: true,
    updateAuthorization: false,
    localCandidateOnly: true,
    mutuallyExclusive: {
      totalCandidates: source.totalCandidates,
      priceOnly: source.priceOnly,
      quantityOnly: source.quantityOnly,
      priceAndQuantity: source.priceAndQuantity,
      withAnyLocalBlocker: source.withAnyLocalBlocker,
      passingKnownLocalChecks: source.passingKnownLocalChecks,
      withProvenDuplicate: source.withProvenDuplicate,
      withUnresolvedOwnership: source.withUnresolvedOwnership,
      withMultipleBlockers: source.withMultipleBlockers,
    },
    overlapping: {
      blockerCodes,
      blockerCodesOverlap: true,
      missingCategoryMapping: source.missingCategoryMapping,
      inactiveProducts: source.inactiveProducts,
      protectedVariants: source.protectedVariants,
    },
    overlaps: {
      candidatesAndBlockers: source.withAnyLocalBlocker,
      candidatesAndProvenDuplicates: source.withProvenDuplicate,
      candidatesAndUnresolvedOwnership: source.withUnresolvedOwnership,
    },
    requiringOwnershipVerification: source.requiringOwnershipVerification,
    passingKnownLocalChecks: source.passingKnownLocalChecks,
  };
}
