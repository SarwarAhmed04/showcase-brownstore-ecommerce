/** Puts Overview first without dropping or duplicating the other sections. */
export function placeOverviewFirst(sections) {
  const list = (Array.isArray(sections) ? sections : []).filter((row) => Array.isArray(row) && row[0]);
  const overview = list.find(([id]) => id === "overview") || ["overview", "overviewTab"];
  return [overview, ...list.filter(([id]) => id !== "overview")];
}
