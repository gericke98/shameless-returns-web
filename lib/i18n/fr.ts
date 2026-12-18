import type { Dictionary } from "./es";

// Typed against the Spanish dictionary: a missing key fails the build.
export const fr: Dictionary = {
  common: {
    continue: "Continuer",
    processing: "Traitement en cours...",
    updateOrder: "Mettre à jour la commande",
    header: "ÉCHANGES ET RETOURS",
  },
  lookup: {
    intro: "Saisissez les informations de votre commande d'origine pour commencer.",
    policyLink: "Voir la politique de retour",
    orderNumber: "Numéro de commande",
    orderPlaceholder: "Saisissez votre numéro de commande",
    email: "E-mail",
    emailPlaceholder: "Saisissez votre e-mail",
    submit: "Rechercher la commande",
    consent: "En continuant, vous confirmez accepter :",
    legal: { terms: "Conditions générales", privacy: "Politique de confidentialité", cookies: "Politique relative aux cookies" },
    errorTitle: "Une erreur s'est produite lors de votre demande",
    sessionExpired: "Recherchez à nouveau votre commande pour continuer.",
    tooManyAttempts:
      "Trop de tentatives. Patientez quelques minutes, puis réessayez.",
    invalidInput: "Saisissez un numéro de commande valide.",
    notFound: "Saisissez une commande valide.",
    mismatch: "Saisissez une adresse e-mail valide.",
    contactSupport:
      "Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande pour retourner des articles de cette commande.",
    notYetShipped:
      "Nous préparons votre commande. Écrivez-nous à hello@shamelesscollective.com si vous souhaitez la modifier.",
    outsideWindow:
      "Les échanges et retours ne sont possibles que dans les 15 jours suivant la réception de la commande, et ce délai est dépassé.",
    failed:
      "Nous n'avons pas pu rechercher votre commande. Réessayez dans quelques minutes.",
  },
  first: {
    orderTitle: "Commande",
    selectPrompt: "Sélectionnez les articles que vous souhaitez échanger ou retourner :",
  },
  productLine: {
    selection: "Sélection",
    alreadyModified: "Cet article a déjà été modifié",
  },
  dialog: {
    actionTitle: "Que souhaitez-vous faire ?",
    actionChange: "Échange",
    actionReturn: "Retour",
    reasonChange: "Motif de l'échange",
    reasonReturn: "Motif du retour",
    notes: "Remarques",
    newSize: "Nouvelle taille",
    newProductHeading: "NOUVEL ARTICLE",
    selectProduct: "Sélectionner un article",
    selectProductPlaceholder: "Choisissez un article",
    confirm: "Confirmer la sélection",
    clear: "Annuler la sélection",
  },
  reasons: {
    TOO_BIG: "Trop grand",
    TOO_SMALL: "Trop petit",
    UNCOMFORTABLE: "Inconfortable ou me fait mal",
    DISLIKE: "Il ne me plaît pas",
    BOUGHT_OPTIONS: "J'ai acheté plusieurs options pour essayer",
    DAMAGED: "L'article est endommagé",
    WRONG_ITEM: "J'ai reçu le mauvais article",
    LATE: "L'article est arrivé trop tard",
    OTHER: "Autre motif",
    NOT_AS_SHOWN: "L'article ne correspond pas aux photos",
  },
  second: {
    title: "Mode de retour",
    saveError:
      "Nous n'avons pas pu enregistrer l'adresse. Vérifiez les informations et réessayez.",
    subtitle: "Voici comment retourner les articles sélectionnés",
    pickup: "Enlèvement à domicile",
    pickupTitle: "Enlèvement à domicile",
    pickupBody:
      "Confirmez votre adresse pour que nous puissions organiser l'enlèvement. Le transporteur viendra récupérer votre colis à cette adresse.",
    dropoff: "Dépôt dans un point Correos",
    cost: "Coût",
    dropoffTitle: "Dépôt dans un point relais",
    dropoffBody:
      "Confirmez votre adresse de livraison pour que nous puissions générer l'étiquette de retour, que vous recevrez par e-mail et qui vous permettra de déposer votre colis dans un point Correos.",
    dropoffLink: "Voir la liste",
    name: "Nom",
    address: "Rue et numéro",
    address2: "Appartement, bâtiment, etc. (facultatif)",
    zip: "Code postal",
    city: "Ville",
    province: "Région",
    country: "Pays",
    phone: "Téléphone",
    deliverElsewhere: "Envoyer mon article d'échange à une autre adresse",
    deliverElsewhereHint:
      "Votre colis sera toujours récupéré à l'adresse ci-dessus. Seul l'article d'échange est envoyé ici, et les frais de livraison sont mis à jour pour ce pays.",
    deliveryCountry: "Pays de livraison",
    deliveryCountryPlaceholder: "Sélectionnez un pays",
    deliveryIncomplete:
      "Veuillez remplir tous les champs de livraison, sauf ceux qui sont facultatifs.",
  },
  third: {
    title: "Choisissez votre remboursement",
    storeCredit: "Avoir",
    storeCreditBadge: "+15% extra",
    storeCreditBody:
      "Une fois votre retour accepté, recevez une carte cadeau à utiliser sur la boutique en ligne Shameless Collective, avec jusqu'à +15% offerts en plus de votre remboursement.",
    originalPayment: "Moyen de paiement d'origine",
    originalPaymentBody:
      "Une fois votre retour accepté, recevez votre argent sur le moyen de paiement utilisé lors de votre achat. Cela peut prendre jusqu'à 15 jours.",
    totalRefund: "Remboursement total",
  },
  summary: {
    heading: "DÉTAIL DE VOTRE DEMANDE",
    toReturn: "Articles à retourner",
    newProducts: "Nouveaux articles",
    andLogistics: "& Livraison",
    shipping: "Livraison",
    returnShipping: "Frais de retour",
    deliveryShipping: "Livraison des nouveaux articles",
    bonus: "Bonus - Avoir",
    totalRefund: "Total remboursé",
    totalToPay: "Total à payer",
    provisional: "Récapitulatif provisoire. Il peut changer au cours de la procédure",
  },
  last: {
    title: "Récapitulatif final",
    exchangeTitle: "Échange d'articles",
    exchangeBodyBold: "Dès que vous aurez retourné vos articles,",
    exchangeBodyRest: "vous recevrez les nouveaux articles sélectionnés.",
    creditTitle: "Avoir",
    creditBodyStart: "Vous recevrez par e-mail un code d'une valeur de",
    creditBodyMid: "à utiliser sur Shameless Collective,",
    creditBodyEnd: "une fois votre retour accepté.",
    refundTitle: "Remboursement classique",
    refundBodyStart: "Vous recevrez votre remboursement de",
    refundBodyMid: "sur le moyen de paiement utilisé lors de votre achat initial,",
    refundBodyEnd: "une fois votre retour accepté.",
    refundDelayStart:
      "Comme il nous faut du temps pour recevoir les articles, les vérifier et traiter le retour,",
    refundDelayBold: "il peut s'écouler jusqu'à 15 jours",
    refundDelayEnd: "avant que vous receviez votre argent.",
  },
  tracking: {
    title: "Communiquez-nous le numéro de suivi",
    intro:
      "Une fois votre colis envoyé, indiquez-nous le transporteur utilisé pour que l'entrepôt puisse l'attendre.",
    carrier: "Transporteur",
    number: "Numéro de suivi",
    submit: "Envoyer",
    permanent:
      "Nous ne pourrons pas le modifier par la suite, vérifiez-le donc bien avant de l'envoyer.",
    done: "Merci ! L'entrepôt sait maintenant que votre colis est en route.",
    error: "Nous n'avons pas pu l'enregistrer. Vérifiez les informations et réessayez.",
    link: "Lien de suivi",
    linkHelp:
      "Collez le lien de suivi fourni par le transporteur (dans son e-mail ou sur le reçu). L'entrepôt en a besoin pour attendre votre colis.",
    linkInvalid: "Cela ne ressemble pas à un lien. Il doit commencer par https://",
    noLink:
      "Pas de lien ? Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande.",
    orderNumber:
      "Il s'agit de votre numéro de commande. Nous avons besoin du numéro de suivi fourni par le transporteur, sur le reçu ou dans son e-mail.",
    wrongFormat: "Ce numéro ne semble pas correspondre à ce transporteur. Exemple :",
    pending:
      "Merci ! Nous l'avons enregistré. Nous allons vérifier le numéro auprès du transporteur et prévenir l'entrepôt ; en cas de problème, nous vous écrirons.",
    notAtCarrier:
      "Le transporteur ne reconnaît pas ce numéro. Vérifiez qu'il est bien copié depuis le reçu ou son e-mail. Si vous venez d'envoyer le colis, réessayez dans quelques heures.",
    tooLong:
      "C'est trop long pour un numéro de suivi. Vérifiez que vous avez copié uniquement le numéro.",
    invalidTracking: "Un numéro de suivi ne contient que des lettres et des chiffres (espaces, - . / acceptés). Vérifiez que vous n'avez copié que le numéro.",
  },
  success: {
    title: "Nous avons bien reçu votre demande !",
    body: "Nous avons bien reçu votre demande et vous avons envoyé un e-mail avec les prochaines étapes.",
    carrierLabel: "Transporteur",
    trackingLabel: "Numéro de suivi",
    processing: "Nous traitons votre retour. Dans quelques secondes, vous verrez ici votre étiquette ou votre enlèvement ; si cela prend plus de temps, nous vous l'enverrons par e-mail.",
    processingTimeout: "Cela prend un peu plus de temps. Nous vous enverrons votre étiquette ou votre enlèvement par e-mail dès qu'il sera prêt.",
    paymentPending: "Nous attendons la confirmation de votre paiement. Dès qu'elle arrive, nous traiterons votre retour.",
    takingLonger: "Votre retour prend plus de temps que d'habitude. Nous vous écrirons par e-mail dès qu'il sera prêt.",
    labelPending: "Nous préparons votre étiquette. Nous vous l'enverrons par e-mail dès qu'elle sera prête.",
    needsAttention: "Nous devons vérifier votre retour. Nous vous écrirons par e-mail avec les prochaines étapes.",
    labelByEmail: "Nous vous avons envoyé l'étiquette par e-mail.",
    collectionRequested: "Nous organisons l'enlèvement de votre colis avec l'entrepôt. Nous vous écrirons la date dès qu'elle nous sera confirmée.",
    collectionArranging: "Nous avons transformé votre retour en enlèvement à domicile et l'organisons pour le {date}. Nous vous écrirons dès que l'entrepôt aura confirmé le jour. N'envoyez pas le colis vous-même.",
    collectionBookedFor: "Votre enlèvement est confirmé pour le {date}. Le coursier passera à votre adresse ; vous n'avez rien à imprimer.",
  },
  // Self-ship steps: shown on /success and in the SELF emails (plan 2026-12-16 M9).
  self: {
    stepsTitle: "Étapes pour finaliser votre retour :",
    step1: "Emballez les articles dans leur emballage d'origine.",
    step2: "Inscrivez votre numéro de commande à l'extérieur du colis.",
    step3: "Envoyez-le à l'adresse ci-dessous avec le transporteur de votre choix.",
    step4: "Revenez sur le portail et indiquez-nous le transporteur et le numéro de suivi.",
    addressTitle: "Adresse d'expédition :",
  },
  error: {
    title: "Un problème est survenu",
    body: "Nous n'avons pas pu finaliser l'opération. Veuillez réessayer. Si le problème persiste, écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande.",
    retry: "Réessayer",
  },
  action: {
    previousReturnPaid: "Votre demande précédente était déjà payée, nous avons donc enregistré celle-ci. Rechargez la page pour la voir.",
    notSaved: "Non enregistré. Vérifiez votre connexion et réessayez.",
    failed:
      "Nous n'avons pas pu finaliser l'opération. Veuillez réessayer. Si le problème persiste, écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande.",
    orderMismatch:
      "Vous avez ouvert une autre commande dans un autre onglet. Rechargez cette page pour continuer avec la bonne commande.",
    notAdmin: "Votre session administrateur a expiré. Reconnectez-vous.",
    invalidInput: "Vérifiez les informations et réessayez.",
    nothingSelected:
      "Vous n'avez choisi aucun article. Revenez en arrière et choisissez ce que vous souhaitez retourner ou échanger.",
    submissionInProgress:
      "Nous traitons déjà votre demande. Patientez quelques secondes avant de réessayer.",
    notEditable: "Cet article ne peut plus être modifié. Rechargez la page.",
    variantNotOffered: "Cette taille n'est plus disponible. Choisissez-en une autre.",
    replacementUnavailable:
      "Cette taille n'est plus en stock pour vous l'envoyer. Choisissez une autre taille ou un autre article, ou retournez-le au lieu de l'échanger.",
    stockUnreadable:
      "Nous n'avons pas pu vérifier le stock pour le moment. Réessayez dans quelques minutes.",
    outsideWindow:
      "Les échanges et retours ne sont possibles que dans les 15 jours suivant la réception de la commande, et ce délai est dépassé.",
    noDeliveryDate:
      "Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande pour retourner des articles de cette commande.",
    selfBookingWithdrawn:
      "L'envoi par vos propres moyens n'est plus disponible. Rechargez la page pour continuer : nous nous occupons de l'envoi.",
    incomplete: "Remplissez tous les champs obligatoires de l'adresse.",
    invalidDelivery: "Vérifiez l'adresse de livraison de l'échange.",
    unpriceable: "Nous ne pouvons pas calculer le montant de ce retour ou de cet échange en ligne. Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande et nous nous en occupons.",
    factsUnreadable: "Nous n'avons pas pu vérifier les informations produit pour le moment. Réessayez dans quelques minutes.",
    termsChanged: "Le montant ou votre sélection a changé depuis le chargement de cette page. Vérifiez le récapitulatif mis à jour et confirmez à nouveau.",
  },
  valuation: {
    lineUnpriceable: "Nous ne pouvons pas calculer le montant de cet article en ligne. Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande.",
    lineReselect: "Cet article d'échange n'est plus disponible. Choisissez-en un autre.",
    amountUnavailable: "Montant enregistré indisponible",
    settledByOperator: "Traité par notre équipe",
  },
  cancel: {
    heading: "Votre retour",
    trackingLabel: "Numéro de suivi",
    carrierLabel: "Transporteur",
    button: "Annuler mon retour",
    confirmQuestion: "Voulez-vous vraiment annuler ?",
    confirmDetail:
      "Nous vous rembourserons tout ce que vous avez payé. L'étiquette que nous vous avons envoyée ne sera plus valable.",
    confirmYes: "Oui, annuler",
    confirmNo: "Non, le conserver",
    cancelling: "Annulation en cours...",
    doneTitle: "Nous avons annulé votre retour",
    doneBody:
      "Nous vous rembourserons sur le moyen de paiement utilisé. N'utilisez pas l'étiquette que nous vous avons envoyée.",
    startNew: "Commencer une nouvelle demande",
    blockedInTransit:
      "Votre colis est déjà en route vers nous, ce retour ne peut donc plus être annulé.",
    blockedSettled:
      "Nous avons déjà traité ce retour, il ne peut donc pas être annulé. Écrivez-nous si vous avez besoin d'aide.",
    blockedUnreadable:
      "Nous ne pouvons pas vérifier l'état de votre colis pour le moment. Réessayez dans quelques minutes.",
    failed:
      "Nous n'avons pas pu annuler votre retour. Écrivez-nous à hello@shamelesscollective.com avec votre numéro de commande.",
    emailSubject: "Nous avons annulé le retour de votre commande",
    emailBody:
      "Nous avons annulé votre retour et vous rembourserons le montant payé sur votre moyen de paiement d'origine.",
    emailLabelWarning:
      "IMPORTANT : l'étiquette d'envoi que nous vous avons envoyée n'est plus valable. Si vous souhaitez retourner un article plus tard, commencez une nouvelle demande et nous vous enverrons une nouvelle étiquette.",
  },
};
