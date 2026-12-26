const e=require(process.argv[2]);
for (const oid of process.argv.slice(3)) {
  const o=e[oid].shopify, a=e[oid].amphora?.body?.return_orders||[];
  console.log(`\n== ${oid} ${o.name} ${o.createdAt.slice(0,10)} ${o.displayFinancialStatus} refunded=${o.totalRefundedSet.shopMoney.amount}`);
  for (const li of o.lineItems.nodes) console.log(`  line ${li.id.split("/").pop()} ${li.sku} ${li.title} / ${li.variantTitle} x${li.quantity}`);
  for (const r of o.returns.nodes) console.log(`  return ${r.id.split("/").pop()} ${r.name} ${r.status} created=${r.createdAt.slice(0,10)} closed=${(r.closedAt||"").slice(0,10)} lines=${r.returnLineItems.nodes.map(n=>n.id.split("/").pop()+"<-"+(n.fulfillmentLineItem?.lineItem?.id||"").split("/").pop()+"x"+n.quantity).join(",")}`);
  for (const r of o.refunds) console.log(`  refund ${r.id.split("/").pop()} ${r.createdAt.slice(0,10)} ${r.totalRefundedSet.shopMoney.amount} ret=${r.return?.name||"-"} lines=${r.refundLineItems.nodes.map(n=>n.lineItem.id.split("/").pop()+"x"+n.quantity+"="+n.subtotalSet.shopMoney.amount+"/"+n.restockType).join(",")} tx=${r.transactions.nodes.map(t=>t.kind+"/"+t.status+"/"+t.gateway+"/"+t.amountSet.shopMoney.amount).join(",")} note="${(r.note||"").replace(/\s+/g," ").slice(0,160)}"`);
  for (const r of a) console.log(`  amphora ${r.id} ext=${r.external_id} ${r.internal_status} created=${(r.time||"").slice(0,10)} approved=${(r.time_approved||"-").slice(0,10)} received=${(r.time_received||"-").slice(0,10)} finished=${(r.time_finished||"-").slice(0,10)} cancelled=${(r.time_cancelled||"-").slice(0,10)} carrier=${r.carrier||"-"}:${r.carrier_number||"-"} items=${(r.items||[]).map(i=>i.sku+"x"+i.quantity+"r"+i.quantity_received).join(",")} exch=${(r.exchange_items||[]).length} remark=${r.return_remark||"-"}`);
}
