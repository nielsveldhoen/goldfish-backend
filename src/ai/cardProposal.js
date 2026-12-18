// Voorstel van de AI om een kaart te verbeteren, tijdens het doorvragen over
// een antwoordcontrole (todo #128). Blijkt in het gesprek dat de vraag of het
// antwoord van de kaart niet klopt, of vraagt de gebruiker zelf om een
// aanpassing ("zet ook de ik-vorm in de vraag"), dan geeft de AI naast zijn antwoord een
// verbeterde tekst. De AI schrijft zelf nergens in: de app toont het voorstel
// (oud tegen nieuw), en pas als de gebruiker het accepteert gaat de nieuwe
// tekst via de gewone kaartbewerking (PUT /cards/:id, met de gewone
// bewerkrechten) naar de server.
//
// De AI geeft altijd het object { propose, question, answer, reason } (een
// vast schema werkt bij elke driver); `propose: false` of niets veranderd =
// geen voorstel. Een leeg veld = dat deel blijft zoals het is.
import { plainCardText, repairCardText } from "../utils/cardText.js";

// Ruim binnen de grenzen van de kaartroutes (LIMITS.QUESTION_MAX /
// ANSWER_MAX in utils/validate.js); een voorstel hoort kort te zijn.
export const CARD_PROPOSAL_LIMITS = Object.freeze({
  TEXT_MAX: 4_000,
  REASON_MAX: 500,
});

export const cardProposalSchema = {
  type: "object",
  properties: {
    propose: { type: "boolean" },
    question: { type: "string" },
    answer: { type: "string" },
    reason: { type: "string" },
  },
  required: ["propose", "question", "answer", "reason"],
  additionalProperties: false,
};

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Hetzelfde als wat er al staat (met of zonder taaltags)?
function same(proposed, current) {
  const p = norm(proposed);
  return p === norm(current) || norm(plainCardText(proposed)) === norm(plainCardText(current));
}

// Het voorstel uit de uitvoer van de AI, of null als er geen (bruikbaar)
// voorstel is. `current`: de kaarttekst zoals de app hem stuurde (met
// taaltags). Geeft { question, answer, reason }; question/answer is null als
// dat deel ongewijzigd blijft. De tekst is gerepareerd (losse accolades
// ge-escaped), zodat de kaartroute hem accepteert.
export function parseCardProposal(raw, current) {
  if (!raw || typeof raw !== "object" || raw.propose !== true) return null;
  const pick = (value, now) => {
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (text === "" || text.length > CARD_PROPOSAL_LIMITS.TEXT_MAX) return null;
    if (same(text, now)) return null;
    return repairCardText(text);
  };
  const question = pick(raw.question, current.question);
  const answer = pick(raw.answer, current.expected);
  if (question === null && answer === null) return null;
  const reason = typeof raw.reason === "string"
    ? raw.reason.trim().slice(0, CARD_PROPOSAL_LIMITS.REASON_MAX) : "";
  return { question, answer, reason };
}
