// Los bestand zonder andere imports: ook de auth-middleware gebruikt dit.
const ID_RE = /^[0-9a-f]{64}$/;

/** De bestand-ids in een cards.media-object (ook de voorvertoningen). */
export function mediaIds(media) {
  if (!media || typeof media !== "object") return [];
  const ids = [];
  for (const side of ["question", "answer"]) {
    for (const item of Array.isArray(media[side]) ? media[side] : []) {
      if (typeof item?.id === "string" && ID_RE.test(item.id)) ids.push(item.id);
      const p = item?.preview?.id;
      if (typeof p === "string" && ID_RE.test(p)) ids.push(p);
    }
  }
  return ids;
}
