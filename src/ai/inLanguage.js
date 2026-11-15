// Een AI-call met taalcontrole achteraf (zie language.js). Staat de uitvoer
// duidelijk in een andere taal, dan volgt één herkansing met een scherpere
// regel; lukt ook dat niet, dan een nette fout (502 ai_wrong_language) in
// plaats van vragen of feedback in de verkeerde taal.
import { complete, AiError } from "../utils/aiProvider.js";
import { isWrongLanguage, retryRule } from "./language.js";

// args: wat complete() krijgt. language: de verwachte taal. textOf(json):
// de tekst om te controleren (alleen wat het model zelf schreef).
// Bij een herkansing telt `usage` beide calls op en is `calls` 2.
export async function completeInLanguage(args, language, textOf) {
  const first = await complete(args);
  if (!language || !isWrongLanguage(textOf(first.json), language)) {
    return { ...first, calls: 1 };
  }

  console.warn(`[ai] ${args.purpose}: uitvoer niet in ${language}, herkansing`);
  const second = await complete({ ...args, input: `${args.input}\n\n${retryRule(language)}` });
  if (isWrongLanguage(textOf(second.json), language)) {
    throw new AiError("ai_wrong_language", "AI answered in the wrong language", { status: 502 });
  }
  const sum = (k) => (first.usage?.[k] || 0) + (second.usage?.[k] || 0);
  return {
    ...second,
    calls: 2,
    usage: { input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite") },
  };
}
