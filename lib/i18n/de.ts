import type { Dictionary } from "./es";

// Typed against the Spanish dictionary: a missing key fails the build.
export const de: Dictionary = {
  common: {
    continue: "Weiter",
    processing: "Wird bearbeitet...",
    updateOrder: "Bestellung aktualisieren",
    header: "RÜCKGABE & UMTAUSCH",
  },
  lookup: {
    intro: "Gib die Daten deiner ursprünglichen Bestellung ein, um zu starten.",
    policyLink: "Rückgaberichtlinie ansehen",
    orderNumber: "Bestellnummer",
    orderPlaceholder: "Gib deine Bestellnummer ein",
    email: "E-Mail",
    emailPlaceholder: "Gib deine E-Mail-Adresse ein",
    submit: "Bestellung suchen",
    consent: "Indem du fortfährst, akzeptierst du Folgendes:",
    legal: { terms: "AGB", privacy: "Datenschutzerklärung", cookies: "Cookie-Richtlinie" },
    errorTitle: "Bei deiner Anfrage ist ein Fehler aufgetreten",
    sessionExpired: "Bitte suche deine Bestellung erneut, um fortzufahren.",
    tooManyAttempts:
      "Zu viele Versuche. Bitte warte ein paar Minuten und versuch es dann noch einmal.",
    invalidInput: "Bitte gib eine gültige Bestellnummer ein.",
    notFound: "Bitte gib eine gültige Bestellung ein.",
    mismatch: "Bitte gib eine gültige E-Mail-Adresse ein.",
    contactSupport:
      "Bitte schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer, um Artikel aus dieser Bestellung zurückzusenden.",
    notYetShipped:
      "Wir bereiten deine Bestellung gerade vor. Schreib uns an hello@shamelesscollective.com, wenn du etwas ändern möchtest.",
    outsideWindow:
      "Rückgaben und Umtausch sind nur innerhalb von 15 Tagen nach Erhalt der Bestellung möglich, und diese Frist ist bereits abgelaufen.",
    failed:
      "Wir konnten deine Bestellung nicht finden. Bitte versuch es in ein paar Minuten noch einmal.",
  },
  first: {
    orderTitle: "Bestellung",
    selectPrompt: "Wähle die Artikel aus, die du zurücksenden oder umtauschen möchtest:",
  },
  productLine: {
    selection: "Auswahl",
    alreadyModified: "Dieser Artikel wurde bereits geändert",
  },
  dialog: {
    actionTitle: "Was möchtest du tun?",
    actionChange: "Umtausch",
    actionReturn: "Rücksendung",
    reasonChange: "Grund für den Umtausch",
    reasonReturn: "Grund für die Rücksendung",
    notes: "Anmerkungen",
    newSize: "Neue Größe",
    newProductHeading: "NEUER ARTIKEL",
    selectProduct: "Artikel auswählen",
    selectProductPlaceholder: "Wähle einen Artikel",
    confirm: "Auswahl bestätigen",
    clear: "Auswahl aufheben",
  },
  reasons: {
    TOO_BIG: "Zu groß",
    TOO_SMALL: "Zu klein",
    UNCOMFORTABLE: "Unbequem oder drückt",
    DISLIKE: "Gefällt mir nicht",
    BOUGHT_OPTIONS: "Ich habe mehrere Varianten zum Anprobieren bestellt",
    DAMAGED: "Der Artikel ist beschädigt",
    WRONG_ITEM: "Ich habe den falschen Artikel erhalten",
    LATE: "Der Artikel kam zu spät an",
    OTHER: "Anderer Grund",
    NOT_AS_SHOWN: "Der Artikel sieht anders aus als abgebildet",
  },
  second: {
    title: "Rücksendeart",
    saveError:
      "Wir konnten die Adresse nicht speichern. Prüfe deine Angaben und versuch es noch einmal.",
    subtitle: "So sendest du die ausgewählten Artikel zurück",
    pickup: "Abholung bei dir zu Hause",
    pickupTitle: "Abholung bei dir zu Hause",
    pickupBody:
      "Bestätige deine Adresse, damit wir die Abholung organisieren können. Der Versanddienstleister holt dein Paket dort ab.",
    dropoff: "Abgabe an einer Correos-Annahmestelle",
    cost: "Kosten",
    dropoffTitle: "Abgabe an einer Annahmestelle",
    dropoffBody:
      "Bestätige deine Lieferadresse, damit wir das Rücksendeetikett erstellen können. Du erhältst es per E-Mail und kannst damit dein Paket an einer Correos-Annahmestelle abgeben.",
    dropoffLink: "Standorte ansehen",
    name: "Name",
    address: "Straße und Hausnummer",
    address2: "Wohnung, Etage usw. (optional)",
    zip: "Postleitzahl",
    city: "Stadt",
    province: "Region",
    country: "Land",
    phone: "Telefon",
    deliverElsewhere: "Meinen Umtauschartikel an eine andere Adresse senden",
    deliverElsewhereHint:
      "Dein Paket wird weiterhin an der Adresse oben abgeholt. Nur der Umtauschartikel wird hierher geschickt, und die Versandkosten werden für dieses Land angepasst.",
    deliveryCountry: "Lieferland",
    deliveryCountryPlaceholder: "Wähle ein Land",
    deliveryIncomplete:
      "Bitte füll alle Lieferfelder aus, außer den optionalen.",
  },
  third: {
    title: "Wähle deine Erstattung",
    storeCredit: "Shop-Guthaben",
    storeCreditBadge: "+15% extra",
    storeCreditBody:
      "Sobald deine Rücksendung akzeptiert ist, erhältst du einen Geschenkgutschein für den Online-Shop von Shameless Collective, mit bis zu +15% extra auf deine Erstattung.",
    originalPayment: "Ursprüngliche Zahlungsmethode",
    originalPaymentBody:
      "Sobald deine Rücksendung akzeptiert ist, erhältst du dein Geld über die Zahlungsmethode deines Kaufs zurück. Das kann bis zu 15 Tage dauern.",
    totalRefund: "Gesamterstattung",
  },
  summary: {
    heading: "ÜBERSICHT DEINER ANFRAGE",
    toReturn: "Artikel zur Rücksendung",
    newProducts: "Neue Artikel",
    andLogistics: "& Versand",
    shipping: "Versand",
    returnShipping: "Rückversand",
    deliveryShipping: "Versand der neuen Artikel",
    bonus: "Bonus - Shop-Guthaben",
    totalRefund: "Gesamterstattung",
    totalToPay: "Zu zahlen",
    provisional: "Vorläufige Übersicht. Sie kann sich im Laufe des Prozesses ändern",
  },
  last: {
    title: "Abschließende Übersicht",
    exchangeTitle: "Umtausch",
    exchangeBodyBold: "Sobald du deine Artikel zurückgeschickt hast,",
    exchangeBodyRest: "erhältst du die neuen Artikel, die du ausgewählt hast.",
    creditTitle: "Shop-Guthaben",
    creditBodyStart: "Du erhältst per E-Mail einen Code im Wert von",
    creditBodyMid: "für deinen nächsten Einkauf bei Shameless Collective,",
    creditBodyEnd: "sobald deine Rücksendung akzeptiert ist.",
    refundTitle: "Klassische Erstattung",
    refundBodyStart: "Du erhältst deine Erstattung von",
    refundBodyMid: "über die Zahlungsmethode deines ursprünglichen Kaufs,",
    refundBodyEnd: "sobald deine Rücksendung akzeptiert ist.",
    refundDelayStart:
      "Da wir Zeit brauchen, um die Artikel zu erhalten, zu prüfen und die Rücksendung zu bearbeiten,",
    refundDelayBold: "kann es bis zu 15 Tage dauern,",
    refundDelayEnd: "bis du dein Geld erhältst.",
  },
  tracking: {
    title: "Teil uns die Sendungsnummer mit",
    intro:
      "Sobald du das Paket verschickt hast, sag uns, mit welchem Versanddienstleister, damit das Lager es erwartet.",
    carrier: "Versanddienstleister",
    number: "Sendungsnummer",
    submit: "Senden",
    permanent:
      "Wir können das später nicht mehr ändern, also prüf es bitte genau, bevor du es sendest.",
    done: "Danke! Das Lager weiß jetzt, dass dein Paket unterwegs ist.",
    error: "Wir konnten das nicht speichern. Prüfe deine Angaben und versuch es noch einmal.",
    link: "Tracking-Link",
    linkHelp:
      "Füge den Tracking-Link ein, den du vom Versanddienstleister bekommen hast (in der E-Mail oder auf dem Beleg). Das Lager braucht ihn, um dein Paket zu erwarten.",
    linkInvalid: "Das sieht nicht wie ein Link aus. Er muss mit https:// beginnen",
    noLink:
      "Kein Link? Schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer.",
    orderNumber:
      "Das ist deine Bestellnummer. Wir brauchen die Sendungsnummer vom Versanddienstleister, auf dem Beleg oder in seiner E-Mail.",
    wrongFormat: "Diese Nummer passt nicht zu diesem Versanddienstleister. Beispiel:",
    pending:
      "Danke! Wir haben sie gespeichert. Wir prüfen die Nummer beim Versanddienstleister und informieren das Lager; falls etwas nicht stimmt, schreiben wir dir.",
    notAtCarrier:
      "Der Versanddienstleister kennt diese Nummer nicht. Prüfe, ob du sie genau vom Beleg oder aus der E-Mail kopiert hast. Wenn du das Paket gerade erst verschickt hast, versuch es in ein paar Stunden noch einmal.",
    tooLong:
      "Das ist zu lang für eine Sendungsnummer. Prüfe, ob du nur die Nummer kopiert hast.",
    invalidTracking: "Eine Sendungsnummer besteht nur aus Buchstaben und Ziffern (Leerzeichen, - . / sind erlaubt). Prüfe, ob du nur die Nummer kopiert hast.",
  },
  success: {
    title: "Wir haben deine Anfrage erhalten!",
    body: "Wir haben deine Anfrage erhalten und dir eine E-Mail mit den nächsten Schritten geschickt.",
    carrierLabel: "Versanddienstleister",
    trackingLabel: "Sendungsnummer",
    processing: "Wir bearbeiten deine Rücksendung. In ein paar Sekunden siehst du hier dein Etikett oder deine Abholung; dauert es länger, schicken wir es dir per E-Mail.",
    processingTimeout: "Das dauert etwas länger. Wir schicken dir dein Etikett oder deine Abholung per E-Mail, sobald alles bereit ist.",
    paymentPending: "Wir warten auf die Bestätigung deiner Zahlung. Sobald sie da ist, bearbeiten wir deine Rücksendung.",
    takingLonger: "Deine Rücksendung dauert länger als üblich. Wir schreiben dir per E-Mail, sobald sie bereit ist.",
    labelPending: "Wir bereiten dein Etikett vor. Wir schicken es dir per E-Mail, sobald es fertig ist.",
    needsAttention: "Wir müssen uns deine Rücksendung genauer ansehen. Wir schreiben dir per E-Mail, wie es weitergeht.",
    labelByEmail: "Wir haben dir das Etikett per E-Mail geschickt.",
    collectionRequested: "Wir organisieren die Abholung deines Pakets mit dem Lager. Wir schreiben dir das Datum, sobald es bestätigt ist.",
    collectionArranging: "Wir haben deine Rücksendung auf Abholung bei dir zu Hause umgestellt und organisieren sie für {date}. Wir schreiben dir, sobald das Lager den Tag bestätigt. Schick das Paket bitte nicht selbst.",
    collectionBookedFor: "Deine Abholung ist für {date} bestätigt. Der Kurier kommt zu deiner Adresse; du musst nichts ausdrucken.",
  },
  // Self-ship steps: shown on /success and in the SELF emails (plan 2026-12-16 M9).
  self: {
    stepsTitle: "So schließt du deine Rücksendung ab:",
    step1: "Verpacke die Artikel in ihrer Originalverpackung.",
    step2: "Schreib deine Bestellnummer außen auf das Paket.",
    step3: "Schick es mit dem Versanddienst deiner Wahl an die Adresse unten.",
    step4: "Komm zurück ins Portal und gib uns den Versanddienst und die Sendungsnummer an.",
    addressTitle: "Versandadresse:",
  },
  error: {
    title: "Etwas ist schiefgelaufen",
    body: "Wir konnten den Vorgang nicht abschließen. Bitte versuch es noch einmal. Wenn das Problem weiterhin besteht, schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer.",
    retry: "Erneut versuchen",
  },
  action: {
    previousReturnPaid: "Deine vorherige Anfrage war bereits bezahlt, deshalb haben wir diese registriert. Lade die Seite neu, um sie zu sehen.",
    notSaved: "Nicht gespeichert. Prüfe deine Verbindung und versuch es noch einmal.",
    failed:
      "Wir konnten den Vorgang nicht abschließen. Bitte versuch es noch einmal. Wenn das Problem weiterhin besteht, schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer.",
    orderMismatch:
      "Du hast in einem anderen Tab eine andere Bestellung geöffnet. Lade diese Seite neu, um mit der richtigen Bestellung weiterzumachen.",
    notAdmin: "Deine Admin-Sitzung ist abgelaufen. Bitte melde dich erneut an.",
    invalidInput: "Bitte prüfe deine Angaben und versuch es noch einmal.",
    nothingSelected:
      "Du hast keinen Artikel ausgewählt. Geh zurück und wähle aus, was du zurücksenden oder umtauschen möchtest.",
    submissionInProgress:
      "Wir bearbeiten deine Anfrage bereits. Warte ein paar Sekunden, bevor du es noch einmal versuchst.",
    notEditable: "Dieser Artikel kann nicht mehr geändert werden. Bitte lade die Seite neu.",
    variantNotOffered: "Diese Größe ist nicht mehr verfügbar. Bitte wähle eine andere.",
    replacementUnavailable:
      "Diese Größe haben wir nicht mehr auf Lager. Wähle eine andere Größe oder einen anderen Artikel, oder sende ihn zurück, statt ihn umzutauschen.",
    stockUnreadable:
      "Wir konnten den Lagerbestand gerade nicht prüfen. Bitte versuch es in ein paar Minuten noch einmal.",
    outsideWindow:
      "Rückgaben und Umtausch sind nur innerhalb von 15 Tagen nach Erhalt der Bestellung möglich, und diese Frist ist bereits abgelaufen.",
    noDeliveryDate:
      "Bitte schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer, um Artikel aus dieser Bestellung zurückzusenden.",
    selfBookingWithdrawn:
      "Selbst versenden ist nicht mehr möglich. Lade die Seite neu, um fortzufahren: Wir kümmern uns um den Versand.",
    incomplete: "Bitte füll alle Pflichtfelder der Adresse aus.",
    invalidDelivery: "Bitte prüfe die Lieferadresse für den Umtausch.",
    unpriceable: "Wir können den Betrag für diese Rücksendung oder diesen Umtausch online nicht berechnen. Schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer, wir kümmern uns darum.",
    factsUnreadable: "Wir konnten die Produktdaten gerade nicht abrufen. Bitte versuche es in ein paar Minuten erneut.",
    termsChanged: "Der Betrag oder deine Auswahl hat sich geändert, seit diese Seite geladen wurde. Bitte prüfe die aktualisierte Übersicht und bestätige erneut.",
  },
  valuation: {
    lineUnpriceable: "Wir können den Betrag für diesen Artikel online nicht berechnen. Schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer.",
    lineReselect: "Dieser Umtauschartikel ist nicht mehr verfügbar. Bitte wähle einen anderen.",
    amountUnavailable: "Erfasster Betrag nicht verfügbar",
    settledByOperator: "Von unserem Team bearbeitet",
  },
  cancel: {
    heading: "Deine Rücksendung",
    trackingLabel: "Sendungsnummer",
    carrierLabel: "Versanddienstleister",
    button: "Rücksendung stornieren",
    confirmQuestion: "Möchtest du wirklich stornieren?",
    confirmDetail:
      "Wir erstatten dir alles, was du bezahlt hast. Das Etikett, das wir dir geschickt haben, ist dann nicht mehr gültig.",
    confirmYes: "Ja, stornieren",
    confirmNo: "Nein, behalten",
    cancelling: "Wird storniert...",
    doneTitle: "Wir haben deine Rücksendung storniert",
    doneBody:
      "Wir erstatten den Betrag über die Zahlungsmethode, die du verwendet hast. Bitte verwende das Etikett, das wir dir geschickt haben, nicht.",
    startNew: "Neue Anfrage starten",
    blockedInTransit:
      "Dein Paket ist bereits auf dem Weg zu uns, daher kann diese Rücksendung nicht mehr storniert werden.",
    blockedSettled:
      "Wir haben diese Rücksendung bereits bearbeitet, daher kann sie nicht storniert werden. Schreib uns, wenn du Hilfe brauchst.",
    blockedUnreadable:
      "Wir können den Status deines Pakets gerade nicht prüfen. Bitte versuch es in ein paar Minuten noch einmal.",
    failed:
      "Wir konnten deine Rücksendung nicht stornieren. Bitte schreib uns an hello@shamelesscollective.com mit deiner Bestellnummer.",
    emailSubject: "Rücksendung storniert – Bestellung",
    emailBody:
      "Wir haben deine Rücksendung storniert und erstatten dir den bezahlten Betrag über die ursprüngliche Zahlungsmethode.",
    emailLabelWarning:
      "WICHTIG: Das Versandetikett, das wir dir geschickt haben, ist nicht mehr gültig. Wenn du später etwas zurücksenden möchtest, starte eine neue Anfrage und wir schicken dir ein neues Etikett.",
  },
};
