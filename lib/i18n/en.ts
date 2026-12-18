import type { Dictionary } from "./es";

// Typed against the Spanish dictionary: a key added to es.ts and forgotten
// here fails `npm run build` instead of rendering "undefined" to a customer.
export const en: Dictionary = {
  common: {
    continue: "Continue",
    processing: "Processing...",
    updateOrder: "Update order",
    header: "RETURNS & EXCHANGES",
  },
  lookup: {
    intro: "Enter your original order details to start the process.",
    policyLink: "See returns policy",
    orderNumber: "Order number",
    orderPlaceholder: "Enter your order number",
    email: "Email",
    emailPlaceholder: "Enter your email",
    submit: "Find order",
    consent: "By continuing, you confirm that you accept the",
    legal: { terms: "Terms and Conditions", privacy: "Privacy Policy", cookies: "the Cookie Policy" },
    errorTitle: "There was an error in your request",
    sessionExpired: "Please look up your order to continue.",
    tooManyAttempts:
      "Too many attempts. Please wait a few minutes and try again.",
    invalidInput: "Please enter a valid order number.",
    notFound: "Please enter a valid order.",
    mismatch: "Please enter a valid mail address.",
    contactSupport:
      "Please contact hello@shamelesscollective.com with your order number to return items from this order.",
    notYetShipped:
      "The order is being prepared. Please contact hello@shamelesscollective.com for any changes.",
    outsideWindow:
      "Returns and exchanges can only be processed within 15 days of receiving your order, and that period has ended.",
    failed: "We could not look up your order. Please try again in a few minutes.",
  },
  first: {
    orderTitle: "Order",
    selectPrompt: "Select the items you want to manage:",
  },
  productLine: {
    selection: "Selection",
    alreadyModified: "This item has already been updated",
  },
  dialog: {
    actionTitle: "Action",
    actionChange: "Exchange",
    actionReturn: "Return",
    reasonChange: "Reason for the exchange",
    reasonReturn: "Reason for the return",
    notes: "Notes",
    newSize: "New size",
    newProductHeading: "NEW ITEM",
    selectProduct: "Select an item",
    selectProductPlaceholder: "Choose an item",
    confirm: "Confirm selection",
    clear: "Clear selection",
  },
  reasons: {
    TOO_BIG: "Too big",
    TOO_SMALL: "Too small",
    UNCOMFORTABLE: "Uncomfortable or it hurts",
    DISLIKE: "I don't like it",
    BOUGHT_OPTIONS: "I bought several options to try",
    DAMAGED: "The item is damaged",
    WRONG_ITEM: "I received the wrong item",
    LATE: "The item arrived too late",
    OTHER: "Another reason",
    NOT_AS_SHOWN: "The item is not as shown",
  },
  second: {
    title: "Return method",
    saveError: "We could not save the address. Check the details and try again.",
    subtitle: "This is how you'll return the selected items",
    // Two different flows, not two wordings for one: a Spanish parcel is
    // dropped at a Correos point, an international one is collected from the
    // customer's address by whoever Amphora routes it to.
    pickup: "Pickup from your address",
    pickupTitle: "Pickup from your address",
    pickupBody:
      "Confirm your address so we can arrange the collection. The carrier will pick your parcel up there.",
    dropoff: "Drop off at a Correos pickup point",
    cost: "Cost",
    dropoffTitle: "Drop off at a pickup point",
    dropoffBody:
      "Confirm your shipping address so we can generate the return label you will receive by email, which you can use to drop your parcel at a Correos pickup point.",
    dropoffLink: "See locations",
    name: "Name",
    address: "Street and number",
    address2: "Apartment, unit, etc. (Optional)",
    zip: "Postcode",
    city: "City",
    province: "Province",
    country: "Country",
    phone: "Phone",
    // The alternate delivery address. Shown only when the basket contains an
    // exchange — a pure return has no replacement to deliver.
    deliverElsewhere: "Deliver my replacement to a different address",
    deliverElsewhereHint:
      "Your parcel is still collected from the address above. Only the replacement goes here, and the delivery cost is updated for that country.",
    deliveryCountry: "Delivery country",
    deliveryCountryPlaceholder: "Select a country",
    deliveryIncomplete: "Please fill in every delivery field except the optional ones.",
  },
  third: {
    title: "Choose your refund",
    storeCredit: "Store credit",
    storeCreditBadge: "+15% extra",
    storeCreditBody:
      "Once your return is accepted, receive a gift voucher to shop again at the Shameless Collective online store, with up to +15% extra on top of your refund.",
    originalPayment: "Original payment method",
    originalPaymentBody:
      "Once your return is accepted, receive your money back via the payment method you used for your purchase. It can take up to 15 days.",
    totalRefund: "Total refund",
  },
  summary: {
    heading: "BREAKDOWN OF YOUR REQUEST",
    toReturn: "Items to return",
    newProducts: "New items",
    andLogistics: "& Shipping",
    shipping: "Shipping",
    returnShipping: "Return shipping",
    deliveryShipping: "Delivery of new items",
    bonus: "Bonus - Store credit",
    totalRefund: "Total refund",
    totalToPay: "Total to pay",
    provisional: "Provisional summary. It may change during the process",
  },
  last: {
    title: "Final summary",
    exchangeTitle: "Item exchange",
    exchangeBodyBold: "Once you return your items,",
    exchangeBodyRest: "you will receive the new ones you selected.",
    creditTitle: "Store credit",
    creditBodyStart: "You will receive a code by email worth",
    creditBodyMid: "to shop again at Shameless Collective,",
    creditBodyEnd: "once your return is accepted.",
    refundTitle: "Standard refund",
    refundBodyStart: "You will receive your refund of",
    refundBodyMid: "via the payment method you used for your original purchase,",
    refundBodyEnd: "once your return is accepted.",
    refundDelayStart:
      "Because we need time to receive the items, inspect them and process the return,",
    refundDelayBold: "it can take up to 15 days",
    refundDelayEnd: "for you to receive your money.",
  },
  tracking: {
    title: "Tell us the tracking number",
    intro:
      "Once you have sent the parcel, tell us who you sent it with so the warehouse can expect it.",
    carrier: "Carrier",
    number: "Tracking number",
    submit: "Send",
    permanent: "We cannot change this later, so please check it carefully.",
    done: "Thank you! The warehouse now knows your parcel is on its way.",
    error: "We could not save that. Check the details and try again.",
    // Only for a carrier whose tracking link we cannot build ("Other").
    link: "Tracking link",
    linkHelp:
      "Paste the tracking link your carrier gave you (in their email or on the receipt). The warehouse needs it to expect your parcel.",
    linkInvalid: "That doesn't look like a link. It should start with https://",
    noLink: "No link? Email hello@shamelesscollective.com with your order number.",
    orderNumber:
      "That is your order number. We need the tracking number the carrier gave you, on the receipt or in their email.",
    wrongFormat: "That doesn't look like a number from this carrier. Example:",
    pending:
      "Thank you! We have saved it. We'll check the number with the carrier and let the warehouse know; if anything is wrong, we'll email you.",
    notAtCarrier:
      "The carrier doesn't recognise this number. Check it is copied exactly from the receipt or their email. If you've only just sent the parcel, try again in a few hours.",
    tooLong: "That is too long for a tracking number. Check you copied only the number.",
    invalidTracking: "A tracking number has only letters and digits (spaces, - . / are fine). Check you copied only the number.",
  },
  success: {
    title: "We have received your request!",
    body: "We have received your request and sent you an email with the next steps.",
    carrierLabel: "Carrier",
    trackingLabel: "Tracking number",
    processing:
      "We're processing your return. In a few seconds you'll see your label or collection here; if it takes longer, we'll email it to you.",
    processingTimeout: "This is taking a little longer. We'll email you your label or collection as soon as it's ready.",
    paymentPending: "We're waiting for your payment to be confirmed. As soon as it is, we'll process your return.",
    takingLonger: "Your return is taking longer than usual. We'll email you as soon as it's ready.",
    labelPending: "We're preparing your label. We'll email it to you as soon as it's ready.",
    needsAttention: "We need to look at your return. We'll email you with the next steps.",
    labelByEmail: "We've emailed you your label.",
    // cm-plan N1 — Copy approved by Santi 2026-12-05. An Amphora collection asked, its date not confirmed yet.
    collectionRequested: "We're arranging the collection of your parcel with the warehouse. We'll email you the date as soon as they confirm it.",
    // Change-method B2 §9 — Copy approved by Santi 2026-12-05. {date} is written out.
    collectionArranging:
      "We've changed your return to a collection from your address and are arranging it for {date}. We'll email you as soon as the warehouse confirms the day. Please don't send the parcel yourself.",
    collectionBookedFor: "Your collection is confirmed for {date}. The courier will come to your address; you don't need to print anything.",
  },
  // Self-ship steps: shown on /success and in the SELF emails (plan 2026-12-16 M9).
  self: {
    stepsTitle: "Steps to complete your return:",
    step1: "Pack the items in their original wrapping.",
    step2: "Write your order number on the outside of the parcel.",
    step3: "Send it to the address below with the carrier of your choice.",
    step4: "Come back to the portal and tell us the carrier and tracking number.",
    addressTitle: "Shipping address:",
  },
  error: {
    title: "Something went wrong",
    body: "We could not complete that. Please try again. If the problem persists, email us at hello@shamelesscollective.com with your order number.",
    retry: "Try again",
  },
  action: {
    notSaved: "Not saved. Check your connection and try again.",
    failed:
      "We could not complete that. Please try again. If it keeps happening, write to hello@shamelesscollective.com with your order number.",
    orderMismatch:
      "You opened a different order in another tab. Reload this page to continue with the right order.",
    notAdmin: "Your admin session has expired. Please sign in again.",
    invalidInput: "Please check the details and try again.",
    nothingSelected: "You have not chosen any item. Go back and choose what to return or exchange.",
    submissionInProgress: "We are already processing your request. Wait a few seconds before trying again.",
    previousReturnPaid: "Your earlier request was already paid, so we have registered that one. Reload the page to see it.",
    notEditable: "This item can no longer be changed. Please reload the page.",
    variantNotOffered: "That size is no longer available. Please choose another.",
    replacementUnavailable: "We have no stock left of that size to send you. Choose another size or item, or return it instead of exchanging it.",
    stockUnreadable: "We could not check our stock just now. Please try again in a few minutes.",
    outsideWindow: "Returns and exchanges can only be processed within 15 days of receiving your order, and that period has ended.",
    noDeliveryDate: "Please contact hello@shamelesscollective.com with your order number to return items from this order.",
    selfBookingWithdrawn:
      "Shipping it yourself is no longer available. Reload the page to continue: we'll take care of the shipping.",
    incomplete: "Please fill in every required address field.",
    invalidDelivery: "Please check the delivery address for the exchange.",
    unpriceable: "We can't price this return or exchange online. Write to hello@shamelesscollective.com with your order number and we'll handle it for you.",
    factsUnreadable: "We could not check our product details just now. Please try again in a few minutes.",
    termsChanged: "The amount or your selection changed since this page loaded. Please review the updated summary and confirm again.",
  },
  valuation: {
    lineUnpriceable: "We can't price this item online. Write to hello@shamelesscollective.com with your order number.",
    lineReselect: "This replacement is no longer available. Please choose another one.",
    amountUnavailable: "Amount on record unavailable",
    settledByOperator: "Settled by our team",
  },
  cancel: {
    heading: "Your return",
    trackingLabel: "Tracking number",
    carrierLabel: "Carrier",
    button: "Cancel my return",
    confirmQuestion: "Are you sure you want to cancel?",
    confirmDetail:
      "We'll refund everything you paid. The label we sent you will stop working.",
    confirmYes: "Yes, cancel it",
    confirmNo: "No, keep it",
    cancelling: "Cancelling...",
    doneTitle: "We've cancelled your return",
    doneBody:
      "We'll refund you to the payment method you used. Please don't use the label we sent you.",
    startNew: "Start a new request",
    blockedInTransit:
      "Your parcel is already on its way to us, so this return can no longer be cancelled.",
    blockedSettled:
      "We've already processed this return, so it can't be cancelled. Get in touch if you need a hand.",
    blockedUnreadable:
      "We can't check on your parcel right now. Please try again in a few minutes.",
    failed:
      "We couldn't cancel your return. Please email hello@shamelesscollective.com with your order number.",
    emailSubject: "We've cancelled the return for your order",
    emailBody:
      "We've cancelled your return and will refund what you paid to your original payment method.",
    emailLabelWarning:
      "IMPORTANT: the shipping label we sent you is no longer valid. If you'd like to return something later, start a new request and we'll send you a fresh label.",
  },
};
