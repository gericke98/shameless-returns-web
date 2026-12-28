// GET /api/returns?shopifyOrderId=gid://shopify/Order/<id> — the gateway's
// list of an order's returns (change-method R3-8 item 1). Read-only; by the
// order's Shopify id only, never by order name. docs/api/returns-gateway.md.
import { gatewayJson, gatewayRefusal } from "@/lib/server/gateway";
import { invalidAnswer, queryOf } from "@/lib/server/gatewayAnswers";
import { returnsOfOrder } from "@/lib/server/gatewayReturns";
import { orderIdOfGid } from "@/lib/shopifyIds";

// Every answer reads the database now; nothing is cached or prerendered.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const refused = gatewayRefusal(req);
  if (refused) return refused;
  const query = queryOf(req);
  const orderId = query && Object.keys(query).length === 1 ? orderIdOfGid(query.shopifyOrderId) : null;
  if (!orderId) return invalidAnswer("the only parameter is shopifyOrderId, gid://shopify/Order/<numeric id>");
  return gatewayJson(200, await returnsOfOrder(orderId));
}
