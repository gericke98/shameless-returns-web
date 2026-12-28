// Prints shell export lines for the server-only Shopify names (values never written to disk).
const [w, envfile] = process.argv.slice(2);
const d = require(w + "/node_modules/dotenv").parse(require("fs").readFileSync(envfile));
const q = (s) => "'" + String(s ?? "").replace(/'/g, "'\\''") + "'";
console.log("export SHOPIFY_ADMIN_TOKEN=" + q(d.SHOPIFY_ADMIN_TOKEN || d.NEXT_PUBLIC_ACCESS_TOKEN));
console.log("export SHOPIFY_SHOP_URL=" + q(d.SHOPIFY_SHOP_URL || d.NEXT_PUBLIC_SHOP_URL));
