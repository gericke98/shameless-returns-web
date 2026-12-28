const e=require(process.argv[2]);
const rows=JSON.parse(process.argv[3]); // [[po, order, line_item, return_gid]]
for (const [po, oid, li, ret] of rows) {
  const o=e[oid].shopify; const a=e[oid].amphora;
  const lid=`gid://shopify/LineItem/${li}`;
  const refs=o.refunds.filter(r=>r.refundLineItems.nodes.some(n=>n.lineItem.id===lid)).map(r=>({id:r.id.split("/").pop(), at:r.createdAt.slice(0,10), amt:r.totalRefundedSet.shopMoney.amount, line:r.refundLineItems.nodes.filter(n=>n.lineItem.id===lid).map(n=>n.subtotalSet.shopMoney.amount).join("+"), note:(r.note||"").slice(0,70), tx:r.transactions.nodes.map(t=>t.kind+"/"+t.status+"/"+t.gateway+"/"+t.amountSet.shopMoney.amount).join(",")}));
  const allrefs=o.refunds.map(r=>r.id.split("/").pop()+"@"+r.createdAt.slice(0,10)+"="+r.totalRefundedSet.shopMoney.amount+(r.note?(" ["+r.note.slice(0,50)+"]"):""));
  const rs=o.returns.nodes.find(x=>x.id===ret);
  const recs=a?.body?.return_orders||[];
  const am=(Array.isArray(recs)?recs:[]).map(r=>`${r.id}:${r.internal_status}:rcv=${(r.items||[]).map(i=>i.sku+"x"+i.quantity+"r"+i.quantity_received).join("/")+":"+(r.carrier||"")+":"+(r.carrier_number||"-")+":rcvAt="+(r.time_received||"-")}`);
  console.log(`${po} ${o.name} ${o.displayFinancialStatus} ret=${rs?.name}/${rs?.status} lineRefunds=${JSON.stringify(refs)} | allRefunds=${allrefs.join("; ")} | amphora=${am.join(" ; ")||JSON.stringify(a?.body).slice(0,120)}`);
}
