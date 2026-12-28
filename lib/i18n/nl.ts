import type { Dictionary } from "./es";

// Typed against the Spanish dictionary: a missing key fails the build.
export const nl: Dictionary = {
  common: {
    continue: "Doorgaan",
    processing: "Bezig met verwerken...",
    updateOrder: "Bestelling bijwerken",
    header: "RUILEN EN RETOURNEREN",
  },
  lookup: {
    intro: "Vul de gegevens van je oorspronkelijke bestelling in om te beginnen.",
    policyLink: "Bekijk het retourbeleid",
    orderNumber: "Bestelnummer",
    orderPlaceholder: "Vul je bestelnummer in",
    email: "E-mail",
    emailPlaceholder: "Vul je e-mailadres in",
    submit: "Bestelling zoeken",
    consent: "Door verder te gaan, ga je akkoord met:",
    legal: { terms: "Algemene voorwaarden", privacy: "Privacybeleid", cookies: "Cookiebeleid" },
    errorTitle: "Er ging iets mis met je aanvraag",
    sessionExpired: "Zoek je bestelling opnieuw op om verder te gaan.",
    tooManyAttempts:
      "Te veel pogingen. Wacht een paar minuten en probeer het opnieuw.",
    invalidInput: "Vul een geldig bestelnummer in.",
    notFound: "Vul een geldige bestelling in.",
    mismatch: "Vul een geldig e-mailadres in.",
    contactSupport:
      "Mail ons op hello@shamelesscollective.com met je bestelnummer om artikelen uit deze bestelling te retourneren.",
    notYetShipped:
      "We zijn je bestelling aan het klaarmaken. Mail ons op hello@shamelesscollective.com als je iets wilt wijzigen.",
    outsideWindow:
      "Ruilen en retourneren kan alleen binnen 15 dagen na ontvangst van je bestelling, en die termijn is al verstreken.",
    failed:
      "We konden je bestelling niet opzoeken. Probeer het over een paar minuten opnieuw.",
  },
  first: {
    orderTitle: "Bestelling",
    selectPrompt: "Selecteer de artikelen die je wilt ruilen of retourneren:",
  },
  productLine: {
    selection: "Selectie",
    alreadyModified: "Dit artikel is al aangepast",
  },
  dialog: {
    actionTitle: "Wat wil je doen?",
    actionChange: "Ruilen",
    actionReturn: "Retourneren",
    reasonChange: "Reden voor het ruilen",
    reasonReturn: "Reden voor het retourneren",
    notes: "Opmerkingen",
    newSize: "Nieuwe maat",
    newProductHeading: "NIEUW ARTIKEL",
    selectProduct: "Artikel selecteren",
    selectProductPlaceholder: "Kies een artikel",
    confirm: "Selectie bevestigen",
    clear: "Selectie wissen",
  },
  reasons: {
    TOO_BIG: "Te groot",
    TOO_SMALL: "Te klein",
    UNCOMFORTABLE: "Zit niet lekker of doet pijn",
    DISLIKE: "Ik vind het niet mooi",
    BOUGHT_OPTIONS: "Ik heb meerdere opties gekocht om te passen",
    DAMAGED: "Het artikel is beschadigd",
    WRONG_ITEM: "Ik heb het verkeerde artikel ontvangen",
    LATE: "Het artikel kwam te laat aan",
    OTHER: "Andere reden",
    NOT_AS_SHOWN: "Het artikel ziet er anders uit dan afgebeeld",
  },
  second: {
    title: "Retourmethode",
    saveError:
      "We konden het adres niet opslaan. Controleer je gegevens en probeer het opnieuw.",
    subtitle: "Zo stuur je de geselecteerde artikelen terug",
    pickup: "Ophalen op je adres",
    pickupTitle: "Ophalen op je adres",
    pickupBody:
      "Bevestig je adres zodat we het ophalen kunnen regelen. De vervoerder haalt je pakket op dit adres op.",
    dropoff: "Afgeven bij een Correos-afgiftepunt",
    cost: "Kosten",
    dropoffTitle: "Afgeven bij een afgiftepunt",
    dropoffBody:
      "Bevestig je verzendadres zodat we het retourlabel kunnen maken. Je ontvangt het per e-mail en kunt daarmee je pakket afgeven bij een Correos-afgiftepunt.",
    dropoffLink: "Bekijk locaties",
    name: "Naam",
    address: "Straat en huisnummer",
    address2: "Appartement, toevoeging, enz. (optioneel)",
    zip: "Postcode",
    city: "Plaats",
    province: "Provincie",
    country: "Land",
    phone: "Telefoon",
    deliverElsewhere: "Mijn ruilartikel naar een ander adres sturen",
    deliverElsewhereHint:
      "Je pakket wordt nog steeds op het adres hierboven opgehaald. Alleen het ruilartikel wordt hierheen gestuurd, en de verzendkosten worden aangepast voor dat land.",
    deliveryCountry: "Land van bezorging",
    deliveryCountryPlaceholder: "Selecteer een land",
    deliveryIncomplete:
      "Vul alle bezorgvelden in, behalve de optionele.",
  },
  third: {
    title: "Kies je terugbetaling",
    storeCredit: "Winkeltegoed",
    storeCreditBadge: "+15% extra",
    storeCreditBody:
      "Zodra je retour is geaccepteerd, ontvang je een cadeaubon om opnieuw te shoppen in de webshop van Shameless Collective, met tot +15% extra bovenop je retourbedrag.",
    originalPayment: "Oorspronkelijke betaalmethode",
    originalPaymentBody:
      "Zodra je retour is geaccepteerd, krijg je je geld terug via de betaalmethode van je aankoop. Dit kan tot 15 dagen duren.",
    totalRefund: "Totale terugbetaling",
  },
  summary: {
    heading: "OVERZICHT VAN JE AANVRAAG",
    toReturn: "Te retourneren artikelen",
    newProducts: "Nieuwe artikelen",
    andLogistics: "& Verzending",
    shipping: "Verzending",
    returnShipping: "Retourzending",
    deliveryShipping: "Verzending van de nieuwe artikelen",
    bonus: "Bonus - Winkeltegoed",
    totalRefund: "Totale terugbetaling",
    totalToPay: "Totaal te betalen",
    provisional: "Voorlopig overzicht. Dit kan tijdens het proces nog veranderen",
  },
  last: {
    title: "Eindoverzicht",
    exchangeTitle: "Artikelen ruilen",
    exchangeBodyBold: "Zodra je je artikelen hebt teruggestuurd,",
    exchangeBodyRest: "ontvang je de nieuwe artikelen die je hebt gekozen.",
    creditTitle: "Winkeltegoed",
    creditBodyStart: "Je ontvangt per e-mail een code ter waarde van",
    creditBodyMid: "om opnieuw te shoppen bij Shameless Collective,",
    creditBodyEnd: "zodra je retour is geaccepteerd.",
    refundTitle: "Gewone terugbetaling",
    refundBodyStart: "Je ontvangt je terugbetaling van",
    refundBodyMid: "via de betaalmethode van je oorspronkelijke aankoop,",
    refundBodyEnd: "zodra je retour is geaccepteerd.",
    refundDelayStart:
      "Omdat we tijd nodig hebben om de artikelen te ontvangen, te controleren en de retour te verwerken,",
    refundDelayBold: "kan het tot 15 dagen duren",
    refundDelayEnd: "voordat je je geld ontvangt.",
  },
  tracking: {
    title: "Geef ons het trackingnummer door",
    intro:
      "Zodra je het pakket hebt verstuurd, laat ons weten met welke vervoerder, zodat het magazijn het verwacht.",
    carrier: "Vervoerder",
    number: "Trackingnummer",
    submit: "Versturen",
    permanent:
      "We kunnen dit later niet meer wijzigen, dus controleer het goed voordat je het verstuurt.",
    done: "Bedankt! Het magazijn weet nu dat je pakket onderweg is.",
    error: "We konden dit niet opslaan. Controleer je gegevens en probeer het opnieuw.",
    link: "Trackinglink",
    linkHelp:
      "Plak de trackinglink die je van de vervoerder hebt gekregen (in hun e-mail of op het verzendbewijs). Het magazijn heeft die nodig om je pakket te verwachten.",
    linkInvalid: "Dat lijkt geen link. Hij moet beginnen met https://",
    noLink:
      "Geen link? Mail ons op hello@shamelesscollective.com met je bestelnummer.",
    orderNumber:
      "Dat is je bestelnummer. We hebben het trackingnummer nodig dat je van de vervoerder hebt gekregen, op het verzendbewijs of in hun e-mail.",
    wrongFormat: "Dat nummer lijkt niet van deze vervoerder. Voorbeeld:",
    pending:
      "Bedankt! We hebben het opgeslagen. We controleren het nummer bij de vervoerder en laten het magazijn het weten; als er iets mis is, mailen we je.",
    notAtCarrier:
      "De vervoerder herkent dit nummer niet. Controleer of je het precies hebt overgenomen van het verzendbewijs of uit hun e-mail. Heb je het pakket net verstuurd? Probeer het dan over een paar uur opnieuw.",
    tooLong:
      "Dat is te lang voor een trackingnummer. Controleer of je alleen het nummer hebt gekopieerd.",
    invalidTracking: "Een trackingnummer bestaat alleen uit letters en cijfers (spaties, - . / mogen). Controleer of je alleen het nummer hebt gekopieerd.",
  },
  success: {
    title: "We hebben je aanvraag ontvangen!",
    body: "We hebben je aanvraag ontvangen en je een e-mail gestuurd met de volgende stappen.",
    carrierLabel: "Vervoerder",
    trackingLabel: "Trackingnummer",
    processing: "We verwerken je retour. Over een paar seconden zie je hier je label of ophaling; duurt het langer, dan sturen we het je per e-mail.",
    processingTimeout: "Het duurt iets langer. We sturen je label of ophaling per e-mail zodra het klaar is.",
    paymentPending: "We wachten op de bevestiging van je betaling. Zodra die binnen is, verwerken we je retour.",
    takingLonger: "Je retour duurt langer dan normaal. We mailen je zodra het klaar is.",
    labelPending: "We maken je label klaar. We sturen het je per e-mail zodra het klaar is.",
    needsAttention: "We moeten je retour even nakijken. We mailen je met de volgende stappen.",
    labelByEmail: "We hebben je het label per e-mail gestuurd.",
    collectionRequested: "We regelen de ophaling van je pakket met het magazijn. We mailen je de datum zodra die bevestigd is.",
    collectionArranging: "We hebben je retour omgezet naar ophaling aan huis en regelen die voor {date}. We mailen je zodra het magazijn de dag bevestigt. Stuur het pakket niet zelf op.",
    collectionBookedFor: "Je ophaling is bevestigd voor {date}. De koerier komt langs op je adres; je hoeft niets te printen.",
  },
  // Self-ship steps: shown on /success and in the SELF emails (plan 2026-12-16 M9).
  self: {
    stepsTitle: "Stappen om je retour af te ronden:",
    step1: "Verpak de artikelen in hun originele verpakking.",
    step2: "Schrijf je bestelnummer op de buitenkant van het pakket.",
    step3: "Stuur het naar het adres hieronder met de vervoerder die je kiest.",
    step4: "Kom terug naar het portaal en geef ons de vervoerder en het trackingnummer door.",
    addressTitle: "Verzendadres:",
  },
  error: {
    title: "Er is iets misgegaan",
    body: "We konden dit niet afronden. Probeer het opnieuw. Blijft het probleem bestaan? Mail ons op hello@shamelesscollective.com met je bestelnummer.",
    retry: "Opnieuw proberen",
  },
  action: {
    previousReturnPaid: "Je eerdere aanvraag was al betaald, dus die hebben we geregistreerd. Laad de pagina opnieuw om hem te zien.",
    notSaved: "Niet opgeslagen. Controleer je verbinding en probeer het opnieuw.",
    failed:
      "We konden dit niet afronden. Probeer het opnieuw. Blijft het probleem bestaan? Mail ons op hello@shamelesscollective.com met je bestelnummer.",
    orderMismatch:
      "Je hebt in een ander tabblad een andere bestelling geopend. Herlaad deze pagina om verder te gaan met de juiste bestelling.",
    notAdmin: "Je beheerderssessie is verlopen. Log opnieuw in.",
    invalidInput: "Controleer je gegevens en probeer het opnieuw.",
    nothingSelected:
      "Je hebt geen artikel gekozen. Ga terug en kies wat je wilt retourneren of ruilen.",
    submissionInProgress:
      "We zijn je aanvraag al aan het verwerken. Wacht een paar seconden voordat je het opnieuw probeert.",
    notEditable: "Dit artikel kan niet meer worden gewijzigd. Herlaad de pagina.",
    variantNotOffered: "Die maat is niet meer beschikbaar. Kies een andere.",
    replacementUnavailable:
      "We hebben die maat niet meer op voorraad om je te sturen. Kies een andere maat of een ander artikel, of retourneer het in plaats van het te ruilen.",
    stockUnreadable:
      "We konden de voorraad nu niet controleren. Probeer het over een paar minuten opnieuw.",
    outsideWindow:
      "Ruilen en retourneren kan alleen binnen 15 dagen na ontvangst van je bestelling, en die termijn is al verstreken.",
    noDeliveryDate:
      "Mail ons op hello@shamelesscollective.com met je bestelnummer om artikelen uit deze bestelling te retourneren.",
    selfBookingWithdrawn:
      "Zelf versturen is niet meer mogelijk. Herlaad de pagina om verder te gaan: wij regelen de verzending.",
    incomplete: "Vul alle verplichte adresvelden in.",
    invalidDelivery: "Controleer het bezorgadres voor de ruil.",
    unpriceable: "We kunnen het bedrag voor deze retour of ruil niet online berekenen. Mail ons op hello@shamelesscollective.com met je bestelnummer, dan regelen wij het.",
    factsUnreadable: "We konden de productgegevens nu niet controleren. Probeer het over een paar minuten opnieuw.",
    termsChanged: "Het bedrag of je keuze is veranderd sinds deze pagina werd geladen. Bekijk het bijgewerkte overzicht en bevestig opnieuw.",
  },
  valuation: {
    lineUnpriceable: "We kunnen het bedrag voor dit artikel niet online berekenen. Mail ons op hello@shamelesscollective.com met je bestelnummer.",
    lineReselect: "Dit ruilartikel is niet meer beschikbaar. Kies een ander.",
    amountUnavailable: "Geregistreerd bedrag niet beschikbaar",
    settledByOperator: "Afgehandeld door ons team",
  },
  cancel: {
    heading: "Je retour",
    trackingLabel: "Trackingnummer",
    carrierLabel: "Vervoerder",
    button: "Mijn retour annuleren",
    confirmQuestion: "Weet je zeker dat je wilt annuleren?",
    confirmDetail:
      "We betalen alles terug wat je hebt betaald. Het label dat we je hebben gestuurd, is dan niet meer geldig.",
    confirmYes: "Ja, annuleren",
    confirmNo: "Nee, behouden",
    cancelling: "Bezig met annuleren...",
    doneTitle: "We hebben je retour geannuleerd",
    doneBody:
      "We betalen het bedrag terug via de betaalmethode die je hebt gebruikt. Gebruik het label dat we je hebben gestuurd niet.",
    startNew: "Nieuwe aanvraag starten",
    blockedInTransit:
      "Je pakket is al onderweg naar ons, dus deze retour kan niet meer worden geannuleerd.",
    blockedSettled:
      "We hebben deze retour al verwerkt, dus hij kan niet worden geannuleerd. Mail ons als je hulp nodig hebt.",
    blockedUnreadable:
      "We kunnen de status van je pakket nu niet controleren. Probeer het over een paar minuten opnieuw.",
    failed:
      "We konden je retour niet annuleren. Mail ons op hello@shamelesscollective.com met je bestelnummer.",
    emailSubject: "Retour geannuleerd voor bestelling",
    emailBody:
      "We hebben je retour geannuleerd en betalen wat je hebt betaald terug via de oorspronkelijke betaalmethode.",
    emailLabelWarning:
      "BELANGRIJK: het verzendlabel dat we je hebben gestuurd, is niet meer geldig. Wil je later iets retourneren? Start dan een nieuwe aanvraag en we sturen je een nieuw label.",
  },
};
