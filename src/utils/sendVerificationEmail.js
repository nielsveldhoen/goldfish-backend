import { Resend } from "resend";

// Object-export zodat tests de verzendmethoden kunnen vervangen met
// mock.method() — ESM named exports zijn zelf niet te mocken op Node 18.
export const mailer = {
  async sendVerificationEmail(email, token) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const verifyUrl = `${process.env.APP_URL}/auth/verify-email?token=${token}`;

    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Bevestig je Goldfish-account",
      html: `
        <p>Welkom bij Goldfish!</p>
        <p>Klik op de onderstaande link om je e-mailadres te bevestigen:</p>
        <p><a href="${verifyUrl}">${verifyUrl}</a></p>
        <p>Deze link is 24 uur geldig.</p>
      `,
    });
  },

  // De reset-pagina is een browser-flow en leeft buiten het /v2-prefix
  // (geen X-Client-Build in een browser), zie src/routes/passwordReset.js.
  async sendPasswordResetEmail(email, token) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const resetUrl = `${process.env.APP_URL}/auth/reset-password?token=${token}`;

    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Stel je Goldfish-wachtwoord opnieuw in",
      html: `
        <p>Er is een wachtwoord-reset aangevraagd voor je Goldfish-account.</p>
        <p>Klik op de onderstaande link om een nieuw wachtwoord in te stellen:</p>
        <p><a href="${resetUrl}">${resetUrl}</a></p>
        <p>Deze link is 1 uur geldig. Heb je dit niet aangevraagd, dan kun
        je deze mail negeren — je wachtwoord blijft ongewijzigd.</p>
      `,
    });
  },

  // Na een geslaagde wachtwoordreset: de eigenaar hoort het altijd, ook als
  // een ander (met toegang tot de mailbox) de reset deed.
  async sendPasswordChangedEmail(email) {
    const resend = new Resend(process.env.RESEND_API_KEY);

    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Je Goldfish-wachtwoord is gewijzigd",
      html: `
        <p>Het wachtwoord van je Goldfish-account is zojuist gewijzigd, en je
        bent op alle apparaten uitgelogd.</p>
        <p>Was jij dit, dan hoef je niets te doen. Was jij dit niet, vraag dan
        meteen via "Wachtwoord vergeten" in de app een nieuw wachtwoord aan en
        wijzig ook het wachtwoord van je e-mailaccount.</p>
      `,
    });
  },

  // Gestuurd wanneer iemand zich registreert met een e-mailadres dat al een
  // account heeft. De API-response is dan identiek aan een geslaagde
  // registratie (anti-enumeration); deze mail vertelt de échte eigenaar wat
  // er aan de hand is en wijst naar de reset-flow.
  async sendAccountExistsEmail(email) {
    const resend = new Resend(process.env.RESEND_API_KEY);

    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Je hebt al een Goldfish-account",
      html: `
        <p>Er is zojuist geprobeerd een Goldfish-account aan te maken met dit
        e-mailadres, maar je hebt al een account.</p>
        <p>Was jij dit en ben je je wachtwoord vergeten? Gebruik dan
        "Wachtwoord vergeten" in de app om een nieuw wachtwoord in te
        stellen.</p>
        <p>Was jij dit niet, dan hoef je niets te doen.</p>
      `,
    });
  },

  // Bevestiging van een verwijderaanvraag (DELETE /v2/auth/me). Binnen de
  // bedenktijd kan de eigenaar terug door in te loggen en de verwijdering te
  // annuleren — dat vereist het wachtwoord, dus een gestolen sessie kan er
  // niet mee weglopen.
  async sendAccountDeletionEmail(email, effectiveAt) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const datum = new Date(effectiveAt).toLocaleDateString("nl-NL", {
      day: "numeric", month: "long", year: "numeric",
    });

    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Je Goldfish-account wordt verwijderd",
      html: `
        <p>Er is zojuist gevraagd dit Goldfish-account te verwijderen. Je bent
        op alle apparaten uitgelogd en het account wordt definitief gewist op
        <strong>${datum}</strong>.</p>
        <p>Was jij dit niet, of heb je spijt? Log vóór die datum opnieuw in
        met je wachtwoord en kies "Verwijdering annuleren" — dan blijft alles
        behouden.</p>
        <p>Decks die je met anderen deelt en die zij actief gebruiken, blijven
        na de verwijdering anoniem voor hen beschikbaar.</p>
      `,
    });
  },

  // Account verwijderd door een moderator (067). `message` is door een
  // moderator getypt: escapen. Antwoorden komen bij de klantenservice aan.
  async sendAccountRemovedEmail(email, { caseNumber, message, supportEmail }) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      replyTo: supportEmail,
      subject: `Je Goldfish-account is verwijderd (${caseNumber})`,
      html: `
        <p>Een moderator heeft je Goldfish-account verwijderd. Je kunt niet
        meer inloggen.</p>
        <p>Reden: ${escapeHtml(message)}</p>
        <p>Ben je het hier niet mee eens? Antwoord dan op deze mail, of mail
        vanaf dit adres naar <a href="mailto:${escapeHtml(supportEmail)}">${escapeHtml(supportEmail)}</a>.
        Vermeld het zaaknummer <strong>${escapeHtml(caseNumber)}</strong>. We kunnen het
        account tot 12 maanden na vandaag herstellen; daarna wordt het gewist.</p>
      `,
    });
  },

  // Bevestiging dat een herstelverzoek echt van de eigenaar komt.
  async sendConfirmRestoreEmail(email, { caseNumber, token, supportEmail }) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const url = `${process.env.APP_URL}/auth/confirm-restore?token=${token}`;
    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      replyTo: supportEmail,
      subject: `Bevestig je herstelverzoek (${caseNumber})`,
      html: `
        <p>We kregen een verzoek om je Goldfish-account te herstellen. Bevestig
        dat het van jou komt:</p>
        <p><a href="${url}">${url}</a></p>
        <p>Deze link is 7 dagen geldig. Heb je dit niet gevraagd, dan hoef je
        niets te doen.</p>
      `,
    });
  },

  // Naar de beheerder. Bewust zonder onderwerp van de zaak: mail is niet
  // versleuteld.
  async sendModerationUrgentEmail(email) {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: process.env.FROM_EMAIL,
      to: email,
      subject: "Goldfish: er ligt een dringende moderatiezaak",
      html: `
        <p>Een moderator heeft een deck dichtgezet dat alleen jij kunt
        afhandelen. Open Goldfish, Beheer, Moderatiezaken.</p>
      `,
    });
  },
};

const escapeHtml = (s) =>
  String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export const sendVerificationEmail = (email, token) =>
  mailer.sendVerificationEmail(email, token);
