// Prijzen van cloudspraak (Azure AI Speech), in USD. Bron: Azure-prijspagina
// en vergelijkingssites, december 2026 (PRO_FEATURES_PLAN.md Feature 1).
// Ook op de gratis tier (F0) rekenen we hiermee, zodat we weten wat het
// gekost zou hebben. Een prijswijziging: alleen deze tabel aanpassen; oude
// speech_usage-rijen houden de kosten van het moment van de call.

export const SPEECH_PRICING = Object.freeze({
  azure: {
    // Voorlezen, per miljoen tekens.
    ttsPerMillionChars: { Neural: 15, NeuralHD: 22 },
    // Herkennen (realtime), per uur audio.
    sttPerHour: 1,
  },
});

// Gratis tier F0, per maand, voor de hele Azure-resource (alle gebruikers samen).
export const AZURE_FREE_TIER = Object.freeze({ chars: 500_000, audioSeconds: 5 * 3600 });

export function ttsCostUsd(chars, voiceType = "Neural", provider = "azure") {
  const p = SPEECH_PRICING[provider];
  const perM = p.ttsPerMillionChars[voiceType] ?? Math.max(...Object.values(p.ttsPerMillionChars));
  return (chars * perM) / 1_000_000;
}

export function sttCostUsd(audioSeconds, provider = "azure") {
  return (audioSeconds * SPEECH_PRICING[provider].sttPerHour) / 3600;
}
