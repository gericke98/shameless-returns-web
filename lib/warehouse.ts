// Pure — the warehouse returns are sent to (Amphora Logistics, Algete).
//
// ONE place for its postcode (17track plan R4-1): the Correos label is
// addressed to it (lib/server/shipping.ts), the self-booked email shows it
// (lib/emails.ts), and 17track needs it to register a GLS Spain number
// (`destination_postal_code`, lib/carriers `track17Postcode`).
export const WAREHOUSE_POSTCODE = "28110";
