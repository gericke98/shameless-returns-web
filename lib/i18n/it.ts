import type { Dictionary } from "./es";

// Typed against the Spanish dictionary: a missing key fails the build.
export const it: Dictionary = {
  common: {
    continue: "Continua",
    processing: "Elaborazione in corso...",
    updateOrder: "Aggiorna ordine",
    header: "CAMBI E RESI",
  },
  lookup: {
    intro: "Inserisci i dati del tuo ordine originale per iniziare.",
    policyLink: "Vedi la politica di reso",
    orderNumber: "Numero d'ordine",
    orderPlaceholder: "Inserisci il tuo numero d'ordine",
    email: "Email",
    emailPlaceholder: "Inserisci la tua email",
    submit: "Cerca ordine",
    consent: "Continuando, confermi di accettare:",
    legal: { terms: "Termini e condizioni", privacy: "Informativa sulla privacy", cookies: "Cookie policy" },
    errorTitle: "Si è verificato un errore nella tua richiesta",
    sessionExpired: "Cerca di nuovo il tuo ordine per continuare.",
    tooManyAttempts: "Troppi tentativi. Attendi qualche minuto e riprova.",
    invalidInput: "Inserisci un numero d'ordine valido.",
    notFound: "Inserisci un ordine valido.",
    mismatch: "Inserisci un'email valida.",
    contactSupport:
      "Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine per restituire i prodotti di questo ordine.",
    notYetShipped:
      "Stiamo preparando il tuo ordine. Scrivici a hello@shamelesscollective.com se hai bisogno di modificarlo.",
    outsideWindow:
      "Possiamo gestire cambi e resi solo entro 15 giorni dalla ricezione dell'ordine, e questo periodo è già terminato.",
    failed: "Non siamo riusciti a cercare il tuo ordine. Riprova tra qualche minuto.",
  },
  first: {
    orderTitle: "Ordine",
    selectPrompt: "Seleziona i prodotti che vuoi cambiare o restituire:",
  },
  productLine: {
    selection: "Selezione",
    alreadyModified: "Questo prodotto è già stato modificato",
  },
  dialog: {
    actionTitle: "Cosa vuoi fare?",
    actionChange: "Cambio",
    actionReturn: "Reso",
    reasonChange: "Motivo del cambio",
    reasonReturn: "Motivo del reso",
    notes: "Note",
    newSize: "Nuova taglia",
    newProductHeading: "NUOVO PRODOTTO",
    selectProduct: "Seleziona prodotto",
    selectProductPlaceholder: "Scegli un prodotto",
    confirm: "Conferma selezione",
    clear: "Annulla selezione",
  },
  reasons: {
    TOO_BIG: "È troppo grande",
    TOO_SMALL: "È troppo piccolo",
    UNCOMFORTABLE: "È scomodo o mi fa male",
    DISLIKE: "Non mi piace",
    BOUGHT_OPTIONS: "Ho comprato più opzioni per provarle",
    DAMAGED: "Il prodotto è danneggiato",
    WRONG_ITEM: "Ho ricevuto il prodotto sbagliato",
    LATE: "Il prodotto è arrivato troppo tardi",
    OTHER: "Altro motivo",
    NOT_AS_SHOWN: "Il prodotto non è come nelle immagini",
  },
  second: {
    title: "Metodo di reso",
    saveError:
      "Non siamo riusciti a salvare l'indirizzo. Controlla i dati e riprova.",
    subtitle: "Ecco come restituirai i prodotti selezionati",
    pickup: "Ritiro a domicilio",
    pickupTitle: "Ritiro a domicilio",
    pickupBody:
      "Conferma il tuo indirizzo così possiamo organizzare il ritiro. Il corriere passerà a ritirare il pacco a questo indirizzo.",
    dropoff: "Consegna in un punto Correos",
    cost: "Costo",
    dropoffTitle: "Consegna in un punto di ritiro",
    dropoffBody:
      "Conferma il tuo indirizzo di spedizione per generare l'etichetta di reso che riceverai via email e con cui potrai portare il pacco in un punto Correos.",
    dropoffLink: "Vedi elenco",
    name: "Nome",
    address: "Via e numero civico",
    address2: "Appartamento, interno, ecc. (facoltativo)",
    zip: "CAP",
    city: "Città",
    province: "Provincia",
    country: "Paese",
    phone: "Telefono",
    deliverElsewhere: "Invia il prodotto in cambio a un altro indirizzo",
    deliverElsewhereHint:
      "Il pacco verrà comunque ritirato all'indirizzo qui sopra. Solo il prodotto in cambio viene spedito qui, e il costo di spedizione si aggiorna per quel paese.",
    deliveryCountry: "Paese di consegna",
    deliveryCountryPlaceholder: "Seleziona un paese",
    deliveryIncomplete:
      "Compila tutti i campi di consegna, tranne quelli facoltativi.",
  },
  third: {
    title: "Scegli il tuo rimborso",
    storeCredit: "Credito nello shop",
    storeCreditBadge: "+15% extra",
    storeCreditBody:
      "Quando il tuo reso sarà accettato, riceverai un buono regalo da usare sullo shop online di Shameless Collective, con fino al +15% extra in regalo sul tuo reso.",
    originalPayment: "Metodo di pagamento originale",
    originalPaymentBody:
      "Quando il tuo reso sarà accettato, riceverai il rimborso sul metodo di pagamento usato per l'acquisto. Possono servire fino a 15 giorni.",
    totalRefund: "Rimborso totale",
  },
  summary: {
    heading: "RIEPILOGO DELLA TUA RICHIESTA",
    toReturn: "Prodotti da restituire",
    newProducts: "Nuovi prodotti",
    andLogistics: "& Spedizione",
    shipping: "Spedizione",
    returnShipping: "Spedizione del reso",
    deliveryShipping: "Spedizione dei nuovi prodotti",
    bonus: "Bonus - Credito nello shop",
    totalRefund: "Totale rimborso",
    totalToPay: "Totale da pagare",
    provisional: "Riepilogo provvisorio. Può cambiare nel corso della procedura",
  },
  last: {
    title: "Riepilogo finale",
    exchangeTitle: "Cambio prodotti",
    exchangeBodyBold: "Una volta restituiti i tuoi prodotti,",
    exchangeBodyRest: "riceverai quelli nuovi che hai selezionato.",
    creditTitle: "Credito nello shop",
    creditBodyStart: "Riceverai via email un codice del valore di",
    creditBodyMid: "da usare per un nuovo acquisto su Shameless Collective,",
    creditBodyEnd: "quando il tuo reso sarà accettato.",
    refundTitle: "Rimborso classico",
    refundBodyStart: "Riceverai il rimborso di",
    refundBodyMid: "sul metodo di pagamento usato per l'acquisto originale,",
    refundBodyEnd: "quando il tuo reso sarà accettato.",
    refundDelayStart:
      "Poiché ci serve tempo per ricevere i prodotti, controllarli ed elaborare il reso,",
    refundDelayBold: "possono passare fino a 15 giorni",
    refundDelayEnd: "prima che tu riceva il rimborso.",
  },
  tracking: {
    title: "Comunicaci il numero di tracking",
    intro:
      "Quando hai spedito il pacco, dicci con quale corriere così il magazzino può aspettarlo.",
    carrier: "Corriere",
    number: "Numero di tracking",
    submit: "Invia",
    permanent:
      "Non potremo modificarlo in seguito, quindi controllalo bene prima di inviarlo.",
    done: "Grazie! Il magazzino sa che il tuo pacco è in arrivo.",
    error: "Non siamo riusciti a salvarlo. Controlla i dati e riprova.",
    link: "Link di tracking",
    linkHelp:
      "Incolla il link di tracking che ti ha dato il corriere (nella sua email o sulla ricevuta). Il magazzino ne ha bisogno per aspettare il tuo pacco.",
    linkInvalid: "Non sembra un link. Deve iniziare con https://",
    noLink:
      "Non hai un link? Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine.",
    orderNumber:
      "Questo è il tuo numero d'ordine. Ci serve il numero di tracking che ti ha dato il corriere, sulla ricevuta o nella sua email.",
    wrongFormat: "Questo numero non sembra di questo corriere. Esempio:",
    pending:
      "Grazie! L'abbiamo salvato. Verificheremo il numero con il corriere e avviseremo il magazzino; se c'è qualche problema, ti scriveremo.",
    notAtCarrier:
      "Il corriere non riconosce questo numero. Controlla di averlo copiato correttamente dalla ricevuta o dalla sua email. Se hai appena spedito il pacco, riprova tra qualche ora.",
    tooLong:
      "È troppo lungo per un numero di tracking. Controlla di aver copiato solo il numero.",
    invalidTracking: "Un numero di tracciamento contiene solo lettere e numeri (spazi, - . / vanno bene). Controlla di aver copiato solo il numero.",
  },
  success: {
    title: "Abbiamo ricevuto la tua richiesta!",
    body: "Abbiamo ricevuto la tua richiesta e ti abbiamo inviato un'email con i prossimi passi.",
    carrierLabel: "Corriere",
    trackingLabel: "Numero di tracking",
    processing: "Stiamo elaborando il tuo reso. Tra pochi secondi vedrai qui la tua etichetta o il ritiro; se ci vuole di più, te lo invieremo via email.",
    processingTimeout: "Ci sta mettendo un po' di più. Ti invieremo l'etichetta o il ritiro via email non appena sarà pronto.",
    paymentPending: "Stiamo aspettando la conferma del tuo pagamento. Appena arriva, elaboreremo il tuo reso.",
    takingLonger: "Il tuo reso sta richiedendo più tempo del solito. Ti scriveremo via email non appena sarà pronto.",
    labelPending: "Stiamo preparando la tua etichetta. Te la invieremo via email non appena sarà pronta.",
    needsAttention: "Dobbiamo controllare il tuo reso. Ti scriveremo via email con i prossimi passi.",
    labelByEmail: "Ti abbiamo inviato l'etichetta via email.",
    collectionRequested: "Stiamo organizzando il ritiro del tuo pacco con il magazzino. Ti scriveremo la data non appena ce la confermano.",
    collectionArranging: "Abbiamo cambiato il tuo reso in ritiro a domicilio e lo stiamo organizzando per {date}. Ti scriveremo appena il magazzino conferma il giorno. Non spedire il pacco per conto tuo.",
    collectionBookedFor: "Il tuo ritiro è confermato per {date}. Il corriere passerà al tuo indirizzo; non devi stampare nulla.",
  },
  // Self-ship steps: shown on /success and in the SELF emails (plan 2026-12-16 M9).
  self: {
    stepsTitle: "Passaggi per completare il tuo reso:",
    step1: "Imballa gli articoli nella loro confezione originale.",
    step2: "Scrivi il tuo numero d'ordine all'esterno del pacco.",
    step3: "Spediscilo all'indirizzo qui sotto con il corriere che preferisci.",
    step4: "Torna al portale e indicaci il corriere e il numero di tracciamento.",
    addressTitle: "Indirizzo di spedizione:",
  },
  error: {
    title: "Qualcosa è andato storto",
    body: "Non siamo riusciti a completare l'operazione. Riprova. Se il problema continua, scrivici a hello@shamelesscollective.com con il tuo numero d'ordine.",
    retry: "Riprova",
  },
  action: {
    previousReturnPaid: "La tua richiesta precedente era già pagata, quindi abbiamo registrato quella. Ricarica la pagina per vederla.",
    notSaved: "Non salvato. Controlla la connessione e riprova.",
    failed:
      "Non siamo riusciti a completare l'operazione. Riprova. Se il problema continua, scrivici a hello@shamelesscollective.com con il tuo numero d'ordine.",
    orderMismatch:
      "Hai aperto un altro ordine in un'altra scheda. Ricarica questa pagina per continuare con l'ordine corretto.",
    notAdmin: "La tua sessione di amministratore è scaduta. Accedi di nuovo.",
    invalidInput: "Controlla i dati e riprova.",
    nothingSelected:
      "Non hai scelto nessun prodotto. Torna indietro e scegli cosa vuoi restituire o cambiare.",
    submissionInProgress:
      "Stiamo già elaborando la tua richiesta. Attendi qualche secondo prima di riprovare.",
    notEditable: "Questo prodotto non può più essere modificato. Ricarica la pagina.",
    variantNotOffered: "Questa taglia non è più disponibile. Scegline un'altra.",
    replacementUnavailable:
      "Non abbiamo più disponibilità di questa taglia da inviarti. Scegli un'altra taglia o un altro prodotto, oppure restituiscilo invece di cambiarlo.",
    stockUnreadable:
      "Non siamo riusciti a verificare la disponibilità in questo momento. Riprova tra qualche minuto.",
    outsideWindow:
      "Possiamo gestire cambi e resi solo entro 15 giorni dalla ricezione dell'ordine, e questo periodo è già terminato.",
    noDeliveryDate:
      "Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine per restituire i prodotti di questo ordine.",
    selfBookingWithdrawn:
      "Non è più possibile spedirlo da te. Ricarica la pagina per continuare: ci occupiamo noi della spedizione.",
    incomplete: "Compila tutti i campi obbligatori dell'indirizzo.",
    invalidDelivery: "Controlla l'indirizzo di consegna del cambio.",
    unpriceable: "Non possiamo calcolare l'importo di questo reso o cambio online. Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine e ce ne occupiamo noi.",
    factsUnreadable: "Non siamo riusciti a controllare i dati dei prodotti in questo momento. Riprova tra qualche minuto.",
    termsChanged: "L'importo o la tua selezione sono cambiati da quando hai aperto questa pagina. Controlla il riepilogo aggiornato e conferma di nuovo.",
  },
  valuation: {
    lineUnpriceable: "Non possiamo calcolare l'importo di questo articolo online. Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine.",
    lineReselect: "Questo articolo di cambio non è più disponibile. Scegline un altro.",
    amountUnavailable: "Importo registrato non disponibile",
    settledByOperator: "Gestito dal nostro team",
  },
  cancel: {
    heading: "Il tuo reso",
    trackingLabel: "Numero di tracking",
    carrierLabel: "Corriere",
    button: "Annulla il mio reso",
    confirmQuestion: "Sei sicuro di voler annullare?",
    confirmDetail:
      "Ti rimborseremo tutto ciò che hai pagato. L'etichetta che ti abbiamo inviato non sarà più valida.",
    confirmYes: "Sì, annulla",
    confirmNo: "No, mantienilo",
    cancelling: "Annullamento in corso...",
    doneTitle: "Abbiamo annullato il tuo reso",
    doneBody:
      "Ti rimborseremo l'importo sul metodo di pagamento che hai usato. Non usare l'etichetta che ti abbiamo inviato.",
    startNew: "Inizia una nuova richiesta",
    blockedInTransit:
      "Il tuo pacco è già in viaggio verso di noi, quindi questo reso non può più essere annullato.",
    blockedSettled:
      "Abbiamo già elaborato questo reso, quindi non può essere annullato. Scrivici se hai bisogno di aiuto.",
    blockedUnreadable:
      "Al momento non riusciamo a verificare lo stato del tuo pacco. Riprova tra qualche minuto.",
    failed:
      "Non siamo riusciti ad annullare il tuo reso. Scrivici a hello@shamelesscollective.com con il tuo numero d'ordine.",
    emailSubject: "Abbiamo annullato il reso del tuo ordine",
    emailBody:
      "Abbiamo annullato il tuo reso e ti rimborseremo quanto pagato sul metodo di pagamento originale.",
    emailLabelWarning:
      "IMPORTANTE: l'etichetta di spedizione che ti abbiamo inviato non è più valida. Se vuoi restituire qualcosa più avanti, inizia una nuova richiesta e ti invieremo una nuova etichetta.",
  },
};
